import { describe, expect, it, vi } from 'vitest';

const { getCatalogSourceMock } = vi.hoisted(() => ({
  getCatalogSourceMock: vi.fn(),
}));

vi.mock('@/lib/catalog', () => ({ getCatalogSource: getCatalogSourceMock }));
vi.mock('@/lib/supabase', () => ({ createServerClient: vi.fn() }));
vi.mock('@/lib/db', () => ({ getDatabase: vi.fn() }));

import { createServerClient } from '@/lib/supabase';
import { getDatabase } from '@/lib/db';
import { verifyTenantConsent } from './consent-verification';
import { advanceInProgressBatches, lookupInstallerDetails, processPendingBatches } from './batch-orchestrator';

vi.mock('./consent-verification', () => ({ verifyTenantConsent: vi.fn() }));
vi.mock('@/lib/github-actions', () => ({ isGitHubActionsConfigured: () => true, triggerPackagingWorkflow: vi.fn() }));
vi.mock('@/lib/config', () => ({ getAppConfig: () => ({ app: { url: 'https://example.com' } }) }));
vi.mock('@/lib/qa/gate', () => ({ enforceQaGate: vi.fn() }));
vi.mock('@/lib/qa/maintenance', () => ({ isQaMaintenanceMode: () => false }));

describe('lookupInstallerDetails', () => {
  it('selects the requested architecture from PascalCase installer JSON', async () => {
    getCatalogSourceMock.mockReturnValue({
      getLatestVersionInstallerInfo: vi.fn().mockResolvedValue({
        installer_url: 'https://example.com/arm64.exe',
        installer_sha256: 'A'.repeat(64),
        installer_type: 'exe',
        installers: [
          {
            Architecture: 'arm64',
            InstallerUrl: 'https://example.com/arm64.exe',
            InstallerSha256: 'A'.repeat(64),
            InstallerType: 'exe',
            Scope: 'machine',
          },
          {
            Architecture: 'x64',
            InstallerUrl: 'https://example.com/x64.exe',
            InstallerSha256: 'B'.repeat(64),
            InstallerType: 'exe',
            Scope: 'machine',
          },
        ],
      }),
    });

    await expect(lookupInstallerDetails('Example.App', '1.0.0', 'x64')).resolves.toMatchObject({
      architecture: 'x64',
      installer_url: 'https://example.com/x64.exe',
      installer_sha256: 'B'.repeat(64),
    });
  });
});

describe('batch consent checks', () => {
  function setup(minutes = 5, size = 1) {
    const batch = { id: 'batch', winget_id: 'Vendor.App', version: '2', concurrency_limit: size,
      started_at: new Date(Date.now() - minutes * 60_000).toISOString(), created_at: new Date(0).toISOString() };
    const items = Array.from({ length: size }, (_, i) => ({ id: String(i), tenant_id: String(i), status: 'pending' }));
    const write = vi.fn();
    const progress = vi.fn();
    const create = vi.fn();
    vi.mocked(getDatabase).mockReturnValue({ jobs: { create } } as unknown as ReturnType<typeof getDatabase>);
    vi.mocked(verifyTenantConsent).mockReset().mockResolvedValue({ verified: false, error: 'network_error' });
    getCatalogSourceMock.mockReturnValue({
      getAppDescription: async () => 'App',
      getLatestVersionInstallerInfo: async () => ({ installers: [{ Architecture: 'x64',
        InstallerUrl: 'https://example.com/test.exe', InstallerSha256: 'A'.repeat(64), InstallerType: 'exe', Scope: 'machine' }] }),
    });
    vi.mocked(createServerClient).mockReturnValue({ from(table: string) {
      const isBatch = table === 'msp_batch_deployments';
      const query = {
        select: () => query, order: () => query, limit: () => query, eq: () => query,
        lt: async () => ({ data: [] }),
        update: (value: unknown) => { (isBatch ? progress : write)(value); return query; },
        single: async () => ({ data: batch }),
        then: (resolve: (result: unknown) => unknown) => resolve({ data: isBatch ? [batch] : items, count: 0 }),
      };
      return query;
    } } as unknown as ReturnType<typeof createServerClient>);
    return { write, progress, create };
  }

  it('leaves a transient failure pending until the next cron invocation', async () => {
    const { write, create, progress } = setup();
    const result = await processPendingBatches();
    expect(result).toMatchObject({ itemsStarted: 0, errors: [] });
    expect(write).not.toHaveBeenCalled();
    const recovery = await advanceInProgressBatches(result.deferredBatchIds);
    expect(recovery).toMatchObject({ batchesCompleted: 0, itemsStarted: 0, errors: [] });
    expect(progress).toHaveBeenCalledWith({ completed_tenants: 0, failed_tenants: 0 });
    expect(verifyTenantConsent).toHaveBeenCalledTimes(1);
    await advanceInProgressBatches();
    expect(verifyTenantConsent).toHaveBeenCalledTimes(2);
    expect(write).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('fails after an hour from batch start', async () => {
    const { write } = setup(60);
    await advanceInProgressBatches();
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed',
      error_message: 'Microsoft could not be reached to check tenant consent. Try the deployment again.' }));
  });

  it.each([5, 65])('stops after two network errors at %i minutes', async minutes => {
    const { write, create } = setup(minutes, 3);
    await advanceInProgressBatches();
    expect(verifyTenantConsent).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(minutes >= 60 ? 2 : 0);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ['consent_not_granted', 'Tenant consent not granted or revoked'],
    ['insufficient_intune_permissions', 'Tenant consent not granted or revoked'],
    ['missing_credentials', 'Server credentials are unavailable. Contact support.'],
  ] as const)('reports %s immediately', async (error, error_message) => {
    const { write } = setup();
    vi.mocked(verifyTenantConsent).mockResolvedValue({ verified: false, error });
    await processPendingBatches();
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', error_message }));
  });
});
