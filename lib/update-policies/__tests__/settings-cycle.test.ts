import { describe, expect, it, vi } from 'vitest';
import { companionUpdatePackageConfig } from '@/lib/auto-update/update-only-companion';
import { saveAssignmentList } from '@/lib/intune/assignment-settings';
import type { DeploymentConfig, UpdateOnlyCompanionConfig } from '@/types/update-policies';
import { ensureUpdatePolicy } from '../ensure-policy';
import { syncAppSettings } from '../sync-app-settings';

const state = vi.hoisted(() => ({
  sqlite: false, db: {}, client: {},
}));
vi.mock('@/lib/db', () => ({ getDatabase: () => state.db, isSqliteMode: () => state.sqlite }));
vi.mock('@/lib/supabase', () => ({ createServerClient: () => state.client, isSupabaseServerConfigured: () => true }));
vi.mock('@/lib/db/supabase-adapter', () => ({ get supabaseDb() { return state.db; } }));

const args = { userId: 'owner', tenantId: 'tenant', wingetId: 'Fixture.App', deployedVersion: '2', packagingJobId: 'job' };
const required = [{ type: 'group' as const, intent: 'required' as const, groupId: 'fixture' }];

function setup(mode: string) {
  const job = { display_name: 'App', package_config: {} as Record<string, unknown> };
  const upload = { id: 'upload', packaging_job_id: 'job' };
  const policy = { id: 'policy', updated_at: new Date().toISOString(), deployment_config: {
    updateOnlyCompanion: { intuneDisplayName: 'App (Update Only)', assignments: [{ type: 'allUsers', intent: 'updateOnly' }],
      currentIntuneAppId: 'old', uploadHistoryId: 'prior', deployedVersion: '1' },
  } as DeploymentConfig };
  state.sqlite = mode === 'SQLite';
  state.db = {
    updatePolicies: { getByKey: async () => policy, update: async (_id: string, _user: string, patch: object) => Object.assign(policy, patch) },
    uploadHistory: { getLatest: async () => upload }, jobs: { getById: async () => job },
  };
  state.client = { from(table: string) {
    const query = {
      select: () => query, eq: () => query, order: () => query, limit: () => query,
      update(patch: object) { Object.assign(policy, patch); return query; },
      maybeSingle: async () => ({ data: table === 'upload_history' ? upload : table === 'packaging_jobs' ? job : policy }),
    };
    return query;
  } };
  return { job, policy };
}

describe.each(['hosted', 'SQLite'])('%s policy completion', mode => {
  it.each(['required', 'clear', 'legacy'])('keeps companion settings through two dispatches (%s)', async scenario => {
    const { policy, job } = setup(mode);
    const edit = { assignments: scenario === 'clear' ? [] : required,
      categories: [{ id: 'comp', displayName: 'Comp' }], allowAvailableUninstall: scenario !== 'clear' };
    if (scenario !== 'legacy') {
      expect(await syncAppSettings(state.sqlite ? null : state.client as never,
        { ...args, ...edit, intuneAppId: 'old', isCompanion: true })).toBe(true);
    }
    const dispatch = (version: string, companion: UpdateOnlyCompanionConfig) => companionUpdatePackageConfig({
      autoUpdateHistoryId: 'history', categories: [{ id: version, displayName: 'Standard' }],
      allowAvailableUninstall: false, allowAvailableUninstallSource: 'inherited_graph',
    }, companion, 'standard', { displayName: 'App', installerType: 'exe', version, supersede: true });
    job.package_config = dispatch('2', policy.deployment_config.updateOnlyCompanion!);
    if (scenario !== 'legacy') expect(job.package_config).toMatchObject(edit);
    expect(await ensureUpdatePolicy({ ...args, policyType: null, updateOnlyCompanion: true, intuneAppId: 'new' }))
      .toEqual({ status: 'saved' });
    const next = dispatch('3', policy.deployment_config.updateOnlyCompanion!);
    expect(next).toMatchObject(scenario === 'legacy' ? { categories: [{ id: '3', displayName: 'Standard' }] }
      : { ...edit, allowAvailableUninstallSource: 'explicit_config' });
  });

  it('rebuilds a cleared list from the job and replaces it on redeploy', async () => {
    const { job, policy } = setup(mode);
    const config = { carryOverAssignments: true };
    saveAssignmentList(config, []);
    job.package_config = config;
    const rebuild = () => ensureUpdatePolicy({ ...args, policyType: 'auto_update' });
    expect(await rebuild()).toEqual({ status: 'saved' });
    expect(policy.deployment_config).toMatchObject({ assignments: [], assignmentsSource: 'settings' });
    job.package_config = { assignments: required };
    expect(await rebuild()).toEqual({ status: 'saved' });
    expect(policy.deployment_config.assignments).toEqual(required);
    expect(policy.deployment_config).not.toHaveProperty('assignmentsSource');
  });
});
