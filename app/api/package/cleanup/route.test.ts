import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const createServerClient = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase', () => ({ createServerClient }));

const workflow = vi.hoisted(() => vi.fn());
vi.mock('@/lib/github-actions', () => ({
  isGitHubActionsConfigured: () => true,
  getWorkflowRun: workflow,
  UNSTARTED_WORKFLOW_RUN_STATUSES: ['queued', 'waiting', 'pending', 'requested'],
}));
vi.mock('@/lib/runner-loss-reconciliation', () => ({
  reconcileRunnerLosses: async () => ({ reconciled: 0, deferred: false, autoUpdateCleanupFailures: 0 }),
}));
vi.mock('@/lib/auto-update/cleanup', () => ({ handleAutoUpdateJobCompletion: vi.fn() }));
vi.mock('@/lib/features', () => ({ getFeatureFlags: () => ({ localPackager: false }) }));

import { storeJobBlocksRepeat } from '@/lib/store-deploy-recovery';
import { GET, POST } from './route';

const handlers: Array<[string, (request: NextRequest) => Promise<Response>]> = [
  ['POST', POST],
  ['GET', GET],
];

const request = (method: string, authorization?: string) => new NextRequest('http://localhost/api/package/cleanup', {
  method,
  headers: authorization === undefined ? {} : { Authorization: authorization },
});

/** Supabase stand-in that reports no jobs for either handler. */
function emptyStorage() {
  const result = { data: [], error: null };
  const chain: Record<string, unknown> = {};
  for (const method of ['select', 'in', 'lt', 'eq', 'order', 'limit']) chain[method] = () => chain;
  chain.then = (resolve: (value: unknown) => unknown) => resolve(result);
  createServerClient.mockReturnValue({ from: () => chain });
}

