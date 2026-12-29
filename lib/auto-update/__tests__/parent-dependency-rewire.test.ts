import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { closeSqliteDb, sqliteDb } from '@/lib/db/sqlite';
import type { PackagingJob } from '@/lib/db/types';
import type { Json } from '@/types/database';
import { runSqliteUpdateCheck } from '@/lib/auto-update/sqlite';
import { POST } from '@/app/api/package/callback/route';
import { PATCH } from '@/app/api/packager/jobs/route';

const { token } = vi.hoisted(() => ({ token: vi.fn() }));
vi.mock('@/lib/db', async () => ({
  getDatabase: () => sqliteDb,
  isSqliteMode: () => true,
  verifyPackagerApiKey: (key: string) => key === 'fixture-key',
}));
vi.mock('@/lib/graph-token', () => ({ acquireGraphToken: token }));
vi.mock('@/lib/catalog', () => ({ getCatalogSource: () => ({ getAppsByWingetIds: async () => [] }) }));
vi.mock('@/lib/msp/batch-orchestrator', () => ({ onJobCompleted: async () => {} }));
vi.mock('@/lib/auto-update/cleanup', () => ({ handleAutoUpdateJobCompletion: async () => true }));
vi.mock('@/lib/features', () => ({ getFeatureFlags: () => ({ localPackager: true }) }));
vi.mock('@/lib/supabase', () => ({
  isSupabaseServerConfigured: () => false,
  createServerClient: () => ({
    from: () => ({ delete: () => ({ eq: () => ({ eq: () => ({ eq: async () => ({ error: null }) }) }) }) }),
  }),
}));

const source = '11111111-1111-4111-8111-111111111111';
const replacement = '22222222-2222-4222-8222-222222222222';
const parent = '33333333-3333-4333-8333-333333333333';
const otherParent = '44444444-4444-4444-8444-444444444444';
const foreignParent = '55555555-5555-4555-8555-555555555555';
const portalParent = '66666666-6666-4666-8666-666666666666';
const portalTarget = '77777777-7777-4777-8777-777777777777';
const previousParent = '88888888-8888-4888-8888-888888888888';
const acyclicSource = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const acyclicReplacement = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const superseded = '99999999-9999-4999-8999-999999999999';
const tenant = 'fixture-tenant';
const saved = { relationshipType: 'dependency', targetId: source, targetDisplayName: 'Old dependency', dependencyType: 'detect' };
const dependency = (targetId: string, dependencyType = 'detect') => ({
  '@odata.type': '#microsoft.graph.mobileAppDependency', targetType: 'child', targetId, dependencyType,
});
const supersedence = {
  '@odata.type': '#microsoft.graph.mobileAppSupersedence', targetType: 'child', targetId: superseded, supersedenceType: 'replace',
};
type Edge = ReturnType<typeof dependency> | typeof supersedence;

const live = new Map<string, Edge[]>();
const writes = new Map<string, number>();
const reads = new Set<string>();
const failures = new Map<string, 'graph' | 'approval' | 'conflict' | 'readback' | 'applied'>();
const staleReadback = new Map<string, Edge[]>();
const fetchGraph = vi.fn(async (url: string, init?: RequestInit) => {
  const request = new URL(url);
  expect(request.origin).toBe('https://graph.microsoft.com');
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-token');
  const [, , , , app, action] = request.pathname.split('/');
  if (!action) return Response.json({ id: app, displayName: 'New dependency', displayVersion: '2' });
  if (action === 'relationships') {
    reads.add(app);
    const value = staleReadback.get(app) ?? live.get(app);
    staleReadback.delete(app);
    return Response.json({ value });
  }
  expect(action).toBe('updateRelationships');
  writes.set(app, (writes.get(app) ?? 0) + 1);
  const failure = failures.get(app);
  if (failure === 'graph') return new Response(null, { status: 503 });
  if (failure === 'approval') {
    return new Response(null, { status: 403, headers: { 'x-msft-approval-code': 'fixture-approval' } });
  }
  if (failure === 'conflict') return new Response(null, { status: 409 });
  if (failure === 'applied') staleReadback.set(app, live.get(app)!);
  if (failure !== 'readback') {
    const { relationships } = JSON.parse(String(init?.body)) as { relationships: Edge[] };
    live.set(app, relationships.map(edge => ({ ...edge, targetType: 'child' })));
  }
  return new Response(null, { status: 204 });
});

async function job(overrides: Partial<PackagingJob>) {
  return sqliteDb.jobs.create({
    user_id: 'fixture-user', tenant_id: tenant, display_name: 'Fixture app',
    winget_id: 'Fixture.App', version: '1', status: 'uploading', installer_type: 'exe',
    installer_url: 'https://fixture.invalid/app.exe', ...overrides,
  });
}

