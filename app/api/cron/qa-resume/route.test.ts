import { UninstallDetectionError } from '@/lib/uninstall-detection';
import { SLOW_INSTALLER_MESSAGE } from '@/lib/qa/installer-messages';
import { QA_DEPLOYMENT_TEST_PSADT_CONFIG } from '@/lib/qa/deployment-test-config';
import { createHash } from 'node:crypto';
import { buildQaPackageIdentityFromWorkflowInput, canonicalQaJson, qaSha256 } from '@/lib/qa/package-profile';
import { buildStoredJobWorkflowInputs } from '@/lib/auto-update/stored-job-workflow-inputs';
import { WingetDependencyCompatibilityError, type PackagedWingetDependency } from '@/lib/winget-dependencies';
const dependencyResolverMock = vi.hoisted(() => vi.fn().mockResolvedValue([]));
vi.mock('@/lib/winget-dependencies', async original => ({ ...(await original<typeof import('@/lib/winget-dependencies')>()), resolveWingetPackageDependencies: dependencyResolverMock }));
import { NextRequest } from 'next/server';
const securityHoldsMock = vi.hoisted(() => vi.fn().mockResolvedValue(new Map()));
vi.mock('@/lib/qa/installer-security-holds', async importOriginal => ({ ...(await importOriginal<typeof import('@/lib/qa/installer-security-holds')>()), loadInstallerSecurityHolds: securityHoldsMock }));
vi.mock('@/lib/customer-upstream-recovery', () => ({ holdCustomerUpstreamJob: vi.fn(async () => false), reopenCustomerUpstreamJobs: vi.fn(async () => 0) }));
const decidedLaneMock = vi.hoisted(() => vi.fn(async () => ({ rows: [] as Array<{ id: string }>, deferred: false })));
const relinkLaneMock = vi.hoisted(() => vi.fn(async () => ({ rows: [] as Array<{ id: string }>, deferred: false })));
vi.mock('@/lib/qa/resume-lanes', async original => ({ ...(await original<typeof import('@/lib/qa/resume-lanes')>()), loadDecidedResumeJobs: decidedLaneMock, loadRelinkResumeJobs: relinkLaneMock }));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  findPackagingWorkflowRunMock,
  findPendingApprovalBlocksMock,
  createServerClientMock,
  getFeatureFlagsMock,
  handleAutoUpdateJobCompletionMock,
  ensureQaDemandMock,
  reconcileCatalogInstallerMock,
  triggerPackagingWorkflowMock,
  assertCuratedLicenceAcceptedMock,
  getPackageCompatibilityBlockMock,
  getPackageCompatibilityBlocksMock,
  enforceQaGateMock,
  getApprovedCuratedReleaseMock,
} = vi.hoisted(() => ({
  findPackagingWorkflowRunMock: vi.fn(),
  findPendingApprovalBlocksMock: vi.fn(),
  createServerClientMock: vi.fn(),
  getFeatureFlagsMock: vi.fn(),
  handleAutoUpdateJobCompletionMock: vi.fn(),
  ensureQaDemandMock: vi.fn(),
  reconcileCatalogInstallerMock: vi.fn(),
  triggerPackagingWorkflowMock: vi.fn(),
  assertCuratedLicenceAcceptedMock: vi.fn(),
  getPackageCompatibilityBlockMock: vi.fn(),
  getPackageCompatibilityBlocksMock: vi.fn(),
  enforceQaGateMock: vi.fn(),
  getApprovedCuratedReleaseMock: vi.fn(),
}));

vi.mock('@/lib/qa/gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/qa/gate')>()),
  enforceQaGate: enforceQaGateMock,
}));
vi.mock('@/lib/curated-catalog/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/curated-catalog/server')>()),
  getApprovedCuratedRelease: getApprovedCuratedReleaseMock,
}));

vi.mock('@/lib/intune-approval-guard', () => ({ findPendingApprovalBlocks: findPendingApprovalBlocksMock }));
vi.mock('@/lib/db', () => ({ getDatabase: () => ({}) }));
vi.mock('@/lib/supabase', () => ({ createServerClient: createServerClientMock, isSupabaseServerConfigured: () => true }));
vi.mock('@/lib/features', () => ({ getFeatureFlags: getFeatureFlagsMock }));
vi.mock('@/lib/config', () => ({ getAppConfig: () => ({ app: { url: 'https://example.test' } }) }));
vi.mock('@/lib/github-actions', () => ({ triggerPackagingWorkflow: triggerPackagingWorkflowMock, isGitHubActionsConfigured: () => true, findPackagingWorkflowRun: findPackagingWorkflowRunMock, getGitHubActionsConfig: () => ({ owner: 'fixture', workflowsRepo: 'fixture', ref: 'main', workflowFile: 'package.yml', token: 'synthetic' }) }));
vi.mock('@/lib/auto-update/cleanup', () => ({
  handleAutoUpdateJobCompletion: handleAutoUpdateJobCompletionMock,
}));
vi.mock('@/lib/curated-catalog/licence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/curated-catalog/licence')>()),
  assertCuratedLicenceAccepted: assertCuratedLicenceAcceptedMock,
}));
vi.mock('@/lib/qa/demand', () => ({ ensureQaDemand: ensureQaDemandMock }));
// Recovery has its own real-route regression suite. Keep these existing
// waiting-job tests focused on their original conditional writes.
vi.mock('@/lib/qa/customer-failure-recovery', () => ({ reopenSupersededQaFailures: vi.fn(async () => 0) }));
vi.mock('@/lib/package-eligibility', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/package-eligibility')>()),
  getPackageCompatibilityBlock: getPackageCompatibilityBlockMock,
  getPackageCompatibilityBlocks: getPackageCompatibilityBlocksMock,
}));
vi.mock('@/lib/catalog-installer-reconciliation', () => ({
  reconcileCatalogInstaller: reconcileCatalogInstallerMock,
}));

const manualMocks = vi.hoisted(() => ({ installer: vi.fn(), trigger: vi.fn() }));
vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: async () => ({ userId: 'user-test', tenantId: 'tenant-test', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] }) }));
vi.mock('@/lib/msp/tenant-resolution', () => ({ resolveTargetTenantId: async () => ({ tenantId: 'tenant-test', errorResponse: null }) }));
vi.mock('@/lib/auto-update/trigger', () => ({
  AutoUpdateTrigger: class { triggerAutoUpdate = manualMocks.trigger; }, getLatestInstallerInfo: manualMocks.installer,
}));
import { POST } from '@/app/api/updates/trigger/route';
import { DISPATCH_RESERVE_MS, LATEST_CHECK_START_MS, PICKUP_CUTOFF_MS, RESUME_DURATION_SECONDS } from '@/lib/qa/resume-preflight';
import { DEFAULT_TOTAL_TIMEOUT_MS } from '@/lib/installer-download';
import { GET, maxDuration } from './route';
import { InstallerPreflightError } from '@/lib/installer-preflight';
import { fetchAvailableVersionsLive, getLiveInstallers, GitHubUnavailableError } from '@/lib/manifest-api';
vi.mock('@/lib/manifest-api', async original => ({
  ...(await original<typeof import('@/lib/manifest-api')>()),
  fetchAvailableVersionsLive: vi.fn(),
  getLiveInstallers: vi.fn(),
}));
import { WorkflowDispatchRateLimitError, WorkflowDispatchUnconfirmedError } from '@/lib/workflow-dispatch-rate-limit';
import { holdCustomerUpstreamJob } from '@/lib/customer-upstream-recovery';
import { CURATED_APPS } from '@/lib/curated-catalog/definitions';
import { CuratedLicenceError } from '@/lib/curated-catalog/licence';
import { CuratedCatalogError, CuratedEvidenceMismatchError } from '@/lib/curated-catalog/core.mjs';
import { QA_PRIORITY_CUSTOMER } from '@/lib/qa/constants';
import { packageCompatibilityKey, PACKAGE_VERSION_UNAVAILABLE_MESSAGE } from '@/lib/package-eligibility';
import { QaGateNotPassedError, QaGateError, QaSecurityGateError, QaCompatibilityGateError } from '@/lib/qa/gate';

// Load the real implementation before any test installs a fake clock or
// queues one-shot mocks. A cold import must not outlive the test that uses it.
const { ensureQaDemand } = await vi.importActual<typeof import('@/lib/qa/demand')>('@/lib/qa/demand');

function chain(result: { data: unknown; error: unknown; count?: number }) {
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'is', 'or', 'not', 'filter', 'order', 'limit', 'range', 'update', 'lte', 'in']) {
    builder[method] = vi.fn(() => builder);
  }
  builder.maybeSingle = vi.fn(async () => result);
  builder.then = (resolve: (value: typeof result) => unknown) => Promise.resolve(result).then(resolve);
  return builder;
}

// Respect PostgREST projection and equality filters instead of returning fields
// the route did not request. A missing candidate behaves like maybeSingle().
function candidateQuery(rows: Record<string, unknown>[]) {
  const builder = chain({ data: null, error: null });
  let columns: string[] = [];
  const filters: Array<[string, unknown]> = [];
  builder.select = vi.fn((projection: string) => {
    columns = projection.split(',').map((column) => column.trim());
    return builder;
  });
  builder.eq = vi.fn((column: string, value: unknown) => {
    filters.push([column, value]);
    return builder;
  });
  builder.ilike = (key: string, value: string) => {
    rows = rows.filter(row => String(row[key]).toUpperCase() === value.toUpperCase()); return builder;
  };
  builder.neq = (key: string, value: string) => { rows = rows.filter(row => row[key] !== value); return builder; };
  builder.gt = (key: string, value: string) => { rows = rows.filter(row => String(row[key]) > value); return builder; };
  builder.lt = (key: string, value: string) => { rows = rows.filter(row => String(row[key]) < value); return builder; };
  builder.in = (key: string, values: unknown[]) => { rows = rows.filter(row => values.includes(row[key])); return builder; };
  builder.maybeSingle = vi.fn(async () => {
    const matches = rows.filter((row) => filters.every(([column, value]) => row[column] === value));
    if (matches.length > 1) return { data: null, error: { code: 'PGRST116' } };
    if (!matches.length) return { data: null, error: null };
    const row = matches[0];
    return {
      data: columns.includes('*') ? structuredClone(row)
        : Object.fromEntries(columns.map((column) => [column, row[column]])),
      error: null,
    };
  });
  return builder;
}

// Model conditional writes against a live row, not a predetermined response.
// Each request's read snapshot is independent of later concurrent writes.
function jobStore(initial: Record<string, unknown>, touchUpdatedAt = false) {
  const row = structuredClone(initial);
  const writes: ReturnType<typeof chain>[] = [];
  function updateQuery() {
    const filters: Array<[string, unknown]> = [];
    let patch: Record<string, unknown> = {};
    const builder = chain({ data: null, error: null });
    builder.update = vi.fn((value) => { patch = value; return builder; });
    builder.eq = vi.fn((column, value) => { filters.push([column, value]); return builder; });
    builder.is = vi.fn((column, value) => { filters.push([column, value]); return builder; });
    builder.in = vi.fn((column, values) => { filters.push([column, { values }]); return builder; });
    builder.maybeSingle = vi.fn(async () => {
      const matches = filters.every(([column, value]) => {
        const [field, key] = column.split('->>');
        const actual = key ? (row[field] as Record<string, unknown> | null)?.[key] : row[field];
        if (value && typeof value === 'object' && 'values' in value) return (value.values as unknown[]).includes(actual);
        return (actual ?? null) === value;
      });
      if (!matches) return { data: null, error: null };
      Object.assign(row, structuredClone(patch));
      if (touchUpdatedAt) row.updated_at = new Date().toISOString();
      return { data: structuredClone(row), error: null };
    });
    builder.then = (resolve: (value: unknown) => unknown) => (builder.maybeSingle as () => Promise<unknown>)().then(resolve);
    writes.push(builder);
    return builder;
  }
  return { row, writes, updateQuery };
}

