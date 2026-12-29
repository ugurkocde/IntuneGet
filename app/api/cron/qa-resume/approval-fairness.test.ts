vi.mock('@/lib/customer-upstream-recovery', () => ({ holdCustomerUpstreamJob: vi.fn(async () => false), reopenCustomerUpstreamJobs: vi.fn(async () => 0) }));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ client: vi.fn(), guard: vi.fn(), flags: vi.fn(),
  dispatch: vi.fn(), licence: vi.fn(), completion: vi.fn(), demand: vi.fn(), reconcile: vi.fn() }));
vi.mock('@/lib/supabase', () => ({ createServerClient: mocks.client }));
vi.mock('@/lib/db', () => ({ getDatabase: () => ({}) }));
vi.mock('@/lib/intune-approval-guard', () => ({ findPendingApprovalBlocks: mocks.guard }));
vi.mock('@/lib/features', () => ({ getFeatureFlags: mocks.flags }));
vi.mock('@/lib/config', () => ({ getAppConfig: () => ({ app: { url: 'https://example.test' } }) }));
vi.mock('@/lib/github-actions', () => ({ triggerPackagingWorkflow: mocks.dispatch }));
vi.mock('@/lib/qa/gate', () => ({ enforceQaGate: vi.fn(async () => undefined) }));
vi.mock('@/lib/auto-update/cleanup', () => ({ handleAutoUpdateJobCompletion: mocks.completion }));
vi.mock('@/lib/curated-catalog/licence', () => ({ assertCuratedLicenceAccepted: mocks.licence,
  CuratedLicenceError: class extends Error {} }));
vi.mock('@/lib/qa/demand', () => ({ ensureQaDemand: mocks.demand }));
vi.mock('@/lib/catalog-installer-reconciliation', () => ({ reconcileCatalogInstaller: mocks.reconcile }));
import { GET } from './route';
import * as packageEligibility from '@/lib/package-eligibility';

