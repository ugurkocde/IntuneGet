-- Disposable fixture only. Never execute against production.
begin;
create temporary table qa_dependency_entry_calls(candidate_id uuid);
alter function public.qa_vt_installed_dependency_entries(uuid) rename to qa_vt_installed_dependency_entries_orig;
create function public.qa_vt_installed_dependency_entries(p_candidate_id uuid)
returns table(run_id text,run_attempt integer,profile_sha256 text,sha256 text,package_identifier text,dep_order integer)
language plpgsql volatile set search_path='' as $$
begin
  if not exists(select 1 from public.qa_dependency_execution_receipts r
    join public.qa_candidates c on c.id=r.candidate_id and c.github_run_id=r.run_id
    where c.id=p_candidate_id) then raise exception 'ADMISSION_UNBOUNDED';end if;
  insert into pg_temp.qa_dependency_entry_calls values(p_candidate_id);
  return query select * from public.qa_vt_installed_dependency_entries_orig(p_candidate_id);
end;
$$;
-- Recompile the unchanged admission body against the instrumented validator.
do $$ begin execute pg_get_functiondef('public.admit_qa_vt_dependency_rechecks(text)'::regprocedure);end $$;
do $$
declare cid uuid := '80100000-0000-4000-8000-000000000001';
  canonical text := '{"app":{"wingetId":"Fixture.App","version":"1.0","architecture":"x64"},"toolchain":{"packagerCommit":"dddddddddddddddddddddddddddddddddddddddd"},"installer":{"sha256":"EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE","packageDependencies":[{"order":1,"packageIdentifier":"Microsoft.VCRedist.2015+.x64","version":"14.51.36247.0","architecture":"x64","sha256":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}]}}';
  profile text; content text:=repeat('C',64); r jsonb; bad jsonb; preimage text;
  claim jsonb; field text; saved jsonb; before_count integer;
  cid2 uuid:='80100000-0000-4000-8000-000000000002'; r2 jsonb;
