import { createServer } from 'node:http';
import { once } from 'node:events';
import { createClient } from '@supabase/supabase-js';
import { getPackageCompatibilityBlock } from '@/lib/package-eligibility';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  cancelStaleWaitingQaRunsMock,
  createServerClientMock,
  dispatchQaCandidateMock,
  dispatchReaderStaticScanMock,
  getGitHubActionsHealthMock,
  isQaWorkflowRunCompletedMock,
  dispatchCuratedQueueMock,
  readLiveQaInventoryMock,
} = vi.hoisted(() => ({
  cancelStaleWaitingQaRunsMock: vi.fn(),
  createServerClientMock: vi.fn(),
  dispatchQaCandidateMock: vi.fn(),
  dispatchReaderStaticScanMock: vi.fn(),
  getGitHubActionsHealthMock: vi.fn(),
  isQaWorkflowRunCompletedMock: vi.fn(),
  dispatchCuratedQueueMock: vi.fn(async () => ({ handled: false, dispatched: false })),
  readLiveQaInventoryMock: vi.fn(),
}));

vi.mock('@/lib/supabase', () => ({ createServerClient: createServerClientMock }));
vi.mock('@/lib/qa/dispatch', () => ({ dispatchQaCandidate: dispatchQaCandidateMock, dispatchReaderStaticScan: dispatchReaderStaticScanMock }));
vi.mock('@/lib/qa/curated-queue', () => ({ dispatchCuratedQueue: dispatchCuratedQueueMock }));
vi.mock('@/lib/github-actions', () => ({
  getGitHubActionsConfig: () => ({ token: 't', owner: 'o', workflowsRepo: 'w', ref: 'main' }),
}));
vi.mock('@/lib/qa/github-live-qa-inventory', () => ({ readLiveQaInventory: readLiveQaInventoryMock }));
vi.mock('@/lib/qa/github-actions-health', () => ({
  getGitHubActionsHealth: getGitHubActionsHealthMock,
}));
vi.mock('@/lib/qa/github-actions-waiting-runs', () => ({
  cancelStaleWaitingQaRuns: cancelStaleWaitingQaRunsMock,
}));
vi.mock('@/lib/qa/github-actions-run-status', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/qa/github-actions-run-status')>(),
  isQaWorkflowRunCompleted: isQaWorkflowRunCompletedMock,
}));

import { GET, maxDuration } from './route';
import { InstallerPreflightError } from '@/lib/installer-preflight';
import { buildQaPackageIdentity } from '@/lib/qa/package-profile';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';

type QueryResult = {
  data: unknown;
  count?: number;
  error: { message: string; code?: string } | null;
};

const CATALOG_ID = '00000000-0000-4000-8000-000000000001';
const DEPLOYMENT_ID = '00000000-0000-4000-8000-000000000002';

function testUuid(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function query(result: QueryResult) {
  const builder: Record<string, unknown> = {};
  for (const method of ['eq', 'in', 'is', 'order', 'limit', 'or', 'select', 'lte', 'delete']) {
    builder[method] = vi.fn(() => builder);
  }
  builder.maybeSingle = vi.fn(async () => result);
  builder.then = (
    onFulfilled?: (value: QueryResult) => unknown,
    onRejected?: (reason: unknown) => unknown
  ) => Promise.resolve(result).then(onFulfilled, onRejected);
  return builder;
}

function candidate(profileKind: 'catalog-default' | 'deployment-config', installerSha256 = 'A'.repeat(64)) {
  const profileInput = {
    profileKind,
    wingetId: 'Example.App',
    displayName: 'Example',
    publisher: 'Contoso',
    version: '1.2.3',
    architecture: 'x64',
    installerSha256,
    sourceInstallerType: 'nullsoft',
    silentArgs: '/S',
    uninstallCommand: 'REGISTRY_UNINSTALL:Example:/S',
    installScope: 'machine',
    nestedInstallerType: '',
    nestedInstallerFiles: [],
    psadtConfig: DEFAULT_PSADT_CONFIG,
    detectionRules: [],
  };
  const identity = buildQaPackageIdentity(profileInput);
  return {
    id: profileKind === 'deployment-config' ? DEPLOYMENT_ID : CATALOG_ID,
    winget_id: profileInput.wingetId,
    version: profileInput.version,
    architecture: profileInput.architecture,
    installer_sha256: profileInput.installerSha256,
    installer_url: 'https://example.com/installer.exe',
    package_profile_sha256: identity.packageProfileSha256,
    test_config: {
      profileKind,
      packageProfileCanonicalJson: identity.canonicalJson,
      packageProfileSha256: identity.packageProfileSha256,
    },
    priority: profileKind === 'deployment-config' ? 1000 : 0,
    enqueued_at: '2026-08-08T12:00:00.000Z',
    next_retry_at: '-infinity',
    updated_at: '2026-08-08T12:00:00.000Z',
    attempts: 0,
    status: 'queued',
    test_level: 'psadt-package',
  };
}

function createSupabaseStub(
  queued: Array<ReturnType<typeof candidate>>,
  additionalPages: Array<Array<ReturnType<typeof candidate>>> = [],
  options: {
    compatibilityClient?: Pick<import('@supabase/supabase-js').SupabaseClient, 'from'>;
    legacyQueue?: boolean;
    block?: string;
    compatibilityError?: boolean;
    lostOwnership?: boolean;
    paused?: boolean;
    requiredPackagerCommit?: string | null;
    claimNullIds?: string[];
    grantEligibleIds?: string[];
    grantError?: { message: string; code?: string };
    vtRetryAtBySha?: Record<string, string>;
    vtBudgetError?: { message: string; code?: string };
    vtBudgetThrownError?: Error;
    claimBlockedIds?: string[];
    claimErrorById?: Record<string, { message: string; code?: string }>;
    supersedeError?: { message: string; code?: string };
    activeCandidates?: Array<Record<string, unknown>>;
    timeoutRequeueError?: { message: string; code?: string };
    terminalRecoveryError?: { message: string; code?: string };
  } = {}
) {
  const supersededIds: string[] = [];
  const claimedIds: string[] = [];
  const claimAttemptIds: string[] = [];
  const retryUpdates: Array<{ values: Record<string, unknown>; filters: Record<string, string> }> = [];
  const rollbackIds: string[] = [];
  const ownershipFilters: Record<string, unknown> = {};
  const rollbackPayloads: Array<Record<string, unknown>> = [];
  const terminalErrorIds: string[] = [];
  const terminalErrorPayloads: Array<Record<string, unknown>> = [];
  const orFilters: string[] = [];
  const supersedePayloads: Array<Record<string, unknown>> = [];
  const queuePages = [queued, ...additionalPages];
  const allQueued = queuePages.flat();
  let activeCandidates = [...(options.activeCandidates || [])];
  let queuePageIndex = 0;

  const client = {
    rpc: vi.fn(async (name: string, args: { p_id?: string; p_candidate_id?: string; p_sha256?: string }) => {
      if (options.legacyQueue && name === 'qa_queue_run_hints') return { data: null, error: { code: 'PGRST202' } };
      if (name === 'qa_retest_grant_eligible') return {
        data: options.grantEligibleIds?.includes(args.p_candidate_id!) === true,
        error: options.grantError || null,
      };
      if (name === 'qa_vt_candidate_lookup_retry_at') {
        if (options.vtBudgetThrownError) throw options.vtBudgetThrownError;
        return {
          data: options.vtRetryAtBySha?.[args.p_sha256!] ?? null,
          error: options.vtBudgetError ?? null,
        };
      }
      if (name !== 'claim_qa_work') return { data: '2026-09-24T12:30:00.000Z', error: null };
      const id = args.p_id!;
      claimAttemptIds.push(id);
      if (options.claimBlockedIds?.includes(id)) return { data: { reason: 'package_compatibility_blocked' }, error: null };
      const claimError = options.claimErrorById?.[id];
      if (claimError) return { data: null, error: claimError };
      if (options.claimNullIds?.includes(id)) return { data: null, error: null };
      const row = allQueued.find(entry => entry.id === id);
      if (row) claimedIds.push(id);
      return { data: row ? { row: { ...row, status: 'dispatched', attempts: row.attempts + 1, dispatched_at: new Date().toISOString() } } : null, error: null };
    }),
    from: vi.fn((table: string) => {
      if (table === 'qa_package_blocks') {
        if (options.compatibilityClient) return options.compatibilityClient.from(table);
        const data = options.block ? [{ ...queued[0], block_code: options.block }] : [];
        return query({ data, count: data.length, error: options.compatibilityError
          ? { message: 'Compatibility gate unavailable' } : null });
      }
      if (table === 'qa_installer_security_holds') return query({ data: [], error: null });
      if (table === 'qa_source_backoff') return query({ data: null, error: null });
      if (table === 'qa_pipeline_control') {
        return query({
          data: {
            paused: options.paused === true,
            reason: options.paused ? 'Golden VM maintenance' : null,
            required_packager_commit: options.requiredPackagerCommit ?? null,
            scheduler_packager_commit: null,
            scheduler_seen_at: null,
            updated_at: '2026-08-11T12:00:00.000Z',
          },
          error: null,
        });
      }
      if (table !== 'qa_candidates') throw new Error(`Unexpected table: ${table}`);
      return {
        select: vi.fn((columns: string) => {
          if (options.legacyQueue && columns.includes('deferred_since')) return query({ data: null, error: { code: '42703', message: 'missing column' } });
          if (columns === '*') return query({ data: activeCandidates, error: null });
          if (columns === 'id') {
            return query({ data: activeCandidates.map(({ id }) => ({ id })), error: null });
          }
          if (columns.includes('package_profile_sha256')) {
            const data = queuePages[queuePageIndex++] || [];
            const builder = query({ data, error: null }) as Record<string, unknown>;
            builder.or = vi.fn((filter: string) => {
              orFilters.push(filter);
              return builder;
            });
            return builder;
          }
          throw new Error(`Unexpected select: ${columns}`);
        }),
        update: vi.fn((values: Record<string, unknown>) => {
          if (options.lostOwnership) {
            const builder = query({ data: [], error: null });
            builder.eq = builder.is = vi.fn((column: string, value: unknown) => {
              ownershipFilters[column] = value;
              return builder;
            });
            return builder;
          }
          if (values.status === 'superseded') {
            supersedePayloads.push(values);
            let ids: string[] = [];
            const builder = query({ data: [], error: null }) as Record<string, unknown>;
            builder.in = vi.fn((_column: string, value: string[]) => {
              ids = value;
              return builder;
            });
            builder.eq = vi.fn((column: string, value: string) => {
              if (column === 'id') ids = [value];
              return builder;
            });
            builder.select = vi.fn(() => {
              if (options.supersedeError) {
                return query({ data: null, error: options.supersedeError });
              }
              supersededIds.push(...ids);
              return query({ data: ids.map((id) => ({ id })), error: null });
            });
            return builder;
          }

          if (values.status === 'dispatched') {
            let id = '';
            const builder = query({ data: null, error: null }) as Record<string, unknown>;
            builder.eq = vi.fn((column: string, value: string) => {
              if (column === 'id') id = value;
              return builder;
            });
            builder.maybeSingle = vi.fn(async () => {
              claimAttemptIds.push(id);
              const claimError = options.claimErrorById?.[id];
              if (claimError) return { data: null, error: claimError };
              if (options.claimNullIds?.includes(id)) return { data: null, error: null };
              const row = allQueued.find((entry) => entry.id === id) || null;
              if (row) claimedIds.push(id);
              return { data: row ? { ...row, ...values } : null, error: null };
            });
            return builder;
          }

          if (values.status === 'queued') {
            rollbackPayloads.push(values);
            const builder = query({ data: [{ id: true }], error: options.timeoutRequeueError || null }) as Record<string, unknown>;
            builder.eq = vi.fn((column: string, value: string) => {
              if (column === 'id' && !options.timeoutRequeueError) {
                rollbackIds.push(value);
                activeCandidates = activeCandidates.filter((candidate) => candidate.id !== value);
              }
              return builder;
            });
            return builder;
          }

          if (values.status === 'error') {
            terminalErrorPayloads.push(values);
            const builder = query({ data: [{ id: true }], error: options.terminalRecoveryError || null }) as Record<string, unknown>;
            builder.eq = vi.fn((column: string, value: string) => {
              if (column === 'id' && !options.terminalRecoveryError) {
                terminalErrorIds.push(value);
                activeCandidates = activeCandidates.filter((candidate) => candidate.id !== value);
              }
              return builder;
            });
            return builder;
          }

          if ('next_retry_at' in values) {
            const filters: Record<string, string> = {};
            retryUpdates.push({ values, filters });
            const builder = query({ data: [{ id: true }], error: null });
            builder.eq = vi.fn((column: string, value: string) => {
              filters[column] = value;
              return builder;
            });
            return builder;
          }

          throw new Error(`Unexpected update: ${JSON.stringify(values)}`);
        }),
      };
    }),
  };
  return {
    client,
    supersededIds,
    supersedePayloads,
    claimedIds,
    claimAttemptIds,
    retryUpdates,
    rollbackIds,
    ownershipFilters,
    rollbackPayloads,
    terminalErrorIds,
    terminalErrorPayloads,
    orFilters,
  };
}

function cronRequest(): Request {
  return new Request('https://intuneget.com/api/cron/qa-dispatch', {
    headers: { authorization: 'Bearer test-cron-secret' },
  });
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.clearAllMocks();
  // No test may reach api.github.com.
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({}) }));
  process.env.CRON_SECRET = 'test-cron-secret';
  dispatchQaCandidateMock.mockResolvedValue(undefined);
  dispatchReaderStaticScanMock.mockReset().mockResolvedValue(false);
  getGitHubActionsHealthMock.mockResolvedValue({ operational: true, status: 'operational' });
  cancelStaleWaitingQaRunsMock.mockResolvedValue({ cancelledRunIds: [], conflictedRunIds: [] });
  readLiveQaInventoryMock.mockResolvedValue({ state: 'complete', inventory: { total_count: 0, workflow_runs: [] } });
  isQaWorkflowRunCompletedMock.mockResolvedValue(false);
});

