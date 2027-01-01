import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PackagerConfig } from '../src/config';
import { JobPoller } from '../src/job-poller';
import { recoveryOwner, waitingForRecovery } from '../src/job-claim';

const logger = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }));
vi.mock('../src/logger.js', () => ({ createLogger: () => logger }));

beforeEach(() => { vi.useFakeTimers(); });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function report(status: string, respond: (signal: AbortSignal) => Response | Promise<Response>, minHeartbeats = 0) {
  const updates: Record<string, unknown>[] = [];
  let claims = 0;
  const job = { id: 'job' };
  vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
    if (options.method === 'GET') return Response.json({ jobs: [job] });
    if (options.method === 'POST') {
      claims++;
      return Response.json({ claimed: true, job });
    }
    const body = JSON.parse(String(options.body));
    if (!body.status) return Response.json({ updated: true });
    updates.push(body);
    return respond(options.signal!);
  });
  const poller = new JobPoller({
    mode: 'api', packagerId: 'worker', api: { url: 'http://localhost', key: 'test' },
    polling: { interval: 1000, staleJobTimeout: 30000 },
  } as PackagerConfig);
  const done = poller.start(async () => poller.updateJobStatus(job.id, status, { intune_app_id: 'app' }));
  const heartbeat = vi.spyOn(poller, 'sendHeartbeat');
  const stopped = done.then(() => poller.stop());
  await vi.advanceTimersByTimeAsync(180000);
  await stopped;
  expect(claims).toBe(1);
  expect(heartbeat.mock.calls.length).toBeGreaterThanOrEqual(minHeartbeats);
  return updates;
}

it.each(['deployed', 'failed', 'duplicate_skipped'])('retries a lost %s result unchanged', async status => {
  const respond = vi.fn(() => Response.json({ updated: true }))
    .mockImplementationOnce(() => new Response('Restarting', { status: 503 }));
  const updates = await report(status, respond);
  expect(updates).toEqual(Array(2).fill({ jobId: 'job', packagerId: 'worker', status, intuneAppId: 'app' }));
  expect(logger.info).toHaveBeenCalledWith('Job status updated via API', { jobId: 'job', status });
});

it('logs exhausted retries without turning deployed into failed', async () => {
  const updates = await report('deployed', () => { throw new Error('Offline'); });
  expect(updates.map(update => update.status)).toEqual(Array(7).fill('deployed'));
  expect(logger.error).toHaveBeenCalledWith('Failed to update job status via API', expect.objectContaining({ status: 'deployed', error: 'Offline' }));
  expect(logger.info).not.toHaveBeenCalledWith('Job status updated via API', expect.anything());
});

it.each([400, 409, 200])('logs a definite refusal (%s) without retrying', async status => {
  const updates = await report('deployed', () => status === 200
    ? Response.json({ updated: false }) : new Response('Claim expired', { status }));
  expect(updates.map(update => update.status)).toEqual(['deployed']);
  expect(logger.error).toHaveBeenCalledWith('Failed to update job status via API', expect.objectContaining({ status: 'deployed' }));
  expect(logger.info).not.toHaveBeenCalledWith('Job status updated via API', expect.anything());
});

it.each(['archived_at', 'cancelled_at'])('checks %s on both direct Supabase requests', async field => {
  const requests: URLSearchParams[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const params = new URL(url).searchParams;
    requests.push(params);
    const guarded = params.get(field) === 'is.null';
    if (init.method === 'GET') return Response.json([{ id: guarded ? 'next' : 'removed' }]);
    // The selected job was also removed while the request was in flight.
    return guarded ? Response.json({ code: 'PGRST116' }, { status: 406 })
      : Response.json({ id: 'next', winget_id: 'Fixture.App' });
  });
  const poller = new JobPoller({
    mode: 'supabase', packagerId: 'worker',
    supabase: { url: 'http://localhost:54321', serviceRoleKey: 'test' },
  } as PackagerConfig);
  const result = await poller['claimNextJobViaSupabase']();
  expect(requests).toHaveLength(2);
  expect.soft(requests[0].get('limit')).toBe('1');
  expect.soft(requests[1].get('id')).toBe('eq.next');
  expect(result.claimed).toBe(false);
});

