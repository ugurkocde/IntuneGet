import { beforeEach, describe, expect, it, vi } from 'vitest';

import { checkoutCancelled, toolCacheLoss } from '@/lib/__tests__/runner-loss-records.json';

type Filter = [string, ...unknown[]];

const state = vi.hoisted(() => ({
  waitingNotices: vi.fn(),
  localPackager: false,
  changedRows: true,
  callbackOwnerAtWrite: undefined as string | null | undefined,
  cleanup: vi.fn(),
  recentJobs: [] as Array<Record<string, unknown>>,
  missingJobs: [] as Array<Record<string, unknown>>,
  findPackagingWorkflowRun: vi.fn(),
  getWorkflowRunAttemptJobs: vi.fn(),
  getCheckRunAnnotations: vi.fn(),
  staleJobs: [] as Array<Record<string, unknown>>,
  runnerJobs: [] as Array<{ tenant_id: string; callback_run_id: string | null; status: string; updated_at?: string; completed_at?: string }>,
  runnerError: null as 'updated_at' | 'completed_at' | null,
  executingJobs: [] as Array<Record<string, unknown>>,
  queries: [] as Array<{ kind: 'select' | 'update'; filters: Filter[]; data?: Record<string, unknown> }>,
  updateErrorOwner: undefined as string | undefined,
  getWorkflowRun: vi.fn(),
  cancelWorkflowRun: vi.fn(),
}));

vi.mock('@/lib/features', () => ({ getFeatureFlags: () => ({ localPackager: state.localPackager }) }));
vi.mock('@/lib/deployment-waiting-notices', () => ({ sendDeploymentWaitingNotices: state.waitingNotices }));
vi.mock('@/lib/github-actions', () => ({
  WorkflowReadRateLimitError: class extends Error {},
  isGitHubActionsConfigured: () => true,
  getWorkflowRun: state.getWorkflowRun,
  findPackagingWorkflowRun: state.findPackagingWorkflowRun,
  getWorkflowRunAttemptJobs: state.getWorkflowRunAttemptJobs,
  getCheckRunAnnotations: state.getCheckRunAnnotations,
  getGitHubActionsConfig: () => ({ owner: 'ugurkocde', workflowsRepo: 'IntuneGet-Workflows', workflowFile: 'package-intunewin.yml', ref: 'main' }),
  cancelWorkflowRun: state.cancelWorkflowRun,
  UNSTARTED_WORKFLOW_RUN_STATUSES: ['queued', 'waiting', 'pending', 'requested'],
}));
vi.mock('@/lib/db', () => ({ getDatabase: () => ({}) }));
vi.mock('@/lib/auto-update/finish-deployment', () => ({ reconcileDeployments: vi.fn() }));
vi.mock('@/lib/auto-update/direct-packager-policy', () => ({ repairDirectPackagerPolicies: vi.fn(async () => ({ scanned: 0, settled: 0 })) }));
vi.mock('@/lib/auto-update/cleanup', () => ({ handleAutoUpdateJobCompletion: state.cleanup }));
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => {
      const build = (kind: 'select' | 'update', data?: Record<string, unknown>) => {
        const entry = { kind, filters: [] as Filter[], data };
        state.queries.push(entry);
        const query: Record<string, unknown> = {};
        for (const op of ['in', 'lt', 'gte', 'or', 'eq', 'is', 'not', 'order', 'limit', 'range', 'abortSignal']) {
          query[op] = (...args: unknown[]) => { entry.filters.push([op, ...args]); return query; };
        }
        query.select = () => query;
        query.then = (resolve: (value: unknown) => unknown) => {
          if (kind === 'update') {
            if (!state.changedRows) return resolve({ data: [], error: null });
            const ownerFence = entry.filters.find(([op, column]) => ['eq', 'is'].includes(op) && column === 'callback_run_id');
            if (state.updateErrorOwner !== undefined && ownerFence?.[2] === state.updateErrorOwner) {
              return resolve({ data: null, error: { message: 'fixture write failure' } });
            }
            if (state.callbackOwnerAtWrite !== undefined && ownerFence && ownerFence[2] !== state.callbackOwnerAtWrite) {
              return resolve({ data: [], error: null });
            }
            const ids = entry.filters.find(([op, column]) => op === 'in' && column === 'id')?.[2] as string[];
            const single = entry.filters.find(([op, column]) => op === 'eq' && column === 'id')?.[2];
            return resolve({ data: ids ? ids.map((id) => ({ id })) : [{ id: single }], error: null });
          }
          if (entry.filters.some(([op, column]) => op === 'is' && column === 'github_run_id')) return resolve({ data: state.missingJobs, count: state.missingJobs.length, error: null });
          if (entry.filters.some(([op, column]) => op === 'eq' && column === 'github_run_id')) return resolve({ data: state.recentJobs.filter(j => j.github_run_id === entry.filters.find(([op, column]) => op === 'eq' && column === 'github_run_id')?.[2]).map(j => ({ id: j.id })), error: null });
          if (entry.filters.some(([op, column]) => op === 'not' && column === 'github_run_id')) {
            const statuses = entry.filters.find(([op, column]) => op === 'in' && column === 'status')?.[2] as string[];
            return resolve({ data: state.recentJobs.filter(job => statuses.includes(String(job.status))), error: null });
          }
          if (entry.filters.some(([op, column]) => op === 'not' && column === 'callback_run_id')) {
            const statuses = entry.filters.find(([op, column]) => op === 'in' && column === 'status')?.[2] as string[];
            const [, timestamp, cutoff] = entry.filters.find(([op]) => op === 'gte') ?? [];
            if (timestamp !== 'updated_at' && timestamp !== 'completed_at') throw new Error('Expected separate runner lookups');
            if (state.runnerError === timestamp) return resolve({ data: null, error: { message: 'runner lookup failed' } });
            const requiresCallback = entry.filters.some(([op, column, operator, value]) =>
              op === 'not' && column === 'callback_run_id' && operator === 'is' && value === null);
            return resolve({ data: state.runnerJobs.filter(job =>
              (!requiresCallback || job.callback_run_id !== null) && statuses.includes(job.status) &&
              (job[timestamp] ?? '') >= String(cutoff)
            ), error: null });
          }
          const isExecutingLookup = entry.filters.some(([op, column]) => op === 'in' && column === 'tenant_id');
          return resolve({ data: isExecutingLookup ? state.executingJobs : state.staleJobs, error: null });
        };
        return query;
      };
      return {
        select: () => build('select'),
        update: (data: Record<string, unknown>) => build('update', data),
      };
    },
  }),
}));

process.env.CRON_SECRET = 'secret';
process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service';

import { TERMINAL_DEPLOYMENT_STATUSES } from '@/lib/deployment-status-groups';
import { GET } from './route';
import { WorkflowReadRateLimitError } from '@/lib/github-actions';
import { storeJobBlocksRepeat } from '@/lib/store-deploy-recovery';

const call = () => GET(new Request('http://localhost/api/cron/cleanup-stale-jobs', {
  headers: { authorization: 'Bearer secret' },
}));

const runnerLookups = () => state.queries.filter(q =>
  q.kind === 'select' && q.filters.some(([op, column]) => op === 'not' && column === 'callback_run_id'));

