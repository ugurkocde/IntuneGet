-- Allow offline held-installer VirusTotal recheck leases (claimed via
-- public.claim_qa_installer_security_rechecks_offline) to reserve a metered
-- hash_lookup without an active dispatched/running QA candidate.
-- Every non-lease path, upload/analysis operation, quota, headroom, 24h hold,
-- ledger, advisory-lock and ACL rule remains unchanged.
set local lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.reserve_qa_vt_candidate_request(p_secret text, p_candidate_id uuid, p_sha256 text, p_operation text, p_lease uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare c public.qa_candidates%rowtype; intent public.qa_vt_submission_intents%rowtype;
  cached public.catalog_file_reputation%rowtype; reservation jsonb; request_id uuid;
begin
  perform public.authenticate_qa_installer_recheck(p_secret);
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0));
  select * into c from public.qa_candidates where id=p_candidate_id for update;
  -- Scan-only reservation: never dispatch, admit, upload or mutate the held candidate.
  if p_lease is null and p_operation='hash_lookup'
    and p_candidate_id='de979d31-562f-40ef-9dd1-3752fa091953' and c.status='queued' then
    if c.winget_id is distinct from 'Adobe.Acrobat.Reader.64-bit'
      or c.version is distinct from '26.003.22075' or c.architecture is distinct from 'x64'
      or c.test_level is distinct from 'psadt-package'
      or lower(c.installer_sha256) is distinct from '7bec66953457f6bc78bce9f0a1dcdde1c4cf2a8f8ac26f73fcecf5738f42f307'
      or upper(c.package_profile_sha256) is distinct from 'BE9876C429C9ADB461675ADC80E58E7890A7F5F41C26275BDD3DDA694C48CDCA'
      or p_sha256 is distinct from lower(c.installer_sha256)
      or clock_timestamp() >= '2026-11-11 21:00:00+00'::timestamptz
      or not exists(select 1 from public.qa_installer_security_holds
        where sha256=p_sha256 and released_at is null and malicious_verdicts=0)
      or exists(select 1 from public.catalog_file_reputation where sha256=p_sha256 and status='found')
      or exists(select 1 from public.qa_vt_requests where sha256=p_sha256
        and operation='hash_lookup' and candidate_id=c.id and recheck_lease is null
        and reserved_at >= '2026-11-11 00:00:00+00'::timestamptz) then
      raise exception 'QA VirusTotal scan-only binding rejected';
    end if;
    reservation := public.reserve_qa_vt_request(p_sha256,'hash_lookup');
    request_id := (reservation->>'reservationId')::uuid;
    if request_id is not null then
      update public.qa_vt_requests set candidate_id=c.id where id=request_id;
    end if;
    return reservation;
  end if;
  if ((not found or (c.status not in ('dispatched','running') and
        (p_lease is not null or p_operation not in ('hash_lookup','upload_url','upload','analysis_lookup')
          or not public.qa_vt_submission_identity(c.id,p_sha256))) or c.test_level is distinct from 'psadt-package')
      and not (p_operation='hash_lookup' and p_lease is not null and exists(
        select 1 from public.qa_installer_security_holds
        where sha256=p_sha256 and recheck_lease=p_lease
          and recheck_lease_expires_at > now() and released_at is null)))
    or p_sha256 is null or p_sha256 !~ '^[a-f0-9]{64}$' or p_sha256=repeat('0',64)
    or p_operation is null or p_operation not in ('hash_lookup','upload_url','upload','analysis_lookup') then
    raise exception 'QA VirusTotal request binding rejected';
  end if;
  if p_lease is not null then
    if p_operation <> 'hash_lookup' or not exists(select 1 from public.qa_installer_security_holds
      where sha256=p_sha256 and released_at is null and recheck_lease=p_lease
        and recheck_lease_expires_at > clock_timestamp())
      or exists(select 1 from public.qa_vt_requests where recheck_lease=p_lease) then
      raise exception 'QA VirusTotal recheck lease rejected';
    end if;
  elsif lower(c.installer_sha256) is distinct from p_sha256 then
    raise exception 'QA VirusTotal installer hash rejected';
  elsif p_operation in ('upload_url','upload')
    and p_sha256='7bec66953457f6bc78bce9f0a1dcdde1c4cf2a8f8ac26f73fcecf5738f42f307' then
    return jsonb_build_object('stop','defender_pilot_no_upload');
  elsif p_operation='hash_lookup' then
    if c.status not in ('dispatched','running') and
      (not public.qa_vt_submission_admissible(p_sha256) or exists(
        select 1 from public.qa_vt_submission_intents where sha256=p_sha256
          and upload_url_reserved_at is not null) and not public.qa_vt_upload_url_recovery_ready(c.id,p_sha256)) then
      raise exception 'Public installer terminal lookup unavailable';
    end if;
    select * into cached from public.catalog_file_reputation where sha256=p_sha256;
    if found and cached.status='found' and cached.engine_count_version=2
      and cached.malicious between 0 and 9999 and cached.suspicious between 0 and 9999
      and cached.total_engines between 1 and 9999
      and cached.malicious::bigint+cached.suspicious::bigint <= cached.total_engines
      and cached.analyzed_at is not null and cached.analyzed_at <= clock_timestamp()
      and cached.checked_at > clock_timestamp()-interval '7 days'
      and cached.checked_at <= clock_timestamp() and cached.retry_after > clock_timestamp() then
      return jsonb_build_object('cached',jsonb_build_object('malicious',cached.malicious,
        'suspicious',cached.suspicious,'totalEngines',cached.total_engines,'analyzedAt',cached.analyzed_at));
    end if;
    if (select count(*) from public.qa_vt_requests where candidate_id=c.id
      and operation='hash_lookup' and recheck_lease is null
      and (c.status in ('dispatched','running') or reserved_at>=c.finished_at))>=2 then
      raise exception 'QA VirusTotal candidate lookup budget exhausted';
    end if;
  else
    select * into intent from public.qa_vt_submission_intents where sha256=p_sha256 for update;
    if not found or intent.candidate_id is distinct from c.id
      or not public.qa_vt_submission_identity(c.id,p_sha256) then
      raise exception 'Public installer submission intent unavailable';
    end if;
    if p_operation='upload_url' and intent.upload_url_reserved_at is not null then
      perform 1 from public.qa_vt_upload_url_recovery_grants g where g.sha256=p_sha256
        and g.candidate_id=c.id and g.consumed_at is null for update;
      if not found or not public.qa_vt_upload_url_recovery_ready(c.id,p_sha256)
        or intent.hash_not_found_at <= (select granted_at from public.qa_vt_upload_url_recovery_grants where sha256=p_sha256) then
        raise exception 'Public installer URL recovery proof unavailable';
      end if;
    end if;
    if p_operation in ('upload_url','upload') then
      if not public.qa_vt_submission_admissible(p_sha256) then
        raise exception 'Public installer submission admission rejected';
      end if;
      -- The authenticated caller reports an actual provider404 against this
      -- exact reserved request. Cache absence is never proof of a missing file.
      if intent.hash_lookup_reservation_id is null or intent.hash_not_found_at is null
        or (p_operation='upload_url' and (intent.hash_not_found_at<=clock_timestamp()-interval '5 minutes'
          or intent.hash_not_found_at>clock_timestamp()))
        or (p_operation='upload' and (intent.upload_url_reserved_at is null
          or intent.upload_url_reserved_at<=clock_timestamp()-interval '10 minutes'
          or intent.upload_url_reserved_at>clock_timestamp())) then
        raise exception 'Public installer provider404 proof unavailable';
      end if;
      if intent.verified_at <= clock_timestamp()-interval '6 hours' or intent.outcome<>'pending'
        or intent.upload_reserved_at is not null
        or (p_operation='upload_url' and intent.upload_url_reserved_at is not null
          and not public.qa_vt_upload_url_recovery_ready(c.id,p_sha256)) then
        raise exception 'Public installer submission already reserved or stale';
      end if;
    elsif intent.upload_reserved_at is null or intent.analysis_id is null or intent.outcome<>'submitted'
      or (select count(*) from public.qa_vt_requests where candidate_id=c.id and operation='analysis_lookup')>=3 then
      raise exception 'Public installer analysis unavailable';
    end if;
  end if;
  -- Bind the server-established dispatch to the first observed GitHub run.
  if p_lease is null and p_operation in ('hash_lookup','upload_url','upload','analysis_lookup')
    and public.qa_vt_submission_identity(c.id,p_sha256) then
    update public.qa_vt_submission_intents set github_run_id=c.github_run_id
      where sha256=p_sha256 and github_run_id is null;
  end if;
  -- Reuse the unchanged global advisory lock, limits and Retry-After function.
  -- Its transaction lock remains held while this reservation is bound below.
  reservation := public.reserve_qa_vt_request(p_sha256,p_operation,p_lease is not null);
  request_id := (reservation->>'reservationId')::uuid;
  if request_id is null then return reservation; end if;
  update public.qa_vt_requests set candidate_id=c.id,recheck_lease=p_lease where id=request_id;

  -- A granted lease lookup is metered and skipped the cache: hold the daily cadence.
  -- Never earlier than the claim's own value, so this only ever lengthens the wait.
  if p_lease is not null then
    update public.qa_installer_security_holds
      set next_check_at=greatest(next_check_at,now()+interval '24 hours')
      where sha256=p_sha256 and recheck_lease=p_lease;
  end if;
  if p_operation='upload_url' then
    if intent.upload_url_reserved_at is not null then
      update public.qa_vt_upload_url_recovery_grants set consumed_at=clock_timestamp(),consumed_request_id=request_id
        where sha256=p_sha256 and candidate_id=c.id and consumed_at is null;
      if not found then raise exception 'Public installer URL recovery already consumed';end if;
    end if;
    update public.qa_vt_submission_intents set upload_url_reserved_at=clock_timestamp() where sha256=p_sha256;
  elsif p_operation='upload' then
    update public.qa_vt_submission_intents set upload_reserved_at=clock_timestamp() where sha256=p_sha256;
  end if;
  if p_operation in ('upload_url','upload') then
    reservation := reservation || jsonb_build_object('installerUrl',intent.execution_installer_url);
  elsif p_operation='analysis_lookup' then
    reservation := reservation || jsonb_build_object('analysisId',intent.analysis_id);
  end if;
  return reservation;
end;
$function$;

revoke all on function public.reserve_qa_vt_candidate_request(text,uuid,text,text,uuid) from public,anon,authenticated;
grant execute on function public.reserve_qa_vt_candidate_request(text,uuid,text,text,uuid) to anon,service_role;