it('reclaims only the exact pending upload and never exposes it as stale packaging', async () => {
  const requests: URLSearchParams[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    requests.push(new URL(url).searchParams);
    const row = { id: 'job', intune_app_id: 'original', winget_id: 'Fixture.App' };
    if (init.method === 'GET') return Response.json([row]);
    return Response.json({ ...row, ...JSON.parse(String(init.body)) });
  });
  const poller = new JobPoller({
    mode: 'supabase', packagerId: 'modern', supabase: { url: 'http://localhost:54321', serviceRoleKey: 'test' },
  } as PackagerConfig);
  expect(await poller['claimNextJob']()).toMatchObject({ claimed: true, job: {
    status: 'uploading', intune_app_id: 'original', packager_id: 'modern',
  } });
  expect(requests[0].get('or')).toContain('and(status.eq.queued,intune_app_id.is.null)');
  expect(requests[0].get('or')).toContain('and(status.eq.uploading,packager_id.eq.' + recoveryOwner);
  expect(Object.fromEntries(requests[1])).toMatchObject({
    id: 'eq.job', status: 'eq.uploading', packager_id: 'eq.' + recoveryOwner, intune_app_id: 'eq.original',
    claimed_at: 'is.null', packager_heartbeat_at: 'is.null', github_run_id: 'is.null', callback_run_id: 'is.null',
    app_source: 'eq.win32', cancelled_at: 'is.null', archived_at: 'is.null',
  });
});

it.each(['packaging', 'uploading'].flatMap(status =>
  [{}, { archived_at: 'now' }, { cancelled_at: 'now' }, { status: 'deployed' }, { packager_id: 'other' },
    { packager_heartbeat_at: 'new' }, { intune_app_id: 'changed' },
    ...(status === 'uploading' ? [{ github_run_id: 'hosted' }, { callback_run_id: 'hosted' }, { app_source: 'store' }] : [])]
    .map(change => ({ status, change }))))(
  'recovers only an unchanged direct Supabase claim after %o', async ({ status, change }) => {
    const stale = { archived_at: null, cancelled_at: null, id: 'job', status, app_source: 'win32',
      github_run_id: null, callback_run_id: null, intune_app_id: status === 'uploading' ? 'app' : null,
      packager_id: 'worker', packager_heartbeat_at: 'old', progress_percent: 55, status_message: 'Working' };
    const row: Record<string, unknown> = { ...stale, ...change };
    let filters: Record<string, unknown> = {};
    let patch = {};
    const query = {
      select: () => query,
      in: () => query,
      lt: async () => ({ data: [stale] }),
      update: (data: object) => { filters = {}; patch = data; return query; },
      is: (key: string, value: null) => query.eq(key, value),
      eq: (key: string, value: unknown) => { filters[key] = value; return query; },
      then(resolve: (result: object) => void) {
        const match = Object.entries(filters).every(([key, value]) => row[key] === value);
        resolve({ data: match ? [Object.assign(row, patch)] : [] });
      },
    };
    const poller = new JobPoller({
      mode: 'supabase', polling: { staleJobTimeout: 300000 },
      supabase: { url: 'http://localhost:54321', serviceRoleKey: 'test' },
    } as PackagerConfig);
    Object.assign(poller, { supabase: { from: () => query } });
    await poller['recoverStaleJobs']();
    if (Object.keys(change).length) expect(row).toEqual({ ...stale, ...change });
    else if (status === 'uploading') expect(row).toMatchObject({ ...waitingForRecovery, intune_app_id: 'app' });
    else expect(row).toMatchObject({ status: 'queued', progress_percent: 0, status_message: null });
  },
);

