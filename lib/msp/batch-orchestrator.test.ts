import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';

import { buildCuratedCartItem } from '@/lib/curated-catalog/package';
import { CURATED_APPS } from '@/lib/curated-catalog/definitions';
import { releaseFixture, signedFixture } from '@/lib/curated-catalog/test-fixtures';
import { authorizeCuratedWorkflow, validateCuratedPackagingJob } from '@/lib/curated-catalog/server';
import { triggerPackagingWorkflow } from '@/lib/github-actions';
import { getLiveInstallers, normalizeInstaller } from '@/lib/manifest-api';
import { findPendingApprovalBlocks } from '@/lib/intune-approval-guard';
import { enforceQaGate, QaGateNotPassedError } from '@/lib/qa/gate';
import { loadInstallerSecurityHolds } from '@/lib/qa/installer-security-holds';
import { isQaMaintenanceMode } from '@/lib/qa/maintenance';

const { getCatalogSourceMock } = vi.hoisted(() => ({
  getCatalogSourceMock: vi.fn(),
}));

vi.mock('@/lib/catalog', () => ({ getCatalogSource: getCatalogSourceMock }));
vi.mock('@/lib/supabase', () => ({ createServerClient: vi.fn() }));
vi.mock('@/lib/db', () => ({ getDatabase: vi.fn() }));

import { queueWebhookDelivery } from '@/lib/msp/webhook-service';
import { createAuditLog } from '@/lib/audit-logger';
vi.mock('@/lib/msp/webhook-service', () => ({ queueWebhookDelivery: vi.fn() }));
vi.mock('@/lib/audit-logger', () => ({ createAuditLog: vi.fn() }));

import { createServerClient } from '@/lib/supabase';
import { getDatabase } from '@/lib/db';
import { verifyTenantConsent } from './consent-verification';
import { advanceInProgressBatches, lookupInstallerDetails, processPendingBatches } from './batch-orchestrator';

vi.mock('@/lib/installer-preflight', async original => ({
  ...await original<typeof import('@/lib/installer-preflight')>(), enforceInstallerPreflight: vi.fn(),
}));
vi.mock('@/lib/manifest-api', async original => ({
  ...await original<typeof import('@/lib/manifest-api')>(), getLiveInstallers: vi.fn(),
}));
vi.mock('@/lib/winget-dependencies', async original => ({
  ...await original<typeof import('@/lib/winget-dependencies')>(), resolveWingetPackageDependencies: async () => [],
}));
vi.mock('./consent-verification', () => ({ verifyTenantConsent: vi.fn() }));
vi.mock('@/lib/github-actions', () => ({ isGitHubActionsConfigured: () => true, triggerPackagingWorkflow: vi.fn() }));
vi.mock('@/lib/config', () => ({ getAppConfig: () => ({ app: { url: 'https://example.com' } }) }));
const envelope = vi.hoisted(() => ({}));
vi.mock('@/catalog/curated/catalog.json', () => ({ default: envelope }));
vi.mock('@/lib/intune-approval-guard', () => ({ findPendingApprovalBlocks: vi.fn(async () => []) }));
vi.mock('@/lib/qa/installer-security-holds', () => ({ loadInstallerSecurityHolds: vi.fn(async () => new Map()) }));
vi.mock('@/lib/qa/gate', async importOriginal => {
  const gate = await importOriginal<typeof import('@/lib/qa/gate')>();
  return { ...gate, enforceQaGate: vi.fn(async input => {
    if (input.sourceType === 'curated') await gate.enforceQaGate(input);
  }) };
});
vi.mock('@/lib/qa/maintenance', () => ({ isQaMaintenanceMode: vi.fn(() => false) }));

