import { afterEach, describe, expect, it, vi } from 'vitest';
import { repairSavedSettings } from '@/lib/auto-update/repair-saved-settings';
import { companionUpdatePackageConfig } from '@/lib/auto-update/update-only-companion';
import { closeSqliteDb, sqliteDb } from '@/lib/db/sqlite';
import { saveAssignmentList } from '@/lib/intune/assignment-settings';
import type { DeploymentConfig, UpdateOnlyCompanionConfig } from '@/types/update-policies';
import { ensureUpdatePolicy } from '../ensure-policy';
import { syncAppSettings } from '../sync-app-settings';

const state = vi.hoisted(() => ({ sqlite: false, client: {} }));
vi.mock('@/lib/db', () => ({ getDatabase: () => sqliteDb, isSqliteMode: () => state.sqlite }));
vi.mock('@/lib/supabase', () => ({ createServerClient: () => state.client, isSupabaseServerConfigured: () => true }));

afterEach(() => {
  closeSqliteDb();
  vi.unstubAllEnvs();
});

const args = { userId: 'owner', tenantId: 'tenant', wingetId: 'Fixture.App', deployedVersion: '2', packagingJobId: 'job' };
const required = [
  { type: 'group' as const, intent: 'required' as const, groupId: 'fixture' },
  { type: 'exclusionGroup' as const, intent: 'required' as const, groupId: 'excluded' },
];
const settings = { assignments: required, categories: [{ id: 'comp', displayName: 'Comp' }], allowAvailableUninstall: true };
const cleared = { assignments: [], categories: [], allowAvailableUninstall: false };

async function setup(mode: string, msix = false) {
  const identity = { user_id: args.userId, tenant_id: args.tenantId, winget_id: args.wingetId };
  const completion = { status: 'deployed' as const, intune_app_id: 'new',
    completed_at: '2026-12-27T12:00:00Z', updated_at: '2026-12-27T12:10:00Z' };
  const job = { ...identity, ...completion, id: 'job', display_name: 'App', version: '2', installer_type: 'exe',
    installer_url: 'https://example.test/app.exe', package_config: {} as Record<string, unknown> };
  if (msix) Object.assign(job, { version: '2.0', installer_type: 'msix', winget_id: 'Custom.App',
    completed_at: '2026-12-26T12:00:00Z' });
  const upload = { id: 'upload', user_id: args.userId, intune_tenant_id: args.tenantId, winget_id: args.wingetId,
    display_name: 'App', version: '2', packaging_job_id: 'job', intune_app_id: 'new' };
  const policy = { ...identity, id: 'policy', updated_at: new Date().toISOString(), deployment_config: {
    updateOnlyCompanion: { intuneDisplayName: 'App (Update Only)', assignments: [{ type: 'allUsers', intent: 'updateOnly' }],
      currentIntuneAppId: 'old', uploadHistoryId: 'prior', deployedVersion: '1' },
  } as DeploymentConfig };
  state.sqlite = mode === 'SQLite';
  if (state.sqlite) {
    vi.stubEnv('DATABASE_PATH', ':memory:');
    await sqliteDb.jobs.create(job);
    await sqliteDb.jobs.update(job.id, completion);
    await sqliteDb.uploadHistory.create(upload);
    await sqliteDb.updatePolicies.upsert({ ...policy, policy_type: 'auto_update', is_enabled: true, original_upload_history_id: null });
    return {
      readPolicy: async () => (await sqliteDb.updatePolicies.getByKey(args.userId, args.tenantId, args.wingetId))!,
      read: async () => (await sqliteDb.updatePolicies.getByKey(args.userId, args.tenantId, args.wingetId))!.deployment_config!,
      saveJob: (package_config: Record<string, unknown>) => sqliteDb.jobs.update(job.id, { package_config }),
    };
  }
  state.client = { from(table: string) {
    let patch: object | undefined;
    let expected: string | undefined;
    const query = {
      select: () => query, is: () => query, not: () => query, order: () => query, limit: () => query,
      eq(field: string, value: string) {
        if (field === 'updated_at') expected = value;
        return query;
      },
      update(data: object) { patch = data; return query; },
      async maybeSingle() {
        if (patch) {
          if (expected !== policy.updated_at) return { error: null, data: null };
          Object.assign(policy, patch);
        }
        return { error: null, data: structuredClone(table === 'upload_history' ? upload : table === 'packaging_jobs' ? job : policy) };
      },
    };
    return query;
  } };
  return {
    readPolicy: async () => structuredClone(policy) as import('@/types/update-policies').AppUpdatePolicy,
    read: async () => structuredClone(policy.deployment_config),
    saveJob: async (config: Record<string, unknown>) => { job.package_config = config; },
  };
}