it('keeps the claim alive through a 30 second web app restart', async () => {
  const started = Date.now();
  const stored: number[] = [];
  await report('deployed', () => {
    if (Date.now() - started < 30000) throw new Error('Connection refused');
    stored.push(Date.now() - started);
    return Response.json({ updated: true });
  }, 3);
  expect(stored).toEqual([38000]);
});

it('aborts a hung report after 15 seconds and retries', async () => {
  const started = Date.now();
  let elapsed = 0;
  const updates = await report('deployed', signal => {
    if (elapsed) return Response.json({ updated: true });
    return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => {
      elapsed = Date.now() - started;
      reject(signal.reason);
    }));
  });
  expect(elapsed).toBe(15000);
  expect(updates).toHaveLength(2);
});

async function direct(mode: 'offline' | 'lost' | 'cancelled' | 'other' | 'failure' | 'history' | 'queued' | 'replay' | 'timeout' | 'start' | 'late' | 'resume' | 'changed') {
  const poller = new JobPoller({
    mode: 'supabase', packagerId: 'worker', polling: { interval: 1000, staleJobTimeout: 300000 },
    supabase: { url: 'http://localhost:54321', serviceRoleKey: 'test' },
  } as PackagerConfig);
  const row: Record<string, unknown> = { id: 'job', status: 'uploading', packager_id: 'worker' };
  const writes: string[] = [];
  if (mode === 'replay') row.status = 'deployed';
  if (mode === 'late') Object.assign(row, {
    status: 'failed', intune_app_id: 'app', error_message: 'Timed out', status_message: 'Timed out',
    error_code: 'TIMEOUT', error_stage: 'uploading', error_category: 'system', error_details: {},
  });
  if (mode === 'timeout' || mode === 'start') row.status = 'packaging';
  const resuming = mode === 'resume' || mode === 'changed';
  if (resuming) Object.assign(row, { status: 'packaging', intune_app_id: 'app' });
  let attempts = 0;
  const insert = vi.fn(() => ({ abortSignal: async () => {
    if (mode === 'history' && !attempts++) return { error: { message: 'Unavailable' }, status: 503 };
    return { error: null };
  } }));
  const from = (table: string) => {
    if (table === 'upload_history') return { insert, select: () => ({
      eq: () => ({ limit: () => ({ abortSignal: async () => ({ data: [], error: null }) }) }),
    }) };
    const filters: (() => boolean)[] = [];
    let patch: Record<string, unknown> | undefined;
    const query = {
      select: () => query, abortSignal: () => query,
      eq(key: string, value: string) { filters.push(() => row[key] === value); return query; },
      neq(key: string, value: string) { filters.push(() => row[key] !== value); return query; },
      is(key: string, value: null) { filters.push(() => (row[key] ?? null) === value); return query; },
      or(condition: string) {
        expect(condition).toBe('intune_app_id.is.null,intune_app_id.eq."app"');
        filters.push(() => !row.intune_app_id || row.intune_app_id === 'app');
        return query;
      },
      in(key: string, values: string[]) { filters.push(() => values.includes(String(row[key]))); return query; },
      update(data: Record<string, unknown>) { patch = data; return query; },
      async single() {
        if (!patch) return { data: { status: row.status } };
        writes.push(String(patch.status));
        if (mode === 'changed') row.intune_app_id = 'different';
        if (mode === 'timeout' && writes.length === 1) Object.assign(row, { status: 'failed', error_message: 'Timed out' });
        if (mode === 'queued') row.status = 'queued';
        if (mode === 'cancelled') row.status = 'cancelled';
        if (mode === 'other') row.packager_id = 'other';
        if (!filters.every(matches => matches())) return { status: 406, error: { code: 'PGRST116', message: 'No rows' } };
        if (mode === 'offline') return { status: 503, error: { message: 'Unavailable' } };
        Object.assign(row, patch);
        if (mode === 'lost' && writes.length === 1) throw new Error('Response lost');
        return { data: { ...row }, error: null };
      },
    };
    return query;
  };
  Object.assign(poller, { supabase: { from }, recoverStaleJobs: async () => {},
    claimNextJob: async () => ({ claimed: true, job: { id: 'job', intune_app_id: row.intune_app_id } }) });
  const done = poller.start(async () => {
    if (mode === 'failure') throw new Error('Installation failed');
    if (mode === 'timeout' || mode === 'start' || resuming) await poller.updateJobStatus('job', 'uploading');
    await poller.updateJobStatus('job', 'deployed', { intune_app_id: 'app' });
  }).then(() => poller.stop());
  await vi.advanceTimersByTimeAsync(70000);
  await done;
  return { writes, row, insert };
}

