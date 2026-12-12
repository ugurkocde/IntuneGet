-- Run against the disposable QA PostgreSQL fixture.
begin;
do $$
declare
  candidate_id uuid := 'b3320cf1-a73e-4232-8923-53f746d5f100';
  hold_lease uuid := 'b3320cf1-a73e-4232-8923-53f746d5f101';
  installer_hash text := repeat('b1', 32);
  pin text := repeat('e', 40);
  coverage_summary text := 'VirusTotal: awaiting engine coverage, rechecking daily';
  candidate public.qa_candidates%rowtype;
  run_id text;
  requested timestamptz;
  earliest timestamptz;
  latest timestamptz;
  clamped_delay interval;
  claim jsonb;
begin
  insert into public.qa_pipeline_control(id, paused, required_packager_commit, scheduler_packager_commit, scheduler_seen_at)
    values ('global', false, pin, pin, now());
  insert into public.qa_candidates(id, winget_id, version, architecture, status, test_level, installer_sha256,
    installer_url, package_profile_sha256, test_config, priority, enqueued_at, next_retry_at, attempts)
    values (candidate_id, 'Fixture.Deferral', '1', 'x64', 'queued', 'psadt-package', installer_hash,
      'https://example.invalid/fixture', repeat('a',64), '{"profileKind":"deployment-config"}', 1, now(), now(), 1);
  claim := public.claim_qa_work('ordinary', candidate_id, pin);
  if claim->'row'->>'attempts' is distinct from '2' then raise exception 'Initial attempt was not claimed: %', claim; end if;
  update public.qa_candidates set status = 'running', github_run_id = '501', github_run_url = 'https://github.com/example/actions/runs/501',
    started_at = now(), phase = 'scanning_installer', phase_started_at = now(), phase_updated_at = now()
    where id = candidate_id;

  -- The generic retry historically turned this second attempt into an error.
  if public.report_qa_vt_candidate_deferral('local-fixture-only', candidate_id, '500', now()) then
    raise exception 'Stale run reported a deferral';
  end if;
  begin
    perform public.report_qa_vt_candidate_deferral('invalid-fixture-key', candidate_id, '501', now());
    raise exception 'Accepted an invalid synchronization credential';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.report_qa_vt_candidate_deferral('local-fixture-only', candidate_id, '501', 'infinity');
    raise exception 'Accepted a non-finite deadline';
  exception when invalid_parameter_value then null;
  end;
  if not has_function_privilege('anon', 'public.report_qa_vt_candidate_deferral(text,uuid,text,timestamptz)', 'EXECUTE')
    or has_function_privilege('authenticated', 'public.report_qa_vt_candidate_deferral(text,uuid,text,timestamptz)', 'EXECUTE')
    or has_function_privilege('service_role', 'public.report_qa_vt_candidate_deferral(text,uuid,text,timestamptz)', 'EXECUTE') then
    raise exception 'Unexpected deferral RPC privileges';
  end if;

  for n in 1..3 loop
    run_id := (500 + n)::text;
    requested := now() + case n when 1 then interval '12 hours'
      when 2 then interval '-1 minute' else interval '3 days' end;
    clamped_delay := case n when 2 then interval '1 minute' else interval '24 hours' end;
    earliest := case when n = 1 then requested else clock_timestamp() + clamped_delay end;
    if public.report_qa_vt_candidate_deferral('local-fixture-only', candidate_id, run_id, requested) is distinct from true then
      raise exception 'Owned deferral % was rejected', n;
    end if;
    latest := case when n = 1 then requested else clock_timestamp() + clamped_delay end;
    select * into candidate from public.qa_candidates where id = candidate_id;
    if candidate.status is distinct from 'queued' or candidate.attempts is distinct from 1
      or candidate.vt_deferral_count is distinct from n
      or candidate.next_retry_at is null or candidate.next_retry_at not between earliest and latest
      or candidate.dispatched_at is not null or candidate.started_at is not null or candidate.finished_at is not null
      or candidate.github_run_id is not null or candidate.github_run_url is not null
      or candidate.phase is not null or candidate.phase_started_at is not null or candidate.phase_updated_at is not null
      or candidate.failure_summary not like 'VirusTotal: lookup deferred until %' then
      raise exception 'Deferral % failed to refund and schedule the candidate: %', n, to_jsonb(candidate);
    end if;
    if exists (select 1 from public.qa_installer_security_holds where sha256 = installer_hash) then
      raise exception 'Temporary deferral created a coverage hold';
    end if;
    if public.report_qa_vt_candidate_deferral('local-fixture-only', candidate_id, run_id, requested) then
      raise exception 'The same run deferred twice';
    end if;
    claim := public.claim_qa_work('ordinary', candidate_id, pin);
    if claim->>'reason' is distinct from 'queue_empty' then raise exception 'Claim ignored the deadline: %', claim; end if;
    update public.qa_candidates set next_retry_at = now() where id = candidate_id;
    claim := public.claim_qa_work('ordinary', candidate_id, pin);
    if claim->'row'->>'attempts' is distinct from '2' then raise exception 'Due retry was not claimed: %', claim; end if;
    update public.qa_candidates set status = 'running', github_run_id = (501 + n)::text where id = candidate_id;
  end loop;

  if public.report_qa_vt_candidate_deferral('local-fixture-only', candidate_id, '504', now()) is distinct from true then
    raise exception 'Coverage fallback was rejected';
  end if;
  select * into candidate from public.qa_candidates where id = candidate_id;
  if candidate.status is distinct from 'error' or candidate.failure_summary is distinct from coverage_summary
    or candidate.attempts is distinct from 1 or candidate.vt_deferral_count is distinct from 3
    or not exists (select 1 from public.qa_installer_security_holds where sha256 = installer_hash
      and reason = coverage_summary and malicious_verdicts = 0 and released_at is null) then
    raise exception 'Exhaustion did not enter the existing coverage hold path: %', to_jsonb(candidate);
  end if;
  update public.qa_installer_security_holds set verdict_at = now() - interval '1 day',
    recheck_lease = hold_lease, recheck_lease_expires_at = now() + interval '1 minute'
    where sha256 = installer_hash;
  if public.complete_qa_installer_security_recheck('local-fixture-only', installer_hash, hold_lease, 0, 0, 60, now()) is distinct from true then
    raise exception 'Existing daily covered verdict did not release the hold';
  end if;
  if not exists (select 1 from public.qa_candidates where id = candidate_id and status = 'queued' and next_retry_at <= now()) then
    raise exception 'Existing daily covered verdict did not recover the candidate';
  end if;
end;
$$;
rollback;
