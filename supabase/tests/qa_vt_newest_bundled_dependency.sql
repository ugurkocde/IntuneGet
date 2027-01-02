-- Disposable fixture only. No prerequisite result exists for the newest bundle.
begin;
do $$
declare
  tested constant text := repeat('12',32);
  passed constant text := repeat('34',32);
  newest constant text := repeat('ab',32);
  runtime constant jsonb := '{"packageIdentifier":"Fixture.Runtime","architecture":"x64"}';
begin
  insert into public.qa_candidates(winget_id,version,architecture,installer_sha256,status,test_level,
    package_profile_sha256,enqueued_at,test_config)
  select 'Fixture.'||app,'1','x64',repeat('E',64),status,'psadt-package',upper(repeat(md5(app),2)),
    now()-age,jsonb_build_object('packageDependencies',bundles)
  from (values
    ('Waiting','passed',interval '20 days',jsonb_build_array(runtime||jsonb_build_object('installerSha256',tested))),
    ('Older','queued',interval '3 days',jsonb_build_array(runtime||jsonb_build_object('installerSha256',repeat('6',64)))),
    ('Other','superseded',interval '1 day',jsonb_build_array(runtime||jsonb_build_object('installerSha256',upper(newest)))),
    ('Arm','queued',interval '1 hour',jsonb_build_array(runtime||jsonb_build_object('architecture','arm64','installerSha256',repeat('7',64)))),
    ('Invalid','queued',interval '0',jsonb_build_array(null,42,runtime||'{"installerSha256":"bad"}'::jsonb,
      runtime||jsonb_build_object('installerSha256',repeat('0',64)))),
    ('Object','queued',interval '0','{}'::jsonb),
    ('Oversize','queued',interval '0',(select jsonb_agg(runtime||jsonb_build_object('installerSha256',repeat('8',64)))
      from generate_series(1,9)))
  ) as fixtures(app,status,age,bundles);
  insert into public.qa_package_results(winget_id,tested_version,architecture,installer_sha256,
    package_profile_sha256,outcome,tested_at_utc)
  values ('Fixture.Waiting','1','x64',repeat('E',64),upper(repeat(md5('Waiting'),2)),'Passed',now()),
    ('Fixture.Runtime','2','x64',passed,repeat('D',64),'Passed',now());
  if exists(select from public.qa_vt_customer_dependency_hashes())
    then raise exception 'Lookup without a waiting customer';end if;
  insert into public.packaging_jobs(winget_id,version,architecture,installer_sha256,status)
  values ('Fixture.Waiting','1','x64',repeat('E',64),'awaiting_qa');
  if not exists(select from public.qa_vt_customer_dependency_hashes() where sha256=newest)
    then raise exception 'Newest bundled prerequisite missing';end if;
  if (select array_agg(sha256 order by sha256) from public.qa_vt_customer_dependency_hashes())
    is distinct from array[tested,passed,newest] then raise exception 'Unexpected prerequisite hashes';end if;
  perform public.admit_qa_vt_dependency_rechecks('local-fixture-only');
  if not exists(select from public.qa_vt_dependency_rechecks where sha256=newest and state='pending')
    then raise exception 'Newest bundled prerequisite not admitted';end if;
  insert into public.qa_installer_security_holds(sha256,malicious_verdicts) values(newest,1);
  if (select array_agg(sha256 order by sha256) from public.qa_vt_customer_dependency_hashes())
    is distinct from array[tested,passed] then raise exception 'Hold admitted or older bundle substituted';end if;
  update public.qa_candidates set enqueued_at=now()-interval '15 days' where winget_id='Fixture.Older';
  update public.qa_candidates set enqueued_at=now()-interval '16 days' where winget_id='Fixture.Other';
  if (select array_agg(sha256 order by sha256) from public.qa_vt_customer_dependency_hashes())
    is distinct from array[tested,passed] then raise exception 'Stale prerequisite admitted';end if;
  if has_function_privilege('anon','public.qa_vt_customer_dependency_hashes()','execute')
    or has_function_privilege('authenticated','public.qa_vt_customer_dependency_hashes()','execute')
    or not has_function_privilege('service_role','public.qa_vt_customer_dependency_hashes()','execute')
    then raise exception 'Customer dependency grants changed';end if;
end;
$$;
rollback;
