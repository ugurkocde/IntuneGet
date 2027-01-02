import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { randomUUID } from 'node:crypto';

const state = vi.hoisted(() => {
  vi.stubEnv('DATABASE_PATH', ':memory:');
  vi.stubEnv('DATABASE_MODE', 'sqlite');
  return { userId: 'fixture-owner', authenticated: true, missing: '', assign: vi.fn(), uninstall: vi.fn(), categories: vi.fn(), graphFails: false, relationships: vi.fn() };
});
vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: async () => state.authenticated
  ? { userId: state.userId, tenantId: 'fixture-tenant', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] } : null }));
vi.mock('@/lib/catalog', () => ({ getCatalogSource: () => ({ getAppForInstaller: async () => null }) }));
vi.mock('@/lib/supabase', () => ({ getServerClientOrNull: () => null }));
vi.mock('@/lib/intune/graph-client', () => ({ getServicePrincipalToken: async () => 'fixture-token' }));
vi.mock('@/lib/intune-api', () => ({
  getApp: async (_token: string, id: string) => id === state.missing ? null : ({ displayName: 'Fixture app', rules: [], '@odata.type': '#microsoft.graph.win32LobApp' }),
  updateWin32AllowAvailableUninstall: state.uninstall,
  convertToGraphAssignments: (assignments: unknown) => assignments,
  assignToGroups: async (...args: unknown[]) => {
    await state.assign(...args);
    if (state.graphFails) throw new Error('Fixture Graph failure');
  },
  syncAppCategories: state.categories, setAppRules: vi.fn(), syncAppRelationships: state.relationships,
}));
vi.mock('@/lib/requirement-rules', () => ({ buildCartItemRequirementRules: () => undefined }));
vi.mock('@/lib/db', async () => {
  const { sqliteDb } = await vi.importActual<typeof import('@/lib/db/sqlite')>('@/lib/db/sqlite');
  return { getDatabase: () => sqliteDb, isSqliteMode: () => true };
});

import { sqliteDb, closeSqliteDb, sqliteDeployedConfig } from '@/lib/db/sqlite';
vi.mock('@/lib/intune-relationships', () => ({ syncAppRelationships: async (...args: unknown[]) => { await state.relationships(...args); return args[3]; }, RelationshipUpdateError: class extends Error {} }));
import { PATCH } from './route';
import { GET } from '../../deployed/config/route';

