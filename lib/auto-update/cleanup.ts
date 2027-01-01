/**
 * Auto-Update Job Cleanup
 * Handles auto-update tracking when packaging jobs reach terminal states.
 * Ensures auto_update_history and app_update_policies stay consistent
 * regardless of how a job finishes (callback, timeout, or cancellation).
 */

import { databaseErrorCode, errorForLog } from '@/lib/db/error-log';
import { createClient } from '@supabase/supabase-js';
import { isIntuneApprovalFailure } from '@/lib/intune-approval';

type TerminalStatus = 'deployed' | 'duplicate_skipped' | 'failed' | 'cancelled';

interface PackageConfig {
  autoUpdateHistoryId?: string;
  updateOnlyCompanion?: true;
  [key: string]: unknown;
}

/**
 * PostgreSQL settles history and policy in the job write transaction, including
 * local packager and page-driven updates. Never dismiss an untracked result.
 */
export async function handleAutoUpdateJobCompletion(
  jobId: string,
  terminalStatus: TerminalStatus,
  _errorMessage?: string
): Promise<boolean> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !supabaseServiceKey) {
    console.error('[AutoUpdate Cleanup] Missing Supabase configuration');
    return false;
  }

  const supabase = createClient(supabaseUrl, supabaseServiceKey);

  // Fetch the job to check if it's an auto-update
  const { data: job, error: fetchError } = await supabase
    .from('packaging_jobs')
    .select('id, status, updated_at, packager_id, intune_app_id, is_auto_update, auto_update_policy_id, package_config, error_category, error_code, error_details, github_run_id, callback_run_id')
    .eq('id', jobId)
    .single();

  if (fetchError || !job) {
    console.error('[AutoUpdate Cleanup] Failed to fetch job:', databaseErrorCode(fetchError?.code));
    return false;
  }

  // Guard: not an auto-update job
  if (!job.is_auto_update || !job.auto_update_policy_id) {
    return true;
  }

  // The caller can be looking at a timeout that the owner already corrected.
  if (job.status !== terminalStatus && !(terminalStatus === 'failed' && job.status === 'qa_failed')) return true;

  // A failed lookup cannot prove that dispatch never started. Record the
  // failure, but retain the job and version marker to prevent a second dispatch.
  const details = job.error_details && typeof job.error_details === 'object' && !Array.isArray(job.error_details)
    ? job.error_details as Record<string, unknown> : null;
  const preserveDispatchCheckpoint = (terminalStatus === 'failed' || terminalStatus === 'cancelled') &&
    (job.error_code === 'WORKFLOW_DISPATCH_UNCONFIRMED' || job.error_code === 'WORKFLOW_DISPATCH_UNRECONCILED'
      || details?.workflow_dispatch_unconfirmed_at != null) &&
    !job.github_run_id && !job.callback_run_id;

  const policyId = job.auto_update_policy_id;
  const packageConfig = job.package_config as PackageConfig | null;
  if (packageConfig?.updateOnlyCompanion === true) return true;
  const historyId = packageConfig?.autoUpdateHistoryId;

  if (!historyId) {
    console.warn(
      `[AutoUpdate Cleanup] No historyId found in package_config for job ${jobId} -- cannot verify idempotency, skipping`
    );
    return true;
  }

  const isSuccess = terminalStatus === 'deployed' || terminalStatus === 'duplicate_skipped';

  const expected = isSuccess ? 'completed' : terminalStatus;
  const { data: history, error } = await supabase.from('auto_update_history')
    .select('status').eq('id', historyId).eq('policy_id', policyId)
    .eq('packaging_job_id', jobId).single();
  if (error || history?.status !== expected) {
    console.error('[AutoUpdate Cleanup] Could not verify tracking:', databaseErrorCode(error?.code));
    return false;
  }

  // Auto-dismiss failed/cancelled auto-update jobs from the dashboard.
  // Successful deployments stay visible so users can see what was auto-deployed.
  if (!isSuccess) {
    // The local worker can still confirm publication after a timeout, even
    // when the app checkpoint never reached the server. Keep that claim visible.
    if (job.packager_id && terminalStatus === 'failed') return true;
    try {
      const archive = () => supabase.from('packaging_jobs')
        .update({ archived_at: new Date().toISOString() })
        .eq('id', jobId).eq('status', job.status).eq('updated_at', job.updated_at);
      // Preserve the saved result for callback retries and app recovery.
      if (preserveDispatchCheckpoint || job.error_code === 'WORKFLOW_RESULT_UNKNOWN' ||
          job.callback_run_id || job.github_run_id ||
          job.intune_app_id || isIntuneApprovalFailure(job)) {
        const { error } = await archive();
        if (error) console.warn('[AutoUpdate Cleanup] Deployment checkpoint archive failed:', databaseErrorCode(error.code));
        return true;
      }
      const { error: jobDeleteError } = await supabase
        .from('packaging_jobs')
        .delete()
        .eq('id', jobId).eq('status', job.status).eq('updated_at', job.updated_at);

      // Retain links to MSP batch items. Unlinking before a guarded delete can
      // leave a batch orphaned when another writer wins the race.
      if (jobDeleteError?.code === '23503') {
        const { error } = await archive();
        if (error) console.warn('[AutoUpdate Cleanup] Linked job archive failed:', databaseErrorCode(error.code));
      } else if (jobDeleteError) {
        console.warn('[AutoUpdate Cleanup] Failed to delete job row:', databaseErrorCode(jobDeleteError.code));
      }
    } catch (deleteError) {
      // Non-critical: tracking data is already persisted, dashboard will self-clean after 7 days
      console.warn('[AutoUpdate Cleanup] Failed to auto-dismiss job from dashboard:', errorForLog(deleteError));
    }
  }
  return true;
}
