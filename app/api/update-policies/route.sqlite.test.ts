import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const parseAccessTokenMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: parseAccessTokenMock }));
vi.mock('@/lib/catalog', () => ({
  getCatalogSource: () => ({ getAppForInstaller: async () => null }),
}));

let tempDir: string;
let route: typeof import('@/app/api/update-policies/route');
let idRoute: typeof import('@/app/api/update-policies/[id]/route');

beforeEach(async () => {
  vi.resetModules();
  tempDir = mkdtempSync(join(tmpdir(), 'intuneget-route-'));
  process.env.DATABASE_MODE = 'sqlite';
  process.env.DATABASE_PATH = join(tempDir, 'app.db');
  process.env.PACKAGER_API_KEY = 'test';
  parseAccessTokenMock.mockReset();
  parseAccessTokenMock.mockResolvedValue({ userId: 'u1', tenantId: 't1', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] });
  // vitest cannot resolve the CommonJS require() that lib/db uses to lazy-load
  // the SQLite adapter, so hand the routes the real adapter directly. doMock is
  // re-applied per test so each gets the test's fresh database.
  vi.doMock('@/lib/db', async () => {
    const sqlite = await import('@/lib/db/sqlite');
    return {
      getDatabase: () => sqlite.sqliteDb,
      isSqliteMode: () => true,
      resetDatabaseInstance: () => {},
    };
  });
  route = await import('@/app/api/update-policies/route');
  idRoute = await import('@/app/api/update-policies/[id]/route');
});

afterEach(async () => {
  const { closeSqliteDb } = await import('@/lib/db/sqlite');
  closeSqliteDb();
  rmSync(tempDir, { recursive: true, force: true });
  delete process.env.DATABASE_MODE;
  delete process.env.DATABASE_PATH;
  delete process.env.PACKAGER_API_KEY;
});