const assignments = [{ type: 'allUsers', intent: 'available' }];
const original = { assignments: [{ type: 'allUsers', intent: 'required' }], categories: [{ id: 'old-category' }], description: 'Keep this' };
const call = (body: Record<string, unknown> = { wingetId: 'Fixture.App', assignments }, appId = 'fixture-app') => PATCH(
  new NextRequest('http://localhost/api/intune/apps/fixture-app/settings', {
    method: 'PATCH', headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), { params: Promise.resolve({ id: appId }) });
const create = async (overrides: Record<string, unknown> = {}) => {
  const job = await sqliteDb.jobs.create({ id: randomUUID(), user_id: 'fixture-owner', tenant_id: 'fixture-tenant',
    winget_id: 'Fixture.App', version: '1.0', display_name: 'Fixture app', installer_type: 'exe',
    installer_url: 'https://fixture.invalid/app.exe', status: 'deployed', package_config: original, ...overrides });
  await sqliteDb.jobs.update(job.id, { completed_at: '2026-01-01T00:00:00Z', intune_app_id: 'fixture-app', ...overrides });
  return job;
};

afterAll(() => { closeSqliteDb(); vi.unstubAllEnvs(); });

describe('deployed settings persistence with SQLite', () => {
  beforeEach(() => { closeSqliteDb(); vi.clearAllMocks(); state.authenticated = true; state.graphFails = false; });


  it('uses the automatic MSIX job marker without saving it in the configuration', async () => {
    const job = await create({ winget_id: 'Custom.App', installer_type: 'msix', install_scope: 'user',
      uninstall_command: 'MSIX_UNINSTALL:Vendor.App', is_auto_update: true, package_config: {} });
    const assignments = [{ type: 'allUsers', intent: 'updateOnly' }];
    expect((await call({ wingetId: 'Custom.App', assignments })).status).toBe(200);
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual({ assignments, assignmentsSource: 'settings' });
  });

  it('saves both halves separately and leaves other tenants alone', async () => {
    const job = await create();
    await create({ intune_app_id: 'companion', package_config: { updateOnlyCompanion: true } });
    await sqliteDb.uploadHistory.create({ user_id: 'fixture-owner', intune_tenant_id: 'fixture-tenant',
      winget_id: 'Fixture.App', version: '1.0', display_name: 'Fixture app', intune_app_id: 'fixture-app', packaging_job_id: job.id });
    const data = { user_id: 'fixture-owner', winget_id: 'Fixture.App', policy_type: 'auto_update' as const,
      deployment_config: { assignedGroups: [{ groupId: 'legacy' }], updateOnlyCompanion: { currentIntuneAppId: 'companion', assignments } } as never };
    const policy = await sqliteDb.updatePolicies.upsert({ ...data, tenant_id: 'fixture-tenant' });
    const other = await sqliteDb.updatePolicies.upsert({ ...data, tenant_id: 'other' });
    const categories = [{ id: 'cat', displayName: 'Category' }];
    expect((await call({ wingetId: 'Fixture.App', assignments: [], categories })).status).toBe(200);
    expect((await call({ wingetId: 'Fixture.App', assignments: [], categories: [] }, 'companion')).status).toBe(200);
    const config = (await sqliteDb.updatePolicies.getById(policy.id, data.user_id))?.deployment_config;
    expect(config).toMatchObject({ assignments: [], categories, assignmentsSource: 'settings',
      updateOnlyCompanion: { currentIntuneAppId: 'companion', assignments: [], categories: [] } });
    expect(config).not.toHaveProperty('assignedGroups');
    expect(await sqliteDb.updatePolicies.getById(other.id, data.user_id)).toEqual(other);
  });

  it('keeps the saved job on a policy write error and heals on retry', async () => {
    const job = await create();
    const policy = await sqliteDb.updatePolicies.upsert({
      user_id: 'fixture-owner', tenant_id: 'fixture-tenant', winget_id: 'Fixture.App', policy_type: 'notify',
      deployment_config: { pendingStandard: true, updateOnlyCompanion: { currentIntuneAppId: 'fixture-app', assignments: [] } } as never,
    });
    const request = { wingetId: 'Fixture.App', assignments, baselineRelationships: [],
      relationships: [{ relationshipType: 'dependency', targetId: '22222222-2222-4222-8222-222222222222',
        targetDisplayName: 'Dependency', dependencyType: 'autoInstall' }] };
    const write = vi.spyOn(sqliteDb.updatePolicies, 'update').mockRejectedValueOnce(new Error('write failed'));
    try {
      const result = await call(request);
      expect(result.status).toBe(409);
      expect(await result.json()).toMatchObject({ policySyncStale: true });
      expect((await sqliteDb.jobs.getById(job.id))?.package_config).toMatchObject({ assignments });
      expect((await call(request)).status).toBe(200);
      expect(state.relationships).toHaveBeenCalledTimes(1);
      expect((await sqliteDb.updatePolicies.getById(policy.id, 'fixture-owner'))?.deployment_config)
        .toMatchObject({ pendingStandard: true, updateOnlyCompanion: { assignments } });
    } finally { write.mockRestore(); }
  });

  it('persists the edited assignment intent and preserves other configuration', async () => {
    const job = await create({ uninstall_command: 'remove.exe' });
    expect((await call()).status).toBe(200);
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual({ ...original, assignmentsSource: 'settings', assignments });
    expect(state.assign).toHaveBeenCalledWith('fixture-token', 'fixture-app', assignments);
    const reopened = await GET(new NextRequest('http://localhost/api/intune/apps/deployed/config?wingetId=Fixture.App', {
      headers: { Authorization: 'Bearer fixture' },
    }));
    const data = await reopened.json();
    expect(data).toMatchObject({ config: { ...original, assignments }, intuneAppId: 'fixture-app' });
    expect(data.config).not.toHaveProperty('uninstallCommand');
  });

  it('keeps concurrent assignment and category edits after both Graph calls complete', async () => {
    const job = await create();
    const categories = [{ id: 'new-category' }];
    let releaseAssign!: () => void;
    let enteredAssign!: () => void;
    const entered = new Promise<void>(resolve => { enteredAssign = resolve; });
    state.assign.mockImplementationOnce(() => {
      enteredAssign();
      return new Promise<void>(resolve => { releaseAssign = resolve; });
    });
    const first = call();
    await entered;
    expect((await call({ wingetId: 'Fixture.App', categories })).status).toBe(200);
    releaseAssign();
    expect((await first).status).toBe(200);
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual({ ...original, assignmentsSource: 'settings', assignments, categories });
  });

  it('refuses a save if local configuration becomes invalid during Graph work', async () => {
    const job = await create();
    state.assign.mockImplementationOnce(() => { void sqliteDb.jobs.update(job.id, { package_config: [] }); });
    expect((await call()).status).toBe(409);
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual([]);
  });

  it('reads the requested older app and never falls back for an unknown app ID', async () => {
    await create({ intune_app_id: 'older-app', created_at: '2026-01-01T00:00:00Z' });
    await create({ intune_app_id: 'newer-app', created_at: '2026-02-01T00:00:00Z' });
    await call(undefined, 'older-app');
    const get = (id: string) => GET(new NextRequest(`http://localhost/api/intune/apps/deployed/config?wingetId=Fixture.App&intuneAppId=${id}`, {
      headers: { Authorization: 'Bearer fixture' },
    }));
    expect(await (await get('older-app')).json()).toMatchObject({ intuneAppId: 'older-app', config: { ...original, assignments } });
    expect(await (await get('unknown-app')).json()).toEqual({ intuneAppId: null, config: null, deployedAt: null, latestJobId: expect.any(String), trackedAppCount: 0 });
  });

  it('does not save fields that were null and therefore not sent to Graph', async () => {
    const job = await create();
    expect((await call({ wingetId: 'Fixture.App', assignments: null, categories: null })).status).toBe(200);
    expect(state.assign).not.toHaveBeenCalled();
    expect(state.categories).not.toHaveBeenCalled();
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual(original);
  });

  it('keeps a clear when switching from automatic to notify and back', async () => {
    const { POST } = await import('@/app/api/update-policies/route');
    const job = await create({ package_config: { ...original, carryOverAssignments: true } });
    await sqliteDb.uploadHistory.create({ user_id: 'fixture-owner', intune_tenant_id: 'fixture-tenant',
      winget_id: 'Fixture.App', version: '1.0', display_name: 'Fixture app', intune_app_id: 'fixture-app', packaging_job_id: job.id });
    const setPolicy = (policy_type: string) => POST(new NextRequest('http://localhost/api/update-policies', {
      method: 'POST', headers: { Authorization: 'Bearer fixture' },
      body: JSON.stringify({ winget_id: 'Fixture.App', tenant_id: 'fixture-tenant', policy_type }),
    }));
    expect((await setPolicy('auto_update')).status).toBe(200);
    expect((await call({ wingetId: 'Fixture.App', assignments: [] })).status).toBe(200);
    expect((await setPolicy('notify')).status).toBe(200);
    const rebuilt = await setPolicy('auto_update');
    expect(rebuilt.status).toBe(200);
    expect((await rebuilt.json()).policy.deployment_config).toMatchObject({
      assignments: [], assignmentsSource: 'settings', assignmentMigration: { carryOverAssignments: true },
    });
  });

  it('persists categories and explicit empty assignments', async () => {
    const job = await create(); const categories = [{ id: 'new-category' }];
    expect((await call({ wingetId: 'Fixture.App', assignments: [], categories })).status).toBe(200);
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual({ ...original, assignmentsSource: 'settings', assignments: [], categories });
  });

  it('does not persist when Graph rejects the edit', async () => {
    const job = await create(); state.graphFails = true;
    expect((await call()).status).toBe(500);
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual(original);
  });

  it('requires authentication before Graph or database mutation', async () => {
    const job = await create(); state.authenticated = false;
    expect((await call()).status).toBe(401);
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual(original);
    expect(state.assign).not.toHaveBeenCalled();
  });

  it('updates the most recently completed deployment that the config reader selects', async () => {
    const older = await create({ created_at: '2026-01-01T00:00:00Z', completed_at: '2026-03-01T00:00:00Z' });
    const newer = await create({ created_at: '2026-02-01T00:00:00Z', completed_at: '2026-02-01T00:00:00Z' });
    expect((await call()).status).toBe(200);
    expect((await sqliteDb.jobs.getById(older.id))?.package_config).toEqual({ ...original, assignmentsSource: 'settings', assignments });
    expect((await sqliteDb.jobs.getById(newer.id))?.package_config).toEqual(original);
  });

  it('leaves another user, other applications, nondeployed and older archived jobs unchanged', async () => {
    const target = await create({ created_at: '2026-01-01T00:00:00Z' });
    const others = await Promise.all([
      create({ user_id: 'other-owner' }), create({ winget_id: 'Other.App' }),
      create({ status: 'failed' }), create({ completed_at: '2025-12-01', archived_at: '2026-01-02T00:00:00Z' }),
    ]);
    expect((await call()).status).toBe(200);
    expect((await sqliteDb.jobs.getById(target.id))?.package_config).toEqual({ ...original, assignmentsSource: 'settings', assignments });
    for (const job of others) expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual(original);
  });

  it('refuses to persist a selected deployment from another tenant', async () => {
    const job = await create({ tenant_id: 'other-tenant' });
    expect((await call()).status).toBe(409);
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual(original);
    expect(state.assign).not.toHaveBeenCalled();
  });

  it('preserves assignments when only categories change', async () => {
    const job = await create(); const categories = [{ id: 'new-category' }];
    expect((await call({ wingetId: 'Fixture.App', categories })).status).toBe(200);
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual({ ...original, categories });
  });

  it('refuses assignment changes without a package identity', async () => {
    const job = await create();
    expect((await call({ assignments })).status).toBe(409);
    expect(state.assign).not.toHaveBeenCalled();
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual(original);
  });

  it('returns an error if the local write fails after the Graph operation', async () => {
    const job = await create();
    const update = vi.spyOn(sqliteDeployedConfig, 'mergeFields').mockImplementationOnce(() => { throw new Error('Fixture storage failure'); });
    try { expect((await call()).status).toBe(500); }
    finally { update.mockRestore(); }
    expect(state.assign).toHaveBeenCalledOnce();
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual(original);
  });

  it('finds the matching tenant despite a newer deployment in another tenant', async () => {
    const target = await create({ created_at: '2026-01-01T00:00:00Z' });
    const other = await create({ tenant_id: 'other-tenant', created_at: '2026-02-01T00:00:00Z' });
    expect((await call()).status).toBe(200);
    expect((await sqliteDb.jobs.getById(target.id))?.package_config).toEqual({ ...original, assignmentsSource: 'settings', assignments });
    expect((await sqliteDb.jobs.getById(other.id))?.package_config).toEqual(original);
    const reopened = await GET(new NextRequest('http://localhost/api/intune/apps/deployed/config?wingetId=Fixture.App', {
      headers: { Authorization: 'Bearer fixture' },
    }));
    expect(await reopened.json()).toMatchObject({ config: { ...original, assignments } });
  });

  it('finds the deployed app beyond the recent fifty user jobs', async () => {
    const target = await create({ created_at: '2020-01-01T00:00:00Z' });
    for (let index = 0; index < 51; index++) await create({ winget_id: `Other.App${index}` });
    expect((await call()).status).toBe(200);
    expect((await sqliteDb.jobs.getById(target.id))?.package_config).toEqual({ ...original, assignmentsSource: 'settings', assignments });
    const reopened = await GET(new NextRequest('http://localhost/api/intune/apps/deployed/config?wingetId=Fixture.App', {
      headers: { Authorization: 'Bearer fixture' },
    }));
    expect(await reopened.json()).toMatchObject({ config: { ...original, assignments } });
  });

  it('saves the requested Intune app without overwriting the latest deployment of the same package', async () => {
    const older = await create({ intune_app_id: 'older-app', created_at: '2026-01-01T00:00:00Z' });
    const newer = await create({ intune_app_id: 'newer-app', created_at: '2026-02-01T00:00:00Z' });
    expect((await call(undefined, 'older-app')).status).toBe(200);
    expect((await sqliteDb.jobs.getById(older.id))?.package_config).toEqual({ ...original, assignmentsSource: 'settings', assignments });
    expect((await sqliteDb.jobs.getById(newer.id))?.package_config).toEqual(original);
    const reopened = await GET(new NextRequest('http://localhost/api/intune/apps/deployed/config?wingetId=Fixture.App', {
      headers: { Authorization: 'Bearer fixture' },
    }));
    expect(await reopened.json()).toMatchObject({ config: original, intuneAppId: 'newer-app' });
  });

  it('reports missing local app identity without writing another app configuration', async () => {
    const job = await create();
    const response = await call(undefined, 'untracked-app');
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain('No matching local deployment');
    expect(state.assign).not.toHaveBeenCalled();
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual(original);
  });

  it('reports when a guarded update no longer matches the deployed job', async () => {
    const job = await create();
    const update = vi.spyOn(sqliteDeployedConfig, 'mergeFields').mockReturnValueOnce(null);
    try {
      const response = await call();
      expect(response.status).toBe(409);
      expect((await response.json()).error).toContain('Intune settings were updated');
    }
    finally { update.mockRestore(); }
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual(original);
  });

  it('saves assignments when the card is dismissed during the Graph call', async () => {
    const job = await create();
    state.assign.mockImplementationOnce(() => sqliteDb.jobs.deleteById(job.id));
    expect((await call()).status).toBe(200);
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual({ ...original, assignmentsSource: 'settings', assignments });
  });

  for (const change of [{ status: 'cancelled' }, { intune_app_id: 'replacement-app' }]) {
    it(`refuses a local save after the deployment changes ${Object.keys(change)[0]}`, async () => {
      const job = await create();
      state.assign.mockImplementationOnce(() => { void sqliteDb.jobs.update(job.id, change); });
      expect((await call()).status).toBe(409);
      expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual(original);
    });
  }
});


describe('same-app relationship settings', () => {
  beforeEach(() => { closeSqliteDb(); vi.clearAllMocks(); state.authenticated = true; state.graphFails = false; });
  it('updates relationships on the exact existing app and persists them without changing assignments', async () => {
    const appId = '11111111-1111-4111-8111-111111111111';
    const relationships = [{ relationshipType: 'dependency', targetId: '22222222-2222-4222-8222-222222222222', targetDisplayName: 'Fixture dependency', dependencyType: 'autoInstall' }];
    const job = await create({ intune_app_id: appId });
    const response = await call({ wingetId: 'Fixture.App', relationships, baselineRelationships: [] }, appId);
    expect(response.status).toBe(200);
    expect(state.relationships).toHaveBeenCalledWith('fixture-token', appId, [], relationships);
    expect(state.assign).not.toHaveBeenCalled();
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual({ ...original, relationships });
  });
  it('does not write relationships for a source app outside the exact saved deployment', async () => {
    await create();
    expect((await call({ wingetId: 'Fixture.App', relationships: [] }, '33333333-3333-4333-8333-333333333333')).status).toBe(409);
    expect(state.relationships).not.toHaveBeenCalled();
  });
  it('rejects an editor baseline changed by another save before any relationship write', async () => {
    const job = await create({ package_config: { ...original, relationships: [{ relationshipType: 'dependency', targetId: '22222222-2222-4222-8222-222222222222' }] } });
    expect((await call({ wingetId: 'Fixture.App', relationships: [], baselineRelationships: [] })).status).toBe(409);
    expect(state.relationships).not.toHaveBeenCalled();
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toHaveProperty('relationships');
  });
  it('rejects a local snapshot changed while Graph is updating relationships', async () => {
    const job = await create();
    state.relationships.mockImplementationOnce(async () => { await sqliteDb.jobs.update(job.id, { package_config: { ...original, description: 'Concurrent edit' }, updated_at: '2027-01-01T00:00:00Z' }); });
    const response = await call({ wingetId: 'Fixture.App', relationships: [{ targetId: 'dependency' }], baselineRelationships: [] });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ applied: ['relationships'] });
    expect((await sqliteDb.jobs.getById(job.id))?.package_config).toEqual({ ...original, description: 'Concurrent edit' });
  });
});

