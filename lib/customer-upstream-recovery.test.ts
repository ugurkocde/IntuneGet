import { beforeEach, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database';
import { qaSourceKey } from '@/lib/qa/source-backoff';
import { loadVerifiedSecurityHoldSkip } from '@/lib/qa/security-hold-skip';
import { createInstallerHealthKey, InstallerPreflightError } from '@/lib/installer-preflight';
import { holdCustomerUpstreamJob, reopenCustomerUpstreamJobs } from './customer-upstream-recovery';

const { complete, live, blocks } = vi.hoisted(() => ({ complete: vi.fn(), live: vi.fn(), blocks: vi.fn() }));
vi.mock('@/lib/auto-update/cleanup', () => ({ handleAutoUpdateJobCompletion: complete }));
vi.mock('@/lib/manifest-api', async original => ({ ...await original<typeof import('@/lib/manifest-api')>(), getLiveInstallers: live }));
vi.mock('@/lib/package-eligibility', async original => ({ ...await original<typeof import('@/lib/package-eligibility')>(), getPackageCompatibilityBlocks: blocks }));
const { holds, reconcile } = vi.hoisted(() => ({ holds: vi.fn(), reconcile: vi.fn() }));
vi.mock('@/lib/qa/installer-security-holds', () => ({ loadInstallerSecurityHolds: holds }));
vi.mock('@/lib/catalog-installer-reconciliation', () => ({ reconcileCatalogInstaller: reconcile }));
const digest = 'A'.repeat(64), candidateId = '10000000-0000-4000-8000-000000000001';
const item = { wingetId: 'Example.App', version: '1.0', architecture: 'x64', installerUrl: 'https://example.test/a.exe', installerSha256: digest, installerType: 'exe', installScope: 'machine', installCommand: '/S', uninstallCommand: '/U' } as const;
type Row = Record<string, unknown>;
let rows: Record<string, Row[]>;
let calls: Array<{ table: string; patch: Row }>;
let errors: Set<string>;
let beforeWrite: (() => void) | undefined;
function client(): SupabaseClient<Database> {
  return { from(table: string) {
    const filters: Array<(row: Row) => boolean> = [];
    let patch: Row | undefined, limit = Infinity;
    const order: string[] = [];
    const descending = new Set<string>();
    const q = {
      select: () => q, order: (key: string, options?: { ascending: boolean }) => { order.push(key); if (options?.ascending === false) descending.add(key); return q; },
      filter: (key: string, operator: string, pattern: string) => {
        const regex = new RegExp(pattern);
        filters.push(row => operator === 'match' && regex.test(String(row[key])));
        return q;
      },
      gt: (key: string, value: string) => { filters.push(row => Date.parse(String(row[key])) > Date.parse(value)); return q; },
      range: (start: number, end: number) => { limit = end - start + 1; return q; },
      ilike: (key: string, value: string) => { const literal = value.replace(/\\([\\%_])/g, '$1'); filters.push(row => String(row[key]).toLowerCase() === literal.toLowerCase()); return q; },
      eq: (key: string, value: unknown) => { filters.push(row => row[key] === value); return q; },
      is: (key: string, value: unknown) => { filters.push(row => (row[key] ?? null) === value); return q; },
      lte: (key: string, value: string) => { filters.push(row => Date.parse(String(row[key])) <= Date.parse(value)); return q; },
      in: (key: string, values: unknown[]) => { filters.push(row => values.includes(row[key])); return q; },
      or: (filter: string) => {
        if (table === 'packaging_jobs') filters.push(row => filter.includes(`and(id.eq.${row.id},updated_at.eq.${row.updated_at})`));
        else if (table === 'installer_health') filters.push(row => row.status === 'healthy' || (row.status === 'quarantined' && row.reason_code === 'HASH_MISMATCH'));
        else filters.push(row => Number(row.virustotal_malicious) > 0 || Number(row.virustotal_suspicious) > 0);
        return q;
      },
      limit: (value: number) => { limit = value; return q; },
      update: (value: Row) => { patch = value; return q; },
      run: () => {
        if (errors.has(table) || (table === 'installer_health' && order.includes('checked_at') && errors.has('later_health'))) return { data: null, error: { message: 'private failure' } };
        if (patch && beforeWrite) { const hook = beforeWrite; beforeWrite = undefined; hook(); }
        const selected = (rows[table] || []).filter(row => filters.every(f => f(row)))
          .sort((a, b) => { for (const key of order) { const n = String(a[key]).localeCompare(String(b[key])); if (n) return descending.has(key) ? -n : n; } return 0; }).slice(0, limit);
        if (patch) for (const row of selected) { calls.push({ table, patch }); Object.assign(row, structuredClone(patch), { updated_at: new Date().toISOString() }); }
        return { data: structuredClone(selected), count: selected.length, error: null };
      },
      maybeSingle: async () => { const result = q.run(); return { ...result, data: result.data?.[0] || null }; },
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(q.run()).then(resolve),
    };
    return q;
  } } as unknown as SupabaseClient<Database>;
}
const job = () => rows.packaging_jobs[0] as unknown as Database['public']['Tables']['packaging_jobs']['Row'];
beforeEach(() => {
  vi.clearAllMocks(); calls = []; errors = new Set(); beforeWrite = undefined;
  blocks.mockResolvedValue(new Set());
  holds.mockResolvedValue(new Map()); reconcile.mockResolvedValue({ item: { ...item }, trustedInstallers: [] });
  rows = {
    packaging_jobs: [{ id: 'job', created_at: '2026-01-01T00:00:00Z', status: 'awaiting_qa', updated_at: '2026-01-01T00:00:00Z', qa_resume_due_at: '2026-01-01T00:00:00Z', qa_candidate_id: candidateId, winget_id: item.wingetId, version: item.version, architecture: item.architecture, installer_url: item.installerUrl, installer_sha256: digest, package_config: { ...item }, github_run_id: null, intune_app_id: null, archived_at: null, cancelled_at: null }],
    qa_candidates: [{ id: candidateId, winget_id: item.wingetId, version: item.version, architecture: item.architecture, installer_url: item.installerUrl, installer_sha256: digest, status: 'queued', phase: null }],
    qa_source_backoff: [{ source_key: qaSourceKey({ winget_id: item.wingetId, version: item.version, architecture: item.architecture, installer_url: item.installerUrl, installer_sha256: digest }), failure_count: 7, next_retry_at: '2030-01-01T00:00:00Z' }],
    installer_health: [], qa_package_results: [], qa_package_blocks: [], qa_winget_poll_state: [{ id: 'microsoft/winget-pkgs', head_sha: 'a'.repeat(40) }],
  };
});
it.each([
  { error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED' },
  { error_code: 'WORKFLOW_DISPATCH_UNRECONCILED' },
  { error_details: { workflow_dispatch_unconfirmed_at: '2026-01-01T00:00:00Z' } },
])('skips upstream checks for an uncertain packaging start %j', async evidence => {
  Object.assign(job(), evidence);
  const db = client();
  const from = vi.spyOn(db, 'from');
  expect(await holdCustomerUpstreamJob(db, job())).toBe(false);
  expect(from).not.toHaveBeenCalled();
  expect(calls).toEqual([]);
  expect(job()).toMatchObject({ status: 'awaiting_qa', ...evidence });
});
it('holds a job for source backoff after GitHub explicitly rate limited dispatch', async () => {
  Object.assign(job(), {
    error_code: 'WORKFLOW_DISPATCH_RATE_LIMITED',
    error_details: { workflow_dispatch_rate_limit_attempts: 1 },
  });
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(true);
  expect(job()).toMatchObject({ status: 'blocked_upstream', error_code: 'UPSTREAM_SOURCE_BACKOFF' });
});
const missingInstaller = { cache_key: createInstallerHealthKey(item), status: 'error', reason_code: 'INSTALLER_NOT_FOUND', expires_at: '2030-01-01T00:00:00Z' };
it.each(['2030-01-01T00:00:00Z', '2000-01-01T00:00:00Z'])('explains a missing download with health expiry %s', async expires_at => {
  rows.installer_health = [{ ...missingInstaller, expires_at }];
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(true);
  expect(job()).toMatchObject({
    status: 'blocked_upstream', error_code: 'UPSTREAM_VERSION_REMOVED', version: '1.0',
    status_message: "The publisher's download for this version is not available. You can choose another version in the catalog. We will keep checking this one.",
    error_details: { upstreamRetryAt: '2030-01-01T00:00:00.000Z' },
  });
});
it.each([
  { health: [] },
  { health: [{ ...missingInstaller, reason_code: 'INSTALLER_ACCESS_DENIED' }] },
  { health: [{ ...missingInstaller, status: 'healthy' }] },
])('persists a source block with an allowlisted code and no QA mutations for $health', async ({ health }) => {
  rows.installer_health = health;
  expect(await holdCustomerUpstreamJob(client(), structuredClone(job()))).toBe(true);
  expect(job()).toMatchObject({ status: 'blocked_upstream', error_code: 'UPSTREAM_SOURCE_BACKOFF', version: '1.0', qa_candidate_id: candidateId });
  expect(job().status_message).toBe('Installer source checks are deferred. Next event: a scheduled source check.');
  expect(calls.every(call => call.table === 'packaging_jobs')).toBe(true);
});
it.each([0, 1, 6])('does not turn ordinary backoff count %i into an upstream block', async failure_count => {
  rows.installer_health = [missingInstaller];
  rows.qa_source_backoff[0].failure_count = failure_count;
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false); expect(calls).toEqual([]);
});
it('does not hold an expired source block', async () => {
  rows.qa_source_backoff[0].next_retry_at = '2000-01-01T00:00:00Z';
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
});
it.each(['winget_id', 'version', 'architecture', 'installer_url', 'installer_sha256'])('ignores a candidate with mismatching %s', async field => {
  rows.qa_candidates[0][field] = 'other'; expect(await holdCustomerUpstreamJob(client(), job())).toBe(false); expect(calls).toEqual([]);
});
it.each(['running', 'dispatched', 'passed'])('does not mask active or passed QA: %s', async status => {
  rows.qa_candidates[0].status = status; expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
});
it('keeps publication recovery ahead of an old source block', async () => {
  Object.assign(rows.qa_candidates[0], { status: 'error', phase: 'publishing' });
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
});
const lifecycleBlock = () => ({ winget_id: item.wingetId, version: item.version, architecture: item.architecture, installer_sha256: digest, block_code: 'failed_managed_lifecycle' });
const replaced = { cache_key: createInstallerHealthKey(item), status: 'quarantined', reason_code: 'HASH_MISMATCH', actual_sha256: 'b'.repeat(64), expires_at: null };
const served = {
  cache_key: createInstallerHealthKey(item), winget_id: item.wingetId, installer_url: item.installerUrl,
  version: item.version, status: 'healthy', actual_sha256: digest.toLowerCase(),
  checked_at: '2025-01-01T00:00:00Z', expires_at: '2025-01-02T00:00:00Z',
};
const later = { ...served, cache_key: 'another-version', version: '2.0', checked_at: '2025-02-01T00:00:00Z', actual_sha256: replaced.actual_sha256 };
it.each([
  { coverage: false, status: 'healthy' },
  { coverage: true, status: 'healthy' },
  { coverage: false, status: 'quarantined' },
  { coverage: true, status: 'quarantined' },
])('recognizes a later $status check of the same download with coverage hold: $coverage', async ({ coverage, status }) => {
  rows.qa_source_backoff = [];
  rows.installer_health = [served, { ...later, status, reason_code: status === 'healthy' ? null : 'HASH_MISMATCH' }];
  if (coverage) holds.mockResolvedValue(new Map([[digest.toLowerCase(), { malicious: 0 }]]));
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(true);
  expect(job()).toMatchObject({ status: 'blocked_upstream', error_code: 'UPSTREAM_INSTALLER_REPLACED' });
  expect(calls.map(call => call.table)).toEqual(['packaging_jobs']);
});
it('allows only replacement evidence past a coverage hold during source backoff', async () => {
  holds.mockResolvedValue(new Map([[digest.toLowerCase(), { malicious: 0 }]]));
  rows.installer_health = [served];
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
  rows.installer_health.push(later);
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(true);
  expect(job().error_code).toBe('UPSTREAM_INSTALLER_REPLACED');
});
it('uses the full health key for later evidence on compact automatic updates', async () => {
  compactJob();
  rows.qa_source_backoff = [];
  rows.installer_health = [{ ...served, cache_key: createInstallerHealthKey(zipItem) }, later];
  await block();
  expect(job().error_code).toBe('UPSTREAM_INSTALLER_REPLACED');
  (job().error_details as Row).upstreamRetryAt = served.expires_at;
  reconcile.mockResolvedValue({ item: zipItem });
  expect(await reopenCustomerUpstreamJobs(client())).toBe(0);
  expect(job().status).toBe('blocked_upstream');
});
it.each([
  { checked_at: later.checked_at }, { checked_at: '2025-03-01T00:00:00Z' }, { checked_at: 'invalid' },
  { checked_at: null }, { actual_sha256: later.actual_sha256 }, { status: 'error' }, { status: 'checking' },
])('requires an earlier healthy check of the selected hash: %o', async override => {
  rows.qa_source_backoff = [];
  rows.installer_health = [{ ...served, ...override }, later];
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
});
it.each([
  { winget_id: 'Other.App' }, { installer_url: item.installerUrl + '?other' },
  { actual_sha256: null }, { actual_sha256: 'x'.repeat(64) }, { actual_sha256: 'a'.repeat(63) },
  { checked_at: 'invalid' }, { checked_at: null }, { status: 'error' }, { status: 'checking' },
  { status: 'quarantined', reason_code: 'OTHER' },
])('ignores unusable later evidence: %o', async override => {
  rows.qa_source_backoff = [];
  rows.installer_health = [served, { ...later, ...override }];
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
});
it.each([true, false])('uses the newest usable check when the original hash returns: %s', async restored => {
  rows.qa_source_backoff = [];
  rows.installer_health = [served, later, { ...later, checked_at: '2025-03-01T00:00:00Z',
    actual_sha256: restored ? digest.toLowerCase() : null }];
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(!restored);
});
it.each([1, 2, 'positive', 'lifecycle'])('keeps QA ownership despite later evidence: %s', async guard => {
  rows.qa_source_backoff = [];
  rows.installer_health = [served, later];
  if (guard === 'positive') rows.qa_package_results = [{ ...lifecycleBlock(), tested_version: item.version, virustotal_malicious: 1 }];
  else if (guard === 'lifecycle') rows.qa_package_blocks = [lifecycleBlock()];
  else holds.mockResolvedValue(new Map([[digest.toLowerCase(), { malicious: guard }]]));
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
  expect(calls).toEqual([]);
});
it.each(['missing', 'quarantined', 'backoff'])('skips the later check for %s', async kind => {
  if (kind !== 'backoff') rows.qa_source_backoff = [];
  rows.installer_health = kind === 'missing' ? [later] : [kind === 'backoff' ? served : replaced, later];
  const db = client();
  const from = vi.spyOn(db, 'from');
  expect(await holdCustomerUpstreamJob(db, job())).toBe(kind !== 'missing');
  if (kind === 'backoff') expect(job().error_code).toBe('UPSTREAM_SOURCE_BACKOFF');
  expect(from.mock.calls.filter(([table]) => table === 'installer_health')).toHaveLength(1);
});
it('fails closed when the later download check cannot be read', async () => {
  rows.qa_source_backoff = [];
  rows.installer_health = [served, later];
  errors.add('later_health');
  await expect(holdCustomerUpstreamJob(client(), job())).rejects.toThrow('Upstream validation evidence is unavailable');
  expect(calls).toEqual([]);
});
it.each([
  { status: 'queued', coverage: false },
  { status: 'queued', coverage: true },
  { status: 'error', coverage: true },
])('explains a replaced installer for $status with coverage hold: $coverage', async ({ status, coverage }) => {
  Object.assign(rows.qa_candidates[0], { status, phase: status === 'error' ? 'scanning_installer' : null });
  rows.installer_health = [replaced];
  rows.qa_source_backoff = [];
  if (coverage) holds.mockResolvedValue(new Map([[digest.toLowerCase(), { malicious: 0 }]]));
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(true);
  expect(job()).toMatchObject({ status: 'blocked_upstream', error_code: 'UPSTREAM_INSTALLER_REPLACED', qa_candidate_id: candidateId });
  expect(calls.map(call => call.table)).toEqual(['packaging_jobs']);
});
it.each([1, 2])('keeps a replaced installer with %i malicious verdicts awaiting QA', async malicious => {
  rows.installer_health = [replaced];
  holds.mockResolvedValue(new Map([[digest.toLowerCase(), { malicious }]]));
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
  expect(calls).toEqual([]);
});
it.each(['virustotal_suspicious', 'virustotal_malicious'])('preserves %s results for replaced installers', async field => {
  rows.installer_health = [replaced];
  rows.qa_package_results = [{ winget_id: item.wingetId, tested_version: item.version, architecture: item.architecture, installer_sha256: digest, [field]: 1 }];
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
  expect(calls).toEqual([]);
});
it.each([{ reason_code: 'OTHER' }, { actual_sha256: null }, { actual_sha256: 'x'.repeat(64) }, { actual_sha256: digest.toLowerCase() }])('ignores a quarantine without replacement evidence: %o', async override => {
  rows.installer_health = [{ ...replaced, ...override }];
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
  expect(calls).toEqual([]);
});
it('ignores replacement evidence for a different installer key', async () => {
  rows.qa_source_backoff = [];
  rows.installer_health = [{ ...replaced, cache_key: 'other' }];
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
  expect(calls).toEqual([]);
});
it.each(['backoff', 'manifest change'])('keeps a coverage hold ahead of %s', async kind => {
  if (kind === 'manifest change') rows.installer_health = [{ ...missingInstaller, reason_code: 'MANIFEST_CHANGED' }];
  holds.mockResolvedValue(new Map([[digest.toLowerCase(), { malicious: 0 }]]));
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
  expect(calls).toEqual([]);
});
it('stops processing a replaced installer after losing the job update', async () => {
  rows.installer_health = [replaced];
  beforeWrite = () => Object.assign(job(), { status: 'cancelled' });
  expect(await holdCustomerUpstreamJob(client(), structuredClone(job()))).toBe(true);
  expect(calls).toEqual([]);
});
it('fails closed on an installer health read error', async () => {
  errors.add('installer_health');
  await expect(holdCustomerUpstreamJob(client(), job())).rejects.toThrow();
  expect(calls).toEqual([]);
});
it.each(['source backoff', 'metadata mismatch', 'replacement'])('keeps an exact lifecycle-blocked customer awaiting QA during %s', async kind => {
  rows.qa_package_blocks = [lifecycleBlock()];
  if (kind === 'replacement') rows.installer_health = [replaced];
  if (kind === 'metadata mismatch') {
    rows.qa_source_backoff = [];
    rows.installer_health = [{ cache_key: createInstallerHealthKey(item), status: 'error', reason_code: 'MANIFEST_CHANGED', expires_at: '2030-01-01T00:00:00Z' }];
  }
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
  expect(job()).toMatchObject({ status: 'awaiting_qa', qa_candidate_id: candidateId });
  expect(calls).toEqual([]);
});
it.each(['winget_id', 'version', 'architecture', 'installer_sha256'])('does not use a lifecycle block for a different %s', async field => {
  rows.qa_package_blocks = [{ ...lifecycleBlock(), [field]: 'other' }];
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(true);
  expect(job().status).toBe('blocked_upstream');
});
it('preserves the lifecycle guard across stored tuple casing', async () => {
  rows.qa_package_blocks = [{ ...lifecycleBlock(), winget_id: item.wingetId.toUpperCase(), architecture: 'X64', installer_sha256: digest.toLowerCase() }];
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
  expect(calls).toEqual([]);
});
it('matches an underscore in the lifecycle app identifier literally', async () => {
  const wingetId = 'Example_App.Other';
  Object.assign(rows.packaging_jobs[0], { winget_id: wingetId, package_config: { ...item, wingetId } });
  rows.qa_candidates[0].winget_id = wingetId;
  rows.qa_source_backoff[0].source_key = qaSourceKey({ winget_id: wingetId, version: item.version, architecture: item.architecture, installer_url: item.installerUrl, installer_sha256: digest });
  rows.qa_package_blocks = [{ ...lifecycleBlock(), winget_id: 'ExampleXApp.Other' }];
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(true);
  rows.packaging_jobs[0].status = 'awaiting_qa'; calls = [];
  rows.qa_package_blocks[0].winget_id = wingetId;
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
  expect(calls).toEqual([]);
});
it('does not release customer guards when lifecycle block evidence is unavailable', async () => {
  errors.add('qa_package_blocks');
  await expect(holdCustomerUpstreamJob(client(), job())).rejects.toThrow();
  expect(job().status).toBe('awaiting_qa');
  expect(calls).toEqual([]);
});
it('keeps other compatibility block codes outside the lifecycle guard', async () => {
  rows.qa_package_blocks = [{ ...lifecycleBlock(), block_code: 'unsupported_nested_installer' }];
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(true);
});
it.each([true, false])('prioritizes an exact metadata mismatch with active backoff: %s', async active => {
  if (!active) rows.qa_source_backoff = [];
  rows.installer_health = [{ cache_key: createInstallerHealthKey(item), status: 'error', reason_code: 'MANIFEST_CHANGED', reason_message: 'private secret', expires_at: '2030-01-01T00:00:00Z' }];
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(true);
  expect(job().error_code).toBe('UPSTREAM_METADATA_MISMATCH'); expect(job().status_message).not.toContain('private');
});
it.each(['quarantine', 'security hold', 'positive result'])('preserves priority of %s', async kind => {
  if (kind === 'quarantine') rows.installer_health = [{ cache_key: createInstallerHealthKey(item), status: 'quarantined', reason_code: 'HASH_MISMATCH' }];
  if (kind === 'security hold') holds.mockResolvedValue(new Map([[digest.toLowerCase(), {}]]));
  if (kind === 'positive result') rows.qa_package_results = [{ winget_id: item.wingetId, tested_version: item.version, architecture: item.architecture, installer_sha256: digest, virustotal_malicious: 1 }];
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false); expect(calls).toEqual([]);
});
it('never overwrites a concurrent cancellation or configuration change', async () => {
  const snapshot = structuredClone(job()); beforeWrite = () => Object.assign(job(), { status: 'cancelled', updated_at: '2030-01-01T00:00:00Z' });
  expect(await holdCustomerUpstreamJob(client(), snapshot)).toBe(true); expect(job().status).toBe('cancelled'); expect(calls).toEqual([]);
});
it('fails closed when required evidence is unavailable', async () => {
  errors.add('qa_source_backoff'); await expect(holdCustomerUpstreamJob(client(), job())).rejects.toThrow(); expect(calls).toEqual([]);
});
async function block() {
  await holdCustomerUpstreamJob(client(), structuredClone(job()));
  rows.packaging_jobs[0].qa_resume_due_at = '2000-01-01T00:00:00Z'; calls = [];
}
it.each(['unchanged', 'changed', 'unavailable', 'different version'])('requires a new same-version fingerprint after the replacement fallback: %s', async kind => {
  await block();
  job().error_code = 'UPSTREAM_INSTALLER_REPLACED';
  (job().error_details as Record<string, unknown>).upstreamRetryAt = '2000-01-01T00:00:00Z';
  if (kind === 'changed') reconcile.mockResolvedValue({ item: { ...item, installerSha256: 'B'.repeat(64) } });
  if (kind === 'unavailable') reconcile.mockRejectedValue(new Error('MANIFEST_UNAVAILABLE'));
  if (kind === 'different version') reconcile.mockResolvedValue({ item: { ...item, version: '2.0' } });
  expect(await reopenCustomerUpstreamJobs(client())).toBe(kind === 'changed' ? 1 : 0);
  expect(reconcile).toHaveBeenCalledWith(item);
  if (kind === 'changed') {
    expect(job()).toMatchObject({
      status: 'awaiting_qa', qa_candidate_id: null, error_code: null, github_run_id: null,
      installer_sha256: 'B'.repeat(64), package_config: { ...item, installerSha256: 'B'.repeat(64) },
    });
  } else {
    if (kind === 'unchanged') {
      expect(Date.parse(String((job().error_details as Row).upstreamRetryAt))).toBeGreaterThan(Date.now());
    }
    expect(job()).toMatchObject({ status: 'blocked_upstream', qa_candidate_id: candidateId });
    expect(Date.parse(job().qa_resume_due_at)).toBeGreaterThan(Date.now());
  }
});
it('reopens a replacement on a changed feed before the daily check', async () => {
  rows.installer_health = [replaced];
  await block();
  rows.qa_winget_poll_state[0].head_sha = 'b'.repeat(40);
  const updated = { ...item, installerUrl: 'https://example.test/new.exe', installerSha256: 'C'.repeat(64), installCommand: '/quiet' };
  reconcile.mockResolvedValue({ item: updated });
  expect(await reopenCustomerUpstreamJobs(client())).toBe(1);
  expect(job()).toMatchObject({
    status: 'awaiting_qa', qa_candidate_id: null, package_config: updated,
    installer_url: updated.installerUrl, installer_sha256: updated.installerSha256, install_command: updated.installCommand,
  });
});
it('does not re-read a manifest while the existing feed head is unchanged', async () => {
  await block(); expect(await reopenCustomerUpstreamJobs(client())).toBe(0); expect(reconcile).not.toHaveBeenCalled();
});
it('requeues a changed exact-version manifest through normal QA without switching versions or dispatching', async () => {
  await block(); rows.qa_winget_poll_state[0].head_sha = 'b'.repeat(40);
  reconcile.mockResolvedValue({ item: { ...item, installerUrl: 'https://example.test/fixed.exe', installerSha256: 'B'.repeat(64) } });
  expect(await reopenCustomerUpstreamJobs(client())).toBe(1);
  expect(reconcile).toHaveBeenCalledWith(item);
  expect(job()).toMatchObject({ status: 'awaiting_qa', version: '1.0', qa_candidate_id: null, github_run_id: null, intune_app_id: null, package_config: item });
  expect(calls.every(call => call.table === 'packaging_jobs')).toBe(true);
});
it('keeps an unrelated manifest change blocked and advances only its customer baseline', async () => {
  await block(); rows.qa_winget_poll_state[0].head_sha = 'b'.repeat(40);
  expect(await reopenCustomerUpstreamJobs(client())).toBe(0); expect(job().status).toBe('blocked_upstream');
  expect(job().error_details).toMatchObject({ upstreamManifestSha: 'b'.repeat(40) });
});
it('never accepts a different version from reconciliation', async () => {
  await block(); rows.qa_winget_poll_state[0].head_sha = 'b'.repeat(40); reconcile.mockResolvedValue({ item: { ...item, version: '2.0' } });
  expect(await reopenCustomerUpstreamJobs(client())).toBe(0); expect(job().status).toBe('blocked_upstream');
  expect(Date.parse(job().qa_resume_due_at)).toBeGreaterThan(Date.now());
});
it('retains the old baseline and job when a manifest lookup fails', async () => {
  await block(); rows.qa_winget_poll_state[0].head_sha = 'b'.repeat(40); reconcile.mockRejectedValue(new Error('private'));
  expect(await reopenCustomerUpstreamJobs(client())).toBe(0); expect(job().status).toBe('blocked_upstream');
  expect(job().error_details).toMatchObject({ upstreamManifestSha: 'a'.repeat(40) });
  expect(Date.parse(job().qa_resume_due_at)).toBeGreaterThan(Date.now());
});
it.each(['UPSTREAM_SOURCE_BACKOFF', 'UPSTREAM_VERSION_REMOVED'])('rechecks %s after cooldown even if the feed stalls', async code => {
  await block();
  job().error_code = code;
  (job().error_details as Record<string, unknown>).upstreamRetryAt = '2000-01-01T00:00:00Z';
  expect(await reopenCustomerUpstreamJobs(client())).toBe(1); expect(job().status).toBe('awaiting_qa');
});
it('returns an expired upstream block to normal QA even if its selected manifest remains unavailable', async () => {
  await block(); (job().error_details as Record<string, unknown>).upstreamRetryAt = '2000-01-01T00:00:00Z';
  reconcile.mockRejectedValue(new Error('MANIFEST_UNAVAILABLE'));
  expect(await reopenCustomerUpstreamJobs(client())).toBe(1);
  expect(job()).toMatchObject({ status: 'awaiting_qa', version: '1.0', qa_candidate_id: null, github_run_id: null, intune_app_id: null });
});
it('does not reopen a concurrently cancelled job', async () => {
  await block(); rows.qa_winget_poll_state[0].head_sha = 'b'.repeat(40);
  reconcile.mockResolvedValue({ item: { ...item, installerUrl: 'https://example.test/fixed.exe' } });
  beforeWrite = () => Object.assign(job(), { status: 'cancelled' });
  expect(await reopenCustomerUpstreamJobs(client())).toBe(0); expect(job().status).toBe('cancelled');
});

