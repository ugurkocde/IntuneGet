-- Exclude already resolved analyses before probing the request ledger. Keep
-- identity behind the existing eligibility fence and preserve the lane order.
do $migration$
declare
  definition text := replace(pg_get_functiondef(
    'public.claim_qa_vt_metadata_recheck(text,boolean)'::regprocedure), E'\r\n', E'\n');
  anchor text := $old$      select i.* from public.qa_vt_submission_intents i
      where i.outcome='submitted' and i.analysis_id ~ '^[A-Za-z0-9=_-]{1,200}$'
        and not exists(select 1 from public.catalog_file_reputation r where r.sha256=i.sha256 and r.status='found')
        and (select count(*) from public.qa_vt_requests r where r.candidate_id=i.candidate_id and r.operation='analysis_lookup')<3
        and coalesce((select max(r.reserved_at) from public.qa_vt_requests r
          where r.candidate_id=i.candidate_id and r.operation='analysis_lookup'),i.analysis_recorded_at)<=stamp-interval '10 minutes'$old$;
begin
  if length(definition)-length(replace(definition,anchor,'')) <> length(anchor) then
    raise exception 'Unexpected metadata analysis selector';
  end if;
  execute replace(definition,anchor,$new$      select i.* from (
        select i.* from public.qa_vt_submission_intents i
        where i.outcome='submitted'
          and not exists(select 1 from public.catalog_file_reputation r where r.sha256=i.sha256 and r.status='found')
        offset 0
      ) i
      cross join lateral (
        select count(*) as attempts, max(r.reserved_at) as latest
        from public.qa_vt_requests r
        where r.candidate_id=i.candidate_id and r.operation='analysis_lookup'
      ) history
      where i.analysis_id ~ '^[A-Za-z0-9=_-]{1,200}$'
        and history.attempts<3
        and coalesce(history.latest,i.analysis_recorded_at)<=stamp-interval '10 minutes'$new$);
end;
$migration$;