describe('mixed assignment protection', () => {
  beforeEach(() => { closeSqliteDb(); vi.clearAllMocks(); state.authenticated = true; state.graphFails = false; });
  it.each([
    [{ separateUpdateOnlyApp: true }, 400],
    [{ updateOnlyCompanion: true, updateOnlyCompanionOf: 'standard' }, 400],
    [{ autoUpdateHistoryId: 'history' }, 400],
    [{}, 200],
  ] as const)('checks stored role before writing %j', async (markers, status) => {
    const job = await create({ package_config: { ...original, ...markers } });
    if ('autoUpdateHistoryId' in markers) {
      await create({ intune_app_id: 'other', package_config: { updateOnlyCompanion: true, updateOnlyCompanionOf: job.id } });
      const result = await GET(new NextRequest('https://example.test/config?wingetId=Fixture.App&intuneAppId=fixture-app'));
      expect((await result.json()).config.separateUpdateOnlyApp).toBe(true);
    }
    const updateOnly = { type: 'allDevices', intent: 'updateOnly' };
    if ('separateUpdateOnlyApp' in markers || 'autoUpdateHistoryId' in markers) {
      const before = await sqliteDb.jobs.getById(job.id);
      const response = await call({ wingetId: 'Fixture.App', assignments: [updateOnly], categories: [] });
      expect(response.status).toBe(400);
      expect(state.assign).not.toHaveBeenCalled();
      expect(state.categories).not.toHaveBeenCalled();
      expect(await sqliteDb.jobs.getById(job.id)).toEqual(before);
    }
    const result = await call({ wingetId: 'Fixture.App', assignments: [...assignments, updateOnly] });
    expect(result.status).toBe(status);
    expect(state.assign).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });
});

