// Shared by the standalone worker and the HTTP packager endpoint. A worker
// can disappear after Graph accepts activation but before it reports success.
export const unknownResult = 'WORKFLOW_RESULT_UNKNOWN';

type Checkpoint = {
  intune_app_id?: string | null;
  error_code?: string | null;
  error_details?: unknown;
};

export function validContentVersion(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

export function activationCheckpoint(appId: string, version: string) {
  return { error_code: unknownResult, error_details: { localActivationAppId: appId, localActivationVersion: version } };
}

export function pendingActivation(job: Checkpoint): string | undefined {
  const details = job.error_details;
  if (job.error_code !== unknownResult || !job.intune_app_id || !details || typeof details !== 'object' ||
      !('localActivationAppId' in details) || details.localActivationAppId !== job.intune_app_id ||
      !('localActivationVersion' in details) || !validContentVersion(details.localActivationVersion)) return;
  return details.localActivationVersion;
}
