-- Allow verified public installers held for missing coverage to enter the
-- existing metered upload flow without dispatching a QA candidate.
begin;
set local lock_timeout = '2s';

create table public.qa_vt_coverage_uploads (
  sha256 text primary key check (sha256 ~ '^[a-f0-9]{64}$' and sha256 <> repeat('0',64)),
  candidate_id uuid not null,
  installer_url text not null,
  profile_sha256 text not null,
  lease uuid unique,
  lease_expires_at timestamptz,
  attempts smallint not null check (attempts between 1 and 5),
  next_attempt_at timestamptz not null,
  hash_lookups smallint not null default 0 check (hash_lookups between 0 and 2),
  terminal_outcome text check (terminal_outcome in ('integrity_failed','too_large'))
);
alter table public.qa_vt_coverage_uploads enable row level security;
revoke all on public.qa_vt_coverage_uploads from public,anon,authenticated,service_role;

alter table public.qa_vt_submission_intents add column submission_offered_at timestamptz;

create function public.qa_vt_coverage_candidate_identity(p_candidate_id uuid,p_sha256 text)
returns boolean language sql stable security invoker set search_path = '' as $$
  select exists(select 1 from public.qa_candidates c
    where c.id=p_candidate_id and lower(c.installer_sha256)=p_sha256
      and p_sha256 ~ '^[a-f0-9]{64}$' and p_sha256<>repeat('0',64)
      and p_sha256<>'7bec66953457f6bc78bce9f0a1dcdde1c4cf2a8f8ac26f73fcecf5738f42f307'
      and c.test_level='psadt-package' and c.package_profile_sha256 ~ '^[A-Fa-f0-9]{64}$'
      and (c.status='queued' or (c.status='error' and c.phase='scanning_installer'
        and c.failure_summary='VirusTotal: awaiting engine coverage, rechecking daily'))
      and lower(c.winget_id) not like 'custom.%' and lower(c.winget_id) not like 'intuneget.curated.%'
      and c.installer_url ~ '^https://([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}(:443)?(/|$)'
      and lower(split_part(split_part(substring(c.installer_url from 9),'/',1),':',1))
        !~ '(\.localhost$|\.local$|\.internal$)'
      and c.installer_url !~ '[[:space:]#]'
      and exists(select 1 from public.qa_installer_security_holds h
        where h.sha256=p_sha256 and h.released_at is null and h.malicious_verdicts=0)
      and not exists(select 1 from public.qa_candidates newer
        where lower(newer.winget_id)=lower(c.winget_id) and newer.architecture=c.architecture
          and newer.status<>'superseded'
          and (newer.enqueued_at,newer.id)>(c.enqueued_at,c.id)))
$$;
revoke all on function public.qa_vt_coverage_candidate_identity(uuid,text) from public,anon,authenticated;
grant execute on function public.qa_vt_coverage_candidate_identity(uuid,text) to service_role;

create function public.qa_vt_coverage_upload_source(p_candidate_id uuid,p_sha256 text)
returns boolean language sql stable security invoker set search_path = '' as $$
  select public.qa_vt_coverage_candidate_identity(p_candidate_id,p_sha256)
    and not exists(select 1 from public.catalog_file_reputation r
      where r.sha256=p_sha256 and r.status='found')
    and not exists(select 1 from public.qa_candidates c
      join public.qa_package_blocks b on lower(b.winget_id)=lower(c.winget_id)
        and b.version=c.version and b.architecture=c.architecture
      where c.id=p_candidate_id and lower(b.installer_sha256)=p_sha256)
    and not exists(select 1 from public.installer_health h
      where lower(h.expected_sha256)=p_sha256 and h.status='quarantined')
    and not exists(select 1 from public.qa_vt_submission_intents i
      left join public.qa_candidates active on active.id=i.candidate_id
      where i.sha256=p_sha256 and (i.upload_url_reserved_at is not null or i.upload_reserved_at is not null
        or i.analysis_id is not null or i.analysis_recorded_at is not null
        or i.outcome not in ('pending','too_large') or active.status in ('dispatched','running')))
$$;
revoke all on function public.qa_vt_coverage_upload_source(uuid,text) from public,anon,authenticated;

