alter table public.qa_repair_profile_corrections
  drop constraint qa_repair_profile_corrections_contract_check,
  add constraint qa_repair_profile_corrections_contract_check
    check (contract in ('exe-embedded-msi-target@1779', 'reviewed-install-timeout@2362', 'reviewed-uninstall-timeout@2770'));

-- Preserve the installed block prerequisites, which differ across deployments.
do $migration$
declare
  eligible constant regprocedure := 'public.qa_retest_grant_eligible(uuid)'::regprocedure;
  corrected constant regprocedure := 'public.adopt_qa_repair_corrected_candidate(uuid,jsonb,text,text,text)'::regprocedure;
  target regprocedure;
  definition text;
  needle text;
  security_guard constant text := $security$select 1 from public.qa_repair_requests s
      left join public.qa_candidates linked on linked.id = s.candidate_id
      where lower(s.winget_id) = lower(c.winget_id) and s.failure_class = 'security'
        and (s.status is distinct from 'resolved'
          or linked.installer_sha256 is null
          or linked.installer_sha256 !~ '^[A-Fa-f0-9]{64}$'
          or exists (select 1 from public.qa_installer_security_holds h
            where lower(h.sha256) = lower(linked.installer_sha256) and h.released_at is null)))$security$;
  contract_guard constant text := $old$or p_contract not in ('exe-embedded-msi-target@1779', 'reviewed-install-timeout@2362')$old$;
  expanded_contract constant text := $new$or p_contract not in ('exe-embedded-msi-target@1779', 'reviewed-install-timeout@2362', 'reviewed-uninstall-timeout@2770')$new$;
  lineage_end constant text := $old$            #- '{psadtConfig,reviewedInstallCompletionTimeoutMinutes}')
      )) then$old$;
  expanded_lineage constant text := $new$            #- '{psadtConfig,reviewedInstallCompletionTimeoutMinutes}')
      ))
      or (p_contract = 'reviewed-uninstall-timeout@2770' and (
        -- #2770 reviewed a change from the five minute default to 15.
        lower(c.winget_id) is distinct from 'microsoft.powertoys'
        or lower(old_canon #>> '{app,wingetId}') is distinct from 'microsoft.powertoys'
        or (c.installer_type, c.installer_file_name, c.definition_path)
          is distinct from (old_c.installer_type, old_c.installer_file_name, old_c.definition_path)
        or coalesce(old_canon #> '{psadtConfig,uninstallCompletionTimeoutMinutes}', '5'::jsonb)
          is distinct from '5'::jsonb
        or old_canon #> '{psadtConfig,uninstallCompletionTimeoutMinutes}'
          is distinct from old_c.test_config #> '{psadtConfig,uninstallCompletionTimeoutMinutes}'
        or c_canon #> '{psadtConfig,uninstallCompletionTimeoutMinutes}' is distinct from '15'::jsonb
        or c.test_config #> '{psadtConfig,uninstallCompletionTimeoutMinutes}' is distinct from '15'::jsonb
        or (c_canon - 'psadtConfigSha256' #- '{toolchain,packagerCommit}' #- '{psadtConfig,uninstallCompletionTimeoutMinutes}')
          is distinct from (old_canon - 'psadtConfigSha256' #- '{toolchain,packagerCommit}' #- '{psadtConfig,uninstallCompletionTimeoutMinutes}')
        or (c.test_config - array['packageProfileCanonicalJson','packageProfileSha256','executionProfileSha256','psadtConfigSha256']
            #- '{psadtConfig,uninstallCompletionTimeoutMinutes}')
          is distinct from (old_c.test_config - array['packageProfileCanonicalJson','packageProfileSha256','executionProfileSha256','psadtConfigSha256']
            #- '{psadtConfig,uninstallCompletionTimeoutMinutes}')
      )) then$new$;
begin
  foreach target in array array[eligible, 'public.adopt_qa_repair_current_candidate(uuid,uuid)'::regprocedure, corrected] loop
    definition := pg_catalog.pg_get_functiondef(target);
    needle := case when target = eligible then
      $eligible$select 1 from public.qa_repair_requests s where lower(s.winget_id) = lower(c.winget_id)
        and s.failure_class = 'security')$eligible$
    else
      $adoption$select 1 from public.qa_repair_requests security where lower(security.winget_id)=lower(c.winget_id) and security.failure_class='security')$adoption$
    end;
    if length(definition) - length(replace(definition, needle, '')) <> length(needle) then
      raise exception 'Security repair anchor changed in %', target;
    end if;
    definition := replace(definition, needle, security_guard);

    if target = corrected then
      if length(definition) - length(replace(definition, contract_guard, '')) <> length(contract_guard)
        or length(definition) - length(replace(definition, lineage_end, '')) <> length(lineage_end) then
        raise exception 'Timeout correction anchors changed in %', target;
      end if;
      definition := replace(definition, contract_guard, expanded_contract);
      definition := replace(definition, lineage_end, expanded_lineage);
    end if;
    execute definition;
  end loop;
end;
$migration$;
