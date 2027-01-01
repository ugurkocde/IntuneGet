import { PACKAGER_TIMEOUT_MS } from '@/lib/config';
import type { DatabaseAdapter } from './types';

export const STALE_JOB_BATCH_SIZE = 5;

/** Keep poll latency bounded and let ordinary claims proceed even if cleanup fails. */
export async function recoverStaleJobs(db: DatabaseAdapter, now = new Date()) {
  const cutoff = new Date(now.getTime() - PACKAGER_TIMEOUT_MS);
  let recovered = 0;
  let failed = false;
  try {
    const jobs = await db.jobs.getStaleJobs(cutoff, STALE_JOB_BATCH_SIZE);
    for (const job of jobs) {
      try {
        if (await db.jobs.forceRelease(job.id, job)) recovered++;
      } catch {
        failed = true;
      }
    }
  } catch {
    failed = true;
  }
  if (failed) console.warn('[Packager] Stale job recovery incomplete. Will retry on the next poll.');
  return { recovered, failed };
}