it('moves ten unavailable manifests out of the way so the eleventh job can resume', async () => {
  await block(); const template = structuredClone(rows.packaging_jobs[0]);
  rows.packaging_jobs = Array.from({ length: 11 }, (_, i) => ({ ...structuredClone(template),
    id: 'job' + String(i).padStart(2, '0'), package_config: { ...item, displayName: i === 10 ? 'last' : 'unavailable' },
  }));
  rows.qa_winget_poll_state[0].head_sha = 'b'.repeat(40);
  reconcile.mockImplementation(async input => {
    if (input.displayName !== 'last') throw new Error('MANIFEST_UNAVAILABLE');
    return { item: { ...input, installerUrl: 'https://example.test/fixed.exe' } };
  });
  expect(await reopenCustomerUpstreamJobs(client())).toBe(0);
  expect(rows.packaging_jobs.slice(0, 10).every(row => Date.parse(String(row.qa_resume_due_at)) > Date.now())).toBe(true);
  expect(await reopenCustomerUpstreamJobs(client())).toBe(1);
  expect(rows.packaging_jobs[10].status).toBe('awaiting_qa');
});

it.each(['unknown code', 'configuration mismatch'])('reschedules skipped rows: %s', async kind => {
  await block();
  if (kind === 'unknown code') rows.packaging_jobs[0].error_code = 'UNKNOWN';
  else rows.packaging_jobs[0].package_config = { ...item, version: '2.0' };
  expect(await reopenCustomerUpstreamJobs(client())).toBe(0);
  expect(job().status).toBe('blocked_upstream');
  expect(Date.parse(job().qa_resume_due_at)).toBeGreaterThan(Date.now());
});
it('recognizes a lowercase stored security hash without reclassifying it as upstream', async () => {
  rows.qa_package_results = [{ winget_id: item.wingetId, tested_version: item.version, architecture: item.architecture, installer_sha256: digest.toLowerCase(), virustotal_malicious: 1 }];
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false); expect(calls).toEqual([]);
});
it.each(['version', 'wingetId', 'installerUrl', 'installerSha256', 'architecture'])('does not classify a divergent customer configuration: %s', async field => {
  rows.packaging_jobs[0].package_config = { ...item, [field]: 'other' };
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false); expect(calls).toEqual([]);
});
it('honors the route work deadline before starting another manifest read', async () => {
  await block(); rows.qa_winget_poll_state[0].head_sha = 'b'.repeat(40);
  expect(await reopenCustomerUpstreamJobs(client(), Date.now() - 1)).toBe(0);
  expect(reconcile).not.toHaveBeenCalled(); expect(calls).toEqual([]);
});

