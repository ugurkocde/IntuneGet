import { createClient } from '@supabase/supabase-js';
import type { AppUpdatePolicy } from '@/types/update-policies';
import type { Database } from '@/types/database';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeSqliteDb, sqliteDb, sqliteDeployedConfig } from '@/lib/db/sqlite';
import { buildDeploymentConfigForApp, buildDeploymentConfigFromAdapter } from '@/lib/update-policies/build-deployment-config';
import { AutoUpdateTrigger } from '@/lib/auto-update/trigger';
import { readDeployedApp } from '@/lib/db/deployed-app';
import { saveAssignmentList } from '@/lib/intune/assignment-settings';
import { POST as savePolicy } from '@/app/api/update-policies/route';
import { POST } from './route';
import { GET as available } from '../available/route';
import { ensureUpdatePolicy, parseCartUpdatePolicy } from '@/lib/update-policies/ensure-policy';

const { installer, hosted } = vi.hoisted(() => ({ installer: vi.fn(), hosted: vi.fn() }));
vi.mock('@/lib/db', async original => ({ ...await original<object>(), getDatabase: () => sqliteDb }));
vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: async () => ({ userId: 'owner', tenantId: 'tenant', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] }) }));
vi.mock('@/lib/msp/tenant-resolution', () => ({ resolveTargetTenantId: async () => ({ tenantId: 'tenant' }) }));
vi.mock('@/lib/supabase', () => ({ createServerClient: () => client, isSupabaseServerConfigured: hosted }));
vi.mock('@/lib/features', () => ({ getFeatureFlags: () => ({ localPackager: true }) }));
vi.mock('@/lib/auto-update/trigger', async original => ({
  ...await original<object>(), getLatestInstallerInfo: installer,
}));
vi.mock('@/lib/db/supabase-adapter', async original => ({ supabaseDb: {
  ...(await original<typeof import('@/lib/db/supabase-adapter')>()).supabaseDb,
  jobs: { getApprovalFailures: async () => [], hasX64OnlyDeployment: async () => false },
} }));
vi.mock('@/lib/qa/demand', () => ({ ensureQaDemand: async () => ({ state: 'passed', identity: {} }) }));
vi.mock('@/lib/catalog', () => ({ getCatalogSource: () => ({
  getAppForInstaller: async () => null, getAppDescription: async () => null, getAppNamePublisher: async () => null, getVersionInstallerInfo: async () => null,
}) }));

const args = { userId: 'owner', tenantId: 'tenant', wingetId: 'Vendor.App', latestVersion: '3.0' };
const key = { user_id: args.userId, tenant_id: args.tenantId, winget_id: args.wingetId };
const appA = '11111111-1111-4111-8111-111111111111';
const appB = '22222222-2222-4222-8222-222222222222';
const assignments = (groupId: string) => [{ type: 'group' as const, intent: 'required' as const, groupId }];
const date = (day: number) => new Date(Date.UTC(2025, 0, day)).toISOString();
const url = 'http://localhost:54321';
const client = createClient<Database>(url, 'fixture');
type Row = Record<string, any>;
let tables: Record<string, Row[]>;
let policy: Row;
let card: Row;
let fault: string;

function deploy(id: string, day: number, config: Row = {}, app = appB, completed = day) {
  const job = { ...key, id, status: 'deployed' as const, display_name: 'App', version: '2.0',
    installer_type: 'exe', installer_url: 'https://example.test/setup.exe', architecture: 'x64',
    install_scope: id === 'A' ? 'machine' : 'user', created_at: date(day), completed_at: date(completed),
    is_auto_update: null, intune_app_id: app, package_config: {
      assignments: assignments(id), intuneDisplayName: 'Production', allowAvailableUninstall: true, ...config,
    } };
  const upload = { id: 'upload-' + id, packaging_job_id: id, user_id: key.user_id, intune_tenant_id: key.tenant_id,
    winget_id: key.winget_id, display_name: 'App', version: job.version, intune_app_id: app, deployed_at: date(completed) };
  tables.packaging_jobs.push(job);
  tables.upload_history.push(upload);
  return { job, upload };
}

