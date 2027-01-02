import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INTUNE_ADMINISTRATOR_ROLE } from '@/lib/auth/directory-roles';

const TENANT = 'aaaaaaaa-0000-4000-8000-00000000000a';
const USER = 'bbbbbbbb-0000-4000-8000-00000000000b';
const GROUP = 'cccccccc-0000-4000-8000-00000000000c';
const state = vi.hoisted(() => ({
  user: null as Record<string, unknown> | null,
  supabase: true,
  row: null as { group_id: string; group_name: string } | null,
  error: null as unknown,
  writes: [] as unknown[][],
}));
vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: async () => state.user }));
vi.mock('@/lib/intune/graph-client', () => ({
  getServicePrincipalToken: async (tenant: string) => `token-for-${tenant}`,
  invalidateServicePrincipalToken: vi.fn(),
}));
vi.mock('@/lib/supabase', () => ({
  isSupabaseServerConfigured: () => state.supabase,
  createServerClient: () => ({
    from: (table: string) => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: state.row, error: state.error }) }) }),
      upsert: async (row: unknown, options: unknown) => { state.writes.push([table, 'upsert', row, options]); return { error: state.error }; },
      delete: () => ({ eq: async (column: string, value: string) => { state.writes.push([table, 'delete', column, value]); return { error: state.error }; } }),
    }),
  }),
}));

import { DELETE, GET, PUT } from './route';

const fetchMock = vi.fn();
const request = (method: string, body?: unknown) => new NextRequest('https://example.test/api/tenant/deployer-group', {
  method, headers: { Authorization: 'Bearer token', 'X-MSP-Tenant-Id': GROUP },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const signIn = (...directoryRoles: string[]) => {
  state.user = { userId: USER, tenantId: TENANT, userEmail: 'person@example.test', userName: null, directoryRoles };
};
const graphGroup = (extra: Record<string, unknown> = {}) => fetchMock.mockResolvedValue(Response.json({
  id: GROUP, displayName: 'App Deployers', securityEnabled: true, groupTypes: [], ...extra,
}));

beforeEach(() => {
  signIn(INTUNE_ADMINISTRATOR_ROLE);
  state.supabase = true;
  state.row = null;
  state.error = null;
  state.writes = [];
  fetchMock.mockReset().mockRejectedValue(new Error('unexpected request'));
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('INTUNEGET_DEPLOYER_GROUP_ID', '');
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('GET /api/tenant/deployer-group', () => {
  it('needs a sign-in', async () => {
    state.user = null;
    for (const call of [GET(request('GET')), PUT(request('PUT', { groupId: GROUP })), DELETE(request('DELETE'))]) {
      expect((await call).status).toBe(401);
    }
  });

  it('describes an administrator, a member and everybody else', async () => {
    state.row = { group_id: GROUP, group_name: 'App Deployers' };
    const group = { id: GROUP, name: 'App Deployers' };
    expect(await (await GET(request('GET'))).json()).toEqual(
      { canDeploy: true, isAdministrator: true, group, managedByEnvironment: false, configurable: true });

    signIn();
    fetchMock.mockResolvedValueOnce(Response.json({ value: [{ id: USER }] }));
    expect(await (await GET(request('GET'))).json()).toMatchObject({ canDeploy: true, isAdministrator: false, group });
    fetchMock.mockResolvedValueOnce(Response.json({ value: [] }));
    expect(await (await GET(request('GET'))).json()).toMatchObject({ canDeploy: false, isAdministrator: false, group });
  });

  it('reports a group from the environment, and a failed lookup as unavailable', async () => {
    state.supabase = false;
    vi.stubEnv('INTUNEGET_DEPLOYER_GROUP_ID', GROUP);
    expect(await (await GET(request('GET'))).json()).toMatchObject(
      { group: { id: GROUP, name: null }, managedByEnvironment: true, configurable: false });
    signIn();
    expect((await GET(request('GET'))).status).toBe(503);
  });
});

describe('changing the deployer group', () => {
  it("stores the name Graph returns for the caller's own tenant", async () => {
    graphGroup();
    const response = await PUT(request('PUT', { groupId: GROUP.toUpperCase(), groupName: 'Forged' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ group: { id: GROUP, name: 'App Deployers' } });
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe(`Bearer token-for-${TENANT}`);
    expect(state.writes).toEqual([['tenant_deployer_groups', 'upsert', expect.objectContaining({
      tenant_id: TENANT, group_id: GROUP, group_name: 'App Deployers', updated_by_user_id: USER,
    }), { onConflict: 'tenant_id' }]]);
  });

  it('removes the group', async () => {
    expect((await DELETE(request('DELETE'))).status).toBe(200);
    expect(state.writes).toEqual([['tenant_deployer_groups', 'delete', 'tenant_id', TENANT]]);
  });

  it('refuses a member of the deployer group', async () => {
    signIn();
    state.row = { group_id: GROUP, group_name: 'App Deployers' };
    fetchMock.mockImplementation(async () => Response.json({ value: [{ id: USER }] }));
    expect(await (await GET(request('GET'))).json()).toMatchObject({ canDeploy: true });
    expect((await PUT(request('PUT', { groupId: GROUP }))).status).toBe(403);
    expect((await DELETE(request('DELETE'))).status).toBe(403);
    expect(state.writes).toEqual([]);
  });

  it.each([
    ['a Microsoft 365 group', { groupTypes: ['Unified'] }],
    ['a dynamic group', { groupTypes: ['DynamicMembership'] }],
    ['a distribution group', { securityEnabled: false }],
  ])('refuses %s', async (_name, extra) => {
    graphGroup(extra);
    expect((await PUT(request('PUT', { groupId: GROUP }))).status).toBe(400);
    expect(state.writes).toEqual([]);
  });

  it('refuses an unknown or malformed group and a missing id', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 404 }));
    expect((await PUT(request('PUT', { groupId: GROUP }))).status).toBe(404);
    expect((await PUT(request('PUT', { groupId: '../users' }))).status).toBe(404);
    expect((await PUT(request('PUT', {}))).status).toBe(400);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(state.writes).toEqual([]);
  });

  it('answers 409 when the environment names the group and 503 without a database', async () => {
    vi.stubEnv('INTUNEGET_DEPLOYER_GROUP_ID', GROUP);
    expect((await PUT(request('PUT', { groupId: GROUP }))).status).toBe(409);
    expect((await DELETE(request('DELETE'))).status).toBe(409);
    vi.stubEnv('INTUNEGET_DEPLOYER_GROUP_ID', '');
    state.supabase = false;
    expect((await PUT(request('PUT', { groupId: GROUP }))).status).toBe(503);
    expect((await DELETE(request('DELETE'))).status).toBe(503);
    expect(state.writes).toEqual([]);
  });

  it('answers 503 when Graph or the database fails', async () => {
    expect((await PUT(request('PUT', { groupId: GROUP }))).status).toBe(503);
    graphGroup();
    state.error = { code: '42P01' };
    expect((await PUT(request('PUT', { groupId: GROUP }))).status).toBe(503);
    expect((await DELETE(request('DELETE'))).status).toBe(503);
  });
});
