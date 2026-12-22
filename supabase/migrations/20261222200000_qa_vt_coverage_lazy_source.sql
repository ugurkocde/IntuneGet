-- Rank possible coverage offers before running the expensive source predicate.
begin;
set local lock_timeout = '2s';

create or replace function public.claim_qa_vt_coverage_upload(p_secret text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  offer record;
  stamp timestamptz;
  lease_id uuid;
  source_id uuid;
  max_source_checks constant integer := 50;
  source_checks integer := 0;
  rejected_ids uuid[] := '{}';
  passing_ids uuid[] := '{}';
begin
  perform public.authenticate_qa_installer_recheck(p_secret);
  if not pg_try_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0)) then
    return jsonb_build_object('stop','no_eligible_work');
  end if;
  stamp:=clock_timestamp();
  if exists(select 1 from public.qa_vt_request_budget where id=true and blocked_until>stamp) then
    return jsonb_build_object('stop','no_eligible_work');
  end if;

  for offer in
    with due_holds as materialized (
      select h.sha256 from public.qa_installer_security_holds h
      left join public.qa_vt_coverage_uploads a on a.sha256=h.sha256
      where h.released_at is null and h.malicious_verdicts=0
        and (a.sha256 is null or (a.attempts<5 and a.hash_lookups<2 and a.terminal_outcome is null
          and a.next_attempt_at<=stamp and (a.lease_expires_at is null or a.lease_expires_at<=stamp)))
    ), candidates as materialized (
      select h.sha256,c.id,c.enqueued_at,c.installer_url,c.package_profile_sha256,c.status,
        array_agg(c.id) over (partition by h.sha256 order by c.enqueued_at desc,c.id desc
          rows between unbounded preceding and current row) as source_order
      from due_holds h
      cross join lateral (
        select c.id,c.enqueued_at,c.installer_url,c.package_profile_sha256,c.status
        from public.qa_candidates c
        where lower(c.installer_sha256)=h.sha256
          and c.test_level='psadt-package' and c.status in ('queued','error')
        order by c.enqueued_at desc,c.id desc
        -- Reaching a deeper candidate for this hash would exceed the check cap.
        limit max_source_checks
      ) c
    ), waiting_jobs as materialized (
      select j.qa_candidate_id,lower(j.installer_sha256) as sha256,j.tenant_id
      from public.packaging_jobs j
      where j.status='awaiting_qa' and j.archived_at is null
    ), demand as materialized (
      -- Compute demand each candidate would have as its hash's representative.
      select matched.id,count(*) as jobs,count(distinct matched.tenant_id) as tenants
      from (
        select c.id,j.tenant_id from waiting_jobs j join candidates c on c.id=j.qa_candidate_id
        union all
        select c.id,j.tenant_id from waiting_jobs j join candidates c on c.sha256=j.sha256
        where c.id is distinct from j.qa_candidate_id
      ) matched
      group by matched.id
    )
    select c.* from candidates c
    left join demand on demand.id=c.id
    order by (demand.jobs is not null) desc,demand.tenants desc nulls last,demand.jobs desc nulls last,
      (c.status='queued') desc,c.enqueued_at desc,c.id
  loop
    -- A row wins only if it is the newest source-valid candidate for its hash.
    -- If a newer row passes here, wait for that row's own place in the ranking.
    foreach source_id in array offer.source_order loop
      exit when source_id=any(passing_ids);
      continue when source_id=any(rejected_ids);
      if source_checks=max_source_checks then
        return jsonb_build_object('stop','no_eligible_work');
      end if;
      source_checks:=source_checks+1;
      if public.qa_vt_coverage_upload_source(source_id,offer.sha256) then
        passing_ids:=array_append(passing_ids,source_id);
        exit;
      end if;
      rejected_ids:=array_append(rejected_ids,source_id);
    end loop;
    exit when offer.id=any(passing_ids);
  end loop;

  if (offer.id=any(passing_ids)) is not true then
    return jsonb_build_object('stop','no_eligible_work');
  end if;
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
