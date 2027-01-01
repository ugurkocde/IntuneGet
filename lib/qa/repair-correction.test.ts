import { beforeEach, expect, it, vi } from 'vitest';
import { adoptRepairCorrectedCandidate, parseRepairCorrectionRequest } from './repair-correction';
import { canonicalQaJson, normalizeQaWorkflowPackageInput, qaSha256 } from './package-profile';
import { buildQaCatalogTestConfig } from './test-config';
import { buildQaDeploymentTestConfig, QA_DEPLOYMENT_TEST_PSADT_CONFIG } from './deployment-test-config';
import { enforceInstallerPreflight } from '@/lib/installer-preflight';
import { arePackageDependenciesCovered } from './dependency-reputation';
vi.mock('@/lib/installer-preflight',()=>({enforceInstallerPreflight:vi.fn(async()=>({}))}));
vi.mock('./dependency-reputation',()=>({arePackageDependenciesCovered:vi.fn(async()=>true)}));
vi.mock('@/lib/winget-dependencies',async original=>({...await original<typeof import('@/lib/winget-dependencies')>(),resolveWingetPackageDependencies:vi.fn(async()=>[])}));
const rid='22222222-2222-4222-8222-222222222222',cid='33333333-3333-4333-8333-333333333333';
beforeEach(()=>vi.clearAllMocks());
function fixture(office = false, timeoutApp?: 'Microsoft.PowerToys' | 'Amazon.Music', previous?: number){
  const scope = timeoutApp ? 'user' : 'machine';
  const app=timeoutApp === 'Amazon.Music' ? {winget_id:timeoutApp,name:'Amazon Music',publisher:'Amazon'} :
    timeoutApp ? {winget_id:'Microsoft.PowerToys',name:'PowerToys',publisher:'Microsoft'} : office ? {winget_id:'Microsoft.Office',name:'Microsoft Office',publisher:'Microsoft'} : {winget_id:'Example.App',name:'Example',publisher:'Example'};
  const version=timeoutApp === 'Amazon.Music' ? '1' : timeoutApp ? '0.103.3622' : office ? '16.0.20527.20150' : '1';
  const architecture=office ? 'x86' : 'x64';
  const installer={Architecture:architecture,InstallerType:'exe',InstallerUrl:'https://example.test/setup.exe',InstallerSha256:'A'.repeat(64),Scope:scope,ProductCode:'{AD8A2FA1-06E7-4B0D-927D-6E54B3D31028}'};
  const manifest={PackageIdentifier:app.winget_id,PackageVersion:version,InstallerType:'exe',Scope:scope,InstallerSwitches:{Silent:timeoutApp ? '/silent' : office ? '/configure configuration.xml' : '/Q /C:"msiexec /i ""vcredist.msi"" /quiet /norestart"'},Installers:[installer]};
  const trusted=buildQaCatalogTestConfig({app:{...app,wingetId:app.winget_id,version},manifest,installer});
  const normalized=normalizeQaWorkflowPackageInput({wingetId:app.winget_id,displayName:app.name,publisher:app.publisher,version,architecture,installerSha256:installer.InstallerSha256,installerType:trusted.sourceInstallerType,silentSwitches:trusted.silentArgs,installerSuccessCodes:trusted.successCodes,uninstallCommand:trusted.uninstallCommand,installScope:trusted.scope,nestedInstallerType:trusted.nestedInstallerType,nestedInstallerPath:'',psadtConfig:JSON.stringify(QA_DEPLOYMENT_TEST_PSADT_CONFIG),detectionRules:'[]',packageDependencies:[]});
  const current=buildQaDeploymentTestConfig(normalized,[]),canonical=JSON.parse(current.packageProfileCanonicalJson);
  const oldPsadtConfig = { ...normalized.psadtConfig };
  if (timeoutApp) {
    canonical.toolchain.packagerCommit = '25849ac512c211e616c135149ef1e059db367ebc';
    oldPsadtConfig.uninstallCompletionTimeoutMinutes = previous;
    canonical.psadtConfig.uninstallCompletionTimeoutMinutes = previous;
    canonical.psadtConfigSha256 = qaSha256(canonicalQaJson(canonical.psadtConfig));
  } else if (office) {
    delete oldPsadtConfig.reviewedInstallCompletionTimeoutMinutes;
    delete canonical.psadtConfig.reviewedInstallCompletionTimeoutMinutes;
    canonical.psadtConfigSha256 = qaSha256(canonicalQaJson(canonical.psadtConfig));
  } else {
    canonical.installer.silentArgs='/Q /C:"msiexec "" /quiet /norestart"';
  }
  const json=canonicalQaJson(canonical),hash=qaSha256(json);
  const old={id:'11111111-1111-4111-8111-111111111111',winget_id:app.winget_id,version,architecture,definition_path:null,installer_sha256:installer.InstallerSha256,installer_url:installer.InstallerUrl,installer_type:'exe',installer_file_name:'setup.exe',package_profile_sha256:hash,test_config:{...current,psadtConfig:JSON.parse(JSON.stringify(oldPsadtConfig)),psadtConfigSha256:canonical.psadtConfigSha256,packageProfileCanonicalJson:json,packageProfileSha256:hash,executionProfileSha256:hash}};
  const repair={id:rid,candidate_id:old.id,winget_id:app.winget_id,version,architecture,status:'in_progress',failure_class:'app_lifecycle',prior_requeues:0};
  const rows:Record<string,unknown>={qa_repair_requests:repair,qa_candidates:old,curated_apps:app,qa_recipes:null,qa_repair_profile_corrections:null};
  const from=vi.fn((table:string)=>{const q:Record<string,unknown>={};for(const m of ['select','eq'])q[m]=vi.fn(()=>q);q.maybeSingle=vi.fn(async()=>({data:rows[table],error:null}));return q;});
  const rpc=vi.fn(async()=>({data:cid,error:null}));
  const request={repairId:rid,contract:'exe-embedded-msi-target@1779' as const,expectedOldProfile:hash,expectedNewProfile:current.packageProfileSha256};
  return {rows,old,repair,request,rpc,db:{from,rpc} as never,client:{fetchInstallerManifest:vi.fn(async()=>manifest)}};
}
it('accepts exactly the four operator fields and rejects executable inputs',()=>{
  const f=fixture();expect(parseRepairCorrectionRequest(f.request)).toEqual(f.request);
  for(const key of ['silentArgs','candidate','psadtConfig','force','id'])expect(()=>parseRepairCorrectionRequest({...f.request,[key]:'unexpected'})).toThrow();
  for(const value of [null,[],{}, {...f.request,repairId:'not-a-uuid'}, {...f.request,expectedNewProfile:'a'.repeat(64)}, {...f.request,contract:'other'}])expect(()=>parseRepairCorrectionRequest(value)).toThrow();
});
it.each([undefined, 5])('adopts the reviewed PowerToys uninstall timeout from %s with a new pin', async previous => {
  const f = fixture(false, 'Microsoft.PowerToys', previous);
  const request = parseRepairCorrectionRequest({ ...f.request, contract: 'reviewed-uninstall-timeout@2770' });
  expect(await adoptRepairCorrectedCandidate(f.db, f.client, request)).toEqual({ outcome: 'adopted', candidateId: cid });
  expect(f.rpc).toHaveBeenCalledWith('adopt_qa_repair_corrected_candidate', expect.objectContaining({
    p_contract: request.contract,
    p_candidate: expect.objectContaining({ test_config: expect.objectContaining({
      psadtConfig: expect.objectContaining({ uninstallCompletionTimeoutMinutes: 15 }),
    }) }),
  }));
});

