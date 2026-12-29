import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { ACTIVE_DEPLOYMENT_STATUSES } from '@/lib/deployment-status-groups';
import { MIGRATIONS, runSqliteMigrations } from './sqlite-migrations';
import * as sqlite from './sqlite';
import * as route from '@/app/api/intune/apps/deployed/config/route';
import { GET as list } from '@/app/api/intune/apps/deployed/route';

import { historyPages } from './stop-tracking';

it('reads past a short server page until an empty page', async () => {
  const values = ['a', 'b', 'c'];
  expect(await historyPages(async from => ({ data: values.slice(from, from + 1), error: null }))).toEqual(values);
});

const state = vi.hoisted(() => ({ hosted: false, role: 'admin', managed: true, fail: false, graph: vi.fn() }));
vi.mock('@/lib/db', () => ({ getDatabase: () => sqlite.sqliteDb, isSqliteMode: () => !state.hosted }));
vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: async () => ({ userId: 'owner', tenantId: state.hosted ? 'home' : 'tenant' }) }));
vi.mock('@/lib/catalog', () => ({ getCatalogSource: () => ({ getPackagesByWingetIds: async () => [] }) }));
vi.mock('@/lib/graph-token', () => ({ acquireGraphToken: state.graph }));
vi.mock('@/lib/supabase', () => ({ getServerClientOrNull: () => state.hosted ? client : null }));
vi.mock('@/lib/config', () => ({ getAppConfig: () => ({ packager: { mode: 'local' } }) }));

// Exercise the real PostgREST builder against an isolated in-memory table set.
type Row = Record<string, unknown>;
let tables: Record<string, Row[]>;
const client = createClient('https://fixture.invalid', 'fixture', { global: { fetch: async (input, init) => {
  const url = new URL(String(input));
  const table = url.pathname.split('/').at(-1)!;
  const q = url.searchParams;
  if (table === 'msp_user_memberships') return Response.json({ role: state.role, msp_organization_id: 'org',
    msp_organizations: { primary_tenant_id: 'home' }, access_mode: 'all' });
  if (table === 'msp_managed_tenants') return Response.json(state.managed ? { id: 'managed' } : null);
  const rows = tables[table];
  const matched = rows.filter(row => Array.from(q).every(([name, value]) => {
    if (value.startsWith('eq.')) return row[name] === value.slice(3);
    if (value.startsWith('gt.')) return String(row[name]) > value.slice(3);
    if (value.startsWith('in.')) return value.slice(4, -1).split(',').includes(String(row[name]));
    if (value === 'is.null') return row[name] == null;
    if (value === 'not.is.null') return row[name] != null;
    return ['order', 'select', 'limit', 'offset'].includes(name);
  }));
  if (init?.method === 'PATCH') {
    if (state.fail && table === 'upload_history') return Response.json({ code: 'XX000' }, { status: 500 });
    matched.forEach(row => Object.assign(row, JSON.parse(String(init.body))));
  }
  if (init?.method === 'DELETE') tables[table] = rows.filter(row => !matched.includes(row));
  if (init?.method === 'POST') rows.push(JSON.parse(String(init.body)));
  const offset = Number(q.get('offset'));
  return Response.json(matched.slice(offset, offset + Number(q.get('limit') ?? 1000)));
} } });

const key = { user_id: 'owner', tenant_id: 'tenant', winget_id: 'Vendor.App' };
const job = { ...key, id: 'job', status: 'deployed', completed_at: '2021-01-01', version: '9',
  display_name: 'App', intune_app_id: 'main', package_config: { description: 'old' } };
const history = { id: 'history', user_id: 'owner', intune_tenant_id: 'tenant', winget_id: 'Vendor.App',
  packaging_job_id: 'job', intune_app_id: 'main', version: '9', display_name: 'App' };
const policy = { ...key, id: 'policy', policy_type: 'auto_update', deployment_config: { assignments: [] },
  pinned_version: '9', original_upload_history_id: 'history', consecutive_failures: 3 };
function request(expected = 'job') {
  return new NextRequest('http://localhost/config?wingetId=Vendor.App&expectedJobId=' + expected + '&userId=other',
    { method: 'DELETE', headers: { 'X-MSP-Tenant-Id': state.hosted ? 'tenant' : 'ignored' } });
}
const remove = (expected?: string) => route.DELETE(request(expected));
const sql = () => sqlite.getDb();
const read = (table: string) => state.hosted ? tables[table] : sql().prepare('SELECT * FROM ' + table).all() as Row[];

