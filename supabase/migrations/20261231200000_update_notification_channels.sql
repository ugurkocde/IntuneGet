-- A row is reused when the latest version changes. Receipts belong to one version.
alter table public.update_check_results
  add column if not exists delivered_channels text[] not null default '{}';

create or replace function public.reset_update_notification_channels()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.delivered_channels := '{}';
  new.notified_at := null;
  return new;
end;
$$;

drop trigger if exists reset_update_notification_channels on public.update_check_results;
create trigger reset_update_notification_channels before update of latest_version
on public.update_check_results for each row
when (old.latest_version is distinct from new.latest_version)
execute function public.reset_update_notification_channels();

-- Merge each successful destination into the current row under the update lock.
-- A stale sender must never acknowledge a newer version of the same app.
create or replace function public.record_update_notification(
  p_user_id text, p_updates jsonb, p_channel text, p_required text[]
) returns table (id uuid, complete boolean)
language sql security invoker set search_path = '' as $$
  update public.update_check_results as u
  set delivered_channels = case
        when p_channel is null or p_channel = any(u.delivered_channels) then u.delivered_channels
        else array_append(u.delivered_channels, p_channel) end,
      notified_at = case
        when array_remove(p_required, p_channel) <@ u.delivered_channels then now() end
  from jsonb_to_recordset(p_updates) as sent(id uuid, latest_version text)
  where u.id = sent.id and u.latest_version = sent.latest_version
    and u.user_id = p_user_id and u.notified_at is null and u.dismissed_at is null
  returning u.id, u.notified_at is not null;
$$;

revoke all on function public.record_update_notification(text, jsonb, text, text[]) from public, anon, authenticated;
grant execute on function public.record_update_notification(text, jsonb, text, text[]) to service_role;
