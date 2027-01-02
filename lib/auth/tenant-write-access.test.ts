import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GLOBAL_ADMINISTRATOR_ROLE, INTUNE_ADMINISTRATOR_ROLE, PRIVILEGED_ROLE_ADMINISTRATOR_ROLE } from './directory-roles';

const state = vi.hoisted(() => ({
  supabase: true,
  row: { data: null, error: null } as { data: { group_id: string; group_name: string } | null; error: unknown },
  lookups: [] as unknown[][],
  token: 'app-token' as string | null,
}));
vi.mock('@/lib/supabase', () => ({
  isSupabaseServerConfigured: () => state.supabase,
  createServerClient: () => ({
    from: (table: string) => {
      const query = {
        select: () => query,
        eq: (column: string, value: unknown) => { state.lookups.push([table, column, value]); return query; },
        maybeSingle: async () => state.row,
      };
      return query;
    },
  }),
}));
vi.mock('@/lib/intune/graph-client', () => ({
  getServicePrincipalToken: async () => state.token,
  invalidateServicePrincipalToken: vi.fn(),
}));

import { requireTenantWriteAccess } from './tenant-write-access';

const TENANT = 'aaaaaaaa-0000-4000-8000-00000000000a';
const USER = 'bbbbbbbb-0000-4000-8000-00000000000b';
const GROUP = 'cccccccc-0000-4000-8000-00000000000c';
const ENV_GROUP = 'dddddddd-0000-4000-8000-00000000000d';
const fetchMock = vi.fn();
const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

const check = (directoryRoles: string[] | undefined, tenantId = TENANT, userId = USER) =>
  requireTenantWriteAccess({
    user: { userId, tenantId: TENANT, userEmail: 'person@example.test', userName: null, directoryRoles },
    authHeader: 'Bearer user-token',
    tenantId,
  });
const members = (...ids: string[]) => fetchMock.mockResolvedValue(Response.json({ value: ids.map((id) => ({ id })) }));
const chooseGroup = () => { state.row = { data: { group_id: GROUP, group_name: 'Deployers' }, error: null }; };