create function public.claim_qa_vt_coverage_upload(p_secret text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare offer record; stamp timestamptz; lease_id uuid;
begin
  perform public.authenticate_qa_installer_recheck(p_secret);
  if not pg_try_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0)) then
    return jsonb_build_object('stop','no_eligible_work');
  end if;
  stamp:=clock_timestamp();
  if exists(select 1 from public.qa_vt_request_budget where id=true and blocked_until>stamp) then
    return jsonb_build_object('stop','no_eligible_work');
  end if;

  -- Restrict candidates by held hash before checking source identity and demand.
  with due_holds as materialized (
    select h.sha256 from public.qa_installer_security_holds h
    left join public.qa_vt_coverage_uploads a on a.sha256=h.sha256
    where h.released_at is null and h.malicious_verdicts=0
      and (a.sha256 is null or (a.attempts<5 and a.hash_lookups<2 and a.terminal_outcome is null
        and a.next_attempt_at<=stamp and (a.lease_expires_at is null or a.lease_expires_at<=stamp)))
  ), eligible as materialized (
    select distinct on (h.sha256) h.sha256,c.id,c.enqueued_at,c.installer_url,c.package_profile_sha256
    from due_holds h
    cross join lateral (
      select c.id,c.enqueued_at,c.installer_url,c.package_profile_sha256
      from public.qa_candidates c
      where lower(c.installer_sha256)=h.sha256
        and c.test_level='psadt-package' and c.status in ('queued','error')
      offset 0
    ) c
    where public.qa_vt_coverage_upload_source(c.id,h.sha256)
    order by h.sha256,c.enqueued_at desc,c.id desc
  )
  select e.* into offer from eligible e
  cross join lateral (
    select count(*) as jobs, count(distinct j.tenant_id) as tenants
    from public.packaging_jobs j where j.qa_candidate_id=e.id and j.status='awaiting_qa'
  ) demand
  order by (demand.jobs>0) desc,demand.tenants desc,e.enqueued_at,e.id limit 1;

  if not found then return jsonb_build_object('stop','no_eligible_work');end if;
  lease_id:=gen_random_uuid();
  insert into public.qa_vt_coverage_uploads as a
    (sha256,candidate_id,installer_url,profile_sha256,lease,lease_expires_at,attempts,next_attempt_at)
  values(offer.sha256,offer.id,offer.installer_url,offer.package_profile_sha256,
    lease_id,stamp+interval '20 minutes',1,stamp+interval '6 hours')
  on conflict (sha256) do update set candidate_id=excluded.candidate_id,
    installer_url=excluded.installer_url,profile_sha256=excluded.profile_sha256,
    lease=excluded.lease,lease_expires_at=excluded.lease_expires_at,
    attempts=a.attempts+1,next_attempt_at=excluded.next_attempt_at;
  return jsonb_build_object('stop','no_eligible_work','nextCoverage',jsonb_build_object(
    'candidateId',offer.id,'sha256',offer.sha256,'profileSha256',offer.package_profile_sha256,
    'installerUrl',offer.installer_url,'coverageLease',lease_id));
end;
$$;
revoke all on function public.claim_qa_vt_coverage_upload(text) from public,anon,authenticated,service_role;
grant execute on function public.claim_qa_vt_coverage_upload(text) to anon,service_role;

create function public.record_qa_vt_coverage_preflight(p_secret text,p_coverage_lease uuid,
  p_candidate_id uuid,p_sha256 text,p_outcome text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare attempt public.qa_vt_coverage_uploads%rowtype; c public.qa_candidates%rowtype; stamp timestamptz;
begin
  perform public.authenticate_qa_installer_recheck(p_secret);
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0));
  stamp:=clock_timestamp();
  select * into attempt from public.qa_vt_coverage_uploads
    where sha256=p_sha256 and candidate_id=p_candidate_id and lease=p_coverage_lease
      and lease_expires_at>stamp for update;
  if not found or p_outcome is null or p_outcome not in ('verified','integrity_failed','too_large') then
    raise exception 'QA coverage preflight lease rejected';
  end if;
  select * into c from public.qa_candidates where id=p_candidate_id for update;
  if not found or c.installer_url is distinct from attempt.installer_url
    or c.package_profile_sha256 is distinct from attempt.profile_sha256
    or not public.qa_vt_coverage_upload_source(p_candidate_id,p_sha256)
    or exists(select 1 from public.qa_vt_request_budget where id=true and blocked_until>stamp) then
    raise exception 'QA coverage preflight identity rejected';
  end if;
  if p_outcome='verified' then
    insert into public.qa_vt_submission_intents as i
      (sha256,candidate_id,winget_id,version,architecture,manifest_installer_url,execution_installer_url,
       preflight_cache_key,verified_at,profile_sha256,outcome)
    values(p_sha256,c.id,c.winget_id,c.version,c.architecture,c.installer_url,c.installer_url,
      'qa-vt-coverage:'||p_coverage_lease,stamp,c.package_profile_sha256,'pending')
    on conflict (sha256) do update set candidate_id=excluded.candidate_id,winget_id=excluded.winget_id,
      version=excluded.version,architecture=excluded.architecture,manifest_installer_url=excluded.manifest_installer_url,
      execution_installer_url=excluded.execution_installer_url,preflight_cache_key=excluded.preflight_cache_key,
      verified_at=excluded.verified_at,profile_sha256=excluded.profile_sha256,outcome='pending',
      github_run_id=null,dispatch_started_at=null,dispatch_attempt=null,
      hash_lookup_reservation_id=null,hash_not_found_at=null,submission_offered_at=null
    where i.outcome in ('pending','too_large') and i.upload_url_reserved_at is null and i.upload_reserved_at is null
      and i.analysis_id is null and i.analysis_recorded_at is null;
    if not found then raise exception 'QA coverage submission intent changed';end if;
  end if;
  update public.qa_vt_coverage_uploads set lease=null,lease_expires_at=null,
    terminal_outcome=case when p_outcome<>'verified' then p_outcome end where sha256=p_sha256;
  return jsonb_build_object('admitted',p_outcome='verified');
end;
$$;
revoke all on function public.record_qa_vt_coverage_preflight(text,uuid,uuid,text,text)
  from public,anon,authenticated,service_role;
grant execute on function public.record_qa_vt_coverage_preflight(text,uuid,uuid,text,text) to anon,service_role;