begin
  if exists(select 1 from public.qa_candidates where id=cid) then raise exception 'Fixture identity unavailable';end if;
  profile := upper(encode(extensions.digest(canonical,'sha256'),'hex'));
  insert into public.qa_candidates(id,winget_id,version,architecture,status,test_level,github_run_id,
    installer_sha256,package_profile_sha256,test_config,dispatched_at,enqueued_at,attempts)
  values(cid,'Fixture.App','1.0','x64','running','psadt-package','123',repeat('E',64),profile,
    jsonb_build_object('packageProfileCanonicalJson',canonical),now()-interval '1 hour',now()-interval '2 hours',1);
  insert into public.packaging_jobs(id,qa_candidate_id,status) values(gen_random_uuid(),cid,'awaiting_qa');
  -- A literal compact preimage independently specifies the wire format.
  preimage := '{"schemaVersion":1,"status":"recorded","candidateId":"80100000-0000-4000-8000-000000000001","executionContext":"LocalSystem","testId":"github-123-1","runId":"123","runAttempt":1,"sourceCommit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","packageProfileSha256":"'||profile||'","packageContentSha256":"'||content||'","packagerCommit":"dddddddddddddddddddddddddddddddddddddddd","entries":[{"order":1,"packageIdentifier":"Microsoft.VCRedist.2015+.x64","version":"14.51.36247.0","architecture":"x64","sha256":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","exitCode":0,"classification":"installed"}]}';
  r := preimage::jsonb || jsonb_build_object('sha256',upper(encode(extensions.digest(preimage,'sha256'),'hex')));

  update public.qa_candidates set test_config=test_config||jsonb_build_object('packageDependencies',jsonb_build_array(jsonb_build_object(
    'order',1,'packageIdentifier','Microsoft.VCRedist.2015+.x64','version','14.51.36247.0','architecture','x64',
    'installerSha256',repeat('A',64),'installerUrl','https://download.microsoft.com/fixture.exe'))) where id=cid;
  if not public.record_qa_dependency_receipt('local-fixture-only',cid,'123',1,content,r,'Passed') then raise exception 'Receipt rejected';end if;
  -- One DO block has one statement timestamp; advance fixture chronology only.
  update public.qa_dependency_execution_receipts set recorded_at=now()-interval '2 seconds' where candidate_id=cid;
  update public.qa_candidates set status='error',phase='publishing',finished_at=now()-interval '1 second' where id=cid;
  -- Two authentic attempts for this run must validate once and select the latest.
  update public.qa_candidates set status='running',finished_at=null where id=cid;
  preimage:=replace(replace(preimage,'"runAttempt":1','"runAttempt":2'),'"testId":"github-123-1"','"testId":"github-123-2"');
  r2:=preimage::jsonb||jsonb_build_object('sha256',upper(encode(extensions.digest(preimage,'sha256'),'hex')));
  if not public.record_qa_dependency_receipt('local-fixture-only',cid,'123',2,content,r2,'Passed') then raise exception 'Second attempt rejected';end if;
  update public.qa_dependency_execution_receipts set recorded_at=now()-interval '2 seconds' where candidate_id=cid;
  update public.qa_candidates set status='error',phase='publishing',finished_at=now()-interval '1 second' where id=cid;
  for before_count in 1..50 loop
    insert into public.qa_candidates(id,winget_id,version,architecture,status,phase,test_level,github_run_id,
      installer_sha256,package_profile_sha256,test_config,dispatched_at,enqueued_at,finished_at,attempts)
    select ('80200000-0000-4000-8000-'||lpad(before_count::text,12,'0'))::uuid,winget_id,version,architecture,status,phase,test_level,
      '9'||before_count::text,installer_sha256,package_profile_sha256,test_config,dispatched_at,enqueued_at,finished_at,attempts
      from public.qa_candidates where id=cid;
    insert into public.packaging_jobs(id,qa_candidate_id,status)
      values(gen_random_uuid(),('80200000-0000-4000-8000-'||lpad(before_count::text,12,'0'))::uuid,'awaiting_qa');
  end loop;
  -- A receipt for a former run must not reach validation for the current run.
  insert into public.qa_candidates(id,winget_id,version,architecture,status,phase,test_level,github_run_id,
    installer_sha256,package_profile_sha256,test_config,dispatched_at,enqueued_at,finished_at,attempts)
    select cid2,winget_id,version,architecture,status,phase,test_level,'456',installer_sha256,package_profile_sha256,
      test_config,dispatched_at,enqueued_at,finished_at,attempts from public.qa_candidates where id=cid;
  insert into public.packaging_jobs(id,qa_candidate_id,status) values(gen_random_uuid(),cid2,'awaiting_qa');
  insert into public.qa_dependency_execution_receipts
    select (jsonb_populate_record(null::public.qa_dependency_execution_receipts,to_jsonb(e)||jsonb_build_object('candidate_id',cid2))).*
    from public.qa_dependency_execution_receipts e where candidate_id=cid and run_attempt=1;
  if public.admit_qa_vt_dependency_rechecks('local-fixture-only')<>1 then raise exception 'Current receipt not admitted';end if;
  if (select count(*) from pg_temp.qa_dependency_entry_calls)<>1
    or exists(select 1 from pg_temp.qa_dependency_entry_calls where candidate_id<>cid)
    then raise exception 'Validation escaped current receipt candidates';end if;
  if (select count(*) from public.qa_vt_dependency_demands where candidate_id=cid)<>1
    or not exists(select 1 from public.qa_vt_dependency_demands where candidate_id=cid and run_attempt=2)
    then raise exception 'Latest receipt attempt not selected exactly once';end if;
  delete from public.qa_dependency_execution_receipts;
  truncate pg_temp.qa_dependency_entry_calls;
  if public.admit_qa_vt_dependency_rechecks('local-fixture-only')<>0
    or exists(select 1 from pg_temp.qa_dependency_entry_calls) then raise exception 'Empty receipt set performed validation';end if;
end;
$$;
rollback;

begin;
do $$
declare
  candidate_id uuid;
  app text;
  dependency_hash text;
  installer_hash text := repeat('E',64);
  content_hash text := repeat('C',64);
  receipt_hash text := repeat('D',64);
  profile_hash text;
  run_id text;
  dependency jsonb;
  canonical text;
  claim jsonb;
  expected_state text;
  queue_row public.qa_vt_dependency_rechecks%rowtype;
