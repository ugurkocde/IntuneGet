-- Disposable fixture only. All fixture changes roll back.
begin;

do $$
declare
  secret constant text := 'local-fixture-only';
  no_work constant jsonb := '{"stop":"no_eligible_work"}';
  fixture_url constant text := 'https://example.invalid/fixture.exe';
  profile constant text := repeat('B',64);
  coverage_id uuid := gen_random_uuid();
  terminal_id uuid := gen_random_uuid();
  preflight_id uuid := gen_random_uuid();
  metadata_id uuid := gen_random_uuid();
  runner_id uuid := gen_random_uuid();
  last_runner_id uuid := gen_random_uuid();
  hold_lease uuid := gen_random_uuid();
  coverage_hash constant text := repeat('a',64);
  terminal_hash constant text := repeat('b',64);
  preflight_hash constant text := repeat('c',64);
  metadata_hash constant text := repeat('d',64);
  runner_hash constant text := repeat('e',64);
  last_runner_hash constant text := repeat('2',64);
  held_hash constant text := repeat('f',64);
  filler_hash constant text := repeat('1',64);
  offer jsonb;
  cursor_lane text;
  reservation jsonb;
  lookup_id text;
begin
  insert into public.qa_candidates(id,winget_id,version,architecture,installer_sha256,
    package_profile_sha256,test_level,status,phase,finished_at,dispatched_at,
    github_run_id,attempts,enqueued_at,installer_url,installer_file_name,installer_type)
  select id,'Fixture.Budget'||suffix,'1','x64',sha,profile,'psadt-package',status,
    case when status='error' then 'publishing' end,
    case when status='error' then now()-interval '30 minutes' end,
    now()-interval '2 hours','123',1,now()-interval '3 hours',fixture_url,'fixture.exe','exe'
  from (values (coverage_id,'Coverage',coverage_hash,'queued'),
    (terminal_id,'Terminal',terminal_hash,'error'),
    (preflight_id,'Preflight',preflight_hash,'error'),
    (metadata_id,'Metadata',metadata_hash,'error'),
    (runner_id,'Runner',runner_hash,'running'),
    (last_runner_id,'LastRunner',last_runner_hash,'running')) as f(id,suffix,sha,status);

  insert into public.qa_installer_security_holds(sha256,malicious_verdicts,next_check_at,
    recheck_lease,recheck_lease_expires_at)
  values(coverage_hash,0,now()+interval '1 day',null,null),
    (held_hash,1,now()+interval '1 day',hold_lease,now()+interval '10 minutes');

  insert into public.qa_vt_submission_intents(sha256,candidate_id,winget_id,version,architecture,
    manifest_installer_url,execution_installer_url,preflight_cache_key,verified_at,
    dispatch_started_at,dispatch_attempt,profile_sha256,github_run_id)
  select terminal_hash,id,winget_id,version,architecture,installer_url,installer_url,
    'qa-vt-terminal:fixture',now()-interval '1 hour',dispatched_at,attempts,profile,github_run_id
  from public.qa_candidates where id=terminal_id;

  -- Expired rows must not count toward the claim cutoff.
  insert into public.qa_vt_requests(sha256,operation,reserved_at)
  select filler_hash,'hash_lookup',now()-interval '1 hour' from generate_series(1,293);
  insert into public.qa_vt_requests(sha256,operation,reserved_at)
  values(filler_hash,'hash_lookup',now()-interval '25 hours');

  offer := public.claim_qa_vt_coverage_upload(secret)->'nextCoverage';
  if offer->>'candidateId' is distinct from coverage_id::text then
    raise exception 'Coverage offer missing at 293 requests: %',offer;
  end if;
  if public.record_qa_vt_coverage_preflight(secret,(offer->>'coverageLease')::uuid,
    coverage_id,coverage_hash,'verified') is distinct from '{"admitted":true}'::jsonb then
    raise exception 'Coverage preflight did not admit the fixture';
  end if;
  offer := public.claim_qa_vt_metadata_recheck(secret,true)->'nextSubmission';
  if offer->>'candidateId' is distinct from terminal_id::text then
    raise exception 'Terminal submission offer missing at 293 requests: %',offer;
  end if;

  insert into public.qa_vt_metadata_rechecks(candidate_id,sha256,profile_sha256,run_id,retry_at,last_http_status)
  values(preflight_id,preflight_hash,profile,'123',now(),404);
  offer := public.claim_qa_vt_metadata_recheck(secret,true)->'nextPreflight';
  if offer->>'candidateId' is distinct from preflight_id::text then
    raise exception 'Terminal preflight offer missing at 293 requests: %',offer;
  end if;
  update public.qa_vt_metadata_rechecks set preflight_lease=null,preflight_lease_expires_at=null,
    preflight_attempts=0 where candidate_id=preflight_id;
  update public.qa_vt_coverage_uploads set next_attempt_at=now(),lease_expires_at=null
    where sha256=coverage_hash;

  -- Match the verification timestamp to this DO statement, as in the coverage fixture.
  update public.qa_vt_submission_intents set verified_at=statement_timestamp() where sha256=coverage_hash;
  reservation := public.reserve_qa_vt_candidate_request(secret,coverage_id,coverage_hash,'hash_lookup');
  lookup_id := reservation->>'reservationId';
  if lookup_id is null then raise exception 'Coverage lookup denied below 300: %',reservation; end if;
  perform public.record_qa_vt_submission_analysis(secret,coverage_id,coverage_hash,lookup_id,'not_found');

  if public.claim_qa_vt_coverage_upload(secret) is distinct from no_work then
    raise exception 'Coverage offered new work at 294 requests';
  end if;
  -- Test both cursor orders. Neither a submission nor a preflight may be offered.
  foreach cursor_lane in array array['metadata','public'] loop
    update public.qa_vt_claim_lane set last_lane=cursor_lane where id=true;
    if public.claim_qa_vt_metadata_recheck(secret,true) is distinct from no_work then
      raise exception 'Public lane offered new work at 294 requests with cursor %',cursor_lane;
    end if;
  end loop;

  update public.qa_vt_claim_lane set last_lane='metadata' where id=true;
  insert into public.qa_vt_metadata_rechecks(candidate_id,sha256,profile_sha256,run_id,retry_at)
  values(metadata_id,metadata_hash,profile,'123',now());
  offer := public.claim_qa_vt_metadata_recheck(secret,true);
  if offer->>'candidateId' is distinct from metadata_id::text or offer->>'reservationId' is null then
    raise exception 'Public cutoff suppressed ordinary metadata work: %',offer;
  end if;

  insert into public.qa_vt_requests(sha256,operation,reserved_at)
  select filler_hash,'hash_lookup',now()-interval '1 hour' from generate_series(1,4);
  reservation := public.reserve_qa_vt_candidate_request(secret,runner_id,held_hash,'hash_lookup',hold_lease);
  if reservation->>'reservationId' is null then
    raise exception 'Held recheck denied at 299 requests: %',reservation;
  end if;
  update public.qa_installer_security_holds set recheck_lease=gen_random_uuid()
    where sha256=held_hash returning recheck_lease into hold_lease;
  reservation := public.reserve_qa_vt_candidate_request(secret,runner_id,held_hash,'hash_lookup',hold_lease);
  if reservation->'reservationId' is distinct from 'null'::jsonb
    or (reservation->>'retryAt')::timestamptz is distinct from now()+interval '23 hours' then
    raise exception 'Held recheck did not stop with retryAt at 300 requests: %',reservation;
  end if;

  reservation := public.reserve_qa_vt_candidate_request(secret,coverage_id,coverage_hash,'hash_lookup');
  if reservation->'reservationId' is distinct from 'null'::jsonb
    or (reservation->>'retryAt')::timestamptz is distinct from now()+interval '23 hours' then
    raise exception 'Queued coverage lookup did not stop with retryAt at 300 requests: %',reservation;
  end if;
  reservation := public.reserve_qa_vt_candidate_request(secret,terminal_id,terminal_hash,'hash_lookup');
  if reservation->'reservationId' is distinct from 'null'::jsonb
    or (reservation->>'retryAt')::timestamptz is distinct from now()+interval '23 hours' then
    raise exception 'Terminal lookup did not stop with retryAt at 300 requests: %',reservation;
  end if;

  -- Keep the real 404 proof fresh, but clear the four-per-minute limiter so
  -- the next two calls exercise only the rolling-day cap.
  update public.qa_vt_requests set reserved_at=now()-interval '2 minutes'
    where reserved_at>now()-interval '1 minute';
  if public.reserve_qa_vt_candidate_request(secret,coverage_id,coverage_hash,'upload_url')->>'reservationId' is null
    or public.reserve_qa_vt_candidate_request(secret,coverage_id,coverage_hash,'upload')->>'reservationId' is null then
    raise exception 'In-progress upload could not finish above the background cap';
  end if;
  perform public.record_qa_vt_submission_analysis(secret,coverage_id,coverage_hash,'fixture_analysis','submitted');
  update public.qa_vt_submission_intents set analysis_recorded_at=now()-interval '11 minutes'
    where sha256=coverage_hash;
  update public.qa_vt_claim_lane set last_lane='metadata' where id=true;
  offer := public.claim_qa_vt_metadata_recheck(secret,true)->'nextAnalysis';
  if offer->>'candidateId' is distinct from coverage_id::text then
    raise exception 'Public cutoff suppressed existing analysis work: %',offer;
  end if;
  reservation := public.reserve_qa_vt_candidate_request(secret,coverage_id,coverage_hash,'analysis_lookup');
  if reservation->'reservationId' is distinct from 'null'::jsonb or reservation->>'retryAt' is null then
    raise exception 'Background analysis lookup did not honor the 300 request cap: %',reservation;
  end if;

  if public.reserve_qa_vt_candidate_request(secret,runner_id,runner_hash,'hash_lookup')->>'reservationId' is null then
    raise exception 'Dispatch could not use its reserved budget above 300 requests';
  end if;
  insert into public.qa_vt_requests(sha256,operation,reserved_at)
  select filler_hash,'hash_lookup',now()-interval '1 hour' from generate_series(1,146);
  if public.qa_vt_candidate_lookup_retry_at(last_runner_hash) is not null
    or public.reserve_qa_vt_candidate_request(secret,last_runner_id,last_runner_hash,'hash_lookup')->>'reservationId' is null then
    raise exception 'Dispatch could not take the 450th slot';
  end if;
  reservation := public.reserve_qa_vt_candidate_request(secret,last_runner_id,last_runner_hash,'hash_lookup');
  if reservation->'reservationId' is distinct from 'null'::jsonb
    or (reservation->>'retryAt')::timestamptz is distinct from now()+interval '23 hours'
    or public.qa_vt_candidate_lookup_retry_at(last_runner_hash) is distinct from now()+interval '23 hours'
    or (select count(*) from public.qa_vt_requests where reserved_at>now()-interval '24 hours') <> 450 then
    raise exception 'Dispatch daily budget changed from 450: %',reservation;
  end if;
end;
$$;

rollback;