it('repairs a custom MSIX policy using the saved package identity', async () => {
  const { readPolicy, saveJob } = await setup('hosted', true);
  const policy = await readPolicy();
  policy.winget_id = 'Custom.App';
  policy.original_upload_history_id = 'upload';
  const msix = { uninstallCommand: 'MSIX_UNINSTALL:Vendor.App', installScope: 'machine', installerType: 'msix' };
  Object.assign(policy.deployment_config!, msix, { displayName: 'App', updateOnlyCompanion: undefined });
  await saveJob({ ...msix, assignments: [{ type: 'allUsers', intent: 'updateOnly' }] });
  expect(await repairSavedSettings(state.client as never, policy, 'new')).toBe(true);
  const rule = policy.deployment_config!.requirementRules?.[0];
  expect(rule && 'scriptContent' in rule && Buffer.from(rule.scriptContent, 'base64').toString())
    .toContain('Get-AppxProvisionedPackage');
});

function dispatch(version: string, companion: UpdateOnlyCompanionConfig) {
  return companionUpdatePackageConfig({
    autoUpdateHistoryId: 'history', categories: [{ id: version, displayName: 'Standard' }],
    allowAvailableUninstall: false, allowAvailableUninstallSource: 'explicit_config',
  }, companion, 'standard', { displayName: 'App', installerType: 'exe', version, supersede: true });
}

const complete = (separateUpdateOnlyApp = false) => ensureUpdatePolicy({
  ...args, policyType: null, updateOnlyCompanion: true, intuneAppId: 'new', separateUpdateOnlyApp,
});

describe.each(['hosted', 'SQLite'])('%s policy completion', mode => {
  it.each(['required', 'clear', 'legacy', 'edit during update', 'clear during update', 'redeploy'])(
    'keeps companion settings through two dispatches (%s)', async scenario => {
      const { read, readPolicy, saveJob } = await setup(mode);
      const save = async (edit: typeof settings | typeof cleared) => {
        expect(await syncAppSettings(state.sqlite ? null : state.client as never,
          { ...args, ...edit, intuneAppId: 'old', isCompanion: true })).toBe(true);
      };
      const initial = scenario === 'clear' || scenario === 'edit during update' ? cleared : settings;
      if (scenario !== 'legacy') await save(initial);
      const first = dispatch('2', (await read()).updateOnlyCompanion!);
      if (scenario !== 'legacy') expect(first).toMatchObject(initial);
      await saveJob(first);
      const latest = scenario === 'edit during update' ? settings : cleared;
      if (scenario.endsWith('during update') || scenario === 'redeploy') await save(latest);
      expect(await complete(scenario === 'redeploy')).toEqual({ status: 'saved' });
      const policy = await readPolicy();
      expect(await repairSavedSettings(state.sqlite ? null : state.client as never, policy)).toBe(true);
      const stored = policy.deployment_config!.updateOnlyCompanion!;
      expect(stored).toMatchObject({ currentIntuneAppId: 'new', uploadHistoryId: 'upload', deployedVersion: '2' });
      const next = dispatch('3', stored);
      if (scenario === 'legacy') {
        expect(next.categories).toEqual([{ id: '3', displayName: 'Standard' }]);
        expect(stored.allowAvailableUninstall).toBeUndefined();
        for (const job of [first, next]) {
          expect(job).not.toHaveProperty('allowAvailableUninstall');
          expect(job).not.toHaveProperty('allowAvailableUninstallSource');
        }
      } else {
        expect(next).toMatchObject({ ...(scenario.endsWith('during update') ? latest : initial), allowAvailableUninstallSource: 'explicit_config' });
      }
    });

  it('rebuilds a cleared list from the job and replaces it on redeploy', async () => {
    const { read, saveJob } = await setup(mode);
    const config = { carryOverAssignments: true };
    saveAssignmentList(config, []);
    await saveJob(config);
    const rebuild = () => ensureUpdatePolicy({ ...args, policyType: 'auto_update' });
    expect(await rebuild()).toEqual({ status: 'saved' });
    expect(await read()).toMatchObject({ assignments: [], assignmentsSource: 'settings' });
    await saveJob({ assignments: [...required, { type: 'exclusionGroup', intent: 'required', groupId: '' }] });
    expect(await rebuild()).toEqual({ status: 'saved' });
    expect((await read()).assignments).toEqual(required);
    expect(await read()).not.toHaveProperty('assignmentsSource');
  });
});

