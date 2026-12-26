-- Only the caller can verify the failed lifecycle and exhausted publication options.
-- Allow 30 minutes for the initial recovery delay and early retries. Age alone
-- cannot rule out recovery, so bind the operator's statement to the finished run.
create or replace function public.create_qa_retest_grant(p_candidate_id uuid, p_expires_at timestamptz, p_reason text)
returns uuid language plpgsql security invoker set search_path = '' as $$
declare c public.qa_candidates%rowtype; r public.qa_repair_requests%rowtype; grant_id uuid; previous_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0));
  select * into c from public.qa_candidates where id=p_candidate_id for update;
  if not found or c.status not in ('failed','error','superseded') or (c.phase = 'publishing' and c.status <> 'error' and not (
      c.status = 'failed' and c.finished_at is not null
      and exists (
        select 1 from public.qa_package_results settled
        where settled.outcome = 'Failed'
          and settled.winget_id = c.winget_id
          and settled.tested_version = c.version
          and lower(settled.architecture) = lower(c.architecture)
          and settled.package_profile_sha256 = c.package_profile_sha256
          and upper(settled.installer_sha256) = upper(c.installer_sha256)
      )
    ))
    or coalesce(c.recovery_attempts,0) >= 5 then
    raise exception 'Candidate is not available for diagnostic retest';
  end if;
  select * into r from public.qa_repair_requests where candidate_id=c.id for update;
  if not found or (r.status not in ('pending','in_progress')
      and not (r.status='requeued' and c.status='error' and c.phase is not distinct from 'publishing'))
    or r.failure_class <> 'app_lifecycle' or r.prior_requeues >= 3 then
    raise exception 'Repair is not eligible for diagnostic retest';
  end if;
  if not exists (select 1 from public.qa_pipeline_control control where id='global' and not paused
    and required_packager_commit = scheduler_packager_commit
    and scheduler_seen_at >= now()-interval '5 minutes'
    and required_packager_commit = ((c.test_config->>'packageProfileCanonicalJson')::jsonb)->'toolchain'->>'packagerCommit')
    or upper(encode(extensions.digest(c.test_config->>'packageProfileCanonicalJson','sha256'),'hex'))
       is distinct from c.package_profile_sha256 then
    raise exception 'Current exact package profile is required';
  end if;
  if c.status = 'error' and c.phase = 'publishing' then
    -- Attempts reset on requeue and unsettled runs do not charge prior_requeues.
    select g.id into previous_id from public.qa_retest_grants g
    where g.candidate_id = c.id
      and g.repair_request_id = r.id
      and (g.winget_id,g.version,g.architecture,g.installer_sha256,g.package_profile_sha256)
        = (c.winget_id,c.version,c.architecture,c.installer_sha256,c.package_profile_sha256)
      and g.created_at <= c.finished_at and (g.closed_at is null or g.closed_at >= c.finished_at)
      and c.finished_at <= now() - interval '30 minutes'
      and c.github_run_id ~ '^[1-9][0-9]{0,19}$'
      and p_reason = 'Confirmed lifecycle failure and unrecoverable publication for run ' || c.github_run_id
      and (select count(*) from public.qa_retest_grants where candidate_id=c.id) < 3
      and exists (select 1 from public.qa_package_blocks b
        where (b.winget_id,b.version,b.architecture,b.installer_sha256)
          = (c.winget_id,c.version,c.architecture,c.installer_sha256)
          and b.block_code='failed_managed_lifecycle')
      and not exists (select 1 from public.qa_installer_security_holds h
        where h.sha256=lower(c.installer_sha256) and h.released_at is null)
      and not exists (select 1 from public.qa_package_results q
        where q.package_profile_sha256=c.package_profile_sha256
          and (q.github_run_id=c.github_run_id or q.tested_at_utc >= g.created_at))
    order by g.created_at desc limit 1 for update;
    if not found then
      raise exception 'Candidate is not available for diagnostic retest';
    end if;
  end if;
  update public.qa_retest_grants set closed_at=now() where closed_at is null
    and (expires_at <= now() or id=previous_id);
  insert into public.qa_retest_grants(candidate_id,repair_request_id,winget_id,version,architecture,
    installer_sha256,package_profile_sha256,expires_at,reason)
  values(c.id,r.id,c.winget_id,c.version,c.architecture,c.installer_sha256,c.package_profile_sha256,p_expires_at,p_reason)
  returning id into grant_id;
  update public.qa_repair_requests set status='requeued',updated_at=now(),resolution=null where id=r.id;
  if not public.qa_retest_grant_eligible(c.id) then raise exception 'Diagnostic retest guards rejected this tuple'; end if;
  update public.qa_candidates set status='queued',attempts=0,dispatched_at=null,started_at=null,finished_at=null,
    github_run_id=null,github_run_url=null,phase=null,phase_started_at=null,phase_updated_at=null,
    failure_summary=null,next_retry_at=now(),updated_at=now() where id=c.id;
  return grant_id;
end;
$$;