create or replace function public.qa_vt_submission_identity(p_candidate_id uuid,p_sha256 text)
returns boolean language sql stable security invoker set search_path = '' as $$
  select exists(select 1 from public.qa_vt_submission_intents i
    join public.qa_candidates c on c.id=i.candidate_id
    where c.id=p_candidate_id and i.sha256=p_sha256
      and c.test_level='psadt-package' and lower(c.installer_sha256)=i.sha256
      and c.winget_id=i.winget_id and c.version=i.version and c.architecture=i.architecture
      and c.installer_url=i.manifest_installer_url
      and c.dispatched_at=i.dispatch_started_at and c.attempts=i.dispatch_attempt
      and c.package_profile_sha256=i.profile_sha256
      and c.github_run_id ~ '^[1-9][0-9]*$'
      and (i.github_run_id is null or i.github_run_id=c.github_run_id)
      and (c.status in ('dispatched','running') or
        (c.status in ('error','failed','passed') and c.phase='publishing' and c.finished_at is not null)
        or (c.phase='scanning_installer' and public.qa_vt_terminal_identity(c.id)
          and i.preflight_cache_key like 'qa-vt-terminal:%'
          and exists(select 1 from public.qa_vt_metadata_rechecks q
            where q.candidate_id=c.id and q.run_id=c.github_run_id
              and q.sha256=i.sha256 and q.profile_sha256=i.profile_sha256
              and q.preflight_completed_at=i.verified_at)))
      and not exists(select 1 from public.qa_candidates newer
        where lower(newer.winget_id)=lower(c.winget_id) and newer.architecture=c.architecture
          and newer.status<>'superseded' and newer.enqueued_at>c.enqueued_at
          and (lower(newer.installer_sha256) is distinct from i.sha256
            or newer.package_profile_sha256 is distinct from i.profile_sha256
            or newer.version is distinct from i.version)))
    or exists(select 1 from public.qa_vt_submission_intents i
      join public.qa_candidates c on c.id=i.candidate_id
      where c.id=p_candidate_id and i.sha256=p_sha256 and i.preflight_cache_key like 'qa-vt-coverage:%'
        and c.winget_id=i.winget_id and c.version=i.version and c.architecture=i.architecture
        and c.installer_url=i.manifest_installer_url and c.installer_url=i.execution_installer_url
        and c.package_profile_sha256=i.profile_sha256
        and public.qa_vt_coverage_candidate_identity(c.id,p_sha256))
$$;

CREATE OR REPLACE FUNCTION public.reserve_qa_vt_candidate_request(p_secret text, p_candidate_id uuid, p_sha256 text, p_operation text, p_lease uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare c public.qa_candidates%rowtype; intent public.qa_vt_submission_intents%rowtype;
  cached public.catalog_file_reputation%rowtype; reservation jsonb; request_id uuid; coverage boolean := false;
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
  if p_lease is null then
    coverage:=exists(select 1 from public.qa_vt_submission_intents i
      where i.sha256=p_sha256 and i.candidate_id=c.id and i.preflight_cache_key like 'qa-vt-coverage:%');
    if coverage and p_operation in ('hash_lookup','upload_url','upload') and exists(
      select 1 from public.installer_health h where lower(h.expected_sha256)=p_sha256 and h.status='quarantined') then
      raise exception 'QA coverage upload quarantined';
    end if;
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
          and upload_url_reserved_at is not null) and (coverage or not public.qa_vt_upload_url_recovery_ready(c.id,p_sha256))) then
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
    if coverage then
      if not exists(select 1 from public.qa_vt_coverage_uploads a
        where a.sha256=p_sha256 and a.candidate_id=c.id and a.hash_lookups<2) then
        raise exception 'QA coverage lookup budget exhausted';
      end if;
    elsif (select count(*) from public.qa_vt_requests where candidate_id=c.id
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
      if coverage then raise exception 'QA coverage upload URL already reserved';end if;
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
  if p_lease is null and not coverage and p_operation in ('hash_lookup','upload_url','upload','analysis_lookup')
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
  if coverage and p_operation='hash_lookup' then
    update public.qa_vt_coverage_uploads set hash_lookups=hash_lookups+1 where sha256=p_sha256;
  end if;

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

CREATE OR REPLACE FUNCTION public.record_qa_vt_submission_analysis(p_secret text, p_candidate_id uuid, p_sha256 text, p_analysis_id text, p_outcome text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare intent public.qa_vt_submission_intents%rowtype; request public.qa_vt_requests%rowtype;
begin
  perform public.authenticate_qa_installer_recheck(p_secret);
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0));
  if not public.qa_vt_submission_identity(p_candidate_id,p_sha256) then raise exception 'QA submission candidate rejected'; end if;
  select * into intent from public.qa_vt_submission_intents where sha256=p_sha256
    and candidate_id=p_candidate_id for update;
  if not found then raise exception 'QA submission intent unavailable'; end if;
  if p_outcome='not_found' then
    if p_analysis_id is null or p_analysis_id !~ '^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$'
      or intent.outcome<>'pending' or (intent.upload_url_reserved_at is not null
        and not public.qa_vt_upload_url_recovery_ready(p_candidate_id,p_sha256))
      or intent.upload_reserved_at is not null
      or not public.qa_vt_submission_admissible(p_sha256) then
      raise exception 'QA submission provider404 proof rejected';
    end if;
    select * into request from public.qa_vt_requests where id=p_analysis_id::uuid;
    if not found or request.candidate_id is distinct from p_candidate_id
      or request.sha256 is distinct from p_sha256 or request.operation<>'hash_lookup'
      or request.recheck_lease is not null or request.metadata_candidate_id is not null
      or request.response_recorded_at is not null
      or request.reserved_at<=clock_timestamp()-interval '5 minutes'
      or request.reserved_at>clock_timestamp()
      or (intent.preflight_cache_key not like 'qa-vt-coverage:%' and request.reserved_at<intent.dispatch_started_at)
      or request.reserved_at<intent.verified_at
      or intent.hash_lookup_reservation_id=request.id
      or request.reserved_at<=intent.hash_not_found_at
      or (intent.upload_url_reserved_at is not null and request.reserved_at <=
        (select granted_at from public.qa_vt_upload_url_recovery_grants where sha256=p_sha256)) then
      raise exception 'QA submission provider404 reservation rejected';
    end if;
    update public.qa_vt_submission_intents set hash_lookup_reservation_id=request.id,
      hash_not_found_at=request.reserved_at where sha256=p_sha256;
    update public.qa_vt_requests set response_recorded_at=clock_timestamp()
      where id=request.id and response_recorded_at is null;
    if not found then raise exception 'QA terminal response already recorded'; end if;
    return;
  end if;
  if intent.outcome<>'pending'
    or p_outcome is null or p_outcome not in ('submitted','ambiguous','too_large','integrity_failed')
    or (p_outcome in ('submitted','ambiguous') and intent.upload_reserved_at is null)
    or (p_outcome='submitted' and (p_analysis_id is null or p_analysis_id !~ '^[A-Za-z0-9=_-]{1,200}$'))
    or (p_outcome<>'submitted' and p_analysis_id is not null) then
    raise exception 'QA submission analysis write rejected';
  end if;
  update public.qa_vt_submission_intents set analysis_id=p_analysis_id,
    outcome=p_outcome,analysis_recorded_at=clock_timestamp() where sha256=p_sha256;
  if p_outcome='submitted' and intent.preflight_cache_key like 'qa-vt-coverage:%' then
    update public.qa_installer_security_holds set next_check_at=least(next_check_at,clock_timestamp()+interval '15 minutes')
      where sha256=p_sha256 and released_at is null and malicious_verdicts=0;
  end if;
