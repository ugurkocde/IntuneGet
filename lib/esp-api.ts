/**
 * Enrollment Status Page (ESP) Profile API
 * Manages ESP profiles via Microsoft Graph API (beta)
 *
 * Important: The Intune backend requires the FULL profile object in PATCH
 * requests, not just the changed fields. We GET the complete profile first,
 * modify the needed fields, and send everything back.
 */

import { withEspLease } from './esp-profile-lease';
import type { EspProfileSummary } from '@/types/esp';
import { fetchWithRetry } from '@/lib/intune/graph-client';

const GRAPH_API_BASE = 'https://graph.microsoft.com/beta';

export class EspProfileListError extends Error {
  constructor(public readonly status: number, message = `Failed to list device enrollment configurations (${status})`) {
    super(message);
    this.name = 'EspProfileListError';
  }
}

export class EspProfilePermissionError extends EspProfileListError {
  constructor() {
    super(403, "Intune denied access to Enrollment Status Page profiles. Check that IntuneGet's existing DeviceManagementServiceConfig.ReadWrite.All admin consent is still in place and that the tenant has an active Intune license.");
    this.name = 'EspProfilePermissionError';
  }
}

interface EspProfileConfig {
  '@odata.type': string;
  id: string;
  displayName: string;
  description: string;
  showInstallationProgress: boolean;
  blockDeviceSetupRetryByUser: boolean;
  allowDeviceResetOnInstallFailure: boolean;
  allowLogCollectionOnInstallFailure: boolean;
  customErrorMessage: string;
  installProgressTimeoutInMinutes: number;
  allowDeviceUseOnInstallFailure: boolean;
  selectedMobileAppIds: string[];
  allowNonBlockingAppInstallation: boolean;
  installQualityUpdates: boolean;
  trackInstallProgressForAutopilotOnly: boolean;
  disableUserStatusTrackingAfterFirstUser: boolean;
  roleScopeTagIds: string[];
  [key: string]: unknown;
}

interface DeviceEnrollmentConfiguration {
  id: string;
  displayName: string;
  description?: string;
  '@odata.type': string;
  selectedMobileAppIds?: string[];
}

interface GraphApiListResponse<T> {
  value: T[];
}

/**
 * List all ESP profiles (windows10EnrollmentCompletionPageConfiguration) in the tenant.
 * Note: selectedMobileAppIds is not requested in the list call because the Graph beta
 * API does not reliably return it via $select on the collection endpoint. The count
 * shown in the UI is an approximation; the individual GET (used at PATCH time) is
 * the authoritative source.
 */