// Exercise the Supabase client's actual filters and inserts without contacting a server.
async function localFetch(input: string, init: RequestInit) {
  const { pathname, searchParams: params } = new URL(input);
  const table = pathname.split('/').pop()!;
  const rows = tables[table];
  const body = init.body && JSON.parse(String(init.body));
  if (fault === 'read' && table === 'packaging_jobs' && params.has('created_at')) {
    return Response.json({ message: 'private' }, { status: 400 });
  }
  if ((fault === 'fullHistory' && table === 'packaging_jobs' && params.has('offset')) ||
      (fault === 'fullJob' && table === 'packaging_jobs' && params.has('intune_app_id') && !params.has('offset')) ||
      (fault === 'origin' && table === 'upload_history' && params.has('id')) ||
      (fault === 'insert' && table === 'packaging_jobs' && init.method === 'POST')) {
    return Response.json({ message: 'private' }, { status: 400 });
  }
  if (fault === 'race' && body?.original_upload_history_id) {
    Object.assign(policy, { updated_at: date(10), policy_type: 'ignore' });
  }
  // Recovery probes read one upload. The paged history scan is independent.
  if (fault === table && (params.get('limit') === '1' || params.has('auto_update_policy_id'))) return Response.json({}, { status: 403 });
  if (fault === 'policySource' && table === 'upload_history' && params.get('limit') === '1' && !params.has('named_job')) {
    return Response.json({}, { status: 403 });
  }
  let result = rows.slice();
  if (table === 'app_update_policies' && params.get('select')?.includes('intune_display_name:deployment_config->>intuneDisplayName')) {
    result = result.map(row => ({ ...row, intune_display_name: row.deployment_config?.intuneDisplayName,
      companion: row.deployment_config?.updateOnlyCompanion, display_name: row.deployment_config?.displayName,
      pending_standard: row.deployment_config?.pendingStandard }));
  }
  if (params.get('select')?.includes('job:packaging_jobs(created_at')) {
    result = result.map(row => ({ ...row, job: tables.packaging_jobs.find(j => j.id === row.packaging_job_id) ?? null }));
  }
  for (const [field, condition] of params) {
    if (field.includes('.') || ['select', 'order', 'limit', 'offset', 'or'].includes(field)) continue;
    result = result.filter(row => {
      if (field.endsWith('_job')) {
        const job = tables.packaging_jobs.find(j => j.id === row.packaging_job_id);
        const match = [...params].find(([name]) => name.startsWith(field + '.'))!;
        const value = job?.package_config?.[match[0].split('->>')[1]];
        const matches = match[1] === 'not.is.null' ? value != null : match[1] === 'eq.' + value;
        return matches === (condition === 'not.is.null');
      }
      const value = field.startsWith('package_config->>') ? row.package_config?.[field.split('->>')[1]] : row[field];
      if (condition.startsWith('in.(')) return condition.slice(4, -1).split(',').includes(value);
      if (condition.startsWith('lt.')) return value < condition.slice(3);
      if (condition.startsWith('gt.')) return value > condition.slice(3);
      if (condition === 'is.null') return value == null;
      if (condition === 'not.is.true') return value !== true;
      if (condition === 'not.is.null') return value != null;
      return condition === 'eq.' + value;
    });
  }
  const [sort, direction] = params.get('order')?.split(',')[0].split('.') ?? [];
  if (sort) result.sort((a, b) => String(a[sort]).localeCompare(String(b[sort])) * (direction === 'desc' ? -1 : 1));
  const offset = Number(params.get('offset'));
  result = result.slice(offset, offset + Number(params.get('limit') ?? result.length));
  if (init.method === 'POST') {
    result = [{ id: crypto.randomUUID(), updated_at: new Date().toISOString(), ...body }];
    rows.push(...result);
  }
  if (init.method === 'PATCH') result.forEach(row => Object.assign(row, body));
  return Response.json(new Headers(init.headers).get('accept')?.includes('object') ? result[0] ?? null : result);
}