function postRequest(body: unknown): NextRequest {
  return new NextRequest('http://localhost/api/update-policies', {
    method: 'POST',
    headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function getRequest(query = ''): NextRequest {
  return new NextRequest(`http://localhost/api/update-policies${query}`, {
    headers: { Authorization: 'Bearer test' },
  });
}

describe('update policies route in SQLite mode', () => {
  it('retains the saved deployment across policy changes on disk', async () => {
    const target = { winget_id: 'Vendor.App', tenant_id: 't1' };
    const deployment = { deployment_config: { displayName: 'Saved' }, original_upload_history_id: 'h1' };
    const created = await route.POST(postRequest({ ...target, ...deployment, policy_type: 'auto_update' }));
    expect(created.status).toBe(200);
    const { sqliteDb } = await import('@/lib/db/sqlite');
    for (const policy_type of ['notify', 'ignore', 'pin_version']) {
      const response = await route.POST(postRequest({ ...target, policy_type, pinned_version: '1' }));
      expect(response.status).toBe(200);
      expect(await sqliteDb.updatePolicies.getByKey('u1', 't1', target.winget_id)).toMatchObject({ ...deployment, policy_type });
    }
  });

  it('resets an exhausted automatic policy only when the owner resumes it', async () => {
    const body = { winget_id: 'Vendor.App', tenant_id: 't1', policy_type: 'auto_update', deployment_config: { displayName: 'Fixture app' } };
    const created = await (await route.POST(postRequest(body))).json();
    const { sqliteDb } = await import('@/lib/db/sqlite');
    await sqliteDb.updatePolicies.update(created.policy.id, 'u1', { consecutive_failures: 3, is_enabled: false });
    const response = await route.POST(postRequest(body));
    expect(response.status).toBe(200);
    expect((await response.json()).policy).toMatchObject({ consecutive_failures: 0, is_enabled: true });
  });
  it('retries the SQLite policy write after a companion completion', async () => {
    const { sqliteDb } = await import('@/lib/db/sqlite');
    const policies = sqliteDb.updatePolicies;
    const policy = await policies.upsert({
      user_id: 'u1', tenant_id: 't1', winget_id: 'Vendor.App', policy_type: 'notify',
      updated_at: '2026-01-01T00:00:00.000Z',
    });
    const companion = {
      intuneDisplayName: 'Vendor App (Update Only)', assignments: [],
      currentIntuneAppId: 'companion-app', uploadHistoryId: 'companion-upload', deployedVersion: '1',
    };
    const update = policies.update.bind(policies);
    const race = vi.spyOn(policies, 'update').mockImplementationOnce(async (...args) => {
      await update(policy.id, 'u1', {
        deployment_config: { pendingStandard: true, updateOnlyCompanion: companion } as typeof policy.deployment_config,
        updated_at: '2026-01-01T00:00:01.000Z',
      }, policy.updated_at);
      return update(...args);
    });

    try {
      const response = await route.POST(postRequest({
        tenant_id: 't1', winget_id: 'Vendor.App', policy_type: 'notify',
      }));
      expect(response.status).toBe(200);
      expect((await response.json()).policy.deployment_config.updateOnlyCompanion).toEqual(companion);
      expect(race).toHaveBeenCalledTimes(2);
    } finally {
      race.mockRestore();
    }
  });

  it('clears pendingStandard when enabling auto-update after the standard retry uploads', async () => {
    const { sqliteDb } = await import('@/lib/db/sqlite');
    const companion = {
      intuneDisplayName: 'Vendor App (Update Only)', assignments: [],
      currentIntuneAppId: 'companion-app', uploadHistoryId: 'companion-upload', deployedVersion: '1',
    };
    await sqliteDb.updatePolicies.insertIfAbsent({
      user_id: 'u1', tenant_id: 't1', winget_id: 'Vendor.App', policy_type: 'notify',
      deployment_config: { pendingStandard: true, updateOnlyCompanion: companion } as never,
      original_upload_history_id: null, updated_at: '2026-01-01T00:00:00.000Z',
    });
    await sqliteDb.jobs.create({
      id: 'standard-retry', user_id: 'u1', tenant_id: 't1', winget_id: 'Vendor.App',
      display_name: 'Vendor App', version: '1', status: 'deployed',
      installer_type: 'exe', installer_url: 'https://example.test/vendor.exe',
      package_config: { assignments: [{ type: 'allDevices', intent: 'required' }] },
    });
    await sqliteDb.uploadHistory.create({
      id: 'standard-upload', packaging_job_id: 'standard-retry', user_id: 'u1',
      intune_tenant_id: 't1', winget_id: 'Vendor.App', version: '1',
      display_name: 'Vendor App', intune_app_id: 'standard-app',
    });

    const response = await route.POST(postRequest({
      tenant_id: 't1', winget_id: 'Vendor.App', policy_type: 'auto_update',
    }));
    expect(response.status).toBe(200);
    const { policy } = await response.json();
    expect(policy.original_upload_history_id).toBe('standard-upload');
    expect(policy.deployment_config.updateOnlyCompanion).toEqual(companion);
    expect(policy.deployment_config).not.toHaveProperty('pendingStandard');
  });

  it('derives a pinned version from the local deployment history', async () => {
    const { sqliteDb } = await import('@/lib/db/sqlite');
    await sqliteDb.uploadHistory.create({
      user_id: 'u1',
      winget_id: 'Vendor.App',
      version: '1.2.3',
      display_name: 'Vendor App',
      intune_app_id: 'app-1',
      intune_tenant_id: 't1',
    });

    const response = await route.POST(
      postRequest({ winget_id: 'Vendor.App', tenant_id: 't1', policy_type: 'pin_version' })
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.created).toBe(true);
    expect(payload.policy).toMatchObject({ policy_type: 'pin_version', pinned_version: '1.2.3' });
  });

  it('creates a notify policy and lists it back', async () => {
    const create = await route.POST(
      postRequest({ winget_id: 'Vendor.App', tenant_id: 't1', policy_type: 'notify' })
    );
    expect(create.status).toBe(200);

    const list = await route.GET(getRequest('?tenant_id=t1'));
    const payload = await list.json();
    expect(payload.count).toBe(1);
    expect(payload.policies[0]).toMatchObject({ winget_id: 'Vendor.App', tenant_id: 't1', policy_type: 'notify' });
  });

  it('updates an existing policy instead of inserting a duplicate', async () => {
    await route.POST(postRequest({ winget_id: 'Vendor.App', tenant_id: 't1', policy_type: 'notify' }));
    const second = await route.POST(
      postRequest({ winget_id: 'Vendor.App', tenant_id: 't1', policy_type: 'ignore' })
    );
    const payload = await second.json();
    expect(payload.created).toBe(false);
    expect(payload.policy.policy_type).toBe('ignore');

    const list = await route.GET(getRequest());
    expect((await list.json()).count).toBe(1);
  });

  it('rejects clearing pinned_version on a pin_version policy', async () => {
    const { sqliteDb } = await import('@/lib/db/sqlite');
    await sqliteDb.uploadHistory.create({
      user_id: 'u1',
      winget_id: 'Vendor.App',
      version: '1.2.3',
      display_name: 'Vendor App',
      intune_app_id: 'app-1',
      intune_tenant_id: 't1',
    });
    const created = await route.POST(
      postRequest({ winget_id: 'Vendor.App', tenant_id: 't1', policy_type: 'pin_version' })
    );
    const { policy } = await created.json();

    const response = await idRoute.PATCH(
      new NextRequest(`http://localhost/api/update-policies/${policy.id}`, {
        method: 'PATCH',
        headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy_type: 'pin_version', pinned_version: null }),
      }),
      { params: Promise.resolve({ id: policy.id }) }
    );
    expect(response.status).toBe(400);
  });

  it('rejects an invalid policy type', async () => {
    const response = await route.POST(
      postRequest({ winget_id: 'Vendor.App', tenant_id: 't1', policy_type: 'nope' })
    );
    expect(response.status).toBe(400);
  });

  it('returns 401 without a token', async () => {
    parseAccessTokenMock.mockResolvedValue(null);
    const response = await route.GET(new NextRequest('http://localhost/api/update-policies'));
    expect(response.status).toBe(401);
  });
});


it('validates scopes and preserves them on omitted POST and scope only PATCH', async () => {
  const base = { winget_id: 'Vendor.Scope', tenant_id: 't1', policy_type: 'notify' };
  expect((await route.POST(postRequest({ ...base, auto_update_scope: 'typo' }))).status).toBe(400);
  const created = await (await route.POST(postRequest({ ...base, auto_update_scope: 'major' }))).json();
  expect(created.policy.auto_update_scope).toBe('major');
  const omitted = await (await route.POST(postRequest(base))).json();
  expect(omitted.policy.auto_update_scope).toBe('major');
  const request = (scope: unknown) => new NextRequest('http://localhost/api/update-policies/id', { method: 'PATCH', headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' }, body: JSON.stringify({ auto_update_scope: scope }) });
  const params = { params: Promise.resolve({ id: created.policy.id }) };
  expect((await idRoute.PATCH(request('invalid'), params)).status).toBe(400);
  const patched = await (await idRoute.PATCH(request('minor'), params)).json();
  expect(patched.policy).toMatchObject({ auto_update_scope: 'minor', policy_type: 'notify', deployment_config: null });
  parseAccessTokenMock.mockResolvedValue({ userId: 'u2', tenantId: 't2', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] });
  expect((await idRoute.PATCH(request('all'), params)).status).toBe(404);
});


it('scope only PATCH keeps a disabled policy and its custom deployment settings intact', async () => {
  const { sqliteDb } = await import('@/lib/db/sqlite');
  const config = { displayName: 'Custom saved', publisher: 'Fixture', architecture: 'x64', installerType: 'exe', installCommand: 'fixture.exe /custom', uninstallCommand: 'fixture.exe /remove', installScope: 'machine', detectionRules: [] };
  const saved = await sqliteDb.updatePolicies.upsert({ user_id: 'u1', tenant_id: 't1', winget_id: 'Fixture.Custom', policy_type: 'auto_update', deployment_config: config, original_upload_history_id: 'original-fixture', is_enabled: false });
  const request = new NextRequest('http://localhost/api/update-policies/id', { method: 'PATCH', headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' }, body: JSON.stringify({ auto_update_scope: 'major' }) });
  const response = await idRoute.PATCH(request, { params: Promise.resolve({ id: saved.id }) });
  expect(response.status).toBe(200);
  expect((await response.json()).policy).toMatchObject({ auto_update_scope: 'major', is_enabled: false, original_upload_history_id: 'original-fixture', deployment_config: config });
});