describe('settings after content replacement', () => {
  beforeEach(() => { closeSqliteDb(); vi.clearAllMocks(); state.authenticated = true; state.graphFails = false; });
  const read = (exact = true) => GET(new NextRequest('https://example.test/config?wingetId=Fixture.App' + (exact ? '&intuneAppId=fixture-app' : '')));
  const content = { updateMode: 'sameApp', version: '2', description: 'Updated' };
  const carried = { autoUpdateHistoryId: 'history', sourceIntuneAppId: 'previous',
    assignmentMigration: { carryOverAssignments: true }, assignments: [] };
  it.each([false, true])('protects legacy copied assignments after content replacement: %s', async replace => {
    await create({ package_config: carried });
    if (replace) await create({ completed_at: '2026-01-03', package_config: content });
    expect((await (await read()).json()).config.assignmentsSource).toBe('carryOver');
    expect((await call({ wingetId: 'Fixture.App', assignments, categories: [], relationships: [], baselineRelationships: [] })).status).toBe(409);
    expect((await call({ assignments: [] })).status).toBe(409);
    expect(state.assign).not.toHaveBeenCalled();
    expect(state.categories).not.toHaveBeenCalled();
    expect(state.relationships).not.toHaveBeenCalled();
    expect((await call({ wingetId: 'Fixture.App', categories: [] })).status).toBe(200);
    expect((await (await read(false)).json()).config.assignmentsSource).toBe('carryOver');
  });

  it('keeps a clear through two content replacements until a new automatic copy', async () => {
    await create({ package_config: { ...carried, assignments } });
    await create({ completed_at: '2026-01-02', package_config: content });
    expect((await call({ wingetId: 'Fixture.App', assignments: [] })).status).toBe(200);
    await create({ completed_at: '2026-01-03', package_config: content });
    const config = (await (await read()).json()).config;
    expect(config.assignments).toEqual([]);
    expect(config.assignmentsSource).not.toBe('carryOver');
    await create({ completed_at: '2026-01-04', package_config: carried });
    expect((await (await read()).json()).config.assignmentsSource).toBe('carryOver');
  });

  it('accepts dismissed history for an exact update', async () => {
    await create();
    const newer = await create({ intune_app_id: 'hidden', completed_at: '2026-02-01' });
    await sqliteDb.jobs.deleteById(newer.id);
    expect((await sqliteDb.jobs.getLatestDeployed('fixture-owner', 'fixture-tenant', 'Fixture.App', 'hidden'))?.id).toBe(newer.id);
  });

  it('keeps a clear saved before a later content replacement', async () => {
    await create({ package_config: { ...carried, assignments } });
    expect((await call({ wingetId: 'Fixture.App', assignments: [] })).status).toBe(200);
    await create({ completed_at: '2026-01-03', package_config: content });
    expect((await call()).status).toBe(200);
  });

  it.each([false, true])('remembers an explicit clear of policy assignments after content replacement: %s', async replace => {
    await create({ package_config: { ...carried, assignments } });
    if (replace) await create({ completed_at: '2026-01-03', package_config: content });
    expect((await call({ wingetId: 'Fixture.App', assignments: [] })).status).toBe(200);
    const config = (await (await read()).json()).config;
    expect(config.assignments).toEqual([]);
    expect(config.assignmentsSource).not.toBe('carryOver');
    expect((await call()).status).toBe(200);
  });

  it('restores the original settings and split role, including subsequent saves and clears', async () => {
    const relationships = [{ targetId: 'dependency' }];
    await create({ package_config: { ...original, relationships, separateUpdateOnlyApp: true, allowAvailableUninstall: true } });
    await create({ intune_app_id: 'other', completed_at: '2026-01-02', package_config: { assignments: [] } });
    await create({ completed_at: '2026-01-03', package_config: content });
    for (const exact of [true, false]) expect((await (await read(exact)).json()).config).toMatchObject({
      ...original, ...content, relationships, separateUpdateOnlyApp: true, allowAvailableUninstall: true,
    });
    expect((await call({ wingetId: 'Fixture.App', assignments: [...assignments, { intent: 'updateOnly' }] })).status).toBe(400);
    expect(state.assign).not.toHaveBeenCalled();
    expect((await call({ wingetId: 'Fixture.App', assignments, relationships: [], baselineRelationships: relationships })).status).toBe(200);
    await create({ completed_at: '2026-01-04', package_config: { ...content, version: '3' } });
    expect((await (await read()).json()).config).toMatchObject({ version: '3', assignments, relationships: [], separateUpdateOnlyApp: true });
  });
  it('keeps the original assignments after dismissing the only source of a content update', async () => {
    const base = await create();
    const latest = await create({ completed_at: '2026-01-02', package_config: content });
    await sqliteDb.jobs.deleteById(base.id);
    for (const exact of [true, false]) {
      const result = await read(exact);
      expect(result.status).toBe(200);
      expect((await result.json()).config).toMatchObject({ ...original, ...content });
    }
    expect((await call()).status).toBe(200);
    expect((await sqliteDb.jobs.getById(latest.id))?.package_config).toEqual({ ...content, assignmentsSource: 'settings', assignments });
  });

  it.each(['original', 'intermediate', 'newest', 'all'])('keeps settings after dismissing %s', async which => {
    const base = await create();
    const first = await create({ completed_at: '2026-01-02', package_config: content });
    expect((await call({ wingetId: 'Fixture.App', assignments, categories: [] })).status).toBe(200);
    const latest = await create({ completed_at: '2026-01-03', package_config: { ...content, version: '3' } });
    if (which === 'all') expect(await sqliteDb.jobs.deleteByUserIdAndStatuses('fixture-owner', ['deployed'])).toBe(3);
    else await sqliteDb.jobs.deleteById(which === 'original' ? base.id : which === 'intermediate' ? first.id : latest.id);
    for (const exact of [true, false]) {
      const result = await read(exact);
      expect(result.status).toBe(200);
      expect((await result.json()).config).toMatchObject({ version: '3', assignments, categories: [] });
    }
    expect((await call({ wingetId: 'Fixture.App', assignments: [], relationships: [], baselineRelationships: [] })).status).toBe(200);
    expect((await sqliteDb.jobs.getById(latest.id))?.package_config).toEqual({ ...content, version: '3', assignments: [], assignmentsSource: 'settings' });
    expect((await sqliteDb.jobs.getById(first.id))?.package_config).toMatchObject({ assignments, categories: [] });
  });

  it('protects the current standard source even when no companion job was inserted', async () => {
    const job = await create({ package_config: { ...original, autoUpdateHistoryId: 'history' } });
    await sqliteDb.uploadHistory.create({ user_id: 'fixture-owner', intune_tenant_id: 'fixture-tenant',
      winget_id: 'Fixture.App', version: '1.0', display_name: 'Fixture app', intune_app_id: 'fixture-app', packaging_job_id: job.id });
    await sqliteDb.updatePolicies.upsert({ user_id: 'fixture-owner', tenant_id: 'fixture-tenant', winget_id: 'Fixture.App',
      policy_type: 'auto_update', deployment_config: { updateOnlyCompanion: { currentIntuneAppId: 'other', assignments } } as never });
    expect((await call({ wingetId: 'Fixture.App', assignments: [{ type: 'allDevices', intent: 'updateOnly' }] })).status).toBe(400);
    expect(state.assign).not.toHaveBeenCalled();
  });

  it.each(['failed', 'packaging'])('protects the standard half while the companion is %s', async status => {
    const base = await create({ package_config: { ...original, autoUpdateHistoryId: 'history' } });
    await create({ status, intune_app_id: 'other', package_config: { updateOnlyCompanion: true, updateOnlyCompanionOf: base.id } });
    expect((await (await read()).json()).config.separateUpdateOnlyApp).toBe(true);
    expect((await call({ wingetId: 'Fixture.App', assignments: [{ type: 'allDevices', intent: 'updateOnly' }] })).status).toBe(400);
    expect(state.assign).not.toHaveBeenCalled();
  });

  it('inherits null fields while preserving explicit clears', async () => {
    await create();
    await create({ completed_at: '2026-01-02', package_config: { ...content, assignments: null, categories: [] } });
    expect((await (await read()).json()).config).toMatchObject({ assignments: original.assignments, categories: [] });
  });

  it('refuses to open or save an orphaned replacement', async () => {
    await create({ package_config: content });
    expect((await (await read()).json()).config).toBeNull();
    expect((await read(false)).ok).toBe(false);
    expect((await call()).status).toBe(409);
    expect(state.assign).not.toHaveBeenCalled();
  });
  it('fills missing automatic update fields from the deployment columns', async () => {
    await create({ version: '4', architecture: 'x86', install_scope: 'user', installer_type: 'msi', package_config: { autoUpdateHistoryId: 'history' } });
    expect((await (await read()).json()).config).toMatchObject({ version: '4', architecture: 'x86', installScope: 'user', installerType: 'msi' });
  });
});