end;
$function$;

create or replace function public.complete_qa_vt_metadata_recheck(p_secret text,p_lease uuid,p_http_status integer,
  p_retry_at timestamptz default null,p_malicious integer default null,p_suspicious integer default null,
  p_total_engines integer default null,p_analyzed_at timestamptz default null) returns void
language plpgsql security definer set search_path = '' as $$
declare item public.qa_vt_metadata_rechecks%rowtype; cached public.catalog_file_reputation%rowtype;
  stamp timestamptz; fallback boolean:=false; request public.qa_vt_requests%rowtype;
  intent public.qa_vt_submission_intents%rowtype; candidate public.qa_candidates%rowtype; active_candidate_id uuid; coverage boolean;
begin
  perform public.authenticate_qa_installer_recheck(p_secret);
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0));
  stamp := clock_timestamp();
  select * into item from public.qa_vt_metadata_rechecks where lease=p_lease
    and state='leased' for update;
  if not found then
    -- Probe without a request row lock, then keep candidate/request lock order
    -- identical to reservation. The global dispatch advisory lock is held.
    select r.candidate_id,coalesce(i.preflight_cache_key like 'qa-vt-coverage:%',false)
      into active_candidate_id,coverage from public.qa_vt_requests r
      left join public.qa_vt_submission_intents i on i.sha256=r.sha256 and i.candidate_id=r.candidate_id
      where r.id=p_lease;
    select * into candidate from public.qa_candidates
      where id=active_candidate_id and finished_at is null and not coverage for update;
    if found then
      select * into request from public.qa_vt_requests where id=p_lease for update;
      if not found or request.candidate_id is distinct from candidate.id
        or request.recheck_lease is not null or request.metadata_candidate_id is not null
        or request.operation is distinct from 'hash_lookup' or request.response_recorded_at is not null
        or request.reserved_at<=stamp-interval '2 minutes' or request.reserved_at>stamp
        or candidate.status not in ('dispatched','running') or candidate.test_level is distinct from 'psadt-package'
        or candidate.dispatched_at is null or request.reserved_at<candidate.dispatched_at
        or lower(candidate.installer_sha256) is distinct from request.sha256
        or p_http_status is distinct from 200 or p_retry_at is not null then
        raise exception 'QA active response binding rejected';
      end if;
      item.sha256:=request.sha256;fallback:=true;
    else
    -- Terminal requests bind to finish time. Coverage requests instead bind
    -- to the verified preflight while the existing writer checks the verdict.
    select * into request from public.qa_vt_requests where id=p_lease for update;
    if not found or request.candidate_id is null or request.recheck_lease is not null
      or request.metadata_candidate_id is not null or request.operation not in ('hash_lookup','analysis_lookup')
      or request.response_recorded_at is not null or request.reserved_at<=stamp-interval '2 minutes'
      or request.reserved_at>stamp then raise exception 'QA terminal response reservation rejected'; end if;
    select * into candidate from public.qa_candidates where id=request.candidate_id;
    select * into intent from public.qa_vt_submission_intents where sha256=request.sha256;
    if (coverage and request.reserved_at<intent.verified_at)
      or (not coverage and (candidate.finished_at is null or request.reserved_at<candidate.finished_at))
      or intent.candidate_id is distinct from request.candidate_id
      or not public.qa_vt_submission_identity(request.candidate_id,request.sha256)
      or (request.operation='hash_lookup' and intent.outcome<>'pending')
      or (request.operation='analysis_lookup' and (intent.outcome<>'submitted'
        or intent.analysis_id is null or intent.analysis_recorded_at is null
        or request.reserved_at<=intent.analysis_recorded_at)) then
      raise exception 'QA terminal response identity rejected';
    end if;
    if p_http_status is null or not (p_http_status=200 or p_http_status=0
      or (request.operation='analysis_lookup' and p_http_status in (202,404))) then
      raise exception 'QA terminal response status rejected';
    end if;
    -- 0 means transport failure; 202 is a still-pending analysis and analysis404
    -- has no verdict. Hash404 and429 have their own authenticated writers.
    if p_http_status<>200 then
      if p_retry_at is not null or p_malicious is not null or p_suspicious is not null
        or p_total_engines is not null or p_analyzed_at is not null then
        raise exception 'QA terminal no-verdict payload rejected';
      end if;
      update public.qa_vt_requests set response_recorded_at=stamp
        where id=request.id and response_recorded_at is null;
      if not found then raise exception 'QA terminal response already recorded'; end if;
      return;
    end if;
    if p_retry_at is not null or (request.operation='analysis_lookup' and
      (intent.upload_reserved_at is null or p_analyzed_at is null
        or p_analyzed_at<intent.upload_reserved_at-interval '5 minutes')) then
      raise exception 'QA terminal analysis date rejected';
    end if;
    item.sha256:=request.sha256;fallback:=true;
    end if;
  end if;
  -- A late 429 can still defer globally while this exact lease has not been
  -- replaced. Success never accepts an expired lease. Future HTTP timeout <2min.
  if (not fallback and item.lease is null) or p_http_status is null or p_http_status not between 0 and 599
    or (item.lease_expires_at<=stamp and p_http_status<>429) then
    raise exception 'QA VirusTotal metadata lease rejected';
  end if;
  if p_http_status=200 then
    if p_malicious is null or p_suspicious is null or p_total_engines is null
      or p_malicious not between 0 and 9999 or p_suspicious not between 0 and 9999
      or p_total_engines not between 1 and 9999 or p_malicious::bigint+p_suspicious::bigint>p_total_engines
      or p_analyzed_at is null or not isfinite(p_analyzed_at) or p_analyzed_at>stamp then
      raise exception 'Invalid VirusTotal metadata verdict';
    end if;
    insert into public.catalog_file_reputation(sha256,status,malicious,suspicious,total_engines,
      engine_count_version,analyzed_at,checked_at,retry_after)
    values(item.sha256,'found',p_malicious,p_suspicious,p_total_engines,2,p_analyzed_at,stamp,stamp+interval '7 days')
    on conflict(sha256) do update set status=excluded.status,malicious=excluded.malicious,
      suspicious=excluded.suspicious,total_engines=excluded.total_engines,engine_count_version=2,
      analyzed_at=excluded.analyzed_at,checked_at=excluded.checked_at,retry_after=excluded.retry_after
    where excluded.analyzed_at>=coalesce(catalog_file_reputation.analyzed_at,'-infinity'::timestamptz)
      and excluded.checked_at>=coalesce(catalog_file_reputation.checked_at,'-infinity'::timestamptz);
    select * into cached from public.catalog_file_reputation where sha256=item.sha256;
    if cached.status is distinct from 'found' or cached.engine_count_version is distinct from 2
      or cached.malicious is null or cached.suspicious is null or cached.total_engines is null
      or cached.malicious not between 0 and 9999 or cached.suspicious not between 0 and 9999
      or cached.total_engines not between 1 and 9999
      or cached.malicious::bigint+cached.suspicious::bigint>cached.total_engines
      or cached.analyzed_at is null or cached.analyzed_at>stamp
      or cached.checked_at is null or cached.checked_at>stamp
      or cached.checked_at<=stamp-interval '7 days' or cached.retry_after is null or cached.retry_after<=stamp then
      raise exception 'Newer VirusTotal cache evidence is not qualified';
    end if;
    update public.qa_vt_metadata_rechecks set state='resolved',last_http_status=200,
      malicious=cached.malicious,suspicious=cached.suspicious,total_engines=cached.total_engines,
      analyzed_at=cached.analyzed_at,checked_at=cached.checked_at,lease=null,lease_expires_at=null where candidate_id=item.candidate_id and run_id=item.run_id;
  else
    if p_retry_at is not null and (not isfinite(p_retry_at) or p_retry_at<=stamp or p_retry_at>stamp+interval '31 days') then
      raise exception 'Invalid VirusTotal metadata retry deadline';
    end if;
    p_retry_at := greatest(p_retry_at,stamp+interval '15 minutes');
    if p_http_status=429 then perform public.defer_qa_vt_requests_until(item.reservation_id,p_retry_at); end if;
    update public.qa_vt_metadata_rechecks set state='pending',last_http_status=p_http_status,
      retry_at=greatest(retry_at,p_retry_at),lease=null,lease_expires_at=null where candidate_id=item.candidate_id and run_id=item.run_id;
  end if;
  if fallback then
    update public.qa_vt_requests set response_recorded_at=stamp
      where id=request.id and response_recorded_at is null;
    if not found then raise exception 'QA terminal response already recorded'; end if;
  end if;
