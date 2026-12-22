-- Disposable fixture only. Never run this against production.
begin;

do $$
declare
  secret constant text := 'local-fixture-only';
  coverage_summary constant text := 'VirusTotal: awaiting engine coverage, rechecking daily';
  candidate_ids uuid[];
  urls text[];
  hashes text[];
  offer jsonb;
  lease_id uuid;
  request_id text;
  picked integer;
begin
  select array_agg(gen_random_uuid() order by n),array_agg(lpad(to_hex(n),64,'a') order by n),
    array_agg(case n when 10 then 'https://127.0.0.1/installer'
                    else 'https://example.invalid/installer' end order by n)
    into candidate_ids,hashes,urls from generate_series(1,14) n;
  hashes[11]:='7bec66953457f6bc78bce9f0a1dcdde1c4cf2a8f8ac26f73fcecf5738f42f307';
  hashes[13]:=hashes[3];
  insert into public.qa_candidates(id,winget_id,version,architecture,installer_sha256,
    package_profile_sha256,test_level,status,phase,failure_summary,finished_at,enqueued_at,installer_url,installer_file_name,installer_type)
  select candidate_ids[n],case n when 8 then 'custom.fixture' when 9 then 'IntuneGet.Curated.fixture'
    when 13 then 'Fixture.Coverage3' else 'Fixture.Coverage'||n end,
    '1','x64',upper(hashes[n]),repeat(case when n=13 then 'C' else 'B' end,64),'psadt-package',
    case when n in (3,12) then 'error' else 'queued' end,
    case when n in (3,12) then 'scanning_installer' end,
    case n when 3 then coverage_summary when 12 then 'Unrelated failure' end,
    case when n in (3,12) then now()-interval '30 minutes' end,
    now()-make_interval(hours=>n),urls[n],'fixture.exe','exe'
  from generate_series(1,14) n;
  insert into public.qa_installer_security_holds(sha256,malicious_verdicts,next_check_at)
  select distinct hashes[n],case n when 4 then 1 else 0 end,now()+interval '1 day'
  from generate_series(1,14) n;
  insert into public.packaging_jobs(id,qa_candidate_id,status,tenant_id,user_id,
    winget_id,version,display_name,installer_type,installer_url)
  select gen_random_uuid(),candidate_ids[n],'awaiting_qa','fixture-tenant-'||tenant,'fixture-user',
    'Fixture.Coverage'||n,'1','Coverage fixture','exe',urls[n]
  from (values (2,1),(2,2),(3,3),(3,3),(3,3)) as demand(n,tenant);
  insert into public.curated_apps(winget_id,name,publisher) values('Fixture.Coverage6','Coverage fixture','Fixture');
  insert into public.qa_package_blocks(winget_id,version,architecture,installer_sha256,block_code,detail)
    values('Fixture.Coverage6','1','x64',upper(hashes[6]),'user_scope_machine_dependencies','fixture block');
  insert into public.installer_health(cache_key,winget_id,version,architecture,installer_url,expected_sha256,status)
    values('coverage-fixture-quarantine','Fixture.Coverage7','1','x64',urls[7],upper(hashes[7]),'quarantined');
  insert into public.catalog_file_reputation(sha256,status,malicious,suspicious,total_engines) values(hashes[14],'found',0,0,60);
  insert into public.qa_vt_submission_intents(sha256,candidate_id,winget_id,version,architecture,
    manifest_installer_url,execution_installer_url,preflight_cache_key,verified_at,outcome,
    upload_url_reserved_at,upload_reserved_at,analysis_id,analysis_recorded_at)
  values(hashes[5],candidate_ids[5],'Fixture.Coverage5','1','x64',urls[5],urls[5],'prior-upload',
      now(),'submitted',now(),now(),'fixture_analysis',now()),
    (hashes[3],candidate_ids[13],'Fixture.Coverage3','1','x64',urls[13],urls[13],'prior-size-limit',
      now(),'too_large',null,null,null,null);

  update public.qa_vt_request_budget set blocked_until=now()+interval '1 hour' where id=true;
  if public.claim_qa_vt_coverage_upload(secret) ? 'nextCoverage' then
    raise exception 'Coverage offer made under a provider block';
  end if;
  update public.qa_vt_request_budget set blocked_until=null where id=true;
  offer:=public.claim_qa_vt_coverage_upload(secret)->'nextCoverage';
  if offer->>'candidateId' is distinct from candidate_ids[2]::text then
    raise exception 'Distinct customer demand did not win: %',offer;
  end if;
  lease_id:=(offer->>'coverageLease')::uuid;
  begin
    perform public.record_qa_vt_coverage_preflight(secret,gen_random_uuid(),candidate_ids[2],hashes[2],'verified');
    raise exception 'Wrong coverage lease accepted';
  exception when raise_exception then
    if sqlerrm<>'QA coverage preflight lease rejected' then raise;end if;
  end;
  update public.qa_vt_coverage_uploads set lease_expires_at=now()-interval '1 second' where sha256=hashes[2];
  begin
    perform public.record_qa_vt_coverage_preflight(secret,lease_id,candidate_ids[2],hashes[2],'verified');
    raise exception 'Expired coverage lease accepted';
  exception when raise_exception then
    if sqlerrm<>'QA coverage preflight lease rejected' then raise;end if;
  end;
  update public.qa_vt_coverage_uploads set lease_expires_at=now()+interval '1 minute' where sha256=hashes[2];
  update public.packaging_jobs set archived_at=now() where qa_candidate_id=candidate_ids[2];
  insert into public.qa_candidates(winget_id,version,architecture,installer_sha256,package_profile_sha256,
    test_level,status,enqueued_at,installer_url,installer_file_name,installer_type)
  values('Fixture.Coverage2','2','x64',upper(hashes[2]),repeat('D',64),'psadt-package','queued',now(),urls[2],'fixture.exe','exe');
  begin
    perform public.record_qa_vt_coverage_preflight(secret,lease_id,candidate_ids[2],hashes[2],'verified');
    raise exception 'Replaced candidate accepted';
  exception when raise_exception then
    if sqlerrm<>'QA coverage preflight identity rejected' then raise;end if;
  end;

  offer:=public.claim_qa_vt_coverage_upload(secret)->'nextCoverage';
  if offer->>'candidateId' is distinct from candidate_ids[3]::text then
    raise exception 'Current coverage error candidate not selected';
  end if;
  lease_id:=(offer->>'coverageLease')::uuid;
  if public.record_qa_vt_coverage_preflight(secret,lease_id,candidate_ids[3],hashes[3],'verified')
       is distinct from '{"admitted":true}'::jsonb then
    raise exception 'Legacy too-large intent not re-admitted';
  end if;
  if not exists(select 1 from public.qa_vt_submission_intents i where i.sha256=hashes[3]
    and i.candidate_id=candidate_ids[3] and i.outcome='pending'
    and i.preflight_cache_key='qa-vt-coverage:'||lease_id and i.dispatch_started_at is null
    and i.github_run_id is null and i.hash_lookup_reservation_id is null) then
    raise exception 'Coverage intent was bound to dispatch or the old candidate';
  end if;
  begin
    perform public.record_qa_vt_coverage_preflight(secret,lease_id,candidate_ids[3],hashes[3],'verified');
    raise exception 'Consumed coverage lease accepted';
  exception when raise_exception then
    if sqlerrm<>'QA coverage preflight lease rejected' then raise;end if;
  end;

  -- RPCs normally run as separate statements. This fixture uses a single DO
  -- block, so align the synthetic verification stamp for the downstream proof.
  update public.qa_vt_submission_intents set verified_at=statement_timestamp() where sha256=hashes[3];
  request_id:=public.reserve_qa_vt_candidate_request(secret,candidate_ids[3],hashes[3],'hash_lookup')->>'reservationId';
  if request_id is null then raise exception 'Coverage hash lookup denied';end if;
  perform public.record_qa_vt_submission_analysis(secret,candidate_ids[3],hashes[3],request_id,'not_found');
  if public.reserve_qa_vt_candidate_request(secret,candidate_ids[3],hashes[3],'upload_url')->>'reservationId' is null
    or public.reserve_qa_vt_candidate_request(secret,candidate_ids[3],hashes[3],'upload')->>'reservationId' is null then
    raise exception 'Coverage upload flow denied';
  end if;
  perform public.record_qa_vt_submission_analysis(secret,candidate_ids[3],hashes[3],'fixture_analysis','submitted');
  if not exists(select 1 from public.qa_installer_security_holds h where h.sha256=hashes[3]
    and h.released_at is null and h.malicious_verdicts=0 and h.next_check_at<=clock_timestamp()+interval '15 minutes') then
    raise exception 'Successful submission failed to expedite an intact coverage hold';
  end if;

  request_id:=public.reserve_qa_vt_candidate_request(secret,candidate_ids[3],hashes[3],'analysis_lookup')->>'reservationId';
  if request_id is null then raise exception 'Coverage analysis lookup denied';end if;
  perform public.complete_qa_vt_metadata_recheck(secret,request_id::uuid,202);
  if exists(select 1 from public.catalog_file_reputation where sha256=hashes[3]) then
    raise exception 'Pending coverage analysis fabricated a verdict';
  end if;

  -- Only the remaining eligible installer can enter retry accounting. Its
  -- unfinished first offer must age six hours before a replacement lease.
  for picked in 1..5 loop
    offer:=public.claim_qa_vt_coverage_upload(secret)->'nextCoverage';
    if offer->>'candidateId' is distinct from candidate_ids[1]::text then
      raise exception 'Ineligible candidate offered or retry missing: %',offer;
    end if;
    if not exists(select 1 from public.qa_vt_coverage_uploads a where a.sha256=hashes[1]
      and a.attempts=picked and a.lease_expires_at>clock_timestamp()+interval '19 minutes'
      and a.next_attempt_at>clock_timestamp()+interval '5 hours 59 minutes') then
      raise exception 'Coverage lease or retry accounting changed';
    end if;
    update public.qa_vt_coverage_uploads set lease_expires_at=now()-interval '1 second' where sha256=hashes[1];
    if public.claim_qa_vt_coverage_upload(secret) ? 'nextCoverage' then
      raise exception 'An ineligible hash or a premature retry was offered';
    end if;
    update public.qa_vt_coverage_uploads set next_attempt_at=now()-interval '1 second' where sha256=hashes[1];
  end loop;
  if public.claim_qa_vt_coverage_upload(secret) ? 'nextCoverage' then
    raise exception 'Coverage attempt cap ignored';
  end if;

  update public.qa_vt_coverage_uploads set attempts=1 where sha256=hashes[1];
  offer:=public.claim_qa_vt_coverage_upload(secret)->'nextCoverage';
  perform public.record_qa_vt_coverage_preflight(secret,(offer->>'coverageLease')::uuid,
    candidate_ids[1],hashes[1],'integrity_failed');
  update public.qa_vt_coverage_uploads set next_attempt_at=now()-interval '1 second' where sha256=hashes[1];
  if public.claim_qa_vt_coverage_upload(secret) ? 'nextCoverage'
    or exists(select 1 from public.qa_vt_submission_intents i where i.sha256=hashes[1])
    or not exists(select 1 from public.qa_installer_security_holds h where h.sha256=hashes[1] and h.released_at is null) then
    raise exception 'An integrity failure re-entered the queue or affected its hold';
  end if;

  -- Simulate an operator reset solely to check the queued lookup and its cap.
  update public.qa_vt_coverage_uploads set terminal_outcome=null,attempts=1 where sha256=hashes[1];
  update public.qa_vt_requests set reserved_at=reserved_at-interval '2 minutes' where sha256=hashes[3];
  offer:=public.claim_qa_vt_coverage_upload(secret)->'nextCoverage';
  perform public.record_qa_vt_coverage_preflight(secret,(offer->>'coverageLease')::uuid,
    candidate_ids[1],hashes[1],'verified');
  update public.qa_vt_submission_intents set verified_at=statement_timestamp() where sha256=hashes[1];
  for picked in 1..2 loop
    request_id:=public.reserve_qa_vt_candidate_request(secret,candidate_ids[1],hashes[1],'hash_lookup')->>'reservationId';
    if request_id is null then raise exception 'Queued coverage hash lookup denied';end if;
    perform public.complete_qa_vt_metadata_recheck(secret,request_id::uuid,0);
  end loop;
  begin
    perform public.reserve_qa_vt_candidate_request(secret,candidate_ids[1],hashes[1],'hash_lookup');
    raise exception 'Queued coverage lookup cap ignored';
  exception when raise_exception then
    if sqlerrm<>'QA coverage lookup budget exhausted' then raise;end if;
  end;

