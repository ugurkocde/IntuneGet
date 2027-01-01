/**
 * Microsoft Store App Deployment
 * Deploys Store apps to Intune via Graph API winGetApp resource type.
 * Single API call - no packaging, no .intunewin, no GitHub Actions.
 */

import type { StoreCartItem, PackageAssignment, IntuneAppCategorySelection } from '@/types/upload';
import type { EspProfileSelection } from '@/types/esp';
import { addAppToEspProfile } from '@/lib/esp-api';
import { fetchIconAsBase64 } from '@/lib/intune-icon';
import { resolveIntuneDisplayName } from '@/lib/intune-display-name';
import { storeDeployErrorCategory, storeDeployUserMessage, type StoreDeployErrorCode } from '@/lib/store-deploy-recovery';
import { logValue } from '@/lib/server-log';
import { assertAssignmentFilters } from '@/packager/src/assignment-filter';

export type { StoreDeployErrorCode } from '@/lib/store-deploy-recovery';

const GRAPH_BETA = 'https://graph.microsoft.com/beta';

const PUBLISH_WAIT_TIMEOUT_MS = 150_000;
const PUBLISH_POLL_INTERVAL_MS = 3_000;
const ASSIGN_RETRY_INTERVAL_MS = 5_000;
const ASSIGNMENT_READ_ATTEMPTS = 3;
const ASSIGNMENT_READ_INTERVAL_MS = 1_000;
const TOTAL_PUBLISH_BUDGET_MS = 200_000;
/** Time kept back from the publish wait so the first assign call still fits before the deadline. */
const ASSIGN_CALL_RESERVE_MS = 10_000;

