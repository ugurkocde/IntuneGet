import { DEFAULT_TOTAL_TIMEOUT_MS } from '@/lib/installer-download';
import type { InstallerPreflightError } from '@/lib/installer-preflight';
import type { Json } from '@/types/database';

export const RESUME_DURATION_SECONDS = 300;
export const PICKUP_CUTOFF_MS = 45_000;
// Allow for the claim, manifest read, workflow dispatch, run ID capture and final writes.
// If the function stops during capture, the workflow callback supplies the run ID.
export const DISPATCH_RESERVE_MS = 15_000;
export const LATEST_CHECK_START_MS = RESUME_DURATION_SECONDS * 1000 - DEFAULT_TOTAL_TIMEOUT_MS - DISPATCH_RESERVE_MS;

const waits = [5, 15, 60, 360];

export function slowInstallerRetry(previous: Json | undefined, health: InstallerPreflightError['health']) {
  const prior = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : null;
  const count = prior && prior.cacheKey === health?.cacheKey && typeof prior.count === 'number' &&
    Number.isInteger(prior.count) && prior.count > 0 ? prior.count : 0;
  // A shared health row reports a previous download, not a new attempt.
  const next = Math.min(waits.length, count + (health?.cached ? 0 : 1));
  return {
    state: { cacheKey: health?.cacheKey, count: next },
    delayMs: waits[Math.max(0, next - 1)] * 60_000,
  };
}