end;
$$;

do $$
declare
  secret constant text := 'local-fixture-only';
  first_id uuid := gen_random_uuid();
  second_id uuid := gen_random_uuid();
  preflight_id uuid := gen_random_uuid();
  offered jsonb;
begin
  insert into public.qa_candidates(id,winget_id,version,architecture,installer_sha256,
    package_profile_sha256,test_level,status,phase,finished_at,dispatched_at,
    github_run_id,attempts,installer_url,installer_file_name,installer_type)
  select id,app,'1','x64',repeat(ch,64),repeat('B',64),'psadt-package','error','publishing',now(),
    now()-interval '1 hour','123',1,'https://example.invalid/fixture.exe','fixture.exe','exe'
  from (values (first_id,'Fixture.LegacyFirst','1'),(second_id,'Fixture.LegacySecond','2'),
               (preflight_id,'Fixture.LegacyPreflight','3')) as f(id,app,ch);
  insert into public.qa_vt_submission_intents(sha256,candidate_id,winget_id,version,architecture,
    manifest_installer_url,execution_installer_url,preflight_cache_key,verified_at,
    dispatch_started_at,dispatch_attempt,profile_sha256,github_run_id)
  select lower(installer_sha256),id,winget_id,version,architecture,installer_url,installer_url,
    'qa-vt-terminal:fixture',case when id=first_id then now()-interval '2 hours' else now()-interval '1 hour' end,
    dispatched_at,attempts,package_profile_sha256,github_run_id
  from public.qa_candidates where id in (first_id,second_id);
  offered:=public.claim_qa_vt_metadata_recheck(secret,true)->'nextSubmission';
  if offered->>'candidateId' is distinct from first_id::text then raise exception 'First legacy offer incorrect';end if;
  offered:=public.claim_qa_vt_metadata_recheck(secret,true)->'nextSubmission';
  if offered->>'candidateId' is distinct from second_id::text then raise exception 'Legacy submissions did not rotate';end if;

  insert into public.qa_vt_metadata_rechecks(candidate_id,sha256,profile_sha256,run_id,retry_at,last_http_status)
  values(preflight_id,repeat('3',64),repeat('B',64),'123',now(),404);
  offered:=public.claim_qa_vt_metadata_recheck(secret,true)->'nextPreflight';
  if offered->>'candidateId' is distinct from preflight_id::text
    or not exists(select 1 from public.qa_vt_metadata_rechecks
      where candidate_id=preflight_id and preflight_lease_expires_at>clock_timestamp()+interval '19 minutes') then
    raise exception 'Terminal preflight did not receive a 20-minute lease';
  end if;


  -- The legacy publishing-phase offer must still record its preflight
  -- independently of the coverage-intent path.
  if public.record_qa_vt_terminal_preflight(secret,(offered->>'preflightLease')::uuid,
    preflight_id,repeat('3',64),'verified') is distinct from '{"admitted":true}'::jsonb then
    raise exception 'Existing publishing terminal preflight could not record its evidence';
  end if;
  if public.qa_vt_submission_identity(preflight_id,repeat('3',64)) is distinct from true
    or not exists(select 1 from public.qa_vt_metadata_rechecks
      where candidate_id=preflight_id and preflight_completed_at is not null) then
    raise exception 'Existing publishing terminal preflight lost its evidence or submission identity';
  end if;
  -- Terminal admission is publishing-only, including candidates with preflight evidence.
  update public.qa_candidates set phase='scanning_installer',
    failure_summary='VirusTotal: awaiting engine coverage, rechecking daily' where id=preflight_id;
  insert into public.qa_installer_security_holds(sha256,malicious_verdicts) values(repeat('3',64),0);
  if public.qa_vt_submission_identity(preflight_id,repeat('3',64)) is distinct from false then
    raise exception 'Scanning candidate retained publishing terminal admission';
  end if;
