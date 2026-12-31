set local lock_timeout = '5s';

alter table public.qa_candidates add column deferred_since timestamptz;

create table public.qa_run_durations (
  winget_id text not null,
  architecture text not null,
  seconds numeric not null check (seconds > 0 and seconds <= 14400),
  recorded_at timestamptz not null,
  primary key (winget_id, architecture)
);
alter table public.qa_run_durations enable row level security;
revoke all on public.qa_run_durations from public, anon, authenticated;
grant select, insert, update, delete on public.qa_run_durations to service_role;

-- Running includes the pre-install VirusTotal check. Publication can also
-- follow a setup failure. Only installation phases or a result prove execution.
create function public.remember_qa_run_duration() returns trigger
language plpgsql security definer set search_path = '' set lock_timeout = '100ms' as $$
declare
  ended_at timestamptz;
  elapsed numeric;
begin
  if new.status in ('passed','failed') or
     (new.status='running' and new.phase in ('installing','detecting_install','uninstalling','verifying_removal')) then
    new.deferred_since := null;
  end if;
  if old.status='running' and new.status in ('passed','failed','error','queued') then
    ended_at := case when old.phase = 'publishing' then old.phase_started_at else now() end;
    elapsed := extract(epoch from (ended_at - old.started_at));
    if elapsed > 0 and elapsed <= 14400 then
      if new.status in ('passed','failed') then
        insert into public.qa_run_durations(winget_id,architecture,seconds,recorded_at)
          values(old.winget_id,old.architecture,elapsed,ended_at)
        on conflict (winget_id,architecture) do update
          set seconds=excluded.seconds, recorded_at=excluded.recorded_at;
      else
        update public.qa_run_durations set seconds=elapsed, recorded_at=ended_at
          where winget_id=old.winget_id and architecture=old.architecture
            and seconds > 3600 and seconds < elapsed;
      end if;
    end if;
  end if;
  return new;
exception when others then
  raise warning 'QA duration unavailable (%)', sqlstate;
  return new;
end;
$$;
revoke all on function public.remember_qa_run_duration() from public, anon, authenticated;
create trigger remember_qa_run_duration before update of status, phase on public.qa_candidates
  for each row when (old.status in ('running','dispatched') or new.status='running')
  execute function public.remember_qa_run_duration();

insert into public.qa_run_durations(winget_id,architecture,seconds,recorded_at)
  select distinct on (winget_id,architecture) winget_id,architecture,
    extract(epoch from (finished_at-started_at)),finished_at
  from public.qa_candidates
  where status in ('passed','failed') and finished_at > started_at
    and finished_at <= started_at + interval '240 minutes'
  order by winget_id,architecture,finished_at desc,id desc;
-- Run 52892476318 was requeued in place and has no surviving timestamps.
insert into public.qa_run_durations values ('Microsoft.VisualStudio.2022.Community','x64',8040,now())
  on conflict (winget_id,architecture) do update set seconds=excluded.seconds, recorded_at=excluded.recorded_at;

