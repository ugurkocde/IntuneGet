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
  'STORE_DEPLOY_OUTCOME_UNKNOWN',
] as const;

export type StoreDeployErrorCode = (typeof STORE_DEPLOY_ERROR_CODES)[number];

const STORE_CODES = new Set<string>(STORE_DEPLOY_ERROR_CODES);

const STORE_DEPLOY_USER_MESSAGES: Record<StoreDeployErrorCode, string> = {
  STORE_APP_CREATE_FAILED: 'Intune did not confirm that the Microsoft Store app was created. It may already exist in Intune, so check Deployments before deploying it again.',
  STORE_APP_NOT_PUBLISHED: 'The Microsoft Store app was created in Intune but was not ready to be assigned in time. Check it in Deployments before deploying it again.',
  STORE_APP_ASSIGN_FAILED: 'The Microsoft Store app was created in Intune but its assignments could not be applied. Check it in Deployments before deploying it again.',
  STORE_APP_CATEGORY_FAILED: 'The Microsoft Store app was created in Intune but its categories could not be applied. Check it in Deployments before deploying it again.',
  STORE_APP_DEADLINE_EXCEEDED: 'The Microsoft Store deployment ran out of time and the outcome in Intune could not be confirmed. Check Deployments before deploying it again.',
  STORE_DEPLOY_FAILED: 'The Microsoft Store deployment failed and the outcome in Intune could not be confirmed. Check Deployments before deploying it again.',
  STORE_DEPLOY_OUTCOME_UNKNOWN: 'The Microsoft Store deployment stopped before IntuneGet recorded its result, so the app may already exist in Intune. Check Deployments before deploying it again.',
};

/** Customer-facing text for a Store failure. Fixed per code so no Graph body or tenant detail is ever shown or saved. */
export function storeDeployUserMessage(code: StoreDeployErrorCode): string {
  return STORE_DEPLOY_USER_MESSAGES[code];
}

/** Shown when no Graph token could be acquired for a Store deployment. Nothing was created in Intune. */
export const STORE_TOKEN_FAILURE_MESSAGE =
  'Could not get access to your Intune tenant. Check that IntuneGet has admin consent, then try again.';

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

/** Response code when the server refuses a repeat Store deployment (#2245). */
export const STORE_REPEAT_BLOCKED_CODE = 'STORE_REPEAT_BLOCKED';

/** Response code when the repeat check itself failed before anything was dispatched (#2245). */
export const STORE_REPEAT_CHECK_UNAVAILABLE_CODE = 'STORE_REPEAT_CHECK_UNAVAILABLE';

/**
 * A Store job blocks a repeat only while it is younger than this. Only the job owner can dismiss
 * it, so without a bound a block could last forever for the other users of the tenant.
 */
export const STORE_REPEAT_BLOCK_WINDOW_MS = 24 * 60 * 60 * 1000;

/** ISO timestamp of the oldest job creation time that still blocks a repeat. */
export function storeRepeatBlockCutoff(now: number = Date.now()): string {
  return new Date(now - STORE_REPEAT_BLOCK_WINDOW_MS).toISOString();
}

/** Fixed customer text for a refused repeat. It never carries job, tenant or Graph detail. */
export const STORE_REPEAT_BLOCKED_MESSAGE =
  'An earlier Microsoft Store deployment of this app for your tenant is unresolved, so the app may already exist in Intune. Check it in Deployments and dismiss the earlier attempt there before deploying it again.';

/** Fixed text when someone tries to cancel a Store deployment that is still running. */
export const STORE_CANCEL_IN_PROGRESS_MESSAGE =
  'A Microsoft Store deployment in progress cannot be cancelled. Wait for it to finish, then check Deployments.';

/** Job status while a Store deployment is still running. */
export const STORE_JOB_IN_PROGRESS_STATUS = 'uploading';

/** Failure codes raised after the create call may have written the app, or whose outcome is unknown. */
export const STORE_POST_CREATE_FAILURE_CODES: readonly StoreDeployErrorCode[] = [
  'STORE_APP_NOT_PUBLISHED',
  'STORE_APP_ASSIGN_FAILED',
  'STORE_APP_CATEGORY_FAILED',
  'STORE_APP_DEADLINE_EXCEEDED',
  'STORE_DEPLOY_FAILED',
  'STORE_DEPLOY_OUTCOME_UNKNOWN',
];

/**
 * Columns for a Store job that stale-job healing or the cleanup cron fails without a terminal
 * code. The request may have ended after Graph created the app, so the outcome is unknown and the
 * job keeps blocking a repeat until it is dismissed. Other jobs get no extra columns.
 */
export function storeStaleJobFailureFields(job: { app_source?: string | null; error_code?: string | null }): {
  error_code?: StoreDeployErrorCode;
  error_category?: 'permission' | 'intune_api' | 'system';
  error_message?: string;
} {
  if (job.app_source !== 'store' || job.error_code) return {};
  const code: StoreDeployErrorCode = 'STORE_DEPLOY_OUTCOME_UNKNOWN';
  return {
    error_code: code,
    error_category: storeDeployErrorCategory(code),
    error_message: storeDeployUserMessage(code),
  };
}

/**
 * The single Store app id for a cart item, or null when the submitted wingetId and
 * packageIdentifier are missing, are not the same id after trimming and upper casing, or are not
 * alphanumeric. The repeat guard, the job record and the Graph payload all use this one value.
 */
export const STORE_ID_PATTERN = /^[A-Z0-9]+$/;

export function canonicalStoreId(wingetId: unknown, packageIdentifier: unknown): string | null {
  if (typeof wingetId !== 'string' || typeof packageIdentifier !== 'string') return null;
  const id = wingetId.trim().toUpperCase();
  return STORE_ID_PATTERN.test(id) && id === packageIdentifier.trim().toUpperCase() ? id : null;
}

/** Fixed customer text when a Store item does not name one consistent Store app id. */
export const STORE_ID_MISMATCH_MESSAGE =
  'The Microsoft Store app id in this request is missing or inconsistent. Remove the app from the cart, add it again and retry.';

/**
 * True when an earlier Store job leaves the Intune app possibly present: it is still running,
 * or it failed after the create step or with an unknown outcome. A create call that Graph
 * rejected with 401 or 403 is stored as category permission and wrote nothing, so it stays retryable.
 */
export function storeJobBlocksRepeat(job: {
  status?: string | null;
  error_code?: string | null;
  error_category?: string | null;
  created_at?: string | null;
}, now: number = Date.now()): boolean {
  // Only the job owner can dismiss a blocked job, so an old one stops blocking by itself.
  if (job.created_at && new Date(job.created_at).getTime() < now - STORE_REPEAT_BLOCK_WINDOW_MS) return false;
  if (job.status === STORE_JOB_IN_PROGRESS_STATUS) return true;
  if (job.status !== 'failed') return false;
  if ((STORE_POST_CREATE_FAILURE_CODES as readonly string[]).includes(job.error_code ?? '')) return true;
  return job.error_code === 'STORE_APP_CREATE_FAILED' && job.error_category !== 'permission';
}