beforeEach(() => {
  vi.stubEnv('DATABASE_MODE', 'sqlite');
  vi.stubEnv('DATABASE_PATH', ':memory:');
  vi.stubGlobal('fetch', state.graph);
  Object.assign(state, { role: 'admin', managed: true, fail: false });
  tables = {
    packaging_jobs: [structuredClone(job)],
    upload_history: [history, { ...history, id: 'second', packaging_job_id: null, intune_app_id: 'child' },
      { ...history, id: 'other', user_id: 'other' }, { ...history, id: 'tenant2', intune_tenant_id: 'tenant2' },
      { ...history, id: 'language', winget_id: 'Vendor.App.fr' }].map(row => ({ ...row, removed_at: null })),
    app_update_policies: [structuredClone(policy), { ...policy, user_id: 'other', id: 'other' }],
    auto_update_history: [{ id: 'automatic', policy_id: 'policy', from_version: '8', to_version: '9', update_type: 'major' }],
    update_check_results: [key, { ...key, user_id: 'other' }].map(row => ({ ...row, id: row.user_id, intune_app_id: 'main',
      current_version: '9', latest_version: '10', display_name: 'App' })),
  };
});
afterEach(() => {
  sqlite.closeSqliteDb();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe.each([true, false])('stop tracking hosted=%s (11 SQLite parity)', hosted => {
  beforeEach(() => {
    state.hosted = hosted;
    if (hosted) return;
    Object.assign(tables.packaging_jobs[0], { installer_type: 'exe', installer_url: 'fixture' });
    tables.upload_history[1].intune_tenant_id = null;
    for (const [table, rows] of Object.entries(tables)) for (const row of rows) {
      const fields = Object.keys(row);
      sql().prepare(`INSERT INTO ${table} (${fields}) VALUES (${fields.map(() => '?')})`)
        .run(...Object.values(row).map(value => value && typeof value === 'object' ? JSON.stringify(value) : value));
    }
  });

  it('reports the latest package job for an exact link and counts apps only once', async () => {
    if (hosted) tables.upload_history.push({ ...history, id: 'again' });
    else await sqlite.sqliteDb.uploadHistory.create({ ...history, id: 'again' });
    const res = await route.GET(new NextRequest(request().url + '&intuneAppId=child', { headers: request().headers }));
    expect(await res.json()).toMatchObject({ trackedAppCount: 2, latestJobId: 'job' });
  });

  it('1 resets policy, marks every active app and clears results', async () => {
    expect(await (await remove()).json()).toEqual({ removed: true });
    expect(read('upload_history').slice(0, 2).every(row => !!row.removed_at)).toBe(true);
    expect(read('app_update_policies')[0]).toMatchObject({ policy_type: 'notify', deployment_config: null,
      pinned_version: null, original_upload_history_id: null, consecutive_failures: 0, auto_update_scope: 'all' });
    expect(read('update_check_results').map(row => row.user_id)).toEqual(['other']);
  });
  it('2 preserves jobs, policy identity and automatic history', async () => {
    const before = structuredClone([read('packaging_jobs'), read('auto_update_history')]);
    expect((await remove()).status).toBe(200);
    expect([read('packaging_jobs'), read('auto_update_history')]).toEqual(before);
    expect(read('app_update_policies')[0].id).toBe('policy');
  });
  it('3 protects other users, tenants and language variants', async () => {
    const others = structuredClone(read('upload_history').slice(2));
    expect((await remove()).status).toBe(200);
    expect(read('upload_history').slice(2)).toEqual(others);
    expect(read('app_update_policies')[1].policy_type).toBe('auto_update');
  });
  it('4 is idempotent and keeps the original marker', async () => {
    await remove();
    const marker = read('upload_history')[0].removed_at;
    expect(await (await remove()).json()).toEqual({ removed: false });
    expect(read('upload_history')[0].removed_at).toBe(marker);
  });
  it.each(ACTIVE_DEPLOYMENT_STATUSES)('5 blocks %s unless archived or cancelled', async status => {
    if (hosted) tables.packaging_jobs.push({ ...job, id: 'active', status });
    else sql().prepare(`INSERT INTO packaging_jobs (id,user_id,tenant_id,winget_id,version,display_name,installer_type,installer_url,status)
      VALUES ('active','owner','tenant','Vendor.App','1','App','exe','url',?)`).run(status);
    const response = await remove();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: 'DEPLOYMENT_ACTIVE' });
    expect(read('app_update_policies')[0].policy_type).toBe('auto_update');
    const column = status === 'queued' ? 'cancelled_at' : 'archived_at';
    if (hosted) tables.packaging_jobs[1][column] = 'today';
    else sql().exec(`UPDATE packaging_jobs SET ${column}='today' WHERE id='active'`);
    expect((await remove()).status).toBe(200);
  });
  it('6 rejects a stale editor before writing', async () => {
    const res = await remove('old');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: 'CONFIGURATION_CHANGED' });
    expect(read('upload_history')[0].removed_at).toBeNull();
    expect(read('app_update_policies')[0].policy_type).toBe('auto_update');
  });
  it('7 retries a partial hosted reset and rolls back a local failure', async () => {
    state.fail = true;
    if (!hosted) sql().exec("CREATE TRIGGER fail BEFORE UPDATE ON upload_history BEGIN SELECT RAISE(ABORT,'invalid'); END");
    const result = await remove();
    expect(result.status).toBe(500);
    if (hosted) expect(await result.json()).toEqual({ code: 'REMOVAL_INCOMPLETE' });
    else sql().exec('DROP TRIGGER fail');
    expect(read('app_update_policies')[0].policy_type).toBe(hosted ? 'notify' : 'auto_update');
    state.fail = false;
    expect(await (await remove()).json()).toEqual({ removed: true });
  });
  it('marks older deployed jobs missing history as well as the latest job', async () => {
    if (hosted) tables.packaging_jobs.push({ ...job, id: 'older', intune_app_id: 'old', completed_at: '2020-01-01' });
    else sql().exec(`INSERT INTO packaging_jobs (id,user_id,tenant_id,winget_id,version,display_name,installer_type,
      installer_url,status,intune_app_id,completed_at) SELECT 'older', user_id,tenant_id,winget_id,version,
      display_name,installer_type,installer_url,status,'old','2020-01-01' FROM packaging_jobs`);
    await remove();
    expect(read('upload_history')).toContainEqual(expect.objectContaining({
      packaging_job_id: 'older', intune_app_id: 'old', removed_at: expect.any(String),
    }));
  });
  it('9 creates a removed marker for a deployed job with no upload', async () => {
    if (hosted) tables.upload_history = [];
    else sql().exec('DELETE FROM upload_history');
    await remove();
    expect(read('upload_history')[0]).toMatchObject({ id: 'job', packaging_job_id: 'job', removed_at: expect.any(String) });
    expect(await (await remove()).json()).toEqual({ removed: false });
  });
  it('10 makes no Graph request even without a job', async () => {
    if (hosted) tables.packaging_jobs = [];
    else sql().exec('UPDATE upload_history SET packaging_job_id=NULL; DELETE FROM packaging_jobs');
    expect(await (await remove('')).json()).toEqual({ removed: true });
    expect(state.graph).not.toHaveBeenCalled();
  });
  it('14 hides both the saved config and the exact link', async () => {
    await remove();
    for (const suffix of ['', '&intuneAppId=main']) {
      const req = new NextRequest(request().url + suffix, { headers: request().headers });
      expect(await (await route.GET(req)).json()).toMatchObject({ config: null, latestJobId: null, trackedAppCount: 0 });
    }
  });
});

