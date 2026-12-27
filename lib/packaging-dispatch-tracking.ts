import type { DatabaseAdapter } from '@/lib/db/types';
import type { TriggerResult } from '@/lib/github-actions';

// Only retry tracking writes after GitHub has accepted a queued job.
export function trackQueuedDispatch(
  jobs: DatabaseAdapter['jobs'],
  jobId: string,
  dispatchTime: () => string | undefined,
  skipRunCapture = false,
) {
  const guards = { github_run_id: null, callback_run_id: null, cancelled_at: null, archived_at: null };
  let recorded = false;
  const recordStart = async (afterLookup = false) => {
    const start = dispatchTime();
    if (!start) return;
    const write = () => jobs.update(jobId, {
      status: 'packaging', packaging_started_at: start,
    }, { ...guards, status: 'queued' });
    try {
      recorded = !!(afterLookup ? await write() : await write().catch(write));
    } catch {
      if (afterLookup || skipRunCapture) console.error('[Package] Could not record confirmed packaging dispatch.');
    }
  };

  return {
    beforeRunCapture: recordStart,
    async finish(result: TriggerResult) {
      if (!recorded) await recordStart(!skipRunCapture);
      // A committed start can lose its response. The timestamp still proves ownership.
      const start = dispatchTime();
      if (!start || !result.runId) return;
      await jobs.update(jobId, {
        github_run_id: String(result.runId), github_run_url: result.runUrl,
      }, { ...guards, status: 'packaging', packaging_started_at: start }).catch(() => {
        console.error('[Package] Could not record packaging run ID.');
      });
    },
  };
}