it('resumes an unpublished direct app only with the checkpoint it claimed', async () => {
  const resumed = await direct('resume');
  expect(resumed.writes).toEqual(['uploading', 'deployed']);
  expect(resumed.row).toMatchObject({ status: 'deployed', intune_app_id: 'app' });
  const changed = await direct('changed');
  expect(changed.row).toMatchObject({ status: 'packaging', intune_app_id: 'different' });
  expect(changed.insert).not.toHaveBeenCalled();
});

it('cannot start a direct upload or replace the timeout after losing the active claim', async () => {
  const { row, writes, insert } = await direct('timeout');
  expect(writes).toEqual(['uploading', 'failed']);
  expect(row).toMatchObject({ status: 'failed', error_message: 'Timed out' });
  expect(insert).not.toHaveBeenCalled();
  const active = await direct('start');
  expect(active.writes).toEqual(['uploading', 'deployed']);
  expect(active.insert).toHaveBeenCalledTimes(1);
});

it('clears stale timeout diagnostics on a late direct success for the same app', async () => {
  const { row, insert } = await direct('late');
  expect(row).toMatchObject({
    status: 'deployed', status_message: null, error_message: null, error_code: null,
    error_category: null, error_stage: null, error_details: null,
  });
  expect(insert).toHaveBeenCalledTimes(1);
});

it('retries direct deployment reports without sending failed on exhaustion', async () => {
  const { writes, insert } = await direct('offline');
  expect(writes).toEqual(Array(7).fill('deployed'));
  expect(insert).not.toHaveBeenCalled();
  expect(logger.error).toHaveBeenCalledWith('Failed to update job status', expect.objectContaining({ status: 'deployed' }));
});

it('records history once after a stored direct result loses its response', async () => {
  const { writes, row, insert } = await direct('lost');
  expect(writes).toEqual(['deployed', 'deployed']);
  expect(row.status).toBe('deployed');
  expect(insert).toHaveBeenCalledTimes(1);
});

it.each(['cancelled', 'other'] as const)('respects a concurrent %s claim change', async mode => {
  const { writes, row, insert } = await direct(mode);
  expect(writes).toEqual(['deployed']);
  expect(row.status).toBe(mode === 'cancelled' ? 'cancelled' : 'uploading');
  expect(insert).not.toHaveBeenCalled();
});

it('reports a genuine deployment failure directly', async () => {
  const { writes, row } = await direct('failure');
  expect(writes).toEqual(['failed']);
  expect(row.error_message).toBe('Installation failed');
});

it.each(['history', 'replay'] as const)('repairs direct Supabase history after %s', async mode => {
  const { insert } = await direct(mode);
  expect(insert).toHaveBeenCalledTimes(mode === 'history' ? 2 : 1);
  expect(insert).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'job', packaging_job_id: 'job' }));
});

it('rejects direct results when the job returns to the queue', async () => {
  const { row, insert } = await direct('queued');
  expect(row.status).toBe('queued');
  expect(insert).not.toHaveBeenCalled();
});

it('stops when an older API acknowledges an upload without storing the checkpoint', async () => {
  const updates = await report('uploading', () => Response.json({ updated: true, job: {} }));
  expect(updates.map(update => update.status)).toEqual(['uploading', 'failed']);
  expect(updates[1].error).toContain('did not persist the app checkpoint');
});

function transport(mode: 'api' | 'supabase') {
  return new JobPoller({
    mode, packagerId: 'worker',
    api: { url: 'http://localhost', key: 'test' },
    supabase: { url: 'http://localhost:54321', serviceRoleKey: 'test' },
  } as PackagerConfig);
}