beforeEach(() => {
  createServerClient.mockReset();
  createServerClient.mockImplementation(() => { throw new Error('cleanup must not reach storage'); });
  vi.stubEnv('CLEANUP_SECRET', undefined);
  vi.stubEnv('CALLBACK_SECRET', undefined);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('package cleanup POST stale Store jobs (#2245)', () => {
  type Row = Record<string, unknown>;

  /**
   * Supabase stand-in: the select returns the stale rows. Each update applies its filters to the
   * current rows (by default the stale rows as read) and records the ids it actually wrote.
   */
  function staleStorage(staleJobs: Row[], currentRows: Row[] = staleJobs) {
    const updates: Array<{ patch: Row; ids: unknown[] }> = [];
    createServerClient.mockReturnValue({
      from: () => ({
        select: () => {
          const query = {
            in: () => query, not: () => query, gte: () => query,
            limit: async () => ({ data: [], error: null }),
            lt: async (_key: string, cutoff: string) => ({
              data: staleJobs.filter(row => String(row.updated_at) < cutoff), error: null,
            }),
          };
          return query;
        },
        update: (patch: Row) => {
          const filters: Array<(row: Row) => boolean> = [];
          const chain = {
            is: (column: string, value: null) => { filters.push(row => (row[column] ?? null) === value); return chain; },
            in: (column: string, values: unknown[]) => { filters.push(row => values.includes(row[column])); return chain; },
            lt: (column: string, value: string) => { filters.push(row => String(row[column]) < value); return chain; },
            select: () => chain,
            then: (resolve: (value: unknown) => unknown) => {
              const ids = currentRows.filter(row => filters.every(filter => filter(row))).map(row => row.id);
              if (ids.length) updates.push({ patch, ids });
              return resolve({ data: ids.map(id => ({ id })), error: null });
            },
          };
          return chain;
        },
      }),
    });
    return updates;
  }

  const run = () => {
    vi.stubEnv('CLEANUP_SECRET', 'cleanup-secret');
    return POST(request('POST', 'Bearer cleanup-secret'));
  };
  const staleRow = (fields: Row) => ({ status: 'uploading', winget_id: 'x', updated_at: '2026-12-10T00:00:00Z', created_at: '2026-12-10T00:00:00Z', ...fields });

  it('preserves active workflows and applies the same timeout as the cron', async () => {
    workflow.mockImplementation(async (id: number) => ({ status: id === 10 ? 'queued' : 'in_progress' }));
    const updates = staleStorage([
      staleRow({ id: 'queued', github_run_id: '10' }),
      staleRow({ id: 'running', github_run_id: '11' }),
      staleRow({ id: 'recent', updated_at: new Date(Date.now() - 45 * 60_000).toISOString() }),
    ]);
    expect(await (await run()).json()).toMatchObject({ success: true, cleaned: 0 });
    expect(updates).toEqual([]);
    expect(workflow).toHaveBeenCalledTimes(2);
  });

  it('gives an uncoded Store job the outcome-unknown code so it keeps blocking a repeat', async () => {
    const updates = staleStorage([staleRow({ id: 'store-job', app_source: 'store', error_code: null })]);
    expect((await run()).status).toBe(200);
    expect(updates).toHaveLength(1);
    expect(updates[0].ids).toEqual(['store-job']);
    expect(updates[0].patch).toMatchObject({ status: 'failed', error_code: 'STORE_DEPLOY_OUTCOME_UNKNOWN', error_category: 'intune_api' });
    expect(storeJobBlocksRepeat(updates[0].patch as { status: string; error_code: string; error_category: string })).toBe(true);
  });

  it('keeps a Store result recorded after the stale read instead of writing outcome unknown', async () => {
    const read = staleRow({ id: 'store-job', app_source: 'store', error_code: null });
    const finalized = { ...read, status: 'deployed', updated_at: new Date().toISOString() };
    const updates = staleStorage([read], [finalized]);
    const response = await run();
    expect(response.status).toBe(200);
    expect(updates).toEqual([]);
    // The response reports only the rows the guarded writes actually changed.
    expect(await response.json()).toMatchObject({ cleaned: 0, jobs: [] });
  });

  it('reports only the written jobs when some stale rows finished after the read', async () => {
    const late = staleRow({ id: 'late-job', app_source: 'store', error_code: null });
    const stuck = staleRow({ id: 'stuck-job', app_source: 'win32', error_code: null });
    staleStorage([late, stuck], [{ ...late, status: 'deployed', updated_at: new Date().toISOString() }, stuck]);
    const body = await (await run()).json();
    expect(body.cleaned).toBe(1);
    expect(body.jobs).toEqual([{ id: 'stuck-job', previousStatus: 'uploading', wingetId: 'x' }]);
  });

  it('classifies hosted Win32 timeouts and preserves already coded Store jobs', async () => {
    const updates = staleStorage([
      staleRow({ id: 'win32-job', app_source: 'win32', error_code: null }),
      staleRow({ id: 'coded-store-job', app_source: 'store', error_code: 'STORE_APP_ASSIGN_FAILED' }),
      staleRow({ id: 'store-job', app_source: 'store', error_code: null }),
    ]);
    expect((await run()).status).toBe(200);
    expect(updates.find(row => row.ids.includes('win32-job'))?.patch.error_code).toBe('WORKFLOW_UPLOAD_CALLBACK_TIMEOUT');
    expect(updates.find(row => row.ids.includes('coded-store-job'))?.patch).not.toHaveProperty('error_code');
    expect(updates.find(row => row.ids.includes('store-job'))?.patch.error_code).toBe('STORE_DEPLOY_OUTCOME_UNKNOWN');
  });
});

describe.each(handlers)('package cleanup %s', (method, handler) => {
  it('rejects every request when no secret is configured', async () => {
    for (const authorization of [undefined, 'Bearer undefined', 'Bearer ', 'Bearer anything']) {
      const response = await handler(request(method, authorization));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'Unauthorized' });
    }
    expect(createServerClient).not.toHaveBeenCalled();
  });

  it('rejects every request when the secrets are empty', async () => {
    vi.stubEnv('CLEANUP_SECRET', '');
    vi.stubEnv('CALLBACK_SECRET', '');
    for (const authorization of [undefined, 'Bearer undefined', 'Bearer ']) {
      expect((await handler(request(method, authorization))).status).toBe(401);
    }
    expect(createServerClient).not.toHaveBeenCalled();
  });

  it('rejects a missing header and a wrong value of the same length', async () => {
    vi.stubEnv('CLEANUP_SECRET', 'cleanup-secret');
    for (const authorization of [undefined, 'Bearer cleanup-secreT', 'Bearer undefined']) {
      expect((await handler(request(method, authorization))).status).toBe(401);
    }
    expect(createServerClient).not.toHaveBeenCalled();
  });

  it('accepts the cleanup secret', async () => {
    vi.stubEnv('CLEANUP_SECRET', 'cleanup-secret');
    emptyStorage();
    const response = await handler(request(method, 'Bearer cleanup-secret'));
    expect(response.status).toBe(200);
    expect(createServerClient).toHaveBeenCalledOnce();
  });

  it('falls back to the callback secret', async () => {
    vi.stubEnv('CALLBACK_SECRET', 'callback-secret');
    emptyStorage();
    expect((await handler(request(method, 'Bearer callback-secret'))).status).toBe(200);
    expect((await handler(request(method, 'Bearer cleanup-secret'))).status).toBe(401);
  });
});
