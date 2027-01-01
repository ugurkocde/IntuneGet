// Older direct workers take every queued job and reset stale packaging jobs.
// Keep an existing app in uploading throughout recovery. The reserved owner
// identifies a local checkpoint even if cleanup times it out before pickup.
export const recoveryOwner = '__intuneget_upload_recovery__';

export const waitingForRecovery = {
  status: 'uploading',
  packager_id: recoveryOwner,
  packager_heartbeat_at: null,
  claimed_at: null,
  packaging_started_at: null,
  status_message: 'Waiting for a packager that supports upload recovery.',
  progress_percent: 0,
};

export const ordinaryQueue = {
  status: 'queued',
  status_message: null,
  progress_percent: 0,
  packager_id: null,
  packager_heartbeat_at: null,
  claimed_at: null,
  packaging_started_at: null,
};

export const localUpload = { app_source: 'win32', github_run_id: null, callback_run_id: null };

export const availableJobs =
  'and(status.eq.queued,intune_app_id.is.null),' +
  `and(status.eq.uploading,packager_id.eq.${recoveryOwner},packager_heartbeat_at.is.null,` +
  'claimed_at.is.null,intune_app_id.not.is.null,app_source.eq.win32,github_run_id.is.null,callback_run_id.is.null)';

export function claimJob(packagerId: string, appId?: string | null) {
  const now = new Date().toISOString();
  const data = {
    status: appId ? 'uploading' : 'packaging',
    packager_id: packagerId,
    packager_heartbeat_at: now,
    claimed_at: now,
    packaging_started_at: now,
    ...(appId && { status_message: null }),
  };
  const conditions = {
    archived_at: null, cancelled_at: null,
    ...(appId ? {
      ...localUpload, status: 'uploading', intune_app_id: appId,
      packager_id: recoveryOwner, claimed_at: null, packager_heartbeat_at: null,
    } : { status: 'queued', intune_app_id: null }),
  };
  return { data, conditions };
}