end;
$$;

set local role anon;
do $$
begin
  begin
    perform 1 from public.qa_vt_coverage_uploads;
    raise exception 'Anon can read coverage leases';
  exception when insufficient_privilege then null;end;
  begin
    perform public.claim_qa_vt_coverage_upload('bad-secret');
    raise exception 'Anon claimed coverage without the secret';
  exception when insufficient_privilege then
    if sqlerrm<>'QA authentication rejected' then raise;end if;
  end;
  begin
    perform public.record_qa_vt_coverage_preflight('bad-secret',null,null,null,null);
    raise exception 'Anon recorded coverage without the secret';
  exception when insufficient_privilege then
    if sqlerrm<>'QA authentication rejected' then raise;end if;
  end;
end;
$$;

set local role authenticated;
do $$
begin
  begin
    perform 1 from public.qa_vt_coverage_uploads;
    raise exception 'Authenticated role can read coverage leases';
  exception when insufficient_privilege then null;end;
  begin
    perform public.claim_qa_vt_coverage_upload('bad-secret');
    raise exception 'Authenticated role claimed without the secret';
  exception when insufficient_privilege then null;end;
  begin
    perform public.record_qa_vt_coverage_preflight('bad-secret',null,null,null,null);
    raise exception 'Authenticated role recorded without the secret';
  exception when insufficient_privilege then null;end;
end;
$$;
rollback;
