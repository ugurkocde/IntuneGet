-- Admit pre-execution coverage holds for the exact installer hash. Positive
-- verdicts stay on the existing security hold path.
begin;

create index qa_candidates_vt_coverage_hold_admission_idx
  on public.qa_candidates (finished_at, id)
  where test_level = 'psadt-package'
    and phase = 'scanning_installer' and status = 'error'
    and failure_summary = 'VirusTotal: awaiting engine coverage, rechecking daily'
    and finished_at is not null;

create or replace function public.qa_vt_terminal_identity(p_candidate_id uuid) returns boolean
language sql stable security invoker set search_path = '' as $$
  select exists(select 1 from public.qa_candidates c where c.id=p_candidate_id
    and c.test_level='psadt-package'
    and ((c.phase='publishing' and c.status in ('error','failed','passed'))
      or (c.phase='scanning_installer' and c.status='error'
        and c.failure_summary='VirusTotal: awaiting engine coverage, rechecking daily'
        and exists(select 1 from public.qa_installer_security_holds h
          where h.sha256=lower(c.installer_sha256) and h.released_at is null and h.malicious_verdicts=0)))
    and c.finished_at is not null
    and c.finished_at<=statement_timestamp() and c.dispatched_at is not null and c.attempts is not null
    and c.github_run_id ~ '^[1-9][0-9]*$' and c.package_profile_sha256 ~ '^[A-Fa-f0-9]{64}$'
    and lower(c.installer_sha256) ~ '^[a-f0-9]{64}$' and lower(c.installer_sha256)<>repeat('0',64)
    and not exists(select 1 from public.qa_candidates newer
      where lower(newer.winget_id)=lower(c.winget_id) and newer.architecture=c.architecture
        and newer.status<>'superseded' and newer.enqueued_at>c.enqueued_at
        and (lower(newer.installer_sha256) is distinct from lower(c.installer_sha256)
          or newer.package_profile_sha256 is distinct from c.package_profile_sha256
          or newer.version is distinct from c.version)))
$$;

create or replace function public.admit_qa_vt_terminal_metadata_rechecks(p_secret text)
 returns integer
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare inserted integer; stamp timestamptz;
begin
  perform public.authenticate_qa_installer_recheck(p_secret);
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0));
  stamp:=clock_timestamp();
  with unadmitted as materialized (
    select c.id, lower(c.installer_sha256) as sha256, c.package_profile_sha256, c.github_run_id, c.finished_at
    from public.qa_candidates c
    where c.test_level = 'psadt-package'
      and ((c.phase = 'publishing' and c.status in ('error', 'failed', 'passed'))
        or (c.phase = 'scanning_installer' and c.status = 'error'
          and c.failure_summary = 'VirusTotal: awaiting engine coverage, rechecking daily'))
      and c.finished_at is not null
      and c.finished_at >= stamp - interval '14 days'
      and c.finished_at <= statement_timestamp()
      and c.dispatched_at is not null
      and c.attempts is not null
      and c.github_run_id ~ '^[1-9][0-9]*$'
      and c.package_profile_sha256 ~ '^[A-Fa-f0-9]{64}$'
      and lower(c.installer_sha256) ~ '^[a-f0-9]{64}$'
      and lower(c.installer_sha256) <> repeat('0', 64)
      and not exists (
        select 1
        from public.qa_vt_metadata_rechecks q
        where q.candidate_id = c.id and q.run_id = c.github_run_id
      )
  )
  insert into public.qa_vt_metadata_rechecks(candidate_id, sha256, profile_sha256, run_id, retry_at, last_http_status)
  select u.id, u.sha256, u.package_profile_sha256, u.github_run_id, stamp, null
  from unadmitted u
  where public.qa_vt_terminal_identity(u.id)
  order by exists(select 1 from public.packaging_jobs j where j.qa_candidate_id = u.id and j.status = 'awaiting_qa') desc,
    u.finished_at, u.id
  limit 100
  on conflict(candidate_id, run_id) do nothing;
  get diagnostics inserted = row_count;
  return inserted;
end;
$function$;

-- Claims already check terminal identity. Require a completed terminal
-- preflight for scanning holds so an earlier dispatch intent cannot skip it.
-- Dependency receipts still require a candidate that reached publishing.
do $migration$
declare
  target record;
  definition text;
begin
  for target in select * from (values
    ('public.claim_qa_vt_metadata_recheck(text)',
      ' and c.phase=''publishing''', ''),
    ('public.claim_qa_vt_metadata_recheck(text,boolean)',
      ' and c.phase=''publishing''', ''),
    ('public.qa_vt_submission_identity(uuid,text)',
      $old$(c.status in ('error','failed','passed') and c.phase='publishing' and c.finished_at is not null))$old$,
      $new$(c.status in ('error','failed','passed') and c.phase='publishing' and c.finished_at is not null)
        or (c.phase='scanning_installer' and public.qa_vt_terminal_identity(c.id)
          and i.preflight_cache_key like 'qa-vt-terminal:%'
          and exists(select 1 from public.qa_vt_metadata_rechecks q
            where q.candidate_id=c.id and q.run_id=c.github_run_id
              and q.sha256=i.sha256 and q.profile_sha256=i.profile_sha256
              and q.preflight_completed_at=i.verified_at)))$new$),
    ('public.qa_vt_installed_dependency_entries(uuid)',
      'if not found or not public.qa_vt_terminal_identity(c.id)',
      'if not found or c.phase is distinct from ''publishing'' or not public.qa_vt_terminal_identity(c.id)')
  ) as targets(signature, old_clause, new_clause) loop
    definition := pg_get_functiondef(target.signature::regprocedure);
    if length(definition)-length(replace(definition,target.old_clause,'')) <> length(target.old_clause) then
      raise exception 'Unexpected VirusTotal identity clause in %', target.signature;
    end if;
    execute replace(definition,target.old_clause,target.new_clause);
  end loop;
end;
$migration$;

commit;
