import { createFairnessDatabase } from './__tests__/curated-fairness-fixture';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMPATIBILITY_BATCH_LIMIT } from '@/lib/package-eligibility';
const mocks = vi.hoisted(() => ({ client: vi.fn(), dispatch: vi.fn() }));
vi.mock('next/cache', () => ({ unstable_cache: (read: () => unknown) => read }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/supabase', () => ({ createServerClient: mocks.client }));
vi.mock('@/lib/qa/dispatch', () => ({ dispatchQaCandidate: mocks.dispatch, dispatchReaderStaticScan: async () => false }));
vi.mock('@/lib/github-actions', () => ({ getGitHubActionsConfig: () => ({ owner: 'owner', workflowsRepo: 'qa', token: 'test-token', ref: 'main' }) }));
import { releaseFixture } from '@/lib/curated-catalog/test-fixtures';
import { CURATED_APPS } from '@/lib/curated-catalog/definitions';
vi.mock('@/lib/qa/live-session-data', () => ({ loadQaLiveCuratedSnapshot: async () => null }));
vi.mock('@/lib/qa/github-actions-health', () => ({ getGitHubActionsHealth: async () => ({ operational: true }) }));
vi.mock('@/lib/qa/github-actions-waiting-runs', () => ({ cancelStaleWaitingQaRuns: async () => ({ cancelledRunIds: [], conflictedRunIds: [] }) }));
vi.mock('@/lib/qa/github-actions-run-status', () => ({ isQaWorkflowRunCompleted: async () => false }));
vi.mock('@/lib/qa/github-live-qa-inventory', () => ({ readLiveQaInventory: async () => ({ state: 'complete', inventory: { total_count: 0, workflow_runs: [] } }) }));
import { GET } from '@/app/api/cron/qa-dispatch/route';
import { getQaLiveSnapshot } from './live';
import { buildQaPackageIdentity } from './package-profile';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import { qaSourceKey } from './source-backoff';
function candidate(index: number, priority: number, retry = '-infinity', installerSha256 = 'A'.repeat(64)) {
  const input = { profileKind: 'catalog-default' as const, wingetId: `Example.App${index}`, displayName: 'Example', publisher: 'Contoso', version: '1.2.3', architecture: 'x64' as const, installerSha256, sourceInstallerType: 'nullsoft', silentArgs: '/S', uninstallCommand: 'REGISTRY_UNINSTALL:Example:/S', installScope: 'machine' as const, nestedInstallerType: '', nestedInstallerFiles: [], psadtConfig: DEFAULT_PSADT_CONFIG, detectionRules: [] };
  const identity = buildQaPackageIdentity(input);
  return { id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, winget_id: input.wingetId, version: input.version, architecture: input.architecture as string, installer_sha256: input.installerSha256, installer_url: 'https://example.com/app.exe', package_profile_sha256: identity.packageProfileSha256, test_config: { profileKind: input.profileKind, packageProfileCanonicalJson: identity.canonicalJson, packageProfileSha256: identity.packageProfileSha256 }, priority, enqueued_at: '2026-10-10T12:00:00Z', next_retry_at: retry as string | null, status: 'queued', test_level: 'psadt-package', attempts: 0 };
}
function fixture() {
  const deferred = candidate(1, 2000, '2099-01-01T00:00:00Z'), source = candidate(2, 1000), held = candidate(3, 900), arm = candidate(4, 800), missing = candidate(5, 700), first = candidate(6, 1), second = candidate(7, 1);
  arm.architecture = 'arm64'; missing.next_retry_at = null;
  const rows = [second, missing, arm, held, source, deferred, first], claimed: string[] = [];
  const grants = new Set<string>(), recentRows: Array<Record<string, unknown>> = [];
  const vtRetryAtByHash = new Map<string, string>();
  const catalogRows: Array<Record<string, unknown>> = [];
  const customerJobs: Array<Record<string, unknown>> = [];
  const repairRows: Array<Record<string, unknown>> = [];
  const grantRows: Array<Record<string, unknown>> = [];
  const superseded: string[] = [];
  const control: { curated?: Record<string, unknown>; beforeUpdate?: () => void; claimReason?: string } = {};
  let compatibilityReads = 0, sourceReads = 0;
  const errors = new Set<string>();
  const securityHolds: Array<Record<string, unknown>> = [];
  const heldErrors: Array<Record<string, unknown>> = [];
  const securitySchedule: Array<Record<string, unknown>> = [];
  const blocks: Array<Record<string, unknown>> = [{ winget_id: held.winget_id, version: held.version, architecture: held.architecture, installer_sha256: held.installer_sha256, block_code: 'failed_managed_lifecycle', detail: 'reviewed tuple' }];
  const retries = [{ source_key: qaSourceKey(source), next_retry_at: '2099-01-02T00:00:00Z' }];
  const hints: Array<{id: string; seconds: number | null; jobs: number}> = [];
  const client = {
    rpc: vi.fn(async (name: string, args: { p_id?: string; p_candidate_id?: string; p_sha256?: string }) => {
      if (name === 'qa_curated_before') {
        if (errors.has('curated-timeout')) return new Promise<never>(() => {});
        if (errors.has(name)) return { data: null, error: { message: 'private database error' } };
      }
      if (name === 'qa_curated_before' || name === 'next_qa_curated_security_eligible') return { data: control.curated ?? null, error: null };
      if (name === 'qa_queue_run_hints') {
        if (errors.has('timeout')) return new Promise<never>(() => {});
        return { data: hints.map(h => ({ ...rows.find(r => r.id === h.id), ...h })), error: errors.has(name) ? { message: 'unavailable' } : null };
      }
      if (name === 'qa_retest_grant_eligible') return { data: grants.has(args.p_candidate_id!), error: errors.has(name) ? { message: 'grant unavailable' } : null };
      if (name === 'refresh_qa_installer_security_holds') return { data: 0, error: null };
      if (name === 'qa_installer_security_recheck_schedule') return { data: securitySchedule.length ? securitySchedule : securityHolds.map(h => ({ sha256: h.sha256, demand: true, malicious: h.malicious_verdicts, eligible_at: h.next_check_at })), error: errors.has(name) ? { message: 'schedule unavailable' } : null };
      if (name === 'qa_installer_security_waiting_errors') return { data: heldErrors, error: null };
      if (name === 'qa_vt_candidate_lookup_retry_at') return { data: vtRetryAtByHash.get(args.p_sha256!) ?? null, error: null };
      if (name !== 'claim_qa_work') throw new Error('Unexpected RPC');
      if (control.claimReason) return { data: { reason: control.claimReason, queue: 'ordinary' }, error: null };
      claimed.push(args.p_id!); return { data: { row: rows.find(r => r.id === args.p_id) ?? { ...control.curated, status: 'dispatched', dispatched_at: new Date().toISOString() } }, error: null };
    }),
    from(table: string) {
      if (table === 'qa_package_blocks') compatibilityReads++;
      if (table === 'qa_source_backoff') sourceReads++;
      let count = false, cap = Infinity, patch: Record<string, unknown> | null = null;
      let updated = false;
      const filters: Array<(r: Record<string, unknown>) => boolean> = [], sort: Array<[string, boolean]> = [];
      const result = () => {
        if (patch && !updated) control.beforeUpdate?.();
        let data: Array<Record<string, unknown>> = table === 'curated_apps' ? catalogRows : table === 'packaging_jobs' ? customerJobs : table === 'qa_repair_requests' ? repairRows : table === 'qa_retest_grants' ? grantRows : table === 'qa_installer_security_holds' ? securityHolds : table === 'qa_candidates' ? rows : table === 'qa_package_results' ? recentRows : table === 'qa_pipeline_control' ? [{ id: 'global', paused: false }] : table === 'qa_source_backoff' ? retries : table === 'qa_package_blocks' ? blocks : [];
        data = data.filter(r => filters.every(f => f(r)));
        if (patch && !updated) {
          for (const row of data) {
            Object.assign(row, patch);
            if (table === 'qa_candidates' && patch.status === 'superseded') superseded.push(String(row.id));
          }
          updated = true;
        }
        data.sort((a, b) => { for (const [key, ascending] of sort) { const x = a[key] as string | number, y = b[key] as string | number, cmp = x < y ? -1 : x > y ? 1 : 0; if (cmp) return ascending ? cmp : -cmp; } return 0; });
        return { data: data.slice(0, cap), count: count ? data.length : undefined, error: errors.has(table) ? { message: 'lookup unavailable' } : null };
      };
      const builder = {
        select(_columns: string, options?: { count?: string }) { count = !!options?.count; return builder; },
        eq(key: string, value: unknown) { filters.push(r => r[key] === value); return builder; },
        is(key: string, value: unknown) { filters.push(r => r[key] === value); return builder; },
        in(key: string, values: unknown[]) { filters.push(r => values.includes(r[key])); return builder; },
        lte(key: string, value: string) { filters.push(r => r[key] === '-infinity' || (typeof r[key] === 'string' && Date.parse(r[key] as string) <= Date.parse(value))); return builder; },
        order(key: string, options: { ascending: boolean }) { sort.push([key, options.ascending]); return builder; },
        limit(value: number) { cap = value; return builder; },
        contains(key: string, value: Record<string, unknown>) { filters.push(r => Object.entries(value).every(([k,v]) => (r[key] as Record<string, unknown>)?.[k] === v)); return builder; },
        update(value: Record<string, unknown>) { patch = value; return builder; }, delete() { return builder; }, or() { return builder; },
        maybeSingle: async () => ({ ...result(), data: result().data[0] || null }),
        then(resolve: (value: ReturnType<typeof result>) => unknown) { return Promise.resolve(result()).then(resolve); },
      };
      return builder;
    },
  };
  return { hints, client, claimed, first, deferred, source, held, rows, errors, blocks, retries, grants, recentRows, securityHolds, heldErrors, securitySchedule, catalogRows, customerJobs, repairRows, grantRows, superseded, control, vtRetryAtByHash, compatibilityReads: () => compatibilityReads, sourceReads: () => sourceReads };
}

function staleBackground(f: ReturnType<typeof fixture>) {
  const stale = { ...candidate(88, 2000), demand_source: 'managed', catalog_version_at_enqueue: '1.0.0' };
  f.rows.unshift(stale);
  f.catalogRows.push({ winget_id: stale.winget_id, latest_version: '2.0.0' });
  return stale;
}

it('does not advertise a released stale background candidate ahead of the actual next dispatch', async () => {
  const f = fixture(); staleBackground(f); mocks.client.mockReturnValue(f.client);
  expect((await getQaLiveSnapshot()).queue.next[0].wingetId).toBe(f.first.winget_id);
});

it('supersedes the stale background head and dispatches the next eligible row in the same tick', async () => {
  const f = fixture(), stale = staleBackground(f);
  mocks.client.mockReturnValue(f.client); mocks.dispatch.mockResolvedValue(undefined); process.env.CRON_SECRET = 'test-secret';
  const response = await GET(new Request('https://example.com/api/cron/qa-dispatch', { headers: { authorization: 'Bearer test-secret' } }));
  expect((await response.json()).dispatched).toBe(true);
  expect(f.superseded).toContain(stale.id);
  expect(stale).toMatchObject({ status: 'superseded', attempts: 0, failure_summary: 'Superseded before dispatch: catalog-version-changed.' });
  expect(f.claimed).toEqual([f.first.id]); expect(mocks.dispatch).toHaveBeenCalledOnce();
});

it.each(['customer', 'auto_update', 'operator', 'grant', 'repair', 'linked-job', 'payload-job'])('keeps %s demand visible and dispatchable', async exemption => {
  const f = fixture(), stale = staleBackground(f);
  if (['customer', 'auto_update', 'operator'].includes(exemption)) stale.demand_source = exemption;
  if (exemption === 'grant') f.grantRows.push({ candidate_id: stale.id, closed_at: '2000-01-01' });
  if (exemption === 'repair') f.repairRows.push({ candidate_id: stale.id });
  if (exemption === 'linked-job') f.customerJobs.push({ qa_candidate_id: stale.id, status: 'awaiting_qa', version: 'other' });
  if (exemption === 'payload-job') f.customerJobs.push({ winget_id: stale.winget_id.toLowerCase(), version: stale.version, architecture: stale.architecture, installer_sha256: stale.installer_sha256.toLowerCase(), status: 'queued' });
  mocks.client.mockReturnValue(f.client); mocks.dispatch.mockResolvedValue(undefined); process.env.CRON_SECRET = 'test-secret';
  expect((await getQaLiveSnapshot()).queue.next[0].wingetId).toBe(stale.winget_id);
  await GET(new Request('https://example.com/api/cron/qa-dispatch', { headers: { authorization: 'Bearer test-secret' } }));
  expect(f.claimed).toEqual([stale.id]); expect(f.superseded).not.toContain(stale.id);
});

it('does not overwrite a concurrent customer priority bump or bypass the locked fair head', async () => {
  const f = fixture(), stale = staleBackground(f);
  f.control.beforeUpdate = () => { stale.demand_source = 'customer'; stale.priority = 2500; };
  f.control.claimReason = 'higher_priority_work';
  mocks.client.mockReturnValue(f.client); process.env.CRON_SECRET = 'test-secret';
  const response = await GET(new Request('https://example.com/api/cron/qa-dispatch', { headers: { authorization: 'Bearer test-secret' } }));
  expect(await response.json()).toMatchObject({ dispatched: false, reason: 'higher_priority_work' });
  expect(stale).toMatchObject({ status: 'queued', attempts: 0, demand_source: 'customer' });
  expect(f.superseded).not.toContain(stale.id); expect(f.claimed).toEqual([]); expect(mocks.dispatch).not.toHaveBeenCalled();
});

it('preserves the SQL claim decision when curated work owns the next fair head', async () => {
  const f = fixture(), stale = staleBackground(f); f.control.claimReason = 'higher_priority_work';
  mocks.client.mockReturnValue(f.client); process.env.CRON_SECRET = 'test-secret';
  const response = await GET(new Request('https://example.com/api/cron/qa-dispatch', { headers: { authorization: 'Bearer test-secret' } }));
  expect(await response.json()).toMatchObject({ dispatched: false, reason: 'higher_priority_work' });
  expect(f.superseded).toContain(stale.id); expect(f.claimed).toEqual([]); expect(mocks.dispatch).not.toHaveBeenCalled();
});

it('throws on a stale lookup failure and advertises no unverified prefix', async () => {
  const f = fixture(), stale = staleBackground(f); f.errors.add('qa_retest_grants');
  mocks.client.mockReturnValue(f.client); process.env.CRON_SECRET = 'test-secret';
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect((await getQaLiveSnapshot()).queue.next).toEqual([]); warn.mockRestore();
  await expect(GET(new Request('https://example.com/api/cron/qa-dispatch', { headers: { authorization: 'Bearer test-secret' } }))).rejects.toThrow('supersession evidence is unavailable');
  expect(f.superseded).not.toContain(stale.id); expect(f.claimed).toEqual([]);
});
it('shows an unknown coverage error in waiting without breaking the live snapshot or dispatching it', async () => {
  const f=fixture(); const pending={...f.first,status:'error'};
  f.rows.splice(0,f.rows.length,pending);
  f.heldErrors.push({candidate:pending,malicious:0,nextCheckAt:'2099-01-01T00:00:00Z'});
  f.securityHolds.push({sha256:'a'.repeat(64),malicious_verdicts:0,next_check_at:'2099-01-01T00:00:00Z',released_at:null});
  mocks.client.mockReturnValue(f.client);mocks.dispatch.mockResolvedValue(undefined);process.env.CRON_SECRET='test-secret';
  const live=await getQaLiveSnapshot();
  expect(live.queue.next).toEqual([]);
  expect(live.queue.waiting).toEqual([expect.objectContaining({wingetId:f.first.winget_id,reason:expect.stringContaining('Rechecks are daily'),next_check_at:'2099-01-01T00:00:00Z'})]);
  await GET(new Request('https://example.com/api/cron/qa-dispatch',{headers:{authorization:'Bearer test-secret'}}));
  expect(f.claimed).toEqual([]);expect(mocks.dispatch).not.toHaveBeenCalled();
});
it.each([1, 2])('shows %s malicious verdicts in waiting and never dispatches twice within one minute', async (malicious) => {
  const f = fixture();
  // Every original row shares the refused hash, including other app identities.
  f.securityHolds.push({ sha256: 'a'.repeat(64), malicious_verdicts: malicious, reason: malicious === 1 ? 'VirusTotal: 1 engine flagged, rechecking daily' : 'VirusTotal refused execution for this installer hash.', next_check_at: '2099-01-01T00:00:00Z', released_at: null });
  f.rows.splice(0, f.rows.length, f.first);
  mocks.client.mockReturnValue(f.client); mocks.dispatch.mockResolvedValue(undefined); process.env.CRON_SECRET = 'test-secret';
  const live = await getQaLiveSnapshot();
  expect(live.queue.next).toEqual([]);
  expect(live.queue.waiting[0].reason).toContain('Rechecks are daily');
  expect(live.queue.waiting[0].next_check_at).toBe('2099-01-01T00:00:00Z');
  for (let retry = 0; retry < 2; retry++) await GET(new Request('https://example.com/api/cron/qa-dispatch', { headers: { authorization: 'Bearer test-secret' } }));
  expect(f.claimed).toEqual([]); expect(mocks.dispatch).not.toHaveBeenCalled();
});
it('keeps queued next visible behind more than 1000 historical errors', async () => {
  const f = fixture();
  f.rows.splice(0,f.rows.length,...Array.from({length:1001},(_,i)=>({...candidate(i+100,2000),status:'error'})),f.first);
  mocks.client.mockReturnValue(f.client);
  expect((await getQaLiveSnapshot()).queue.next[0].wingetId).toBe(f.first.winget_id);
});
it('advertises the granted diagnostic candidate that dispatch actually claims', async () => {
  const f = fixture(); f.grants.add(f.held.id); mocks.client.mockReturnValue(f.client); mocks.dispatch.mockResolvedValue(undefined); process.env.CRON_SECRET = 'test-secret';
  const live = await getQaLiveSnapshot();
  expect(live.queue.next[0].wingetId).toBe(f.held.winget_id);
  const response = await GET(new Request('https://example.com/api/cron/qa-dispatch', { headers: { authorization: 'Bearer test-secret' } }));
  expect((await response.json()).dispatched).toBe(true); expect(f.claimed).toEqual([f.held.id]);
});
it('stops advertising the unverified queue prefix when the grant lookup fails', async () => {
  const f = fixture(); f.errors.add('qa_retest_grant_eligible'); mocks.client.mockReturnValue(f.client);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect((await getQaLiveSnapshot()).queue.next).toEqual([]); warn.mockRestore();
});
for (const unavailable of [false, true]) it(`withholds quarantined Passed recent results with lookup unavailable=${unavailable}`, async () => {
  const f = fixture();
  f.recentRows.push({ winget_id: f.held.winget_id, tested_version: f.held.version, architecture: f.held.architecture, installer_sha256: f.held.installer_sha256, package_profile_sha256: f.held.package_profile_sha256, outcome: 'Passed', tested_at_utc: '2026-10-11T12:00:00Z' });
  f.recentRows.push({ ...f.recentRows[0], outcome: 'Failed', tested_version: '1.2.2' });
  if (unavailable) f.errors.add('qa_package_blocks');
  mocks.client.mockReturnValue(f.client); const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect((await getQaLiveSnapshot()).recent.map(r => r.outcome)).toEqual(['Failed']); warn.mockRestore();
});
afterEach(() => { delete process.env.CRON_SECRET; vi.unstubAllGlobals(); vi.clearAllMocks(); });
it('makes the first public ordinary next row equal the actual dispatch claim with both retry sources and exact compatibility blocks', async () => {
  const f = fixture(); mocks.client.mockReturnValue(f.client); mocks.dispatch.mockResolvedValue(undefined); process.env.CRON_SECRET = 'test-secret';
  const live = await getQaLiveSnapshot();
  expect(live.queue.next[0].wingetId).toBe(f.first.winget_id);
  expect(live.queue.waiting.map(r => r.wingetId)).toEqual([f.deferred.winget_id, f.source.winget_id]);
  expect(live.queue.waiting.map(r => r.next_check_at)).toEqual(['2099-01-01T00:00:00Z', '2099-01-02T00:00:00Z']);
  const response = await GET(new Request('https://example.com/api/cron/qa-dispatch', { headers: { authorization: 'Bearer test-secret' } }));
  expect((await response.json()).dispatched).toBe(true); expect(f.claimed).toEqual([f.first.id]);
  expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({ winget_id: live.queue.next[0].wingetId }));
});
it('moves the budget-deferred head from public next to waiting and dispatches the next eligible row', async () => {
  const f = fixture();
  const next = candidate(7, 1, '-infinity', 'B'.repeat(64));
  f.rows.splice(0, f.rows.length, f.first, next);
  const retryAt = '2099-01-03T00:00:00Z';
  f.vtRetryAtByHash.set(f.first.installer_sha256.toLowerCase(), retryAt);
  mocks.client.mockReturnValue(f.client);
  mocks.dispatch.mockResolvedValue(undefined);
  process.env.CRON_SECRET = 'test-secret';

  const before = await getQaLiveSnapshot();
  expect(before.queue.next.map(row => row.wingetId)).toEqual([f.first.winget_id, next.winget_id]);

  const response = await GET(new Request('https://example.com/api/cron/qa-dispatch', { headers: { authorization: 'Bearer test-secret' } }));
  expect(await response.json()).toMatchObject({ dispatched: true, candidateId: next.id, vtBudgetDeferred: 1 });
  expect(f.first).toMatchObject({ status: 'queued', attempts: 0, next_retry_at: retryAt });
  expect(f.claimed).toEqual([next.id]);
  expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: next.id }));

  const after = await getQaLiveSnapshot();
  expect(after.queue.next.map(row => row.wingetId)).not.toContain(f.first.winget_id);
  expect(after.queue.waiting).toEqual([expect.objectContaining({ wingetId: f.first.winget_id, next_check_at: retryAt })]);
});
it('stops eligibility lookups after filling ten next rows', async () => {
  const f = fixture(); f.rows.splice(0, f.rows.length, ...Array.from({ length: 50 }, (_, i) => candidate(i + 20, 1))); mocks.client.mockReturnValue(f.client);
  expect((await getQaLiveSnapshot()).queue.next).toHaveLength(10); expect(f.compatibilityReads()).toBe(1); expect(f.sourceReads()).toBe(1);
});
it('stops parsing profiles once next and waiting are full', async () => {
  const f = fixture();
  const eligible = Array.from({ length: 25 }, (_, i) => candidate(i + 100, 3));
  const deferred = Array.from({ length: 10 }, (_, i) => candidate(i + 200, 2, '2099-01-01T00:00:00Z'));
  let trailingProfileReads = 0;
  const trailing = Array.from({ length: 50 }, (_, i) => {
    const row = candidate(i + 300, 1), profile = row.test_config;
    Object.defineProperty(row, 'test_config', { get: () => { trailingProfileReads++; return profile; } });
    return row;
  });
  f.rows.splice(0, f.rows.length, ...eligible, ...deferred, ...trailing);
  mocks.client.mockReturnValue(f.client);
  const live = await getQaLiveSnapshot();
  expect(trailingProfileReads).toBe(0);
  expect(live.queue.next.map(row => row.wingetId)).toEqual(eligible.slice(0, 10).map(row => row.winget_id));
  expect(live.queue.waiting.map(row => row.wingetId)).toEqual(deferred.map(row => row.winget_id));
  expect(f.compatibilityReads()).toBe(1); expect(f.sourceReads()).toBe(1);
});

