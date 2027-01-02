import { onTestFinished } from 'vitest';
import { NextRequest } from 'next/server';
import { STALE_JOB_TIMEOUT_MINUTES } from '@/lib/stale-jobs';
import type { PackagingJob } from '@/lib/db/types';
import { storeJobBlocksRepeat } from '@/lib/store-deploy-recovery';
import { buildCartItemRequirementRules } from '@/lib/requirement-rules';
import { buildStoredJobWorkflowInputs } from '@/lib/auto-update/stored-job-workflow-inputs';
import { WorkflowDispatchRateLimitError, WorkflowDispatchUnconfirmedError } from '@/lib/workflow-dispatch-rate-limit';
import { CATALOG_DESCRIPTION_BATCH_DEADLINE_MS } from '@/lib/catalog-description';

const {
  getDatabaseMock,
  getLatestDeployedMock,
  hasX64OnlyDeploymentMock,
  getByUserIdMock,
  enrichQaMock,
  getByTenantIdMock,
  getByIdMock,
  getApprovalFailuresMock,
  updateMock,
  createMock,
  parseAccessTokenMock,
  checkStoredConsentMock,
  verifyTenantConsentMock,
  isGitHubActionsConfiguredMock,
  getWorkflowRunMock,
  triggerPackagingWorkflowMock,
  getAppConfigMock,
  getFeatureFlagsMock,
  enforceInstallerPreflightMock,
  getLiveInstallersMock,
  ensureQaDemandMock,
  getPackageEligibilityBlocksMock,
  getPackageCompatibilityBlockMock,
  isSupabaseServerConfiguredMock,
  getAppDescriptionMock,
  curatedState,
  actualDispatch,
  reputationFetch,
} = vi.hoisted(() => ({
  getAppDescriptionMock: vi.fn(),
  actualDispatch: { realSupabase: false, run: null as typeof import('@/lib/github-actions').triggerPackagingWorkflow | null },
  reputationFetch: vi.fn(),
  curatedState: { envelope: {} as Record<string, unknown> },
  getDatabaseMock: vi.fn(),
  getLatestDeployedMock: vi.fn(),
  hasX64OnlyDeploymentMock: vi.fn(),
  getByUserIdMock: vi.fn(),
  enrichQaMock: vi.fn(async (jobs: PackagingJob[]) => jobs),
  getByTenantIdMock: vi.fn(),
  getByIdMock: vi.fn(),
  getApprovalFailuresMock: vi.fn(),
  updateMock: vi.fn(),
  createMock: vi.fn(),
  parseAccessTokenMock: vi.fn(),
  checkStoredConsentMock: vi.fn(),
  verifyTenantConsentMock: vi.fn(),
  isGitHubActionsConfiguredMock: vi.fn(),
  getWorkflowRunMock: vi.fn(),
  triggerPackagingWorkflowMock: vi.fn(),
  getAppConfigMock: vi.fn(),
  getFeatureFlagsMock: vi.fn(),
  enforceInstallerPreflightMock: vi.fn(),
  getLiveInstallersMock: vi.fn(),
  ensureQaDemandMock: vi.fn(),
  getPackageEligibilityBlocksMock: vi.fn(),
  getPackageCompatibilityBlockMock: vi.fn().mockResolvedValue(null),
  isSupabaseServerConfiguredMock: vi.fn(),
}));

vi.mock('@/lib/manifest-api', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/manifest-api')>(),
  getLiveInstallers: getLiveInstallersMock,
}));

vi.mock('@/catalog/curated/catalog.json', async (importOriginal) => {
  const original = await importOriginal<{ default: Record<string, unknown> }>();
  Object.assign(curatedState.envelope, structuredClone(original.default));
  return { default: curatedState.envelope };
});

vi.mock('@/lib/db', () => ({
  getDatabase: getDatabaseMock,
  verifyPackagerApiKey: (key: string) => key === 'fixture-worker',
  isSqliteMode: () => !isSupabaseServerConfiguredMock(),
}));
vi.mock('@/lib/customer-qa-status', () => ({ enrichCustomerQaStatus: enrichQaMock }));

vi.mock('@/lib/catalog', () => ({
  getCatalogSource: () => ({ getAppDescription: getAppDescriptionMock }),
}));

vi.mock('@/lib/auth-utils', () => ({
  parseAccessToken: parseAccessTokenMock,
}));

vi.mock('@/lib/msp/consent-cache', () => ({
  checkStoredConsent: checkStoredConsentMock,
}));

vi.mock('@/lib/msp/consent-verification', () => ({
  verifyTenantConsent: verifyTenantConsentMock,
}));

vi.mock('@/lib/github-actions', async (original) => {
  const actions = await original<typeof import('@/lib/github-actions')>();
  actualDispatch.run = actions.triggerPackagingWorkflow;
  return { isGitHubActionsConfigured: isGitHubActionsConfiguredMock, getWorkflowRun: getWorkflowRunMock,
    cancelWorkflowRun: vi.fn(async () => ({ success: true })),
    UNSTARTED_WORKFLOW_RUN_STATUSES: actions.UNSTARTED_WORKFLOW_RUN_STATUSES, triggerPackagingWorkflow: triggerPackagingWorkflowMock };
});
vi.mock('@/lib/winget-dependencies', () => ({ resolveWingetPackageDependencies: vi.fn(async () => []) }));

vi.mock('@/lib/config', () => ({
  getAppConfig: getAppConfigMock,
}));

vi.mock('@/lib/features', () => ({
  getFeatureFlags: getFeatureFlagsMock,
}));

vi.mock('@/lib/installer-preflight', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/installer-preflight')>();
  return {
    ...original,
    enforceInstallerPreflight: enforceInstallerPreflightMock,
  };
});

vi.mock('@/lib/qa/demand', () => ({ ensureQaDemand: ensureQaDemandMock }));

vi.mock('@/lib/package-eligibility', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/package-eligibility')>();
  return {
    ...original,
    getPackageEligibilityBlocks: getPackageEligibilityBlocksMock,
    getPackageCompatibilityBlock: getPackageCompatibilityBlockMock,
  };
});

vi.mock('@/lib/supabase', async () => { const { createClient } = await import('@supabase/supabase-js'); return { createServerClient: () => actualDispatch.realSupabase ? createClient('https://database.example.test', 'fake-key', { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: reputationFetch } }) : undefined, isSupabaseServerConfigured: isSupabaseServerConfiguredMock }; });

vi.mock('@/lib/msp/tenant-resolution', () => ({
  resolveTargetTenantId: vi.fn(async ({ tokenTenantId, requestedTenantId }: { tokenTenantId: string; requestedTenantId?: string }) => ({
    tenantId: requestedTenantId || tokenTenantId,
    errorResponse: null,
  })),
}));

vi.mock('@/lib/graph-token', () => ({
  acquireGraphToken: vi.fn(),
}));

vi.mock('@/lib/store-app-deploy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/store-app-deploy')>()),
  deployStoreApp: vi.fn(),
}));

import { acquireGraphToken } from '@/lib/graph-token';
import { GET, POST } from '@/app/api/package/route';
import { InstallerPreflightError } from '@/lib/installer-preflight';
import { QaGateNotPassedError, QaSecurityGateError } from '@/lib/qa/gate';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';

beforeEach(() => { getApprovalFailuresMock.mockResolvedValue([]); actualDispatch.realSupabase = false; });
import { CURATED_APPS } from '@/lib/curated-catalog/definitions';
import { buildCuratedCartItem } from '@/lib/curated-catalog/package';
import { releaseFixture, signedFixture } from '@/lib/curated-catalog/test-fixtures';
import { QA_PRIORITY_CUSTOMER, QA_PRIORITY_DEMAND } from '@/lib/qa/constants';

function makeJob(overrides: Partial<PackagingJob>): PackagingJob {
  const now = new Date().toISOString();
  return {
    id: 'job-1',
    user_id: 'user-1',
    winget_id: 'Test.App',
    version: '1.0.0',
    display_name: 'Test App',
    publisher: 'Test',
    status: 'queued',
    progress_percent: 0,
    created_at: now,
    updated_at: now,
    ...overrides,
  } as PackagingJob;
}

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60 * 1000).toISOString();
}

