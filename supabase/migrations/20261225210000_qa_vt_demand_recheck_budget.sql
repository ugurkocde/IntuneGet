begin;
set local lock_timeout = '2s';

-- Both authenticated claim RPCs hold the dispatch lock before entering here.
-- Keep the due time until a metered lookup advances it. The host can abandon
-- the entire remaining batch on refusal, so exclude live leases explicitly.
create or replace function public.qa_vt_claim_due_holds(p_limit integer) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare held public.qa_installer_security_holds%rowtype; claimed jsonb := '[]'; lease uuid;
begin
  for held in
    with demand as materialized (
      select lower(j.installer_sha256) as sha256 from public.packaging_jobs j
        where j.status='awaiting_qa' and j.archived_at is null
      union
      select lower(c.installer_sha256) from public.packaging_jobs j
        join public.qa_candidates c on c.id=j.qa_candidate_id
        where j.status='awaiting_qa' and j.archived_at is null
    )
    select h.* from public.qa_installer_security_holds h
    left join demand d on d.sha256=h.sha256
    where h.released_at is null and h.next_check_at <= now()
      and (h.recheck_lease_expires_at is null or h.recheck_lease_expires_at <= now())
      and (d.sha256 is not null
        or greatest(h.first_held_at,coalesce((select max(r.reserved_at)
          from public.qa_vt_requests r where r.sha256=h.sha256
            and r.operation='hash_lookup'),h.first_held_at)) <= now()-interval '7 days')
      and exists (select 1 from public.qa_candidates c where lower(c.installer_sha256)=h.sha256
        and c.test_level='psadt-package' and c.status <> 'superseded')
    order by case when d.sha256 is not null then h.next_check_at end asc nulls last,
      (select max(c.priority) from public.qa_candidates c where lower(c.installer_sha256)=h.sha256) desc nulls last,
      h.next_check_at,h.sha256 limit p_limit for update of h skip locked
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
revoke all on function public.qa_vt_claim_due_holds(integer) from public,anon,authenticated,service_role;

create or replace function public.claim_qa_installer_security_rechecks(p_secret text, p_candidate_id uuid, p_limit integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform public.authenticate_qa_installer_recheck(p_secret);
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0));
  if not exists (select 1 from public.qa_candidates where id=p_candidate_id
    and test_level='psadt-package' and status in ('dispatched','running')) then
    raise exception 'Daily installer lookup requires an active QA run';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 5 then raise exception 'Invalid daily lookup limit'; end if;
  return public.qa_vt_claim_due_holds(p_limit);
end;
$$;

create or replace function public.claim_qa_installer_security_rechecks_offline(p_secret text, p_limit integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform public.authenticate_qa_installer_recheck(p_secret);
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0));
  if p_limit is null or p_limit < 1 or p_limit > 2 then raise exception 'Invalid daily lookup limit'; end if;
  return public.qa_vt_claim_due_holds(p_limit);
end;
$$;

-- Only the authenticated, lease-validated branch below can enter this helper.
-- Serialize the extra cutoff with the existing ledger check and insert. The
-- normal reservation function re-enters the same transaction advisory lock.
create or replace function public.qa_vt_reserve_held_lookup(p_sha256 text) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare stamp timestamptz; retry_at timestamptz; blocked timestamptz; minute_retry timestamptz;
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
revoke all on function public.qa_vt_reserve_held_lookup(text) from public,anon,authenticated,service_role;

-- Preserve all binding, upload, cache, ledger and post-grant cadence logic.
do $migration$
declare
  definition text := replace(pg_get_functiondef(
    'public.reserve_qa_vt_candidate_request(text,uuid,text,text,uuid)'::regprocedure),E'\r\n',E'\n');
  anchor text := $old$  reservation := public.reserve_qa_vt_request(p_sha256,p_operation,
    p_lease is not null or (c.status not in ('dispatched','running')
      and p_operation in ('hash_lookup','analysis_lookup')));$old$;
begin
  if length(definition)-length(replace(definition,anchor,'')) <> length(anchor) then
    raise exception 'Unexpected VirusTotal candidate reservation call';
  end if;
  execute replace(definition,anchor,$new$  if p_lease is not null then
    reservation := public.qa_vt_reserve_held_lookup(p_sha256);
  else
    reservation := public.reserve_qa_vt_request(p_sha256,p_operation,
      c.status not in ('dispatched','running') and p_operation in ('hash_lookup','analysis_lookup'));
  end if;$new$);
end;
$migration$;

commit;