end;
$$;

CREATE OR REPLACE FUNCTION public.claim_qa_vt_metadata_recheck(p_secret text, p_public_capable boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare item public.qa_vt_metadata_rechecks%rowtype; cached public.catalog_file_reputation%rowtype;
  reservation jsonb; refusal jsonb; stamp timestamptz; last_lane text; lane text; submission public.qa_vt_submission_intents%rowtype; candidate public.qa_candidates%rowtype;
begin
  perform public.authenticate_qa_installer_recheck(p_secret);
  if p_public_capable is null then raise exception 'QA VT capability required';end if;
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0));
  stamp := clock_timestamp();
  update public.qa_vt_metadata_rechecks set state='escalated',lease=null,lease_expires_at=null
    where state in ('pending','leased') and (attempts>=6 or first_queued_at < stamp-interval '14 days')
      and (lease_expires_at is null or lease_expires_at<=stamp);
  select q.last_lane into last_lane from public.qa_vt_claim_lane q where q.id=true for update;
  if not found then raise exception 'QA VT offer cursor unavailable';end if;
  -- Try the opposite lane, falling back when it has no eligible offer.
  -- Flips record offers, including those that never make a provider reservation.
  foreach lane in array case when not p_public_capable then array['metadata'] when last_lane='metadata' then array['public','metadata'] else array['metadata','public'] end loop
  if lane='public' then
    if not exists(select 1 from public.qa_vt_request_budget where id=true and blocked_until>stamp) then
    select i.* into submission from public.qa_vt_submission_intents i
      where i.outcome='submitted' and i.analysis_id ~ '^[A-Za-z0-9=_-]{1,200}$'
        and public.qa_vt_submission_identity(i.candidate_id,i.sha256)
        and not exists(select 1 from public.catalog_file_reputation r where r.sha256=i.sha256 and r.status='found')
        and (select count(*) from public.qa_vt_requests r where r.candidate_id=i.candidate_id and r.operation='analysis_lookup')<3
        and coalesce((select max(r.reserved_at) from public.qa_vt_requests r
          where r.candidate_id=i.candidate_id and r.operation='analysis_lookup'),i.analysis_recorded_at)<=stamp-interval '10 minutes'
      order by i.analysis_recorded_at,i.candidate_id limit 1;
    if found then
      update public.qa_vt_claim_lane set last_lane='public',updated_at=stamp where id=true;
      return jsonb_build_object('stop','no_eligible_work','nextAnalysis',jsonb_build_object(
        'candidateId',submission.candidate_id,'sha256',submission.sha256));
    end if;
    select i.* into submission from (
      -- Keep the cheap eligibility filter ahead of the public submission helpers.
      select * from public.qa_vt_submission_intents
      where outcome='pending' and upload_reserved_at is null
        and preflight_cache_key not like 'qa-vt-coverage:%'
        and verified_at>statement_timestamp()-interval '6 hours'
        and verified_at<=statement_timestamp()
      offset 0
    ) i
      join public.qa_candidates terminal on terminal.id=i.candidate_id
      where (i.upload_url_reserved_at is null or public.qa_vt_upload_url_recovery_ready(i.candidate_id,i.sha256))
        and public.qa_vt_submission_admissible(i.sha256)
        and (select count(*) from public.qa_vt_requests r where r.candidate_id=i.candidate_id
          and r.operation='hash_lookup' and r.recheck_lease is null
          and (terminal.status in ('dispatched','running') or r.reserved_at>=terminal.finished_at))<2
      order by i.submission_offered_at nulls first,i.verified_at,i.candidate_id limit 1;
    if found then
      update public.qa_vt_claim_lane set last_lane='public',updated_at=stamp where id=true;
      update public.qa_vt_submission_intents set submission_offered_at=stamp where sha256=submission.sha256;
      return jsonb_build_object('stop','no_eligible_work','nextSubmission',jsonb_build_object(
        'candidateId',submission.candidate_id,'sha256',submission.sha256,
        'installerUrl',submission.execution_installer_url));
    end if;
    end if;
  else
  -- Materialize active hashes once for this statement's snapshot.
  with active_leases as materialized (
    select sha256 from public.qa_vt_metadata_rechecks
    where (state='leased' and lease_expires_at>stamp)
      or preflight_lease_expires_at>stamp
  )
  select q.* into item from public.qa_vt_metadata_rechecks q
    join public.qa_candidates c on c.id=q.candidate_id and c.github_run_id=q.run_id
      and c.package_profile_sha256=q.profile_sha256 and lower(c.installer_sha256)=q.sha256
    -- A single indexed lookup distinguishes absent, reusable and stale found verdicts.
    -- OFFSET 0 keeps the lookup correlated to the candidate hash.
    left join lateral (
      select (r.engine_count_version=2
        and r.malicious between 0 and 9999 and r.suspicious between 0 and 9999
        and r.total_engines between 1 and 9999
        and r.malicious::bigint+r.suspicious::bigint<=r.total_engines
        and r.analyzed_at is not null and r.analyzed_at<=stamp
        and r.checked_at>stamp-interval '7 days' and r.checked_at<=stamp and r.retry_after>stamp) is true as usable
      from public.catalog_file_reputation r
      where r.sha256=q.sha256 and r.status='found'
      offset 0
    ) cache on true
    -- Keep this expression in sync with qa_vt_post_analysis_hash_recheck_ready.
    cross join lateral (
      select exists(select 1 from public.qa_vt_submission_intents i
          join public.qa_candidates c on c.id=i.candidate_id
          where i.candidate_id=q.candidate_id and i.sha256=q.sha256
            and i.github_run_id=q.run_id and i.profile_sha256=q.profile_sha256
            and public.qa_vt_submission_identity(i.candidate_id,i.sha256)
            and i.outcome='submitted' and i.upload_reserved_at is not null
            and i.analysis_id ~ '^[A-Za-z0-9=_-]{1,200}$' and i.analysis_recorded_at is not null
            and (select count(*) from public.qa_vt_requests r where r.candidate_id=i.candidate_id
              and r.sha256=i.sha256 and r.operation='analysis_lookup'
              and r.reserved_at>i.analysis_recorded_at)>=3
            and (select max(r.reserved_at) from public.qa_vt_requests r where r.candidate_id=i.candidate_id
              and r.sha256=i.sha256 and r.operation='analysis_lookup')<=stamp-interval '10 minutes'
            and not exists(select 1 from public.qa_vt_requests r where r.sha256=i.sha256
              and r.operation='hash_lookup' and r.reserved_at>i.analysis_recorded_at)
            and not exists(select 1 from public.qa_installer_security_holds h
              where h.sha256=i.sha256 and h.released_at is null and h.malicious_verdicts>0)
            and not exists(select 1 from public.installer_health h
              where lower(h.expected_sha256)=i.sha256 and h.status='quarantined')
            and not exists(select 1 from public.qa_package_blocks b
              where lower(b.winget_id)=lower(i.winget_id) and b.version=i.version
                and b.architecture=i.architecture and lower(b.installer_sha256)=i.sha256)) as post_analysis_ready
    ) readiness
    where q.state in ('pending','leased') and q.retry_at<=stamp
      and (q.lease_expires_at is null or q.lease_expires_at<=stamp)
      and (q.preflight_lease_expires_at is null or q.preflight_lease_expires_at<=stamp)
      and c.finished_at is not null and c.phase='publishing'
      and c.status in ('error','passed','failed') and c.test_level='psadt-package'
      -- The publishing-only branch of qa_vt_terminal_identity. The joined
      -- queue hash already equals lower(c.installer_sha256).
      and c.finished_at<=statement_timestamp() and c.dispatched_at is not null and c.attempts is not null
      and c.github_run_id ~ '^[1-9][0-9]*$' and c.package_profile_sha256 ~ '^[A-Fa-f0-9]{64}$'
      and q.sha256 ~ '^[a-f0-9]{64}$' and q.sha256<>repeat('0',64)
      and not exists(select 1 from public.qa_candidates newer
        where lower(newer.winget_id)=lower(c.winget_id) and newer.architecture=c.architecture
          and newer.status<>'superseded' and newer.enqueued_at>c.enqueued_at
          and (lower(newer.installer_sha256) is distinct from q.sha256
            or newer.package_profile_sha256 is distinct from c.package_profile_sha256
            or newer.version is distinct from c.version))
      -- Cache reuse is quota-free. Only unresolved, non-passed tuples may
      -- enter the provider/preflight path; a found verdict is never re-looked up.
      and (cache.usable is true
      or (c.status<>'passed' and cache.usable is null
        and (q.last_http_status is distinct from 404
          or (p_public_capable and q.state='pending' and q.preflight_completed_at is null
            and q.preflight_attempts<2 and q.attempts<6
            -- Match qa_vt_terminal_public_source using the joined candidate.
            -- Terminal identity is already required above.
            and c.winget_id is not null and lower(c.winget_id) not like 'custom.%'
            and lower(c.winget_id) not like 'intuneget.curated.%'
            and c.installer_url ~ '^https://[A-Za-z0-9][A-Za-z0-9.-]*[A-Za-z0-9](:443)?(/|$)'
            and split_part(substring(c.installer_url from 9),'/',1) !~ '^[0-9.]+(:443)?$'
            and lower(split_part(split_part(substring(c.installer_url from 9),'/',1),':',1)) !~ '(^localhost$|\.localhost$|\.local$|\.internal$|\.$)'
            and c.installer_url !~ '[[:space:]#]'
            and not exists(select 1 from public.qa_installer_security_holds h
              where h.sha256=lower(c.installer_sha256) and h.released_at is null and h.malicious_verdicts>0)
            and not exists(select 1 from public.qa_package_blocks b
              where lower(b.winget_id)=lower(c.winget_id) and b.version=c.version
                and b.architecture=c.architecture and lower(b.installer_sha256)=lower(c.installer_sha256))
            and not exists(select 1 from public.installer_health h
              where lower(h.expected_sha256)=lower(c.installer_sha256) and h.status='quarantined')
            and not exists(select 1 from public.qa_vt_submission_intents i
              where i.sha256=lower(c.installer_sha256) and
                (i.outcome<>'pending' or i.upload_url_reserved_at is not null or i.upload_reserved_at is not null
                  or i.analysis_id is not null or i.analysis_recorded_at is not null
                  or exists(select 1 from public.qa_candidates active where active.id=i.candidate_id
                    and active.status in ('dispatched','running'))))
            and not exists(select 1 from public.qa_vt_request_budget where id=true and blocked_until>stamp))
          or (q.last_http_status=404 and q.state='pending' and q.attempts<6
            and readiness.post_analysis_ready))
        and (q.last_http_status=404 or not exists(select 1 from public.qa_vt_requests r
          where r.sha256=q.sha256 and r.metadata_candidate_id is not null
            and r.reserved_at>stamp-interval '1 hour'))))
      and not exists(select 1 from active_leases other where other.sha256=q.sha256)
    order by exists(select 1 from public.packaging_jobs j where j.qa_candidate_id=q.candidate_id and j.status='awaiting_qa') desc,
      readiness.post_analysis_ready desc,
      coalesce(p_public_capable and q.last_http_status=404 and q.state='pending' and q.preflight_completed_at is null
        and q.preflight_attempts<2,false) desc,
      (c.status='error') desc,q.attempts,q.retry_at,q.candidate_id limit 1 for update of q skip locked;
  if not found then continue;end if;
  select * into cached from public.catalog_file_reputation where sha256=item.sha256;
  if found and cached.status='found' and cached.engine_count_version=2
    and cached.malicious between 0 and 9999 and cached.suspicious between 0 and 9999
    and cached.total_engines between 1 and 9999
    and cached.malicious::bigint+cached.suspicious::bigint<=cached.total_engines
    and cached.analyzed_at is not null and cached.analyzed_at<=stamp
    and cached.checked_at>stamp-interval '7 days' and cached.checked_at<=stamp and cached.retry_after>stamp then
    update public.qa_vt_metadata_rechecks set state='resolved',lease=null,lease_expires_at=null,
      last_http_status=200,malicious=cached.malicious,suspicious=cached.suspicious,
      total_engines=cached.total_engines,analyzed_at=cached.analyzed_at,checked_at=cached.checked_at
      where candidate_id=item.candidate_id and run_id=item.run_id;
    update public.qa_vt_claim_lane set last_lane='metadata',updated_at=stamp where id=true;
    return jsonb_build_object('cached',true,'candidateId',item.candidate_id);
  end if;
  -- Recheck the selected row against a fresh snapshot before updating its lease.
  if p_public_capable and item.last_http_status=404 and item.state='pending' and item.preflight_completed_at is null
    and item.preflight_attempts<2 and item.attempts<6
    and public.qa_vt_terminal_public_source(item.candidate_id)
    and not exists(select 1 from public.qa_vt_request_budget where id=true and blocked_until>stamp)
    and not exists(select 1 from public.qa_vt_metadata_rechecks other where other.sha256=item.sha256
      and other.preflight_lease_expires_at>stamp) then
    select * into candidate from public.qa_candidates where id=item.candidate_id;
    update public.qa_vt_metadata_rechecks set preflight_lease=gen_random_uuid(),
      preflight_lease_expires_at=stamp+interval '20 minutes',preflight_attempts=preflight_attempts+1
      where candidate_id=item.candidate_id and run_id=item.run_id returning * into item;
    update public.qa_vt_claim_lane set last_lane='metadata',updated_at=stamp where id=true;
    return jsonb_build_object('stop','no_eligible_work','nextPreflight',jsonb_build_object(
      'candidateId',item.candidate_id,'runId',item.run_id,'profileSha256',item.profile_sha256,
      'sha256',item.sha256,'installerUrl',candidate.installer_url,'preflightLease',item.preflight_lease));
  end if;
  if item.last_http_status=404 and not public.qa_vt_post_analysis_hash_recheck_ready(
      item.candidate_id,item.sha256,item.run_id,item.profile_sha256,stamp) then continue;end if;
  reservation := public.reserve_qa_vt_request(item.sha256,'hash_lookup',true);
  if reservation->>'reservationId' is null then
    update public.qa_vt_metadata_rechecks set state='pending',lease=null,lease_expires_at=null,
      retry_at=greatest(retry_at,(reservation->>'retryAt')::timestamptz) where candidate_id=item.candidate_id and run_id=item.run_id;
    refusal := reservation;
    continue;
  end if;
  update public.qa_vt_requests set metadata_candidate_id=item.candidate_id where id=(reservation->>'reservationId')::uuid;
  update public.qa_vt_metadata_rechecks set state='leased',lease=gen_random_uuid(),
    lease_expires_at=stamp+interval '2 minutes',attempts=attempts+1,
    reservation_id=(reservation->>'reservationId')::uuid where candidate_id=item.candidate_id and run_id=item.run_id returning * into item;
  update public.qa_vt_claim_lane set last_lane='metadata',updated_at=stamp where id=true;
  return jsonb_build_object('candidateId',item.candidate_id,'sha256',item.sha256,
    'lease',item.lease,'reservationId',item.reservation_id);
  end if;
  end loop;
  return coalesce(refusal,jsonb_build_object('stop','no_eligible_work'));
end;
$function$;

commit;