describe('lookupInstallerDetails', () => {
  it.each([
    ['Logitech.Presentation', 'user', 'machine'],
    ['AppiumDevelopers.AppiumInspector', 'machine', 'user'],
  ])('uses the reviewed run scope for %s', async (id, label, run) => {
    getCatalogSourceMock.mockReturnValue({
      getLatestVersionInstallerInfo: async () => ({ installers: [{
        Architecture: 'x64', InstallerUrl: 'https://example.com/setup.exe',
        InstallerSha256: 'A'.repeat(64), InstallerType: 'exe', Scope: label,
      }] }),
    });
    await expect(lookupInstallerDetails(id, '1', 'x64')).resolves.toMatchObject({ installer_scope: run });
  });

  it('still accepts the validated run label on an older QA row', async () => {
    const url = 'https://example.com/setup.exe';
    const hash = 'B'.repeat(64);
    getCatalogSourceMock.mockReturnValue({
      getLatestVersionInstallerInfo: async () => ({
        installer_scope: 'machine', installer_url: url, installer_sha256: hash,
        installers: [{ Architecture: 'x86', InstallerUrl: url, InstallerSha256: hash,
          InstallerType: 'exe', Scope: 'machine' }],
      }),
    });
    await expect(lookupInstallerDetails('Logitech.Presentation', '1', 'x86')).resolves.toMatchObject({
      installer_scope: 'machine', installer_url: url,
    });
  });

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

describe('batch deployments', () => {
  let dispatch: typeof triggerPackagingWorkflow;
  beforeAll(async () => {
    const actions = await vi.importActual<typeof import('@/lib/github-actions')>('@/lib/github-actions');
    dispatch = actions.triggerPackagingWorkflow;
  }, 30_000);

  function setup(minutes = 5, size = 1, batchError?: unknown, countError?: unknown) {
    const batch = { id: 'batch', status: 'in_progress', winget_id: 'Vendor.App', version: '2', architecture: 'x64', display_name: 'Browser title', concurrency_limit: size,
      started_at: new Date(Date.now() - minutes * 60_000).toISOString(), created_at: new Date(0).toISOString() };
    const items = Array.from({ length: size }, (_, i) => ({ id: String(i), tenant_id: String(i), status: 'pending' }));
    const write = vi.fn();
    const progress = vi.fn();
    const create = vi.fn(async job => job);
    const update = vi.fn();
    const get = vi.fn();
    vi.mocked(getDatabase).mockReturnValue({ jobs: { create, update }, curatedLicenceAttestations: { get } } as unknown as ReturnType<typeof getDatabase>);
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
        in: () => query, lte: () => query, lt: async () => ({ data: [] }),
        update: (value: unknown) => { (isBatch ? progress : write)(value); return query; },
        single: async () => ({ data: batch, error: batchError }), maybeSingle: async () => ({ data: { id: 1 } }),
        then: (resolve: (result: unknown) => unknown) => resolve({ data: isBatch ? [batch] : items, count: 0, error: isBatch ? null : countError }),
      };
      return query;
    } } as unknown as ReturnType<typeof createServerClient>);
    return { write, progress, create, update, batch, get };
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    vi.mocked(isQaMaintenanceMode).mockReturnValue(false);
  });

  it.each(['batch', 'count', 'webhook', 'audit'])('logs only the code for %s failures', async failure => {
    const error = { code: '42501', message: 'private@example.test tenant-secret', details: 'tenant-secret private@example.test', hint: 'private hint' };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => { errors.mockRestore(); warnings.mockRestore(); });
    if (failure === 'batch' || failure === 'count') {
      setup(5, 1, failure === 'batch' ? error : null, failure === 'count' ? error : null);
      await processPendingBatches();
    } else {
      setup(5, 0);
      if (failure === 'webhook') vi.mocked(queueWebhookDelivery).mockRejectedValueOnce(error);
      else vi.mocked(createAuditLog).mockRejectedValueOnce(error);
      await advanceInProgressBatches(new Set(['batch']));
    }
    const logs = JSON.stringify([errors.mock.calls, warnings.mock.calls]);
    expect(logs).not.toMatch(/private@example\.test|tenant-secret|private hint/);
    expect(logs).toContain('42501');
  });

  function ready(size = 1) {
    const state = setup(5, size);
    vi.mocked(verifyTenantConsent).mockResolvedValue({ verified: true });
    vi.mocked(triggerPackagingWorkflow).mockResolvedValue({ success: true, runId: 1, runUrl: 'https://example.com' });
    vi.mocked(isQaMaintenanceMode).mockReturnValue(true);
    return state;
  }

  it.each(['interrupted', 'cancelled', 'completed', 'archived', 'taken over', 'writes fail', 'lost response'])(
    'tracks a single batch dispatch: %s', async mode => {
      const { write, create, update } = ready();
      const row: Record<string, unknown> = { status: 'queued' };
      let starts = 0;
      update.mockImplementation(async (_id, patch, guards = {}) => {
        if (patch.status) {
          starts++;
          if (mode === 'writes fail') throw new Error('unavailable');
        }
        if (!Object.entries(guards).every(([key, value]) => (row[key] ?? null) === value)) return null;
        Object.assign(row, patch);
        if (mode === 'lost response' && starts === 1 && patch.status) throw new Error('response lost');
        return row;
      });
      let signalLookup!: () => void;
      const lookup = new Promise<void>(resolve => { signalLookup = resolve; });
      vi.mocked(triggerPackagingWorkflow).mockImplementationOnce(async (_, __, options) => {
        await options?.beforeDispatch?.('a'.repeat(64));
        await options?.beforeRunCapture?.();
        signalLookup();
        if (mode === 'interrupted') return new Promise(() => {});
        if (mode === 'cancelled') Object.assign(row, { status: 'cancelled', cancelled_at: 'now' });
        if (mode === 'completed') Object.assign(row, { status: 'completed', callback_run_id: '42' });
        if (mode === 'archived') row.archived_at = 'now';
        if (mode === 'taken over') row.packaging_started_at = 'new-owner';
        return { success: true, runId: 42, runUrl: 'https://example.test/42' };
      });
      const pending = processPendingBatches();
      await lookup;
      expect(triggerPackagingWorkflow).toHaveBeenCalledOnce();
      expect(write).toHaveBeenCalledWith(expect.objectContaining({
        status: 'in_progress', packaging_job_id: create.mock.calls[0][0].id,
      }));
      if (mode === 'interrupted') {
        expect(row).toMatchObject({ status: 'packaging', packaging_started_at: expect.any(String) });
        return;
      }
      expect(await pending).toMatchObject({ itemsStarted: 1, errors: [] });
      expect(write).toHaveBeenCalledTimes(1);
      if (mode === 'writes fail') {
        expect(starts).toBe(3);
        expect(row).toEqual({ status: 'queued' });
      } else if (mode === 'lost response') {
        expect(starts).toBeGreaterThan(1);
        expect(row.github_run_id).toBe('42');
      } else {
        expect(row.status).toBe(['cancelled', 'completed'].includes(mode) ? mode : 'packaging');
        expect(row.github_run_id).toBeUndefined();
        if (mode === 'taken over') expect(row.packaging_started_at).toBe('new-owner');
      }
    },
  );

  function curated(appId = 'winscp', size = 1, withdrawn = false) {
    const state = ready(size);
    const app = CURATED_APPS.find(a => a.id === appId)!;
    const release = releaseFixture(app);
    const fixture = signedFixture([release], withdrawn ? [release.id] : []);
    Object.assign(envelope, fixture.envelope);
    vi.stubEnv('CURATED_CATALOG_PUBLIC_KEYS', JSON.stringify(fixture.keys));
    Object.assign(state.batch, { winget_id: app.packageId.toLowerCase(), architecture: app.architecture,
      version: release.candidate.version });
    return { ...state, app, release };
  }

  it.each([
    ['Rakuten.Viber', 'wix', 'user', '/qn /norestart'],
    ['Vendor.App', 'msi', 'machine', '/qn /norestart ALLUSERS=1'],
  ] as const)('dispatches the expected MSI scope and switches for %s', async (wingetId, installerType, scope, switches) => {
    const { batch, create } = ready();
    batch.winget_id = wingetId;
    batch.version = '29.11.0.0';
    const installer = {
      Architecture: 'x64', InstallerType: installerType, Scope: 'machine',
      InstallerUrl: 'https://example.com/setup.msi', InstallerSha256: 'A'.repeat(64),
    } as const;
    getCatalogSourceMock.mockReturnValue({
      getAppDescription: async () => 'App',
      getLatestVersionInstallerInfo: async () => ({ installers: [installer] }),
    });
    vi.mocked(getLiveInstallers).mockResolvedValueOnce([normalizeInstaller(installer, wingetId)]);
    vi.mocked(triggerPackagingWorkflow).mockImplementationOnce((inputs, _, options) => dispatch(inputs, {
      token: 'test', owner: 'example', repo: 'public', workflowsRepo: 'private', workflowFile: 'package.yml', ref: 'main',
    }, { ...options, skipRunCapture: true }));
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', send);

    expect(await processPendingBatches()).toMatchObject({ itemsStarted: 1, errors: [] });
    expect(send).toHaveBeenCalledTimes(1);
    const { client_payload: payload } = JSON.parse(String(send.mock.calls[0][1]?.body));
    expect(payload.app.wingetId).toBe(wingetId);
    expect(payload.config.installScope).toBe(scope);
    expect(payload.installer.silentSwitches).toBe(switches);
    expect(create.mock.calls[0][0].install_command).toBe(switches);
    if (scope === 'user') {
      expect(JSON.parse(payload.config.psadtConfig).installCommand || '').not.toContain('ALLUSERS=1');
    }
  });

  it('dispatches signed defaults that pass workflow and stored job authorization', async () => {
    const { app, release, batch, create } = curated();
    expect(await processPendingBatches()).toMatchObject({ itemsStarted: 1, errors: [] });
    expect(getCatalogSourceMock).not.toHaveBeenCalled();
    expect(findPendingApprovalBlocks).toHaveBeenCalledWith({ tenantId: '0',
      wingetIds: [app.packageId, batch.winget_id] }, expect.anything());
    const provenance = { sourceType: 'curated', curatedReleaseId: release.id, qaOverride: false };
    expect(enforceQaGate).toHaveBeenCalledWith(expect.objectContaining(provenance));
    const job = create.mock.calls[0][0];
    expect(job).toMatchObject({ winget_id: app.packageId, display_name: app.name, publisher: app.publisher,
      architecture: 'x86', package_config: { curatedSettingsMode: 'tested-defaults' } });
    const { psadtConfig } = buildCuratedCartItem(app, release);
    expect(job.package_config.psadtConfig).toEqual(psadtConfig);
    await expect(validateCuratedPackagingJob(job)).resolves.toBeUndefined();
    const [inputs] = vi.mocked(triggerPackagingWorkflow).mock.calls[0];
    expect(inputs).toMatchObject(provenance);
    expect(JSON.parse(inputs.psadtConfig!)).toEqual(psadtConfig);
    await expect(authorizeCuratedWorkflow(inputs)).resolves.toMatchObject({ release: { id: release.id } });
  });

  it.each([['version', '999', /verification|withdrawn/i], ['architecture', 'x64', /architecture/i]] as const)(
    'fails an unapproved %s without a WinGet fallback', async (key, value, message) => {
      const { batch, create, write } = curated();
      batch[key] = value;
      expect(await processPendingBatches()).toMatchObject({ itemsStarted: 0, errors: [] });
      expect(write).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', error_message: expect.stringMatching(message) }));
      expect(create).not.toHaveBeenCalled();
      expect(getCatalogSourceMock).not.toHaveBeenCalled();
    });

  it.each(['withdrawn', 'expired'])('fails a curated item when the release or catalog is %s', async reason => {
    const { create, write } = curated('winscp', 1, reason === 'withdrawn');
    if (reason === 'expired') vi.useFakeTimers().setSystemTime(Date.now() + 2 * 86_400_000);
    expect(await processPendingBatches()).toMatchObject({ itemsStarted: 0, errors: [] });
    expect(write).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed', error_message: expect.stringContaining(reason),
    }));
    expect(create).not.toHaveBeenCalled();
    expect(getCatalogSourceMock).not.toHaveBeenCalled();
  });

  it('skips only the unlicensed tenant and records the other acceptance', async () => {
    const { get, create, write, app } = curated('acrobat-reader', 2);
    get.mockResolvedValueOnce(null).mockResolvedValueOnce({ attestation_id: app.licenceAttestation!.id,
      attestation_version: app.licenceAttestation!.version, accepted_by_user_id: 'admin' });
    expect(await processPendingBatches()).toMatchObject({ itemsStarted: 1, errors: [] });
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ status: 'skipped', error_message: expect.stringMatching(/accept/) }));
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({ tenant_id: '1', package_config: {
      curatedLicenceAcceptance: { acceptedByUserId: 'admin', attestationId: app.licenceAttestation!.id } } });
  });

  it('respects a curated security hold even during maintenance', async () => {
    const { create, write, release, app } = curated();
    vi.mocked(loadInstallerSecurityHolds).mockResolvedValueOnce(new Map([[release.installerSha256,
      { nextCheckAt: '', reason: 'reputation', malicious: 1 }]]));
    expect(await processPendingBatches()).toMatchObject({ itemsStarted: 0, errors: [] });
    expect(write).toHaveBeenCalledWith(expect.objectContaining({
      status: 'skipped',
      error_message: `Installer reputation is not verified clean for ${app.packageId} ${release.candidate.version} (${app.architecture}). This deployment was skipped and will not start automatically. Create a new batch deployment once the check passes, or choose another version.`,
    }));
    expect(create).not.toHaveBeenCalled();
  });

  it.each(['missing', 'reputation'] as const)('explains how to retry a skipped WinGet item (%s)', async reason => {
    const { write, create } = ready();
    vi.mocked(isQaMaintenanceMode).mockReturnValue(false);
    const error = new QaGateNotPassedError({
      wingetId: 'Vendor.App', version: '2', architecture: 'x64',
      installerSha256: 'A'.repeat(64), packageProfileSha256: '', reason,
    });
    vi.mocked(enforceQaGate).mockRejectedValueOnce(error);
    expect(await processPendingBatches()).toMatchObject({ itemsStarted: 0, errors: [] });
    expect(write).toHaveBeenCalledWith(expect.objectContaining({
      status: 'skipped',
      error_message: `${error.message}. This deployment was skipped and will not start automatically. Create a new batch deployment once the check passes, or choose another version.`,
    }));
    expect(create).not.toHaveBeenCalled();
  });

  it('skips the item and cancels its job when reputation blocks dispatch', async () => {
    const { write, create } = ready();
    const error = new QaGateNotPassedError({
      wingetId: 'Vendor.App', version: '2', architecture: 'x64',
      installerSha256: 'A'.repeat(64), packageProfileSha256: '', reason: 'reputation',
    });
    vi.mocked(triggerPackagingWorkflow).mockRejectedValueOnce(error);
    expect(await processPendingBatches()).toMatchObject({ itemsStarted: 0, errors: [] });
    const message = `${error.message}. This deployment was skipped and will not start automatically. Create a new batch deployment once the check passes, or choose another version.`;
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ status: 'skipped', error_message: message }));
    expect(getDatabase().jobs.update).toHaveBeenCalledWith(create.mock.calls[0][0].id, expect.objectContaining({
      status: 'cancelled', status_message: 'Skipped because a required check has not passed', error_message: message,
    }));
  });

  it('keeps WinGet history, description and maintenance override', async () => {
    const { create } = ready();
    expect(await processPendingBatches()).toMatchObject({ itemsStarted: 1, errors: [] });
    expect(create.mock.calls[0][0]).toMatchObject({ publisher: null, uninstall_command: '',
      package_config: { wingetId: 'Vendor.App', installerUrl: 'https://example.com/test.exe', description: 'App' } });
    expect(vi.mocked(triggerPackagingWorkflow).mock.calls[0][0]).toMatchObject({ qaOverride: true });
  });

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
