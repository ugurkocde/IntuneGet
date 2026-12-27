-- Preserve the installed reporter's authentication, search path and grants.
-- Only old candidates lack the key. An explicit JSON null means no publisher label.
do $migration$
declare
  reporter regprocedure := 'public.report_qa_candidate_result(text,uuid,text,text)'::regprocedure;
  definition text := pg_get_functiondef(reporter);
  old_scope constant text := $old$nullif(candidate.test_config->>'scope', '')$old$;
  new_scope constant text := $new$nullif(candidate.test_config->>(case when candidate.test_config ? 'sourceInstallerScope'
          then 'sourceInstallerScope' else 'scope' end), '')$new$;
begin
  if (select md5(prosrc) from pg_proc where oid = reporter) is distinct from 'ba497cf9f8d65cf8ec3a9bf21359e65c'
     or length(definition) - length(replace(definition, old_scope, '')) <> 2 * length(old_scope) then
    raise exception 'Unrecognized QA result reporter scope expressions';
  end if;
  execute replace(definition, old_scope, new_scope);
end;
$migration$;