describe('GET /api/cron/qa-resume', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    handleAutoUpdateJobCompletionMock.mockReset();
    ensureQaDemandMock.mockReset();
    securityHoldsMock.mockReset().mockResolvedValue(new Map());
    findPendingApprovalBlocksMock.mockResolvedValue([]);
    delete process.env.QA_MAINTENANCE_MODE;
    delete process.env.QA_DEFERRED_CUSTOMER_UPLOADS_UNTIL;
    process.env.CRON_SECRET = 'secret';
    getFeatureFlagsMock.mockReturnValue({ localPackager: true });
    assertCuratedLicenceAcceptedMock.mockResolvedValue(null);
    getPackageCompatibilityBlockMock.mockResolvedValue(null);
    getPackageCompatibilityBlocksMock.mockReset().mockResolvedValue(new Set());
    enforceQaGateMock.mockReset();
    enforceQaGateMock.mockResolvedValue(undefined);
    reconcileCatalogInstallerMock.mockImplementation(async (item) => ({
      item,
      trustedInstallers: [],
    }));
  });

  it('allows a full installer check at the loop cutoff with time left for cleanup', () => {
    expect(maxDuration).toBe(RESUME_DURATION_SECONDS);
    expect(PICKUP_CUTOFF_MS).toBe(45_000);
    expect(maxDuration * 1_000).toBeGreaterThanOrEqual(LATEST_CHECK_START_MS + DEFAULT_TOTAL_TIMEOUT_MS + DISPATCH_RESERVE_MS);
  });

  it.each(['failed', 'error', 'publishing', 'registry', 'missing', 'bad hash', 'no family', 'maintenance', 'hold skip', 'command', 'queued', 'running', 'dispatched', 'running publishing'])(
    'handles a stored Unity converter: %s', async mode => {
      const { reconcileCatalogInstaller } = await vi.importActual<typeof import('@/lib/catalog-installer-reconciliation')>(
        '@/lib/catalog-installer-reconciliation');
      vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
      if (mode === 'maintenance') process.env.QA_MAINTENANCE_MODE = 'true';
      const deferred = ['queued', 'running', 'dispatched'].includes(mode);
      const publishing = mode.endsWith('publishing');
      if (deferred || publishing) {
        vi.stubEnv('QA_DEFERRED_CUSTOMER_UPLOADS_UNTIL', new Date(Date.now() + 86400000).toISOString());
      }
      const stub = { architecture: 'x64', type: 'nullsoft', sha256: 'A'.repeat(64),
        url: 'https://example.test/UnityHubSetup-4.0.4-x64-msix-converter.exe' } as const;
      const msix = { architecture: 'x64', type: 'msix', sha256: mode === 'bad hash' ? '' : 'B'.repeat(64),
        url: 'https://example.test/hub.msix', packageFamilyName: mode === 'no family' ? undefined : 'UnityTechnologies.UnityHub_2vrhnee42bhxm' } as const;
      vi.mocked(getLiveInstallers).mockResolvedValue(mode === 'missing' ? [stub] : [stub, msix]);
      reconcileCatalogInstallerMock.mockImplementation(reconcileCatalogInstaller);
      const job = {
        id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', tenant_id: 'tenant', status: 'awaiting_qa',
        qa_candidate_id: 'old', winget_id: 'Unity.UnityHub', display_name: 'Unity Hub', version: '4.0.4',
        architecture: 'x64', installer_url: stub.url, installer_sha256: stub.sha256, installer_type: stub.type,
        install_command: mode === 'command' ? 'customer.exe /quiet' : '"UnityHubSetup-4.0.4-x64-msix-converter.exe" /S',
        uninstall_command: 'REGISTRY_UNINSTALL:Unity Hub', updated_at: '2026-12-01T00:00:00Z',
        package_config: { sourceType: 'winget', psadtConfig: mode === 'registry' ? { uninstallRegistryDetection: true } : {} },
      };
      const store = jobStore(job);
      ensureQaDemandMock.mockResolvedValue({ state: 'waiting', candidateId: 'native', identity: {} });
      let reads = 0;
      createServerClientMock.mockReturnValue({ from: (table: string) => {
        if (table === 'packaging_jobs') return ++reads === 1 ? chain({ data: [job], error: null }) : store.updateQuery();
        if (table === 'qa_security_hold_skips') return chain({ error: null, data: mode === 'hold skip' ? {
          ...job, job_id: job.id, skipped_at: job.updated_at,
        } : null });
        if (table === 'qa_candidates') return candidateQuery([
          { ...job, id: 'old', enqueued_at: job.updated_at, status: mode === 'running publishing' ? 'running'
            : deferred ? mode : mode === 'hold skip' ? 'queued' : ['error', 'publishing'].includes(mode) ? 'error' : 'failed',
            phase: publishing ? 'publishing' : null, github_run_id: '123456789' },
          { id: 'native', status: 'queued' },
        ]);
        return chain({ data: null, error: null });
      } });
      try {
        await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
      } finally {
        vi.mocked(getLiveInstallers).mockReset();
        vi.unstubAllEnvs();
      }
      if (publishing) {
        expect(store.row.status).toBe('awaiting_qa');
        expect(reconcileCatalogInstallerMock).not.toHaveBeenCalled();
        expect(ensureQaDemandMock).not.toHaveBeenCalled();
      } else if (['registry', 'missing', 'bad hash', 'no family', 'command'].includes(mode)) {
        expect(store.row.status).toBe('failed');
        expect(store.row.error_message).toMatch(mode === 'registry' ? /MSIX.*turn off.*uninstall registry.*deploy again/i
          : mode === 'command' ? /remove.*deploy again/i : /MSIX/i);
        expect(ensureQaDemandMock).not.toHaveBeenCalled();
      } else {
        expect(ensureQaDemandMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          installerUrl: msix.url, installerSha256: msix.sha256, installerType: 'msix',
        }));
        expect(store.row).toMatchObject({ qa_candidate_id: 'native', installer_url: msix.url, installer_sha256: msix.sha256 });
        expect(JSON.stringify(store.row.detection_rules)).toContain('Get-AppxProvisionedPackage');
        if (deferred) expect(store.row.status).toBe('awaiting_qa');
        if (mode === 'maintenance') expect(store.row.status).toBe('queued');
        if (mode === 'maintenance') expect(enforceQaGateMock).toHaveBeenCalledWith(expect.objectContaining({
          installerSha256: msix.sha256, qaOverride: true,
        }));
        if (mode === 'hold skip') {
          expect(store.row.status).toBe('awaiting_qa');
          expect(enforceQaGateMock).not.toHaveBeenCalled();
        }
      }
    });

  describe('live installer retest', () => {
    const identity = { winget_id: 'Vendor.App', version: '1', architecture: 'x64', installer_sha256: 'A'.repeat(64) };
    const original = { ...identity, id: 'old', status: 'failed', enqueued_at: '2026-12-01T09:00:00Z', finished_at: '2026-12-01T10:00:00Z',
      package_profile_sha256: 'B'.repeat(64), failure_summary: 'Installation failed' };
    const live = { ...identity, id: 'new', status: 'running', enqueued_at: '2026-12-01T11:00:00Z',
      installer_sha256: identity.installer_sha256.toLowerCase(), package_profile_sha256: 'C'.repeat(64) };

    function setup(auto = true) {
      const store = jobStore({ ...identity, id: 'job', status: 'awaiting_qa', qa_candidate_id: original.id,
        tenant_id: 'tenant', installer_url: 'https://example.test/installer.exe', installer_type: 'exe',
        package_config: { sourceType: 'custom', psadtConfig: {}, detectionRules: [] },
        execution_profile_sha256: original.package_profile_sha256, is_auto_update: auto, qa_resume_due_at: null });
      const result = { outcome: 'Failed' };
      const receipt = chain({ data: result, error: null });
      async function tick(linked = original, retests = [live], fault = '') {
        let reads = 0;
        let lookups = 0;
        createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
          if (table === 'packaging_jobs') {
            if (!reads++) return chain({ data: [structuredClone(store.row)], error: null });
            const write = store.updateQuery();
            if (fault === 'write' && reads === 2) write.maybeSingle = vi.fn(async () => ({ error: { message: 'write failed' } }));
            return write;
          }
          if (table === 'qa_package_results') return receipt;
          if (table !== 'qa_candidates') throw new Error(`Unexpected table ${table}`);
          if (!lookups++) return candidateQuery([linked]);
          if (fault === 'race') store.row.qa_candidate_id = 'other';
          if (fault.startsWith('owner:')) store.row[fault.slice(6)] = 'changed';
          const query = chain({ data: null, error: null });
          let rows = [...retests];
          query.eq = (key: keyof typeof live, value: string) => { rows = rows.filter(row => row[key] === value); return query; };
          query.neq = (key: keyof typeof live, value: string) => { rows = rows.filter(row => row[key] !== value); return query; };
          query.in = (key: keyof typeof live, values: string[]) => { rows = rows.filter(row => values.includes(row[key])); return query; };
          query.ilike = (key: keyof typeof live, value: string) => {
            rows = rows.filter(row => row[key].toLowerCase() === value.toLowerCase()); return query;
          };
          query.lt = (key: keyof typeof live, value: string) => { rows = rows.filter(row => row[key] < value); return query; };
          query.gt = (key: keyof typeof live, value: string) => { rows = rows.filter(row => row[key] > value); return query; };
          query.order = (key: keyof typeof live, { ascending }: { ascending: boolean }) => {
            rows.sort((a, b) => a[key].localeCompare(b[key]) * (ascending ? 1 : -1)); return query;
          };
          query.limit = (count: number) => { rows = rows.slice(0, count); return query; };
          query.maybeSingle = async () => fault === 'lookup' || rows.length > 1
            ? { data: null, error: { message: 'lookup failed' } } : { data: rows[0] ?? null, error: null };
          return query;
        }) });
        const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
        return { ...await response.json(), lookups };
      }
      return { row: store.row, writes: store.writes, tick, receipt, result };
    }

    it.each(['queued', 'dispatched', 'running'])('replaces a stale slow download message for a %s test', async status => {
      const { row, writes, tick } = setup();
      row.status_message = SLOW_INSTALLER_MESSAGE;
      expect(await tick({ ...original, status })).toMatchObject({ waiting: 1, failed: 0, resumed: 0 });
      expect(row.status_message).toBe('Waiting for installation validation before deployment');
      expect(writes[0].update).toHaveBeenCalledWith({ status_message: row.status_message });
    });

    it('only reschedules a running test with another message', async () => {
      const { row, writes, tick } = setup();
      row.status_message = 'Checking installer';
      await tick({ ...original, status: 'running' });
      expect(writes).toHaveLength(1);
      expect(writes[0].update).toHaveBeenCalledWith({ qa_resume_due_at: expect.any(String) });
    });

    it('still counts and reschedules the wait when the message write fails', async () => {
      const { row, writes, tick } = setup();
      row.status_message = SLOW_INSTALLER_MESSAGE;
      expect(await tick({ ...original, status: 'running' }, [], 'write')).toMatchObject({ waiting: 1, failed: 0, resumed: 0 });
      expect(writes[0].update).toHaveBeenCalledWith({ status_message: 'Waiting for installation validation before deployment' });
      expect(row.status_message).toBe(SLOW_INSTALLER_MESSAGE);
      expect(row.qa_resume_due_at).toEqual(expect.any(String));
    });

    it.each([[true, 'queued', 'failed'], [false, 'dispatched', 'failed'], [true, 'running', 'error']] as const)(
      'relinks auto=%s to the newest %s retest after %s', async (auto, status, previous) => {
        const { row, tick } = setup(auto);
        expect(await tick({ ...original, status: previous }, [
          { ...live, id: 'earlier', enqueued_at: '2026-12-01T10:30:00Z' }, { ...live, status },
        ])).toMatchObject({ waiting: 1, failed: 0, resumed: 0 });
        expect(row).toMatchObject({ status: 'awaiting_qa', qa_candidate_id: live.id, qa_resume_due_at: expect.any(String),
          status_message: 'Waiting for installation validation before deployment',
          execution_profile_sha256: original.package_profile_sha256 });
        expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
      });

    it.each([[], [{ installer_sha256: 'D'.repeat(64) }], [{ version: '2' }], [{ architecture: 'arm64' }],
      [{ winget_id: 'Other.App' }], [{ enqueued_at: original.finished_at }], [{ enqueued_at: '2026-12-01T09:00:00Z' }],
      [{ status: 'passed' }], [{ id: original.id }]].map(overrides => ({ overrides })))(
      'fails without a matching live retest: %j', async ({ overrides }) => {
        const { row, tick } = setup();
        expect(await tick(original, overrides.map(fields => ({ ...live, ...fields })))).toMatchObject({ failed: 1, waiting: 0 });
        expect(row).toMatchObject({ status: 'qa_failed', error_code: 'QA_FAILED_EXECUTION_PROFILE' });
        expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledTimes(1);
      });

    it.each(['lookup', 'write', 'race'])('keeps waiting after a %s problem', async fault => {
      const { row, tick } = setup();
      expect(await tick(original, [live], fault)).toMatchObject({ waiting: 1, failed: 0 });
      expect(row).toMatchObject({ status: 'awaiting_qa', qa_candidate_id: fault === 'race' ? 'other' : original.id });
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    });

    it.each(['callback_run_id', 'cancelled_at', 'archived_at', 'github_run_id', 'intune_app_id'])(
      'leaves a concurrent %s change alone', async field => {
        const { row, tick } = setup();
        expect(await tick(original, [live], `owner:${field}`)).toMatchObject({ waiting: 1, failed: 0 });
        expect(row).toMatchObject({ status: 'awaiting_qa', qa_candidate_id: original.id, [field]: 'changed' });
        expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
      });

    it('does not fail a job relinked while the retest lookup was in flight', async () => {
      const { row, tick } = setup();
      expect(await tick(original, [], 'race')).toMatchObject({ failed: 0 });
      expect(row).toMatchObject({ status: 'awaiting_qa', qa_candidate_id: 'other' });
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    });

    it.each(['failed', 'error'])('requires a passed retest after %s during the upload window', async status => {
      process.env.QA_DEFERRED_CUSTOMER_UPLOADS_UNTIL = new Date(Date.now() + 60_000).toISOString();
      getFeatureFlagsMock.mockReturnValue({ localPackager: false });
      triggerPackagingWorkflowMock.mockResolvedValue({ runId: 123, runUrl: 'https://example.test/run/123' });
      const { row, tick, result, receipt } = setup(false);
      const prior = { ...original, status };
      // The gate allows deferral when the only app result belongs to another version.
      const qaResults = [{ winget_id: identity.winget_id, tested_version: '2', outcome: 'Failed' }];
      enforceQaGateMock.mockImplementation(async ({ wingetId, version }) => {
        if (qaResults.some(r => r.winget_id === wingetId && r.tested_version === version && r.outcome === 'Failed')) {
          throw new Error('Failed QA');
        }
      });
      expect(await tick(prior)).toMatchObject({ waiting: 1, resumed: 0 });
      expect(row.qa_candidate_id).toBe(live.id);
      expect(await tick({ ...original, ...live }, [prior])).toMatchObject({ waiting: 1, resumed: 0, lookups: 2 });
      expect(row.status).toBe('awaiting_qa');
      expect(enforceQaGateMock).not.toHaveBeenCalled();
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      result.outcome = 'Passed';
      expect(await tick({ ...original, ...live, status: 'passed' })).toMatchObject({ resumed: 1, lookups: 1 });
      expect(receipt.eq).toHaveBeenCalledWith('package_profile_sha256', live.package_profile_sha256);
      expect(row).toMatchObject({ status: 'packaging', qa_completed_at: expect.any(String) });
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
    });

    it.each(['lookup', 'missing hash', 'no failure'])('handles upload window history: %s', async mode => {
      process.env.QA_DEFERRED_CUSTOMER_UPLOADS_UNTIL = new Date(Date.now() + 60_000).toISOString();
      const { row, tick } = setup(false);
      row.qa_candidate_id = live.id;
      const linked = { ...original, ...live };
      if (mode === 'missing hash') linked.installer_sha256 = '';
      const release = mode === 'no failure';
      expect(await tick(linked, [], mode)).toMatchObject({ waiting: release ? 0 : 1, resumed: release ? 1 : 0 });
      expect(row.status).toBe(release ? 'queued' : 'awaiting_qa');
      if (release) expect(row.qa_completed_at).toBeNull();
    });

    it('checks the new profile receipt before releasing a passed retest', async () => {
      const { row, tick, receipt } = setup();
      await tick();
      expect(row.qa_candidate_id).toBe(live.id);
      expect(await tick({ ...original, ...live, status: 'passed' })).toMatchObject({ waiting: 1, failed: 0, lookups: 1 });
      expect(receipt.eq).toHaveBeenCalledWith('package_profile_sha256', live.package_profile_sha256);
      expect(enforceQaGateMock).not.toHaveBeenCalled();
    });

    it('fails when the retest itself fails without a newer retest', async () => {
      const { row, tick } = setup();
      await tick();
      expect(row.qa_candidate_id).toBe(live.id);
      expect(await tick({ ...original, ...live, status: 'failed', finished_at: '2026-12-01T12:00:00Z' }, [])).toMatchObject({ failed: 1 });
      expect(row.status).toBe('qa_failed');
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledTimes(1);
    });

    it('preserves security refusal without looking up a retest', async () => {
      const { row, tick } = setup();
      expect(await tick({ ...original, status: 'error', failure_summary: 'VirusTotal refused execution for this installer hash.' }))
        .toMatchObject({ failed: 1, lookups: 1 });
      expect(row.error_code).toBe('QA_SECURITY_FLAGGED_CURRENT_VERSION');
    });

    it('requires a usable completion time', async () => {
      expect(await setup().tick({ ...original, finished_at: 'invalid' })).toMatchObject({ failed: 1, lookups: 1 });
    });
  });

  describe('linked candidate priority', () => {
    async function resume(status: string, priority: number, autoUpdates: boolean[], failFirst = false) {
      const candidate = { id: 'shared', status, priority };
      const jobs = autoUpdates.map((is_auto_update, index) => ({
        id: String(index), winget_id: 'Vendor.App', version: '1.0', status: 'awaiting_qa',
        qa_candidate_id: candidate.id, architecture: 'x64', qa_resume_due_at: null, is_auto_update,
        package_config: { sourceType: 'winget', installerSha256: 'B'.repeat(64), architecture: 'x64' },
      }));
      const store = jobStore(jobs[0]);
      const writes: ReturnType<typeof chain>[] = [];
      let readJobs = false;
      let candidateCalls = 0;
      createServerClientMock.mockReturnValue({ from: (table: string) => {
        if (table === 'packaging_jobs') {
          if (readJobs) return store.updateQuery();
          readJobs = true;
          return chain({ data: jobs, error: null });
        }
        if (table !== 'qa_candidates') throw new Error('Unexpected table');
        candidateCalls++;
        const query = candidateQuery([candidate]);
        query.update = vi.fn(({ priority: target }) => {
          writes.push(query);
          query.lt = vi.fn(() => query);
          query.then = (resolve: (result: unknown) => unknown) => {
            if (failFirst && writes.length === 1) return resolve({ error: { message: 'write failed' } });
            candidate.priority = target;
            return resolve({ error: null });
          };
          return query;
        });
        return query;
      } });
      const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
      expect(await response.json()).toMatchObject({ waiting: jobs.length, resumed: 0, failed: 0 });
      expect(store.row.status).toBe('awaiting_qa');
      expect(store.row.qa_resume_due_at).toBeTruthy();
      expect(candidateCalls).toBe(jobs.length + writes.length);
      return { candidate, writes };
    }

    it.each([[false, 2100], [true, 2050]] as const)('raises queued priority for auto-update=%s', async (auto, target) => {
      const { candidate, writes } = await resume('queued', 1, [auto]);
      expect(candidate.priority).toBe(target);
      expect(writes).toHaveLength(1);
      expect(writes[0].update).toHaveBeenCalledWith({ priority: target });
      expect(writes[0].eq).toHaveBeenCalledWith('id', candidate.id);
      expect(writes[0].eq).toHaveBeenCalledWith('status', 'queued');
      expect(writes[0].lt).toHaveBeenCalledWith('priority', target);
    });

    it.each([['queued', 2100], ['queued', 2200], ['running', 0], ['passed', 0]] as const)(
      'skips writes for %s at %i', async (status, priority) => {
        expect((await resume(status, priority, [false])).writes).toHaveLength(0);
      });

    it.each([true, false])('keeps the highest shared priority with auto-update first=%s', async first => {
      const { candidate, writes } = await resume('queued', 0, [first, !first]);
      expect(candidate.priority).toBe(2100);
      expect(writes).toHaveLength(first ? 2 : 1);
    });

    it('leaves a failed promotion waiting and continues to the next job', async () => {
      const { candidate, writes } = await resume('queued', 0, [false, true], true);
      expect(writes).toHaveLength(2);
      expect(candidate.priority).toBe(2050);
      expect(getPackageCompatibilityBlockMock).toHaveBeenCalledTimes(1);
    });
  });

  it('defers failed demand rebuilding and continues the remaining batch', async () => {
    const job = {
      id: 'demand-job', winget_id: 'Vendor.App', version: '1.0', status: 'awaiting_qa',
      qa_candidate_id: null, architecture: 'x64', qa_resume_due_at: null,
      package_config: { sourceType: 'winget', installerSha256: 'B'.repeat(64), architecture: 'x64' },
      is_auto_update: true,
    };
    const later = { ...job, id: 'later-job', qa_candidate_id: 'later-candidate' };
    const store = jobStore(job);
    let reads = 0;
    createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
      if (table === 'packaging_jobs') return ++reads === 1
        ? chain({ data: [structuredClone(job), later], error: null }) : store.updateQuery();
      if (table === 'qa_candidates') return candidateQuery([{ id: 'later-candidate', status: 'queued' }]);
      throw new Error('Unexpected table');
    }) });
    ensureQaDemandMock.mockRejectedValueOnce(new GitHubUnavailableError(429));
    const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ resumed: 0, failed: 0, waiting: 2 });
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ wingetId: later.winget_id }));
    expect(store.row.status).toBe('awaiting_qa');
    expect(Date.parse(String(store.row.qa_resume_due_at))).toBeGreaterThan(Date.now());
    expect(store.row.qa_candidate_id).toBeNull();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    expect(findPendingApprovalBlocksMock).not.toHaveBeenCalled();
    expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    expect(JSON.stringify(body)).not.toContain('private upstream');
  });

  it.each(['scope change', 'uninstall', 'removed', 'metadata mismatch', 'unrecognized preflight', 'retryable', 'unknown', 'concurrent cancel', 'concurrent config', 'concurrent version', 'concurrent candidate', 'write error'])('isolates manifest reconciliation failure from the remaining batch: %s', async kind => {
    const job = {
      id: 'recovered-job', winget_id: 'Vendor.App', version: '1.0', status: 'awaiting_qa',
      updated_at: '2026-10-18T00:00:00Z', qa_candidate_id: null, architecture: 'x64',
      installer_url: 'https://example.test/old.exe', installer_sha256: 'B'.repeat(64),
      cancelled_at: null, archived_at: null, github_run_id: null, intune_app_id: null,
      package_config: { sourceType: 'winget', installerSha256: 'B'.repeat(64), architecture: 'x64',
        ...(kind === 'scope change' && { updateMode: 'sameApp', installScope: 'user' }) },
      is_auto_update: true,
    };
    const store = jobStore(job);
    const later = { ...job, id: 'later-job', qa_candidate_id: 'later-candidate' };
    let reads = 0;
    createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
      if (table === 'packaging_jobs') {
        if (++reads === 1) return chain({ data: [structuredClone(job), later], error: null });
        if (kind === 'write error' && reads === 2) return chain({ data: null, error: { message: 'synthetic private database error' } });
        return store.updateQuery();
      }
      if (table === 'qa_candidates') return candidateQuery([{ id: 'later-candidate', status: 'queued' }]);
      throw new Error('Unexpected table');
    }) });
    reconcileCatalogInstallerMock.mockImplementation(async () => {
      if (kind === 'scope change') return { item: { ...job.package_config, installScope: 'machine' } };
      if (kind === 'concurrent cancel') store.row.cancelled_at = '2026-10-18T00:01:00Z';
      if (kind === 'concurrent config') store.row.updated_at = '2026-10-18T00:01:00Z';
      if (kind === 'concurrent version') store.row.version = '2.0';
      if (kind === 'concurrent candidate') store.row.qa_candidate_id = 'new-candidate';
      if (kind === 'uninstall') throw new UninstallDetectionError('Invalid registered version.');
      if (kind === 'unknown') throw new Error('https://private.invalid/secret tenant-private');
      throw new InstallerPreflightError(kind === 'metadata mismatch' ? 'MANIFEST_CHANGED' : kind === 'unrecognized preflight' ? 'NEW_UNKNOWN_CODE' : kind === 'retryable' ? 'UPSTREAM_UNAVAILABLE' : 'MANIFEST_UNAVAILABLE', 'https://private.invalid/secret tenant-private', kind === 'retryable');
    });
    const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ resumed: 0, failed: kind === 'scope change' || kind === 'removed' || kind === 'uninstall' ? 1 : 0 });
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ wingetId: later.winget_id }));
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    expect(findPendingApprovalBlocksMock).not.toHaveBeenCalled();
    expect(JSON.stringify(store.row)).not.toContain('private.invalid');
    expect(JSON.stringify(body)).not.toContain('tenant-private');
    if (kind === 'scope change') {
      expect(store.row).toMatchObject({ status: 'failed', error_code: 'SAME_APP_RUN_AS_ACCOUNT_CHANGE',
        error_category: 'validation', error_message: expect.stringContaining('deploy it as a new app') });
    } else if (kind === 'uninstall') {
      expect(store.row).toMatchObject({ status: 'failed', error_code: 'UNINSTALL_DETECTION_INVALID',
        status_message: 'Invalid registered version.', error_message: 'Invalid registered version.' });
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledWith(store.row.id, 'failed', 'Invalid registered version.');
    } else if (kind === 'removed') {
      expect(store.row.status).toBe('failed');
      expect(store.row.error_code).toBe('MANIFEST_UNAVAILABLE');
      expect(store.row.error_category).toBe('validation');
      expect(store.row.qa_completed_at).toBeUndefined();
      expect(store.row.error_message).toBe('The selected package could not be validated. Review your selection before trying again.');
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledOnce();
    } else {
      expect(store.row.status).toBe('awaiting_qa');
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
      if (['retryable', 'unknown', 'metadata mismatch', 'unrecognized preflight', 'write error'].includes(kind)) {
        expect(store.writes.some(write => vi.mocked(write.update).mock.calls.some(([patch]) => 'qa_resume_due_at' in patch))).toBe(true);
      }
    }
  });

  describe('two-lane resume budgets (issue 2239 review r2)', () => {
    const PROFILE_BAD = 'A'.repeat(64);
    const PROFILE_GOOD = 'B'.repeat(64);
    const passedJob = (id: string, tenant: string, wingetId: string, profile = PROFILE_GOOD) => ({
      id, status: 'awaiting_qa', tenant_id: tenant, qa_candidate_id: `candidate-${id}`, winget_id: wingetId,
      version: '1.0', architecture: 'x64', installer_sha256: 'C'.repeat(64), installer_url: 'https://example.test/setup.exe',
      installer_type: 'exe', is_auto_update: false, qa_resume_due_at: null, execution_profile_sha256: profile,
      package_config: { sourceType: 'winget', installerSha256: 'C'.repeat(64), architecture: 'x64' },
    });
    function laneClient(due: Array<ReturnType<typeof passedJob>>, all: Array<ReturnType<typeof passedJob>>, receiptFails: string[] = []) {
      let reads = 0;
      const updates: Array<{ builder: ReturnType<typeof chain>; id?: unknown }> = [];
      const client = { from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') {
          if (++reads === 1) return chain({ data: structuredClone(due), error: null });
          const builder = chain({ data: { id: 'updated' }, error: null });
          const entry: { builder: ReturnType<typeof chain>; id?: unknown } = { builder };
          const eq = builder.eq as ReturnType<typeof vi.fn>;
          eq.mockImplementation((column: string, value: unknown) => { if (column === 'id') entry.id = value; return builder; });
          updates.push(entry);
          return builder;
        }
        if (table === 'qa_candidates') return candidateQuery(all.map(job => ({
          id: job.qa_candidate_id, status: 'passed', package_profile_sha256: job.execution_profile_sha256,
          winget_id: job.winget_id, version: job.version, architecture: job.architecture, installer_sha256: job.installer_sha256 })));
        if (table === 'qa_package_results') {
          const builder = chain({ data: null, error: null });
          let profile: unknown;
          builder.eq = vi.fn((column: string, value: unknown) => { if (column === 'package_profile_sha256') profile = value; return builder; });
          builder.maybeSingle = vi.fn(async () => receiptFails.includes(String(profile))
            ? { data: null, error: { message: 'synthetic receipt read failure' } }
            : { data: { outcome: 'Passed' }, error: null });
          return builder;
        }
        throw new Error(`Unexpected table ${table}`);
      }) };
      return { client, updates };
    }
    const request = () => new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } });
    const probe = (budget: { remaining: number; exhausted?: boolean } | undefined, count: number) => {
      for (let index = 0; index < count; index++) {
        if (!budget || budget.remaining <= 0) {
          if (budget) budget.exhausted = true;
          return [{ reason: 'release_check_failed', message: 'Approval pending' }];
        }
        budget.remaining--;
      }
      return [];
    };
    // Probe shares depend on the cron slot; pin one where each lane reserves half.
    beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(Date.parse('2026-12-01T00:00:00Z'))); });
    afterEach(() => { vi.useRealTimers(); });

    it('keeps one passed job with many retained apps from spending every approval probe', async () => {
      const dueA = passedJob('due-a', 'tenant-a', 'Vendor.A');
      const dueB = passedJob('due-b', 'tenant-b', 'Vendor.B');
      const heavy = passedJob('passed-heavy', 'tenant-heavy', 'Vendor.Heavy');
      decidedLaneMock.mockResolvedValueOnce({ rows: [heavy], deferred: false });
      findPendingApprovalBlocksMock.mockImplementation(async (input: { wingetIds: string[] }, deps: { probeBudget?: { remaining: number } }) =>
        probe(deps.probeBudget, input.wingetIds[0] === 'Vendor.Heavy' ? 20 : 1));
      const { client } = laneClient([dueA, dueB], [dueA, dueB, heavy]);
      createServerClientMock.mockReturnValue(client);
      const body = await (await GET(request())).json();
      const probed = findPendingApprovalBlocksMock.mock.calls.map(call => (call[0] as { wingetIds: string[] }).wingetIds[0]);
      expect(probed).toEqual(['Vendor.A', 'Vendor.Heavy', 'Vendor.B']);
      // The heavy job is deferred (not held) once it spends the share the due lane left to it.
      expect(body).toMatchObject({ scanned: 3, resumed: 2, held: 0, deferred: 1 });
    });

    it('keeps scanning jobs that need no probe after the probe budget is exhausted', async () => {
      const heavy = passedJob('passed-heavy', 'tenant-heavy', 'Vendor.Heavy');
      const needsProbe = passedJob('passed-other', 'tenant-other', 'Vendor.Other');
      const cached = passedJob('passed-cached', 'tenant-heavy', 'Vendor.Heavy');
      findPendingApprovalBlocksMock.mockImplementation(async (_input: unknown, deps: { probeBudget?: { remaining: number; exhausted?: boolean } }) => {
        // The first job spends every probe; a later job that needs one is refused and flagged.
        if (deps.probeBudget!.remaining <= 0) {
          deps.probeBudget!.exhausted = true;
          return [{ reason: 'release_check_failed', message: 'Approval pending' }];
        }
        deps.probeBudget!.remaining = 0;
        return [];
      });
      const { client } = laneClient([heavy, needsProbe, cached], [heavy, needsProbe, cached]);
      createServerClientMock.mockReturnValue(client);
      const body = await (await GET(request())).json();
      expect(findPendingApprovalBlocksMock).toHaveBeenCalledTimes(2);
      expect(body).toMatchObject({ scanned: 3, resumed: 2, held: 0, deferred: 1, budgetExhausted: true });
    });

    it('treats a failed receipt read as waiting for that job and still progresses a later job', async () => {
      const bad = passedJob('passed-bad-receipt', 'tenant-a', 'Vendor.A', PROFILE_BAD);
      const good = passedJob('passed-good-receipt', 'tenant-b', 'Vendor.B', PROFILE_GOOD);
      const { client, updates } = laneClient([bad, good], [bad, good], [PROFILE_BAD]);
      createServerClientMock.mockReturnValue(client);
      const response = await GET(request());
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ scanned: 2, resumed: 1, waiting: 1 });
      const rescheduled = updates.filter(entry => vi.mocked(entry.builder.update).mock.calls.some(([patch]) => 'qa_resume_due_at' in patch && !('status' in patch)));
      expect(rescheduled.map(entry => entry.id)).toContain('passed-bad-receipt');
    });
  });

  describe('two-lane resume budgets (issue 2239 review r3)', () => {
    const PROFILE = 'B'.repeat(64);
    const passedJob = (id: string, tenant: string, wingetId: string) => ({
      id, status: 'awaiting_qa', tenant_id: tenant, qa_candidate_id: `candidate-${id}`, winget_id: wingetId,
      version: '1.0', architecture: 'x64', installer_sha256: 'C'.repeat(64), installer_url: 'https://example.test/setup.exe',
      installer_type: 'exe', is_auto_update: false, qa_resume_due_at: null, execution_profile_sha256: PROFILE,
      package_config: { sourceType: 'winget', installerSha256: 'C'.repeat(64), architecture: 'x64' },
    });
    type Updates = Array<{ builder: ReturnType<typeof chain>; id?: unknown }>;
    // Every candidate is passed; `failWrite` makes matching conditional updates fail like a database error.
    function client(due: Array<ReturnType<typeof passedJob>>, all: Array<ReturnType<typeof passedJob>>,
      failWrite?: (id: unknown, patch: Record<string, unknown>) => boolean) {
      let reads = 0;
      const updates: Updates = [];
      const from = vi.fn((table: string) => {
        if (table === 'packaging_jobs') {
          if (++reads === 1) return chain({ data: structuredClone(due), error: null });
          const builder = chain({ data: { id: 'updated' }, error: null });
          const entry: Updates[number] = { builder };
          const eq = builder.eq as ReturnType<typeof vi.fn>;
          eq.mockImplementation((column: string, value: unknown) => { if (column === 'id') entry.id = value; return builder; });
          const update = builder.update as ReturnType<typeof vi.fn>;
          update.mockImplementation((patch: Record<string, unknown>) => {
            entry.builder.then = (resolve: (value: unknown) => unknown) => Promise.resolve({ data: null,
              error: failWrite?.(entry.id, patch) ? { message: 'synthetic write failure' } : null }).then(resolve);
            entry.builder.maybeSingle = vi.fn(async () => failWrite?.(entry.id, patch)
              ? { data: null, error: { message: 'synthetic write failure' } } : { data: { id: 'updated' }, error: null });
            (entry as { patch?: unknown }).patch = patch;
            return builder;
          });
          updates.push(entry);
          return builder;
        }
        if (table === 'qa_candidates') return candidateQuery(all.map(job => ({
          id: job.qa_candidate_id, status: 'passed', package_profile_sha256: job.execution_profile_sha256,
          winget_id: job.winget_id, version: job.version, architecture: job.architecture, installer_sha256: job.installer_sha256 })));
        if (table === 'qa_package_results') {
          const builder = chain({ data: { outcome: 'Passed' }, error: null });
          return builder;
        }
        throw new Error(`Unexpected table ${table}`);
      });
      return { client: { from }, updates };
    }
    const request = () => new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } });
    // Mirrors the real guard: a needed probe against an empty budget is refused and flagged.
    const guard = (needs: Record<string, number>) => async (input: { wingetIds: string[] },
      deps: { probeBudget?: { remaining: number; exhausted?: boolean } }) => {
      for (let index = 0; index < (needs[input.wingetIds[0]] ?? 0); index++) {
        const budget = deps.probeBudget;
        if (!budget || budget.remaining <= 0) {
          if (budget) budget.exhausted = true;
          return [{ wingetId: input.wingetIds[0], code: 'INTUNE_APPROVAL_PENDING', reason: 'release_check_failed', message: 'Approval pending' }];
        }
        budget.remaining--;
      }
      return [];
    };
    const resumedIds = (updates: Updates) => updates
      .filter(entry => (entry as { patch?: { status?: string } }).patch?.status === 'queued').map(entry => entry.id);
    const BASE = Date.parse('2026-12-01T00:00:00Z');
    beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
    afterEach(() => { vi.useRealTimers(); });

    it('defers failure recovery after a long installer check', async () => {
      const job = passedJob('slow', 'tenant', 'Vendor.Slow');
      getFeatureFlagsMock.mockReturnValue({ localPackager: false });
      createServerClientMock.mockReturnValue(client([job], [job]).client);
      triggerPackagingWorkflowMock.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + DEFAULT_TOTAL_TIMEOUT_MS);
        return { runId: 123 };
      });

      expect(await (await GET(request())).json()).toMatchObject({ resumed: 1, recoveryDeferred: true });
    });

    it('rotates a passed job that exhausts the full probe limit past the next slot so a later passed job advances', async () => {
      const heavy = passedJob('passed-21', 'tenant-heavy', 'Vendor.TwentyOne');
      const light = passedJob('passed-1', 'tenant-light', 'Vendor.One');
      findPendingApprovalBlocksMock.mockImplementation(guard({ 'Vendor.TwentyOne': 21, 'Vendor.One': 1 }));
      decidedLaneMock.mockResolvedValueOnce({ rows: [heavy, light], deferred: false });
      vi.setSystemTime(new Date(BASE));
      const first = client([], [heavy, light]);
      createServerClientMock.mockReturnValue(first.client);
      await GET(request());
      const rotated = first.updates.find(entry => entry.id === 'passed-21');
      const patch = (rotated as { patch?: Record<string, unknown> } | undefined)?.patch;
      expect(patch && Object.keys(patch)).toEqual(['qa_resume_due_at']);
      expect(Date.parse(String(patch?.qa_resume_due_at))).toBeGreaterThan(BASE + 300_000);
      // The rotation only matches the due time it observed, so a newer schedule saved meanwhile wins.
      expect(vi.mocked(rotated!.builder.is)).toHaveBeenCalledWith('qa_resume_due_at', null);
      // Next tick: the heavy job is no longer due, so the one-probe job advances.
      decidedLaneMock.mockResolvedValueOnce({ rows: [light], deferred: false });
      vi.setSystemTime(new Date(BASE + 300_000));
      const second = client([], [heavy, light]);
      createServerClientMock.mockReturnValue(second.client);
      await GET(request());
      expect(resumedIds(second.updates)).toEqual(['passed-1']);
    });

    it('resumes a passed job with 11 absent retained apps within two ticks while a due backlog spends probes', async () => {
      const heavy = passedJob('passed-11', 'tenant-heavy', 'Vendor.Eleven');
      const backlog = Array.from({ length: 12 }, (_, index) => passedJob(`due-${index}`, `tenant-${index}`, `Vendor.Due${index}`));
      findPendingApprovalBlocksMock.mockImplementation(guard({ 'Vendor.Eleven': 11,
        ...Object.fromEntries(backlog.map(job => [job.winget_id, 2])) }));
      let resumedAtTick = -1;
      for (let tick = 0; tick < 4 && resumedAtTick < 0; tick++) {
        vi.setSystemTime(new Date(BASE + tick * 300_000));
        decidedLaneMock.mockResolvedValueOnce({ rows: [structuredClone(heavy)], deferred: false });
        const { client: tickClient, updates } = client(backlog, [...backlog, heavy]);
        createServerClientMock.mockReturnValue(tickClient);
        await GET(request());
        // Budget exhaustion defers the job; it never writes an approval hold for it.
        expect(updates.filter(entry => entry.id === 'passed-11'
          && (entry as { patch?: { status_message?: string } }).patch?.status_message === 'Approval pending')).toEqual([]);
        if (resumedIds(updates).includes('passed-11')) resumedAtTick = tick;
      }
      expect(resumedAtTick).toBeGreaterThanOrEqual(0);
      expect(resumedAtTick).toBeLessThanOrEqual(1);
    });

    it('defers a job that ran out of probes without a hold write or a cached block', async () => {
      const heavy = passedJob('passed-heavy', 'tenant-same', 'Vendor.Heavy');
      const sibling = passedJob('passed-sibling', 'tenant-same', 'Vendor.Heavy');
      findPendingApprovalBlocksMock.mockImplementation(guard({ 'Vendor.Heavy': 25 }));
      decidedLaneMock.mockResolvedValueOnce({ rows: [heavy, sibling], deferred: false });
      vi.setSystemTime(new Date(BASE));
      const { client: tickClient, updates } = client([], [heavy, sibling]);
      createServerClientMock.mockReturnValue(tickClient);
      const body = await (await GET(request())).json();
      expect(body).toMatchObject({ held: 0, resumed: 0, deferred: 2, budgetExhausted: true });
      // The sibling must not inherit a cached block from budget exhaustion: it asks the guard itself.
      expect(findPendingApprovalBlocksMock).toHaveBeenCalledTimes(2);
      // The sibling keeps its due time because it received only the remaining probes.
      expect(updates.map(entry => [entry.id, vi.mocked(entry.builder.update).mock.calls[0][0]])).toEqual([
        ['passed-heavy', { qa_resume_due_at: new Date(BASE + 600_000).toISOString() }],
        ['passed-heavy', { qa_resume_due_at: new Date(BASE + 60_000).toISOString() }],
      ]);
    });

    it('still runs the guard for a passed job that needs no probe after the due lane spent the whole probe limit', async () => {
      const dueHeavy = passedJob('due-heavy', 'tenant-due', 'Vendor.DueHeavy');
      const noProbe = passedJob('passed-no-checkpoints', 'tenant-passed', 'Vendor.NoCheckpoints');
      findPendingApprovalBlocksMock.mockImplementation(guard({ 'Vendor.DueHeavy': 20 }));
      decidedLaneMock.mockResolvedValueOnce({ rows: [noProbe], deferred: false });
      vi.setSystemTime(new Date(BASE));
      const { client: tickClient, updates } = client([dueHeavy], [dueHeavy, noProbe]);
      createServerClientMock.mockReturnValue(tickClient);
      await GET(request());
      const probed = findPendingApprovalBlocksMock.mock.calls.map(call => (call[0] as { wingetIds: string[] }).wingetIds[0]);
      expect(probed).toContain('Vendor.NoCheckpoints');
      expect(resumedIds(updates)).toContain('passed-no-checkpoints');
    });

    it('lets a passed job with no probe need run after another passed job used every probe', async () => {
      const heavy = passedJob('passed-20', 'tenant-heavy', 'Vendor.Twenty');
      const noProbe = passedJob('passed-no-checkpoints', 'tenant-passed', 'Vendor.NoCheckpoints');
      findPendingApprovalBlocksMock.mockImplementation(guard({ 'Vendor.Twenty': 20 }));
      decidedLaneMock.mockResolvedValueOnce({ rows: [heavy, noProbe], deferred: false });
      vi.setSystemTime(new Date(BASE));
      const { client: tickClient, updates } = client([], [heavy, noProbe]);
      createServerClientMock.mockReturnValue(tickClient);
      await GET(request());
      // The idle due lane lends its share, so the 20-probe job fits; the no-probe job still reaches the guard.
      expect(resumedIds(updates)).toEqual(expect.arrayContaining(['passed-20', 'passed-no-checkpoints']));
    });

    it('saves an earlier waiting reschedule and keeps going when a priority hold write fails', async () => {
      const waitingFirst = passedJob('due-waiting', 'tenant-a', 'Vendor.A');
      const blocked = passedJob('passed-blocked', 'tenant-b', 'Vendor.B');
      const later = passedJob('due-later', 'tenant-c', 'Vendor.C');
      vi.mocked(holdCustomerUpstreamJob).mockRejectedValueOnce(new Error('evidence unavailable'));
      findPendingApprovalBlocksMock.mockImplementation(async (input: { wingetIds: string[] }) => input.wingetIds[0] === 'Vendor.B'
        ? [{ wingetId: 'Vendor.B', code: 'INTUNE_APPROVAL_PENDING', reason: 'retained_app_present', message: 'Approval pending' }] : []);
      decidedLaneMock.mockResolvedValueOnce({ rows: [blocked], deferred: false });
      vi.setSystemTime(new Date(BASE));
      const { client: tickClient, updates } = client([waitingFirst, later], [waitingFirst, blocked, later],
        (id, patch) => id === 'passed-blocked' && patch.status_message === 'Approval pending');
      createServerClientMock.mockReturnValue(tickClient);
      await expect(GET(request())).rejects.toThrow('Could not schedule approval verification retry');
      const rescheduled = updates.filter(entry => {
        const patch = (entry as { patch?: Record<string, unknown> }).patch;
        return patch && 'qa_resume_due_at' in patch && !('status' in patch) && !('status_message' in patch);
      });
      expect(rescheduled.map(entry => entry.id)).toContain('due-waiting');
      expect(resumedIds(updates)).toContain('due-later');
    });

    it('still attempts every waiting reschedule when one of them fails', async () => {
      const first = passedJob('due-first', 'tenant-a', 'Vendor.A');
      const second = passedJob('due-second', 'tenant-b', 'Vendor.B');
      vi.mocked(holdCustomerUpstreamJob).mockRejectedValueOnce(new Error('evidence unavailable'))
        .mockRejectedValueOnce(new Error('evidence unavailable'));
      vi.setSystemTime(new Date(BASE));
      const { client: tickClient, updates } = client([first, second], [first, second], id => id === 'due-first');
      createServerClientMock.mockReturnValue(tickClient);
      await expect(GET(request())).rejects.toThrow('Could not schedule waiting QA jobs');
      expect(updates.map(entry => entry.id).sort()).toEqual(['due-first', 'due-second']);
    });

    type Row = Record<string, unknown>;
    function liveJobs(jobs: Row[], candidates: Row[], onWrite?: (patch: Row) => void) {
      const valueOf = (row: Row, column: string) => {
        const [field, key] = column.split('->>');
        return (key ? (row[field] as Row | null)?.[key] : row[field]) ?? null;
      };
      const candidateStatus = (row: Row) => candidates.find(candidate => candidate.id === row.qa_candidate_id)?.status;
      const reads: Array<{ inner: boolean; limit: number; returned: string[] }> = [];
      // A packaging_jobs query that applies its filters, ordering and limit to the rows above.
      let revision = 0;
      const jobsQuery = () => {
        const eqs: Array<[string, unknown]> = [];
        let excludedStatuses: string[] = [];
        let lte: [string, string] | undefined; const inFilters: [string, unknown[]][] = [];
        const orders: Array<[string, boolean]> = []; let limit = Infinity; let inner = false; let patch: Row | undefined;
        let returnIds = false;
        const builder: Record<string, unknown> = {};
        let relink = false;
        let revisions: Map<string, string> | undefined;
        const matching = () => jobs.filter(job => (!revisions || revisions.get(String(job.id)) === job.updated_at) && eqs.every(([column, value]) => valueOf(job, column) === value)
          && !excludedStatuses.includes(String(job.status))
          && (!lte || (job[lte[0]] != null && String(job[lte[0]]) <= lte[1]))
          && (!relink || job.qa_candidate_id === null || candidateStatus(job) === 'superseded')
          && inFilters.every(([key, values]) => values.includes(key === 'qa_candidates.status' ? candidateStatus(job) : job[key])));
        const read = () => {
          const picked = matching().sort((a, b) => {
            for (const [column, ascending] of orders) {
              const left = String(a[column]); const right = String(b[column]);
              if (left !== right) return (left < right ? -1 : 1) * (ascending ? 1 : -1);
            }
            return 0;
          }).slice(0, limit);
          reads.push({ inner, limit, returned: picked.map(job => String(job.id)) });
          return { count: picked.length, data: picked.map(job => structuredClone(inner ? { ...job, qa_candidates: { status: candidateStatus(job) } } : { ...job, standardId: valueOf(job, 'package_config->>updateOnlyCompanionOf'), companion: valueOf(job, 'package_config->>updateOnlyCompanion'), uncertain: valueOf(job, 'error_details->>workflow_dispatch_unconfirmed_at') })), error: null };
        };
        const write = () => {
          const targets = matching();
          const target = targets[0];
          for (const target of targets) if (patch) {
            onWrite?.(patch);
            Object.assign(target, structuredClone(patch));
            target.updated_at = String(++revision);
          }
          return { data: target ? structuredClone(target) : null, targets, error: null };
        };
        builder.select = (projection: string) => {
          inner ||= !patch && projection.includes('qa_candidates!inner');
          returnIds = Boolean(patch && projection === 'id');
          return builder;
        };
        builder.or = (condition: string) => {
          if (condition === 'qa_candidate_id.is.null,qa_candidates.not.is.null') { relink = true; return builder; }
          revisions = new Map(Array.from(condition.matchAll(/and\(id\.eq\.([^,]+),updated_at\.eq\.([^)]+)\)/g), match => [match[1], match[2]]));
          return builder;
        };
        builder.update = (value: Row) => { patch = value; return builder; };
        builder.eq = (column: string, value: unknown) => {
          if (column !== 'qa_candidates.status' || value !== 'superseded') {
            eqs.push([column, column === 'package_config->>updateOnlyCompanion' ? value === 'true' : value]);
          }
          return builder;
        };
        builder.not = (column: string, operator: string, values: string) => {
          if (column !== 'status' || operator !== 'in') throw new Error('Unsupported exclusion');
          excludedStatuses = values.slice(1, -1).split(',');
          return builder;
        };
        builder.is = (column: string, value: unknown) => { eqs.push([column, value]); return builder; };
        builder.lte = (column: string, value: string) => { lte = [column, value]; return builder; };
        builder.in = (column: string, values: unknown[]) => { inFilters.push([column, values]); return builder; };
        builder.order = (column: string, options = { ascending: true }) => { orders.push([column, options.ascending]); return builder; };
        builder.limit = (value: number) => { limit = value; return builder; };
        builder.abortSignal = () => Promise.resolve(read());
        builder.maybeSingle = async () => (patch ? write() : read());
        builder.then = (resolve: (value: unknown) => unknown) => {
          if (!patch) return Promise.resolve(read()).then(resolve);
          const result = write();
          return Promise.resolve(returnIds ? {
            data: result.targets.map(target => ({ id: target.id })), error: result.error,
          } : result).then(resolve);
        };
        return builder;
      };
      return { jobsQuery, reads };
    }

    describe('security hold scheduling', () => {
      const hash = 'c'.repeat(64);
      const at = (minutes: number) => new Date(BASE + minutes * 60_000).toISOString();
      function setup(count = 1, status = 'queued') {
        vi.setSystemTime(BASE);
        const jobs = Array.from({ length: count }, (_, i) => ({
          ...passedJob(String(i), 'tenant', 'Vendor.Held'), qa_resume_due_at: at(-1),
        }));
        const candidates = jobs.map(job => ({
          id: job.qa_candidate_id, status, installer_sha256: hash, failure_summary: 'VirusTotal security hold',
        }));
        const rows: Row[] = [...jobs];
        const { jobsQuery } = liveJobs(rows, candidates);
        createServerClientMock.mockReturnValue({ from: (table: string) => {
          if (table === 'packaging_jobs') return jobsQuery();
          if (table === 'qa_candidates') return candidateQuery(candidates);
          throw new Error(table);
        } });
        const holds = (nextCheckAt?: string, malicious?: number) => new Map([[hash, { nextCheckAt, malicious }]]);
        securityHoldsMock.mockResolvedValue(holds(at(90)));
        return { jobs, candidates, rows, holds };
      }

      it.each([['queued', 90, 90], ['queued', 0.5, 1], ['error', 90, 90]] as const)(
        'rests a held %s job with a recheck in %i minutes until minute %i', async (status, next, due) => {
          const { jobs, holds } = setup(1, status);
          securityHoldsMock.mockResolvedValue(holds(at(next)));
          await GET(request());
          expect(jobs[0].qa_resume_due_at).toBe(at(due));
          if (status === 'queued') expect(jobs[0]).not.toHaveProperty('status_message');
        });

      it.each(['queued', 'error'])('caps a held %s job based on detection count', async status => {
        const { jobs, holds } = setup(1, status);
        for (const [malicious, due] of [[0, 120], [1, 360], [undefined, 120]] as const) {
          jobs[0].qa_resume_due_at = at(-1);
          securityHoldsMock.mockResolvedValue(holds(at(720), malicious));
          await GET(request());
          expect(jobs[0].qa_resume_due_at).toBe(at(due));
        }
      });

      it('keeps the short cycle when a relink changes the installer hash', async () => {
        const { jobs, candidates } = setup(2);
        jobs[0].installer_sha256 = jobs[0].package_config.installerSha256 = PROFILE;
        candidates[0].status = 'superseded';
        reconcileCatalogInstallerMock.mockImplementationOnce(async item => ({ item: { ...item, installerSha256: hash } }));
        ensureQaDemandMock.mockResolvedValueOnce({ state: 'waiting', candidateId: candidates[1].id, identity: {} });
        await GET(request());
        expect(jobs[0]).toMatchObject({ qa_candidate_id: candidates[1].id, installer_sha256: hash, qa_resume_due_at: at(1) });
        expect(jobs[1].qa_resume_due_at).toBe(at(90));
      });

      it.each(['absent', 'missing', 'past', 'invalid', 'read error', 'candidate mismatch', 'config mismatch', 'running', 'dispatched'])(
        'keeps the short cycle for %s', async mode => {
          const { jobs, candidates, holds } = setup(2);
          if (mode === 'absent') securityHoldsMock.mockResolvedValue(new Map());
          if (mode === 'missing') securityHoldsMock.mockResolvedValue(holds());
          if (mode === 'past') securityHoldsMock.mockResolvedValue(holds(at(-2)));
          if (mode === 'invalid') securityHoldsMock.mockResolvedValue(holds('invalid'));
          if (mode === 'read error') securityHoldsMock.mockRejectedValue(new Error('offline'));
          if (mode === 'candidate mismatch') candidates[0].installer_sha256 = PROFILE;
          if (mode === 'config mismatch') jobs[0].package_config.installerSha256 = PROFILE;
          if (mode === 'running' || mode === 'dispatched') candidates[0].status = mode;
          expect(await (await GET(request())).json()).toMatchObject({ waiting: 2 });
          expect(jobs[0].qa_resume_due_at).toBe(at(1));
          if (mode === 'read error') expect(jobs[1].qa_resume_due_at).toBe(at(1));
        });

      it('excludes released holds from the scheduling read', async () => {
        const { jobs } = setup();
        const { loadInstallerSecurityHolds } = await vi.importActual<typeof import('@/lib/qa/installer-security-holds')>('@/lib/qa/installer-security-holds');
        const is = vi.fn().mockResolvedValue({ data: [], error: null });
        securityHoldsMock.mockImplementationOnce((_, hashes) => loadInstallerSecurityHolds({
          from: () => ({ select: () => ({ in: () => ({ is }) }) }),
        } as unknown as Parameters<typeof loadInstallerSecurityHolds>[0], hashes));
        await GET(request());
        expect(is).toHaveBeenCalledWith('released_at', null);
        expect(jobs[0].qa_resume_due_at).toBe(at(1));
      });

      it('does not rest a replacement candidate', async () => {
        const { jobs, holds } = setup();
        securityHoldsMock.mockImplementationOnce(async () => {
          jobs[0].qa_candidate_id = 'replacement';
          return holds(at(90));
        });
        await GET(request());
        expect(jobs[0].qa_resume_due_at).toBe(at(-1));
      });

      it('preserves a concurrent due time change', async () => {
        const { jobs, holds } = setup();
        securityHoldsMock.mockImplementationOnce(async () => {
          jobs[0].qa_resume_due_at = at(3);
          return holds(at(90));
        });
        await GET(request());
        expect(jobs[0].qa_resume_due_at).toBe(at(3));
      });

      it('reaches an unlinked job on the next tick behind a full held batch', async () => {
        const { rows } = setup(25);
        const target = { ...passedJob('target', 'tenant', 'Vendor.New'), qa_candidate_id: null, qa_resume_due_at: at(2) };
        rows.push(target);
        await GET(request());
        vi.setSystemTime(BASE + 300_000);
        ensureQaDemandMock.mockResolvedValueOnce({ state: 'waiting', candidateId: 'new', identity: {} });
        await GET(request());
        expect(target.qa_candidate_id).toBe('new');
        expect(securityHoldsMock).toHaveBeenCalledTimes(1);
      });
    });

    describe('repeated automatic updates', () => {
      function repeats(change: Row = {}, fault = '') {
        const jobs: Row[] = ['a', 'b', 'c'].map(id => ({
          ...passedJob(id, 'tenant', 'Vendor.App'), user_id: 'user', auto_update_policy_id: 'policy',
          is_auto_update: true, created_at: id === 'a' ? '2026-10-01' : '2026-10-02', updated_at: 'revision',
          qa_resume_due_at: '2026-01-01', package_config: { ...passedJob(id, '', '').package_config, autoUpdateHistoryId: id },
        }));
        Object.assign(jobs[2], change);
        const candidates = jobs.map(job => ({ id: job.qa_candidate_id, status: 'passed', package_profile_sha256: PROFILE }));
        const writes: Row[] = [];
        const { jobsQuery } = liveJobs(jobs, candidates, patch => writes.push(patch));
        const history = jobs.map(job => ({ id: job.id, packaging_job_id: job.id, status: 'pending' }));
        const lookup = vi.fn();
        const sizes: number[] = [];
        createServerClientMock.mockReturnValue({ from(table: string) {
          if (table === 'qa_candidates') return candidateQuery(candidates);
          if (table === 'qa_installer_security_holds') return chain({ data: { sha256: 'c'.repeat(64), released_at: '2026-11-21T00:00:00Z' }, error: null });
          if (table === 'qa_package_results') return chain({ data: { outcome: 'Passed' }, error: null });
          if (table === 'auto_update_history') return fault === 'history'
            ? chain({ data: null, error: { message: 'history unavailable' } }) : liveJobs(history, []).jobsQuery();
          if (table !== 'packaging_jobs') throw new Error(table);
          const query = jobsQuery();
          const or = query.or as (filter: string) => unknown;
          query.or = (filter: string) => {
            sizes.push(filter.split('and(').length - 1);
            if (fault === 'race') jobs[0].updated_at = 'race-' + sizes.length;
            return or(filter);
          };
          const update = query.update as (patch: Row) => unknown;
          query.update = (patch: Row) => fault === 'write' && patch.status === 'duplicate_skipped'
            ? chain({ data: null, error: { message: 'write unavailable' } }) : update(patch);
          const select = query.select as (columns: string) => unknown;
          query.select = (columns: string, options?: { count: string }) => {
            if (fault === 'late' && columns.includes('updated_at') && !options?.count) {
              Object.assign(jobs[0], uncertain, { updated_at: 'late' });
            }
            if (columns.includes('auto_update_policy_id') && options?.count === 'exact') {
              lookup();
              if (fault === 'lookup') return chain({ data: null, error: { message: 'unavailable' } });
              if (fault === 'capped') {
                let offset = 0;
                query.gt = (column: string, value: string) => {
                  const ids = jobs.filter(job => String(job[column]) > value).map(job => job.id);
                  return (query.in as (column: string, values: unknown[]) => unknown)('id', ids);
                };
                query.range = (start: number) => { offset = start; return query; };
                const read = query.then as (resolve: (result: { data: Row[] }) => unknown) => unknown;
                query.then = (resolve: (result: unknown) => unknown) => read(result =>
                  resolve({ ...result, data: result.data.slice(offset, offset + 2) }));
              }
            }
            return select(columns);
          };
          return query;
        } });
        return { jobs, history, lookup, candidates, writes, sizes, run: () => GET(request()) };
      }

      function companions(fault = '') {
        const fixture = repeats({}, fault);
        for (const job of fixture.jobs) {
          Object.assign(job.package_config as Row, { updateOnlyCompanion: true, updateOnlyCompanionOf: 'standard' });
        }
        return fixture;
      }

      it.each([true, false])('resumes one automatic companion across concurrent ticks (local %s)', async localPackager => {
        getFeatureFlagsMock.mockReturnValue({ localPackager });
        triggerPackagingWorkflowMock.mockResolvedValue({ runId: 123 });
        const { jobs, history, run } = companions();
        await Promise.all([run(), run()]);
        expect(jobs.map(job => job.status)).toEqual(['duplicate_skipped', 'duplicate_skipped', localPackager ? 'queued' : 'packaging']);
        expect(history.map(row => row.status)).toEqual(['cancelled', 'cancelled', 'pending']);
        expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(localPackager ? 0 : 1);
        expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
      });

      it.each(['queued', 'packaging', 'uploading', 'completed', 'deployed'])('skips companions covered by an older %s sibling', async status => {
        const { jobs, run } = companions();
        Object.assign(jobs[0], { status, completed_at: '2026-10-01', intune_app_id: 'prior' });
        await run();
        expect(jobs.map(job => job.status)).toEqual([status, 'duplicate_skipped', 'duplicate_skipped']);
      });

      it('finds pending activation on the next companion history page', async () => {
        const { jobs, run } = companions('capped');
        Object.assign(jobs[2], { status: 'deployed', directPolicy: { job_id: 'c' } });
        await run();
        expect(jobs.map(job => job.status)).toEqual(['duplicate_skipped', 'duplicate_skipped', 'deployed']);
      });

      it.each(['queued', 'uploading', 'deployed', 'earlier', 'failed'])('respects a %s manual companion during automatic QA resume', async state => {
        const { jobs, run } = companions();
        Object.assign(jobs[0], {
          is_auto_update: false, auto_update_policy_id: null, status: state === 'earlier' ? 'deployed' : state,
          completed_at: state === 'earlier' ? '2026-10-01' : '2026-10-03',
          package_config: { updateOnlyCompanion: true, updateOnlyCompanionOf: 'manual' },
        });
        const saved = structuredClone(jobs[0]);
        await run();
        expect(jobs[0]).toEqual(saved);
        expect(jobs.slice(1).map(job => job.status)).toEqual(
          ['queued', 'uploading'].includes(state) ? ['awaiting_qa', 'awaiting_qa']
            : ['duplicate_skipped', state === 'deployed' ? 'duplicate_skipped' : 'queued'],
        );
      });

      it.each([{ tenant_id: 'other' }, { user_id: 'other' }, { winget_id: 'Other.App' },
        { auto_update_policy_id: 'other' }, { version: '2' }])('isolates automatic companions by %j', async change => {
        const { jobs, run } = companions();
        Object.assign(jobs[2], change);
        await run();
        expect(jobs.map(job => job.status)).toEqual(['duplicate_skipped', 'queued', 'queued']);
      });

      it('elects a single companion across distinct pairs and legacy rows', async () => {
        const { jobs, run } = companions();
        delete (jobs[0].package_config as Row).updateOnlyCompanionOf;
        (jobs[1].package_config as Row).updateOnlyCompanionOf = 'other';
        await run();
        expect(jobs.map(job => job.status)).toEqual(['duplicate_skipped', 'duplicate_skipped', 'queued']);
        expect(jobs.slice(0, 2).map(job => job.error_code)).toEqual(['QA_REDUNDANT_COMPANION', 'QA_REDUNDANT_COMPANION']);
      });

      it.each(['standards first', 'companions first', 'concurrent', 'deployed', 'uploading'])(
        'preserves one matching standard and companion across overlapping pairs (%s)', async mode => {
          const { jobs, run } = repeats();
          const [first, second] = jobs;
          jobs.pop();
          // Interleave inserts. The older standard got its companion last.
          const child = (parent: Row, id: string, created_at: string) => ({
            ...parent, id, created_at, package_config: {
              ...(parent.package_config as Row), autoUpdateHistoryId: undefined,
              updateOnlyCompanion: true, updateOnlyCompanionOf: parent.id,
            },
            qa_resume_due_at: mode === 'companions first' ? '2025-12-01' : '2026-01-02',
          });
          const oldChild = child(first, 'd', '2026-10-04');
          const newChild = child(second, 'e', '2026-10-03');
          jobs.push(oldChild, newChild);
          const covered = mode === 'deployed' || mode === 'uploading';
          if (covered) {
            for (const job of [first, oldChild]) Object.assign(job, {
              status: mode, intune_app_id: 'prior-' + job.id, completed_at: mode === 'deployed' ? '2026-10-05' : null,
            });
          }
          if (mode === 'concurrent') await Promise.all([run(), run()]);
          else await run();
          expect(jobs.map(job => job.status)).toEqual(covered
            ? [mode, 'duplicate_skipped', mode, 'duplicate_skipped']
            : ['duplicate_skipped', 'queued', 'duplicate_skipped', 'queued']);
        },
      );

      it('finds the winning standard outside the current companion page', async () => {
        const { jobs, run } = repeats();
        const [first, second, child] = jobs;
        Object.assign(second, { qa_resume_due_at: '2099-01-01' });
        Object.assign(first, { qa_resume_due_at: '2099-01-01' });
        Object.assign(child.package_config as Row, { updateOnlyCompanion: true, updateOnlyCompanionOf: second.id });
        jobs.push({ ...child, id: 'later', created_at: '2026-10-03',
          package_config: { ...(child.package_config as Row), updateOnlyCompanionOf: first.id } });
        await run();
        expect(jobs.map(job => job.status)).toEqual(['awaiting_qa', 'awaiting_qa', 'queued', 'duplicate_skipped']);
      });

      it('ignores a settled failure and waits for the winning legacy companion outside the due page', async () => {
        const { jobs, run } = companions();
        for (const job of jobs) delete (job.package_config as Row).updateOnlyCompanionOf;
        jobs[0].status = 'qa_failed';
        jobs[2].qa_resume_due_at = '2099-01-01';
        await run();
        expect(jobs.map(job => job.status)).toEqual(['qa_failed', 'duplicate_skipped', 'awaiting_qa']);
        jobs[2].qa_resume_due_at = '2026-01-01';
        await run();
        expect(jobs[2].status).toBe('queued');
      });

      it('defers companion dispatch when a duplicate changes during retirement', async () => {
        const { jobs, run } = companions('race');
        await run();
        expect(jobs.map(job => job.status)).toEqual(['awaiting_qa', 'duplicate_skipped', 'awaiting_qa']);
      });

      it.each(['queued', 'packaging', 'uploading'])('defers a companion during %s and releases it after deployment', async status => {
        const { jobs, history, run } = repeats();
        jobs.splice(1, 1);
        history.splice(1, 1);
        Object.assign(jobs[0], { status, error_code: 'WORKFLOW_RESULT_UNKNOWN' });
        Object.assign(jobs[1].package_config as Row, { updateOnlyCompanion: true, updateOnlyCompanionOf: 'a' });
        expect(await (await run()).json()).toMatchObject({ waiting: 1 });
        expect(jobs[1].status).toBe('awaiting_qa');
        expect(jobs[1].archived_at).toBeFalsy();
        expect(history[1].status).toBe('pending');
        Object.assign(jobs[0], { status: 'deployed', error_code: null });
        vi.setSystemTime(new Date(String(jobs[1].qa_resume_due_at)));
        await run();
        expect(jobs[1].status).toBe('queued');
      });

      it('defers for an active manual retry but retires when another matching result is terminal', async () => {
        const { jobs, run } = repeats();
        const manual = { is_auto_update: false, auto_update_policy_id: null, error_code: 'WORKFLOW_RESULT_UNKNOWN' };
        Object.assign(jobs[0], manual, { status: 'uploading' });
        Object.assign(jobs[1], manual, { status: 'packaging' });
        await run();
        expect(jobs[2].status).toBe('awaiting_qa');
        Object.assign(jobs[1], { status: 'failed', archived_at: 'earlier' });
        vi.setSystemTime(new Date(String(jobs[2].qa_resume_due_at)));
        await run();
        expect(jobs[2].status).toBe('duplicate_skipped');
        expect(jobs[2].status_message).toContain('result was unknown');
      });

      it.each([false, true])('retires waiting copies after an unknown publication, companion %s', async companion => {
        getFeatureFlagsMock.mockReturnValue({ localPackager: false });
        const { jobs, run } = repeats({}, 'capped');
        if (companion) for (const job of jobs) (job.package_config as Row).updateOnlyCompanion = true;
        Object.assign(jobs[0], { status: 'failed', archived_at: 'earlier', error_code: 'WORKFLOW_RESULT_UNKNOWN',
          github_run_id: '123', callback_run_id: '123' });
        await run();
        await run();
        expect(jobs.map(job => job.status)).toEqual(['failed', 'duplicate_skipped', 'duplicate_skipped']);
        for (const job of jobs.slice(1)) {
          expect(job.status_message).toBe('Skipped because the earlier deployment result was unknown. Check Intune before redeploying.');
        }
        expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      });

      it.each([
        ['retained_committed_app', 'duplicate_skipped'], ['not_applicable', 'duplicate_skipped'],
        ['create_refused', 'queued'], ['deleted_uncommitted_app', 'queued'],
      ])('checks prior companion uploads at QA resume after %s', async (intuneResourceState, expected) => {
        const { jobs, run } = repeats();
        jobs.splice(1, 1);
        for (const job of jobs) (job.package_config as Row).updateOnlyCompanion = true;
        Object.assign(jobs[0], { status: 'failed', archived_at: 'earlier', auto_update_policy_id: null,
          is_auto_update: false, callback_run_id: '123', github_run_id: '123', upload_started_at: 'earlier',
          error_details: { intuneResourceState } });
        await run();
        expect(jobs[1].status).toBe(expected);
        if (expected === 'duplicate_skipped') expect(jobs[1].status_message).toContain('result was unknown');
      });

      it.each([
        ['WORKFLOW_START_UNCONFIRMED', {}, 'queued'],
        ['WORKFLOW_INITIAL_CALLBACK_TIMEOUT', { github_run_id: '123' }, 'queued'],
        ['WORKFLOW_PACKAGING_CALLBACK_TIMEOUT', { callback_run_id: '123', progress_percent: 50 }, 'queued'],
        ['WORKFLOW_UPLOAD_CALLBACK_TIMEOUT', {}, 'duplicate_skipped'],
        ['WORKFLOW_START_UNCONFIRMED', { progress_percent: 70 }, 'duplicate_skipped'],
        ['WORKFLOW_INITIAL_CALLBACK_TIMEOUT', { intune_app_id: 'app' }, 'duplicate_skipped'],
        ['WORKFLOW_PACKAGING_CALLBACK_TIMEOUT', { intune_app_url: 'https://intune.microsoft.com/app' }, 'duplicate_skipped'],
        ['WORKFLOW_PACKAGING_CALLBACK_TIMEOUT', { upload_started_at: 'earlier' }, 'duplicate_skipped'],
        ['WORKFLOW_PACKAGING_CALLBACK_TIMEOUT', { error_details: { intuneResourceState: 'activation_unconfirmed' } }, 'duplicate_skipped'],
      ] as const)('checks standard QA resume after %s with %j', async (error_code, evidence, expected) => {
        const { jobs, run } = repeats();
        jobs.splice(1, 1);
        Object.assign(jobs[0], { status: 'failed', archived_at: 'earlier', error_code, ...evidence });
        await run();
        expect(jobs[1].status).toBe(expected);
        if (expected === 'duplicate_skipped') expect(jobs[1].status_message).toContain('result was unknown');
      });

      it('resumes a lost update runner once and keeps its history open', async () => {
        getFeatureFlagsMock.mockReturnValue({ localPackager: false });
        triggerPackagingWorkflowMock.mockResolvedValue({ runId: 123 });
        const { jobs, history, run } = repeats({ infrastructure_retry_count: 1, infrastructure_retry_run_id: '42',
          github_run_id: null, callback_run_id: null, packaging_started_at: null });
        jobs.splice(0, 2);
        history.splice(0, 2);
        history[0].status = 'packaging';
        jobs[0].package_config = { ...(jobs[0].package_config as Row), forceCreate: true };
        await Promise.all([run(), run()]);
        expect(triggerPackagingWorkflowMock.mock.calls[0][0]).toMatchObject({ forceCreate: true });
        expect(triggerPackagingWorkflowMock).toHaveBeenCalledOnce();
        expect(jobs[0]).toMatchObject({ status: 'packaging', github_run_id: '123',
          infrastructure_retry_count: 1, infrastructure_retry_run_id: '42' });
        expect(history[0]).toMatchObject({ packaging_job_id: jobs[0].id, status: 'packaging' });
        expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
      });

      it.each([1, 2])('dispatches only the newest copy across %i simultaneous runs', async runs => {
        getFeatureFlagsMock.mockReturnValue({ localPackager: false });
        triggerPackagingWorkflowMock.mockResolvedValue({ runId: 123 });
        const { jobs, history, lookup, run } = repeats();
        await Promise.all(Array.from({ length: runs }, run));
        expect(jobs.map(job => job.status)).toEqual(['duplicate_skipped', 'duplicate_skipped', 'packaging']);
        expect(triggerPackagingWorkflowMock).toHaveBeenCalledOnce();
        expect(jobs[2].github_run_id).toBe('123');
        expect(history.map(row => row.status)).toEqual(['cancelled', 'cancelled', 'pending']);
        expect(jobs[0].archived_at).toBeTruthy();
        expect(lookup).toHaveBeenCalledTimes(runs);
        expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
      });

      it.each(['packaging', 'uploading', 'completed', 'deployed', 'blocked_upstream'])('respects a sibling outside the page in %s', async status => {
        const { jobs, run } = repeats({ status });
        await run();
        expect(jobs.map(job => job.status)).toEqual(['duplicate_skipped', 'duplicate_skipped', status]);
        expect(jobs[0].status_message).toBe('Skipped because another automatic update covers this version.');
      });

      it('retires a covered update instead of saving a terminal demand failure after release', async () => {
        const { jobs, candidates, writes, run } = repeats({ status: 'packaging' });
        for (const job of jobs) job.install_command = '/S';
        for (const candidate of candidates) Object.assign(candidate, {
          status: 'error', failure_summary: 'VirusTotal security hold', finished_at: '2026-11-20T00:00:00Z',
          winget_id: 'Vendor.App', version: '1.0', architecture: 'x64', installer_sha256: 'C'.repeat(64),
        });
        ensureQaDemandMock.mockImplementation(async (_, input) => ({
          state: 'failed', candidateId: null, identity: buildQaPackageIdentityFromWorkflowInput(input),
        }));
        await run();
        expect(ensureQaDemandMock).toHaveBeenCalled();
        expect(jobs.map(job => job.status)).toEqual(['duplicate_skipped', 'duplicate_skipped', 'packaging']);
        expect(writes.some(patch => patch.status === 'qa_failed')).toBe(false);
        expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
      });

      it('retires both waiting copies before dispatch when the newest is visited first', async () => {
        const { jobs, writes, run } = repeats({ qa_resume_due_at: '2025-01-01' });
        await run();
        expect(writes.map(patch => patch.status)).toEqual(['duplicate_skipped', 'duplicate_skipped', 'queued']);
        expect(jobs[2].status).toBe('queued');
      });

      it('does only ordinary scheduling when validation is still running', async () => {
        const { jobs, candidates, history, writes, lookup, run } = repeats();
        for (const candidate of candidates) candidate.status = 'running';
        await run();
        expect(jobs.every(job => job.status === 'awaiting_qa')).toBe(true);
        expect(lookup).not.toHaveBeenCalled();
        expect(writes.every(patch => Object.keys(patch).join() === 'qa_resume_due_at')).toBe(true);
        expect(history.every(row => row.status === 'pending')).toBe(true);
      });

      it('counts one validation failure and ends older copies outside the page', async () => {
        const { jobs, candidates, history, run } = repeats();
        jobs[0].status = 'blocked_upstream';
        jobs[1].qa_resume_due_at = '2099-01-01';
        candidates[2].status = 'failed';
        await run();
        expect(jobs.map(job => job.status)).toEqual(['duplicate_skipped', 'duplicate_skipped', 'qa_failed']);
        expect(history.map(row => row.status)).toEqual(['cancelled', 'cancelled', 'pending']);
        expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledExactlyOnceWith('c', 'failed', expect.any(String));
      });

      it('skips a failed older copy while the newer one still waits', async () => {
        const { jobs, candidates, run } = repeats();
        candidates[0].status = 'failed';
        candidates[1].status = candidates[2].status = 'running';
        await run();
        expect(jobs.map(job => job.status)).toEqual(['duplicate_skipped', 'awaiting_qa', 'awaiting_qa']);
        expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
      });

      it.each(['write', 'history'])('handles a failed %s while retiring older copies', async fault => {
        const { jobs, run } = repeats({}, fault);
        jobs[0].status = jobs[1].status = 'blocked_upstream';
        await run();
        expect(jobs[2].status).toBe(fault === 'write' ? 'awaiting_qa' : 'queued');
      });

      it.each(['completed', 'deployed'])('allows a deliberate redeploy after an older %s job', async status => {
        const { jobs, run } = repeats({ created_at: '2026-10-03T00:00:00.123456+00:00' });
        Object.assign(jobs[0], { status, completed_at: '2026-10-03T00:00:00.123455+00:00' });
        Object.assign(jobs[1], { status, completed_at: null });
        await run();
        expect(jobs[2].status).toBe('queued');
      });

      it.each(['completed', 'deployed'])('skips when an older job %s after this request', async status => {
        const { jobs, run } = repeats({ created_at: '2026-10-03T00:00:00.123456+00:00' });
        Object.assign(jobs[0], { status, completed_at: '2026-10-03T01:00:00.123457+01:00' });
        await run();
        expect(jobs[2].status).toBe('duplicate_skipped');
      });

      it('reads past the server row cap before deciding whether to dispatch', async () => {
        const { jobs, run } = repeats({}, 'capped');
        jobs[0].status = 'uploading';
        await run();
        expect(jobs.map(job => job.status)).toEqual(['uploading', 'duplicate_skipped', 'duplicate_skipped']);
      });

      it('claims a job after a passed QA relink changes updated_at in this run', async () => {
        const { jobs, run } = repeats({ qa_candidate_id: null });
        ensureQaDemandMock.mockResolvedValueOnce({ state: 'passed', candidateId: 'replacement',
          identity: { executionProfileSha256: PROFILE, presentationProfileSha256: PROFILE } });
        await run();
        expect(jobs[2].updated_at).not.toBe('revision');
        expect(jobs[2]).toMatchObject({ qa_candidate_id: 'replacement', status: 'queued' });
      });

      it('does not deploy over an older job already in progress', async () => {
        const { jobs, run } = repeats();
        jobs[0].status = 'packaging';
        await run();
        expect(jobs.map(job => job.status)).toEqual(['packaging', 'duplicate_skipped', 'duplicate_skipped']);
      });

      it.each([{ user_id: 'other' }, { tenant_id: 'other' }, { version: '2' }, { auto_update_policy_id: 'other' },
        { is_auto_update: false }, { package_config: { updateOnlyCompanion: true, updateOnlyCompanionOf: 'b' } }])('keeps independent jobs %j', async change => {
        const { jobs, run } = repeats(change);
        await run();
        expect(jobs.map(job => job.status)).toEqual(['duplicate_skipped', 'queued', 'queued']);
      });

      it('retires an older job even when a temporary gate hold changes its revision first', async () => {
        const { jobs, run } = repeats();
        enforceQaGateMock.mockImplementation(async ({ jobId }) => {
          if (jobId === 'a') throw new Error('Temporary outage');
        });
        await run();
        expect(jobs[0].status_message).toContain('Skipped');
        expect(jobs[2].status).toBe('queued');
      });

      it('retires at most forty older copies per write', async () => {
        const { jobs, sizes, run } = repeats();
        jobs[0].status = jobs[1].status = 'blocked_upstream';
        for (let n = 0; n < 41; n++) jobs.push({ ...jobs[0], id: 'old-' + n });
        await run();
        expect(sizes).toEqual([40, 3]);
        expect(jobs[2].status).toBe('queued');
      });

      const uncertain = {
        error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED',
        error_details: { workflow_dispatch_unconfirmed_at: '2026-01-01', workflow_dispatch_unconfirmed_identity: PROFILE },
      };
      it.each([false, true])('lets only the uncertain copy reconcile before closing siblings (companion %s)', async companion => {
        getFeatureFlagsMock.mockReturnValue({ localPackager: false });
        const { jobs, run } = companion ? companions() : repeats();
        jobs[2].qa_resume_due_at = '2025-01-01';
        Object.assign(jobs[0], uncertain);
        triggerPackagingWorkflowMock.mockImplementation(async (_inputs, _config, options) => {
          await options?.beforeDispatch(PROFILE);
          return { runId: 123 };
        });
        await run();
        // The companion history read for b already sees a's successful dispatch.
        expect(jobs.map(job => job.status)).toEqual(['packaging', companion ? 'duplicate_skipped' : 'awaiting_qa', 'awaiting_qa']);
        vi.setSystemTime(Date.now() + 120_000);
        await run();
        expect(jobs.map(job => job.status)).toEqual(['packaging', 'duplicate_skipped', 'duplicate_skipped']);
        expect(triggerPackagingWorkflowMock).toHaveBeenCalledOnce();
      });

      it.each(['packaging', 'deployed'])('archives uncertainty with evidence when another copy is %s', async status => {
        const { jobs, history, run } = repeats({ status, completed_at: '2026-11-01' });
        Object.assign(jobs[0], uncertain);
        await run();
        expect(jobs[0]).toMatchObject({ ...uncertain, status: 'duplicate_skipped', archived_at: expect.any(String) });
        expect(history[0].status).toBe('cancelled');
        expect(jobs[2].status).toBe(status);
        expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
      });

      it('keeps an exhausted uncertain dispatch from releasing its siblings on the next tick', async () => {
        const { jobs, run } = repeats();
        getFeatureFlagsMock.mockReturnValue({ localPackager: false });
        Object.assign(jobs[0], uncertain, { error_details: { ...uncertain.error_details, workflow_dispatch_rate_limit_attempts: 5 } });
        triggerPackagingWorkflowMock.mockRejectedValueOnce(new WorkflowDispatchUnconfirmedError(503, Date.now(), PROFILE));
        await run();
        expect(jobs.map(job => job.status)).toEqual(['failed', 'awaiting_qa', 'awaiting_qa']);
        expect(jobs[0].error_code).toBe('WORKFLOW_DISPATCH_UNCONFIRMED');
        jobs[0].archived_at = '2026-11-01';
        vi.setSystemTime(Date.now() + 120_000);
        await run();
        expect(jobs.map(job => job.status)).toEqual(['failed', 'duplicate_skipped', 'duplicate_skipped']);
        expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledOnce();
      });

      it('defers when dispatch evidence appears after the page read', async () => {
        const { jobs, run } = repeats({ qa_resume_due_at: '2025-01-01' }, 'late');
        jobs[0].qa_resume_due_at = jobs[1].qa_resume_due_at = '2099-01-01';
        await run();
        expect(jobs[0]).toMatchObject(uncertain);
        expect(jobs.every(job => job.status === 'awaiting_qa')).toBe(true);
      });

      it.each([{ error_code: 'WORKFLOW_DISPATCH_UNRECONCILED' },
        { error_details: { workflow_dispatch_unconfirmed_at: 'earlier' } }])('never submits a fresh dispatch without the retry identity %j', async evidence => {
        const { jobs, run } = repeats();
        Object.assign(jobs[0], evidence);
        await run();
        expect(jobs.map(job => job.status)).toEqual(['failed', 'awaiting_qa', 'awaiting_qa']);
        vi.setSystemTime(Date.now() + 120_000);
        await run();
        expect(jobs.map(job => job.status)).toEqual(['failed', 'duplicate_skipped', 'duplicate_skipped']);
      });

      it.each([{ github_run_id: '1' },
        { callback_run_id: '1' }, { intune_app_id: 'app' }])('preserves dispatch evidence %j', async evidence => {
        const { jobs, run } = repeats();
        Object.assign(jobs[0], evidence);
        await run();
        expect(jobs[0]).toMatchObject({ ...evidence, status: 'awaiting_qa' });
        expect(jobs[2].status).toBe('duplicate_skipped');
      });

      it.each(['lookup', 'race'])('leaves the observed job and history alone after a lost %s', async fault => {
        const { jobs, history, run } = repeats({}, fault);
        await run();
        expect(jobs[0].status).toBe('awaiting_qa');
        expect(history[0].status).toBe('pending');
        if (fault === 'race') {
          expect(jobs[0].qa_resume_due_at).not.toBe('2026-01-01');
          expect(jobs[2].status).toBe('awaiting_qa');
        }
        if (fault === 'lookup') expect(jobs.every(job => job.status === 'awaiting_qa')).toBe(true);
      });
    });

    it.each([31_000, 46_000])('rotates the oldest queued batch over two ticks after %i ms processing a passed job', async (elapsed) => {
      // Model a cohort already rotated by an earlier tick. Keep the database
      // timestamp spelling, including its offset and submillisecond precision.
      const originalDue = '2026-11-30T23:50:00.123456+00:00';
      const waitingMessage = 'Waiting for installation validation before deployment';
      const due = Array.from({ length: 25 }, (_, index) => {
        const id = `due-${String(index).padStart(2, '0')}`;
        return { ...passedJob(id, 'tenant-due', 'Vendor.Queued'),
          qa_resume_due_at: originalDue, status_message: waitingMessage };
      });
      const passed = ['First', 'Second', 'Third'].map((name, index) => ({
        ...passedJob(`passed-${index}`, `tenant-${index}`, `Vendor.${name}`),
        qa_resume_due_at: new Date(BASE - (3 - index) * 60_000).toISOString(),
      }));
      const candidates = [
        ...due.map(job => ({ id: job.qa_candidate_id, status: 'queued', package_profile_sha256: PROFILE })),
        ...passed.map(job => ({ id: job.qa_candidate_id, status: 'passed', package_profile_sha256: PROFILE })),
      ];
      const approvalElapsed = 31_000;
      const { jobsQuery, reads } = liveJobs([...due, ...passed], candidates, patch => {
        // The guard returns before its abort deadline. A slow hold write can
        // still push the next iteration past the outer 45-second cutoff.
        if (patch.status_message === 'Approval pending') vi.setSystemTime(Date.now() + elapsed - approvalElapsed);
      });
      const { loadDecidedResumeJobs } = await vi.importActual<typeof import('@/lib/qa/resume-lanes')>('@/lib/qa/resume-lanes');
      createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') return jobsQuery();
        if (table === 'qa_candidates') return candidateQuery(candidates);
        if (table === 'qa_package_results') return chain({ data: { outcome: 'Passed' }, error: null });
        throw new Error(`Unexpected table ${table}`);
      }) });
      findPendingApprovalBlocksMock.mockImplementation(async ({ wingetIds }) => {
        vi.setSystemTime(Date.now() + approvalElapsed);
        return [{ wingetId: wingetIds[0], code: 'INTUNE_APPROVAL_PENDING',
          reason: 'release_check_failed', message: 'Approval pending' }];
      });

      using tickLog = vi.spyOn(console, 'info').mockImplementation(() => {});
      for (const [index, tick] of [BASE, BASE + 300_000].entries()) {
        vi.setSystemTime(tick);
        decidedLaneMock.mockImplementationOnce(loadDecidedResumeJobs);
        const response = await (await GET(request())).json();
        // The passed row's hold rewrites its due time before rotation. Every
        // attempted due-lane rotation still matches the originally read time.
        const dueLaneRotations = 22 + index;
        const tickCounts = {
          visited: elapsed === 31_000 ? 4 : 2,
          cutoffSeconds: elapsed === 31_000 ? 30 : 45,
          rotationsAttempted: dueLaneRotations + 1,
          rotationsMatched: dueLaneRotations,
          dueLaneRotationsAttempted: dueLaneRotations,
          dueLaneRotationsMatched: dueLaneRotations,
        };
        expect(response).toMatchObject({ budgetExhausted: true, held: 1, ...tickCounts });
        expect(tickLog).toHaveBeenCalledTimes(index + 1);
        expect(tickLog.mock.calls[index]).toStrictEqual(['[QA Resume] tick', tickCounts]);
      }

      const dueReads = reads.filter(read => !read.inner);
      expect(dueReads[0].returned).toEqual(due.map(job => job.id));
      expect(due[0].qa_resume_due_at).not.toBe(originalDue);
      expect(due[4].qa_resume_due_at).not.toBe(originalDue);
      expect(findPendingApprovalBlocksMock.mock.calls.map(([input]) => input.wingetIds)).toEqual([
        ['Vendor.First'], ['Vendor.Second'],
      ]);
      expect(passed[0].qa_resume_due_at).toBe(new Date(BASE + approvalElapsed + 300_000).toISOString());
      expect(passed[1].qa_resume_due_at).toBe(new Date(BASE + approvalElapsed + 600_000).toISOString());
      expect(dueReads[1].returned.slice(0, 3)).toEqual(['due-22', 'due-23', 'due-24']);
      expect(due.every(job => job.status === 'awaiting_qa' && job.status_message === waitingMessage)).toBe(true);
    });

    it.each(['linked pass', 'unlinked passed demand'])('advances past a slow head with %s on the next tick', async (mode) => {
      const unlinked = mode === 'unlinked passed demand';
      const originalDue = new Date(BASE - 600_000).toISOString();
      const nextDue = new Date(BASE - 300_000).toISOString();
      const head: Row = {
        ...passedJob('slow', 'tenant-slow', 'Vendor.Slow'),
        qa_resume_due_at: originalDue,
        ...(unlinked ? {
          is_auto_update: true, qa_candidate_id: null,
          status_message: 'Installation test passed; preparing deployment',
        } : {}),
      };
      const next: Row = { ...passedJob('next', 'tenant-next', 'Vendor.Next'), qa_resume_due_at: nextDue };
      const candidates = [head, next].filter(job => job.qa_candidate_id).map(job => ({
        id: job.qa_candidate_id, status: 'passed', package_profile_sha256: PROFILE,
      }));
      const { jobsQuery, reads } = liveJobs([head, next], candidates);
      createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') return jobsQuery();
        if (table === 'qa_candidates') return candidateQuery(candidates);
        if (table === 'qa_package_results') return chain({ data: { outcome: 'Passed' }, error: null });
        throw new Error(`Unexpected table ${table}`);
      }) });
      vi.setSystemTime(BASE);
      if (unlinked) {
        reconcileCatalogInstallerMock.mockImplementation(async (item) => {
          vi.setSystemTime(Date.now() + 44_000);
          return { item, trustedInstallers: [] };
        });
        ensureQaDemandMock.mockResolvedValue({
          state: 'passed', candidateId: null,
          identity: { executionProfileSha256: PROFILE, presentationProfileSha256: PROFILE },
        });
      } else {
        enforceQaGateMock.mockImplementation(async ({ wingetId }) => {
          if (wingetId === 'Vendor.Slow') vi.setSystemTime(Date.now() + 46_000);
        });
      }

      expect(await (await GET(request())).json()).toMatchObject({ resumed: 0, deferred: 2, budgetExhausted: true });
      expect(reads[0].returned).toEqual(['slow', 'next']);
      expect(head.status).toBe('awaiting_qa');
      if (unlinked) {
        expect(head.qa_candidate_id).toBeNull();
        expect(head.qa_requested_at).toBe(new Date(BASE + 44_000).toISOString());
      }
      expect(findPendingApprovalBlocksMock).not.toHaveBeenCalled();
      expect(next.qa_resume_due_at).toBe(new Date(BASE + 60_000).toISOString());

      vi.setSystemTime(BASE + 300_000);
      const second = await (await GET(request())).json();
      expect(reads[1].returned).toEqual(['next', 'slow']);
      expect(second).toMatchObject({ resumed: 1, deferred: 1 });
      expect(head.qa_resume_due_at).not.toBe(originalDue);
      expect(next.status).toBe('queued');
      expect(head.status).toBe('awaiting_qa');
      expect(findPendingApprovalBlocksMock.mock.calls.map(([input]) => input.wingetIds)).toEqual([['Vendor.Next']]);

      if (unlinked) {
        // A fast retry can dispatch this same passed demand without a candidate.
        reconcileCatalogInstallerMock.mockImplementation(async item => ({ item, trustedInstallers: [] }));
        vi.setSystemTime(BASE + 600_000);
        expect(await (await GET(request())).json()).toMatchObject({ resumed: 1, deferred: 0 });
        expect(findPendingApprovalBlocksMock).toHaveBeenLastCalledWith(
          { tenantId: 'tenant-slow', wingetIds: ['Vendor.Slow'] }, expect.anything(),
        );
        expect(head.status).toBe('queued');
      }
    });

    it('persists a passed demand link on a slow tick and dispatches through the linked candidate on the next tick', async () => {
      const job = {
        ...passedJob('unlinked-pass', 'tenant-customer', 'Vendor.Customer'),
        qa_candidate_id: null,
        qa_resume_due_at: new Date(BASE - 60_000).toISOString(),
        display_name: 'Vendor Customer',
        publisher: 'Vendor',
        install_command: 'setup.exe /S',
        install_scope: 'machine',
      };
      const identity = buildQaPackageIdentityFromWorkflowInput({
        wingetId: job.winget_id, displayName: job.display_name, publisher: job.publisher,
        version: job.version, architecture: job.architecture, installerSha256: job.installer_sha256,
        installerType: job.installer_type, silentSwitches: '/S', installScope: job.install_scope, uninstallCommand: '',
        psadtConfig: JSON.stringify(QA_DEPLOYMENT_TEST_PSADT_CONFIG), packageDependencies: [],
      });
      const candidate = {
        id: 'exact-pass', status: 'passed', test_level: 'psadt-package',
        winget_id: job.winget_id, version: job.version, architecture: job.architecture,
        installer_sha256: job.installer_sha256, package_profile_sha256: identity.executionProfileSha256,
      };
      const receipt = {
        ...candidate, tested_version: job.version, outcome: 'Passed', virustotal_status: 'clean',
        virustotal_malicious: 0, virustotal_suspicious: 0, virustotal_total_engines: 72,
      };
      const { jobsQuery } = liveJobs([job], [candidate]);
      const readCandidate = vi.fn(() => candidateQuery([candidate]));
      const readReceipt = vi.fn(() => candidateQuery([receipt]));
      createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') return jobsQuery();
        if (table === 'qa_candidates') return readCandidate();
        if (table === 'qa_package_results') return readReceipt();
        if (table === 'package_eligibility_blocks') return chain({ data: [], error: null });
        throw new Error(`Unexpected table ${table}`);
      }) });
      getFeatureFlagsMock.mockReturnValue({ localPackager: false });
      dependencyResolverMock.mockResolvedValueOnce([]);
      ensureQaDemandMock.mockImplementationOnce(ensureQaDemand);
      reconcileCatalogInstallerMock.mockImplementationOnce(async item => {
        vi.setSystemTime(BASE + 44_000);
        return { item, trustedInstallers: [] };
      });
      triggerPackagingWorkflowMock.mockResolvedValueOnce({ success: true, runId: 42 });

      vi.setSystemTime(BASE);
      expect(await (await GET(request())).json()).toMatchObject({ resumed: 0, deferred: 1 });
      expect(job).toMatchObject({ qa_candidate_id: candidate.id, status: 'awaiting_qa' });
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      expect(ensureQaDemandMock).toHaveBeenCalledOnce();
      expect(reconcileCatalogInstallerMock).toHaveBeenCalledOnce();

      vi.clearAllMocks();
      vi.setSystemTime(BASE + 300_000);
      expect(await (await GET(request())).json()).toMatchObject({ resumed: 1, deferred: 0 });
      expect(job).toMatchObject({ status: 'packaging', github_run_id: '42' });
      expect(readCandidate.mock.results[0].value.eq).toHaveBeenCalledWith('id', candidate.id);
      expect(readReceipt.mock.results[0].value.eq).toHaveBeenCalledWith('package_profile_sha256', candidate.package_profile_sha256);
      expect(ensureQaDemandMock).not.toHaveBeenCalled();
      expect(reconcileCatalogInstallerMock).not.toHaveBeenCalled();
      expect(getPackageCompatibilityBlockMock).toHaveBeenCalledOnce();
      expect(enforceQaGateMock).toHaveBeenCalledOnce();
      expect(findPendingApprovalBlocksMock).toHaveBeenCalledOnce();
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledOnce();
    });

    it('resumes both jobs sharing a passed QA candidate', async () => {
      const standard = { ...passedJob('standard', 'tenant', 'Vendor.App'), is_auto_update: true,
        qa_resume_due_at: new Date(BASE - 1000).toISOString() };
      const companion = { ...standard, id: 'companion', package_config: {
        ...standard.package_config, intuneDisplayName: 'Vendor App (Update Only)',
        updateOnlyCompanion: true, updateOnlyCompanionOf: standard.id,
      } };
      const candidates = [{
        id: standard.qa_candidate_id, status: 'passed', package_profile_sha256: standard.execution_profile_sha256,
        winget_id: standard.winget_id, version: standard.version, architecture: standard.architecture,
        installer_sha256: standard.installer_sha256,
      }];
      const { jobsQuery } = liveJobs([standard, companion], candidates);
      createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') return jobsQuery();
        if (table === 'qa_candidates') return candidateQuery(candidates);
        if (table === 'qa_package_results') return chain({ data: { outcome: 'Passed' }, error: null });
        throw new Error(`Unexpected table ${table}`);
      }) });
      vi.setSystemTime(BASE);
      getFeatureFlagsMock.mockReturnValue({ localPackager: false });
      triggerPackagingWorkflowMock.mockResolvedValue({ success: true, runId: 42 });
      expect(await (await GET(request())).json()).toMatchObject({ resumed: 2 });
      expect(triggerPackagingWorkflowMock.mock.calls.map(([input]) => input.jobId).sort()).toEqual(['companion', 'standard']);
    });

    it.each(['priority', 'due', 'due rotation'])('prevents relink probe starvation starting on %s', async mode => {
      const lanes = await vi.importActual<typeof import('@/lib/qa/resume-lanes')>('@/lib/qa/resume-lanes');
      const start = BASE + (mode === 'priority' ? 300_000 : 0);
      const make = (id: string, offset: number) => ({
        ...passedJob(id, id, id), qa_resume_due_at: new Date(BASE + offset).toISOString(),
      });
      // Keep relinks outside the ordinary due batch throughout the run.
      const older = Array.from({ length: 100 }, (_, i) => make('old-' + i, -1000 + i));
      const passed = [make('passed-1', -60), make('passed-2', -50)];
      const candidates = passed.map(job => ({ id: job.qa_candidate_id, status: 'passed' }));
      // Align the ready pair with the priority turn even when the first tick is due.
      const order = mode === 'due' ? ['C', 'D', 'A', 'B'] : ['A', 'B', 'C', 'D'];
      const relinks = order.map((id, i) => ({ ...make(id, -40 + i), qa_candidate_id: null }));
      const { jobsQuery } = liveJobs([...older, ...passed, ...relinks], candidates);
      createServerClientMock.mockReturnValue({ from: jobsQuery });
      ensureQaDemandMock.mockImplementation(async (_, input) => ({
        state: ['A', 'B'].includes(input.wingetId) ? 'passed' : 'waiting', candidateId: null,
        identity: { executionProfileSha256: PROFILE, presentationProfileSha256: PROFILE },
      }));
      const budgets: number[][] = [];
      const check = guard({ A: mode === 'due rotation' ? 10 : 1, B: 1 });
      findPendingApprovalBlocksMock.mockImplementation(async (input, deps) => {
        budgets[budgets.length - 1].push(deps.probeBudget.remaining);
        return check(input, deps);
      });
      vi.mocked(holdCustomerUpstreamJob).mockImplementation(async (_, job) => job.qa_candidate_id !== null);
      try {
        for (let tick = 0; tick < (mode === 'due rotation' ? 1 : 4); tick++) {
          vi.setSystemTime(start + tick * 300_000);
          budgets.push([]);
          decidedLaneMock.mockImplementationOnce(lanes.loadDecidedResumeJobs as never);
          relinkLaneMock.mockImplementationOnce(lanes.loadRelinkResumeJobs as never);
          expect(await (await GET(request())).json()).toMatchObject({ scanned: 25, decidedSelected: 2, relinkSelected: 2 });
        }
      } finally {
        vi.mocked(holdCustomerUpstreamJob).mockResolvedValue(false);
      }
      if (mode === 'due rotation') {
        expect(budgets).toEqual([[20, 0]]);
        expect(relinks[1]).toMatchObject({ status: 'awaiting_qa', qa_resume_due_at: new Date(start + 60_000).toISOString() });
        return;
      }
      expect(relinks.filter(job => job.status === 'queued').map(job => job.id)).toEqual(['A', 'B']);
      expect(budgets.filter(tick => tick.length)).toEqual([[0, 0], [20, 9]]);
    });

    it.each(['backlog', 'cutoff', 'error', 'timeout'])('handles the relink lane under %s', async mode => {
      vi.setSystemTime(BASE);
      const make = (id: string, offset: number): Row => ({
        ...passedJob(id, id, id), qa_resume_due_at: new Date(BASE + offset).toISOString(),
      });
      const older = Array.from({ length: 30 }, (_, i) => make('old-' + i, -1000 + i));
      const first: Row = { ...make('first', -30), qa_candidate_id: null };
      const stale = make('stale', -20);
      const third = { ...make('third', -10), qa_candidate_id: null };
      const passed = make('ready', -40);
      const candidates = [{ id: stale.qa_candidate_id, status: 'superseded' }, { id: passed.qa_candidate_id, status: 'passed' }];
      const { jobsQuery } = liveJobs([...older, third, stale, first, passed], candidates);
      const lanes = await vi.importActual<typeof import('@/lib/qa/resume-lanes')>('@/lib/qa/resume-lanes');
      createServerClientMock.mockReturnValue({ from: jobsQuery });
      const tick = async (limit: number) => {
        const seen: string[] = [];
        decidedLaneMock.mockImplementationOnce(lanes.loadDecidedResumeJobs as never);
        relinkLaneMock.mockImplementationOnce((async (db: never, before: string) => {
          if (mode !== 'error' && mode !== 'timeout') return lanes.loadRelinkResumeJobs(db, before);
          const query = jobsQuery();
          query.abortSignal = (signal: AbortSignal) => mode === 'error'
            ? Promise.resolve({ error: { message: 'read failed' } })
            : new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
          return lanes.loadRelinkResumeJobs({ from: () => query } as never, before, 10);
        }) as never);
        vi.mocked(holdCustomerUpstreamJob).mockImplementation(async (_, job) => {
          seen.push(job.id);
          if (seen.length === limit) vi.setSystemTime(Date.now() + 46_000);
          return true;
        });
        try {
          const body = await (await GET(request())).json();
          expect(body).toMatchObject({ scanned: 25, visited: limit, decidedSelected: 1, cutoffSeconds: 45 });
          return { seen, body };
        } finally {
          vi.mocked(holdCustomerUpstreamJob).mockResolvedValue(false);
        }
      };
      const original = stale.qa_resume_due_at;
      const { seen, body } = await tick(mode === 'cutoff' ? 3 : 4);
      if (mode === 'error' || mode === 'timeout') {
        expect(body.relinkLaneDeferred).toBe(true);
        expect(seen).toEqual(['old-0', 'ready', 'old-1', 'old-2']);
        return;
      }
      expect(seen).toEqual(['old-0', 'ready', 'first', 'stale'].slice(0, seen.length));
      expect(body.relinkSelected).toBe(2);
      expect(Date.parse(String(first.qa_resume_due_at))).toBeGreaterThan(BASE);
      if (mode === 'cutoff') {
        expect(stale.qa_resume_due_at).toBe(original);
        expect(body.rotationsMatched).toBe(24);
        vi.setSystemTime(BASE + 300_000);
        expect((await tick(4)).seen.slice(2)).toEqual(['stale', 'third']);
      }
    });

    it('advances a ready receipt behind 30 older unresolved jobs using the real lane loader and filtering reads', async () => {
      const unresolved: Row[] = Array.from({ length: 30 }, (_, index) => ({
        ...passedJob(`due-${String(index).padStart(2, '0')}`, `tenant-${index}`, `Vendor.Due${index}`),
        qa_candidate_id: `candidate-due-${index}`, qa_resume_due_at: new Date(BASE - 7_200_000 + index * 1_000).toISOString(),
      }));
      const ready: Row = { ...passedJob('passed-ready', 'tenant-ready', 'Vendor.Ready'),
        qa_resume_due_at: new Date(BASE - 600_000).toISOString() };
      const jobs = [...unresolved, ready];
      const candidates: Row[] = [
        ...unresolved.map(job => ({ id: job.qa_candidate_id, status: 'queued', package_profile_sha256: job.execution_profile_sha256,
          winget_id: job.winget_id, version: job.version, architecture: job.architecture, installer_sha256: job.installer_sha256 })),
        { id: ready.qa_candidate_id, status: 'passed', package_profile_sha256: ready.execution_profile_sha256,
          winget_id: ready.winget_id, version: ready.version, architecture: ready.architecture, installer_sha256: ready.installer_sha256 },
      ];
      const { jobsQuery, reads } = liveJobs(jobs, candidates);
      const { loadDecidedResumeJobs } = await vi.importActual<typeof import('@/lib/qa/resume-lanes')>('@/lib/qa/resume-lanes');
      decidedLaneMock.mockImplementationOnce(loadDecidedResumeJobs as never);
      findPendingApprovalBlocksMock.mockImplementation(guard({}));
      vi.setSystemTime(new Date(BASE));
      createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') return jobsQuery();
        if (table === 'qa_candidates') return candidateQuery(candidates);
        if (table === 'qa_package_results') return chain({ data: { outcome: 'Passed' }, error: null });
        throw new Error(`Unexpected table ${table}`);
      }) });
      const response = await GET(request());
      expect(response.status).toBe(200);
      const body = await response.json();
      // The due read alone cannot reach the ready job (it is the 31st by due time); the lane read can.
      expect(reads.find(read => !read.inner)!.returned).not.toContain('passed-ready');
      expect(reads.find(read => !read.inner)).toMatchObject({ limit: 25 });
      expect(reads.find(read => read.inner)).toMatchObject({ limit: 10, returned: ['passed-ready'] });
      expect(body).toMatchObject({ scanned: 25, resumed: 1, waiting: 24, decidedSelected: 1 });
      expect(body.decidedLaneDeferred).toBeUndefined();
      expect(ready.status).toBe('queued');
      const stillWaiting = unresolved.filter(job => job.status === 'awaiting_qa');
      expect(stillWaiting).toHaveLength(30);
      // The 24 visited unresolved jobs were pushed back; the 6 unvisited keep their due time.
      expect(stillWaiting.filter(job => Date.parse(String(job.qa_resume_due_at)) > BASE)).toHaveLength(24);
      expect(stillWaiting.filter(job => Date.parse(String(job.qa_resume_due_at)) < BASE)).toHaveLength(6);
    });

    it.each([0, 1])('gives a job found by both reads its passed turn so 11 probes resume within two ticks (start slot %i)', async startSlot => {
      const both = passedJob('both-11', 'tenant-both', 'Vendor.Eleven');
      const otherPassed = passedJob('passed-5', 'tenant-other', 'Vendor.Five');
      const backlog = Array.from({ length: 12 }, (_, index) => passedJob(`due-${index}`, `tenant-${index}`, `Vendor.Due${index}`));
      findPendingApprovalBlocksMock.mockImplementation(guard({ 'Vendor.Eleven': 11, 'Vendor.Five': 5,
        ...Object.fromEntries(backlog.map(job => [job.winget_id, 2])) }));
      let resumedAtTick = -1;
      for (let tick = 0; tick < 4 && resumedAtTick < 0; tick++) {
        vi.setSystemTime(new Date(BASE + (startSlot + tick) * 300_000));
        // The oldest job is both the oldest due job and a passed job.
        decidedLaneMock.mockResolvedValueOnce({ rows: [structuredClone(both), structuredClone(otherPassed)], deferred: false });
        const { client: tickClient, updates } = client([structuredClone(both), ...backlog], [...backlog, both, otherPassed]);
        createServerClientMock.mockReturnValue(tickClient);
        await GET(request());
        if (resumedIds(updates).includes('both-11')) resumedAtTick = tick;
      }
      expect(resumedAtTick).toBeGreaterThanOrEqual(0);
      expect(resumedAtTick).toBeLessThanOrEqual(1);
    });

    it.each([0, 1])('gives the oldest due job a full-limit turn under a passed backlog (start slot %i)', async startSlot => {
      const dueHeavy = passedJob('due-11', 'tenant-due', 'Vendor.Eleven');
      const backlog = Array.from({ length: 12 }, (_, index) => passedJob(`passed-${index}`, `tenant-${index}`, `Vendor.Passed${index}`));
      findPendingApprovalBlocksMock.mockImplementation(guard({ 'Vendor.Eleven': 11,
        ...Object.fromEntries(backlog.map(job => [job.winget_id, 2])) }));
      let resumedAtTick = -1;
      for (let tick = 0; tick < 4 && resumedAtTick < 0; tick++) {
        vi.setSystemTime(new Date(BASE + (startSlot + tick) * 300_000));
        decidedLaneMock.mockResolvedValueOnce({ rows: structuredClone(backlog), deferred: false });
        const { client: tickClient, updates } = client([structuredClone(dueHeavy)], [dueHeavy, ...backlog]);
        createServerClientMock.mockReturnValue(tickClient);
        await GET(request());
        if (resumedIds(updates).includes('due-11')) resumedAtTick = tick;
      }
      expect(resumedAtTick).toBeGreaterThanOrEqual(0);
      expect(resumedAtTick).toBeLessThanOrEqual(1);
    });

    it('defers rather than holds when the real guard meets a 21st unique retained app', async () => {
      const actual = await vi.importActual<typeof import('@/lib/intune-approval-guard')>('@/lib/intune-approval-guard');
      const failures = Array.from({ length: 21 }, (_, index) => ({
        id: `failure-${index}`, tenant_id: 'tenant-many', winget_id: 'Vendor.Many', status: 'failed', error_category: 'approval',
        error_details: { intuneAppId: `${String(index).padStart(8, '0')}-1111-1111-1111-111111111111` },
        archived_at: '2026-10-07T00:00:00Z', created_at: '2026-10-07T00:00:00Z',
      }));
      const probe = vi.fn(async () => 'absent' as const);
      findPendingApprovalBlocksMock.mockImplementation((input: Parameters<typeof actual.findPendingApprovalBlocks>[0], deps: Parameters<typeof actual.findPendingApprovalBlocks>[1]) =>
        actual.findPendingApprovalBlocks(input, { ...deps, db: { jobs: { getApprovalFailures: vi.fn(async () => failures) } } as never, checkRetainedApp: probe }));
      const many = passedJob('passed-many', 'tenant-many', 'Vendor.Many');
      decidedLaneMock.mockResolvedValueOnce({ rows: [many], deferred: false });
      vi.setSystemTime(new Date(BASE));
      const { client: tickClient, updates } = client([], [many]);
      createServerClientMock.mockReturnValue(tickClient);
      const body = await (await GET(request())).json();
      expect(probe).toHaveBeenCalledTimes(20);
      expect(body).toMatchObject({ held: 0, resumed: 0, deferred: 1, budgetExhausted: true });
      expect(updates.map(entry => [entry.id, vi.mocked(entry.builder.update).mock.calls[0][0]])).toEqual([
        ['passed-many', { qa_resume_due_at: new Date(BASE + 600_000).toISOString() }],
        ['passed-many', { qa_resume_due_at: new Date(BASE + 60_000).toISOString() }],
      ]);
      expect(vi.mocked(updates[0].builder.is)).toHaveBeenCalledWith('qa_resume_due_at', null);
    });

    it('reports a job error together with a failed reschedule', async () => {
      const waitingFirst = passedJob('due-waiting', 'tenant-a', 'Vendor.A');
      const claimFails = passedJob('due-claim', 'tenant-b', 'Vendor.B');
      vi.mocked(holdCustomerUpstreamJob).mockRejectedValueOnce(new Error('evidence unavailable'));
      findPendingApprovalBlocksMock.mockImplementation(guard({}));
      vi.setSystemTime(new Date(BASE));
      const { client: tickClient, updates } = client([waitingFirst, claimFails], [waitingFirst, claimFails], (id, patch) =>
        (id === 'due-claim' && patch.status === 'queued') || (id === 'due-waiting' && 'qa_resume_due_at' in patch && !('status' in patch)));
      createServerClientMock.mockReturnValue(tickClient);
      const failure = await GET(request()).then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      const errors = (failure as AggregateError).errors as Array<{ message?: string }>;
      // The claim error and the failed reschedule are both reported.
      expect(errors).toHaveLength(2);
      expect(errors[0]).toMatchObject({ message: 'synthetic write failure' });
      expect(String(errors[1].message)).toContain('synthetic write failure');
      expect(errors[1]).not.toBe(errors[0]);
      expect(updates.map(entry => entry.id)).toEqual(['due-claim', 'due-waiting', 'due-claim']);
    });

    it('builds each waiting reschedule inside its own guard so one failure never skips the rest', async () => {
      const first = passedJob('due-first', 'tenant-a', 'Vendor.A');
      const second = passedJob('due-second', 'tenant-b', 'Vendor.B');
      vi.mocked(holdCustomerUpstreamJob).mockRejectedValueOnce(new Error('evidence unavailable'))
        .mockRejectedValueOnce(new Error('evidence unavailable'));
      vi.setSystemTime(new Date(BASE));
      const { client: tickClient, updates } = client([first, second], [first, second]);
      let packagingCalls = 0;
      const realFrom = tickClient.from;
      // The first reschedule's query cannot even be constructed.
      tickClient.from = vi.fn((table: string) => {
        if (table === 'packaging_jobs' && ++packagingCalls === 2) throw new Error('synthetic construction failure');
        return realFrom(table);
      });
      createServerClientMock.mockReturnValue(tickClient);
      const failure = await GET(request()).then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(((failure as AggregateError).errors as Error[]).map(error => error.message)).toEqual(['synthetic construction failure']);
      expect((failure as Error).message).toContain('Could not schedule waiting QA jobs');
      expect(updates.map(entry => entry.id)).toEqual(['due-second']);
    });
  });

  it('interleaves a decided candidate right after the first due job when a full batch is due (issue 2239)', async () => {
    const queued = Array.from({ length: 25 }, (_, index) => ({ id: `queued-${index}`, status: 'awaiting_qa', winget_id: 'Vendor.Queued', version: '1.0', qa_candidate_id: `queued-candidate-${index}` }));
    const decided = { id: 'decided-job', status: 'awaiting_qa', winget_id: 'Vendor.Passed', version: '1.0', qa_candidate_id: 'passed-candidate' };
    decidedLaneMock.mockResolvedValueOnce({ rows: [decided], deferred: false });
    vi.mocked(holdCustomerUpstreamJob).mockResolvedValue(true);
    createServerClientMock.mockReturnValue({ from: vi.fn(() => chain({ data: queued, error: null })) });
    try {
      const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ scanned: 25, held: 25, decidedSelected: 1 });
      const visited = vi.mocked(holdCustomerUpstreamJob).mock.calls.map(call => (call[1] as { id: string }).id);
      expect(visited.slice(0, 2)).toEqual(['queued-0', 'decided-job']);
      expect(visited).toHaveLength(25);
      expect(visited).not.toContain('queued-24');
    } finally {
      vi.mocked(holdCustomerUpstreamJob).mockResolvedValue(false);
    }
  });

  it.each(['held', 'evidence unavailable'])('never reaches packaging or Graph while an upstream job is %s', async outcome => {
    if (outcome === 'held') vi.mocked(holdCustomerUpstreamJob).mockResolvedValueOnce(true);
    else vi.mocked(holdCustomerUpstreamJob).mockRejectedValueOnce(new Error('private evidence error'));
    const waitingJob = { id: 'upstream-job', status: 'awaiting_qa', winget_id: 'Vendor.App', version: '1.0' };
    createServerClientMock.mockReturnValue({ from: vi.fn(() => chain({ data: [waitingJob], error: null })) });
    const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject(outcome === 'held' ? { held: 1, resumed: 0 } : { waiting: 1, resumed: 0 });
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    expect(findPendingApprovalBlocksMock).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
  });

  it.each(['removed', 'listed alias', 'listing unavailable', 'installer unavailable', 'installer still present', 'legacy checkpoint', 'timestamp checkpoint', 'concurrent update', 'concurrent dispatch'])(
    'checks independent manifest evidence for a Passed job with an unresolved tuple: %s', async kind => {
      const legacy = kind === 'legacy checkpoint';
      const timestamped = kind === 'timestamp checkpoint';
      const checkpoint = legacy || timestamped;
      getFeatureFlagsMock.mockReturnValue({ localPackager: false });
      const job = {
        error_code: legacy ? 'WORKFLOW_DISPATCH_UNCONFIRMED' : timestamped ? 'WORKFLOW_DISPATCH_RATE_LIMITED' : null,
        error_details: timestamped ? { workflow_dispatch_unconfirmed_at: '2026-12-09T02:59:00Z' } : null,
        id: 'manifest-job', status: 'awaiting_qa', winget_id: 'Google.Chrome', version: '158.0.8127.89',
        qa_candidate_id: 'passed-candidate', architecture: 'x64', installer_sha256: 'B'.repeat(64),
        execution_profile_sha256: 'A'.repeat(64), updated_at: '2026-12-09T03:00:00Z',
        package_config: { sourceType: 'winget', installerSha256: 'B'.repeat(64), architecture: 'x64' },
      };
      const store = jobStore(job);
      let reads = 0;
      createServerClientMock.mockReturnValue({ from: (table: string) => {
        if (table === 'packaging_jobs') return ++reads === 1
          ? chain({ data: [structuredClone(job)], error: null }) : store.updateQuery();
        if (table === 'qa_candidates') return candidateQuery([{
          ...job, id: job.qa_candidate_id, status: 'passed', package_profile_sha256: job.execution_profile_sha256,
        }]);
        if (table === 'qa_package_results') {
          const clean = chain({ data: { outcome: 'Passed', virustotal_status: 'clean',
            virustotal_malicious: 0, virustotal_suspicious: 0, virustotal_total_engines: 72 }, error: null });
          clean.gte = () => chain({ data: null, error: null });
          return clean;
        }
        throw new Error('Unexpected table');
      } });
      const { enforceQaGate } = await vi.importActual<typeof import('@/lib/qa/gate')>('@/lib/qa/gate');
      const { resolveWingetPackageDependencies } = await vi.importActual<typeof import('@/lib/winget-dependencies')>('@/lib/winget-dependencies');
      enforceQaGateMock.mockImplementation(enforceQaGate);
      dependencyResolverMock.mockImplementationOnce(resolveWingetPackageDependencies);
      vi.mocked(getLiveInstallers).mockResolvedValue([]);
      if (kind === 'installer unavailable') {
        vi.mocked(getLiveInstallers).mockResolvedValueOnce([]).mockRejectedValueOnce(new GitHubUnavailableError(502));
      }
      if (kind === 'installer still present') {
        vi.mocked(getLiveInstallers).mockResolvedValue([{ architecture: 'x64', sha256: 'C'.repeat(64) } as Awaited<ReturnType<typeof getLiveInstallers>>[number]]);
      }
      vi.mocked(fetchAvailableVersionsLive).mockImplementation(async () => {
        if (kind === 'listing unavailable') throw new GitHubUnavailableError(429);
        if (kind === 'concurrent dispatch') store.row.callback_run_id = 'synthetic-run';
        if (kind === 'concurrent update') store.row.updated_at = '2026-12-09T03:01:00Z';
        return kind === 'listed alias' ? ['v' + job.version] : ['159.0'];
      });
      const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
      expect(await response.json()).toMatchObject({ resumed: 0, failed: kind === 'removed' ? 1 : 0 });
      expect(store.row.status).toBe(kind === 'removed' ? 'failed' : 'awaiting_qa');
      if (kind === 'removed') expect(store.row).toMatchObject({ error_code: 'MANIFEST_UNAVAILABLE',
        error_category: 'validation', status_message: 'The selected package could not be validated. Review your selection before trying again.' });
      if (checkpoint) {
        expect(store.row.error_code).toBe(job.error_code);
        expect(store.row.error_details).toEqual(job.error_details);
        expect(store.row.completed_at).toBeUndefined();
        expect(store.row.qa_resume_due_at).toEqual(expect.any(String));
        expect(findPendingApprovalBlocksMock).not.toHaveBeenCalled();
      }
      if (kind === 'concurrent dispatch') expect(store.row.callback_run_id).toBe('synthetic-run');
      expect(fetchAvailableVersionsLive).toHaveBeenCalledTimes(checkpoint ? 0 : 1);
      if (!checkpoint) expect(fetchAvailableVersionsLive).toHaveBeenCalledWith(job.winget_id, { strict: true });
      // Admission reads the installer once. Only an absent listing warrants a separate confirmation.
      const confirmsInstaller = !checkpoint && kind !== 'listed alias' && kind !== 'listing unavailable';
      expect(getLiveInstallers).toHaveBeenCalledTimes(confirmsInstaller ? 2 : 1);
      expect(getLiveInstallers).toHaveBeenLastCalledWith(job.winget_id, job.version);
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledTimes(kind === 'removed' ? 1 : 0);
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    });

  it.each([true, false])('keeps an unverified Passed payload waiting before a claim, local=%s', async (localPackager) => {
    getFeatureFlagsMock.mockReturnValue({ localPackager });
    const job = {
      id: 'reputation-job', tenant_id: 'tenant-fake', winget_id: 'Vendor.App', version: '1.0',
      status: 'awaiting_qa', qa_candidate_id: 'passed-candidate', architecture: 'x64',
      installer_sha256: 'B'.repeat(64), execution_profile_sha256: 'A'.repeat(64),
      package_config: { sourceType: 'winget', installerSha256: 'B'.repeat(64), architecture: 'x64' },
    };
    const store = jobStore(job);
    let reads = 0;
    createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
      if (table === 'packaging_jobs') return ++reads === 1
        ? chain({ data: [structuredClone(job)], error: null }) : store.updateQuery();
      if (table === 'qa_candidates') return candidateQuery([{
        id: 'passed-candidate', status: 'passed', package_profile_sha256: 'A'.repeat(64),
      }]);
      if (table === 'qa_package_results') return chain({ data: { outcome: 'Passed' }, error: null });
      throw new Error(`Unexpected table ${table}`);
    }) });
    enforceQaGateMock.mockRejectedValue(new QaGateNotPassedError({
      wingetId: job.winget_id, version: job.version, architecture: 'x64',
      installerSha256: job.installer_sha256, packageProfileSha256: job.execution_profile_sha256,
      reason: 'reputation',
    }));
    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));
    expect(response.status).toBe(200);
    expect(store.row.status).toBe('awaiting_qa');
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    expect(enforceQaGateMock).toHaveBeenCalledWith(expect.objectContaining({
      wingetId: job.winget_id, version: job.version, installerSha256: job.installer_sha256,
    }));
  });

  it.each(['one flag', 'two flags', 'failed install', 'compatibility', 'curated', 'curated override', 'curated architecture', 'curated pending', 'curated withdrawn', 'curated changed identity', 'changed identity', 'clean changed identity']
    .flatMap((kind) => [true, false].map((localPackager) => ({ kind, localPackager }))))(
    'preserves the customer gate disposition for %j', async ({ kind, localPackager }) => {
      getFeatureFlagsMock.mockReturnValue({ localPackager });
      const job = {
        id: 'gate-disposition-job', tenant_id: 'tenant-fake', winget_id: 'Vendor.App', version: '1.0',
        status: 'awaiting_qa', qa_candidate_id: 'passed-candidate', architecture: 'x64',
        installer_sha256: 'B'.repeat(64), execution_profile_sha256: 'A'.repeat(64),
        package_config: { sourceType: 'winget', installerSha256: 'B'.repeat(64), architecture: 'x64' },
      };
      const store = jobStore(job); let reads = 0;
      if (kind.startsWith('curated')) {
        if (kind === 'curated override') process.env.QA_MAINTENANCE_MODE = 'true';
        job.package_config.sourceType = 'curated';
        store.row.package_config = structuredClone(job.package_config);
        getApprovedCuratedReleaseMock.mockImplementation(() => {
          if (kind === 'curated pending' || kind === 'curated withdrawn') throw new CuratedCatalogError('Synthetic trust or release verification failure');
          return {
            app: { architecture: kind === 'curated architecture' ? 'arm64' : 'x64' },
            release: { installerSha256: kind === 'curated override' || kind === 'curated architecture' ? job.installer_sha256 : 'D'.repeat(64) },
          };
        });
      }
      createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') return ++reads === 1
          ? chain({ data: [structuredClone(job)], error: null }) : store.updateQuery();
        if (table === 'qa_candidates') return candidateQuery([{ id: 'passed-candidate', status: 'passed', package_profile_sha256: 'A'.repeat(64) }]);
        if (table === 'qa_package_results') return chain({ data: { outcome: 'Passed' }, error: null });
        throw new Error('Unexpected table');
      }) });
      const security = new QaSecurityGateError({ wingetId: job.winget_id, version: job.version, architecture: 'x64', malicious: kind === 'one flag' ? 1 : 2, totalEngines: 72 });
      const gateError = kind === 'failed install' ? new QaGateError({ wingetId: job.winget_id, testedVersion: job.version, architecture: 'x64', testedAtUtc: '2026-10-16T00:00:00Z', classification: { signal: 'failed', bucket: 'unknown', confidence: 'low', evidence: 'Synthetic failed installation', remediation: 'Review the failed installation', source: 'heuristic' } })
        : kind === 'compatibility' ? new QaCompatibilityGateError({ wingetId: job.winget_id, version: job.version, architecture: 'x64', installerSha256: job.installer_sha256, blockCode: 'failed_managed_lifecycle' })
          : kind.startsWith('curated') ? new CuratedEvidenceMismatchError() : security;
      enforceQaGateMock.mockImplementation(async (input) => {
        if (kind.includes('changed identity')) store.row.installer_sha256 = 'C'.repeat(64);
        if (kind === 'clean changed identity') return;
        if (kind.startsWith('curated')) {
          const actual = await vi.importActual<typeof import('@/lib/qa/gate')>('@/lib/qa/gate');
          return actual.enforceQaGate(input);
        }
        throw gateError;
      });
      const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
      const terminal = kind !== 'one flag' && kind !== 'curated pending' && kind !== 'curated withdrawn' && !kind.includes('changed identity');
      expect(await response.json()).toMatchObject({ resumed: 0, failed: terminal ? 1 : 0 });
      expect(store.row.status).toBe(terminal ? (kind === 'two flags' ? 'failed' : 'qa_failed') : 'awaiting_qa');
      if (kind === 'two flags') {
        expect(store.row.error_code).toBe('QA_SECURITY_FLAGGED_CURRENT_VERSION');
        expect(store.row.error_stage).toBe('validation');
        expect(store.row.completed_at).toEqual(expect.any(String));
        expect(store.row).not.toHaveProperty('qa_completed_at');
      }
      if (kind === 'one flag') expect(store.row.status_message).toBe('VirusTotal: 1 engine flagged, rechecking daily');
      else if (kind === 'two flags') expect(store.row.status_message).toBe('VirusTotal refused execution for this installer hash.');
      else if (kind === 'curated pending' || kind === 'curated withdrawn') expect(store.row.status_message).toBe('Curated release verification is pending. Packaging remains on hold.');
      else if (!kind.includes('changed identity')) expect(store.row.status_message).toContain(gateError.message);
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      if (terminal) expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledWith(job.id, 'failed', store.row.status_message);
      else expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    }
  );

  function publicationJob(isAutoUpdate = false) {
    const job = {
      id: 'customer-pass-job', tenant_id: 'tenant-fake', winget_id: 'Vendor.App', version: '1.0',
      is_auto_update: isAutoUpdate,
      status: 'awaiting_qa', qa_candidate_id: 'publication-candidate', architecture: 'x64',
      installer_sha256: 'B'.repeat(64), installer_type: 'exe',
      updated_at: '2026-11-22T00:00:00Z', created_at: new Date().toISOString(),
      callback_run_id: null, github_run_id: null, cancelled_at: null, archived_at: null,
      qa_resume_due_at: null, error_details: null, execution_profile_sha256: '',
      package_config: { sourceType: 'winget', installerSha256: 'B'.repeat(64), architecture: 'x64', installCommand: '/S' },
    };
    const inputs = buildStoredJobWorkflowInputs(job as never, job.package_config as never, {
      callbackUrl: 'https://example.test/api/package/callback', qaOverride: false, sanitizeAssignments: false,
    });
    return { job, inputs };
  }

  async function visitPublication(kind: string) {
    getFeatureFlagsMock.mockReturnValue({ localPackager: false });
    dependencyResolverMock.mockResolvedValue([]);
    triggerPackagingWorkflowMock.mockResolvedValue({ runId: '987654321' });
    const { job, inputs } = publicationJob(kind === 'automatic');
    const dependencyError = ['removed', 'listed', 'empty', 'list error', 'timeout', 'dependency with pass', 'dependency with hold'].includes(kind);
    if (dependencyError) dependencyResolverMock.mockRejectedValueOnce(new Error('Manifest unavailable'));
    vi.mocked(fetchAvailableVersionsLive).mockReset().mockResolvedValue(
      kind === 'empty' ? [] : kind === 'listed' ? [`v${job.version}`, '2.0'] : ['2.0'],
    );
    if (kind === 'list error' || kind === 'timeout') {
      vi.mocked(fetchAvailableVersionsLive).mockRejectedValue(new Error(kind));
    }
    const profile = buildQaPackageIdentityFromWorkflowInput({
      ...inputs, psadtConfig: JSON.stringify(QA_DEPLOYMENT_TEST_PSADT_CONFIG), packageDependencies: [],
    });
    job.execution_profile_sha256 = profile.executionProfileSha256;
    const prior = JSON.parse(profile.canonicalJson);
    prior.toolchain.packagerCommit = 'a'.repeat(40);
    const canonical = canonicalQaJson(prior);
    if (['held', 'relink', 'same demand', 'hold read error', 'demand error'].includes(kind)) job.execution_profile_sha256 = qaSha256(canonical);
    const candidate = {
      ...job, id: job.qa_candidate_id, status: 'error', phase: 'publishing', github_run_id: '123456789',
      finished_at: kind === 'invalid' ? 'unknown' : new Date(Date.now() - (kind === 'recent' ? 6 : 8) * 86400000).toISOString(),
      package_profile_sha256: job.execution_profile_sha256,
      test_config: { profileKind: prior.profileKind, packageProfileCanonicalJson: canonical, packageProfileSha256: job.execution_profile_sha256 },
    };
    const heldHash = kind === 'current hold' ? 'c'.repeat(64) : job.installer_sha256.toLowerCase();
    const held = ['held', 'unchanged hold', 'dependency with hold', 'current hold'].includes(kind);
    securityHoldsMock.mockImplementation(async (_client, hashes: string[]) =>
      held && hashes.includes(heldHash) ? new Map([[heldHash, {}]]) : new Map());
    ensureQaDemandMock.mockResolvedValue({ identity: profile, candidateId: kind === 'relink' ? 'replacement' : candidate.id, state: 'waiting' });
    if (kind === 'demand error') ensureQaDemandMock.mockRejectedValueOnce(new Error('Demand unavailable'));
    const store = jobStore(job);
    const repair = { winget_id: job.winget_id, version: job.version, architecture: job.architecture,
      qa_candidates: { installer_sha256: job.installer_sha256 }, status: 'blocked' };
    const rows = kind === 'none' ? [] : kind === 'reopened' ? [{ ...repair, status: 'pending' }, repair] : [repair];
    const repairs = chain({ data: rows, count: kind === 'truncated' ? 2 : rows.length, error: kind === 'read error' ? {} : null });
    repairs.ilikeAnyOf = repairs.abortSignal = vi.fn(() => repairs);
    let reads = 0;

    const from = vi.fn((table: string) => {
      if (table === 'packaging_jobs') {
        if (!reads++) return chain({ data: [structuredClone(job)], error: null });
        if (kind === 'write error') {
          const query = store.updateQuery();
          const update = query.update as (patch: object) => unknown;
          query.update = (patch: { status?: string }) => patch.status === 'failed' ? chain({ data: null, error: {} }) : update(patch);
          return query;
        }
        return store.updateQuery();
      }
      if (table === 'qa_candidates') return candidateQuery([candidate]);
      if (table === 'qa_results') {
        if (kind === 'hold read error') return chain({ data: null, error: {} });
        const current = candidateQuery(held ? [{ installer_sha256: heldHash, winget_id: job.winget_id }] : []);
        current.abortSignal = vi.fn(() => current);
        return current;
      }
      if (table === 'qa_repair_requests') {
        if (kind === 'race') store.row.qa_candidate_id = 'replacement';
        return repairs;
      }
      if (table === 'qa_package_results') {
        const passes = ['pass', 'dependency with pass', 'other profile'].includes(kind);
        const result = kind === 'result error' ? chain({ data: null, error: {} }) : candidateQuery(passes ? [{
          winget_id: job.winget_id, tested_version: job.version, architecture: job.architecture,
          installer_sha256: job.installer_sha256, outcome: 'Passed',
          package_profile_sha256: kind === 'other profile' ? 'D'.repeat(64) : job.execution_profile_sha256,
        }] : []);
        result.abortSignal = vi.fn(() => result);
        const newer = chain({ data: kind === 'newer' ? [{ tested_version: '2.0', tested_at_utc: '2027-01-03T00:00:00Z',
          installer_sha256: 'C'.repeat(64) }] : [], error: kind === 'lookup error' ? {} : null });
        newer.gt = vi.fn(() => newer);
        return { select: (columns: string) => columns === 'outcome' ? (result.select as (value: string) => unknown)(columns) : newer };
      }
      throw new Error('Unexpected table ' + table);
    });
    createServerClientMock.mockReturnValue({ from });
    const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
    return { ...store, from, counts: await response.json() };
  }

  it.each(['blocked', 'newer', 'lookup error', 'same demand', 'removed'])('ends an old blocked publication: %s', async kind => {
    const { row, counts } = await visitPublication(kind);
    expect(counts).toMatchObject({ failed: 1, waiting: 0, resumed: 0 });
    expect(row).toMatchObject({ status: 'failed', error_code: 'QA_RESULT_UNAVAILABLE', error_stage: 'validation',
      error_category: 'installer', completed_at: expect.any(String), qa_completed_at: null,
      status_message: expect.stringContaining('nothing was deployed'), error_message: row.status_message });
    expect(row.error_message).toContain(kind === 'newer' ? '2.0' : 'newest version');
    expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    if (kind === 'removed') expect(fetchAvailableVersionsLive).toHaveBeenCalledWith(row.winget_id, { strict: true });
    else expect(fetchAvailableVersionsLive).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it.each(['recent', 'invalid', 'reopened', 'none', 'read error', 'truncated', 'held', 'pass', 'relink', 'race', 'write error'])(
    'distinguishes a blocked publication from %s', async kind => {
      const { row, counts, from } = await visitPublication(kind);
      expect(counts).toMatchObject({ failed: 0, resumed: Number(kind === 'pass'), waiting: Number(!['race', 'pass'].includes(kind)) });
      if (kind !== 'pass') expect(row.status).toBe('awaiting_qa');
      if (['race', 'relink'].includes(kind)) expect(row.qa_candidate_id).toBe('replacement');
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(Number(kind === 'pass'));
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
      if (['recent', 'invalid', 'held', 'pass', 'relink'].includes(kind)) {
        expect(from).not.toHaveBeenCalledWith('qa_repair_requests');
        expect((await visitPublication('blocked')).counts.failed).toBe(1);
      } else {
        expect(from).toHaveBeenCalledWith('qa_repair_requests');
      }
    },
  );

  it.each(['result error', 'dependency with pass', 'hold read error', 'dependency with hold', 'unchanged hold',
    'demand error', 'listed', 'empty', 'list error', 'timeout', 'other profile', 'automatic', 'current hold'])(
    'keeps a blocked publication waiting: %s', async kind => {
      const { row, counts } = await visitPublication(kind);
      expect(counts).toMatchObject({ failed: 0, resumed: 0, waiting: 1 });
      expect(row.status).toBe('awaiting_qa');
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      if (['listed', 'empty', 'list error', 'timeout'].includes(kind)) {
        expect(fetchAvailableVersionsLive).toHaveBeenCalledWith(row.winget_id, { strict: true });
      } else {
        expect(fetchAvailableVersionsLive).not.toHaveBeenCalled();
      }
    },
  );

  it.each(['failed candidate', 'failed result', 'blocked app', 'blocked app with dependency error', 'passed result', 'queue busy', 'read error',
    'stale failure', 'changed profile', 'missing profile', 'invalid profile', 'reactivation',
    'compatibility', 'unreviewed_dependency', 'machine required', 'machine required lookup error',
    'completion error', 'renewed hold', 'hold read error', 'held replacement', 'ordinary pass'])('handles demand after release: %s', async kind => {
    const packageDependencies: PackagedWingetDependency[] = kind === 'blocked app' ? [{
      packageIdentifier: 'Vendor.Prerequisite', version: '1.0', architecture: 'x64',
      installerUrl: 'https://example.test/dependency.exe', installerSha256: 'D'.repeat(64),
      installerType: 'exe', silentArgs: '/quiet', successCodes: [0],
      rebootCodes: [3010], fileName: 'dependency.exe', order: 1, depth: 1,
    }] : [];
    dependencyResolverMock.mockResolvedValue(packageDependencies);
    const checkHold = ['renewed hold', 'hold read error', 'held replacement', 'ordinary pass'].includes(kind);
    const { job, inputs } = publicationJob(kind === 'failed result' || kind === 'completion error');
    if (checkHold) {
      getFeatureFlagsMock.mockReturnValue({ localPackager: false });
      triggerPackagingWorkflowMock.mockResolvedValue({ runId: 4242 });
      enforceQaGateMock.mockImplementation((await vi.importActual<typeof import('@/lib/qa/gate')>('@/lib/qa/gate')).enforceQaGate);
      securityHoldsMock.mockImplementation((await vi.importActual<typeof import('@/lib/qa/installer-security-holds')>('@/lib/qa/installer-security-holds')).loadInstallerSecurityHolds);
    }
    const blocks: Record<string, unknown>[] = [];
    const block = vi.fn(async (row: Record<string, unknown>) => {
      blocks.push(row);
      return { error: null };
    });
    if (kind === 'blocked app with dependency error') {
      dependencyResolverMock.mockRejectedValueOnce(
        new WingetDependencyCompatibilityError('withdrawn', 'trusted_installer_tuple_unavailable')
      );
    }
    if (kind === 'machine required' || kind === 'machine required lookup error') {
      const error = new WingetDependencyCompatibilityError('private detail', 'user_scope_machine_dependencies', true);
      dependencyResolverMock.mockRejectedValueOnce(error).mockRejectedValueOnce(
        kind === 'machine required' ? error : new Error('lookup unavailable')
      );
    }
    if (kind === 'compatibility' || kind === 'unreviewed_dependency') {
      const eligibility = await vi.importActual<typeof import('@/lib/package-eligibility')>('@/lib/package-eligibility');
      getPackageCompatibilityBlockMock.mockImplementation(eligibility.getPackageCompatibilityBlock);
      const error = kind === 'compatibility'
        ? new WingetDependencyCompatibilityError('withdrawn', 'trusted_installer_tuple_unavailable')
        : new WingetDependencyCompatibilityError(
          'WinGet dependency Vendor.Runtime is not in the reviewed redistribution allowlist.', 'unreviewed_dependency'
        );
      dependencyResolverMock.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    }
    if (kind === 'completion error') handleAutoUpdateJobCompletionMock.mockRejectedValueOnce(new Error('offline'));
    const identity = buildQaPackageIdentityFromWorkflowInput({
      ...inputs, psadtConfig: JSON.stringify(QA_DEPLOYMENT_TEST_PSADT_CONFIG), packageDependencies,
    });
    job.execution_profile_sha256 = kind === 'reactivation' || kind === 'queue busy' ? identity.executionProfileSha256 : 'D'.repeat(64);
    const requested = '2026-11-23T00:00:00Z';
    const store = jobStore({ ...job, qa_requested_at: requested, status_message: 'Installer security review is in progress.' }, true);
    if (kind === 'missing profile') store.row.execution_profile_sha256 = null;
    if (kind === 'invalid profile') store.row.execution_profile_sha256 = 'invalid';
    if (kind === 'ordinary pass') store.row.qa_candidate_id = null;
    let active = false;
    const stopped = {
      id: job.qa_candidate_id, status: 'error', winget_id: job.winget_id, version: job.version, priority: 100,
      architecture: job.architecture, installer_sha256: job.installer_sha256, test_level: 'psadt-package',
      failure_summary: 'VirusTotal security hold', finished_at: '2026-11-20T00:00:00Z', package_profile_sha256: job.execution_profile_sha256,
    };
    const other = { ...stopped, id: 'other', status: 'failed', failure_summary: 'Installation failed',
      package_profile_sha256: identity.executionProfileSha256 };
    if (kind === 'held replacement') other.status = 'passed';
    const receipt = { ...other, tested_version: job.version, outcome: 'Passed', virustotal_status: 'clean',
      virustotal_malicious: 0, virustotal_suspicious: 0, virustotal_total_engines: 60 };
    let reads = 0;
    createServerClientMock.mockReturnValue({
      rpc: async () => ({ data: { outcome: 'exact_conflict', candidate: kind === 'reactivation' ? stopped : other }, error: null }),
      from: (table: string) => {
        if (table === 'packaging_jobs') return ++reads === 1 ? chain({ data: [structuredClone(store.row)], error: null }) : store.updateQuery();
        if (table === 'qa_candidates') {
          const query = candidateQuery([stopped, other]);
          query.update = (patch: object) => { Object.assign(stopped, patch); return query; };
          return query;
        }
        if (table === 'qa_package_blocks') return { ...candidateQuery(blocks), upsert: block };
        if (checkHold && table === 'qa_package_results') {
          const query = candidateQuery([receipt]);
          query.gte = () => chain({ data: null, error: null });
          return query;
        }
        if (checkHold && table === 'qa_installer_security_holds') {
          const hash = job.installer_sha256.toLowerCase();
          const query = chain({ data: { sha256: hash, released_at: '2026-11-21T00:00:00Z' }, error: null });
          query.in = (_: string, hashes: string[]) => chain({
            data: active && hashes.includes(hash) ? [{ sha256: hash, malicious_verdicts: 1,
              next_check_at: new Date(Date.now() + 600_000).toISOString() }] : [],
            error: kind === 'hold read error' ? { message: 'offline' } : null,
          });
          return query;
        }
        if (table === 'qa_installer_security_holds') return chain({ data: {
          sha256: job.installer_sha256.toLowerCase(), released_at: '2026-11-21T00:00:00Z',
        }, error: null });
        if (table === 'package_eligibility_blocks') return chain({ data: kind === 'blocked app' || kind === 'blocked app with dependency error'
          ? [{ winget_id: job.winget_id, block_code: 'upstream_removed' }] : [], error: null });
        if (table === 'qa_package_results') return candidateQuery(kind === 'failed result' || kind === 'completion error'
          ? [{ ...other, tested_version: job.version, outcome: 'Failed' }] : []);
        throw new Error('Unexpected table ' + table);
      },
    });
    ensureQaDemandMock.mockImplementation(ensureQaDemand);
    if (kind === 'passed result') ensureQaDemandMock.mockResolvedValue({ state: 'passed', candidateId: null, identity });
    if (kind === 'queue busy') ensureQaDemandMock.mockResolvedValueOnce({ state: 'waiting', candidateId: null, identity });
    if (kind === 'read error') ensureQaDemandMock.mockRejectedValueOnce(new Error('private data'));
    if (kind === 'changed profile') ensureQaDemandMock.mockResolvedValueOnce({ state: 'passed', candidateId: null, identity: {} });
    if (kind === 'stale failure') ensureQaDemandMock.mockImplementationOnce(async () => {
      store.row.updated_at = '2026-11-24T00:00:00Z';
      return { state: 'failed', candidateId: null, identity };
    });
    const tick = async () => {
      reads = 0;
      const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
      return response.json();
    };
    const terminal = kind === 'failed result' || kind === 'blocked app' || kind === 'completion error';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const start = Date.now();
    const result = await tick();
    const warnings = warn.mock.calls.slice();
    warn.mockRestore();
    if (checkHold) {
      if (kind !== 'ordinary pass') {
        expect(store.row.qa_candidate_id).toBe(kind === 'held replacement' ? other.id : null);
        expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
        active = kind !== 'hold read error';
        await tick();
        expect(store.row).toMatchObject({ status: 'awaiting_qa',
          status_message: 'Installer security review is in progress. Packaging remains on hold.' });
        expect(Date.parse(String(store.row.qa_resume_due_at))).toBeGreaterThan(start + 120_000);
        expect(enforceQaGateMock).toHaveBeenCalledOnce();
        expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
        if (kind !== 'renewed hold') return;
        active = false;
        await tick();
      }
      expect(store.row.status).toBe('packaging');
      expect(enforceQaGateMock).toHaveBeenCalledTimes(kind === 'renewed hold' ? 2 : 1);
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledOnce();
      return;
    }
    if (kind === 'compatibility' || kind === 'unreviewed_dependency') {
      const code = kind === 'compatibility' ? 'trusted_installer_tuple_unavailable' : 'unreviewed_dependency';
      expect(block).toHaveBeenCalledWith(expect.objectContaining({ block_code: code }), expect.anything());
      expect(store.row.status).toBe('awaiting_qa');
      await tick();
      if (kind === 'compatibility') {
        expect(store.row).toMatchObject({
          error_code: 'QA_PACKAGE_COMPATIBILITY_BLOCKED', error_message: PACKAGE_VERSION_UNAVAILABLE_MESSAGE,
        });
      } else {
        expect(store.row).toMatchObject({
          status: 'failed', error_code: 'DEPENDENCY_NOT_SUPPORTED',
          error_message: 'This app requires Vendor.Runtime, which is not supported yet. Automated deployment is blocked.',
        });
      }
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledOnce();
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      return;
    }
    if (kind === 'machine required lookup error') {
      expect(dependencyResolverMock).toHaveBeenCalledTimes(2);
      expect(block).not.toHaveBeenCalled();
      expect(store.row.status).toBe('awaiting_qa');
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      return;
    }
    if (kind === 'machine required' || kind === 'blocked app with dependency error') {
      expect(block).not.toHaveBeenCalled();
      const message = kind === 'blocked app with dependency error'
        ? 'This app is not available for automated deployment.'
        : 'This app requires machine-wide dependencies. Select a machine install instead of a user install.';
      expect(result).toMatchObject({ failed: 1, waiting: 0 });
      expect(store.row).toMatchObject({
        status: 'qa_failed', qa_candidate_id: null, status_message: message, error_message: message,
      });
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledOnce();
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      return;
    }
    if (kind === 'completion error') expect(result.waiting).toBe(0);
    if (kind === 'missing profile' || kind === 'invalid profile') {
      expect(warnings).toContainEqual(['[QA Resume] Released hold: invalid stored profile']);
      expect(store.row.status_message).toBe('Waiting for installation validation before deployment');
    }
    expect(result).toMatchObject({ resumed: 0, failed: terminal ? 1 : 0 });
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    expect(enforceQaGateMock).not.toHaveBeenCalled();
    if (terminal) {
      expect(store.row).toMatchObject({ status: 'qa_failed', qa_candidate_id: null, execution_profile_sha256: identity.executionProfileSha256,
        error_code: 'QA_FAILED_EXECUTION_PROFILE',
        qa_completed_at: expect.any(String), completed_at: expect.any(String) });
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledWith(job.id, 'failed', store.row.error_message);
      return;
    }
    expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    expect(store.row.status).toBe('awaiting_qa');
    if (['read error', 'changed profile', 'missing profile', 'queue busy'].includes(kind)) {
      expect(Date.parse(String(store.row.qa_resume_due_at))).toBeGreaterThan(start + 120_000);
      expect(warnings).toContainEqual([expect.stringMatching(/^\[QA Resume\] Released hold:/)]);
      expect(JSON.stringify(warnings)).not.toContain('private data');
      expect(store.row).toMatchObject({ qa_requested_at: requested, qa_candidate_id: stopped.id });
    }
    if (kind === 'queue busy') {
      expect(store.row.status_message).toContain('Waiting for installation validation');
      await tick();
      expect(ensureQaDemandMock).toHaveBeenCalledTimes(2);
      expect(store.row.qa_candidate_id).toBe(other.id);
    } else if (kind === 'failed candidate') {
      expect(store.row.qa_candidate_id).toBe(other.id);
      expect(await tick()).toMatchObject({ resumed: 0, failed: 1 });
      expect(store.row.status).toBe('qa_failed');
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledWith(job.id, 'failed', other.failure_summary);
    } else if (kind === 'passed result') {
      expect(store.row).toMatchObject({ qa_candidate_id: null, execution_profile_sha256: identity.executionProfileSha256 });
      enforceQaGateMock.mockRejectedValueOnce(new QaGateNotPassedError({
        wingetId: job.winget_id, version: job.version, architecture: 'x64',
        installerSha256: job.installer_sha256, packageProfileSha256: identity.executionProfileSha256, reason: 'reputation',
      }));
      await tick();
      expect(enforceQaGateMock).toHaveBeenCalledOnce();
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    } else if (kind === 'reactivation') {
      expect(stopped.status).toBe('queued');
      await tick();
      expect(ensureQaDemandMock).toHaveBeenCalledOnce();
    }
  });

  it.each(['released', 'active', 'missing', 'error', 'wrong hash', 'older', 'equal', 'missing finish',
    'wrong candidate', 'refused', 'partial date', 'same waiting test', 'same stopped test', 'concurrent change'])('resumes a security stop only after a verified release: %s', async kind => {
    getFeatureFlagsMock.mockReturnValue({ localPackager: false });
    dependencyResolverMock.mockResolvedValue([]);
    const { job, inputs } = publicationJob();
    const identity = buildQaPackageIdentityFromWorkflowInput({
      ...inputs, psadtConfig: JSON.stringify(QA_DEPLOYMENT_TEST_PSADT_CONFIG), packageDependencies: [],
    });
    job.execution_profile_sha256 = identity.executionProfileSha256;
    const store = jobStore(job, true);
    const finished = '2026-11-20T00:00:00Z';
    const stopped = {
      id: job.qa_candidate_id, status: 'error', winget_id: job.winget_id, version: job.version,
      architecture: job.architecture, installer_sha256: kind === 'wrong candidate' ? 'C'.repeat(64) : job.installer_sha256,
      failure_summary: kind === 'refused' ? 'VirusTotal refused execution for this installer hash.' : 'VirusTotal security hold',
      finished_at: kind === 'missing finish' ? null : finished, package_profile_sha256: identity.executionProfileSha256,
    };
    const active = { ...stopped, id: 'exact-run', status: 'queued', test_level: 'psadt-package', priority: 2100,
      failure_summary: null, finished_at: null, enqueued_at: '2026-11-22T00:00:00Z' };
    const release = {
      sha256: kind === 'wrong hash' ? 'c'.repeat(64) : job.installer_sha256.toLowerCase(),
      released_at: kind === 'active' ? null : kind === 'older' ? '2026-11-19T00:00:00Z'
        : kind === 'equal' ? finished : kind === 'partial date' ? '2026-11-21' : '2026-11-21T00:00:00Z',
    };
    let reads = 0;
    createServerClientMock.mockReturnValue({ from: (table: string) => {
      if (table === 'packaging_jobs') return ++reads === 1 ? chain({ data: [structuredClone(store.row)], error: null }) : store.updateQuery();
      if (table === 'qa_candidates') return candidateQuery([stopped, active]);
      if (table === 'qa_installer_security_holds') return chain({
        data: kind === 'missing' ? null : release, error: kind === 'error' ? { message: 'Incomplete read' } : null,
      });
      if (table === 'package_eligibility_blocks') return chain({ data: [], error: null });
      if (table === 'qa_package_results') return candidateQuery([{ ...active, tested_version: job.version,
        package_profile_sha256: 'D'.repeat(64), outcome: 'Passed' }]);
      throw new Error('Unexpected table ' + table);
    } });
    ensureQaDemandMock.mockImplementation(async (client, input) => {
      if (kind === 'same waiting test') return { identity, candidateId: stopped.id, state: 'waiting' };
      if (kind === 'same stopped test') return { identity, candidateId: stopped.id, state: 'failed', failureSummary: stopped.failure_summary };
      if (kind === 'concurrent change') store.row.qa_candidate_id = 'replacement';
      return ensureQaDemand(client, input);
    });
    for (let tick = 0; tick < (['released', 'same waiting test', 'same stopped test'].includes(kind) ? 2 : 1); tick++) {
      reads = 0;
      const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
      expect(await response.json()).toMatchObject({ resumed: 0, failed: kind === 'refused' ? 1 : 0 });
      expect(store.row.status).toBe(kind === 'refused' ? 'failed' : 'awaiting_qa');
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    }
    const requested = ['released', 'same waiting test', 'same stopped test', 'concurrent change'].includes(kind);
    expect(ensureQaDemandMock).toHaveBeenCalledTimes(requested ? 1 : 0);
    if (requested) expect(ensureQaDemandMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ requireExactProfile: true }));
    expect(store.row.qa_candidate_id).toBe(kind === 'released' ? active.id : kind === 'concurrent change' ? 'replacement' : stopped.id);
    if (!requested && kind !== 'refused') expect(store.row.status_message).toContain('security review');
    if (kind === 'same stopped test') {
      // A later stop and release on the same row permits another request.
      store.row.qa_requested_at = '2026-11-22T00:00:00Z';
      stopped.finished_at = '2026-11-23T00:00:00Z';
      release.released_at = '2026-11-24T00:00:00Z';
      reads = 0;
      await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
      expect(ensureQaDemandMock).toHaveBeenCalledTimes(2);
      expect(store.row.status).toBe('awaiting_qa');
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['held only in qa_package_results', false], ['held current result', true], ['released', false], ['other app', false],
    ['missing hash', false], ['changed dependency', false], ['changed detection rule', false],
    ['changed runtime version', false], ['changed command', false], ['read error', true], ['hold error', true],
    ['invalid JSON', false], ['wrong hash', false], ['missing pin', false],
  ] as const)('handles publication after a pin change: %s', async (kind, wait) => {
    getFeatureFlagsMock.mockReturnValue({ localPackager: false });
    dependencyResolverMock.mockResolvedValue([]);
    const { job, inputs } = publicationJob();
    const previous = buildQaPackageIdentityFromWorkflowInput({
      ...inputs, psadtConfig: JSON.stringify(QA_DEPLOYMENT_TEST_PSADT_CONFIG),
      packageDependencies: kind === 'changed dependency' ? [{
        packageIdentifier: 'Vendor.Prerequisite', version: '1.0', architecture: 'x64',
        installerUrl: 'https://example.test/dependency.exe', installerSha256: 'D'.repeat(64),
        installerType: 'exe', silentArgs: '/quiet', successCodes: [0],
        rebootCodes: [3010], fileName: 'dependency.exe', order: 1, depth: 1,
      }] : [],
    });
    const prior = JSON.parse(previous.canonicalJson);
    if (kind === 'changed runtime version') prior.toolchain.psadtVersion = '4.1.7';
    if (kind === 'changed detection rule') {
      prior.detectionRules = [{ type: 'registry', keyPath: 'HKEY_LOCAL_MACHINE\\Software\\Vendor', valueName: 'Version', detectionValue: '1.0' }];
      prior.detectionRulesSha256 = qaSha256(canonicalQaJson(prior.detectionRules));
    }
    prior.toolchain.packagerCommit = kind === 'missing pin' ? undefined : 'a'.repeat(40);
    const canonical = kind === 'invalid JSON' ? '{' : canonicalQaJson(prior);
    job.execution_profile_sha256 = qaSha256(canonical);
    if (kind === 'changed command') job.package_config.installCommand = '/different';
    const candidate = {
      id: job.qa_candidate_id, status: 'error', phase: 'publishing', github_run_id: '123456789',
      winget_id: job.winget_id, version: job.version, architecture: job.architecture, installer_sha256: job.installer_sha256,
      package_profile_sha256: kind === 'wrong hash' ? 'D'.repeat(64) : job.execution_profile_sha256,
      test_config: { profileKind: prior.profileKind, packageProfileCanonicalJson: canonical, packageProfileSha256: job.execution_profile_sha256 },
    };
    const store = jobStore(job, true);
    let reads = 0;
    let active = kind !== 'released';
    const heldHash = 'c'.repeat(64);
    securityHoldsMock.mockImplementation(async (_, hashes: string[]) => {
      if (kind === 'hold error') throw new Error('Hold lookup failed');
      return active && hashes.includes(heldHash) ? new Map([[heldHash, {}]]) : new Map();
    });
    ensureQaDemandMock.mockImplementation(async (_, input) => ({
      identity: buildQaPackageIdentityFromWorkflowInput(input), candidateId: 'new-profile', state: 'waiting',
    }));
    createServerClientMock.mockReturnValue({ from(table: string) {
      if (table === 'packaging_jobs') return ++reads === 1 ? chain({ data: [structuredClone(store.row)], error: null }) : store.updateQuery();
      if (table === 'qa_candidates') return candidateQuery([candidate]);
      const result = {
        winget_id: kind === 'other app' ? 'Other.App' : job.winget_id,
        installer_sha256: kind === 'missing hash' ? null : heldHash.toUpperCase(),
      };
      const historical = kind === 'held only in qa_package_results';
      if (table === 'qa_package_results') return candidateQuery(historical ? [result] : []);
      if (table !== 'qa_results') throw new Error('Unexpected table');
      if (kind === 'read error') return chain({ data: null, error: { message: 'Read failed' } });
      return candidateQuery(historical ? [] : [result]);
    } });
    async function visit(shouldWait: boolean) {
      reads = 0;
      const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
      expect(ensureQaDemandMock).toHaveBeenCalledTimes(shouldWait ? 0 : 1);
      expect(await response.json()).toMatchObject({ waiting: 1, resumed: 0 });
      expect(store.row).toMatchObject({ status: 'awaiting_qa', qa_candidate_id: shouldWait ? job.qa_candidate_id : 'new-profile' });
      if (shouldWait) expect(Date.parse(store.row.qa_resume_due_at as string)).toBeGreaterThan(Date.now());
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    }
    await visit(wait);
    if (kind === 'held current result') {
      active = false;
      store.row.qa_resume_due_at = new Date(Date.now() - 1).toISOString();
      await visit(false);
    }
  });

  it.each(['passed', 'rate limit', 'unconfirmed', 'dispatch failure', 'retryable preflight', 'missing', 'lookup error', 'profile changed', 'auto-update profile changed', 'payload mismatch', 'security', 'dependency error', 'concurrent claim', 'result failed', 'result app', 'result version', 'result architecture', 'candidate payload', 'stored payload', 'null profile', 'curated source', 'stale timestamp', 'stale candidate', 'stale profile', 'stale cancel', 'stale archive', 'stale dispatch', 'stale callback', 'stale app', 'stale due', 'stale dependency change', 'stale failed'])('reconciles a customer pass independently of publication: %s', async kind => {
    getFeatureFlagsMock.mockReturnValue({ localPackager: false });
    dependencyResolverMock.mockReset();
    dependencyResolverMock.mockResolvedValue([]);
    const isAutoUpdate = kind === 'auto-update profile changed';
    const profileChanged = kind === 'profile changed' || isAutoUpdate;
    const { job, inputs } = publicationJob(isAutoUpdate);
    job.execution_profile_sha256 = buildQaPackageIdentityFromWorkflowInput({ ...inputs, psadtConfig: JSON.stringify(QA_DEPLOYMENT_TEST_PSADT_CONFIG), packageDependencies: [] }).executionProfileSha256;
    const result = { package_profile_sha256: job.execution_profile_sha256, winget_id: job.winget_id,
      tested_version: job.version, architecture: 'x64', installer_sha256: job.installer_sha256, outcome: 'Passed' };
    if (kind === 'result failed') result.outcome = 'Failed';
    if (kind === 'result app') result.winget_id = 'Other.App';
    if (kind === 'result version') result.tested_version = '2.0';
    if (kind === 'result architecture') result.architecture = 'arm64';
    if (kind === 'stored payload') job.installer_sha256 = 'C'.repeat(64);
    if (kind === 'null profile') job.execution_profile_sha256 = '';
    if (kind === 'curated source') job.package_config.sourceType = 'curated';
    if (profileChanged || kind.startsWith('stale ')) job.package_config.installCommand = '/different';
    if (kind === 'payload mismatch') result.installer_sha256 = 'C'.repeat(64);
    if (kind === 'dependency error') dependencyResolverMock.mockRejectedValue(new Error('Synthetic unavailable dependency graph'));
    const store = jobStore(job, true); let reads = 0;
    ensureQaDemandMock.mockImplementation(async (_client, demandInput) => {
      const identity = buildQaPackageIdentityFromWorkflowInput(demandInput);
      if (kind === 'stale timestamp') store.row.updated_at = '2026-11-23T00:00:00Z';
      if (kind === 'stale candidate') store.row.qa_candidate_id = 'other-candidate';
      if (kind === 'stale profile') store.row.execution_profile_sha256 = 'E'.repeat(64);
      if (kind === 'stale cancel') store.row.cancelled_at = '2026-11-23T00:00:00Z';
      if (kind === 'stale archive') store.row.archived_at = '2026-11-23T00:00:00Z';
      if (kind === 'stale dispatch') store.row.github_run_id = 'existing-run';
      if (kind === 'stale callback') store.row.callback_run_id = 'existing-callback';
      if (kind === 'stale app') store.row.intune_app_id = 'existing-app';
      if (kind === 'stale due') store.row.qa_resume_due_at = '2026-11-24T00:00:00Z';
      if (kind === 'stale dependency change') identity.executionProfileSha256 = 'F'.repeat(64);
      return { identity, candidateId: 'new-profile', state: kind === 'stale failed' ? 'failed' : 'waiting', failureSummary: 'Synthetic failed exact profile' };
    });
    const from = vi.fn((table: string) => {
      if (table === 'packaging_jobs') return ++reads === 1 ? chain({ data: [structuredClone(job)], error: null }) : store.updateQuery();
      if (table === 'qa_candidates') return candidateQuery([{ id: 'publication-candidate', status: 'error', phase: 'publishing',
        github_run_id: '123456789', package_profile_sha256: 'D'.repeat(64), winget_id: job.winget_id,
        version: job.version, architecture: 'x64', installer_sha256: kind === 'candidate payload' ? 'F'.repeat(64) : job.installer_sha256 }]);
      if (table === 'qa_package_results') return kind === 'lookup error' ? chain({ data: null, error: { message: 'Synthetic lookup error' } })
        : candidateQuery(kind === 'missing' ? [] : [result]);
      throw new Error('Unexpected table ' + table);
    });
    createServerClientMock.mockReturnValue({ from });
    enforceQaGateMock.mockImplementation(async () => {
      if (kind === 'concurrent claim') store.row.execution_profile_sha256 = 'E'.repeat(64);
      if (kind === 'security') throw new QaGateNotPassedError({ wingetId: job.winget_id, version: job.version,
        architecture: 'x64', installerSha256: job.installer_sha256, packageProfileSha256: job.execution_profile_sha256, reason: 'reputation' });
    });
    triggerPackagingWorkflowMock.mockImplementation(async () => {
      if (kind === 'rate limit') throw new WorkflowDispatchRateLimitError(429, new Date(Date.now() + 60000).toISOString());
      if (kind === 'unconfirmed') throw new WorkflowDispatchUnconfirmedError(503, Date.now(), 'a'.repeat(64));
      if (kind === 'dispatch failure') throw new Error('Synthetic dispatch failure');
      if (kind === 'retryable preflight') throw new InstallerPreflightError('UPSTREAM_UNAVAILABLE', 'Synthetic preflight failure', true);
      return { runId: '987654321' };
    });
    const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
    expect(response.status).toBe(200);
    const success = kind === 'passed';
    const held = ['rate limit', 'unconfirmed', 'retryable preflight'].includes(kind);
    expect(await response.json()).toMatchObject({ resumed: success ? 1 : 0, failed: ['dispatch failure', 'stale failed'].includes(kind) ? 1 : 0, ...(held ? { held: 1 } : {}) });
    if (held) {
      expect(store.row.status).toBe('awaiting_qa');
      expect(Date.parse(store.row.qa_resume_due_at as string)).toBeGreaterThan(Date.now());
    }
    if (kind === 'rate limit') expect(store.row.error_code).toBe('WORKFLOW_DISPATCH_RATE_LIMITED');
    if (kind === 'unconfirmed') expect(store.row.error_code).toBe('WORKFLOW_DISPATCH_UNCONFIRMED');
    if (kind === 'dispatch failure') expect(store.row).toMatchObject({ status: 'failed', error_code: 'QA_RESUME_DISPATCH_FAILED' });
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(success || held || kind === 'dispatch failure' ? 1 : 0);
    if (profileChanged || kind.startsWith('stale ')) {
      expect(ensureQaDemandMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        requireExactProfile: true,
        priority: isAutoUpdate ? 2050 : 2100,
      }));
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      if (profileChanged || kind === 'stale failed') {
        expect(store.row.qa_candidate_id).toBe('new-profile');
        expect(store.row.execution_profile_sha256).not.toBe(job.execution_profile_sha256);
        expect(store.row.package_config).toEqual(job.package_config);
        expect(store.row.status).toBe(kind === 'stale failed' ? 'qa_failed' : 'awaiting_qa');
      } else {
        expect(store.row.qa_candidate_id).not.toBe('new-profile');
      }
    }
    if (success) {
      expect(enforceQaGateMock).toHaveBeenCalledWith(expect.objectContaining({ resolvedPackageDependencies: [], packageProfileSha256: job.execution_profile_sha256 }));
      expect(ensureQaDemandMock).not.toHaveBeenCalled();
      expect(store.row.status).toBe('packaging');
    }
    expect(from.mock.calls.every(([table]) => ['packaging_jobs', 'qa_candidates', 'qa_package_results'].includes(table))).toBe(true);
  });

  it.each([1, 2, 3].flatMap((jobCount) => [true, false].flatMap((localPackager) =>
    [true, false].flatMap((isAutoUpdate) => [true, false].map((continuity) =>
      ({ jobCount, localPackager, isAutoUpdate, continuity }))))))(
    'keeps pending publication waiting: %j',
    async ({ jobCount, localPackager, isAutoUpdate, continuity }) => {
    getFeatureFlagsMock.mockReturnValue({ localPackager });
    if (continuity) process.env.QA_DEFERRED_CUSTOMER_UPLOADS_UNTIL = new Date(Date.now() + 60_000).toISOString();
    const jobs = Array.from({ length: jobCount }, (_, index) => ({
      id: `publication-job-${index}`,
      status: 'awaiting_qa',
      is_auto_update: isAutoUpdate,
      qa_candidate_id: 'candidate-publication-pending',
      execution_profile_sha256: 'A'.repeat(64),
      installer_sha256: 'B'.repeat(64),
      architecture: 'x64',
      created_at: '2026-10-09T08:00:00Z',
      package_config: { sourceType: 'winget', installerSha256: 'B'.repeat(64), architecture: 'x64' },
    }));
    const updates = chain({ data: { id: 'publication-job' }, error: null });
    let reads = 0;
    createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
      if (table === 'packaging_jobs') {
        return ++reads === 1 ? chain({ data: jobs, error: null }) : updates;
      }
      if (table === 'qa_candidates') return candidateQuery([
        { id: 'unrelated-candidate', status: 'failed', phase: 'installing', github_run_id: null },
        {
          id: 'candidate-publication-pending', status: 'error', phase: 'publishing',
          github_run_id: '123456789',
          failure_summary: 'The workflow finished but required result publication did not complete.',
          package_profile_sha256: 'A'.repeat(64),
        },
      ]);
      throw new Error(`Unexpected table ${table}`);
    }) });

    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));
    expect.soft(await response.json()).toMatchObject({ success: true, scanned: jobCount, visited: jobCount,
      cutoffSeconds: null, rotationsAttempted: jobCount, resumed: 0, failed: 0, waiting: jobCount,
      held: 0, deferred: 0, budgetExhausted: false, reopened: 0, recoveryDeferred: false });
    expect.soft(updates.update).toHaveBeenCalledTimes(jobCount);
    expect.soft(updates.update).toHaveBeenCalledWith({ qa_resume_due_at: expect.any(String) });
    for (const job of jobs) expect.soft(updates.eq).toHaveBeenCalledWith('id', job.id);
    expect.soft(updates.is).toHaveBeenCalledWith('qa_resume_due_at', null);
    expect.soft(updates.eq).toHaveBeenCalledWith('status', 'awaiting_qa');
    expect.soft(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    expect(assertCuratedLicenceAcceptedMock).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'error', phase: 'publishing', run: null, quarantined: false },
    { status: 'error', phase: 'installing', run: '123456789', quarantined: false },
    { status: 'error', phase: 'verifying', run: '123456789', quarantined: false },
    { status: 'error', phase: null, run: '123456789', quarantined: false },
    { status: 'failed', phase: 'publishing', run: '123456789', quarantined: false },
    { status: 'error', phase: 'publishing', run: '123456789', quarantined: true },
  ])('preserves actual failure and quarantine handling: %j', async ({ status, phase, run, quarantined }) => {
    const job = {
      id: 'failure-job', status: 'awaiting_qa', qa_candidate_id: 'failure-candidate',
      installer_sha256: 'B'.repeat(64), architecture: 'x64',
      package_config: { installerSha256: 'B'.repeat(64), architecture: 'x64' },
    };
    const updates = chain({ data: { id: job.id }, error: null });
    let reads = 0;
    createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
      if (table === 'packaging_jobs') return ++reads === 1 ? chain({ data: [job], error: null }) : updates;
      if (table === 'qa_candidates') return chain({ data: {
        id: 'failure-candidate', status, phase, github_run_id: run,
        failure_summary: 'Required verification failed', package_profile_sha256: 'A'.repeat(64),
      }, error: null });
      throw new Error(`Unexpected table ${table}`);
    }) });
    if (quarantined) getPackageCompatibilityBlockMock.mockResolvedValue({ code: 'failed_managed_lifecycle' });
    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));
    expect(await response.json()).toMatchObject({ resumed: 0, failed: 1, waiting: 0 });
    expect(updates.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'qa_failed', error_code: quarantined ? 'QA_PACKAGE_COMPATIBILITY_BLOCKED' : 'QA_FAILED_EXECUTION_PROFILE',
    }));
    expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledTimes(1);
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it.each([true, false].flatMap((localPackager) => [
    'installer_sha256', 'architecture', 'qa_candidate_id',
    'package_config->>installerSha256', 'package_config->>architecture', 'unchanged',
  ].map((field) => [localPackager, field] as const)))('only fails the observed payload with localPackager=%s and concurrent change=%s', async (localPackager, field) => {
    getFeatureFlagsMock.mockReturnValue({ localPackager });
    const store = jobStore({
      id: 'concurrent-job', status: 'awaiting_qa', qa_candidate_id: 'candidate-old',
      winget_id: 'Example.App', version: '1.0', architecture: 'x64',
      installer_sha256: 'A'.repeat(64), is_auto_update: true,
      package_config: { installerSha256: 'A'.repeat(64), architecture: 'x64' },
    });
    getPackageCompatibilityBlockMock.mockImplementation(async () => {
      const [column, key] = field.split('->>');
      if (field !== 'unchanged') {
        const value = field.includes('Sha256') || field === 'installer_sha256'
          ? 'B'.repeat(64) : field.includes('architecture') ? 'arm64' : 'candidate-new';
        if (key) (store.row[column] as Record<string, unknown>)[key] = value;
        else store.row[column] = value;
      }
      return { code: 'failed_managed_lifecycle' };
    });
    let jobReads = 0;
    createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
      if (table === 'packaging_jobs') return ++jobReads === 1
        ? chain({ data: [structuredClone(store.row)], error: null }) : store.updateQuery();
      if (table === 'qa_candidates') return chain({ data: { status: 'passed', package_profile_sha256: 'C'.repeat(64) }, error: null });
      throw new Error(`Unexpected table ${table}`);
    }) });
    const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
    const unchanged = field === 'unchanged';
    expect(await response.json()).toMatchObject({ resumed: 0, failed: unchanged ? 1 : 0 });
    expect(store.row.status).toBe(unchanged ? 'qa_failed' : 'awaiting_qa');
    if (unchanged) expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledOnce();
    else expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it.each([true, false])('checks and conditionally fails the row returned by a relink with localPackager=%s', async (localPackager) => {
    getFeatureFlagsMock.mockReturnValue({ localPackager });
    const store = jobStore({
      id: 'relinked-block', status: 'awaiting_qa', qa_candidate_id: 'candidate-old',
      winget_id: 'Example.App', version: '1.0', architecture: 'x64', installer_sha256: 'A'.repeat(64),
      package_config: { sourceType: 'winget', architecture: 'x64', installerSha256: 'A'.repeat(64) },
    });
    reconcileCatalogInstallerMock.mockImplementation(async (item) => ({
      item: { ...item, installerSha256: 'D'.repeat(64) }, trustedInstallers: [],
    }));
    ensureQaDemandMock.mockResolvedValue({
      state: 'passed', candidateId: 'candidate-new',
      identity: { executionProfileSha256: 'E'.repeat(64), presentationProfileSha256: 'F'.repeat(64) },
    });
    getPackageCompatibilityBlockMock.mockResolvedValue({ code: 'failed_managed_lifecycle' });
    let reads = 0;
    const client = { from: vi.fn((table: string) => {
      if (table === 'packaging_jobs') return ++reads === 1
        ? chain({ data: [structuredClone(store.row)], error: null }) : store.updateQuery();
      if (table === 'qa_candidates') return chain({ data: { status: 'superseded' }, error: null });
      throw new Error(`Unexpected table ${table}`);
    }) };
    createServerClientMock.mockReturnValue(client);
    const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
    expect(await response.json()).toMatchObject({ resumed: 0, failed: 1 });
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(client, {
      wingetId: 'Example.App', version: '1.0', architecture: 'x64', installerSha256: 'D'.repeat(64),
    });
    expect(store.writes[0].select).toHaveBeenCalledWith('qa_candidate_id, installer_sha256, architecture, package_config');
    expect(store.writes[1].eq).toHaveBeenCalledWith('qa_candidate_id', 'candidate-new');
    expect(store.row.status).toBe('qa_failed');
    expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledOnce();
  });

  it.each([
    ['hosted', 'valid'], ['maintenance', 'valid'], ['hosted', 'flagged skip'],
    ['hosted', 'job'], ['hosted', 'tenant'], ['hosted', 'hash'], ['maintenance', 'hash'],
    ['hosted', 'read error'], ['hosted', 'lost skip'], ['hosted', 'missing'], ['local', 'missing'],
    ['maintenance', 'missing'], ['continuity', 'missing'], ['hosted', 'refused'], ['maintenance', 'refused'],
  ])('checks active hold after gate: %s / %s', async (mode, kind) => {
    if (mode === 'maintenance') process.env.QA_MAINTENANCE_MODE = 'true';
    if (mode === 'continuity') process.env.QA_DEFERRED_CUSTOMER_UPLOADS_UNTIL = new Date(Date.now() + 60_000).toISOString();
    getFeatureFlagsMock.mockReturnValue({ localPackager: mode === 'local' });
    triggerPackagingWorkflowMock.mockResolvedValue({ runId: 4242 });
    dependencyResolverMock.mockResolvedValue([]);
    enforceQaGateMock.mockImplementation((await vi.importActual<typeof import('@/lib/qa/gate')>('@/lib/qa/gate')).enforceQaGate);
    securityHoldsMock.mockImplementation((await vi.importActual<typeof import('@/lib/qa/installer-security-holds')>('@/lib/qa/installer-security-holds')).loadInstallerSecurityHolds);
    const { job } = publicationJob();
    job.id = '10000000-0000-4000-8000-000000000001';
    job.execution_profile_sha256 = 'D'.repeat(64);
    const store = jobStore(job);
    const candidate = { id: job.qa_candidate_id, status: mode === 'continuity' ? 'running' : 'passed',
      enqueued_at: job.created_at, winget_id: job.winget_id, version: job.version,
      architecture: job.architecture, installer_sha256: job.installer_sha256, package_profile_sha256: job.execution_profile_sha256 };
    const malicious = kind === 'refused' || kind === 'flagged skip' ? 2 : 0;
    const receipt = { ...candidate, tested_version: job.version, outcome: 'Passed', virustotal_status: 'clean',
      virustotal_malicious: malicious, virustotal_suspicious: 0, virustotal_total_engines: 60 };
    const skip = { job_id: kind === 'job' ? '10000000-0000-4000-8000-000000000002' : job.id,
      tenant_id: kind === 'tenant' ? 'other' : job.tenant_id, winget_id: job.winget_id, version: job.version,
      installer_sha256: kind === 'hash' ? 'A'.repeat(64) : job.installer_sha256, skipped_at: new Date().toISOString() };
    let reads = 0;
    let skipReads = 0;
    createServerClientMock.mockReturnValue({ from: (table: string) => {
      if (table === 'packaging_jobs') return ++reads === 1 ? chain({ data: [structuredClone(store.row)], error: null }) : store.updateQuery();
      if (table === 'qa_candidates') return candidateQuery([candidate]);
      if (table === 'qa_package_results') {
        const query = candidateQuery([receipt]);
        query.gte = () => chain({ data: malicious ? receipt : null, error: null });
        return query;
      }
      if (table === 'qa_installer_security_holds') return chain({ data: [{ sha256: job.installer_sha256.toLowerCase(),
        malicious_verdicts: 2, next_check_at: new Date(Date.now() + 600_000).toISOString() }], error: null });
      if (table === 'qa_security_hold_skips') {
        skipReads++;
        return chain({ data: kind === 'missing' || kind === 'refused' || (kind === 'lost skip' && skipReads > 1) ? null : skip,
          error: kind === 'read error' ? { message: 'offline' } : null });
      }
      throw new Error('Unexpected table ' + table);
    } });
    await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
    if (kind === 'valid' || kind === 'flagged skip') {
      expect(store.row.status).toBe('packaging');
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledOnce();
      expect(skipReads).toBeGreaterThanOrEqual(2);
      return;
    }
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    if (kind === 'refused') {
      expect(store.row).toMatchObject({ status: 'failed', error_code: 'QA_SECURITY_FLAGGED_CURRENT_VERSION' });
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledOnce();
    } else {
      expect(store.row.status).toBe('awaiting_qa');
      expect(securityHoldsMock).toHaveBeenCalledWith(expect.anything(), [job.installer_sha256.toLowerCase()]);
      expect(enforceQaGateMock).toHaveBeenCalled();
      expect(skipReads).toBeGreaterThan(mode === 'continuity' ? 1 : 0);
    }
  });

  it.each([true, false])('checks the effective installer during maintenance with localPackager=%s', async localPackager => {
    process.env.QA_MAINTENANCE_MODE = 'true';
    getFeatureFlagsMock.mockReturnValue({ localPackager });
    const { job } = publicationJob();
    job.package_config.installerSha256 = 'C'.repeat(64);
    const store = jobStore(job);
    let reads = 0;
    createServerClientMock.mockReturnValue({ from: () => ++reads === 1
      ? chain({ data: [structuredClone(store.row)], error: null }) : store.updateQuery() });
    const hash = (localPackager ? job.installer_sha256 : job.package_config.installerSha256).toLowerCase();
    securityHoldsMock.mockResolvedValue(new Map([[hash, { nextCheckAt: new Date(Date.now() + 600_000).toISOString(), malicious: 1 }]]));
    const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
    expect(await response.json()).toMatchObject({ held: 1, resumed: 0 });
    expect(securityHoldsMock).toHaveBeenCalledWith(expect.anything(), [hash]);
    expect(store.row.status).toBe('awaiting_qa');
    expect(enforceQaGateMock).toHaveBeenCalledOnce();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('uses SQL null filters for absent observed identity values', async () => {
    process.env.QA_MAINTENANCE_MODE = 'true';
    const store = jobStore({ id: 'null-identity', status: 'awaiting_qa', winget_id: 'Example.App', version: '1.0' });
    getPackageCompatibilityBlockMock.mockResolvedValue({ code: 'failed_managed_lifecycle' });
    let reads = 0;
    createServerClientMock.mockReturnValue({ from: vi.fn(() => ++reads === 1
      ? chain({ data: [structuredClone(store.row)], error: null }) : store.updateQuery()) });
    const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
    expect(await response.json()).toMatchObject({ resumed: 0, failed: 1 });
    for (const column of ['qa_candidate_id', 'installer_sha256', 'architecture', 'package_config->>installerSha256', 'package_config->>architecture']) {
      expect(store.writes[0].is).toHaveBeenCalledWith(column, null);
      expect(store.writes[0].eq).not.toHaveBeenCalledWith(column, null);
    }
  });

  it.each([
    ['passed', true, false], ['passed', false, false],
    ['deferred', true, false], ['deferred', false, false],
    ['maintenance', true, false], ['maintenance', false, false],
    ['passed', true, true], ['passed', false, true],
    ['passed', true, false, false],
  ])('refuses a quarantined %s job with localPackager=%s and autoUpdate=%s', async (mode, localPackager, autoUpdate, rowUpdated = true) => {
    if (mode === 'deferred') {
      process.env.QA_DEFERRED_CUSTOMER_UPLOADS_UNTIL = new Date(Date.now() + 60_000).toISOString();
    }
    if (mode === 'maintenance') process.env.QA_MAINTENANCE_MODE = 'true';
    getFeatureFlagsMock.mockReturnValue({ localPackager });
    getPackageCompatibilityBlockMock.mockResolvedValue({ code: 'failed_managed_lifecycle' });
    const job = {
      id: 'blocked-job', tenant_id: 'tenant-1', qa_candidate_id: 'candidate-1',
      winget_id: 'Example.App', version: '1.0', architecture: 'x86',
      installer_sha256: 'A'.repeat(64), is_auto_update: autoUpdate,
      package_config: { architecture: 'x64', installerSha256: 'B'.repeat(64) },
    };
    const update = chain({ data: rowUpdated ? { id: job.id } : null, error: null });
    let packagingCalls = 0;
    const client = { from: vi.fn((table: string) => {
      if (table === 'packaging_jobs') return ++packagingCalls === 1
        ? chain({ data: [job], error: null }) : update;
      if (table === 'qa_candidates') return chain({ data: {
        id: 'candidate-1', status: mode === 'deferred' ? 'queued' : 'passed',
        package_profile_sha256: 'C'.repeat(64), failure_summary: null,
      }, error: null });
      if (table === 'qa_package_results') return chain({ data: { outcome: 'Passed' }, error: null });
      throw new Error(`Unexpected table ${table}`);
    }) };
    createServerClientMock.mockReturnValue(client);
    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));
    expect(await response.json()).toMatchObject({ resumed: 0, failed: rowUpdated ? 1 : 0 });
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(client, {
      wingetId: 'Example.App', version: '1.0', architecture: localPackager ? 'x86' : 'x64',
      installerSha256: (localPackager ? 'A' : 'B').repeat(64),
    });
    expect(update.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'qa_failed', status_message: PACKAGE_VERSION_UNAVAILABLE_MESSAGE,
      error_message: PACKAGE_VERSION_UNAVAILABLE_MESSAGE,
    }));
    expect(update.eq).toHaveBeenCalledWith('status', 'awaiting_qa');
    expect(update.update).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'queued' }));
    expect(update.update).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'packaging' }));
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    expect(assertCuratedLicenceAcceptedMock).not.toHaveBeenCalled();
    if (rowUpdated) {
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledWith(job.id, 'failed', PACKAGE_VERSION_UNAVAILABLE_MESSAGE);
    } else {
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    }
  });

  it('holds an unverified compatibility lookup while releasing an unrelated verified job', async () => {
    getPackageCompatibilityBlockMock.mockRejectedValueOnce(new Error('lookup unavailable')).mockResolvedValueOnce(null);
    const jobs = ['unverified', 'verified'].map((id) => ({
      tenant_id: 'tenant-1',
      id, qa_candidate_id: id, winget_id: 'Example.App', version: '1.0',
      architecture: 'x64', installer_sha256: 'A'.repeat(64), package_config: {},
    }));
    const update = chain({ data: { id: 'verified' }, error: null });
    const waitingUpdate = chain({ data: null, error: null });
    let packagingCalls = 0;
    createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
      if (table === 'packaging_jobs') {
        packagingCalls++;
        return packagingCalls === 1 ? chain({ data: jobs, error: null })
          : packagingCalls === 2 ? update : waitingUpdate;
      }
      if (table === 'qa_candidates') return chain({ data: { status: 'passed', package_profile_sha256: 'C'.repeat(64) }, error: null });
      if (table === 'qa_package_results') return chain({ data: { outcome: 'Passed' }, error: null });
      throw new Error(`Unexpected table ${table}`);
    }) });
    const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
    expect(await response.json()).toMatchObject({ resumed: 1, failed: 0, waiting: 1 });
    expect(update.eq).toHaveBeenCalledWith('id', 'verified');
    expect(update.eq).not.toHaveBeenCalledWith('id', 'unverified');
    expect(waitingUpdate.eq).toHaveBeenCalledWith('id', 'unverified');
    expect(waitingUpdate.is).toHaveBeenCalledWith('qa_resume_due_at', null);
    expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
  });

  it('atomically releases a waiting local-packager job after an exact QA pass', async () => {
    const job = {
      tenant_id: 'tenant-1', id: 'job-1',
      installer_sha256: 'A'.repeat(64),
      qa_candidate_id: 'candidate-1',
      execution_profile_sha256: 'A'.repeat(64),
      created_at: '2026-08-09T12:00:00Z',
    };
    const packagingUpdate = chain({ data: { tenant_id: 'tenant-1', id: 'job-1' }, error: null });
    const client = {
      from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') {
          if (client.from.mock.calls.filter(([name]) => name === 'packaging_jobs').length === 1) {
            return chain({ data: [job], error: null });
          }
          return packagingUpdate;
        }
        if (table === 'qa_candidates') {
          return chain({
            data: {
              id: 'candidate-1',
              status: 'passed',
              failure_summary: null,
              package_profile_sha256: 'A'.repeat(64),
            },
            error: null,
          });
        }
        if (table === 'qa_package_results') {
          return chain({ data: { outcome: 'Passed' }, error: null });
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    };
    createServerClientMock.mockReturnValue(client);

    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ resumed: 1, failed: 0, waiting: 0 });
    expect(packagingUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'queued',
      qa_completed_at: expect.any(String),
    }));
    expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
  });

  it('releases an existing customer upload while its queued QA lifecycle remains deferred', async () => {
    process.env.QA_DEFERRED_CUSTOMER_UPLOADS_UNTIL = new Date(
      Date.now() + 7 * 24 * 60 * 60 * 1000
    ).toISOString();
    getFeatureFlagsMock.mockReturnValue({ localPackager: false });
    triggerPackagingWorkflowMock.mockResolvedValue({
      runId: 123,
      runUrl: 'https://example.test/run/123',
    });
    const job = {
      id: 'job-deferred-customer',
      infrastructure_retry_count: 1,
      infrastructure_retry_run_id: '42',
      tenant_id: 'tenant-1',
      qa_candidate_id: 'candidate-queued',
      created_at: '2026-09-01T12:00:00Z',
      winget_id: 'Example.App',
      display_name: 'Example App',
      publisher: 'Example',
      version: '1.0.0',
      architecture: 'x64',
      installer_url: 'https://example.test/installer.exe',
      installer_sha256: 'A'.repeat(64),
      installer_type: 'exe',
      install_command: 'installer.exe /silent',
      uninstall_command: 'installer.exe /uninstall /silent',
      install_scope: 'machine',
      package_config: {
        sourceType: 'winget',
        displayName: 'Example App',
        publisher: 'Example',
        architecture: 'x64',
        installerUrl: 'https://example.test/installer.exe',
        installerSha256: 'A'.repeat(64),
        installerType: 'exe',
        installCommand: 'installer.exe /silent',
        uninstallCommand: 'installer.exe /uninstall /silent',
      },
      is_auto_update: false,
    };
    const claimUpdate = chain({ data: { id: job.id }, error: null });
    const provenanceUpdate = chain({ data: null, error: null });
    let packagingCall = 0;
    const client = {
      from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') {
          packagingCall++;
          if (packagingCall === 1) return chain({ data: [job], error: null });
          if (packagingCall === 2) return claimUpdate;
          return provenanceUpdate;
        }
        if (table === 'qa_candidates') {
          return candidateQuery([{
            winget_id: job.winget_id, version: job.version, architecture: job.architecture,
            installer_sha256: job.installer_sha256, enqueued_at: job.created_at,
            id: 'candidate-queued', status: 'queued', failure_summary: null, package_profile_sha256: 'B'.repeat(64),
          }]);
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    };
    createServerClientMock.mockReturnValue(client);

    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ resumed: 1, failed: 0, waiting: 0 });
    expect(claimUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'packaging',
      status_message: 'Preparing deployment while installation validation remains scheduled',
      qa_completed_at: null,
    }));
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
    for (const update of [claimUpdate.update, provenanceUpdate.update]) {
      for (const [patch] of update.mock.calls) {
        expect(patch).not.toHaveProperty('infrastructure_retry_count');
        expect(patch).not.toHaveProperty('infrastructure_retry_run_id');
      }
    }
  });

  it.each(['winget', 'curated'])('resumes %s uploads in maintenance with the appropriate QA override', async sourceType => {
    process.env.QA_MAINTENANCE_MODE = 'true';
    getFeatureFlagsMock.mockReturnValue({ localPackager: false });
    triggerPackagingWorkflowMock.mockResolvedValue({
      runId: 123,
      runUrl: 'https://example.test/run/123',
    });
    const job = {
      id: 'job-deferred-customer',
      tenant_id: 'tenant-1',
      qa_candidate_id: 'candidate-queued',
      created_at: '2026-09-01T12:00:00Z',
      winget_id: sourceType === 'curated' ? CURATED_APPS[0].packageId : 'Example.App',
      display_name: 'Example App',
      publisher: 'Example',
      version: '1.0.0',
      architecture: 'x64',
      installer_url: 'https://example.test/installer.exe',
      installer_sha256: 'A'.repeat(64),
      installer_type: 'exe',
      install_command: 'installer.exe /silent',
      uninstall_command: 'installer.exe /uninstall /silent',
      install_scope: 'machine',
      package_config: {
        sourceType,
        ...(sourceType === 'curated' && { curatedReleaseId: 'approved' }),
        displayName: 'Example App',
        publisher: 'Example',
        architecture: 'x64',
        installerUrl: 'https://example.test/installer.exe',
        installerSha256: 'A'.repeat(64),
        installerType: 'exe',
        installCommand: 'installer.exe /silent',
        uninstallCommand: 'installer.exe /uninstall /silent',
      },
      is_auto_update: false,
    };
    const claimUpdate = chain({ data: { id: job.id }, error: null });
    const provenanceUpdate = chain({ data: null, error: null });
    let packagingCall = 0;
    const client = {
      from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') {
          packagingCall++;
          if (packagingCall === 1) return chain({ data: [job], error: null });
          if (packagingCall === 2) return claimUpdate;
          return provenanceUpdate;
        }
        if (table === 'qa_candidates') {
          return chain({
            data: {
              id: 'candidate-queued',
              status: 'queued',
              failure_summary: null,
              package_profile_sha256: 'B'.repeat(64),
            },
            error: null,
          });
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    };
    createServerClientMock.mockReturnValue(client);

    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ resumed: 1, failed: 0, waiting: 0 });
    expect(claimUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'packaging',
      status_message: 'Preparing deployment',
      qa_completed_at: null,
    }));
    const gate = { sourceType, qaOverride: sourceType !== 'curated',
      ...(sourceType === 'curated' && { curatedReleaseId: 'approved' }) };
    expect(enforceQaGateMock).toHaveBeenCalledWith(expect.objectContaining(gate));
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(expect.objectContaining(gate), undefined, undefined);
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
    expect(client.from).not.toHaveBeenCalledWith('qa_candidates');
  });

  it('keeps automatic updates waiting during customer continuity and maintenance', async () => {
    process.env.QA_MAINTENANCE_MODE = 'true';
    process.env.QA_DEFERRED_CUSTOMER_UPLOADS_UNTIL = new Date(
      Date.now() + 7 * 24 * 60 * 60 * 1000
    ).toISOString();
    const job = {
      tenant_id: 'tenant-1', id: 'job-auto-update',
      qa_candidate_id: 'candidate-queued',
      created_at: '2026-09-01T12:00:00Z',
      is_auto_update: true,
    };
    const client = {
      from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') return chain({ data: [job], error: null });
        if (table === 'qa_candidates') {
          return chain({
            data: {
              id: 'candidate-queued',
              status: 'queued',
              failure_summary: null,
              package_profile_sha256: 'B'.repeat(64),
            },
            error: null,
          });
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    };
    createServerClientMock.mockReturnValue(client);

    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));
    const body = await response.json();

    expect(body).toMatchObject({ resumed: 0, failed: 0, waiting: 1 });
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it.each(['Installer remained interactive.', null, '', '   '])('records the failed candidate reason in both customer fields: %s', async (summary) => {
    const reason = summary?.trim() || 'The required installation test could not complete.';
    const job = {
      tenant_id: 'tenant-1', id: 'job-failed-qa',
      qa_candidate_id: 'candidate-failed',
      execution_profile_sha256: 'A'.repeat(64),
      created_at: '2026-08-09T12:00:00Z',
    };
    const packagingUpdate = chain({ data: { id: job.id }, error: null });
    const client = {
      from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') {
          if (client.from.mock.calls.filter(([name]) => name === 'packaging_jobs').length === 1) {
            return chain({ data: [job], error: null });
          }
          return packagingUpdate;
        }
        if (table === 'qa_candidates') {
          return chain({
            data: {
              id: 'candidate-failed',
              status: 'failed',
              failure_summary: summary,
              package_profile_sha256: 'A'.repeat(64),
            },
            error: null,
          });
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    };
    createServerClientMock.mockReturnValue(client);

    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ resumed: 0, failed: 1, waiting: 0 });
    expect(packagingUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'qa_failed',
      status_message: reason,
      error_message: reason,
    }));
    expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledWith(
      job.id,
      'failed',
      reason
    );
  });

  it.each([true, false])('rebuilds a catalog-version-superseded exact QA profile when relink matches=%s', async (matches) => {
    const job = {
      tenant_id: 'tenant-1', id: 'job-superseded',
      qa_candidate_id: 'candidate-old',
      execution_profile_sha256: 'A'.repeat(64),
      status_message: SLOW_INSTALLER_MESSAGE,
      created_at: '2026-08-09T12:00:00Z',
      winget_id: 'Example.App',
      display_name: 'Example App',
      publisher: 'Example',
      version: '2.0.0',
      architecture: 'x64',
      installer_url: 'https://example.test/installer.msi',
      installer_sha256: 'C'.repeat(64),
      installer_type: 'wix',
      install_command: 'msiexec /i installer.msi /qn',
      uninstall_command: 'msiexec /x {11111111-1111-1111-1111-111111111111} /qn',
      install_scope: 'machine',
      package_config: { psadtConfig: {}, detectionRules: [] },
      is_auto_update: false,
    };
    ensureQaDemandMock.mockResolvedValue({
      state: 'waiting',
      candidateId: 'candidate-current',
      identity: {
        executionProfileSha256: 'B'.repeat(64),
        presentationProfileSha256: 'D'.repeat(64),
      },
    });
    const relinkUpdate = chain({ data: matches ? { ...job, qa_candidate_id: 'candidate-current' } : null, error: null });
    let packagingCall = 0;
    const client = {
      from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') {
          packagingCall++;
          if (packagingCall === 1) return chain({ data: [job], error: null });
          return relinkUpdate;
        }
        if (table === 'qa_candidates') {
          return chain({
            data: {
              id: 'candidate-old',
              status: 'superseded',
              failure_summary: 'Superseded before dispatch: catalog-version-changed.',
              package_profile_sha256: 'A'.repeat(64),
            },
            error: null,
          });
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    };
    createServerClientMock.mockReturnValue(client);

    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ resumed: 0, failed: 0, waiting: matches ? 1 : 0 });
    if (!matches) {
      expect(getPackageCompatibilityBlockMock).not.toHaveBeenCalled();
      expect(packagingCall).toBe(3);
      expect(relinkUpdate.update).toHaveBeenLastCalledWith({ qa_resume_due_at: expect.any(String) });
      expect(relinkUpdate.is).toHaveBeenCalledWith('qa_resume_due_at', null);
    }
    expect(ensureQaDemandMock).toHaveBeenCalledWith(client, expect.objectContaining({
      wingetId: 'Example.App',
      priority: QA_PRIORITY_CUSTOMER,
      demandSource: 'customer',
    }));
    expect(relinkUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      qa_candidate_id: 'candidate-current',
      status_message: 'Waiting for installation validation before deployment',
      execution_profile_sha256: 'B'.repeat(64),
      presentation_profile_sha256: 'D'.repeat(64),
    }));
  });

  it.each([false, true])('refreshes trusted manifest switches and checks the refreshed payload block=%s', async (blocked) => {
    const oldCommand = 'msiexec /i Macabacus-9.9.2.msi /qn /norestart';
    const refreshedCommand =
      'msiexec /i Macabacus-9.9.2.msi /qn /norestart OFFICE2016X64FOUND=1 EULA=1 ALLUSERS=1';
    const job = {
      tenant_id: 'tenant-1', id: 'job-stale-manifest-command',
      qa_candidate_id: 'candidate-stale-toolchain',
      execution_profile_sha256: 'A'.repeat(64),
      status_message: 'Waiting',
      created_at: '2026-08-28T20:00:00Z',
      winget_id: 'Macabacus.Macabacus',
      display_name: 'Macabacus',
      publisher: 'Macabacus',
      version: '9.9.2',
      architecture: 'x64',
      installer_url: 'https://example.test/Macabacus-9.9.2.msi',
      installer_sha256: 'C'.repeat(64),
      installer_type: 'wix',
      install_command: oldCommand,
      uninstall_command: 'msiexec /x {11111111-1111-1111-1111-111111111111} /qn',
      install_scope: 'machine',
      package_config: {
        wingetId: 'Macabacus.Macabacus',
        displayName: 'Macabacus',
        publisher: 'Macabacus',
        version: '9.9.2',
        architecture: 'x64',
        installerUrl: 'https://example.test/Macabacus-9.9.2.msi',
        installerSha256: 'C'.repeat(64),
        installerType: 'wix',
        installCommand: oldCommand,
        uninstallCommand: 'msiexec /x {11111111-1111-1111-1111-111111111111} /qn',
        installScope: 'machine',
        sourceType: 'winget',
        psadtConfig: {},
        detectionRules: [],
      },
      is_auto_update: false,
    };
    reconcileCatalogInstallerMock.mockResolvedValue({
      item: {
        ...job.package_config,
        installCommand: refreshedCommand,
        installerSha256: 'D'.repeat(64),
      },
      trustedInstallers: [],
    });
    ensureQaDemandMock.mockResolvedValue({
      state: 'waiting',
      candidateId: 'candidate-current-manifest',
      identity: {
        executionProfileSha256: 'B'.repeat(64),
        presentationProfileSha256: 'D'.repeat(64),
      },
    });
    getPackageCompatibilityBlockMock.mockResolvedValue(blocked ? { code: 'failed_managed_lifecycle' } : null);
    const relinkUpdate = chain({ data: {
      ...job, qa_candidate_id: 'candidate-current-manifest', installer_sha256: 'D'.repeat(64),
      package_config: { ...job.package_config, installerSha256: 'D'.repeat(64) },
    }, error: null });
    let packagingCall = 0;
    const client = {
      from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') {
          packagingCall++;
          if (packagingCall === 1) return chain({ data: [job], error: null });
          return relinkUpdate;
        }
        if (table === 'qa_candidates') {
          return chain({
            data: {
              id: 'candidate-stale-toolchain',
              status: 'superseded',
              failure_summary: null,
              package_profile_sha256: 'A'.repeat(64),
            },
            error: null,
          });
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    };
    createServerClientMock.mockReturnValue(client);

    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ resumed: 0, failed: blocked ? 1 : 0, waiting: blocked ? 0 : 1 });
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(client, {
      wingetId: job.winget_id, version: job.version, architecture: job.architecture,
      installerSha256: 'D'.repeat(64),
    });
    expect(reconcileCatalogInstallerMock).toHaveBeenCalledWith(expect.objectContaining({
      wingetId: 'Macabacus.Macabacus',
      version: '9.9.2',
      installCommand: oldCommand,
    }));
    expect(ensureQaDemandMock).toHaveBeenCalledWith(client, expect.objectContaining({
      silentSwitches: '/qn /norestart OFFICE2016X64FOUND=1 EULA=1 ALLUSERS=1',
    }));
    expect(relinkUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      qa_candidate_id: 'candidate-current-manifest',
      install_command: refreshedCommand,
      package_config: expect.objectContaining({ installCommand: refreshedCommand }),
    }));
  });

  it.each([
    [true, 2050, 'auto_update'],
    [false, 2100, 'customer'],
  ])('rebuilds an unlinked waiting job with is_auto_update=%s', async (isAutoUpdate, priority, demandSource) => {
    const job = {
      tenant_id: 'tenant-1', id: 'job-unlinked',
      qa_candidate_id: null,
      execution_profile_sha256: 'A'.repeat(64),
      status_message: 'Testing the app installation before upload',
      created_at: '2026-08-09T12:00:00Z',
      winget_id: 'Example.Legacy',
      display_name: 'Example Legacy',
      publisher: 'Example',
      version: '2.0.0',
      architecture: 'x64',
      installer_url: 'https://example.test/installer.exe',
      installer_sha256: 'C'.repeat(64),
      installer_type: 'exe',
      install_command: 'installer.exe /silent',
      uninstall_command: 'installer.exe /uninstall',
      install_scope: 'machine',
      package_config: { psadtConfig: {}, detectionRules: [] },
      is_auto_update: isAutoUpdate,
    };
    ensureQaDemandMock.mockResolvedValue({
      state: 'waiting',
      candidateId: 'candidate-recovered',
      identity: {
        executionProfileSha256: 'B'.repeat(64),
        presentationProfileSha256: 'D'.repeat(64),
      },
    });
    const relinkUpdate = chain({ data: { ...job, qa_candidate_id: 'candidate-recovered' }, error: null });
    let packagingCall = 0;
    const client = {
      from: vi.fn((table: string) => {
        if (table === 'qa_candidates') return candidateQuery([
          { id: 'candidate-recovered', status: 'queued' },
        ]);
        if (table !== 'packaging_jobs') throw new Error(`Unexpected table ${table}`);
        packagingCall++;
        if (packagingCall === 1) return chain({ data: [job], error: null });
        return relinkUpdate;
      }),
    };
    createServerClientMock.mockReturnValue(client);

    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ resumed: 0, failed: 0, waiting: 1 });
    expect(ensureQaDemandMock).toHaveBeenCalledWith(client, expect.objectContaining({
      wingetId: 'Example.Legacy',
      priority,
      demandSource,
    }));
    expect(relinkUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      qa_candidate_id: 'candidate-recovered',
      execution_profile_sha256: 'B'.repeat(64),
      presentation_profile_sha256: 'D'.repeat(64),
    }));
    expect(client.from).toHaveBeenCalledWith('qa_candidates');
  });

  it.each(['missing', 'superseded'].flatMap((prior) =>
    ['publishing', 'queued', 'missing'].map((current) => ({ prior, current }))))(
    'checks actual candidate after relinking during continuity: %j', async ({ prior, current }) => {
    triggerPackagingWorkflowMock.mockResolvedValue({ runId: 4242 });
    process.env.QA_DEFERRED_CUSTOMER_UPLOADS_UNTIL = new Date(Date.now() + 60_000).toISOString();
    getFeatureFlagsMock.mockReturnValue({ localPackager: false });
    const job = {
      id: 'job-relinked-publication', status: 'awaiting_qa', tenant_id: 'tenant-1',
      qa_candidate_id: prior === 'missing' ? null : 'old-candidate',
      winget_id: 'Example.App', version: '1.0.0', architecture: 'x64',
      installer_sha256: 'B'.repeat(64), is_auto_update: false,
      installer_url: 'https://example.test/installer.exe', installer_type: 'exe',
      package_config: { sourceType: 'custom', psadtConfig: {}, detectionRules: [] },
    };
    ensureQaDemandMock.mockResolvedValue({ state: 'waiting', candidateId: 'publication-candidate',
      identity: { executionProfileSha256: 'A'.repeat(64), presentationProfileSha256: 'C'.repeat(64) } });
    const store = jobStore(job);
    let reads = 0;
    createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
      if (table === 'packaging_jobs') return ++reads === 1
        ? chain({ data: [structuredClone(job)], error: null }) : store.updateQuery();
      if (table === 'qa_candidates') return candidateQuery([
        { id: 'old-candidate', status: 'superseded' },
        ...(current === 'missing' ? [] : [{ id: 'publication-candidate',
          winget_id: job.winget_id, version: job.version, architecture: job.architecture,
          installer_sha256: job.installer_sha256, enqueued_at: '2026-12-01T10:00:00Z',
          status: current === 'publishing' ? 'error' : 'queued',
          phase: current === 'publishing' ? 'publishing' : null,
          github_run_id: current === 'publishing' ? '123456789' : null,
          package_profile_sha256: 'A'.repeat(64) }]),
      ]);
      throw new Error(`Unexpected table ${table}`);
    }) });
    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));
    const released = current === 'queued';
    expect(await response.json()).toMatchObject({ success: true, scanned: 1,
      resumed: released ? 1 : 0, failed: 0, waiting: released ? 0 : 1,
      held: 0, deferred: 0, budgetExhausted: false, reopened: 0, recoveryDeferred: false });
    expect(store.row.qa_candidate_id).toBe('publication-candidate');
    expect(store.row.status).toBe(released ? 'packaging' : 'awaiting_qa');
    if (!released) expect(store.row.status_message)
      .toBe('Waiting for installation validation before deployment');
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(released ? 1 : 0);
    expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    expect(assertCuratedLicenceAcceptedMock).not.toHaveBeenCalled();
    expect(store.writes).toHaveLength(released ? 4 : 2);
    if (released) expect(store.row.qa_resume_due_at).toBeUndefined();
    else expect(store.row.qa_resume_due_at).toEqual(expect.any(String));
    expect(findPendingApprovalBlocksMock).toHaveBeenCalledTimes(released ? 1 : 0);
    if (released) expect(findPendingApprovalBlocksMock.mock.invocationCallOrder[0])
      .toBeLessThan(triggerPackagingWorkflowMock.mock.invocationCallOrder[0]);
  });

  it('records an unlinked architecture refusal without a failed QA claim', async () => {
    const job = { id: 'architecture-refused', status: 'awaiting_qa', tenant_id: 'tenant-fake',
      qa_candidate_id: null, winget_id: 'Example.App', version: '1.0', architecture: 'arm64',
      installer_sha256: 'A'.repeat(64), installer_url: 'https://example.test/setup.exe',
      execution_profile_sha256: 'B'.repeat(64), package_config: { sourceType: 'winget', architecture: 'arm64', installerSha256: 'A'.repeat(64) } };
    const store = jobStore(job); let reads = 0;
    ensureQaDemandMock.mockResolvedValueOnce({ state: 'failed', candidateId: null,
      identity: { executionProfileSha256: 'B'.repeat(64) }, failureSummary: 'This app is not currently available for deployment.' });
    createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
      if (table === 'packaging_jobs') return ++reads === 1 ? chain({ data: [structuredClone(store.row)], error: null }) : store.updateQuery();
      if (table === 'qa_candidates') return candidateQuery([]);
      throw new Error('Unexpected table ' + table);
    }) });
    const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
    expect(await response.json()).toMatchObject({ resumed: 0, failed: 1 });
    expect(store.row).toMatchObject({ status: 'failed', error_code: 'ARCHITECTURE_UNAVAILABLE', error_category: 'validation', qa_completed_at: null });
    expect(store.writes.at(-1)!.eq).toHaveBeenCalledWith('status', 'awaiting_qa');
    expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledWith(job.id, 'failed', 'This app is not currently available for deployment.');
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('links unlinked customer jobs to one exact QA candidate when only an older profile passed', async () => {
    ensureQaDemandMock.mockImplementationOnce(ensureQaDemand).mockImplementationOnce(ensureQaDemand);
    const dependencies: PackagedWingetDependency[] = [{
      packageIdentifier: 'Vendor.Prerequisite', version: '1.0', architecture: 'x64',
      installerUrl: 'https://example.test/dependency.exe', installerSha256: 'C'.repeat(64),
      installerType: 'exe', silentArgs: '/quiet', successCodes: [0],
      rebootCodes: [3010], fileName: 'dependency.exe', order: 1, depth: 1,
    }];
    dependencyResolverMock.mockResolvedValueOnce(dependencies).mockResolvedValueOnce(dependencies);
    const job = {
      id: 'unlinked-job', winget_id: 'Vendor.App', version: '1.0', status: 'awaiting_qa',
      display_name: 'Vendor App', publisher: 'Vendor', is_auto_update: false,
      qa_candidate_id: null, qa_resume_due_at: null, architecture: 'x64',
      installer_url: 'https://example.test/app.exe', installer_sha256: 'B'.repeat(64),
      installer_type: 'exe', install_command: '/S', install_scope: 'machine',
      package_config: { sourceType: 'winget', architecture: 'x64', installCommand: '/S' },
      execution_profile_sha256: '',
    };
    const inputs = buildStoredJobWorkflowInputs(job as never, job.package_config as never, {
      callbackUrl: 'https://example.test/api/package/callback', qaOverride: false, sanitizeAssignments: false,
    });
    const profileInput = { ...inputs, psadtConfig: JSON.stringify(QA_DEPLOYMENT_TEST_PSADT_CONFIG) };
    const oldProfile = buildQaPackageIdentityFromWorkflowInput({ ...profileInput, packageDependencies: [] });
    const currentProfile = buildQaPackageIdentityFromWorkflowInput({
      ...profileInput, packageDependencies: dependencies,
    });
    job.execution_profile_sha256 = currentProfile.executionProfileSha256;
    const payload = {
      winget_id: job.winget_id, architecture: job.architecture, installer_sha256: job.installer_sha256,
    };
    const oldResult = {
      ...payload, tested_version: job.version, outcome: 'Passed',
      package_profile_sha256: oldProfile.executionProfileSha256,
    };
    const candidates: Record<string, unknown>[] = [{
      ...payload, version: job.version, id: 'old-candidate', status: 'passed',
      package_profile_sha256: oldProfile.executionProfileSha256,
    }];
    const rpc = vi.fn(async (_name: string, { p_candidate }: { p_candidate: Record<string, unknown> }) => {
      const candidate = { ...p_candidate, id: 'current-candidate' };
      candidates.push(candidate);
      return { data: { outcome: 'inserted', candidate }, error: null };
    });

    for (const id of [job.id, 'second-unlinked-job']) {
      const store = jobStore({ ...job, id });
      let readingJobs = true;
      createServerClientMock.mockReturnValue({ rpc, from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') {
          if (!readingJobs) return store.updateQuery();
          readingJobs = false;
          return chain({ data: [structuredClone(store.row)], error: null });
        }
        if (table === 'qa_candidates') return candidateQuery(candidates);
        if (table === 'qa_package_results') return candidateQuery([oldResult]);
        if (table === 'package_eligibility_blocks') return chain({ data: [], error: null });
        if (table === 'catalog_file_reputation') return chain({ data: [{
          sha256: dependencies[0].installerSha256.toLowerCase(), status: 'found',
          malicious: 0, suspicious: 0, total_engines: 72, engine_count_version: 2,
          checked_at: new Date(Date.now() - 8 * 86_400_000).toISOString(),
          analyzed_at: new Date(Date.now() - 8 * 86_400_000).toISOString(),
          retry_after: new Date(Date.now() - 86_400_000).toISOString(),
        }], error: null });
        throw new Error(`Unexpected table ${table}`);
      }) });
      const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
        headers: { authorization: 'Bearer secret' },
      }));
      expect(await response.json()).toMatchObject({ waiting: 1, resumed: 0, failed: 0 });
      expect({ candidateId: store.row.qa_candidate_id, enqueued: rpc.mock.calls.length }).toEqual({
        candidateId: 'current-candidate', enqueued: 1,
      });
      expect(store.row.status).toBe('awaiting_qa');
    }

    expect(rpc).toHaveBeenCalledWith('insert_qa_candidate_if_absent', { p_candidate: expect.objectContaining({
      ...payload, version: job.version, package_profile_sha256: currentProfile.executionProfileSha256,
      status: 'queued', priority: QA_PRIORITY_CUSTOMER, demand_source: 'customer',
    }) });
    expect(enforceQaGateMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('releases an unlinked upload immediately when its exact execution profile already passed QA', async () => {
    const job = {
      tenant_id: 'tenant-1', id: 'job-already-passed',
      qa_candidate_id: null,
      execution_profile_sha256: 'A'.repeat(64),
      status_message: 'Testing the app installation before upload',
      created_at: '2026-08-09T12:00:00Z',
      winget_id: 'Google.Chrome',
      display_name: 'Google Chrome',
      publisher: 'Google',
      version: '151.0.7922.109',
      architecture: 'x64',
      installer_url: 'https://example.test/chrome.msi',
      installer_sha256: 'C'.repeat(64),
      installer_type: 'wix',
      install_command: 'msiexec /i chrome.msi /qn',
      uninstall_command: 'msiexec /x {11111111-1111-1111-1111-111111111111} /qn',
      install_scope: 'machine',
      package_config: { psadtConfig: { deployMode: 'Interactive' }, detectionRules: [] },
      is_auto_update: false,
    };
    ensureQaDemandMock.mockResolvedValue({
      state: 'passed',
      candidateId: null,
      identity: {
        executionProfileSha256: job.execution_profile_sha256,
        presentationProfileSha256: 'D'.repeat(64),
      },
    });
    const relinkUpdate = chain({ data: job, error: null });
    const claimUpdate = chain({ data: { id: job.id }, error: null });
    let packagingCall = 0;
    const client = {
      from: vi.fn((table: string) => {
        if (table !== 'packaging_jobs') throw new Error(`Unexpected table ${table}`);
        packagingCall++;
        if (packagingCall === 1) return chain({ data: [job], error: null });
        if (packagingCall === 2) return relinkUpdate;
        return claimUpdate;
      }),
    };
    createServerClientMock.mockReturnValue(client);

    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ resumed: 1, failed: 0, waiting: 0 });
    expect(ensureQaDemandMock).toHaveBeenCalledWith(client, expect.objectContaining({ requireExactProfile: true }));
    expect(claimUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'queued',
      qa_completed_at: expect.any(String),
    }));
    expect(client.from).not.toHaveBeenCalledWith('qa_candidates');
    expect(client.from).not.toHaveBeenCalledWith('qa_package_results');
  });

  describe('dispatch preflight retry', () => {
    function setup() {
      getFeatureFlagsMock.mockReturnValue({ localPackager: false });
      const store = jobStore({
        id: 'retry-job', tenant_id: 'tenant-test', status: 'awaiting_qa', updated_at: 'revision',
        winget_id: 'Example.App', display_name: 'Example App', version: '1.0',
        installer_type: 'exe', install_command: 'installer.exe /silent',
        installer_url: 'https://example.test/installer.exe',
        qa_candidate_id: 'passed-candidate', execution_profile_sha256: 'B'.repeat(64),
        installer_sha256: 'A'.repeat(64), architecture: 'x64', github_run_id: null, callback_run_id: null,
        qa_completed_at: '2026-10-01T00:00:00Z', packaging_started_at: null,
        error_details: null,
        package_config: { installerSha256: 'A'.repeat(64), architecture: 'x64' },
      });
      let reading = true;
      createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') {
          if (reading) { reading = false; return chain({ data: [structuredClone(store.row)], error: null }); }
          const query = store.updateQuery();
          const select = query.select;
          query.select = (columns: string) => {
            if (columns.includes('auto_update_policy_id')) return chain({ data: [structuredClone(store.row)], error: null, count: 1 });
            // Read-only existence checks return an array, unlike the job store's single-row writes.
            if (columns.includes('intuneResourceState')) return chain({ data: [structuredClone(store.row)], error: null, count: 1 });
            if (columns === 'id' && vi.isMockFunction(query.update) && !query.update.mock.calls.length) return chain({ data: [], error: null });
            return (select as () => unknown)();
          };
          return query;
        }
        if (table === 'qa_candidates') return chain({ data: {
          id: 'passed-candidate', status: 'passed', package_profile_sha256: 'B'.repeat(64),
        }, error: null });
        if (table === 'qa_package_results') return chain({ data: { outcome: 'Passed' }, error: null });
        throw new Error('Unexpected table');
      }) });
      const run = async () => {
        reading = true;
        return GET(new Request('https://example.test/api/cron/qa-resume', {
          headers: { authorization: 'Bearer secret' },
        }));
      };
      return { store, run };
    }

    describe('installer check timing', () => {
      beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
      afterEach(() => { vi.useRealTimers(); });

      it.each([false, true])('defers a late installer check without claiming (pinned %s)', async pinned => {
        const { store, run } = setup();
        const start = Date.now();
        if (pinned) store.row.error_details = { workflow_dispatch_unconfirmed_identity: 'A'.repeat(64) };
        const before = structuredClone(store.row);
        findPendingApprovalBlocksMock.mockImplementationOnce(async () => {
          vi.setSystemTime(start + LATEST_CHECK_START_MS);
          return [];
        });
        expect(await (await run()).json()).toMatchObject({ deferred: 1, resumed: 0, cutoffSeconds: LATEST_CHECK_START_MS / 1000, budgetExhausted: true });
        expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
        expect(store.row).toEqual({ ...before, qa_resume_due_at: new Date(start + 60_000).toISOString() });
      });

      it('rotates a decided job that spends the whole tick before its installer check', async () => {
        const { store, run } = setup();
        const start = Date.now();
        decidedLaneMock.mockResolvedValueOnce({ rows: [structuredClone(store.row)], deferred: false });
        findPendingApprovalBlocksMock.mockImplementationOnce(async () => {
          vi.setSystemTime(start + LATEST_CHECK_START_MS);
          return [];
        });
        expect(await (await run()).json()).toMatchObject({ visited: 1, deferred: 1, rotationsAttempted: 1 });
        expect(store.row.qa_resume_due_at).toBe(new Date(start + 60_000).toISOString());
      });

      it.each([false, true])('allows a timely check or late local packaging (local %s)', async localPackager => {
        const { store, run } = setup();
        getFeatureFlagsMock.mockReturnValue({ localPackager });
        findPendingApprovalBlocksMock.mockImplementationOnce(async () => {
          vi.setSystemTime(Date.now() + LATEST_CHECK_START_MS + (localPackager ? 1 : -1));
          return [];
        });
        triggerPackagingWorkflowMock.mockResolvedValue({ runId: 42 });
        expect(await (await run()).json()).toMatchObject({ resumed: 1, deferred: 0 });
        expect(store.row.status).toBe(localPackager ? 'queued' : 'packaging');
        expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(localPackager ? 0 : 1);
      });

      it('resets only the slow count when a pinned check succeeds but dispatch is rate limited', async () => {
        const { store, run } = setup();
        const identity = 'A'.repeat(64);
        const evidence = {
          workflow_dispatch_unconfirmed_identity: identity,
          workflow_dispatch_unconfirmed_at: '2026-01-01T00:00:00Z',
          workflow_dispatch_rate_limit_attempts: 1,
        };
        store.row.error_details = evidence;
        triggerPackagingWorkflowMock.mockRejectedValueOnce(new InstallerPreflightError(
          'PREFLIGHT_DEADLINE_EXCEEDED', 'timeout', true, undefined, { cacheKey: 'a', cached: false }));
        expect(await (await run()).json()).toMatchObject({ held: 1 });
        expect(store.row.error_details).toEqual({ ...evidence, slowInstallerRetry: { cacheKey: 'a', count: 1 } });
        vi.setSystemTime(Date.now() + 300_000);
        triggerPackagingWorkflowMock.mockImplementationOnce(async (_input, _config, options) => {
          await options.beforeDispatch(identity);
          throw new WorkflowDispatchRateLimitError(429, new Date(Date.now() + 60_000).toISOString());
        });
        expect(await (await run()).json()).toMatchObject({ held: 1, failed: 0 });
        expect(store.row.error_details).toEqual({ ...evidence, workflow_dispatch_rate_limit_attempts: 2 });
      });

      it('backs off live deadlines per installer, preserves evidence and resets on success', async () => {
        const { store, run } = setup();
        const evidence = { workflow_dispatch_rate_limit_attempts: 1, other: 'keep' };
        store.row.error_details = evidence;
        async function slow(minutes: number, cacheKey = 'a', cached = false) {
          triggerPackagingWorkflowMock.mockRejectedValueOnce(new InstallerPreflightError(
            'PREFLIGHT_DEADLINE_EXCEEDED', 'timeout', true, undefined, { cacheKey, cached }));
          expect(await (await run()).json()).toMatchObject({ held: 1, failed: 0 });
          expect(store.row.error_details).toMatchObject(evidence);
          expect(store.row.status_message).toMatch(/too slow.*automatically/i);
          expect(Date.parse(String(store.row.qa_resume_due_at))).toBe(Date.now() + minutes * 60_000);
          vi.setSystemTime(Date.now() + minutes * 60_000);
        }
        await slow(5);
        await slow(5, 'a', true);
        for (const minutes of [15, 60, 360, 360]) await slow(minutes);
        await slow(5, 'b');
        triggerPackagingWorkflowMock.mockResolvedValueOnce({ runId: 42 });
        expect(await (await run()).json()).toMatchObject({ resumed: 1 });
        expect(store.row.error_details).toEqual(evidence);
      });
    });

    it.each([null, '2026-01-01T00:00:00Z'])('keeps a newer hold when preflight waits after reading due time %s', async dueAt => {
      const { store, run } = setup();
      Object.assign(store.row, { qa_candidate_id: null, qa_resume_due_at: dueAt });
      const newerHold = '2030-01-01T00:00:00Z';
      reconcileCatalogInstallerMock.mockImplementationOnce(async () => {
        store.row.qa_resume_due_at = newerHold;
        throw new InstallerPreflightError('PREFLIGHT_UNAVAILABLE', 'synthetic timeout', true);
      });
      expect(await (await run()).json()).toMatchObject({ waiting: 1, resumed: 0, failed: 0 });
      expect(store.row.qa_resume_due_at).toBe(newerHold);
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    });

    it.each([null, '2026-01-01T00:00:00Z'])('reschedules an unchanged waiting due time %s', async dueAt => {
      const { store, run } = setup();
      Object.assign(store.row, { qa_candidate_id: null, qa_resume_due_at: dueAt });
      reconcileCatalogInstallerMock.mockRejectedValueOnce(new InstallerPreflightError('PREFLIGHT_UNAVAILABLE', 'synthetic timeout', true));
      const started = Date.now();
      expect(await (await run()).json()).toMatchObject({ waiting: 1, resumed: 0, failed: 0 });
      expect(Date.parse(store.row.qa_resume_due_at as string)).toBeGreaterThanOrEqual(started + 60_000);
      expect(Date.parse(store.row.qa_resume_due_at as string)).toBeLessThanOrEqual(Date.now() + 60_000);
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    });

    it('preserves the scheduled custom rate limit hold without a manual dispatch identity', async () => {
      const { store, run } = setup();
      Object.assign(store.row, { is_auto_update: true, error_code: 'WORKFLOW_DISPATCH_RATE_LIMITED',
        error_details: { workflow_dispatch_rate_limit_attempts: 1 },
        package_config: { sourceType: 'custom', installerSha256: 'A'.repeat(64), architecture: 'x64' },
      });
      let posted = 0;
      triggerPackagingWorkflowMock.mockImplementation(async (_input, _ref, options) => {
        expect(options).toBeUndefined();
        posted++;
        return { runId: 123 };
      });
      expect(await (await run()).json()).toMatchObject({ resumed: 1, failed: 0 });
      expect(posted).toBe(1);
      expect(store.row.status).toBe('packaging');
      expect(store.row.error_code).toBeNull();
      expect(store.row.error_details).not.toHaveProperty('workflow_dispatch_unconfirmed_identity');
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    });

    it.each([true, false].flatMap(isAuto => ['success', '429', '503', 'network', 'invalid', 'local', 'changed', 'callback', 'due', 'budget', 'unconfirmed'].map(mode => ({ isAuto, mode }))))('resumes custom payload without QA work: %j', async ({ isAuto, mode }) => {
      const { store, run } = setup();
      Object.assign(store.row, { qa_candidate_id: null, qa_completed_at: null, is_auto_update: isAuto,
        error_code: mode === 'unconfirmed' ? 'WORKFLOW_DISPATCH_UNCONFIRMED' : 'WORKFLOW_DISPATCH_RATE_LIMITED',
        qa_resume_due_at: '2026-01-01T00:00:00Z',
        error_details: { workflow_dispatch_unconfirmed_identity: mode === 'invalid' ? 'bad' : 'b'.repeat(64),
          workflow_dispatch_rate_limit_attempts: mode === 'budget' ? 5 : 1 },
        package_config: { sourceType: 'custom', installerSha256: 'A'.repeat(64), architecture: 'x64' },
      });
      if (mode === 'local') getFeatureFlagsMock.mockReturnValue({ localPackager: true });
      let posted = 0;
      triggerPackagingWorkflowMock.mockImplementation(async (_input, _ref, options) => {
        if (mode === 'callback') store.row.callback_run_id = 'new-owner';
        if (mode === 'due') store.row.qa_resume_due_at = '2030-01-01T00:00:00Z';
        await options.beforeDispatch(mode === 'changed' ? 'c'.repeat(64) : 'b'.repeat(64));
        posted++;
        if (['429', 'budget'].includes(mode)) throw new WorkflowDispatchRateLimitError(429, new Date(Date.now()+60000).toISOString());
        if (['503', 'network'].includes(mode)) throw new WorkflowDispatchUnconfirmedError(mode === '503' ? 503 : null);
        return { runId: 123 };
      });
      const client = createServerClientMock.getMockImplementation()!();
      await run();
      expect(ensureQaDemandMock).not.toHaveBeenCalled();
      expect(reconcileCatalogInstallerMock).not.toHaveBeenCalled();
      expect(client.from).not.toHaveBeenCalledWith('qa_candidates');
      expect(client.from).not.toHaveBeenCalledWith('qa_package_results');
      expect(posted).toBe(['invalid','local','changed','callback','due','unconfirmed'].includes(mode) ? 0 : 1);
      expect(store.row.qa_completed_at).toBeNull();
      if (mode === 'unconfirmed') expect(store.row.error_code).toBe('WORKFLOW_DISPATCH_UNRECONCILED');
      else if (['invalid','local','changed'].includes(mode)) expect(store.row.error_code).toBe('WORKFLOW_DISPATCH_IDENTITY_CHANGED');
      else if (mode === '429') {
        expect(store.row.status).toBe('awaiting_qa');
        expect(store.row.error_details).toMatchObject({ workflow_dispatch_rate_limit_attempts: 2, workflow_dispatch_unconfirmed_identity: 'b'.repeat(64) });
      } else if (['503','network'].includes(mode)) {
        expect(store.row.status).toBe('awaiting_qa');
        expect(store.row.error_details).toHaveProperty('workflow_dispatch_unconfirmed_at');
      } else if (mode === 'budget') {
        expect(store.row.status).toBe('failed');
        expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalled();
      } else if (mode === 'success') expect(store.row.status).toBe('packaging');
    });

    it.each([{ custom: false, changed: false }, { custom: false, changed: true }, { custom: true, changed: false }, { custom: true, changed: true }])('matches the real manual handler input on pinned resume: %j', async ({ custom, changed }) => {
      const { store, run } = setup();
      vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.invalid');
      vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'synthetic-fixture-key');
      const policy = { id: 'policy-test', user_id: 'user-test', tenant_id: 'tenant-test',
        winget_id: 'Example.App', policy_type: 'auto_update', is_enabled: true,
        deployment_config: { architecture: 'x64', installCommand: 'old.exe /old',
          assignedGroups: ['group-test'], assignmentMigration: { carryOverAssignments: false } },
      };
      Object.assign(store.row, { user_id: 'user-test', auto_update_policy_id: policy.id,
        is_auto_update: true, status: 'queued', error_details: null,
        package_config: { sourceType: custom ? 'custom' : 'winget', architecture: 'x64', installerSuccessCodes: [0, 3010],
          forceCreate: true, sourceIntuneAppId: null, autoSupersede: false,
          assignmentMigration: { carryOverAssignments: true },
          assignments: [{ target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: 'group-test' }, intent: 'required' }],
        },
      });
      let phase = 'manual';
      const resumeClient = createServerClientMock.getMockImplementation()!();
      createServerClientMock.mockReturnValue({ from: (table: string) => {
        if (phase !== 'manual') return resumeClient.from(table);
        if (table === 'packaging_jobs') return {
          select: () => chain({ data: structuredClone(store.row), error: null }),
          update: (patch: unknown) => (store.updateQuery().update as (v: unknown) => unknown)(patch),
        };
        if (table === 'user_settings') return chain({ data: { settings: { carryOverAssignments: true, supersedePreviousApp: true } }, error: null });
        if (table === 'upload_history') return chain({ data: null, error: null });
        throw new Error('Unexpected manual table ' + table);
      } });
      const client = createServerClientMock.getMockImplementation()!();
      const originalFrom = client.from;
      client.from = (table: string) => {
        if (phase === 'manual' && ['app_update_policies', 'update_check_results'].includes(table)) {
          const q = { eq: () => q, maybeSingle: async () => ({ data: policy, error: null }), order: async () => ({ data: [{ current_version: '0.9' }], error: null }) };
          return { select: () => q };
        }
        return originalFrom(table);
      };
      manualMocks.installer.mockResolvedValue({ ok: true, info: { wingetId: 'Example.App', latestVersion: '1.0', installerType: 'exe' } });
      manualMocks.trigger.mockImplementation(async (_policy, _info, options) => {
        expect(options.assignmentMigrationOverride).toEqual({ carryOverAssignments: true, removeAssignmentsFromPreviousApp: false });
        return { success: true, packagingJobId: store.row.id };
      });
      const captured: unknown[] = [];
      let posted = 0;
      triggerPackagingWorkflowMock.mockImplementation(async (inputs, _config, options) => {
        captured.push(inputs);
        const canonical = (v: unknown): unknown => v && typeof v === 'object'
          ? Array.isArray(v) ? v.map(canonical) : Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).filter(([, x]) => x !== undefined).map(([k, x]) => [k, canonical(x)])) : v;
        const identity = createHash('sha256').update(JSON.stringify(canonical(inputs))).digest('hex');
        if (phase === 'manual') {
          if (custom) { await options.beforeDispatch(identity); throw new WorkflowDispatchRateLimitError(429, new Date(Date.now()+60000).toISOString()); }
          throw new WorkflowDispatchUnconfirmedError(503, Date.now(), identity);
        }
        await options.beforeDispatch(identity);
        posted++;
        return { success: true };
      });
      const response = await POST(new NextRequest('https://example.test/api/updates/trigger', {
        method: 'POST', headers: { authorization: 'Bearer fixture' },
        body: JSON.stringify({ winget_id: 'Example.App', tenant_id: 'tenant-test' }),
      }));
      expect(await response.json()).toMatchObject({ triggered: 1, failed: 0 });
      expect(store.row.status).toBe('awaiting_qa');
      if (changed) store.row.install_command = 'installer.exe /different';
      phase = 'resume';
      ensureQaDemandMock.mockClear();
      expect(await (await run()).json()).toMatchObject({ resumed: changed ? 0 : 1, failed: changed ? 1 : 0 });
      expect(captured).toHaveLength(2);
      if (!changed) expect(captured[1]).toEqual(captured[0]);
      else expect(store.row.error_code).toBe(custom ? 'WORKFLOW_DISPATCH_IDENTITY_CHANGED' : 'WORKFLOW_DISPATCH_UNRECONCILED');
      if (custom) expect(ensureQaDemandMock).not.toHaveBeenCalled();
      expect(posted).toBe(changed ? 0 : 1);
    });

    it.each(['found', 'missing', 'read error', 'budget', 'callback', 'due', 'changed', 'local'])('only reconciles custom unknown dispatch: %s', async mode => {
      const { store, run } = setup();
      const original = '2026-11-20T10:00:00Z';
      Object.assign(store.row, { qa_candidate_id: null, qa_completed_at: null,
        error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED', qa_resume_due_at: '2026-01-01T00:00:00Z',
        error_details: { workflow_dispatch_unconfirmed_identity: 'b'.repeat(64),
          workflow_dispatch_unconfirmed_at: original, workflow_dispatch_rate_limit_attempts: mode === 'budget' ? 5 : 1 },
        package_config: { sourceType: 'custom', installerSha256: 'A'.repeat(64), architecture: 'x64' } });
      if (mode === 'local') getFeatureFlagsMock.mockReturnValue({ localPackager: true });
      findPackagingWorkflowRunMock.mockImplementation(async () => {
        if (mode === 'callback') store.row.callback_run_id = 'new-owner';
        if (mode === 'due') store.row.qa_resume_due_at = '2030-01-01T00:00:00Z';
        if (mode === 'read error') throw new Error('synthetic read 429');
        return ['found', 'callback', 'due'].includes(mode) ? { id: 123 } : null;
      });
      let posts = 0;
      triggerPackagingWorkflowMock.mockImplementation(async (_input, _ref, options) => {
        await options.beforeDispatch(mode === 'changed' ? 'c'.repeat(64) : 'b'.repeat(64));
        posts++; return { runId: 999 };
      });
      await run();
      expect(posts).toBe(0);
      expect(ensureQaDemandMock).not.toHaveBeenCalled();
      if (mode === 'found') expect(store.row).toMatchObject({ status: 'packaging', github_run_id: '123', packaging_started_at: original });
      if (['missing','read error'].includes(mode)) expect(store.row).toMatchObject({ status: 'awaiting_qa', error_details: { workflow_dispatch_unconfirmed_at: original, workflow_dispatch_rate_limit_attempts: 2 } });
      if (mode === 'budget') { expect(store.row.error_code).toBe('WORKFLOW_DISPATCH_UNRECONCILED'); expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalled(); }
      if (['changed','local'].includes(mode)) expect(store.row.error_code).toBe('WORKFLOW_DISPATCH_UNRECONCILED');
      if (['callback','due'].includes(mode)) expect(store.row.status).toBe('awaiting_qa');
    });

    it('retries a temporary reconciliation write failure without terminal cleanup or another POST', async () => {
      const { store, run } = setup();
      const original = '2026-11-20T10:00:00Z';
      Object.assign(store.row, { qa_candidate_id: null, qa_completed_at: null, is_auto_update: true,
        error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED', qa_resume_due_at: '2026-01-01T00:00:00Z',
        error_details: { workflow_dispatch_unconfirmed_identity: 'b'.repeat(64), workflow_dispatch_unconfirmed_at: original },
        package_config: { sourceType: 'custom', installerSha256: 'A'.repeat(64), architecture: 'x64' } });
      findPackagingWorkflowRunMock.mockResolvedValue({ id: 123 });
      const update = store.updateQuery;
      let fail = true;
      store.updateQuery = () => {
        if (fail) { fail = false; return chain({ data: null, error: { message: 'synthetic transient write error' } }); }
        return update();
      };
      let posts = 0;
      triggerPackagingWorkflowMock.mockImplementation(async (_input, _ref, options) => {
        await options.beforeDispatch('b'.repeat(64)); posts++; return { runId: 999 };
      });
      expect(await (await run()).json()).toMatchObject({ failed: 0 });
      expect(store.row).toMatchObject({ status: 'awaiting_qa', error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED' });
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
      expect(await (await run()).json()).toMatchObject({ resumed: 1, failed: 0 });
      expect(store.row).toMatchObject({ status: 'packaging', github_run_id: '123', packaging_started_at: original });
      expect(posts).toBe(0);
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    });

    it('holds a fresh unconfirmed dispatch and shares the existing bounded retry budget', async () => {
      const { store, run } = setup();
      store.row.error_details = { workflow_dispatch_unconfirmed_identity: 'A'.repeat(64) };
      triggerPackagingWorkflowMock.mockImplementation(async (_input, _config, options) => {
        await options.beforeDispatch('A'.repeat(64));
        throw new WorkflowDispatchUnconfirmedError(503);
      });
      for (let attempt = 1; attempt <= 5; attempt++) {
        expect(await (await run()).json()).toMatchObject({ held: 1, failed: 0 });
        expect(store.row).toMatchObject({ status: 'awaiting_qa', error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED',
          error_details: { workflow_dispatch_rate_limit_attempts: attempt } });
      }
      expect(await (await run()).json()).toMatchObject({ held: 0, failed: 1 });
      expect(store.row).toMatchObject({ status: 'failed', error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED' });
    });
    it.each([0, 5])('never overwrites a late callback owner when an unconfirmed hold budget is %s', async count => {
      const { store, run } = setup();
      store.row.error_details = { workflow_dispatch_rate_limit_attempts: count };
      triggerPackagingWorkflowMock.mockImplementation(async () => {
        store.row.callback_run_id = '43';
        throw new WorkflowDispatchUnconfirmedError(null);
      });
      expect(await (await run()).json()).toMatchObject({ held: 0, failed: 0 });
      expect(store.row).toMatchObject({ status: 'packaging', callback_run_id: '43' });
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    });
    it('does not dispatch an awaiting row already owned by a late original run', async () => {
      const { store, run } = setup();
      store.row.callback_run_id = '43';
      expect(await (await run()).json()).toMatchObject({ resumed: 0, failed: 0 });
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      expect(store.row.status).toBe('awaiting_qa');
    });
    it('does not overwrite the original callback owner with a later dispatch capture', async () => {
      const { store, run } = setup();
      triggerPackagingWorkflowMock.mockImplementation(async () => {
        store.row.callback_run_id = '43';
        store.row.github_run_id = '43';
        return { success: true, runId: 44 };
      });
      expect(await (await run()).json()).toMatchObject({ resumed: 1, failed: 0 });
      expect(store.row).toMatchObject({ status: 'packaging', callback_run_id: '43', github_run_id: '43' });
    });
    it('keeps a pinned retry closed until validation then fails a changed payload without dispatch', async () => {
      const { store, run } = setup();
      store.row.error_details = { workflow_dispatch_unconfirmed_identity: 'A'.repeat(64) };
      store.row.is_auto_update = true;
      triggerPackagingWorkflowMock.mockImplementation(async (_input, _config, options) => {
        expect(store.row.status).toBe('awaiting_qa');
        await options.beforeDispatch('B'.repeat(64));
        throw new Error('POST must not be reached');
      });
      expect(await (await run()).json()).toMatchObject({ failed: 1, resumed: 0 });
      expect(store.row).toMatchObject({ status: 'failed', error_code: 'WORKFLOW_DISPATCH_IDENTITY_CHANGED' });
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledOnce();
    });
    it.each([null, 'malformed'])('never dispatches an old unconfirmed row without a valid admission pin: %s', async pin => {
      const { store, run } = setup();
      store.row.error_code = 'WORKFLOW_DISPATCH_UNCONFIRMED';
      store.row.error_details = pin === null ? null : { workflow_dispatch_unconfirmed_identity: pin };
      expect(await (await run()).json()).toMatchObject({ failed: 1, resumed: 0 });
      expect(store.row).toMatchObject({ status: 'failed', callback_run_id: null });
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    });
    it('retains the admission pin through a 429 and refuses changed inputs on the next retry', async () => {
      const { store, run } = setup();
      store.row.error_details = { workflow_dispatch_unconfirmed_identity: 'A'.repeat(64), workflow_dispatch_rate_limit_attempts: 1 };
      triggerPackagingWorkflowMock.mockImplementationOnce(async (_input, _config, options) => {
        await options.beforeDispatch('A'.repeat(64));
        throw new WorkflowDispatchRateLimitError(429, new Date(Date.now() + 60_000).toISOString());
      });
      expect(await (await run()).json()).toMatchObject({ held: 1, failed: 0 });
      expect(store.row).toMatchObject({ error_code: 'WORKFLOW_DISPATCH_RATE_LIMITED',
        error_details: { workflow_dispatch_unconfirmed_identity: 'A'.repeat(64), workflow_dispatch_rate_limit_attempts: 2 } });
      triggerPackagingWorkflowMock.mockImplementationOnce(async (_input, _config, options) => {
        expect(store.row.status).toBe('awaiting_qa');
        await options.beforeDispatch('B'.repeat(64));
        throw new Error('POST must not be reached');
      });
      expect(await (await run()).json()).toMatchObject({ failed: 1, resumed: 0 });
      expect(store.row.error_code).toBe('WORKFLOW_DISPATCH_IDENTITY_CHANGED');
    });
    it.each(['preflight', 'generic'])('handles a pinned %s failure before the deferred claim', async kind => {
      const { store, run } = setup();
      store.row.error_details = { workflow_dispatch_unconfirmed_identity: 'A'.repeat(64) };
      triggerPackagingWorkflowMock.mockRejectedValueOnce(kind === 'preflight'
        ? new InstallerPreflightError('PREFLIGHT_UNAVAILABLE', 'synthetic unavailable', true) : new Error('synthetic unavailable'));
      expect(await (await run()).json()).toMatchObject(kind === 'preflight' ? { held: 1, failed: 0 } : { failed: 1 });
      expect(store.row.status).toBe(kind === 'preflight' ? 'awaiting_qa' : 'failed');
      expect(store.row.callback_run_id).toBeNull();
    });
    it('claims an unchanged pinned payload only at the dispatch boundary', async () => {
      const { store, run } = setup();
      store.row.error_details = { workflow_dispatch_unconfirmed_identity: 'A'.repeat(64) };
      triggerPackagingWorkflowMock.mockImplementation(async (_input, _config, options) => {
        expect(store.row.status).toBe('awaiting_qa');
        await options.beforeDispatch('A'.repeat(64));
        expect(store.row.status).toBe('packaging');
        return { success: true };
      });
      expect(await (await run()).json()).toMatchObject({ resumed: 1, failed: 0 });
      expect(store.row.error_details).toEqual({ workflow_dispatch_unconfirmed_identity: 'A'.repeat(64) });
    });
    it('does not let a stale worker claim again after another worker schedules a new hold', async () => {
      const { store, run } = setup();
      store.row.qa_resume_due_at = '2026-01-01T00:00:00Z';
      store.row.error_details = { workflow_dispatch_unconfirmed_identity: 'A'.repeat(64) };
      let release!: () => void;
      let reached!: () => void;
      const paused = new Promise<void>(resolve => { reached = resolve; });
      const resume = new Promise<void>(resolve => { release = resolve; });
      findPendingApprovalBlocksMock.mockImplementationOnce(async () => { reached(); await resume; return []; });
      let posts = 0;
      triggerPackagingWorkflowMock.mockImplementation(async (_input, _config, options) => {
        await options.beforeDispatch('A'.repeat(64));
        posts++;
        throw new WorkflowDispatchUnconfirmedError(503);
      });
      const stale = run();
      await paused;
      expect(await (await run()).json()).toMatchObject({ held: 1 });
      const held = structuredClone(store.row);
      release();
      expect(await (await stale).json()).toMatchObject({ held: 0, failed: 0, resumed: 0 });
      expect(posts).toBe(1);
      expect(store.row).toEqual(held);
      expect(store.row.error_details).toMatchObject({ workflow_dispatch_rate_limit_attempts: 1 });
    });
    it.each([true, false])('does not send an unrelated rule as an Update Only check, pinned: %s', async pinned => {
      const { store, run } = setup();
      store.row.package_config = { ...store.row.package_config as object,
        assignments: [{ type: 'allUsers', intent: 'updateOnly' }],
        requirementRules: [{ ruleType: 'registry', keyPath: 'HKEY_LOCAL_MACHINE\\Software\\Fixture' }] };
      if (pinned) store.row.error_details = { workflow_dispatch_unconfirmed_identity: 'A'.repeat(64) };
      await run();
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      expect(store.row.status).not.toBe('packaging');
    });
    it.each([true, false])('uses admission assignment sanitization only for pinned retries: %s', async pinned => {
      const { store, run } = setup();
      const assignments = [{ type: 'allUsers', intent: 'updateOnly' } as const];
      const { buildCartItemRequirementRules } = await import('@/lib/requirement-rules');
      store.row.package_config = { ...store.row.package_config as object, displayName: 'Fixture', assignments,
        requirementRules: buildCartItemRequirementRules('Fixture', 'exe', undefined, assignments, '2.0') };
      if (pinned) store.row.error_details = { workflow_dispatch_unconfirmed_identity: 'A'.repeat(64) };
      triggerPackagingWorkflowMock.mockImplementation(async (input, _config, options) => {
        expect(JSON.parse(input.assignments)).toEqual([{ ...assignments[0], intent: pinned ? 'required' : 'updateOnly' }]);
        if (pinned) await options.beforeDispatch('A'.repeat(64));
        return { success: true };
      });
      expect(await (await run()).json()).toMatchObject({ resumed: 1, failed: 0 });
    });
    it.each(['preflight', 'generic', 'identity'])('preserves a newer hold when stale validation ends with %s before claiming', async kind => {
      const { store, run } = setup();
      store.row.qa_resume_due_at = '2026-01-01T00:00:00Z';
      store.row.error_details = { workflow_dispatch_unconfirmed_identity: 'A'.repeat(64) };
      let newer!: Record<string, unknown>;
      triggerPackagingWorkflowMock.mockImplementation(async (_input, _config, options) => {
        expect(store.row.status).toBe('awaiting_qa');
        store.row.qa_resume_due_at = new Date(Date.now() + 600_000).toISOString();
        store.row.error_details = { workflow_dispatch_unconfirmed_identity: 'A'.repeat(64), workflow_dispatch_rate_limit_attempts: 2 };
        newer = structuredClone(store.row);
        if (kind === 'identity') await options.beforeDispatch('B'.repeat(64));
        if (kind === 'preflight') throw new InstallerPreflightError('PREFLIGHT_UNAVAILABLE', 'synthetic unavailable', true);
        throw new Error('synthetic validation failure');
      });
      expect(await (await run()).json()).toMatchObject({ held: 0, failed: 0, resumed: 0 });
      expect(store.row).toEqual(newer);
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    });
    it.each([null, '43'])('stops a lost deferred claim without writing a failure over the winner with owner %s', async owner => {
      const { store, run } = setup();
      store.row.error_details = { workflow_dispatch_unconfirmed_identity: 'A'.repeat(64) };
      triggerPackagingWorkflowMock.mockImplementation(async (_input, _config, options) => {
        expect(store.row.status).toBe('awaiting_qa');
        store.row.status = 'packaging';
        store.row.callback_run_id = owner;
        await options.beforeDispatch('A'.repeat(64));
        throw new Error('POST must not be reached');
      });
      expect(await (await run()).json()).toMatchObject({ resumed: 0, failed: 0 });
      expect(store.row).toMatchObject({ status: 'packaging', callback_run_id: owner });
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    });
    it('defers explicit rate limits five times then stops without resetting the persisted budget', async () => {
      const { store, run } = setup();
      const error = new WorkflowDispatchRateLimitError(429, new Date(Date.now() + 60_000).toISOString());
      triggerPackagingWorkflowMock.mockRejectedValue(error);
      for (let attempt = 1; attempt <= 5; attempt++) {
        expect(await (await run()).json()).toMatchObject({ held: 1, failed: 0, resumed: 0 });
        expect(store.row).toMatchObject({ status: 'awaiting_qa', completed_at: null,
          error_details: { workflow_dispatch_rate_limit_attempts: attempt }, github_run_id: null });
      }
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
      expect(await (await run()).json()).toMatchObject({ held: 0, failed: 1 });
      expect(store.row).toMatchObject({ status: 'failed', error_code: 'WORKFLOW_DISPATCH_RATE_LIMITED' });
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(6);
    });

    it('never rolls a concurrent accepted run back into the rate limit hold', async () => {
      const { store, run } = setup();
      triggerPackagingWorkflowMock.mockImplementation(async () => {
        store.row.github_run_id = '123';
        throw new WorkflowDispatchRateLimitError(403, new Date(Date.now() + 60_000).toISOString());
      });
      expect(await (await run()).json()).toMatchObject({ held: 0, failed: 0 });
      expect(store.row.github_run_id).toBe('123');
      expect(store.row.status).toBe('packaging');
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    });
    it('preserves an accepted run even when the rate limit budget is exhausted', async () => {
      const { store, run } = setup();
      store.row.error_details = { workflow_dispatch_rate_limit_attempts: 5 };
      triggerPackagingWorkflowMock.mockImplementation(async () => {
        store.row.github_run_id = '123';
        throw new WorkflowDispatchRateLimitError(429, new Date(Date.now() + 60_000).toISOString());
      });
      expect(await (await run()).json()).toMatchObject({ held: 0, failed: 0 });
      expect(store.row).toMatchObject({ status: 'packaging', github_run_id: '123' });
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    });
    it.each(['rate limit', 'unconfirmed'])('runs upstream, QA and approval admission again before a %s retry', async kind => {
      const { store, run } = setup();
      if (kind === 'unconfirmed') store.row.error_details = { workflow_dispatch_unconfirmed_identity: 'A'.repeat(64) };
      triggerPackagingWorkflowMock.mockImplementation(async (_input, _config, options) => {
        if (options?.beforeDispatch) await options.beforeDispatch('A'.repeat(64));
        throw kind === 'unconfirmed' ? new WorkflowDispatchUnconfirmedError(503)
          : new WorkflowDispatchRateLimitError(429, new Date(Date.now() + 60_000).toISOString());
      });
      expect(await (await run()).json()).toMatchObject({ held: 1, failed: 0 });
      vi.mocked(holdCustomerUpstreamJob).mockResolvedValueOnce(true);
      expect(await (await run()).json()).toMatchObject({ held: 1 });
      enforceQaGateMock.mockRejectedValueOnce(new Error('synthetic outage'));
      expect(await (await run()).json()).toMatchObject({ waiting: 1 });
      findPendingApprovalBlocksMock.mockResolvedValueOnce([{ reason: 'release_check_failed', message: 'Approval pending' }]);
      expect(await (await run()).json()).toMatchObject({ held: 1 });
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledOnce();
      expect(await (await run()).json()).toMatchObject({ held: 1, failed: 0 });
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(2);
      expect(store.row.error_details).toEqual({ workflow_dispatch_rate_limit_attempts: 2,
        ...(kind === 'unconfirmed' ? { workflow_dispatch_unconfirmed_identity: 'A'.repeat(64), workflow_dispatch_unconfirmed_at: expect.any(String) } : {}) });
      expect(holdCustomerUpstreamJob).toHaveBeenCalledTimes(5);
      expect(enforceQaGateMock).toHaveBeenCalledTimes(4);
      expect(findPendingApprovalBlocksMock).toHaveBeenCalledTimes(3);
    });
    it('clears the rate limit error when a retry starts without resetting its budget', async () => {
      const { store, run } = setup();
      triggerPackagingWorkflowMock.mockRejectedValueOnce(new WorkflowDispatchRateLimitError(429, new Date(Date.now() + 60_000).toISOString()));
      expect(await (await run()).json()).toMatchObject({ held: 1 });
      triggerPackagingWorkflowMock.mockResolvedValueOnce({ success: true, runId: 42, runUrl: 'https://example.test/run/42' });
      expect(await (await run()).json()).toMatchObject({ resumed: 1, failed: 0 });
      expect(store.row).toMatchObject({ status: 'packaging', github_run_id: '42',
        error_code: null, error_message: null, error_stage: null, error_category: null,
        error_details: { workflow_dispatch_rate_limit_attempts: 1 } });
    });

    it.each(['Microsoft.WindowsAppRuntime.2', 'https://private.invalid/hidden'])('classifies an unreviewed dependency without a QA failure: %s', async id => {
      const { store, run } = setup();
      getPackageCompatibilityBlockMock.mockResolvedValueOnce({ code: 'unreviewed_dependency',
        detail: `WinGet dependency ${id} is not in the reviewed redistribution allowlist.` });
      expect(await (await run()).json()).toMatchObject({ failed: 1, resumed: 0 });
      expect(store.row).toMatchObject({ status: 'failed', error_code: 'DEPENDENCY_NOT_SUPPORTED',
        error_stage: 'validation', error_category: 'validation' });
      expect(String(store.row.error_message)).toContain('which is not supported yet'.replace('which ', id.startsWith('https:') ? 'that ' : 'which '));
      expect(JSON.stringify(store.row)).not.toContain('private.invalid');
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      expect(ensureQaDemandMock).not.toHaveBeenCalled();
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledWith('retry-job', 'failed', store.row.error_message);
    });

    it.each([
      { code: 'PREFLIGHT_UNAVAILABLE', retryable: true, priorCompletion: null },
      { code: 'PREFLIGHT_UNAVAILABLE', retryable: true, priorCompletion: '2026-10-01T00:00:00Z' },
      { code: 'INSTALLER_NOT_FOUND', retryable: false, priorCompletion: null },
      { code: 'INSTALLER_ACCESS_DENIED', retryable: false, priorCompletion: '2026-10-01T00:00:00Z' },
    ])('holds the $code preflight failure and restores QA completion $priorCompletion', async ({ code, retryable, priorCompletion }) => {
      const { store, run } = setup();
      store.row.qa_completed_at = priorCompletion;
      triggerPackagingWorkflowMock.mockRejectedValue(new InstallerPreflightError(code, 'Synthetic preflight failure', retryable));
      const started = Date.now();
      expect(await (await run()).json()).toMatchObject({ held: 1, failed: 0, resumed: 0 });
      expect(store.row).toMatchObject({ status: 'awaiting_qa', qa_completed_at: priorCompletion, packaging_started_at: null, github_run_id: null });
      expect(store.row.status_message).toBe('Installer verification is temporarily unavailable. Packaging remains on hold.');
      expect(Date.parse(store.row.qa_resume_due_at as string)).toBeGreaterThanOrEqual(started + 60_000);
      expect(Date.parse(store.row.qa_resume_due_at as string)).toBeLessThanOrEqual(Date.now() + 60_000);
      for (const key of ['completed_at', 'error_code', 'error_message']) expect(store.row).not.toHaveProperty(key);
      expect(JSON.stringify(store.row)).not.toContain('Synthetic preflight failure');
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledOnce();
    });

    it.each(['status', 'github_run_id', 'qa_candidate_id', 'installer_sha256', 'architecture', 'config hash', 'config architecture'])('does not roll back concurrent %s changes', async field => {
      const { store, run } = setup();
      let concurrent: Record<string, unknown>;
      triggerPackagingWorkflowMock.mockImplementation(async () => {
        if (field === 'config hash') (store.row.package_config as Record<string, unknown>).installerSha256 = 'C'.repeat(64);
        else if (field === 'config architecture') (store.row.package_config as Record<string, unknown>).architecture = 'arm64';
        else store.row[field] = field === 'status' ? 'cancelled' : field === 'github_run_id' ? '123' : 'changed';
        concurrent = structuredClone(store.row);
        throw new InstallerPreflightError('PREFLIGHT_UNAVAILABLE', 'socket hang up', true);
      });
      expect(await (await run()).json()).toMatchObject({ held: 0, failed: 0, resumed: 0 });
      expect(store.row).toEqual(concurrent!);
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    });

    it('surfaces a rollback database error without terminalizing the job', async () => {
      const { store, run } = setup();
      triggerPackagingWorkflowMock.mockImplementation(async () => {
        vi.spyOn(store, 'updateQuery').mockReturnValueOnce(chain({ data: null, error: new Error('synthetic rollback failure') }));
        throw new InstallerPreflightError('PREFLIGHT_UNAVAILABLE', 'socket hang up', true);
      });
      await expect(run()).rejects.toThrow('synthetic rollback failure');
      expect(store.row.status).toBe('packaging');
      expect(store.row).not.toHaveProperty('completed_at');
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    });

    it('ends a changed run account as a validation failure after QA', async () => {
      const { store, run } = setup();
      const error = new InstallerPreflightError('SAME_APP_RUN_AS_ACCOUNT_CHANGE', 'Please deploy it as a new app.');
      triggerPackagingWorkflowMock.mockRejectedValueOnce(error);
      expect(await (await run()).json()).toMatchObject({ held: 0, failed: 1, resumed: 0 });
      expect(store.row).toMatchObject({ status: 'failed', error_code: error.code, error_category: 'validation',
        status_message: error.message, error_message: error.message, completed_at: expect.any(String) });
    });

    it('classifies invalid uninstall detection after QA as a validation failure', async () => {
      const { store, run } = setup();
      const error = new UninstallDetectionError('Invalid registered version.');
      triggerPackagingWorkflowMock.mockRejectedValueOnce(error);
      expect(await (await run()).json()).toMatchObject({ failed: 1, resumed: 0 });
      expect(store.row).toMatchObject({ status: 'failed', error_code: 'UNINSTALL_DETECTION_INVALID',
        error_category: 'validation', error_message: error.message });
    });

    it.each([
      new InstallerPreflightError('MANIFEST_CHANGED', 'manifest changed'),
      new InstallerPreflightError('INSTALLER_QUARANTINED', 'quarantined'),
      new Error('socket hang up'),
    ])('keeps nonretryable or ambiguous dispatch errors terminal: %s', async error => {
      const { store, run } = setup();
      triggerPackagingWorkflowMock.mockRejectedValue(error);
      expect(await (await run()).json()).toMatchObject({ held: 0, failed: 1 });
      expect(store.row).toMatchObject({ status: 'failed', error_code: 'QA_RESUME_DISPATCH_FAILED', error_message: error.message });
      expect(store.row.completed_at).toEqual(expect.any(String));
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledWith('retry-job', 'failed', error.message);
    });

    it('rechecks upstream, QA and approval gates before another preflight attempt', async () => {
      const { store, run } = setup();
      triggerPackagingWorkflowMock.mockRejectedValue(new InstallerPreflightError('PREFLIGHT_UNAVAILABLE', 'socket hang up', true));
      expect(await (await run()).json()).toMatchObject({ held: 1, failed: 0 });
      vi.mocked(holdCustomerUpstreamJob).mockResolvedValueOnce(true);
      expect(await (await run()).json()).toMatchObject({ held: 1 });
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
      enforceQaGateMock.mockRejectedValueOnce(new Error('synthetic temporary QA evidence outage'));
      expect(await (await run()).json()).toMatchObject({ waiting: 1 });
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
      findPendingApprovalBlocksMock.mockResolvedValueOnce([{ reason: 'release_check_failed', message: 'Approval pending' }]);
      expect(await (await run()).json()).toMatchObject({ held: 1 });
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
      expect(await (await run()).json()).toMatchObject({ held: 1, failed: 0 });
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(2);
      expect(holdCustomerUpstreamJob).toHaveBeenCalledTimes(5);
      expect(enforceQaGateMock).toHaveBeenCalledTimes(4);
      expect(findPendingApprovalBlocksMock).toHaveBeenCalledTimes(3);
      expect(store.row.status).toBe('awaiting_qa');
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    });
  });

  it('finalizes auto-update tracking when packaging dispatch fails after QA passes', async () => {
    getFeatureFlagsMock.mockReturnValue({ localPackager: false });
    triggerPackagingWorkflowMock.mockRejectedValue(new Error('GitHub dispatch unavailable'));
    const job = {
      tenant_id: 'tenant-1', id: 'job-dispatch-failed',
      installer_sha256: 'A'.repeat(64),
      qa_candidate_id: 'candidate-passed',
      execution_profile_sha256: 'B'.repeat(64),
      created_at: '2026-08-09T12:00:00Z',
      winget_id: 'Example.App',
      display_name: 'Example App',
      version: '1.0.0',
      installer_url: 'https://example.test/installer.exe',
      installer_type: 'exe',
      install_command: 'installer.exe /silent',
      package_config: {},
    };
    const claimUpdate = chain({ data: { id: job.id }, error: null });
    const failedUpdate = chain({ data: { id: job.id }, error: null });
    let packagingCall = 0;
    const client = {
      from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') {
          packagingCall++;
          if (packagingCall === 1) return chain({ data: [job], error: null });
          if (packagingCall === 2) return claimUpdate;
          return failedUpdate;
        }
        if (table === 'qa_candidates') {
          return chain({
            data: {
              id: 'candidate-passed',
              status: 'passed',
              failure_summary: null,
              package_profile_sha256: 'B'.repeat(64),
            },
            error: null,
          });
        }
        if (table === 'qa_package_results') {
          return chain({ data: { outcome: 'Passed' }, error: null });
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    };
    createServerClientMock.mockReturnValue(client);

    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ resumed: 0, failed: 1, waiting: 0 });
    expect(failedUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      error_code: 'QA_RESUME_DISPATCH_FAILED',
      error_message: 'GitHub dispatch unavailable',
    }));
    expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledWith(
      job.id,
      'failed',
      'GitHub dispatch unavailable'
    );
  });

  it('fails a resumed curated job with a licence reason when the tenant has not accepted the agreement', async () => {
    getFeatureFlagsMock.mockReturnValue({ localPackager: false });
    const acrobat = CURATED_APPS.find(app => app.id === 'acrobat-reader')!;
    const licenceError = new CuratedLicenceError(acrobat, acrobat.licenceAttestation!);
    triggerPackagingWorkflowMock.mockRejectedValue(licenceError);
    const job = {
      id: 'job-licence', qa_candidate_id: 'candidate-passed', is_auto_update: true,
      created_at: '2026-08-09T12:00:00Z', winget_id: acrobat.packageId, tenant_id: 'tenant-1',
      display_name: acrobat.name, version: '120.0.0.0', installer_url: 'https://example.test/installer.exe',
      installer_type: 'exe', install_command: 'installer.exe /sAll', package_config: { sourceType: 'curated' },
    };
    const failedUpdate = chain({ data: { id: job.id }, error: null });
    let packagingCall = 0;
    createServerClientMock.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') {
          packagingCall++;
          if (packagingCall === 1) return chain({ data: [job], error: null });
          if (packagingCall === 2) return chain({ data: { id: job.id }, error: null });
          return failedUpdate;
        }
        if (table === 'qa_candidates') {
          return chain({ data: { id: 'candidate-passed', status: 'passed', failure_summary: null, package_profile_sha256: 'B'.repeat(64) }, error: null });
        }
        if (table === 'qa_package_results') return chain({ data: { outcome: 'Passed' }, error: null });
        throw new Error(`Unexpected table ${table}`);
      }),
    });

    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));

    expect(await response.json()).toMatchObject({ resumed: 0, failed: 1 });
    expect(failedUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed', error_code: 'CURATED_LICENCE_NOT_ACCEPTED', error_message: licenceError.message,
    }));
    expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledWith(job.id, 'failed', licenceError.message);
  });

  it('fails a local-packager curated job before release when the tenant has not accepted the agreement', async () => {
    const acrobat = CURATED_APPS.find(app => app.id === 'acrobat-reader')!;
    const licenceError = new CuratedLicenceError(acrobat, acrobat.licenceAttestation!);
    assertCuratedLicenceAcceptedMock.mockRejectedValue(licenceError);
    const job = {
      id: 'job-local-licence', qa_candidate_id: 'candidate-passed', is_auto_update: true,
      created_at: '2026-08-09T12:00:00Z', winget_id: acrobat.packageId, tenant_id: 'tenant-1',
    };
    const failedUpdate = chain({ data: { id: job.id }, error: null });
    let packagingCall = 0;
    createServerClientMock.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === 'packaging_jobs') {
          packagingCall++;
          return packagingCall === 1 ? chain({ data: [job], error: null }) : failedUpdate;
        }
        if (table === 'qa_candidates') {
          return chain({ data: { id: 'candidate-passed', status: 'passed', failure_summary: null, package_profile_sha256: 'C'.repeat(64) }, error: null });
        }
        if (table === 'qa_package_results') return chain({ data: { outcome: 'Passed' }, error: null });
        throw new Error(`Unexpected table ${table}`);
      }),
    });

    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));

    expect(await response.json()).toMatchObject({ resumed: 0, failed: 1 });
    expect(assertCuratedLicenceAcceptedMock).toHaveBeenCalledWith('tenant-1', acrobat.packageId);
    expect(failedUpdate.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed', error_code: 'CURATED_LICENCE_NOT_ACCEPTED',
    }));
    expect(failedUpdate.update).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'queued' }));
    expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledWith(job.id, 'failed', licenceError.message);
  });
  it.each([
    { malicious: 0, mode: 'hold' },
    { malicious: 0, mode: 'concurrent-skip' },
    { malicious: 1, mode: 'hold' },
    { malicious: 1, mode: 'hold', newerPass: 'found' },
    { malicious: 1, mode: 'hold', newerPass: 'newest-blocked' },
    { malicious: 1, mode: 'hold', newerPass: 'newest-security-held' },
    { malicious: 1, mode: 'hold', newerPass: 'only-security-held' },
    { malicious: 1, mode: 'hold', newerPass: 'security-lookup-error' },
    { malicious: 1, mode: 'hold', newerPass: 'stale-test' },
    { malicious: 1, mode: 'hold', newerPass: 'all-unavailable' },
    { malicious: 1, mode: 'hold', newerPass: 'block-error' },
    { malicious: 1, mode: 'hold', newerPass: 'lost-race' },
    { malicious: 1, mode: 'hold', newerPass: 'completion-error' },
    { malicious: 1, mode: 'hold', newerPass: 'missing' },
    { malicious: 1, mode: 'hold', newerPass: 'read-error' },
    { malicious: 2, mode: 'hold' },
    { malicious: 0, mode: 'failed-result' },
    { malicious: 2, mode: 'failed-result' },
    { malicious: 1, mode: 'failed-result', summary: 'VirusTotal: 1 engine flagged, rechecking daily' },
    { malicious: 2, mode: 'failed-result', summary: 'VirusTotal refused execution for this installer hash.' },
    { malicious: 0, mode: 'read-error' },
    { malicious: 2, mode: 'read-error' },
    { malicious: 0, mode: 'wrong-profile' },
    { malicious: 2, mode: 'wrong-profile' },
    { malicious: 2, mode: 'changed-identity' },
  ])('classifies pretest hold only with exact evidence %j', async ({ malicious, mode, summary, newerPass }) => {
    getFeatureFlagsMock.mockReturnValue({ localPackager: false });
    const hash = 'A'.repeat(64), profile = 'B'.repeat(64);
    const job = { id: 'security-job', status: 'awaiting_qa', tenant_id: 'tenant-1', winget_id: 'Example.App', version: '1.9',
      architecture: 'x64', installer_sha256: hash, execution_profile_sha256: profile, qa_candidate_id: 'security-candidate',
      package_config: { sourceType: 'winget', architecture: 'x64', installerSha256: hash }, error_code: null,
      cancelled_at: null, archived_at: null, github_run_id: null, intune_app_id: null,
      created_at: '2026-11-09T00:00:00Z', updated_at: '2026-11-10T00:00:00Z' };
    const candidate = { id: job.qa_candidate_id, status: 'error', phase: 'scanning_installer', github_run_id: '42',
      failure_summary: summary ?? 'reputation check stopped', winget_id: job.winget_id, version: job.version,
      architecture: job.architecture, installer_sha256: hash, package_profile_sha256: profile };
    if(mode === 'wrong-profile') candidate.package_profile_sha256 = 'C'.repeat(64);
    const store = jobStore(job); let calls = 0;
    const skipDue = new Date().toISOString();
    const nextCheckAt = new Date(Date.now() + 3600_000).toISOString();
    securityHoldsMock.mockImplementationOnce(async () => {
      if (mode === 'concurrent-skip') store.row.qa_resume_due_at = skipDue;
      if (mode === 'changed-identity') store.row.installer_sha256 = 'D'.repeat(64);
      return new Map([[hash.toLowerCase(), { malicious, reason: malicious >= 2 ? 'VirusTotal refused execution for this installer hash.' : malicious ? 'VirusTotal: 1 engine flagged, rechecking daily' : 'VirusTotal: awaiting engine coverage, rechecking daily', nextCheckAt }]]);
    });
    const older = { tested_version: '1.8', installer_sha256: 'C'.repeat(64), virustotal_malicious: 0, virustotal_suspicious: 0,
      tested_at_utc: '2026-11-10T00:00:00Z' };
    const lower = { ...older, tested_version: '1.10', installer_sha256: 'D'.repeat(64) };
    const newest = { ...older, tested_version: '1.11', installer_sha256: 'E'.repeat(64) };
    const compatibilityInput = (row: Pick<typeof older, 'tested_version' | 'installer_sha256'>) => ({
      wingetId: job.winget_id, version: row.tested_version, architecture: job.architecture,
      installerSha256: row.installer_sha256,
    });
    const checkNewer = newerPass && !['missing', 'read-error'].includes(newerPass);
    const allUnavailable = newerPass === 'all-unavailable';
    let newerRows: Array<Omit<typeof older, 'tested_at_utc'> & { tested_at_utc?: string | null }> = [lower, newest];
    let expectedChecks = newerRows;
    if (allUnavailable) {
      newerRows = [
        { ...lower, virustotal_malicious: 1 },
        { ...newest, virustotal_suspicious: 1 },
        { ...newest, tested_version: '1.12' },
      ];
      expectedChecks = [newerRows[2]];
    }
    if (newerPass === 'only-security-held') {
      newerRows = [newest];
      expectedChecks = newerRows;
    }
    if (newerPass === 'stale-test') {
      newerRows = [
        { ...lower, tested_at_utc: '2026-11-08T23:59:59Z' },
        { ...lower, tested_at_utc: job.created_at },
        { ...newest, tested_at_utc: null },
        { tested_version: '1.11', installer_sha256: newest.installer_sha256, virustotal_malicious: 0, virustotal_suspicious: 0 },
      ];
      expectedChecks = [];
    }
    if (newerPass === 'newest-security-held' || newerPass === 'only-security-held') {
      securityHoldsMock.mockResolvedValueOnce(new Map([
        [newest.installer_sha256.toLowerCase(), { reason: 'VirusTotal: 1 engine flagged, rechecking daily', nextCheckAt, malicious: 1 }],
      ]));
    }
    if (newerPass === 'security-lookup-error') {
      securityHoldsMock.mockRejectedValueOnce(new Error('security lookup unavailable'));
    }
    if (newerPass === 'newest-blocked' || allUnavailable) {
      getPackageCompatibilityBlocksMock.mockResolvedValue(new Set([
        packageCompatibilityKey(compatibilityInput(allUnavailable ? newerRows[2] : newest)),
      ]));
    }
    if (newerPass === 'block-error') {
      getPackageCompatibilityBlocksMock.mockRejectedValueOnce(new Error('compatibility lookup unavailable'));
    }
    if (newerPass === 'lost-race') {
      getPackageCompatibilityBlocksMock.mockImplementationOnce(async () => {
        store.row.status = 'cancelled';
        store.row.cancelled_at = new Date().toISOString();
        return new Set();
      });
    }
    if (newerPass === 'completion-error') {
      handleAutoUpdateJobCompletionMock.mockRejectedValueOnce(new Error('completion unavailable'));
    }
    const passedResult = {
      data: newerPass === 'read-error' ? null : [
        older, { ...older, tested_version: '1.9.0' }, ...(checkNewer ? newerRows : []),
      ],
      error: newerPass === 'read-error' ? { message: 'newer version lookup failed' } : null,
    };
    const passedVersions = chain(passedResult);
    passedVersions.gt = vi.fn((_column: string, cutoff: string) => {
      // Keep missing timestamps in the fixture to exercise the route's row guard.
      passedResult.data = passedResult.data?.filter(row => !row.tested_at_utc ||
        Date.parse(row.tested_at_utc) > Date.parse(cutoff)) ?? null;
      return passedVersions;
    });
    let resultReads = 0;
    const from = vi.fn((table: string) => {
      if (table === 'packaging_jobs') return ++calls === 1 ? chain({ data: [structuredClone(store.row)], error: null }) : store.updateQuery();
      if (table === 'qa_candidates') return candidateQuery([candidate]);
      if (table === 'qa_package_results') {
        if (++resultReads > 1) return passedVersions;
        return chain({ data: mode === 'failed-result' ? { outcome: 'Failed' } : null, error: mode === 'read-error' ? { message: 'lookup failed' } : null });
      }
      throw new Error('Unexpected table ' + table);
    });
    const client = { from };
    createServerClientMock.mockReturnValue(client);
    const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
    const result = await response.json();
    if (mode === 'concurrent-skip') {
      expect(result).toMatchObject({ held: 0, failed: 0, resumed: 0 });
      expect(store.row.qa_resume_due_at).toBe(skipDue);
    } else if (newerPass === 'lost-race') {
      expect(result).toMatchObject({ failed: 0, resumed: 0, held: 0, waiting: 0 });
      expect(store.row).toMatchObject({ status: 'cancelled', cancelled_at: expect.any(String), error_code: null });
      expect(store.writes[0].update).toHaveBeenCalledWith(expect.objectContaining({ error_code: 'QA_SUPERSEDED_BY_NEWER_VERSION' }));
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    } else if (['found', 'newest-blocked', 'newest-security-held', 'completion-error'].includes(newerPass ?? '')) {
      const replacement = ['newest-blocked', 'newest-security-held'].includes(newerPass ?? '') ? '1.10' : '1.11';
      const message = `A security check is still holding this version. Version ${replacement} has since passed validation. Deploy ${replacement} instead.`;
      expect(result).toMatchObject({ failed: 1, resumed: 0, held: 0, waiting: 0 });
      expect(store.row).toMatchObject({
        status: 'failed', version: job.version, status_message: message, error_message: message,
        error_code: 'QA_SUPERSEDED_BY_NEWER_VERSION', error_stage: 'validation', error_category: 'installer',
        qa_completed_at: null, completed_at: expect.any(String),
      });
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledExactlyOnceWith(job.id, 'failed', message);
    } else if(mode === 'hold' && malicious >= 2) {
      expect(result).toMatchObject({ failed: 1, resumed: 0, held: 0 });
      expect(store.row.status).toBe('failed');
      expect(store.row.error_code).toBe('QA_SECURITY_FLAGGED_CURRENT_VERSION');
      expect(store.row.error_stage).toBe('validation');
      expect(store.row.error_category).toBe('installer');
      expect(store.row.qa_completed_at).toBeNull();
      expect(store.row.completed_at).toEqual(expect.any(String));
      expect(store.row.status_message).toBe('VirusTotal refused execution for this installer hash.');
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledTimes(1);
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledWith(job.id, 'failed', store.row.status_message);
    } else if(mode === 'changed-identity') {
      expect(result).toMatchObject({ failed: 0, resumed: 0, held: 0 });
      expect(store.row.status).toBe('awaiting_qa');
      expect(store.row.error_code).toBeNull();
      expect(store.row.installer_sha256).toBe('D'.repeat(64));
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    } else if(mode === 'hold') {
      expect(result).toMatchObject({ failed: 0, resumed: 0, held: 1 });
      expect(store.row.status).toBe('awaiting_qa');
      expect(store.row.error_code).toBeNull();
      expect(store.row).not.toHaveProperty('qa_completed_at');
      expect(store.row.status_message).toContain(malicious ? '1 engine flagged' : 'awaiting engine coverage');
      expect(store.row.qa_resume_due_at).toBe(nextCheckAt);
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    } else if(mode === 'read-error') {
      expect(result).toMatchObject({failed:0,resumed:0,waiting:1});
      expect(store.row.status).toBe('awaiting_qa');
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({failed:1,resumed:0,held:0});
      expect(store.row.status).toBe('qa_failed');
      expect(store.row.error_code).toBe('QA_FAILED_EXECUTION_PROFILE');
    }
    if (newerPass) {
      expect(passedVersions.eq).toHaveBeenCalledWith('winget_id', job.winget_id);
      expect(passedVersions.eq).toHaveBeenCalledWith('architecture', job.architecture);
      expect(passedVersions.eq).toHaveBeenCalledWith('outcome', 'Passed');
      expect(passedVersions.gt).toHaveBeenCalledWith('tested_at_utc', job.created_at);
    }
    if (checkNewer && expectedChecks.length) {
      expect(securityHoldsMock).toHaveBeenCalledTimes(2);
      expect(securityHoldsMock).toHaveBeenNthCalledWith(2, client, expectedChecks.map(row => row.installer_sha256));
    } else if (newerPass) {
      expect(securityHoldsMock).toHaveBeenCalledExactlyOnceWith(client, [hash]);
    }
    if (checkNewer && expectedChecks.length && newerPass !== 'security-lookup-error') {
      expect(getPackageCompatibilityBlocksMock).toHaveBeenCalledExactlyOnceWith(client, expectedChecks.map(compatibilityInput));
    } else {
      expect(getPackageCompatibilityBlocksMock).not.toHaveBeenCalled();
    }
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
    expect(from.mock.calls.some(([name]) => name === 'qa_installer_security_holds')).toBe(false);
  });

  it.each([
    { summary: 'VirusTotal: 1 engine flagged, rechecking daily', status: 'awaiting_qa' },
    { summary: 'VirusTotal flagged this exact installer hash (1 malicious verdicts); QA execution refused.', status: 'awaiting_qa' },
    { summary: 'VirusTotal refused execution for this installer hash.', status: 'failed' },
    { summary: 'VirusTotal flagged this exact installer hash (2 malicious verdicts); QA execution refused.', status: 'failed' },
    { summary: 'VirusTotal flagged this exact installer hash (12 malicious verdicts); QA execution refused.', status: 'failed' },
    { summary: 'Installer remained interactive.', status: 'qa_failed' },
  ])('classifies a linked candidate error for the customer: $summary', async ({ summary, status }) => {
    const job = {
      id: 'legacy-candidate-error', status: 'awaiting_qa', winget_id: 'Example.App', version: '1.0',
      architecture: 'x64', qa_candidate_id: 'candidate-error', error_code: null,
      package_config: { sourceType: 'winget', architecture: 'x64' },
    };
    const store = jobStore(job);
    let reads = 0;
    createServerClientMock.mockReturnValue({ from: vi.fn((table: string) => {
      if (table === 'packaging_jobs') {
        return ++reads === 1 ? chain({ data: [structuredClone(store.row)], error: null }) : store.updateQuery();
      }
      if (table === 'qa_candidates') {
        return candidateQuery([{ id: job.qa_candidate_id, status: 'error', phase: null, failure_summary: summary }]);
      }
      throw new Error('Unexpected table ' + table);
    }) });

    const response = await GET(new Request('https://example.test/api/cron/qa-resume', {
      headers: { authorization: 'Bearer secret' },
    }));

    const held = status === 'awaiting_qa';
    expect(await response.json()).toMatchObject({ resumed: 0, failed: held ? 0 : 1, held: held ? 1 : 0 });
    expect(store.row.status).toBe(status);
    if (held) {
      expect(store.row.error_code).toBeNull();
      expect(store.row.status_message).toBe('Installer security review is in progress. Packaging remains on hold.');
      expect(store.row).not.toHaveProperty('completed_at');
      expect(handleAutoUpdateJobCompletionMock).not.toHaveBeenCalled();
    } else {
      expect(store.row.error_code).toBe(status === 'failed' ? 'QA_SECURITY_FLAGGED_CURRENT_VERSION' : 'QA_FAILED_EXECUTION_PROFILE');
      const message = status === 'failed' ? 'VirusTotal refused execution for this installer hash.' : summary;
      expect(store.row.status_message).toBe(message);
      if (status === 'failed') {
        expect(store.row.qa_completed_at).toBeNull();
        expect(store.row.completed_at).toEqual(expect.any(String));
      }
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledWith(job.id, 'failed', message);
    }
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('fails closed when resuming a hosted job with allowAvailableUninstall=true while hosted support is disabled', async () => {
    const prevHostedFlag = process.env.HOSTED_ALLOW_AVAILABLE_UNINSTALL_ENABLED;
    const prevPublicFlag = process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL;
    delete process.env.HOSTED_ALLOW_AVAILABLE_UNINSTALL_ENABLED;
    delete process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL;
    try {
      getFeatureFlagsMock.mockReturnValue({ localPackager: false });
      enforceQaGateMock.mockResolvedValue(undefined);
      getPackageCompatibilityBlockMock.mockResolvedValue(null);
      findPendingApprovalBlocksMock.mockResolvedValue([]);
      const hash = 'A'.repeat(64);
      const profile = 'B'.repeat(64);
      const job = {
        id: 'job-hosted-uninstall-blocked',
        status: 'awaiting_qa',
        tenant_id: 'tenant-1',
        winget_id: 'Example.App',
        display_name: 'Example App',
        publisher: 'Example',
        version: '1.0',
        architecture: 'x64',
        installer_type: 'exe',
        installer_url: 'https://example.test/app.exe',
        installer_sha256: hash,
        install_command: 'app.exe /S',
        uninstall_command: 'app.exe /U',
        install_scope: 'machine',
        detection_rules: [],
        execution_profile_sha256: profile,
        qa_candidate_id: 'cand-pass',
        package_config: {
          sourceType: 'winget',
          architecture: 'x64',
          installerSha256: hash,
          allowAvailableUninstall: true,
        },
        error_code: null,
        error_details: null,
        cancelled_at: null,
        archived_at: null,
        github_run_id: null,
        callback_run_id: null,
        intune_app_id: null,
        qa_resume_due_at: null,
        updated_at: '2026-11-27T00:00:00Z',
      };
      const candidate = {
        id: 'cand-pass',
        status: 'passed',
        phase: 'completed',
        github_run_id: '42',
        failure_summary: null,
        winget_id: job.winget_id,
        version: job.version,
        architecture: job.architecture,
        installer_sha256: hash,
        package_profile_sha256: profile,
      };
      const store = jobStore(job);
      let calls = 0;
      const from = vi.fn((table: string) => {
        if (table === 'packaging_jobs') return ++calls === 1 ? chain({ data: [structuredClone(store.row)], error: null }) : store.updateQuery();
        if (table === 'qa_candidates') return candidateQuery([candidate]);
        if (table === 'qa_package_results') return chain({ data: { outcome: 'Passed' }, error: null });
        throw new Error('Unexpected table ' + table);
      });
      createServerClientMock.mockReturnValue({ from });
      const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
      const result = await response.json();
      expect(result).toMatchObject({ failed: 1, resumed: 0 });
      expect(store.row.status).toBe('failed');
      expect(store.row.error_code).toBe('ALLOW_AVAILABLE_UNINSTALL_UNSUPPORTED_HOSTED');
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      expect(handleAutoUpdateJobCompletionMock).toHaveBeenCalledWith(job.id, 'failed', expect.stringMatching(/allow available uninstall/i));
    } finally {
      if (prevHostedFlag === undefined) delete process.env.HOSTED_ALLOW_AVAILABLE_UNINSTALL_ENABLED;
      else process.env.HOSTED_ALLOW_AVAILABLE_UNINSTALL_ENABLED = prevHostedFlag;
      if (prevPublicFlag === undefined) delete process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL;
      else process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL = prevPublicFlag;
    }
  });

  it('reconciles an earlier WORKFLOW_DISPATCH_UNCONFIRMED job with allowAvailableUninstall=true even when hosted support is disabled', async () => {
    const prevHostedFlag = process.env.HOSTED_ALLOW_AVAILABLE_UNINSTALL_ENABLED;
    const prevPublicFlag = process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL;
    delete process.env.HOSTED_ALLOW_AVAILABLE_UNINSTALL_ENABLED;
    delete process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL;
    try {
      getFeatureFlagsMock.mockReturnValue({ localPackager: false });
      enforceQaGateMock.mockResolvedValue(undefined);
      getPackageCompatibilityBlockMock.mockResolvedValue(null);
      findPendingApprovalBlocksMock.mockResolvedValue([]);
      const hash = 'A'.repeat(64);
      const profile = 'B'.repeat(64);
      const dispatchIdentity = 'c'.repeat(64);
      const job = {
        id: 'job-hosted-unconfirmed-reconcile',
        status: 'awaiting_qa',
        tenant_id: 'tenant-1',
        winget_id: 'Example.App',
        display_name: 'Example App',
        publisher: 'Example',
        version: '1.0',
        architecture: 'x64',
        installer_type: 'exe',
        installer_url: 'https://example.test/app.exe',
        installer_sha256: hash,
        install_command: 'app.exe /S',
        uninstall_command: 'app.exe /U',
        install_scope: 'machine',
        detection_rules: [],
        execution_profile_sha256: profile,
        qa_candidate_id: 'cand-pass',
        package_config: {
          sourceType: 'custom',
          architecture: 'x64',
          installerSha256: hash,
          allowAvailableUninstall: true,
        },
        error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED',
        error_details: {
          workflow_dispatch_unconfirmed_identity: dispatchIdentity,
          workflow_dispatch_unconfirmed_at: '2026-11-27T19:00:00.000Z',
        },
        cancelled_at: null,
        archived_at: null,
        github_run_id: null,
        callback_run_id: null,
        intune_app_id: null,
        qa_resume_due_at: null,
        updated_at: '2026-11-27T19:01:00.000Z',
      };
      const candidate = {
        id: 'cand-pass',
        status: 'passed',
        phase: 'completed',
        github_run_id: '42',
        failure_summary: null,
        winget_id: job.winget_id,
        version: job.version,
        architecture: job.architecture,
        installer_sha256: hash,
        package_profile_sha256: profile,
      };
      const store = jobStore(job);
      let calls = 0;
      const from = vi.fn((table: string) => {
        if (table === 'packaging_jobs') return ++calls === 1 ? chain({ data: [structuredClone(store.row)], error: null }) : store.updateQuery();
        if (table === 'qa_candidates') return candidateQuery([candidate]);
        if (table === 'qa_package_results') return chain({ data: { outcome: 'Passed' }, error: null });
        throw new Error('Unexpected table ' + table);
      });
      createServerClientMock.mockReturnValue({ from });
      triggerPackagingWorkflowMock.mockImplementation(async (_inputs: unknown, _cfg: unknown, opts?: { beforeDispatch?: (id: string) => Promise<void> }) => {
        await opts?.beforeDispatch?.(dispatchIdentity);
        return { triggered: true };
      });
      findPackagingWorkflowRunMock.mockResolvedValue({ id: 987654321 });

      const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
      const result = await response.json();
      expect(result).toMatchObject({ resumed: 1, failed: 0 });
      expect(store.row.status).toBe('packaging');
      expect(store.row.github_run_id).toBe('987654321');
      expect(store.row.error_code).toBeNull();
      expect(store.row.error_details).toBeNull();
      expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
        expect.anything(),
        undefined,
        expect.objectContaining({ reconcileUnconfirmedDispatch: true })
      );
    } finally {
      if (prevHostedFlag === undefined) delete process.env.HOSTED_ALLOW_AVAILABLE_UNINSTALL_ENABLED;
      else process.env.HOSTED_ALLOW_AVAILABLE_UNINSTALL_ENABLED = prevHostedFlag;
      if (prevPublicFlag === undefined) delete process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL;
      else process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL = prevPublicFlag;
    }
  });

  it('preserves WORKFLOW_DISPATCH_UNRECONCILED pre-claim for non-reconcilable unconfirmed hosted jobs when hosted support is disabled', async () => {
    const prevHostedFlag = process.env.HOSTED_ALLOW_AVAILABLE_UNINSTALL_ENABLED;
    const prevPublicFlag = process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL;
    delete process.env.HOSTED_ALLOW_AVAILABLE_UNINSTALL_ENABLED;
    delete process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL;
    try {
      getFeatureFlagsMock.mockReturnValue({ localPackager: false });
      enforceQaGateMock.mockResolvedValue(undefined);
      getPackageCompatibilityBlockMock.mockResolvedValue(null);
      findPendingApprovalBlocksMock.mockResolvedValue([]);
      const hash = 'A'.repeat(64);
      const profile = 'B'.repeat(64);
      const job = {
        id: 'job-hosted-unconfirmed-noncustom',
        status: 'awaiting_qa',
        tenant_id: 'tenant-1',
        winget_id: 'Example.App',
        display_name: 'Example App',
        publisher: 'Example',
        version: '1.0',
        architecture: 'x64',
        installer_type: 'exe',
        installer_url: 'https://example.test/app.exe',
        installer_sha256: hash,
        install_command: 'app.exe /S',
        uninstall_command: 'app.exe /U',
        install_scope: 'machine',
        detection_rules: [],
        execution_profile_sha256: profile,
        qa_candidate_id: 'cand-pass',
        package_config: {
          sourceType: 'winget',
          architecture: 'x64',
          installerSha256: hash,
          allowAvailableUninstall: true,
        },
        error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED',
        error_details: {
          workflow_dispatch_unconfirmed_identity: 'd'.repeat(64),
          workflow_dispatch_unconfirmed_at: '2026-11-27T19:00:00.000Z',
        },
        cancelled_at: null,
        archived_at: null,
        github_run_id: null,
        callback_run_id: null,
        intune_app_id: null,
        qa_resume_due_at: null,
        updated_at: '2026-11-27T19:01:00.000Z',
      };
      const candidate = {
        id: 'cand-pass',
        status: 'passed',
        phase: 'completed',
        github_run_id: '42',
        failure_summary: null,
        winget_id: job.winget_id,
        version: job.version,
        architecture: job.architecture,
        installer_sha256: hash,
        package_profile_sha256: profile,
      };
      const store = jobStore(job);
      let calls = 0;
      const from = vi.fn((table: string) => {
        if (table === 'packaging_jobs') return ++calls === 1 ? chain({ data: [structuredClone(store.row)], error: null }) : store.updateQuery();
        if (table === 'qa_candidates') return candidateQuery([candidate]);
        if (table === 'qa_package_results') return chain({ data: { outcome: 'Passed' }, error: null });
        throw new Error('Unexpected table ' + table);
      });
      createServerClientMock.mockReturnValue({ from });
      const response = await GET(new Request('https://example.test/api/cron/qa-resume', { headers: { authorization: 'Bearer secret' } }));
      const result = await response.json();
      expect(result).toMatchObject({ failed: 1, resumed: 0 });
      expect(store.row.status).toBe('failed');
      expect(store.row.error_code).toBe('WORKFLOW_DISPATCH_UNRECONCILED');
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    } finally {
      if (prevHostedFlag === undefined) delete process.env.HOSTED_ALLOW_AVAILABLE_UNINSTALL_ENABLED;
      else process.env.HOSTED_ALLOW_AVAILABLE_UNINSTALL_ENABLED = prevHostedFlag;
      if (prevPublicFlag === undefined) delete process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL;
      else process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL = prevPublicFlag;
    }
  });

});
