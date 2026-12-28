begin;
set local lock_timeout = '2s';

-- Both authenticated claim RPCs hold the dispatch lock before entering here.
-- Keep the due time until a metered lookup advances it. The host can abandon
-- the entire remaining batch on refusal, so exclude live leases explicitly.
create or replace function public.qa_vt_claim_due_holds(p_limit integer) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare held record; claimed jsonb := '[]'; lease uuid;
begin
  for held in
    with demand as materialized (
      select lower(j.installer_sha256) as sha256 from public.packaging_jobs j
        where j.status='awaiting_qa' and j.archived_at is null
      union
      select lower(c.installer_sha256) from public.packaging_jobs j
        join public.qa_candidates c on c.id=j.qa_candidate_id
        where j.status='awaiting_qa' and j.archived_at is null
    ), customer as materialized (
      select h.sha256,h.next_check_at,c.priority
      from public.qa_installer_security_holds h
      cross join lateral (
        -- Rank across all history, but require one active package candidate.
        select max(q.priority) as priority from public.qa_candidates q
        where lower(q.installer_sha256)=h.sha256
        having bool_or(q.test_level='psadt-package' and q.status <> 'superseded')
      ) c
      where h.sha256=any(array(select d.sha256 from demand d))
        and h.released_at is null and h.next_check_at <= now()
        and (h.recheck_lease_expires_at is null or h.recheck_lease_expires_at <= now())
      order by h.next_check_at,c.priority desc nulls last,h.sha256
      limit p_limit for update of h skip locked
    ), recent as materialized (
      -- A recent lookup blocks weekly work. Only a leased lookup consumes
      -- a reanalysis follow-up, including one at exactly the same instant.
      select r.sha256,
        bool_or(r.operation='hash_lookup') as looked_up,
        max(r.reserved_at) filter (where r.operation='hash_lookup' and r.recheck_lease is not null) as held_at,
        max(r.reserved_at) filter (where r.operation='reanalyse') as reanalysed_at
      from public.qa_vt_requests r
      where r.operation in ('hash_lookup','reanalyse') and r.reserved_at>now()-interval '7 days'
      group by r.sha256
    ), background as (
      select h.sha256,h.next_check_at,c.priority
      from public.qa_installer_security_holds h
      left join recent r on r.sha256=h.sha256
      cross join lateral (
        select max(q.priority) as priority from public.qa_candidates q
        where lower(q.installer_sha256)=h.sha256
        having bool_or(q.test_level='psadt-package' and q.status <> 'superseded')
      ) c
      where h.released_at is null and h.next_check_at <= now()
        and (h.recheck_lease_expires_at is null or h.recheck_lease_expires_at <= now())
        and not exists (select 1 from demand d where d.sha256=h.sha256)
        and ((h.first_held_at <= now()-interval '7 days' and r.looked_up is not true)
          or (r.reanalysed_at is not null and (r.held_at is null or r.held_at<r.reanalysed_at)))
      order by c.priority desc nulls last,h.next_check_at,h.sha256
      -- Count locked rows actually obtained. LIMIT 0 skips the entire plan.
      limit (p_limit - (select count(*) from customer)) for update of h skip locked
    )
    select * from (
      select true as demanded,* from customer
      union all
      select false,* from background
    ) chosen
    order by case when demanded then next_check_at end asc nulls last,
      priority desc nulls last,next_check_at,sha256
  loop
    lease := gen_random_uuid();
    update public.qa_installer_security_holds set checked_at=now(),
      recheck_lease=lease,recheck_lease_expires_at=now()+interval '10 minutes'
      where sha256=held.sha256;
    -- Preserve the candidate retry floor previously propagated by the hold trigger.
    update public.qa_candidates set next_retry_at=greatest(next_retry_at,now()+interval '2 hours')
      where lower(installer_sha256)=held.sha256 and status in ('queued','error');
    claimed := claimed || jsonb_build_array(jsonb_build_object('sha256',held.sha256,'lease',lease));
  end loop;
  return claimed;
end;
$$;

-- Keep publication selection off the wide candidate heap. The proof and
-- reputation predicates still precede the result limit.
create index qa_candidates_vt_refresh_idx on public.qa_candidates(finished_at,id)
  where test_level='psadt-package' and status='error' and phase='publishing' and finished_at is not null;