async function blockReplacement() {
  rows.installer_health = [replaced];
  await block();
}
const newer = { winget_id: item.wingetId, architecture: item.architecture, outcome: 'Passed', tested_version: '2.0',
  installer_sha256: 'C'.repeat(64), tested_at_utc: '2026-02-01T00:00:00Z' };
it.each([false, true])('ends a removed version on the first check, automatic update with retry due: %s', async automatic => {
  if (automatic) {
    compactJob();
    job().auto_update_policy_id = 'policy';
  }
  rows.installer_health = [{ ...missingInstaller, cache_key: createInstallerHealthKey(automatic ? zipItem : item) }];
  await block();
  expect(job().error_code).toBe('UPSTREAM_VERSION_REMOVED');
  if (automatic) (job().error_details as Row).upstreamRetryAt = served.expires_at;
  rows.qa_package_results = [newer];
  expect(await reopenCustomerUpstreamJobs(client())).toBe(0);
  const message = 'The publisher removed the download for this version. Version 2.0 has since passed validation. Deploy 2.0 instead.';
  expect(job()).toMatchObject({
    status: 'failed', error_code: 'QA_SUPERSEDED_BY_NEWER_VERSION', error_category: 'installer',
    status_message: message, error_message: message, completed_at: expect.any(String),
    version: item.version, package_config: automatic ? compactConfig : item, github_run_id: null, intune_app_id: null,
  });
  expect(reconcile).not.toHaveBeenCalled();
  expect(complete).toHaveBeenCalledExactlyOnceWith(job().id, 'failed', message);
});
it('defers a removed version past retry when the newer pass lookup fails', async () => {
  rows.installer_health = [missingInstaller];
  await block();
  (job().error_details as Row).upstreamRetryAt = served.expires_at;
  errors.add('qa_package_results');
  expect(await reopenCustomerUpstreamJobs(client())).toBe(0);
  expect(job().status).toBe('blocked_upstream');
  expect(Date.parse(job().qa_resume_due_at)).toBeGreaterThan(Date.now());
  expect(reconcile).not.toHaveBeenCalled();
  expect(complete).not.toHaveBeenCalled();
});
it.each(['archived_at', 'cancelled_at', 'updated_at'])('leaves a removed version alone after a concurrent change to %s', async field => {
  rows.installer_health = [missingInstaller];
  await block();
  rows.qa_package_results = [newer];
  beforeWrite = () => { rows.packaging_jobs[0][field] = served.checked_at; };
  await reopenCustomerUpstreamJobs(client());
  expect(calls).toEqual([]);
  expect(complete).not.toHaveBeenCalled();
});
it.each(['UPSTREAM_SOURCE_BACKOFF', 'UPSTREAM_METADATA_MISMATCH'])('ignores a newer pass for %s', async code => {
  await block();
  job().error_code = code;
  rows.qa_package_results = [newer];
  (job().error_details as Row).upstreamRetryAt = served.expires_at;
  expect(await reopenCustomerUpstreamJobs(client())).toBe(1);
  expect(job()).toMatchObject({ status: 'awaiting_qa', version: item.version });
  expect(complete).not.toHaveBeenCalled();
});
it.each([false, true])('ends a replaced job only after winning the newer pass update, concurrent cancellation: %s', async cancel => {
  await blockReplacement();
  rows.qa_package_results = [newer];
  if (cancel) beforeWrite = () => Object.assign(job(), { status: 'cancelled' });
  expect(await reopenCustomerUpstreamJobs(client())).toBe(0);
  expect(reconcile).not.toHaveBeenCalled();
  if (cancel) {
    expect(job().status).toBe('cancelled');
    expect(complete).not.toHaveBeenCalled();
  } else {
    const message = 'The publisher replaced the installer for this version. Version 2.0 has since passed validation. Deploy 2.0 instead.';
    expect(job()).toMatchObject({ status: 'failed', error_code: 'QA_SUPERSEDED_BY_NEWER_VERSION', error_stage: 'validation',
      error_category: 'installer', status_message: message, error_message: message, qa_completed_at: null, completed_at: expect.any(String) });
    expect(complete).toHaveBeenCalledExactlyOnceWith(job().id, 'failed', message);
  }
});
it('skips a superseded blocked repeat without counting a second failure', async () => {
  await blockReplacement();
  Object.assign(job(), { is_auto_update: true, auto_update_policy_id: 'policy' });
  rows.packaging_jobs.push({ ...job(), id: 'newer', created_at: '2026-01-02T00:00:00Z', status: 'awaiting_qa' });
  rows.qa_package_results = [newer];
  await reopenCustomerUpstreamJobs(client());
  expect(job().status).toBe('duplicate_skipped');
  expect(rows.packaging_jobs[1].status).toBe('awaiting_qa');
  expect(complete).not.toHaveBeenCalled();
});

