-- Offline held-installer VirusTotal recheck claim for paused/idle QA periods.
-- Mirrors public.claim_qa_installer_security_rechecks without requiring an
-- active psadt-package QA run, capped to p_limit in [1, 2].
set local lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.claim_qa_installer_security_rechecks_offline(p_secret text, p_limit integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $function$
declare held public.qa_installer_security_holds%rowtype; claimed jsonb := '[]'; lease uuid;
begin
  perform public.authenticate_qa_installer_recheck(p_secret);
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0));
  if p_limit is null or p_limit < 1 or p_limit > 2 then raise exception 'Invalid daily lookup limit'; end if;
  for held in select h.* from public.qa_installer_security_holds h
    where released_at is null and next_check_at <= now()
      -- checked_at is also written by cache refreshes, without a provider call.
      -- The immutable metered lookup ledger is the weekly cadence anchor.
      -- Awaiting demand is one uncorrelated hash set, never a per-hold probe.
      and (h.sha256 in (
          select lower(j.installer_sha256) from public.packaging_jobs j
            where j.status='awaiting_qa' and j.archived_at is null
          union
          select lower(c.installer_sha256) from public.packaging_jobs j
            join public.qa_candidates c on c.id=j.qa_candidate_id
            where j.status='awaiting_qa' and j.archived_at is null)
        or greatest(h.first_held_at,coalesce((select max(r.reserved_at)
          from public.qa_vt_requests r where r.sha256=h.sha256
            and r.operation='hash_lookup'),h.first_held_at)) <= now()-interval '7 days')
      and exists (select 1 from public.qa_candidates c where lower(c.installer_sha256)=h.sha256
        and c.test_level='psadt-package' and c.status <> 'superseded')
    order by (select max(c.priority) from public.qa_candidates c where lower(c.installer_sha256)=h.sha256) desc nulls last,
      next_check_at,sha256 limit p_limit for update of h skip locked
  loop
    lease := gen_random_uuid();
    update public.qa_installer_security_holds set next_check_at=now()+interval '2 hours',
      checked_at=now(),recheck_lease=lease,recheck_lease_expires_at=now()+interval '10 minutes'
      where sha256=held.sha256;
    update public.qa_candidates set next_retry_at=next_retry_at
      where lower(installer_sha256)=held.sha256 and status in ('queued','error');
    claimed := claimed || jsonb_build_array(jsonb_build_object('sha256',held.sha256,'lease',lease));
  end loop;
  return claimed;
end;
$function$;

revoke all on function public.claim_qa_installer_security_rechecks_offline(text,integer) from public, anon, authenticated;
grant execute on function public.claim_qa_installer_security_rechecks_offline(text,integer) to anon, service_role;
