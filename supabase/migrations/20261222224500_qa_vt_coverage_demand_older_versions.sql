-- Prioritize exact held hashes with active customer demand before background work.
begin;
set local lock_timeout = '2s';

create or replace function public.qa_vt_coverage_candidate_identity(p_candidate_id uuid,p_sha256 text)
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
      and (not exists(select 1 from public.qa_candidates newer
        where lower(newer.winget_id)=lower(c.winget_id) and newer.architecture=c.architecture
          and newer.status<>'superseded'
          and (newer.enqueued_at,newer.id)>(c.enqueued_at,c.id))
        or exists(select 1 from public.packaging_jobs j
          left join public.qa_candidates linked on linked.id=j.qa_candidate_id
          where j.status='awaiting_qa' and j.archived_at is null
            and (lower(j.installer_sha256)=p_sha256 or lower(linked.installer_sha256)=p_sha256))))
$$;

create or replace function public.claim_qa_vt_coverage_upload(p_secret text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  offer record;
  stamp timestamptz;
  lease_id uuid;
  source_id uuid;
  max_source_checks constant integer := 50;
  shortlist_size constant integer := 50;
  source_checks integer := 0;
  skipped_offers integer;
  ranked_offers jsonb[];
  demand_only boolean;
  found_offer boolean := false;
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

  <<lanes>>
  foreach demand_only in array array[true,false] loop
    -- Rank once per lane. Cache only the keys needed for the bounded probes.
    with demand as materialized (
      -- Count a job once per exact hash, even when both references agree.
      select matched.sha256,count(*) as jobs,count(distinct j.tenant_id) as tenants,
        array_agg(distinct j.qa_candidate_id) filter (where j.qa_candidate_id is not null) as linked_ids
      from public.packaging_jobs j
      left join public.qa_candidates linked on linked.id=j.qa_candidate_id
      cross join lateral (
        select lower(j.installer_sha256) as sha256 where j.installer_sha256 is not null
        union all
        select lower(linked.installer_sha256) where linked.installer_sha256 is not null
          and lower(linked.installer_sha256) is distinct from lower(j.installer_sha256)
      ) matched
      where j.status='awaiting_qa' and j.archived_at is null
      group by matched.sha256
    ), lane_hashes as (
      select h.sha256,h.released_at,h.malicious_verdicts,d.tenants,d.jobs,d.linked_ids
      from demand d join public.qa_installer_security_holds h on h.sha256=d.sha256
      where demand_only
      union all
      select h.sha256,h.released_at,h.malicious_verdicts,null,null,null
      from public.qa_installer_security_holds h
      where not demand_only and not exists(select 1 from demand d where d.sha256=h.sha256)
    ), candidates as (
      select h.sha256,h.tenants,h.jobs,c.id,c.enqueued_at,c.status,
        array_agg(c.id) over (partition by h.sha256
          order by coalesce(c.id=any(h.linked_ids),false) desc,c.enqueued_at desc,c.id desc
          rows between unbounded preceding and current row) as source_order
      from lane_hashes h
      left join public.qa_vt_coverage_uploads a on a.sha256=h.sha256
      join public.qa_candidates c on lower(c.installer_sha256)=h.sha256
      where h.released_at is null and h.malicious_verdicts=0
        and h.sha256 ~ '^[a-f0-9]{64}$' and h.sha256<>repeat('0',64)
        and h.sha256<>'7bec66953457f6bc78bce9f0a1dcdde1c4cf2a8f8ac26f73fcecf5738f42f307'
        and (a.sha256 is null or (a.attempts<5 and a.hash_lookups<2 and a.terminal_outcome is null
          and a.next_attempt_at<=stamp and (a.lease_expires_at is null or a.lease_expires_at<=stamp)))
        and c.test_level='psadt-package' and c.status in ('queued','error')
        and c.package_profile_sha256 ~ '^[A-Fa-f0-9]{64}$'
        and (c.status='queued' or (c.status='error' and c.phase='scanning_installer'
          and c.failure_summary='VirusTotal: awaiting engine coverage, rechecking daily'))
        and lower(c.winget_id) not like 'custom.%' and lower(c.winget_id) not like 'intuneget.curated.%'
        and c.installer_url ~ '^https://([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}(:443)?(/|$)'
        and lower(split_part(split_part(substring(c.installer_url from 9),'/',1),':',1))
          !~ '(\.localhost$|\.local$|\.internal$)'
        and c.installer_url !~ '[[:space:]#]'
    )
    select array_agg(jsonb_build_object('sha256',sha256,'id',id,'source_order',source_order)
      order by tenants desc,jobs desc,(status='queued') desc,enqueued_at desc,id)
    into ranked_offers from candidates;

    skipped_offers:=0;
    while skipped_offers<cardinality(ranked_offers) loop
      for offer in
        with shortlist as materialized (
          -- Page past rejected offers so they cannot permanently hide background work.
          select position,ranked_offers[position] as candidate
          from generate_series(skipped_offers+1,cardinality(ranked_offers)) position
          order by position
          limit shortlist_size
        )
        select s.*,c.installer_url,c.package_profile_sha256,
          not exists(select 1 from public.catalog_file_reputation r
            where r.sha256=s.sha256 and r.status='found')
          and not exists(select 1 from public.installer_health health
            where lower(health.expected_sha256)=s.sha256 and health.status='quarantined')
          and not exists(select 1 from public.qa_vt_submission_intents i
            left join public.qa_candidates active on active.id=i.candidate_id
            where i.sha256=s.sha256 and (i.upload_url_reserved_at is not null or i.upload_reserved_at is not null
              or i.analysis_id is not null or i.analysis_recorded_at is not null
              or i.outcome not in ('pending','too_large') or active.status in ('dispatched','running'))) as hash_eligible
        from shortlist page
        cross join lateral jsonb_to_record(page.candidate) s(sha256 text,id uuid,source_order uuid[])
        join public.qa_candidates c on c.id=s.id
        order by page.position
      loop
        continue when not offer.hash_eligible;
        -- Prefer a valid linked candidate, then the newest valid candidate for this hash.
        foreach source_id in array offer.source_order loop
          exit when source_id=any(passing_ids);
          continue when source_id=any(rejected_ids);
          if exists(select 1 from public.qa_candidates c
            where c.id=source_id
              and (demand_only or not exists(select 1 from public.qa_candidates newer
                where lower(newer.winget_id)=lower(c.winget_id) and newer.architecture=c.architecture
                  and newer.status<>'superseded' and (newer.enqueued_at,newer.id)>(c.enqueued_at,c.id)))
              and not exists(select 1 from public.qa_package_blocks b
                where lower(b.winget_id)=lower(c.winget_id) and b.version=c.version
                  and b.architecture=c.architecture and lower(b.installer_sha256)=offer.sha256)) then
            exit lanes when source_checks=max_source_checks;
            source_checks:=source_checks+1;
            if public.qa_vt_coverage_upload_source(source_id,offer.sha256) then
              passing_ids:=array_append(passing_ids,source_id);
              exit;
            end if;
          end if;
          rejected_ids:=array_append(rejected_ids,source_id);
        end loop;
        if offer.id=any(passing_ids) then
          found_offer:=true;
          exit lanes;
        end if;
      end loop;
      skipped_offers:=skipped_offers+shortlist_size;
    end loop;
  end loop lanes;

  if not found_offer then
    if source_checks=max_source_checks then
      return jsonb_build_object('stop','no_eligible_work','coverageCapReached',true);
    end if;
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