it('rejects Amazon Music even though its adapter also sets a 15 minute uninstall timeout', async () => {
  const f = fixture(false, 'Amazon.Music', 5);
  const request = parseRepairCorrectionRequest({ ...f.request, contract: 'reviewed-uninstall-timeout@2770' });
  expect(await adoptRepairCorrectedCandidate(f.db, f.client, request)).toEqual({
    outcome: 'denied', reason: 'correction_lineage_unproven',
  });
  expect(f.rpc).not.toHaveBeenCalled();
});

it.each([4, 10, 15, 20])('rejects a previous uninstall timeout of %s', async previous => {
  const f = fixture(false, 'Microsoft.PowerToys', previous);
  const request = parseRepairCorrectionRequest({ ...f.request, contract: 'reviewed-uninstall-timeout@2770' });
  expect(await adoptRepairCorrectedCandidate(f.db, f.client, request)).toMatchObject({ reason: 'correction_lineage_unproven' });
  expect(f.rpc).not.toHaveBeenCalled();
});

it('rejects unrelated workflow changes alongside the uninstall timeout', async () => {
  const f = fixture(false, 'Microsoft.PowerToys');
  Object.assign(f.old.test_config, { packageDependencies: [{ installerUrl: 'https://other.test/setup.exe' }] });
  const request = parseRepairCorrectionRequest({ ...f.request, contract: 'reviewed-uninstall-timeout@2770' });
  expect(await adoptRepairCorrectedCandidate(f.db, f.client, request)).toMatchObject({ reason: 'unrelated_execution_change' });
  expect(f.rpc).not.toHaveBeenCalled();
});

it('derives and adopts the reviewed timeout for the exact Office installer', async () => {
  const f = fixture(true);
  const request = parseRepairCorrectionRequest({ ...f.request, contract: 'reviewed-install-timeout@2362' });
  expect(await adoptRepairCorrectedCandidate(f.db, f.client, request)).toEqual({ outcome: 'adopted', candidateId: cid });
  expect(f.rpc).toHaveBeenCalledWith('adopt_qa_repair_corrected_candidate', expect.objectContaining({
    p_contract: request.contract,
    p_candidate: expect.objectContaining({ test_config: expect.objectContaining({
      psadtConfig: expect.objectContaining({ reviewedInstallCompletionTimeoutMinutes: 45 }),
    }) }),
  }));
});

