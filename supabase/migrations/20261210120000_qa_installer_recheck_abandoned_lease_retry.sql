-- A daily held-installer claim used to push next_check_at 24 hours out before
-- any VirusTotal lookup succeeded. Every abandoned lease (lookup skipped
-- because the hash is not yet in VirusTotal, an exception, a timeout, a killed
-- runner) therefore cost the hash a full day, and about 24 leases per hour
-- expired without a verdict.
--
-- The claim now leases for a short retry horizon (2 hours, after the 10 minute
-- lease can no longer complete). Only a completed verdict restores the daily
-- cadence, by setting next_check_at to 24 hours from completion.
--
-- The short horizon is only safe while no metered VirusTotal request was made.
-- A recheck lease never uses the lookup cache, so once the reservation function
-- grants a hash_lookup reservation for a lease, one metered lookup is spent. A
-- hash that stays missing from VirusTotal (404) never completes, so retrying it
-- every 2 hours would cost 12 lookups a day against the shared quota. The
-- reservation therefore also holds next_check_at at no earlier than 24 hours out
-- in the same transaction. A lease that never reserved a lookup keeps the 2 hour
-- retry. A refused or rate limited reservation grants nothing and changes nothing.
--
-- Eligibility, demand, weekly ledger floor, ordering, limit, lease and release
-- rules are unchanged: a claim still never releases a hold, requeues or re-pins
-- a candidate, and a flagged verdict still never releases.
set local lock_timeout = '2s';

do $migration$
declare claim_def text; complete_def text; reserve_def text; claim_anchor text; complete_anchor text; reserve_anchor text;
begin
  claim_def := replace(pg_get_functiondef('public.claim_qa_installer_security_rechecks(text,uuid,integer)'::regprocedure),E'\r\n',E'\n');
  claim_anchor := $old$update public.qa_installer_security_holds set next_check_at=now()+interval '24 hours',$old$;
  if length(claim_def)-length(replace(claim_def,claim_anchor,'')) <> length(claim_anchor) then
    raise exception 'QA recheck claim retry anchor changed';
  end if;
  execute replace(claim_def,claim_anchor,
    $new$update public.qa_installer_security_holds set next_check_at=now()+interval '2 hours',$new$);

  complete_def := replace(pg_get_functiondef('public.complete_qa_installer_security_recheck(text,text,uuid,integer,integer,integer,timestamp with time zone)'::regprocedure),E'\r\n',E'\n');
  complete_anchor := $old$update public.qa_installer_security_holds set recheck_lease=null,recheck_lease_expires_at=null where sha256=p_sha256;$old$;
  if length(complete_def)-length(replace(complete_def,complete_anchor,'')) <> length(complete_anchor) then
    raise exception 'QA recheck completion cadence anchor changed';
  end if;
  execute replace(complete_def,complete_anchor,
    $new$update public.qa_installer_security_holds set recheck_lease=null,recheck_lease_expires_at=null,next_check_at=now()+interval '24 hours' where sha256=p_sha256;$new$);

  reserve_def := replace(pg_get_functiondef('public.reserve_qa_vt_candidate_request(text,uuid,text,text,uuid)'::regprocedure),E'\r\n',E'\n');
  reserve_anchor := $old$  update public.qa_vt_requests set candidate_id=c.id,recheck_lease=p_lease where id=request_id;$old$;
  if length(reserve_def)-length(replace(reserve_def,reserve_anchor,'')) <> length(reserve_anchor) then
    raise exception 'QA VirusTotal reservation lease hold anchor changed';
  end if;
  execute replace(reserve_def,reserve_anchor,reserve_anchor||$new$

  -- A granted lease lookup is metered and skipped the cache: hold the daily cadence.
  -- Never earlier than the claim's own value, so this only ever lengthens the wait.
  if p_lease is not null then
    update public.qa_installer_security_holds
      set next_check_at=greatest(next_check_at,now()+interval '24 hours')
      where sha256=p_sha256 and recheck_lease=p_lease;
  end if;$new$);
end;
$migration$;