for (const table of ['qa_package_blocks', 'qa_source_backoff']) it(`stops advertising next after ${table} fails`, async () => {
  const f = fixture(); f.errors.add(table); mocks.client.mockReturnValue(f.client);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const live = await getQaLiveSnapshot();
  expect(live.queue.state).toBe('unknown');
  expect(live.queue.next).toEqual([]); expect(live.queue.waiting.map(x => x.wingetId)).toEqual([f.deferred.winget_id]);
  expect(warn).toHaveBeenCalledWith('[qa-live] eligibility lookup failed', expect.objectContaining({ candidateIds: expect.any(Array) }));
  expect(JSON.stringify(warn.mock.calls)).not.toContain(f.first.winget_id); expect(JSON.stringify(warn.mock.calls)).not.toContain('https://');
  warn.mockRestore();
});
it('filters a cross-product block by its entire immutable tuple', async () => {
  const f = fixture(); f.rows.splice(0, f.rows.length, candidate(30, 1), candidate(31, 1));
  f.blocks.splice(0, f.blocks.length, { winget_id: f.rows[0].winget_id, version: f.rows[0].version, architecture: 'x64', installer_sha256: 'B'.repeat(64) });
  mocks.client.mockReturnValue(f.client); expect((await getQaLiveSnapshot()).queue.next.map(x => x.wingetId)).toEqual(f.rows.map(x => x.winget_id));
});
it('bounds blocked queue lookups and does not advertise beyond the verified prefix', async () => {
  const f = fixture(); f.rows.splice(0, f.rows.length, ...Array.from({ length: 1000 }, (_, i) => candidate(i + 100, 1)));
  f.blocks.splice(0, f.blocks.length, ...f.rows.slice(0, 120).map(x => ({ winget_id: x.winget_id, version: x.version, architecture: x.architecture, installer_sha256: x.installer_sha256 })));
  mocks.client.mockReturnValue(f.client); const live = await getQaLiveSnapshot();
  expect(live.queue.state).toBe('unknown');
  expect(f.client.rpc).not.toHaveBeenCalledWith('qa_curated_before', expect.anything());
  expect(live.queue.next).toEqual([]); expect(live.queue.count).toBe(1000); expect(f.compatibilityReads()).toBe(4); expect(f.sourceReads()).toBe(4);
});
it('fails closed when the compatibility superset might be truncated', async () => {
  const f = fixture(); f.rows.splice(0, f.rows.length, f.first); f.blocks.splice(0, f.blocks.length, ...Array.from({ length: COMPATIBILITY_BATCH_LIMIT }, () => ({ winget_id: f.first.winget_id, version: f.first.version, architecture: f.first.architecture, installer_sha256: f.first.installer_sha256 })));
  mocks.client.mockReturnValue(f.client); const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect((await getQaLiveSnapshot()).queue.next).toEqual([]); warn.mockRestore();
});

