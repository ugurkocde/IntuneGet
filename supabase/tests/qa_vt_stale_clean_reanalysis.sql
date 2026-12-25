-- Disposable fixture. Leave the last stale completion for the two-session race.
create function public.fixture_stale_lookup(hash text, age interval, detections integer default 0)
returns uuid language plpgsql as $$
declare token uuid := gen_random_uuid(); result jsonb;
begin
  update public.qa_installer_security_holds set recheck_lease=token,
    recheck_lease_expires_at=now()+interval '10 minutes' where sha256=hash;
  result := public.reserve_qa_vt_candidate_request('local-fixture-only',null,hash,'hash_lookup',token);
  if result->>'reservationId' is null then raise exception 'Fixture lookup refused'; end if;
  perform public.complete_qa_installer_security_recheck('local-fixture-only',hash,token,
    detections,0,70,now()-age);
  return token;
end;
$$;

do $$
declare
  a text := repeat('a',64);
  b text := repeat('b',64);
  filler text := repeat('f',64);
  token uuid;
  result jsonb;
  snapshot jsonb;
  floor_at timestamptz := now()-interval '1 day';
begin
  insert into public.qa_candidates(id,winget_id,version,architecture,status,test_level,installer_sha256,priority)
    select gen_random_uuid(),'Fixture.'||left(hash,1),'1','x64','error','psadt-package',hash,1
    from unnest(array[a,b]) hash;
  insert into public.qa_installer_security_holds(sha256,malicious_verdicts,first_held_at,verdict_at,next_check_at)
    select hash,0,now()-interval '9 days',floor_at,now()+interval '1 day' from unnest(array[a,b]) hash;
  token := public.fixture_stale_lookup(a,'2 days');
  result := public.reserve_qa_vt_candidate_request('local-fixture-only',null,a,'reanalyse',token);
  if result->>'reservationId' is null or not exists(select 1 from public.qa_vt_requests
      where operation='reanalyse' and id=(result->>'reservationId')::uuid and recheck_lease=token and sha256=a)
    then raise exception 'Missing stale analysis reservation'; end if;
  if not exists(select 1 from public.qa_installer_security_holds where sha256=a and released_at is null
      and verdict_at=floor_at and next_check_at=now()+interval '2 hours')
    then raise exception 'Stale analysis changed release gate or missed follow-up'; end if;
  -- A separate metadata reservation is not the held follow-up.
  insert into public.qa_vt_requests(sha256,operation,reserved_at) values(a,'hash_lookup',clock_timestamp());
  update public.qa_vt_requests set reserved_at=clock_timestamp()-interval '2 minutes'
    where sha256=a and operation='hash_lookup' and recheck_lease is not null;
  update public.qa_installer_security_holds set next_check_at=now() where sha256=a;
  if public.claim_qa_installer_security_rechecks_offline('local-fixture-only',1)->0->>'sha256' is distinct from a
    then raise exception 'Weekly floor blocked background follow-up'; end if;
  token := public.fixture_stale_lookup(a,'1 day');
  if public.reserve_qa_vt_candidate_request('local-fixture-only',null,a,'reanalyse',token)->>'reservationId' is not null
    then raise exception 'Duplicate reanalysis'; end if;
  update public.qa_installer_security_holds set next_check_at=now() where sha256=a;
  if public.claim_qa_installer_security_rechecks_offline('local-fixture-only',1)->0->>'sha256'=a
    then raise exception 'Unbounded follow-up'; end if;
  perform public.fixture_stale_lookup(a,'1 hour');
  if not exists(select 1 from public.qa_installer_security_holds where sha256=a and released_at is not null)
    then raise exception 'New clean analysis failed to release'; end if;
  delete from public.qa_vt_requests;
  token := public.fixture_stale_lookup(b,'1 day');
  if public.reserve_qa_vt_candidate_request('local-fixture-only',gen_random_uuid(),b,'reanalyse',token)->>'reservationId' is not null
    or public.reserve_qa_vt_candidate_request('local-fixture-only',null,b,'reanalyse',gen_random_uuid())->>'reservationId' is not null
    then raise exception 'Unbound stale analysis'; end if;
  select to_jsonb(h) into snapshot from public.qa_installer_security_holds h where sha256=b;
  insert into public.qa_vt_requests(sha256,operation,reserved_at)
    select filler,'hash_lookup',now()-interval '3 hours' from generate_series(1,299);
  if public.reserve_qa_vt_candidate_request('local-fixture-only',null,b,'reanalyse',token)->>'reservationId' is not null
    then raise exception 'Spent background reserve'; end if;
  insert into public.packaging_jobs(id,status,installer_sha256) values(gen_random_uuid(),'awaiting_qa',b);
  insert into public.qa_vt_requests(sha256,operation,reserved_at)
    select filler,'hash_lookup',now()-interval '3 hours' from generate_series(1,90);
  if public.reserve_qa_vt_candidate_request('local-fixture-only',null,b,'reanalyse',token)->>'reservationId' is not null
    or (select to_jsonb(h) from public.qa_installer_security_holds h where sha256=b) <> snapshot
    then raise exception 'Demand reserve or hold changed'; end if;
  delete from public.qa_vt_requests where sha256=filler;
  insert into public.qa_vt_requests(sha256,operation) select filler,'hash_lookup' from generate_series(1,3);
  if public.reserve_qa_vt_candidate_request('local-fixture-only',null,b,'reanalyse',token)->>'reservationId' is not null
    then raise exception 'Minute cap bypassed'; end if;
  delete from public.qa_vt_requests where sha256=filler;
end;
$$;
