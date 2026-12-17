import { NextRequest } from 'next/server';

const {
  parseAccessTokenMock,
  getServerClientOrNullMock,
  resolveTargetTenantIdMock,
  getServicePrincipalTokenMock,
} = vi.hoisted(() => ({
  parseAccessTokenMock: vi.fn(),
  getServerClientOrNullMock: vi.fn(),
  resolveTargetTenantIdMock: vi.fn(),
  getServicePrincipalTokenMock: vi.fn(),
}));

vi.mock('@/lib/auth-utils', () => ({
  parseAccessToken: parseAccessTokenMock,
}));

vi.mock('@/lib/supabase', () => ({
  getServerClientOrNull: getServerClientOrNullMock,
}));

vi.mock('@/lib/msp/tenant-resolution', () => ({
  resolveTargetTenantId: resolveTargetTenantIdMock,
}));

vi.mock('@/lib/intune/graph-client', () => ({
  getServicePrincipalToken: getServicePrincipalTokenMock,
}));

import { GET } from '@/app/api/intune/categories/route';

const tenantId = 'private-tenant-id';
const userId = 'private-user-id';
const graphToken = 'private-graph-token';

function createRequest() {
  return new NextRequest('http://localhost:3000/api/intune/categories', {
    headers: { Authorization: 'Bearer mock-token' },
  });
}

describe('GET /api/intune/categories', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    parseAccessTokenMock.mockResolvedValue({ userId, tenantId });
    getServerClientOrNullMock.mockReturnValue(null);
    getServicePrincipalTokenMock.mockResolvedValue(graphToken);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('returns 403 with admin consent guidance when the token is null', async () => {
    getServicePrincipalTokenMock.mockResolvedValue(null);

    const response = await GET(createRequest());

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'Unable to obtain a Microsoft Graph token. Please run admin consent again for IntuneGet in this tenant.',
    });
  });

  it.each([401, 403])('returns 403 with consent guidance when Graph returns %i', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response('private Graph error body', { status })
    ));
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await GET(createRequest());

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'Microsoft Graph denied access to Intune app categories. Verify the Intune app permissions and run admin consent again for IntuneGet in this tenant.',
    });
    expect(logError.mock.calls).toEqual([[{ errorClass: 'Error', graphStatus: status }]]);
  });

  it('returns the generic 500 and logs only the error class when the status is unknown', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(
      new TypeError(`Request failed for ${tenantId}, ${userId} and ${graphToken}`)
    ));
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await GET(createRequest());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to fetch Intune app categories' });
    expect(logError.mock.calls).toEqual([[{ errorClass: 'TypeError' }]]);
    expect(JSON.stringify(logError.mock.calls)).not.toContain(graphToken);
    expect(JSON.stringify(logError.mock.calls)).not.toContain(tenantId);
    expect(JSON.stringify(logError.mock.calls)).not.toContain(userId);
  });

  it('returns categories and their count on success', async () => {
    const categories = [{ id: 'category-1', displayName: 'Productivity' }];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ value: categories })));

    const response = await GET(createRequest());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ categories, count: 1 });
  });
});