it('defers a newer pass read failure even when a changed installer is available', async () => {
  await blockReplacement();
  errors.add('qa_package_results');
  rows.qa_winget_poll_state[0].head_sha = 'b'.repeat(40);
  reconcile.mockResolvedValue({ item: { ...item, installerSha256: 'B'.repeat(64) } });
  expect(await reopenCustomerUpstreamJobs(client())).toBe(0);
  expect(reconcile).not.toHaveBeenCalled();
  expect(Date.parse(job().qa_resume_due_at)).toBeGreaterThan(Date.now());
});
it.each([true, false])('schedules manifest errors separately from newer pass checks, retryable: %s', async retryable => {
  await blockReplacement();
  const head = 'b'.repeat(40);
  rows.qa_winget_poll_state[0].head_sha = head;
  reconcile.mockRejectedValue(new InstallerPreflightError('MANIFEST_UNAVAILABLE', 'private', retryable));
  const now = Date.now();
  expect(await reopenCustomerUpstreamJobs(client())).toBe(0);
  expect(job().status).toBe('blocked_upstream');
  const delay = Date.parse(job().qa_resume_due_at) - now;
  expect(delay).toBeGreaterThanOrEqual((retryable ? 15 : 5) * 60_000);
  expect(delay).toBeLessThan((retryable ? 16 : 6) * 60_000);
  if (!retryable) {
    expect(job().error_details).toMatchObject({ upstreamManifestSha: head });
    expect(Date.parse(String((job().error_details as Row).upstreamRetryAt))).toBeGreaterThanOrEqual(now + 86_400_000);
    rows.qa_winget_poll_state[0].head_sha = 'c'.repeat(40);
    job().qa_resume_due_at = '2000-01-01T00:00:00Z';
    await reopenCustomerUpstreamJobs(client());
    expect(reconcile).toHaveBeenCalledTimes(1);
    rows.qa_package_results = [newer];
    job().qa_resume_due_at = '2000-01-01T00:00:00Z';
    await reopenCustomerUpstreamJobs(client());
    expect(job().status).toBe('failed');
  }
});
it('rotates ten waiting replacements ahead of an eleventh due job', async () => {
  await blockReplacement();
  const template = rows.packaging_jobs[0];
  rows.packaging_jobs = Array.from({ length: 11 }, (_, i) => ({ ...structuredClone(template), id: String(i).padStart(2, '0') }));
  await reopenCustomerUpstreamJobs(client());
  expect(calls).toHaveLength(10);
  rows.qa_package_results = [newer];
  await reopenCustomerUpstreamJobs(client());
  expect(rows.packaging_jobs[10].status).toBe('failed');
});
it('keeps a generated command change with the same URL and hash blocked', async () => {
  await blockReplacement();
  rows.qa_winget_poll_state[0].head_sha = 'b'.repeat(40);
  reconcile.mockResolvedValue({ item: { ...item, installCommand: '/quiet', installerSha256: digest.toLowerCase() } });
  expect(await reopenCustomerUpstreamJobs(client())).toBe(0);
  expect(job().status).toBe('blocked_upstream');
});
it.each([
  ['sameApp', 'user', false],
  ['sameApp', 'machine', true],
  ['create', 'user', true],
] as const)('checks the replacement scope for %s resolving to %s', async (updateMode, installScope, reopen) => {
  const stored = { ...item, updateMode };
  job().package_config = stored;
  job().install_scope = item.installScope;
  await blockReplacement();
  rows.qa_winget_poll_state[0].head_sha = 'b'.repeat(40);
  const refreshed = { ...stored, installScope, installerSha256: 'B'.repeat(64) };
  reconcile.mockResolvedValue({ item: refreshed });
  expect(await reopenCustomerUpstreamJobs(client())).toBe(reopen ? 1 : 0);
  if (reopen) {
    expect(job()).toMatchObject({ status: 'awaiting_qa', package_config: refreshed, install_scope: installScope });
  } else {
    expect(job()).toMatchObject({ status: 'failed', error_code: 'SAME_APP_RUN_AS_ACCOUNT_CHANGE',
      error_category: 'validation', completed_at: expect.any(String), error_message: expect.stringContaining('deploy it as a new app'),
      package_config: stored, install_scope: item.installScope });
    expect(complete).toHaveBeenCalledExactlyOnceWith(job().id, 'failed', job().error_message);
  }
});

