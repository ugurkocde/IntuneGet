-- Quota RPCs manage reservations and provider backoff. This reporter only
-- schedules the owning candidate after an inconclusive pre-execution lookup.
alter table public.qa_candidates
  add column vt_deferral_count smallint not null default 0
    check (vt_deferral_count between 0 and 3);

create function public.report_qa_vt_candidate_deferral(
  p_secret text, p_candidate_id uuid, p_run_id text, p_retry_at timestamptz
) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  candidate public.qa_candidates%rowtype;
  stamp timestamptz;
  retry_at timestamptz;
begin
  perform public.authenticate_qa_installer_recheck(p_secret);
  if p_retry_at is null or not isfinite(p_retry_at) then
    raise invalid_parameter_value using message = 'Invalid VirusTotal retry deadline';
  end if;
  if p_run_id is null or p_run_id !~ '^[1-9][0-9]*$' then
    return false;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch', 0));
  select * into candidate from public.qa_candidates
  where id = p_candidate_id and status = 'running' and test_level = 'psadt-package'
    and github_run_id = p_run_id
  for update;
  if not found then return false; end if;

  if candidate.vt_deferral_count >= 3 then
    update public.qa_candidates
    set attempts = greatest(attempts - 1, 0)
    where id = candidate.id;
    return public.report_qa_candidate_result(p_secret, candidate.id, 'error',
      'VirusTotal: awaiting engine coverage, rechecking daily');
  end if;

  stamp := clock_timestamp();
  retry_at := least(stamp + interval '24 hours', greatest(stamp + interval '1 minute', p_retry_at));
  update public.qa_candidates
  set status = 'queued',
      attempts = greatest(attempts - 1, 0),
      vt_deferral_count = candidate.vt_deferral_count + 1,
      next_retry_at = retry_at,
      dispatched_at = null,
      started_at = null,
      finished_at = null,
      github_run_id = null,
      github_run_url = null,
      phase = null,
      phase_started_at = null,
      phase_updated_at = null,
      failure_summary = 'VirusTotal: lookup deferred until ' || to_char(retry_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      updated_at = stamp
  where id = candidate.id;
  return true;
end;
$$;

revoke all on function public.report_qa_vt_candidate_deferral(text, uuid, text, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.report_qa_vt_candidate_deferral(text, uuid, text, timestamptz) to anon;
