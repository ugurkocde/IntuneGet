begin;

-- Advisory check before dispatch. The workflow still reserves each metered request.
create function public.qa_vt_candidate_lookup_retry_at(p_sha256 text) returns timestamptz
language plpgsql stable security invoker set search_path = '' as $$
declare
  stamp timestamptz;
  blocked timestamptz;
  minute_count integer;
  day_count integer;
  minute_first timestamptz;
  day_first timestamptz;
begin
  if p_sha256 is null or p_sha256 !~ '^[a-f0-9]{64}$' or p_sha256 = repeat('0',64) then
    return null;
  end if;

  -- Keep the cache predicate in sync with reserve_qa_vt_candidate_request.
  if exists (
    select 1 from public.catalog_file_reputation cached
    where cached.sha256 = p_sha256
      and cached.status = 'found' and cached.engine_count_version = 2
      and cached.malicious between 0 and 9999 and cached.suspicious between 0 and 9999
      and cached.total_engines between 1 and 9999
      and cached.malicious::bigint + cached.suspicious::bigint <= cached.total_engines
      and cached.analyzed_at is not null and cached.analyzed_at <= clock_timestamp()
      and cached.checked_at > clock_timestamp() - interval '7 days'
      and cached.checked_at <= clock_timestamp() and cached.retry_after > clock_timestamp()
  ) then
    return null;
  end if;

  stamp := clock_timestamp();
  select blocked_until into blocked from public.qa_vt_request_budget where id = true;
  if not found then raise exception 'VirusTotal request budget unavailable'; end if;

  select count(*), min(reserved_at),
    count(*) filter (where reserved_at > stamp - interval '60 seconds'),
    min(reserved_at) filter (where reserved_at > stamp - interval '60 seconds')
  into day_count, day_first, minute_count, minute_first
  from public.qa_vt_requests
  where reserved_at > stamp - interval '24 hours';

  if minute_count >= 4 then blocked := greatest(blocked, minute_first + interval '60 seconds'); end if;
  if day_count >= 450 then blocked := greatest(blocked, day_first + interval '24 hours'); end if;
  if blocked > clock_timestamp() then return blocked; end if;
  return null;
end;
$$;

revoke execute on function public.qa_vt_candidate_lookup_retry_at(text) from public, anon, authenticated;
grant execute on function public.qa_vt_candidate_lookup_retry_at(text) to service_role;

commit;
