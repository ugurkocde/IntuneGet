import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CURATED_APPS } from '@/lib/curated-catalog/definitions';

/**
 * Every route that writes to a tenant must refuse a signed-in user of that
 * tenant who has neither an administrator role nor membership of the deployer
 * group, and must do so before it writes or sends anything.
 */

const TENANT = 'aaaaaaaa-0000-4000-8000-00000000000a';
const OTHER_TENANT = 'eeeeeeee-0000-4000-8000-00000000000e';
const CUSTOMER = 'ffffffff-0000-4000-8000-00000000000f';
const USER = 'bbbbbbbb-0000-4000-8000-00000000000b';
const ID = 'cccccccc-0000-4000-8000-00000000000c';
const ADMIN = '62e90394-69f5-4237-9190-012177145e10';

const state = vi.hoisted(() => ({
  hosted: true,
  user: {} as Record<string, unknown>,
  tables: {} as Record<string, unknown>,
  /** Every write, job lookup result use, Graph token or request that happened. */
  effects: [] as string[],
}));

vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: async () => state.user }));
vi.mock('@/lib/supabase', () => {
  const client = () => ({
    rpc: async (name: string) => { state.effects.push(`rpc ${name}`); return { data: null, error: null }; },
    from: (table: string) => {
      const result = () => ({ data: state.tables[table] ?? null, error: null });
      const query: Record<string, unknown> = {
        single: async () => result(),
        maybeSingle: async () => result(),
        then: (resolve: (value: unknown) => unknown) => Promise.resolve(result()).then(resolve),
      };
      for (const name of ['select', 'eq', 'in', 'is', 'order', 'limit']) query[name] = () => query;
      for (const name of ['insert', 'update', 'upsert', 'delete']) {
        query[name] = () => { state.effects.push(`${name} ${table}`); return query; };
      }
      return query;
    },
  });
  return {
    isSupabaseServerConfigured: () => state.hosted,
    createServerClient: client,
    getServerClientOrNull: () => (state.hosted ? client() : null),
  };
});
vi.mock('@/lib/db', () => {
  const policy = { id: 'policy', tenant_id: 'aaaaaaaa-0000-4000-8000-00000000000a', policy_type: 'notify', updated_at: '2026-01-01T00:00:00Z' };
  const reads: Record<string, unknown> = {
    'jobs.getById': { id: 'job', tenant_id: 'aaaaaaaa-0000-4000-8000-00000000000a', status: 'awaiting_qa' },
    'updatePolicies.getById': policy,
  };
  const database = new Proxy({}, {
    get: (_target, area: string) => new Proxy({}, {
      get: (_inner, method: string) => async () => {
        const key = `${area}.${method}`;
        if (key in reads) return reads[key];
        state.effects.push(key);
        return null;
      },
    }),
  });
  return { getDatabase: () => database, isSqliteMode: () => !state.hosted, getDatabaseMode: () => (state.hosted ? 'supabase' : 'sqlite') };
});
vi.mock('@/lib/db/sqlite', () => ({
  sqliteManualMappings: {
    save: async () => { state.effects.push('mappings.save'); return { record: {}, updated: false }; },
    delete: async () => { state.effects.push('mappings.delete'); return true; },
  },
}));
vi.mock('@/lib/auto-update/sqlite', () => ({
  runSqliteUpdateCheck: async () => { state.effects.push('sqlite update check'); return {}; },
}));
vi.mock('@/lib/intune/graph-client', () => ({
  getServicePrincipalToken: async () => { state.effects.push('graph token'); return null; },
  invalidateServicePrincipalToken: vi.fn(),
}));
vi.mock('@/lib/audit-logger', () => ({ createAuditLog: async () => { state.effects.push('audit log'); } }));

