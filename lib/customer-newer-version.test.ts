import { createClient } from '@supabase/supabase-js';
import { beforeEach, expect, it, vi } from 'vitest';
import type { PackagingJob } from '@/lib/db/types';
import { enrichCustomerQaStatus } from './customer-qa-status';
import { installerSecurityReason } from './qa/installer-security-holds';

const state = vi.hoisted(() => ({ configured: true, client: {} }));
vi.mock('@/lib/supabase', () => ({ isSupabaseServerConfigured: () => state.configured, createServerClient: () => state.client }));

const job = (patch = {}) => ({ id: 'one', status: 'qa_failed', winget_id: 'Example.App', version: '2.7.0',
  architecture: 'x64', created_at: '2026-01-01T00:00:00Z', ...patch }) as PackagingJob;
const hash = 'a'.repeat(64);
const passed = { winget_id: 'Example.App', architecture: 'x64', outcome: 'Passed', tested_version: '2.7.2',
  tested_at_utc: '2026-02-01T00:00:00Z', installer_sha256: hash, virustotal_malicious: 0, virustotal_suspicious: 0 };
const tables = ['qa_package_results', 'qa_installer_security_holds', 'qa_package_blocks'];
let rows: Record<string, unknown[]>;
let reads: URL[];
let incomplete: string | undefined;
beforeEach(() => {
  state.configured = true;
  reads = [];
  incomplete = undefined;
  rows = { qa_package_results: [passed] };
  state.client = createClient('https://example.invalid', 'fixture', { global: { fetch: async input => {
    const url = new URL(String(input));
    reads.push(url);
    const table = url.pathname.split('/').at(-1)!;
    const data = rows[table] ?? [];
    const offset = Number(url.searchParams.get('offset'));
    const limit = Number(url.searchParams.get('limit') ?? 1000);
    return Response.json(data.slice(offset, offset + limit), { headers: {
      'Content-Range': '*/' + (data.length + Number(incomplete === table)),
    } });
  } } });
});

it('shares all three reads across apps and evaluates each job separately', async () => {
  rows.qa_package_results.push({ ...passed, winget_id: 'Other.App', tested_version: '3' });
  const result = await enrichCustomerQaStatus([job(), job({ id: 'two', version: '2.7.2' }),
    job({ id: 'three', winget_id: 'Other.App' }), job({ id: 'four', created_at: passed.tested_at_utc })]);
  expect(result.map(row => row.newer_passed_version)).toEqual(['2.7.2', undefined, '3', undefined]);
  expect(reads.map(url => url.pathname.split('/').at(-1))).toEqual(tables);
  expect(reads[0].searchParams.get('winget_id')).toBe('in.(Example.App,Other.App)');
  expect(reads[0].searchParams.get('outcome')).toBe('eq.Passed');
});

it.each([{ architecture: 'arm64' }, { tested_version: '2.7.0' }, { tested_version: '2.6' },
  { tested_at_utc: '2025-01-01T00:00:00Z' }, { virustotal_malicious: 1 }, { virustotal_suspicious: 1 }])(
  'rejects ineligible results %o', async patch => {
    rows.qa_package_results = [{ ...passed, ...patch }];
    expect(await enrichCustomerQaStatus([job()])).toEqual([job()]);
    expect(reads).toHaveLength(1);
  });

it.each(tables)('discards incomplete reads of %s', async table => {
  incomplete = table;
  expect(await enrichCustomerQaStatus([job()])).toEqual([job()]);
  expect(reads.at(-1)?.pathname).toContain(table);
});

it.each(['hold', 'block'])('excludes a current %s', async kind => {
  if (kind === 'hold') rows.qa_installer_security_holds = [{ sha256: hash, next_check_at: passed.tested_at_utc, malicious_verdicts: 1 }];
  else rows.qa_package_blocks = [{ ...passed, version: passed.tested_version }];
  expect(await enrichCustomerQaStatus([job()])).toEqual([job()]);
  expect(reads).toHaveLength(3);
});

it('skips security stops, Store apps, other statuses and unconfigured reads', async () => {
  const jobs = [job({ error_message: installerSecurityReason(1) }), job({ error_code: 'QA_SECURITY_FLAGGED_CURRENT_VERSION' }),
    job({ qa_status: { category: 'installer_security_hold' } }), job({ package_config: { appSource: 'store' } }),
    job({ app_source: 'store' }), job({ installer_type: 'msstore' }), job({ status: 'failed' }), job({ status: 'deployed' })];
  expect(await enrichCustomerQaStatus(jobs)).toEqual(jobs);
  state.configured = false;
  expect(await enrichCustomerQaStatus([job()])).toEqual([job()]);
  expect(reads).toHaveLength(0);
});

it('preserves jobs on read failure', async () => {
  const from = vi.fn(() => { throw Error('unavailable'); });
  state.client = { from };
  expect(await enrichCustomerQaStatus([job()])).toEqual([job()]);
  expect(from).toHaveBeenCalledOnce();
});

it('bounds even an unresponsive read and aborts it', async () => {
  vi.useFakeTimers();
  try {
    let signal: AbortSignal | undefined;
    state.client = createClient('https://example.invalid', 'fixture', { global: { fetch: (_, init) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    } } });
    const result = enrichCustomerQaStatus([job()]);
    await vi.advanceTimersByTimeAsync(3001);
    expect(await result).toEqual([job()]);
    expect(signal?.aborted).toBe(true);
  } finally { vi.useRealTimers(); }
});

it('finishes every results page before checking holds and blocks', async () => {
  rows.qa_package_results = [...Array(500).fill({ ...passed, tested_version: '1' }), passed];
  expect((await enrichCustomerQaStatus([job()]))[0].newer_passed_version).toBe('2.7.2');
  expect(reads.map(url => url.pathname.split('/').at(-1))).toEqual([tables[0], ...tables]);
  expect(reads[1].searchParams.get('offset')).toBe('500');
});

it('declines hints beyond one batch of distinct installer hashes', async () => {
  rows.qa_package_results = Array.from({ length: 101 }, (_, i) => ({ ...passed, installer_sha256: i.toString(16).padStart(64, '0') }));
  expect(await enrichCustomerQaStatus([job()])).toEqual([job()]);
  expect(reads).toHaveLength(1);
});
