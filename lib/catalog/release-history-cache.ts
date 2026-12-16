import { unstable_cache } from 'next/cache';
import type { ReleaseHistoryFilters, ReleaseHistoryResult } from './release-history';

// Keep the existing five minute freshness and source request rate. A partial
// result is useful data with visible unavailable markers, not a failed refresh.
export const HISTORY_CACHE_SECONDS = 300;
export const HISTORY_RETAINED_MAX_AGE_MS = 30 * 60 * 1000;
const RETAINED_KEYS = 200;
const HISTORY_FALLBACK_RETRY_MS = 5_000;

type HistoryLoader = (filters: ReleaseHistoryFilters) => Promise<ReleaseHistoryResult>;
type HistoryRead = ReleaseHistoryResult | { retryAt: number };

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
  const retained = new Map<string, HistoryRead>();
  const pending = new Map<string, Promise<HistoryRead>>();
  let nextFailureWarningAt = -Infinity;
  const admit = createHistoryCacheLoader(load);
  const keyOf = (f: ReleaseHistoryFilters) => JSON.stringify([
    f.app ?? '', f.query, f.month, f.kind, f.page, f.from ?? '', f.to ?? '', f.architecture ?? '',
  ]);
  const usable = (result: ReleaseHistoryResult, now: number) =>
    typeof result.loadedAt === 'number' && Number.isFinite(result.loadedAt)
    && now >= result.loadedAt && now - result.loadedAt < HISTORY_RETAINED_MAX_AGE_MS;
  const remember = (key: string, result: HistoryRead) => {
    const current = retained.get(key);
    if (current && !('retryAt' in current) && !('retryAt' in result)
      && current.loadedAt !== undefined && result.loadedAt !== undefined
      && current.loadedAt > result.loadedAt) return;
    retained.delete(key);
    retained.set(key, result);
    if (retained.size > RETAINED_KEYS) retained.delete(retained.keys().next().value!);
  };
  // Both Next's background refresh and an expired idle-key foreground read
  // join the same source operation. Store before invoking the source.
  const refresh = (filters: ReleaseHistoryFilters): Promise<HistoryRead> => {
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
        const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
        const budgetExpired = cause instanceof Error && cause.name === 'TimeoutError';
        // Never extend the age of retained results through repeated failures.
        if (!previous || 'retryAt' in previous || !usable(previous, now)) {
          if (filters.page !== 1 || !budgetExpired || cause.message !== 'History budget expired') throw error;
          if (now >= nextFailureWarningAt) {
            nextFailureWarningAt = now + HISTORY_CACHE_SECONDS * 1000;
            console.warn('Catalog history budget expired, serving fallback');
          }
          // Resolve inside Next's cache callback so its background refresh does
          // not log a handled timeout as an error. This marker is not a result.
          const fallback = { retryAt: now + HISTORY_FALLBACK_RETRY_MS };
          remember(key, fallback);
          return fallback;
        }
        if (now >= nextFailureWarningAt) {
          nextFailureWarningAt = now + HISTORY_CACHE_SECONDS * 1000;
          console.warn('Catalog history refresh failed, serving retained result', {
            ageSeconds: Math.floor((now - previous.loadedAt!) / 1000), budgetExpired,
          });
        }
        return { ...previous, refreshFailedAt: now };
      }
    }).finally(() => { if (pending.get(key) === operation) pending.delete(key); });
    pending.set(key, operation);
    return operation;
  };
  const cached = unstable_cache((filters: ReleaseHistoryFilters) => refresh(filters), ['catalog-release-history-v9'], {
    revalidate: HISTORY_CACHE_SECONDS,
  });
  return async filters => {
    // Next serves stale data before its background refresh settles. Retaining
    // that served value lets this instance return it when the refresh fails.
    let result = await cached(filters);
    const key = keyOf(filters);
    if ('retryAt' in result) {
      const latest = retained.get(key) ?? result;
      const now = Date.now();
      if (!('retryAt' in latest) && usable(latest, now)) return latest;
      // Next's TTL also applies to the marker. Retry the source after a brief
      // delay and share the recovered result while the marker is still cached.
      if (now < Math.max(result.retryAt, 'retryAt' in latest ? latest.retryAt : 0)) return null;
      const retried = await refresh(filters);
      return 'retryAt' in retried ? null : retried;
    }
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
      result = fresh && !('retryAt' in fresh) && usable(fresh, Date.now()) && fresh.loadedAt! > result.loadedAt
        ? fresh : await refresh(filters);
      if ('retryAt' in result) return null;
    }
    if (result.refreshFailedAt !== undefined && !usable(result, Date.now())) {
      throw new Error('Catalog history retained result expired');
    }
    if (usable(result, Date.now())) {
      remember(key, result);
    }
    return result;
  };
}
