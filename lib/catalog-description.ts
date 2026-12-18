/**
 * Resolve the description sent to Intune for a Winget app (#2163).
 *
 * Callers that build a job from an item without a description (auto-updates,
 * cart items assembled from a search result) fill it from the same server-side
 * catalog the app pages read, before the generic "Deployed via IntuneGet"
 * fallback in buildIntuneAppDescription applies.
 *
 * A missing description must never block or slow a deploy: lookups run in
 * parallel under one short batch deadline, and every failure falls back to the
 * generic text.
 */

import { getCatalogSource } from '@/lib/catalog';
import { withWingetMarker } from '@/lib/intune-description';

/**
 * Total time a batch of catalog lookups may take before the deploy continues
 * with the generic description for the ids that have not answered.
 */
export const CATALOG_DESCRIPTION_BATCH_DEADLINE_MS = 2000;

/**
 * The only things logged about a failed lookup. No package id and no upstream
 * error text: both can carry tenant or infrastructure detail.
 */
const FAILURE_CATEGORY = {
  failed: 'catalog_description_lookup_failed',
  timeout: 'catalog_description_lookup_timeout',
} as const;

function logFailure(category: (typeof FAILURE_CATEGORY)[keyof typeof FAILURE_CATEGORY]): void {
  console.warn(`[catalog-description] ${category}`);
}

/** The fields of a cart item or policy that decide whether a lookup applies. */
export interface CatalogDescriptionSubject {
  /** Custom apps have no catalog entry. */
  sourceType?: string;
  /** Custom packages are also recognised by their "Custom." id prefix. */
  wingetId?: string;
  /** Same-app updates keep the payload of the app they update. */
  updateMode?: string;
}

/**
 * True for a user-supplied package: an explicit custom source type, or the
 * "Custom." id prefix the cart gives them. One rule for the package route and
 * the description lookup, so a custom id never reaches the catalog.
 */
export function isCustomPackage(item: { sourceType?: string; wingetId?: string }): boolean {
  return item.sourceType === 'custom'
    || (typeof item.wingetId === 'string' && item.wingetId.startsWith('Custom.'));
}

/** True when the description is missing and the item may have a catalog entry. */
export function needsCatalogDescription(
  description: string | undefined,
  subject: CatalogDescriptionSubject = {}
): boolean {
  if (typeof description === 'string' && description.trim()) return false;
  return !isCustomPackage(subject) && subject.updateMode !== 'sameApp';
}

/**
 * Catalog description for a Winget id (with the authoritative Winget marker
 * appended), or undefined when the app has none or the lookup fails. Never
 * throws. A genuine miss is quiet; a failed query is logged by category only
 * (and not at all once the batch deadline has aborted it, since the timeout is
 * already logged).
 */
export async function lookupCatalogDescription(
  wingetId: string,
  signal?: AbortSignal
): Promise<string | undefined> {
  try {
    const description = await getCatalogSource().getAppDescription(wingetId, { strict: true, signal });
    return typeof description === 'string' && description.trim()
      ? withWingetMarker(description, wingetId)
      : undefined;
  } catch {
    if (!signal?.aborted) logFailure(FAILURE_CATEGORY.failed);
    return undefined;
  }
}

/**
 * Look up several Winget ids at once. Distinct ids are queried in parallel and
 * the whole batch shares one deadline: ids that have not answered by then are
 * left out of the result (their lookups are aborted where the source supports
 * it) so the caller falls back to the generic text. Never throws.
 */
export async function resolveCatalogDescriptions(
  wingetIds: readonly string[],
  deadlineMs: number = CATALOG_DESCRIPTION_BATCH_DEADLINE_MS
): Promise<Map<string, string>> {
  const distinct = [...new Set(wingetIds)];
  const resolved = new Map<string, string>();
  if (!distinct.length) return resolved;

  const controller = new AbortController();
  let open = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), deadlineMs);
  });
  const lookups = Promise.all(distinct.map(async (wingetId) => {
    const description = await lookupCatalogDescription(wingetId, controller.signal);
    // A lookup that answers after the deadline must not change a returned result.
    if (open && description !== undefined) resolved.set(wingetId, description);
  })).then(() => 'done' as const);

  const outcome = await Promise.race([lookups, deadline]);
  clearTimeout(timer);
  open = false;
  if (outcome === 'timeout') {
    controller.abort();
    logFailure(FAILURE_CATEGORY.timeout);
  }
  return new Map(resolved);
}

/**
 * Keep an explicit non-empty description unchanged; otherwise fall back to the
 * catalog description (undefined if there is none, the item is not eligible, or
 * the lookup fails or times out).
 *
 * A caller that resolved a whole batch up front (the cron pass) hands the map
 * in as `prefetched`; its answer, including a miss, is final and no further
 * lookup (and no further deadline) is started for this item.
 */
export async function resolveDescription(
  wingetId: string,
  description: string | undefined,
  subject: CatalogDescriptionSubject = {},
  prefetched?: ReadonlyMap<string, string>
): Promise<string | undefined> {
  if (typeof description === 'string' && description.trim()) return description;
  if (!needsCatalogDescription(description, { ...subject, wingetId })) return undefined;
  if (prefetched) return prefetched.get(wingetId);
  return (await resolveCatalogDescriptions([wingetId])).get(wingetId);
}
