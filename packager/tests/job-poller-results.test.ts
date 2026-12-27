import { afterEach, expect, it, vi } from 'vitest';
import type { PackagerConfig } from '../src/config';
import { JobPoller } from '../src/job-poller';

const logger = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }));
vi.mock('../src/logger.js', () => ({ createLogger: () => logger }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function report(status: string, respond: () => Response) {
  vi.useFakeTimers();
  const updates: Record<string, unknown>[] = [];
  const job = { id: 'job' };
  vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
    if (options.method === 'GET') return Response.json({ jobs: [job] });
    if (options.method === 'POST') return Response.json({ claimed: true, job });
    updates.push(JSON.parse(String(options.body)));
    return respond();
  });
  const poller = new JobPoller({
    mode: 'api', packagerId: 'worker', api: { url: 'http://localhost', key: 'test' },
    polling: { interval: 60000, staleJobTimeout: 300000 },
  } as PackagerConfig);
  const done = poller.start(async () => poller.updateJobStatus(job.id, status, { intune_app_id: 'app' }));
  await vi.advanceTimersByTimeAsync(5000);
  await done;
  poller.stop();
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
  expect(updates.map(update => update.status)).toEqual(['deployed', 'deployed', 'deployed']);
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

it.each([{}, { status: 'deployed' }, { packager_id: 'other' }, { packager_heartbeat_at: 'new' }])(
  'recovers only an unchanged direct Supabase claim after %o', async change => {
    const stale = { id: 'job', status: 'packaging', packager_id: 'worker', packager_heartbeat_at: 'old', progress_percent: 55, status_message: 'Working' };
    const row: Record<string, unknown> = { ...stale, ...change };
    let filters: Record<string, unknown> = {};
    let patch = {};
    const query = {
      select: () => query,
      lt: async () => ({ data: [stale] }),
      update: (data: object) => { filters = {}; patch = data; return query; },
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
