import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PackagerConfig } from '../src/config';
import { JobPoller } from '../src/job-poller';

const api = vi.hoisted(() => ({
  sendHeartbeat: vi.fn(),
  updateStatus: vi.fn(),
}));
vi.mock('../src/api-client.js', () => ({
  ApiClient: class {
    getQueuedJobs = async () => [{ id: 'job' }];
    claimJob = async () => ({ claimed: true, job: { id: 'job' } });
    sendHeartbeat = api.sendHeartbeat;
    updateStatus = api.updateStatus;
  },
}));

function createPoller(staleJobTimeout: number) {
  return new JobPoller({
    mode: 'api', packagerId: 'worker', polling: { interval: 1000, staleJobTimeout },
  } as PackagerConfig);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(() => vi.useRealTimers());

it('stops heartbeats when both the handler and the failed status update throw', async () => {
  const poller = createPoller(30_000);
  api.updateStatus.mockRejectedValueOnce(new Error('Connection lost'));
  await poller.start(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
    throw new Error('Packaging failed');
  });
  poller.stop();
  expect(api.updateStatus).toHaveBeenCalledWith('job', 'failed', expect.objectContaining({ error: 'Packaging failed' }));
  expect(api.sendHeartbeat).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(api.sendHeartbeat).toHaveBeenCalledTimes(1);
});

it('sends a heartbeat every minute even with a one-hour stale timeout', async () => {
  const poller = createPoller(3_600_000);
  await poller.start(async () => {
    await vi.advanceTimersByTimeAsync(120_000);
  });
  poller.stop();
  expect(api.sendHeartbeat).toHaveBeenCalledTimes(2);
});
