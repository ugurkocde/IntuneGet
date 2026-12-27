begin;
set local lock_timeout = '2s';

-- A scripts pin change can leave waiting jobs without a linked candidate.
-- Match the exact payload to its own published profile, then consider both
-- the tested dependencies and three recently tested distinct Passed hashes per dependency.
create function public.qa_vt_customer_dependency_hashes() returns table(sha256 text)
language sql stable security invoker set search_path='' as $$
  with waiting as materialized (
    select distinct j.winget_id,j.version,lower(coalesce(nullif(j.architecture,''),'x64')) as architecture,
      upper(j.installer_sha256) as installer_sha256
    from public.packaging_jobs j where j.status='awaiting_qa' and j.archived_at is null
  ), dependencies as materialized (
    select distinct dep->>'packageIdentifier' as winget_id,dep->>'architecture' as architecture,
      dep->>'installerSha256' as installer_sha256
    from waiting j
    join public.qa_candidates c on c.winget_id=j.winget_id and c.version=j.version
      and c.architecture=j.architecture and c.installer_sha256=j.installer_sha256
      and c.test_level='psadt-package' and c.status='passed' and c.package_profile_sha256 is not null
    join public.qa_package_results p on p.package_profile_sha256=c.package_profile_sha256
      and p.winget_id=c.winget_id and p.tested_version=c.version and p.architecture=c.architecture
      and p.installer_sha256=c.installer_sha256 and p.outcome='Passed'
    cross join lateral jsonb_array_elements(case
      when jsonb_typeof(c.test_config->'packageDependencies')='array' then
        case when jsonb_array_length(c.test_config->'packageDependencies') between 1 and 8
          then c.test_config->'packageDependencies' end
      end) dep
  ), hashes as (
    select installer_sha256 from dependencies
    union all
    select latest.installer_sha256
    from (select distinct winget_id,architecture from dependencies) d
    cross join lateral (
      select lower(p.installer_sha256) as installer_sha256 from public.qa_package_results p
      where p.winget_id=d.winget_id and p.architecture=d.architecture and p.outcome='Passed'
      group by lower(p.installer_sha256)
      order by max(p.tested_at_utc) desc nulls last,lower(p.installer_sha256) limit 3
    ) latest
  )
  select distinct lower(h.installer_sha256) from hashes h
  where h.installer_sha256 ~ '^[A-Fa-f0-9]{64}$' and h.installer_sha256<>repeat('0',64)
    and not exists(select 1 from public.qa_installer_security_holds s
      where s.sha256=lower(h.installer_sha256) and s.released_at is null);
$$;
revoke all on function public.qa_vt_customer_dependency_hashes() from public,anon,authenticated,service_role;
grant execute on function public.qa_vt_customer_dependency_hashes() to service_role;

create or replace function public.qa_vt_installed_dependency_entries(p_candidate_id uuid)
returns table(run_id text,run_attempt integer,profile_sha256 text,sha256 text,package_identifier text,dep_order integer)
language plpgsql stable set search_path='' as $$
declare c public.qa_candidates%rowtype; r public.qa_dependency_execution_receipts%rowtype;
  canonical jsonb; entry jsonb; dep jsonb; transport jsonb; position integer;
