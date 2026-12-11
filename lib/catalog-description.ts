/**
 * Resolve the description sent to Intune for a Winget app (#2163).
 *
 * Callers that build a job from an item without a description (auto-updates,
 * cart items assembled from a search result) fill it from the same server-side
 * catalog the app pages read, before the generic "Deployed via IntuneGet"
 * fallback in buildIntuneAppDescription applies.
 */

import { getCatalogSource } from '@/lib/catalog';

/**
 * Catalog description for a Winget id, or undefined when the app has none or
 * the lookup fails. Never throws: a missing description must not block a deploy.
 */
export async function lookupCatalogDescription(wingetId: string): Promise<string | undefined> {
  try {
    const description = await getCatalogSource().getAppDescription(wingetId);
    return typeof description === 'string' && description.trim() ? description : undefined;
  } catch (error) {
    console.warn(
      `[catalog-description] Lookup failed for ${wingetId}:`,
      error instanceof Error ? error.message : 'unknown error'
    );
    return undefined;
  }
}

/**
 * Keep an explicit non-empty description unchanged; otherwise fall back to the
 * catalog description (undefined if there is none).
 */
export async function resolveDescription(
  wingetId: string,
  description: string | undefined
): Promise<string | undefined> {
  if (typeof description === 'string' && description.trim()) return description;
  return lookupCatalogDescription(wingetId);
}
