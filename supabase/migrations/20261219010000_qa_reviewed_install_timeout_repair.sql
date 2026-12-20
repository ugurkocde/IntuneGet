alter table public.qa_repair_profile_corrections
  drop constraint qa_repair_profile_corrections_contract_check,
  add constraint qa_repair_profile_corrections_contract_check
    check (contract in ('exe-embedded-msi-target@1779', 'reviewed-install-timeout@2362'));

-- Preserve the existing transaction and its service-role-only, security invoker
-- boundary (empty search_path). Change only contract admission and lineage.
do $migration$
declare
  definition text := pg_catalog.pg_get_functiondef(
    'public.adopt_qa_repair_corrected_candidate(uuid,jsonb,text,text,text)'::regprocedure);
  contract_guard text := $old$if p_contract is distinct from 'exe-embedded-msi-target@1779'$old$;
  lineage_start text := $old$      or (c_canon #- '{toolchain,packagerCommit}' #- '{installer,silentArgs}')$old$;
  lineage_end text := $old$      or c.test_config->'detectionRules' is distinct from old_c.test_config->'detectionRules' then$old$;
begin
  if (length(definition)-length(replace(definition,contract_guard,'')))/length(contract_guard) <> 1
    or (length(definition)-length(replace(definition,lineage_start,'')))/length(lineage_start) <> 1
    or (length(definition)-length(replace(definition,lineage_end,'')))/length(lineage_end) <> 1 then
    raise exception 'Reviewed corrected profile adoption anchors changed';
  end if;

  definition := replace(definition, contract_guard, $new$if p_contract is null
    or p_contract not in ('exe-embedded-msi-target@1779', 'reviewed-install-timeout@2362')$new$);
  definition := replace(definition, lineage_start, $new$      or (p_contract = 'exe-embedded-msi-target@1779' and (
        (c_canon #- '{toolchain,packagerCommit}' #- '{installer,silentArgs}')$new$);
  definition := replace(definition, lineage_end,
    $new$      or c.test_config->'detectionRules' is distinct from old_c.test_config->'detectionRules'))
      or (p_contract = 'reviewed-install-timeout@2362' and (
        -- #2362 reviewed 45 minutes for Microsoft.Office. Keep this value in
        -- sync with that adapter, which the application checks independently.
        lower(c.winget_id) is distinct from 'microsoft.office'
        or lower(old_canon #>> '{app,wingetId}') is distinct from 'microsoft.office'
        or (c.installer_type, c.installer_file_name, c.definition_path)
          is distinct from (old_c.installer_type, old_c.installer_file_name, old_c.definition_path)
        or coalesce(old_canon #> '{psadtConfig,reviewedInstallCompletionTimeoutMinutes}', '0'::jsonb)
          is distinct from '0'::jsonb
        or old_canon #> '{psadtConfig,reviewedInstallCompletionTimeoutMinutes}'
          is distinct from old_c.test_config #> '{psadtConfig,reviewedInstallCompletionTimeoutMinutes}'
        or c_canon #> '{psadtConfig,reviewedInstallCompletionTimeoutMinutes}' is distinct from '45'::jsonb
        or c.test_config #> '{psadtConfig,reviewedInstallCompletionTimeoutMinutes}' is distinct from '45'::jsonb
        or (c_canon - 'psadtConfigSha256' #- '{psadtConfig,reviewedInstallCompletionTimeoutMinutes}')
          is distinct from (old_canon - 'psadtConfigSha256' #- '{psadtConfig,reviewedInstallCompletionTimeoutMinutes}')
        or (c.test_config - array['packageProfileCanonicalJson','packageProfileSha256','executionProfileSha256','psadtConfigSha256']
            #- '{psadtConfig,reviewedInstallCompletionTimeoutMinutes}')
          is distinct from (old_c.test_config - array['packageProfileCanonicalJson','packageProfileSha256','executionProfileSha256','psadtConfigSha256']
            #- '{psadtConfig,reviewedInstallCompletionTimeoutMinutes}')
      )) then$new$);
  execute definition;
end;
$migration$;
