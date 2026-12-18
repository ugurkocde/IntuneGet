-- A clean daily verdict must release the hold even when requeueing a waiting
-- candidate would duplicate an active test for the same payload. Before this,
-- the unique active payload index raised 23505, the whole completion rolled
-- back and the hold and its lease never cleared.
do $migration$
declare original text; definition text; anchor text;
begin
  original := replace(pg_get_functiondef('public.complete_qa_installer_security_recheck(text,text,uuid,integer,integer,integer,timestamp with time zone)'::regprocedure),E'\r\n',E'\n');
  anchor := $old$    update public.qa_candidates set next_retry_at=now(),status='queued'
      where lower(installer_sha256)=p_sha256 and status in ('queued','error')
        and failure_summary in ('VirusTotal refused execution for this installer hash.','VirusTotal: 1 engine flagged, rechecking daily','VirusTotal: awaiting engine coverage, rechecking daily');$old$;
  if length(original)-length(replace(original,anchor,'')) <> length(anchor) then
    raise exception 'QA daily clean requeue anchor changed';
  end if;
  -- Requeue at most one waiting candidate per payload and none whose payload
  -- already has an active test. The hold is still released either way.
  definition := replace(original,anchor,$new$    update public.qa_candidates c set next_retry_at=now(),status='queued'
      where c.id in (
        select distinct on (lower(r.winget_id),r.version,lower(r.architecture),upper(r.installer_sha256)) r.id
        from public.qa_candidates r
        where lower(r.installer_sha256)=p_sha256 and r.status in ('queued','error')
          and r.failure_summary in ('VirusTotal refused execution for this installer hash.','VirusTotal: 1 engine flagged, rechecking daily','VirusTotal: awaiting engine coverage, rechecking daily')
        order by lower(r.winget_id),r.version,lower(r.architecture),upper(r.installer_sha256),r.enqueued_at,r.id)
        and (c.test_level is distinct from 'psadt-package' or not exists (
          select 1 from public.qa_candidates o
          where o.id<>c.id and o.test_level='psadt-package' and o.status in ('queued','dispatched','running')
            and lower(o.winget_id)=lower(c.winget_id) and o.version=c.version
            and lower(o.architecture)=lower(c.architecture)
            and upper(o.installer_sha256)=upper(c.installer_sha256)));$new$);
  execute definition;
end;
$migration$;