-- Read-only publication input. A provider verdict never grants lifecycle or release credit.
create or replace function public.list_qa_vt_resolved_record_refreshes(p_secret text, p_limit integer default 100)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare stamp timestamptz := clock_timestamp(); result jsonb;
begin
  perform public.authenticate_qa_installer_recheck(p_secret);
  if p_limit is null or p_limit not between 1 and 100 then raise exception 'Invalid QA refresh bound'; end if;
  with candidates as materialized (
    select c.id,c.winget_id,c.version,c.architecture,c.github_run_id,c.installer_sha256,
      c.package_profile_sha256,c.finished_at
    from public.qa_candidates c
    where c.test_level='psadt-package' and c.status='error' and c.phase='publishing' and c.finished_at is not null
      and c.package_profile_sha256 ~ '^[A-Fa-f0-9]{64}$' and c.github_run_id ~ '^[1-9][0-9]*$'
  )
  select coalesce(jsonb_agg(item), '[]'::jsonb) into result from (
    select jsonb_build_object(
      'candidate_id',c.id,'winget_id',c.winget_id,'version',c.version,'architecture',c.architecture,
      'run_id',c.github_run_id,'sha256',lower(c.installer_sha256),'profile_sha256',c.package_profile_sha256,
      'source',proof.source,'reservation_id',proof.reservation_id,
      'malicious',r.malicious,'suspicious',r.suspicious,'total_engines',r.total_engines,
      'analyzed_at',r.analyzed_at,'checked_at',r.checked_at) as item
    from candidates c
    join public.catalog_file_reputation r on r.sha256=lower(c.installer_sha256)
    cross join lateral (
      select evidence.source,evidence.reservation_id from (
        select 'metadata'::text as source,m.reservation_id,0 as priority
        from public.qa_vt_metadata_rechecks m
        where m.candidate_id=c.id and m.run_id=c.github_run_id and m.sha256=lower(c.installer_sha256)
          and upper(m.profile_sha256)=upper(c.package_profile_sha256)
          and m.state='resolved' and m.last_http_status=200
          and (m.malicious,m.suspicious,m.total_engines,m.analyzed_at,m.checked_at)
            =(r.malicious,r.suspicious,r.total_engines,r.analyzed_at,r.checked_at)
        union all
        select 'terminal'::text,q.id,1
        from public.qa_vt_requests q join public.qa_vt_submission_intents i on i.sha256=q.sha256
        where q.candidate_id=c.id and i.candidate_id=c.id and q.sha256=lower(c.installer_sha256)
          and public.qa_vt_submission_identity(c.id,q.sha256)
          and i.profile_sha256=c.package_profile_sha256 and i.github_run_id=c.github_run_id
          and q.recheck_lease is null and q.metadata_candidate_id is null
          and q.operation='hash_lookup' and q.reserved_at>=c.finished_at
          -- Exact equality is the completion writer's atomic HTTP200 proof.
          -- HTTP0/202/404/429 never write a found cache row at this same stamp.
          and q.response_recorded_at is not null
          and q.response_recorded_at=r.checked_at and q.response_recorded_at>=q.reserved_at
        union all
        -- Reuse only the completion writer's exact own-upload analysis proof.
        -- This is publication input, not a new provider request or lifecycle pass.
        select 'terminal'::text,q.id,2
        from public.qa_vt_requests q join public.qa_vt_submission_intents i
          on i.sha256=q.sha256 and i.candidate_id=c.id
        where q.candidate_id=c.id and q.sha256=lower(c.installer_sha256)
          and q.operation='analysis_lookup' and q.recheck_lease is null and q.metadata_candidate_id is null
          and public.qa_vt_submission_identity(c.id,q.sha256)
          and i.outcome='submitted' and i.analysis_id ~ '^[A-Za-z0-9=_-]{1,200}$'
          and i.profile_sha256=c.package_profile_sha256 and i.github_run_id=c.github_run_id
          and i.upload_reserved_at is not null and i.analysis_recorded_at is not null
          and q.reserved_at>=c.finished_at and q.reserved_at>i.analysis_recorded_at
          and r.analyzed_at>=i.upload_reserved_at-interval '5 minutes'
          and q.response_recorded_at is not null and q.response_recorded_at=r.checked_at
          and q.response_recorded_at>=q.reserved_at
      ) evidence order by evidence.priority,evidence.reservation_id nulls last limit 1
    ) proof
    where r.status='found' and r.engine_count_version=2
      and r.malicious=0 and r.suspicious=0 and r.total_engines between 1 and 9999
      and isfinite(r.analyzed_at) and isfinite(r.checked_at) and r.analyzed_at<=r.checked_at
      and r.checked_at>stamp-interval '7 days' and r.checked_at<=stamp and r.retry_after>stamp
    order by c.finished_at,c.id limit p_limit
  ) eligible;
  return result;
end;
$$;

commit;