// Graph rejects /assign with this message while the app is still publishing (#2231).
const NOT_PUBLISHED_MESSAGE = /\bpublishingstate\s+is\s+not\s+['"]?published\b/i;

export interface StoreDeployOptions {
  tenantId?: string;
  /**
   * Absolute epoch ms by which the publish wait and assign retries must stop.
   * The caller sets it from its own request start so the whole invocation fits its time limit.
   */
  deadline?: number;
}

/** True only for Graph's "PublishingState is not Published" 400, read from error.message. */
export function isNotPublishedError(status: number, body: string): boolean {
  if (status !== 400) return false;
  let message: unknown;
  try {
    message = JSON.parse(body)?.error?.message;
  } catch {
    return false;
  }
  return typeof message === 'string' && NOT_PUBLISHED_MESSAGE.test(message);
}

/**
 * The only Store deploy log line (#2245). It carries the Store app id, a short step code and an
 * HTTP status when one was received. Graph bodies, tenant ids, user names, emails, Intune object
 * ids, tokens and exception text are never passed in.
 */
function logStoreDeployIssue(
  level: 'warn' | 'error',
  storeAppId: string,
  code: string,
  httpStatus?: number
): void {
  console[level](`[Store deploy] ${code} for ${logValue(storeAppId, 64)} (status: ${httpStatus ?? 'none'})`);
}

function remainingMs(deadline: number): number {
  return deadline - Date.now();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class StoreDeployError extends Error {
  readonly code: StoreDeployErrorCode;
  /** HTTP status of the Graph response that caused the failure, when one was received. */
  readonly graphStatus?: number;

  constructor(code: StoreDeployErrorCode, message: string, graphStatus?: number) {
    super(message);
    this.name = 'StoreDeployError';
    this.code = code;
    this.graphStatus = graphStatus;
  }
}

/** The error code to store for any error thrown by deployStoreApp. */
export function storeDeployErrorCode(error: unknown): StoreDeployErrorCode {
  return error instanceof StoreDeployError ? error.code : 'STORE_DEPLOY_FAILED';
}

/** Columns written on a Store job whose deployment threw (#2237). */
export function storeDeployFailureFields(error: unknown): {
  error_code: StoreDeployErrorCode;
  error_category: 'permission' | 'intune_api' | 'system';
  error_message: string;
} {
  const code = storeDeployErrorCode(error);
  return {
    error_code: code,
    error_category: storeDeployErrorCategory(code, error instanceof StoreDeployError ? error.graphStatus : undefined),
    // Fixed text per code: the exception message may carry upstream detail and is never saved.
    error_message: storeDeployUserMessage(code),
  };
}

export interface StoreDeployResult {
  intuneAppId: string;
  intuneAppUrl: string;
  /** Partial success notes shown with the deployed app, such as an ESP profile that was not updated. */
  warnings?: string[];
}

/**
 * Deploy a Microsoft Store app to Intune via Graph API.
 * Creates a winGetApp, then applies assignments and categories.
 */
export async function deployStoreApp(
  item: StoreCartItem,
  accessToken: string,
  options: StoreDeployOptions = {}
): Promise<StoreDeployResult> {
  assertAssignmentFilters(item.assignments);
  // Fetch icon as base64 if we have a Store CDN URL
  const largeIcon = await fetchIconAsBase64(item.iconPath);

  // Step 1: Create the winGetApp
  const appBody: Record<string, unknown> = {
    '@odata.type': '#microsoft.graph.winGetApp',
    displayName: resolveIntuneDisplayName(item),
    description: item.description || `Deployed via IntuneGet from Microsoft Store: ${item.packageIdentifier}\nSource: IntuneGet.com`,
    publisher: item.publisher,
    packageIdentifier: item.packageIdentifier,
    installExperience: {
      runAsAccount: item.installExperience,
    },
  };

  if (largeIcon) {
    appBody.largeIcon = largeIcon;
  }

  let createResponse: Response;
  try {
    createResponse = await graphPost(
      '/deviceAppManagement/mobileApps',
      appBody,
      accessToken
    );
  } catch {
    throw new StoreDeployError('STORE_APP_CREATE_FAILED', 'Failed to create Store app');
  }

  // Graph response bodies can carry tenant details, so they are never read into an exception.
  if (!createResponse.ok) {
    throw new StoreDeployError(
      'STORE_APP_CREATE_FAILED',
      `Failed to create Store app (${createResponse.status})`,
      createResponse.status
    );
  }

  let appData: { id?: unknown } | null;
  try {
    appData = await createResponse.json();
  } catch {
    throw new StoreDeployError('STORE_APP_CREATE_FAILED', 'Failed to read the created Store app');
  }
  // Without an id the app may still exist in Intune; never report success or assign blindly.
  if (!appData || typeof appData.id !== 'string' || appData.id.trim().length === 0) {
    throw new StoreDeployError(
      'STORE_APP_CREATE_FAILED',
      `Intune accepted the Store app request (${createResponse.status}) but returned no app id`
    );
  }
  const intuneAppId: string = appData.id;
  const intuneAppUrl = `https://intune.microsoft.com/#view/Microsoft_Intune_Apps/SettingsMenu/~/0/appId/${intuneAppId}`;

  // Step 2: Wait for the app to finish publishing before assigning
  // Intune winGetApp goes through a publishing phase after creation
  const needsWait = (item.assignments && item.assignments.length > 0) ||
                    (item.categories && item.categories.length > 0);
  // Publish wait plus assign retries share one budget, capped by the caller's request deadline.
  const deadline = Math.min(
    Date.now() + TOTAL_PUBLISH_BUDGET_MS,
    options.deadline ?? Number.POSITIVE_INFINITY
  );
  if (needsWait) {
    await waitForPublished(
      intuneAppId,
      accessToken,
      Math.min(deadline - ASSIGN_CALL_RESERVE_MS, Date.now() + PUBLISH_WAIT_TIMEOUT_MS),
      item.wingetId
    );
  }

  // Step 3: Apply assignments (if any)
  const assignedRequired = item.assignments?.length
    ? await applyStoreAssignments(intuneAppId, item.assignments, accessToken, deadline)
    : false;

  // Step 4: Apply categories (if any)
  if (item.categories && item.categories.length > 0) {
    await applyStoreCategories(intuneAppId, item.categories, accessToken);
  }

  // Step 5: Apply ESP profiles (if any) -- non-fatal to avoid orphaning the already-created app
  const warnings: string[] = [];
  if (item.espProfiles && item.espProfiles.length > 0) {
    try {
      if (!assignedRequired || !await applyEspProfiles(intuneAppId, item.espProfiles, accessToken, deadline, options.tenantId)) {
        logStoreDeployIssue('warn', item.wingetId, 'STORE_ESP_REQUIRED_UNCONFIRMED');
        warnings.push('The app was deployed, but IntuneGet skipped one or more Enrollment Status Page profiles because it could not confirm a required assignment. Check the assignments in Intune.');
      }
    } catch {
      // The exception can carry a Graph response body, so nothing from it is logged.
      logStoreDeployIssue('error', item.wingetId, 'STORE_ESP_PROFILE_FAILED');
      warnings.push('The app was deployed, but IntuneGet could not confirm that it was added to the selected Enrollment Status Page profiles. Check the profiles in Intune.');
    }
  }

  return warnings.length > 0 ? { intuneAppId, intuneAppUrl, warnings } : { intuneAppId, intuneAppUrl };
}

/**
 * Return whether the accepted Graph payload included a required assignment.
 */
async function applyStoreAssignments(
  appId: string,
  assignments: PackageAssignment[],
  accessToken: string,
  deadline: number
): Promise<boolean> {
  const graphAssignments = assignments
    .map((assignment) => {
      let target: Record<string, unknown>;

      switch (assignment.type) {
        case 'allUsers':
          target = { '@odata.type': '#microsoft.graph.allLicensedUsersAssignmentTarget' };
          break;
        case 'allDevices':
          target = { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' };
          break;
        case 'group':
          if (!assignment.groupId) return null;
          target = { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: assignment.groupId };
          break;
        case 'exclusionGroup':
          if (!assignment.groupId) return null;
          target = { '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget', groupId: assignment.groupId };
          break;
        default:
          return null;
      }

      // Add filter if configured
      if (assignment.filterId) {
        target.deviceAndAppManagementAssignmentFilterId = assignment.filterId;
        target.deviceAndAppManagementAssignmentFilterType = assignment.filterType || 'include';
      }

      // Map updateOnly to required (same as Win32 path)
      const intent = assignment.intent === 'updateOnly' ? 'required' : assignment.intent;

      const graphAssignment: Record<string, unknown> = {
        '@odata.type': '#microsoft.graph.mobileAppAssignment',
        intent,
        target,
        settings: {
          '@odata.type': '#microsoft.graph.winGetAppAssignmentSettings',
          // winGetAppAssignmentSettings has no deliveryOptimizationPriority field,
          // so only the notification preference carries over for Store apps.
          notifications: assignment.notifications ?? 'showAll',
          installTimeSettings: null,
          restartSettings: null,
        },
      };

      // Exclusion assignments do not support settings
      if (assignment.type === 'exclusionGroup') {
        delete graphAssignment.settings;
      }

      return graphAssignment;
    })
    .filter(Boolean);

  if (graphAssignments.length === 0) return false;

  // Every attempt starts only before the deadline and is aborted at it.
  let lastError = 'the publish deadline passed before the app could be assigned';
  // Only a PublishingState 400 from Graph is evidence that the app was not published yet.
  let lastCode: StoreDeployErrorCode = 'STORE_APP_DEADLINE_EXCEEDED';
  while (true) {
    const remaining = remainingMs(deadline);
    if (remaining <= 0) {
      throw new StoreDeployError(lastCode, `Failed to assign Store app: ${lastError}`);
    }
    const signal = AbortSignal.timeout(remaining);
    let response: Response;
    try {
      response = await graphPost(
        `/deviceAppManagement/mobileApps/${appId}/assign`,
        { mobileAppAssignments: graphAssignments },
        accessToken,
        signal
      );
    } catch {
      if (signal.aborted) {
        // Graph may have applied the assignments before the abort.
        throw new StoreDeployError(
          'STORE_APP_DEADLINE_EXCEEDED',
          'Failed to assign Store app: the deadline passed during the assign call and the outcome could not be confirmed'
        );
      }
      throw new StoreDeployError('STORE_APP_ASSIGN_FAILED', 'Failed to assign Store app');
    }

    if (response.ok) return graphAssignments.some(isRequiredInclusion);

    // The body is read only to recognize the publishing state 400. It is never kept in a message.
    const errorBody = await response.text().catch(() => '');
    lastError = `Graph returned ${response.status}`;
    const notPublished = isNotPublishedError(response.status, errorBody);
    lastCode = notPublished ? 'STORE_APP_NOT_PUBLISHED' : 'STORE_APP_ASSIGN_FAILED';
    // Graph can still report the app as unpublished after the wait; retry within the budget.
    if (
      !notPublished ||
      remainingMs(deadline) < ASSIGN_RETRY_INTERVAL_MS + ASSIGN_CALL_RESERVE_MS
    ) {
      throw new StoreDeployError(lastCode, `Failed to assign Store app (${response.status})`, response.status);
    }
    await sleep(ASSIGN_RETRY_INTERVAL_MS);
  }
}

/**
 * Apply categories to a Store app.
 */
async function applyStoreCategories(
  appId: string,
  categories: IntuneAppCategorySelection[],
  accessToken: string
): Promise<void> {
  for (const category of categories) {
    let response: Response;
    try {
      response = await graphPost(
        `/deviceAppManagement/mobileApps/${appId}/categories/$ref`,
        {
          '@odata.id': `${GRAPH_BETA}/deviceAppManagement/mobileAppCategories/${category.id}`,
        },
        accessToken
      );
    } catch {
      throw new StoreDeployError('STORE_APP_CATEGORY_FAILED', 'Failed to apply a category');
    }

    if (!response.ok) {
      throw new StoreDeployError(
        'STORE_APP_CATEGORY_FAILED',
        `Failed to apply a category (${response.status})`,
        response.status
      );
    }
  }
}

/**
 * Poll until the winGetApp's publishingState becomes 'published'.
 * Intune needs a few seconds after creation before the app is ready for assignments.
 */
async function waitForPublished(
  appId: string,
  accessToken: string,
  deadline: number,
  storeAppId: string,
  intervalMs: number = PUBLISH_POLL_INTERVAL_MS
): Promise<void> {
  // Each poll starts only before the deadline and is aborted at it, including the body read.
  while (remainingMs(deadline) > 0) {
    try {
      const response = await graphGet(
        `/deviceAppManagement/mobileApps/${appId}?$select=id,publishingState`,
        accessToken,
        AbortSignal.timeout(Math.max(remainingMs(deadline), 1))
      );

      if (response.ok) {
        const data = await response.json();
        if (data.publishingState === 'published') {
          return;
        }
      }
    } catch {
      // A poll cut off at the deadline or a network blip is not fatal; assignment decides.
      logStoreDeployIssue('warn', storeAppId, 'STORE_PUBLISH_POLL_FAILED');
    }

    if (remainingMs(deadline) <= intervalMs) break;
    await sleep(intervalMs);
  }

  // Continue anyway after timeout - assignment is retried if Graph still reports it unpublished
  logStoreDeployIssue('warn', storeAppId, 'STORE_APP_NOT_PUBLISHED');
}

function isRequiredInclusion(row: unknown): boolean {
  const assignment = row as { intent?: unknown; target?: { '@odata.type'?: unknown; groupId?: unknown } } | null;
  if (assignment?.intent !== 'required') return false;
  const target = assignment.target;
  switch (target?.['@odata.type']) {
    case '#microsoft.graph.allLicensedUsersAssignmentTarget':
    case '#microsoft.graph.allDevicesAssignmentTarget':
      return true;
    case '#microsoft.graph.groupAssignmentTarget':
      return typeof target.groupId === 'string' && target.groupId.trim().length > 0;
    default:
      return false;
  }
}

function isCompleteAssignment(row: unknown): boolean {
  const assignment = row as { intent?: unknown; target?: { '@odata.type'?: unknown; groupId?: unknown } } | null;
  const type = assignment?.target?.['@odata.type'];
  if (typeof assignment?.intent !== 'string' || !assignment.intent.trim() || typeof type !== 'string' || !type.trim()) return false;
  if (type === '#microsoft.graph.groupAssignmentTarget' || type === '#microsoft.graph.exclusionGroupAssignmentTarget') {
    const groupId = assignment.target?.groupId;
    return typeof groupId === 'string' && groupId.trim().length > 0;
  }
  return true;
}

/** Graph can briefly return stale assignments after /assign. Retry only complete reads. */
async function confirmRequiredAssignment(appId: string, accessToken: string, deadline: number): Promise<boolean> {
  for (let attempt = 1; attempt <= ASSIGNMENT_READ_ATTEMPTS; attempt++) {
    const remaining = remainingMs(deadline);
    if (remaining <= 0) return false;
    const response = await graphGet(
      `/deviceAppManagement/mobileApps/${appId}/assignments?$select=intent,target`,
      accessToken,
      AbortSignal.timeout(remaining)
    );
    if (response.status !== 200) return false;
    const data = await response.json();
    if (!Array.isArray(data?.value) || '@odata.nextLink' in data || !data.value.every(isCompleteAssignment)) return false;
    if (data.value.some(isRequiredInclusion)) return true;
    if (attempt === ASSIGNMENT_READ_ATTEMPTS || remainingMs(deadline) <= ASSIGNMENT_READ_INTERVAL_MS) break;
    await sleep(ASSIGNMENT_READ_INTERVAL_MS);
  }
  return false;
}

/** Recheck before each profile in case assignments changed since /assign. */
async function applyEspProfiles(
  appId: string,
  espProfiles: EspProfileSelection[],
  accessToken: string,
  deadline: number,
  tenantId?: string
): Promise<boolean> {
  for (const profile of espProfiles) {
    if (!await confirmRequiredAssignment(appId, accessToken, deadline) || remainingMs(deadline) <= 0) return false;
    await addAppToEspProfile(accessToken, profile.id, appId, tenantId);
  }
  return true;
}

async function graphGet(
  path: string,
  accessToken: string,
  signal?: AbortSignal
): Promise<Response> {
  return fetch(`${GRAPH_BETA}${path}`, {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
    },
    signal,
  });
}

async function graphPost(
  path: string,
  body: Record<string, unknown>,
  accessToken: string,
  signal?: AbortSignal
): Promise<Response> {
  return fetch(`${GRAPH_BETA}${path}`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal,
  });
}