for (const mode of ['api', 'supabase'] as const) {
  it.each(['lost', 'offline', '503', 'refused', 'exhausted'])(
    mode + ' starts app creation only after a confirmed upload transition (%s)', async scenario => {
      const poller = transport(mode);
      const createApp = vi.fn();
      const attempts: number[] = [];
      const start = Date.now();
      let status = 'packaging';
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        attempts.push(Date.now() - start);
        expect(JSON.parse(String(init.body)).status).toBe('uploading');
        if (mode === 'supabase') {
          const filters = new URL(url).searchParams;
          expect(filters.getAll('status')).toContain('in.(packaging,uploading)');
          expect(filters.get('intune_app_id')).toBe('is.null');
          expect(filters.get('packager_id')).toBe('eq.worker');
        }
        if (scenario === 'refused') return mode === 'api' ? Response.json({ updated: false })
          : Response.json({ code: 'PGRST116' }, { status: 406 });
        if (scenario === 'exhausted' || (scenario === 'offline' && attempts.length === 1)) throw new Error('Offline');
        if (scenario === '503' && attempts.length === 1) return new Response('Restarting', { status: 503 });
        status = 'uploading';
        if (scenario === 'lost' && attempts.length === 1) throw new Error('Lost response');
        return Response.json(mode === 'api' ? { updated: true } : { id: 'job', status });
      });
      const run = poller.updateJobStatus('job', 'uploading').then(createApp);
      const check = scenario === 'refused' || scenario === 'exhausted'
        ? expect(run).rejects.toThrow() : expect(run).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(70000);
      await check;
      expect(attempts).toEqual(scenario === 'refused' ? [0] : scenario === 'exhausted'
        ? [0, 1000, 3000, 8000, 18000, 38000, 68000] : [0, 1000]);
      expect(createApp).toHaveBeenCalledTimes(status === 'uploading' ? 1 : 0);
    });
}

it.each([{}, { packager_id: 'other' }, { status: 'deployed' }, { status: 'queued' },
  { status: 'cancelled' }, { intune_app_id: 'other' }, { status: 'uploading', intune_app_id: 'other' }])(
  'only fills a missing checkpoint after cleanup with competing changes %o', async change => {
    const poller = transport('supabase');
    const original = {
      id: 'job', packager_id: 'worker', status: 'failed', intune_app_id: null,
      completed_at: 'original', error_message: 'Timed out', status_message: 'Timeout', ...change,
    };
    const row = { ...original };
    const app = { intune_app_id: 'app', intune_app_url: 'url' };
    const patches: object[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const filters = new URL(url).searchParams;
      const patch = JSON.parse(String(init.body));
      patches.push(patch);
      expect(filters.get('id')).toBe('eq.job');
      expect(filters.get('packager_id')).toBe('eq.worker');
      if (patch.status) {
        expect(filters.getAll('status')).toContain(patch.status === 'failed' ? 'in.(packaging,uploading)' : 'eq.uploading');
        expect(filters.get('or')).toBe('(intune_app_id.is.null,intune_app_id.eq."app")');
        return Response.json({ code: 'PGRST116' }, { status: 406 });
      }
      expect(filters.get('status')).toBe('eq.failed');
      expect(filters.get('intune_app_id')).toBe('is.null');
      if (row.status === 'failed' && row.packager_id === 'worker' && !row.intune_app_id) Object.assign(row, patch);
      return new Response(null, { status: 204 });
    });
    await expect(poller.updateJobStatus('job', 'uploading', app)).rejects.toThrow();
    await poller.updateJobStatus('job', 'failed', { ...app, error_message: 'Upload not confirmed' });
    expect(patches).toEqual([expect.objectContaining({ status: 'uploading' }), expect.objectContaining({ status: 'failed' }), app]);
    expect(row).toEqual(Object.keys(change).length ? original : { ...original, ...app });
  });
