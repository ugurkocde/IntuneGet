import { beforeEach, expect, it, vi } from 'vitest';
import { adoptRepairCurrentCandidate } from './repair-adoption';
import { WingetDependencyCompatibilityError } from '@/lib/winget-dependencies';

const dependencies = vi.hoisted(() => vi.fn());
vi.mock('@/lib/winget-dependencies', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/winget-dependencies')>(),
  resolveWingetPackageDependencies: dependencies,
}));
const hash = 'A'.repeat(64), repairId = '22222222-2222-4222-8222-222222222222';
function fixture(change: Record<string, unknown> = {}, outcome = 'inserted', scope = 'machine') {
  const old = { id:'old',winget_id:'Example.App',version:'1',architecture:'x64',installer_sha256:hash,installer_url:'https://example.test/setup.exe',test_config:{scope} };
  const repair = { id:repairId,candidate_id:'old',winget_id:'Example.App',version:'1',architecture:'x64',status:'in_progress',failure_class:'app_lifecycle',prior_requeues:2 };
  const app = { winget_id: 'Example.App', name: 'Example', publisher: 'Example', latest_version: '2' };
  const from = vi.fn((table: string) => {
    const rows: Record<string, unknown> = { qa_repair_requests:repair,qa_candidates:old,curated_apps:app,qa_recipes:null };
    const q: Record<string, unknown> = {};
    for(const method of ['select','eq']) q[method]=vi.fn(()=>q);
    q.maybeSingle=vi.fn(async()=>({data:rows[table]??null,error:null}));
    return q;
  });
  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if(name==='insert_qa_candidate_if_absent') return {data:{outcome,candidate:{...args.p_candidate as object,id:'new'}},error:null};
    if(name==='adopt_qa_repair_current_candidate') return {data:'new',error:null};
    throw Error('Unexpected RPC');
  });
  const manifest={PackageIdentifier:'Example.App',PackageVersion:'1',InstallerType:'nullsoft',Installers:[{Architecture:'x64',InstallerSha256:hash,InstallerUrl:old.installer_url,Scope:'machine',InstallerSwitches:{Silent:'/S'},...change}]};
  const client={fetchInstallerManifest:vi.fn(async()=>manifest),fetchVersions:vi.fn(async()=>['2','1'])};
  return {db:{from,rpc} as never,client,rpc,from,old,repair,app};
}
beforeEach(()=>{dependencies.mockReset();dependencies.mockResolvedValue([]);});
it('fetches the old version even when live is newer and prepares no executable queue slot',async()=>{
  const f=fixture();expect(await adoptRepairCurrentCandidate(f.db,f.client,repairId)).toMatchObject({outcome:'adopted',candidateId:'new'});
  expect(f.client.fetchInstallerManifest).toHaveBeenCalledWith('Example.App','1');expect(f.client.fetchVersions).not.toHaveBeenCalled();
  const row=f.rpc.mock.calls[0][1].p_candidate as Record<string,unknown>;
  expect(row).toMatchObject({status:'superseded',test_level:'psadt-package',demand_source:'operator',failure_summary:'Awaiting diagnostic retest grant'});
  expect(row.finished_at).toEqual(expect.any(String));expect(f.rpc.mock.calls[1]).toEqual(['adopt_qa_repair_current_candidate',{p_repair_id:repairId,p_candidate_id:'new'}]);
});
it.each([{InstallerSha256:'B'.repeat(64)},{InstallerUrl:'https://example.test/new.exe'},{Scope:'user'}])('does not insert a changed installer or scope %j',async change=>{
  const f=fixture(change);expect((await adoptRepairCurrentCandidate(f.db,f.client,repairId)).outcome).toBe('denied');expect(f.rpc).not.toHaveBeenCalled();
});
it('denies catalog-default adoption for the affected GoToMeeting user-scope MSI', async () => {
  const f = fixture({}, 'inserted', 'user');
  const wingetId = 'GoTo.GoToMeeting';
  const version = '10.19.0.19950';
  const architecture = 'x86';
  const installerSha256 = '4188E7735EABCC313C7F56111BD13E8B524BA0AB872D6042DE69E08657CEC3B9';
  const installerUrl = 'https://example.test/gotomeeting.msi';
  Object.assign(f.old, { winget_id: wingetId, version, architecture, installer_sha256: installerSha256, installer_url: installerUrl });
  Object.assign(f.repair, { winget_id: wingetId, version, architecture });
  Object.assign(f.app, { winget_id: wingetId, name: 'GoToMeeting', publisher: 'GoTo' });
  f.client.fetchInstallerManifest.mockResolvedValue({
    PackageIdentifier: wingetId,
    PackageVersion: version,
    InstallerType: 'msi',
    Installers: [{
      Architecture: architecture,
      InstallerSha256: installerSha256,
      InstallerUrl: installerUrl,
      Scope: 'user',
      InstallerSwitches: { Silent: '/qn' },
    }],
  });

  await expect(adoptRepairCurrentCandidate(f.db, f.client, repairId)).resolves.toEqual({
    outcome: 'denied', reason: 'packaging_contract_invalid',
  });
  expect(f.rpc).not.toHaveBeenCalled();
});
it('does not fall back to live when the exact version is absent',async()=>{
  const f=fixture();f.client.fetchInstallerManifest.mockResolvedValue(null as never);
  expect(await adoptRepairCurrentCandidate(f.db,f.client,repairId)).toMatchObject({reason:'version_missing'});expect(f.rpc).not.toHaveBeenCalled();expect(f.client.fetchVersions).not.toHaveBeenCalled();
});
it('dependency errors never overwrite the existing failure quarantine',async()=>{
  const f=fixture();dependencies.mockRejectedValue(new WingetDependencyCompatibilityError('No compatible dependency','unreviewed_dependency'));
  expect(await adoptRepairCurrentCandidate(f.db,f.client,repairId)).toMatchObject({reason:'dependency_incompatible'});expect(f.rpc).not.toHaveBeenCalled();
  expect(f.from.mock.calls.map(([table])=>table)).not.toContain('qa_package_blocks');
});
it('denies an active insert conflict',async()=>{
  const f=fixture({},'active_conflict');expect(await adoptRepairCurrentCandidate(f.db,f.client,repairId)).toMatchObject({reason:'active_conflict'});expect(f.rpc).toHaveBeenCalledTimes(1);
});
it.each(['machine','user'])('adopts the exact %s scope when identical bytes offer two scopes',async scope=>{
  const f=fixture({},'inserted',scope);
  f.client.fetchInstallerManifest.mockResolvedValue({PackageIdentifier:'Example.App',PackageVersion:'1',InstallerType:'nullsoft',Installers:['machine','user'].map(s=>({Architecture:'x64',InstallerSha256:hash,InstallerUrl:'https://example.test/setup.exe',Scope:s,InstallerSwitches:{Silent:'/S',Custom:'/InstallationType='+ (s==='machine'?'AllUsers':'JustMe')}}))});
  expect(await adoptRepairCurrentCandidate(f.db,f.client,repairId)).toMatchObject({outcome:'adopted'});
  const config=(f.rpc.mock.calls[0][1].p_candidate as Record<string,unknown>).test_config as Record<string,unknown>;
  expect(config.scope).toBe(scope);expect(config.silentArgs).toContain(scope==='machine'?'AllUsers':'JustMe');
});
it('denies two identical byte matches with the same effective scope',async()=>{
  const f=fixture();const manifest=await f.client.fetchInstallerManifest();manifest.Installers.push({...manifest.Installers[0]});
  f.client.fetchInstallerManifest.mockResolvedValue(manifest);
  expect(await adoptRepairCurrentCandidate(f.db,f.client,repairId)).toMatchObject({reason:'installer_ambiguous'});expect(f.rpc).not.toHaveBeenCalled();
});