it.each(['queued', 'error'])('projects the weekly provider eligibility for a held %s without exposing private schedule inputs', async (status) => {
  const f = fixture(); const row = { ...f.first, status }; f.rows.splice(0, f.rows.length, row);
  f.securityHolds.push({ sha256: 'a'.repeat(64), malicious_verdicts: 1, next_check_at: '2000-01-01T00:00:00Z', released_at: null });
  if (status === 'error') f.heldErrors.push({ candidate: row, malicious: 1, nextCheckAt: '2000-01-01T00:00:00Z' });
  f.securitySchedule.push({ sha256: 'a'.repeat(64), malicious: 1, demand: false, eligible_at: '2099-01-29T17:42:13Z' });
  mocks.client.mockReturnValue(f.client); const live = await getQaLiveSnapshot();
  expect(live.queue.next).toEqual([]);
  expect(live.queue.waiting[0]).toEqual(expect.objectContaining({ next_check_at: '2099-01-29T17:42:13Z', reason: expect.stringContaining('weekly') }));
  expect(JSON.stringify(live.queue)).not.toMatch(/sha256|demand|[aA]{64}/);
});
it('marks a customer daily recheck that is already eligible as due without a past scheduled date', async () => {
  const f = fixture(); f.rows.splice(0, f.rows.length, f.first);
  f.securityHolds.push({ sha256: 'a'.repeat(64), malicious_verdicts: 1, next_check_at: '2000-01-01T00:00:00Z', released_at: null });
  f.securitySchedule.push({ sha256: 'a'.repeat(64), malicious: 1, demand: true, eligible_at: '2000-01-01T00:00:00Z' });
  mocks.client.mockReturnValue(f.client); const live = await getQaLiveSnapshot();
  expect(live.queue.waiting[0]).toEqual(expect.objectContaining({ next_check_at: null, reason: expect.stringMatching(/daily.*due/) }));
  expect(live.queue.next).toEqual([]);
});
it('fails closed when held display scheduling is unavailable', async () => {
  const f = fixture(); f.rows.splice(0, f.rows.length, f.first);
  f.securityHolds.push({ sha256: 'a'.repeat(64), malicious_verdicts: 1, next_check_at: '2099-01-01T00:00:00Z', released_at: null });
  f.errors.add('qa_installer_security_recheck_schedule'); mocks.client.mockReturnValue(f.client);
  await expect(getQaLiveSnapshot()).rejects.toThrow('Installer security schedule is unavailable');
});

