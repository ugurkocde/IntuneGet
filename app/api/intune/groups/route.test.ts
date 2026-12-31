import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GET } from './route';

const mocks = vi.hoisted(() => ({
  parseAccessToken: vi.fn(),
  getServerClientOrNull: vi.fn(),
  resolveTargetTenantId: vi.fn(),
  getServicePrincipalToken: vi.fn(),
  getEntraIDGroups: vi.fn(),
}));

vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: mocks.parseAccessToken }));
vi.mock('@/lib/supabase', () => ({ getServerClientOrNull: mocks.getServerClientOrNull }));
vi.mock('@/lib/msp/tenant-resolution', () => ({ resolveTargetTenantId: mocks.resolveTargetTenantId }));
vi.mock('@/lib/intune/graph-client', () => ({ getServicePrincipalToken: mocks.getServicePrincipalToken }));
vi.mock('@/lib/intune-api', () => ({ getEntraIDGroups: mocks.getEntraIDGroups }));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.parseAccessToken.mockResolvedValue({ userId: 'admin', tenantId: 'home' });
  mocks.getServerClientOrNull.mockReturnValue(null);
  mocks.getServicePrincipalToken.mockResolvedValue('graph-token');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('resolves IDs in the selected tenant and omits groups Graph cannot read', async () => {
  const found = 'aaaaaaaa-1111-4111-8111-111111111111';
  const forbidden = 'bbbbbbbb-1111-4111-8111-111111111111';
  const missing = 'cccccccc-1111-4111-8111-111111111111';
  const consent = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    single: vi.fn().mockResolvedValue({ data: { is_active: true }, error: null }),
  };
  mocks.getServerClientOrNull.mockReturnValue({ from: () => consent });
  mocks.resolveTargetTenantId.mockResolvedValue({ tenantId: 'customer', errorResponse: null });
  const lookup = vi.fn(async (url: string) => {
    if (url.includes(found)) return Response.json({ id: found, displayName: 'Current name' });
    return new Response(null, { status: url.includes(forbidden) ? 403 : 404 });
  });
  vi.stubGlobal('fetch', lookup);
  const query = new URLSearchParams({ ids: [found.toUpperCase(), forbidden, missing].join(',') });

  const response = await GET(new NextRequest(`http://localhost/api/intune/groups?${query}`, {
    headers: { Authorization: 'Bearer fixture-token', 'X-MSP-Tenant-Id': 'customer' },
  }));

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ names: { [found]: 'Current name' } });
  expect(mocks.resolveTargetTenantId).toHaveBeenCalledWith(expect.objectContaining({
    userId: 'admin', tokenTenantId: 'home', requestedTenantId: 'customer',
  }));
  expect(mocks.getServicePrincipalToken).toHaveBeenCalledWith('customer');
  expect(lookup).toHaveBeenCalledTimes(3);
  for (const id of [found, forbidden, missing]) {
    expect(lookup).toHaveBeenCalledWith(
      `https://graph.microsoft.com/v1.0/groups/${id}?$select=id,displayName`,
      expect.objectContaining({ headers: { Authorization: 'Bearer graph-token' } }),
    );
  }
  expect(mocks.getEntraIDGroups).not.toHaveBeenCalled();
});

it('continues to return group search results', async () => {
  const groups = [{ id: 'group', displayName: 'Finance' }];
  mocks.getEntraIDGroups.mockResolvedValue(groups);

  const response = await GET(new NextRequest('http://localhost/api/intune/groups?search=Finance'));

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ groups, count: 1 });
  expect(mocks.getEntraIDGroups).toHaveBeenCalledWith('graph-token', 'Finance');
});

it.each([
  [Object.assign(new Error('PrivateSearch'), { status: 400 }), 400],
  [new TypeError('PrivateSearch'), 'TypeError'],
])('logs only the status or error name on failure (%s)', async (error, detail) => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.getEntraIDGroups.mockRejectedValue(error);

  const response = await GET(new NextRequest('http://localhost/api/intune/groups?search=PrivateSearch'));

  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'Failed to fetch groups' });
  expect(log.mock.calls).toEqual([['Failed to fetch groups', detail]]);
});

it('does not log failures after the client disconnects', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.getEntraIDGroups.mockRejectedValue(new Error('Disconnected'));

  await GET(new NextRequest('http://localhost/api/intune/groups', { signal: AbortSignal.abort() }));

  expect(log).not.toHaveBeenCalled();
});
