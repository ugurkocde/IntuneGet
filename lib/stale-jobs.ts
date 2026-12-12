/**
 * Shared constants for stale packaging job cleanup.
 * Used by the cleanup cron (app/api/cron/cleanup-stale-jobs) and the
 * read-side self-healing in the package status route (app/api/package).
 */

import {
  cancelWorkflowRun,
  getWorkflowRun,
  isGitHubActionsConfigured,
  UNSTARTED_WORKFLOW_RUN_STATUSES,
} from '@/lib/github-actions';
import { storeStaleJobFailureFields } from '@/lib/store-deploy-recovery';

// The workflow has a 60-minute timeout. Allow callback delivery and GitHub API
// propagation time before classifying a job as stale.
export const STALE_JOB_TIMEOUT_MINUTES = 75;

export const INTERMEDIATE_STATES = ['queued', 'packaging', 'uploading'];

const STALE_JOB_ERROR_MESSAGE = `Job timed out after ${STALE_JOB_TIMEOUT_MINUTES} minutes without progress. This may indicate a callback delivery failure or workflow crash.`;

const hostedTimeouts = {
  startUnconfirmed: {
    code: 'WORKFLOW_START_UNCONFIRMED',
    stage: 'unknown',
    message: 'IntuneGet could not confirm that the packaging workflow started before the job timed out.',
  },
  initialCallback: {
    code: 'WORKFLOW_INITIAL_CALLBACK_TIMEOUT',
    stage: 'unknown',
    message: 'IntuneGet found the packaging workflow but did not record its first progress update or result before the job timed out.',
  },
  packaging: {
    code: 'WORKFLOW_PACKAGING_CALLBACK_TIMEOUT',
    stage: 'package',
    message: 'IntuneGet stopped receiving progress during packaging and did not record a deployment result before the job timed out.',
  },
  uploading: {
    code: 'WORKFLOW_UPLOAD_CALLBACK_TIMEOUT',
    stage: 'upload',
    message: 'IntuneGet stopped receiving progress during the Intune upload or finalization and did not record a deployment result before the job timed out.',
  },
};

interface StaleJobFailureEvidence {
  status: string;
  app_source?: string | null;
  error_code?: string | null;
  github_run_id?: string | null;
  callback_run_id?: string | null;
  progress_percent?: number | null;
}

interface StaleJobFailurePatch {
  status: 'failed';
  error_message: string;
  completed_at: string;
  updated_at: string;
  error_code?: string;
  error_stage?: string;
  error_category?: string;
  status_message?: string;
}

export function staleJobFailurePatch(
  job: StaleJobFailureEvidence,
  now: string,
  localPackager: boolean,
): StaleJobFailurePatch {
  const patch: StaleJobFailurePatch = {
    status: 'failed',
    error_message: STALE_JOB_ERROR_MESSAGE,
    completed_at: now,
    updated_at: now,
  };
  // Store requests can end after Graph has created an app. Preserve their repeat guard.
  if (job.app_source === 'store') return { ...patch, ...storeStaleJobFailureFields(job) };
  if (job.error_code || (localPackager && !job.github_run_id && !job.callback_run_id)) return patch;

  // Rows written before callback ownership was stored can still show progress.
  const timeout = job.status === 'uploading' ? hostedTimeouts.uploading
    : job.callback_run_id || (job.progress_percent ?? 0) > 0 ? hostedTimeouts.packaging
    : job.github_run_id ? hostedTimeouts.initialCallback
    : hostedTimeouts.startUnconfirmed;
  const message = `${timeout.message} Check Intune before deploying again.`;
  return {
    ...patch,
    error_code: timeout.code,
    error_stage: timeout.stage,
    error_category: 'system',
    error_message: message,
    status_message: message,
  };
}

interface ReconciliableJob {
  github_run_id?: string | null;
  callback_run_id?: string | null;
  tenant_id?: string | null;
  updated_at: string;
}

interface StaleJobOptions {
  /**
   * Tenants with a job that is packaging or uploading and has reported
   * progress within the timeout window. The workflow runs one job per tenant
   * at a time, so a queued run is only legitimately waiting while its tenant
   * has an executing job. Without this set, queued runs are never treated as
   * stale.
   */
  tenantsWithExecutingJobs?: ReadonlySet<string>;
}

/**
 * Exclude jobs whose GitHub workflow is still queued or running. When GitHub is
 * temporarily unavailable, defer failure until a second timeout window.
 *
 * A run that stays queued past the timeout while nothing else runs for its
 * tenant is stuck on GitHub's side (seen as runs that reject cancellation with
 * "has not been queued yet"). Those jobs are failed and their run is cancelled
 * on a best-effort basis.
 */
export async function keepActuallyStaleJobs<T extends ReconciliableJob>(
  jobs: T[],
  options: StaleJobOptions = {},
): Promise<T[]> {
  if (!isGitHubActionsConfigured()) return jobs;

  const now = Date.now();
  const doubleTimeoutMs = STALE_JOB_TIMEOUT_MINUTES * 2 * 60 * 1000;
  const results = await Promise.all(jobs.map(async (job) => {
    const owner = job.callback_run_id ?? null;
    const runId = owner ?? job.github_run_id;
    if (!runId) return job;
    const mismatchedCapture = owner !== null && owner !== job.github_run_id;
    try {
      const run = await getWorkflowRun(Number(runId));
      if (run.status === 'in_progress') return null;
      if (!UNSTARTED_WORKFLOW_RUN_STATUSES.includes(run.status)) return job;
      // The signed callback identifies the owner, but does not prove where a
      // different captured run came from. Never cancel either run on mismatch.
      if (mismatchedCapture) return now - Date.parse(job.updated_at) >= doubleTimeoutMs ? job : null;

      const executing = options.tenantsWithExecutingJobs;
      if (!executing || !job.tenant_id || executing.has(job.tenant_id)) return null;
      const result = await cancelWorkflowRun(runId);
      if (result.status === 'error') {
        console.warn(`Could not cancel stuck workflow run ${runId}: ${result.message}`);
      }
      return job;
    } catch (error) {
      console.warn(`Could not reconcile workflow run ${runId}:`, error);
      return now - new Date(job.updated_at).getTime() >= doubleTimeoutMs ? job : null;
    }
  }));

  return jobs.filter((_, index) => results[index] !== null);
}