async function deployed(appId: string, overrides: Partial<PackagingJob> = {}) {
  const record = await job(overrides);
  return (await sqliteDb.jobs.update(record.id, { status: 'deployed', intune_app_id: appId }))!;
}

async function managedParent(appId: string, extraConfig: Record<string, Json> = {}, tenantId = tenant) {
  live.set(appId, [dependency(source)]);
  return deployed(appId, { tenant_id: tenantId, package_config: { relationships: [saved], ...extraConfig } });
}

async function complete(mode: 'callback' | 'packager' = 'callback', config: Record<string, Json> = {}, newApp = replacement) {
  const record = await job({ is_auto_update: true, package_config: { sourceIntuneAppId: source, ...config } });
  if (mode === 'packager') {
    await sqliteDb.jobs.update(record.id, { packager_id: 'local-worker' });
    return PATCH(new NextRequest('http://localhost/api/packager/jobs', {
      method: 'PATCH',
      body: JSON.stringify({ jobId: record.id, packagerId: 'local-worker', status: 'deployed', intuneAppId: newApp }),
      headers: { Authorization: 'Bearer fixture-key' },
    }));
  }
  const body = JSON.stringify({ jobId: record.id, status: 'deployed', intuneAppId: newApp, runId: '43' });
  const signature = createHmac('sha256', 'fixture-secret').update(body).digest('base64');
  return POST(new NextRequest('http://localhost/api/package/callback', {
    method: 'POST', body, headers: { 'X-Signature': signature },
  }));
}

