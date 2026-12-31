-- Change the queue decision and all eight run metadata resets together.
do $migration$
declare
  reporter regprocedure := 'public.report_qa_candidate_result(text,uuid,text,text)'::regprocedure;
  definition text := pg_get_functiondef(reporter);
  old_bound constant text := $old$normalized_outcome = 'retry' and attempts < 2$old$;
  new_bound constant text := $new$normalized_outcome = 'retry' and attempts < 3$new$;
begin
  if (select md5(prosrc) from pg_proc where oid = reporter) is distinct from '27ffd7b7d09e9bdd17e9c675ce10de95'
     or length(definition) - length(replace(definition, old_bound, '')) <> 9 * length(old_bound) then
    raise exception 'Unrecognized QA result reporter retry conditions';
  end if;
  execute replace(definition, old_bound, new_bound);
end;
$migration$;