it('ends a replaced job when the new installer no longer supports uninstall detection', async () => {
  job().package_config = { ...item, displayName: 'Example', psadtConfig: { uninstallRegistryDetection: true } };
  await blockReplacement();
  rows.qa_winget_poll_state[0].head_sha = 'b'.repeat(40);
  live.mockResolvedValue([{ architecture: 'x64', scope: 'machine', type: 'exe', msixBootstrapperPackageFamilyName: 'Example_123',
    url: 'https://example.test/new.exe', sha256: 'B'.repeat(64) }]);
  const real = await vi.importActual<typeof import('@/lib/catalog-installer-reconciliation')>('@/lib/catalog-installer-reconciliation');
  reconcile.mockImplementationOnce(real.reconcileCatalogInstaller);
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
  try {
    expect(await reopenCustomerUpstreamJobs(client())).toBe(0);
    const message = 'Uninstall registry detection requires a supported Win32 installer and cannot be combined with custom detection.';
    expect(job()).toMatchObject({ status: 'failed', error_code: 'UNINSTALL_DETECTION_INVALID', error_stage: 'validation',
      error_category: 'validation', status_message: message, error_message: message, completed_at: expect.any(String) });
    expect(complete).toHaveBeenCalledExactlyOnceWith(job().id, 'failed', message);
  } finally { vi.unstubAllEnvs(); }
});

