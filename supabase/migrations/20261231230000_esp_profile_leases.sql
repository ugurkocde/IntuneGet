-- Serialize Graph read/modify/write operations across server instances.
create table if not exists public.esp_profile_leases (
  profile_key text primary key,
  holder uuid not null,
  expires_at timestamptz not null
);
alter table public.esp_profile_leases enable row level security;
revoke all on public.esp_profile_leases from public, anon, authenticated;
grant select, insert, update, delete on public.esp_profile_leases to service_role;

create or replace function public.esp_profile_lease(p_key text, p_holder uuid, p_release boolean)
returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  if p_release then
    delete from public.esp_profile_leases where profile_key = p_key and holder = p_holder;
  else
    insert into public.esp_profile_leases as current_lease (profile_key, holder, expires_at)
    values (p_key, p_holder, clock_timestamp() + interval '45 seconds')
    on conflict (profile_key) do update set holder = excluded.holder, expires_at = excluded.expires_at
    where current_lease.expires_at <= clock_timestamp();
  end if;
  return found;
end;
$$;
revoke all on function public.esp_profile_lease(text, uuid, boolean) from public, anon, authenticated;
grant execute on function public.esp_profile_lease(text, uuid, boolean) to service_role;