type Row = Record<string, unknown> & { id: string; status: string; qa_resume_due_at: string };
const epoch = Date.parse('2026-10-08T00:00:00Z');
function job(i: number, extra: Record<string, unknown> = {}): Row {
  return { id: String(i).padStart(4, '0'), tenant_id: 'tenant-a', winget_id: 'Vendor.App',
    version: '1.0', installer_sha256: 'A'.repeat(64),
    status: 'awaiting_qa', created_at: new Date(epoch - 60_000 + i).toISOString(),
    qa_resume_due_at: new Date(epoch - 60_000 + i).toISOString(), qa_candidate_id: 'candidate',
    is_auto_update: false, package_config: { sourceType: 'winget', version: '1.0', installerType: 'exe' }, ...extra };
}
// Exercises actual selection, conditional writes and persistent rotation over cycles.
function database(rows: Row[], candidateStatus = 'passed', candidates?: Record<string, unknown>[],
  rejectClaim: (row: Record<string, unknown>) => boolean = () => false) {
  const writes: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const client = { from(table: string) {
    const filters: Array<(r: Record<string, unknown>) => boolean> = [];
    const orders: string[] = [];
    let cap = Infinity;
    let patch: Record<string, unknown> | undefined;
    const execute = () => {
      const source = table === 'packaging_jobs' ? rows : table === 'qa_candidates'
        ? candidates ?? [{ id: 'candidate', status: candidateStatus, package_profile_sha256: 'profile' }]
        : [{ outcome: 'Passed', package_profile_sha256: 'profile' }];
      const matches = source.filter(r => filters.every(f => f(r)))
        .sort((a, b) => {
          for (const key of orders) {
            const n = String(a[key]).localeCompare(String(b[key]));
            if (n) return n;
          }
          return 0;
        }).slice(0, cap);
      if (table === 'packaging_jobs' && patch?.status === 'queued' && matches.some(rejectClaim)) {
        return { data: [], error: { message: 'Synthetic claim failure' } };
      }
      if (patch) for (const r of matches) {
        writes.push({ id: String(r.id), patch: { ...patch } });
        Object.assign(r, patch);
      }
      return { data: matches.map(r => ({ ...r })), error: null };
    };
    const builder = {
      select: () => builder,
      eq: (key: string, value: unknown) => { filters.push(r => {
        const [field, nested] = key.split('->>');
        return (nested ? (r[field] as Record<string, unknown> | undefined)?.[nested] : r[field]) === value;
      }); return builder; },
      is: (key: string, value: null) => { filters.push(r => {
        const [field, nested] = key.split('->>');
        return ((nested ? (r[field] as Record<string, unknown> | undefined)?.[nested] : r[field]) ?? null) === value;
      }); return builder; },
      ilike: (key: string, value: string) => { filters.push(r => String(r[key]).toUpperCase() === value.toUpperCase()); return builder; },
      neq: (key: string, value: string) => { filters.push(r => r[key] !== value); return builder; },
      lt: (key: string, value: string) => { filters.push(r => String(r[key]) < value); return builder; },
      lte: (key: string, value: string) => { filters.push(r => String(r[key]) <= value); return builder; },
      in: (key: string, values: unknown[]) => { filters.push(r => values.includes(r[key])); return builder; },
      order: (key: string) => { orders.push(key); return builder; },
      limit: (n: number) => { cap = n; return builder; },
      update: (p: Record<string, unknown>) => { patch = p; return builder; },
      maybeSingle: async () => {
        const result = execute();
        const row = result.data[0];
        if (table === 'qa_candidates' && row && 'readError' in row) return { data: null, error: row.readError };
        return { ...result, data: row || null };
      },
      then: (resolve: (v: ReturnType<typeof execute>) => unknown) => Promise.resolve(execute()).then(resolve),
    };
    return builder;
  } };
  mocks.client.mockReturnValue(client);
  return writes;
}
async function cycle() {
  return (await GET(new Request('https://example.test/api/cron/qa-resume', {
    headers: { authorization: 'Bearer test-secret' },
  }))).json();
}
const blocked = (reason = 'retained_app_present') => [{ wingetId: 'Vendor.App',
  code: 'INTUNE_APPROVAL_PENDING', reason, message: 'Resolve the earlier deployment approval.' }];

beforeEach(() => {
  vi.clearAllMocks(); vi.useFakeTimers(); vi.setSystemTime(epoch);
  mocks.demand.mockReset(); mocks.reconcile.mockReset();
  process.env.CRON_SECRET = 'test-secret';
  delete process.env.QA_MAINTENANCE_MODE; delete process.env.QA_DEFERRED_CUSTOMER_UPLOADS_UNTIL;
  mocks.flags.mockReturnValue({ localPackager: true }); mocks.guard.mockResolvedValue([]);
  mocks.licence.mockResolvedValue(null); mocks.dispatch.mockResolvedValue({ runId: 123 });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks();
  delete process.env.QA_MAINTENANCE_MODE; delete process.env.QA_DEFERRED_CUSTOMER_UPLOADS_UNTIL; });

