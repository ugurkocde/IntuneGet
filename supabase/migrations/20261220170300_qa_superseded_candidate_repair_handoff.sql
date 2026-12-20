-- Carry queue state forward when a superseded package is replaced or reactivated.
-- The insert RPC and the status update both commit the handoff with the candidate.
create function public.qa_superseded_repair_source(p_candidate public.qa_candidates)
returns table (repair_id uuid, priority integer)
language sql security invoker set search_path = '' as $$
  select r.id, c.priority
  from public.qa_candidates c
  join public.qa_repair_requests r on r.candidate_id = c.id
  where c.id <> p_candidate.id
    and (c.winget_id, c.version, c.architecture) =
        (p_candidate.winget_id, p_candidate.version, p_candidate.architecture)
    and c.status = 'superseded'
    and c.test_level = 'psadt-package'
    and c.failure_summary is distinct from 'Awaiting diagnostic retest grant'
    and (r.winget_id, r.version, r.architecture) =
        (p_candidate.winget_id, p_candidate.version, p_candidate.architecture)
    and r.status in ('pending', 'in_progress', 'requeued')
    and not exists (
      select 1 from public.qa_repair_profile_corrections lineage
      where lineage.new_candidate_id = c.id
    )
    -- Retest grant creation already owns a repair on the candidate it requeues.
    and not exists (
      select 1 from public.qa_repair_requests attached where attached.candidate_id = p_candidate.id
    )
  order by coalesce(c.finished_at, c.updated_at) desc, c.id desc
  limit 1
  for update of r;
$$;

revoke all on function public.qa_superseded_repair_source(public.qa_candidates) from public, anon, authenticated;
grant execute on function public.qa_superseded_repair_source(public.qa_candidates) to service_role;

create function public.qa_inherit_superseded_priority() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and old.status <> 'superseded' then
    return new;
  end if;

  new.priority := greatest(new.priority, (
    select source.priority from public.qa_superseded_repair_source(new) source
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

  update public.qa_repair_requests r
  set candidate_id = new.id, updated_at = now()
  from public.qa_superseded_repair_source(new) source
  where r.id = source.repair_id;

  return new;
end;
$$;

revoke all on function public.qa_relink_superseded_repair() from public, anon, authenticated;

create trigger qa_relink_superseded_repair
after insert or update of status on public.qa_candidates
for each row when (new.status = 'queued' and new.test_level = 'psadt-package')
execute function public.qa_relink_superseded_repair();