it('allows large installer preflight the same bounded window as customer packaging', () => {
  expect(maxDuration).toBe(300);
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.QA_MAINTENANCE_MODE;
  delete process.env.CRON_SECRET;
});

describe('GET /api/cron/qa-dispatch', () => {
  it('reaches the scan-only helper only after both fair queues and live inventory are empty', async () => {
    const stub = createSupabaseStub([]); createServerClientMock.mockReturnValue(stub.client);
    dispatchReaderStaticScanMock.mockResolvedValue(true);
    const response = await GET(cronRequest());
    expect(await response.json()).toMatchObject({ dispatched: true, reason: 'reader_static_scan_dispatched' });
    expect(dispatchReaderStaticScanMock).toHaveBeenCalledWith(stub.client);
    expect(dispatchQaCandidateMock).not.toHaveBeenCalled(); expect(stub.claimAttemptIds).toEqual([]);
  });

  it('keeps ordinary work ahead of scan-only work', async () => {
    const stub = createSupabaseStub([candidate('deployment-config')]); createServerClientMock.mockReturnValue(stub.client);
    dispatchReaderStaticScanMock.mockResolvedValue(true);
    expect(await (await GET(cronRequest())).json()).toMatchObject({ dispatched: true, candidateId: DEPLOYMENT_ID });
    expect(dispatchReaderStaticScanMock).not.toHaveBeenCalled();
  });

  it('keeps curated work ahead of scan-only work', async () => {
    const stub = createSupabaseStub([]); createServerClientMock.mockReturnValue(stub.client);
    dispatchCuratedQueueMock.mockResolvedValueOnce({ handled: true, dispatched: true });
    await GET(cronRequest()); expect(dispatchReaderStaticScanMock).not.toHaveBeenCalled();
  });

  it('does not reach scan-only work with a live workflow owner', async () => {
    const stub = createSupabaseStub([]); createServerClientMock.mockReturnValue(stub.client);
    readLiveQaInventoryMock.mockResolvedValue({ state: 'complete', inventory: { total_count: 1, workflow_runs: [
      { id: 777, status: 'queued', event: 'workflow_dispatch', head_branch: 'main', path: '.github/workflows/intune-qa.yml', created_at: new Date().toISOString() },
    ] } });
    await GET(cronRequest()); expect(dispatchReaderStaticScanMock).not.toHaveBeenCalled();
  });

  it('does not reach scan-only work while an ordinary candidate is active', async () => {
    const now = new Date().toISOString();
    const active = { ...candidate('deployment-config'), status: 'running', started_at: now, dispatched_at: now, updated_at: now };
    const stub = createSupabaseStub([], [], { activeCandidates: [active] }); createServerClientMock.mockReturnValue(stub.client);
    expect(await (await GET(cronRequest())).json()).toMatchObject({ reason: 'qa_active' });
    expect(dispatchReaderStaticScanMock).not.toHaveBeenCalled();
  });

  const vcppRequeueError = { code: 'P0001', message: 'Active VC++ authorization cannot be requeued' };

  it.each(['dispatched', 'running'])('retains a guarded %s VC++ run and dispatches the next fair queued app', async status => {
    const active = { ...candidate('catalog-default'), id: testUuid(50), status,
      attempts: 1, dispatched_at: '2026-09-24T17:57:36Z',
      started_at: status === 'running' ? '2026-09-24T17:57:41Z' : null,
      github_run_id: '36037902554', github_run_url: 'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/36037902554' };
    const next = candidate('deployment-config');
    const stub = createSupabaseStub([next], [], { activeCandidates: [active], timeoutRequeueError: vcppRequeueError });
    createServerClientMock.mockReturnValue(stub.client);
    isQaWorkflowRunCompletedMock.mockResolvedValue(true);

    const response = await GET(cronRequest());
    expect(await response.json()).toMatchObject({ dispatched: true, candidateId: next.id, reconciled: 1 });
    expect(stub.rollbackIds).toEqual([]);
    expect(stub.terminalErrorIds).toEqual([active.id]);
    expect(stub.terminalErrorPayloads[0]).toMatchObject({ status: 'error',
      github_run_id: active.github_run_id, github_run_url: active.github_run_url,
      dispatched_at: active.dispatched_at, started_at: active.started_at,
      failure_summary: 'Single-attempt VC++ dispatch ended without a terminal report; automatic retry is forbidden.' });
    expect(stub.terminalErrorPayloads[0]).not.toHaveProperty('attempts');
    expect(stub.claimedIds).toEqual([next.id]);
    expect(dispatchQaCandidateMock).toHaveBeenCalledOnce();
  });

  it.each([
    { code: 'P0001', message: 'An unrelated guard refused the update' },
    { code: '42501', message: 'Active VC++ authorization cannot be requeued' },
  ])('does not suppress an unrelated timeout write error: $code $message', async error => {
    const active = { ...candidate('catalog-default'), status: 'dispatched', attempts: 1,
      dispatched_at: '2026-09-24T17:57:36Z', started_at: null, github_run_id: null };
    const stub = createSupabaseStub([], [], { activeCandidates: [active], timeoutRequeueError: error });
    createServerClientMock.mockReturnValue(stub.client);
    await expect(GET(cronRequest())).rejects.toEqual(error);
    expect(stub.terminalErrorIds).toEqual([]);
    expect(dispatchQaCandidateMock).not.toHaveBeenCalled();
  });

  it('stops rather than dispatching another app when guarded terminal recovery fails', async () => {
    const error = { code: '42501', message: 'Terminal recovery denied' };
    const active = { ...candidate('catalog-default'), status: 'dispatched', attempts: 1,
      dispatched_at: '2026-09-24T17:57:36Z', started_at: null, github_run_id: null };
    const stub = createSupabaseStub([candidate('deployment-config')], [], {
      activeCandidates: [active], timeoutRequeueError: vcppRequeueError, terminalRecoveryError: error });
    createServerClientMock.mockReturnValue(stub.client);
    await expect(GET(cronRequest())).rejects.toEqual(error);
    expect(stub.claimedIds).toEqual([]);
    expect(dispatchQaCandidateMock).not.toHaveBeenCalled();
  });

  const liveInventory = (status: string, id = 456) => ({
    state: 'complete', inventory: { total_count: 1,
      workflow_runs: [{ id, status, path: '.github/workflows/intune-qa.yml' }] },
  });

  it.each(['unknown', 'in_progress'])('defers idle claims and cleanup for %s inventory', async state => {
    const stub = createSupabaseStub([candidate('catalog-default')]);
    createServerClientMock.mockReturnValue(stub.client);
    readLiveQaInventoryMock.mockResolvedValue(state === 'unknown' ? { state: 'unknown' } : liveInventory(state));
    expect(await (await GET(cronRequest())).json()).toMatchObject({
      reason: state === 'unknown' ? 'qa_inventory_unknown' : 'foreign_qa_run_active',
    });
    expect(cancelStaleWaitingQaRunsMock).not.toHaveBeenCalled();
    expect(dispatchCuratedQueueMock).not.toHaveBeenCalled();
    expect(stub.client.rpc).not.toHaveBeenCalled();
    expect(stub.supersedePayloads).toEqual([]);
  });

  it.each(['unknown', 'in_progress'])('preserves a stalled candidate retry budget for %s inventory', async state => {
    const active = { ...candidate('catalog-default'), status: 'dispatched', attempts: 1,
      dispatched_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
      started_at: null, github_run_id: null };
    const stub = createSupabaseStub([], [], { activeCandidates: [active] });
    createServerClientMock.mockReturnValue(stub.client);
    readLiveQaInventoryMock.mockResolvedValue(state === 'unknown' ? { state: 'unknown' } : liveInventory(state));
    expect(await (await GET(cronRequest())).json()).toMatchObject({
      reason: state === 'unknown' ? 'qa_inventory_unknown' : 'foreign_qa_run_active',
    });
    expect(cancelStaleWaitingQaRunsMock).not.toHaveBeenCalled();
    expect(dispatchCuratedQueueMock).not.toHaveBeenCalled();
    expect(stub.client.rpc).not.toHaveBeenCalled();
    expect(stub.rollbackIds).toEqual([]);
    expect(stub.terminalErrorIds).toEqual([]);
    expect(active.attempts).toBe(1);
  });

  it('retains stale never-started orphan cleanup and reads inventory first', async () => {
    const stub = createSupabaseStub([candidate('catalog-default')]);
    createServerClientMock.mockReturnValue(stub.client);
    readLiveQaInventoryMock.mockResolvedValue(liveInventory('queued'));
    cancelStaleWaitingQaRunsMock.mockResolvedValue({ cancelledRunIds: [456], conflictedRunIds: [] });
    expect(await (await GET(cronRequest())).json()).toMatchObject({ reason: 'stale_waiting_run_cancelled' });
    expect(readLiveQaInventoryMock.mock.invocationCallOrder[0]).toBeLessThan(
      cancelStaleWaitingQaRunsMock.mock.invocationCallOrder[0]);
    expect(stub.client.rpc).not.toHaveBeenCalled();
    expect(dispatchCuratedQueueMock).not.toHaveBeenCalled();
  });

  it.each(['queued', 'waiting', 'pending', 'requested'])('defers new ordinary and curated claims behind an unstarted %s run', async status => {
    const stub = createSupabaseStub([candidate('catalog-default')]);
    createServerClientMock.mockReturnValue(stub.client);
    readLiveQaInventoryMock.mockResolvedValue(liveInventory(status));
    expect(await (await GET(cronRequest())).json()).toMatchObject({ reason: 'foreign_qa_run_pending', reconciled: 0 });
    expect(cancelStaleWaitingQaRunsMock).toHaveBeenCalledTimes(1);
    expect(dispatchCuratedQueueMock).not.toHaveBeenCalled();
    expect(stub.client.rpc).not.toHaveBeenCalled();
    expect(stub.supersedePayloads).toEqual([]);
  });

  describe('uncancellable queued foreign run', () => {
    beforeEach(() => {
      cancelStaleWaitingQaRunsMock.mockResolvedValue({ cancelledRunIds: [], conflictedRunIds: [456] });
    });
    const OLD = 3 * 60 * 60 * 1000;
    const runDetail = (createdMsAgo: number, over: Record<string, unknown> = {}) => ({
      id: 456, status: 'queued', path: '.github/workflows/intune-qa.yml',
      event: 'workflow_dispatch', head_branch: 'main',
      created_at: new Date(Date.now() - createdMsAgo).toISOString(), ...over,
    });
    const jobsNone = { total_count: 0, jobs: [] };
    const jobsPresent = { total_count: 1, jobs: [{ id: 1, status: 'queued' }] };
    function stubGitHub(detail: unknown, jobs: unknown, detailOk = true, jobsOk = true) {
      const fetchMock = vi.fn(async (url: string) => url.includes('/jobs')
        ? { ok: jobsOk, status: jobsOk ? 200 : 500, json: async () => jobs }
        : { ok: detailOk, status: detailOk ? 200 : 500, json: async () => detail });
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    }
    async function run(inventory = liveInventory('queued')) {
      const stub = createSupabaseStub([candidate('catalog-default')]);
      createServerClientMock.mockReturnValue(stub.client);
      readLiveQaInventoryMock.mockResolvedValue(inventory);
      return (await GET(cronRequest())).json();
    }

    it('dispatches past an old matching queued run with zero jobs', async () => {
      const fetchMock = stubGitHub(runDetail(OLD), jobsNone);
      expect(await run()).toMatchObject({ dispatched: true });
      expect(cancelStaleWaitingQaRunsMock).toHaveBeenCalledTimes(1);
      expect(dispatchCuratedQueueMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls.map(c => c[0]).some(u => u.includes('/jobs?filter=latest&per_page=1'))).toBe(true);
    });

    const hour = 60 * 60_000;
    it.each([
      { scenario: 'orphan predating a lost POST', claimAge: 20 * 60_000, runAge: OLD, recover: true },
      { scenario: 'day-old unrelated orphan', claimAge: hour, runAge: 24 * hour, recover: true },
      ...[3, 24, 720].map(h => ({ scenario: `same-age jobless run after ${h} hours`, claimAge: h * hour, runAge: h * hour, recover: true })),
      { scenario: 'recent possible owner', claimAge: hour, runAge: hour, recover: false },
      { scenario: 'no exact cancellation conflict', claimAge: OLD, runAge: OLD, conflict: false, recover: false },
      { scenario: 'job appeared after cancellation', claimAge: OLD, runAge: OLD, jobs: jobsPresent, recover: false },
      { scenario: 'incomplete jobs response', claimAge: OLD, runAge: OLD, jobs: { total_count: 0 }, recover: false },
      { scenario: 'wrong branch', claimAge: OLD, runAge: OLD, ref: 'other', recover: false },
    ])('guards unlinked claims with $scenario', async (entry) => {
      const { claimAge, runAge, recover } = entry;
      const active = { ...candidate('catalog-default'), status: 'dispatched', attempts: 1, github_run_id: null,
        started_at: null, dispatched_at: new Date(Date.now() - claimAge).toISOString() };
      const stub = createSupabaseStub([candidate('deployment-config')], [], { activeCandidates: [active] });
      createServerClientMock.mockReturnValue(stub.client);
      readLiveQaInventoryMock.mockResolvedValue(liveInventory('queued'));
      if ('conflict' in entry && !entry.conflict) {
        cancelStaleWaitingQaRunsMock.mockResolvedValue({ cancelledRunIds: [], conflictedRunIds: [999] });
      }
      stubGitHub(runDetail(runAge, 'ref' in entry ? { head_branch: entry.ref } : {}), 'jobs' in entry ? entry.jobs : jobsNone);
      const body = await (await GET(cronRequest())).json();
      expect(body).toMatchObject(recover ? { dispatched: true, reconciled: 1 } : { dispatched: false, reason: 'qa_active' });
      expect(stub.rollbackIds).toEqual(recover ? [active.id] : []);
      expect(stub.claimedIds).toEqual(recover ? [DEPLOYMENT_ID] : []);
    });

    it('rechecks the run and its jobs after a 409 before recovering an expired claim', async () => {
      const { cancelStaleWaitingQaRuns } = await vi.importActual<typeof import('@/lib/qa/github-actions-waiting-runs')>(
        '@/lib/qa/github-actions-waiting-runs'
      );
      cancelStaleWaitingQaRunsMock.mockImplementationOnce(cancelStaleWaitingQaRuns);
      const detail = runDetail(OLD);
      const active = { ...candidate('catalog-default'), status: 'dispatched', attempts: 1,
        github_run_id: null, started_at: null, dispatched_at: detail.created_at };
      const stub = createSupabaseStub([candidate('deployment-config')], [], { activeCandidates: [active] });
      createServerClientMock.mockReturnValue(stub.client);
      readLiveQaInventoryMock.mockResolvedValue(liveInventory('queued'));
      const requests: string[] = [];
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        const { pathname, searchParams } = new URL(url);
        requests.push((init?.method ?? 'GET') + ' ' + pathname.split('/').pop());
        if (pathname.endsWith('/runs')) {
          return Response.json({ workflow_runs: searchParams.get('status') === 'queued' ? [detail] : [] });
        }
        if (pathname.endsWith('/456/cancel')) return new Response(null, { status: 409 });
        if (pathname.endsWith('/456/jobs')) return Response.json(jobsNone);
        if (pathname.endsWith('/456')) return Response.json(detail);
        throw new Error('Unexpected request');
      });
      expect(await (await GET(cronRequest())).json()).toMatchObject({ dispatched: true, reconciled: 1 });
      expect(requests).toEqual(['GET runs', 'GET runs', 'GET jobs', 'GET 456', 'POST cancel', 'GET 456', 'GET jobs']);
      expect(stub.rollbackIds).toEqual([active.id]);
      expect(stub.claimedIds).toEqual([DEPLOYMENT_ID]);
    });

    it('still blocks an old queued run that has jobs (between jobs)', async () => {
      stubGitHub(runDetail(OLD), jobsPresent);
      expect(await run()).toMatchObject({ reason: 'foreign_qa_run_pending' });
      expect(dispatchCuratedQueueMock).not.toHaveBeenCalled();
    });

    it('blocks when the jobs lookup fails or is malformed', async () => {
      stubGitHub(runDetail(OLD), jobsNone, true, false);
      expect(await run()).toMatchObject({ reason: 'foreign_qa_run_pending' });
      stubGitHub(runDetail(OLD), { total_count: 0 });
      expect(await run()).toMatchObject({ reason: 'foreign_qa_run_pending' });
      expect(dispatchCuratedQueueMock).not.toHaveBeenCalled();
    });

    it.each([
      ['a non workflow_dispatch event', { event: 'push' }],
      ['a different head branch', { head_branch: 'other' }],
    ])('blocks an old zero-job queued run with %s', async (_name, over) => {
      stubGitHub(runDetail(OLD, over), jobsNone);
      expect(await run()).toMatchObject({ reason: 'foreign_qa_run_pending' });
      expect(dispatchCuratedQueueMock).not.toHaveBeenCalled();
    });

    it('still blocks on a fresh queued run', async () => {
      stubGitHub(runDetail(60 * 60 * 1000), jobsNone);
      expect(await run()).toMatchObject({ reason: 'foreign_qa_run_pending' });
      expect(dispatchCuratedQueueMock).not.toHaveBeenCalled();
    });

    it('still blocks when the run detail cannot be verified', async () => {
      stubGitHub(runDetail(OLD), jobsNone, false);
      expect(await run()).toMatchObject({ reason: 'foreign_qa_run_pending' });
    });

    it('still blocks on an old waiting run and on any in_progress run', async () => {
      stubGitHub(runDetail(OLD, { status: 'waiting' }), jobsNone);
      expect(await run(liveInventory('waiting'))).toMatchObject({ reason: 'foreign_qa_run_pending' });
      stubGitHub(runDetail(OLD), jobsNone);
      expect(await run({ state: 'complete', inventory: { total_count: 2, workflow_runs: [
        { id: 456, status: 'queued', path: '.github/workflows/intune-qa.yml' },
        { id: 457, status: 'in_progress', path: '.github/workflows/intune-qa.yml' } ] } }))
        .toMatchObject({ reason: 'foreign_qa_run_active' });
    });
  });

  it('does not mistake the candidate own unlinked queued run for an executing foreign owner', async () => {
    const active = { ...candidate('catalog-default'), status: 'dispatched', attempts: 1,
      dispatched_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
      started_at: null, github_run_id: null };
    const stub = createSupabaseStub([], [], { activeCandidates: [active] });
    createServerClientMock.mockReturnValue(stub.client);
    readLiveQaInventoryMock.mockResolvedValue(liveInventory('queued'));
    cancelStaleWaitingQaRunsMock.mockResolvedValue({ cancelledRunIds: [456], conflictedRunIds: [] });
    expect(await (await GET(cronRequest())).json()).toMatchObject({ reason: 'stale_waiting_run_cancelled' });
    expect(stub.rollbackIds).toEqual([]);
    expect(stub.terminalErrorIds).toEqual([]);
  });

  it.each(['foreign', 'clear', 'unknown'])('checks live inventory after terminal reconciliation when it is %s', async state => {
    const active = { ...candidate('catalog-default'), status: 'running', phase: 'publishing', attempts: 1,
      dispatched_at: '2026-09-24T17:57:36Z', started_at: '2026-09-24T17:57:41Z', github_run_id: '123' };
    const queued = candidate('deployment-config');
    const stub = createSupabaseStub([queued], [], { activeCandidates: [active] });
    createServerClientMock.mockReturnValue(stub.client);
    isQaWorkflowRunCompletedMock.mockResolvedValue(true);
    if (state === 'foreign') readLiveQaInventoryMock.mockResolvedValue(liveInventory('in_progress'));
    if (state === 'unknown') readLiveQaInventoryMock.mockResolvedValue({ state: 'unknown' });
    const body = await (await GET(cronRequest())).json();
    expect(body.reconciled).toBe(1);
    expect(readLiveQaInventoryMock).toHaveBeenCalledTimes(1);
    expect(cancelStaleWaitingQaRunsMock).not.toHaveBeenCalled();
    expect(stub.terminalErrorIds).toEqual([active.id]);
    if (state === 'clear') {
      expect(dispatchCuratedQueueMock).toHaveBeenCalledTimes(1);
      expect(stub.claimedIds).toEqual([queued.id]);
    } else {
      expect(body.reason).toBe(state === 'unknown' ? 'qa_inventory_unknown' : 'foreign_qa_run_pending');
      expect(dispatchCuratedQueueMock).not.toHaveBeenCalled();
      expect(stub.client.rpc).not.toHaveBeenCalled();
    }
  });

  it('defers malformed linked run identity before cleanup or candidate mutations', async () => {
    const active = { ...candidate('catalog-default'), status: 'dispatched', attempts: 1,
      dispatched_at: '2026-09-24T18:00:00Z', started_at: null, github_run_id: 'invalid' };
    const stub = createSupabaseStub([], [], { activeCandidates: [active] });
    createServerClientMock.mockReturnValue(stub.client);
    expect(await (await GET(cronRequest())).json()).toMatchObject({ reason: 'qa_inventory_unknown' });
    expect(cancelStaleWaitingQaRunsMock).not.toHaveBeenCalled();
    expect(stub.rollbackIds).toEqual([]);
    expect(stub.terminalErrorIds).toEqual([]);
    expect(stub.client.rpc).not.toHaveBeenCalled();
  });

  it('supersedes an exact held payload before claiming and dispatches an unaffected payload', async () => {
    const held = candidate('deployment-config');
    const allowed = candidate('catalog-default', 'B'.repeat(64));
    const { client, claimedIds, supersededIds } = createSupabaseStub([held, allowed], [], { block: 'failed_managed_lifecycle' });
    createServerClientMock.mockReturnValue(client);
    const response = await GET(cronRequest());
    expect(response.status).toBe(200);
    expect(supersededIds).toContain(held.id);
    expect(claimedIds).toEqual([allowed.id]);
    expect(dispatchQaCandidateMock).toHaveBeenCalledTimes(1);
  });

  it('fails closed without claiming when the compatibility lookup fails', async () => {
    const { client, claimedIds } = createSupabaseStub([candidate('catalog-default')], [], { compatibilityError: true });
    createServerClientMock.mockReturnValue(client);
    await expect(GET(cronRequest())).rejects.toThrow('Compatibility gate unavailable');
    expect(claimedIds).toEqual([]);
    expect(dispatchQaCandidateMock).not.toHaveBeenCalled();
  });

  it('dispatches a managed failure only with an exact eligible diagnostic grant', async () => {
    const row = candidate('catalog-default');
    const { client, claimedIds, supersededIds } = createSupabaseStub([row], [], { block: 'failed_managed_lifecycle', grantEligibleIds: [row.id] });
    createServerClientMock.mockReturnValue(client);
    await GET(cronRequest());
    expect(claimedIds).toEqual([row.id]);
    expect(supersededIds).toEqual([]);
    expect(client.rpc).toHaveBeenCalledWith('qa_retest_grant_eligible', { p_candidate_id: row.id });
    expect(dispatchQaCandidateMock).toHaveBeenCalledTimes(1);
  });

  it('never uses a diagnostic grant for another compatibility block', async () => {
    const row = candidate('catalog-default');
    const { client, claimedIds, supersededIds } = createSupabaseStub([row], [], { block: 'unsupported_dependency_shape', grantEligibleIds: [row.id] });
    createServerClientMock.mockReturnValue(client);
    await GET(cronRequest());
    expect(client.rpc).not.toHaveBeenCalledWith('qa_retest_grant_eligible', expect.anything());
    expect(claimedIds).toEqual([]);
    expect(supersededIds).toContain(row.id);
  });

  it('fails closed when diagnostic grant eligibility cannot be verified', async () => {
    const row = candidate('catalog-default');
    const { client, claimedIds } = createSupabaseStub([row], [], { block: 'failed_managed_lifecycle', grantError: { message: 'Grant gate unavailable' } });
    createServerClientMock.mockReturnValue(client);
    await expect(GET(cronRequest())).rejects.toEqual({ message: 'Grant gate unavailable' });
    expect(claimedIds).toEqual([]);
    expect(dispatchQaCandidateMock).not.toHaveBeenCalled();
  });

  it('advances the fair queue when the locked claim rejects a formerly eligible grant', async () => {
    const held = candidate('deployment-config');
    const next = candidate('catalog-default', 'B'.repeat(64));
    const { client, claimedIds, supersededIds } = createSupabaseStub([held, next], [], {
      block: 'failed_managed_lifecycle', grantEligibleIds: [held.id], claimBlockedIds: [held.id],
    });
    createServerClientMock.mockReturnValue(client);
    await GET(cronRequest());
    expect(supersededIds).toContain(held.id);
    expect(claimedIds).toEqual([next.id]);
    expect(dispatchQaCandidateMock).toHaveBeenCalledTimes(1);
  });

  it('does not reconcile or dispatch candidates while maintenance is paused', async () => {
    const row = candidate('catalog-default');
    const { client, claimedIds } = createSupabaseStub([row], [], { paused: true });
    createServerClientMock.mockReturnValue(client);

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      dispatched: false,
      reason: 'maintenance_paused',
      maintenanceReason: 'Golden VM maintenance',
    });
    expect(claimedIds).toEqual([]);
    expect(dispatchQaCandidateMock).not.toHaveBeenCalled();
  });

  it('does not reconcile or dispatch candidates while maintenance is paused by the server switch', async () => {
    process.env.QA_MAINTENANCE_MODE = 'true';
    const row = candidate('catalog-default');
    const { client, claimedIds } = createSupabaseStub([row], [], { paused: false });
    createServerClientMock.mockReturnValue(client);

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      dispatched: false,
      reason: 'maintenance_paused',
      maintenanceReason: null,
    });
    expect(claimedIds).toEqual([]);
    expect(dispatchQaCandidateMock).not.toHaveBeenCalled();
  });

  it('does not reconcile or dispatch when production serves the wrong packager release', async () => {
    const row = candidate('catalog-default');
    const { client, claimedIds } = createSupabaseStub([row], [], {
      requiredPackagerCommit: 'F'.repeat(40),
    });
    createServerClientMock.mockReturnValue(client);

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(body).toMatchObject({
      success: true,
      dispatched: false,
      reason: 'packager_release_pending',
    });
    expect(claimedIds).toEqual([]);
    expect(dispatchQaCandidateMock).not.toHaveBeenCalled();
  });

  it('dispatches queued work during degraded Actions performance when nothing is active', async () => {
    const queued = candidate('deployment-config');
    const stub = createSupabaseStub([queued]);
    createServerClientMock.mockReturnValue(stub.client);
    getGitHubActionsHealthMock.mockResolvedValue({ operational: true, status: 'degraded_performance' });

    expect(await (await GET(cronRequest())).json()).toMatchObject({ dispatched: true, candidateId: queued.id });
    expect(stub.claimedIds).toEqual([queued.id]);
    expect(dispatchQaCandidateMock).toHaveBeenCalledTimes(1);
  });

  it('preserves a delayed dispatch and its retry budget during degraded Actions performance', async () => {
    const active = { ...candidate('catalog-default'), status: 'dispatched', attempts: 2,
      dispatched_at: '2026-09-24T18:00:00Z', started_at: null, github_run_id: null };
    const stub = createSupabaseStub([candidate('deployment-config')], [], { activeCandidates: [active] });
    createServerClientMock.mockReturnValue(stub.client);
    getGitHubActionsHealthMock.mockResolvedValue({ operational: true, status: 'degraded_performance' });
    cancelStaleWaitingQaRunsMock.mockResolvedValue({ cancelledRunIds: [36037902554], conflictedRunIds: [] });

    expect(await (await GET(cronRequest())).json()).toEqual({
      success: true, dispatched: false, reason: 'github_actions_unavailable',
      githubActionsStatus: 'degraded_performance',
    });
    expect(cancelStaleWaitingQaRunsMock).not.toHaveBeenCalled();
    expect(stub.rollbackIds).toEqual([]);
    expect(stub.terminalErrorIds).toEqual([]);
    expect(stub.claimedIds).toEqual([]);
    expect(dispatchQaCandidateMock).not.toHaveBeenCalled();
  });

  it('does not reconcile or dispatch while GitHub Actions is unavailable', async () => {
    const row = candidate('catalog-default');
    const { client, claimedIds } = createSupabaseStub([row]);
    createServerClientMock.mockReturnValue(client);
    getGitHubActionsHealthMock.mockResolvedValue({
      operational: false,
      status: 'major_outage',
    });

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      dispatched: false,
      reason: 'github_actions_unavailable',
      githubActionsStatus: 'major_outage',
    });
    expect(claimedIds).toEqual([]);
    expect(dispatchQaCandidateMock).not.toHaveBeenCalled();
  });

  it('cancels a stale environment-waiting run before reconciling or dispatching', async () => {
    const row = candidate('catalog-default');
    const { client, claimedIds } = createSupabaseStub([row]);
    createServerClientMock.mockReturnValue(client);
    cancelStaleWaitingQaRunsMock.mockResolvedValue({ cancelledRunIds: [34677693680], conflictedRunIds: [] });

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      dispatched: false,
      reason: 'stale_waiting_run_cancelled',
      cancelledRuns: 1,
    });
    expect(claimedIds).toEqual([]);
    expect(dispatchQaCandidateMock).not.toHaveBeenCalled();
  });

  it.each([
    { minutes: 20, earlierCompleted: false },
    { minutes: 360, earlierCompleted: false },
    { minutes: 20, earlierCompleted: true },
  ])('stops on a rate limit after $minutes minutes with earlierCompleted=$earlierCompleted', async ({ minutes, earlierCompleted }) => {
    const started = new Date(Date.now() - minutes * 60_000).toISOString();
    const active = { ...candidate('catalog-default'), status: 'running', started_at: started,
      updated_at: started, github_run_id: '123' };
    const earlier = { ...active, id: DEPLOYMENT_ID, github_run_id: '122', attempts: 1 };
    const stub = createSupabaseStub([], [], { activeCandidates: earlierCompleted ? [earlier, active] : [active] });
    createServerClientMock.mockReturnValue(stub.client);
    if (earlierCompleted) isQaWorkflowRunCompletedMock.mockResolvedValueOnce(true);
    const { isQaWorkflowRunCompleted } = await vi.importActual<typeof import('@/lib/qa/github-actions-run-status')>(
      '@/lib/qa/github-actions-run-status'
    );
    isQaWorkflowRunCompletedMock.mockImplementationOnce(isQaWorkflowRunCompleted);
    vi.mocked(fetch).mockResolvedValueOnce(new Response('Forbidden', {
      status: 403, headers: { 'x-ratelimit-remaining': '0' },
    }));

    const response = await GET(cronRequest());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true, dispatched: false, reason: 'github_actions_unavailable',
      githubActionsStatus: 'rate_limited', retryAt: expect.any(String),
    });
    expect(stub.rollbackIds).toEqual(earlierCompleted ? [earlier.id] : []);
    expect(stub.terminalErrorIds).toEqual([]);
    expect(stub.claimAttemptIds).toEqual([]);
    expect(dispatchCuratedQueueMock).not.toHaveBeenCalled();
    expect(dispatchQaCandidateMock).not.toHaveBeenCalled();
    expect(dispatchReaderStaticScanMock).not.toHaveBeenCalled();
  });

  it('propagates ordinary run inspection errors', async () => {
    const active = { ...candidate('catalog-default'), status: 'running', github_run_id: '123' };
    const stub = createSupabaseStub([], [], { activeCandidates: [active] });
    createServerClientMock.mockReturnValue(stub.client);
    const error = new Error('Could not inspect QA workflow 123 (403).');
    isQaWorkflowRunCompletedMock.mockRejectedValueOnce(error);
    await expect(GET(cronRequest())).rejects.toBe(error);
  });

  it('requeues a stale candidate as soon as its exact QA workflow has completed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-13T11:00:00.000Z'));
    try {
      const active = {
        ...candidate('catalog-default'),
        status: 'running',
        attempts: 1,
        dispatched_at: '2026-09-13T10:35:00.000Z',
        started_at: '2026-09-13T10:40:00.000Z',
        phase_updated_at: '2026-09-13T10:45:00.000Z',
        updated_at: '2026-09-13T10:45:00.000Z',
        github_run_id: '34748233863',
        github_run_url: 'https://github.com/example/workflows/actions/runs/34748233863',
      };
      const { client, rollbackIds, rollbackPayloads } = createSupabaseStub([], [], {
        activeCandidates: [active],
      });
      createServerClientMock.mockReturnValue(client);
      isQaWorkflowRunCompletedMock.mockResolvedValue(true);

      const response = await GET(cronRequest());
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toMatchObject({ reason: 'queue_empty', reconciled: 1 });
      expect(isQaWorkflowRunCompletedMock).toHaveBeenCalledWith('34748233863');
      expect(rollbackIds).toContain(active.id);
      expect(rollbackPayloads).toContainEqual(expect.objectContaining({
        status: 'queued',
        github_run_id: null,
        phase: null,
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a stale candidate active while its exact QA workflow is still running', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-13T11:00:00.000Z'));
    try {
      const active = {
        ...candidate('catalog-default'),
        status: 'running',
        attempts: 1,
        dispatched_at: '2026-09-13T10:35:00.000Z',
        started_at: '2026-09-13T10:40:00.000Z',
        phase_updated_at: '2026-09-13T10:45:00.000Z',
        updated_at: '2026-09-13T10:45:00.000Z',
        github_run_id: '34748233863',
      };
      const { client, rollbackIds } = createSupabaseStub([], [], {
        activeCandidates: [active],
      });
      createServerClientMock.mockReturnValue(client);

      const response = await GET(cronRequest());
      const body = await response.json();

      expect(body).toMatchObject({ reason: 'qa_active', reconciled: 0 });
      expect(isQaWorkflowRunCompletedMock).toHaveBeenCalledWith('34748233863');
      expect(rollbackIds).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('unblocks a stale dispatch before charging another app timeout attempt', async () => {
    const active = { ...candidate('catalog-default'), status: 'dispatched', attempts: 2,
      dispatched_at: '2026-09-24T18:00:00Z', started_at: null, github_run_id: null };
    const { client, rollbackIds, terminalErrorIds, claimedIds } = createSupabaseStub([], [], { activeCandidates: [active] });
    createServerClientMock.mockReturnValue(client);
    cancelStaleWaitingQaRunsMock.mockResolvedValue({ cancelledRunIds: [36037902554], conflictedRunIds: [] });
    expect(await (await GET(cronRequest())).json()).toMatchObject({ reason: 'stale_waiting_run_cancelled' });
    expect(rollbackIds).toEqual([]);
    expect(terminalErrorIds).toEqual([]);
    expect(claimedIds).toEqual([]);
  });

  it('retains an unfinished workflow and its run ID even beyond the hard timeout', async () => {
    const active = { ...candidate('catalog-default'), status: 'running', phase: 'publishing', attempts: 1,
      dispatched_at: '2026-09-24T17:57:36Z', started_at: '2026-09-24T17:57:41Z',
      github_run_id: '36037902554' };
    const { client, rollbackIds, terminalErrorIds } = createSupabaseStub([], [], { activeCandidates: [active] });
    createServerClientMock.mockReturnValue(client);
    isQaWorkflowRunCompletedMock.mockResolvedValue(false);
    expect(await (await GET(cronRequest())).json()).toMatchObject({ reason: 'qa_active', reconciled: 0 });
    expect(rollbackIds).toEqual([]);
    expect(terminalErrorIds).toEqual([]);
    expect(isQaWorkflowRunCompletedMock).toHaveBeenCalledWith('36037902554');
  });

  it('preserves a cancelled publisher for publication-only recovery even when cron wins the race', async () => {
    const active = { ...candidate('catalog-default'), status: 'running', phase: 'publishing', attempts: 1,
      dispatched_at: '2026-09-24T17:57:36Z', started_at: '2026-09-24T17:57:41Z', github_run_id: '36037902554' };
    const { client, rollbackIds, terminalErrorPayloads } = createSupabaseStub([], [], { activeCandidates: [active] });
    createServerClientMock.mockReturnValue(client);
    isQaWorkflowRunCompletedMock.mockResolvedValue(true);
    await GET(cronRequest());
    expect(rollbackIds).toEqual([]);
    expect(terminalErrorPayloads).toContainEqual(expect.objectContaining({
      failure_summary: 'QA result publication did not complete; inspect the protected workflow run.',
    }));
    expect(terminalErrorPayloads[0]).not.toHaveProperty('github_run_id');
  });

  it('reports an unstarted dispatch as infrastructure failure, not failed installation', async () => {
    const active = { ...candidate('catalog-default'), status: 'dispatched', attempts: 2,
      dispatched_at: '2026-09-24T18:00:00Z', started_at: null, github_run_id: null };
    const { client, terminalErrorPayloads } = createSupabaseStub([], [], { activeCandidates: [active] });
    createServerClientMock.mockReturnValue(client);
    await GET(cronRequest());
    expect(terminalErrorPayloads).toContainEqual(expect.objectContaining({
      failure_summary: 'The QA workflow did not start before the dispatch timeout.',
    }));
  });

  it('never inspects orphaned runs while a fresh VM lifecycle is executing', async () => {
    const active = { ...candidate('catalog-default'), status: 'running', attempts: 1,
      dispatched_at: new Date().toISOString(), started_at: new Date().toISOString(), github_run_id: '123' };
    const { client } = createSupabaseStub([], [], { activeCandidates: [active] });
    createServerClientMock.mockReturnValue(client);
    expect(await (await GET(cronRequest())).json()).toMatchObject({ reason: 'qa_active' });
    expect(cancelStaleWaitingQaRunsMock).not.toHaveBeenCalled();
    expect(readLiveQaInventoryMock).not.toHaveBeenCalled();
  });

  it('supersedes an invalid row and dispatches the valid row behind it', async () => {
    const invalid = candidate('catalog-default');
    invalid.id = testUuid(10);
    invalid.priority = 1000;
    invalid.test_config.profileKind = 'legacy' as never;
    const valid = candidate('catalog-default');
    const { client, supersededIds, supersedePayloads, claimedIds } = createSupabaseStub([
      invalid,
      valid,
    ]);
    createServerClientMock.mockReturnValue(client);

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      dispatched: true,
      candidateId: valid.id,
      scanned: 2,
      superseded: 1,
    });
    expect(supersededIds).toEqual([invalid.id]);
    expect(supersedePayloads).toEqual([
      expect.objectContaining({
        status: 'superseded',
        finished_at: expect.any(String),
        failure_summary: 'Superseded before dispatch: wrong-profile-kind.',
        updated_at: expect.any(String),
      }),
    ]);
    expect(claimedIds).toEqual([valid.id]);
    expect(dispatchQaCandidateMock).toHaveBeenCalledOnce();
  });

  it('dispatches FIFO without the hints RPC or deferral column', async () => {
    const first = candidate('catalog-default'), second = candidate('catalog-default');
    second.id = testUuid(51);
    const { client, claimedIds } = createSupabaseStub([first, second], [], { legacyQueue: true });
    createServerClientMock.mockReturnValue(client);
    expect(await (await GET(cronRequest())).json()).toMatchObject({ dispatched: true, candidateId: first.id });
    expect(claimedIds).toEqual([first.id]);
  });

  it('dispatches a current deployment-config profile', async () => {
    const deploymentConfig = candidate('deployment-config');
    const { client, supersededIds, claimedIds } = createSupabaseStub([deploymentConfig]);
    createServerClientMock.mockReturnValue(client);

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(body).toMatchObject({ dispatched: true, candidateId: deploymentConfig.id });
    expect(supersededIds).toEqual([]);
    expect(claimedIds).toEqual([deploymentConfig.id]);
  });

  it('supersedes an ARM64 payload instead of sending it to the x64 VM', async () => {
    const arm64 = candidate('deployment-config');
    arm64.architecture = 'arm64';
    const { client, supersededIds, supersedePayloads, claimedIds } =
      createSupabaseStub([arm64]);
    createServerClientMock.mockReturnValue(client);

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(body).toMatchObject({ dispatched: false, superseded: 1 });
    expect(supersededIds).toEqual([arm64.id]);
    expect(supersedePayloads).toEqual([
      expect.objectContaining({
        failure_summary:
          'Superseded before dispatch: runner-architecture-unsupported.',
      }),
    ]);
    expect(claimedIds).toEqual([]);
    expect(dispatchQaCandidateMock).not.toHaveBeenCalled();
  });

  it('supersedes a row whose canonical profile does not match its installer', async () => {
    const invalid = candidate('catalog-default');
    invalid.installer_sha256 = 'B'.repeat(64);
    const { client, supersededIds, claimedIds } = createSupabaseStub([invalid]);
    createServerClientMock.mockReturnValue(client);

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(body).toMatchObject({ dispatched: false, reason: 'queue_empty', superseded: 1 });
    expect(supersededIds).toEqual([invalid.id]);
    expect(claimedIds).toEqual([]);
    expect(dispatchQaCandidateMock).not.toHaveBeenCalled();
  });

  it('uses keyset pages to reach a valid row behind a full stale page', async () => {
    const stalePage = Array.from({ length: 100 }, (_, index) => {
      const row = candidate('catalog-default');
      row.id = testUuid(100 + index);
      row.test_config.profileKind = 'legacy' as never;
      return row;
    });
    const valid = candidate('catalog-default');
    valid.id = testUuid(999);
    const { client, supersededIds, claimedIds, orFilters } = createSupabaseStub(
      stalePage,
      [[valid]]
    );
    createServerClientMock.mockReturnValue(client);

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(body).toMatchObject({
      dispatched: true,
      candidateId: valid.id,
      scanned: 101,
      superseded: 100,
    });
    expect(supersededIds).toHaveLength(100);
    expect(claimedIds).toEqual([valid.id]);
    expect(orFilters).toEqual([
      `priority.lt.0,and(priority.eq.0,enqueued_at.gt."2026-08-08T12:00:00.000Z"),and(priority.eq.0,enqueued_at.eq."2026-08-08T12:00:00.000Z",id.gt."${testUuid(199)}")`,
    ]);
  });

  it('defers a candidate when the VirusTotal budget is full and dispatches the next candidate', async () => {
    const first = candidate('catalog-default');
    const second = candidate('catalog-default', 'B'.repeat(64));
    second.id = testUuid(21);
    const retryAt = new Date(Date.now() + 60_000).toISOString();
    const { client, claimAttemptIds, retryUpdates } = createSupabaseStub([first, second], [], {
      vtRetryAtBySha: { [first.installer_sha256.toLowerCase()]: retryAt },
    });
    createServerClientMock.mockReturnValue(client);

    const response = await GET(cronRequest());

    expect(await response.json()).toMatchObject({ dispatched: true, candidateId: second.id, vtBudgetDeferred: 1 });
    expect(retryUpdates).toEqual([
      { values: { next_retry_at: retryAt }, filters: { id: first.id, status: 'queued', attempts: first.attempts, updated_at: first.updated_at } },
    ]);
    expect(claimAttemptIds).toEqual([second.id]);
    expect(dispatchQaCandidateMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: second.id }));
  });

  it.each([
    { kind: 'returns an error', vtBudgetError: { message: 'Budget lookup failed', code: 'PGRST202' } },
    { kind: 'throws', vtBudgetThrownError: new Error('Budget lookup failed') },
  ])('dispatches the candidate when the VirusTotal budget RPC $kind', async options => {
    const row = candidate('catalog-default');
    const { client, claimAttemptIds, retryUpdates } = createSupabaseStub([row], [], options);
    createServerClientMock.mockReturnValue(client);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const response = await GET(cronRequest());

      expect(await response.json()).toMatchObject({ dispatched: true, candidateId: row.id, vtBudgetDeferred: 0 });
      expect(client.rpc).toHaveBeenCalledWith('qa_vt_candidate_lookup_retry_at', {
        p_sha256: row.installer_sha256.toLowerCase(),
      });
      expect(retryUpdates).toEqual([]);
      expect(claimAttemptIds).toEqual([row.id]);
      expect(dispatchQaCandidateMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: row.id }));
      expect(warn).toHaveBeenCalledWith('Could not check the VirusTotal budget before QA dispatch');
    } finally {
      warn.mockRestore();
    }
  });

  it('stops when a compare-and-set claim is lost instead of claiming another row', async () => {
    const first = candidate('catalog-default');
    first.id = testUuid(20);
    const second = candidate('catalog-default');
    second.id = testUuid(21);
    const { client, claimAttemptIds, claimedIds } = createSupabaseStub([first, second], [], {
      claimNullIds: [first.id],
    });
    createServerClientMock.mockReturnValue(client);

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(body).toMatchObject({ dispatched: false, reason: 'claim_lost' });
    expect(claimAttemptIds).toEqual([first.id]);
    expect(claimedIds).toEqual([]);
    expect(dispatchQaCandidateMock).not.toHaveBeenCalled();
  });

  it('treats the single-active unique-index race as a lost claim', async () => {
    const row = candidate('catalog-default');
    const { client, claimAttemptIds } = createSupabaseStub([row], [], {
      claimErrorById: {
        [row.id]: { message: 'duplicate key', code: '23505' },
      },
    });
    createServerClientMock.mockReturnValue(client);

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(body).toMatchObject({ dispatched: false, reason: 'claim_lost' });
    expect(claimAttemptIds).toEqual([row.id]);
    expect(dispatchQaCandidateMock).not.toHaveBeenCalled();
  });

  it('supersedes invalid queue metadata without blocking a valid row', async () => {
    const invalid = candidate('catalog-default');
    invalid.id = testUuid(30);
    invalid.priority = Number.NaN;
    const valid = candidate('catalog-default');
    valid.id = testUuid(31);
    const { client, supersededIds, claimedIds } = createSupabaseStub([invalid, valid]);
    createServerClientMock.mockReturnValue(client);

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(body).toMatchObject({ dispatched: true, candidateId: valid.id, superseded: 1 });
    expect(supersededIds).toEqual([invalid.id]);
    expect(claimedIds).toEqual([valid.id]);
  });

  it('defers a repeatable HTTP 422 and gives the next ordinary candidate a turn', async () => {
    const rejected = { ...candidate('catalog-default'), id: testUuid(50), attempts: 2 };
    const peer = { ...candidate('catalog-default'), id: testUuid(51) };
    const { client, claimedIds, rollbackPayloads } = createSupabaseStub([rejected, peer]);
    createServerClientMock.mockReturnValue(client);
    dispatchQaCandidateMock.mockImplementation(async row => {
      if (row.id === rejected.id) throw Object.assign(new Error('Invalid workflow inputs'), { dispatchStatus: 422 });
    });
    const before = Date.now();
    expect(await (await GET(cronRequest())).json()).toMatchObject({ dispatched: true, candidateId: peer.id });
    expect(claimedIds).toEqual([rejected.id, peer.id]);
    expect(rollbackPayloads).toMatchObject([{ attempts: 2, status: 'queued', dispatched_at: null }]);
    expect(Date.parse(String(rollbackPayloads[0].next_retry_at))).toBeGreaterThan(before);
  });

  it.each([401, 403, 404, 429])('releases the claim without charging an attempt or sending another POST on %i', async dispatchStatus => {
    const row = { ...candidate('deployment-config'), attempts: 1 };
    const stub = createSupabaseStub([row, candidate('catalog-default')]);
    createServerClientMock.mockReturnValue(stub.client);
    const refusal = Object.assign(new Error('GitHub refused dispatch'), { dispatchStatus });
    dispatchQaCandidateMock.mockRejectedValueOnce(refusal);
    await expect(GET(cronRequest())).rejects.toBe(refusal);
    expect(stub.rollbackPayloads).toMatchObject([{ attempts: 1, status: 'queued', dispatched_at: null }]);
    expect(stub.claimedIds).toEqual([row.id]);
  });

  it('retains the dispatch identity when GitHub acceptance is unknown', async () => {
    const row = candidate('catalog-default');
    const { client, rollbackIds } = createSupabaseStub([row]);
    createServerClientMock.mockReturnValue(client);
    dispatchQaCandidateMock.mockRejectedValueOnce(new Error('GitHub unavailable'));

    await expect(GET(cronRequest())).rejects.toThrow('GitHub unavailable');

    expect(rollbackIds).toEqual([]);
  });

  it.each([0, 8].flatMap(earlierAttempts => [
    'PREFLIGHT_UNAVAILABLE', 'PREFLIGHT_STATE_UNAVAILABLE',
    'PREFLIGHT_IN_PROGRESS', 'UPSTREAM_UNAVAILABLE',
  ].map(code => ({ earlierAttempts, code }))))('keeps $code honest after $earlierAttempts earlier attempts and dispatches the next candidate', async ({ earlierAttempts, code }) => {
    const unavailable = candidate('catalog-default');
    unavailable.id = testUuid(50);
    unavailable.attempts = earlierAttempts;
    const valid = candidate('catalog-default');
    valid.id = testUuid(51);
    const { client, claimedIds, rollbackIds, rollbackPayloads } = createSupabaseStub([
      unavailable,
      valid,
    ]);
    createServerClientMock.mockReturnValue(client);
    dispatchQaCandidateMock
      .mockRejectedValueOnce(new InstallerPreflightError(
        code,
        'Installer download returned HTTP 403',
        true,
      ))
      .mockResolvedValueOnce(undefined);

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ dispatched: true, candidateId: valid.id });
    expect(claimedIds).toEqual([unavailable.id, valid.id]);
    expect(rollbackIds).toEqual([unavailable.id]);
    expect(rollbackPayloads).toContainEqual(expect.objectContaining({
      status: 'queued',
      attempts: earlierAttempts + 1,
      failure_summary: 'Installer verification is blocked. The app was not tested. Automatic source rechecks remain scheduled.',
      next_retry_at: '2026-09-24T12:30:00.000Z',
      enqueued_at: expect.any(String),
    }));
    expect(rollbackPayloads[0]).not.toHaveProperty('deferred_since');
  });

  it.each(['INSTALLER_NOT_FOUND', 'INSTALLER_ACCESS_DENIED'])('backs off the publisher source for %s without quarantining it', async code => {
    const row = candidate('catalog-default');
    const { client, supersededIds, rollbackPayloads } = createSupabaseStub([row]);
    createServerClientMock.mockReturnValue(client);
    dispatchQaCandidateMock.mockRejectedValueOnce(new InstallerPreflightError(code, 'Publisher rejected the download', false));

    const response = await GET(cronRequest());

    expect(await response.json()).toMatchObject({
      dispatched: false,
      reason: 'installer_unavailable',
      candidateId: row.id,
      code,
      superseded: 0,
    });
    expect(client.rpc).toHaveBeenCalledWith('record_qa_source_failure', expect.objectContaining({
      p_candidate_id: row.id,
      p_attempt: 1,
    }));
    expect(rollbackPayloads).toContainEqual(expect.objectContaining({
      status: 'queued',
      next_retry_at: '2026-09-24T12:30:00.000Z',
    }));
    expect(supersededIds).toEqual([]);
  });

  it('returns after a preflight wall-clock deadline so Vercel can release the claim', async () => {
    const unavailable = candidate('catalog-default');
    unavailable.id = testUuid(54);
    const waiting = candidate('catalog-default');
    waiting.id = testUuid(55);
    const { client, claimedIds, rollbackIds, rollbackPayloads } = createSupabaseStub([
      unavailable,
      waiting,
    ]);
    createServerClientMock.mockReturnValue(client);
    dispatchQaCandidateMock.mockRejectedValueOnce(new InstallerPreflightError(
      'PREFLIGHT_DEADLINE_EXCEEDED',
      'Installer verification exceeded the wall-clock deadline',
      true,
    ));

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      dispatched: false,
      reason: 'installer_unavailable',
      installerUnavailable: {
        candidateId: unavailable.id,
        code: 'PREFLIGHT_DEADLINE_EXCEEDED',
        attempts: 1,
        exhausted: false,
      },
    });
    expect(claimedIds).toEqual([unavailable.id]);
    expect(rollbackIds).toEqual([unavailable.id]);
    expect(rollbackPayloads).toContainEqual(expect.objectContaining({
      status: 'queued',
      attempts: 1,
      dispatched_at: null,
    }));
    expect(dispatchQaCandidateMock).toHaveBeenCalledTimes(1);
  });

  it('persists an installer cooldown after repeated failures and continues dispatching', async () => {
    const unavailable = candidate('catalog-default');
    unavailable.id = testUuid(52);
    unavailable.attempts = 1;
    const valid = candidate('catalog-default');
    valid.id = testUuid(53);
    const { client, claimedIds, terminalErrorIds, rollbackPayloads } = createSupabaseStub([
      unavailable,
      valid,
    ]);
    createServerClientMock.mockReturnValue(client);
    dispatchQaCandidateMock
      .mockRejectedValueOnce(new InstallerPreflightError(
        'PREFLIGHT_UNAVAILABLE',
        'Installer download returned HTTP 403',
        true,
      ))
      .mockResolvedValueOnce(undefined);

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ dispatched: true, candidateId: valid.id });
    expect(claimedIds).toEqual([unavailable.id, valid.id]);
    expect(terminalErrorIds).toEqual([]);
    expect(rollbackPayloads).toContainEqual(expect.objectContaining({
      status: 'queued',
      attempts: 2,
      next_retry_at: '2026-09-24T12:30:00.000Z',
    }));
  });

  it('supersedes an installer quarantined by the shared customer preflight', async () => {
    const row = candidate('catalog-default');
    const { client, supersededIds, rollbackIds } = createSupabaseStub([row]);
    createServerClientMock.mockReturnValue(client);
    dispatchQaCandidateMock.mockRejectedValueOnce(new InstallerPreflightError(
      'HASH_MISMATCH',
      'The publisher currently serves different bytes for this version.',
      false,
      'B'.repeat(64),
    ));

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      dispatched: false,
      reason: 'installer_quarantined',
      candidateId: row.id,
      code: 'HASH_MISMATCH',
      superseded: 1,
    });
    expect(supersededIds).toEqual([row.id]);
    expect(rollbackIds).toEqual([]);
  });

  it('dispatches the next candidate after quarantining a deterministic bad tuple', async () => {
    const quarantined = candidate('catalog-default');
    quarantined.id = testUuid(40);
    const valid = candidate('catalog-default');
    valid.id = testUuid(41);
    const { client, supersededIds, claimedIds } = createSupabaseStub([
      quarantined,
      valid,
    ]);
    createServerClientMock.mockReturnValue(client);
    dispatchQaCandidateMock
      .mockRejectedValueOnce(new InstallerPreflightError(
        'MANIFEST_CHANGED',
        'The exact tuple no longer exists in the trusted manifest.',
        false,
      ))
      .mockResolvedValueOnce(undefined);

    const response = await GET(cronRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      dispatched: true,
      candidateId: valid.id,
      superseded: 1,
    });
    expect(supersededIds).toEqual([quarantined.id]);
    expect(claimedIds).toEqual([quarantined.id, valid.id]);
  });

  it('does not claim anything when superseding an invalid profile fails', async () => {
    const invalid = candidate('catalog-default');
    invalid.test_config.profileKind = 'legacy' as never;
    const { client, claimAttemptIds } = createSupabaseStub([invalid], [], {
      supersedeError: { message: 'database unavailable' },
    });
    createServerClientMock.mockReturnValue(client);

    await expect(GET(cronRequest())).rejects.toMatchObject({
      message: 'database unavailable',
    });
    expect(claimAttemptIds).toEqual([]);
  });
});

