import { unstable_cache } from 'next/cache';
import type { ReleaseHistoryFilters, ReleaseHistoryResult } from './release-history';

// Keep the existing five minute freshness and source request rate. A partial
// result is useful data with visible unavailable markers, not a failed refresh.
export const HISTORY_CACHE_SECONDS = 300;
export const HISTORY_RETAINED_MAX_AGE_MS = 30 * 60 * 1000;
const RETAINED_KEYS = 200;

type HistoryLoader = (filters: ReleaseHistoryFilters) => Promise<ReleaseHistoryResult>;

function isHistoryTimeout(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause ?? error : error;
  if (typeof cause !== 'object' || cause === null) return false;
  return (cause instanceof Error && cause.name === 'TimeoutError')
    || ('code' in cause && cause.code === '57014')
    || ('message' in cause && typeof cause.message === 'string' && /statement timeout/i.test(cause.message));
}

/** Counts only, best effort once per TTL per loader/serverless instance across
 * all filter keys. No row, filter, exception or request content is retained. */
export function createHistoryCacheLoader(load: HistoryLoader): HistoryLoader {
  let nextWarningAt = -Infinity;
  return async filters => {
    // Genuine source/deadline errors still propagate to Next's stale fallback.
    const result = await load(filters);
    const unavailablePairs = result.rows.filter(row => row.detailsUnavailable).length;
    const now = Date.now();
    if (unavailablePairs && now >= nextWarningAt) {
      nextWarningAt = now + HISTORY_CACHE_SECONDS * 1000;
      console.warn('Catalog release history details unavailable', {
        unavailablePairs, rows: result.rows.length, retryAfterSeconds: HISTORY_CACHE_SECONDS,
      });
    }
    return result;
  };
}

export function createHistoryLoader(load: HistoryLoader): (filters: ReleaseHistoryFilters) => Promise<ReleaseHistoryResult | null> {
  const retained = new Map<string, ReleaseHistoryResult>();
  const pending = new Map<string, Promise<ReleaseHistoryResult>>();
  let nextFailureWarningAt = -Infinity;
  const admit = createHistoryCacheLoader(load);
  const keyOf = (f: ReleaseHistoryFilters) => JSON.stringify([
    f.app ?? '', f.query, f.month, f.kind, f.page, f.from ?? '', f.to ?? '', f.architecture ?? '',
  ]);
  const usable = (result: ReleaseHistoryResult, now: number) =>
    typeof result.loadedAt === 'number' && Number.isFinite(result.loadedAt)
    && now >= result.loadedAt && now - result.loadedAt < HISTORY_RETAINED_MAX_AGE_MS;
  const remember = (key: string, result: ReleaseHistoryResult) => {
    const current = retained.get(key);
    if (current?.loadedAt !== undefined && result.loadedAt !== undefined
      && current.loadedAt > result.loadedAt) return;
    retained.delete(key);
    retained.set(key, result);
    if (retained.size > RETAINED_KEYS) retained.delete(retained.keys().next().value!);
  };
  // Both Next's background refresh and an expired idle-key foreground read
  // join the same source operation. Store before invoking the source.
  const refresh = (filters: ReleaseHistoryFilters): Promise<ReleaseHistoryResult> => {
    const key = keyOf(filters);
    const existing = pending.get(key);
    if (existing) return existing;
    const operation = Promise.resolve().then(async () => {
      try {
        const result = await admit(filters);
        const fresh = { ...result, loadedAt: Date.now(), refreshFailedAt: undefined };
        remember(key, fresh);
        return fresh;
      } catch (error) {
        const previous = retained.get(key);
        const now = Date.now();
        if (isHistoryTimeout(error)) {
          if (now >= nextFailureWarningAt) {
            nextFailureWarningAt = now + HISTORY_CACHE_SECONDS * 1000;
            console.warn('Catalog history budget expired, serving fallback');
          }
          // A rejected refresh leaves the shared entry untouched and eligible for retry.
          throw error;
        }
        // Never extend the age of retained results through repeated failures.
        if (!previous || !usable(previous, now)) throw error;
        if (now >= nextFailureWarningAt) {
          nextFailureWarningAt = now + HISTORY_CACHE_SECONDS * 1000;
          console.warn('Catalog history refresh failed, serving retained result', {
            ageSeconds: Math.floor((now - previous.loadedAt!) / 1000), budgetExpired: false,
          });
        }
        return { ...previous, refreshFailedAt: now };
      }
    }).finally(() => { if (pending.get(key) === operation) pending.delete(key); });
    pending.set(key, operation);
    return operation;
  };
  const cached = unstable_cache((filters: ReleaseHistoryFilters) => refresh(filters), ['catalog-release-history-v10'], {
    revalidate: HISTORY_CACHE_SECONDS,
  });
  const read = async (filters: ReleaseHistoryFilters) => {
    // Next serves stale data before its background refresh settles. Retaining
    // that served value lets this instance return it when the refresh fails.
    let result = await cached(filters);
    const key = keyOf(filters);
    // Next can keep serving a failed refresh through its renewed TTL and stale
    // fallback. Enforce source age on every read, including fresh cache hits.
    if (result.refreshFailedAt !== undefined && !usable(result, Date.now())) {
      throw new Error('Catalog history retained result expired');
    }
    if (result.refreshFailedAt === undefined && typeof result.loadedAt === 'number' && Number.isFinite(result.loadedAt)
      && Date.now() - result.loadedAt >= HISTORY_RETAINED_MAX_AGE_MS) {
      // An unmarked idle cache entry is not proof that its source is failing.
      // A fast background refresh may already have settled before cached()
      // returns its stale value; reuse that observation rather than reload.
      const fresh = retained.get(key);
      result = fresh && usable(fresh, Date.now()) && fresh.loadedAt! > result.loadedAt
        ? fresh : await refresh(filters);
    }
    if (result.refreshFailedAt !== undefined && !usable(result, Date.now())) {
      throw new Error('Catalog history retained result expired');
    }
    if (usable(result, Date.now())) {
      remember(key, result);
    }
    return result;
  };
  return async filters => {
    try {
      return await read(filters);
    } catch (error) {
      if (!isHistoryTimeout(error)) throw error;
      const previous = retained.get(keyOf(filters));
      const now = Date.now();
      return previous && usable(previous, now) ? { ...previous, refreshFailedAt: now } : null;
    }
  };
}