beforeEach(async () => {
  vi.stubGlobal('fetch', localFetch);
  vi.stubEnv('DATABASE_PATH', ':memory:');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', url);
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fixture');
  hosted.mockReturnValue(true);
  installer.mockImplementation(async () => ({ ok: true, info: {
    wingetId: args.wingetId, latestVersion: args.latestVersion, installerType: 'exe',
    installerUrl: 'https://example.test/setup.exe', installerSha256: 'a'.repeat(64),
  } }));
  fault = '';
  card = { ...key, intune_app_id: appA, current_version: '2.0', latest_version: args.latestVersion };
  tables = { packaging_jobs: [], upload_history: [], app_update_policies: [], update_check_results: [card],
    tenant_consent: [{ tenant_id: key.tenant_id, is_active: true }], user_settings: [], user_profiles: [], auto_update_history: [] };
  deploy('A', 1, {}, appA);
  const built = await buildDeploymentConfigForApp(client, args);
  if (built.status !== 'ok') throw new Error(built.status);
  policy = { ...key, id: 'policy', updated_at: date(2), original_upload_history_id: 'upload-A',
    policy_type: 'notify', is_enabled: true, deployment_config: JSON.parse(JSON.stringify(built.deploymentConfig)) };
  tables.app_update_policies.push(policy);
});
afterEach(() => {
  closeSqliteDb();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const request = () => POST(new NextRequest('http://localhost/api/updates/trigger', {
  method: 'POST', body: JSON.stringify(card),
}));

async function check(group: string, source: string, origin = group) {
  const result = (await (await request()).json()).results[0];
  expect(result).toMatchObject({ success: true });
  const job = tables.packaging_jobs.find(j => j.id === result.packaging_job_id);
  expect(job?.package_config).toMatchObject({ assignments: assignments(group), sourceIntuneAppId: source,
    intuneDisplayName: 'Production' });
  const [policy] = tables.app_update_policies;
  expect(policy.deployment_config).toMatchObject({ assignments: assignments(group), intuneDisplayName: 'Production' });
  expect(policy.original_upload_history_id).toBe('upload-' + origin);
}

it.each(['redeploy', 'previous update', 'A finishes last', 'B finishes last', 'content', 'other name', 'preferences'])(
  'uses the newest matching job and its app after %s', async scenario => {
    if (scenario === 'previous update') {
      const { job } = deploy('previous', 2, { assignments: assignments('A'), assignmentMigration: { carryOverAssignments: true } }, appA);
      Object.assign(job, { is_auto_update: true });
      policy.original_upload_history_id = 'upload-previous';
      policy.deployment_config.detectionRules = [{ type: 'registry', detectionValue: '2.0' }];
    }
    if (scenario.endsWith('last')) {
      tables.upload_history[0].deployed_at = date(scenario.startsWith('A') ? 6 : 4);
      tables.packaging_jobs[0].created_at = date(3);
      tables.packaging_jobs[0].completed_at = tables.upload_history[0].deployed_at;
    }
    deploy('B', 4, {}, appB, 5);
    if (scenario === 'content') deploy('C', 7, { updateMode: 'sameApp', assignments: [] });
    if (scenario === 'other name') deploy('C', 7, { intuneDisplayName: 'Test' }, appA);
    const settings = { x64Only: true, description: 'Custom', notes: 'Keep',
      assignmentMigration: { carryOverAssignments: true, removeAssignmentsFromPreviousApp: false } };
    const choices = { policy_type: 'pin_version', pinned_version: '1.0', is_enabled: false, auto_update_scope: 'minor' };
    if (scenario === 'preferences') {
      Object.assign(policy, choices);
      Object.assign(policy.deployment_config, settings);
    }
    await check('B', appB);
    expect(installer).toHaveBeenCalledWith(expect.anything(), args.wingetId, 'x64', 'user');
    if (scenario === 'preferences') {
      expect(policy).toMatchObject(choices);
      expect(policy.deployment_config).toMatchObject(settings);
    }
  });

it.each(['A completes last', 'content update of A', 'outer spaces', 'job insert fails'])(
  'keeps the refreshed source on retry when %s', async scenario => {
    deploy('B', 4, scenario === 'outer spaces' ? { intuneDisplayName: ' Production ' } : {});
    if (scenario === 'content update of A') deploy('C', 6, { updateMode: 'sameApp', assignments: [] }, appA);
    if (scenario === 'A completes last' || scenario === 'job insert fails') {
      tables.upload_history[0].deployed_at = tables.packaging_jobs[0].completed_at = date(6);
    }
    const count = tables.packaging_jobs.length;
    if (scenario === 'job insert fails') fault = 'insert';
    else installer.mockResolvedValueOnce({ ok: false, failure: { message: 'Installer unavailable' } });
    expect((await (await request()).json()).results[0].success).toBe(false);
    expect(installer).toHaveBeenCalledOnce();
    expect(tables.packaging_jobs).toHaveLength(count);
    expect(policy.original_upload_history_id).toBe('upload-B');
    fault = '';
    await check('B', appB);
  });

it('stops without saving or dispatching when reading the saved source fails', async () => {
  deploy('B', 3);
  policy.updated_at = date(4);
  const before = structuredClone(policy);
  fault = 'origin';
  expect((await (await request()).json()).results[0].error).toBe('Could not load deployment settings. Try again.');
  expect(policy).toEqual(before);
  expect(tables.packaging_jobs).toHaveLength(2);
});

it('looks beyond a page of other names and normalizes whitespace', async () => {
  deploy('B', 3, { intuneDisplayName: ' Production ' });
  for (let i = 0; i < 51; i++) deploy('test' + i, 4 + i, { intuneDisplayName: 'Test' });
  await check('B', appB);
});

it('matches deployments with no custom name', async () => {
  delete policy.deployment_config.intuneDisplayName;
  deploy('B', 3, { intuneDisplayName: undefined });
  const result = (await (await request()).json()).results[0];
  expect(result.success).toBe(true);
  expect(policy.original_upload_history_id).toBe('upload-B');
  expect(policy.deployment_config.intuneDisplayName).toBeUndefined();
});

it.each([1, 4])('keeps existing settings for a companion card from day %i', async day => {
  deploy('B', 3);
  deploy('companion', day, { updateOnlyCompanion: true }, appA);
  await check('A', appB);
});

it('keeps a saved companion even when a newer standard job exists', async () => {
  deploy('B', 3);
  const companion = { currentIntuneAppId: appA, intuneDisplayName: 'Update Only', assignments: [] };
  policy.deployment_config.updateOnlyCompanion = companion;
  await request();
  expect(policy.original_upload_history_id).toBe('upload-A');
  expect(policy.deployment_config.updateOnlyCompanion).toEqual(companion);
});

it.each(['read', 'race'])('stops before dispatch on %s failure', async kind => {
  deploy('B', 3);
  fault = kind;
  const result = (await (await request()).json()).results[0];
  expect(result.error).toBe(kind === 'read' ? 'Could not load deployment settings. Try again.'
    : 'The update policy changed. Refresh the updates list and try again.');
  expect(tables.packaging_jobs).toHaveLength(2);
  expect(policy).toMatchObject({ original_upload_history_id: 'upload-A', policy_type: kind === 'race' ? 'ignore' : 'notify' });
});

it.each(['content', 'other name', 'later edit', 'auto_update', 'split', 'companion', 'pending', 'no upload', 'automatic'])(
  'preserves saved settings for %s', async kind => {
    const { job } = deploy('B', 3);
    if (kind === 'content') Object.assign(job, { intune_app_id: appA, package_config: { updateMode: 'sameApp', allowAvailableUninstall: true, intuneDisplayName: 'Production' } });
    if (kind === 'content') tables.upload_history[1].intune_app_id = appA;
    if (kind === 'other name') job.package_config.intuneDisplayName = 'Test';
    if (kind === 'later edit') {
      policy.updated_at = date(4);
      policy.deployment_config.assignments = assignments('edited');
      tables.packaging_jobs[0].package_config.assignments = assignments('edited');
    }
    if (kind === 'auto_update') policy.policy_type = kind;
    if (kind === 'automatic') Object.assign(job, { is_auto_update: true });
    if (kind === 'split') Object.assign(job.package_config, { separateUpdateOnlyApp: true });
    if (kind === 'companion') Object.assign(job.package_config, { updateOnlyCompanion: true });
    if (kind === 'pending') policy.deployment_config.pendingStandard = true;
    if (kind === 'no upload') tables.upload_history.pop();
    if (kind !== 'content') card.intune_app_id = appB;
    if (kind === 'pending') {
      await request();
      expect(policy.original_upload_history_id).toBe('upload-A');
      expect(tables.packaging_jobs).toHaveLength(2);
    } else if (kind === 'later edit') {
      await check('edited', appB, 'A');
    } else await check('A', ['content', 'other name', 'companion', 'no upload'].includes(kind) ? appA : appB);
  });

function contentUpdateOfA() {
  deploy('B', 3);
  deploy('C', 4, { updateMode: 'sameApp', assignments: undefined }, appA);
}

it.each([
  ['no policy', false], ['no policy', true],
  ['null settings', false], ['null settings', true],
] as const)('builds settings and selects app B with %s (retry %s)', async (state, retry) => {
  contentUpdateOfA();
  if (state === 'no policy') tables.app_update_policies = [];
  else policy.deployment_config = null;
  if (retry) {
    installer.mockResolvedValueOnce({ ok: false, failure: { message: 'Installer unavailable' } });
    expect((await (await request()).json()).results[0].error).toBe('Installer unavailable');
    expect(tables.packaging_jobs).toHaveLength(3);
    expect(tables.app_update_policies[0].original_upload_history_id).toBe('upload-B');
  }
  await check('B', appB);
});

it('uses a content update when it is the only upload with the saved name', async () => {
  tables.upload_history = [];
  policy.original_upload_history_id = null;
  deploy('C', 3, { updateMode: 'sameApp', assignments: [] }, appA);
  const result = (await (await request()).json()).results[0];
  expect(result.success).toBe(true);
  expect(tables.packaging_jobs.at(-1)?.package_config).toMatchObject({
    assignments: assignments('A'), sourceIntuneAppId: appA,
  });
});

it('keeps the latest upload for a manual press on an automatic policy with null settings', async () => {
  contentUpdateOfA();
  Object.assign(policy, { policy_type: 'auto_update', deployment_config: null });
  const result = (await (await request()).json()).results[0];
  expect(result.success).toBe(true);
  expect(tables.packaging_jobs.at(-1)?.package_config).toMatchObject({ assignments: assignments('A'), sourceIntuneAppId: appA });
  expect(policy.original_upload_history_id).toBe('upload-C');
});

function addContent() {
  deploy('C', 7, { updateMode: 'sameApp', assignments: undefined, allowAvailableUninstall: undefined,
    requirementRules: [{ type: 'script', scriptContent: 'new' }], psadtConfig: { enabled: true } }, appA);
}

async function storeDeployedJob(job: Row) {
  await sqliteDb.jobs.create(job);
  await sqliteDb.jobs.update(job.id, { completed_at: job.completed_at, intune_app_id: job.intune_app_id });
}

async function prepareStore(store: string) {
  tables.app_update_policies = [];
  vi.stubEnv('DATABASE_MODE', store.toLowerCase());
  if (store === 'SQLite') {
    for (const job of tables.packaging_jobs) await storeDeployedJob(job);
    for (const upload of tables.upload_history) await sqliteDb.uploadHistory.create(upload);
  }
}

const enableAutomatic = () => savePolicy(new NextRequest('http://localhost/api/update-policies', {
  method: 'POST', body: JSON.stringify({ ...key, policy_type: 'auto_update' }),
}));

for (const store of ['SQLite', 'Supabase']) {
  it.each([2, 4])(`${store} restores only A's latest full settings with B deployed on day %i`, async day => {
    const settings = { assignments: assignments('new-A'), assignmentsSource: 'settings',
      categories: [{ id: 'cat', displayName: 'Office' }], allowAvailableUninstall: false,
      assignmentMigration: { carryOverAssignments: true, removeAssignmentsFromPreviousApp: false },
      relationships: [{ relationshipType: 'dependency', targetId: 'dependency' }] };
    deploy('B', day);
    const { job } = deploy('full', 3, { ...settings, intuneDisplayName: 'Old', requirementRules: [{ type: 'old' }] }, appA);
    job.install_scope = 'machine';
    deploy('companion', 5, { updateOnlyCompanion: true });
    deploy('previous', 6, { updateMode: 'sameApp', assignments: undefined, allowAvailableUninstall: undefined }, appA);
    addContent();
    await prepareStore(store);
    expect((await enableAutomatic()).status).toBe(200);
    const saved = store === 'SQLite' ? await sqliteDb.updatePolicies.getByKey(args.userId, args.tenantId, args.wingetId)
      : tables.app_update_policies[0];
    expect(saved).toMatchObject({ original_upload_history_id: 'upload-C', deployment_config: {
      ...settings, installScope: 'user', intuneDisplayName: 'Production',
      requirementRules: [{ type: 'script', scriptContent: 'new' }], psadtConfig: { enabled: true },
    } });
  });

  it.each(['full', 'explicit job'])(`${store} preserves %s behaviour`, async scenario => {
    if (scenario === 'explicit job') addContent();
    await prepareStore(store);
    if (scenario === 'explicit job') {
      const explicit = { ...args, packagingJobId: 'C' };
      const built = store === 'SQLite' ? await buildDeploymentConfigFromAdapter(sqliteDb, explicit)
        : await buildDeploymentConfigForApp(client, explicit);
      expect(built).toMatchObject({ status: 'ok', originalUploadHistoryId: 'upload-C', deploymentConfig: { assignments: [] } });
      return;
    }
    expect(await (await enableAutomatic()).json()).toMatchObject({ created: true, policy: {
      original_upload_history_id: 'upload-A',
      deployment_config: { assignments: assignments('A') },
    } });
  });

  it.each(['edited', 'cleared', 'categories only', 'second update', 'clear then update', 'missing full', 'clear without full'])(
    `${store} keeps settings saved on a content job (%s)`, async scenario => {
      const clear = scenario.includes('clear');
      const categories = clear ? [] : [{ id: 'new', displayName: 'New' }];
      const groups = clear ? [] : assignments('edited');
      const onlyCategories = scenario === 'categories only';
      const second = scenario.endsWith('update');
      const full = tables.packaging_jobs[0].package_config;
      Object.assign(full, { allowAvailableUninstallSource: 'inherited_graph', categoryIds: ['old'],
        assignedGroups: [{ groupId: 'old' }], assignmentMigration: { carryOverAssignments: true } });
      if (clear) delete full.assignments;
      if (scenario.endsWith('full')) {
        tables.packaging_jobs = [];
        tables.upload_history[0].packaging_job_id = null;
      }
      addContent();
      const content = tables.packaging_jobs.at(-1)!;
      await prepareStore(store);
      const patch = onlyCategories ? { categories } : { categories, assignments: groups, allowAvailableUninstall: false };
      if (store === 'SQLite') {
        expect(sqliteDeployedConfig.mergeFields('C', { ...args, intuneAppId: appA }, patch)).toBeTruthy();
      } else {
        content.package_config.categories = categories;
        if (!onlyCategories) {
          saveAssignmentList(content.package_config, groups);
          Object.assign(content.package_config, { allowAvailableUninstall: false, allowAvailableUninstallSource: 'explicit_settings_patch' });
        }
      }
      if (second) {
        const { job, upload } = deploy('D', 8, { updateMode: 'sameApp', assignments: undefined, allowAvailableUninstall: undefined }, appA);
        if (store === 'SQLite') {
          await storeDeployedJob(job);
          await sqliteDb.uploadHistory.create(upload);
        }
      }
      const response = await enableAutomatic();
      expect(response.status).toBe(200);
      const { policy } = await response.json();
      expect(policy.original_upload_history_id).toBe(second ? 'upload-D' : 'upload-C');
      expect(policy.deployment_config).toMatchObject({ categories, assignments: onlyCategories ? assignments('A') : groups });
      if (onlyCategories) expect(policy.deployment_config).not.toHaveProperty('allowAvailableUninstall');
      else expect(policy.deployment_config).toMatchObject({ assignmentsSource: 'settings', allowAvailableUninstall: false });
    });

  it.each(['content only', 'other app only', 'orphaned full'])(`${store} refuses unknown groups (%s)`, async scenario => {
    tables.packaging_jobs = [];
    if (scenario === 'orphaned full') tables.upload_history[0].packaging_job_id = null;
    else tables.upload_history = [];
    if (scenario === 'other app only') deploy('B', 3);
    addContent();
    await prepareStore(store);
    const response = await enableAutomatic();
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('Could not retrieve the saved deployment settings for this app. Deploy the app again, then turn on automatic updates.');
    expect(store === 'SQLite' ? await sqliteDb.updatePolicies.listAll() : tables.app_update_policies).toEqual([]);
  });

  it.each(['full', 'intermediate'])(`${store} prevents copying groups after a clear on the %s job`, async source => {
    const full = tables.packaging_jobs[0].package_config;
    full.assignmentMigration = { carryOverAssignments: true };
    if (source === 'full') saveAssignmentList(full, []);
    else {
      delete full.assignments;
      full.assignedGroups = [{ groupId: 'old' }];
      saveAssignmentList(deploy('edited', 4, { updateMode: 'sameApp' }, appA).job.package_config, []);
    }
    addContent();
    await prepareStore(store);
    const saved = (await (await enableAutomatic()).json()).policy;
    // Feed the policy from either store to the real trigger with local dispatch storage.
    const result = await new AutoUpdateTrigger(url, 'fixture').triggerAutoUpdate(saved, {
      wingetId: args.wingetId, currentVersion: '2.0', latestVersion: '3.0', currentIntuneAppId: appA,
      displayName: 'App', installerType: 'exe', installerUrl: 'https://example.test/setup.exe', installerSha256: 'a'.repeat(64),
    }, { skipRateLimits: true });
    expect(result).toMatchObject({ success: true });
    expect(tables.packaging_jobs.at(-1)?.package_config).toMatchObject({
      assignments: [], assignmentsSource: 'settings', assignmentMigration: { carryOverAssignments: false },
    });
    expect(saved.deployment_config).toMatchObject({ assignments: [], assignmentsSource: 'settings' });
  });

  it(`${store} never attaches an older marker to an unmarked list`, async () => {
    saveAssignmentList(tables.packaging_jobs[0].package_config, []);
    addContent();
    tables.packaging_jobs.at(-1)!.package_config.assignments = assignments('own');
    await prepareStore(store);
    const config = (await (await enableAutomatic()).json()).policy.deployment_config;
    expect(config.assignments).toEqual(assignments('own'));
    expect(config).not.toHaveProperty('assignmentsSource');
  });

  it(`${store} keeps a copy request distinct from a saved clear`, async () => {
    Object.assign(tables.packaging_jobs[0].package_config, { assignments: [], assignmentsSource: 'carryOver',
      assignmentMigration: { carryOverAssignments: true } });
    addContent();
    await prepareStore(store);
    const config = (await (await enableAutomatic()).json()).policy.deployment_config;
    const deployed = await readDeployedApp(store === 'SQLite' ? null : client, args.userId, args.tenantId, args.wingetId, appA);
    expect(deployed?.package_config).toMatchObject({ assignmentsSource: 'carryOver' });
    expect(config).toMatchObject({ assignments: [], assignmentMigration: { carryOverAssignments: true } });
    expect(config).not.toHaveProperty('assignmentsSource');
  });

  it(`${store} uses completion order for settings and upload order for the installer`, async () => {
    deploy('later', 3, { intuneDisplayName: 'Older name' }, appA, 9).upload.deployed_at = date(3);
    deploy('B', 5, {}, appB, 10).upload.deployed_at = date(5);
    addContent();
    await prepareStore(store);
    expect((await (await enableAutomatic()).json()).policy).toMatchObject({ original_upload_history_id: 'upload-C',
      deployment_config: { assignments: assignments('later'), intuneDisplayName: 'Production' } });
  });
}

it('refuses to save a SQLite policy when deployment history cannot be read', async () => {
  addContent();
  await prepareStore('SQLite');
  const history = vi.spyOn(sqliteDeployedConfig, 'history').mockImplementationOnce(() => { throw new Error('private'); });
  try {
    const response = await enableAutomatic();
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('private');
    expect(await sqliteDb.updatePolicies.listAll()).toEqual([]);
  } finally {
    history.mockRestore();
  }
});

it.each(['fullHistory', 'fullJob'])('does not save a policy on a %s read error', async failure => {
  addContent();
  await prepareStore('Supabase');
  fault = failure;
  expect((await enableAutomatic()).status).toBe(503);
  expect(tables.app_update_policies).toEqual([]);
});

it('returns 503 without changing SQLite policies or jobs', async () => {
  hosted.mockReturnValue(false);
  await sqliteDb.jobs.create(tables.packaging_jobs[0]);
  await sqliteDb.updatePolicies.upsert({ ...key, policy_type: 'notify' });
  const snapshot = async () => [await sqliteDb.updatePolicies.listAll(), await sqliteDb.jobs.getByStatus('deployed'),
    await sqliteDb.jobs.getByStatus('queued')];
  const before = await snapshot();
  expect((await request()).status).toBe(503);
  expect(await snapshot()).toEqual(before);
});

async function availablePolicy() {
  const response = await available(new NextRequest('http://localhost/api/updates/available'));
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.count).toBe(1);
  expect(body.updates[0].policy.id).toBe(policy.id);
  return body.updates[0].policy;
}

function unlink() {
  Object.assign(policy, { original_upload_history_id: null, policy_type: 'auto_update', consecutive_failures: 0 });
}

it.each([
  ['manual job', true], ['missing job', true], ['missing upload', true],
  ['manual job', false], ['missing job', false], ['missing upload', false],
] as const)('recovers after %s (named: %s)', async (scenario, named) => {
  if (!named) {
    delete policy.deployment_config.intuneDisplayName;
    delete tables.packaging_jobs[0].package_config.intuneDisplayName;
  }
  unlink();
  if (scenario !== 'manual job') tables.packaging_jobs = [];
  if (scenario === 'missing upload') tables.upload_history = [];
  expect((await availablePolicy()).link_action).toBe(scenario === 'manual job' ? 'reselect' : 'redeploy');

  const initial = structuredClone(tables);
  const result = (await (await request()).json()).results[0];
  if (scenario === 'manual job' || !named) {
    expect(result.success).toBe(true);
    const job = tables.packaging_jobs.find(row => row.id === result.packaging_job_id)!;
    expect(job).toMatchObject({ is_auto_update: true, auto_update_policy_id: policy.id });
    expect(parseCartUpdatePolicy(job.package_config)).toBeNull();
    // Ordinary automatic callbacks record the upload without updating the policy.
    Object.assign(job, { status: 'deployed', intune_app_id: appB, completed_at: date(4) });
    tables.upload_history.push({ user_id: key.user_id, intune_tenant_id: key.tenant_id, winget_id: key.winget_id,
      id: 'updated', packaging_job_id: job.id,
      intune_app_id: appB, deployed_at: date(4), version: '3.0' });
    expect(policy.original_upload_history_id).toBeNull();
    card.latest_version = '4.0';
    expect((await availablePolicy()).link_action).toBeUndefined();
    await new AutoUpdateTrigger(url, 'fixture').triggerAutoUpdate(structuredClone(policy) as AppUpdatePolicy, {
      wingetId: key.winget_id, currentIntuneAppId: appB, currentVersion: '3.0', latestVersion: '4.0',
      displayName: 'App', installerType: 'exe', installerUrl: 'https://example.test/setup.exe', installerSha256: 'a'.repeat(64),
    }, { skipRateLimits: true });
    expect(policy.original_upload_history_id).toBe('updated');
  } else {
    expect(result).toMatchObject({ success: false, error: 'Could not find the named Intune deployment for this update' });
    expect(tables.packaging_jobs).toHaveLength(0);
  }

  // Start again from the original failure and apply the catalog callback's policy choice.
  tables = initial;
  policy = tables.app_update_policies[0];
  const { job } = deploy('catalog', 5, { updatePolicy: 'auto_update' });
  expect(await ensureUpdatePolicy({ ...args, deployedVersion: job.version, packagingJobId: job.id,
    policyType: parseCartUpdatePolicy(job.package_config) })).toEqual({ status: 'saved' });
  expect(policy).toMatchObject({ original_upload_history_id: 'upload-catalog', is_enabled: true, policy_type: 'auto_update' });
  expect((await availablePolicy()).link_action).toBeUndefined();
});

it.each(['user_id', 'intune_tenant_id'])('ignores a reconnectable upload with another %s', async field => {
  unlink();
  Object.assign(tables.packaging_jobs[0], { is_auto_update: true, auto_update_policy_id: policy.id });
  tables.upload_history[0][field] = 'other';
  expect((await availablePolicy()).link_action).toBe('redeploy');
});

it.each(['linked', 'paused', 'disabled', 'notify', 'upload_history', 'packaging_jobs', 'recoverable'])(
  'keeps the card without a warning for %s', async scenario => {
    unlink();
    if (scenario === 'linked') policy.original_upload_history_id = 'upload-A';
    if (scenario === 'paused') policy.consecutive_failures = 3;
    if (scenario === 'disabled') policy.is_enabled = false;
    if (scenario === 'notify') policy.policy_type = 'notify';
    if (scenario === 'recoverable') Object.assign(tables.packaging_jobs[0], { is_auto_update: true, auto_update_policy_id: policy.id });
    fault = scenario;
    const fetches = vi.fn(localFetch);
    vi.stubGlobal('fetch', fetches);
    const summary = await availablePolicy();
    expect(summary.link_action).toBeUndefined();
    expect(summary).not.toHaveProperty('deployment_config');
    const reads = fetches.mock.calls.filter(([url]) => url.includes('/upload_history?'));
    // The deployment list also reads the empty page after the last upload.
    expect(reads).toHaveLength(['recoverable', 'upload_history', 'packaging_jobs'].includes(scenario) ? 3 : 2);
    expect(policy.original_upload_history_id).toBe(scenario === 'linked' ? 'upload-A' : null);
  });

it('bounds recovery reads and checks a shared policy once across cards', async () => {
  unlink();
  for (let i = 1; i < 9; i++) {
    const winget_id = 'Fixture.' + i;
    tables.app_update_policies.push({ ...policy, id: 'policy-' + i, winget_id });
    tables.update_check_results.push({ ...card, winget_id });
  }
  tables.update_check_results.push({ ...card, intune_app_id: appB });
  let active = 0;
  let peak = 0;
  let reads = 0;
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    if (!url.pathname.endsWith('/upload_history') || url.searchParams.get('limit') !== '1') return localFetch(input, init);
    reads++;
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return localFetch(input, init);
  });
  const body = await (await available(new NextRequest('http://localhost/api/updates/available'))).json();
  expect(body.count).toBe(10);
  expect(body.updates.every((update: Row) => update.policy.link_action)).toBe(true);
  expect(reads).toBe(18);
  expect(peak).toBeLessThanOrEqual(4);
});