beforeEach(() => {
  state.waitingNotices.mockReset().mockResolvedValue({ inserted: 0, errors: [], truncated: false });
  state.missingJobs = [];
  state.findPackagingWorkflowRun.mockReset().mockResolvedValue(null);
  state.runnerJobs = [];
  state.runnerError = null;
});

describe('cleanup stale jobs cron', () => {
  beforeEach(() => {
    state.queries = [];
    state.localPackager = false;
    state.changedRows = true;
    state.updateErrorOwner = undefined;
    state.callbackOwnerAtWrite = undefined;
    state.cleanup.mockReset();
    state.recentJobs = [];
    state.getWorkflowRunAttemptJobs.mockReset();
    state.getCheckRunAnnotations.mockReset();
    state.executingJobs = [];
    state.getWorkflowRun.mockReset();
    state.cancelWorkflowRun.mockReset();
    state.cancelWorkflowRun.mockResolvedValue({ success: false, status: 'not_cancellable', message: '' });
    // Issue #1403: the stuck job was already marked packaging while GitHub
    // kept its run queued and refused to cancel it.
    state.staleJobs = [{
      id: 'stuck',
      status: 'packaging',
      tenant_id: 'tenant-a',
      github_run_id: '37642391824',
      updated_at: new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString(),
      is_auto_update: false,
    }];
    state.getWorkflowRun.mockResolvedValue({ status: 'queued' });
  });

  it.each([false, true])('runs notices after cleanup when the stale collection is empty: %s', async empty => {
    state.localPackager = true;
    state.staleJobs = empty ? [] : [{ id: 'fixture-stale', status: 'packaging', tenant_id: null,
      updated_at: '2026-01-01T00:00:00Z', created_at: '2026-01-01T00:00:00Z', github_run_id: null }];
    state.waitingNotices.mockResolvedValue({ inserted: 2, errors: [], truncated: false });
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ cleaned: empty ? 0 : 1, deploymentWaiting: { inserted: 2 } });
    expect(state.waitingNotices).toHaveBeenCalledOnce();
    if (empty) expect(state.queries.flatMap(q => q.filters)).not.toContainEqual(['not', 'callback_run_id', 'is', null]);
  });

  it.each([false, true])('preserves cleanup success when notices throw and stale collection is empty: %s', async empty => {
    state.localPackager = true;
    state.staleJobs = empty ? [] : [{ id: 'fixture-stale', status: 'packaging', tenant_id: null,
      updated_at: '2026-01-01T00:00:00Z', created_at: '2026-01-01T00:00:00Z', github_run_id: null }];
    state.waitingNotices.mockRejectedValue(new Error('synthetic notification exception'));
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ cleaned: empty ? 0 : 1, deploymentWaiting: { error: expect.any(String) } });
  });

  it('logs only the database code during stale job cleanup', async () => {
    state.localPackager = true;
    Object.assign(state.staleJobs[0], { github_run_id: null, is_auto_update: true });
    state.cleanup.mockRejectedValue({ code: '42501', message: 'private@example.test', details: 'private tenant', hint: 'private hint' });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await call();
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ autoUpdateCleanupFailures: 1 });
      expect(log.mock.calls).toEqual([[expect.stringContaining('Auto-update cleanup failed for job'), 'database error (code: 42501)']]);
    } finally {
      log.mockRestore();
    }
  });

  it.each(['rejected', 'reported'])('returns a failed response when auto-update tracking cleanup is %s', async failure => {
    state.localPackager = true;
    state.staleJobs = [{ id: 'fixture-stale', status: 'packaging', tenant_id: null,
      updated_at: '2026-01-01T00:00:00Z', github_run_id: null, is_auto_update: true }];
    if (failure === 'rejected') state.cleanup.mockRejectedValue(new Error('synthetic tracking failure'));
    else state.cleanup.mockResolvedValue(false);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const response = await call();
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({
        success: false,
        cleaned: 1,
        autoUpdateCleanupFailures: 1,
        deploymentWaiting: { inserted: 0 },
      });
    } finally {
      log.mockRestore();
    }
  });

  it('recovers an eligible job ahead of a null-start Store upload using the real query builder', async () => {
    const { createClient } = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js');
    const { reconcileRunnerLosses } = await import('@/lib/runner-loss-reconciliation');
    const started = new Date(Date.now() - 15 * 60_000).toISOString();
    const eligible = { id: '4a4f09e2-cc56-4ad2-a264-38b8f91e79c7', status: 'packaging', github_run_id: null,
      packaging_started_at: started, updated_at: started, infrastructure_retry_count: 0, infrastructure_retry_run_id: null };
    const store = { ...eligible, id: '11111111-1111-4111-8111-111111111111', status: 'uploading', packaging_started_at: null };
    const writes: Array<{ filters: URLSearchParams; patch: unknown }> = [];
    const requests: URL[] = [];
    const fixtureFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      requests.push(url);
      if (init?.method === 'PATCH') {
        writes.push({ filters: url.searchParams, patch: JSON.parse(String(init.body)) });
        return Response.json([{ id: eligible.id }]);
      }
      const runFilter = url.searchParams.get('github_run_id');
      if (runFilter === 'not.is.null' || runFilter === 'eq.42') return Response.json([]);
      // PostgreSQL descending order puts the null first. Apply the server
      // filter before LIMIT, so an eligible row behind it remains reachable.
      const rows = [store, eligible].filter(row => url.searchParams.get('packaging_started_at') !== 'not.is.null' || row.packaging_started_at !== null);
      if (init?.method === 'HEAD') return new Response(null, { headers: { 'content-range': `0-0/${rows.length}` } });
      return Response.json(rows.slice(0, Number(url.searchParams.get('limit'))));
    };
    const client = createClient('https://example.supabase.co', 'fixture-only', {
      global: { fetch: fixtureFetch }, auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    state.findPackagingWorkflowRun.mockResolvedValue({ id: 42 });
    expect(await reconcileRunnerLosses(client)).toMatchObject({ reconciled: 1, deferred: false });
    expect(state.findPackagingWorkflowRun).toHaveBeenCalledWith(eligible.id, started, expect.any(Object), expect.any(Number));
    expect(writes).toHaveLength(1);
    expect(writes[0].filters.get('id')).toBe('eq.' + eligible.id);
    expect(writes[0].patch).toEqual({ github_run_id: '42', github_run_url: 'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/42' });
    expect(requests.find(url => url.searchParams.get('github_run_id') === 'is.null')?.searchParams.get('packaging_started_at')).toBe('not.is.null');
  });

  it('advances past unmatched jobs across five minute passes without resetting their stale clock', async () => {
    const { createClient } = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js');
    const { reconcileRunnerLosses } = await import('@/lib/runner-loss-reconciliation');
    const tick = 300_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(tick * 1_000_002);
    const jobs = Array.from({ length: 7 }, (_, index) => ({
      id: `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`, status: 'packaging', github_run_id: null,
      packaging_started_at: new Date(Date.now() - (15 + index) * 60_000).toISOString(),
      updated_at: new Date(Date.now() - (15 + index) * 60_000).toISOString(),
      infrastructure_retry_count: 0, infrastructure_retry_run_id: null,
    }));
    const original = structuredClone(jobs);
    const writes: unknown[] = [];
    const requests: URL[] = [];
    const client = createClient('https://example.supabase.co', 'fixture-only', {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        requests.push(url);
        if (init?.method === 'PATCH') { writes.push(JSON.parse(String(init.body))); return Response.json([{ id: jobs[6].id }]); }
        if (url.searchParams.get('github_run_id') !== 'is.null') return Response.json([]);
        if (init?.method === 'HEAD') return new Response(null, { headers: { 'content-range': `0-0/${jobs.length}` } });
        const offset = Number(url.searchParams.get('offset') ?? 0);
        return Response.json(jobs.slice(offset, offset + Number(url.searchParams.get('limit'))));
      } },
    });
    state.findPackagingWorkflowRun.mockImplementation(async (id: string) => id === jobs[6].id ? { id: 42 } : null);
    try {
      for (let pass = 0; pass < jobs.length; pass++) {
        now.mockReturnValue(tick * (1_000_002 + pass));
        const before = state.findPackagingWorkflowRun.mock.calls.length;
        await reconcileRunnerLosses(client);
        expect(state.findPackagingWorkflowRun.mock.calls.length - before).toBe(1);
      }
      expect(new Set(state.findPackagingWorkflowRun.mock.calls.map(([id]) => id))).toEqual(new Set(jobs.map(job => job.id)));
      expect(writes).toEqual([{ github_run_id: '42', github_run_url: 'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/42' }]);
      expect(jobs).toEqual(original);
      expect(requests.filter(url => url.searchParams.has('order')).every(url => url.searchParams.get('order') === 'packaging_started_at.desc,id.asc' || url.searchParams.get('order') === 'updated_at.asc,id.asc')).toBe(true);
    } finally { now.mockRestore(); }
  });

  it.each(['count error', 'unknown count', 'empty selection', 'deadline'])('leaves missing identities untouched on %s', async reason => {
    const { createClient } = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js');
    const { reconcileRunnerLosses } = await import('@/lib/runner-loss-reconciliation');
    const started = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(started);
    const writes: unknown[] = [];
    const client = createClient('https://example.supabase.co', 'fixture-only', {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (init?.method === 'PATCH') writes.push(init.body);
        if (init?.method === 'HEAD') {
          if (reason === 'deadline') now.mockReturnValue(started + 20_001);
          return new Response(null, { status: reason === 'count error' ? 500 : 200,
            headers: reason === 'unknown count' ? {} : { 'content-range': '0-0/2' } });
        }
        if (url.searchParams.get('github_run_id') === 'is.null') expect(reason).toBe('empty selection');
        return Response.json([]);
      } },
    });
    try {
      expect(await reconcileRunnerLosses(client)).toMatchObject({ reconciled: 0 });
      expect(state.findPackagingWorkflowRun).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
    } finally { now.mockRestore(); }
  });

  it('binds one exact recovered identity without changing status or redispatching', async () => {
    state.staleJobs = [];
    const started = new Date(Date.now() - 15 * 60_000).toISOString();
    state.missingJobs = [{ id: '4a4f09e2-cc56-4ad2-a264-38b8f91e79c7', status: 'packaging',
      github_run_id: null, packaging_started_at: started, updated_at: started,
      infrastructure_retry_count: 0, infrastructure_retry_run_id: null }];
    state.findPackagingWorkflowRun.mockResolvedValue({ id: 42 });
    expect(await (await call()).json()).toMatchObject({ reconciled: 1 });
    const update = state.queries.find(q => q.kind === 'update');
    expect(update?.data).toEqual({ github_run_id: '42', github_run_url: 'https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/42' });
    expect(update?.filters).toEqual(expect.arrayContaining([
      ['is', 'github_run_id', null], ['eq', 'status', 'packaging'], ['eq', 'updated_at', started],
      ['eq', 'packaging_started_at', started], ['eq', 'infrastructure_retry_count', 0], ['is', 'infrastructure_retry_run_id', null],
    ]));
    expect(state.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(state.cleanup).not.toHaveBeenCalled();
  });

  it.each(['retired', 'shared', 'lost revision', 'not found', 'quota'])('does not bind an unsafe missing identity: %s', async reason => {
    state.staleJobs = [];
    const started = new Date(Date.now() - 15 * 60_000).toISOString();
    state.missingJobs = [{ id: '4a4f09e2-cc56-4ad2-a264-38b8f91e79c7', status: 'packaging', github_run_id: null,
      packaging_started_at: started, updated_at: started, infrastructure_retry_count: 1,
      infrastructure_retry_run_id: reason === 'retired' ? '42' : '41' }];
    state.findPackagingWorkflowRun.mockResolvedValue(reason === 'not found' ? null : { id: 42 });
    if (reason === 'shared') state.recentJobs = [{ id: 'another-job', github_run_id: '42' }];
    if (reason === 'lost revision') state.changedRows = false;
    if (reason === 'quota') state.findPackagingWorkflowRun.mockRejectedValue(new WorkflowReadRateLimitError('60', null));
    expect(await (await call()).json()).toMatchObject({ reconciled: 0, deferred: reason === 'quota' });
    expect(state.queries.filter(q => q.kind === 'update')).toHaveLength(reason === 'lost revision' ? 1 : 0);
    expect(state.cleanup).not.toHaveBeenCalled();
  });

  it('reports an exact terminal run before the 75 minute stale window', async () => {
    const started = new Date(Date.now() - 15 * 60_000).toISOString();
    state.staleJobs = [];
    state.recentJobs = [{ id: '4a4f09e2-cc56-4ad2-a264-38b8f91e79c7', status: 'packaging',
      github_run_id: '42', updated_at: started, packaging_started_at: started,
      infrastructure_retry_count: 0, intune_app_id: null, cancelled_at: null, archived_at: null }];
    state.getWorkflowRun.mockResolvedValue({ id: 42, status: 'completed', conclusion: 'cancelled',
      repository: { full_name: 'ugurkocde/IntuneGet-Workflows' }, path: '.github/workflows/package-intunewin.yml',
      event: 'repository_dispatch', run_attempt: 1, display_title: 'Package 4a4f09e2-cc56-4ad2-a264-38b8f91e79c7',
      head_branch: 'main', created_at: started, updated_at: started });
    state.getWorkflowRunAttemptJobs.mockResolvedValue({ total_count: 1, jobs: [{ id: 101, run_id: 42,
      run_attempt: 1, status: 'completed', conclusion: 'cancelled', steps: [] }] });
    const body = await (await call()).json();
    expect(body.reconciled).toBe(1);
    expect(state.queries.find(q => q.kind === 'update')?.data).toMatchObject({ status: 'failed', error_code: 'WORKFLOW_ENDED_WITHOUT_RESULT' });
    expect(state.cancelWorkflowRun).not.toHaveBeenCalled();
  });

  it('fails a stuck job whose own packaging status is the only activity for its tenant', async () => {
    const response = await call();

    expect(await response.json()).toMatchObject({ cleaned: 1 });
    const lookup = state.queries.find((query) =>
      query.filters.some(([op, column]) => op === 'in' && column === 'tenant_id'));
    expect(lookup?.filters).toContainEqual(['gte', 'updated_at', expect.any(String)]);
    expect(state.cancelWorkflowRun).toHaveBeenCalledWith('37642391824');
    const update = state.queries.find((query) => query.kind === 'update');
    expect(update?.data).toMatchObject({ status: 'failed' });
    expect(update?.filters).toContainEqual(['lt', 'updated_at', expect.any(String)]);
    expect(update?.filters).toContainEqual(['is', 'callback_run_id', null]);
  });

  describe('Store jobs (#2245)', () => {
    const storeRow = (fields: Record<string, unknown>) => ({
      id: 'store-stale', status: 'uploading', tenant_id: null, app_source: 'store', error_code: null,
      updated_at: '2026-01-01T00:00:00Z', created_at: '2026-01-01T00:00:00Z', github_run_id: null, ...fields,
    });
    const updates = () => state.queries.filter(query => query.kind === 'update');

    it('fails a stale Store job with a blocking outcome-unknown code and leaves Win32 jobs plain', async () => {
      state.localPackager = true;
      state.staleJobs = [storeRow({}), storeRow({ id: 'win32-stale', app_source: 'win32', status: 'packaging' })];
      expect(await (await call()).json()).toMatchObject({ cleaned: 2 });
      const store = updates().find(query => query.filters.some(([op, column, ids]) => op === 'in' && column === 'id' && (ids as string[]).includes('store-stale')))!;
      expect(store.data).toMatchObject({ status: 'failed', error_code: 'STORE_DEPLOY_OUTCOME_UNKNOWN', error_category: 'intune_api' });
      expect(storeJobBlocksRepeat({ status: 'failed', ...store.data })).toBe(true);
      const win32 = updates().find(query => query.filters.some(([op, column, ids]) => op === 'in' && column === 'id' && (ids as string[]).includes('win32-stale')))!;
      expect(win32.data).not.toHaveProperty('error_code');
      expect(win32.filters.find(([op, column]) => op === 'in' && column === 'id')?.[2]).toEqual(['win32-stale']);
    });

    it('does not overwrite a Store job that already recorded a terminal code', async () => {
      state.localPackager = true;
      state.staleJobs = [storeRow({ error_code: 'STORE_APP_ASSIGN_FAILED' })];
      expect(await (await call()).json()).toMatchObject({ cleaned: 1 });
      expect(updates()[0].data).not.toHaveProperty('error_code');
    });

    it('writes the code on the owner fenced path as well', async () => {
      state.localPackager = true;
      state.staleJobs = [storeRow({ callback_run_id: '43' })];
      state.getWorkflowRun.mockResolvedValue({ status: 'completed' });
      expect(await (await call()).json()).toMatchObject({ cleaned: 1 });
      expect(updates()[0].filters).toContainEqual(['eq', 'callback_run_id', '43']);
      expect(updates()[0].data).toMatchObject({ error_code: 'STORE_DEPLOY_OUTCOME_UNKNOWN' });
    });
  });

  it('does not fail a stale row based on a different captured run while its callback owner is active', async () => {
    state.staleJobs[0].callback_run_id = '43';
    state.staleJobs[0].is_auto_update = true;
    state.getWorkflowRun.mockImplementation(async (id: number) => ({ status: id === 43 ? 'in_progress' : 'completed' }));
    expect(await (await call()).json()).toMatchObject({ cleaned: 0 });
    expect(state.getWorkflowRun).not.toHaveBeenCalledWith(37642391824);
    expect(state.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(state.cleanup).not.toHaveBeenCalled();
    expect(state.queries.some(query => query.kind === 'update')).toBe(false);
  });

  it.each([
    ['packaging', null, null, 0, 'WORKFLOW_START_UNCONFIRMED', 'unknown', 'could not confirm'],
    ['packaging', '43', null, 0, 'WORKFLOW_INITIAL_CALLBACK_TIMEOUT', 'unknown', 'first progress update'],
    ['packaging', '43', null, 25, 'WORKFLOW_PACKAGING_CALLBACK_TIMEOUT', 'package', 'during packaging'],
    ['packaging', '43', '43', 25, 'WORKFLOW_PACKAGING_CALLBACK_TIMEOUT', 'package', 'during packaging'],
    ['uploading', null, null, 85, 'WORKFLOW_UPLOAD_CALLBACK_TIMEOUT', 'upload', 'during the Intune upload'],
  ])('records the stale stage for %s with run %s, owner %s and progress %s', async (status, run, owner, progress, code, stage, message) => {
    Object.assign(state.staleJobs[0], { status, github_run_id: run, callback_run_id: owner, progress_percent: progress, is_auto_update: true });
    state.getWorkflowRun.mockResolvedValue({ status: 'completed' });
    expect(await (await call()).json()).toMatchObject({ cleaned: 1 });
    const update = state.queries.find(query => query.kind === 'update')!;
    expect(update.data).toMatchObject({
      status: 'failed',
      error_code: code,
      error_stage: stage,
      error_message: expect.stringContaining(message),
      status_message: expect.stringContaining(message),
    });
    expect(state.cleanup).toHaveBeenCalledWith('stuck', 'failed', update.data?.error_message);
  });

  it.each([null, '42'])('does not fail a stale row when its observed callback owner %s changes without a clock change', async owner => {
    state.staleJobs[0].callback_run_id = owner;
    state.staleJobs[0].is_auto_update = true;
    state.callbackOwnerAtWrite = '43';
    state.getWorkflowRun.mockResolvedValue({ status: 'completed' });
    expect(await (await call()).json()).toMatchObject({ cleaned: 0 });
    expect(state.cleanup).not.toHaveBeenCalled();
  });

  it('fails a completed callback owner only with that owner and revision still current', async () => {
    state.staleJobs[0].callback_run_id = '43';
    state.staleJobs[0].is_auto_update = true;
    state.getWorkflowRun.mockResolvedValue({ status: 'completed' });
    expect(await (await call()).json()).toMatchObject({ cleaned: 1 });
    const update = state.queries.find(query => query.kind === 'update')!;
    expect(update.filters).toContainEqual(['eq', 'callback_run_id', '43']);
    expect(update.filters).toContainEqual(['eq', 'updated_at', state.staleJobs[0].updated_at]);
    expect(state.getWorkflowRun).toHaveBeenCalledWith(43);
    expect(state.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(state.cleanup).toHaveBeenCalledTimes(1);
  });

  it('cleans up successfully failed rows even if another owner update returns an error', async () => {
    state.staleJobs[0].is_auto_update = true;
    state.staleJobs.push({ ...state.staleJobs[0], id: 'owned', callback_run_id: '43' });
    state.updateErrorOwner = '43';
    state.getWorkflowRun.mockResolvedValue({ status: 'completed' });
    expect((await call()).status).toBe(500);
    expect(state.cleanup).toHaveBeenCalledTimes(1);
    expect(state.cleanup).toHaveBeenCalledWith('stuck', 'failed', expect.any(String));
  });

  it('keeps a queued run while another tenant is using a shared runner', async () => {
    state.runnerJobs = [{ tenant_id: 'tenant-b', callback_run_id: '43', status: 'packaging', updated_at: new Date().toISOString() }];
    expect(await (await call()).json()).toMatchObject({ cleaned: 0 });
    const lookup = state.queries.find(q => q.filters.some(([op, column]) => op === 'not' && column === 'callback_run_id'));
    const tenantLookup = state.queries.find(q => q.filters.some(([op, column]) => op === 'in' && column === 'tenant_id'));
    const cutoff = tenantLookup?.filters.find(([op, column]) => op === 'gte' && column === 'updated_at')?.[2];
    expect(lookup?.filters).toEqual(expect.arrayContaining([
      ['in', 'status', ['packaging', 'uploading']], ['gte', 'updated_at', cutoff], ['limit', 1],
    ]));
    expect(state.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(state.queries.some(q => q.kind === 'update')).toBe(false);
  });

  it('skips the finished lookup and avoids OR when a shared runner is active', async () => {
    state.runnerJobs = [{ tenant_id: 'tenant-b', callback_run_id: '43', status: 'uploading', updated_at: new Date().toISOString() }];
    const response = await call();
    expect(runnerLookups()).toHaveLength(1);
    expect(runnerLookups()[0].filters.map(([op]) => op)).not.toContain('or');
    expect(runnerLookups()[0].filters).toContainEqual(['gte', 'updated_at', expect.any(String)]);
    expect(await response.json()).toMatchObject({ cleaned: 0 });
  });

  it.each([
    ['deployed', 14, '43', 0],
    ['deployed', 16, '43', 1],
    ['deployed', 15, '43', 0],
    ['failed', 1, '43', 0],
    ['duplicate_skipped', 16, '43', 1],
    ['failed', 1, null, 1],
  ] as const)('checks shared activity for %s %i minutes ago with callback %s', async (status, age, owner, cleaned) => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      state.runnerJobs = [{ tenant_id: 'tenant-b', callback_run_id: owner, status,
        completed_at: new Date(Date.now() - age * 60_000).toISOString() }];
      expect(await (await call()).json()).toMatchObject({ cleaned });
      expect(state.cancelWorkflowRun).toHaveBeenCalledTimes(cleaned);
      const lookups = runnerLookups();
      expect(lookups).toHaveLength(2);
      expect(lookups[0].filters).toContainEqual(['gte', 'updated_at', expect.any(String)]);
      expect(lookups[1].filters).toEqual(expect.arrayContaining([
        ['not', 'callback_run_id', 'is', null], ['in', 'status', TERMINAL_DEPLOYMENT_STATUSES],
        ['gte', 'completed_at', new Date(Date.now() - 15 * 60_000).toISOString()], ['limit', 1],
      ]));
    } finally { now.mockRestore(); }
  });

  it('does not count a dispatch for another tenant without a callback as runner activity', async () => {
    state.runnerJobs = [{ tenant_id: 'tenant-b', callback_run_id: null, status: 'packaging', updated_at: new Date().toISOString() }];
    expect(await (await call()).json()).toMatchObject({ cleaned: 1 });
    expect(state.cancelWorkflowRun).toHaveBeenCalledWith('37642391824');
    expect(state.queries.find(q => q.kind === 'update')?.data).toMatchObject({ status: 'failed' });
  });

  it.each(['updated_at', 'completed_at'] as const)('stops before cancellation or updates when the %s runner lookup fails', async timestamp => {
    state.runnerError = timestamp;
    const response = await call();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: 'Failed to fetch shared runner activity', details: 'runner lookup failed' });
    expect(runnerLookups()).toHaveLength(timestamp === 'updated_at' ? 1 : 2);
    expect(state.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(state.queries.some(q => q.kind === 'update')).toBe(false);
  });

  it('keeps a queued run waiting behind a tenant job that is making progress', async () => {
    state.executingJobs = [{ tenant_id: 'tenant-a' }];

    expect(await (await call()).json()).toMatchObject({ cleaned: 0 });
    expect(state.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(state.queries.some((query) => query.kind === 'update')).toBe(false);
  });
});


