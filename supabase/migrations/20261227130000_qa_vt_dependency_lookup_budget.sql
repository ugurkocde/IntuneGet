begin;
set local lock_timeout = '2s';

-- Serialize the customer cutoff with the ledger insert for both lookup paths.
create or replace function public.qa_vt_reserve_customer_lookup(p_sha256 text) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare stamp timestamptz; retry_at timestamptz; blocked timestamptz; minute_retry timestamptz;
begin
  perform pg_advisory_xact_lock(hashtextextended('intuneget-vt-request-budget',0));
  -- Leave 60 of 450 for candidate work. At or above the cutoff the 390th
  -- newest request must expire, even when candidate work has spent more.
  stamp := clock_timestamp();
  select reserved_at + interval '24 hours' into retry_at from public.qa_vt_requests
    where reserved_at > stamp - interval '24 hours'
    order by reserved_at desc offset 389 limit 1;
  if retry_at is null then
    return public.reserve_qa_vt_request(p_sha256,'hash_lookup',false);
  end if;
  select blocked_until into blocked from public.qa_vt_request_budget where id=true;
  if not found then raise exception 'VirusTotal request budget unavailable'; end if;
  select reserved_at + interval '60 seconds' into minute_retry from public.qa_vt_requests
    where reserved_at > stamp - interval '60 seconds'
    order by reserved_at desc offset 3 limit 1;
  return jsonb_build_object('reservationId',null,'retryAt',greatest(retry_at,blocked,minute_retry));
end;
$$;
revoke all on function public.qa_vt_reserve_customer_lookup(text) from public,anon,authenticated,service_role;

create or replace function public.qa_vt_reserve_held_lookup(p_sha256 text) returns jsonb
language plpgsql security invoker set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('intuneget-vt-request-budget',0));
  if not exists (
    select 1 from public.packaging_jobs j
    left join public.qa_candidates c on c.id=j.qa_candidate_id
    where j.status='awaiting_qa' and j.archived_at is null
      and (lower(j.installer_sha256)=p_sha256 or lower(c.installer_sha256)=p_sha256)
  ) then
    return public.reserve_qa_vt_request(p_sha256,'hash_lookup',true);
  end if;

  return public.qa_vt_reserve_customer_lookup(p_sha256);
end;
$$;

-- A background refusal stops the drain. Use the same demand snapshot for
-- selection, priority and reservation so a due customer gets the first claim.
create or replace function public.claim_qa_vt_dependency_recheck(p_secret text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare item record; reservation jsonb; stamp timestamptz:=clock_timestamp();
begin
  perform public.authenticate_qa_installer_recheck(p_secret);
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0));
  update public.qa_vt_dependency_rechecks set state='escalated',lease=null,lease_expires_at=null
    where state in ('pending','leased') and (attempts>=6 or first_queued_at<stamp-interval '14 days')
      and (lease_expires_at is null or lease_expires_at<=stamp);
  select q.*,h.sha256 is not null as customer_demand into item
  from public.qa_vt_dependency_rechecks q
  left join public.qa_vt_customer_dependency_hashes() h on h.sha256=q.sha256
  where q.state in ('pending','leased') and q.retry_at<=stamp
    and (q.lease_expires_at is null or q.lease_expires_at<=stamp)
    and (h.sha256 is not null
      or exists(select 1 from public.qa_vt_dependency_demands d
      cross join lateral public.qa_vt_installed_dependency_entries(d.candidate_id) e
      where d.sha256=q.sha256 and e.sha256=d.sha256 and e.run_id=d.run_id and e.run_attempt=d.run_attempt and e.profile_sha256=d.profile_sha256))
    and not exists(select 1 from public.qa_vt_metadata_rechecks m where m.sha256=q.sha256
      and (m.lease_expires_at>stamp or m.preflight_lease_expires_at>stamp))
    order by customer_demand desc,q.retry_at,q.first_queued_at,q.sha256 limit 1 for update of q skip locked;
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
  if item.customer_demand then
    reservation:=public.qa_vt_reserve_customer_lookup(item.sha256);
  else
    reservation:=public.reserve_qa_vt_request(item.sha256,'hash_lookup',true);
  end if;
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
