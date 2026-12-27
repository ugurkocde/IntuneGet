-- Disposable historical fixture only.
begin;
do $$
declare
  secret constant text := 'local-fixture-only';
  dep constant text := repeat('a',64);
  claim jsonb;
begin
  insert into public.qa_candidates(winget_id,version,architecture,installer_sha256,status,test_level,
    package_profile_sha256,test_config)
  values ('Fixture.Customer','1','x64',repeat('E',64),'passed','psadt-package',repeat('B',64),
    jsonb_build_object('packageDependencies',jsonb_build_array(jsonb_build_object(
      'packageIdentifier','Fixture.Runtime','architecture','x64','version','1','installerSha256',upper(dep)))));
  insert into public.qa_package_results(winget_id,tested_version,architecture,installer_sha256,
    package_profile_sha256,outcome,github_run_url,tested_at_utc)
  values ('Fixture.Customer','1','x64',repeat('E',64),repeat('B',64),'Passed',
    'https://github.com/owner/repo/actions/runs/123',now());
  insert into public.catalog_file_reputation(sha256,status,engine_count_version,malicious,suspicious,
    total_engines,analyzed_at,checked_at,retry_after)
  values (dep,'found',2,0,0,70,now()-interval '8 days',now()-interval '8 days',now()-interval '1 day');
  perform public.admit_qa_vt_dependency_rechecks(secret);
  if exists(select from public.qa_vt_dependency_rechecks) then raise exception 'No customer waiting';end if;

  insert into public.packaging_jobs(winget_id,version,architecture,installer_sha256,status,execution_profile_sha256)
  values ('Fixture.Customer','1','x64',repeat('e',64),'awaiting_qa',repeat('C',64));
  perform public.admit_qa_vt_dependency_rechecks(secret);
  if not exists(select from public.qa_vt_dependency_rechecks where sha256=dep and state='pending')
    then raise exception 'Unlinked expired dependency was not admitted';end if;
  update public.packaging_jobs set archived_at=now() where winget_id='Fixture.Customer';
  if exists(select from public.qa_vt_customer_dependency_hashes())
    then raise exception 'Archived job counted as demand';end if;
  update public.packaging_jobs set archived_at=null,architecture=null where winget_id='Fixture.Customer';
  if not exists(select from public.qa_vt_customer_dependency_hashes() where sha256=dep)
    then raise exception 'Null architecture did not default to x64';end if;
  update public.packaging_jobs set architecture='X64' where winget_id='Fixture.Customer';
  if not exists(select from public.qa_vt_customer_dependency_hashes() where sha256=dep)
    then raise exception 'Uppercase architecture did not match';end if;
  update public.packaging_jobs set architecture='x64' where winget_id='Fixture.Customer';
  update public.packaging_jobs set version='2' where winget_id='Fixture.Customer';
  if public.claim_qa_vt_dependency_recheck(secret)->>'stop' is distinct from 'no_eligible_work'
    then raise exception 'Claim ignored changed customer payload';end if;
  update public.qa_vt_dependency_rechecks set first_queued_at=now()-interval '15 days' where sha256=dep;
  perform public.claim_qa_vt_dependency_recheck(secret);
  if not exists(select from public.qa_vt_dependency_rechecks where sha256=dep and state='escalated' and attempts=0)
    then raise exception 'Unclaimed row did not age out';end if;
  update public.packaging_jobs set version='1' where winget_id='Fixture.Customer';
  perform public.admit_qa_vt_dependency_rechecks(secret);
  if not exists(select from public.qa_vt_dependency_rechecks where sha256=dep and state='pending'
    and attempts=0 and first_queued_at>=now()) then raise exception 'Unclaimed escalation stranded';end if;
  claim:=public.claim_qa_vt_dependency_recheck(secret);
  if claim->>'sha256' is distinct from dep or claim->>'lease' is null then raise exception 'Missing customer lease';end if;
  perform public.complete_qa_vt_dependency_recheck(secret,(claim->>'lease')::uuid,200,null,0,0,70,now());
  if not exists(select from public.catalog_file_reputation where sha256=dep and checked_at>=now()
    and retry_after>now() and status='found' and malicious=0 and suspicious=0)
    then raise exception 'Customer verdict was not refreshed';end if;
  delete from public.qa_vt_dependency_rechecks;
  perform public.admit_qa_vt_dependency_rechecks(secret);
  if exists(select from public.qa_vt_dependency_rechecks) then raise exception 'Fresh verdict admitted';end if;
  update public.catalog_file_reputation set retry_after=now()-interval '1 second' where sha256=dep;
  insert into public.qa_installer_security_holds(sha256,malicious_verdicts) values(dep,1);
  perform public.admit_qa_vt_dependency_rechecks(secret);
  if exists(select from public.qa_vt_dependency_rechecks) then raise exception 'Active hold admitted';end if;
  update public.qa_installer_security_holds set released_at=now() where sha256=dep;
  update public.qa_candidates set status='failed' where winget_id='Fixture.Customer';
  perform public.admit_qa_vt_dependency_rechecks(secret);
  if exists(select from public.qa_vt_dependency_rechecks) then raise exception 'Failed candidate admitted';end if;
  update public.qa_candidates set status='passed' where winget_id='Fixture.Customer';
  update public.qa_package_results set outcome='Failed' where winget_id='Fixture.Customer';
  perform public.admit_qa_vt_dependency_rechecks(secret);
  if exists(select from public.qa_vt_dependency_rechecks) then raise exception 'Failed result admitted';end if;
  update public.qa_package_results set outcome='Passed' where winget_id='Fixture.Customer';
  update public.catalog_file_reputation set suspicious=1 where sha256=dep;
  insert into public.qa_vt_dependency_rechecks(sha256,state,attempts) values(dep,'resolved',4);
  perform public.admit_qa_vt_dependency_rechecks(secret);
  if not exists(select from public.qa_vt_dependency_rechecks where sha256=dep and state='pending' and attempts=0)
    then raise exception 'Expired resolved row not reopened';end if;

  if not exists(select from public.catalog_file_reputation where sha256=dep and suspicious=1)
    then raise exception 'Admission hid an existing detection';end if;
  insert into public.qa_package_results(winget_id,tested_version,architecture,installer_sha256,
    package_profile_sha256,outcome,tested_at_utc)
  select 'Fixture.Runtime',v::text,'x64',repeat(v::text,64),repeat(n::text,64),
    case when v=5 then 'Failed' else 'Passed' end,now()+n*interval '1 second'
  from (values (1,1),(2,2),(3,3),(4,4),(5,2),(6,2),(7,5)) tests(n,v);
  perform public.admit_qa_vt_dependency_rechecks(secret);
  if (select array_agg(sha256 order by sha256) from public.qa_vt_dependency_rechecks where state='pending')
    is distinct from array[repeat('2',64),repeat('3',64),repeat('4',64),dep]
    then raise exception 'Older retest hid a recent distinct runtime';end if;
  update public.qa_vt_dependency_rechecks set state=case when sha256=dep then 'not_found' else 'escalated' end,
    attempts=1;
  perform public.admit_qa_vt_dependency_rechecks(secret);
  if exists(select from public.qa_vt_dependency_rechecks where state not in ('not_found','escalated'))
    then raise exception 'Terminal row reset';end if;

  insert into public.qa_candidates(winget_id,version,architecture,installer_sha256,status,test_level,
    package_profile_sha256,test_config)
  select 'Fixture.Batch'||n,'1','x64',repeat('E',64),'passed','psadt-package',upper(repeat(md5(n::text),2)),
    jsonb_build_object('packageDependencies',jsonb_build_array(jsonb_build_object(
      'installerSha256',repeat(md5('hash'||n),2),'packageIdentifier','Fixture.Other','architecture','x64')))
  from generate_series(1,21) n;
  insert into public.qa_package_results(winget_id,tested_version,architecture,installer_sha256,package_profile_sha256,outcome)
    select winget_id,version,architecture,installer_sha256,package_profile_sha256,'Passed'
    from public.qa_candidates where winget_id like 'Fixture.Batch%';
  insert into public.packaging_jobs(winget_id,version,architecture,installer_sha256,status)
    select winget_id,version,architecture,installer_sha256,'awaiting_qa'
    from public.qa_candidates where winget_id like 'Fixture.Batch%';
  perform public.admit_qa_vt_dependency_rechecks(secret);
  if (select count(*) from public.qa_vt_dependency_rechecks where state='pending')<>20
    then raise exception 'Expected 20 pending lookups';end if;
  perform public.admit_qa_vt_dependency_rechecks(secret);
  if (select count(*) from public.qa_vt_dependency_rechecks where state='pending')<>21
    then raise exception 'Pending rows starved next batch';end if;
end;
$$;
rollback;