it.each(['SQLite', 'Supabase'])('%s relinks with Notify only then Auto-update without deploying', async store => {
  unlink();
  policy.auto_update_scope = 'major';
  policy.deployment_config.categories = [{ id: 'old', displayName: 'Old' }];
  const categories = [{ id: 'new', displayName: 'New' }];
  deploy('B', 3, { categories, intuneDisplayName: 'Other name' });
  await prepareStore(store);
  if (store === 'SQLite') {
    policy = await sqliteDb.updatePolicies.upsert(policy as AppUpdatePolicy);
    await sqliteDb.updateCheckResults.upsert({ ...key, intune_app_id: appA, current_version: '2.0', latest_version: '3.0', display_name: 'App', is_critical: false });
  } else tables.app_update_policies.push(policy);
  const jobs = async () => (store === 'SQLite' ? await sqliteDb.jobs.getByUserId(key.user_id) : tables.packaging_jobs)
    .map(job => job.id).sort();
  const select = async (policy_type: string) => {
    const response = await savePolicy(new NextRequest('http://localhost/api/update-policies', {
      method: 'POST', body: JSON.stringify({ winget_id: key.winget_id, tenant_id: key.tenant_id, policy_type }),
    }));
    expect(response.status).toBe(200);
    return (await response.json()).policy;
  };
  const summary = await availablePolicy();
  expect(summary.link_action).toBe('reselect');
  for (const field of ['deployment_config', 'original_upload_history_id', 'intune_display_name', 'companion', 'display_name', 'pending_standard']) {
    expect(summary).not.toHaveProperty(field);
  }
  expect(await select('notify')).toMatchObject({ policy_type: 'notify', original_upload_history_id: null,
    auto_update_scope: 'major', deployment_config: { assignments: assignments('A'), categories: [{ id: 'old' }] } });
  expect(await jobs()).toEqual(['A', 'B']);
  expect(await select('auto_update')).toMatchObject({ policy_type: 'auto_update', original_upload_history_id: 'upload-B',
    auto_update_scope: 'major', deployment_config: { assignments: assignments('B'), categories, intuneDisplayName: 'Other name' } });
  expect(await jobs()).toEqual(['A', 'B']);
  const saved = store === 'SQLite' ? await sqliteDb.updatePolicies.getByKey(args.userId, args.tenantId, args.wingetId)
    : tables.app_update_policies[0];
  expect(saved).toMatchObject({ original_upload_history_id: 'upload-B', auto_update_scope: 'major',
    deployment_config: { assignments: assignments('B'), categories } });
  expect((await availablePolicy()).link_action).toBeUndefined();
});

it.each(['user_id', 'tenant_id', 'winget_id', 'orphaned content', 'split', 'read error'])(
  'does not recommend reselecting for %s', async scenario => {
    unlink();
    const job = tables.packaging_jobs[0];
    if (scenario === 'orphaned content') {
      job.package_config.updateMode = 'sameApp';
      delete job.package_config.assignments;
    } else if (scenario === 'split') policy.deployment_config.updateOnlyCompanion = { currentIntuneAppId: appB };
    else if (scenario === 'read error') fault = 'policySource';
    else job[scenario] = 'other';
    expect((await availablePolicy()).link_action).toBe(scenario === 'read error' ? undefined : 'redeploy');
  });

it('allows reselecting when a pending split can rebuild from a standard upload', async () => {
  unlink();
  policy.deployment_config.updateOnlyCompanion = { currentIntuneAppId: appB };
  policy.deployment_config.pendingStandard = true;
  expect((await availablePolicy()).link_action).toBe('reselect');
  expect((await (await enableAutomatic()).json()).policy.original_upload_history_id).toBe('upload-A');
});
