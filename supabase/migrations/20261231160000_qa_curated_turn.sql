set local lock_timeout = '5s';

-- Claims can fail before session registration and reconciliation can erase
-- dispatched_at. Start a conservative cooldown for unknown pre-migration history.
alter table public.qa_pipeline_control add column last_curated_dispatch_at timestamptz not null default now();

create or replace function public.next_qa_curated_security_eligible()
returns jsonb language sql set search_path = '' as $$
  select to_jsonb(q) || jsonb_build_object('turn_due', turn.due)
  from public.curated_verification_queue q
  cross join public.qa_pipeline_control c
  cross join lateral (select q.enqueued_at < now() - interval '24 hours'
    and c.last_curated_dispatch_at <= now() - interval '6 hours' as due) turn
  where c.id='global' and q.status='queued' and not public.qa_curated_installer_security_held(q.inputs)
    and not exists (select 1 from public.curated_verification_queue h
      where h.status='held' and h.hold->>'schemaVersion'='2'
        and h.app_id=q.app_id and h.version=q.version)
  order by turn.due desc, case when not turn.due then q.priority end desc, q.enqueued_at, q.id limit 1
$$;

-- Compare the eligible curated head to the ordinary choice. Both the live
-- projection and the locked claim use this comparison, including exact ties.
create function public.qa_curated_before(p_ordinary_id uuid)
returns jsonb language plpgsql set search_path = '' as $$
declare
  q jsonb := public.next_qa_curated_security_eligible();
  candidate record;
begin
  if q is null or p_ordinary_id is null or (q->>'turn_due')::boolean then return q; end if;
  if exists(select 1 from public.qa_pipeline_control where id='global' and last_dispatch_kind='curated')
    and exists(select 1 from public.packaging_jobs where status='awaiting_qa' and archived_at is null)
    then return null; end if;
  select priority, enqueued_at into candidate from public.qa_candidates where id=p_ordinary_id;
  if (q->>'priority')::integer > candidate.priority or
     ((q->>'priority')::integer = candidate.priority and (q->>'enqueued_at')::timestamptz <= candidate.enqueued_at)
    then return q; end if;
  return null;
end;
$$;
revoke all on function public.qa_curated_before(uuid) from public, anon, authenticated;
grant execute on function public.qa_curated_before(uuid) to service_role;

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
  ) pending order by (ordinary_first and boost_ok) desc, priority desc, enqueued_at, id limit 1;

  -- A protected turn wins before any peer scan, so it cannot start or
  -- reset deferral clocks. The next ordinary scan retains its overdue head.
  curated := public.qa_curated_before(case when ordinary_first and not head.boost_ok then null else head.id end);
  if curated is not null then
    head.kind := 'curated';
    head.id := (curated->>'id')::uuid;
  elsif head.id is null then
    return jsonb_build_object('reason', 'queue_empty');
  end if;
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
        curated := public.qa_curated_before(winner.id);
        if curated is not null then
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
    update public.qa_pipeline_control set last_dispatch_kind=p_kind,
      last_curated_dispatch_at=case when p_kind='curated' then now() else last_curated_dispatch_at end
      where id='global';
  end if;
  return jsonb_build_object('row', claimed);
end;
$function$;
