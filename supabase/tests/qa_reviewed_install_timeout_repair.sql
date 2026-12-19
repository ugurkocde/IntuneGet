-- Disposable PostgreSQL fixture. Run after the corrected repair migrations.
begin;
set local search_path = public, pg_catalog;

insert into qa_pipeline_control(id,paused,required_packager_commit,scheduler_packager_commit,scheduler_seen_at)
values ('global',false,repeat('b',40),repeat('b',40),now());
insert into catalog_file_reputation(sha256,status,malicious,suspicious,total_engines,engine_count_version,checked_at,analyzed_at,retry_after)
values (repeat('a',64),'found',0,0,70,2,now(),now(),now()+interval '1 day');

set local role service_role;
do $test$
declare
  repair_id constant uuid := '22222222-2222-4222-8222-222222222222';
  old_id constant uuid := '11111111-1111-4111-8111-111111111111';
  timeout_key constant text := 'reviewedInstallCompletionTimeoutMinutes';
  contract_name constant text := 'reviewed-install-timeout@2362';
  old_canonical jsonb := jsonb_build_object('profileKind','deployment-config',
    'toolchain',jsonb_build_object('packagerCommit',repeat('b',40)),
    'app','{"wingetId":"Microsoft.Office","version":"16.0.20527.20150","architecture":"x86"}'::jsonb,
    'installer',jsonb_build_object('sourceType','exe','installScope','machine','silentArgs','/configure configuration.xml','sha256',repeat('A',64)),
    'psadtConfig','{}'::jsonb,'detectionRules','[]'::jsonb);
  canonical jsonb;
  installer_url constant text := 'https://example.test/office.exe';
  old_profile text := upper(encode(extensions.digest(old_canonical::text,'sha256'),'hex'));
  new_profile text;
  candidate jsonb;
  changed jsonb;
  drift text;
  adopted uuid;
begin
  insert into qa_candidates(id,winget_id,version,architecture,installer_sha256,installer_url,installer_type,installer_file_name,
    test_level,package_profile_sha256,test_config,status,phase,finished_at)
  values (old_id,'Microsoft.Office','16.0.20527.20150','x86',repeat('A',64),installer_url,'exe','office.exe',
    'psadt-package',old_profile,jsonb_build_object('profileKind','deployment-config',
      'packageProfileCanonicalJson',old_canonical::text,'packageProfileSha256',old_profile,
      'psadtConfig','{}'::jsonb,'detectionRules','[]'::jsonb),'failed','publishing',now());
  insert into qa_repair_requests(id,candidate_id,winget_id,version,architecture,failure_class,status,prior_requeues)
  values (repair_id,old_id,'Microsoft.Office','16.0.20527.20150','x86','app_lifecycle','pending',0);
  insert into qa_package_results(package_profile_sha256,winget_id,tested_version,architecture,installer_sha256,outcome)
  values (old_profile,'Microsoft.Office','16.0.20527.20150','x86',repeat('A',64),'Failed');
  insert into qa_package_blocks(winget_id,version,architecture,installer_sha256,block_code)
  values ('Microsoft.Office','16.0.20527.20150','x86',repeat('A',64),'failed_managed_lifecycle');

  foreach drift in array array['wrong timeout','canonical drift','workflow drift','installer drift','none'] loop
    canonical := jsonb_set(old_canonical,array['psadtConfig',timeout_key],
      case when drift='wrong timeout' then '30'::jsonb else '45'::jsonb end);
    if drift='canonical drift' then
      canonical := jsonb_set(canonical,'{toolchain,packagerCommit}',to_jsonb(repeat('c',40)));
      -- Keep the current scheduler pin valid, so the profile diff itself must reject the change.
      update qa_pipeline_control set required_packager_commit=repeat('c',40), scheduler_packager_commit=repeat('c',40);
    end if;
    new_profile := upper(encode(extensions.digest(canonical::text,'sha256'),'hex'));
    candidate := jsonb_build_object('winget_id','Microsoft.Office','version','16.0.20527.20150',
      'architecture','x86','installer_url',installer_url,'installer_sha256',repeat('A',64),
      'installer_type','exe','installer_file_name','office.exe','test_level','psadt-package',
      'package_profile_sha256',new_profile,'test_config',jsonb_build_object('profileKind','deployment-config',
        'packageProfileCanonicalJson',canonical::text,'packageProfileSha256',new_profile,
        'psadtConfig',canonical->'psadtConfig','detectionRules','[]'::jsonb));
    changed := case drift
      when 'workflow drift' then jsonb_set(candidate,'{test_config,psadtConfig,removeExistingInstall}','true')
      when 'installer drift' then jsonb_set(candidate,'{installer_type}','"msi"')
      else candidate end;
    if drift='none' then
      adopted := adopt_qa_repair_corrected_candidate(repair_id,candidate,old_profile,new_profile,contract_name);
    else
      begin
        perform adopt_qa_repair_corrected_candidate(repair_id,changed,old_profile,new_profile,contract_name);
        raise exception 'Unexpected acceptance of %', drift;
      exception when raise_exception then
        if sqlerrm <> 'Verified unchanged deployment execution profile is required' then raise; end if;
      end;
      if drift='canonical drift' then
        update qa_pipeline_control set required_packager_commit=repeat('b',40), scheduler_packager_commit=repeat('b',40);
      end if;
    end if;
  end loop;

  if adopted is null or adopted=old_id
    or (select status from qa_candidates where id=adopted) is distinct from 'superseded'
    or (select candidate_id from qa_repair_requests where id=repair_id) is distinct from adopted
    or (select contract from qa_repair_profile_corrections where new_candidate_id=adopted) is distinct from contract_name
    or exists (select 1 from qa_retest_grants where candidate_id=adopted)
    or adopt_qa_repair_corrected_candidate(repair_id,candidate,old_profile,new_profile,contract_name) is distinct from adopted then
    raise exception 'Expected one inert, idempotent timeout correction with lineage';
  end if;

  perform create_qa_retest_grant(adopted,now()+interval '1 hour','local timeout correction fixture');
  if (select status from qa_candidates where id=adopted) is distinct from 'queued' then
    raise exception 'Expected the separate retest grant to queue the correction';
  end if;
end;
$test$;
rollback;
