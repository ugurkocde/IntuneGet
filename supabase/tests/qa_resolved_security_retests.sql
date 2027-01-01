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
  timeout_key constant text := 'uninstallCompletionTimeoutMinutes';
  contract_name constant text := 'reviewed-uninstall-timeout@2770';
  old_canonical jsonb := jsonb_build_object('profileKind','deployment-config',
    'toolchain',jsonb_build_object('packagerCommit',repeat('c',40)),
    'app','{"wingetId":"Microsoft.PowerToys","version":"0.103.3622","architecture":"x64"}'::jsonb,
    'installer',jsonb_build_object('sourceType','exe','installScope','user','silentArgs','/silent','sha256',repeat('A',64)),
    'psadtConfig','{}'::jsonb,'detectionRules','[]'::jsonb);
  baseline constant jsonb := old_canonical;
  tuple_app text;
  profile_app text;
  canonical jsonb;
  installer_url constant text := 'https://example.test/PowerToys.exe';
  old_profile text := upper(encode(extensions.digest(old_canonical::text,'sha256'),'hex'));
  new_profile text;
  candidate jsonb;
  changed jsonb;
  drift text;
  repair_status text;
  historical_id uuid := gen_random_uuid();
  adopted uuid;
begin
  insert into qa_candidates(id,winget_id,version,architecture,installer_sha256,installer_url,installer_type,installer_file_name,
    test_level,package_profile_sha256,test_config,status,phase,finished_at)
  values (old_id,'Microsoft.PowerToys','0.103.3622','x64',repeat('A',64),installer_url,'exe','PowerToys.exe',
    'psadt-package',old_profile,jsonb_build_object('profileKind','deployment-config',
      'packageProfileCanonicalJson',old_canonical::text,'packageProfileSha256',old_profile,
      'psadtConfig','{}'::jsonb,'detectionRules','[]'::jsonb),'failed','publishing',now());
  insert into qa_repair_requests(id,candidate_id,winget_id,version,architecture,failure_class,status,prior_requeues)
  values (repair_id,old_id,'Microsoft.PowerToys','0.103.3622','x64','app_lifecycle','pending',0);
  insert into qa_package_results(package_profile_sha256,winget_id,tested_version,architecture,installer_sha256,outcome)
  values (old_profile,'Microsoft.PowerToys','0.103.3622','x64',repeat('A',64),'Failed');
  insert into qa_package_blocks(winget_id,version,architecture,installer_sha256,block_code)
  values ('Microsoft.PowerToys','0.103.3622','x64',repeat('A',64),'failed_managed_lifecycle');

  insert into qa_candidates(id,winget_id,version,installer_sha256)
  values (historical_id,'Microsoft.PowerToys','old',repeat('D',64));
  insert into qa_repair_requests(candidate_id,winget_id,version,failure_class,status)
  values (historical_id,'microsoft.powertoys','old','security','resolved');
  insert into qa_installer_security_holds(sha256,released_at) values (repeat('d',64),now());

  -- Exercise ordinary pin adoption, then roll back just this branch.
  begin
    canonical := jsonb_set(old_canonical,'{toolchain,packagerCommit}',to_jsonb(repeat('b',40)));
    new_profile := upper(encode(extensions.digest(canonical::text,'sha256'),'hex'));
    insert into qa_candidates(winget_id,version,architecture,installer_sha256,installer_url,test_level,
      package_profile_sha256,test_config,status,failure_summary,finished_at)
    select c.winget_id,c.version,c.architecture,c.installer_sha256,c.installer_url,c.test_level,
      new_profile,c.test_config || jsonb_build_object('packageProfileCanonicalJson',canonical::text,
        'packageProfileSha256',new_profile),'superseded','Awaiting diagnostic retest grant',now()
    from qa_candidates c where c.id=old_id returning id into adopted;
    if adopt_qa_repair_current_candidate(repair_id,adopted) is distinct from adopted then
      raise exception 'Current profile adoption failed';
    end if;
    raise sqlstate 'P9001';
  exception when sqlstate 'P9001' then null;
  end;

  foreach drift in array array['other app','other tuple app','other profile app','old timeout 10',
      'old timeout mismatch','old timeout 5','wrong timeout','canonical drift','workflow drift','installer drift','none'] loop
    -- Keep all tuple rows and both hashed profiles consistent within each group.
    -- Vary the groups separately to exercise each PowerToys identity check.
    tuple_app := case when drift in ('other app','other tuple app') then 'Example.App' else 'Microsoft.PowerToys' end;
    profile_app := case when drift in ('other app','other profile app') then 'Example.App' else 'Microsoft.PowerToys' end;
    old_canonical := jsonb_set(baseline,'{app,wingetId}',to_jsonb(profile_app));
    if drift like 'other %' or drift like 'old timeout %' then
      old_canonical := jsonb_set(old_canonical,array['psadtConfig',timeout_key],
        case when drift='old timeout 10' then '10'::jsonb else '5'::jsonb end);
    end if;
    old_profile := upper(encode(extensions.digest(old_canonical::text,'sha256'),'hex'));
    update qa_candidates set winget_id=tuple_app, package_profile_sha256=old_profile,
      test_config=test_config || jsonb_build_object('packageProfileCanonicalJson',old_canonical::text,
        'packageProfileSha256',old_profile,'psadtConfig',case when drift='old timeout mismatch'
          then jsonb_build_object(timeout_key,10) else old_canonical->'psadtConfig' end)
      where id=old_id;
    update qa_repair_requests set winget_id=tuple_app where id=repair_id;
    update qa_package_results set winget_id=tuple_app, package_profile_sha256=old_profile where installer_sha256=repeat('A',64);
    update qa_package_blocks set winget_id=tuple_app where installer_sha256=repeat('A',64);

    canonical := jsonb_set(old_canonical,array['psadtConfig',timeout_key],
      case when drift='wrong timeout' then '30'::jsonb else '15'::jsonb end);
    canonical := jsonb_set(canonical,'{toolchain,packagerCommit}',to_jsonb(repeat('b',40)));
    if drift='canonical drift' then
      canonical := jsonb_set(canonical,'{installer,silentArgs}','"/other"');
    end if;
    new_profile := upper(encode(extensions.digest(canonical::text,'sha256'),'hex'));
    candidate := jsonb_build_object('winget_id',tuple_app,'version','0.103.3622',
      'architecture','x64','installer_url',installer_url,'installer_sha256',repeat('A',64),
      'installer_type','exe','installer_file_name','PowerToys.exe','test_level','psadt-package',
      'package_profile_sha256',new_profile,'test_config',jsonb_build_object('profileKind','deployment-config',
        'packageProfileCanonicalJson',canonical::text,'packageProfileSha256',new_profile,
        'psadtConfig',canonical->'psadtConfig','detectionRules','[]'::jsonb));
    changed := case drift
      when 'workflow drift' then jsonb_set(candidate,'{test_config,psadtConfig,removeExistingInstall}','true')
      when 'installer drift' then jsonb_set(candidate,'{installer_type}','"msi"')
      else candidate end;
    if drift='old timeout 5' then
      begin
        adopted := adopt_qa_repair_corrected_candidate(repair_id,candidate,old_profile,new_profile,contract_name);
        if adopted is null or adopted=old_id then raise exception 'Expected adoption from 5 minutes'; end if;
        raise sqlstate 'P9001';
      exception when sqlstate 'P9001' then null;
      end;
    elsif drift='none' then
      begin
        update qa_installer_security_holds set released_at=null where sha256=repeat('d',64);
        perform adopt_qa_repair_corrected_candidate(repair_id,candidate,old_profile,new_profile,contract_name);
        raise exception 'Accepted corrected adoption with active historical hold';
      exception when raise_exception then
        if sqlerrm <> 'Security, exclusion or customer guard rejected adoption' then raise; end if;
      end;
      adopted := adopt_qa_repair_corrected_candidate(repair_id,candidate,old_profile,new_profile,contract_name);
    else
      begin
        perform adopt_qa_repair_corrected_candidate(repair_id,changed,old_profile,new_profile,contract_name);
        raise exception 'Unexpected acceptance of %', drift;
      exception when raise_exception then
        if sqlerrm <> 'Verified unchanged deployment execution profile is required' then raise; end if;
      end;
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

  foreach repair_status in array array['pending','in_progress','blocked',null] loop
    update qa_repair_requests set status=repair_status where candidate_id=historical_id;
    if qa_retest_grant_eligible(adopted) then raise exception 'Accepted % repair', repair_status; end if;
  end loop;
  update qa_repair_requests set status='resolved' where candidate_id=historical_id;
  update qa_installer_security_holds set released_at=null where sha256=repeat('d',64);
  if qa_retest_grant_eligible(adopted) then raise exception 'Accepted active historical hold'; end if;
  update qa_installer_security_holds set released_at=now() where sha256=repeat('d',64);
  if not qa_retest_grant_eligible(adopted) then raise exception 'Rejected released historical hold'; end if;
  update qa_candidates set installer_sha256=null where id=historical_id;
  if qa_retest_grant_eligible(adopted) then raise exception 'Accepted missing hash'; end if;
  update qa_candidates set installer_sha256='unknown' where id=historical_id;
  if qa_retest_grant_eligible(adopted) then raise exception 'Accepted malformed hash'; end if;
  update qa_repair_requests set candidate_id=gen_random_uuid() where candidate_id=historical_id;
  if qa_retest_grant_eligible(adopted) then raise exception 'Accepted missing candidate'; end if;
end;
$test$;
rollback;