export async function listEspProfiles(
  accessToken: string
): Promise<EspProfileSummary[]> {
  const url = new URL(
    `${GRAPH_API_BASE}/deviceManagement/deviceEnrollmentConfigurations`
  );
  url.searchParams.set('$select', 'id,displayName,description');

  let response: Response;
  try {
    response = await fetchWithRetry(
      url.toString(),
      { headers: { Authorization: `Bearer ${accessToken}` } },
      1,
      undefined,
      { maxDelayMs: 3000, retryFetchErrors: false, retryRequestTimeoutMs: 3000 }
    );
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new EspProfileListError(504);
    }
    throw error;
  }

  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 403) throw new EspProfilePermissionError();
    throw new EspProfileListError(response.status);
  }

  const data: GraphApiListResponse<DeviceEnrollmentConfiguration> =
    await response.json();

  return (data.value || [])
    .filter(
      (config) =>
        config['@odata.type'] ===
        '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration'
    )
    .map((config) => ({
      id: config.id,
      displayName: config.displayName,
      description: config.description,
      selectedAppCount: config.selectedMobileAppIds?.length || 0,
    }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}

/**
 * Get a single ESP profile with its full configuration.
 * Returns the raw profile object so it can be modified and sent back
 * in a PATCH (Intune requires the full object, not partial updates).
 */
export async function getEspProfile(
  accessToken: string,
  profileId: string,
  signal?: AbortSignal
): Promise<EspProfileConfig> {
  const response = await fetch(
    `${GRAPH_API_BASE}/deviceManagement/deviceEnrollmentConfigurations/${profileId}`,
    {
      signal,
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    }
  );

  if (!response.ok) {
    throw new Error(`Failed to get ESP profile ${profileId}`);
  }

  const profile = await response.json();
  // Graph can explicitly return null for an empty list. An omitted or malformed
  // list cannot establish which apps a full-profile PATCH must preserve.
  const members: unknown = profile?.selectedMobileAppIds;
  if (members === null) return { ...profile, selectedMobileAppIds: [] };
  if (!Array.isArray(members) || !members.every(id => typeof id === 'string')) {
    throw new Error('Could not verify ESP profile membership');
  }
  return profile;
}

/**
 * Fields that should not be sent back in PATCH requests.
 * These are read-only or server-managed properties.
 */
const READ_ONLY_FIELDS = [
  'id',
  'createdDateTime',
  'lastModifiedDateTime',
  'version',
  'priority',
  'deviceEnrollmentConfigurationType',
  '@odata.context',
];

// Coalesce simultaneous additions. Later arrivals acquire their own lease and read
// the previous writer's verified membership, including across server processes.
const pending = new Map<string, { ids: Set<string>; result: Promise<Set<string>> }>();

export async function addAppToEspProfile(
  accessToken: string,
  profileId: string,
  appId: string,
  tenantId?: string
): Promise<{ alreadyAdded: boolean }> {
  if (!tenantId) throw new Error('ESP profile updates require a tenant');
  const key = JSON.stringify([tenantId.toLowerCase(), profileId.toLowerCase()]);
  let batch = pending.get(key);
  if (!batch) {
    const ids = new Set<string>();
    const result = Promise.resolve().then(() => {
      pending.delete(key);
      return withEspLease(key, (signal, setWritePending) =>
        updateProfile(accessToken, profileId, ids, signal, setWritePending));
    });
    batch = { ids, result };
    pending.set(key, batch);
  }
  batch.ids.add(appId);
  return { alreadyAdded: (await batch.result).has(appId) };
}

async function updateProfile(
  accessToken: string, profileId: string, ids: Set<string>, signal: AbortSignal,
  setWritePending: (pending: boolean) => void
) {
  const profile = await getEspProfile(accessToken, profileId, signal);
  const original = new Set(profile.selectedMobileAppIds);
  const expected = [...new Set([...original, ...ids])];
  if (expected.length === original.size) return original;

  // Build the full PATCH body from the current profile
  const patchBody: Record<string, unknown> = { ...profile };

  // Remove read-only fields
  for (const field of READ_ONLY_FIELDS) {
    delete patchBody[field];
  }

  // Update selectedMobileAppIds with the new app
  patchBody.selectedMobileAppIds = expected;

  // Enable showInstallationProgress if it's off (required for blocking apps)
  if (!profile.showInstallationProgress) {
    patchBody.showInstallationProgress = true;
  }

  setWritePending(true);
  const patchResponse = await fetch(
    `${GRAPH_API_BASE}/deviceManagement/deviceEnrollmentConfigurations/${profileId}`,
    {
      method: 'PATCH',
      signal,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(patchBody),
    }
  );

  if (!patchResponse.ok) {
    // A client rejection is conclusive. Timeouts and server errors can leave a write in flight.
    if (patchResponse.status >= 400 && patchResponse.status < 500 && patchResponse.status !== 408) {
      setWritePending(false);
    }
    const errorBody = await patchResponse.text().catch(() => '');
    if (patchResponse.status === 403) {
      throw new Error(
        `Missing permission to update ESP profiles. Ensure the app registration has the DeviceManagementServiceConfig.ReadWrite.All permission with admin consent granted.`
      );
    }
    if (patchResponse.status === 400) {
      throw new Error(
        `Failed to add app to ESP profile (400 Bad Request). Details: ${errorBody}`
      );
    }
    throw new Error(
      `Failed to update ESP profile ${profileId} (${patchResponse.status}): ${errorBody}`
    );
  }

  const verified = await getEspProfile(accessToken, profileId, signal);
  if (!expected.every(id => verified.selectedMobileAppIds.includes(id))) {
    throw new Error('Could not verify ESP profile membership');
  }
  setWritePending(false);
  return original;
}