it('preserves customer settings through real catalog reconciliation and clears stale profiles', async () => {
  const psadtConfig = { installCommand: 'custom.exe /quiet', showProgress: true };
  const detectionRules = [{ type: 'file', path: 'C:/Apps', fileOrFolderName: 'example.exe' }];
  Object.assign(job(), { package_config: { ...item, psadtConfig, detectionRules }, execution_profile_sha256: digest, presentation_profile_sha256: digest });
  await blockReplacement();
  rows.qa_winget_poll_state[0].head_sha = 'b'.repeat(40);
  live.mockResolvedValue([{ architecture: 'x64', scope: 'machine', type: 'exe', silentArgs: '/S', url: 'https://example.test/new.exe', sha256: 'B'.repeat(64) }]);
  const real = await vi.importActual<typeof import('@/lib/catalog-installer-reconciliation')>('@/lib/catalog-installer-reconciliation');
  reconcile.mockImplementationOnce(real.reconcileCatalogInstaller);
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
  try {
    expect(await reopenCustomerUpstreamJobs(client())).toBe(1);
    expect(live).toHaveBeenCalledWith(item.wingetId, item.version);
    expect(job()).toMatchObject({ package_config: { psadtConfig, detectionRules, installerSha256: 'B'.repeat(64) },
      execution_profile_sha256: null, presentation_profile_sha256: null, qa_candidate_id: null });
  } finally { vi.unstubAllEnvs(); }
});
it('rejects a verified skip for the old hash after reopening', async () => {
  job().id = candidateId;
  await blockReplacement();
  const input = { jobId: job().id, tenantId: 'tenant', wingetId: item.wingetId, version: item.version };
  rows.qa_security_hold_skips = [{ job_id: job().id, tenant_id: input.tenantId, winget_id: item.wingetId, version: item.version,
    installer_sha256: digest, skipped_at: '2026-01-01T00:00:00Z' }];
  expect(await loadVerifiedSecurityHoldSkip(client(), { ...input, installerSha256: job().installer_sha256 })).not.toBeNull();
  rows.qa_winget_poll_state[0].head_sha = 'b'.repeat(40);
  reconcile.mockResolvedValue({ item: { ...item, installerSha256: 'B'.repeat(64) } });
  expect(await reopenCustomerUpstreamJobs(client())).toBe(1);
  expect(await loadVerifiedSecurityHoldSkip(client(), { ...input, installerSha256: job().installer_sha256 })).toBeNull();
});

