import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database';
import { releaseFixture } from '@/lib/curated-catalog/test-fixtures';
import { CURATED_APPS } from '@/lib/curated-catalog/definitions';
vi.mock('@/lib/github-actions', () => ({ getGitHubActionsConfig: () => ({ owner: 'owner', workflowsRepo: 'qa', token: 'test-token', ref: 'main' }) }));
import { curatedQueueInputs, dispatchCuratedQueue } from './curated-queue';

type Row = Database['public']['Tables']['curated_verification_queue']['Row'];
const candidate = releaseFixture(CURATED_APPS[0]).candidate;
const now = new Date('2026-10-05T12:00:00Z');
const row = (patch: Partial<Row> = {}): Row => ({
  id: '10000000-0000-4000-8000-000000000001', verification_key: `release:${candidate.id}`, app_id: candidate.appId,
  version: candidate.version, kind: 'release', inputs: { candidate: JSON.stringify(candidate), previous: '', app_label: `Chrome [${candidate.id}]` },
  priority: 2000, status: 'queued', enqueued_at: now.toISOString(), dispatched_at: now.toISOString(),
  finished_at: null, github_run_id: null, hold: null, updated_at: now.toISOString(), ...patch,
});
function client(active: Row | null, next: Row | null, claim: unknown = { row: next }, claimError: { code: string; message: string; details: string } | null = null, lostClaim = false) {
  const updates: unknown[] = [];
  let reads = 0;
  const stub = { rpc: vi.fn(async (name: string) => name === 'next_qa_curated_security_eligible'
    ? { data: next, error: null }
    : { data: claim, error: claimError }), from: vi.fn(() => ({
    select: () => {
      const data = reads++ === 0 ? active : next;
      const query = { eq: () => query, order: () => query, limit: () => query, maybeSingle: async () => ({ data, error: null }) };
      return query;
    },
    update: (patch: unknown) => {
      updates.push(patch);
      const query = { eq: () => query, select: () => query, maybeSingle: async () => ({ data: lostClaim ? null : { id: row().id }, error: null }), then: (resolve: (result: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve) };
      return query;
    },
  })) };
  return { supabase: stub as unknown as SupabaseClient<Database>, rpc: stub.rpc, updates };
}
describe('curated priority dispatch', () => {
  it('uses tested defaults for release tests and rejects unverified overrides or changed identity', () => {
    expect(curatedQueueInputs(row()).psadt_config).toBeUndefined();
    expect(() => curatedQueueInputs(row({ inputs: { ...(row().inputs as object), psadt_config: '{}' } }))).toThrow(/identity/);
    expect(() => curatedQueueInputs(row({ app_id: 'different' }))).toThrow(/identity/);
  });
  it('yields to an older urgent customer request without making a GitHub dispatch', async () => {
    const mock = client(null, row(), { reason: 'higher_priority_work', queue: 'ordinary' });
    const fetchMock = vi.fn();
    expect(await dispatchCuratedQueue(mock.supabase, now, fetchMock)).toMatchObject({ handled: false, dispatched: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each(['57014', '55P03', '40001', '40P01'])('yields to ordinary QA when the curated claim returns %s', async (code) => {
    const mock = client(null, row(), null, { code, message: 'RPC failure', details: 'internal details' });
    const fetchMock = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(dispatchCuratedQueue(mock.supabase, now, fetchMock))
        .resolves.toEqual({ handled: false, dispatched: false, reason: 'claim_contention' });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('Could not claim curated QA (' + code + ').');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
  it('throws only the code for an unexpected curated claim error', async () => {
    const mock = client(null, row(), null, { code: 'XX000', message: 'RPC failure', details: 'internal details' });
    await expect(dispatchCuratedQueue(mock.supabase, now, vi.fn()))
      .rejects.toThrow(/^Could not claim curated QA \(XX000\)\.$/);
  });
  it('dispatches the atomically claimed curated request through the protected workflow', async () => {
    const mock = client(null, row());
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 204 }));
    expect(await dispatchCuratedQueue(mock.supabase, now, fetchMock)).toMatchObject({ dispatched: true, queue: 'curated' });
    expect(mock.rpc).toHaveBeenCalledWith('claim_qa_work', expect.objectContaining({ p_kind: 'curated', p_id: row().id }));
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ ref: 'main', inputs: { candidate: JSON.stringify(candidate) } });
  });
  it('retires changed invalid inputs under the claim without sending the earlier payload', async () => {
    const mock = client(null, row(), { row: row({ inputs: {} }) });
    const post = vi.fn();
    expect(await dispatchCuratedQueue(mock.supabase, now, post)).toMatchObject({ handled: false, dispatched: false });
    expect(mock.updates).toMatchObject([{ status: 'superseded' }]);
    expect(post).not.toHaveBeenCalled();
  });
  it('keeps ambiguous network failures claimed rather than duplicating a VM run', async () => {
    const mock = client(null, row());
    await expect(dispatchCuratedQueue(mock.supabase, now, vi.fn(async () => { throw new Error('timeout'); }))).rejects.toThrow('timeout');
    expect(mock.updates).toEqual([]);
  });
  it.each([401, 403, 404, 429])('releases a definitively rejected dispatch (%s) so other QA is not blocked', async (status) => {
    const mock = client(null, row());
    await expect(dispatchCuratedQueue(mock.supabase, now, vi.fn(async () => new Response(null, { status }))))
      .rejects.toThrow(`Curated QA dispatch failed (${status})`);
    expect(mock.updates).toEqual([expect.objectContaining({ status: 'queued', dispatched_at: null })]);
  });
  it('yields the same tick after a confirmed invalid payload', async () => {
    const mock = client(null, row());
    const result = await dispatchCuratedQueue(mock.supabase, now, async () => new Response(null, { status: 422 }));
    expect(result).toMatchObject({ handled: false, dispatched: false, reason: 'workflow_rejected' });
    expect(mock.updates).toEqual([expect.objectContaining({ status: 'superseded', finished_at: now.toISOString() })]);
  });
  it('does not continue when another owner wins the release', async () => {
    const mock = client(null, row(), undefined, null, true);
    const result = await dispatchCuratedQueue(mock.supabase, now, async () => new Response(null, { status: 422 }));
    expect(result).toMatchObject({ handled: true, dispatched: false, reason: 'claim_lost' });
  });
  it('preserves ownership on a timeout response', async () => {
    const mock = client(null, row());
    await expect(dispatchCuratedQueue(mock.supabase, now, async () => new Response(null, { status: 408 }))).rejects.toThrow('408');
    expect(mock.updates).toEqual([]);
  });
  it('keeps server errors claimed because a run may have been accepted', async () => {
    const mock = client(null, row());
    await expect(dispatchCuratedQueue(mock.supabase, now, vi.fn(async () => new Response(null, { status: 503 }))))
      .rejects.toThrow('Curated QA dispatch failed (503)');
    expect(mock.updates).toEqual([]);
  });
  it('preserves a currently running verification', async () => {
    const mock = client(row({ status: 'dispatched' }), row());
    const fetchMock = vi.fn(async () => Response.json({ total_count: 1, workflow_runs: [{ id: 42,
      display_title: `Curated verification - Chrome [${candidate.id}]`, status: 'in_progress', created_at: now.toISOString(),
      event: 'workflow_dispatch', head_branch: 'main', path: '.github/workflows/curated-catalog-verification.yml' }] }));
    expect(await dispatchCuratedQueue(mock.supabase, now, fetchMock)).toMatchObject({ dispatched: false, reason: 'qa_active' });
    expect(mock.rpc).not.toHaveBeenCalledWith('claim_qa_work', expect.anything());
    expect(mock.updates).toEqual([]);
  });
  it('releases a completed claim without treating workflow success as release approval', async () => {
    const mock = client(row({ status: 'dispatched' }), null);
    const fetchMock = vi.fn(async () => Response.json({ total_count: 1, workflow_runs: [{ id: 42,
      display_title: `Curated verification - Chrome [${candidate.id}]`, status: 'completed', conclusion: 'success', run_attempt: 1, created_at: now.toISOString(),
      event: 'workflow_dispatch', head_branch: 'main', path: '.github/workflows/curated-catalog-verification.yml' }] }));
    expect(await dispatchCuratedQueue(mock.supabase, now, fetchMock)).toMatchObject({ handled: false, dispatched: false });
    expect(mock.updates).toEqual([expect.objectContaining({ status: 'completed', github_run_id: '42' })]);
    expect(mock.rpc).not.toHaveBeenCalledWith('claim_qa_work', expect.anything());
  });
  it('keeps a lost claim when the workflow inventory does not cover its dispatch window', async () => {
    const old = new Date(now.getTime() - 4 * 60 * 60 * 1000).toISOString();
    const mock = client(row({ status: 'dispatched', dispatched_at: old }), null);
    const fetchMock = vi.fn(async () => Response.json({ total_count: 101, workflow_runs: [{ id: 42,
      display_title: 'Other verification', status: 'completed', created_at: now.toISOString(),
      event: 'workflow_dispatch', head_branch: 'main', path: '.github/workflows/curated-catalog-verification.yml' }] }));
    await expect(dispatchCuratedQueue(mock.supabase, now, fetchMock)).rejects.toThrow('inventory is incomplete');
    expect(mock.updates).toEqual([]);
  });
  it('holds a failed config before any next dispatch without inventing a lifecycle cause', async () => {
    const id = '20000000-0000-4000-8000-000000000001';
    const active = row({ status: 'dispatched', kind: 'config', verification_key: `config:${id}` });
    const mock = client(active, row());
    const fetchMock = vi.fn(async () => Response.json({ total_count: 1, workflow_runs: [{ id: 42,
      display_title: `Curated verification - Chrome [${candidate.id}]`, status: 'completed', conclusion: 'failure', run_attempt: 1,
      created_at: now.toISOString(), event: 'workflow_dispatch', head_branch: 'main', path: '.github/workflows/curated-catalog-verification.yml' }] }));
    expect(await dispatchCuratedQueue(mock.supabase, now, fetchMock)).toMatchObject({handled:false,dispatched:false,reason:'failed_config_requires_classification'});
    expect(mock.updates).toEqual([expect.objectContaining({status:'held',github_run_id:'42',dispatched_at:active.dispatched_at,
      hold:{schemaVersion:2,holdType:'failed_config_requires_classification',runId:'42',attempt:1,configVerificationId:id,conclusion:'failure',reason:'GitHub run concluded failure; classification required before another verification.'}})]);
    expect(mock.rpc).not.toHaveBeenCalledWith('claim_qa_work',expect.anything());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it.each([null,'unknown',''])('keeps an unqualified completed run claimed (%s)', async conclusion => {
    const mock=client(row({status:'dispatched'}),row());
    const fetchMock=vi.fn(async()=>Response.json({total_count:1,workflow_runs:[{id:42,
      display_title:`Curated verification - Chrome [${candidate.id}]`,status:'completed',conclusion,run_attempt:1,created_at:now.toISOString(),
      event:'workflow_dispatch',head_branch:'main',path:'.github/workflows/curated-catalog-verification.yml'}]}));
    await expect(dispatchCuratedQueue(mock.supabase,now,fetchMock)).rejects.toThrow('Invalid completed curated workflow outcome');
    expect(mock.updates).toEqual([]);
  });
  it.each([null,0,-1,1.5])('keeps a completed run with an invalid attempt claimed (%s)', async run_attempt => {
    const mock=client(row({status:'dispatched'}),row());
    const fetchMock=vi.fn(async()=>Response.json({total_count:1,workflow_runs:[{id:42,
      display_title:`Curated verification - Chrome [${candidate.id}]`,status:'completed',conclusion:'failure',run_attempt,created_at:now.toISOString(),
      event:'workflow_dispatch',head_branch:'main',path:'.github/workflows/curated-catalog-verification.yml'}]}));
    await expect(dispatchCuratedQueue(mock.supabase,now,fetchMock)).rejects.toThrow('Invalid completed curated workflow outcome');
    expect(mock.updates).toEqual([]);
  });
  it('rejects malformed workflow dates instead of retrying an ambiguous dispatch', async () => {
    const mock = client(row({ status: 'dispatched' }), null);
    const fetchMock = vi.fn(async () => Response.json({ total_count: 1, workflow_runs: [{ id: 42,
      display_title: 'Other verification', status: 'completed', created_at: 'invalid',
      event: 'workflow_dispatch', head_branch: 'main', path: '.github/workflows/curated-catalog-verification.yml' }] }));
    await expect(dispatchCuratedQueue(mock.supabase, now, fetchMock)).rejects.toThrow('Invalid curated workflow inventory');
    expect(mock.updates).toEqual([]);
  });
});