type Handler = (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>;
interface GatedRoute {
  route: string;
  method: 'POST' | 'PATCH' | 'DELETE';
  load: () => Promise<unknown>;
  body?: unknown;
  query?: string;
  modes?: Array<'hosted' | 'sqlite'>;
}

const licensed = CURATED_APPS.find((app) => app.licenceAttestation)!;
const claim = { discoveredAppId: 'app', discoveredAppName: 'App', wingetPackageId: 'Vendor.App' };
const batch = { winget_id: 'Vendor.App', display_name: 'App', version: '1', tenant_ids: [TENANT] };
const sccmImport = {
  migrationName: 'Migration', fileType: 'json',
  fileContent: JSON.stringify([{ ci_id: 1, localizedDisplayName: 'App' }]),
};
const GATED: GatedRoute[] = [
  { route: 'package', method: 'POST', load: () => import('./package/route'), body: { items: [{ id: '1', wingetId: 'Vendor.App' }] } },
  { route: 'package/skip-security-check', method: 'POST', load: () => import('./package/skip-security-check/route'), body: { jobId: ID, confirmed: true }, modes: ['hosted'] },
  { route: 'updates/trigger', method: 'POST', load: () => import('./updates/trigger/route'), body: { winget_id: 'Vendor.App', tenant_id: TENANT }, modes: ['hosted'] },
  { route: 'updates/refresh', method: 'POST', load: () => import('./updates/refresh/route'), body: {}, modes: ['sqlite'] },
  { route: 'update-policies', method: 'POST', load: () => import('./update-policies/route'), body: { winget_id: 'Vendor.App', tenant_id: TENANT, policy_type: 'notify' } },
  { route: 'update-policies/[id]', method: 'PATCH', load: () => import('./update-policies/[id]/route'), body: { is_enabled: true } },
  { route: 'intune/apps/[id]/settings', method: 'PATCH', load: () => import('./intune/apps/[id]/settings/route'), body: { wingetId: 'Vendor.App' } },
  { route: 'intune/apps/[id]/paired-settings', method: 'PATCH', load: () => import('./intune/apps/[id]/paired-settings/route'), body: { wingetId: 'Vendor.App' } },
  { route: 'intune/esp-profiles/add-app', method: 'POST', load: () => import('./intune/esp-profiles/add-app/route'), body: { intuneAppId: ID, espProfileIds: [ID] }, modes: ['hosted'] },
  { route: 'intune/claim', method: 'POST', load: () => import('./intune/claim/route'), body: claim },
  { route: 'intune/claim', method: 'PATCH', load: () => import('./intune/claim/route'), body: { claimId: ID, status: 'deployed' } },
  { route: 'mappings', method: 'POST', load: () => import('./mappings/route'), body: claim },
  { route: 'mappings', method: 'DELETE', load: () => import('./mappings/route'), query: `?id=${ID}` },
  {
    route: 'curated-catalog/attestations', method: 'POST', load: () => import('./curated-catalog/attestations/route'),
    body: { appId: licensed.id, attestationId: licensed.licenceAttestation!.id, attestationVersion: licensed.licenceAttestation!.version, accepted: true },
  },
  { route: 'curated-catalog/settings-verification', method: 'POST', load: () => import('./curated-catalog/settings-verification/route'), body: { items: [] } },
  { route: 'msp/batch-deployments', method: 'POST', load: () => import('./msp/batch-deployments/route'), body: batch, modes: ['hosted'] },
  { route: 'sccm/import', method: 'POST', load: () => import('./sccm/import/route'), body: sccmImport, modes: ['hosted'] },
  { route: 'sccm/match', method: 'POST', load: () => import('./sccm/match/route'), body: { migrationId: ID }, modes: ['hosted'] },
  { route: 'sccm/match', method: 'PATCH', load: () => import('./sccm/match/route'), body: { appId: ID, wingetPackageId: 'Vendor.App' }, modes: ['hosted'] },
  { route: 'sccm/migrate', method: 'POST', load: () => import('./sccm/migrate/route'), body: { migrationId: ID, appIds: [ID] }, query: '?action=execute', modes: ['hosted'] },
  { route: 'sccm/migrate', method: 'PATCH', load: () => import('./sccm/migrate/route'), body: { appId: ID }, modes: ['hosted'] },
  { route: 'sccm/migrations', method: 'POST', load: () => import('./sccm/migrations/route'), body: { name: 'Migration' }, modes: ['hosted'] },
  { route: 'sccm/migrations', method: 'PATCH', load: () => import('./sccm/migrations/route'), body: { id: ID, name: 'Renamed' }, modes: ['hosted'] },
  { route: 'sccm/migrations', method: 'DELETE', load: () => import('./sccm/migrations/route'), query: `?id=${ID}`, modes: ['hosted'] },
];
const CASES = GATED.flatMap((entry) => (entry.modes ?? ['hosted', 'sqlite'] as const).map((mode) => ({ ...entry, mode })));

async function call(entry: GatedRoute, body = entry.body, headers: Record<string, string> = {}) {
  const handler = ((await entry.load()) as Record<string, Handler>)[entry.method];
  const request = new NextRequest(`https://example.test/api/${entry.route}${entry.query ?? ''}`, {
    method: entry.method,
    headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return handler(request, { params: Promise.resolve({ id: ID }) });
}

const signIn = (tenantId: string, ...directoryRoles: string[]) => {
  state.user = { userId: USER, tenantId, userEmail: 'person@example.test', userName: null, directoryRoles };
};

beforeEach(() => {
  state.hosted = true;
  state.effects = [];
  state.tables = {
    tenant_consent: { tenant_id: TENANT },
    app_update_policies: { id: ID, tenant_id: TENANT, policy_type: 'notify', updated_at: '2026-01-01T00:00:00Z' },
    msp_user_memberships: {
      msp_organization_id: 'org', role: 'owner', access_mode: 'full', msp_organizations: { primary_tenant_id: TENANT },
    },
    msp_organizations: { primary_tenant_id: TENANT },
    msp_managed_tenants: [{ id: 'row', tenant_id: TENANT, display_name: 'Home' }],
    msp_batch_deployments: { id: 'batch' },
    sccm_migrations: { id: ID, name: 'Migration', status: 'ready' },
    sccm_apps: { id: ID, migration_id: ID, display_name: 'App', match_status: 'matched' },
  };
  signIn(TENANT);
  vi.stubEnv('INTUNEGET_DEPLOYER_GROUP_ID', '');
  vi.stubGlobal('fetch', async (url: string) => { state.effects.push(`fetch ${url}`); throw new Error('offline'); });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('routes that change a tenant', () => {
  it.each(CASES)('$method $route ($mode) refuses a user without a deploy role', async (entry) => {
    state.hosted = entry.mode === 'hosted';
    const response = await call(entry);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'DEPLOY_ROLE_REQUIRED' });
    expect(state.effects).toEqual([]);
  });

  it('refuses a stored SQLite policy of another tenant', async () => {
    state.hosted = false;
    signIn(OTHER_TENANT, ADMIN);
    const response = await call(GATED.find((entry) => entry.route === 'update-policies/[id]')!);
    expect(response.status).toBe(403);
    expect(state.effects).toEqual([]);
  });
});

describe('batch deployments and the primary tenant', () => {
  const batchRoute = GATED.find((entry) => entry.route === 'msp/batch-deployments')!;

  it.each([TENANT, TENANT.toUpperCase()])('refuses a member from another tenant for %s', async (tenantId) => {
    signIn(OTHER_TENANT, ADMIN);
    const response = await call(batchRoute, { ...batch, tenant_ids: [CUSTOMER, tenantId] });
    expect(response.status).toBe(403);
    expect(state.effects).toEqual([]);
  });

  it("allows an administrator of the primary tenant", async () => {
    signIn(TENANT, ADMIN);
    expect((await call(batchRoute)).status).toBe(200);
    expect(state.effects).toContain('insert msp_batch_deployments');
  });

  it('still allows customer tenants without a directory role', async () => {
    signIn(OTHER_TENANT);
    state.tables.msp_managed_tenants = [{ id: 'row', tenant_id: CUSTOMER, display_name: 'Customer' }];
    expect((await call(batchRoute, { ...batch, tenant_ids: [CUSTOMER] })).status).toBe(200);
  });

  it('refuses when the organization cannot be read', async () => {
    signIn(TENANT, ADMIN);
    state.tables.msp_organizations = null;
    expect((await call(batchRoute)).status).toBe(500);
    expect(state.effects).toEqual([]);
  });
});

/** Write handlers that stay open to every user or use another check, with the reason. */
const OPEN: Record<string, string> = {
  'apps/[id]/rate POST': "The user's own rating.",
  'auth/track-signin POST': 'Counts sign-ins.',
  'auth/verify-consent POST': 'Checks consent and caches the answer.',
  'community/detection-feedback POST': "The user's own feedback.",
  'community/suggestions POST': "The user's own suggestion.",
  'community/suggestions/[id]/vote POST': "The user's own vote.",
  'community/suggestions/[id]/vote DELETE': "The user's own vote.",
  'cron/qa-dispatch POST': 'Needs the cron secret.',
  'cron/qa-enqueue POST': 'Needs the cron secret.',
  'curated-catalog/verification-profile POST': 'Needs the operator token.',
  'custom-apps POST': "Stores the user's own saved app. Deploying it goes through the package route.",
  'custom-apps DELETE': "Removes the user's own saved app.",
  'diagnostics/page-error POST': 'Logs a browser error.',
  'intune/apps/deployed/config DELETE': "Stops tracking the user's own deployment. Changes nothing in Intune.",
  'intune/unmanaged-apps POST': 'Returns statistics. POST carries the filter.',
  'msp/batch-deployments/[id] DELETE': 'Needs the batch_deploy MSP role. Only stops work.',
  'msp/invitations POST': 'Needs the invite_members MSP role.',
  'msp/invitations PATCH': 'Needs the invite_members MSP role.',
  'msp/invitations DELETE': 'Needs the invite_members MSP role.',
  'msp/invitations/accept POST': "Changes the user's own membership.",
  'msp/members/[id] PATCH': 'Needs the change_roles MSP role.',
  'msp/members/[id] DELETE': 'Needs the remove_members MSP role.',
  'msp/organization POST': 'Creates an organization. Its primary tenant stays behind the deploy role.',
  'msp/tenants POST': 'Needs the manage_tenants MSP role. The customer approves the link.',
  'msp/tenants DELETE': 'Needs the manage_tenants MSP role. Only removes access.',
  'msp/tenants/[id]/consent-url POST': 'Needs the manage_tenants MSP role. Returns a link.',
  'msp/tenants/consent-approval POST': 'Needs an administrator role of the customer tenant.',
  'msp/webhooks POST': 'Needs the manage_policies MSP role.',
  'msp/webhooks/[id] PUT': 'Needs the manage_policies MSP role.',
  'msp/webhooks/[id] DELETE': 'Needs the manage_policies MSP role.',
  'msp/webhooks/[id]/test POST': 'Needs the manage_policies MSP role.',
  'notifications/mark-all-read POST': "The user's own notifications.",
  'notifications/mark-read POST': "The user's own notifications.",
  'notifications/preferences PUT': "The user's own preferences.",
  'package/callback POST': 'Needs the callback signature.',
  'package/cancel POST': "Only stops the user's own job.",
  'package/cleanup POST': 'Needs the cleanup secret.',
  'package/clear-history POST': "Only archives the user's own finished jobs.",
  'package/esp-lease POST': 'Needs the callback signature.',
  'packager/esp-lease POST': 'Needs the packager key.',
  'packager/jobs POST': 'Needs the packager key.',
  'packager/jobs PATCH': 'Needs the packager key.',
  'packager/jobs DELETE': 'Needs the packager key.',
  'profile/image PUT': "The user's own picture.",
  'profile/image DELETE': "The user's own picture.",
  'qa/live/frame POST': 'Needs the ingest secret.',
  'qa/live/frame DELETE': 'Needs the ingest secret.',
  'qa/live/session POST': 'Needs a signed request.',
  'qa/live/session/frame POST': 'Needs a signed request.',
  'qa/live/session/frame DELETE': 'Needs a signed request.',
  'revalidate/apps POST': 'Needs the callback signature.',
  'stats/track-signin POST': 'Counts sign-ins.',
  'tenant/deployer-group PUT': 'Needs an administrator role. Membership of the group is not enough.',
  'tenant/deployer-group DELETE': 'Needs an administrator role. Membership of the group is not enough.',
  'update-policies/[id] DELETE': "Only stops the user's own policy.",
  'updates/available PATCH': "Hides or shows updates in the user's own list.",
  'user/settings PATCH': "The user's own settings.",
  'webhooks POST': "The user's own webhooks.",
  'webhooks/[id] PUT': "The user's own webhooks.",
  'webhooks/[id] DELETE': "The user's own webhooks.",
  'webhooks/[id]/test POST': "The user's own webhooks.",
  'webhooks/github POST': 'Needs the GitHub signature.',
};

describe('coverage of write routes', () => {
  const root = join(process.cwd(), 'app/api');
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /^route\.[jt]sx?$/.test(name) ? [path] : [];
  });
  const sources = files(root).map((file) => ({
    route: relative(root, file).replace(/\\/g, '/').replace(/\/route\.[jt]sx?$/, ''),
    source: readFileSync(file, 'utf8'),
  }));

  it('knows every write handler under app/api', () => {
    const found = sources.flatMap(({ route, source }) =>
      [...source.matchAll(/^export\s+(?:async\s+)?(?:function|const|let|var)\s+(POST|PUT|PATCH|DELETE)\b/gm)]
        .map((match) => `${route} ${match[1]}`));
    const known = [...GATED.map((entry) => `${entry.route} ${entry.method}`), ...Object.keys(OPEN)];
    expect(found.sort()).toEqual(known.sort());
  });

  it('has no handler exported in a form the scan above cannot read', () => {
    const hidden = sources.filter(({ source }) =>
      /^export\s*(?:\*|\{[^}]*\b(?:POST|PUT|PATCH|DELETE)\b|(?:const|let|var)\s*[{[])/m.test(source));
    expect(hidden.map(({ route }) => route)).toEqual([]);
  });
});
