-- Only the service can see demand. Use the same evidence for the advisory
-- queue read and the two-row recheck under the existing dispatch lock.
create function public.qa_queue_run_hints(p_ids uuid[] default null)
returns table(id uuid, winget_id text, version text, priority integer, enqueued_at timestamptz, seconds numeric, jobs integer)
language sql stable set search_path = '' as $$
  with ready as materialized (
    select c.id, c.priority, c.enqueued_at, c.winget_id, c.architecture, c.version, c.installer_sha256
    from public.qa_candidates c
    where c.status = 'queued' and c.test_level = 'psadt-package' and c.next_retry_at <= now()
      and (p_ids is null or c.id = any(p_ids))
      and not exists (select 1 from public.qa_installer_security_holds h
        where h.sha256 = lower(c.installer_sha256) and h.released_at is null)
    order by c.priority desc, c.enqueued_at, c.id limit 1000
  ), demand as (
    -- A waiting job can carry the payload directly or via qa_candidate_id.
    -- UNION deduplicates the two representations within each job only.
    select payload.*, count(*)::integer jobs
    from public.packaging_jobs j
    left join public.qa_candidates linked on linked.id = j.qa_candidate_id
    cross join lateral (
      select lower(j.winget_id) app, j.version, j.architecture, lower(j.installer_sha256) sha
      union
      select lower(linked.winget_id), linked.version, linked.architecture, lower(linked.installer_sha256)
      where linked.id is not null
    ) payload
    where j.status = 'awaiting_qa' and j.archived_at is null
    group by 1,2,3,4
  )
  select c.id, c.winget_id, c.version, c.priority, c.enqueued_at, last_run.seconds, coalesce(d.jobs,0)
  from ready c
  left join lateral (
    -- A dispatch can wait without ever starting. Only measure actual VM work.
    select extract(epoch from (r.finished_at - r.started_at)) seconds
    from public.qa_candidates r
    where r.winget_id = c.winget_id and r.architecture = c.architecture
      and r.status in ('passed','failed','error') and r.finished_at >= r.started_at
    order by r.finished_at desc, r.id desc limit 1
  ) last_run on true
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
  if head.kind = 'ordinary' and p_kind = 'ordinary' and head.id <> p_id then
    -- Recheck both IDs, including holds and retry dates, in the same snapshot.
    if exists (
      with hints as materialized (select * from public.qa_queue_run_hints(array[head.id,p_id]))
      select 1 from hints h join hints peer on peer.priority = h.priority
      where h.id = head.id and peer.id = p_id and h.priority = head.priority
        and h.seconds > 3600 and h.enqueued_at > now() - interval '12 hours'
        and (peer.jobs > h.jobs or (peer.jobs = h.jobs and coalesce(peer.seconds,0) <= 3600))
    ) then
      head.id := p_id;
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
    update public.qa_pipeline_control set last_dispatch_kind=p_kind where id='global';
  end if;
  return jsonb_build_object('row', claimed);
end;
$function$;
