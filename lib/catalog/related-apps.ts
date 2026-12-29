import { unstable_cache } from 'next/cache';
import { getCatalogSource } from '@/lib/catalog';
import type { PopularPackagesResult } from './types';

const pending = new Map<string, {
  startedAt: number;
  read: Promise<PopularPackagesResult>;
}>();

function readCategory(category: string) {
  const existing = pending.get(category);
  // As with presentation reads, later pages must not inherit a stalled request.
  const startedAt = performance.now();
  if (existing && startedAt - existing.startedAt < 1000) return existing.read;

  const read = getCatalogSource().getPopularApps({
    category, limit: 7, offset: 0, sort: 'popular', skipCount: true,
  }).then(result => {
    // Reject inside the cache so a transient failure never becomes an empty hit.
    if (!result) throw new Error('Related apps unavailable');
    return result;
  }).finally(() => {
    if (pending.get(category)?.read === read) pending.delete(category);
  });
  pending.set(category, { startedAt, read });
  return read;
}

const cachedCategory = unstable_cache(readCategory, ['catalog-related-apps-v1'], {
  // Keep this at least as long as the app page's revalidate to avoid more frequent static regeneration.
  revalidate: 86400,
});

export function getRelatedApps(category: string) {
  // SQLite NOCASE folds only ASCII. Keep non-ASCII characters and LIKE patterns intact.
  return cachedCategory(category.replace(/[A-Z]/g, letter => letter.toLowerCase()));
}
