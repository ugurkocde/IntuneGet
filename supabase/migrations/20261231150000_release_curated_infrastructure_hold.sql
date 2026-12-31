create table public.curated_infrastructure_hold_releases (
  id uuid primary key default gen_random_uuid(),
  queue_id uuid not null,
  verification_key text not null,
  app_id text not null,
  version text not null,
  hold jsonb not null,
  github_run_id text not null,
  dispatched_at timestamptz,
  finished_at timestamptz,
  released_at timestamptz not null default now(),
  evidence text not null
);

alter table public.curated_infrastructure_hold_releases enable row level security;
revoke all on table public.curated_infrastructure_hold_releases from public, anon, authenticated, service_role;
grant select, insert on table public.curated_infrastructure_hold_releases to service_role;

-- Manual recovery after QA confirms an infrastructure failure before VM execution.
-- Live sessions are best effort. First confirm on GitHub that the verify job was skipped on every attempt.
create function public.release_curated_infrastructure_hold(
  p_key text, p_expected_updated_at timestamptz, p_run_id text, p_attempt integer, p_evidence text
) returns void language plpgsql security invoker set search_path = '' as $$
declare
  q public.curated_verification_queue%rowtype;
begin
  if p_evidence is null or p_evidence !~ '[^[:space:]]' or char_length(p_evidence) > 4000 then
    raise exception 'Cannot release curated hold without nonblank evidence of at most 4000 characters';
  end if;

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

  -- A verifying config is still unclassified. The VM may already have run.
  -- A prior pass can leave verified_at set after a reset to requested. Keep that hold.
  if exists (select 1 from public.qa_live_sessions where github_run_id::text = p_run_id)
     or exists (select 1 from public.curated_qa_runs where github_run_id = p_run_id)
     or exists (select 1 from public.curated_config_verifications where github_run_id = p_run_id)
     or not exists (select 1 from public.curated_config_verifications
       where id = (q.hold->>'configVerificationId')::uuid
         and status = 'requested' and verified_at is null) then
    raise exception 'Cannot release curated hold with lifecycle evidence or an ineligible config';
  end if;
  if public.qa_curated_installer_security_held(q.inputs) then
    raise exception 'Cannot release curated hold for a security-held installer';
  end if;

  insert into public.curated_infrastructure_hold_releases (
    queue_id, verification_key, app_id, version, hold, github_run_id, dispatched_at, finished_at, evidence
  ) values (
    q.id, q.verification_key, q.app_id, q.version, q.hold, q.github_run_id, q.dispatched_at, q.finished_at, p_evidence
  );

  update public.curated_verification_queue
     set status = 'queued', hold = null, github_run_id = null, dispatched_at = null,
         finished_at = null, updated_at = now()
   where id = q.id;
end;
$$;

revoke all on function public.release_curated_infrastructure_hold(text, timestamptz, text, integer, text) from public, anon, authenticated;
grant execute on function public.release_curated_infrastructure_hold(text, timestamptz, text, integer, text) to service_role;