begin
  select * into c from public.qa_candidates where id=p_candidate_id;
  if not found or c.phase is distinct from 'publishing' or not public.qa_vt_terminal_identity(c.id)
    or (c.finished_at<statement_timestamp()-interval '14 days'
      and not (c.status='passed' and exists(
        select 1 from public.qa_package_results p
        where p.package_profile_sha256=c.package_profile_sha256 and p.winget_id=c.winget_id
          and p.tested_version=c.version and p.architecture=c.architecture
          and p.installer_sha256=c.installer_sha256 and (p.github_run_id=c.github_run_id
            or (p.github_run_id is null and substring(p.github_run_url from '/actions/runs/([0-9]+)$')=c.github_run_id))
          and p.outcome='Passed')))
    or not exists(select 1 from public.packaging_jobs j where j.qa_candidate_id=c.id and j.status='awaiting_qa')
    or c.test_config->>'packageProfileCanonicalJson' is null
    or upper(encode(extensions.digest(c.test_config->>'packageProfileCanonicalJson','sha256'),'hex'))
      is distinct from c.package_profile_sha256 then return;end if;
  select e.* into r from public.qa_dependency_execution_receipts e
    where e.candidate_id=c.id and e.run_id=c.github_run_id
    order by e.run_attempt desc limit 1;
  if not found or r.lifecycle_outcome<>'Passed' or r.profile_sha256 is distinct from c.package_profile_sha256
    or r.recorded_at<c.dispatched_at or r.recorded_at>c.finished_at
    or r.receipt->>'sha256' is distinct from r.receipt_sha256
    or r.receipt->>'packageContentSha256' is distinct from r.content_sha256 then return;end if;
  canonical:=(c.test_config->>'packageProfileCanonicalJson')::jsonb;
  if canonical#>>'{app,wingetId}' is distinct from c.winget_id
    or canonical#>>'{app,version}' is distinct from c.version
    or canonical#>>'{app,architecture}' is distinct from c.architecture
    or upper(canonical#>>'{installer,sha256}') is distinct from upper(c.installer_sha256)
    or jsonb_typeof(canonical#>'{installer,packageDependencies}') is distinct from 'array'
    or jsonb_typeof(r.receipt->'entries') is distinct from 'array'
    or jsonb_typeof(c.test_config->'packageDependencies') is distinct from 'array'
    or jsonb_array_length(canonical#>'{installer,packageDependencies}') not between 1 and 8
    or jsonb_array_length(canonical#>'{installer,packageDependencies}')<>jsonb_array_length(r.receipt->'entries')
    or jsonb_array_length(canonical#>'{installer,packageDependencies}')<>jsonb_array_length(c.test_config->'packageDependencies') then return;end if;
  for entry,position in select value,ordinality::integer from jsonb_array_elements(r.receipt->'entries') with ordinality loop
    dep:=canonical#>'{installer,packageDependencies}'->(position-1);
    transport:=c.test_config->'packageDependencies'->(position-1);
    if entry->>'classification' in ('installed','unconfirmed') and entry->>'exitCode' in ('0','3010')
      and entry->'order'=to_jsonb(position) and dep->'order'=to_jsonb(position) and transport->'order'=to_jsonb(position)
      and entry->>'sha256' ~ '^[A-F0-9]{64}$' and entry->>'sha256'<>repeat('0',64)
      and lower(entry->>'sha256')<>lower(c.installer_sha256)
      and entry->>'sha256'=dep->>'sha256' and entry->>'sha256'=upper(transport->>'installerSha256')
      and entry->>'packageIdentifier'=dep->>'packageIdentifier' and entry->>'packageIdentifier'=transport->>'packageIdentifier'
      and entry->>'version'=dep->>'version' and entry->>'version'=transport->>'version'
      and entry->>'architecture'=dep->>'architecture' and entry->>'architecture'=transport->>'architecture'
      and transport->>'installerUrl' ~ '^https://[^/@[:space:]]+(/[^[:space:]]*)?$'
      then
      run_id:=r.run_id;run_attempt:=r.run_attempt;profile_sha256:=r.profile_sha256;
      sha256:=lower(entry->>'sha256');package_identifier:=entry->>'packageIdentifier';dep_order:=position;
      return next;
    end if;
  end loop;
exception when invalid_text_representation then return;
end;
$$;

create or replace function public.admit_qa_vt_dependency_rechecks(p_secret text) returns integer
language plpgsql security definer set search_path='' as $$
declare written integer; new_hashes text[];
begin
  perform public.authenticate_qa_installer_recheck(p_secret);
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0));
  with eligible as materialized (
    select c.id,c.finished_at from public.qa_candidates c
    where c.finished_at>=statement_timestamp()-interval '14 days'
      and exists(select 1 from public.qa_dependency_execution_receipts r
        where r.candidate_id=c.id and r.run_id=c.github_run_id)
  ), created as (insert into public.qa_vt_dependency_demands(candidate_id,run_id,run_attempt,profile_sha256,sha256,package_identifier,dep_order)
    select c.id,e.run_id,e.run_attempt,e.profile_sha256,e.sha256,e.package_identifier,e.dep_order
    from eligible c cross join lateral public.qa_vt_installed_dependency_entries(c.id) e
    where not exists(select 1 from public.qa_vt_dependency_demands d where d.candidate_id=c.id and d.run_id=e.run_id and d.run_attempt=e.run_attempt and d.sha256=e.sha256)
    order by c.finished_at,c.id,e.dep_order limit 100
    on conflict(candidate_id,run_id,run_attempt,sha256) do nothing returning sha256)
    select count(*)::integer,array_agg(distinct created.sha256) into written,new_hashes from created;
  insert into public.qa_vt_dependency_rechecks(sha256)
    select unnest(new_hashes)
    on conflict(sha256) do update set state='pending',retry_at=clock_timestamp(),
      first_queued_at=clock_timestamp(),attempts=0,lease=null,lease_expires_at=null,reservation_id=null,last_http_status=null
    -- A new run/attempt's demand may start a new finite lookup cycle only
    -- after a formerly resolved verdict expires. Re-admission of the same
    -- tuple does not enter this upsert. Only resolved rows can reset here.
    where qa_vt_dependency_rechecks.state='resolved' and not exists(
      select 1 from public.catalog_file_reputation r where r.sha256=excluded.sha256 and r.status='found'
        and r.engine_count_version=2 and r.malicious between 0 and 9999 and r.suspicious between 0 and 9999
        and r.total_engines between 1 and 9999 and r.malicious::bigint+r.suspicious::bigint<=r.total_engines
        and r.analyzed_at<=clock_timestamp() and r.checked_at>clock_timestamp()-interval '7 days'
        and r.checked_at<=clock_timestamp() and r.retry_after>clock_timestamp());
  -- Existing demands can outlive their verdict while a customer is still waiting.
  -- Revalidate the exact published pass and its latest installed receipt.
  with reopen as materialized (
    select q.sha256 from public.qa_vt_dependency_rechecks q
    where q.state='resolved' and not exists(
      select 1 from public.catalog_file_reputation r where r.sha256=q.sha256 and r.status='found'
        and r.engine_count_version=2 and r.malicious between 0 and 9999 and r.suspicious between 0 and 9999
        and r.total_engines between 1 and 9999 and r.malicious::bigint+r.suspicious::bigint<=r.total_engines
        and r.analyzed_at<=clock_timestamp() and r.checked_at>clock_timestamp()-interval '7 days'
        and r.checked_at<=clock_timestamp() and r.retry_after>clock_timestamp())
      and exists(
        select 1 from public.qa_vt_dependency_demands d
        join public.qa_candidates c on c.id=d.candidate_id and c.github_run_id=d.run_id
          and c.package_profile_sha256=d.profile_sha256
        join public.qa_package_results p on p.package_profile_sha256=c.package_profile_sha256
          and p.winget_id=c.winget_id and p.tested_version=c.version and p.architecture=c.architecture
          and p.installer_sha256=c.installer_sha256 and (p.github_run_id=c.github_run_id
            or (p.github_run_id is null and substring(p.github_run_url from '/actions/runs/([0-9]+)$')=c.github_run_id))
        where d.sha256=q.sha256 and c.status='passed' and p.outcome='Passed'
          and exists(select 1 from public.packaging_jobs j where j.qa_candidate_id=c.id and j.status='awaiting_qa')
          and exists(select 1 from public.qa_vt_installed_dependency_entries(c.id) e
            where e.run_id=d.run_id and e.run_attempt=d.run_attempt
              and e.profile_sha256=d.profile_sha256 and e.sha256=d.sha256))
    order by q.first_queued_at,q.sha256 limit 20
  )
  update public.qa_vt_dependency_rechecks q set state='pending',retry_at=clock_timestamp(),
    first_queued_at=clock_timestamp(),attempts=0,lease=null,lease_expires_at=null,reservation_id=null,last_http_status=null
  from reopen where q.sha256=reopen.sha256 and q.state='resolved';
  -- Filter before limiting so terminal or already queued hashes cannot starve the next batch.
  insert into public.qa_vt_dependency_rechecks(sha256)
    select h.sha256 from public.qa_vt_customer_dependency_hashes() h
    left join public.qa_vt_dependency_rechecks q on q.sha256=h.sha256
    where (q.sha256 is null or q.state='resolved' or (q.state='escalated' and q.attempts=0))
    and not exists(
      select 1 from public.catalog_file_reputation r where r.sha256=h.sha256 and r.status='found'
        and r.engine_count_version=2 and r.malicious between 0 and 9999 and r.suspicious between 0 and 9999
        and r.total_engines between 1 and 9999 and r.malicious::bigint+r.suspicious::bigint<=r.total_engines
        and r.analyzed_at<=clock_timestamp() and r.checked_at>clock_timestamp()-interval '7 days'
        and r.checked_at<=clock_timestamp() and r.retry_after>clock_timestamp())
    order by h.sha256 limit 20
    on conflict(sha256) do update set state='pending',retry_at=clock_timestamp(),
      first_queued_at=clock_timestamp(),attempts=0,lease=null,lease_expires_at=null,reservation_id=null,last_http_status=null
    where qa_vt_dependency_rechecks.state='resolved'
      or (qa_vt_dependency_rechecks.state='escalated' and qa_vt_dependency_rechecks.attempts=0);
  return written;
end;
$$;

create or replace function public.claim_qa_vt_dependency_recheck(p_secret text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare item public.qa_vt_dependency_rechecks%rowtype; reservation jsonb; stamp timestamptz:=clock_timestamp();
begin
  perform public.authenticate_qa_installer_recheck(p_secret);
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0));
  update public.qa_vt_dependency_rechecks set state='escalated',lease=null,lease_expires_at=null
    where state in ('pending','leased') and (attempts>=6 or first_queued_at<stamp-interval '14 days')
      and (lease_expires_at is null or lease_expires_at<=stamp);
  select q.* into item from public.qa_vt_dependency_rechecks q where q.state in ('pending','leased') and q.retry_at<=stamp
    and (q.lease_expires_at is null or q.lease_expires_at<=stamp)
    and (q.sha256 in (select h.sha256 from public.qa_vt_customer_dependency_hashes() h)
      or exists(select 1 from public.qa_vt_dependency_demands d
      cross join lateral public.qa_vt_installed_dependency_entries(d.candidate_id) e
      where d.sha256=q.sha256 and e.sha256=d.sha256 and e.run_id=d.run_id and e.run_attempt=d.run_attempt and e.profile_sha256=d.profile_sha256))
    and not exists(select 1 from public.qa_vt_metadata_rechecks m where m.sha256=q.sha256
      and (m.lease_expires_at>stamp or m.preflight_lease_expires_at>stamp))
    order by q.retry_at,q.first_queued_at,q.sha256 limit 1 for update skip locked;
  if not found then return jsonb_build_object('stop','no_eligible_work');end if;
  if exists(select 1 from public.catalog_file_reputation r where r.sha256=item.sha256 and r.status='found'
    and r.engine_count_version=2 and r.malicious between 0 and 9999 and r.suspicious between 0 and 9999
    and r.total_engines between 1 and 9999 and r.malicious::bigint+r.suspicious::bigint<=r.total_engines
    and r.analyzed_at<=stamp and r.checked_at>stamp-interval '7 days' and r.checked_at<=stamp and r.retry_after>stamp) then
    update public.qa_vt_dependency_rechecks set state='resolved',lease=null,lease_expires_at=null,last_http_status=200 where sha256=item.sha256;
    return jsonb_build_object('cached',true,'sha256',item.sha256);
  end if;
  if exists(select 1 from public.qa_vt_requests r where r.sha256=item.sha256 and r.operation='hash_lookup' and r.reserved_at>stamp-interval '1 hour') then
    update public.qa_vt_dependency_rechecks set retry_at=greatest(retry_at,
      (select max(r.reserved_at)+interval '1 hour' from public.qa_vt_requests r where r.sha256=item.sha256 and r.operation='hash_lookup')) where sha256=item.sha256;
    return jsonb_build_object('stop','hash_lookup_paced');
  end if;
  reservation:=public.reserve_qa_vt_request(item.sha256,'hash_lookup',true);
  if reservation->>'reservationId' is null then
    update public.qa_vt_dependency_rechecks set state='pending',lease=null,lease_expires_at=null,
      retry_at=greatest(retry_at,(reservation->>'retryAt')::timestamptz) where sha256=item.sha256;
    return reservation;
  end if;
  update public.qa_vt_dependency_rechecks set state='leased',lease=gen_random_uuid(),lease_expires_at=stamp+interval '2 minutes',
    attempts=attempts+1,reservation_id=(reservation->>'reservationId')::uuid where sha256=item.sha256 returning * into item;
  return jsonb_build_object('sha256',item.sha256,'lease',item.lease,'reservationId',item.reservation_id);
end;
$$;

commit;