const compactConfig = {
  assignmentMigration: { carryOverAssignments: true }, assignments: [{ intent: 'required' }],
  autoSupersede: true, autoUpdateHistoryId: 'history', categories: ['Tools'], forceCreate: true,
  nestedInstallerPath: 'setup.exe', nestedInstallerType: 'exe', psadtConfig: { installCommand: 'setup.exe /S' },
  sourceIntuneAppId: 'previous', supersedenceType: 'update',
};
const zipItem = { ...item, installerType: 'zip', displayName: 'Example', publisher: 'Publisher',
  detectionRules: [{ type: 'file', path: 'C:/Apps', fileOrFolderName: 'example.exe' }] } as const;

function compactJob() {
  Object.assign(job(), {
    is_auto_update: true, package_config: structuredClone(compactConfig), display_name: zipItem.displayName,
    publisher: zipItem.publisher, installer_type: zipItem.installerType, install_scope: zipItem.installScope,
    install_command: zipItem.installCommand, uninstall_command: zipItem.uninstallCommand, detection_rules: zipItem.detectionRules,
  });
  rows.installer_health = [{ ...replaced, cache_key: createInstallerHealthKey(zipItem) }];
}

it('matches compact automatic updates to the full zip installer health key', async () => {
  compactJob();
  rows.qa_source_backoff = [];
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(true);
  expect(job()).toMatchObject({ status: 'blocked_upstream', error_code: 'UPSTREAM_INSTALLER_REPLACED' });
});