-- Only the service can see demand. Use the same evidence for the advisory
-- queue read and the winner recheck under the existing dispatch lock.
create function public.qa_queue_run_hints(p_ids uuid[] default null)
returns table(id uuid, winget_id text, version text, priority integer, enqueued_at timestamptz, deferred_since timestamptz, seconds numeric, jobs integer, blocked boolean)
language sql stable set search_path = '' as $$
  with ready as materialized (
    select c.id, c.priority, c.enqueued_at, c.deferred_since, c.winget_id, c.architecture, c.version, c.installer_sha256
    from public.qa_candidates c
    where c.status = 'queued' and c.test_level = 'psadt-package' and c.next_retry_at <= now()
      and (p_ids is null or c.id = any(p_ids))
      and not exists (select 1 from public.qa_installer_security_holds h
        where h.sha256 = lower(c.installer_sha256) and h.released_at is null)
    order by c.priority desc, c.enqueued_at, c.id limit 1000
  ), demand as (
    select lower(payload.winget_id) app, payload.version, payload.architecture,
      lower(payload.installer_sha256) sha, count(*)::integer jobs
    from public.packaging_jobs j
    left join public.qa_candidates linked on linked.id = j.qa_candidate_id
    cross join lateral (
      select j.winget_id,j.version,j.architecture,j.installer_sha256 where j.qa_candidate_id is null
      union all
      select linked.winget_id,linked.version,linked.architecture,linked.installer_sha256 where linked.id is not null
    ) payload
    where j.status = 'awaiting_qa' and j.archived_at is null
    group by 1,2,3,4
  )
  select c.id, c.winget_id, c.version, c.priority, c.enqueued_at, c.deferred_since, last_run.seconds, coalesce(d.jobs,0),
    (exists(select 1 from public.qa_package_blocks b
       where (b.winget_id,b.version,b.architecture,b.installer_sha256)=
             (c.winget_id,c.version,c.architecture,c.installer_sha256))
     or exists(select 1 from public.qa_retest_grants g where g.candidate_id=c.id))
     and not public.qa_retest_grant_eligible(c.id)
  from ready c
  left join public.qa_run_durations last_run using (winget_id,architecture)
  left join demand d on (d.app,d.version,d.architecture,d.sha) =
    (lower(c.winget_id),c.version,c.architecture,lower(c.installer_sha256))
  order by c.priority desc, c.enqueued_at, c.id
$$;
revoke all on function public.qa_queue_run_hints(uuid[]) from public, anon, authenticated;
grant execute on function public.qa_queue_run_hints(uuid[]) to service_role;