it('serves an authenticated HTTP tick with 100 exact tuples and bounded PostgREST requests', async () => {
  const page = Array.from({ length: 100 }, (_, i) => ({
    ...candidate('catalog-default', i.toString(16).padStart(64, '0').toUpperCase()), id: testUuid(i + 100),
  }));
  const requests: URL[] = [];
  const db = createClient('https://fixture.invalid', 'fixture', { global: {
    fetch: async input => {
      const url = new URL(String(input));
      requests.push(url);
      const batch = url.searchParams.get('installer_sha256')?.startsWith('in.');
      return Response.json([], { headers: batch ? { 'Content-Range': '*/0' } : {} });
    },
  } });
  for (const row of page) {
    await getPackageCompatibilityBlock(db as never, {
      wingetId: row.winget_id, version: row.version, architecture: row.architecture,
      installerSha256: row.installer_sha256,
    });
  }
  expect(requests).toHaveLength(100);
  requests.length = 0;
  const stub = createSupabaseStub(page, [], { compatibilityClient: db });
  createServerClientMock.mockReturnValue(stub.client);
  const server = createServer(async (req, res) => {
    try {
      const response = await GET(new Request('http://localhost' + req.url, {
        headers: { authorization: req.headers.authorization || '' },
      }));
      res.writeHead(response.status).end(await response.text());
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture port');
    const url = 'http://127.0.0.1:' + address.port + '/api/cron/qa-dispatch';
    const localFetch = originalFetch;
    expect((await localFetch(url)).status).toBe(401);
    expect(requests).toHaveLength(0);
    const response = await localFetch(url, { headers: cronRequest().headers });
    expect(await response.json()).toMatchObject({ dispatched: true, scanned: 100, candidateId: page[0].id });
    expect(requests).toHaveLength(2);
    expect(requests.every(url => url.href.length < 4096)).toBe(true);
    expect(stub.claimedIds).toEqual([page[0].id]);
    expect(dispatchQaCandidateMock).toHaveBeenCalledOnce();
  } finally {
    server.close();
  }
});

it.each([
  Object.assign(new Error('Rejected'), { dispatchStatus: 422 }),
  new InstallerPreflightError('HASH_MISMATCH', 'changed', false),
  new InstallerPreflightError('PREFLIGHT_UNAVAILABLE', 'offline', true),
])('stops after losing ownership during $message', async error => {
  const stub = createSupabaseStub([candidate('deployment-config'), candidate('catalog-default')], [], { lostOwnership: true });
  createServerClientMock.mockReturnValue(stub.client);
  dispatchQaCandidateMock.mockRejectedValueOnce(error);
  expect(await (await GET(cronRequest())).json()).toMatchObject({ dispatched: false, reason: 'claim_lost' });
  expect(stub.claimedIds).toEqual([DEPLOYMENT_ID]);
  expect(stub.ownershipFilters).toMatchObject({
    id: DEPLOYMENT_ID, status: 'dispatched', attempts: 1, github_run_id: null,
    dispatched_at: expect.any(String), updated_at: expect.any(String),
    phase_updated_at: null, activity_updated_at: null,
  });
  expect(dispatchReaderStaticScanMock).not.toHaveBeenCalled();
});

it('stops reconciliation when a heartbeat wins the update', async () => {
  const active = { ...candidate('catalog-default'), status: 'running', attempts: 1,
    started_at: '2026-01-01T00:00:00Z', github_run_id: '123' };
  const stub = createSupabaseStub([candidate('deployment-config')], [], { activeCandidates: [active], lostOwnership: true });
  createServerClientMock.mockReturnValue(stub.client);
  isQaWorkflowRunCompletedMock.mockResolvedValue(true);
  expect(await (await GET(cronRequest())).json()).toMatchObject({ reason: 'claim_lost' });
  expect(stub.claimedIds).toEqual([]);
  expect(stub.ownershipFilters).toMatchObject({
    id: active.id, status: active.status, github_run_id: active.github_run_id,
    attempts: active.attempts, updated_at: active.updated_at,
  });
});

it('keeps an expired unlinked dispatch while a queued run may still own it', async () => {
  const active = { ...candidate('catalog-default'), status: 'dispatched', attempts: 1,
    dispatched_at: '2026-01-01T00:00:00Z', github_run_id: null };
  const stub = createSupabaseStub([candidate('deployment-config')], [], { activeCandidates: [active] });
  createServerClientMock.mockReturnValue(stub.client);
  readLiveQaInventoryMock.mockResolvedValue({ state: 'complete', inventory: { total_count: 1, workflow_runs: [
    { id: 777, status: 'queued', event: 'workflow_dispatch', head_branch: 'main', path: '.github/workflows/intune-qa.yml' },
  ] } });
  expect(await (await GET(cronRequest())).json()).toMatchObject({ reason: 'qa_active' });
  expect(stub.rollbackIds).toEqual([]);
  expect(stub.claimedIds).toEqual([]);
});

it.each([
  { name: 'first confirmed miss', misses: 0, runs: { total_count: 0, workflow_runs: [] }, refund: true },
  { name: 'second confirmed miss', misses: 1, runs: { total_count: 0, workflow_runs: [] }, refund: true },
  { name: 'retry cap reached', misses: 2, runs: { total_count: 0, workflow_runs: [] }, refund: false },
  { name: 'completed run', misses: 0, runs: { total_count: 1, workflow_runs: [{ status: 'completed' }] }, refund: false },
  { name: 'incomplete history', misses: 0, runs: { total_count: 0 }, refund: false },
  { name: 'history unavailable', misses: 0, runs: null, refund: false },
])('protects the installation attempt budget on $name', async ({ misses, runs, refund }) => {
  const dispatched = Date.now() - 20 * 60_000;
  const active = { ...candidate('catalog-default'), status: 'dispatched', attempts: 2, github_run_id: null,
    started_at: null, dispatched_at: new Date(dispatched).toISOString(),
    recovery_history: [{ kind: 'publication' }, ...Array.from({ length: misses }, () => ({ kind: 'dispatch_not_created' }))] };
  const stub = createSupabaseStub([], [], { activeCandidates: [active] });
  createServerClientMock.mockReturnValue(stub.client);
  const history = vi.fn(async (_url: string) => Response.json(runs, { status: runs ? 200 : 503 }));
  vi.stubGlobal('fetch', history);
  const before = Date.now();
  expect(await (await GET(cronRequest())).json()).toMatchObject({ reconciled: 1 });
  expect(history).toHaveBeenCalledTimes(misses >= 2 ? 0 : 1);
  if (misses < 2) {
    const url = new URL(history.mock.calls[0][0]);
    expect(url.pathname).toBe('/repos/o/w/actions/workflows/intune-qa.yml/runs');
    expect(url.searchParams.get('created')).toBe('>=' + new Date(dispatched - 60_000).toISOString());
    expect(url.searchParams.has('status')).toBe(false);
  }
  if (refund) {
    expect(stub.rollbackPayloads[0]).toMatchObject({ status: 'queued', attempts: 1, dispatched_at: null,
      recovery_history: [...active.recovery_history, { kind: 'dispatch_not_created', dispatchedAt: active.dispatched_at }] });
    expect(Date.parse(String(stub.rollbackPayloads[0].next_retry_at))).toBeGreaterThanOrEqual(before + (misses + 1) * 15 * 60_000);
    expect(stub.terminalErrorIds).toEqual([]);
  } else {
    expect(stub.rollbackIds).toEqual([]);
    expect(stub.terminalErrorIds).toEqual([active.id]);
  }
});

it('leaves a possible accepted POST claimed after a gateway failure', async () => {
  const stub = createSupabaseStub([candidate('deployment-config'), candidate('catalog-default')]);
  createServerClientMock.mockReturnValue(stub.client);
  const failure = Object.assign(new Error('Gateway failure'), { dispatchStatus: 503 });
  dispatchQaCandidateMock.mockRejectedValueOnce(failure);
  await expect(GET(cronRequest())).rejects.toBe(failure);
  expect(stub.rollbackIds).toEqual([]);
  expect(stub.claimedIds).toEqual([DEPLOYMENT_ID]);
  expect(dispatchReaderStaticScanMock).not.toHaveBeenCalled();
});

it('stops before claiming a peer when preflight would exceed the remaining window', async () => {
  const stub = createSupabaseStub([candidate('deployment-config'), candidate('catalog-default')]);
  createServerClientMock.mockReturnValue(stub.client);
  const start = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  try {
    dispatchQaCandidateMock.mockImplementationOnce(async () => {
      clock.mockReturnValue(start + 60_000);
      throw Object.assign(new Error('Invalid inputs'), { dispatchStatus: 422 });
    });
    expect(await (await GET(cronRequest())).json()).toMatchObject({ reason: 'dispatch_deadline' });
    expect(stub.rollbackIds).toEqual([DEPLOYMENT_ID]);
    expect(stub.claimedIds).toEqual([DEPLOYMENT_ID]);
    expect(dispatchReaderStaticScanMock).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});