describe('long-run scheduling', () => {
  it.each([
    ['Visual Studio 2022 and ten short tests', 8040, 2, 2, 0, 0, '', 2],
    ['second page competitor', 8040, 2, 2, 0, 0, 'page', 100],
    ['more jobs', 3601, 2, 3, 0, 0, '', 2],
    ['logging error', 8040, 2, 1, 0, 0, 'logging', 0],
    ['fewer jobs', 8040, 2, 1, 0, 0, '', 0],
    ['different priority', 8040, 2, 3, 1, 0, '', 0],
    ['queued 28 hours without a deferral', 8040, 2, 2, 0, 28, '', 2],
    ['maximum wait', 8040, 2, 3, 0, 12, '', 0],
    ['exactly one hour', 3600, 2, 3, 0, 0, '', 0],
    ['no history', null, 2, 3, 0, 0, '', 0],
    ['only long ties', 8040, 2, 2, 0, 0, 'long', 0],
    ['only long with more jobs', 8040, 2, 3, 0, 0, 'long', 2],
    ['lookup error', 8040, 2, 3, 0, 0, 'qa_queue_run_hints', 0],
    ['lookup timeout', 8040, 2, 3, 0, 0, 'timeout', 0],
    ['held and future competitors', 8040, 2, 3, 0, 0, 'blocked', 0],
  ] as const)('agrees on public and dispatched order for %s', async (_, seconds, jobs, other, boost, age, mode, expected) => {
    const f = fixture();
    const rows = Array.from({ length: mode === 'page' ? 101 : 11 }, (_, i) => ({
      ...candidate(100 + i, 1000 + (i ? 0 : boost), '-infinity', i.toString(16).toUpperCase().padStart(64, '0')),
      deferred_since: !i && age === 12 ? new Date(Date.now() - 12 * 3600000 - 1000).toISOString() : null,
      enqueued_at: new Date(Date.now() - (i ? 0 : age * 3600000) - 1000).toISOString(),
    }));
    f.rows.splice(0, f.rows.length, ...rows);
    rows.forEach((row, i) => f.hints.push({ id: row.id, seconds: i && mode !== 'long' ? 100 : seconds, jobs: i ? (mode === 'page' ? i < 100 : i % 2) ? 1 : other : jobs }));
    if (mode === 'blocked') {
      rows[2].next_retry_at = '2099-01-01T00:00:00Z';
      for (const row of rows.slice(4)) f.securityHolds.push({ sha256: row.installer_sha256.toLowerCase(), malicious_verdicts: 1, next_check_at: '2099-01-01T00:00:00Z', released_at: null });
    }
    f.errors.add(mode);
    mocks.client.mockReturnValue(f.client);
    mocks.dispatch.mockResolvedValue(undefined);
    process.env.CRON_SECRET = 'test-secret';
    const info = vi.spyOn(console, 'info').mockImplementation(() => { if (mode === 'logging') throw new Error('log sink unavailable'); });
    const live = await getQaLiveSnapshot();
    const response = await GET(new Request('https://example.com/api/cron/qa-dispatch', { headers: { authorization: 'Bearer test-secret' } }));
    expect(await response.json()).toMatchObject({ dispatched: true, candidateId: rows[expected].id });
    expect(live.queue.next[0].wingetId).toBe(rows[expected].winget_id);
    expect(f.claimed).toEqual([rows[expected].id]);
    expect(JSON.stringify(live.queue)).not.toMatch(/seconds|jobs/i);
    if (mode === 'page') expect(info).toHaveBeenCalledWith('[qa-dispatch] long run', {
      app: rows[0].winget_id, version: rows[0].version, expectedMinutes: 134, waitingJobs: 2, reason: 'deferred-for-demand',
    });
    if (age === 12) expect(info).toHaveBeenCalledWith('[qa-dispatch] long run', expect.objectContaining({ reason: 'started-max-wait' }));
    info.mockRestore();
  });
});

