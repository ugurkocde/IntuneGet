import { expect, it, vi } from 'vitest';
import { JobPoller } from '../src/job-poller';
import type { PackagerConfig } from '../src/config';

it('maps progress and terminal messages to direct Supabase columns', async () => {
  const update = vi.fn(() => query);
  const query = {
    update, eq: () => query, neq: () => query, select: () => query, abortSignal: () => query,
    single: async () => ({ data: { status: 'uploading' }, error: null }),
  };
  const poller = new JobPoller({
    mode: 'supabase', packagerId: 'worker',
    supabase: { url: 'http://localhost:54321', serviceRoleKey: 'test-key' },
  } as PackagerConfig);
  Object.assign(poller, { supabase: { from: () => query } });

  await poller.updateJobProgress('job', 75, 'Uploading');
  await poller.updateJobStatus('job', 'deployed', { progress_message: 'Done', progress_percent: 100 });
  const duplicate = { existingAppId: 'existing' };
  await poller.updateJobStatus('job', 'duplicate_skipped', {
    progress_message: 'Skipped', duplicate_info: duplicate,
  });

  const heartbeat = { packager_heartbeat_at: expect.any(String) };
  expect(update.mock.calls).toEqual([
    [{ ...heartbeat, progress_percent: 75, status_message: 'Uploading' }],
    [{ ...heartbeat, status: 'deployed', completed_at: expect.any(String), progress_percent: 100, status_message: 'Done',
      error_message: null, error_code: null, error_category: null, error_stage: null, error_details: null }],
    [{ ...heartbeat, status: 'duplicate_skipped', completed_at: expect.any(String), error_details: duplicate, status_message: 'Skipped' }],
  ]);
});