begin
  -- These persisted demands were admitted during the original passes. They
  -- now have old receipts and their original lookup budgets are exhausted.
  for n in 1..27 loop
    candidate_id := gen_random_uuid();
    app := 'Reopen.Fixture' || n;
    dependency_hash := lpad(to_hex(n),64,'0');
    run_id := (1000+n)::text;
    dependency := jsonb_build_object('order',1,'packageIdentifier','Fixture.Dependency',
      'version','1.0','architecture','x64','sha256',upper(dependency_hash));
    canonical := jsonb_build_object('app',jsonb_build_object('wingetId',app,'version','1.0','architecture','x64'),
      'installer',jsonb_build_object('sha256',installer_hash,'packageDependencies',jsonb_build_array(dependency)))::text;
    profile_hash := upper(encode(extensions.digest(canonical,'sha256'),'hex'));

    insert into public.qa_candidates(id,winget_id,version,architecture,status,test_level,phase,github_run_id,
      installer_sha256,package_profile_sha256,test_config,dispatched_at,enqueued_at,finished_at,attempts)
    values(candidate_id,app,'1.0','x64','passed','psadt-package','publishing',run_id,installer_hash,profile_hash,
      jsonb_build_object('packageProfileCanonicalJson',canonical,'packageDependencies',jsonb_build_array(
        dependency || jsonb_build_object('installerSha256',upper(dependency_hash),'installerUrl','https://example.test/fixture.exe'))),
      now()-interval '31 days',now()-interval '32 days',now()-interval '30 days',1);
    insert into public.qa_package_results(package_profile_sha256,winget_id,tested_version,architecture,installer_sha256,
      github_run_id,outcome,tested_at_utc)
    values(profile_hash,app,'1.0','x64',installer_hash,run_id,case when n=27 then 'Failed' else 'Passed' end,
      now()-interval '30 days');
    insert into public.packaging_jobs(id,qa_candidate_id,status)
    values(gen_random_uuid(),candidate_id,case when n=23 then 'failed' else 'awaiting_qa' end);

    insert into public.qa_dependency_execution_receipts(candidate_id,run_id,run_attempt,profile_sha256,
      content_sha256,source_commit,receipt_sha256,lifecycle_outcome,receipt,recorded_at)
    values(candidate_id,run_id,1,profile_hash,content_hash,repeat('a',40),receipt_hash,'Passed',
      jsonb_build_object('sha256',receipt_hash,'packageContentSha256',content_hash,'entries',jsonb_build_array(
        dependency || jsonb_build_object('exitCode',0,'classification','installed'))),now()-interval '30 days 1 minute');
    insert into public.qa_vt_dependency_demands(candidate_id,run_id,run_attempt,profile_sha256,sha256,package_identifier,dep_order)
    values(candidate_id,run_id,1,profile_hash,dependency_hash,'Fixture.Dependency',1);
    if n=26 then
      update public.qa_candidates set github_run_id='2000' where id=candidate_id;
      update public.qa_package_results set github_run_id='2000' where package_profile_sha256=profile_hash;
    end if;
    insert into public.qa_vt_dependency_rechecks(sha256,state,first_queued_at,retry_at,attempts,
      lease,lease_expires_at,reservation_id,last_http_status)
    values(dependency_hash,case n when 24 then 'escalated' when 25 then 'not_found' else 'resolved' end,
      now()-interval '30 days'+n*interval '1 second',now()+interval '1 day',6,
      gen_random_uuid(),now()+interval '1 day',gen_random_uuid(),case when n=25 then 404 else 200 end);
    insert into public.catalog_file_reputation(sha256,status,malicious,suspicious,total_engines,engine_count_version,
      analyzed_at,checked_at,retry_after)
    values(dependency_hash,'found',0,0,70,2,now()-interval '9 days',
      now()-case when n in (2,22) then interval '1 day' else interval '8 days' end,
      now()+case when n in (1,22) then interval '1 day' else -interval '1 day' end);
  end loop;

  if public.admit_qa_vt_dependency_rechecks('local-fixture-only')<>0 then
    raise exception 'Reopening changed the number of demands written';
  end if;
  for n in 1..27 loop
    select * into strict queue_row from public.qa_vt_dependency_rechecks where sha256=lpad(to_hex(n),64,'0');
    expected_state := case when n<=20 then 'pending' when n=24 then 'escalated'
      when n=25 then 'not_found' else 'resolved' end;
    if queue_row.state<>expected_state then
      raise exception 'Dependency reopen fixture % expected %, got %',n,expected_state,queue_row.state;
    end if;
    if n<=20 and (queue_row.attempts<>0 or queue_row.first_queued_at<statement_timestamp()
        or queue_row.retry_at<statement_timestamp() or queue_row.retry_at>clock_timestamp()
        or queue_row.lease is not null or queue_row.lease_expires_at is not null
        or queue_row.reservation_id is not null or queue_row.last_http_status is not null) then
      raise exception 'Dependency reopen fixture % did not reset its lookup cycle',n;
    end if;
    if n>20 and (queue_row.attempts<>6 or queue_row.first_queued_at<>now()-interval '30 days'+n*interval '1 second'
        or queue_row.retry_at<>now()+interval '1 day') then
      raise exception 'Dependency reopen fixture % changed outside the batch',n;
    end if;
  end loop;

  if public.admit_qa_vt_dependency_rechecks('local-fixture-only')<>0 then
    raise exception 'Reopening changed the number of demands written';
  end if;
  if not exists(select 1 from public.qa_vt_dependency_rechecks where sha256=lpad(to_hex(21),64,'0') and state='pending') then
    raise exception 'Next admission did not reopen the remaining expired dependency';
  end if;
  claim := public.claim_qa_vt_dependency_recheck('local-fixture-only');
  if claim->>'reservationId' is null or claim->>'sha256' is null then
    raise exception 'Reopened dependency with an older passed receipt could not be claimed: %',claim;
  end if;
end;
$$;
rollback;
