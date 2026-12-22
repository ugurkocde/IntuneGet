-- Disposable fixture only. Never run this against production.
begin;

do $$
declare
  candidate_ids uuid[];
  old_candidate uuid := gen_random_uuid();
  picked integer;
  offer jsonb;
begin
  select array_agg(gen_random_uuid() order by n) into candidate_ids from generate_series(1,6) n;

  insert into public.qa_candidates(id,winget_id,version,architecture,installer_sha256,
    package_profile_sha256,test_level,status,phase,failure_summary,finished_at,enqueued_at,
    installer_url,installer_file_name,installer_type)
  select candidate_ids[n],'Fixture.Demand'||n,'1','x64',repeat(n::text,64),repeat('B',64),'psadt-package',
    case when n=4 then 'error' else 'queued' end,
    case when n=4 then 'scanning_installer' end,
    case when n=4 then 'VirusTotal: awaiting engine coverage, rechecking daily' end,
    case when n=4 then now()-interval '10 minutes' end,
    now()-make_interval(days=>case when n=4 then 0 else n end),
    'https://example.invalid/fixture.exe','fixture.exe','exe'
  from generate_series(1,6) n;

  insert into public.qa_candidates(id,winget_id,version,architecture,installer_sha256,
    package_profile_sha256,test_level,status,enqueued_at,installer_url,installer_file_name,installer_type)
  values(old_candidate,'Fixture.Demand1','1','x64',repeat('1',64),repeat('C',64),'psadt-package',
    'superseded',now()-interval '9 days','https://example.invalid/fixture.exe','fixture.exe','exe');

  insert into public.qa_installer_security_holds(sha256,malicious_verdicts,next_check_at)
  select repeat(n::text,64),0,now()+interval '1 day' from generate_series(1,6) n;

  insert into public.packaging_jobs(id,qa_candidate_id,status,tenant_id,user_id,
    winget_id,version,display_name,installer_type,installer_url,installer_sha256,archived_at)
  select gen_random_uuid(),case when n=1 then old_candidate else candidate_ids[n] end,
    'awaiting_qa','fixture-tenant-'||tenant,'fixture-user','Fixture.Demand'||n,'1',
    'Coverage fixture','exe','https://example.invalid/fixture.exe',repeat(hash_digit,64),archived_at
  from (values
    (1,'1',1,null::timestamptz),(1,'1',2,null), -- Hash match through superseded candidate.
    (2,'2',3,null),                            -- Match by both keys, count once.
    (3,null,4,null),(3,null,4,null),           -- ID match only, two jobs for one tenant.
    (6,'6',5,now()),(6,'6',6,now()),(6,'6',7,now()) -- Archived jobs do not count.
  ) as demand(n,hash_digit,tenant,archived_at);

  -- Distinct tenants, then job count, then status and recency break ties.
  foreach picked in array array[1,3,2,5,6,4] loop
    offer:=public.claim_qa_vt_coverage_upload('local-fixture-only')->'nextCoverage';
    if offer->>'candidateId' is distinct from candidate_ids[picked]::text then
      raise exception 'Coverage demand order was wrong for fixture candidate %',picked;
    end if;
  end loop;
  if public.claim_qa_vt_coverage_upload('local-fixture-only') ? 'nextCoverage' then
    raise exception 'Coverage priority changed which candidates could be offered';
  end if;
end;
$$;

rollback;
