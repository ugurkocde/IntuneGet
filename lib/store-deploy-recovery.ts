/**
 * Client-safe Store deployment failure helpers (#2237). No Graph or server imports.
 */

/** Every error code a failed Microsoft Store deployment records. */
export const STORE_DEPLOY_ERROR_CODES = [
  'STORE_APP_CREATE_FAILED',
  'STORE_APP_NOT_PUBLISHED',
  'STORE_APP_ASSIGN_FAILED',
  'STORE_APP_CATEGORY_FAILED',
  'STORE_APP_DEADLINE_EXCEEDED',
  'STORE_DEPLOY_FAILED',
] as const;

export type StoreDeployErrorCode = (typeof STORE_DEPLOY_ERROR_CODES)[number];

const STORE_CODES = new Set<string>(STORE_DEPLOY_ERROR_CODES);

/**
 * UI grouping category stored with the code: a Graph 401 or 403 read from a response is
 * permission, other Graph steps are intune_api, anything unexpected is system.
 */
export function storeDeployErrorCategory(
  code: StoreDeployErrorCode,
  graphStatus?: number
): 'permission' | 'intune_api' | 'system' {
  if (graphStatus === 401 || graphStatus === 403) return 'permission';
  return code === 'STORE_DEPLOY_FAILED' ? 'system' : 'intune_api';
}

/**
 * A Store deployment creates the Intune app first, so after any Store failure the app
 * may already exist and a retry would create a second one. The page shows the
 * recovery guidance for these codes instead of a retry button.
 */
export function storeFailureAllowsRetry(errorCode: string | null | undefined, appSource?: string | null): boolean {
  // Older Store failures and stale-job cleanup can leave no code, so the app source decides too.
  return appSource !== 'store' && !isStoreDeployErrorCode(errorCode);
}

export function isStoreDeployErrorCode(errorCode: string | null | undefined): boolean {
  return Boolean(errorCode) && STORE_CODES.has(errorCode as string);
}
