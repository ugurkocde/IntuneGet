-- Disposable fixture only. Never run this against production.
begin;

do $$
declare
  secret constant text := 'local-fixture-only';
  url constant text := 'https://example.invalid/fixture.exe';
  ids uuid[];
  hashes text[];
  offer jsonb;
  picked integer;
begin
  select array_agg(gen_random_uuid() order by n),array_agg(lpad(to_hex(n),64,'e') order by n)
  into ids,hashes from generate_series(1,11) n;

  insert into public.qa_candidates(id,winget_id,version,architecture,installer_sha256,
    package_profile_sha256,test_level,status,enqueued_at,installer_url,installer_file_name,installer_type)
  select ids[n],'Fixture.OlderCoverage'||app,version,'x64',upper(hashes[hash_number]),
    repeat('B',64),'psadt-package',status,now()-make_interval(hours=>age),url,'fixture.exe','exe'
  from (values
    (1,1,'1',1,'queued',10),(2,1,'2',2,'queued',2),
    (3,2,'1',3,'queued',10),(4,2,'2',4,'queued',2),
    (5,3,'1',5,'queued',10),(6,3,'2',6,'queued',2),
    (7,4,'1',7,'queued',10),(8,4,'2',8,'queued',2),
    (9,5,'1',9,'queued',1),(10,6,'1',1,'queued',3),
    (11,2,'0',11,'superseded',20)
  ) as candidates(n,app,version,hash_number,status,age);

  insert into public.qa_installer_security_holds(sha256,malicious_verdicts,next_check_at)
  select hashes[n],case when n=5 then 1 else 0 end,now()+interval '1 day'
  from unnest(array[1,3,5,7,9]) n;

  insert into public.curated_apps(winget_id,name,publisher) values('Fixture.OlderCoverage4','Coverage fixture','Fixture');
  insert into public.qa_package_blocks(winget_id,version,architecture,installer_sha256,block_code,detail)
  values('Fixture.OlderCoverage4','1','x64',upper(hashes[7]),'user_scope_machine_dependencies','fixture block');

  insert into public.packaging_jobs(id,qa_candidate_id,status,tenant_id,user_id,
    winget_id,version,display_name,installer_type,installer_url,installer_sha256)
  select gen_random_uuid(),ids[n],'awaiting_qa','fixture-older-'||tenant,'fixture-user',
    'Fixture.OlderCoverage'||app,'1','Coverage fixture','exe',url,upper(hashes[hash_number])
  from (values (1,1,null,1),(1,1,null,2),(11,2,3,1),(5,3,5,1),(7,4,7,1))
    as demand(n,app,hash_number,tenant);

  foreach picked in array array[1,3,9] loop
    offer:=public.claim_qa_vt_coverage_upload(secret)->'nextCoverage';
    if offer->>'candidateId' is distinct from ids[picked]::text then
      raise exception 'Coverage offer did not match expected older-version fixture candidate %',picked;
    end if;
    if picked=1 then
      if public.record_qa_vt_coverage_preflight(secret,(offer->>'coverageLease')::uuid,
          ids[1],hashes[1],'verified') is distinct from '{"admitted":true}'::jsonb then
        raise exception 'Demanded older-version offer failed preflight';
      end if;
      if not public.qa_vt_submission_identity(ids[1],hashes[1]) then
        raise exception 'Demanded older-version offer did not retain its upload identity';
      end if;
    end if;
  end loop;

  update public.packaging_jobs set archived_at=now() where qa_candidate_id=ids[11];
  delete from public.qa_vt_coverage_uploads where sha256=hashes[3];
  if public.claim_qa_vt_coverage_upload(secret) ? 'nextCoverage' then
    raise exception 'Undemanded older, flagged, or package-blocked hash was offered';
  end if;
  if exists(select 1 from public.qa_installer_security_holds where released_at is not null) then
    raise exception 'Claim released a coverage hold';
  end if;
end;
$$;

rollback;