it('shows the curated turn first and dispatches that request ahead of a customer', async () => {
  const f = fixture();
  f.rows.splice(0, f.rows.length, candidate(19,2050));
  const next = curatedRelease(f.first.id);
  f.control.curated = next;
  mocks.client.mockReturnValue(f.client);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {status:204})));
  process.env.CRON_SECRET = 'test-secret';
  const live = await getQaLiveSnapshot();
  expect(live.queue.state).toBe('known');
  const response = await GET(new Request('https://example.com/api/cron/qa-dispatch', { headers: { authorization: 'Bearer test-secret' } }));
  expect(await response.json()).toMatchObject({ dispatched: true, candidateId: next.id });
  expect(f.client.rpc).toHaveBeenCalledWith('qa_curated_before', { p_ordinary_id: f.rows[0].id });
  expect(f.claimed).toEqual([next.id]);
  expect(JSON.stringify(live.queue)).not.toMatch(/inputs|turn_due|app_label/);
  expect(live.queue.next[0]).toMatchObject({wingetId:'IntuneGet.Curated.Chrome', version:next.version});
  expect(live.queue.next[1].wingetId).toBe(f.rows[0].winget_id);
});

function curatedRelease(id: string) {
  const release = releaseFixture(CURATED_APPS[0]).candidate;
  return { id, app_id: release.appId, version: release.version, enqueued_at: '2026-10-01T00:00:00Z',
    kind: 'release', verification_key: `release:${release.id}`, priority: 2000, turn_due: true,
    inputs: { candidate: JSON.stringify(release), previous: '', app_label: `Chrome [${release.id}]` } };
}

