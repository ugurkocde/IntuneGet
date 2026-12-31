-- Manual recovery after QA confirms an infrastructure failure before VM execution.
create function public.release_curated_infrastructure_hold(
  p_key text, p_expected_updated_at timestamptz, p_run_id text, p_attempt integer
) returns void language plpgsql security invoker set search_path = '' as $$
declare
  q public.curated_verification_queue%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch', 0));
  select * into q from public.curated_verification_queue where verification_key = p_key for update;
  if not found or q.status <> 'held' or q.kind <> 'config'
     or q.hold->'schemaVersion' is distinct from '2'::jsonb
     or q.hold->>'holdType' is distinct from 'failed_config_requires_classification'
     or q.updated_at is distinct from p_expected_updated_at
     or q.github_run_id is distinct from p_run_id
     or q.hold->>'runId' is distinct from p_run_id
     or q.hold->>'attempt' is distinct from p_attempt::text then
    raise exception 'Cannot release missing, stale or incompatible curated hold';
  end if;

  -- Dispatch alone sets verifying. Sync can also record a failure_detail without a VM report.
  if exists (select 1 from public.curated_qa_runs where github_run_id = p_run_id)
     or exists (select 1 from public.curated_config_verifications
       where github_run_id = p_run_id
          or (id = (q.hold->>'configVerificationId')::uuid
              and (status in ('failed', 'passed') or verified_at is not null))) then
    raise exception 'Cannot release curated hold with lifecycle evidence';
  end if;
  if public.qa_curated_installer_security_held(q.inputs) then
    raise exception 'Cannot release curated hold for a security-held installer';
  end if;

  update public.curated_verification_queue
     set status = 'queued', hold = null, github_run_id = null, dispatched_at = null,
         finished_at = null, updated_at = now()
   where id = q.id;
end;
$$;

revoke all on function public.release_curated_infrastructure_hold(text, timestamptz, text, integer) from public, anon, authenticated;
grant execute on function public.release_curated_infrastructure_hold(text, timestamptz, text, integer) to service_role;
