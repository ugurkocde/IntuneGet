import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';

const mocks = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  createJob: vi.fn(),
  updateJob: vi.fn(),
  createHistory: vi.fn(),
  acquireGraphToken: vi.fn(),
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
vi.mock('@/lib/db', () => ({ getDatabase: mocks.getDatabase, isSqliteMode: () => false }));
vi.mock('@/lib/supabase', () => ({
  createServerClient: () => undefined,
  isSupabaseServerConfigured: () => false,
  getServerClientOrNull: () => null,
}));

import { GET, POST } from './route';

const CATALOG_NAME = 'Mozilla Firefox';

function storeItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'store-1',
    addedAt: '2026-12-11T00:00:00Z',
    appSource: 'store',
    wingetId: '9NZVDKPMR9RD',
    packageIdentifier: '9NZVDKPMR9RD',
    displayName: CATALOG_NAME,
    publisher: 'Mozilla',
    version: 'latest',
    installExperience: 'user',
    ...overrides,
  };
}

function win32Item(overrides: Record<string, unknown> = {}) {
  return {
    id: 'win32-1',
    addedAt: '2026-12-11T00:00:00Z',
    appSource: 'win32',
    wingetId: 'Mozilla.Firefox',
    displayName: CATALOG_NAME,
    publisher: 'Mozilla',
    version: '1.0.0',
    architecture: 'x64',
    installScope: 'machine',
    installerType: 'exe',
    installerUrl: 'https://example.test/setup.exe',
    installerSha256: 'a'.repeat(64),
    installCommand: '/S',
    uninstallCommand: '/U',
    detectionRules: [],
    psadtConfig: { ...DEFAULT_PSADT_CONFIG },
    ...overrides,
  };
}

const post = (items: unknown[]) => POST(new NextRequest('https://fixture.invalid/api/package', {
  method: 'POST',
  headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
  body: JSON.stringify({ items }),
}));

describe('POST /api/package custom Intune app name (#2162)', () => {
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
    graphFetch.mockResolvedValue(new Response(JSON.stringify({ id: 'app-1' }), { status: 201 }));
    vi.stubGlobal('fetch', graphFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const graphCreateBody = () => {
    const call = graphFetch.mock.calls.find(([url, init]) =>
      String(url).endsWith('/deviceAppManagement/mobileApps') && init?.method === 'POST');
    expect(call).toBeDefined();
    return JSON.parse(String(call![1].body));
  };

  it('keeps the catalog name in Intune when no custom name is set', async () => {
    const response = await post([storeItem()]);
    expect(response.status).toBe(200);
    expect(graphCreateBody().displayName).toBe(CATALOG_NAME);
  });

  it('keeps the catalog name in Intune when the custom name is blank', async () => {
    const response = await post([storeItem({ intuneDisplayName: '   ' })]);
    expect(response.status).toBe(200);
    expect(graphCreateBody().displayName).toBe(CATALOG_NAME);
    expect(mocks.createJob.mock.calls[0][0].package_config).not.toHaveProperty('intuneDisplayName');
  });

  it('sends a valid trimmed custom name as the Intune app displayName only', async () => {
    const response = await post([storeItem({ intuneDisplayName: '  Update Only - Mozilla Firefox  ' })]);
    expect(response.status).toBe(200);
    expect(graphCreateBody().displayName).toBe('Update Only - Mozilla Firefox');
    // Package identity and history stay keyed by the catalog entry and app id.
    const job = mocks.createJob.mock.calls[0][0];
    expect(job.display_name).toBe(CATALOG_NAME);
    expect(job.winget_id).toBe('9NZVDKPMR9RD');
    expect(job.package_config.intuneDisplayName).toBe('Update Only - Mozilla Firefox');
    expect(mocks.createHistory).toHaveBeenCalledWith(expect.objectContaining({
      intune_app_id: 'app-1',
      winget_id: '9NZVDKPMR9RD',
    }));
  });

  it.each([
    'Fire\u202Efox-private-marker',
    '\nprivate-marker',
    `private-marker${'x'.repeat(300)}`,
    'private-marker\u200B',
    42,
  ])('rejects an invalid custom name before any side effect without echoing it: %j', async (intuneDisplayName) => {
    const response = await post([storeItem({ intuneDisplayName })]);
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(JSON.parse(text).error).toBe('Invalid custom Intune app name');
    expect(text).not.toContain('private-marker');
    expect(mocks.getDatabase).not.toHaveBeenCalled();
    expect(mocks.acquireGraphToken).not.toHaveBeenCalled();
    expect(graphFetch).not.toHaveBeenCalled();
  });

  it('rejects a custom name for Win32 packages, whose display name is also the packaging identity', async () => {
    const response = await post([win32Item({ intuneDisplayName: 'Update Only - Mozilla Firefox' })]);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('Custom Intune app names are currently available for Microsoft Store apps only');
    expect(mocks.getDatabase).not.toHaveBeenCalled();
    expect(graphFetch).not.toHaveBeenCalled();
  });
});

describe('GET /api/package?scope=tenant custom Intune app name (#2162)', () => {
  it('does not show a proposed custom name to other users of the tenant', async () => {
    const getByTenantId = vi.fn().mockResolvedValue([{
      id: 'job-1', user_id: 'user-2', status: 'failed', winget_id: '9NZVDKPMR9RD', display_name: CATALOG_NAME,
      package_config: { ...storeItem({ intuneDisplayName: 'Hidden Proposed Name' }) },
    }]);
    mocks.getDatabase.mockReturnValue({ jobs: { getByTenantId } });
    const res = await GET(new NextRequest('https://fixture.invalid/api/package?scope=tenant', {
      headers: { Authorization: 'Bearer fixture' },
    }));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('Hidden Proposed Name');
    const body = JSON.parse(text);
    expect(body.jobs[0].package_config.displayName).toBe(CATALOG_NAME);
    expect(body.jobs[0].package_config).not.toHaveProperty('intuneDisplayName');
  });

  it('keeps the custom name on the caller\'s own jobs so a retry from All activity keeps it', async () => {
    const getByTenantId = vi.fn().mockResolvedValue([
      { id: 'job-own', user_id: 'user-1', status: 'failed', winget_id: '9NZVDKPMR9RD', display_name: CATALOG_NAME,
        package_config: { ...storeItem({ intuneDisplayName: 'Own Custom Name' }) } },
      { id: 'job-other', user_id: 'user-2', status: 'failed', winget_id: '9NZVDKPMR9RD', display_name: CATALOG_NAME,
        package_config: { ...storeItem({ intuneDisplayName: 'Other Custom Name' }) } },
    ]);
    mocks.getDatabase.mockReturnValue({ jobs: { getByTenantId } });
    const res = await GET(new NextRequest('https://fixture.invalid/api/package?scope=tenant', {
      headers: { Authorization: 'Bearer fixture' },
    }));
    const body = await res.json();
    const byId = Object.fromEntries(body.jobs.map((j: { id: string }) => [j.id, j]));
    expect(byId['job-own'].package_config.intuneDisplayName).toBe('Own Custom Name');
    expect(byId['job-other'].package_config).not.toHaveProperty('intuneDisplayName');
  });
});