it('retries a failed bulk mark with an older job missing history', async () => {
  state.hosted = true;
  tables.packaging_jobs.push({ ...job, id: 'older', intune_app_id: 'old', completed_at: '2020-01-01' });
  state.fail = true;
  expect(await (await remove()).json()).toEqual({ code: 'REMOVAL_INCOMPLETE' });
  state.fail = false;
  expect(await (await remove()).json()).toEqual({ removed: true });
  expect(tables.upload_history.find(row => row.id === 'older')?.removed_at).toBeTruthy();
});

it('reports a deployment inserted after the first active job check', async () => {
  state.hosted = true;
  const original = tables.update_check_results;
  Object.defineProperty(tables, 'update_check_results', {
    configurable: true, get: () => original,
    set: () => { tables.packaging_jobs.push({ ...job, id: 'new', status: 'queued' }); },
  });
  expect(await (await remove()).json()).toEqual({ removed: true, updateInProgress: true });
});

it('22 G keeps teammate settings, updates and history after another owner leaves', async () => {
  state.hosted = true;
  tables.upload_history[0].removed_at = 'today';
  tables.app_update_policies[0].policy_type = 'notify';
  tables.update_check_results = tables.update_check_results.slice(1);
  const { getLatestSupabaseUpload } = await import('./supabase-upload-history');
  expect(await getLatestSupabaseUpload(client, 'other', 'tenant', 'Vendor.App', { packagingJobId: 'job' }))
    .toMatchObject({ user_id: 'other', intune_app_id: 'main' });
  expect(read('app_update_policies')[1].policy_type).toBe('auto_update');
  expect(read('update_check_results')[0].user_id).toBe('other');
});

it('23 G retains the saved configuration before removal', async () => {
  state.hosted = true;
  expect(await (await route.GET(request())).json()).toMatchObject({ config: { description: 'old' } });
});

it.each(['operator', 'viewer', 'admin', 'unmanaged'])('8 enforces customer access for %s', async role => {
  state.hosted = true;
  state.role = role === 'unmanaged' ? 'admin' : role;
  state.managed = role !== 'unmanaged';
  expect((await remove()).status).toBe(role === 'admin' ? 200 : 403);
  expect(read('app_update_policies')[0].policy_type).toBe(role === 'admin' ? 'notify' : 'auto_update');
});

