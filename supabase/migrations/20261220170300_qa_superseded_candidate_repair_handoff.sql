-- Carry queue state forward when a superseded package is replaced or reactivated.
-- The insert RPC and the status update both commit the handoff with the candidate.
create function public.qa_superseded_repair_eligible(
  p_candidate public.qa_candidates, p_repair public.qa_repair_requests
)
returns boolean
language sql stable security invoker set search_path = '' as $$
  select p_candidate.status = 'superseded'
    and p_candidate.test_level = 'psadt-package'
    and p_candidate.failure_summary is distinct from 'Awaiting diagnostic retest grant'
    and p_repair.candidate_id = p_candidate.id
    and (p_repair.winget_id, p_repair.version, p_repair.architecture) =
        (p_candidate.winget_id, p_candidate.version, p_candidate.architecture)
    and p_repair.status in ('pending', 'in_progress', 'requeued')
    and not exists (
      select 1 from public.qa_repair_profile_corrections lineage
      where lineage.new_candidate_id = p_candidate.id
    );
$$;

revoke all on function public.qa_superseded_repair_eligible(public.qa_candidates, public.qa_repair_requests) from public, anon, authenticated;
grant execute on function public.qa_superseded_repair_eligible(public.qa_candidates, public.qa_repair_requests) to service_role;

create function public.qa_superseded_repair_source(p_candidate public.qa_candidates)
returns table (repair_id uuid, priority integer)
language sql security invoker set search_path = '' as $$
  select r.id, c.priority
  from public.qa_candidates c
  join public.qa_repair_requests r on r.candidate_id = c.id
  where c.id <> p_candidate.id
    and (c.winget_id, c.version, c.architecture) =
        (p_candidate.winget_id, p_candidate.version, p_candidate.architecture)
    and public.qa_superseded_repair_eligible(c, r)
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
  if tg_op = 'UPDATE' then
    if old.status <> 'superseded' then
      return new;
    end if;

    if (old.winget_id, old.version, old.architecture) = (new.winget_id, new.version, new.architecture)
      and exists (
        select 1 from public.qa_repair_requests r
        where r.candidate_id = old.id and public.qa_superseded_repair_eligible(old, r)
        for update of r
      ) then
      new.priority := greatest(new.priority, old.priority);
      return new;
    end if;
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