describe('GET /api/package (userId listing)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getFeatureFlagsMock.mockReturnValue({ localPackager: false });
    enrichQaMock.mockImplementation(async jobs => jobs);
    delete process.env.QA_MAINTENANCE_MODE;
    delete process.env.QA_DEFERRED_CUSTOMER_UPLOADS_UNTIL;
    // The list path now authenticates and uses the token's userId.
    parseAccessTokenMock.mockResolvedValue({
      userId: 'user-1',
      tenantId: 'tenant-1',
      userEmail: 'user@example.com',
      userName: 'User One',
    });
    getDatabaseMock.mockReturnValue({
      jobs: {
        getByUserId: getByUserIdMock,
        getByTenantId: getByTenantIdMock,
        getById: getByIdMock,
        update: updateMock,
      },
    });
    updateMock.mockImplementation(async (id: string, data: Partial<PackagingJob>) =>
      makeJob({ id, ...data })
    );
  });

  it('adds hold display evidence only after selecting the authorized user jobs', async () => {
    const own = makeJob({ id: 'owned', status: 'awaiting_qa' });
    getByUserIdMock.mockResolvedValue([own]);
    enrichQaMock.mockResolvedValue([{ ...own, qa_status: { category: 'source_retry', message: 'Installer source checks are deferred.', nextEventAt: '2030-01-01T00:00:00Z' } }] as PackagingJob[]);
    const response = await GET(new NextRequest('http://localhost/api/package'));
    expect((await response.json()).jobs[0].qa_status.category).toBe('source_retry');
    expect(enrichQaMock).toHaveBeenCalledWith([own]);
  });

  it('does not enrich a foreign job or an unauthenticated request', async () => {
    getByIdMock.mockResolvedValue(makeJob({ user_id: 'someone-else' }));
    expect((await GET(new NextRequest('http://localhost/api/package?jobId=foreign'))).status).toBe(404);
    expect(enrichQaMock).not.toHaveBeenCalled();
    parseAccessTokenMock.mockResolvedValue(null);
    expect((await GET(new NextRequest('http://localhost/api/package'))).status).toBe(401);
    expect(enrichQaMock).not.toHaveBeenCalled();
  });

  it('enriches the authorized tenant list and single job paths', async () => {
    const own = makeJob({ user_id: 'user-1', status: 'awaiting_qa' });
    getByTenantIdMock.mockResolvedValue([own]); getByIdMock.mockResolvedValue(own);
    await GET(new NextRequest('http://localhost/api/package?scope=tenant'));
    await GET(new NextRequest('http://localhost/api/package?jobId=owned'));
    expect(enrichQaMock).toHaveBeenCalledTimes(2);
    expect(enrichQaMock).toHaveBeenNthCalledWith(1, [own]);
    expect(enrichQaMock).toHaveBeenNthCalledWith(2, [own]);
  });

  it('marks stale intermediate jobs as failed and returns the corrected status', async () => {
    const staleJob = makeJob({
      id: 'job-stale',
      status: 'packaging',
      github_run_id: '43',
      updated_at: minutesAgo(STALE_JOB_TIMEOUT_MINUTES + 5),
    });
    getByUserIdMock.mockResolvedValue([staleJob]);

    const request = new NextRequest('http://localhost:3000/api/package?userId=user-1');
    const response = await GET(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(updateMock).toHaveBeenCalledWith('job-stale', expect.objectContaining({
      status: 'failed',
      error_code: 'WORKFLOW_INITIAL_CALLBACK_TIMEOUT',
      error_stage: 'unknown',
      error_message: expect.stringContaining('first progress update'),
      completed_at: expect.any(String),
      updated_at: expect.any(String),
    }), { status: staleJob.status, updated_at: staleJob.updated_at, callback_run_id: null });
    expect(body.jobs).toHaveLength(1);
    expect(body.jobs[0].status).toBe('failed');
    expect(body.jobs[0]).toMatchObject({
      error_code: 'WORKFLOW_INITIAL_CALLBACK_TIMEOUT',
      error_message: expect.stringContaining('first progress update'),
      status_message: expect.stringContaining('first progress update'),
    });
    expect(body.jobs[0].completed_at).toEqual(expect.any(String));
  });

  it.each([2, 25])('leaves interrupted hosted uploads for receipt reconciliation after %i hours', async hours => {
    const row = makeJob({ status: 'uploading', github_run_id: '43', callback_run_id: '43', updated_at: minutesAgo(hours * 60) });
    isGitHubActionsConfiguredMock.mockReturnValueOnce(true);
    getWorkflowRunMock.mockResolvedValueOnce({ status: 'completed', conclusion: 'cancelled' });
    getByUserIdMock.mockResolvedValue([row]);
    const body = await (await GET(new NextRequest('http://localhost/api/package'))).json();
    expect(body.jobs[0].status).toBe('uploading');
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('fails a stale Store job with a blocking outcome-unknown code (#2245)', async () => {
    const staleJob = makeJob({
      id: 'job-store-stale',
      status: 'uploading',
      app_source: 'store',
      updated_at: minutesAgo(STALE_JOB_TIMEOUT_MINUTES + 5),
    });
    getByUserIdMock.mockResolvedValue([staleJob]);

    const response = await GET(new NextRequest('http://localhost:3000/api/package?userId=user-1'));
    const body = await response.json();

    expect(updateMock).toHaveBeenCalledWith('job-store-stale', expect.objectContaining({
      status: 'failed',
      error_code: 'STORE_DEPLOY_OUTCOME_UNKNOWN',
      error_category: 'intune_api',
    }), { status: 'uploading', updated_at: staleJob.updated_at, callback_run_id: null });
    expect(storeJobBlocksRepeat(updateMock.mock.calls[0][1])).toBe(true);
    expect(body.jobs[0]).toMatchObject({ status: 'failed', error_code: 'STORE_DEPLOY_OUTCOME_UNKNOWN' });
  });

  it('leaves fresh intermediate jobs untouched', async () => {
    const freshJob = makeJob({
      id: 'job-fresh',
      status: 'uploading',
      updated_at: minutesAgo(5),
    });
    getByUserIdMock.mockResolvedValue([freshJob]);

    const request = new NextRequest('http://localhost:3000/api/package?userId=user-1');
    const response = await GET(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(updateMock).not.toHaveBeenCalled();
    expect(body.jobs[0].status).toBe('uploading');
  });

  it.each([null, '43'])('fences read-side stale failure against a callback owner change from %s', async owner => {
    const staleJob = makeJob({ status: 'packaging', callback_run_id: owner,
      updated_at: minutesAgo(STALE_JOB_TIMEOUT_MINUTES + 5) });
    getByUserIdMock.mockResolvedValue([staleJob]);
    updateMock.mockImplementation(async (_id, patch, conditions) =>
      Object.hasOwn(conditions, 'callback_run_id') && conditions.callback_run_id !== '44' ? null : { ...staleJob, ...patch });
    const response = await GET(new NextRequest('http://localhost/api/package'));
    expect((await response.json()).jobs[0].status).toBe('packaging');
    expect(updateMock).toHaveBeenCalledWith(staleJob.id, expect.any(Object),
      { status: staleJob.status, updated_at: staleJob.updated_at, callback_run_id: owner });
  });

  it.each([[80, 'packaging'], [150, 'failed']] as const)(
    'allows runner recovery before read-side expiry at %i minutes', async (age, expected) => {
      getByUserIdMock.mockResolvedValue([makeJob({ status: 'packaging', github_run_id: '42',
        callback_run_id: null, updated_at: minutesAgo(age) })]);
      isGitHubActionsConfiguredMock.mockReturnValueOnce(true);
      getWorkflowRunMock.mockResolvedValueOnce({ status: 'completed', conclusion: 'failure' });
      const response = await GET(new NextRequest('http://localhost/api/package'));
      expect((await response.json()).jobs[0].status).toBe(expected);
      expect(updateMock).toHaveBeenCalledTimes(expected === 'failed' ? 1 : 0);
    });

  it('does not heal a stale row while its authenticated owner is running', async () => {
    const staleJob = makeJob({ status: 'packaging', github_run_id: '42', callback_run_id: '43',
      updated_at: minutesAgo(STALE_JOB_TIMEOUT_MINUTES + 5) });
    getByUserIdMock.mockResolvedValue([staleJob]);
    isGitHubActionsConfiguredMock.mockReturnValueOnce(true);
    getWorkflowRunMock.mockResolvedValueOnce({ status: 'in_progress' });
    const response = await GET(new NextRequest('http://localhost/api/package'));
    expect((await response.json()).jobs[0].status).toBe('packaging');
    expect(getWorkflowRunMock).toHaveBeenCalledWith(43);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('does not touch terminal jobs regardless of age', async () => {
    const oldFailedJob = makeJob({
      id: 'job-done',
      status: 'deployed',
      updated_at: minutesAgo(60 * 24),
    });
    getByUserIdMock.mockResolvedValue([oldFailedJob]);

    const request = new NextRequest('http://localhost:3000/api/package?userId=user-1');
    const response = await GET(request);
    const body = await response.json();

    expect(updateMock).not.toHaveBeenCalled();
    expect(body.jobs[0].status).toBe('deployed');
  });

  it('falls back to created_at when updated_at is missing', async () => {
    const staleJob = makeJob({
      id: 'job-no-updated-at',
      status: 'queued',
      updated_at: undefined as unknown as string,
      created_at: minutesAgo(STALE_JOB_TIMEOUT_MINUTES + 10),
    });
    getByUserIdMock.mockResolvedValue([staleJob]);

    const request = new NextRequest('http://localhost:3000/api/package?userId=user-1');
    const response = await GET(request);
    const body = await response.json();

    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(body.jobs[0].status).toBe('failed');
  });

  it('keeps the original status when the heal update does not apply', async () => {
    // e.g. a concurrent callback already moved the job out of the stale state
    updateMock.mockResolvedValue(null);
    const staleJob = makeJob({
      id: 'job-race',
      status: 'packaging',
      updated_at: minutesAgo(STALE_JOB_TIMEOUT_MINUTES + 5),
    });
    getByUserIdMock.mockResolvedValue([staleJob]);

    const request = new NextRequest('http://localhost:3000/api/package?userId=user-1');
    const response = await GET(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.jobs[0].status).toBe('packaging');
  });
});

describe('POST /api/package (workflow dispatch)', () => {
  const relationships = [
    {
      relationshipType: 'supersedence',
      targetId: 'old-app-1',
      targetDisplayName: 'Old App',
      supersedenceType: 'replace',
    },
  ];

  function makeWin32Item(overrides: Record<string, unknown> = {}) {
    return {
      wingetId: 'Test.App',
      displayName: 'Test App',
      publisher: 'Test',
      version: '1.0.0',
      architecture: 'x64',
      installerType: 'exe',
      installerUrl: 'https://example.com/setup.exe',
      installerSha256: 'a'.repeat(64),
      installCommand: 'setup.exe /S',
      uninstallCommand: 'uninstall.exe /S',
      installScope: 'machine',
      detectionRules: [],
      ...overrides,
    };
  }

  it.each([
    { filterType: 'exclude' }, { filterId: ' ', filterType: 'include' },
    { filterId: 42, filterType: 'exclude' }, { filterId: 'filter', filterType: 'none' },
  ])('rejects the entire batch before dispatch for an invalid assignment filter %j', async filter => {
    const assignments = [{ type: 'allDevices', intent: 'required', ...filter }];
    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [makeWin32Item(), makeWin32Item({ assignments })] }),
    }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('Invalid assignment filter');
    expect(createMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it.each([
    { wingetId: 'Custom.Example.App', sourceType: 'custom' },
    { wingetId: 'Custom.Example.App' },
  ])('rejects HTTP custom URLs before creating a job: %j', async (custom) => {
    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [makeWin32Item({ ...custom, installerUrl: 'http://example.com/setup.exe' })] }),
    }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('valid HTTPS URL');
    expect(createMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it.each([
    [{ installerType: 'appx' }, 'Unsupported custom installer type'],
    [{ installerType: undefined }, 'Unsupported custom installer type'],
    [{ installerType: 'exe' }, 'Choose MSIX'],
    [{ installerType: 'inno', installerUrl: 'https://example.test/app.MSIXBUNDLE?sig=1' }, 'Choose MSIX'],
    [{ uninstallCommand: 'MSIX_UNINSTALL:Bad name' }, 'marker'],
    [{ uninstallCommand: 'MSIX_UNINSTALL:Vendor.App_8wekyb3d8bbwe' }, 'marker'],
    [{ version: '1.65536' }, 'version'],
    [{ updateMode: 'sameApp', sourceType: undefined, targetIntuneAppId: '11111111-1111-4111-8111-111111111111',
      uninstallCommand: 'bad' }, 'marker'],
    [{ installerUrl: 'https://example.test/app.exe' }, 'URL'],
  ] as const)('rejects invalid custom MSIX before dispatch %j', async (patch, message) => {
    const item = makeWin32Item({ sourceType: 'custom', wingetId: 'Custom.Vendor.App', installerType: 'msix',
      installerUrl: 'https://example.test/app.msix', uninstallCommand: 'MSIX_UNINSTALL:Vendor.App', ...patch });
    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [item] }),
    }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain(message);
    expect(createMock).not.toHaveBeenCalled();
  });

  it.each([
    ['custom', 'msix', false],
    ['custom', 'exe', true],
    ['custom', 'msi', true],
    ['catalog', 'msix', true],
  ] as const)('stores and dispatches the correct verification setting for %s %s', async (source, installerType, verifyInstall) => {
    const installerUrl = 'https://example.com/setup.' + installerType;
    if (source === 'catalog') {
      getLiveInstallersMock.mockResolvedValue([{
        architecture: 'x64', url: installerUrl, sha256: 'A'.repeat(64), type: installerType, scope: 'machine', silentArgs: '',
      }]);
    }
    const response = await postSingleItem({
      ...(source === 'custom' && { sourceType: 'custom', wingetId: 'Custom.Vendor.App' }),
      installerType, installerUrl,
      ...(source === 'custom' && installerType === 'msix' && { uninstallCommand: 'MSIX_UNINSTALL:Vendor.App' }),
      psadtConfig: { verifyInstall: true, postInstallPowerShell: 'Write-Output 1' },
    });
    expect(response.status).toBe(200);
    const expected = { verifyInstall, postInstallPowerShell: 'Write-Output 1' };
    expect(createMock.mock.calls[0][0].package_config.psadtConfig).toMatchObject(expected);
    expect(JSON.parse(triggerPackagingWorkflowMock.mock.calls[0][0].psadtConfig)).toMatchObject(expected);
  });

  it('preserves trusted catalog HTTP inputs without applying the custom app restriction', async () => {
    isSupabaseServerConfiguredMock.mockReturnValue(false);
    getLiveInstallersMock.mockResolvedValue([{
      architecture: 'x64', url: 'http://example.com/setup.exe', sha256: 'A'.repeat(64),
      type: 'exe', scope: 'machine', silentArgs: '/S',
    }]);
    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [makeWin32Item({ installerUrl: 'http://example.com/setup.exe' })] }),
    }));
    expect(response.status).toBe(200);
    expect(createMock).toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    getLatestDeployedMock.mockResolvedValue(null);
    // Keep fallback reads of companion history isolated from local deployments.
    vi.stubEnv('DATABASE_PATH', ':memory:');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    hasX64OnlyDeploymentMock.mockResolvedValue(false);
    delete process.env.QA_MAINTENANCE_MODE;
    delete process.env.QA_DEFERRED_CUSTOMER_UPLOADS_UNTIL;
    getDatabaseMock.mockReturnValue({
      jobs: {
        getLatestDeployed: getLatestDeployedMock,
        hasX64OnlyDeployment: hasX64OnlyDeploymentMock,
        create: createMock,
        update: updateMock,
        getApprovalFailures: getApprovalFailuresMock,
      },
    });
    createMock.mockImplementation(async (data: Record<string, unknown>) => ({
      ...data,
      created_at: new Date().toISOString(),
    }));
    updateMock.mockImplementation(async (id, patch) => patch.error_details?.splitDispatchClaim
      ? { ...createMock.mock.calls.find(([job]) => job.id === id)?.[0], ...patch } : {});
    parseAccessTokenMock.mockResolvedValue({
      userId: 'user-1',
      userEmail: 'user@example.com',
      tenantId: 'tenant-1',
      userName: 'User',
      directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'],
    });
    checkStoredConsentMock.mockResolvedValue(true);
    getFeatureFlagsMock.mockReturnValue({ pipeline: true, localPackager: false });
    isGitHubActionsConfiguredMock.mockReturnValue(true);
    getAppConfigMock.mockReturnValue({ app: { url: 'http://localhost:3000' } });
    triggerPackagingWorkflowMock.mockResolvedValue({ success: true });
    enforceInstallerPreflightMock.mockResolvedValue({
      cacheKey: 'healthy-key',
      status: 'healthy',
      source: 'cache',
    });
    getLiveInstallersMock.mockImplementation(async (wingetId: string) => {
      if (wingetId === 'VNGCorp.Zalo') {
        return [{
          architecture: 'x86',
          url: 'https://example.com/setup.exe',
          sha256: 'A'.repeat(64),
          type: 'exe',
          scope: 'user',
          silentArgs: '/S',
        }];
      }
      if (wingetId === 'TeamSpeakSystems.TeamSpeakClient.Beta.6') {
        return [{
          architecture: 'x64',
          url: 'https://example.com/teamspeak-client.msi',
          sha256: 'A'.repeat(64),
          type: 'wix',
          scope: 'user',
          silentArgs: '/qn /norestart ALLUSERS=1',
          productCode: '{7BC5AB94-97F7-480C-A8A0-3D334A3A56DC}',
        }];
      }
      if (wingetId === 'Igneus.SimpleHydraulicCalculator') {
        return [{
          architecture: 'x86',
          url: 'https://example.com/shc2_setup.exe',
          sha256: 'A'.repeat(64),
          type: 'nullsoft',
          scope: 'machine',
          silentArgs: '/S',
          productCode: 'Simple Hydraulic Calculator',
        }];
      }
      if (wingetId === 'Opera.Opera') {
        return [
          {
            architecture: 'x64',
            url: 'https://example.com/opera.exe',
            sha256: 'A'.repeat(64),
            type: 'exe',
            scope: 'user',
            silentArgs: '/silent /allusers=0',
          },
          {
            architecture: 'x64',
            url: 'https://example.com/opera.exe',
            sha256: 'A'.repeat(64),
            type: 'exe',
            scope: 'machine',
            silentArgs: '/silent /allusers=1',
          },
        ];
      }
      return [{
        architecture: 'x64',
        url: 'https://example.com/setup.exe',
        sha256: 'A'.repeat(64),
        type: 'exe',
        scope: 'machine',
        silentArgs: '/S',
      }];
    });
    ensureQaDemandMock.mockResolvedValue({
      state: 'passed',
      candidateId: null,
      identity: {
        executionProfileSha256: 'A'.repeat(64),
        packageProfileSha256: 'A'.repeat(64),
        presentationProfileSha256: 'B'.repeat(64),
      },
    });
    getPackageEligibilityBlocksMock.mockResolvedValue([]);
    isSupabaseServerConfiguredMock.mockReturnValue(true);
  });

  describe.each([true, false])('deploy role (Supabase configured: %s)', (supabaseConfigured) => {
    const send = (body: unknown) => POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }));
    beforeEach(() => {
      vi.stubEnv('INTUNEGET_DEPLOYER_GROUP_ID', '');
      isSupabaseServerConfiguredMock.mockReturnValue(supabaseConfigured);
      actualDispatch.realSupabase = true;
      onTestFinished(() => { actualDispatch.realSupabase = false; });
      reputationFetch.mockImplementation(async () => Response.json([]));
    });

    it.each([
      ['new', () => ({ items: [makeWin32Item()] })],
      ['store', () => ({ items: [{ appSource: 'store', wingetId: '9NBLGGH4NNS1', packageIdentifier: '9NBLGGH4NNS1' }] })],
      ['retry', () => ({ items: [makeWin32Item()], retryJobId: 'job-1' })],
      ['resumeLocal', () => ({ resumeLocal: { jobId: 'job-1', status: 'failed', updatedAt: '2026-01-01T00:00:00Z' } })],
    ])('refuses a user without a role for a %s deployment', async (_mode, body) => {
      parseAccessTokenMock.mockResolvedValue({ userId: 'user-1', userEmail: 'user@example.com', tenantId: 'tenant-1', userName: 'User', directoryRoles: [] });
      vi.spyOn(console, 'warn').mockImplementationOnce(() => {});
      const response = await send(body());
      expect(response.status).toBe(403);
      expect((await response.json()).code).toBe('DEPLOY_ROLE_REQUIRED');
      expect(checkStoredConsentMock).not.toHaveBeenCalled();
      expect(getDatabaseMock).not.toHaveBeenCalled();
      expect(createMock).not.toHaveBeenCalled();
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    });

    it('accepts an administrator', async () => {
      actualDispatch.realSupabase = false;
      expect((await send({ items: [makeWin32Item()] })).status).toBe(200);
      expect(createMock).toHaveBeenCalledOnce();
    });
  });

  it.each([
    { updateMode: 'sameApp' },
    { targetIntuneAppId: '11111111-1111-4111-8111-111111111111' },
  ])('rejects unsupported client same-app binding before accepting any item: %j', async binding => {
    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [makeWin32Item(), makeWin32Item(binding)] }),
    }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('Same-app content updates are not available yet');
    expect(getDatabaseMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
    expect(enforceInstallerPreflightMock).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it.each([
    { updateMode: 'unknown' },
    { updateMode: 'sameApp', targetIntuneAppId: 'not-a-guid' },
    ...[{ appSource: 'store' }, { sourceType: 'custom' }, { forceCreate: true }, { sourceIntuneAppId: 'old' }, { autoSupersede: true }, { assignmentMigration: {} }, { categories: [] }, { relationships: [] }, { assignments: [] }, { espProfiles: [] }].map(extra => ({ updateMode: 'sameApp', targetIntuneAppId: '11111111-1111-4111-8111-111111111111', ...extra })),
  ])('rejects incompatible same-app binding before database access: %j', async binding => {
    const response = await POST(new NextRequest('http://localhost/api/package', { method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }, body: JSON.stringify({ items: [makeWin32Item(binding)] }) }));
    expect(response.status).toBe(400);
    expect(getDatabaseMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('rechecks the current retry user and resolved MSP tenant against deployment history', async () => {
    parseAccessTokenMock.mockResolvedValue({ userId: 'retry-user', tenantId: 'token-tenant', userEmail: 'fixture@example.test', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] });
    getLatestDeployedMock.mockResolvedValue(null);
    const response = await POST(new NextRequest('http://localhost/api/package', { method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json', 'X-MSP-Tenant-Id': 'resolved-tenant' }, body: JSON.stringify({ items: [makeWin32Item({ updateMode: 'sameApp', targetIntuneAppId: '11111111-1111-4111-8111-111111111111' })] }) }));
    expect(response.status).toBe(409);
    expect(getLatestDeployedMock).toHaveBeenCalledWith('retry-user', 'resolved-tenant', 'Test.App', '11111111-1111-4111-8111-111111111111');
    expect(createMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('rejects request forceCreate for a same-app update before database access', async () => {
    const response = await POST(new NextRequest('http://localhost/api/package', { method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }, body: JSON.stringify({ forceCreate: true, items: [makeWin32Item({ updateMode: 'sameApp', targetIntuneAppId: '11111111-1111-4111-8111-111111111111' })] }) }));
    expect(response.status).toBe(400);
    expect(getDatabaseMock).not.toHaveBeenCalled();
  });

  it.each([
    ['21 removed deployment', null, 200, 409, 'SAME_APP_TARGET_NOT_DEPLOYED'],
    ['history miss', null, 200, 409, 'SAME_APP_TARGET_NOT_DEPLOYED'],
    ['missing Graph app', true, 404, 409, 'SAME_APP_TARGET_MISSING'],
    ['Graph error', true, 500, 503, 'SAME_APP_TARGET_UNAVAILABLE'],
    ['wrong app type', true, 200, 409, 'SAME_APP_TARGET_MISSING'],
    ['wrong app id', true, 200, 409, 'SAME_APP_TARGET_MISSING'],
    ['wrong user history', true, 200, 409, 'SAME_APP_TARGET_NOT_DEPLOYED'],
    ['wrong tenant history', true, 200, 409, 'SAME_APP_TARGET_NOT_DEPLOYED'],
    ['archived history', true, 200, 200, undefined],
    ['Graph network error', true, 200, 503, 'SAME_APP_TARGET_UNAVAILABLE'],
    ['valid binding', true, 200, 200, undefined],
  ])('reauthorizes same-app admission and retry: %s', async (scenario, history, graphStatus, status, code) => {
    const target = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    getLatestDeployedMock.mockResolvedValue(history ? makeJob({ user_id: scenario === 'wrong user history' ? 'other-user' : 'user-1', tenant_id: scenario === 'wrong tenant history' ? 'other-tenant' : 'tenant-1', winget_id: 'Test.App', intune_app_id: target.toLowerCase(), status: 'deployed', archived_at: scenario === 'archived history' ? '2026-01-01T00:00:00Z' : null }) : null);
    if (scenario === '21 removed deployment') {
      vi.stubEnv('DATABASE_PATH', ':memory:');
      const { sqliteDb, getDb } = await import('@/lib/db/sqlite');
      const { stopLocalTracking } = await import('@/lib/db/stop-tracking');
      const key = { user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Test.App' };
      const job = await sqliteDb.jobs.create({ ...key, version: '1', display_name: 'Test', installer_type: 'exe',
        installer_url: 'fixture', status: 'deployed' });
      await sqliteDb.jobs.update(job.id, { completed_at: '2021-01-01', intune_app_id: target.toLowerCase() });
      stopLocalTracking(getDb(), key, job.id);
      getLatestDeployedMock.mockImplementationOnce(sqliteDb.jobs.getLatestDeployed);
    }
    vi.mocked(acquireGraphToken).mockResolvedValue({ accessToken: 'fake-token' } as Awaited<ReturnType<typeof acquireGraphToken>>);
    const graph = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: scenario === 'wrong app id' ? '22222222-2222-4222-8222-222222222222' : target.toLowerCase(), '@odata.type': scenario === 'wrong app type' ? '#microsoft.graph.microsoftStoreForBusinessApp' : '#microsoft.graph.win32LobApp' }), { status: graphStatus as number }));
    if (scenario === 'Graph network error') graph.mockRejectedValue(new Error('synthetic network failure'));
    vi.stubGlobal('fetch', graph);
    try {
      const response = await POST(new NextRequest('http://localhost:3000/api/package', { method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }, body: JSON.stringify({ items: [makeWin32Item(), makeWin32Item({ updateMode: 'sameApp', targetIntuneAppId: target })] }) }));
      expect(response.status).toBe(status);
      if (code) expect(await response.json()).toMatchObject({ code });
      expect(getLatestDeployedMock).toHaveBeenCalledWith('user-1', 'tenant-1', 'Test.App', target.toLowerCase());
      if (!history || scenario.startsWith('wrong') && scenario.endsWith('history')) expect(graph).not.toHaveBeenCalled();
      else expect(acquireGraphToken).toHaveBeenCalledWith('tenant-1');
      if (status === 200) {
        expect(createMock).toHaveBeenCalled();
        expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(expect.objectContaining({ updateMode: 'sameApp', targetIntuneAppId: target.toLowerCase(), assignments: undefined, categories: undefined, relationships: undefined }), undefined, expect.anything());
      } else {
        expect(createMock).not.toHaveBeenCalled();
        expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllGlobals();
      if (scenario === '21 removed deployment') {
        (await import('@/lib/db/sqlite')).closeSqliteDb();
        vi.unstubAllEnvs();
      }
    }
  });

  describe('ordinary Win32 retry', () => {
    async function retry(patch: Partial<PackagingJob>, extra = {}, item = makeWin32Item()) {
      const job = makeJob({ tenant_id: 'tenant-1', status: 'failed', package_config: item, ...patch });
      getDatabaseMock().jobs.getById = vi.fn().mockResolvedValue(job);
      return POST(new NextRequest('http://localhost/api/package', {
        method: 'POST', headers: { Authorization: 'Bearer fixture' },
        body: JSON.stringify({ retryJobId: 'job-1', items: [item], ...extra }),
      }));
    }

    it.each([
      { packager_id: 'worker', upload_started_at: 'earlier' },
      { callback_run_id: '123', error_details: { intuneResourceState: 'content_commit_unconfirmed' } },
      { callback_run_id: '123', progress_percent: 70 },
      { packager_id: 'worker', intune_app_id: 'checkpoint' },
      { status: 'deployed' as const },
    ])('refuses uncertain or non-retryable jobs despite create overrides %j', async evidence => {
      const response = await retry(evidence, { forceCreate: true }, makeWin32Item({ startOver: true, forceCreate: true }));
      expect(response.status).toBe(409);
      expect(createMock).not.toHaveBeenCalled();
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    });

    it.each([{ user_id: 'other' }, { tenant_id: 'other' }, { id: 'other' }, { winget_id: 'Other.App' },
      { is_auto_update: true }, { auto_update_policy_id: 'policy' },
      { version: '2' }, { package_config: makeWin32Item({ separateUpdateOnlyApp: true }) }])(
      'binds retry to the original ordinary deployment %j', async patch => {
        expect((await retry(patch)).status).toBe(404);
        expect(createMock).not.toHaveBeenCalled();
      });

    it.each([{ retryCompanionJobId: 'other' }, { retrySplitStandardJobId: 'other' },
      { resumeLocal: {} }, { items: [makeWin32Item(), makeWin32Item()] }, { retryJobId: '' }])(
      'rejects ambiguous retry intent %j', async extra => {
        expect((await retry({}, extra)).status).toBe(400);
        expect(createMock).not.toHaveBeenCalled();
      });

    it('revalidates a confirmed same-app refusal against the original target', async () => {
      const target = '11111111-1111-4111-8111-111111111111';
      getLatestDeployedMock.mockResolvedValue(makeJob({ tenant_id: 'tenant-1', intune_app_id: target, status: 'deployed' }));
      vi.mocked(acquireGraphToken).mockResolvedValue({ accessToken: 'fixture' } as Awaited<ReturnType<typeof acquireGraphToken>>);
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ id: target, '@odata.type': '#microsoft.graph.win32LobApp' })));
      try {
        const response = await retry({ callback_run_id: '123', upload_started_at: 'earlier',
          error_details: { intuneResourceState: 'activation_refused' } }, {},
          makeWin32Item({ updateMode: 'sameApp', targetIntuneAppId: target }));
        expect(response.status).toBe(200);
        expect(createMock.mock.calls[0][0].package_config).toMatchObject({ updateMode: 'sameApp', targetIntuneAppId: target });
      } finally { vi.unstubAllGlobals(); }
    });

    it('does not allow a confirmed same-app refusal to become a create', async () => {
      const response = await retry({ callback_run_id: '123', upload_started_at: 'earlier',
        error_details: { intuneResourceState: 'activation_refused' },
        package_config: makeWin32Item({ updateMode: 'sameApp', targetIntuneAppId: 'original' }) });
      expect(response.status).toBe(400);
      expect(createMock).not.toHaveBeenCalled();
    });

    it('retries a confirmed refusal using the saved settings', async () => {
      const response = await retry({ callback_run_id: '123', upload_started_at: 'earlier',
        error_details: { intuneResourceState: 'create_refused' } },
      { items: [makeWin32Item({ startOver: true, forceCreate: true })] });
      expect(response.status).toBe(200);
      expect(createMock).toHaveBeenCalledTimes(1);
      expect(createMock.mock.calls[0][0].package_config.forceCreate).not.toBe(true);
    });
  });

  describe('checkpointed local retry', () => {
    beforeEach(() => {
      isSupabaseServerConfiguredMock.mockReturnValue(false);
      getFeatureFlagsMock.mockReturnValue({ pipeline: true, localPackager: true });
    });

    function resume(job: PackagingJob, extra = {}) {
      return POST(new NextRequest('http://localhost/api/package', {
        method: 'POST', headers: { Authorization: 'Bearer fixture' },
        body: JSON.stringify({ resumeLocal: { jobId: job.id, status: job.status, updatedAt: job.updated_at }, ...extra }),
      }));
    }

    it.each(['failed', 'deployed', 'unknown', 'configuration'])('releases the original %s job once and preserves its checkpoint through claim', async scenario => {
      const status = ['unknown', 'configuration'].includes(scenario) ? 'failed' : scenario;
      const activation = scenario === 'configuration' ? {
        error_code: 'WORKFLOW_RESULT_UNKNOWN', error_details: {
          localConfigurationAppId: 'app', localConfigurationVersion: '9', localConfigurationToken: crypto.randomUUID(),
        },
      } : scenario === 'unknown' ? {
        error_code: 'WORKFLOW_RESULT_UNKNOWN', error_details: { localActivationAppId: 'app', localActivationVersion: '9' },
      } : {};
      vi.stubEnv('DATABASE_PATH', ':memory:');
      const { sqliteDb, closeSqliteDb } = await import('@/lib/db/sqlite');
      onTestFinished(() => { closeSqliteDb(); vi.unstubAllEnvs(); });
      getDatabaseMock.mockReturnValue(sqliteDb);
      const item = makeWin32Item({ updateOnlyCompanion: true, updateOnlyCompanionOf: 'original' });
      const job = await sqliteDb.jobs.create({
        user_id: 'user-1', tenant_id: 'tenant-1', winget_id: item.wingetId, version: item.version,
        display_name: item.displayName, installer_type: item.installerType, installer_url: item.installerUrl,
        installer_sha256: item.installerSha256, architecture: item.architecture, install_scope: item.installScope,
        package_config: item, status,
      });
      const saved = (await sqliteDb.jobs.update(job.id, {
        packager_id: 'first', intune_app_id: 'app', progress_percent: 95, completed_at: new Date().toISOString(),
        ...(status === 'failed' ? { error_message: 'Upload interrupted', ...activation } : {
          warnings: ['Assignments could not be confirmed. Check the published app in Intune.'],
        }),
      }))!;
      if (status === 'deployed') expect((await resume(saved)).status).toBe(409);
      if (status === 'deployed') await sqliteDb.uploadHistory.create({
        user_id: job.user_id, intune_tenant_id: job.tenant_id, winget_id: job.winget_id, version: job.version,
        display_name: job.display_name, packaging_job_id: job.id, intune_app_id: 'app',
      });
      expect((await resume(saved, { items: [item] })).status).toBe(400);
      expect((await resume({ ...saved, updated_at: 'old' })).status).toBe(409);
      const results = await Promise.all([resume(saved), resume(saved)]);
      expect(results.map(r => r.status).sort()).toEqual([200, 409]);
      expect(await results.find(r => r.ok)!.json()).toEqual({ success: true, jobs: [{ id: job.id, status: 'uploading' }] });
      expect(await sqliteDb.jobs.getByStatus('queued')).toEqual([]);
      expect(await sqliteDb.jobs.claim(job.id, 'legacy')).toBeNull();
      expect(enforceInstallerPreflightMock).toHaveBeenCalled();
      expect(await sqliteDb.jobs.getByUserId(job.user_id)).toHaveLength(1);
      const worker = await import('@/app/api/packager/jobs/route');
      const report = (method: 'POST' | 'PATCH') => worker[method](new NextRequest('http://localhost/api/packager/jobs', {
        method, headers: { Authorization: 'Bearer fixture-worker' },
        body: JSON.stringify({ jobId: job.id, packagerId: 'second',
          ...(method === 'PATCH' ? { status: 'deployed', intuneAppId: 'app', warnings: [] } : { recoveryAppId: 'app' }) }),
      }));
      const claim = await report('POST');
      expect(claim.status).toBe(200);
      expect((await claim.json()).job).toMatchObject({
        id: job.id, intune_app_id: 'app', status: 'uploading', packager_id: 'second', completed_at: null,
        ...activation,
        error_message: null, package_config: { ...item, ...(status === 'deployed' ? {
          localConfigurationRepair: true, localRepairSteps: ['assignments'],
        } : {}) },
      });
      expect(await sqliteDb.uploadHistory.getByUserId(job.user_id)).toHaveLength(status === 'deployed' ? 1 : 0);
      const policyRead = vi.spyOn(sqliteDb.updatePolicies, 'getByKey');
      try {
        expect((await report('PATCH')).status).toBe(200);
        const reads = policyRead.mock.calls.length;
        expect((await report('PATCH')).status).toBe(200);
        expect(await sqliteDb.jobs.getById(job.id)).toMatchObject({
          status: 'deployed', intune_app_id: 'app', warnings: [], error_code: null, error_details: null,
        });
        expect(await sqliteDb.uploadHistory.getByUserId(job.user_id)).toHaveLength(1);
        expect(policyRead).toHaveBeenCalledTimes(status === 'deployed' ? 0 : reads);
      } finally { policyRead.mockRestore(); }
      if (status === 'deployed') {
        // A subsequent report supersedes the last repair plan. A worker
        // failure before another report must keep the narrowed plan intact.
        const partial = (await sqliteDb.jobs.update(job.id, {
          package_config: { ...item, espProfiles: [{ id: 'P' }, { id: 'Q' }],
            localConfigurationRepair: true, localRepairSteps: ['esp:P', 'esp:Q'] },
          warnings: ['Enrollment Status Page P could not be confirmed (Graph HTTP 403). Check the published app in Intune.'],
        }))!;
        expect((await resume(partial)).status).toBe(200);
        // A timeout before an upgraded worker arrives must still retry this app.
        const interrupted = (await sqliteDb.jobs.update(job.id, { status: 'failed' }))!;
        expect(interrupted.package_config).toMatchObject({ localRepairSteps: ['esp:P'] });
        expect((await resume(interrupted)).status).toBe(200);
        expect((await sqliteDb.jobs.getById(job.id))?.package_config).toMatchObject({ localRepairSteps: ['esp:P'] });
      }
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    });

    it.each([
      { user_id: 'foreign' }, { tenant_id: 'foreign' }, { status: 'queued' }, { status: 'deployed' },
      { is_auto_update: true }, { auto_update_policy_id: 'policy' }, { packager_id: null }, { intune_app_id: null },
      { github_run_id: '1' }, { callback_run_id: '2' }, { error_category: 'approval' },
      { error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED' }, { error_code: 'WORKFLOW_DISPATCH_UNRECONCILED' },
      { error_code: 'WORKFLOW_RESULT_UNKNOWN' },
      { error_code: 'WORKFLOW_RESULT_UNKNOWN', error_details: { localActivationAppId: 'other', localActivationVersion: '9' } },
      { error_details: { workflow_dispatch_unconfirmed_at: 'now' } }, { app_source: 'store' },
      { error_code: 'STORE_DEPLOY_OUTCOME_UNKNOWN' }, { archived_at: 'now' }, { cancelled_at: 'now' },
      { package_config: { pendingPackagerPolicy: 'absent' } },
      { status: 'deployed', warnings: ['Assignments incomplete'] },
      { status: 'deployed', warnings: ['Enrollment Status Page unknown could not be confirmed. Check the published app in Intune.'] },
      { package_config: { localConfigurationRepair: true } },
    ])('refuses unsafe checkpoint %j', async patch => {
      const job = makeJob({ user_id: 'user-1', tenant_id: 'tenant-1', status: 'failed',
        packager_id: 'first', intune_app_id: 'app', package_config: makeWin32Item(), ...patch });
      getDatabaseMock.mockReturnValue({ jobs: { getById: async () => job, update: updateMock, create: createMock } });
      expect([404, 409]).toContain((await resume(job)).status);
      expect(updateMock).not.toHaveBeenCalled();
      expect(createMock).not.toHaveBeenCalled();
    });
  });

  it('creates a queued local-packager job without Supabase or QA', async () => {
    isSupabaseServerConfiguredMock.mockReturnValue(false);
    getFeatureFlagsMock.mockReturnValue({ pipeline: true, localPackager: true });
    ensureQaDemandMock.mockResolvedValue({
      state: 'waiting',
      candidateId: 'candidate-1',
      identity: {
        executionProfileSha256: 'A'.repeat(64),
        packageProfileSha256: 'A'.repeat(64),
        presentationProfileSha256: 'B'.repeat(64),
      },
    });

    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ items: [makeWin32Item()] }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(getPackageEligibilityBlocksMock).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'queued' }));
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it.each([
    ['null body', null],
    ['string items', { items: 'abc' }],
    ['object items', { items: {} }],
    ['null item', { items: [null] }],
    ['number item', { items: [5] }],
    ['array item', { items: [[]] }],
    ...['x', [], null, 7].map(psadtConfig => [
      `invalid settings ${JSON.stringify(psadtConfig)}`,
      { items: [makeWin32Item({ psadtConfig })] },
    ]),
    ['mixed batch', { items: [makeWin32Item(), makeWin32Item({ psadtConfig: 'x' })] }],
  ])('rejects malformed package requests before side effects: %s', async (_name, body) => {
    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }));
    expect(response.status).toBe(400);
    expect(getDatabaseMock).not.toHaveBeenCalled();
    expect(getApprovalFailuresMock).not.toHaveBeenCalled();
    expect(enforceInstallerPreflightMock).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks approval checkpoints before creating or dispatching a forced job (%s)', async forceCreate => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const item = { ...makeWin32Item(), forceCreate };
    getApprovalFailuresMock.mockResolvedValue([{ tenant_id: 'tenant-1', winget_id: item.wingetId,
      user_id: 'another-user', version: 'older', status: 'failed', error_category: 'approval', error_details: null,
      archived_at: new Date().toISOString() }]);
    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [item], forceCreate }),
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'INTUNE_APPROVAL_PENDING', retryable: false });
    expect(createMock).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    expect(infoSpy.mock.calls.some(([message]) => String(message).startsWith('[Package] Deployment job'))).toBe(false);
    infoSpy.mockRestore();
  });

  it.each([[], [{type:'script',scriptContent:'exit 0'}], [{type:'file',path:'',fileOrFolderName:'app.exe',detectionType:'exists'}],
    [{type:'file',path:'C:\\Example',fileOrFolderName:'app.exe',detectionType:'dateModified',operator:'equal',detectionValue:'2026-10-09'}],
    [{type:'registry',keyPath:'HKEY_LOCAL_MACHINE\\Software\\Example',detectionType:'integer',operator:'equal',detectionValue:'abc'}],
    [{type:'msi',productCode:'{11111111-2222-3333-4444-555555555555}',productVersionOperator:'equal',productVersion:'256.1.2'}],
  ])('rejects invalid opted in detection before preflight and job creation', async rules => {
    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({items:[makeWin32Item({psadtConfig:{customDetection:true},detectionRules:rules})]}),
    }));
    expect(response.status).toBe(400);
    expect(enforceInstallerPreflightMock).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it.each([
    { version: '2024a' }, { installerType: 'portable' }, { installerType: 'zip', nestedInstallerType: 'portable' },
    { installerType: 'msix' }, { sourceType: 'custom' }, { sourceType: 'curated' }, { appSource: 'store', wingetId: '9WZDNCRFJ3PZ', packageIdentifier: '9WZDNCRFJ3PZ' },
    { psadtConfig: { uninstallRegistryDetection: 'true' } },
  ])('rejects invalid uninstall detection %j', async overrides => {
    const response = await postSingleItem({ psadtConfig: { uninstallRegistryDetection: true }, ...overrides });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/Test App.*uninstall registry/i);
    expect(createMock).not.toHaveBeenCalled();
  });

  it.each(['true', 1, null])('rejects invalid restartRequired %j before creating a job', async restartRequired => {
    const response = await postSingleItem({ psadtConfig: { restartRequired } });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/Test App.*restart required/i);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('explains why retained apps cannot use uninstall registry detection', async () => {
    const response = await postSingleItem({
      wingetId: 'Microsoft.DotNet.Framework.Redistributable.1_1', psadtConfig: { uninstallRegistryDetection: true },
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('Test App: Uninstall registry detection is not available because this app stays installed when the Intune assignment is removed.');
    expect(createMock).not.toHaveBeenCalled();
  });

  it('rejects uninstall detection when the trusted installer resolves to portable', async () => {
    getLiveInstallersMock.mockResolvedValueOnce([{
      architecture: 'x64', url: 'https://example.com/setup.exe', sha256: 'A'.repeat(64), type: 'portable', scope: 'machine',
    }]);
    const response = await postSingleItem({ psadtConfig: { uninstallRegistryDetection: true } });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/Test App.*uninstall registry/i);
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  it('refreshes uninstall detection from the trusted user installer before packaging', async () => {
    getLiveInstallersMock.mockResolvedValueOnce([{
      architecture: 'x64', url: 'https://example.com/setup.exe', sha256: 'A'.repeat(64),
      type: 'exe', scope: 'user', silentArgs: '/S',
      appsAndFeaturesEntries: [{ DisplayName: 'Exact Alias', DisplayVersion: '1.0.7150.0' }],
    }]);
    const response = await postSingleItem({ wingetId: 'Fixture.PerUser', psadtConfig: { uninstallRegistryDetection: true },
      detectionRules: [{ type: 'script', scriptContent: 'exit 0' }] });
    expect(response.status).toBe(200);
    const job = createMock.mock.calls[0][0];
    expect(ensureQaDemandMock.mock.calls[0][1]).toMatchObject({
      installScope: 'user', detectionRules: JSON.stringify(job.detection_rules),
    });
    expect(job.detection_rules[0].scriptContent).toContain('HKCU:');
    expect(job.detection_rules[0].scriptContent).toContain("[version]'1.0.7150.0'");
    expect(job.package_config.psadtConfig.detectionRules).toEqual(job.detection_rules);
  });

  it('preserves exact custom marker-shaped rules in both persisted rule stores', async () => {
    const rules = [{type:'registry',keyPath:'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\Test_App',valueName:'Version',detectionType:'version',operator:'equal',detectionValue:'0.9.0'}];
    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method:'POST',headers:{Authorization:'Bearer test-token','Content-Type':'application/json'},
      body:JSON.stringify({items:[makeWin32Item({psadtConfig:{customDetection:true},detectionRules:rules})]}),
    }));
    expect(response.status).toBe(200);
    const job = createMock.mock.calls[0][0];
    expect(job.detection_rules).toEqual(rules);
    expect(job.package_config.psadtConfig).toMatchObject({customDetection:true,detectionRules:rules});
  });

  it('returns an actionable conflict for removed versions before creating or dispatching jobs', async () => {
    getLiveInstallersMock.mockResolvedValueOnce([]);
    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [makeWin32Item()] }),
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'MANIFEST_UNAVAILABLE', retryable: false });
    expect(enforceInstallerPreflightMock).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it.each([
    ['Autodesk.DesktopApp', 'vendor_retired'],
    ['Google.GoogleDesktop', 'vendor_retired'],
    ['Wondershare.Filmora', 'unsupported_managed_install'],
    ['ZorusInc.ArchonAgent', 'unsupported_managed_install'],
    ['GlassWire.GlassWire', 'unsupported_managed_uninstall'],
    ['Wargaming.GameCenter', 'unsupported_managed_uninstall'],
    ['leezer3.OpenBVE', 'unsupported_managed_uninstall'],
    ['Microsoft.VCLibs.14', 'unsupported_managed_uninstall'],
    ['Microsoft.VCLibs.Desktop.14', 'unsupported_managed_uninstall'],
  ])('blocks %s before QA or customer workflow payload creation', async (wingetId, code) => {
    getPackageEligibilityBlocksMock.mockResolvedValueOnce([
      { wingetId, code },
    ]);
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId,
          displayName: wingetId,
        })],
      }),
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toMatchObject({
      error: 'App unavailable',
      message: 'This app is not available for automated deployment.',
      code: 'PACKAGE_UNAVAILABLE',
      package: { wingetId },
    });
    expect(enforceInstallerPreflightMock).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it.each([
    ['BlenderFoundation.Blender.LTS.4.2', '4.2.16', '4.2'],
    ['BlenderFoundation.Blender', '5.2.1', '5.2'],
    ['BlenderFoundation.Blender', '5.2.2', '5.2'],
  ])('preflights %s %s through its official mirror while preserving manifest identity', async (wingetId, version, release) => {
    const manifestUrl = `https://download.blender.org/release/Blender${release}/blender-${version}-windows-x64.msi`;
    const mirrorUrl = `https://mirror.blender.org/release/Blender${release}/blender-${version}-windows-x64.msi`;
    getLiveInstallersMock.mockResolvedValueOnce([{
      architecture: 'x64',
      url: manifestUrl,
      sha256: 'A'.repeat(64),
      type: 'wix',
      scope: 'machine',
      silentArgs: '',
      productCode: '{3CA82049-A4E1-4EFC-B529-4ED32AEF3F4F}',
    }]);
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId,
          displayName: 'Blender',
          version,
          installerType: 'wix',
          installerUrl: manifestUrl,
          installerSha256: 'A'.repeat(64),
          installCommand: '',
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(enforceInstallerPreflightMock).toHaveBeenCalledWith(
      expect.objectContaining({
        wingetId,
        installerUrl: mirrorUrl,
        manifestInstallerUrl: manifestUrl,
        installerSha256: 'A'.repeat(64),
      }),
      expect.any(Array),
    );
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledOnce();
  });

  it('preflights ImageGlass through its renamed official asset while preserving manifest identity', async () => {
    const manifestUrl =
      'https://github.com/d2phap/ImageGlass/releases/download/10.0.4.819/ImageGlass_10.0.4.819_win-x64.msi';
    const releaseAssetUrl =
      'https://github.com/d2phap/ImageGlass/releases/download/10.0.4.819/ImageGlass_10.0.4.819_win-x64_pro-business.msi';
    getLiveInstallersMock.mockResolvedValueOnce([{
      architecture: 'x64',
      url: manifestUrl,
      sha256: 'D'.repeat(64),
      type: 'wix',
      scope: 'machine',
      silentArgs: 'ALLUSERS=1',
      productCode: '{6D0C2C70-3535-5F89-AC42-194E255ED60E}',
    }]);
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'DuongDieuPhap.ImageGlass',
          displayName: 'ImageGlass',
          version: '10.0.4.819',
          installerType: 'wix',
          installerUrl: manifestUrl,
          installerSha256: 'D'.repeat(64),
          installCommand: 'ALLUSERS=1',
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(enforceInstallerPreflightMock).toHaveBeenCalledWith(
      expect.objectContaining({
        wingetId: 'DuongDieuPhap.ImageGlass',
        installerUrl: releaseAssetUrl,
        manifestInstallerUrl: manifestUrl,
        installerSha256: 'D'.repeat(64),
      }),
      expect.any(Array),
    );
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledOnce();
  });

  it('does not apply catalog retirement policy to a custom package', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'Autodesk.DesktopApp',
          sourceType: 'custom',
          installerSha256: '',
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(getPackageEligibilityBlocksMock.mock.calls[0][1]).toEqual([]);
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
  });

  it('forwards item relationships into the workflow inputs', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ items: [makeWin32Item({ relationships })] }),
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        wingetId: 'Test.App',
        relationships: JSON.stringify(relationships),
      }),
      undefined,
      expect.any(Object)
    );
  });

  const excluded = { type: 'exclusionGroup', intent: 'required', groupId: 'excluded' } as const;

  it('keeps unsplit lists intact and shares policy exclusions in either direction', async () => {
    const { mixesUpdateOnly, splitAssignments } = await import('@/lib/split-app');
    const available = { type: 'allUsers', intent: 'available' } as const;
    const update = { type: 'allDevices', intent: 'updateOnly' } as const;
    expect(mixesUpdateOnly([excluded])).toBe(false);
    expect(mixesUpdateOnly([available, excluded])).toBe(false);
    expect(mixesUpdateOnly([available, update, excluded])).toBe(true);
    const expected = { standard: [available, excluded], companion: [update, excluded] };
    expect(splitAssignments([available], [update, excluded])).toEqual(expected);
    expect(splitAssignments([available, excluded], [update, excluded])).toEqual(expected);
  });

  it('shares exclusions only with targeted apps and preserves saved lists', async () => {
    const { splitAssignments } = await import('@/lib/split-app');
    const standard = { type: 'allDevices', intent: 'required' } as const;
    const update = { type: 'allDevices', intent: 'updateOnly' } as const;
    const upper = { ...excluded, groupId: 'EXCLUDED' };
    const group = { type: 'group', groupId: upper.groupId, intent: 'required' } as const;
    expect(splitAssignments([excluded])).toEqual({ standard: [excluded], companion: [] });
    expect(splitAssignments([update, excluded])).toEqual({ standard: [], companion: [update, excluded] });
    expect(splitAssignments([standard, excluded])).toEqual({ standard: [standard, excluded], companion: [] });
    expect(splitAssignments([standard, excluded], [])).toEqual({ standard: [standard, excluded], companion: [] });
    expect(splitAssignments([group, excluded], [update, upper])).toEqual({
      standard: [group, excluded], companion: [update, upper],
    });
  });

  it('does not split Update Only and exclusions without another target', async () => {
    const { mixesUpdateOnly } = await import('@/lib/split-app');
    const assignments = [{ type: 'allUsers', intent: 'updateOnly' } as const, excluded];
    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [makeWin32Item({ assignments, separateUpdateOnlyApp: true })] }),
    }));
    expect(response.status).toBe(200);
    expect(mixesUpdateOnly(assignments)).toBe(false);
    expect(createMock).toHaveBeenCalledOnce();
    expect(createMock.mock.calls[0][0].package_config.assignments).toEqual(assignments);
    const { hasUpdateOnlyRequirement } = await import('@/packager/src/update-only-requirement');
    expect(hasUpdateOnlyRequirement(createMock.mock.calls[0][0].package_config.requirementRules)).toBe(true);
  });

  const customMsix = { sourceType: 'custom', wingetId: 'Custom.Vendor.App', installerType: 'msix',
    installerUrl: 'https://example.test/app.msix', uninstallCommand: 'MSIX_UNINSTALL:Vendor.App', installScope: 'user' } as const;

  it.each([true, false])('regenerates custom MSIX rules before split (%s)', async split => {
    const update = { type: 'allUsers', intent: 'updateOnly' } as const;
    const forged = buildCartItemRequirementRules('Wrong', 'exe', undefined, [update], '9.9')!;
    const other = { ruleType: 'requirement', keyPath: 'other' };
    const item = makeWin32Item({ ...customMsix, id: 'msix', separateUpdateOnlyApp: split,
      assignments: split ? [update, { type: 'allDevices', intent: 'required' }] : [update],
      requirementRules: [other, ...forged] });
    const response = await POST(new NextRequest('http://localhost/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token' }, body: JSON.stringify({ items: [item] }),
    }));
    expect(response.status).toBe(200);
    expect(createMock).toHaveBeenCalledTimes(split ? 2 : 1);
    if (split) expect(createMock.mock.calls[0][0].package_config.requirementRules).toEqual([other]);
    const rules = createMock.mock.calls[split ? 1 : 0][0].package_config.requirementRules;
    expect(rules).toEqual([other, expect.objectContaining({ runAsAccount: 'user' })]);
    expect(Buffer.from(rules[1].scriptContent, 'base64').toString()).toContain("Get-AppxPackage -Name 'Vendor.App'");
  });

  it.each([false, true])('stores start over and forces creation on every job (split %s)', async split => {
    const item = makeWin32Item({ id: 'start-over', startOver: true, separateUpdateOnlyApp: split,
      assignments: [{ type: 'allUsers', intent: 'updateOnly' }, { type: 'allDevices', intent: 'required' }] });
    const response = await POST(new NextRequest('http://localhost/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token' }, body: JSON.stringify({ items: [item] }),
    }));
    expect(response.status).toBe(200);
    expect(createMock).toHaveBeenCalledTimes(split ? 2 : 1);
    for (const [job] of createMock.mock.calls) {
      expect(job.package_config).toMatchObject({ startOver: true, forceCreate: true });
    }
  });

  it.each([{ startOver: 'true' }, { ...customMsix, startOver: true }])('strips invalid start over markers %j', async extra => {
    const response = await POST(new NextRequest('http://localhost/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token' }, body: JSON.stringify({ items: [makeWin32Item(extra)] }),
    }));
    expect(response.status).toBe(200);
    expect(createMock.mock.calls[0][0].package_config).not.toHaveProperty('startOver');
  });

  it('strips start over for same-app jobs', async () => {
    const target = '11111111-1111-4111-8111-111111111111';
    getLatestDeployedMock.mockResolvedValue(makeJob({ user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Test.App',
      intune_app_id: target, status: 'deployed' }));
    vi.mocked(acquireGraphToken).mockResolvedValue({ accessToken: 'fixture' } as Awaited<ReturnType<typeof acquireGraphToken>>);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ id: target, '@odata.type': '#microsoft.graph.win32LobApp' })));
    try {
      const item = makeWin32Item({ startOver: true, updateMode: 'sameApp', targetIntuneAppId: target });
      const response = await POST(new NextRequest('http://localhost/api/package', {
        method: 'POST', headers: { Authorization: 'Bearer test-token' }, body: JSON.stringify({ items: [item] }),
      }));
      expect(response.status).toBe(200);
      expect(createMock.mock.calls[0][0].package_config).not.toHaveProperty('startOver');
    } finally { vi.unstubAllGlobals(); }
  });

  describe('deployment insert acknowledgements', () => {
    const standard = { type: 'allDevices', intent: 'required' };
    const companion = { type: 'allUsers', intent: 'updateOnly' };
    const item = { ...makeWin32Item({ startOver: true, separateUpdateOnlyApp: true,
      assignments: [standard, companion] }), id: 'cart-ack' };
    const submit = async (value: unknown = item) => (await POST(new NextRequest('http://localhost/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token' }, body: JSON.stringify({ items: [value] }),
    }))).json();

    async function setup() {
      vi.stubEnv('DATABASE_PATH', ':memory:');
      const { sqliteDb, closeSqliteDb } = await import('@/lib/db/sqlite');
      onTestFinished(() => { closeSqliteDb(); vi.unstubAllEnvs(); });
      isSupabaseServerConfiguredMock.mockReturnValue(false);
      const create = vi.fn(sqliteDb.jobs.create.bind(sqliteDb.jobs));
      const read = vi.fn(sqliteDb.jobs.getById.bind(sqliteDb.jobs));
      getDatabaseMock.mockReturnValue({ ...sqliteDb, jobs: { ...sqliteDb.jobs, create, getById: read } });
      return { db: sqliteDb.jobs, create, read };
    }

    async function contentRetry() {
      const fixture = await setup();
      const target = '11111111-1111-4111-8111-111111111111';
      const link = { updateOnlyCompanion: true, updateOnlyCompanionOf: 'approved-standard' };
      const config = { ...makeWin32Item(), id: 'content-cart', updateMode: 'sameApp', targetIntuneAppId: target };
      await fixture.db.create(makeJob({ id: 'base', tenant_id: 'tenant-1', version: '0.9',
        installer_type: 'exe', installer_url: config.installerUrl, package_config: link }));
      await fixture.db.update('base', { status: 'deployed', intune_app_id: target });
      const original = await fixture.db.create(makeJob({
        id: 'failed-content', tenant_id: 'tenant-1', status: 'failed',
        package_config: { ...config, ...link, updateOnlyCompanionOf: 'old-standard' },
        architecture: 'x64', installer_type: 'exe', installer_url: config.installerUrl,
        installer_sha256: config.installerSha256, install_scope: 'machine',
      }));
      vi.mocked(acquireGraphToken).mockResolvedValue({ accessToken: 'fake-token' } as Awaited<ReturnType<typeof acquireGraphToken>>);
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ id: target, '@odata.type': '#microsoft.graph.win32LobApp' })));
      onTestFinished(() => { vi.unstubAllGlobals(); });
      const retry = (id = original.id) => POST(new NextRequest('http://localhost/api/package', {
        method: 'POST', headers: { Authorization: 'Bearer test-token' },
        body: JSON.stringify({ retryCompanionJobId: id, items: [{ ...config, targetIntuneAppId: 'other' }] }),
      }));
      return { ...fixture, retry, target, link, config, original };
    }

    it.each(['concurrent', 'insert', 'claim', 'read'])('recovers companion content retries through publication (%s)', async mode => {
      const { db, create, read, retry, target, link, original } = await contentRetry();
      if (mode === 'claim') {
        getDatabaseMock().jobs.update = vi.fn(async (...args: Parameters<typeof db.update>) => {
          const saved = await db.update(...args);
          if (saved && args[1].error_details) throw new Error('lost claim response');
          return saved;
        });
      } else if (mode !== 'concurrent') {
        create.mockImplementationOnce(async data => { await db.create(data); throw new Error('lost insert response'); });
        if (mode === 'read') read.mockResolvedValueOnce(original).mockResolvedValueOnce(null);
      }
      const responses = await Promise.all(mode === 'concurrent' ? [retry(), retry()] : [retry()]);
      const id = create.mock.calls[0][0].id!;
      for (const response of responses) {
        if (mode === 'read') expect(response.status).toBe(503);
        else expect((await response.json()).jobs).toMatchObject([{ id }]);
      }
      expect((await (await retry()).json()).jobs).toMatchObject([{ id }]);
      const approved = { updateMode: 'sameApp', targetIntuneAppId: target };
      expect((await db.getById(id))?.package_config).toMatchObject({ ...approved, ...link });
      await db.update(id, { status: 'deployed', intune_app_id: target, completed_at: new Date().toISOString() });
      expect((await (await retry()).json()).jobs).toMatchObject([{ id, status: 'deployed' }]);
      expect(await db.getByUserId('user-1')).toHaveLength(3);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
      expect(triggerPackagingWorkflowMock.mock.calls[0][0]).toMatchObject(approved);
    });

    it.each(['cancel QA', 'dismiss failure'])('advances concurrent content retries once after %s', async mode => {
      const { db, retry, target, link } = await contentRetry();
      if (mode === 'cancel QA') {
        isSupabaseServerConfiguredMock.mockReturnValue(true);
        ensureQaDemandMock.mockResolvedValueOnce({ state: 'waiting', identity: {}, candidateId: 'candidate' });
      }
      const first = (await (await retry()).json()).jobs[0];
      isSupabaseServerConfiguredMock.mockReturnValue(false);
      if (mode === 'cancel QA') {
        expect(first.status).toBe('awaiting_qa');
      } else {
        await db.update(first.id, { status: 'failed', callback_run_id: '123', upload_started_at: 'earlier',
          error_details: { intuneResourceState: 'activation_refused' } });
        expect((await retry()).status).toBe(409);
      }
      await cancelAttempt(first.id, mode === 'dismiss failure');
      const [a, b] = await Promise.all([retry(), retry()]);
      expect([a.status, b.status]).toEqual([200, 200]);
      const next = (await a.json()).jobs[0];
      expect(next.id).not.toBe(first.id);
      expect((await b.json()).jobs).toMatchObject([{ id: next.id }]);
      expect((await (await retry()).json()).jobs).toMatchObject([{ id: next.id }]);
      expect((await db.getById(next.id))?.package_config).toMatchObject({ ...link, targetIntuneAppId: target });
      expect(await db.getByUserId('user-1')).toHaveLength(mode === 'cancel QA' ? 4 : 3);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(mode === 'cancel QA' ? 1 : 2);
    });

    it.each(['activation_unconfirmed', 'unknown'])('blocks hidden content retries with outcome %s', async state => {
      const { db, retry } = await contentRetry();
      const { id } = (await (await retry()).json()).jobs[0];
      await db.update(id, { status: 'failed', callback_run_id: '123', error_details: { intuneResourceState: state } });
      await cancelAttempt(id, true);
      expect((await retry()).status).toBe(409);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledOnce();
    });

    it('does not dispatch a stale pending insert after a replay consumes its claim', async () => {
      const { db, create, retry } = await contentRetry();
      let replayId: string | undefined;
      create.mockImplementationOnce(async data => {
        const pending = await db.create(data);
        replayId = (await (await retry()).json()).jobs[0].id;
        return pending;
      });
      const response = await retry();
      expect(response.status).toBe(200);
      expect(replayId).toBe((await response.json()).jobs[0].id);
      expect(create).toHaveBeenCalledTimes(2);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
    });

    it('refuses a content retry when the approved app has lost its companion role', async () => {
      const { db, retry, create } = await contentRetry();
      await db.update('base', { package_config: {} });
      expect((await retry()).status).toBe(409);
      expect(create).not.toHaveBeenCalled();
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    });

    it('requires the latest failed content job to authorize each generation', async () => {
      const { db, retry } = await contentRetry();
      const { id } = (await (await retry()).json()).jobs[0];
      await db.update(id, { status: 'failed' });
      expect((await retry()).status).toBe(409);
      const [a, b] = await Promise.all([retry(id), retry(id)]);
      const next = (await a.json()).jobs[0];
      expect(next.id).not.toBe(id);
      expect((await b.json()).jobs).toMatchObject([{ id: next.id }]);
      expect(await db.getByUserId('user-1')).toHaveLength(4);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(2);
    });

    it.each(['id', 'tenant_id', 'targetIntuneAppId', 'updateOnlyCompanion'])('rejects mismatched content recovery (%s)', async field => {
      const { db, retry, create, read, original } = await contentRetry();
      create.mockImplementationOnce(async data => {
        const saved = await db.create(data);
        read.mockResolvedValueOnce(field === 'id' || field === 'tenant_id' ? { ...saved, [field]: 'other' }
          : { ...saved, package_config: { ...saved.package_config as object, [field]: 'other' } });
        throw new Error('lost insert response');
      });
      expect((await retry(original.id)).ok).toBe(false);
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    });

    it('reuses the verified companion content cart job on concurrent submit', async () => {
      const { config, db } = await contentRetry();
      const [a, b] = await Promise.all([submit(config), submit(config)]);
      expect(b.jobs).toMatchObject([{ id: a.jobs[0].id }]);
      expect(await db.getByUserId('user-1')).toHaveLength(3);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
    });

    it.each(['concurrent', 'insert', 'claim', 'read', 'legacy'])('deduplicates ordinary content cart submissions (%s)', async mode => {
      const { config, db, create, read, target } = await contentRetry();
      await db.update('base', { package_config: {} });
      const value = mode === 'legacy' ? { ...config, id: undefined } : config;
      if (mode === 'claim') {
        getDatabaseMock().jobs.update = vi.fn(async (...args: Parameters<typeof db.update>) => {
          const saved = await db.update(...args);
          if (saved && args[1].error_details) throw new Error('lost claim response');
          return saved;
        });
      } else if (mode === 'insert' || mode === 'read') {
        create.mockImplementationOnce(async data => { await db.create(data); throw new Error('lost insert response'); });
        if (mode === 'read') read.mockResolvedValueOnce(null);
      }
      const [first, second] = mode === 'concurrent'
        ? await Promise.all([submit(value), submit(value)]) : [await submit(value), await submit(value)];
      const id = create.mock.calls[0][0].id!;
      if (mode === 'read') expect(first.success).toBe(false);
      else expect(first.jobs).toMatchObject([{ id }]);
      expect(second.jobs).toMatchObject([{ id }]);
      expect((await db.getById(id))?.package_config).not.toHaveProperty('updateOnlyCompanion');
      await db.update(id, { status: 'deployed', intune_app_id: target, completed_at: new Date().toISOString() });
      expect((await submit(value)).jobs).toMatchObject([{ id, status: 'deployed' }]);
      expect(await db.getByUserId('user-1')).toHaveLength(3);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledOnce();
    });

    it('requires an explicit ordinary content retry for a failed cart job', async () => {
      const { config, db } = await contentRetry();
      await db.update('base', { package_config: {} });
      const { id } = (await submit(config)).jobs[0];
      await db.update(id, { status: 'failed', callback_run_id: '123',
        error_details: { intuneResourceState: 'activation_refused' } });
      expect((await submit(config)).jobs).toEqual([]);
      const retry = () => POST(new NextRequest('http://localhost/api/package', {
        method: 'POST', headers: { Authorization: 'Bearer test-token' },
        body: JSON.stringify({ retryJobId: id, items: [config] }),
      }));
      const [a, b] = await Promise.all([retry(), retry()]);
      const next = (await a.json()).jobs[0];
      expect(next.id).not.toBe(id);
      expect((await b.json()).jobs).toMatchObject([{ id: next.id }]);
      expect((await submit(config)).jobs).toEqual([]);
      expect(await db.getByUserId('user-1')).toHaveLength(4);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(2);
    });

    async function ordinaryRetry(localPackager: boolean) {
      const fixture = await setup();
      getFeatureFlagsMock.mockReturnValue({ pipeline: true, localPackager });
      const config = makeWin32Item({ startOver: true, forceCreate: true });
      const original = await fixture.db.create(makeJob({
        tenant_id: 'tenant-1', status: 'failed', package_config: config,
        installer_type: config.installerType, installer_url: config.installerUrl,
      }));
      const retry = (job = original) => POST(new NextRequest('http://localhost/api/package', {
        method: 'POST', headers: { Authorization: 'Bearer test-token' },
        body: JSON.stringify({ retryJobId: job.id, items: [job.package_config] }),
      }));
      return { ...fixture, original, retry };
    }

    it.each([true, false])('deduplicates ordinary retries through dispatch and publication (local %s)', async local => {
      const { db, original, retry } = await ordinaryRetry(local);
      const responses = await Promise.all([retry(), retry()]);
      expect(responses.map(r => r.status)).toEqual([200, 200]);
      const [first, second] = await Promise.all(responses.map(r => r.json()));
      const id = first.jobs[0].id;
      expect(id).not.toBe(original.id);
      expect(second.jobs).toMatchObject([{ id }]);
      expect((await (await retry()).json()).jobs).toMatchObject([{ id }]);
      expect((await db.getById(id))?.package_config).toMatchObject({ startOver: true, forceCreate: true });
      if (local) {
        expect((await db.claim(id, 'worker'))?.id).toBe(id);
        expect(await db.claim(id, 'other-worker')).toBeNull();
      }
      await db.update(id, { status: 'deployed', intune_app_id: 'app' });
      expect((await (await retry()).json()).jobs).toMatchObject([{ id, status: 'deployed' }]);
      expect(await db.getByUserId('user-1')).toHaveLength(2);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(local ? 0 : 1);
    });

    it.each(['insert', 'claim', 'read'])('recovers lost ordinary retry %s acknowledgements without another dispatch', async lost => {
      const { db, create, read, retry, original } = await ordinaryRetry(false);
      if (lost === 'claim') {
        getDatabaseMock().jobs.update = vi.fn(async (...args: Parameters<typeof db.update>) => {
          const saved = await db.update(...args);
          if (saved && args[1].error_details) throw new Error('lost claim response');
          return saved;
        });
      } else {
        create.mockImplementationOnce(async data => { await db.create(data); throw new Error('lost insert response'); });
        if (lost === 'read') read.mockResolvedValueOnce(original).mockResolvedValueOnce(null);
      }
      const result = await retry();
      if (lost === 'read') expect(result.ok).toBe(false);
      else expect((await result.json()).jobs).toHaveLength(1);
      const replacement = (await (await retry()).json()).jobs[0];
      expect(replacement.id).not.toBe(original.id);
      expect(await db.getByUserId('user-1')).toHaveLength(2);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
    });

    async function cancelAttempt(jobId: string, dismiss: boolean) {
      const { POST: cancel } = await import('./cancel/route');
      const response = await cancel(new NextRequest('http://localhost/api/package/cancel', {
        method: 'POST', headers: { Authorization: 'Bearer test-token' },
        body: JSON.stringify({ jobId, dismiss }),
      }));
      expect(response.status).toBe(200);
    }

    it.each(['cancel QA', 'dismiss failure'])('advances concurrent ordinary retries once after %s', async mode => {
      const { db, retry } = await ordinaryRetry(false);
      if (mode === 'cancel QA') {
        isSupabaseServerConfiguredMock.mockReturnValue(true);
        ensureQaDemandMock.mockResolvedValueOnce({ state: 'waiting', identity: {}, candidateId: 'candidate' });
      }
      const first = (await (await retry()).json()).jobs[0];
      isSupabaseServerConfiguredMock.mockReturnValue(false);
      if (mode === 'cancel QA') {
        expect(first.status).toBe('awaiting_qa');
      } else {
        await db.update(first.id, { status: 'failed', callback_run_id: '123', upload_started_at: 'earlier',
          error_details: { intuneResourceState: 'create_refused' } });
        expect((await retry()).status).toBe(409);
      }
      await cancelAttempt(first.id, mode === 'dismiss failure');
      const [a, b] = await Promise.all([retry(), retry()]);
      expect([a.status, b.status]).toEqual([200, 200]);
      const next = (await a.json()).jobs[0];
      expect(next.id).not.toBe(first.id);
      expect((await b.json()).jobs).toMatchObject([{ id: next.id }]);
      expect((await (await retry()).json()).jobs).toMatchObject([{ id: next.id }]);
      expect(await db.getByUserId('user-1')).toHaveLength(mode === 'cancel QA' ? 3 : 2);
      if (mode === 'dismiss failure') expect((await db.getById(first.id))?.archived_at).toBeTruthy();
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(mode === 'cancel QA' ? 1 : 2);
    });

    it('walks dismissed pre-dispatch failures to the same ordinary successor as a direct retry', async () => {
      const { db, retry } = await ordinaryRetry(true);
      const first = (await (await retry()).json()).jobs[0];
      const failed = await db.update(first.id, { status: 'failed' });
      expect((await retry()).status).toBe(409);
      const second = (await (await retry(failed!)).json()).jobs[0];
      await cancelAttempt(first.id, true);
      expect((await (await retry()).json()).jobs).toMatchObject([{ id: second.id }]);
      await db.update(second.id, { status: 'qa_failed' });
      await cancelAttempt(second.id, true);
      const third = (await (await retry()).json()).jobs[0];
      expect([first.id, second.id]).not.toContain(third.id);
      expect((await db.claim(third.id, 'worker'))?.id).toBe(third.id);
      expect(await db.claim(third.id, 'other-worker')).toBeNull();
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    });

    it.each([
      { error_code: 'INTUNE_APPROVAL_REQUIRED' }, { error_category: 'approval' },
      { error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED' }, { intune_app_id: 'app' },
      { upload_started_at: 'earlier' }, { github_run_id: '123' }, { claimed_at: 'earlier' },
      { error_details: { splitDispatchClaim: 'owner' } }, { error_details: { intuneResourceState: 'unknown' } },
      { status_message: 'Waiting to start deployment retry' },
      { status: 'cancelled', cancelled_at: 'earlier', error_message: 'Job cancelled by user' },
    ])('refuses an ambiguous archived ordinary retry %j', async evidence => {
      const { db, retry } = await ordinaryRetry(false);
      const { id } = (await (await retry()).json()).jobs[0];
      await db.update(id, { status: 'failed', error_details: null, ...evidence });
      await cancelAttempt(id, true);
      expect((await retry()).status).toBe(409);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
    });

    it('requires an explicit retry of the latest confirmed failure before creating another ordinary job', async () => {
      const { db, retry } = await ordinaryRetry(false);
      const { id } = (await (await retry()).json()).jobs[0];
      await db.update(id, { status: 'failed', upload_started_at: 'earlier', callback_run_id: '123' });
      expect((await retry()).status).toBe(409);
      expect((await retry((await db.getById(id))!)).status).toBe(409);
      await db.update(id, { error_details: { intuneResourceState: 'create_refused' } });
      expect((await retry()).status).toBe(409);
      const failed = (await db.getById(id))!;
      const [a, b] = await Promise.all([retry(failed), retry(failed)]);
      const next = (await a.json()).jobs[0];
      expect((await b.json()).jobs).toMatchObject([{ id: next.id }]);
      expect(next.id).not.toBe(id);
      expect(await db.getByUserId('user-1')).toHaveLength(3);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(2);
    });

    it.each(['standard', 'companion'])('reports both jobs when the %s insert commits then throws', async half => {
      const { db, create } = await setup();
      getFeatureFlagsMock.mockReturnValue({ pipeline: true, localPackager: true });
      if (half === 'companion') create.mockImplementationOnce(db.create.bind(db));
      create.mockImplementationOnce(async data => { await db.create(data); throw new Error('response lost'); });
      const result = await submit();
      expect(result.errors).toBeUndefined();
      expect(result.jobs).toMatchObject([{ variant: 'standard' }, { variant: 'companion',
        package_config: { updateOnlyCompanionOf: result.jobs[0].id } }]);
      expect(await db.getByUserId('user-1')).toHaveLength(2);
    });

    it.each(['standard', 'companion'])('reuses a late %s commit after a partial response', async half => {
      const { db, create, read } = await setup();
      getFeatureFlagsMock.mockReturnValue({ pipeline: true, localPackager: true });
      const missing = half === 'standard' ? 0 : 1;
      if (missing) create.mockImplementationOnce(db.create.bind(db));
      create.mockRejectedValueOnce(new Error('timeout'));
      read.mockResolvedValueOnce(null);
      const first = await submit();
      expect(first.jobs).toHaveLength(1);
      const late = await db.create(create.mock.calls[missing][0]);
      await db.update(late.id, { status: 'packaging', packager_id: 'active' });
      const retry = await submit({ ...item, splitSiblingJobId: first.jobs[0].id,
        assignments: [missing ? companion : standard] });
      expect(retry.jobs).toMatchObject([{ id: late.id, status: 'packaging', variant: half }]);
      expect(await db.getByUserId('user-1')).toHaveLength(2);
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    });

    it.each(['throw', 'missing'])('reconciles a committed claim with a %s response once per half', async mode => {
      const { db } = await setup();
      const claims = new Set<string>();
      getDatabaseMock().jobs.update = async (...args: Parameters<typeof db.update>) => {
        const row = await db.update(...args);
        if (row && args[2]?.status_message === 'Waiting to start split deployment') {
          claims.add((row.error_details as { splitDispatchClaim: string }).splitDispatchClaim);
          if (mode === 'throw') throw new Error('lost');
          return null;
        }
        return row;
      };
      const [a, b] = await Promise.all([submit(), submit()]);
      expect(a.jobs).toHaveLength(2);
      expect(b.jobs).toHaveLength(2);
      expect(claims.size).toBe(2);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(2);
      expect(await db.getByUserId('user-1')).toHaveLength(2);
    });

    it.each(['temporary', 'persistent', 'concurrent'])('recovers unreadable claims safely after a %s outage', async mode => {
      const { db, read } = await setup();
      const adapter = getDatabaseMock().jobs;
      adapter.update = async (...args: Parameters<typeof db.update>) => {
        const row = await db.update(...args);
        if (!row || args[2]?.status_message !== 'Waiting to start split deployment') return row;
        if (mode === 'concurrent') await db.update(row.id, { error_details: { splitDispatchClaim: 'other' } });
        read.mockRejectedValueOnce(new Error('offline'));
        if (mode !== 'temporary') read.mockRejectedValueOnce(new Error('offline'));
        throw new Error('lost acknowledgement');
      };
      const first = await submit();
      adapter.update = db.update.bind(db);
      expect(first.jobs).toHaveLength(mode === 'temporary' ? 2 : 0);
      if (mode === 'concurrent') {
        for (const job of await db.getByUserId('user-1')) {
          expect(job.error_details).toEqual({ splitDispatchClaim: 'other' });
        }
        expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
        return;
      }
      expect((await submit()).jobs).toHaveLength(2);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(2);
      expect(await db.getByUserId('user-1')).toHaveLength(2);
    });

    it.each(['foreign', 'cancelled', 'archived', 'deployed', 'failed', 'other claim'])(
      'does not dispatch after ambiguous claim readback is %s', async mode => {
        const { db, read } = await setup();
        getDatabaseMock().jobs.update = async (...args: Parameters<typeof db.update>) => {
          const row = await db.update(...args);
          if (!row || !args[2]?.status_message) return row;
          read.mockResolvedValueOnce({ ...row, ...(mode === 'foreign' ? { user_id: 'other' }
            : mode === 'archived' ? { archived_at: new Date().toISOString() }
            : mode === 'other claim' ? { error_details: { splitDispatchClaim: 'other' } } : { status: mode }) });
          throw new Error('response lost');
        };
        const result = await submit();
        if (!['deployed', 'other claim'].includes(mode)) expect(result.success).toBe(false);
        expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      });

    const retryJob = async (job: PackagingJob, half: string) => (await POST(new NextRequest('http://localhost/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token' },
      body: JSON.stringify({ items: [job.package_config], forceCreate: false,
        [half === 'standard' ? 'retrySplitStandardJobId' : 'retryCompanionJobId']: job.id }),
    }))).json();

    for (const half of ['standard', 'companion']) {
      it.each(['cancelled', 'failed', 'qa_failed', 'dismissed'])(
        'converges on one %s replacement when retrying the original and its successor (' + half + ')', async status => {
          const { db } = await setup();
          const pair = await submit();
          const first = pair.jobs[half === 'standard' ? 0 : 1];
          await db.update(first.id, { status: 'failed' });
          const second = (await retryJob(first, half)).jobs[0];
          await db.update(second.id, {
            status: status === 'dismissed' ? 'failed' : status,
            ...(status === 'dismissed' && { archived_at: new Date().toISOString() }),
            ...(status === 'cancelled' && { cancelled_at: new Date().toISOString() }),
          });
          const results = await Promise.all([retryJob(first, half), retryJob(second, half)]);
          const third = results.find(result => result.jobs?.length)?.jobs[0];
          expect(third).toMatchObject({ variant: half, package_config: half === 'standard'
            ? { splitStandardJobId: pair.jobs[0].id } : { updateOnlyCompanionOf: pair.jobs[0].id } });
          expect(third.id).not.toBe(second.id);
          for (const result of results) {
            if (result.error) expect(result.error).toContain('still in progress');
            else expect(result.jobs[0].id).toBe(third.id);
          }
          await db.update(third.id, { status: 'deployed', intune_app_id: 'app' });
          expect((await retryJob(first, half)).jobs[0].id).toBe(third.id);
          expect(await db.getByUserId('user-1')).toHaveLength(status === 'dismissed' ? 3 : 4);
          if (status === 'dismissed') expect((await db.getById(second.id))?.archived_at).toBeTruthy();
          expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(4);
        });
    }

    it.each(['cart', 'sibling', 'absent'] as const)('checks other companion attempts before replay (%s)', async mode => {
      const { db, create } = await setup();
      if (mode === 'absent') {
        create.mockImplementationOnce(db.create.bind(db)).mockRejectedValueOnce(new Error('not inserted'));
      }
      const pair = await submit();
      expect(pair.jobs).toHaveLength(mode === 'absent' ? 1 : 2);
      if (mode !== 'absent') await db.update(pair.jobs[1].id, { status: 'failed' });
      const other = await db.create({ ...create.mock.calls[1][0], id: crypto.randomUUID(), is_auto_update: true });
      await db.update(other.id, { status: 'failed', callback_run_id: '78',
        error_details: { intuneResourceState: 'retained_committed_app' } });
      triggerPackagingWorkflowMock.mockClear();
      const result = await submit(mode === 'cart' ? item :
        { ...item, splitSiblingJobId: pair.jobs[0].id, assignments: [companion] });
      expect(result.errors).toMatchObject([{ variant: 'companion', error: expect.stringContaining('still in progress') }]);
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      expect(await db.getByUserId('user-1')).toHaveLength(pair.jobs.length + 1);
    });

    it('replays a cancelled cart pair once and preserves its first standard ID across both chains', async () => {
      const { db } = await setup();
      const pair = await submit();
      for (const job of pair.jobs) await db.update(job.id, { status: 'cancelled', cancelled_at: new Date().toISOString(),
        package_config: { ...job.package_config, installerUrl: 'https://example.org/refreshed' } });
      const [a, b] = await Promise.all([submit(), submit()]);
      expect(a.jobs).toMatchObject([{ package_config: { splitStandardJobId: pair.jobs[0].id } },
        { package_config: { updateOnlyCompanionOf: pair.jobs[0].id } }]);
      expect(b.jobs.map((job: PackagingJob) => job.id).sort()).toEqual(a.jobs.map((job: PackagingJob) => job.id).sort());
      expect(await db.getByUserId('user-1')).toHaveLength(4);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(4);
    });

    it.each([{ error_code: 'WORKFLOW_RESULT_UNKNOWN' }, { error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED' },
      { error_code: 'WORKFLOW_DISPATCH_UNRECONCILED' }, { error_details: { workflow_dispatch_unconfirmed_at: 'then' } },
      { intune_app_id: 'app' }, { intune_app_id: 'checkpoint', packager_id: 'worker' },
      { upload_started_at: 'then', packager_id: 'lost-worker' }, { error_details: { intuneAppId: 'app' } }])(
      'holds uncertain failures for both cart and direct retry %j', async evidence => {
        const { db } = await setup();
        const pair = await submit();
        for (const job of pair.jobs) {
          await db.update(job.id, { status: 'failed', ...evidence });
          expect((await retryJob(job, job.variant)).error).toContain('Check its status');
        }
        const result = await submit();
        expect(result.success).toBe(false);
        expect(result.errors).toHaveLength(2);
        expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(2);
      });

    it.each(['standard', 'companion'] as const)('retries the %s once after a worker proves no app was created', async half => {
      const { db } = await setup();
      getFeatureFlagsMock.mockReturnValue({ pipeline: true, localPackager: true });
      const pair = await submit();
      const job = pair.jobs[half === 'standard' ? 0 : 1];
      const worker = await import('@/app/api/packager/jobs/route');
      const report = (method: 'POST' | 'PATCH', fields = {}) => worker[method](new NextRequest('http://localhost/api/packager/jobs', {
        method, headers: { Authorization: 'Bearer fixture-worker' },
        body: JSON.stringify({ jobId: job.id, packagerId: 'worker', ...fields }),
      }));
      const claim = await report('POST');
      expect(claim.status).toBe(200);
      const claimedAt = (await claim.json()).job.claimed_at;
      expect((await report('PATCH', { status: 'uploading' })).status).toBe(200);
      expect((await db.getById(job.id))?.upload_started_at).toBeTruthy();
      expect((await report('PATCH', { status: 'failed', claimedAt, noAppCreated: true, error: '403' })).status).toBe(200);
      expect((await db.getById(job.id))?.upload_started_at).toBeNull();
      const retry = await retryJob(job, half);
      expect(retry.jobs).toMatchObject([{ variant: half, status: 'queued' }]);
      expect(retry.jobs[0].id).not.toBe(job.id);
      expect((await submit()).jobs).toContainEqual(expect.objectContaining({ id: retry.jobs[0].id }));
      expect(await db.getByUserId('user-1')).toHaveLength(3);
    });

    it.each(['create_refused', 'deleted_uncommitted_app', 'retained_committed_app', 'not_applicable'])(
      'retries a hosted upload only with a definite no-app result (%s)', async intuneResourceState => {
        const { db } = await setup();
        const initial = await submit();
        for (const job of initial.jobs) await db.update(job.id, {
          status: 'failed', callback_run_id: '51', upload_started_at: 'then',
          error_details: { intuneResourceState }, error_code: 'INTUNE_FORBIDDEN',
        });
        const retry = await submit();
        const safe = ['create_refused', 'deleted_uncommitted_app'].includes(intuneResourceState);
        expect(retry.jobs).toHaveLength(safe ? 2 : 0);
        expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(safe ? 4 : 2);
      });

    it.each(['standard', 'companion'] as const)('protects the %s from replay after hosted upload and cancellation', async half => {
      const { db } = await setup();
      const { POST: callback } = await import('./callback/route');
      const { POST: cancel } = await import('./cancel/route');
      const { createHmac } = await import('node:crypto');
      const initial = await submit();
      const job = initial.jobs[half === 'standard' ? 0 : 1];
      vi.stubEnv('CALLBACK_SECRET', 'test-ack');
      const send = async (status: string, progress: number) => {
        const body = JSON.stringify({ jobId: job.id, status, runId: '51', progress,
          ...(status === 'deployed' && { intuneAppId: 'late-app' }) });
        const signature = createHmac('sha256', 'test-ack').update(body).digest('base64');
        const result = await callback(new NextRequest('http://localhost/api/package/callback', {
          method: 'POST', headers: { 'X-Signature': signature }, body,
        }));
        expect(result.status).toBe(200);
        return result.json();
      };
      expect((await send('packaging', 50)).success).toBe(true);
      expect((await db.getById(job.id))?.upload_started_at).toBeNull();
      expect((await send('uploading', 70)).success).toBe(true);
      const started = (await db.getById(job.id))?.upload_started_at;
      expect((await send('uploading', 90)).success).toBe(true);
      expect((await db.getById(job.id))?.upload_started_at).toBe(started);
      const result = await cancel(new NextRequest('http://localhost/api/package/cancel', {
        method: 'POST', headers: { Authorization: 'Bearer test-token' }, body: JSON.stringify({ jobId: job.id }),
      }));
      expect(result.status).toBe(200);
      expect((await send('deployed', 100)).ignored).toBe(true);
      const saved = await db.getById(job.id);
      expect(saved).toMatchObject({ status: 'cancelled', progress_percent: 90, upload_started_at: started });
      const firstReplay = await submit();
      expect(firstReplay.errors).toMatchObject([{ variant: half, error: expect.stringContaining('Check its status') }]);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(2);
      expect(started).toEqual(expect.any(String));
      expect((await retryJob(job, half)).error).toContain('Check its status');
      // Previously cancelled jobs have only the progress sent by the workflow.
      await db.update(job.id, { upload_started_at: null, progress_percent: 70 });
      expect((await retryJob(job, half)).error).toContain('Check its status');
      expect((await submit()).errors).toMatchObject([{ variant: half, error: expect.stringContaining('Check its status') }]);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(2);
      expect(await db.getByUserId('user-1')).toHaveLength(2);
    });

    it('restarts confirmed pre-upload cancellations even after a packaging callback', async () => {
      const { db } = await setup();
      const pair = await submit();
      for (const job of pair.jobs) await db.update(job.id, { status: 'cancelled', github_run_id: '51',
        callback_run_id: '51', progress_percent: 50, cancelled_at: new Date().toISOString() });
      expect((await submit()).jobs).toHaveLength(2);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(4);
    });

    it('recovers both lost responses after reads fail and dispatches each job only once', async () => {
      const { db, create, read } = await setup();
      create.mockImplementationOnce(async data => { await db.create(data); throw new Error('timeout'); })
        .mockImplementationOnce(async data => { await db.create(data); return null as unknown as PackagingJob; });
      read.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
      expect((await submit()).jobs).toHaveLength(0);
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      const saved = await db.getByUserId('user-1');
      expect(saved).toHaveLength(2);
      const [a, b] = await Promise.all([submit(), submit()]);
      for (const result of [a, b]) {
        expect(result.jobs.map((job: PackagingJob) => job.id).sort()).toEqual(saved.map(job => job.id).sort());
      }
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(2);
      expect(await db.getByUserId('user-1')).toHaveLength(2);
    });

    it('replaces a confirmed failed dispatch once while retaining the original standard binding', async () => {
      const { db } = await setup();
      triggerPackagingWorkflowMock.mockRejectedValueOnce(new Error('dispatch failed'));
      const first = await submit();
      expect(first.jobs).toMatchObject([{ variant: 'companion' }]);
      const retry = { ...item, splitSiblingJobId: first.jobs[0].id, assignments: [standard] };
      const replacement = await submit(retry);
      expect(replacement.jobs).toMatchObject([{ variant: 'standard',
        package_config: { splitStandardJobId: first.jobs[0].package_config.updateOnlyCompanionOf } }]);
      expect((await submit(retry)).jobs[0].id).toBe(replacement.jobs[0].id);
      expect(await db.getByUserId('user-1')).toHaveLength(3);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(3);
    });

    it.each(['id', 'user_id', 'tenant_id', 'winget_id', 'version', 'config.id', 'config.updateOnlyCompanion',
      'config.updateOnlyCompanionOf', 'config.assignments'])('rejects a mismatched readback for %s', async field => {
      const { db, read } = await setup();
      const first = await submit();
      const saved = (await db.getById(first.jobs[1].id))!;
      if (field.startsWith('config.')) Object.assign(saved.package_config as object, { [field.slice(7)]: 'foreign' });
      else Object.assign(saved, { [field]: 'foreign' });
      read.mockResolvedValueOnce(first.jobs[0]).mockResolvedValueOnce(saved);
      const retry = await submit({ ...item, splitSiblingJobId: first.jobs[0].id, assignments: [companion] });
      expect(retry.jobs).toHaveLength(0);
      expect(retry.errors).toMatchObject([{ variant: 'companion' }]);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(2);
    });
  });

  it.each(['create standard', 'create companion', 'dispatch standard', 'dispatch companion'])(
    'retries only the missing split job after a failure at %s', async scenario => {
      const standard = { type: 'allDevices', intent: 'required' };
      const companion = { type: 'allUsers', intent: 'updateOnly' };
      const item = { ...makeWin32Item({ assignments: [standard, companion], separateUpdateOnlyApp: true }), id: 'cart-split' };
      const submit = async (value: unknown) => (await POST(new NextRequest('http://localhost/api/package', {
        method: 'POST', headers: { Authorization: 'Bearer test-token' }, body: JSON.stringify({ items: [value] }),
      }))).json();
      const failedStandard = scenario.endsWith('standard');
      const fail = scenario.startsWith('create') ? createMock : triggerPackagingWorkflowMock;
      if (scenario === 'create companion') createMock.mockImplementationOnce(async job => ({ ...job, created_at: new Date().toISOString() }));
      if (scenario === 'dispatch companion') triggerPackagingWorkflowMock.mockResolvedValueOnce({ success: true });
      fail.mockRejectedValueOnce(new Error('fixture failure'));
      const result = await submit(item);
      const variant = failedStandard ? 'standard' : 'companion';
      expect(result.errors).toMatchObject([{ itemId: item.id, variant }]);
      expect(result.jobs).toHaveLength(1);
      const sibling = result.jobs[0];
      getDatabaseMock().jobs.getById = vi.fn().mockResolvedValue(sibling);
      createMock.mockClear();
      triggerPackagingWorkflowMock.mockClear();
      const retry = await submit({ ...item, splitSiblingJobId: sibling.id, assignments: [failedStandard ? standard : companion] });
      expect(retry.jobs).toMatchObject([{ variant }]);
      expect(createMock).toHaveBeenCalledTimes(1);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
      expect(retry.jobs[0].package_config).toMatchObject(failedStandard
        ? { splitStandardJobId: sibling.package_config.updateOnlyCompanionOf, assignments: [standard] }
        : { updateOnlyCompanionOf: sibling.id, intuneDisplayName: 'Test App (Update Only)', assignments: [companion] });
    });

  it.each([undefined, ' ', 1])('rejects split orders without a stable cart item ID (%j)', async id => {
    const item = makeWin32Item({ id, separateUpdateOnlyApp: true, assignments: [
      { type: 'allUsers', intent: 'updateOnly' }, { type: 'allDevices', intent: 'required' },
    ] });
    const response = await POST(new NextRequest('http://localhost/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token' }, body: JSON.stringify({ items: [item] }),
    }));
    expect(await response.json()).toMatchObject({ jobs: [], errors: [{ error: 'Split deployments require a cart item ID.' }] });
    expect(createMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it.each([true, false])('publishes the Update Only app separately when selected (%s)', async separateUpdateOnlyApp => {
    const required = { type: 'allDevices', intent: 'required' } as const;
    const updateOnly = { type: 'allUsers', intent: 'updateOnly' } as const;
    const { buildCartItemRequirementRules } = await import('@/lib/requirement-rules');
    const requirementRules = buildCartItemRequirementRules('Test App', 'exe', undefined, [updateOnly], '1.0.0');
    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [makeWin32Item({
        id: 'selection', assignments: [required, updateOnly, excluded], assignmentsSource: 'settings', requirementRules, separateUpdateOnlyApp,
      })] }),
    }));

    expect(response.status).toBe(200);
    expect(createMock).toHaveBeenCalledTimes(separateUpdateOnlyApp ? 2 : 1);
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(separateUpdateOnlyApp ? 2 : 1);
    const [standard, companion] = createMock.mock.calls.map(([job]) => job);
    expect(standard.package_config).not.toHaveProperty('assignmentsSource');
    expect(standard.package_config.assignments).toEqual(separateUpdateOnlyApp ? [required, excluded] : [required, updateOnly, excluded]);
    expect(standard.package_config.requirementRules).toEqual(separateUpdateOnlyApp ? undefined : requirementRules);
    if (separateUpdateOnlyApp) {
      expect(companion).toMatchObject({
        installer_url: standard.installer_url, detection_rules: standard.detection_rules, version: standard.version,
        package_config: {
          intuneDisplayName: 'Test App (Update Only)', assignments: [updateOnly, excluded], updateOnlyCompanion: true,
          updateOnlyCompanionOf: standard.id, requirementRules,
        },
      });
    }
  });

  it.each([[true, true], [true, false], [false, false]])('keeps the split marker only for a standard retry (%s, msix %s)', async (retry, msix) => {
    const required = { type: 'allDevices', intent: 'required' } as const;
    const item = makeWin32Item({ ...(msix && customMsix), assignments: [required], separateUpdateOnlyApp: true });
    const database = getDatabaseMock();
    getDatabaseMock.mockReturnValue({
      ...database,
      jobs: {
        ...database.jobs,
        getById: vi.fn(async () => ({
          id: 'standard-job', user_id: 'user-1', tenant_id: 'tenant-1', status: 'failed',
          winget_id: item.wingetId, version: item.version, package_config: item,
        })),
      },
    });
    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [item], ...(retry ? { retrySplitStandardJobId: 'standard-job' } : {}) }),
    }));

    expect(response.status).toBe(200);
    expect(createMock).toHaveBeenCalledOnce();
    expect(createMock.mock.calls[0][0].package_config).toMatchObject({ assignments: [required] });
    expect(createMock.mock.calls[0][0].package_config.separateUpdateOnlyApp).toBe(retry ? true : undefined);
  });

  it.each([true, false])('owns the split retry binding across repeated retries (start over %s)', async startOver => {
    const item = makeWin32Item({ separateUpdateOnlyApp: true, assignments: [{ type: 'allDevices', intent: 'required' }] });
    const database = getDatabaseMock();
    let stored = { ...item, ...(startOver ? { startOver: true } : {}) };
    getDatabaseMock.mockReturnValue({ ...database, jobs: { ...database.jobs, getById: async (id: string) => ({
      id, user_id: 'user-1', tenant_id: 'tenant-1', status: 'failed',
      winget_id: item.wingetId, version: item.version, package_config: stored,
    }) } });
    let retrySplitStandardJobId = 'original';
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await POST(new NextRequest('http://localhost/api/package', {
        method: 'POST', headers: { Authorization: 'Bearer test-token' },
        body: JSON.stringify({ retrySplitStandardJobId, items: [{ ...item, splitStandardJobId: 'forged',
          ...(!startOver ? { startOver: true } : {}) }] }),
      }));
      expect(response.status).toBe(200);
      const job = createMock.mock.calls[attempt][0];
      stored = job.package_config;
      expect(stored.startOver).toBe(startOver ? true : undefined);
      expect(job.package_config.splitStandardJobId).toBe('original');
      retrySplitStandardJobId = job.id;
    }
  });

  it.each([false, true])('strips a forged split retry binding from all new jobs (split %s)', async split => {
    const item = makeWin32Item({ id: 'forged-binding', startOver: true, splitStandardJobId: 'forged', separateUpdateOnlyApp: split,
      assignments: [{ type: 'allDevices', intent: 'required' }, { type: 'allUsers', intent: 'updateOnly' }] });
    const response = await POST(new NextRequest('http://localhost/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token' }, body: JSON.stringify({ items: [item] }),
    }));
    expect(response.status).toBe(200);
    expect(createMock).toHaveBeenCalledTimes(split ? 2 : 1);
    for (const [job] of createMock.mock.calls) expect(job.package_config).not.toHaveProperty('splitStandardJobId');
  });

  it.each(['msix', 'exe', 'active', 'unresolved', 'normalized'])('checks for automatic jobs before an owned companion retry (%s)', async mode => {
    const msix = mode === 'msix';
    isSupabaseServerConfiguredMock.mockReturnValue(false);
    const { sqliteDeployedConfig } = await import('@/lib/db/sqlite');
    const read = vi.spyOn(sqliteDeployedConfig, 'companionAttempts').mockReturnValue(mode === 'active'
      ? [{ status: 'awaiting_qa', auto_update_policy_id: 'policy' } as PackagingJob]
      : mode === 'unresolved' ? [{ status: 'failed', error_code: 'WORKFLOW_DISPATCH_UNRECONCILED' } as PackagingJob] : []);
    onTestFinished(() => read.mockRestore());
    const item = makeWin32Item({
      ...(msix && customMsix),
      intuneDisplayName: 'Test App (Update Only)', assignments: mode === 'normalized'
        ? [{ type: 'allDevices', intent: 'required' }] : [{ type: 'allUsers', intent: 'updateOnly' }, excluded],
      updateOnlyCompanion: true, updateOnlyCompanionOf: 'standard-job', separateUpdateOnlyApp: true,
    });
    getDatabaseMock.mockReturnValue({
      jobs: {
        getById: vi.fn(async () => ({
          id: 'companion-job', user_id: 'user-1', tenant_id: 'tenant-1', status: 'failed',
          winget_id: item.wingetId, version: item.version, display_name: item.displayName,
          publisher: item.publisher, installer_url: item.installerUrl, installer_sha256: item.installerSha256,
          architecture: item.architecture, installer_type: item.installerType, install_scope: item.installScope,
          package_config: item,
        })),
        getApprovalFailures: getApprovalFailuresMock,
        create: createMock,
        update: updateMock,
      },
    });

    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [item], retryCompanionJobId: 'companion-job' }),
    }));

    if (mode === 'active') {
      expect(response.status).toBe(409);
      expect((await response.json()).error).toContain('Check Deployments');
      expect(createMock).not.toHaveBeenCalled();
      return;
    }
    expect(response.status).toBe(200);
    expect(createMock).toHaveBeenCalledOnce();
    if (msix) expect(createMock.mock.calls[0][0].package_config.requirementRules)
      .toEqual([expect.objectContaining({ runAsAccount: 'user' })]);
    if (mode === 'normalized') {
      const { hasUpdateOnlyRequirement } = await import('@/packager/src/update-only-requirement');
      const inputs = triggerPackagingWorkflowMock.mock.calls[0][0];
      expect(inputs.updateOnly).toBe(true);
      expect(JSON.parse(inputs.assignments)).toEqual([{ type: 'allDevices', intent: 'required' }]);
      expect(hasUpdateOnlyRequirement(JSON.parse(inputs.requirementRules), { displayName: item.displayName })).toBe(true);
    }
    expect(createMock.mock.calls[0][0].package_config).toMatchObject({
      assignments: item.assignments,
      intuneDisplayName: 'Test App (Update Only)', updateOnlyCompanion: true, updateOnlyCompanionOf: 'standard-job',
    });
  });

  it('omits relationships from the workflow inputs when none are configured', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ items: [makeWin32Item()] }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
    expect(triggerPackagingWorkflowMock.mock.calls[0][0].relationships).toBeUndefined();
  });

  describe('x64Only (#2164)', () => {
    const post = (item: Record<string, unknown>) => POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [item] }),
    }));
    const storeItem = {
      appSource: 'store', wingetId: '9WZDNCRFJ3PZ', packageIdentifier: '9WZDNCRFJ3PZ', displayName: 'Store App',
      publisher: 'Contoso', version: '1.0.0', installExperience: 'user',
    };

    it.each([['a string', 'true'], ['a number', 1], ['null', null], ['an object', {}]])('rejects x64Only that is %s', async (_label, value) => {
      const response = await post(makeWin32Item({ x64Only: value }));
      expect(response.status).toBe(400);
      expect((await response.json()).error).toMatch(/x64Only must be a boolean/);
      expect(createMock).not.toHaveBeenCalled();
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    });

    it.each(['x86', 'arm64'])('rejects x64Only true for a %s app', async (architecture) => {
      const response = await post(makeWin32Item({ architecture, x64Only: true }));
      expect(response.status).toBe(400);
      expect((await response.json()).error).toMatch(/only supported for x64/);
      expect(createMock).not.toHaveBeenCalled();
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    });

    it('rejects x64Only true for a Store app', async () => {
      const response = await post({ ...storeItem, x64Only: true });
      expect(response.status).toBe(400);
      expect(createMock).not.toHaveBeenCalled();
    });

    it('forwards x64Only true for an x64 app and leaves it undefined otherwise', async () => {
      expect((await post(makeWin32Item({ x64Only: true }))).status).toBe(200);
      expect(triggerPackagingWorkflowMock.mock.calls[0][0].x64Only).toBe(true);

      triggerPackagingWorkflowMock.mockClear();
      expect((await post(makeWin32Item({ x64Only: false }))).status).toBe(200);
      expect(triggerPackagingWorkflowMock.mock.calls[0][0].x64Only).toBeUndefined();
      expect(createMock.mock.calls.at(-1)![0].package_config).not.toHaveProperty('x64Only');

      triggerPackagingWorkflowMock.mockClear();
      expect((await post(makeWin32Item())).status).toBe(200);
      expect(triggerPackagingWorkflowMock.mock.calls[0][0].x64Only).toBeUndefined();
    });

    it('forwards x64Only true on a same-app update', async () => {
      const target = '11111111-1111-4111-8111-111111111111';
      getLatestDeployedMock.mockResolvedValue(makeJob({ user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Test.App', intune_app_id: target, status: 'deployed', archived_at: null }));
      vi.mocked(acquireGraphToken).mockResolvedValue({ accessToken: 'fake-token' } as Awaited<ReturnType<typeof acquireGraphToken>>);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: target, '@odata.type': '#microsoft.graph.win32LobApp' }), { status: 200 })));
      try {
        const response = await post(makeWin32Item({ updateMode: 'sameApp', targetIntuneAppId: target, x64Only: true }));
        expect(response.status).toBe(200);
        expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
          expect.objectContaining({ updateMode: 'sameApp', targetIntuneAppId: target, x64Only: true }), undefined, expect.anything());
      } finally { vi.unstubAllGlobals(); }
    });

    describe('same-app update keeps the restriction Intune keeps', () => {
      const target = '11111111-1111-4111-8111-111111111111';
      const sameApp = (extra: Record<string, unknown> = {}) =>
        makeWin32Item({ updateMode: 'sameApp', targetIntuneAppId: target, ...extra });
      const withPrevious = (packageConfig: Record<string, unknown> | null, architecture = 'x64', wingetId = 'Test.App', runAsAccount?: string) => {
        getLatestDeployedMock.mockResolvedValue(makeJob({
          user_id: 'user-1', tenant_id: 'tenant-1', winget_id: wingetId, intune_app_id: target, status: 'deployed',
          archived_at: null, architecture, package_config: packageConfig,
        }));
        vi.mocked(acquireGraphToken).mockResolvedValue({ accessToken: 'fake-token' } as Awaited<ReturnType<typeof acquireGraphToken>>);
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
          id: target, '@odata.type': '#microsoft.graph.win32LobApp',
          installExperience: runAsAccount ? { runAsAccount } : undefined,
        }), { status: 200 })));
      };
      afterEach(() => { vi.unstubAllGlobals(); });

      it('reports a run account change at immediate dispatch as a validation failure', async () => {
        withPrevious(null, 'x64', 'Test.App', 'system');
        const error = new InstallerPreflightError('SAME_APP_RUN_AS_ACCOUNT_CHANGE', 'Please deploy it as a new app.');
        triggerPackagingWorkflowMock.mockRejectedValueOnce(error);
        const body = await (await post(sameApp())).json();
        expect(body.errors).toEqual([expect.objectContaining({ code: error.code, error: error.message })]);
        expect(updateMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
          status: 'failed', error_category: 'validation', error_code: error.code, error_message: error.message,
        }));
      });

      it.each([
        ['th-ch.YouTubeMusic', 'machine', 'system'],
        ['bornova.numara', 'user', 'user'],
      ])('blocks a same-app run account change required by %s', async (wingetId, installScope, account) => {
        withPrevious(null, 'x64', wingetId, account);
        getLiveInstallersMock.mockResolvedValue([{
          architecture: 'x64', url: 'https://example.com/setup.exe', sha256: 'A'.repeat(64),
          type: 'exe', scope: account === 'system' ? 'user' : 'machine', silentArgs: '/S',
        }]);
        const response = await post(sameApp({ wingetId, installScope }));
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          code: 'SAME_APP_RUN_AS_ACCOUNT_CHANGE', retryable: false, error: expect.stringContaining('deploy it as a new app'),
        });
        expect(createMock).not.toHaveBeenCalled();
        expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      });

      it.each([
        ['user', 200],
        ['system', 409],
      ] as const)('checks the reconciled user scope against live account %s', async (account, status) => {
        withPrevious(null, 'x64', 'Test.App', account);
        getLiveInstallersMock.mockResolvedValueOnce([{
          architecture: 'x64', url: 'https://example.com/setup.exe', sha256: 'A'.repeat(64),
          type: 'exe', scope: 'user', silentArgs: '/S',
        }]);
        const response = await post(sameApp({ installScope: 'machine' }));
        expect(response.status).toBe(status);
        if (status === 200) {
          expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
            expect.objectContaining({ updateMode: 'sameApp', installScope: 'user' }), undefined, expect.anything());
        } else {
          expect(await response.json()).toMatchObject({ code: 'SAME_APP_RUN_AS_ACCOUNT_CHANGE' });
          expect(createMock).not.toHaveBeenCalled();
          expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
        }
      });

      it('refuses the whole cart when the second app requires a different run account', async () => {
        withPrevious(null, 'x64', 'Test.App', 'user');
        const response = await POST(new NextRequest('http://localhost:3000/api/package', {
          method: 'POST',
          headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ items: [makeWin32Item({ wingetId: 'First.App', displayName: 'First App' }), sameApp()] }),
        }));
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          code: 'SAME_APP_RUN_AS_ACCOUNT_CHANGE',
          package: { wingetId: 'Test.App', displayName: 'Test App', version: '1.0.0' },
        });
        expect(createMock).not.toHaveBeenCalled();
        expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      });

      it.each(['system', 'unknown', undefined])('allows a machine same-app update with live account %s', async account => {
        withPrevious(null, 'x64', 'Test.App', account);
        expect((await post(sameApp({ installScope: 'machine' }))).status).toBe(200);
        expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
          expect.objectContaining({ updateMode: 'sameApp', installScope: 'machine' }), undefined, expect.anything());
      });

      it('refreshes a custom MSIX same-app requirement from the saved intent', async () => {
        withPrevious({ assignments: [{ type: 'allUsers', intent: 'updateOnly' }] }, 'x64', customMsix.wingetId);
        getLiveInstallersMock.mockResolvedValue([{
          architecture: 'x64', url: customMsix.installerUrl, sha256: 'A'.repeat(64), type: 'msix', scope: 'user',
          packageFamilyName: 'Vendor.App_8wekyb3d8bbwe',
        }]);
        const response = await post(sameApp({ ...customMsix, sourceType: undefined, version: '3.2' }));
        expect(response.status).toBe(200);
        const [rule] = createMock.mock.calls[0][0].package_config.requirementRules;
        const script = Buffer.from(rule.scriptContent, 'base64').toString();
        expect(script).toContain("Get-AppxPackage -Name 'Vendor.App'");
        expect(script).toContain('3.2.0.0');
      });

      it('strips a pending packager policy from a redeployed job', async () => {
        const checkpoint = { pendingPackagerPolicy: 'absent', pendingPackagerReportUntil: Date.now() + 30_000 };
        withPrevious(checkpoint);
        expect((await post(sameApp({ ...checkpoint, localConfigurationRepair: true, localRepairSteps: ['assignments'] }))).status).toBe(200);
        expect(createMock.mock.calls[0][0].package_config).not.toHaveProperty('pendingPackagerPolicy');
        expect(createMock.mock.calls[0][0].package_config).not.toHaveProperty('pendingPackagerReportUntil');
        expect(createMock.mock.calls[0][0].package_config).not.toHaveProperty('localConfigurationRepair');
        expect(createMock.mock.calls[0][0].package_config).not.toHaveProperty('localRepairSteps');
      });

      it('ignores forged companion markers on a standard content update', async () => {
        withPrevious({ separateUpdateOnlyApp: true });
        expect((await post(sameApp({ updateOnlyCompanion: true, updateOnlyCompanionOf: 'fake' }))).status).toBe(200);
        const config = createMock.mock.calls[0][0].package_config;
        expect(config).not.toHaveProperty('updateOnlyCompanion');
        expect(config).not.toHaveProperty('updateOnlyCompanionOf');
      });

      it('keeps the verified companion link across content updates', async () => {
        const link = { updateOnlyCompanion: true, updateOnlyCompanionOf: 'standard' };
        withPrevious({ updateMode: 'sameApp', ...link });
        expect((await post(sameApp({ updateOnlyCompanion: false, updateOnlyCompanionOf: 'fake' }))).status).toBe(200);
        expect(createMock.mock.calls[0][0].package_config).toMatchObject(link);
      });

      it.each(['failed', 'qa_failed', 'active', 'archived', 'cancelled', 'activation_unconfirmed',
        'activation_refused', 'committed_not_activated', 'approval',
        'content_commit_unconfirmed', 'retained_commit_outcome_uncertain', 'activated_new_content', 'reconciliation_failed',
      ])('checks the target and active jobs on a %s companion content retry', async status => {
        const retries = await import('@/lib/auto-update/companion-retry');
        const read = vi.spyOn(retries, 'companionAttempts').mockResolvedValue(['active', 'archived', 'cancelled'].includes(status)
          ? [{ status: 'uploading', auto_update_policy_id: 'policy',
            archived_at: status === 'archived' ? new Date().toISOString() : null,
            cancelled_at: status === 'cancelled' ? new Date().toISOString() : null,
          } as PackagingJob] : []);
        onTestFinished(() => read.mockRestore());
        withPrevious({ updateOnlyCompanion: true, updateOnlyCompanionOf: 'current' });
        const item = sameApp({ updateOnlyCompanion: true, updateOnlyCompanionOf: 'old' });
        getDatabaseMock().jobs.getById = vi.fn(async () => ({
          id: 'failed', user_id: 'user-1', tenant_id: 'tenant-1', status: status === 'qa_failed' ? 'qa_failed' : 'failed',
          winget_id: item.wingetId, version: item.version, display_name: item.displayName,
          publisher: item.publisher, installer_url: item.installerUrl, installer_sha256: item.installerSha256,
          architecture: item.architecture, installer_type: item.installerType, install_scope: item.installScope,
          package_config: item,
          ...(!['qa_failed', 'active', 'archived', 'cancelled'].includes(status) && {
            callback_run_id: '123', upload_started_at: 'earlier', progress_percent: 70,
            error_code: status === 'approval' ? 'INTUNE_APPROVAL_REQUIRED' : null,
            error_details: { intuneResourceState: ['failed', 'approval'].includes(status) ? 'retained_existing_app' : status },
          }),
        }));
        const response = await POST(new NextRequest('http://localhost/api/package', {
          method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ items: [item], retryCompanionJobId: 'failed' }),
        }));
        if (!['failed', 'qa_failed', 'archived', 'cancelled', 'activation_refused'].includes(status)) {
          expect(response.status).toBe(409);
          expect(createMock).not.toHaveBeenCalled();
          return;
        }
        expect(response.status).toBe(200);
        expect(createMock.mock.calls[0][0].package_config).toMatchObject({
          updateMode: 'sameApp', updateOnlyCompanion: true, updateOnlyCompanionOf: 'current',
        });
      });

      it('still rejects a qa_failed companion create retry', async () => {
        const item = makeWin32Item({ updateMode: 'create', updateOnlyCompanion: true, updateOnlyCompanionOf: 'standard' });
        getDatabaseMock().jobs.getById = vi.fn(async () => ({
          id: 'failed', user_id: 'user-1', tenant_id: 'tenant-1', status: 'qa_failed', package_config: item,
        }));
        const response = await POST(new NextRequest('http://localhost/api/package', {
          method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ items: [item], retryCompanionJobId: 'failed' }),
        }));
        expect(response.status).toBe(404);
        expect(createMock).not.toHaveBeenCalled();
      });

      it.each([
        { id: 'job-1', archived_at: null },
        { id: 'newer-dismissed', archived_at: '2026-01-02T00:00:00Z' },
      ])('recovers the legacy link for the verified app from $id', async saved => {
        isSupabaseServerConfiguredMock.mockReturnValue(false);
        withPrevious({ updateMode: 'sameApp' });
        const deployments = await import('@/lib/db/deployed-app');
        const lookup = vi.spyOn(deployments, 'readDeployedApp').mockResolvedValue({
          ...saved, intune_app_id: target, package_config: { updateOnlyCompanion: true, updateOnlyCompanionOf: 'original' },
        } as Awaited<ReturnType<typeof deployments.readDeployedApp>>);
        try {
          expect((await post(sameApp())).status).toBe(200);
          expect(lookup).toHaveBeenCalledWith(null, 'user-1', 'tenant-1', 'Test.App', target);
          expect(createMock.mock.calls[0][0].package_config).toMatchObject({
            updateOnlyCompanion: true, updateOnlyCompanionOf: 'original',
          });
        } finally {
          lookup.mockRestore();
        }
      });

      it('recovers the companion link through an archived newer SQLite content job', async () => {
        isSupabaseServerConfiguredMock.mockReturnValue(false);
        withPrevious({ updateMode: 'sameApp' });
        const { sqliteDb, closeSqliteDb } = await import('@/lib/db/sqlite');
        vi.stubEnv('DATABASE_PATH', ':memory:');
        try {
          const link = { updateOnlyCompanion: true, updateOnlyCompanionOf: 'original' };
          for (const id of ['base', 'content']) {
            await sqliteDb.jobs.create({
              id, user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Test.App', display_name: 'Test App',
              version: '1', status: 'deployed', installer_type: 'exe', installer_url: 'https://example.test/a.exe',
              package_config: id === 'base' ? link : { updateMode: 'sameApp' },
            });
            await sqliteDb.jobs.update(id, { intune_app_id: target, completed_at: id === 'base' ? '2026-01-01' : '2026-01-02' });
          }
          expect(await sqliteDb.jobs.deleteById('content')).toBe(true);
          const { readDeployedApp } = await import('@/lib/db/deployed-app');
          expect(await readDeployedApp(null, 'user-1', 'tenant-1', 'Test.App', target)).toMatchObject({
            id: 'content', archived_at: expect.any(String), sourceId: 'base', package_config: link,
          });
          expect((await post(sameApp())).status).toBe(200);
          expect(createMock.mock.calls[0][0].package_config).toMatchObject(link);
        } finally {
          closeSqliteDb();
          vi.unstubAllEnvs();
        }
      });

      it('excludes the newest companion content job from SQLite standard history', async () => {
        withPrevious({ updateOnlyCompanion: true, updateOnlyCompanionOf: 'standard' });
        expect((await post(sameApp())).status).toBe(200);
        const { sqliteDb, closeSqliteDb } = await import('@/lib/db/sqlite');
        vi.stubEnv('DATABASE_PATH', ':memory:');
        try {
          const content = createMock.mock.calls[0][0].package_config;
          for (const id of ['standard', 'content']) {
            const standard = id === 'standard';
            await sqliteDb.jobs.create({
              id, user_id: 'u', tenant_id: 't', winget_id: 'Test.App', display_name: 'Test App',
              version: '1', status: 'deployed', installer_type: 'exe', installer_url: 'https://example.test/a.exe',
              package_config: standard ? { allowAvailableUninstall: false } : { ...content, allowAvailableUninstall: true },
            });
            await sqliteDb.uploadHistory.create({
              id, user_id: 'u', intune_tenant_id: 't', winget_id: 'Test.App', display_name: 'Test App',
              version: '1', intune_app_id: standard ? 'standard-app' : target, packaging_job_id: id,
              deployed_at: standard ? '2026-01-01' : '2026-01-02',
            });
          }
          expect((await sqliteDb.uploadHistory.getLatest('u', 't', 'Test.App'))?.packaging_job_id).toBe('standard');
          expect(await sqliteDb.uploadHistory.listAll(1, true)).toMatchObject([{ packaging_job_id: 'standard' }]);
        } finally {
          closeSqliteDb();
          vi.unstubAllEnvs();
        }
      });

      it('carries the previous opt-in into the stored record and the dispatch when the request is silent', async () => {
        withPrevious({ x64Only: true, architecture: 'x64' });
        expect((await post(sameApp())).status).toBe(200);
        expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
          package_config: expect.objectContaining({ updateMode: 'sameApp', x64Only: true }),
        }));
        expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
          expect.objectContaining({ updateMode: 'sameApp', x64Only: true }), undefined, expect.anything());
      });

      it('refreshes the Update Only requirement on content replacement without reassigning the app', async () => {
        const assignments = [{ type: 'allDevices', intent: 'updateOnly' }] as const;
        const priorRules = buildCartItemRequirementRules('Test App', 'exe', undefined, [...assignments], '1.0');
        withPrevious({ assignments, requirementRules: priorRules });

        expect((await post(sameApp({ version: '2.0' }))).status).toBe(200);
        const rules = buildCartItemRequirementRules('Test App', 'exe', undefined, [...assignments], '2.0');
        expect(rules).not.toEqual(priorRules);
        expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
          package_config: expect.objectContaining({ requirementRules: rules, updateOnlyRequirement: true }),
        }));
        const inputs = triggerPackagingWorkflowMock.mock.calls[0][0];
        expect(inputs.requirementRules).toBe(JSON.stringify(rules));
        expect(inputs.assignments).toBeUndefined();
      });

      it('keeps the saved custom name and the x64-only restriction together on a same-app replacement', async () => {
        withPrevious({ x64Only: true, architecture: 'x64', intuneDisplayName: 'Contoso Firefox x64' });
        const expected = { updateMode: 'sameApp', x64Only: true, intuneDisplayName: 'Contoso Firefox x64' };

        expect((await post(sameApp())).status).toBe(200);
        expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
          package_config: expect.objectContaining(expected),
        }));
        expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
          expect.objectContaining(expected), undefined, expect.anything());
      });

      it('lets a new custom name replace the saved one while keeping x64-only', async () => {
        withPrevious({ x64Only: true, architecture: 'x64', intuneDisplayName: 'Old Name' });

        expect((await post(sameApp({ intuneDisplayName: 'New Name' }))).status).toBe(200);
        expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
          expect.objectContaining({ x64Only: true, intuneDisplayName: 'New Name' }), undefined, expect.anything());
      });

      it('still refuses a non-x64 replacement when a custom name was saved', async () => {
        withPrevious({ x64Only: true, architecture: 'x64', intuneDisplayName: 'Contoso Firefox x64' });

        const response = await post(sameApp({ architecture: 'arm64' }));
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ code: 'X64_ONLY_ARCHITECTURE_MISMATCH' });
        expect(createMock).not.toHaveBeenCalled();
        expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      });

      it('refuses an explicit false that the workflow cannot apply and creates nothing', async () => {
        withPrevious({ x64Only: true, architecture: 'x64' });
        const response = await post(sameApp({ x64Only: false }));
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ code: 'X64_ONLY_CANNOT_BE_REVERTED', error: expect.stringContaining('Create a new app') });
        expect(createMock).not.toHaveBeenCalled();
        expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      });

      it.each([
        ['no stored config', null],
        ['a record without the opt-in', { architecture: 'x64' }],
        ['a record with the opt-in off', { x64Only: false, architecture: 'x64' }],
      ])('adds nothing when the previous record has %s', async (_label, previous) => {
        withPrevious(previous);
        expect((await post(sameApp({ x64Only: false }))).status).toBe(200);
        expect(createMock.mock.calls[0][0].package_config).not.toHaveProperty('x64Only');
        expect(triggerPackagingWorkflowMock.mock.calls[0][0].x64Only).toBeUndefined();
      });

      it.each(['x86', 'arm64'])('refuses a %s replacement for an app that opted in and creates nothing', async (architecture) => {
        for (const extra of [{}, { x64Only: false }]) {
          withPrevious({ x64Only: true, architecture: 'x64' });
          const response = await post(sameApp({ architecture, ...extra }));
          expect(response.status).toBe(400);
          expect(await response.json()).toMatchObject({
            code: 'X64_ONLY_ARCHITECTURE_MISMATCH', error: expect.stringContaining('create a new app'),
          });
        }
        expect(createMock).not.toHaveBeenCalled();
        expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      });

      it('still enforces an opt-in that survives only on an archived job', async () => {
        withPrevious({ architecture: 'x64' });
        hasX64OnlyDeploymentMock.mockResolvedValue(true);
        const refused = await post(sameApp({ architecture: 'arm64' }));
        expect(refused.status).toBe(400);
        expect(await refused.json()).toMatchObject({ code: 'X64_ONLY_ARCHITECTURE_MISMATCH' });
        expect(createMock).not.toHaveBeenCalled();

        withPrevious({ architecture: 'x64' });
        expect((await post(sameApp())).status).toBe(200);
        expect(hasX64OnlyDeploymentMock).toHaveBeenCalledWith('tenant-1', target);
        expect(createMock.mock.calls[0][0].package_config).toMatchObject({ x64Only: true });
        expect(triggerPackagingWorkflowMock.mock.calls[0][0].x64Only).toBe(true);
      });

      it('still honours a new opt-in on an app that did not have one', async () => {
        withPrevious({ architecture: 'x64' });
        expect((await post(sameApp({ x64Only: true }))).status).toBe(200);
        expect(createMock.mock.calls[0][0].package_config).toMatchObject({ x64Only: true });
        expect(triggerPackagingWorkflowMock.mock.calls[0][0].x64Only).toBe(true);
      });
    });

    it('stores x64 for a custom app opt-in without an architecture so the self-hosted packager applies it', async () => {
      isSupabaseServerConfiguredMock.mockReturnValue(false);
      getFeatureFlagsMock.mockReturnValue({ pipeline: true, localPackager: true });
      const { architecture: _omitted, ...custom } = makeWin32Item({ wingetId: 'Custom.Example.App', sourceType: 'custom', x64Only: true });
      expect(_omitted).toBe('x64');
      expect((await post(custom)).status).toBe(200);
      expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
        architecture: 'x64', status: 'queued',
        package_config: expect.objectContaining({ architecture: 'x64', x64Only: true }),
      }));
    });

    it('does not invent an architecture for a custom app that did not opt in', async () => {
      isSupabaseServerConfiguredMock.mockReturnValue(false);
      getFeatureFlagsMock.mockReturnValue({ pipeline: true, localPackager: true });
      const { architecture: _omitted, ...custom } = makeWin32Item({ wingetId: 'Custom.Example.App', sourceType: 'custom' });
      expect(_omitted).toBe('x64');
      expect((await post(custom)).status).toBe(200);
      expect(createMock.mock.calls[0][0].architecture).toBeUndefined();
    });

    it('keeps x64Only in the queued job for the self-hosted packager', async () => {
      isSupabaseServerConfiguredMock.mockReturnValue(false);
      getFeatureFlagsMock.mockReturnValue({ pipeline: true, localPackager: true });
      expect((await post(makeWin32Item({ x64Only: true }))).status).toBe(200);
      expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
        status: 'queued', package_config: expect.objectContaining({ x64Only: true }),
      }));
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    });
  });

  function postSingleItem(overrides: Record<string, unknown> = {}) {
    return POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ items: [makeWin32Item(overrides)] }),
    }));
  }

  it.each(['  Update Only - Test App  ', '   ', undefined])(
    'keeps Win32 custom naming separate from package identity (%j)', async (intuneDisplayName) => {
      const expected = intuneDisplayName?.trim() || undefined;
      const response = await postSingleItem({ intuneDisplayName });
      expect(response.status).toBe(200);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledOnce();
      const stored = createMock.mock.calls[0][0];
      const inputs = triggerPackagingWorkflowMock.mock.calls[0][0];
      expect(stored.display_name).toBe('Test App');
      expect(inputs.displayName).toBe('Test App');
      for (const data of [stored.package_config, inputs]) {
        if (expected) expect(data.intuneDisplayName).toBe(expected);
        else expect(data).not.toHaveProperty('intuneDisplayName');
      }
    },
  );

  it('preserves exact hook text in stored configuration and workflow inputs', async () => {
    const hooks = { postInstallPowerShell: "  Write-ADTLogEntry -Message 'synthetic'\r\n", postUninstallPowerShell: "Write-ADTLogEntry -Message 'removed'" };
    const response = await postSingleItem({ psadtConfig: hooks });
    expect(response.status).toBe(200);
    expect(JSON.parse(triggerPackagingWorkflowMock.mock.calls[0][0].psadtConfig)).toMatchObject(hooks);
    const stored = createMock.mock.calls[0][0];
    expect(stored.package_config.psadtConfig).toMatchObject(hooks);
  });

  describe('catalog description (#2163)', () => {
    const GENERIC = 'Deployed via IntuneGet from Winget: Test.App\nSource: IntuneGet.com';

    beforeEach(() => { getAppDescriptionMock.mockReset(); });

    it.each([undefined, '', '   '])('sends the catalog description when the cart item description is %j', async (description) => {
      getAppDescriptionMock.mockResolvedValue('A real catalog description.');
      const response = await postSingleItem(description === undefined ? {} : { description });
      expect(response.status).toBe(200);
      expect(getAppDescriptionMock).toHaveBeenCalledWith('Test.App', expect.anything());
      expect(triggerPackagingWorkflowMock.mock.calls[0][0].description)
        .toBe('A real catalog description.\nWinget: Test.App\nSource: IntuneGet.com');
      // Stored so held jobs and retries re-dispatch the identical text.
      expect(createMock.mock.calls[0][0].package_config.description).toBe('A real catalog description.\nWinget: Test.App');
    });

    it('keeps the Winget marker the duplicate checks read in what it sends, even when the catalog text mentions one', async () => {
      getAppDescriptionMock.mockResolvedValue('Installs via Winget: Other.App quietly.');
      const response = await postSingleItem();
      expect(response.status).toBe(200);
      const sent = triggerPackagingWorkflowMock.mock.calls[0][0].description as string;
      expect(sent.match(/Winget:\s*(\S+)/)?.[1]).toBe('Test.App');
      expect(sent.endsWith('\nSource: IntuneGet.com')).toBe(true);
    });

    it.each([
      ['a Custom. id with no sourceType', { wingetId: 'Custom.MyTool' }],
      ['an explicit custom sourceType', { sourceType: 'custom' }],
    ])('never sends %s to the catalog', async (_label, overrides) => {
      getAppDescriptionMock.mockResolvedValue('A real catalog description.');
      const response = await postSingleItem(overrides);
      expect(response.status).toBe(200);
      expect(getAppDescriptionMock).not.toHaveBeenCalled();
      expect(createMock.mock.calls[0][0].package_config.description).toBeUndefined();
    });

    it('sends an explicit description unchanged and skips the lookup', async () => {
      getAppDescriptionMock.mockResolvedValue('A real catalog description.');
      const response = await postSingleItem({ description: 'Our own description' });
      expect(response.status).toBe(200);
      expect(getAppDescriptionMock).not.toHaveBeenCalled();
      expect(triggerPackagingWorkflowMock.mock.calls[0][0].description).toBe('Our own description\nSource: IntuneGet.com');
      expect(createMock.mock.calls[0][0].package_config.description).toBe('Our own description');
    });

    it.each([
      ['a lookup error', () => getAppDescriptionMock.mockImplementation(async () => { throw new Error('catalog unavailable'); })],
      ['an empty result', () => getAppDescriptionMock.mockResolvedValue('')],
      ['no catalog entry', () => getAppDescriptionMock.mockResolvedValue(undefined)],
    ])('falls back to the generic text and still deploys on %s', async (_label, arrange) => {
      arrange();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const response = await postSingleItem();
      expect(response.status).toBe(200);
      expect(getAppDescriptionMock).toHaveBeenCalledWith('Test.App', expect.anything());
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
      expect(triggerPackagingWorkflowMock.mock.calls[0][0].description).toBe(GENERIC);
      expect(createMock.mock.calls[0][0].package_config.description).toBeUndefined();
      warn.mockRestore();
    });

    it('keeps same-app updates unchanged: no lookup and the generic text', async () => {
      const target = '11111111-1111-4111-8111-111111111111';
      getAppDescriptionMock.mockResolvedValue('A real catalog description.');
      getLatestDeployedMock.mockResolvedValue(makeJob({ user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Test.App',
        intune_app_id: target, status: 'deployed', archived_at: null }));
      vi.mocked(acquireGraphToken).mockResolvedValue({ accessToken: 'fake-token' } as Awaited<ReturnType<typeof acquireGraphToken>>);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: target, '@odata.type': '#microsoft.graph.win32LobApp' }), { status: 200 })));
      try {
        const response = await postSingleItem({ updateMode: 'sameApp', targetIntuneAppId: target });
        expect(response.status).toBe(200);
        expect(getAppDescriptionMock).not.toHaveBeenCalled();
        expect(triggerPackagingWorkflowMock.mock.calls[0][0]).toMatchObject({ updateMode: 'sameApp', description: GENERIC });
      } finally { vi.unstubAllGlobals(); }
    });

    it('skips the lookup for a custom source item', async () => {
      getAppDescriptionMock.mockResolvedValue('A real catalog description.');
      const response = await postSingleItem({ sourceType: 'custom' });
      expect(response.status).toBe(200);
      expect(getAppDescriptionMock).not.toHaveBeenCalled();
    });

    it('resolves all lookups in parallel before any job is created, and does not wait on a stalled one', async () => {
      const signals = new Map<string, AbortSignal | undefined>();
      getAppDescriptionMock.mockImplementation((id: string, options?: { signal?: AbortSignal }) => {
        signals.set(id, options?.signal);
        return id === 'Stalled.App' ? new Promise(() => {}) : Promise.resolve(`Description of ${id}`);
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const started = Date.now();
      const response = await POST(new NextRequest('http://localhost:3000/api/package', {
        method: 'POST',
        headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [
          makeWin32Item({ wingetId: 'First.App' }),
          makeWin32Item({ wingetId: 'Stalled.App' }),
          makeWin32Item({ wingetId: 'Third.App' }),
        ] }),
      }));
      const elapsed = Date.now() - started;
      expect(JSON.stringify(warn.mock.calls)).toContain('catalog_description_lookup_timeout');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('Stalled.App');
      warn.mockRestore();

      expect(response.status).toBe(200);
      // One short batch deadline in total, not one wait per item.
      expect(elapsed).toBeLessThan(CATALOG_DESCRIPTION_BATCH_DEADLINE_MS + 1500);
      // Every lookup started before the first job record was written.
      expect(getAppDescriptionMock).toHaveBeenCalledTimes(3);
      const lastLookup = Math.max(...getAppDescriptionMock.mock.invocationCallOrder);
      expect(lastLookup).toBeLessThan(createMock.mock.invocationCallOrder[0]);
      // The hosted query is told to stop at the deadline.
      expect(signals.get('Stalled.App')?.aborted).toBe(true);

      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(3);
      const sent = Object.fromEntries(
        triggerPackagingWorkflowMock.mock.calls.map(([input]) => [input.wingetId, input.description])
      );
      expect(sent).toEqual({
        'First.App': 'Description of First.App\nWinget: First.App\nSource: IntuneGet.com',
        'Stalled.App': 'Deployed via IntuneGet from Winget: Stalled.App\nSource: IntuneGet.com',
        'Third.App': 'Description of Third.App\nWinget: Third.App\nSource: IntuneGet.com',
      });
      const stored = Object.fromEntries(
        createMock.mock.calls.map(([job]) => [job.winget_id, job.package_config.description])
      );
      expect(stored).toEqual({
        'First.App': 'Description of First.App\nWinget: First.App',
        'Stalled.App': undefined,
        'Third.App': 'Description of Third.App\nWinget: Third.App',
      });
    }, 15_000);

    it('re-dispatches a held cart job with the stored description when the catalog answer changes before the retry', async () => {
      getAppDescriptionMock.mockResolvedValue('Text at admission.');
      let sent: Parameters<typeof buildStoredJobWorkflowInputs>[2] | undefined;
      let original: Parameters<NonNullable<typeof actualDispatch.run>>[0] | undefined;
      triggerPackagingWorkflowMock.mockImplementationOnce(async (input, _config, options) => {
        original = input;
        sent = { callbackUrl: input.callbackUrl, qaOverride: Boolean(input.qaOverride), sanitizeAssignments: true };
        await options.beforeDispatch('b'.repeat(64));
        throw new WorkflowDispatchRateLimitError(429, new Date(Date.now() + 60000).toISOString());
      });
      await postSingleItem();
      const held = { ...createMock.mock.calls[0][0], ...updateMock.mock.calls[0][1] };
      expect(held.package_config.description).toBe('Text at admission.\nWinget: Test.App');

      // The catalog changes after admission; the retry must not look it up again.
      getAppDescriptionMock.mockResolvedValue('Text after the catalog changed.');
      const rebuilt = buildStoredJobWorkflowInputs(held, held.package_config, sent!);
      expect(getAppDescriptionMock).toHaveBeenCalledTimes(1);
      expect(rebuilt.description).toBe('Text at admission.\nWinget: Test.App\nSource: IntuneGet.com');
      // The dispatch identity is a hash of the workflow payload built from these
      // inputs, so every field the first dispatch sent (including the description)
      // must come back unchanged. qaOverride is normalised to false on rebuild and
      // the auto-update-only fields stay undefined, so neither reaches the payload.
      const { qaOverride, ...sentFields } = original!;
      expect(qaOverride).toBeFalsy();
      expect(rebuilt.qaOverride).toBe(false);
      expect(rebuilt).toMatchObject(JSON.parse(JSON.stringify(sentFields)));
    });
  });

  it.each([42, {}, 'x'.repeat(8193)])('rejects malformed PowerShell hooks before jobs or dispatch', async (value) => {
    const response = await postSingleItem({ psadtConfig: { postInstallPowerShell: value } });
    expect(response.status).toBe(400);
    expect(createMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });


  it.each(['create', 'dispatch'])('keeps database messages out of the %s failure summary', async stage => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const error = Object.assign(new Error('private message'), { code: '23505', details: 'private', hint: null });
      const operation = stage === 'create' ? createMock : triggerPackagingWorkflowMock;
      operation.mockRejectedValueOnce(error);

      const response = await postSingleItem();

      expect((await response.json()).errors).toEqual([{ wingetId: 'Test.App', error: 'private message' }]);
      expect(log.mock.calls).toEqual([['[Package] Deployment of Test.App failed: database error (code: 23505)']]);
    } finally {
      log.mockRestore();
    }
  });

  it('logs only the database code when a failed dispatch cannot be saved', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      triggerPackagingWorkflowMock.mockRejectedValueOnce(new Error('Dispatch failed'));
      updateMock.mockRejectedValueOnce({
        code: '42501', message: 'Access denied', hint: 'Check permissions',
        details: 'email=admin@example.test tenant_id=11111111-1111-4111-8111-111111111111',
      });

      const response = await postSingleItem();

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        success: false, jobs: [], errors: [{ wingetId: 'Test.App', error: 'Dispatch failed' }],
        message: '0 job(s) processed, 1 failed',
      });
      expect(log.mock.calls).toEqual([
        [expect.stringMatching(/^Failed to mark dispatch .+ as failed:$/), 'database error (code: 42501)'],
        ['[Package] Deployment of Test.App failed: Dispatch failed'],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('records a security verdict at the dispatch gate as a validation block with its reason', async () => {
    triggerPackagingWorkflowMock.mockRejectedValueOnce(new QaSecurityGateError({
      wingetId: 'Test.App',
      version: '1.0.0',
      architecture: 'x64',
      malicious: 3,
      totalEngines: 71,
    }));

    const body = await (await postSingleItem()).json();

    const reason = 'VirusTotal reported 3 malicious verdicts for the Test.App 1.0.0 (x64) installer. '
      + 'Packaging is blocked for this version until the finding is reviewed. '
      + 'Earlier versions with a clean verdict remain available.';
    expect(updateMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      status: 'failed',
      error_stage: 'validation',
      error_category: null,
      error_code: 'QA_SECURITY_FLAGGED_CURRENT_VERSION',
      error_message: reason,
    }));
    expect(body.errors).toEqual([{ wingetId: 'Test.App', error: reason }]);
  });

  it('records a pending installation test at the dispatch gate with its own code', async () => {
    triggerPackagingWorkflowMock.mockRejectedValueOnce(new QaGateNotPassedError({
      wingetId: 'Test.App',
      version: '1.0.0',
      architecture: 'x64',
      installerSha256: 'A'.repeat(64),
      packageProfileSha256: 'B'.repeat(64),
      reason: 'package_profile',
    }));

    await postSingleItem();

    expect(updateMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      error_stage: 'validation',
      error_code: 'QA_NOT_PASSED_CURRENT_VERSION',
      error_message: expect.stringContaining('Installation testing has not passed yet for Test.App 1.0.0 (x64)'),
    }));
  });

  it('keeps unknown reputation awaiting QA instead of failing the customer job', async () => {
    triggerPackagingWorkflowMock.mockRejectedValueOnce(new QaGateNotPassedError({
      wingetId: 'Test.App', version: '1.0.0', architecture: 'x64',
      installerSha256: 'A'.repeat(64), packageProfileSha256: 'B'.repeat(64), reason: 'reputation',
    }));
    const body = await (await postSingleItem()).json();
    expect(updateMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      status: 'awaiting_qa', completed_at: null,
      status_message: expect.stringContaining('clean VirusTotal verdict'),
    }));
    expect(body.jobs).toEqual([expect.objectContaining({ status: 'awaiting_qa' })]);
    expect(body.errors).toBeUndefined();
  });

  it.each(['unknown', 'override', 'read error', 'no engines', 'fractional engines', 'suspicious', 'clean'])(
    'runs the real hosted dispatch gate through the customer request: %s', async (kind) => {
      actualDispatch.realSupabase = true;
      const dispatchFetch = vi.fn(async () => new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', dispatchFetch);
      triggerPackagingWorkflowMock.mockImplementation(input => actualDispatch.run!(input, {
        token: 'synthetic-only', owner: 'fixture-owner', repo: 'fixture-product', workflowsRepo: 'fixture-workflows', workflowFile: 'fixture.yml', ref: 'main',
      }, { skipRunCapture: true }));
      reputationFetch.mockImplementation(async input => {
        const url = new URL(String(input)); let result: unknown;
        if (url.pathname.endsWith('/qa_package_blocks')) result = null;
        else if (url.pathname.endsWith('/qa_package_results')) {
          expect(url.searchParams.get('installer_sha256')).toBe('eq.' + 'A'.repeat(64));
          if (url.searchParams.has('virustotal_malicious')) result = null;
          else if (url.searchParams.get('select')?.includes('virustotal_status')) {
            if (kind === 'read error') return new Response(JSON.stringify({ message: 'synthetic unavailable' }), { status: 503, headers: { 'content-type': 'application/json' } });
            result = { virustotal_status: kind === 'unknown' || kind === 'override' ? 'not_found' : 'clean',
              virustotal_malicious: 0, virustotal_suspicious: kind === 'suspicious' ? 1 : 0,
              virustotal_total_engines: kind === 'no engines' ? 0 : kind === 'fractional engines' ? 0.5 : 72 };
          } else result = { winget_id: 'Test.App', tested_version: '1.0.0', architecture: 'x64', installer_sha256: 'A'.repeat(64), outcome: 'Passed' };
        } else throw new Error('Unexpected fixture request');
        return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } });
      });
      try {
        const response = await POST(new NextRequest('http://localhost:3000/api/package', {
          method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ items: [makeWin32Item({ qaOverride: kind === 'override' })] }),
        }));
        const body = await response.json();
        expect(body.jobs).toEqual([expect.objectContaining({ status: kind === 'clean' ? 'packaging' : 'awaiting_qa' })]);
        expect(dispatchFetch).toHaveBeenCalledTimes(kind === 'clean' ? 1 : 0);
        if (kind === 'clean') expect(dispatchFetch).toHaveBeenCalledWith('https://api.github.com/repos/fixture-owner/fixture-workflows/dispatches', expect.objectContaining({ method: 'POST' }));
        if (kind !== 'clean') expect(updateMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ status: 'awaiting_qa', completed_at: null }));
      } finally { vi.unstubAllGlobals(); }
    }
  );

  it('holds a rejected hosted dispatch for automatic retry instead of reporting a failure', async () => {
    const row: Record<string, unknown> = { status: 'queued', github_run_id: null, callback_run_id: null, cancelled_at: null, archived_at: null };
    updateMock.mockImplementationOnce(async (_id, patch, conditions) => {
      if (!Object.entries(conditions).every(([key, value]) => row[key] === value)) return null;
      Object.assign(row, patch);
      return row;
    });
    const retryAt = new Date(Date.now() + 120_000).toISOString();
    triggerPackagingWorkflowMock.mockRejectedValueOnce(new WorkflowDispatchRateLimitError(429, retryAt));
    const body = await (await postSingleItem()).json();
    expect(updateMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      status: 'awaiting_qa', completed_at: null, qa_resume_due_at: retryAt,
      error_details: { workflow_dispatch_rate_limit_attempts: 1 },
    }), expect.objectContaining({ status: 'queued', github_run_id: null, cancelled_at: null, archived_at: null }));
    expect(body.jobs).toEqual([expect.objectContaining({ status: 'awaiting_qa' })]);
    expect(body.errors).toBeUndefined();
  });
  it('binds the run when the start was stored but its response was lost', async () => {
    updateMock.mockRejectedValueOnce(new Error('response lost')).mockResolvedValue(null);
    triggerPackagingWorkflowMock.mockImplementationOnce(async (_input, _config, options) => {
      await options.beforeDispatch('b'.repeat(64));
      await options.beforeRunCapture();
      return { success: true, runId: 42, runUrl: 'https://example.test/42' };
    });
    await postSingleItem();
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledOnce();
    const [id, start, guards] = updateMock.mock.calls[0];
    expect(updateMock).toHaveBeenLastCalledWith(id, { github_run_id: '42', github_run_url: 'https://example.test/42' },
      { ...guards, status: 'packaging', packaging_started_at: start.packaging_started_at });
  });

  it.each([1, 2])('binds the run after %i failed start writes without dispatching again', async failures => {
    for (let i = 0; i < failures; i++) updateMock.mockRejectedValueOnce(new Error('temporary'));
    updateMock.mockResolvedValueOnce({ id: 'job' });
    let writesBeforeLookup = 0;
    triggerPackagingWorkflowMock.mockImplementationOnce(async (_input, _config, options) => {
      await options.beforeDispatch('b'.repeat(64));
      await options.beforeRunCapture?.();
      writesBeforeLookup = updateMock.mock.calls.length;
      return { success: true, runId: 42, runUrl: 'https://example.test/42' };
    });
    await postSingleItem();
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledOnce();
    expect(writesBeforeLookup).toBe(2);
    expect(updateMock).toHaveBeenCalledTimes(failures + 2);
    const [first] = updateMock.mock.calls;
    for (const retry of updateMock.mock.calls.slice(1, -1)) expect(retry).toEqual(first);
    const binding = updateMock.mock.calls.at(-1);
    expect(first[2]).toMatchObject({ status: 'queued', github_run_id: null, callback_run_id: null, cancelled_at: null, archived_at: null });
    expect(first[1]).toMatchObject({ status: 'packaging', packaging_started_at: expect.any(String) });
    expect(binding).toEqual([first[0], { github_run_id: '42', github_run_url: 'https://example.test/42' },
      { ...first[2], status: 'packaging', packaging_started_at: first[1].packaging_started_at }]);
  });

  it('does not advertise a rate limit hold if a concurrent job update wins', async () => {
    updateMock.mockResolvedValueOnce(null);
    triggerPackagingWorkflowMock.mockRejectedValueOnce(new WorkflowDispatchRateLimitError(429,
      new Date(Date.now() + 120_000).toISOString()));
    const body = await (await postSingleItem()).json();
    expect(body.jobs).toEqual([]);
    expect(body.errors).toEqual([{ wingetId: 'Test.App', error: 'Packaging status changed before the retry could be scheduled. Refresh the deployment status.' }]);
    expect(updateMock).toHaveBeenCalledOnce();
    expect(updateMock.mock.calls[0][2]).toMatchObject({ status: 'queued', github_run_id: null });
  });
  it.each([403, 429])('pins a rejected custom cart dispatch for automatic retry: %s', async status => {
    triggerPackagingWorkflowMock.mockImplementationOnce(async (_input, _config, options) => {
      await options.beforeDispatch('b'.repeat(64));
      throw new WorkflowDispatchRateLimitError(status, new Date(Date.now() + 60000).toISOString());
    });
    const response = await POST(new NextRequest('http://localhost/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [makeWin32Item({ sourceType: 'custom', forceCreate: false })], forceCreate: true }),
    }));
    expect(await response.json()).toMatchObject({ jobs: [{ status: 'awaiting_qa' }] });
    expect(updateMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      status: 'awaiting_qa', completed_at: null,
      error_details: { workflow_dispatch_unconfirmed_identity: 'b'.repeat(64), workflow_dispatch_rate_limit_attempts: 1 },
      package_config: expect.objectContaining({ sourceType: 'custom', forceCreate: true }),
    }), expect.objectContaining({ status: 'queued', github_run_id: null, callback_run_id: null, cancelled_at: null, archived_at: null }));
  });

  it('keeps the stored publisher for custom auto-update rows without a config publisher', () => {
    const item = makeWin32Item({ sourceType: 'custom', publisher: undefined });
    const job = { id: 'auto-job', tenant_id: 'test-tenant', winget_id: item.wingetId,
      display_name: item.displayName, publisher: 'Contoso', is_auto_update: true,
      version: item.version, package_config: item, architecture: item.architecture,
      installer_url: item.installerUrl, installer_sha256: item.installerSha256,
      installer_type: item.installerType } as Parameters<typeof buildStoredJobWorkflowInputs>[0];
    expect(buildStoredJobWorkflowInputs(job, item, {
      callbackUrl: 'https://fixture.invalid/callback', qaOverride: false, sanitizeAssignments: true,
    }).publisher).toBe('Contoso');
  });

  it.each(['explicit x64', 'omitted architecture', 'padded hash', 'empty publisher', 'omitted publisher'])('rebuilds the same real dispatch identity from the held custom cart row: %s', async variant => {
    let sent: Parameters<typeof buildStoredJobWorkflowInputs>[2] | undefined;
    let original: Parameters<NonNullable<typeof actualDispatch.run>>[0] | undefined;
    triggerPackagingWorkflowMock.mockImplementationOnce(async (input, _config, options) => {
      original = input;
      sent = { callbackUrl: input.callbackUrl, qaOverride: Boolean(input.qaOverride), sanitizeAssignments: true };
      await options.beforeDispatch('b'.repeat(64));
      throw new WorkflowDispatchRateLimitError(429, new Date(Date.now() + 60000).toISOString());
    });
    await POST(new NextRequest('http://localhost/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [makeWin32Item({ sourceType: 'custom', forceCreate: false,
        ...(variant === 'omitted architecture' ? { architecture: undefined } : {}),
        ...(variant === 'padded hash' ? { installerSha256: `  ${'A'.repeat(64)}  ` } : {}),
        ...(variant === 'empty publisher' ? { publisher: '' } : {}),
        ...(variant === 'omitted publisher' ? { publisher: undefined } : {}),
      })], forceCreate: true }),
    }));
    const held = { ...createMock.mock.calls[0][0], ...updateMock.mock.calls[0][1] };
    const rebuilt = buildStoredJobWorkflowInputs(held, held.package_config, sent!);
    const identities: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => new Response('rate limited', { status: 429, headers: { 'retry-after': '60' } })));
    try {
      for (const input of [original!, rebuilt]) {
        await expect(actualDispatch.run!(input, {
          token: 'synthetic-only', owner: 'fixture-owner', repo: 'fixture-product', workflowsRepo: 'fixture-workflows', workflowFile: 'fixture.yml', ref: 'main',
        }, { skipRunCapture: true, beforeDispatch: async identity => { identities.push(identity); } })).rejects.toBeInstanceOf(WorkflowDispatchRateLimitError);
      }
      expect(identities).toHaveLength(2);
      expect(identities[1]).toBe(identities[0]);
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(['missing hash', 'missing identity', 'plain403', 'unconfirmed', 'race'])('does not resume an unsafe custom cart dispatch: %s', async mode => {
    if (mode === 'race') updateMock.mockResolvedValueOnce(null);
    triggerPackagingWorkflowMock.mockImplementationOnce(async (_input, _config, options) => {
      if (mode !== 'missing identity') await options.beforeDispatch('b'.repeat(64));
      if (mode === 'plain403') throw new Error('Forbidden');
      if (mode === 'unconfirmed') throw new WorkflowDispatchUnconfirmedError(503);
      throw new WorkflowDispatchRateLimitError(429, new Date(Date.now() + 60000).toISOString());
    });
    const response = await POST(new NextRequest('http://localhost/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [makeWin32Item({ sourceType: 'custom', installerSha256: mode === 'missing hash' ? '' : 'A'.repeat(64) })] }),
    }));
    const body = await response.json();
    if (mode === 'unconfirmed') {
      expect(body.jobs).toHaveLength(1);
      expect(updateMock.mock.calls[0][1]).toMatchObject({ status: 'awaiting_qa', error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED',
        error_details: { workflow_dispatch_unconfirmed_identity: 'b'.repeat(64), workflow_dispatch_unconfirmed_at: expect.any(String) } });
    } else expect(body.jobs).toEqual([]);
  });

  it('preserves the uncertainty code for a custom app dispatch without a confirmed response', async () => {
    triggerPackagingWorkflowMock.mockRejectedValueOnce(new WorkflowDispatchUnconfirmedError(503));
    const response = await POST(new NextRequest('http://localhost/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [makeWin32Item({ sourceType: 'custom' })] }),
    }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.jobs).toEqual([]);
    expect(body.errors[0].code).toBe('WORKFLOW_DISPATCH_UNCONFIRMED');
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledOnce();
  });
  it('holds a fresh unconfirmed hosted dispatch with an owner null fence', async () => {
    triggerPackagingWorkflowMock.mockRejectedValueOnce(new WorkflowDispatchUnconfirmedError(503, Date.now(), 'A'.repeat(64)));
    const body = await (await postSingleItem()).json();
    expect(body.jobs).toEqual([expect.objectContaining({ status: 'awaiting_qa' })]);
    expect(body.errors).toBeUndefined();
    expect(updateMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED' }),
      expect.objectContaining({ callback_run_id: null, github_run_id: null, status: 'queued' }));
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(expect.any(Object), undefined,
      expect.objectContaining({ newJobAdmission: true }));
  });
  it('does not fail or hold a fresh dispatch after its callback owner wins', async () => {
    updateMock.mockImplementationOnce(async (_id, _patch, conditions) => conditions.callback_run_id === null ? null : { status: 'awaiting_qa' });
    triggerPackagingWorkflowMock.mockRejectedValueOnce(new WorkflowDispatchUnconfirmedError(null, Date.now(), 'A'.repeat(64)));
    const body = await (await postSingleItem()).json();
    expect(body.jobs).toEqual([]);
    expect(body.errors[0].code).toBe('WORKFLOW_DISPATCH_UNCONFIRMED');
    expect(updateMock).toHaveBeenCalledOnce();
    expect(updateMock.mock.calls[0][1].status).toBe('awaiting_qa');
  });
  it('persists request forceCreate only with a pinned unconfirmed hold', async () => {
    const item = { ...makeWin32Item(), forceCreate: false };
    triggerPackagingWorkflowMock.mockRejectedValueOnce(new WorkflowDispatchUnconfirmedError(503, Date.now(), 'A'.repeat(64)));
    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [item], forceCreate: true }),
    }));
    expect(await response.json()).toMatchObject({ jobs: [{ status: 'awaiting_qa' }] });
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ package_config: expect.objectContaining({ forceCreate: false }) }));
    expect(triggerPackagingWorkflowMock.mock.calls[0][0].forceCreate).toBe(true);
    expect(updateMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      package_config: expect.objectContaining({ forceCreate: true }),
      error_details: expect.objectContaining({ workflow_dispatch_unconfirmed_identity: 'A'.repeat(64) }),
    }), expect.objectContaining({ callback_run_id: null }));
  });
  it('still reports other dispatched jobs when saving a capacity hold fails', async () => {
    triggerPackagingWorkflowMock.mockRejectedValueOnce(new WorkflowDispatchRateLimitError(429,
      new Date(Date.now() + 120_000).toISOString()));
    updateMock.mockImplementation(async (_id, patch) => {
      if (patch.status === 'awaiting_qa') throw new Error('private database fault');
      return patch;
    });
    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [makeWin32Item(), makeWin32Item({ wingetId: 'Other.App' })] }),
    }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.jobs).toEqual([expect.objectContaining({ winget_id: 'Other.App', status: 'packaging' })]);
    expect(body.errors).toEqual([{ wingetId: 'Test.App',
      error: 'Packaging could not schedule its automatic retry. Refresh the deployment status.' }]);
    expect(JSON.stringify(body)).not.toContain('private database fault');
    });

  it('stores a no-candidate architecture refusal as unavailable rather than failed QA', async () => {
    getLiveInstallersMock.mockResolvedValueOnce([{ architecture: 'arm64', url: 'https://example.com/setup.exe', sha256: 'A'.repeat(64), type: 'exe', scope: 'machine', silentArgs: '/S' }]);
    ensureQaDemandMock.mockResolvedValueOnce({ state: 'failed', candidateId: null,
      identity: { executionProfileSha256: 'B'.repeat(64) },
      failureSummary: 'This app is not currently available for deployment.' });
    getPackageCompatibilityBlockMock.mockResolvedValueOnce(null);
    const body = await (await postSingleItem({ architecture: 'arm64' })).json();
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed',
      error_code: 'ARCHITECTURE_UNAVAILABLE', error_category: 'validation', qa_completed_at: null,
      qa_candidate_id: null, completed_at: expect.any(String),
      status_message: 'This app is not currently available for deployment.' }));
    expect(body.jobs[0].status).toBe('failed');
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('keeps a supported architecture dependency alias on its existing closed QA path', async () => {
    ensureQaDemandMock.mockResolvedValueOnce({ state: 'failed', candidateId: null,
      identity: { executionProfileSha256: 'B'.repeat(64) }, failureSummary: 'This app is not currently available for deployment.' });
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({ code: 'unsupported_dependency_shape', detail: 'Unsupported dependency.' });
    await postSingleItem();
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'qa_failed', error_code: 'QA_FAILED_EXECUTION_PROFILE' }));
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('reports an unreviewed dependency as unsupported without claiming a failed installation test', async () => {
    ensureQaDemandMock.mockResolvedValueOnce({ state: 'failed', candidateId: null,
      identity: { executionProfileSha256: 'B'.repeat(64) }, failureSummary: 'This app version is not available for automated deployment.' });
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({ code: 'unreviewed_dependency',
      detail: 'WinGet dependency Microsoft.EdgeWebView2Runtime is not in the reviewed redistribution allowlist.' });
    const body = await (await postSingleItem()).json();
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed',
      error_code: 'DEPENDENCY_NOT_SUPPORTED', error_category: 'validation', qa_completed_at: null, qa_candidate_id: null,
      status_message: 'This app requires Microsoft.EdgeWebView2Runtime, which is not supported yet. Automated deployment is blocked.' }));
    expect(body.jobs[0].status).toBe('failed');
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).toHaveBeenCalledOnce();
  });
  it.each(['other block', 'lookup unavailable'])('keeps the existing closed QA result when classification is %s', async kind => {
    ensureQaDemandMock.mockResolvedValueOnce({ state: 'failed', candidateId: null,
      identity: { executionProfileSha256: 'B'.repeat(64) }, failureSummary: 'Existing failure summary.' });
    if (kind === 'lookup unavailable') getPackageCompatibilityBlockMock.mockRejectedValueOnce(new Error('private lookup fault'));
    else getPackageCompatibilityBlockMock.mockResolvedValueOnce({ code: 'unsupported_dependency_shape', detail: 'Not a supported dependency shape.' });
    await postSingleItem();
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'qa_failed',
      error_code: 'QA_FAILED_EXECUTION_PROFILE', error_message: 'Existing failure summary.' }));
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).toHaveBeenCalledOnce();
  });

  it('keeps WORKFLOW_DISPATCH_FAILED for errors that prevent the workflow from starting', async () => {
    triggerPackagingWorkflowMock.mockRejectedValueOnce(
      new Error('Failed to trigger GitHub Actions workflow: 502 Bad Gateway')
    );

    const body = await (await postSingleItem()).json();

    expect(updateMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      status: 'failed',
      error_stage: 'authenticate',
      error_category: 'network',
      error_code: 'WORKFLOW_DISPATCH_FAILED',
      error_message: 'Failed to trigger GitHub Actions workflow: 502 Bad Gateway',
    }));
    expect(body.errors).toEqual([{
      wingetId: 'Test.App',
      error: 'Failed to trigger GitHub Actions workflow: 502 Bad Gateway',
    }]);
  });

  it('logs a deployment that could not start to the server log', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    triggerPackagingWorkflowMock.mockRejectedValueOnce(
      new Error('Failed to trigger GitHub Actions workflow: 502 Bad Gateway')
    );

    try {
      await postSingleItem();

      expect(errorSpy).toHaveBeenCalledWith(
        '[Package] Deployment of Test.App failed: Failed to trigger GitHub Actions workflow: 502 Bad Gateway'
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('logs each created deployment job to the server log', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    getFeatureFlagsMock.mockReturnValue({ pipeline: true, localPackager: true });

    try {
      const body = await (await postSingleItem()).json();

      expect(body.jobs).toHaveLength(1);
      expect(infoSpy).toHaveBeenCalledWith(
        `[Package] Deployment job ${body.jobs[0].id} created for Test.App 1.0.0 (status: queued)`
      );
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('queues a customer deployment strictly above the shared auto_update/managed demand tier', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ items: [makeWin32Item()] }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(ensureQaDemandMock).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ priority: QA_PRIORITY_CUSTOMER, demandSource: 'customer' })
    );
    expect(QA_PRIORITY_CUSTOMER).toBeGreaterThan(QA_PRIORITY_DEMAND);
  });

  it('packages the exact per-user manifest payload in user context despite a stale machine scope', async () => {
    const installerUrl = 'https://example.com/setup.exe';
    const installerSha256 = 'A'.repeat(64);
    getLiveInstallersMock.mockResolvedValueOnce([
      {
        architecture: 'x64',
        url: installerUrl,
        sha256: installerSha256,
        type: 'exe',
        scope: 'user',
        silentArgs: '/S',
      },
      {
        architecture: 'x64',
        url: 'https://example.com/other.exe',
        sha256: 'B'.repeat(64),
        type: 'exe',
        silentArgs: '/S',
      },
    ]);
    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'Fixture.PerUser',
          installerUrl,
          installerSha256,
          architecture: 'x64',
          installScope: 'machine',
        })],
      }),
    }));

    expect(response.status).toBe(200);
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
      install_scope: 'user',
      installer_url: installerUrl,
      installer_sha256: installerSha256,
      detection_rules: [expect.objectContaining({
        keyPath: 'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\Fixture_PerUser',
      })],
    }));
    expect(enforceInstallerPreflightMock).toHaveBeenCalledWith(
      expect.objectContaining({ installScope: 'user', installerUrl }),
      expect.any(Array),
    );
    expect(ensureQaDemandMock).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ installScope: 'user', installerSha256 }),
    );
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({ installScope: 'user', installerUrl, installerSha256 }),
      undefined,
      expect.any(Object),
    );
  });

  it('uses a reviewed user scope consistently for QA, packaging, and Intune', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'VNGCorp.Zalo',
          displayName: 'Zalo',
          architecture: 'x86',
          installerType: 'exe',
          installScope: 'machine',
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(enforceInstallerPreflightMock).toHaveBeenCalledWith(
      expect.objectContaining({ installScope: 'user' }),
      expect.any(Array)
    );
    expect(ensureQaDemandMock).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ installScope: 'user' })
    );
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ install_scope: 'user' })
    );
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({ installScope: 'user' }),
      undefined,
      expect.any(Object)
    );
  });

  it('uses Notesnook user scope consistently for customer PSADT packaging and QA', async () => {
    getLiveInstallersMock.mockResolvedValueOnce([{
      architecture: 'x64',
      url: 'https://github.com/streetwriters/notesnook/releases/download/v3.4.5/notesnook_win_x64.exe',
      sha256: 'A'.repeat(64),
      type: 'nullsoft',
      silentArgs: '/S',
      productCode: 'a05a6719-4910-5e6c-a2aa-9af71cd1063b',
    }]);
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'Streetwriters.Notesnook',
          displayName: 'Notesnook',
          version: '3.4.5',
          installerType: 'nullsoft',
          installScope: 'machine',
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(enforceInstallerPreflightMock).toHaveBeenCalledWith(
      expect.objectContaining({
        wingetId: 'Streetwriters.Notesnook',
        installScope: 'user',
      }),
      expect.any(Array)
    );
    expect(ensureQaDemandMock).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ installScope: 'user' })
    );
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ install_scope: 'user' })
    );
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        wingetId: 'Streetwriters.Notesnook',
        installScope: 'user',
      }),
      undefined,
      expect.any(Object)
    );
  });

  it('uses Ente Photos user scope consistently for customer PSADT packaging and QA', async () => {
    getLiveInstallersMock.mockResolvedValueOnce([{
      architecture: 'x64',
      url: 'https://example.com/setup.exe',
      sha256: 'A'.repeat(64),
      type: 'nullsoft',
      silentArgs: '/S',
      productCode: 'fb682768-51c6-5397-92da-171dc1777808',
    }]);
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'ente-io.photos-desktop',
          displayName: 'Ente Photos',
          version: '1.7.27',
          installerType: 'nullsoft',
          installScope: 'machine',
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(enforceInstallerPreflightMock).toHaveBeenCalledWith(
      expect.objectContaining({
        wingetId: 'ente-io.photos-desktop',
        installScope: 'user',
      }),
      expect.any(Array)
    );
    expect(ensureQaDemandMock).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ installScope: 'user' })
    );
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ install_scope: 'user' })
    );
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        wingetId: 'ente-io.photos-desktop',
        installScope: 'user',
      }),
      undefined,
      expect.any(Object)
    );
  });

  it('uses Arvis user scope consistently for customer PSADT packaging and QA', async () => {
    getLiveInstallersMock.mockResolvedValueOnce([{
      architecture: 'x64',
      url: 'https://example.com/arvis-setup.exe',
      sha256: 'A'.repeat(64),
      type: 'nullsoft',
      silentArgs: '/S',
    }]);
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'jopemachine.Arvis',
          displayName: 'Arvis',
          version: '0.14.6',
          installerType: 'nullsoft',
          installScope: 'machine',
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(enforceInstallerPreflightMock).toHaveBeenCalledWith(
      expect.objectContaining({
        wingetId: 'jopemachine.Arvis',
        installScope: 'user',
      }),
      expect.any(Array)
    );
    expect(ensureQaDemandMock).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ installScope: 'user' })
    );
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ install_scope: 'user' })
    );
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        wingetId: 'jopemachine.Arvis',
        installScope: 'user',
      }),
      undefined,
      expect.any(Object)
    );
  });

  it('uses UniClipboard user scope consistently for customer PSADT packaging and QA', async () => {
    getLiveInstallersMock.mockResolvedValueOnce([{
      architecture: 'x64',
      url: 'https://example.com/uniclipboard-setup.exe',
      sha256: 'A'.repeat(64),
      type: 'nullsoft',
      silentArgs: '/S',
    }]);
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'UniClipboard.UniClipboard',
          displayName: 'UniClipboard',
          version: '1.5.0',
          installerType: 'nullsoft',
          installScope: 'machine',
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(enforceInstallerPreflightMock).toHaveBeenCalledWith(
      expect.objectContaining({
        wingetId: 'UniClipboard.UniClipboard',
        installScope: 'user',
      }),
      expect.any(Array)
    );
    expect(ensureQaDemandMock).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ installScope: 'user' })
    );
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ install_scope: 'user' })
    );
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        wingetId: 'UniClipboard.UniClipboard',
        installScope: 'user',
      }),
      undefined,
      expect.any(Object)
    );
  });

  it('uses Orca user scope consistently for customer PSADT packaging and QA', async () => {
    getLiveInstallersMock.mockResolvedValueOnce([{
      architecture: 'x64',
      url: 'https://example.com/orca-setup.exe',
      sha256: 'A'.repeat(64),
      type: 'nullsoft',
      silentArgs: '/S',
    }]);
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'StablyAI.Orca',
          displayName: 'Orca',
          version: '1.4.242',
          installerType: 'nullsoft',
          installScope: 'machine',
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(enforceInstallerPreflightMock).toHaveBeenCalledWith(
      expect.objectContaining({
        wingetId: 'StablyAI.Orca',
        installScope: 'user',
      }),
      expect.any(Array)
    );
    expect(ensureQaDemandMock).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ installScope: 'user' })
    );
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ install_scope: 'user' })
    );
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        wingetId: 'StablyAI.Orca',
        installScope: 'user',
      }),
      undefined,
      expect.any(Object)
    );
  });

  it('uses zyfun all-users mode consistently for customer PSADT packaging and QA', async () => {
    getLiveInstallersMock.mockResolvedValueOnce([{
      architecture: 'x64',
      url: 'https://example.com/zyfun-setup.exe',
      sha256: 'A'.repeat(64),
      type: 'nullsoft',
      silentArgs: '/S',
      productCode: '1cf4e394-3cb1-57f9-a0e2-d9add46ad139',
    }]);
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'HiramWong.zyfun',
          displayName: 'zyfun',
          version: '3.4.7',
          installerType: 'nullsoft',
          installScope: 'machine',
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(enforceInstallerPreflightMock).toHaveBeenCalledWith(
      expect.objectContaining({
        wingetId: 'HiramWong.zyfun',
        installScope: 'machine',
      }),
      expect.any(Array)
    );
    expect(ensureQaDemandMock).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ installScope: 'machine' })
    );
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ install_scope: 'machine' })
    );
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        wingetId: 'HiramWong.zyfun',
        installScope: 'machine',
        silentSwitches: '/S',
      }),
      undefined,
      expect.any(Object)
    );
    const expectedAdapter = { reviewedInstallArguments: ['/allusers'] };
    expect(
      JSON.parse(ensureQaDemandMock.mock.calls[0][1].psadtConfig)
    ).toMatchObject(expectedAdapter);
    expect(
      JSON.parse(triggerPackagingWorkflowMock.mock.calls[0][0].psadtConfig)
    ).toMatchObject(expectedAdapter);
    expect(createMock.mock.calls[0][0].package_config).toMatchObject({
      psadtConfig: expectedAdapter,
    });
  });

  describe('caller-supplied reviewed install fields', () => {
    const callerFields = {
      reviewedInstallArguments: ['/callerflag', 'CALLER=1'],
      reviewedInstallArgumentsOverride: '/calleroverride',
    };
    const post = (item: Record<string, unknown>) => POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [item] }),
    }));
    it('drops them for a catalog app without an adapter before it is stored or dispatched', async () => {
      const response = await post(makeWin32Item({
        wingetId: 'Contoso.UnreviewedPlainExe',
        installCommand: '"setup.exe" /S',
        psadtConfig: { ...DEFAULT_PSADT_CONFIG, ...callerFields },
      }));

      expect(response.status).toBe(200);
      const stored = createMock.mock.calls[0][0].package_config.psadtConfig;
      expect(stored).not.toHaveProperty('reviewedInstallArguments');
      expect(stored).not.toHaveProperty('reviewedInstallArgumentsOverride');
      const dispatched = JSON.parse(triggerPackagingWorkflowMock.mock.calls[0][0].psadtConfig);
      expect(dispatched).not.toHaveProperty('reviewedInstallArguments');
      expect(dispatched).not.toHaveProperty('reviewedInstallArgumentsOverride');
    });

    it('keeps Google Earth Pro at exactly the adapter property on the hosted path', async () => {
      const response = await post(makeWin32Item({
        wingetId: 'Google.EarthPro',
        displayName: 'Google Earth Pro',
        installCommand: '"googleearthprowin-7.3.7-x64.exe"',
        psadtConfig: { ...DEFAULT_PSADT_CONFIG, ...callerFields },
      }));

      expect(response.status).toBe(200);
      const dispatched = JSON.parse(triggerPackagingWorkflowMock.mock.calls[0][0].psadtConfig);
      expect(dispatched.reviewedInstallArguments).toEqual(['OMAHA=1']);
      expect(dispatched).not.toHaveProperty('reviewedInstallArgumentsOverride');
    });

    it('drops them for a custom job before it is stored or dispatched', async () => {
      const response = await post(makeWin32Item({
        wingetId: 'Custom.Example.App',
        sourceType: 'custom',
        installCommand: '"setup.exe" /S',
        psadtConfig: { ...DEFAULT_PSADT_CONFIG, ...callerFields },
      }));

      expect(response.status).toBe(200);
      const stored = createMock.mock.calls[0][0].package_config.psadtConfig;
      expect(stored).not.toHaveProperty('reviewedInstallArguments');
      expect(stored).not.toHaveProperty('reviewedInstallArgumentsOverride');
      const dispatched = JSON.parse(triggerPackagingWorkflowMock.mock.calls[0][0].psadtConfig);
      expect(dispatched).not.toHaveProperty('reviewedInstallArguments');
      expect(dispatched).not.toHaveProperty('reviewedInstallArgumentsOverride');
      expect(triggerPackagingWorkflowMock.mock.calls[0][0].silentSwitches).toBe('/S');
    });
  });

  it('uses TeamSpeak 6 Beta all-users MSI scope for QA and customer packaging', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'TeamSpeakSystems.TeamSpeakClient.Beta.6',
          displayName: 'TeamSpeak 6 Beta',
          version: '6.0.0-beta4.1',
          installerType: 'wix',
          installerUrl: 'https://example.com/teamspeak-client.msi',
          installerSha256: 'A'.repeat(64),
          installScope: 'user',
          installCommand:
            'msiexec /i "teamspeak-client.msi" /qn /norestart ALLUSERS=1',
          uninstallCommand:
            'msiexec /x "{7BC5AB94-97F7-480C-A8A0-3D334A3A56DC}" /qn /norestart',
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(enforceInstallerPreflightMock).toHaveBeenCalledWith(
      expect.objectContaining({ installScope: 'machine' }),
      expect.any(Array)
    );
    expect(ensureQaDemandMock).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({
        installScope: 'machine',
        silentSwitches: '/qn /norestart ALLUSERS=1',
      })
    );
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
      install_scope: 'machine',
      install_command:
        'msiexec /i "teamspeak-client.msi" /qn /norestart ALLUSERS=1',
    }));
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        installScope: 'machine',
        silentSwitches: '/qn /norestart ALLUSERS=1',
      }),
      undefined,
      expect.any(Object)
    );
  });

  it('applies the Simple Hydraulic Calculator NSIS removal to QA and customer packaging', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'Igneus.SimpleHydraulicCalculator',
          displayName: 'Simple Hydraulic Calculator',
          publisher: 'Igneus',
          version: '2.3.9',
          architecture: 'x86',
          installerType: 'nullsoft',
          installerUrl: 'https://example.com/shc2_setup.exe',
          installCommand: 'shc2_setup.exe /S',
          uninstallCommand:
            'REGISTRY_UNINSTALL_KEY:Simple Hydraulic Calculator:Simple Hydraulic Calculator',
          psadtConfig: { ...DEFAULT_PSADT_CONFIG },
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    const expectedAdapter = {
      reviewedExactUninstall: {
        executablePath:
          '%ProgramFiles(x86)%\\Igneus\\SHC\\shc2uninstall.exe',
        arguments: ['/S _?=%ProgramFiles(x86)%\\Igneus\\SHC'],
        completionTimeoutMinutes: 5,
      },
      reviewedUninstallWindowAutomation: {
        processName: 'shc2uninstall.exe',
        steps: [
          {
            windowText: 'Simple Hydraulic Calculator',
            buttonIndex: 1,
            timeoutSeconds: 60,
          },
        ],
      },
    };
    expect(JSON.parse(ensureQaDemandMock.mock.calls[0][1].psadtConfig)).toMatchObject(
      expectedAdapter
    );
    expect(JSON.parse(triggerPackagingWorkflowMock.mock.calls[0][0].psadtConfig)).toMatchObject(
      expectedAdapter
    );
    expect(createMock.mock.calls[0][0].package_config).toMatchObject({
      psadtConfig: expectedAdapter,
    });
  });

  it('rebuilds machine-scope commands before both QA and customer packaging', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'Opera.Opera',
          displayName: 'Opera Browser',
          installerUrl: 'https://example.com/opera.exe',
          installScope: 'machine',
          installCommand: '"opera.exe" /silent /allusers=0',
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(ensureQaDemandMock).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({
        installScope: 'machine',
        silentSwitches: '/silent /allusers=1',
      })
    );
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
      install_scope: 'machine',
      install_command: '"opera.exe" /silent /allusers=1',
    }));
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        installScope: 'machine',
        silentSwitches: '/silent /allusers=1',
      }),
      undefined,
      expect.any(Object)
    );
  });

  it('passes trusted vendor MSI properties to both QA and customer packaging', async () => {
    const installerUrl = 'https://downloads.example.com/Macabacus-9.9.2.msi';
    getLiveInstallersMock.mockResolvedValueOnce([{
      architecture: 'x64',
      url: installerUrl,
      sha256: 'A'.repeat(64),
      type: 'wix',
      silentArgs: '/qn /norestart OFFICE2016X64FOUND=1 EULA=1',
      productCode: '{0B0CCAB5-2957-4FB4-9F55-EAEE1A613023}',
    }]);
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'Macabacus.Macabacus',
          displayName: 'Macabacus',
          version: '9.9.2',
          installerType: 'wix',
          installerUrl,
          installerSha256: 'A'.repeat(64),
          installScope: 'machine',
          installCommand: 'msiexec /i "Macabacus-9.9.2.msi" /qn ALLUSERS=1 /norestart',
          uninstallCommand:
            'msiexec /x "{0B0CCAB5-2957-4FB4-9F55-EAEE1A613023}" /qn /norestart',
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    const expectedSilentSwitches =
      '/qn /norestart OFFICE2016X64FOUND=1 EULA=1 ALLUSERS=1';
    expect(ensureQaDemandMock).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ silentSwitches: expectedSilentSwitches })
    );
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
      install_command:
        'msiexec /i "Macabacus-9.9.2.msi" /qn /norestart OFFICE2016X64FOUND=1 EULA=1 ALLUSERS=1',
    }));
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({ silentSwitches: expectedSilentSwitches }),
      undefined,
      expect.any(Object)
    );
  });

  it('applies the reviewed Opera immediate-uninstall contract to QA and customer packaging', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'Opera.Opera',
          displayName: 'Opera Browser',
          psadtConfig: { ...DEFAULT_PSADT_CONFIG },
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    const expectedAdapter = {
      processesToClose: [{ name: 'opera', description: 'Opera browser' }],
      reviewedExactUninstall: {
        executablePath: '%ProgramFiles%\\Opera\\opera.exe',
        arguments: ['--uninstall', '--runimmediately', '--deleteuserprofile=0'],
        completionTimeoutMinutes: 5,
      },
    };
    expect(JSON.parse(ensureQaDemandMock.mock.calls[0][1].psadtConfig)).toMatchObject(
      expectedAdapter
    );
    expect(JSON.parse(triggerPackagingWorkflowMock.mock.calls[0][0].psadtConfig)).toMatchObject(
      expectedAdapter
    );
    expect(createMock.mock.calls[0][0].package_config).toMatchObject({
      psadtConfig: expectedAdapter,
    });
  });

  it('applies the reviewed Teradata archive uninstall to QA and customer packaging', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'Teradata.TTUOdbc',
          displayName: 'Teradata ODBC Driver',
          installerType: 'zip',
          installerUrl: 'https://example.com/TeradataODBC.zip',
          installCommand: 'TeradataODBC\\TTUSuiteSilent.exe /silent',
          uninstallCommand:
            'REGISTRY_UNINSTALL_PRODUCT:{F075B63A-C629-41F8-BA56-33D9940F2000}:Teradata ODBC Driver',
          nestedInstallerType: 'exe',
          nestedInstallerPath: 'TeradataODBC\\TTUSuiteSilent.exe',
          psadtConfig: { ...DEFAULT_PSADT_CONFIG },
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    const expectedContract = {
      reviewedArchiveUninstall: {
        relativePath: 'TeradataODBC\\silent_uninstall.bat',
        arguments: ['ALL'],
        completionTimeoutMinutes: 15,
      },
    };
    expect(JSON.parse(ensureQaDemandMock.mock.calls[0][1].psadtConfig)).toMatchObject(
      expectedContract
    );
    expect(JSON.parse(triggerPackagingWorkflowMock.mock.calls[0][0].psadtConfig)).toMatchObject(
      expectedContract
    );
    expect(createMock.mock.calls[0][0].package_config).toMatchObject({
      psadtConfig: expectedContract,
    });
  });

  it('adds a usable Build Tools workload to QA and customer packaging', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'Microsoft.VisualStudio.BuildTools',
          displayName: 'Visual Studio BuildTools 2026',
          version: '18.9.1',
          psadtConfig: { ...DEFAULT_PSADT_CONFIG },
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    const expectedAdapter = {
      reviewedInstallArguments: [
        '--installPath "%ProgramFiles%\\Microsoft Visual Studio\\18\\BuildTools"',
        '--add Microsoft.VisualStudio.Workload.MSBuildTools',
        '--norestart',
      ],
      reviewedManagedInstallDirectory:
        '%ProgramFiles%\\Microsoft Visual Studio\\18\\BuildTools',
      reviewedManagedUninstall: {
        executablePath:
          '%ProgramFiles(x86)%\\Microsoft Visual Studio\\Installer\\setup.exe',
        arguments: [
          'uninstall',
          '--installPath',
          '%ProgramFiles%\\Microsoft Visual Studio\\18\\BuildTools',
          '--quiet',
          '--norestart',
        ],
        completionTimeoutMinutes: 40,
      },
    };
    expect(JSON.parse(ensureQaDemandMock.mock.calls[0][1].psadtConfig)).toMatchObject(
      expectedAdapter
    );
    expect(JSON.parse(triggerPackagingWorkflowMock.mock.calls[0][0].psadtConfig)).toMatchObject(
      expectedAdapter
    );
    expect(createMock.mock.calls[0][0].package_config).toMatchObject({
      psadtConfig: expectedAdapter,
    });
  });

  it('repairs empty catalog detection rules for both QA and customer packaging', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'Anysphere.Cursor',
          displayName: 'Cursor',
          version: '3.14.27',
          detectionRules: [],
          psadtConfig: { ...DEFAULT_PSADT_CONFIG, detectionRules: [] },
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    const expectedRule = expect.objectContaining({
      type: 'registry',
      keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\Anysphere_Cursor',
      detectionValue: '3.14.27',
    });
    expect(JSON.parse(ensureQaDemandMock.mock.calls[0][1].detectionRules)).toEqual([
      expectedRule,
    ]);
    expect(JSON.parse(triggerPackagingWorkflowMock.mock.calls[0][0].detectionRules)).toEqual([
      expectedRule,
    ]);
    expect(JSON.parse(triggerPackagingWorkflowMock.mock.calls[0][0].psadtConfig)).toMatchObject({
      detectionRules: [expectedRule],
    });
    expect(createMock.mock.calls[0][0].package_config).toMatchObject({
      detectionRules: [expectedRule],
      psadtConfig: { detectionRules: [expectedRule] },
    });
  });

  it('restores a saved custom marker root for both QA and customer packaging', async () => {
    const savedRule = {
      type: 'registry',
      keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\HBX\\InstalledApps\\8x8_Work',
      valueName: 'Version',
      check32BitOn64System: false,
      detectionType: 'version',
      operator: 'greaterThanOrEqual',
      detectionValue: '8.36.2',
    };
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: '8x8.Work',
          displayName: '8x8 Work',
          version: '8.36.2',
          installerType: 'msi',
          detectionRules: [savedRule],
          psadtConfig: { ...DEFAULT_PSADT_CONFIG, detectionRules: [savedRule] },
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    for (const serializedConfig of [
      ensureQaDemandMock.mock.calls[0][1].psadtConfig,
      triggerPackagingWorkflowMock.mock.calls[0][0].psadtConfig,
    ]) {
      expect(JSON.parse(serializedConfig)).toMatchObject({
        registryMarkerPath: 'SOFTWARE\\HBX\\InstalledApps',
        detectionRules: [savedRule],
      });
    }
    expect(createMock.mock.calls[0][0].package_config).toMatchObject({
      detectionRules: [savedRule],
      psadtConfig: {
        registryMarkerPath: 'SOFTWARE\\HBX\\InstalledApps',
        detectionRules: [savedRule],
      },
    });
  });

  it('repairs stale generated MSIX detection before both QA and customer MSI packaging', async () => {
    const staleMsixRule = {
      type: 'script',
      scriptContent: [
        '# MSIX Detection Script',
        '# Package Family Name: Agilebits.1Password_amwd9z03whsfe',
        'exit 0',
      ].join('\n'),
      enforceSignatureCheck: false,
      runAs32Bit: false,
    };
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          wingetId: 'AgileBits.1Password',
          displayName: '1Password',
          version: '8.12.30.21',
          installerType: 'msi',
          detectionRules: [staleMsixRule],
          psadtConfig: { ...DEFAULT_PSADT_CONFIG, detectionRules: [staleMsixRule] },
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    const expectedRule = expect.objectContaining({
      type: 'registry',
      keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\AgileBits_1Password',
      detectionValue: '8.12.30.21',
    });
    expect(JSON.parse(ensureQaDemandMock.mock.calls[0][1].detectionRules)).toEqual([
      expectedRule,
    ]);
    expect(JSON.parse(triggerPackagingWorkflowMock.mock.calls[0][0].detectionRules)).toEqual([
      expectedRule,
    ]);
    expect(createMock.mock.calls[0][0].package_config).toMatchObject({
      detectionRules: [expectedRule],
      psadtConfig: { detectionRules: [expectedRule] },
    });
  });

  it('preserves configured PSADT rules when the top-level list is unusable', async () => {
    const fileRule = {
      type: 'file',
      path: '%ProgramFiles%\\Cursor',
      fileOrFolderName: 'Cursor.exe',
      detectionType: 'exists',
    };
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          detectionRules: [{}],
          psadtConfig: { ...DEFAULT_PSADT_CONFIG, detectionRules: [fileRule] },
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(JSON.parse(ensureQaDemandMock.mock.calls[0][1].detectionRules)).toEqual([fileRule]);
    expect(JSON.parse(triggerPackagingWorkflowMock.mock.calls[0][0].detectionRules)).toEqual([
      fileRule,
    ]);
    expect(createMock.mock.calls[0][0].package_config).toMatchObject({
      detectionRules: [fileRule],
      psadtConfig: { detectionRules: [fileRule] },
    });
  });

  it('leaves custom-source detection rules untouched', async () => {
    const fileRule = {
      type: 'file',
      path: '%LocalAppData%\\Custom App',
      fileOrFolderName: 'Custom.exe',
      detectionType: 'exists',
    };
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          sourceType: 'custom',
          installerSha256: '',
          detectionRules: [fileRule],
        })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
    expect(JSON.parse(triggerPackagingWorkflowMock.mock.calls[0][0].detectionRules)).toEqual([
      fileRule,
    ]);
    expect(createMock.mock.calls[0][0].package_config).toMatchObject({
      sourceType: 'custom',
      detectionRules: [fileRule],
    });
  });

  it.each([undefined, 42])('fails closed before job creation when a catalog identity is missing or invalid: %j', async (wingetId) => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({ wingetId })],
      }),
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      success: false,
      errors: [{ error: 'Catalog package detection requires a non-empty Winget ID' }],
    });
    expect(createMock).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('parks a customer deployment until its exact execution profile passes QA', async () => {
    ensureQaDemandMock.mockResolvedValueOnce({
      state: 'waiting',
      candidateId: 'candidate-1',
      identity: {
        executionProfileSha256: 'A'.repeat(64),
        packageProfileSha256: 'A'.repeat(64),
        presentationProfileSha256: 'B'.repeat(64),
      },
    });

    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ items: [makeWin32Item()] }),
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.jobs[0]).toMatchObject({ status: 'awaiting_qa' });
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'awaiting_qa',
      status_message: 'Waiting for installation validation before deployment',
      qa_candidate_id: 'candidate-1',
      execution_profile_sha256: 'A'.repeat(64),
      presentation_profile_sha256: 'B'.repeat(64),
    }));
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('dispatches a customer upload while its QA lifecycle remains durably queued during a bounded continuity window', async () => {
    process.env.QA_DEFERRED_CUSTOMER_UPLOADS_UNTIL = new Date(
      Date.now() + 7 * 24 * 60 * 60 * 1000
    ).toISOString();
    ensureQaDemandMock.mockResolvedValueOnce({
      state: 'waiting',
      candidateId: 'candidate-deferred-1',
      identity: {
        executionProfileSha256: 'A'.repeat(64),
        packageProfileSha256: 'A'.repeat(64),
        presentationProfileSha256: 'B'.repeat(64),
      },
    });

    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ items: [makeWin32Item()] }),
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.jobs[0]).toMatchObject({ status: 'packaging' });
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'queued',
      status_message: 'Preparing deployment while installation validation remains scheduled',
      qa_candidate_id: 'candidate-deferred-1',
      qa_completed_at: null,
    }));
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
  });

  it('skips QA demand entirely and authorizes customer dispatch during manual maintenance', async () => {
    process.env.QA_MAINTENANCE_MODE = 'true';


    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ items: [makeWin32Item()] }),
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.jobs[0]).toMatchObject({ status: 'packaging' });
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'queued',
      status_message: null,
      qa_candidate_id: null,
      qa_completed_at: null,
    }));
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock.mock.calls[0][0]).toMatchObject({ qaOverride: true });
  });

  it('dispatches the generated custom MSIX identity and detection script', async () => {
    const { buildCustomAppCartItem } = await import('@/lib/custom-app');
    const item = buildCustomAppCartItem({
      displayName: 'App', publisher: 'Vendor', installerType: 'msix', architecture: 'x64',
      installScope: 'machine', packageName: 'Vendor.App', version: '1.2', installerUrl: 'https://example.test/a.msix',
    });
    const response = await POST(new NextRequest('http://localhost:3000/api/package', {
      method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [item] }),
    }));
    expect(response.status).toBe(200);
    expect(triggerPackagingWorkflowMock.mock.calls[0][0]).toMatchObject({
      uninstallCommand: 'MSIX_UNINSTALL:Vendor.App', detectionRules: JSON.stringify(item.detectionRules),
    });
  });

  it('calculates the hash in the workflow for a custom app without a supplied SHA256', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({ sourceType: 'custom', installerSha256: '' })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
    expect(triggerPackagingWorkflowMock.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        installerSha256: '',
        hashValidationMode: 'calculate',
      })
    );
  });

  it('rejects a custom plain EXE without silent switches before creating a job', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          sourceType: 'custom',
          installerSha256: '',
          installCommand: 'setup.exe',
        })],
      }),
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body).toMatchObject({ code: 'SILENT_INSTALL_UNAVAILABLE' });
    expect(createMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('does not give a custom plain EXE the reviewed catalog adapter exception by WinGet ID', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({
          sourceType: 'custom',
          wingetId: 'Google.EarthPro',
          installerSha256: '',
          installCommand: '"setup.exe"',
        })],
      }),
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body).toMatchObject({ code: 'SILENT_INSTALL_UNAVAILABLE' });
    expect(createMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('treats a whitespace-only custom-app SHA256 as missing', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({ sourceType: 'custom', installerSha256: '   ' })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(triggerPackagingWorkflowMock.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        installerSha256: '',
        hashValidationMode: 'calculate',
      })
    );
  });

  it('keeps strict hash validation when a trusted SHA256 is supplied', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ items: [makeWin32Item()] }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(triggerPackagingWorkflowMock.mock.calls[0][0].hashValidationMode).toBe('strict');
  });

  it('rejects a catalog package without its trusted manifest SHA256', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ items: [makeWin32Item({ installerSha256: '' })] }),
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toMatch(/catalog packages require a trusted manifest hash/i);
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('rejects an invalid custom-app SHA256 instead of calculating over malformed input', async () => {
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [makeWin32Item({ sourceType: 'custom', installerSha256: 'not-a-hash' })],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(400);
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it.each(['network_error', 'missing_credentials'] as const)(
    'records a private stage diagnostic for consent 503: %s', async reason => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        checkStoredConsentMock.mockResolvedValueOnce(false);
        verifyTenantConsentMock.mockResolvedValueOnce({ verified: false, error: reason });
        const response = await postSingleItem();
        expect(response.status).toBe(503);
        const body = await response.json();
        expect(body).toMatchObject({ retryable: true });
        if (reason === 'network_error') {
          expect(body.message).toBe("We couldn't reach Microsoft to verify your tenant's consent right now. This is usually a transient issue. Please try again in a moment.");
        }
        expect(log.mock.calls).toEqual([['[package-unavailable]', { stage: 'consent', reason }]]);
        expect(createMock).not.toHaveBeenCalled();
        expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      } finally { log.mockRestore(); }
    },
  );

  it.each(['manifest', 'installer_preflight'] as const)(
    'records only a static stage diagnostic for retryable %s 503', async stage => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const error = new InstallerPreflightError('private-code', 'https://private.invalid/?token=private-token', true);
        if (stage === 'manifest') getLiveInstallersMock.mockRejectedValueOnce(error);
        else enforceInstallerPreflightMock.mockRejectedValueOnce(error);
        const response = await postSingleItem();
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ code: 'private-code', retryable: true });
        expect(log.mock.calls).toEqual([['[package-unavailable]', { stage, reason: 'retryable_installer_validation' }]]);
        expect(JSON.stringify(log.mock.calls)).not.toMatch(/private|tenant-1|user@example|Test.App|test-token/);
        const warningMessage = stage === 'manifest'
          ? 'Installer selection blocked before dispatch'
          : 'Installer preflight blocked before dispatch';
        expect(warn).toHaveBeenCalledWith(warningMessage, expect.objectContaining({
          wingetId: 'Test.App',
          code: 'private-code',
          retryable: true,
        }));
        expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private\.invalid|private-token|tenant-1|user-1|user@example\.com|test-token/);
        expect(createMock).not.toHaveBeenCalled();
        expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      } finally { log.mockRestore(); warn.mockRestore(); }
    },
  );

  it.each([
    ['manifest', 'HASH_MISMATCH', 'Installer remains quarantined'],
    ['installer_preflight', 'HASH_MISMATCH', 'Installer remains quarantined'],
    ['installer_preflight', 'INSTALLER_NOT_FOUND', 'The publisher could not find the installer.'],
    ['installer_preflight', 'INSTALLER_ACCESS_DENIED', 'The publisher denied access to the installer.'],
  ] as const)(
    'returns 409 without a packaging 503 log for a nonretryable %s rejection with code %s', async (stage, code, message) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const error = new InstallerPreflightError(code, message, false);
        if (stage === 'manifest') getLiveInstallersMock.mockRejectedValueOnce(error);
        else enforceInstallerPreflightMock.mockRejectedValueOnce(error);
        const response = await postSingleItem();
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ code, message, retryable: false });
        expect(log).not.toHaveBeenCalled();
        expect(createMock).not.toHaveBeenCalled();
        expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      } finally { log.mockRestore(); warn.mockRestore(); }
    },
  );

  it('does not report a normal consent rejection as a packaging 503', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      checkStoredConsentMock.mockResolvedValueOnce(false);
      verifyTenantConsentMock.mockResolvedValueOnce({ verified: false, error: 'consent_not_granted' });
      expect((await postSingleItem()).status).toBe(403);
      expect(log).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });

  it('blocks a quarantined installer before creating a job or dispatching an Action', async () => {
    enforceInstallerPreflightMock.mockRejectedValueOnce(new InstallerPreflightError(
      'HASH_MISMATCH',
      'The publisher currently serves different bytes.',
      false,
      'b'.repeat(64),
    ));

    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ items: [makeWin32Item()] }),
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body).toEqual(expect.objectContaining({
      code: 'HASH_MISMATCH',
      retryable: false,
      package: {
        wingetId: 'Test.App',
        displayName: 'Test App',
        version: '1.0.0',
      },
      expectedSha256: 'A'.repeat(64),
      actualSha256: 'b'.repeat(64),
    }));
    expect(createMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('does not create a customer workflow payload for held SSMS 22.10.2 bytes', async () => {
    ensureQaDemandMock.mockResolvedValueOnce({
      state: 'failed', candidateId: null,
      failureSummary: 'This app version is not available for automated deployment.',
      identity: {
        executionProfileSha256: 'A'.repeat(64), packageProfileSha256: 'A'.repeat(64),
        presentationProfileSha256: 'B'.repeat(64),
      },
    });
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [makeWin32Item({
        wingetId: 'Microsoft.SQLServerManagementStudio.22',
        displayName: 'Microsoft SQL Server Management Studio 22', version: '22.10.2',
        installerSha256: 'E7B3885D3A0FEBB83B7A5CB155EFD8410A9A651A1BE16EAAA35D594C4D1D75D2',
      })] }),
    });
    const response = await POST(request);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.jobs[0]).toMatchObject({ status: 'failed' });
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('does not create a customer workflow payload for held Proton Mail bytes', async () => {
    ensureQaDemandMock.mockResolvedValueOnce({
      state: 'failed', candidateId: null,
      failureSummary: 'This app version is not available for automated deployment.',
      identity: {
        executionProfileSha256: 'A'.repeat(64), packageProfileSha256: 'A'.repeat(64),
        presentationProfileSha256: 'B'.repeat(64),
      },
    });
    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [makeWin32Item({
        wingetId: 'Proton.ProtonMail', displayName: 'Proton Mail', version: '1.14.0',
        installerSha256: '456ADBFE362FDF14EF0A189CDE1962316B46A8E277D139C12A99D39BCAC89BC3',
      })] }),
    });
    const response = await POST(request);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.jobs[0]).toMatchObject({ status: 'failed' });
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it.each(['Correct the uninstall command.', null, '', '   '])('stores a visible customer reason for a failed execution profile: %s', async (summary) => {
    const reason = summary?.trim() || 'This app did not pass the isolated installation test.';
    process.env.QA_DEFERRED_CUSTOMER_UPLOADS_UNTIL = new Date(
      Date.now() + 7 * 24 * 60 * 60 * 1000
    ).toISOString();
    ensureQaDemandMock.mockResolvedValueOnce({
      state: 'failed',
      candidateId: 'candidate-1',
      failureSummary: summary,
      identity: {
        executionProfileSha256: 'A'.repeat(64),
        packageProfileSha256: 'A'.repeat(64),
        presentationProfileSha256: 'B'.repeat(64),
      },
    });

    const request = new NextRequest('http://localhost:3000/api/package', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ items: [makeWin32Item()] }),
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.jobs[0]).toMatchObject({ status: 'qa_failed' });
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'qa_failed',
      qa_candidate_id: 'candidate-1',
      error_code: 'QA_FAILED_EXECUTION_PROFILE',
      status_message: reason,
      error_message: reason,
    }));
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/package (curated licence attestation)', () => {
  const acrobat = CURATED_APPS.find(app => app.id === 'acrobat-reader')!;
  const attestation = acrobat.licenceAttestation!;
  const acceptances = new Set<string>();
  let original: Record<string, unknown>;
  let acrobatItem: Record<string, unknown>;
  let chromeItem: Record<string, unknown>;

  beforeEach(() => {
    vi.clearAllMocks();
    acceptances.clear();
    original = { ...curatedState.envelope };
    const fixture = signedFixture([releaseFixture(acrobat), releaseFixture(CURATED_APPS[0])]);
    Object.assign(curatedState.envelope, fixture.envelope);
    vi.stubEnv('CURATED_CATALOG_PUBLIC_KEYS', JSON.stringify(fixture.keys));
    const cart = (index: number, app = acrobat) => ({
      ...buildCuratedCartItem(app, fixture.envelope.payload.releases[index]), id: `cart-${index}`, addedAt: new Date().toISOString(),
    });
    acrobatItem = cart(0);
    chromeItem = cart(1, CURATED_APPS[0]);
    getDatabaseMock.mockReturnValue({
      jobs: { create: createMock, update: updateMock, getApprovalFailures: getApprovalFailuresMock },
      curatedLicenceAttestations: {
        get: vi.fn(async (tenantId: string, id: string, version: string) => acceptances.has(`${tenantId}|${id}|${version}`)
          ? { id: 'acceptance', tenant_id: tenantId, app_id: acrobat.id, attestation_id: id, attestation_version: version,
              accepted_by_user_id: 'admin-1', accepted_by_email: 'admin@contoso.test', accepted_at: '2026-10-04T00:00:00.000Z' }
          : null),
      },
    });
    createMock.mockImplementation(async (data: Record<string, unknown>) => ({ ...data, created_at: new Date().toISOString() }));
    updateMock.mockResolvedValue({});
    parseAccessTokenMock.mockResolvedValue({ userId: 'user-1', userEmail: 'user@example.com', tenantId: 'tenant-1', userName: 'User', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] });
    checkStoredConsentMock.mockResolvedValue(true);
    getFeatureFlagsMock.mockReturnValue({ pipeline: true, localPackager: false });
    isGitHubActionsConfiguredMock.mockReturnValue(true);
    getAppConfigMock.mockReturnValue({ app: { url: 'http://localhost:3000' } });
    triggerPackagingWorkflowMock.mockResolvedValue({ success: true });
    enforceInstallerPreflightMock.mockResolvedValue({ cacheKey: 'healthy-key', status: 'healthy', source: 'cache' });
    ensureQaDemandMock.mockResolvedValue({ state: 'passed', candidateId: null, identity: {
      executionProfileSha256: 'A'.repeat(64), packageProfileSha256: 'A'.repeat(64), presentationProfileSha256: 'B'.repeat(64) } });
    getPackageEligibilityBlocksMock.mockResolvedValue([]);
    isSupabaseServerConfiguredMock.mockReturnValue(true);
  });
  afterEach(() => {
    Object.keys(curatedState.envelope).forEach(key => delete curatedState.envelope[key]);
    Object.assign(curatedState.envelope, original);
    vi.unstubAllEnvs();
  });

  const post = (items: unknown[]) => POST(new NextRequest('http://localhost:3000/api/package', {
    method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  }));

  it('strips start over for curated jobs', async () => {
    expect((await post([{ ...chromeItem, startOver: true }])).status).toBe(200);
    expect(createMock.mock.calls[0][0].package_config).not.toHaveProperty('startOver');
  });

  it('checks the canonical curated package ID before any demand or job for mixed casing', async () => {
    getApprovalFailuresMock.mockImplementation(async (_tenant: string, packageId: string) => packageId === acrobat.packageId
      ? [{ tenant_id: 'tenant-1', winget_id: acrobat.packageId, status: 'failed', error_category: 'approval', error_details: null }]
      : []);
    const response = await post([{ ...acrobatItem, wingetId: acrobat.packageId.toUpperCase() }]);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'INTUNE_APPROVAL_PENDING', package: { wingetId: acrobat.packageId } });
    expect(getApprovalFailuresMock).toHaveBeenCalledWith('tenant-1', acrobat.packageId, undefined);
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('blocks a curated app whose agreement the tenant has not accepted, before any job exists', async () => {
    const response = await post([acrobatItem]);
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toMatchObject({ code: 'CURATED_LICENCE_NOT_ACCEPTED', attestation, package: { wingetId: acrobat.packageId } });
    expect(body.message).toContain(attestation.title);
    expect(createMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('blocks acceptances recorded for another tenant or an earlier agreement version', async () => {
    acceptances.add(`tenant-2|${attestation.id}|${attestation.version}`);
    acceptances.add(`tenant-1|${attestation.id}|2025-01-01`);
    expect((await post([acrobatItem])).status).toBe(409);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('ignores an acceptance claimed by the cart and records the server-verified one', async () => {
    const forged = { attestationId: attestation.id, attestationVersion: attestation.version, acceptedAt: 'forged', acceptedByUserId: 'x', acceptedByEmail: null };
    expect((await post([{ ...acrobatItem, curatedLicenceAcceptance: forged }])).status).toBe(409);

    acceptances.add(`tenant-1|${attestation.id}|${attestation.version}`);
    const response = await post([{ ...acrobatItem, curatedLicenceAcceptance: forged }]);
    expect(response.status).toBe(200);
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
      tenant_id: 'tenant-1',
      package_config: expect.objectContaining({ curatedLicenceAcceptance: {
        attestationId: attestation.id, attestationVersion: attestation.version, acceptedAt: '2026-10-04T00:00:00.000Z',
        acceptedByUserId: 'admin-1', acceptedByEmail: 'admin@contoso.test',
      } }),
    }));
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
  });

  it('leaves curated apps without an agreement unaffected', async () => {
    const response = await post([chromeItem]);
    expect(response.status).toBe(200);
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
      package_config: expect.not.objectContaining({ curatedLicenceAcceptance: expect.anything() }),
    }));
  });
});
