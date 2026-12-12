-- Disposable PostgreSQL fixture only. All fixture changes roll back.
begin;
truncate public.qa_vt_upload_url_recovery_grants,public.qa_vt_requests,
  public.qa_vt_submission_intents,public.qa_vt_metadata_rechecks,
  public.qa_vt_dependency_rechecks,public.qa_installer_security_holds;
update public.qa_vt_request_budget set blocked_until=null where id=true;
do $$
declare
  runner uuid := '83900000-0000-4000-8000-000000000001';
  held uuid := '83900000-0000-4000-8000-000000000002';
  terminal uuid := '83900000-0000-4000-8000-000000000003';
  secret constant text := 'local-fixture-only';
  held_hash text := repeat('a',64);
  runner_hash text := repeat('b',64);
  metadata_hash text := repeat('c',64);
  dep_hash text := repeat('D',64);
  filler_hash text := repeat('e',64);
  dep jsonb;
  canonical text;
  profile text;
  held_lease uuid;
  reservation jsonb;
begin
  dep := jsonb_build_object('order',1,'packageIdentifier','Fixture.Dependency',
    'version','1','architecture','x64','sha256',dep_hash);
  canonical := jsonb_build_object('app',jsonb_build_object('wingetId','Fixture.Terminal',
    'version','1','architecture','x64'),'installer',jsonb_build_object('sha256',metadata_hash,
    'packageDependencies',jsonb_build_array(dep)))::text;
  profile := upper(encode(extensions.digest(canonical,'sha256'),'hex'));
  insert into public.qa_candidates(id,winget_id,version,architecture,status,test_level,
    installer_sha256,priority,next_retry_at)
  values(runner,'Fixture.Runner','1','x64','running','psadt-package',runner_hash,1,now()),
    (held,'Fixture.Held','1','x64','error','psadt-package',held_hash,1,now());
  insert into public.qa_candidates(id,winget_id,version,architecture,status,test_level,
    installer_sha256,package_profile_sha256,github_run_id,phase,finished_at,dispatched_at,
    enqueued_at,attempts,installer_url,test_config)
  values(terminal,'Fixture.Terminal','1','x64','error','psadt-package',metadata_hash,
    profile,'839','publishing',now()-interval '1 hour',now()-interval '2 hours',
    now()-interval '3 hours',1,'https://example.invalid/fixture.exe',
    jsonb_build_object('packageProfileCanonicalJson',canonical,'packageDependencies',
      jsonb_build_array(dep || jsonb_build_object('installerSha256',dep_hash,
        'installerUrl','https://example.invalid/dependency.exe'))));
  insert into public.packaging_jobs(id,qa_candidate_id,status)
  values(gen_random_uuid(),terminal,'awaiting_qa');
  insert into public.qa_dependency_execution_receipts(candidate_id,run_id,run_attempt,
    profile_sha256,content_sha256,source_commit,receipt_sha256,lifecycle_outcome,receipt,recorded_at)
  values(terminal,'839',1,profile,repeat('F',64),repeat('a',40),repeat('B',64),'Passed',
    jsonb_build_object('sha256',repeat('B',64),'packageContentSha256',repeat('F',64),
      'entries',jsonb_build_array(dep || '{"classification":"installed","exitCode":0}'::jsonb)),
    now()-interval '90 minutes');
  if public.admit_qa_vt_dependency_rechecks(secret) <> 1 then
    raise exception 'Fixture dependency was not admitted';
  end if;
  insert into public.qa_vt_metadata_rechecks(candidate_id,sha256,profile_sha256,run_id,retry_at)
  values(terminal,metadata_hash,profile,'839',now()-interval '1 minute');
  insert into public.qa_installer_security_holds(sha256,malicious_verdicts,first_held_at,verdict_at,next_check_at)
  values(held_hash,1,now()-interval '10 days',now()-interval '10 days',now()-interval '1 day');

  -- The 300th most recent row expires in 23 hours. The oldest expires in two.
  insert into public.qa_vt_requests(sha256,operation,reserved_at)
  select filler_hash,'hash_lookup',now()-interval '1 hour' from generate_series(1,300);
  insert into public.qa_vt_requests(sha256,operation,reserved_at)
  values(filler_hash,'hash_lookup',now()-interval '22 hours'),
    (filler_hash,'hash_lookup',now()-interval '25 hours');
  held_lease := (public.claim_qa_installer_security_rechecks(secret,runner,1)->0->>'lease')::uuid;
  if held_lease is null then raise exception 'Fixture held installer was not leased'; end if;
  reservation := public.reserve_qa_vt_candidate_request(secret,runner,held_hash,'hash_lookup',held_lease);
  if reservation->'reservationId' is distinct from 'null'::jsonb then
    raise exception 'Held recheck spent candidate headroom above 300 reservations';
  end if;
  if (reservation->>'retryAt')::timestamptz is distinct from now()+interval '23 hours' then
    raise exception 'Recheck retry did not wait for the ledger to drop below 300';
  end if;
  delete from public.qa_vt_requests where reserved_at=now()-interval '22 hours';
  reservation := public.claim_qa_vt_metadata_recheck(secret,false);
  if reservation->'reservationId' is distinct from 'null'::jsonb then
    raise exception 'Metadata recheck spent candidate headroom at 300 reservations';
  end if;
  update public.qa_vt_metadata_rechecks set retry_at=now()-interval '1 minute' where candidate_id=terminal;
  reservation := public.claim_qa_vt_metadata_recheck(secret);
  if reservation->'reservationId' is distinct from 'null'::jsonb then
    raise exception 'Hosted metadata recheck spent candidate headroom at 300 reservations';
  end if;
  reservation := public.claim_qa_vt_dependency_recheck(secret);
  if reservation->'reservationId' is distinct from 'null'::jsonb then
    raise exception 'Dependency recheck spent candidate headroom at 300 reservations';
  end if;
  if (select count(*) from public.qa_vt_requests where reserved_at>now()-interval '24 hours') <> 300 then
    raise exception 'Denied recheck wrote a reservation';
  end if;
  if public.reserve_qa_vt_candidate_request(secret,runner,runner_hash,'hash_lookup')->>'reservationId' is null then
    raise exception 'Candidate could not use reserved headroom';
  end if;

  -- From 299, a recheck can take the 300th slot. Age the successful requests
  -- between attempts so each lane independently reaches the same boundary.
  delete from public.qa_vt_requests where candidate_id=runner;
  delete from public.qa_vt_requests where id=(select id from public.qa_vt_requests
    where reserved_at=now()-interval '1 hour' limit 1);
  reservation := public.reserve_qa_vt_candidate_request(secret,runner,held_hash,'hash_lookup',held_lease);
  if reservation->>'reservationId' is null then raise exception 'Held recheck denied at 299'; end if;
  update public.qa_vt_requests set reserved_at=now()-interval '25 hours'
    where id=(reservation->>'reservationId')::uuid;
  update public.qa_vt_metadata_rechecks set retry_at=now()-interval '1 minute' where candidate_id=terminal;
  reservation := public.claim_qa_vt_metadata_recheck(secret,false);
  if reservation->>'reservationId' is null then raise exception 'Metadata recheck denied at 299'; end if;
  update public.qa_vt_requests set reserved_at=now()-interval '25 hours'
    where id=(reservation->>'reservationId')::uuid;
  update public.qa_vt_dependency_rechecks set retry_at=now()-interval '1 minute' where sha256=lower(dep_hash);
  reservation := public.claim_qa_vt_dependency_recheck(secret);
  if reservation->>'reservationId' is null then raise exception 'Dependency recheck denied at 299'; end if;

  insert into public.qa_vt_requests(sha256,operation,reserved_at)
  select filler_hash,'hash_lookup',now()-interval '1 hour' from generate_series(1,149);
  if public.reserve_qa_vt_candidate_request(secret,runner,runner_hash,'hash_lookup')->>'reservationId' is null then
    raise exception 'Candidate could not take the 450th slot';
  end if;
  reservation := public.reserve_qa_vt_candidate_request(secret,runner,runner_hash,'hash_lookup');
  if reservation->'reservationId' is distinct from 'null'::jsonb
    or (select count(*) from public.qa_vt_requests where reserved_at>now()-interval '24 hours') <> 450 then
    raise exception 'Candidate daily budget changed from 450';
  end if;
end;
$$;
rollback;
