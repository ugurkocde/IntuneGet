-- Lease-bound VirusTotal rate-limit deferral for offline held-installer rechecks.
-- Offline callers run with the publishable (anon) key and reserve hash lookups
-- against a claimed recheck_lease with candidate_id = null. This RPC records
-- Retry-After deadlines in qa_vt_request_budget.blocked_until using the same
-- authentication, lock order, reservation window and monotonic deadline guards
-- as public.defer_qa_vt_candidate_requests_until, without granting anon any
-- access to public.qa_candidates.
set local lock_timeout = '2s';

create or replace function public.defer_qa_vt_lease_requests_until(
  p_secret text,
  p_lease uuid,
  p_reservation uuid,
  p_retry_at timestamptz
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.authenticate_qa_installer_recheck(p_secret);
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch', 0));
  if p_lease is null
    or p_reservation is null
    or not exists(
      select 1
      from public.qa_vt_requests
      where id = p_reservation
        and recheck_lease = p_lease
    ) then
    raise exception 'QA VirusTotal reservation owner rejected';
  end if;
  perform public.defer_qa_vt_requests_until(p_reservation, p_retry_at);
end;
$$;

revoke all on function public.defer_qa_vt_lease_requests_until(text, uuid, uuid, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.defer_qa_vt_lease_requests_until(text, uuid, uuid, timestamptz)
  to anon;