it.each(['qa_curated_before', 'curated-timeout'])('reports an unknown queue when only curated work awaits %s', async failure => {
  const f = fixture();
  f.rows.length = 0;
  f.control.curated = curatedRelease(f.first.id);
  f.errors.add(failure);
  mocks.client.mockReturnValue(f.client);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect((await getQaLiveSnapshot()).queue).toEqual({ state: 'unknown', count: 0, next: [], waiting: [] });
  } finally { warn.mockRestore(); }
}, 2500);

it('reports a known empty queue after a successful lookup', async () => {
  const f = fixture();
  f.rows.length = 0;
  mocks.client.mockReturnValue(f.client);
  expect((await getQaLiveSnapshot()).queue).toEqual({ state: 'known', count: 0, next: [], waiting: [] });
});

it.each(['qa_curated_before', 'curated-timeout'])('keeps the snapshot but hides next on %s', async failure => {
  const f = fixture();
  f.errors.add(failure);
  mocks.client.mockReturnValue(f.client);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const live = await getQaLiveSnapshot();
    expect(live.queue.state).toBe('unknown');
    expect(live.queue.next).toEqual([]);
    expect(live.queue.count).toBe(f.rows.length);
    expect(live.queue.waiting.length).toBeGreaterThan(0);
    expect(warn.mock.calls).toEqual([['[qa-live] curated queue order unavailable']]);
  } finally { warn.mockRestore(); }
}, 2500);

