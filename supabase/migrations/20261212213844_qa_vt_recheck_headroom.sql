-- Leave 150 rolling-day reservations available for candidate work.
begin;

create function public.reserve_qa_vt_request(p_sha256 text,p_operation text,p_recheck boolean) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  daily_limit constant integer := 450;
  candidate_reserve constant integer := 150;
  recheck_limit constant integer := daily_limit - candidate_reserve;
  stamp timestamptz; blocked timestamptz; minute_count integer;
  day_count integer; minute_first timestamptz; day_first timestamptz; reservation uuid;
  recheck_retry_at timestamptz;
begin
  if p_sha256 is null or p_sha256 !~ '^[a-f0-9]{64}$' or p_sha256 = repeat('0',64)
     or p_operation is null or p_operation not in ('hash_lookup','upload_url','upload','analysis_lookup') then
    raise exception 'Invalid VirusTotal request reservation';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('intuneget-vt-request-budget',0));
  stamp := clock_timestamp();
  select blocked_until into blocked from public.qa_vt_request_budget where id=true;
  if not found then raise exception 'VirusTotal request budget unavailable'; end if;
  select count(*),min(reserved_at) into day_count,day_first from public.qa_vt_requests
    where reserved_at > stamp - interval '24 hours';
  select count(*),min(reserved_at) into minute_count,minute_first from public.qa_vt_requests
    where reserved_at > stamp - interval '60 seconds';
  if minute_count >= 4 then blocked := greatest(blocked,minute_first+interval '60 seconds'); end if;
  if day_count >= daily_limit then blocked := greatest(blocked,day_first+interval '24 hours'); end if;
  if p_recheck and day_count >= recheck_limit then
    -- Enough rows must expire to make room for a recheck, even above the cutoff.
    select reserved_at + interval '24 hours' into recheck_retry_at
      from public.qa_vt_requests where reserved_at > stamp - interval '24 hours'
      order by reserved_at desc offset (recheck_limit - 1) limit 1;
    blocked := greatest(blocked,recheck_retry_at);
  end if;
  if blocked > stamp then return jsonb_build_object('reservationId',null,'retryAt',blocked); end if;
  insert into public.qa_vt_requests(sha256,operation,reserved_at) values(p_sha256,p_operation,stamp)
    returning id into reservation;
  return jsonb_build_object('reservationId',reservation,'retryAt',null);
end;
$$;
revoke all on function public.reserve_qa_vt_request(text,text,boolean) from public,anon,authenticated,service_role;
grant execute on function public.reserve_qa_vt_request(text,text,boolean) to service_role;

create or replace function public.reserve_qa_vt_request(p_sha256 text,p_operation text) returns jsonb
language sql security invoker set search_path = '' as $$
  select public.reserve_qa_vt_request(p_sha256,p_operation,false);
$$;

-- Change only the metered calls. Claims, cache hits, and refusal handling stay
-- at their existing entry points with the same locks and authentication.
do $migration$
declare
  caller record;
  definition text;
  patched text;
begin
  for caller in select * from (values
    ('public.reserve_qa_vt_candidate_request(text,uuid,text,text,uuid)',
      'public.reserve_qa_vt_request(p_sha256,p_operation)',
      'public.reserve_qa_vt_request(p_sha256,p_operation,p_lease is not null)'),
    ('public.claim_qa_vt_metadata_recheck(text)',
      'public.reserve_qa_vt_request(item.sha256,''hash_lookup'')',
      'public.reserve_qa_vt_request(item.sha256,''hash_lookup'',true)'),
    ('public.claim_qa_vt_metadata_recheck(text,boolean)',
      'public.reserve_qa_vt_request(item.sha256,''hash_lookup'')',
      'public.reserve_qa_vt_request(item.sha256,''hash_lookup'',true)'),
    ('public.claim_qa_vt_dependency_recheck(text)',
      'public.reserve_qa_vt_request(item.sha256,''hash_lookup'')',
      'public.reserve_qa_vt_request(item.sha256,''hash_lookup'',true)')
  ) as callers(signature,old_call,new_call) loop
    definition := pg_get_functiondef(caller.signature::regprocedure);
    patched := replace(definition,caller.old_call,caller.new_call);
    if length(patched)-length(definition) <> length(caller.new_call)-length(caller.old_call) then
      raise exception 'Unexpected VirusTotal reservation call in %',caller.signature;
    end if;
    execute patched;
  end loop;
end;
$migration$;

commit;
