-- Disposable fixture only. Never run this against production.
begin;

create temp table coverage_source_checks (
  call_id bigint generated always as identity,
  candidate_id uuid not null
);

alter function public.qa_vt_coverage_upload_source(uuid,text)
  rename to qa_vt_coverage_upload_source_fixture_original;

create function public.qa_vt_coverage_upload_source(p_candidate_id uuid,p_sha256 text)
returns boolean language plpgsql set search_path = '' as $$
begin
  insert into pg_temp.coverage_source_checks(candidate_id) values(p_candidate_id);
  perform pg_sleep(0.014);
  return public.qa_vt_coverage_upload_source_fixture_original(p_candidate_id,p_sha256);
end;
$$;

do $$
declare
  secret constant text := 'local-fixture-only';
  first_ids uuid[];
  older_valid uuid := gen_random_uuid();
  older_demanded uuid := gen_random_uuid();
  started_at timestamptz;
  elapsed_ms numeric;
  checked_ids uuid[];
  offer jsonb;
begin
  select array_agg(gen_random_uuid() order by n) into first_ids from generate_series(1,5) n;

  insert into public.qa_candidates(id,winget_id,version,architecture,installer_sha256,
    package_profile_sha256,test_level,status,enqueued_at,installer_url,installer_file_name,installer_type)
  select coalesce(first_ids[n],gen_random_uuid()),'Fixture.Lazy'||n,'1','x64',lpad(to_hex(n),64,'0'),
    repeat('B',64),'psadt-package','queued',now()-make_interval(secs=>n),
    case when n=2 then 'https://127.0.0.1/installer' else 'https://example.invalid/fixture.exe' end,
    'fixture.exe','exe'
  from generate_series(1,2000) n;

  insert into public.qa_candidates(id,winget_id,version,architecture,installer_sha256,
    package_profile_sha256,test_level,status,enqueued_at,installer_url,installer_file_name,installer_type)
  select id,winget_id,'1','x64',lpad(to_hex(hash_number),64,'0'),repeat('C',64),'psadt-package',
    'queued',now()-make_interval(secs=>age_seconds),'https://example.invalid/fixture.exe','fixture.exe','exe'
  from (values (older_valid,'Fixture.LazyAlias2',2,2.5),
               (older_demanded,'Fixture.LazyAlias4',4,4.5)) as aliases(id,winget_id,hash_number,age_seconds);

  insert into public.qa_installer_security_holds(sha256,malicious_verdicts,next_check_at)
  select lpad(to_hex(n),64,'0'),0,now()+interval '1 day' from generate_series(1,2000) n;

  insert into public.packaging_jobs(id,qa_candidate_id,status,tenant_id,user_id,
    winget_id,version,display_name,installer_type,installer_url,installer_sha256)
  select gen_random_uuid(),first_ids[n],'awaiting_qa','fixture-lazy-'||tenant,'fixture-user',
    'Fixture.Lazy'||n,'1','Coverage fixture','exe','https://example.invalid/fixture.exe',
    case when n=1 then lpad(to_hex(n),64,'0') end
  from (values (1,1),(1,2),(1,3),(2,1),(2,2),(3,1)) as demand(n,tenant);

  started_at:=clock_timestamp();
  offer:=public.claim_qa_vt_coverage_upload(secret)->'nextCoverage';
  elapsed_ms:=round(extract(epoch from clock_timestamp()-started_at)*1000,1);
  select array_agg(candidate_id order by call_id) into checked_ids from pg_temp.coverage_source_checks;
  if offer->>'candidateId' is distinct from first_ids[1]::text
    or checked_ids is distinct from array[first_ids[1]] then
    raise exception 'Expected first-ranked offer with one source check, got % checks in % ms',
      cardinality(checked_ids),elapsed_ms;
  end if;
  raise notice 'First-ranked offer used one source check in % ms',elapsed_ms;

  truncate pg_temp.coverage_source_checks;
  offer:=public.claim_qa_vt_coverage_upload(secret)->'nextCoverage';
  select array_agg(candidate_id order by call_id) into checked_ids from pg_temp.coverage_source_checks;
  if offer->>'candidateId' is distinct from first_ids[3]::text
    or checked_ids is distinct from array[first_ids[2],first_ids[3]] then
    raise exception 'Expected the next-ranked offer after the top candidate failed its source check';
  end if;

  truncate pg_temp.coverage_source_checks;
  offer:=public.claim_qa_vt_coverage_upload(secret)->'nextCoverage';
  select array_agg(candidate_id order by call_id) into checked_ids from pg_temp.coverage_source_checks;
  if offer->>'candidateId' is distinct from older_valid::text
    or checked_ids is distinct from array[first_ids[2],older_valid] then
    raise exception 'Expected the older source-valid candidate for the same hash';
  end if;

  -- ID-only demand for an older candidate must not transfer to its valid newer alias.
  insert into public.packaging_jobs(id,qa_candidate_id,status,tenant_id,user_id,
    winget_id,version,display_name,installer_type,installer_url)
  select gen_random_uuid(),id,'awaiting_qa','fixture-lazy-'||tenant,'fixture-user',
    winget_id,'1','Coverage fixture','exe','https://example.invalid/fixture.exe'
  from (values (older_demanded,'Fixture.LazyAlias4',1),(older_demanded,'Fixture.LazyAlias4',2),
               (first_ids[5],'Fixture.Lazy5',1)) as demand(id,winget_id,tenant);

  truncate pg_temp.coverage_source_checks;
  offer:=public.claim_qa_vt_coverage_upload(secret)->'nextCoverage';
  select array_agg(candidate_id order by call_id) into checked_ids from pg_temp.coverage_source_checks;
  if offer->>'candidateId' is distinct from first_ids[5]::text
    or checked_ids is distinct from array[first_ids[4],first_ids[5]] then
    raise exception 'Expected the next-ranked offer ahead of the newer alias with no demand';
  end if;

  truncate pg_temp.coverage_source_checks;
  offer:=public.claim_qa_vt_coverage_upload(secret)->'nextCoverage';
  select array_agg(candidate_id order by call_id) into checked_ids from pg_temp.coverage_source_checks;
  if offer->>'candidateId' is distinct from first_ids[4]::text
    or checked_ids is distinct from array[first_ids[4]] then
    raise exception 'Expected the cached newer alias to win at its own rank with one source check';
  end if;

  update public.qa_candidates set installer_url='https://127.0.0.1/installer'
  where winget_id like 'Fixture.Lazy%';
  truncate pg_temp.coverage_source_checks;
  started_at:=clock_timestamp();
  offer:=public.claim_qa_vt_coverage_upload(secret);
  elapsed_ms:=round(extract(epoch from clock_timestamp()-started_at)*1000,1);
  select array_agg(candidate_id order by call_id) into checked_ids from pg_temp.coverage_source_checks;
  if offer is distinct from '{"stop":"no_eligible_work"}'::jsonb
    or cardinality(checked_ids) is distinct from 50 then
    raise exception 'Expected no eligible work at the 50-check cap, got % checks in % ms',
      cardinality(checked_ids),elapsed_ms;
  end if;
  raise notice '50 failed source checks reached the cap in % ms',elapsed_ms;
end;
$$;

rollback;