describe('approval holds and fair QA release', () => {
  it.each([[false, false], [true, false], [false, true]])('dispatches a cron-admitted auto-update once with explicit detection %s and copied assignments %s', async (explicitCartRules, copied) => {
    mocks.flags.mockReturnValue({ localPackager: false });
    const row = job(1, { id: '00000000-0000-4000-8000-000000001787', status: 'awaiting_qa', is_auto_update: true,
      updated_at: new Date(epoch - 60_000).toISOString(), qa_candidate_id: null, qa_completed_at: new Date(epoch - 60_000).toISOString(),
      github_run_id: null, packager_id: null, claimed_at: null, packaging_started_at: null, intune_app_id: null, cancelled_at: null, archived_at: null,
      architecture: 'x64', installer_type: 'exe', installer_url: 'https://example.test/installer.exe', installer_sha256: 'A'.repeat(64),
      install_command: '"installer.exe" /S', install_scope: 'machine',
      detection_rules: [{ type: 'registry', keyPath: 'HKEY_LOCAL_MACHINE\\Software\\Synthetic', valueName: 'Version', detectionValue: '1.0' }],
      package_config: { sourceType: 'winget', psadtConfig: { verifyInstall: true },
        ...(copied ? { assignments: [], assignmentsSource: 'carryOver' } : { assignments: [{ target: { groupId: 'synthetic-group' } }] }),
        ...(explicitCartRules ? { detectionRules: [] } : {}),
        sourceIntuneAppId: 'synthetic-previous-app', autoSupersede: true, supersedenceType: 'update',
        assignmentMigration: { carryOverAssignments: true, removeAssignmentsFromPreviousApp: true } },
    });
    mocks.demand.mockResolvedValue({ state: 'passed', candidateId: null,
      identity: { executionProfileSha256: 'profile', presentationProfileSha256: 'presentation' } });
    mocks.reconcile.mockImplementation(async item => ({ item, trustedInstallers: [] }));
    vi.spyOn(packageEligibility, 'getPackageCompatibilityBlock').mockResolvedValue(null);
    database([row]);
    const results = await Promise.all([cycle(), cycle()]);
    expect(results.reduce((n, result) => n + result.resumed, 0)).toBe(1);
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      jobId: row.id, wingetId: 'Vendor.App', version: '1.0', installerSha256: 'A'.repeat(64),
      assignments: copied ? '[]' : JSON.stringify([{ target: { groupId: 'synthetic-group' } }]),
      detectionRules: JSON.stringify(explicitCartRules ? [] : row.detection_rules), sourceIntuneAppId: 'synthetic-previous-app',
      autoSupersede: true, supersedenceType: 'update', carryOverAssignments: true, removeAssignmentsFromPreviousApp: false,
      silentSwitches: '/S',
    }), undefined, undefined);
    expect(mocks.demand).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      detectionRules: JSON.stringify(explicitCartRules ? [] : row.detection_rules), silentSwitches: '/S',
    }));
    expect(mocks.guard).toHaveBeenCalled();
    expect(row.status).toBe('packaging');
    expect(row.github_run_id).toBe('123');
  });

  it('leaves legacy queued auto-updates untouched because a missing run identity is not proof of no dispatch', async () => {
    mocks.flags.mockReturnValue({ localPackager: false });
    const row = job(1, { status: 'queued', is_auto_update: true, github_run_id: null,
      updated_at: new Date(epoch - 60_000).toISOString(), packager_id: null, claimed_at: null });
    const before = structuredClone(row), writes = database([row]);
    expect(await cycle()).toMatchObject({ scanned: 0, resumed: 0 });
    expect(row).toEqual(before); expect(writes).toEqual([]); expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it('rotates 25 pending publication jobs so the next eligible job progresses', async () => {
    const rows = [...Array.from({ length: 25 }, (_, i) => job(i)), job(26, { qa_candidate_id: 'ready' })];
    vi.spyOn(packageEligibility, 'getPackageCompatibilityBlock').mockResolvedValue(null);
    database(rows, 'passed', [
      { id: 'candidate', status: 'error', phase: 'publishing', github_run_id: '123456789', package_profile_sha256: 'profile' },
      { id: 'ready', status: 'passed', package_profile_sha256: 'profile' },
    ]);
    expect(await cycle()).toMatchObject({ waiting: 25, resumed: 0, failed: 0 });
    expect(rows.slice(0, 25).every(row => row.status === 'awaiting_qa'
      && row.qa_resume_due_at === new Date(epoch + 60_000).toISOString())).toBe(true);
    expect(mocks.guard).not.toHaveBeenCalled();
    vi.setSystemTime(epoch + 1000);
    expect(await cycle()).toMatchObject({ resumed: 1, waiting: 0, failed: 0 });
    expect(rows[25].status).toBe('queued');
    expect(rows.slice(0, 25).every(row => row.status === 'awaiting_qa')).toBe(true);
    expect(mocks.completion).not.toHaveBeenCalled();
  });
  it('reaches a passed job on the next tick behind 25 passed jobs whose claims fail', async () => {
    const older = Array.from({ length: 25 }, (_, i) => job(i));
    const ready = job(26);
    vi.spyOn(packageEligibility, 'getPackageCompatibilityBlock').mockResolvedValue(null);
    database([...older, ready], 'passed', undefined, row => row.id !== ready.id);

    // A row-specific write error should surface after the batch saves its progress.
    const firstError = await cycle().catch((error: unknown) => error);
    expect(ready.status).toBe('awaiting_qa');
    vi.setSystemTime(epoch + 60_000);
    await cycle().catch(() => undefined);

    expect(ready.status).toBe('queued');
    expect(firstError).toBeInstanceOf(AggregateError);
    expect((firstError as AggregateError).errors).toHaveLength(25);
    expect(older.every(row => row.status === 'awaiting_qa'
      && Date.parse(row.qa_resume_due_at) >= epoch + 60_000)).toBe(true);
    expect(mocks.completion).not.toHaveBeenCalled();
  });

  it('rotates unavailable compatibility lookups without releasing them or starving the next job', async () => {
    const rows = [...Array.from({ length: 25 }, (_, i) => job(i, { winget_id: 'Fixture.Unverified' })),
      job(26, { winget_id: 'Fixture.Verified' })];
    database(rows);
    vi.spyOn(packageEligibility, 'getPackageCompatibilityBlock').mockImplementation(async (_client, input) => {
      if (input.wingetId === 'Fixture.Unverified') throw new Error('Synthetic lookup failure');
      return null;
    });
    expect(await cycle()).toMatchObject({ waiting: 25, resumed: 0, failed: 0 });
    expect(rows.slice(0, 25).every(row => row.status === 'awaiting_qa' && row.qa_resume_due_at === new Date(epoch + 60_000).toISOString())).toBe(true);
    expect(mocks.guard).not.toHaveBeenCalled();
    vi.setSystemTime(epoch + 1000);
    expect(await cycle()).toMatchObject({ resumed: 1, waiting: 0 });
    expect(rows[25].status).toBe('queued');
    expect(rows.slice(0, 25).every(row => row.status === 'awaiting_qa')).toBe(true);
  });
  it.each(['linked', 'rebuilt'])('isolates an unavailable %s candidate read from the next hosted job', async source => {
    mocks.flags.mockReturnValue({ localPackager: false });
    const waiting = job(1, { qa_candidate_id: source === 'linked' ? 'unavailable' : null });
    const ready = job(2);
    database([waiting, ready], 'passed', [
      { id: 'unavailable', readError: { message: 'Synthetic candidate read failure' } },
      { id: 'candidate', status: 'passed', package_profile_sha256: 'profile' },
    ]);
    mocks.reconcile.mockImplementation(async item => ({ item, trustedInstallers: [] }));
    mocks.demand.mockResolvedValue({ state: 'waiting', candidateId: 'unavailable',
      identity: { executionProfileSha256: 'profile', presentationProfileSha256: 'presentation' } });

    expect(await cycle()).toMatchObject({ resumed: 1, waiting: 1, failed: 0 });
    expect(waiting.status).toBe('awaiting_qa');
    expect(waiting.qa_resume_due_at).toBe(new Date(epoch + 60_000).toISOString());
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ jobId: ready.id }), undefined, undefined);
  });
  it.each([true, false])('holds every unresolved reason without releasing local=%s', async local => {
    mocks.flags.mockReturnValue({ localPackager: local });
    for (const reason of ['retained_app_present', 'retained_app_unverified', 'release_check_failed']) {
      const rows = [job(1, { is_auto_update: true })]; const writes = database(rows);
      mocks.guard.mockResolvedValue(blocked(reason));
      expect(await cycle()).toMatchObject({ held: 1, resumed: 0, failed: 0 });
      expect(rows[0].status).toBe('awaiting_qa');
      expect(writes).toEqual([{ id: rows[0].id, patch: {
        status_message: blocked()[0].message,
        qa_resume_due_at: new Date(epoch + (reason === 'retained_app_present' ? 600_000 : 300_000)).toISOString(),
      } }]);
    }
    expect(mocks.dispatch).not.toHaveBeenCalled(); expect(mocks.completion).not.toHaveBeenCalled();
  });
  it.each(['maintenance', 'deferred'])('checks the guard even when QA is bypassed by %s', async mode => {
    if (mode === 'maintenance') process.env.QA_MAINTENANCE_MODE = 'true';
    else process.env.QA_DEFERRED_CUSTOMER_UPLOADS_UNTIL = new Date(epoch + 3_600_000).toISOString();
    const identity = { winget_id: 'Vendor.App', version: '1.0', architecture: 'x64', installer_sha256: 'A'.repeat(64) };
    database([job(1, identity)], 'queued', [{ ...identity, id: 'candidate', status: 'queued', enqueued_at: new Date(epoch).toISOString() }]);
    mocks.guard.mockResolvedValue(blocked());
    expect(await cycle()).toMatchObject({ held: 1, resumed: 0 });
  });
  it('rotates over 25 held jobs and releases another tenant on the next cycle', async () => {
    const rows = [...Array.from({ length: 30 }, (_, i) => job(i)), job(31, { tenant_id: 'tenant-b' })];
    database(rows); mocks.guard.mockImplementation(async ({ tenantId }) => tenantId === 'tenant-a' ? blocked() : []);
    expect(await cycle()).toMatchObject({ held: 25, resumed: 0 });
    expect(mocks.guard).toHaveBeenCalledTimes(1);
    vi.setSystemTime(epoch + 60_000);
    expect(await cycle()).toMatchObject({ held: 5, resumed: 1 });
    expect(rows[30].status).toBe('queued');
    expect(mocks.guard).toHaveBeenCalledTimes(3);
  });
  it('rotates QA waiting rows too, without probing them', async () => {
    const rows = [...Array.from({ length: 25 }, (_, i) => job(i)), job(26)];
    database(rows, 'queued'); expect(await cycle()).toMatchObject({ waiting: 25 });
    expect(mocks.guard).not.toHaveBeenCalled();
    vi.setSystemTime(epoch + 30_000); database(rows);
    expect(await cycle()).toMatchObject({ resumed: 1 }); expect(rows[25].status).toBe('queued');
  });
  it('leaves budget-deferred rows first for a fresh budget next cycle', async () => {
    const rows = Array.from({ length: 27 }, (_, i) => job(i, { tenant_id: `tenant-${i}` }));
    database(rows); mocks.guard.mockImplementation(async (_input, deps) => {
      // Like the real guard: a probe against an empty budget is refused and flagged, not held.
      if (deps.probeBudget.remaining <= 0) deps.probeBudget.exhausted = true; else deps.probeBudget.remaining--;
      return blocked();
    });
    expect(await cycle()).toMatchObject({ held: 20, deferred: 5, budgetExhausted: true });
    expect(rows[20].qa_resume_due_at).toBe(new Date(epoch - 60_000 + 20).toISOString());
    vi.setSystemTime(epoch + 60_000); mocks.guard.mockResolvedValue([]);
    expect(await cycle()).toMatchObject({ resumed: 7 });
  });
  it('rechecks unknown and retained holds after their separate backoffs', async () => {
    const rows = [job(1)]; database(rows); mocks.guard.mockResolvedValue(blocked('release_check_failed'));
    expect(await cycle()).toMatchObject({ held: 1 });
    vi.setSystemTime(epoch + 299_000); expect(await cycle()).toMatchObject({ scanned: 0 });
    vi.setSystemTime(epoch + 300_000); mocks.guard.mockResolvedValue([]);
    expect(await cycle()).toMatchObject({ resumed: 1 });
  });
  it('lets a job deferred with a partial probe budget lead the next tick under a backlog', async () => {
    const rows = Array.from({ length: 60 }, (_, i) => job(i, { tenant_id: `tenant-${i}` }));
    const partial = rows[1];
    const originalDue = partial.qa_resume_due_at;
    database(rows);
    mocks.guard.mockImplementation(async ({ tenantId }, { probeBudget }) => {
      const needs = tenantId === partial.tenant_id ? 2 : 19;
      if (probeBudget.remaining < needs) {
        probeBudget.remaining = 0;
        probeBudget.exhausted = true;
      } else {
        probeBudget.remaining -= needs;
      }
      return blocked();
    });

    expect(await cycle()).toMatchObject({ held: 1, deferred: 24 });
    vi.setSystemTime(epoch + 300_000);
    mocks.guard.mockClear().mockResolvedValue([]);
    expect(await cycle()).toMatchObject({ resumed: 25 });
    expect(mocks.guard).toHaveBeenNthCalledWith(1,
      expect.objectContaining({ tenantId: partial.tenant_id }), expect.anything());
    expect(partial.qa_resume_due_at).toBe(originalDue);
    expect(partial.status).toBe('queued');
  });
  it('holds missing tenant and guard exceptions while other jobs progress', async () => {
    const rows = [job(1, { tenant_id: null }), job(2), job(3, { tenant_id: 'other' })]; database(rows);
    mocks.guard.mockRejectedValueOnce(new Error('private diagnostic')).mockResolvedValueOnce([]);
    expect(await cycle()).toMatchObject({ held: 2, resumed: 1 });
    expect(JSON.stringify(rows)).not.toContain('private diagnostic');
  });
  it('uses tenant and app in the cache key', async () => {
    database([job(1), job(2, { winget_id: 'Vendor.Other' }), job(3, { tenant_id: 'other' })]);
    expect(await cycle()).toMatchObject({ resumed: 3 }); expect(mocks.guard).toHaveBeenCalledTimes(3);
  });
  it('never claims after an aborted check even if it returned a clean result', async () => {
    const controller = new AbortController(); vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const rows = [job(1), job(2, { tenant_id: 'other' })]; const writes = database(rows);
    mocks.guard.mockImplementation(async () => { controller.abort(); return []; });
    expect(await cycle()).toMatchObject({ held: 1, deferred: 1, budgetExhausted: true });
    expect(writes.every(w => !('status' in w.patch))).toBe(true);
    expect(mocks.guard).toHaveBeenCalledTimes(1);
  });
  it('stops starting new checks after the deadline and rotates the deferred due row', async () => {
    const rows = [job(1), job(2, { tenant_id: 'other' })]; database(rows);
    mocks.guard.mockImplementation(async () => { vi.setSystemTime(epoch + 31_000); return blocked(); });
    expect(await cycle()).toMatchObject({ held: 1, deferred: 1, budgetExhausted: true });
    expect(rows[1].qa_resume_due_at).toBe(new Date(epoch + 60_000).toISOString());
  });
  it('preserves cancellation between selection and the hold update', async () => {
    const rows = [job(1)]; const writes = database(rows);
    mocks.guard.mockImplementation(async () => { rows[0].status = 'cancelled'; return blocked(); });
    await cycle(); expect(rows[0].status).toBe('cancelled'); expect(writes).toEqual([]);
  });
  it('releases an approved-absent hosted job and checks after the licence in local mode', async () => {
    database([job(1)]); await cycle();
    expect(mocks.licence.mock.invocationCallOrder[0]).toBeLessThan(mocks.guard.mock.invocationCallOrder[0]);
    mocks.flags.mockReturnValue({ localPackager: false });
    const hosted = [job(2)]; database(hosted);
    expect(await cycle(), JSON.stringify(hosted)).toMatchObject({ resumed: 1, failed: 0 });
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
  });
});
