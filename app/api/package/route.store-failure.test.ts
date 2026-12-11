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
  parseAccessToken: async () => ({ userId: 'user-1', tenantId: 'tenant-1', userEmail: 'user@example.test' }),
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
      jobs: { create: mocks.createJob, update: mocks.updateJob },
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
