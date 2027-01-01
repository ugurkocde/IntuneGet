import type { PackagingJob } from './db/types';
import type { PackageCallback } from './package-callback';

export function infrastructureRetryPatch(runId: string, message: string, now: string) {
  return {
    status: 'awaiting_qa', status_message: message, infrastructure_retry_count: 1,
    infrastructure_retry_run_id: runId, github_run_id: null, github_run_url: null, callback_run_id: null,
    packaging_started_at: null, progress_percent: 0,
    error_message: null, error_code: null, error_category: null, error_stage: null,
    error_details: null, completed_at: null, qa_resume_due_at: new Date(Date.parse(now) + 60_000).toISOString(), updated_at: now,
  };
}

export function checkoutRetryPatch(job: PackagingJob, data: PackageCallback, runId: string, now: string) {
  if (data.status !== 'failed' || data.errorCode !== 'CHECKOUT_FAILED'
    || data.errorStage !== 'package' || data.errorCategory !== 'system'
    || job.status !== 'packaging' || job.infrastructure_retry_count !== 0
    || (job.callback_run_id != null && job.callback_run_id !== runId)
    || (job.github_run_id != null && job.github_run_id !== runId)
    || job.progress_percent > 5 || (data.progress ?? 0) > 5 || data.intuneAppId
    || job.intune_app_id || job.upload_started_at || job.cancelled_at || job.archived_at || job.packager_id
    || !job.qa_candidate_id || !/^[a-f0-9]{64}$/i.test(job.execution_profile_sha256 ?? '')) return null;

  return infrastructureRetryPatch(runId,
    'The packaging files could not be downloaded. Nothing was changed in Intune. Retrying once automatically.', now);
}
