-- Carry queue state forward when a superseded package is replaced or reactivated.
-- The insert RPC and the status update both commit the handoff with the candidate.
create function public.qa_inherit_superseded_priority() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and old.status <> 'superseded' then
    return new;
  end if;

  new.priority := greatest(new.priority, (
    select c.priority
    from public.qa_candidates c
    where c.winget_id = new.winget_id and c.version = new.version
      and c.architecture = new.architecture and c.status = 'superseded'
    order by coalesce(c.finished_at, c.updated_at) desc, c.id desc
    limit 1
  ));
  return new;
end;
$$;

revoke all on function public.qa_inherit_superseded_priority() from public, anon, authenticated;

create trigger qa_inherit_superseded_priority
before insert or update of status on public.qa_candidates
for each row when (new.status = 'queued' and new.test_level = 'psadt-package')
execute function public.qa_inherit_superseded_priority();

create function public.qa_relink_superseded_repair() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and old.status <> 'superseded' then
    return new;
  end if;

  -- Each candidate can own one repair. Keep any existing attachment and
  -- otherwise prefer the open repair from the most recent superseded source.
  with source as (
    select c.id
    from public.qa_candidates c
    join public.qa_repair_requests r on r.candidate_id = c.id
    where c.winget_id = new.winget_id and c.version = new.version
      and c.architecture = new.architecture and c.status = 'superseded'
      and r.winget_id = new.winget_id and r.version = new.version
      and r.architecture = new.architecture
      and r.status in ('pending', 'in_progress', 'requeued')
      and not exists (
        select 1 from public.qa_repair_requests attached where attached.candidate_id = new.id
      )
    order by coalesce(c.finished_at, c.updated_at) desc, c.id desc
    limit 1
  )
  update public.qa_repair_requests r
  set candidate_id = new.id, updated_at = now()
  from source
  where r.candidate_id = source.id
    and r.winget_id = new.winget_id and r.version = new.version
    and r.architecture = new.architecture
    and r.status in ('pending', 'in_progress', 'requeued');

  return new;
end;
$$;

revoke all on function public.qa_relink_superseded_repair() from public, anon, authenticated;

create trigger qa_relink_superseded_repair
after insert or update of status on public.qa_candidates
for each row when (new.status = 'queued' and new.test_level = 'psadt-package')
execute function public.qa_relink_superseded_repair();