it.each(['original', 'unrelated'])('matches the hosted split retry binding to the %s standard job', async standardJobId => {
  const { readPolicy, saveJob } = await setup('hosted');
  const split = { ...args, separateUpdateOnlyApp: true, startOver: true, policyType: null };
  await saveJob({ intuneDisplayName: 'Companion' });
  expect(await ensureUpdatePolicy({ ...split, updateOnlyCompanion: true, intuneAppId: 'child',
    updateOnlyCompanionOf: standardJobId })).toEqual({ status: 'saved' });
  await saveJob({ intuneDisplayName: 'Fresh standard' });
  expect(await ensureUpdatePolicy({ ...split, splitStandardJobId: 'original' })).toEqual({ status: 'saved' });
  const policy = await readPolicy();
  expect(policy).toMatchObject({ policy_type: 'notify', deployment_config: { intuneDisplayName: 'Fresh standard' } });
  expect(policy.deployment_config?.updateOnlyCompanion?.currentIntuneAppId)
    .toBe(standardJobId === 'original' ? 'child' : undefined);
});

describe('start over with Notify', () => {
  const standard = { ...args, policyType: null, startOver: true };
  it.each(['auto_update', 'pin_version'] as const)('replaces an unsplit %s policy in SQLite', async policy_type => {
    const { readPolicy, saveJob } = await setup('SQLite');
    const old = await readPolicy();
    const config = { ...old.deployment_config!, intuneDisplayName: 'Old name', assignments: required };
    delete config.updateOnlyCompanion;
    await sqliteDb.updatePolicies.update(old.id, args.userId, {
      policy_type, pinned_version: policy_type === 'pin_version' ? '1' : null, is_enabled: false, deployment_config: config,
    });
    await saveJob({ startOver: true, intuneDisplayName: 'Fresh name', ...cleared });
    expect(await ensureUpdatePolicy(standard)).toEqual({ status: 'saved' });
    expect(await readPolicy()).toMatchObject({ policy_type: 'notify', pinned_version: null, is_enabled: true,
      original_upload_history_id: 'upload', deployment_config: { intuneDisplayName: 'Fresh name', assignments: [] } });
  });

  it.each(['unsplit', 'standard first', 'companion first'])('handles a previous split with %s', async order => {
    const { readPolicy, saveJob } = await setup('SQLite');
    const separateUpdateOnlyApp = order !== 'unsplit';
    if (order === 'companion first') {
      await sqliteDb.jobs.create({ id: 'child', user_id: args.userId, tenant_id: args.tenantId, winget_id: args.wingetId,
        version: '2', display_name: 'App', installer_type: 'exe', installer_url: 'https://example.test/app.exe',
        package_config: { intuneDisplayName: 'New companion', startOver: true, updateOnlyCompanionOf: 'job' } });
      await sqliteDb.jobs.update('child', { status: 'deployed', intune_app_id: 'new-child' });
      await sqliteDb.uploadHistory.create({ id: 'child-upload', packaging_job_id: 'child', user_id: args.userId,
        intune_tenant_id: args.tenantId, winget_id: args.wingetId, intune_app_id: 'new-child', display_name: 'App', version: '2' });
      expect(await ensureUpdatePolicy({ ...standard, packagingJobId: 'child', separateUpdateOnlyApp, updateOnlyCompanion: true,
        updateOnlyCompanionOf: 'job', intuneAppId: 'new-child' })).toEqual({ status: 'saved' });
    }
    await saveJob({ startOver: true, intuneDisplayName: 'Fresh name' });
    expect(await ensureUpdatePolicy({ ...standard, separateUpdateOnlyApp })).toEqual({ status: 'saved' });
    const saved = await readPolicy();
    if (order === 'companion first') {
      expect(saved.deployment_config?.updateOnlyCompanion).toMatchObject({
        currentIntuneAppId: 'new-child', standardJobId: 'job', uploadHistoryId: 'child-upload',
      });
    } else expect(saved.deployment_config?.updateOnlyCompanion).toBeUndefined();
    expect(saved.policy_type).toBe('notify');
  });

  it('creates no policy for an unsplit app without one', async () => {
    state.sqlite = true;
    vi.stubEnv('DATABASE_PATH', ':memory:');
    expect(await ensureUpdatePolicy(standard)).toEqual({ status: 'skipped', reason: 'no_policy_change' });
    expect(await sqliteDb.updatePolicies.getByKey(args.userId, args.tenantId, args.wingetId)).toBeNull();
  });
});
