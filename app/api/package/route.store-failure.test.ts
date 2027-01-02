import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  createJob: vi.fn(),
  updateJob: vi.fn(),
  createHistory: vi.fn(),
  acquireGraphToken: vi.fn(),
  addAppToEspProfile: vi.fn(),
}));

vi.mock('@/lib/auth-utils', () => ({
  parseAccessToken: async () => ({ userId: 'user-1', tenantId: 'tenant-1', userEmail: 'user@example.test', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] }),
}));
vi.mock('@/lib/msp/tenant-resolution', () => ({
  resolveTargetTenantId: async () => ({ tenantId: 'tenant-1', errorResponse: null }),
}));
vi.mock('@/lib/msp/consent-cache', () => ({ checkStoredConsent: async () => true }));
vi.mock('@/lib/msp/consent-verification', () => ({ verifyTenantConsent: async () => ({ verified: true }) }));
vi.mock('@/lib/intune-approval-guard', () => ({ findPendingApprovalBlocks: async () => [] }));
vi.mock('@/lib/graph-token', () => ({ acquireGraphToken: mocks.acquireGraphToken }));
vi.mock('@/lib/esp-api', () => ({ addAppToEspProfile: mocks.addAppToEspProfile }));
vi.mock('@/lib/intune-icon', () => ({ fetchIconAsBase64: async () => undefined }));
vi.mock('@/lib/db', () => ({ getDatabase: mocks.getDatabase, isSqliteMode: () => false }));
vi.mock('@/lib/supabase', () => ({
  createServerClient: () => undefined,
  isSupabaseServerConfigured: () => false,
  getServerClientOrNull: () => null,
}));

import { POST } from './route';

function storeItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'store-1',
    addedAt: '2026-12-11T00:00:00Z',
    appSource: 'store',
    wingetId: '9NZVDKPMR9RD',
    packageIdentifier: '9NZVDKPMR9RD',
    displayName: 'Mozilla Firefox',
    publisher: 'Mozilla',
    version: 'latest',
    installExperience: 'user',
    ...overrides,
  };
}

const post = (items: unknown[]) => POST(new NextRequest('https://fixture.invalid/api/package', {
  method: 'POST',
  headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
  body: JSON.stringify({ items }),
}));

const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status });

