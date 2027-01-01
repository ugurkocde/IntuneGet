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

// Replace the activation marker before configuration. A recovered worker can
// verify publication but cannot infer which approvals or writes went through.
export type ConfigurationClaim = { version: string; token: string };

export function validConfigurationClaim(value: unknown): value is ConfigurationClaim {
  return !!value && typeof value === 'object' &&
    'version' in value && validContentVersion(value.version) &&
    'token' in value && typeof value.token === 'string' &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value.token);
}

export function configurationCheckpoint(appId: string, { version, token }: ConfigurationClaim) {
  return { error_code: unknownResult, error_details: {
    localConfigurationAppId: appId, localConfigurationVersion: version, localConfigurationToken: token,
  } };
}

export function pendingConfiguration(job: Checkpoint): ConfigurationClaim | undefined {
  const d = job.error_details;
  if (job.error_code !== unknownResult || !job.intune_app_id || !d || typeof d !== 'object' ||
      !('localConfigurationAppId' in d) || d.localConfigurationAppId !== job.intune_app_id ||
      !('localConfigurationVersion' in d) || !('localConfigurationToken' in d)) return;
  const claim = { version: d.localConfigurationVersion, token: d.localConfigurationToken };
  if (validConfigurationClaim(claim)) return claim;
}

export function ownsConfiguration(job: Checkpoint, claim: ConfigurationClaim): boolean {
  const saved = pendingConfiguration(job);
  return saved?.token === claim.token && saved.version === claim.version;
}

export function publicationVersion(job: Checkpoint) {
  return pendingConfiguration(job)?.version ?? pendingActivation(job);
}