it('does not assume the ordinary queue is empty after a failed eligibility read', async () => {
  const f = fixture();
  f.rows.splice(0, f.rows.length, candidate(19, 2050));
  f.errors.add('qa_package_blocks');
  f.control.curated = { ...curatedRelease(f.first.id), turn_due: false };
  mocks.client.mockReturnValue(f.client);
  const live = await getQaLiveSnapshot();
  expect(live.queue.state).toBe('unknown');
  expect(live.queue.next).toEqual([]);
  expect(f.client.rpc).not.toHaveBeenCalledWith('qa_curated_before', expect.anything());
  expect(live.queue.count).toBe(1);
});

it.each([{inputs: {}}, {app_id: 'unknown'}])('withholds the ordinary head behind an invalid due request %j', async patch => {
  const f = fixture();
  f.rows.splice(0, f.rows.length, candidate(19, 2050));
  f.control.curated = { ...curatedRelease(f.first.id), ...patch };
  mocks.client.mockReturnValue(f.client);
  const live = await getQaLiveSnapshot();
  expect(live.queue.state).toBe('known');
  expect(live.queue.next).toEqual([]);
  expect(live.queue.count).toBe(2);
});

it('matches the live first item to the real claim with and without a due turn', async () => {
  const { db } = await createFairnessDatabase();
  try {
    const pin = 'a'.repeat(40);
    const f = fixture();
    const customer = candidate(19, 2050);
    const release = curatedRelease(f.first.id);
    f.rows.splice(0, f.rows.length, customer);
    const rpc = f.client.rpc.getMockImplementation()!;
    mocks.client.mockReturnValue({ ...f.client, rpc: async (name: string, args: { p_ordinary_id?: string; p_candidate_id?: string }) => {
      if (name !== 'qa_curated_before') return rpc(name, args);
      const { rows } = await db.query<{ data: unknown }>('select qa_curated_before($1) as data', [args.p_ordinary_id]);
      return { data: rows[0].data, error: null };
    } });
    await db.query(`insert into qa_pipeline_control(id,paused,required_packager_commit,scheduler_packager_commit,
      scheduler_seen_at,last_curated_dispatch_at) values('global',false,$1,$1,now(),now()-interval '7 hours')`, [pin]);
    await db.query(`insert into qa_candidates(id,winget_id,version,status,priority,enqueued_at,next_retry_at,test_level)
      values($1,$2,$3,'queued',2050,now(),now(),'psadt-package')`, [customer.id, customer.winget_id, customer.version]);
    await db.query(`insert into curated_verification_queue(id,verification_key,app_id,version,kind,inputs,enqueued_at)
      values($1,$2,$3,$4,'release',$5,now()-interval '25 hours')`,
      [release.id, release.verification_key, release.app_id, release.version, release.inputs]);
    for (const due of [true, false]) {
      const live = await getQaLiveSnapshot();
      const claim = async (kind: string, id: string) => (await db.query<{ result: { row?: { id: string } } }>(
        'select claim_qa_work($1,$2,$3) result', [kind, id, pin])).rows[0].result.row;
      const winner = await claim('curated', release.id) ?? await claim('ordinary', customer.id);
      expect(winner?.id).toBe(due ? release.id : customer.id);
      expect(live.queue.next[0].wingetId).toBe(winner?.id === release.id ? CURATED_APPS[0].packageId : customer.winget_id);
      await db.exec("update curated_verification_queue set status='queued',dispatched_at=null");
    }
  } finally { await db.close(); }
}, 30000);