describe('POST /api/package Store failure response (#2237)', () => {
  const graphFetch = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getDatabase.mockReturnValue({
      jobs: { create: mocks.createJob, update: mocks.updateJob, getUnresolvedStoreJob: async () => null },
      uploadHistory: { create: mocks.createHistory },
    });
    mocks.createJob.mockImplementation(async (data: Record<string, unknown>) => ({ ...data, created_at: '2026-12-11T00:00:00Z' }));
    mocks.updateJob.mockResolvedValue({});
    mocks.createHistory.mockResolvedValue({});
    mocks.acquireGraphToken.mockResolvedValue({ accessToken: 'graph-token' });
    graphFetch.mockReset();
    vi.stubGlobal('fetch', graphFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the error code and failed job id when the create call is rejected', async () => {
    graphFetch.mockResolvedValue(json({ error: { message: 'Forbidden' } }, 403));
    const response = await post([storeItem()]);
    const body = await response.json();
    const jobId = mocks.createJob.mock.calls[0][0].id;
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0]).toMatchObject({ wingetId: '9NZVDKPMR9RD', code: 'STORE_APP_CREATE_FAILED', jobId });
    // The recorded job carries the structured permission indicator for a confirmed Graph 403.
    expect(mocks.updateJob).toHaveBeenCalledWith(jobId, expect.objectContaining({
      status: 'failed', error_code: 'STORE_APP_CREATE_FAILED', error_category: 'permission',
    }));
  });

  it('returns the error code and failed job id when the app was created but assigning failed', async () => {
    graphFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (String(url).endsWith('/deviceAppManagement/mobileApps') && init?.method === 'POST') return json({ id: 'app-1' }, 201);
      if (String(url).includes('publishingState')) return json({ publishingState: 'published' }, 200);
      return json({ error: { message: 'Server error' } }, 500);
    });
    const response = await post([storeItem({ assignments: [{ type: 'allDevices', intent: 'required' }] })]);
    const body = await response.json();
    const jobId = mocks.createJob.mock.calls[0][0].id;
    expect(body.errors[0]).toMatchObject({ code: 'STORE_APP_ASSIGN_FAILED', jobId });
    expect(mocks.updateJob).toHaveBeenCalledWith(jobId, expect.objectContaining({ error_category: 'intune_api' }));
  });

  it('leaves a token failure uncoded so the cart can retry it', async () => {
    mocks.acquireGraphToken.mockRejectedValue(new Error('no token'));
    const response = await post([storeItem()]);
    const body = await response.json();
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0].code).toBeUndefined();
    expect(body.errors[0].jobId).toBeUndefined();
    expect(mocks.createJob).not.toHaveBeenCalled();
    expect(graphFetch).not.toHaveBeenCalled();
  });

  it('never returns the upstream token failure text', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.acquireGraphToken.mockRejectedValue(new Error('AADSTS7000215 tenant 11111111-2222-3333-4444-555555555555 client secret rejected'));
    const response = await post([storeItem()]);
    const text = JSON.stringify(await response.json());
    expect(text).not.toContain('AADSTS');
    expect(text).not.toContain('11111111-2222-3333-4444-555555555555');
    expect(text).toContain('Could not get access to your Intune tenant');
  });

  it.each([
    ['create', [] as unknown[], 'STORE_APP_CREATE_FAILED'],
    ['assign', [{ type: 'allDevices', intent: 'required' }], 'STORE_APP_ASSIGN_FAILED'],
  ])('never returns or saves the Graph response body when %s fails', async (_step, assignments, code) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const secret = 'tenant 11111111-2222-3333-4444-555555555555 request-id=private-fixture';
    graphFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (String(url).endsWith('/deviceAppManagement/mobileApps') && init?.method === 'POST') {
        return code === 'STORE_APP_CREATE_FAILED' ? json({ error: { message: secret } }, 403) : json({ id: 'app-1' }, 201);
      }
      if (String(url).includes('publishingState')) return json({ publishingState: 'published' }, 200);
      return json({ error: { message: secret } }, 403);
    });
    const response = await post([storeItem({ assignments })]);
    const body = await response.json();
    const jobId = mocks.createJob.mock.calls[0][0].id;
    expect(body.errors[0]).toMatchObject({ code, jobId });
    expect(JSON.stringify(body)).not.toContain('private-fixture');
    expect(JSON.stringify(body)).not.toContain('11111111-2222-3333-4444-555555555555');
    const saved = mocks.updateJob.mock.calls.find(([, fields]) => fields.status === 'failed')![1];
    expect(saved.error_message).not.toContain('private-fixture');
    expect(saved.error_message).not.toContain('403');
    expect(saved.error_message).toContain('Intune');
    // The structured permission category survives the fixed message.
    expect(saved.error_category).toBe('permission');
    expect(body.errors[0].error).toBe(saved.error_message);
  });

  it('names the cart item on every Store error so the cart marks only that item', async () => {
    graphFetch.mockResolvedValue(json({ error: { message: 'Forbidden' } }, 403));
    const system = storeItem({ id: 'store-system', installExperience: 'system' });
    const user = storeItem({ id: 'store-user', installExperience: 'user' });
    const body = await (await post([user, system])).json();
    expect(body.errors.map((entry: { itemId: string }) => entry.itemId).sort()).toEqual(['store-system', 'store-user']);

    mocks.acquireGraphToken.mockRejectedValue(new Error('no token'));
    const tokenBody = await (await post([user])).json();
    expect(tokenBody.errors[0].itemId).toBe('store-user');
  });

  it('writes status deployed plus warnings when only the ESP profile step fails', async () => {
    graphFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (String(url).endsWith('/deviceAppManagement/mobileApps') && init?.method === 'POST') return json({ id: 'app-1' }, 201);
      return json({ publishingState: 'published' }, 200);
    });
    mocks.addAppToEspProfile.mockRejectedValue(new Error('403'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await post([storeItem({ espProfiles: [{ id: 'esp-1', displayName: 'Default ESP' }] })]);
    const body = await response.json();
    expect(body.errors).toBeUndefined();
    const jobId = mocks.createJob.mock.calls[0][0].id;
    expect(mocks.updateJob).toHaveBeenCalledWith(jobId, expect.objectContaining({
      status: 'deployed',
      intune_app_id: 'app-1',
      warnings: [expect.stringContaining('Enrollment Status Page')],
    }));
    expect(mocks.updateJob.mock.calls.some(([, fields]) => fields.status === 'failed')).toBe(false);
  });
});