it.each(['parent', 'content'])('20 and 21 exclude a removed %s from rewire and same-app admission', async mode => {
  state.hosted = false;
  await sqlite.sqliteDb.jobs.create({ ...job, installer_type: 'exe', installer_url: 'url' });
  await sqlite.sqliteDb.jobs.update(job.id, { completed_at: job.completed_at, intune_app_id: 'main' });
  await sqlite.sqliteDb.uploadHistory.create(history);
  const target = () => mode === 'parent' ? sqlite.sqliteDb.jobs.getLatestDeployedByApp('tenant', 'main')
    : sqlite.sqliteDb.jobs.getLatestDeployed('owner', 'tenant', 'Vendor.App', 'main');
  expect(await target()).toBeTruthy();
  await remove();
  expect(await target()).toBeNull();
});

it.each([null, 'auto_update', 'ignore'] as const)('26, 27 and 29 protect replay and start a fresh deployment with %s', async choice => {
  state.hosted = false;
  const db = sqlite.sqliteDb;
  const { ensureUpdatePolicy } = await import('@/lib/update-policies/ensure-policy');
  const args = { userId: 'owner', tenantId: 'tenant', wingetId: 'Vendor.App', deployedVersion: '1' };
  const upload = async (id: string, child = false) => {
    await db.jobs.create({ ...job, id, installer_type: 'exe', installer_url: 'url',
      package_config: child ? { assignments: [], intuneDisplayName: 'New (Update Only)', updateOnlyCompanion: true }
        : { assignments: [], intuneDisplayName: 'New' } });
    await db.jobs.update(id, { completed_at: id.startsWith('old') ? '2021-01-01' : '2099-01-01', intune_app_id: id });
    await db.uploadHistory.create({ ...history, id, packaging_job_id: id, intune_app_id: id });
  };
  await upload('old');
  await upload('old-child', true);
  await db.updatePolicies.upsert({ ...policy, deployment_config: { displayName: 'Old',
    updateOnlyCompanion: { currentIntuneAppId: 'old-child' } } } as never);
  const info = await (await route.GET(request())).json();
  expect(await (await remove(info.latestJobId)).json()).toEqual({ removed: true });
  expect(await db.uploadHistory.hasForJob('old')).toBe(true);
  expect(await db.uploadHistory.listAll()).toEqual([]);
  await ensureUpdatePolicy({ ...args, packagingJobId: 'old', policyType: 'auto_update' });
  expect(await db.updatePolicies.getByKey('owner', 'tenant', 'Vendor.App')).toMatchObject({
    policy_type: 'notify', deployment_config: null,
  });
  await upload('new');
  await ensureUpdatePolicy({ ...args, packagingJobId: 'new', policyType: choice });
  const current = await db.updatePolicies.getByKey('owner', 'tenant', 'Vendor.App');
  expect(current?.policy_type).toBe(choice ?? 'notify');
  expect(current?.deployment_config?.updateOnlyCompanion).toBeUndefined();
  expect((await db.uploadHistory.listAll()).map(row => row.id)).toEqual(['new']);
  await upload('new-child', true);
  await ensureUpdatePolicy({ ...args, packagingJobId: 'new-child', intuneAppId: 'new-child',
    policyType: 'auto_update', separateUpdateOnlyApp: true, updateOnlyCompanion: true });
  expect((await db.updatePolicies.getByKey('owner', 'tenant', 'Vendor.App'))?.deployment_config?.updateOnlyCompanion)
    .toMatchObject({ currentIntuneAppId: 'new-child' });
});

it('12 upgrades version 11 without losing rows and initializes new databases', () => {
  const db = new Database(':memory:');
  for (const migration of MIGRATIONS.filter(m => m.version <= 11)) migration.up(db);
  db.pragma('user_version = 11');
  db.exec("INSERT INTO upload_history (id,user_id,winget_id,version,display_name,intune_app_id) VALUES ('1','u','p','1','n','a')");
  runSqliteMigrations(db);
  expect(db.prepare('SELECT * FROM upload_history').get()).toMatchObject({ id: '1', removed_at: null });
  expect(sql().prepare('SELECT removed_at FROM upload_history').all()).toEqual([]);
  db.close();
});

it('13 filters personal badges and packages while preserving tenant duplicates', async () => {
  state.hosted = false;
  await sqlite.sqliteDb.jobs.create({ ...job, installer_type: 'exe', installer_url: 'url' });
  await sqlite.sqliteDb.uploadHistory.create(history);
  await remove();
  for (const query of ['', '?include=packages', '?scope=tenant']) {
    const res = await list(new NextRequest('http://localhost/deployed' + query));
    expect((await res.json()).deployedWingetIds).toEqual(query.includes('tenant') ? ['Vendor.App'] : []);
  }
});