describe('paired settings with SQLite', () => {
  beforeEach(() => { closeSqliteDb(); vi.clearAllMocks(); state.authenticated = true; state.graphFails = false; });
  const pair = { standard: 'fixture-app', companion: 'child' };
  const updates = [{ type: 'allDevices', intent: 'updateOnly' }];
  const open = async (id: string) => (await GET(new NextRequest('https://example.test/config?wingetId=Fixture.App&intuneAppId=' + id))).json();
  const seed = async (extra = {}, owner = {}) => {
    const base = await create({ package_config: { ...original, separateUpdateOnlyApp: true, ...extra } });
    const config = { assignments: updates, updateOnlyCompanion: true, updateOnlyCompanionOf: base.id };
    const child = await create({ intune_app_id: 'child', package_config: config, ...owner });
    return { base, child, config };
  };
  it.each(['standard', 'companion', 'single', 'pending'])('opens the SQLite catalog config: %s', async scenario => {
    if (scenario === 'single') await create();
    else await seed({}, { completed_at: scenario === 'standard' ? '2025-12-31' : '2026-01-02',
      status: scenario === 'pending' ? 'packaging' : 'deployed' });
    const body = await (await GET(new NextRequest('https://example.test/config?wingetId=Fixture.App'))).json();
    if (scenario === 'standard' || scenario === 'companion') {
      expect(body).toMatchObject({ pair, intuneAppId: pair[scenario], pairDifferences: { categories: true },
        config: { assignments: [...original.assignments, ...updates] } });
    } else {
      expect(body.pair).toBeUndefined();
      expect(body.config).toMatchObject(original);
    }
  });

  it.each(['standard', 'companion'] as const)('directs a single %s edit to Deployments', async role => {
    await seed();
    const response = await call({ wingetId: 'Fixture.App', assignments: [...assignments, ...updates] }, pair[role]);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('in Deployments');
    expect(state.assign).not.toHaveBeenCalled();
  });

  it('omits unavailable deployment links from custom app errors', async () => {
    await seed({ sourceType: 'custom' });
    const response = await call({ wingetId: 'Fixture.App', assignments: [...assignments, ...updates] }, pair.standard);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('On this part of the split app, you can only edit standard assignments.');
  });

  const save = async (list: unknown[], claim = pair, extra = {}) => {
    const { PATCH: patchPair } = await import('../paired-settings/route');
    return patchPair(new NextRequest('https://example.test/paired-settings', {
      method: 'PATCH', body: JSON.stringify({ wingetId: 'Fixture.App', pair: claim, baselineAssignments: [...original.assignments, ...updates], assignments: list, categories: [], ...extra }),
    }), { params: Promise.resolve({ id: 'child' }) });
  };

  it('rejects invalid filters before saving either app or applying other settings', async () => {
    await seed();
    const invalid = { type: 'allDevices', intent: 'required', filterType: 'exclude' };
    expect((await call({ wingetId: 'Fixture.App', assignments: [invalid], categories: [] }, pair.standard)).status).toBe(400);
    expect((await save([{ type: 'allUsers', intent: 'available' }, { ...invalid, intent: 'updateOnly' }])).status).toBe(400);
    expect(state.assign).not.toHaveBeenCalled();
    expect(state.categories).not.toHaveBeenCalled();
  });

  it('15 rejects removed single and paired edits before Graph writes', async () => {
    await seed();
    const info = await open('child');
    const { DELETE } = await import('../../deployed/config/route');
    await DELETE(new NextRequest('https://example.test/config?wingetId=Fixture.App&expectedJobId=' + info.latestJobId));
    expect((await call()).status).toBe(409);
    expect((await save([])).status).toBe(409);
    expect(state.assign).not.toHaveBeenCalled();
    expect(state.categories).not.toHaveBeenCalled();
  });

  it.each([undefined, null, {}, [null], [{ intent: 'required' }], [{ type: 'group', intent: 'required' }],
    [{ type: 'allUsers', intent: 'required', filterType: 'invalid' }]].map(baselineAssignments => ({ baselineAssignments })))('requires a valid baseline %j', async ({ baselineAssignments }) => {
    await seed();
    expect((await save([], pair, { baselineAssignments })).status).toBe(400);
    expect(state.assign).not.toHaveBeenCalled();
    expect(state.categories).not.toHaveBeenCalled();
  });

  const excluded = { type: 'exclusionGroup', intent: 'required', groupId: 'excluded' };

  it('retains shared exclusions after removing both targets and reopening', async () => {
    const standard = { type: 'allDevices', intent: 'required' };
    await seed();
    expect((await save([standard, ...updates, excluded])).ok).toBe(true);
    const baselineAssignments = (await open(pair.standard)).config.assignments;
    vi.clearAllMocks();
    expect((await save([excluded], pair, { baselineAssignments })).ok).toBe(true);
    expect(state.assign.mock.calls).toEqual([
      ['fixture-token', pair.standard, [excluded]], ['fixture-token', pair.companion, [excluded]],
    ]);
    expect((await open(pair.companion)).config.assignments).toEqual([excluded]);
  });

  it('keeps an existing targetless exclusion when editing a conflicting companion', async () => {
    await seed({ assignments: [excluded] });
    const baselineAssignments = (await open(pair.standard)).config.assignments;
    const group = { type: 'group', groupId: 'EXCLUDED', intent: 'updateOnly' };
    expect((await save([excluded, group], pair, { baselineAssignments })).ok).toBe(true);
    expect((await open(pair.standard)).config.assignments).toEqual([excluded, group]);
  });

  it('protects a targetless exclusion from a stale dialog before either write', async () => {
    await seed({ assignments: [excluded] });
    const group = { type: 'group', groupId: 'excluded', intent: 'updateOnly' };
    const response = await save([group], pair, { baselineAssignments: updates });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain('Reopen');
    expect(state.assign).not.toHaveBeenCalled();
    expect(state.categories).not.toHaveBeenCalled();
  });

  it('reports a stale dialog before an exclusion that neither app can keep', async () => {
    await seed({ assignments: [{ type: 'allDevices', intent: 'required' }] });
    const response = await save([excluded]);
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain('Reopen');
    expect(state.assign).not.toHaveBeenCalled();
  });

  it('asks to reopen when a targetless exclusion was removed while the dialog was open', async () => {
    await seed({ assignments: [] });
    const group = { type: 'group', groupId: 'excluded', intent: 'updateOnly' };
    expect((await call({ wingetId: 'Fixture.App', assignments: [group] }, pair.companion)).ok).toBe(true);
    vi.clearAllMocks();
    const baselineAssignments = [excluded, group];
    const response = await save(baselineAssignments, pair, { baselineAssignments });
    expect(response.status).toBe(409);
    expect(state.assign).not.toHaveBeenCalled();
  });

  it.each(['standard', 'companion', 'both'])('rejects stale restoration after removing the only exclusion from %s', async placement => {
    const { child, config } = await seed({ assignments: placement === 'companion' ? [] : [excluded] });
    await sqliteDb.jobs.update(child.id, { package_config: { ...config, assignments: placement === 'standard' ? [] : [excluded] } });
    const baselineAssignments = (await open(pair.standard)).config.assignments;
    expect(baselineAssignments).toEqual([excluded]);
    expect((await save([], pair, { baselineAssignments })).ok).toBe(true);
    expect((await open(pair.companion)).config.assignments).toEqual([]);
    vi.clearAllMocks();

    const response = await save([...updates, excluded], pair, { baselineAssignments });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain('Reopen');
    expect(state.assign).not.toHaveBeenCalled();
    expect(state.categories).not.toHaveBeenCalled();
    expect((await open(pair.standard)).config.assignments).toEqual([]);
  });

  it.each(['standard', 'companion'])('rejects restoring a removed exclusion when %s already targeted the group', async role => {
    const other = { ...excluded, groupId: 'other' };
    const group = { type: 'group', groupId: excluded.groupId, intent: role === 'standard' ? 'required' : 'updateOnly' };
    const targeted = [group, other];
    const targetless = [excluded, other];
    const { child, config } = await seed({ assignments: role === 'standard' ? targeted : targetless });
    await sqliteDb.jobs.update(child.id, { package_config: { ...config, assignments: role === 'standard' ? targetless : targeted } });
    const baselineAssignments = (await open(pair.standard)).config.assignments;
    expect((await save([group], pair, { baselineAssignments })).ok).toBe(true);
    expect((await open(pair.companion)).config.assignments).toEqual([group]);
    vi.clearAllMocks();

    const devices = { type: 'allDevices', intent: role === 'standard' ? 'updateOnly' : 'required' };
    const response = await save([group, excluded, devices], pair, { baselineAssignments });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain('Reopen');
    expect(state.assign).not.toHaveBeenCalled();
    expect(state.categories).not.toHaveBeenCalled();
    expect((await open(pair.standard)).config.assignments).toEqual([group]);
  });

  it('retries a partial removal with an unchanged targetless side', async () => {
    await seed({ assignments: [excluded] });
    const baselineAssignments = (await open(pair.standard)).config.assignments;
    const replacement = [{ type: 'allUsers', intent: 'updateOnly' }];
    state.assign.mockRejectedValueOnce(new Error('Graph error'));
    const partial = await save(replacement, pair, { baselineAssignments });
    expect(await partial.json()).toMatchObject({ standard: { success: false }, companion: { success: true } });
    expect((await save(replacement, pair, { baselineAssignments })).ok).toBe(true);
  });

  it.each(['none', 'before', 'after'])('retries an exclusion swap safely (concurrent addition: %s)', async addition => {
    const included = { type: 'group', groupId: excluded.groupId, intent: 'required' };
    const users = { type: 'allUsers', intent: 'updateOnly' };
    const { child, config } = await seed({ assignments: [included] });
    await sqliteDb.jobs.update(child.id, { package_config: { ...config, assignments: [users, excluded] } });
    const baselineAssignments = (await open(pair.standard)).config.assignments;
    const devices = { type: 'allDevices', intent: 'required' };
    const updateGroup = { ...included, intent: 'updateOnly' };
    const swap = () => save([devices, excluded, updateGroup], pair, { baselineAssignments });

    if (addition !== 'before') {
      state.assign.mockRejectedValueOnce(new Error('Graph error'));
      const partial = await swap();
      expect(partial.status).toBe(409);
      expect(await partial.json()).toMatchObject({ standard: { success: false }, companion: { success: true } });
      expect((await open(pair.standard)).config.assignments).toEqual([included, updateGroup]);
    }

    if (addition !== 'none') {
      const other = { ...excluded, groupId: 'other' };
      expect((await call({ wingetId: 'Fixture.App', assignments: [included, other] }, pair.standard)).ok).toBe(true);
      vi.clearAllMocks();
      expect((await swap()).status).toBe(409);
      expect(state.assign).not.toHaveBeenCalled();
      expect((await open(pair.standard)).config.assignments).toContainEqual(other);
      return;
    }

    vi.clearAllMocks();
    expect((await swap()).status).toBe(200);
    expect(state.assign.mock.calls).toEqual([
      ['fixture-token', pair.standard, [devices, excluded]],
      ['fixture-token', pair.companion, [updateGroup]],
    ]);
    expect((await open(pair.standard)).config.assignments).toEqual([devices, excluded, updateGroup]);
  });

  it('rejects a new exclusion if neither app can keep it', async () => {
    await seed();
    const group = { type: 'group', groupId: 'EXCLUDED', intent: 'updateOnly' };
    expect((await save([excluded, group])).status).toBe(400);
    expect(state.assign).not.toHaveBeenCalled();
  });

  it('offers repair after a partial save and clears the difference on unchanged resave', async () => {
    await seed();
    state.assign.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Graph error'));
    expect((await save([...original.assignments, ...updates, excluded])).status).toBe(409);
    const reopened = await open(pair.companion);
    expect(reopened.pairDifferences.exclusions).toBe(true);
    const baselineAssignments = reopened.config.assignments;
    vi.clearAllMocks();
    expect((await save(baselineAssignments, pair, { baselineAssignments })).ok).toBe(true);
    expect(state.assign.mock.calls).toEqual([['fixture-token', pair.companion, [...updates, excluded]]]);
    expect((await open(pair.standard)).pairDifferences.exclusions).toBe(false);
  });

  it('merges differently cased exclusions once without a repair notice', async () => {
    await seed({ assignments: [...original.assignments, excluded] });
    expect((await call({ wingetId: 'Fixture.App', assignments: [...updates, { ...excluded, groupId: 'EXCLUDED' }] }, pair.companion)).ok).toBe(true);
    const reopened = await open(pair.standard);
    expect(reopened.config.assignments).toEqual([...original.assignments, excluded, ...updates]);
    expect(reopened.pairDifferences.exclusions).toBe(false);
  });

  it.each([true, false])('keeps the included group on paired save (standard includes it: %s)', async standardIncludes => {
    await seed();
    const group = { type: 'group', groupId: 'EXCLUDED' };
    const standard = standardIncludes ? [{ ...group, intent: 'required' }] : [{ type: 'allDevices', intent: 'required' }, excluded];
    const companion = standardIncludes ? [...updates, excluded] : [{ ...group, intent: 'updateOnly' }];
    expect((await save([...standard, ...companion])).status).toBe(200);
    expect(state.assign.mock.calls).toEqual([
      ['fixture-token', pair.standard, standard], ['fixture-token', pair.companion, companion],
    ]);
    expect((await open(pair.standard)).pairDifferences.exclusions).toBe(false);
  });

  it.each([true, false])('guards an ambiguous exclusion retry (competing removal: %s)', async competing => {
    await seed({ assignments: [...original.assignments, excluded] });
    const baselineAssignments = (await open(pair.standard)).config.assignments;
    if (competing) expect((await save(baselineAssignments, pair, { baselineAssignments })).ok).toBe(true);
    const replacement = [...original.assignments, ...updates, { ...excluded, groupId: 'replacement' }];
    state.assign.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Graph error'));
    const partial = await save(replacement, pair, { baselineAssignments });
    expect(await partial.json()).toMatchObject({ standard: { success: true }, companion: { success: false } });
    if (competing) expect((await call({ wingetId: 'Fixture.App', assignments: updates }, pair.companion)).ok).toBe(true);
    vi.clearAllMocks();
    expect((await save(replacement, pair, { baselineAssignments })).status).toBe(409);
    expect(state.assign).not.toHaveBeenCalled();
  });

  it('accepts an exclusion on a companion edited alone', async () => {
    await seed();
    const list = [...updates, excluded];
    expect((await call({ wingetId: 'Fixture.App', assignments: list }, pair.companion)).status).toBe(200);
    expect(state.assign.mock.calls).toEqual([['fixture-token', pair.companion, list]]);
  });

  it('adds and removes a shared exclusion on both apps and reopens it once', async () => {
    await seed();
    const list = [...original.assignments, ...updates];
    expect((await save([...list, excluded])).status).toBe(200);
    expect(state.assign.mock.calls).toEqual([
      ['fixture-token', pair.standard, [...original.assignments, excluded]],
      ['fixture-token', pair.companion, [...updates, excluded]],
    ]);
    const baselineAssignments = (await open(pair.companion)).config.assignments;
    expect(baselineAssignments.filter((a: typeof excluded) => a.type === 'exclusionGroup')).toEqual([excluded]);
    vi.clearAllMocks();
    expect((await save(list, pair, { baselineAssignments })).status).toBe(200);
    expect(state.assign.mock.calls).toEqual([
      ['fixture-token', pair.standard, original.assignments], ['fixture-token', pair.companion, updates],
    ]);
  });

  it('repairs a legacy exclusion and retries a partially replaced exclusion', async () => {
    const list = [...original.assignments, ...updates];
    await seed({ assignments: [...original.assignments, excluded] });
    const baselineAssignments = [...list, excluded];
    expect((await save(baselineAssignments, pair, { baselineAssignments })).ok).toBe(true);
    expect(state.assign.mock.calls).toEqual([['fixture-token', pair.companion, [...updates, excluded]]]);
    const replacement = [...list, { ...excluded, groupId: 'replacement' }];
    state.assign.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Graph error'));
    expect((await save(replacement, pair, { baselineAssignments })).status).toBe(409);
    expect((await save(replacement, pair, { baselineAssignments })).ok).toBe(true);
  });

  it('rejects a second editor restoring a removed assignment before either Graph write', async () => {
    await seed();
    const first = await open(pair.standard);
    const second = await open(pair.companion);
    expect((await save(updates, pair, { baselineAssignments: first.config.assignments })).ok).toBe(true);
    vi.clearAllMocks();
    const stale = await save(second.config.assignments, pair, { baselineAssignments: second.config.assignments, allowAvailableUninstall: true, retryAssignments: ['standard'] });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error).toContain('Reopen');
    expect(state.assign).not.toHaveBeenCalled();
    expect(state.categories).not.toHaveBeenCalled();
    expect(state.uninstall).not.toHaveBeenCalled();
  });

  it('prevents another admin in the same tenant from reusing a pair and baseline from the owner', async () => {
    await seed();
    const owner = await open(pair.standard);
    state.userId = 'second-admin';
    try {
      expect((await open(pair.companion)).config).toBeNull();
      expect((await save([], owner.pair, { baselineAssignments: owner.config.assignments })).status).toBe(409);
      expect(state.assign).not.toHaveBeenCalled();
      expect(state.categories).not.toHaveBeenCalled();
    } finally {
      state.userId = 'fixture-owner';
    }
  });

  it('ignores assignment and property order but checks filters and advanced settings', async () => {
    const group = { type: 'group', intent: 'required', groupId: 'one', filterId: 'f', filterType: 'include', notifications: 'hideAll' };
    await seed({ assignments: [...assignments, group] });
    for (const change of [{ groupId: 'two' }, { filterType: 'exclude' }, { notifications: 'showAll' }]) {
      expect((await save([], pair, { baselineAssignments: [...assignments, { ...group, ...change }, ...updates] })).status).toBe(409);
    }
    expect(state.assign).not.toHaveBeenCalled();
    expect((await save([], pair, { baselineAssignments: [group, ...updates, { intent: 'available', type: 'allUsers' }] })).ok).toBe(true);
  });

  it('reports different shared settings from either app', async () => {
    await seed({ allowAvailableUninstall: true });
    for (const id of Object.values(pair)) expect((await open(id)).pairDifferences).toEqual({ categories: true, uninstall: true, exclusions: false });
  });

  it.each([1, 3])('keeps the original pair after %i linked companion content updates', async count => {
    const { base } = await seed();
    for (let i = 0; i < count; i++) {
      await create({ intune_app_id: pair.companion, completed_at: '2026-02-0' + (i + 1),
        package_config: { updateMode: 'sameApp', targetIntuneAppId: pair.companion,
          updateOnlyCompanion: true, updateOnlyCompanionOf: base.id } });
    }
    for (const id of Object.values(pair)) expect(await open(id)).toMatchObject({
      pair, config: { assignments: [...original.assignments, ...updates] },
    });
    expect((await save(assignments)).status).toBe(200);
    expect(state.assign.mock.calls).toEqual([['fixture-token', pair.standard, assignments], ['fixture-token', pair.companion, []]]);
  });

  it.each(['standard', 'companion'] as const)('only assigns the edited %s list', async role => {
    await seed();
    const standard = role === 'standard';
    const list = standard ? [...assignments, ...updates] : original.assignments;
    expect((await save(list, pair, { categories: undefined })).status).toBe(200);
    expect(state.assign.mock.calls).toEqual([['fixture-token', pair[role], standard ? assignments : []]]);
  });

  it('retries a stale companion policy without assigning the standard app', async () => {
    await seed();
    const policy = await sqliteDb.updatePolicies.upsert({
      user_id: 'fixture-owner', tenant_id: 'fixture-tenant', winget_id: 'Fixture.App', policy_type: 'notify',
      deployment_config: { assignments: original.assignments, updateOnlyCompanion: { currentIntuneAppId: pair.companion, assignments: updates } } as never,
    });
    const edit = () => save(original.assignments, pair, { categories: undefined });
    const write = vi.spyOn(sqliteDb.updatePolicies, 'update').mockRejectedValueOnce(new Error('write failed'));
    try {
      expect(await (await edit()).json()).toMatchObject({ companion: { policySyncStale: true } });
      expect((await edit()).status).toBe(200);
      expect((await sqliteDb.updatePolicies.getById(policy.id, 'fixture-owner'))?.deployment_config)
        .toMatchObject({ assignments: original.assignments, updateOnlyCompanion: { assignments: [] } });
      expect(state.assign.mock.calls.map(call => call[1])).toEqual([pair.companion, pair.companion]);
    } finally { write.mockRestore(); }
  });

  it.each(['standard', 'companion'] as const)('identifies a missing %s app and the saved side', async role => {
    await seed();
    state.missing = pair[role];
    try {
      const result = await save(assignments);
      expect(result.status).toBe(409);
      const { error } = await result.json();
      expect(error).toContain(role === 'standard' ? 'Standard app: missing in Intune' : 'Update Only app: missing in Intune');
      expect(error).toContain(role === 'standard' ? 'Update Only app: saved.' : 'Standard app: saved.');
      expect(error).toContain('Retrying will not restore the missing app');
    } finally { state.missing = ''; }
  });

  it('opens both ways across archived originals and later content updates', async () => {
    await seed();
    await sqliteDb.jobs.deleteByUserIdAndStatuses('fixture-owner', ['deployed']);
    for (const id of Object.values(pair)) await create({ intune_app_id: id, completed_at: '2026-02-01', package_config: { updateMode: 'sameApp' } });
    for (const id of Object.values(pair)) expect(await open(id)).toMatchObject({
      intuneAppId: id, pair, config: { assignments: [...original.assignments, ...updates] },
    });
  });
  it.each(['user_id', 'tenant_id', 'winget_id'])('rejects a link outside %s', async field => {
    await seed({}, { [field]: 'other' });
    expect((await open(pair.standard)).pair).toBeUndefined();
    expect((await save([])).status).toBe(409);
    expect(state.assign).not.toHaveBeenCalled();
  });
  it.each(['ambiguous', 'missing', 'copied'])('falls back to the clicked app when %s', async reason => {
    const { config } = await seed(reason === 'missing' ? { assignments: undefined } : reason === 'copied'
      ? { assignments: [], assignmentsSource: 'carryOver', autoUpdateHistoryId: 'auto', sourceIntuneAppId: 'old', carryOverAssignments: true } : {});
    if (reason === 'ambiguous') await create({ intune_app_id: 'third', package_config: config });
    for (const id of Object.values(pair)) expect((await open(id)).pair).toBeUndefined();
    expect((await open('child')).config.assignments).toEqual(updates);
    expect((await save([])).status).toBe(409);
    expect(state.assign).not.toHaveBeenCalled();
  });
  it('applies shared settings to both apps without replacing either assignment list', async () => {
    const { base, child } = await seed({ autoUpdateHistoryId: 'auto', separateUpdateOnlyApp: undefined });
    expect((await open(pair.standard)).pair).toEqual(pair);
    const result = await save([], pair, { assignments: undefined, allowAvailableUninstall: true });
    expect(result.ok).toBe(true);
    expect(state.uninstall.mock.calls).toEqual([['fixture-token', pair.standard, true], ['fixture-token', pair.companion, true]]);
    expect(state.assign).not.toHaveBeenCalled();
    for (const id of [base.id, child.id]) {
      expect((await sqliteDb.jobs.getById(id))?.package_config).toMatchObject({ allowAvailableUninstall: true, categories: [] });
    }
  });

  it('rewrites only the reverted side after Graph succeeds but storage fails', async () => {
    await seed();
    const write = vi.spyOn(sqliteDeployedConfig, 'mergeFields').mockReturnValueOnce(null);
    try {
      const partial = await save(updates, pair, { categories: undefined });
      expect(await partial.json()).toMatchObject({ standard: { success: false }, companion: { unchanged: true } });
    } finally { write.mockRestore(); }
    expect(state.assign.mock.calls).toEqual([['fixture-token', pair.standard, []]]);
    state.assign.mockClear();
    const retry = await save([...original.assignments, ...updates], pair, { categories: undefined, retryAssignments: ['standard'] });
    expect(retry.ok).toBe(true);
    expect(state.assign.mock.calls).toEqual([['fixture-token', pair.standard, original.assignments]]);
  });

  it('rejects a forged partner before writing either app', async () => {
    await seed();
    expect((await save([], { ...pair, standard: 'other' })).status).toBe(409);
    expect((await call({ wingetId: 'Fixture.App', pair, assignments: [] })).status).toBe(400);
    expect(state.assign).not.toHaveBeenCalled();
  });
  it('retries after the selected app saved its own relationships but the other app failed', async () => {
    await seed();
    const changes = { relationships: [{ targetId: 'dependency', relationshipType: 'dependency' }], baselineRelationships: [] };
    state.assign.mockRejectedValueOnce(new Error('Graph error'));
    const partial = await save(updates, pair, changes);
    expect(await partial.json()).toMatchObject({ standard: { success: false }, companion: { success: true } });
    expect((await save(updates, pair, changes)).ok).toBe(true);
    expect(state.relationships).toHaveBeenCalledOnce();
    expect(state.relationships.mock.calls[0][1]).toBe('child');
  });

  it('syncs only the saved app policy until a paired retry succeeds', async () => {
    const { base } = await seed();
    await sqliteDb.uploadHistory.create({ user_id: 'fixture-owner', intune_tenant_id: 'fixture-tenant',
      winget_id: 'Fixture.App', version: '1.0', display_name: 'Fixture app', intune_app_id: pair.standard, packaging_job_id: base.id });
    const companion = { currentIntuneAppId: pair.companion, assignments: updates, categories: original.categories, allowAvailableUninstall: false };
    const policy = await sqliteDb.updatePolicies.upsert({
      user_id: 'fixture-owner', tenant_id: 'fixture-tenant', winget_id: 'Fixture.App', policy_type: 'auto_update',
      deployment_config: { ...original, updateOnlyCompanion: companion } as never,
    });
    const config = async () => (await sqliteDb.updatePolicies.getById(policy.id, 'fixture-owner'))?.deployment_config;
    const edit = () => save(assignments, pair, { allowAvailableUninstall: true });
    state.uninstall.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Graph error'));
    expect((await edit()).status).toBe(409);
    const standard = { assignments, categories: [], allowAvailableUninstall: true };
    expect(await config()).toMatchObject({ ...standard, updateOnlyCompanion: companion });
    expect((await edit()).ok).toBe(true);
    expect(await config()).toMatchObject({ ...standard, updateOnlyCompanion: { ...standard, assignments: [] } });
    expect((await save([...updates, ...original.assignments], pair, { baselineAssignments: assignments })).ok).toBe(true);
    expect(await config()).toMatchObject({ assignments: original.assignments, updateOnlyCompanion: { assignments: updates } });
  });

  it('reports a partial failure, retries and explicitly clears each side', async () => {
    const { base, child } = await seed();
    state.assign.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Graph error'));
    const partial = await save(assignments);
    expect(partial.status).toBe(409);
    expect(await partial.json()).toMatchObject({
      standard: { success: true }, companion: { success: false },
      error: expect.stringContaining('Standard app: saved. Update Only app: save failed.'),
    });
    expect((await sqliteDb.jobs.getById(base.id))?.package_config).toMatchObject({ assignments, categories: [] });
    expect((await sqliteDb.jobs.getById(child.id))?.package_config).toMatchObject({ assignments: updates });
    expect((await save(assignments)).ok).toBe(true);
    expect((await sqliteDb.jobs.getById(child.id))?.package_config).toMatchObject({ assignments: [], categories: [] });
    expect((await save(updates, pair, { baselineAssignments: assignments })).ok).toBe(true);
    expect((await sqliteDb.jobs.getById(base.id))?.package_config).toMatchObject({ assignments: [] });
    expect((await open('child')).config.assignments).toEqual(updates);
    const standard = [...assignments, { type: 'allUsers', intent: 'uninstall' }, ...original.assignments];
    state.assign.mockClear();
    expect((await save([...updates, ...standard], pair, { baselineAssignments: updates })).ok).toBe(true);
    expect(state.assign.mock.calls).toEqual([['fixture-token', pair.standard, standard]]);
  });
});