beforeEach(() => {
  vi.stubEnv('DATABASE_PATH', ':memory:');
  vi.stubEnv('CALLBACK_SECRET', 'fixture-secret');
  vi.stubEnv('AZURE_AUTH_MODE', 'secret');
  token.mockReset().mockResolvedValue({ accessToken: 'fixture-token' });
  fetchGraph.mockClear();
  vi.stubGlobal('fetch', fetchGraph);
  live.clear();
  reads.clear();
  writes.clear();
  failures.clear();
  staleReadback.clear();
});
afterEach(() => {
  closeSqliteDb();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('dependency replacement completion', () => {
  it('20 leaves the removed parent untouched after dependency deployment', async () => {
    const row = await managedParent(parent);
    const { stopLocalTracking } = await import('@/lib/db/stop-tracking');
    const { getDb } = await import('@/lib/db/sqlite');
    stopLocalTracking(getDb(), { user_id: row.user_id, tenant_id: tenant, winget_id: row.winget_id }, row.id);
    expect((await complete()).status).toBe(200);
    expect(reads.has(parent)).toBe(false);
    expect(writes.has(parent)).toBe(false);
    expect(live.get(parent)).toEqual([dependency(source)]);
  });

  it.each(['callback', 'packager'] as const)('rewires the current managed parent from the %s and keeps other live edges', async mode => {
    await managedParent(previousParent);
    const current = await managedParent(parent, { sourceIntuneAppId: previousParent });
    await deployed(parent, { package_config: { updateMode: 'sameApp' } });
    live.set(parent, [dependency(source, 'autoInstall'), dependency(portalTarget, 'autoInstall'), supersedence]);

    expect((await complete(mode)).status).toBe(200);
    expect(live.get(parent)).toEqual([dependency(portalTarget, 'autoInstall'), supersedence, dependency(replacement, 'autoInstall')]);
    expect(live.get(previousParent)).toEqual([dependency(source)]);
    expect(writes.get(parent)).toBe(1);
    expect(token).toHaveBeenCalledWith(tenant, expect.any(AbortSignal));
    expect((await sqliteDb.jobs.getById(current.id))?.package_config).toMatchObject({
      sourceIntuneAppId: previousParent,
      relationships: [{ ...saved, targetId: replacement, targetDisplayName: 'New dependency', targetVersion: '2', dependencyType: 'autoInstall' }],
    });
  });

  it('only reads a deployed managed parent in the replacement tenant', async () => {
    await managedParent(parent);
    await managedParent(foreignParent, {}, 'other-tenant');
    live.set(portalParent, [dependency(source)]);
    await job({ status: 'failed', package_config: { relationships: [saved] } });

    expect((await complete()).status).toBe(200);
    expect([...reads]).toEqual([parent]);
    expect(live.get(parent)).toEqual([dependency(replacement)]);
    expect(live.get(foreignParent)).toEqual([dependency(source)]);
    expect(live.get(portalParent)).toEqual([dependency(source)]);
  });

  it.each(['graph', 'approval', 'conflict', 'readback'] as const)('isolates a %s failure and retries that parent on the next trigger run', async failure => {
    await managedParent(parent);
    await managedParent(otherParent);
    failures.set(parent, failure);

    const response = await complete();
    expect(await response.json()).toMatchObject({ success: true, job: { status: 'deployed', intune_app_id: replacement } });
    expect(live.get(parent)).toEqual([dependency(source)]);
    expect(live.get(otherParent)).toEqual([dependency(replacement)]);
    expect(writes.get(parent)).toBe(1);
    expect(await sqliteDb.dependencyRewires.list(new Date().toISOString(), 20))
      .toEqual([expect.objectContaining({ parent_app_id: parent, attempts: 1 })]);
    failures.clear();

    vi.setSystemTime(new Date(Date.now() + 24 * 60 * 60 * 1000));
    await runSqliteUpdateCheck(sqliteDb);
    await runSqliteUpdateCheck(sqliteDb);
    expect(live.get(parent)).toEqual([dependency(replacement)]);
    expect(writes.get(parent)).toBe(2);
    expect(writes.get(otherParent)).toBe(1);
    expect(await sqliteDb.dependencyRewires.list(new Date().toISOString(), 20)).toEqual([]);
  });

  it('reconciles an applied write after stale readback without another Graph mutation', async () => {
    const record = await managedParent(parent);
    failures.set(parent, 'applied');
    await complete();
    expect(live.get(parent)).toEqual([dependency(replacement)]);
    expect((await sqliteDb.jobs.getById(record.id))?.package_config).toMatchObject({ relationships: [saved] });

    await runSqliteUpdateCheck(sqliteDb);
    expect(writes.get(parent)).toBe(1);
    expect((await sqliteDb.jobs.getById(record.id))?.package_config)
      .toMatchObject({ relationships: [{ targetId: replacement }] });
  });

  it('stops retrying a persistently failing parent at the retry limit', async () => {
    await managedParent(parent);
    failures.set(parent, 'conflict');
    await complete();
    for (let run = 0; run < 6; run++) await runSqliteUpdateCheck(sqliteDb);
    expect(writes.get(parent)).toBe(5);
    expect(await sqliteDb.dependencyRewires.list(new Date().toISOString(), 20)).toEqual([]);
  });

  it('skips an already rewired parent and does not recreate a removed live edge', async () => {
    await managedParent(parent);
    await managedParent(otherParent);
    live.set(parent, [dependency(replacement)]);
    live.set(otherParent, [dependency(portalTarget)]);

    await complete();
    await complete();
    expect(reads.has(parent)).toBe(true);
    expect(writes.size).toBe(0);
    expect(live.get(otherParent)).toEqual([dependency(portalTarget)]);
  });

  it('keeps the saved dependency when replacements form a cycle', async () => {
    await managedParent(parent);
    await deployed(source, { package_config: { sourceIntuneAppId: replacement } });

    await complete();
    expect(live.get(parent)).toEqual([dependency(source)]);
    expect(writes.size).toBe(0);
    await managedParent(otherParent, { relationships: [{ ...saved, targetId: acyclicSource }] });
    live.set(otherParent, [dependency(acyclicSource)]);
    await complete('callback', { sourceIntuneAppId: acyclicSource }, acyclicReplacement);
    expect(live.get(otherParent)).toEqual([dependency(acyclicReplacement)]);
    expect((await sqliteDb.jobs.getLatestDeployed('fixture-user', tenant, 'Fixture.App', parent))?.package_config)
      .toMatchObject({ relationships: [saved] });
  });
});

it('does not interpret the callback rewire as an edit to parent settings', async () => {
  const record = await managedParent(parent, { categories: [] });
  await sqliteDb.jobs.update(record.id, { completed_at: '2026-12-20T10:00:00Z', updated_at: '2026-12-20T10:00:00Z' });
  const upload = await sqliteDb.uploadHistory.create({ packaging_job_id: record.id, intune_app_id: parent,
    user_id: record.user_id, intune_tenant_id: tenant, winget_id: record.winget_id, display_name: 'App', version: '1' });
  const categories = [{ id: 'policy', displayName: 'Policy' }];
  const policy = await sqliteDb.updatePolicies.upsert({ user_id: record.user_id, tenant_id: tenant,
    winget_id: record.winget_id, original_upload_history_id: upload.id, is_enabled: true, policy_type: 'auto_update',
    deployment_config: { categories } as import('@/types/update-policies').DeploymentConfig });
  vi.setSystemTime(new Date('2026-12-21T10:00:00Z'));
  expect((await complete()).status).toBe(200);
  expect((await sqliteDb.jobs.getById(record.id))?.package_config).toMatchObject({ relationships: [{ targetId: replacement }] });
  const { repairSavedSettings } = await import('../repair-saved-settings');
  expect(await repairSavedSettings(null, policy, parent)).toBe(true);
  expect(policy.deployment_config?.categories).toEqual(categories);
});
