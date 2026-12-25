begin;
set local lock_timeout = '2s';

alter table public.qa_vt_requests
  add column stale_clean_until timestamptz,
  drop constraint qa_vt_requests_operation_check,
  add constraint qa_vt_requests_operation_check
    check (operation in ('hash_lookup','upload_url','upload','analysis_lookup','reanalyse'));
create index qa_vt_requests_reanalyse_idx on public.qa_vt_requests(sha256,reserved_at)
  where operation='reanalyse';

-- Keep the boolean completion contract. Only a validated stale clean report
-- can authorize a second operation, and only until the original lease expires.
do $migration$
declare patch record; definition text;
begin
  for patch in select * from (values
    ('public.complete_qa_installer_security_recheck(text,text,uuid,integer,integer,integer,timestamptz)',
$old$elsif p_analyzed_at <= held.verdict_at then return false;$old$,
$new$elsif p_analyzed_at <= held.verdict_at then
    if held.malicious_verdicts=0 and p_malicious=0 and p_suspicious=0 then
      update public.qa_vt_requests set stale_clean_until=held.recheck_lease_expires_at
        where sha256=p_sha256 and recheck_lease=p_lease and operation='hash_lookup';
    end if;
    return false;$new$),

    -- A single background follow-up may cross the weekly lookup floor.
    -- The first metered held lookup after the POST consumes that exception.
    ('public.qa_vt_claim_due_holds(integer)',
$old$and (d.sha256 is not null$old$,
$new$and (d.sha256 is not null
        or exists (select 1 from public.qa_vt_requests a where a.sha256=h.sha256
          and a.operation='reanalyse' and a.reserved_at>now()-interval '7 days'
          and not exists (select 1 from public.qa_vt_requests r where r.sha256=h.sha256
            and r.operation='hash_lookup' and r.recheck_lease is not null and r.reserved_at>=a.reserved_at))$new$),

    -- Enter only after authentication and the dispatch lock. Bind to the
    -- original online candidate or the same null offline identity.
    ('public.reserve_qa_vt_candidate_request(text,uuid,text,text,uuid)',
$old$  select * into c from public.qa_candidates where id=p_candidate_id for update;$old$,
$new$  if p_operation='reanalyse' then
    if not exists (
      select 1 from public.qa_vt_requests r join public.qa_installer_security_holds h using(sha256)
      where r.sha256=p_sha256 and r.recheck_lease=p_lease and r.operation='hash_lookup'
        and r.candidate_id is not distinct from p_candidate_id
        and r.stale_clean_until>clock_timestamp() and h.released_at is null
        and h.malicious_verdicts=0 and h.recheck_lease is null
        and exists (select 1 from public.qa_candidates q where lower(q.installer_sha256)=p_sha256
          and q.test_level='psadt-package' and q.status <> 'superseded')
      for update of h
    ) then return jsonb_build_object('reservationId',null); end if;
    reservation := public.reserve_qa_vt_request(p_sha256,p_operation,true);
    request_id := (reservation->>'reservationId')::uuid;
    if request_id is not null then
      update public.qa_vt_requests set candidate_id=p_candidate_id,recheck_lease=p_lease where id=request_id;
      update public.qa_installer_security_holds set next_check_at=now()+interval '2 hours' where sha256=p_sha256;
    end if;
    return reservation;
  end if;
  select * into c from public.qa_candidates where id=p_candidate_id for update;$new$),

    -- The private held lookup helper already selects the 300/390 tier and
    -- calls this function with hash_lookup. Relabel its one ledger entry
    -- before commit, under the same lock. No independent service-role path.
    ('public.reserve_qa_vt_request(text,text,boolean)',
$old$  if p_sha256 is null$old$,
$new$  if p_operation='reanalyse' then
    perform pg_advisory_xact_lock(hashtextextended('intuneget-vt-request-budget',0));
    if exists (select 1 from public.qa_vt_requests where sha256=p_sha256
        and operation='reanalyse' and reserved_at>clock_timestamp()-interval '7 days') then
      return jsonb_build_object('reservationId',null);
    end if;
    declare admission jsonb;
    begin
      admission := public.qa_vt_reserve_held_lookup(p_sha256);
      update public.qa_vt_requests set operation='reanalyse' where id=(admission->>'reservationId')::uuid;
      return admission;
    end;
  end if;
  if p_sha256 is null$new$)
  ) as patches(signature,old_text,new_text) loop
    definition := replace(pg_get_functiondef(patch.signature::regprocedure),E'\r\n',E'\n');
    if length(definition)-length(replace(definition,patch.old_text,'')) <> length(patch.old_text) then
      raise exception 'Unexpected reanalysis anchor in %',patch.signature;
    end if;
    execute replace(definition,patch.old_text,patch.new_text);
  end loop;
end;
$migration$;
commit;
