-- Disposable PostgreSQL fixture only.
begin;
do $$
declare
  secret constant text := 'local-fixture-only';
  runner uuid := gen_random_uuid();
  linked uuid := gen_random_uuid();
  a text := repeat('a',64);
  b text := repeat('b',64);
  c text := repeat('c',64);
  d text := repeat('d',64);
  filler text := repeat('e',64);
  lookup jsonb;
  claims jsonb;
  token uuid;
  due timestamptz := now()-interval '2 days';
begin
  insert into public.qa_candidates(id,winget_id,version,architecture,status,test_level,installer_sha256,priority)
  select id,'Fixture.'||left(sha,1),'1','x64',status,'psadt-package',sha,priority from (values
    (runner,filler,'running',1),(gen_random_uuid(),a,'error',2050),(linked,b,'error',2100),
    (gen_random_uuid(),c,'error',2300),(gen_random_uuid(),d,'error',2200)) f(id,sha,status,priority);
  insert into public.packaging_jobs(id,status,archived_at,installer_sha256,qa_candidate_id) values
    (gen_random_uuid(),'awaiting_qa',null,upper(a),null),
    (gen_random_uuid(),'awaiting_qa',null,null,linked),
    (gen_random_uuid(),'awaiting_qa',now(),c,null),
    (gen_random_uuid(),'completed',null,d,null);
  insert into public.qa_installer_security_holds(sha256,malicious_verdicts,first_held_at,next_check_at)
  values (a,1,now()-interval '3 days',due),(b,1,now()-interval '3 days',due+interval '1 hour'),
    (c,1,now()-interval '10 days',due),(d,1,now()-interval '10 days',due-interval '1 day');
  insert into public.qa_vt_requests(sha256,operation,reserved_at)
    select filler,'hash_lookup',now()-interval '2 hours' from generate_series(1,300);

  -- Use an explicit lease to test budget independently of the claim sort.
  update public.qa_installer_security_holds set recheck_lease=gen_random_uuid(),
    recheck_lease_expires_at=now()+interval '10 minutes' where sha256=a returning recheck_lease into token;
  lookup := public.reserve_qa_vt_candidate_request(secret,null,a,'hash_lookup',token);
  if lookup->>'reservationId' is null then raise exception 'Demand lookup refused at 300: %',lookup; end if;
  if exists (
    select 1 from (values ('anon'),('authenticated'),('service_role')) roles(name)
    where has_function_privilege(name,'public.qa_vt_claim_due_holds(integer)','execute')
       or has_function_privilege(name,'public.qa_vt_reserve_held_lookup(text)','execute')
  ) then raise exception 'Internal VT helpers exposed to API roles'; end if;
  if (select next_check_at from public.qa_installer_security_holds where sha256=a) < now()+interval '24 hours'
    then raise exception 'Granted lookup lost daily cadence'; end if;
  delete from public.qa_vt_requests where recheck_lease=token;
  update public.qa_installer_security_holds set next_check_at=due,recheck_lease=null,recheck_lease_expires_at=null where sha256=a;

  claims := public.claim_qa_installer_security_rechecks(secret,runner,4);
  if jsonb_path_query_array(claims,'$[*].sha256') <> jsonb_build_array(a,b,c,d)
    then raise exception 'Unexpected online order: %',claims; end if;
  if public.claim_qa_installer_security_rechecks_offline(secret,2) <> '[]'::jsonb
    then raise exception 'Active lease reclaimed'; end if;
  for i in 2..3 loop
    lookup := public.reserve_qa_vt_candidate_request(secret,runner,claims->i->>'sha256','hash_lookup',(claims->i->>'lease')::uuid);
    if lookup->>'reservationId' is not null or (lookup->>'retryAt')::timestamptz is distinct from now()+interval '22 hours'
      then raise exception 'Inactive job counted at 300: %',lookup; end if;
  end loop;
  -- A real metadata claim for the same hash as a live held lease stays at 300.
  update public.qa_candidates set package_profile_sha256=repeat('B',64),github_run_id='839',
    phase='publishing',finished_at=now()-interval '1 hour',dispatched_at=now()-interval '2 hours',
    enqueued_at=now()-interval '3 hours',attempts=1,installer_url='https://example.invalid/fixture.exe'
    where id=linked;
  insert into public.qa_vt_metadata_rechecks(candidate_id,sha256,profile_sha256,run_id,retry_at)
    values(linked,b,repeat('B',64),'839',now()-interval '1 minute');
  lookup := public.claim_qa_vt_metadata_recheck(secret,false);
  if lookup->>'reservationId' is not null or (lookup->>'retryAt')::timestamptz is distinct from now()+interval '22 hours'
    then raise exception 'Unexpected metadata result: %',lookup; end if;
  update public.qa_vt_request_budget set blocked_until=now()+interval '5 minutes';
  lookup := public.reserve_qa_vt_candidate_request(secret,runner,a,'hash_lookup',(claims->0->>'lease')::uuid);
  if (lookup->>'retryAt')::timestamptz is distinct from now()+interval '5 minutes'
    then raise exception 'Demand ignored provider block'; end if;
  update public.qa_vt_request_budget set blocked_until=null;
  -- The host breaks on the first refusal. Both refused and untouched leases
  -- must retain their original queue position after expiry.
  update public.qa_installer_security_holds set recheck_lease_expires_at=now()-interval '1 second';
  claims := public.claim_qa_installer_security_rechecks_offline(secret,2);
  if jsonb_path_query_array(claims,'$[*].sha256') <> jsonb_build_array(a,b)
    or (select next_check_at from public.qa_installer_security_holds where sha256=a) <> due
    or (select next_check_at from public.qa_installer_security_holds where sha256=b) <> due+interval '1 hour'
    then raise exception 'Lost original due order: %',claims; end if;

  insert into public.qa_vt_requests(sha256,operation,reserved_at)
    select filler,'hash_lookup',now()-interval '10 seconds' from generate_series(1,4);
  token := (claims->0->>'lease')::uuid;
  lookup := public.reserve_qa_vt_candidate_request(secret,null,a,'hash_lookup',token);
  if (lookup->>'retryAt')::timestamptz is distinct from now()+interval '50 seconds'
    then raise exception 'Demand ignored minute cap'; end if;
  delete from public.qa_vt_requests where reserved_at>now()-interval '1 minute';
  insert into public.qa_vt_requests(sha256,operation,reserved_at)
    select filler,'hash_lookup',now()-interval '1 hour' from generate_series(1,88);
  insert into public.qa_vt_requests(sha256,operation,reserved_at) values(filler,'hash_lookup',now()-interval '5 hours');
  lookup := public.reserve_qa_vt_candidate_request(secret,runner,b,'hash_lookup',(claims->1->>'lease')::uuid);
  if lookup->>'reservationId' is null then raise exception 'Linked demand refused at 389'; end if;
  lookup := public.reserve_qa_vt_candidate_request(secret,null,a,'hash_lookup',token);
  if lookup->>'reservationId' is not null or (lookup->>'retryAt')::timestamptz is distinct from now()+interval '19 hours'
    then raise exception 'Wrong cutoff at 390: %',lookup; end if;
  if public.reserve_qa_vt_candidate_request(secret,runner,filler,'hash_lookup')->>'reservationId' is null
    then raise exception 'Candidate refused at 390'; end if;
  lookup := public.reserve_qa_vt_candidate_request(secret,null,a,'hash_lookup',token);
  if (lookup->>'retryAt')::timestamptz is distinct from now()+interval '22 hours'
    then raise exception 'Wrong retry above 390: %',lookup; end if;
  insert into public.qa_vt_requests(sha256,operation,reserved_at)
    select filler,'hash_lookup',now()-interval '1 hour' from generate_series(1,58);
  if public.reserve_qa_vt_candidate_request(secret,runner,filler,'hash_lookup')->>'reservationId' is null
    then raise exception 'Candidate refused at 449'; end if;
  lookup := public.reserve_qa_vt_request(filler,'hash_lookup');
  if lookup->>'reservationId' is not null or (lookup->>'retryAt')::timestamptz is distinct from now()+interval '19 hours'
    then raise exception 'Wrong candidate cutoff at 450: %',lookup; end if;
end;
$$;
rollback;