it.each(['installer_type', 'installer_file_name'] as const)('rejects timeout correction with changed %s', async (field) => {
  const f = fixture(true);
  f.old[field] = 'different';
  const request = parseRepairCorrectionRequest({ ...f.request, contract: 'reviewed-install-timeout@2362' });
  expect(await adoptRepairCorrectedCandidate(f.db, f.client, request)).toEqual({ outcome: 'denied', reason: 'unrelated_execution_change' });
  expect(f.rpc).not.toHaveBeenCalled();
});
it('derives the current profile and preflights before the single guarded RPC',async()=>{
  const f=fixture();expect(await adoptRepairCorrectedCandidate(f.db,f.client,f.request)).toEqual({outcome:'adopted',candidateId:cid});
  expect(enforceInstallerPreflight).toHaveBeenCalledOnce();expect(f.rpc).toHaveBeenCalledOnce();
  const [name,args]=f.rpc.mock.calls[0] as unknown as [string,{p_candidate:{test_config:{packageProfileCanonicalJson:string}}}];
  expect(name).toBe('adopt_qa_repair_corrected_candidate');
  expect(JSON.parse(args.p_candidate.test_config.packageProfileCanonicalJson).installer.silentArgs).toBe('/Q /C:"msiexec /i ""vcredist.msi"" /quiet /norestart"');
  expect(vi.mocked(enforceInstallerPreflight).mock.invocationCallOrder[0]).toBeLessThan(f.rpc.mock.invocationCallOrder[0]);
});
it('denies correction for the affected GoToMeeting user-scope MSI', async () => {
  const f = fixture();
  const wingetId = 'GoTo.GoToMeeting';
  const version = '10.19.0.19950';
  const architecture = 'x86';
  const installerSha256 = '4188E7735EABCC313C7F56111BD13E8B524BA0AB872D6042DE69E08657CEC3B9';
  const installerUrl = 'https://example.test/gotomeeting.msi';
  Object.assign(f.old, {
    winget_id: wingetId, version, architecture, installer_sha256: installerSha256,
    installer_url: installerUrl, installer_type: 'msi', installer_file_name: 'gotomeeting.msi',
  });
  Object.assign(f.repair, { winget_id: wingetId, version, architecture });
  f.rows.curated_apps = { winget_id: wingetId, name: 'GoToMeeting', publisher: 'GoTo' };
  f.client.fetchInstallerManifest.mockResolvedValue({
    PackageIdentifier: wingetId,
    PackageVersion: version,
    InstallerType: 'msi',
    Scope: 'user',
    InstallerSwitches: { Silent: '/qn' },
    Installers: [{
      Architecture: architecture,
      InstallerType: 'msi',
      InstallerSha256: installerSha256,
      InstallerUrl: installerUrl,
      Scope: 'user',
      ProductCode: '{FEF33398-AA67-4B29-8594-4F695B8FDF76}',
    }],
  });

  await expect(adoptRepairCorrectedCandidate(f.db, f.client, f.request)).resolves.toEqual({
    outcome: 'denied', reason: 'packaging_contract_invalid',
  });
  expect(enforceInstallerPreflight).not.toHaveBeenCalled();
  expect(f.rpc).not.toHaveBeenCalled();
});
it('refuses stale CAS before fetching the manifest or running preflight',async()=>{
  const f=fixture();f.request.expectedOldProfile='B'.repeat(64);expect(await adoptRepairCorrectedCandidate(f.db,f.client,f.request)).toMatchObject({outcome:'denied'});
  expect(f.client.fetchInstallerManifest).not.toHaveBeenCalled();expect(enforceInstallerPreflight).not.toHaveBeenCalled();expect(f.rpc).not.toHaveBeenCalled();
});
it('does not insert or preflight when clean covered reputation is missing',async()=>{
  const f=fixture();vi.mocked(arePackageDependenciesCovered).mockResolvedValueOnce(false);
  expect(await adoptRepairCorrectedCandidate(f.db,f.client,f.request)).toEqual({outcome:'denied',reason:'security_or_dependency_coverage_missing'});
  expect(f.rpc).not.toHaveBeenCalled();expect(enforceInstallerPreflight).not.toHaveBeenCalled();
});
it('does not insert when payload preflight rejects the manifest/hash/signature contract',async()=>{
  const f=fixture();vi.mocked(enforceInstallerPreflight).mockRejectedValueOnce(new Error('preflight refused'));
  await expect(adoptRepairCorrectedCandidate(f.db,f.client,f.request)).rejects.toThrow('preflight refused');expect(f.rpc).not.toHaveBeenCalled();
});
it('consumes an unchanged committed lineage idempotently without any new operation',async()=>{
  const f=fixture();f.repair.candidate_id=cid;f.repair.status='resolved';
  f.rows.qa_repair_profile_corrections={old_profile:f.request.expectedOldProfile,new_profile:f.request.expectedNewProfile,new_candidate_id:cid,contract:f.request.contract};
  expect(await adoptRepairCorrectedCandidate(f.db,f.client,f.request)).toEqual({outcome:'adopted',candidateId:cid});
  expect(f.client.fetchInstallerManifest).not.toHaveBeenCalled();expect(f.rpc).not.toHaveBeenCalled();expect(enforceInstallerPreflight).not.toHaveBeenCalled();
});
