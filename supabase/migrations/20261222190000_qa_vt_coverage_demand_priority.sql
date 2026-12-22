-- Prioritize active waiting customer demand even when the job references an older candidate.
begin;
set local lock_timeout = '2s';

create or replace function public.claim_qa_vt_coverage_upload(p_secret text)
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
    select distinct on (h.sha256) h.sha256,c.id,c.enqueued_at,c.installer_url,c.package_profile_sha256,c.status
    from due_holds h
    cross join lateral (
      select c.id,c.enqueued_at,c.installer_url,c.package_profile_sha256,c.status
      from public.qa_candidates c
      where lower(c.installer_sha256)=h.sha256
        and c.test_level='psadt-package' and c.status in ('queued','error')
      offset 0
    ) c
    where public.qa_vt_coverage_upload_source(c.id,h.sha256)
    order by h.sha256,c.enqueued_at desc,c.id desc
  ), demand as materialized (
    -- Read waiting jobs once and count an overlapping ID/hash match once.
    select matched.id, count(*) as jobs, count(distinct j.tenant_id) as tenants
    from public.packaging_jobs j
    left join eligible by_candidate on by_candidate.id=j.qa_candidate_id
    left join eligible by_hash on by_hash.sha256=lower(j.installer_sha256)
    cross join lateral (
      select by_candidate.id where by_candidate.id is not null
      union all
      select by_hash.id where by_hash.id is not null and by_hash.id is distinct from by_candidate.id
    ) matched
    where j.status='awaiting_qa' and j.archived_at is null
    group by matched.id
  )
  select e.* into offer from eligible e
  left join demand on demand.id=e.id
  order by (demand.jobs is not null) desc,demand.tenants desc nulls last,demand.jobs desc nulls last,
    (e.status='queued') desc,e.enqueued_at desc,e.id limit 1;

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
commit;