describe('once-only runner recovery integration', () => {
  beforeEach(() => {
    const started = new Date(Date.now() - 15 * 60_000).toISOString();
    state.queries = [];
    state.localPackager = false;
    state.changedRows = true;
    state.callbackOwnerAtWrite = undefined;
    state.cleanup.mockReset();
    state.updateErrorOwner = undefined;
    state.cancelWorkflowRun.mockReset();
    state.staleJobs = [];
    state.executingJobs = [];
    state.recentJobs = [{ id: '4a4f09e2-cc56-4ad2-a264-38b8f91e79c7', status: 'packaging', github_run_id: '42',
      updated_at: started, packaging_started_at: started, infrastructure_retry_count: 0, callback_run_id: null,
      qa_candidate_id: 'candidate', execution_profile_sha256: 'a'.repeat(64), package_config: {},
      intune_app_id: null, cancelled_at: null, archived_at: null, is_auto_update: true }];
    state.getWorkflowRun.mockReset().mockResolvedValue({ id: 42, status: 'completed', conclusion: 'failure',
      repository: { full_name: 'ugurkocde/IntuneGet-Workflows' }, path: '.github/workflows/package-intunewin.yml',
      event: 'repository_dispatch', run_attempt: 1, display_title: 'Package 4a4f09e2-cc56-4ad2-a264-38b8f91e79c7',
      head_branch: 'main', created_at: started, updated_at: started });
    state.getWorkflowRunAttemptJobs.mockReset().mockResolvedValue({ total_count: 1, jobs: [{ id: 101, run_id: 42,
      run_attempt: 1, status: 'completed', conclusion: 'failure', steps: [],
      check_run_url: 'https://api.github.com/repos/ugurkocde/IntuneGet-Workflows/check-runs/101' }] });
    state.getCheckRunAnnotations.mockReset().mockResolvedValue([{ message: 'The self-hosted runner lost communication with the server.' }]);
  });
  async function cacheLoss() {
    Object.assign(state.recentJobs[0], { callback_run_id: '42', progress_percent: 5, package_config: { forceCreate: true } });
    const attempt = await state.getWorkflowRunAttemptJobs();
    attempt.jobs[0].steps = toolCacheLoss.jobs[0].steps;
    state.getCheckRunAnnotations.mockResolvedValue(toolCacheLoss.annotations);
    return attempt;
  }
  it.each([0, 1])('handles a clean checkout shutdown after %i retries', async count => {
    Object.assign(state.recentJobs[0], { progress_percent: 0, infrastructure_retry_count: count });
    (await state.getWorkflowRunAttemptJobs()).jobs[0].steps = checkoutCancelled.jobs[0].steps;
    state.getCheckRunAnnotations.mockResolvedValue(checkoutCancelled.annotations);
    expect(await (await call()).json()).toMatchObject({ reconciled: 1 });
    expect(state.queries.find(q => q.kind === 'update')?.data).toMatchObject(count === 0 ? {
      status: 'awaiting_qa', infrastructure_retry_count: 1, infrastructure_retry_run_id: '42',
      github_run_id: null, callback_run_id: null, progress_percent: 0,
      status_message: 'The build machine was lost before the app reached Intune. Retrying once automatically.',
    } : {
      status: 'failed', error_code: 'WORKFLOW_RUNNER_LOST',
      error_message: 'The build machine was lost again before the app reached Intune. Nothing was changed in Intune. Deploy again to retry.',
    });
    expect(state.cleanup).toHaveBeenCalledTimes(count);
  });
  it.each(['success', 'published then failed', 'duplicate', 'deleted', 'interrupted', 'cancelled upload', 'missing steps'] as const)(
    'protects %s until the receipt deadline, then reports uncertainty once', async scenario => {
      const row = state.recentJobs[0];
      const run = await state.getWorkflowRun();
      run.conclusion = scenario === 'success' ? 'success' : 'failure';
      const duplicate = scenario === 'duplicate';
      (await state.getWorkflowRunAttemptJobs()).jobs[0].steps = scenario === 'missing steps' ? [] : [duplicate
        ? { name: 'Check for duplicate app', conclusion: 'failure' }
        : scenario === 'interrupted' ? { name: 'Upload to Intune', status: 'in_progress', conclusion: null }
        : { name: 'Upload to Intune', conclusion: scenario === 'cancelled upload' ? 'cancelled' : 'success' }];
      if (scenario === 'deleted') state.getWorkflowRun.mockRejectedValue(new Error('404'));
      state.getCheckRunAnnotations.mockResolvedValue([{ message: 'invalid receipt' }]);
      Object.assign(row, { callback_run_id: '42', status: duplicate || scenario === 'interrupted' ? 'packaging' : 'uploading' });
      state.staleJobs = [row];
      for (const hours of [23, 25]) {
        row.updated_at = row.packaging_started_at = run.created_at = new Date(Date.now() - hours * 3600_000).toISOString();
        expect(await (await call()).json()).toMatchObject({ reconciled: 0, cleaned: hours === 23 ? 0 : 1 });
      }
      const updates = state.queries.filter(q => q.kind === 'update');
      expect(updates).toHaveLength(1);
      expect(updates[0].data).toMatchObject({ status: 'failed', error_code: 'WORKFLOW_RESULT_UNKNOWN',
        error_message: expect.stringMatching(/may already exist.*Check Intune before redeploying/) });
      expect(updates[0].filters).toContainEqual(['eq', 'updated_at', row.updated_at]);
      expect(updates[0].filters).toContainEqual(['eq', 'callback_run_id', '42']);
      expect(state.cleanup).toHaveBeenCalledOnce();
      expect(state.cancelWorkflowRun).not.toHaveBeenCalled();
    });

  it.each(['wrong owner', 'wrong run', 'unowned', 'lost runner', 'bad signature', 'shared run', 'before creation', 'after callback'])(
    'never retries or guesses a result without dispatch timing (%s)', async scenario => {
      const row = state.recentJobs[0];
      const run = await state.getWorkflowRun();
      Object.assign(row, { packaging_started_at: null, callback_run_id: '42', created_at: row.updated_at });
      if (scenario === 'wrong owner') row.callback_run_id = '44';
      if (scenario === 'unowned') row.callback_run_id = null;
      if (scenario === 'wrong run') run.id = 44;
      if (scenario === 'before creation') run.created_at = new Date(Date.parse(run.created_at) - 120_000).toISOString();
      if (scenario === 'after callback') run.created_at = new Date(Date.parse(run.created_at) + 120_000).toISOString();
      if (scenario === 'shared run') state.recentJobs.push({ ...row, id: 'sibling' });
      if (scenario !== 'lost runner') {
        (await state.getWorkflowRunAttemptJobs()).jobs[0].steps = [{ name: 'Set up job' }];
        state.getCheckRunAnnotations.mockResolvedValue([{ message: 'intuneget-result-v1:YWJj:YmFk' }]);
      }
      expect(await (await call()).json()).toMatchObject({ reconciled: 0 });
      expect(state.getCheckRunAnnotations).toHaveBeenCalledTimes(['lost runner', 'bad signature', 'shared run'].includes(scenario) ? 1 : 0);
      expect(state.queries.filter(q => q.kind === 'update')).toHaveLength(0);
      expect(state.cleanup).not.toHaveBeenCalled();
    });

  it.each([80, 150])('checks an unowned loss outside the first batch at %i minutes', async age => {
    const lost = state.recentJobs[0];
    const failure = await state.getWorkflowRun();
    state.getWorkflowRun.mockClear().mockImplementation(async id => id === 42 ? failure : { status: 'queued' });
    state.recentJobs = [...Array.from({ length: 5 }, (_, i) => ({
      ...lost, id: 'waiting-' + i, github_run_id: String(100 + i),
    })), lost];
    state.staleJobs = state.recentJobs;
    // Start at index zero, then rotate onto the sixth job.
    const start = Math.floor(Date.now() / 1_800_000) * 1_800_000;
    const started = new Date(start - age * 60_000).toISOString();
    for (const job of state.recentJobs) job.updated_at = started;
    lost.packaging_started_at = failure.created_at = failure.updated_at = started;
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const first = await (await call()).json();
      expect(state.getWorkflowRunAttemptJobs).not.toHaveBeenCalled();
      if (age === 150) {
        expect(first).toMatchObject({ cleaned: 1, jobs: [{ id: lost.id }] });
        expect(state.queries.find(q => q.kind === 'update')?.data?.error_code).toBe('WORKFLOW_INITIAL_CALLBACK_TIMEOUT');
        return;
      }
      expect(first).toMatchObject({ cleaned: 0, reconciled: 0 });
      expect(state.queries.some(q => q.kind === 'update')).toBe(false);
      now.mockReturnValue(start + 300_000);
      // The retry updates the row before the next stale query.
      state.staleJobs = state.recentJobs.slice(0, 5);
      expect(await (await call()).json()).toMatchObject({ cleaned: 0, reconciled: 1 });
      expect(state.queries.filter(q => q.kind === 'update').map(q => q.data))
        .toEqual([expect.objectContaining({ infrastructure_retry_run_id: '42' })]);
    } finally { now.mockRestore(); }
  });

  it.each([true, false])('keeps the existing timeout when inspection occurred or was unavailable (inspected %s)', async inspected => {
    state.staleJobs = state.recentJobs;
    state.staleJobs[0].updated_at = new Date(Date.now() - 80 * 60_000).toISOString();
    if (!inspected) state.recentJobs = [];
    state.getWorkflowRun.mockResolvedValue({ status: 'completed', conclusion: 'failure' });
    expect(await (await call()).json()).toMatchObject({ cleaned: 1, reconciled: 0 });
  });

  it('does not expire an owner outside the rotating receipt batch', async () => {
    const updated_at = new Date(Date.now() - 25 * 3600_000).toISOString();
    state.recentJobs = Array.from({ length: 6 }, (_, index) => ({
      ...state.recentJobs[0], id: 'job-' + index, updated_at, status: 'uploading',
      github_run_id: String(42 + index), callback_run_id: String(42 + index),
    }));
    state.staleJobs = state.recentJobs;
    state.getWorkflowRun.mockResolvedValue({ status: 'completed', conclusion: 'success' });
    expect(await (await call()).json()).toMatchObject({ cleaned: 5, reconciled: 0 });
    const inspected = state.getWorkflowRun.mock.calls.slice(0, 5).map(([id]) => String(id));
    const owners = state.queries.filter(q => q.kind === 'update')
      .map(q => q.filters.find(([, column]) => column === 'callback_run_id')?.[2]);
    expect(new Set(owners)).toEqual(new Set(inspected));
  });

  it('retires the lost cache run without cleaning up the automatic update', async () => {
    await cacheLoss();
    expect(await (await call()).json()).toMatchObject({ reconciled: 1 });
    expect(state.queries.find(q => q.kind === 'update')?.data).toMatchObject({
      status: 'awaiting_qa', infrastructure_retry_count: 1, infrastructure_retry_run_id: '42',
      callback_run_id: null, github_run_id: null, progress_percent: 0,
      status_message: 'The build machine was lost before the app reached Intune. Retrying once automatically.',
    });
    expect(state.cleanup).not.toHaveBeenCalled();
  });
  it.each([true, false])('skips unavailable annotations with steps=%s', async withSteps => {
    if (withSteps) await cacheLoss();
    state.getCheckRunAnnotations.mockRejectedValue(new Error('unavailable'));
    await call();
    expect(state.queries.some(q => q.kind === 'update')).toBe(false);
    expect(state.cleanup).not.toHaveBeenCalled();
  });
  it('skips an invalid check address', async () => {
    (await cacheLoss()).jobs[0].check_run_url = 'https://example.test/check-runs/1';
    await call();
    expect(state.getCheckRunAnnotations).not.toHaveBeenCalled();
    expect(state.queries.some(q => q.kind === 'update')).toBe(false);
  });
  it('explains why an ineligible job stopped before Intune', async () => {
    await cacheLoss();
    state.recentJobs[0].qa_candidate_id = null;
    await call();
    expect(state.queries.find(q => q.kind === 'update')?.data).toMatchObject({
      status: 'failed', error_code: 'WORKFLOW_RUNNER_LOST',
      error_message: 'The build machine was lost before the app reached Intune. Nothing was changed in Intune. No automatic retry was made.',
    });
  });
  it('ends a second cache loss and cleans up once', async () => {
    await cacheLoss();
    state.recentJobs[0].infrastructure_retry_count = 1;
    await call();
    expect(state.queries.find(q => q.kind === 'update')?.data).toMatchObject({
      status: 'failed', error_code: 'WORKFLOW_RUNNER_LOST',
      error_message: 'The build machine was lost again before the app reached Intune. Nothing was changed in Intune. Deploy again to retry.',
    });
    expect(state.cleanup).toHaveBeenCalledOnce();
  });
  it('preserves the grace period after a cache loss', async () => {
    await cacheLoss();
    (await state.getWorkflowRun()).updated_at = new Date().toISOString();
    await call();
    expect(state.queries.some(q => q.kind === 'update')).toBe(false);
  });
  it('stops the pass on annotation rate limits', async () => {
    await cacheLoss();
    state.getCheckRunAnnotations.mockRejectedValue(new WorkflowReadRateLimitError(null, null));
    expect(await (await call()).json()).toMatchObject({ deferred: true });
    expect(state.queries.some(q => q.kind === 'update')).toBe(false);
  });
  it('claims separate retries for a standard app and its companion', async () => {
    const attempt = await cacheLoss();
    const run = await state.getWorkflowRun();
    const companion = { ...state.recentJobs[0], id: '11111111-2222-3333-4444-555555555555',
      github_run_id: '43', callback_run_id: '43', package_config: { forceCreate: true, updateOnlyCompanionOf: state.recentJobs[0].id } };
    state.recentJobs.push(companion);
    state.getWorkflowRun.mockImplementation(async id => id === 42 ? run : { ...run, id, display_title: 'Package ' + companion.id });
    state.getWorkflowRunAttemptJobs.mockImplementation(async id => ({ total_count: 1, jobs: [{ ...attempt.jobs[0], run_id: id }] }));
    expect(await (await call()).json()).toMatchObject({ reconciled: 2 });
    expect(state.queries.filter(q => q.kind === 'update').map(q => q.data?.infrastructure_retry_run_id)).toEqual(['42', '43']);
    Object.assign(state.recentJobs[0], { status: 'deployed', intune_app_id: 'standard-app' });
    state.queries = [];
    await call();
    expect(state.queries.filter(q => q.kind === 'update').map(q => q.data?.infrastructure_retry_run_id)).toEqual(['43']);
  });
  it('claims a single retry with every observed identity and revision fence, not an Actions rerun', async () => {
    expect(await (await call()).json()).toMatchObject({ reconciled: 1, cleaned: 0 });
    const q = state.queries.find(q => q.kind === 'update')!;
    expect(q.data).toMatchObject({ status: 'awaiting_qa', infrastructure_retry_count: 1, infrastructure_retry_run_id: '42',
      github_run_id: null, github_run_url: null, callback_run_id: null, packaging_started_at: null, error_code: null, completed_at: null });
    for (const f of [['eq', 'status', 'packaging'], ['eq', 'updated_at', state.recentJobs[0].updated_at],
      ['eq', 'github_run_id', '42'], ['eq', 'qa_candidate_id', 'candidate'], ['eq', 'execution_profile_sha256', 'a'.repeat(64)],
      ['eq', 'infrastructure_retry_count', 0], ['is', 'callback_run_id', null], ['is', 'intune_app_id', null], ['is', 'cancelled_at', null], ['is', 'archived_at', null]]) {
      expect(q.filters).toContainEqual(f);
    }
    expect(state.getCheckRunAnnotations).toHaveBeenCalledWith(101, expect.any(Object), expect.any(Number));
    expect(state.cleanup).not.toHaveBeenCalled();
    expect(state.cancelWorkflowRun).not.toHaveBeenCalled();
  });
  it.each([0, 1])('does not retire a captured run belonging to a different callback owner with retry count %s', async count => {
    state.recentJobs[0].callback_run_id = '43';
    state.recentJobs[0].infrastructure_retry_count = count;
    expect(await (await call()).json()).toMatchObject({ reconciled: 0 });
    expect(state.queries.some(q => q.kind === 'update')).toBe(false);
    expect(state.cleanup).not.toHaveBeenCalled();
  });
  it('releases a matching authenticated owner only under that owner fence', async () => {
    state.recentJobs[0].callback_run_id = '42';
    expect(await (await call()).json()).toMatchObject({ reconciled: 1 });
    const update = state.queries.find(q => q.kind === 'update')!;
    expect(update.filters).toContainEqual(['eq', 'callback_run_id', '42']);
    expect(update.data).toMatchObject({ callback_run_id: null, infrastructure_retry_run_id: '42',
      status_message: 'The build runner lost contact. Retrying once automatically.' });
  });
  it.each([null, '42'])('loses the retirement CAS when callback owner changes from %s', async owner => {
    state.recentJobs[0].callback_run_id = owner;
    state.callbackOwnerAtWrite = '43';
    expect(await (await call()).json()).toMatchObject({ reconciled: 0 });
    expect(state.cleanup).not.toHaveBeenCalled();
  });
  describe('forceCreate updates', () => {
    beforeEach(() => {
      Object.assign(state.recentJobs[0], { package_config: { forceCreate: true }, progress_percent: 0 });
    });
    it('lets the first callback win while scheduling the retry', async () => {
      state.callbackOwnerAtWrite = '42';
      expect(await (await call()).json()).toMatchObject({ reconciled: 0 });
      const update = state.queries.find(q => q.kind === 'update')!;
      expect(update.data).toMatchObject({ status: 'awaiting_qa' });
      expect(update.filters).toContainEqual(['is', 'callback_run_id', null]);
      expect(state.cleanup).not.toHaveBeenCalled();
    });
    it.each([
      [{ callback_run_id: '42' }, 'Check Intune before deploying again.'],
      [{ callback_run_id: undefined }, 'No automatic retry was made.'],
      [{ progress_percent: 1 }, 'Check Intune before deploying again.'],
      [{ progress_percent: undefined }, 'No automatic retry was made.'],
      [{ progress_percent: null }, 'No automatic retry was made.'],
      [{ infrastructure_retry_count: 1 }, 'after one automatic retry. Deploy again to retry.'],
    ] as const)('keeps the terminal message for %j', async (change, message) => {
      Object.assign(state.recentJobs[0], change);
      expect(await (await call()).json()).toMatchObject({ reconciled: 1 });
      expect(state.queries.find(q => q.kind === 'update')?.data).toMatchObject({
        status: 'failed', error_message: expect.stringContaining(message),
      });
    });
    it('warns about possible Intune changes after even one step', async () => {
      state.getWorkflowRunAttemptJobs.mockResolvedValueOnce({ total_count: 1, jobs: [{ id: 101, run_id: 42,
        run_attempt: 1, status: 'completed', conclusion: 'failure', steps: [{ name: 'Checkout' }] }] });
      expect(await (await call()).json()).toMatchObject({ reconciled: 1 });
      expect(state.queries.find(q => q.kind === 'update')?.data).toMatchObject({
        status: 'failed', error_message: expect.stringContaining('Check Intune before deploying again.'),
      });
    });
  });
  it('fails honestly after the once-only budget is exhausted', async () => {
    state.recentJobs[0].infrastructure_retry_count = 1;
    expect(await (await call()).json()).toMatchObject({ reconciled: 1 });
    expect(state.queries.find(q => q.kind === 'update')?.data).toMatchObject({ status: 'failed', error_code: 'WORKFLOW_RUNNER_LOST' });
    expect(state.cleanup).toHaveBeenCalledTimes(1);
  });
  it('logs only the database code during runner loss cleanup', async () => {
    state.recentJobs[0].infrastructure_retry_count = 1;
    state.cleanup.mockRejectedValue({ code: '42501', message: 'private@example.test', details: 'private tenant', hint: 'private hint' });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await call();
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ autoUpdateCleanupFailures: 1 });
      expect(log.mock.calls).toEqual([[expect.stringContaining('Auto-update cleanup failed for job'), 'database error (code: 42501)']]);
    } finally {
      log.mockRestore();
    }
  });

  it('reports an auto-update cleanup failure during runner-loss reconciliation', async () => {
    state.recentJobs[0].infrastructure_retry_count = 1;
    state.cleanup.mockResolvedValue(false);

    const response = await call();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      success: false,
      reconciled: 1,
      cleaned: 0,
      autoUpdateCleanupFailures: 1,
    });
  });
  it('does not clean up or report a retry when a concurrent callback wins the CAS', async () => {
    state.changedRows = false;
    expect(await (await call()).json()).toMatchObject({ reconciled: 0 });
    expect(state.cleanup).not.toHaveBeenCalled();
  });
  it('stops on a quota refusal with no retry write or further workflow reads', async () => {
    state.getWorkflowRun.mockRejectedValue(new WorkflowReadRateLimitError('60', null));
    expect(await (await call()).json()).toMatchObject({ reconciled: 0, deferred: true });
    expect(state.queries.some(q => q.kind === 'update')).toBe(false);
    expect(state.getWorkflowRunAttemptJobs).not.toHaveBeenCalled();
  });
  it('never discovers a guessed run for an uncaptured job', async () => {
    state.recentJobs[0].github_run_id = null;
    expect(await (await call()).json()).toMatchObject({ reconciled: 0 });
    expect(state.getWorkflowRun).not.toHaveBeenCalled();
  });
  it('does not retry a run shared by another customer row', async () => {
    state.recentJobs.push({ ...state.recentJobs[0], id: 'another-job' });
    expect(await (await call()).json()).toMatchObject({ reconciled: 0 });
    expect(state.queries.some(q => q.kind === 'update')).toBe(false);
  });
  it('skips GitHub reconciliation for the local packager', async () => {
    state.localPackager = true;
    expect(await (await call()).json()).toMatchObject({ reconciled: 0 });
    expect(state.getWorkflowRun).not.toHaveBeenCalled();
  });
  it.each([3, 5, 10, 12])('reaches a lost runner among %i candidates within one rotation', async count => {
    const lost = state.recentJobs[0];
    const failure = await state.getWorkflowRun();
    state.getWorkflowRun.mockClear().mockImplementation(async id => id === 42 ? failure : { status: 'queued' });
    state.recentJobs = [...Array.from({ length: count - 1 }, (_, i) => ({
      ...lost, id: 'waiting-' + i, github_run_id: String(100 + i),
      updated_at: new Date(Date.parse(String(lost.updated_at)) - (count - i) * 60_000).toISOString(),
    })), lost];
    const now = vi.spyOn(Date, 'now');
    try {
      for (let pass = 0; pass < Math.ceil(count / 5); pass++) {
        now.mockReturnValue((6_000_000 + pass) * 300_000);
        const before = state.getWorkflowRun.mock.calls.length;
        await call();
        expect(state.getWorkflowRun.mock.calls.length - before).toBe(Math.min(count, 5));
      }
      expect(new Set(state.getWorkflowRun.mock.calls.map(([id]) => id)).size).toBe(count);
      expect(state.queries.find(q => q.kind === 'update')?.data).toMatchObject({ infrastructure_retry_run_id: '42' });
    } finally { now.mockRestore(); }
  });

  it('bounds each pass to five workflow lookups even if a backend returns excess rows', async () => {
    state.recentJobs = Array.from({ length: 7 }, (_, i) => ({ ...state.recentJobs[0], id: i ? 'other-' + i : state.recentJobs[0].id }));
    await call();
    expect(state.getWorkflowRun).toHaveBeenCalledTimes(5);
  });
  it('does not retry after any step started and preserves the callback grace window', async () => {
    state.getWorkflowRunAttemptJobs.mockResolvedValue({ total_count: 1, jobs: [{ id: 101, run_id: 42, run_attempt: 1,
      status: 'completed', conclusion: 'failure', steps: [{ name: 'Set up job' }] }] });
    state.getWorkflowRun.mockResolvedValue({ ...(await state.getWorkflowRun()), updated_at: new Date().toISOString() });
    expect(await (await call()).json()).toMatchObject({ reconciled: 0 });
    expect(state.queries.some(q => q.kind === 'update')).toBe(false);
  });
});