-- Preserve the existing kind selection, grant checks and single-flight lock.
-- A normal FIFO claim needs no history read, including on advisory timeout.
CREATE OR REPLACE FUNCTION public.claim_qa_work(p_kind text, p_id uuid, p_packager_commit text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  control public.qa_pipeline_control%rowtype;
  head record;
  claimed jsonb;
  ordinary_first boolean;
  long_ids uuid[] := '{}';
  deferred_ids uuid[] := '{}';
  curated jsonb;
  peer record;
  winner record;
begin
  if p_kind is null or p_kind not in ('ordinary', 'curated') then raise exception 'Invalid QA queue'; end if;
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch', 0));
  select * into control from public.qa_pipeline_control where id = 'global';
  if not found or control.paused then return jsonb_build_object('reason', 'maintenance_paused'); end if;
  if control.required_packager_commit is distinct from p_packager_commit
     or control.scheduler_packager_commit is distinct from p_packager_commit
     or control.scheduler_seen_at is null
     or control.scheduler_seen_at < now() - interval '15 minutes' then
    return jsonb_build_object('reason', 'packager_release_pending');
  end if;
  if exists (select 1 from public.qa_candidates where status in ('dispatched', 'running'))
     or exists (select 1 from public.curated_verification_queue where status = 'dispatched') then
    return jsonb_build_object('reason', 'qa_active');
  end if;
  ordinary_first := coalesce(control.last_dispatch_kind='curated',false)
    and exists(select 1 from public.packaging_jobs where status='awaiting_qa' and archived_at is null);
  select * into head from (
    select c.id, 'ordinary'::text as kind, c.priority, c.enqueued_at,
      coalesce(not ((exists(select 1 from public.qa_package_blocks b
        where (b.winget_id,b.version,b.architecture,b.installer_sha256)=
              (c.winget_id,c.version,c.architecture,c.installer_sha256))
        or exists(select 1 from public.qa_retest_grants g where g.candidate_id=c.id))
        and not public.qa_retest_grant_eligible(c.id)),false) as boost_ok
      from public.qa_candidates c where status = 'queued' and test_level = 'psadt-package' and next_retry_at <= now()
        and not exists (select 1 from public.qa_installer_security_holds h where h.sha256 = lower(c.installer_sha256) and h.released_at is null)
    union all
    select q.id, 'curated'::text as kind, q.priority, q.enqueued_at, false as boost_ok
      from public.curated_verification_queue q where status = 'queued' and not public.qa_curated_installer_security_held(inputs)
      and not exists (select 1 from public.curated_verification_queue h
        where h.status='held' and h.hold->>'schemaVersion'='2'
          and h.app_id=q.app_id and h.version=q.version)
  ) pending order by
    (case when ordinary_first then case when kind='ordinary' and boost_ok then 2
      when kind='curated' then 1 else 0 end else 0 end) desc,
    priority desc, enqueued_at, kind, id limit 1;
  if not found then return jsonb_build_object('reason', 'queue_empty'); end if;
  if head.kind = 'ordinary' and head.boost_ok and (p_kind = 'curated' or head.id <> p_id) and exists (
    select 1 from public.qa_candidates c join public.qa_run_durations d using (winget_id,architecture)
    where c.id=head.id and d.seconds > 3600
      and (c.deferred_since is null or c.deferred_since > now()-interval '12 hours')
  ) then
    -- Mirror orderByRunHints. A short winner or the first overdue long
    -- winner closes the scan. Track every long row crossed by the winner.
    for peer in select * from public.qa_queue_run_hints() h
      where h.priority=head.priority and not h.blocked order by h.enqueued_at,h.id
    loop
      if cardinality(long_ids)=0 then
        exit when peer.id <> head.id;
        winner := peer;
      elsif (peer.seconds > 3600 and peer.deferred_since <= now()-interval '12 hours')
         or peer.jobs > winner.jobs
         or (peer.jobs = winner.jobs and coalesce(peer.seconds,0) < winner.seconds) then
        winner := peer;
        deferred_ids := long_ids;
      end if;
      exit when coalesce(winner.seconds,0) <= 3600 or winner.deferred_since <= now()-interval '12 hours';
      if peer.seconds > 3600 then long_ids := array_append(long_ids,peer.id); end if;
    end loop;
    if cardinality(deferred_ids)>0 then
      head.id := winner.id;
      if not ordinary_first then
        curated := public.next_qa_curated_security_eligible();
        if (curated->>'priority')::int = head.priority and
           (curated->>'enqueued_at')::timestamptz <= winner.enqueued_at then
          head.kind := 'curated';
          head.id := (curated->>'id')::uuid;
        end if;
      end if;
    end if;
  end if;
  if head.kind <> p_kind or head.id <> p_id then
    return jsonb_build_object('reason', 'higher_priority_work', 'queue', head.kind);
  end if;
  if p_kind = 'ordinary' then
    if (exists (select 1 from public.qa_candidates c join public.qa_package_blocks b
      on (b.winget_id,b.version,b.architecture,b.installer_sha256)
        = (c.winget_id,c.version,c.architecture,c.installer_sha256)
      where c.id=p_id) or exists (select 1 from public.qa_retest_grants where candidate_id=p_id))
      and not public.qa_retest_grant_eligible(p_id) then
      return jsonb_build_object('reason','package_compatibility_blocked');
    end if;
    update public.qa_candidates set status = 'dispatched', attempts = attempts + 1,
      dispatched_at = now(), phase = null, phase_started_at = null, phase_updated_at = null,
      failure_summary = null, updated_at = now()
      where id = p_id and status = 'queued' returning to_jsonb(qa_candidates.*) into claimed;
  else
    update public.curated_verification_queue set status = 'dispatched', dispatched_at = now(), updated_at = now()
      where id = p_id and status = 'queued' returning to_jsonb(curated_verification_queue.*) into claimed;
  end if;
  if claimed is not null then
    if cardinality(deferred_ids)>0 then
      update public.qa_candidates set deferred_since=now()
        where id=any(deferred_ids) and status='queued' and priority=head.priority and deferred_since is null
          and (p_kind='ordinary' or enqueued_at < (curated->>'enqueued_at')::timestamptz);
    end if;
    update public.qa_pipeline_control set last_dispatch_kind=p_kind where id='global';
  end if;
  return jsonb_build_object('row', claimed);
end;
$function$;
