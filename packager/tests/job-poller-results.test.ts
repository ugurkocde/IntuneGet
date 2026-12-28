import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PackagerConfig } from '../src/config';
import { JobPoller } from '../src/job-poller';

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

it.each([{}, { archived_at: 'now' }, { cancelled_at: 'now' }, { status: 'deployed' }, { packager_id: 'other' }, { packager_heartbeat_at: 'new' }])(
  'recovers only an unchanged direct Supabase claim after %o', async change => {
    const stale = { archived_at: null, cancelled_at: null, id: 'job', status: 'packaging', packager_id: 'worker', packager_heartbeat_at: 'old', progress_percent: 55, status_message: 'Working' };
    const row: Record<string, unknown> = { ...stale, ...change };
    let filters: Record<string, unknown> = {};
    let patch = {};
    const query = {
      select: () => query,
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

async function direct(mode: 'offline' | 'lost' | 'cancelled' | 'other' | 'failure' | 'history' | 'queued' | 'replay') {
  const poller = new JobPoller({
    mode: 'supabase', packagerId: 'worker', polling: { interval: 1000, staleJobTimeout: 300000 },
    supabase: { url: 'http://localhost:54321', serviceRoleKey: 'test' },
  } as PackagerConfig);
  const row: Record<string, unknown> = { id: 'job', status: 'uploading', packager_id: 'worker' };
  const writes: string[] = [];
  if (mode === 'replay') row.status = 'deployed';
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
      update(data: Record<string, unknown>) { patch = data; return query; },
      async single() {
        if (!patch) return { data: { status: row.status } };
        writes.push(String(patch.status));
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
    claimNextJob: async () => ({ claimed: true, job: { id: 'job' } }) });
  const done = poller.start(async () => {
    if (mode === 'failure') throw new Error('Installation failed');
    await poller.updateJobStatus('job', 'deployed', { intune_app_id: 'app' });
  }).then(() => poller.stop());
  await vi.advanceTimersByTimeAsync(70000);
  await done;
  return { writes, row, insert };
}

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
