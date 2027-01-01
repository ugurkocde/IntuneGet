alter table public.qa_repair_profile_corrections
  drop constraint qa_repair_profile_corrections_contract_check,
  add constraint qa_repair_profile_corrections_contract_check
    check (contract in ('exe-embedded-msi-target@1779', 'reviewed-install-timeout@2362', 'reviewed-uninstall-timeout@2770'));

CREATE OR REPLACE FUNCTION public.adopt_qa_repair_corrected_candidate(p_repair_id uuid, p_candidate jsonb, p_expected_old_profile text, p_expected_new_profile text, p_contract text)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare r public.qa_repair_requests%rowtype; old_c public.qa_candidates%rowtype; c public.qa_candidates%rowtype;
  old_canon jsonb; c_canon jsonb; old_scope text; c_scope text;
  prior public.qa_repair_profile_corrections%rowtype; prepared jsonb; inserted jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0));
  if p_contract is null
    or p_contract not in ('exe-embedded-msi-target@1779', 'reviewed-install-timeout@2362', 'reviewed-uninstall-timeout@2770')
    or p_expected_old_profile is null or p_expected_old_profile !~ '^[A-F0-9]{64}$'
    or p_expected_new_profile is null or p_expected_new_profile !~ '^[A-F0-9]{64}$'
    or p_expected_old_profile=p_expected_new_profile
    or jsonb_typeof(p_candidate) is distinct from 'object'
    or p_candidate->'test_config'->>'profileKind' is distinct from 'deployment-config'
    or p_candidate->>'package_profile_sha256' is distinct from p_expected_new_profile then
    raise exception 'Correction contract or profile CAS is invalid';
  end if;
  select * into r from public.qa_repair_requests where id=p_repair_id for update;
  select * into prior from public.qa_repair_profile_corrections where repair_id=p_repair_id;
  if found then
    if (prior.old_profile,prior.new_profile,prior.contract,prior.new_candidate_id)
      is distinct from (p_expected_old_profile,p_expected_new_profile,p_contract,r.candidate_id) then
      raise exception 'Correction lineage already belongs to a different tuple';
    end if;
    return prior.new_candidate_id;
  end if;
  -- Restore FOUND for the inherited repair-existence predicate after the audit lookup.
  perform 1 from public.qa_repair_requests where id=r.id;
  if not found or coalesce(r.status,'') not in ('pending','in_progress')
    or r.failure_class is distinct from 'app_lifecycle' or r.prior_requeues is null or r.prior_requeues >= 3 then
    raise exception 'Repair is not eligible for current profile adoption';
  end if;
  select * into old_c from public.qa_candidates where id=r.candidate_id for update;
  if not found or coalesce(old_c.status,'') not in ('failed','error','superseded')
    or (old_c.phase = 'publishing' and not (
      old_c.status = 'failed' and old_c.finished_at is not null
      and exists (
        select 1 from public.qa_package_results settled
        where settled.outcome = 'Failed'
          and settled.winget_id = old_c.winget_id
          and settled.tested_version = old_c.version
          and lower(settled.architecture) = lower(old_c.architecture)
          and settled.package_profile_sha256 = old_c.package_profile_sha256
          and upper(settled.installer_sha256) = upper(old_c.installer_sha256)
      )
    )) or old_c.package_profile_sha256 is distinct from p_expected_old_profile then
    raise exception 'Original candidate is not available for adoption';
  end if;
  prepared := p_candidate || jsonb_build_object('status','superseded',
    'failure_summary','Awaiting diagnostic retest grant','priority',10,'demand_source','operator',
    'finished_at',now(),'updated_at',now());
  select * into c from jsonb_populate_record(null::public.qa_candidates,prepared);
  c.id := gen_random_uuid();
  if not found or c.status is distinct from 'superseded'
    or c.failure_summary is distinct from 'Awaiting diagnostic retest grant'
    or c.finished_at is null or c.test_level is distinct from 'psadt-package'
    or coalesce(c.test_config->>'profileKind','') not in ('catalog-default','deployment-config')
    or c.test_config->>'profileKind' is distinct from old_c.test_config->>'profileKind' then
    raise exception 'Prepared diagnostic candidate is required';
  end if;
  old_scope := old_c.test_config->>'scope';
  c_scope := c.test_config->>'scope';
  if c.test_config->>'profileKind'='deployment-config' then
    old_canon := (old_c.test_config->>'packageProfileCanonicalJson')::jsonb;
    c_canon := (c.test_config->>'packageProfileCanonicalJson')::jsonb;
    old_scope := old_canon->'installer'->>'installScope';
    c_scope := c_canon->'installer'->>'installScope';
    if old_canon->>'profileKind' is distinct from 'deployment-config'
      or c_canon->>'profileKind' is distinct from 'deployment-config'
      or upper(encode(extensions.digest(old_c.test_config->>'packageProfileCanonicalJson','sha256'),'hex')) is distinct from old_c.package_profile_sha256
      or (p_contract = 'exe-embedded-msi-target@1779' and (
        (c_canon #- '{toolchain,packagerCommit}' #- '{installer,silentArgs}')
        is distinct from (old_canon #- '{toolchain,packagerCommit}' #- '{installer,silentArgs}')
      or c_canon->'installer'->>'sourceType' is distinct from 'exe'
      or old_canon->'installer'->>'sourceType' is distinct from 'exe'
      or coalesce(c_canon->'installer'->>'silentArgs','') !~ '^[ -~]+$'
      or coalesce(c_canon->'installer'->>'silentArgs','') !~ '^(/[^[:space:]]+|--?[^[:space:]]+)'
      or c_canon->'installer'->>'silentArgs' is not distinct from old_canon->'installer'->>'silentArgs'
      or btrim(regexp_replace(regexp_replace(regexp_replace(regexp_replace(
        c_canon->'installer'->>'silentArgs',
        '/[ixp]\s+"[^"]+"\s*','','gi'),
        '/[ixp]\s+\{[^}]+\}\s*','','gi'),
        '/[ixp]\s+\S+\.(msi|msp)\s*','','gi'),
        '/[ixp]\s+','','gi')) is distinct from old_canon->'installer'->>'silentArgs'
      or c.test_config->'psadtConfig' is distinct from old_c.test_config->'psadtConfig'
      or c.test_config->'detectionRules' is distinct from old_c.test_config->'detectionRules'))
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
      )) then
      raise exception 'Verified unchanged deployment execution profile is required';
    end if;
  end if;
  if (lower(c.winget_id),c.version,lower(c.architecture),upper(c.installer_sha256),c.installer_url,c_scope)
    is distinct from (lower(old_c.winget_id),old_c.version,lower(old_c.architecture),upper(old_c.installer_sha256),old_c.installer_url,old_scope)
    or (lower(r.winget_id),r.version,lower(r.architecture))
      is distinct from (lower(old_c.winget_id),old_c.version,lower(old_c.architecture))
    or c.installer_sha256 is null or c.installer_sha256 !~ '^[A-Fa-f0-9]{64}$'
    or c.installer_url is null or coalesce(c_scope,'') not in ('machine','user') then
    raise exception 'Exact original installer tuple and scope are required';
  end if;
  if not exists (select 1 from public.qa_pipeline_control control where control.id='global' and not control.paused
    and control.required_packager_commit=control.scheduler_packager_commit
    and control.scheduler_seen_at >= now()-interval '5 minutes'
    and control.required_packager_commit=((c.test_config->>'packageProfileCanonicalJson')::jsonb)->'toolchain'->>'packagerCommit')
    or upper(encode(extensions.digest(c.test_config->>'packageProfileCanonicalJson','sha256'),'hex')) is distinct from c.package_profile_sha256
    or c.package_profile_sha256 is distinct from c.test_config->>'packageProfileSha256'
    or c.package_profile_sha256 is null then
    raise exception 'Current exact package profile is required';
  end if;
  if not (exists (select 1 from public.qa_package_blocks b where lower(b.winget_id)=lower(c.winget_id)
    and b.version=c.version and lower(b.architecture)=lower(c.architecture)
    and upper(b.installer_sha256)=upper(c.installer_sha256) and b.block_code='failed_managed_lifecycle')
    or (coalesce(public.qa_corrected_profile_prerequisite_exception(r.id,old_c.id,old_c.package_profile_sha256,
      c.package_profile_sha256,p_contract,old_c.winget_id,old_c.version,old_c.architecture,old_c.installer_sha256),false)
      and not exists (select 1 from public.qa_package_blocks other where lower(other.winget_id)=lower(c.winget_id)
      and other.version=c.version and lower(other.architecture)=lower(c.architecture)
      and upper(other.installer_sha256)=upper(c.installer_sha256))))
    or exists (select 1 from public.qa_repair_requests attached where attached.candidate_id=c.id)
    or exists (select 1 from public.qa_retest_grants g where g.candidate_id=c.id
      or (g.candidate_id=old_c.id and g.closed_at is null)
      or (g.closed_at is null and g.expires_at>now()))
    or exists (select 1 from public.qa_package_results q where q.package_profile_sha256=c.package_profile_sha256)
    or exists (select 1 from public.qa_candidates active where lower(active.winget_id)=lower(c.winget_id)
      and active.version=c.version and lower(active.architecture)=lower(c.architecture)
      and upper(active.installer_sha256)=upper(c.installer_sha256)
      and (active.status in ('queued','dispatched','running') or (active.status='error' and active.phase='publishing'))) then
    raise exception 'Payload or diagnostic candidate is already owned or active';
  end if;
  if exists (select 1 from public.qa_installer_security_holds hold where lower(hold.sha256)=lower(c.installer_sha256) and hold.released_at is null)
    or exists (select 1 from public.catalog_file_reputation reputation where lower(reputation.sha256)=lower(c.installer_sha256)
      and reputation.status='found' and (reputation.malicious>0 or reputation.suspicious>0))
    or exists (select 1 from public.qa_package_results q where upper(q.installer_sha256)=upper(c.installer_sha256)
      and (q.virustotal_malicious>0 or q.virustotal_suspicious>0))
    or exists (select 1 from public.qa_repair_requests s
      left join public.qa_candidates linked on linked.id = s.candidate_id
      where lower(s.winget_id) = lower(c.winget_id) and s.failure_class = 'security'
        and (s.status is distinct from 'resolved'
          or linked.installer_sha256 is null
          or linked.installer_sha256 !~ '^[A-Fa-f0-9]{64}$'
          or exists (select 1 from public.qa_installer_security_holds h
            where lower(h.sha256) = lower(linked.installer_sha256) and h.released_at is null)))
    or exists (select 1 from public.package_eligibility_blocks exclusion where lower(exclusion.winget_id)=lower(c.winget_id))
    or exists (select 1 from public.curated_excluded_apps exclusion where lower(exclusion.winget_id)=lower(c.winget_id))
    or exists (select 1 from public.packaging_jobs customer where customer.status in ('awaiting_qa','queued','packaging')
      and (customer.qa_candidate_id in (old_c.id,c.id) or (lower(customer.winget_id)=lower(c.winget_id)
        and customer.version=c.version and lower(customer.architecture)=lower(c.architecture)
        and upper(customer.installer_sha256)=upper(c.installer_sha256)))) then
    raise exception 'Security, exclusion or customer guard rejected adoption';
  end if;
  -- All inherited guards run before insertion. The primitive is used only
  -- within this locked transaction, never as a caller's admission shortcut.
  if not exists (select 1 from public.catalog_file_reputation reputation
    where reputation.sha256=lower(c.installer_sha256) and reputation.status='found'
      and reputation.malicious=0 and reputation.suspicious=0
      and reputation.engine_count_version=2 and reputation.total_engines between 1 and 9999
      and reputation.checked_at>now()-interval '7 days' and reputation.checked_at<=now()
      and reputation.analyzed_at<=now() and reputation.retry_after>now()) then
    raise exception 'Fresh covered primary reputation is required';
  end if;
  inserted := public.insert_qa_candidate_if_absent(prepared);
  if inserted->>'outcome' is distinct from 'inserted' then
    raise exception 'Corrected profile already exists or the payload became active';
  end if;
  c.id := (inserted->'candidate'->>'id')::uuid;
  if not public.qa_vt_dependency_coverage(c.id) then
    raise exception 'Dependency coverage changed before corrected profile adoption';
  end if;
  update public.qa_repair_requests set candidate_id=c.id where id=r.id and candidate_id=old_c.id;
  if not found then raise exception 'Repair ownership changed'; end if;
  insert into public.qa_repair_profile_corrections(repair_id,old_candidate_id,new_candidate_id,old_profile,new_profile,contract)
    values(r.id,old_c.id,c.id,p_expected_old_profile,p_expected_new_profile,p_contract);
  return c.id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.adopt_qa_repair_current_candidate(p_repair_id uuid, p_candidate_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare r public.qa_repair_requests%rowtype; old_c public.qa_candidates%rowtype; c public.qa_candidates%rowtype;
  old_canon jsonb; c_canon jsonb; old_scope text; c_scope text;
begin
  perform pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0));
  select * into r from public.qa_repair_requests where id=p_repair_id for update;
  if not found or coalesce(r.status,'') not in ('pending','in_progress')
    or r.failure_class is distinct from 'app_lifecycle' or r.prior_requeues is null or r.prior_requeues >= 3 then
    raise exception 'Repair is not eligible for current profile adoption';
  end if;
  select * into old_c from public.qa_candidates where id=r.candidate_id for update;
  if not found or coalesce(old_c.status,'') not in ('failed','error','superseded')
    or (old_c.phase = 'publishing' and not (
      old_c.status = 'failed' and old_c.finished_at is not null
      and exists (
        select 1 from public.qa_package_results settled
        where settled.outcome = 'Failed'
          and settled.winget_id = old_c.winget_id
          and settled.tested_version = old_c.version
          and lower(settled.architecture) = lower(old_c.architecture)
          and settled.package_profile_sha256 = old_c.package_profile_sha256
          and upper(settled.installer_sha256) = upper(old_c.installer_sha256)
      )
    )) or p_candidate_id=old_c.id then
    raise exception 'Original candidate is not available for adoption';
  end if;
  select * into c from public.qa_candidates where id=p_candidate_id for update;
  if not found or c.status is distinct from 'superseded'
    or c.failure_summary is distinct from 'Awaiting diagnostic retest grant'
    or c.finished_at is null or c.test_level is distinct from 'psadt-package'
    or coalesce(c.test_config->>'profileKind','') not in ('catalog-default','deployment-config')
    or c.test_config->>'profileKind' is distinct from old_c.test_config->>'profileKind' then
    raise exception 'Prepared diagnostic candidate is required';
  end if;
  old_scope := old_c.test_config->>'scope';
  c_scope := c.test_config->>'scope';
  if c.test_config->>'profileKind'='deployment-config' then
    old_canon := (old_c.test_config->>'packageProfileCanonicalJson')::jsonb;
    c_canon := (c.test_config->>'packageProfileCanonicalJson')::jsonb;
    old_scope := old_canon->'installer'->>'installScope';
    c_scope := c_canon->'installer'->>'installScope';
    if old_canon->>'profileKind' is distinct from 'deployment-config'
      or c_canon->>'profileKind' is distinct from 'deployment-config'
      or upper(encode(extensions.digest(old_c.test_config->>'packageProfileCanonicalJson','sha256'),'hex')) is distinct from old_c.package_profile_sha256
      or (c_canon #- '{toolchain,packagerCommit}') is distinct from (old_canon #- '{toolchain,packagerCommit}')
      or c.test_config->'psadtConfig' is distinct from old_c.test_config->'psadtConfig'
      or c.test_config->'detectionRules' is distinct from old_c.test_config->'detectionRules' then
      raise exception 'Verified unchanged deployment execution profile is required';
    end if;
  end if;
  if (lower(c.winget_id),c.version,lower(c.architecture),upper(c.installer_sha256),c.installer_url,c_scope)
    is distinct from (lower(old_c.winget_id),old_c.version,lower(old_c.architecture),upper(old_c.installer_sha256),old_c.installer_url,old_scope)
    or (lower(r.winget_id),r.version,lower(r.architecture))
      is distinct from (lower(old_c.winget_id),old_c.version,lower(old_c.architecture))
    or c.installer_sha256 is null or c.installer_sha256 !~ '^[A-Fa-f0-9]{64}$'
    or c.installer_url is null or coalesce(c_scope,'') not in ('machine','user') then
    raise exception 'Exact original installer tuple and scope are required';
  end if;
  if not exists (select 1 from public.qa_pipeline_control control where control.id='global' and not control.paused
    and control.required_packager_commit=control.scheduler_packager_commit
    and control.scheduler_seen_at >= now()-interval '5 minutes'
    and control.required_packager_commit=((c.test_config->>'packageProfileCanonicalJson')::jsonb)->'toolchain'->>'packagerCommit')
    or upper(encode(extensions.digest(c.test_config->>'packageProfileCanonicalJson','sha256'),'hex')) is distinct from c.package_profile_sha256
    or c.package_profile_sha256 is distinct from c.test_config->>'packageProfileSha256'
    or c.package_profile_sha256 is null then
    raise exception 'Current exact package profile is required';
  end if;
  if not exists (select 1 from public.qa_package_blocks b where lower(b.winget_id)=lower(c.winget_id)
    and b.version=c.version and lower(b.architecture)=lower(c.architecture)
    and upper(b.installer_sha256)=upper(c.installer_sha256) and b.block_code='failed_managed_lifecycle')
    or exists (select 1 from public.qa_repair_requests attached where attached.candidate_id=c.id)
    or exists (select 1 from public.qa_retest_grants g where g.candidate_id=c.id
      or (g.candidate_id=old_c.id and g.closed_at is null)
      or (g.closed_at is null and g.expires_at>now()))
    or exists (select 1 from public.qa_package_results q where q.package_profile_sha256=c.package_profile_sha256)
    or exists (select 1 from public.qa_candidates active where lower(active.winget_id)=lower(c.winget_id)
      and active.version=c.version and lower(active.architecture)=lower(c.architecture)
      and upper(active.installer_sha256)=upper(c.installer_sha256)
      and (active.status in ('queued','dispatched','running') or (active.status='error' and active.phase='publishing'))) then
    raise exception 'Payload or diagnostic candidate is already owned or active';
  end if;
  if exists (select 1 from public.qa_installer_security_holds hold where lower(hold.sha256)=lower(c.installer_sha256) and hold.released_at is null)
    or exists (select 1 from public.catalog_file_reputation reputation where lower(reputation.sha256)=lower(c.installer_sha256)
      and reputation.status='found' and (reputation.malicious>0 or reputation.suspicious>0))
    or exists (select 1 from public.qa_package_results q where upper(q.installer_sha256)=upper(c.installer_sha256)
      and (q.virustotal_malicious>0 or q.virustotal_suspicious>0))
    or exists (select 1 from public.qa_repair_requests s
      left join public.qa_candidates linked on linked.id = s.candidate_id
      where lower(s.winget_id) = lower(c.winget_id) and s.failure_class = 'security'
        and (s.status is distinct from 'resolved'
          or linked.installer_sha256 is null
          or linked.installer_sha256 !~ '^[A-Fa-f0-9]{64}$'
          or exists (select 1 from public.qa_installer_security_holds h
            where lower(h.sha256) = lower(linked.installer_sha256) and h.released_at is null)))
    or exists (select 1 from public.package_eligibility_blocks exclusion where lower(exclusion.winget_id)=lower(c.winget_id))
    or exists (select 1 from public.curated_excluded_apps exclusion where lower(exclusion.winget_id)=lower(c.winget_id))
    or exists (select 1 from public.packaging_jobs customer where customer.status in ('awaiting_qa','queued','packaging')
      and (customer.qa_candidate_id in (old_c.id,c.id) or (lower(customer.winget_id)=lower(c.winget_id)
        and customer.version=c.version and lower(customer.architecture)=lower(c.architecture)
        and upper(customer.installer_sha256)=upper(c.installer_sha256)))) then
    raise exception 'Security, exclusion or customer guard rejected adoption';
  end if;
  update public.qa_repair_requests set candidate_id=c.id where id=r.id and candidate_id=old_c.id;
  if not found then raise exception 'Repair ownership changed'; end if;
  return c.id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.qa_retest_grant_eligible(p_candidate_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select exists (
    select 1 from public.qa_candidates c
    join public.qa_retest_grants g on g.candidate_id = c.id
    join public.qa_repair_requests r on r.id = g.repair_request_id and r.candidate_id = c.id
    where c.id = p_candidate_id and c.test_level = 'psadt-package'
      and g.closed_at is null and now() < g.expires_at
      and g.expires_at <= g.created_at + interval '24 hours'
      and (g.winget_id,g.version,g.architecture,g.installer_sha256,g.package_profile_sha256)
        = (c.winget_id,c.version,c.architecture,c.installer_sha256,c.package_profile_sha256)
      and (exists (select 1 from public.qa_package_blocks b where b.winget_id=c.winget_id
        and b.version=c.version and b.architecture=c.architecture and b.installer_sha256=c.installer_sha256
        and b.block_code='failed_managed_lifecycle')
      or (not exists (select 1 from public.qa_package_blocks other where lower(other.winget_id)=lower(c.winget_id)
      and other.version=c.version and lower(other.architecture)=lower(c.architecture)
      and upper(other.installer_sha256)=upper(c.installer_sha256))
        and exists (select 1 from public.qa_repair_profile_corrections lineage
          join public.qa_candidates o on o.id=lineage.old_candidate_id
          where lineage.repair_id=r.id and lineage.new_candidate_id=c.id
            and lineage.old_profile=o.package_profile_sha256 and lineage.new_profile=c.package_profile_sha256
            and not exists (select 1 from public.packaging_jobs old_job
              where old_job.qa_candidate_id=o.id and old_job.status in ('awaiting_qa','queued','packaging'))
            and (lower(o.winget_id),o.version,lower(o.architecture),upper(o.installer_sha256))
              = (lower(c.winget_id),c.version,lower(c.architecture),upper(c.installer_sha256))
            and coalesce(public.qa_corrected_profile_prerequisite_exception(lineage.repair_id,o.id,
              lineage.old_profile,lineage.new_profile,lineage.contract,o.winget_id,o.version,o.architecture,o.installer_sha256),false)
            and c.test_config->>'profileKind'='deployment-config'
            and c.test_config->>'packageProfileSha256'=c.package_profile_sha256
            and upper(encode(extensions.digest(c.test_config->>'packageProfileCanonicalJson','sha256'),'hex'))=c.package_profile_sha256
            and upper(encode(extensions.digest(o.test_config->>'packageProfileCanonicalJson','sha256'),'hex'))=o.package_profile_sha256
            and c.test_config->'psadtConfig' is not distinct from o.test_config->'psadtConfig'
            and c.test_config->'detectionRules' is not distinct from o.test_config->'detectionRules')))
      and r.failure_class = 'app_lifecycle' and r.prior_requeues < 3 and r.status = 'requeued'
      and not exists (select 1 from public.package_eligibility_blocks e where lower(e.winget_id) = lower(c.winget_id))
      and not exists (select 1 from public.curated_excluded_apps e where lower(e.winget_id) = lower(c.winget_id))
      and not exists (select 1 from public.qa_package_results q where upper(q.installer_sha256) = c.installer_sha256
        and (q.virustotal_malicious > 0 or q.virustotal_suspicious > 0))
      and not exists (select 1 from public.qa_repair_requests s
        left join public.qa_candidates linked on linked.id = s.candidate_id
        where lower(s.winget_id) = lower(c.winget_id) and s.failure_class = 'security'
          and (s.status is distinct from 'resolved'
            or linked.installer_sha256 is null
            or linked.installer_sha256 !~ '^[A-Fa-f0-9]{64}$'
            or exists (select 1 from public.qa_installer_security_holds h
              where lower(h.sha256) = lower(linked.installer_sha256) and h.released_at is null)))
      and not exists (select 1 from public.packaging_jobs j
        where j.status in ('awaiting_qa','queued','packaging') and (
          j.qa_candidate_id = c.id or (lower(j.winget_id) = lower(c.winget_id)
            and j.version = c.version and j.architecture = c.architecture
            and upper(j.installer_sha256) = c.installer_sha256)))
  );
$function$;