it('holds compact automatic updates on backoff until the fingerprint changes', async () => {
  compactJob();
  rows.installer_health = [];
  await block();
  expect(job()).toMatchObject({ status: 'blocked_upstream', error_code: 'UPSTREAM_SOURCE_BACKOFF' });
  rows.qa_winget_poll_state[0].head_sha = 'b'.repeat(40);
  reconcile.mockResolvedValue({ item: zipItem });
  expect(await reopenCustomerUpstreamJobs(client())).toBe(0);
  expect(reconcile).toHaveBeenCalledWith({ ...zipItem, ...compactConfig });
  expect(job().status).toBe('blocked_upstream');
});

function blockedCompactJob() {
  compactJob();
  Object.assign(job(), { status: 'blocked_upstream', error_code: 'UPSTREAM_INSTALLER_REPLACED',
    error_details: { upstreamManifestSha: 'b'.repeat(40) } });
}

it('ends a compact replacement with the newer validated version', async () => {
  blockedCompactJob();
  rows.qa_package_results = [newer];
  expect(await reopenCustomerUpstreamJobs(client())).toBe(0);
  expect(job()).toMatchObject({ status: 'failed', error_code: 'QA_SUPERSEDED_BY_NEWER_VERSION', package_config: compactConfig });
  expect(complete).toHaveBeenCalledExactlyOnceWith(job().id, 'failed', expect.stringContaining('Deploy 2.0 instead'));
});

it('keeps a compact replacement blocked after checking unchanged catalog data', async () => {
  blockedCompactJob();
  reconcile.mockResolvedValue({ item: zipItem });
  expect(await reopenCustomerUpstreamJobs(client())).toBe(0);
  expect(reconcile).toHaveBeenCalledWith({ ...zipItem, ...compactConfig });
  expect(job().status).toBe('blocked_upstream');
});

it('preserves every compact setting when refreshing a replaced installer', async () => {
  blockedCompactJob();
  const url = 'https://example.test/new.zip', sha256 = 'B'.repeat(64);
  live.mockResolvedValue([{ architecture: 'x64', scope: 'machine', type: 'zip', url, sha256,
    nestedInstallerType: 'exe', nestedInstallerPath: 'setup.exe', silentArgs: '/S' }]);
  const real = await vi.importActual<typeof import('@/lib/catalog-installer-reconciliation')>('@/lib/catalog-installer-reconciliation');
  reconcile.mockImplementationOnce(real.reconcileCatalogInstaller);
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
  try {
    expect(await reopenCustomerUpstreamJobs(client())).toBe(1);
    expect(job()).toMatchObject({
      status: 'awaiting_qa', qa_candidate_id: null, installer_url: url, installer_sha256: sha256,
      install_command: compactConfig.psadtConfig.installCommand, installer_type: 'zip', install_scope: 'machine',
      package_config: { ...zipItem, ...compactConfig, installerUrl: url, installerSha256: sha256,
        installCommand: job().install_command, uninstallCommand: job().uninstall_command },
    });
  } finally { vi.unstubAllEnvs(); }
});

it('keeps malicious compact automatic updates awaiting QA', async () => {
  compactJob();
  holds.mockResolvedValue(new Map([[digest.toLowerCase(), { malicious: 1 }]]));
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
  expect(calls).toEqual([]);
});

it('does not fill missing identity for compact manual jobs', async () => {
  compactJob();
  job().is_auto_update = false;
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
  expect(calls).toEqual([]);
});

it.each(['wingetId', 'version', 'architecture', 'installerUrl', 'installerSha256'])('preserves a conflicting compact field: %s', async field => {
  compactJob();
  job().package_config = { ...compactConfig, [field]: 'other' };
  expect(await holdCustomerUpstreamJob(client(), job())).toBe(false);
  expect(calls).toEqual([]);
});