beforeEach(() => {
  state.supabase = true;
  state.row = { data: null, error: null };
  state.lookups = [];
  state.token = 'app-token';
  fetchMock.mockReset().mockRejectedValue(new Error('unexpected request'));
  warn.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('INTUNEGET_DEPLOYER_GROUP_ID', '');
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function expectRefused(response: Awaited<ReturnType<typeof check>>, reason: string) {
  expect(response?.status).toBe(403);
  expect(response?.headers.get('Cache-Control')).toBe('no-store');
  const body = await response!.json();
  expect(body).toMatchObject({ code: 'DEPLOY_ROLE_REQUIRED', error: expect.any(String) });
  expect(body.message).toContain('Intune Administrator');
  expect(body.message).toContain('Settings');
  expect(body.message).toContain('sign in again');
  expect(body.message).not.toMatch(/[\u2013\u2014]| - /);
  expect(warn.mock.calls).toEqual([['[deploy-access-denied]', { reason }]]);
}
async function expectUnavailable(response: Awaited<ReturnType<typeof check>>) {
  expect(response?.status).toBe(503);
  expect(response?.headers.get('Cache-Control')).toBe('no-store');
  expect(await response!.json()).toMatchObject({ code: 'DEPLOY_ACCESS_UNAVAILABLE', retryable: true });
  expect(warn.mock.calls).toEqual([['[deploy-access-denied]', { reason: 'lookup_failed' }]]);
}

describe('requireTenantWriteAccess', () => {
  it.each([GLOBAL_ADMINISTRATOR_ROLE, PRIVILEGED_ROLE_ADMINISTRATOR_ROLE, INTUNE_ADMINISTRATOR_ROLE])(
    'allows role %s without any group lookup, even when the database is down', async (role) => {
      state.row = { data: null, error: { code: '42P01' } };
      expect(await check([role])).toBeNull();
      expect(state.lookups).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
    });

  it('refuses a user without a role', async () => expectRefused(await check([]), 'no_role'));
  it('refuses an unrelated role', async () =>
    expectRefused(await check(['11111111-2222-4333-8444-555555555555']), 'no_role'));

  it('refuses a user whose roles are unknown', async () => {
    fetchMock.mockResolvedValue(Response.json({ value: [{ id: 'unreadable' }] }));
    await expectRefused(await check(undefined), 'role_unknown');
  });

  it('allows a group member and asks Graph with the app token', async () => {
    chooseGroup();
    members(USER.toUpperCase());
    expect(await check([])).toBeNull();
    expect(state.lookups).toEqual([['tenant_deployer_groups', 'tenant_id', TENANT]]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(decodeURIComponent(url)).toBe(
      `https://graph.microsoft.com/v1.0/groups/${GROUP}/transitiveMembers/microsoft.graph.user?$filter=id eq '${USER}'&$count=true&$select=id`);
    expect(init.headers).toEqual({ Authorization: 'Bearer app-token', ConsistencyLevel: 'eventual' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('allows a group member whose roles are unknown', async () => {
    chooseGroup();
    fetchMock.mockImplementation(async (url: string) => url.includes('/me/memberOf/')
      ? new Response(null, { status: 403 }) : Response.json({ value: [{ id: USER }] }));
    expect(await check(undefined)).toBeNull();
  });

  it('refuses a non member', async () => {
    chooseGroup();
    members();
    await expectRefused(await check([]), 'no_role');
  });

  it('does not accept a row for somebody else', async () => {
    chooseGroup();
    members(GROUP);
    await expectRefused(await check([]), 'no_role');
  });

  it('treats a deleted group as no membership', async () => {
    chooseGroup();
    fetchMock.mockResolvedValue(new Response(null, { status: 404 }));
    await expectRefused(await check([]), 'no_role');
  });

  it.each([401, 403, 429, 500])('refuses when Graph answers %i', async (status) => {
    chooseGroup();
    fetchMock.mockResolvedValue(new Response(null, { status }));
    await expectUnavailable(await check([]));
  });

  it('refuses when Graph cannot be reached, answers nonsense or no token is available', async () => {
    chooseGroup();
    await expectUnavailable(await check([]));
    warn.mockClear();
    fetchMock.mockResolvedValue(Response.json({}));
    await expectUnavailable(await check([]));
    warn.mockClear();
    members(USER);
    state.token = null;
    await expectUnavailable(await check([]));
  });

  it('refuses when the database fails', async () => {
    state.row = { data: null, error: { code: '42P01' } };
    await expectUnavailable(await check([]));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('prefers the group from the environment and needs no database for it', async () => {
    chooseGroup();
    state.supabase = false;
    vi.stubEnv('INTUNEGET_DEPLOYER_GROUP_ID', ` ${ENV_GROUP} `);
    members(USER);
    expect(await check([])).toBeNull();
    expect(fetchMock.mock.calls[0][0]).toContain(`/groups/${ENV_GROUP}/`);
    expect(state.lookups).toEqual([]);
  });

  it('refuses without a database and without a group from the environment', async () => {
    state.supabase = false;
    await expectRefused(await check([]), 'no_role');
  });

  it('never puts an id that is not a UUID into a Graph address', async () => {
    vi.stubEnv('INTUNEGET_DEPLOYER_GROUP_ID', 'x/owners');
    await expectUnavailable(await check([]));
    warn.mockClear();
    vi.stubEnv('INTUNEGET_DEPLOYER_GROUP_ID', ENV_GROUP);
    await expectUnavailable(await check([], TENANT, "x' or id ne '"));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('recognises the own tenant in a different letter case', async () =>
    expectRefused(await check([], TENANT.toUpperCase()), 'no_role'));

  it('leaves another tenant to the MSP role check', async () => {
    expect(await check([], GROUP)).toBeNull();
    expect(state.lookups).toEqual([]);
  });
});
