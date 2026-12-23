-- Cached verdicts and leased rechecks share the active PSADT payload index.
-- A stale profile must not roll back the entire dispatch-time refresh.
do $migration$
declare original text; anchor text;
begin
  original := replace(pg_get_functiondef('public.refresh_qa_installer_security_holds()'::regprocedure), E'\r\n', E'\n');
  anchor := $old$      update public.qa_candidates set next_retry_at = now(), status = 'queued'
      where lower(installer_sha256) = held.sha256 and status in ('queued','error')
        and failure_summary in ('VirusTotal refused execution for this installer hash.', 'VirusTotal: 1 engine flagged, rechecking daily','VirusTotal: awaiting engine coverage, rechecking daily');$old$;
  if length(original) - length(replace(original, anchor, '')) <> length(anchor) then
    raise exception 'QA cached verdict requeue anchor changed';
  end if;

  -- Keep the queued owner's cooldown refresh. Only admit an error if no active
  -- owner exists, breaking ties across waiting profiles by queue order.
  execute replace(original, anchor, $new$      with waiting as (
        select id, test_level, status, winget_id, version, architecture, installer_sha256,
          row_number() over (
            partition by test_level, lower(winget_id), version, lower(architecture), upper(installer_sha256)
            order by enqueued_at, id
          ) as position_in_queue
        from public.qa_candidates
        where lower(installer_sha256) = held.sha256 and status in ('queued','error')
          and failure_summary in ('VirusTotal refused execution for this installer hash.', 'VirusTotal: 1 engine flagged, rechecking daily','VirusTotal: awaiting engine coverage, rechecking daily')
      )
      update public.qa_candidates c set next_retry_at = now(), status = 'queued'
      from waiting w
      where c.id = w.id and c.status = w.status
        and (w.status = 'queued' or w.test_level is distinct from 'psadt-package'
          or (w.position_in_queue = 1 and not exists (
            select 1 from public.qa_candidates a
            where a.test_level = 'psadt-package' and a.status in ('queued','dispatched','running')
              and lower(a.winget_id) = lower(w.winget_id) and a.version = w.version
              and lower(a.architecture) = lower(w.architecture)
              and upper(a.installer_sha256) = upper(w.installer_sha256)
          )));$new$);
end;
$migration$;
