/**
 * Auto-Update Job Cleanup
 * Handles auto-update tracking when packaging jobs reach terminal states.
 * Ensures auto_update_history and app_update_policies stay consistent
 * regardless of how a job finishes (callback, timeout, or cancellation).
 */

import { databaseErrorCode, errorForLog } from '@/lib/db/error-log';
import { notifyAutoUpdatePaused } from '@/lib/notification-service';
import { createClient } from '@supabase/supabase-js';
import { DEFAULT_SAFETY_CONFIG } from '@/types/update-policies';
import type { AutoUpdateStatus } from '@/types/update-policies';
import { isIntuneApprovalFailure } from '@/lib/intune-approval';

type TerminalStatus = 'deployed' | 'duplicate_skipped' | 'failed' | 'cancelled';

const TERMINAL_HISTORY_STATUSES: AutoUpdateStatus[] = ['completed', 'failed', 'cancelled'];

interface PackageConfig {
  autoUpdateHistoryId?: string;
  updateOnlyCompanion?: true;
  [key: string]: unknown;
}

/**
 * Clean up auto-update tracking when a packaging job reaches a terminal state.
 * Returns false when required tracking fails. Dashboard dismissal is best effort.
 * This function is idempotent -- if the auto_update_history record is already
 * in a terminal state, policy tracking updates are skipped to prevent
 * double-counting failures.
 *
 * On success (deployed/duplicate_skipped):
 *   - Marks auto_update_history as 'completed'
 *   - Resets consecutive_failures to 0
 *
 * On failure (failed/cancelled):
 *   - Marks auto_update_history as failed/cancelled
 *   - Clears the version marker unless an uncertain dispatch has no known run
 *   - Counts failures toward the pause threshold unless a newer version superseded the job
 */
export async function handleAutoUpdateJobCompletion(
  jobId: string,
  terminalStatus: TerminalStatus,
  errorMessage?: string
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
    .select('id, is_auto_update, auto_update_policy_id, package_config, error_category, error_code, error_details, github_run_id, callback_run_id')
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

  // Idempotency check: if the history record is already in a terminal state,
  // cleanup has already run. Skip policy updates to avoid double-counting.
  const { data: historyRecord, error: historyReadError } = await supabase
    .from('auto_update_history')
    .select('status')
    .eq('id', historyId)
    .single();
  if (historyReadError) {
    console.error('[AutoUpdate Cleanup] Failed to read history:', databaseErrorCode(historyReadError.code));
    return false;
  }
  if (historyRecord && TERMINAL_HISTORY_STATUSES.includes(historyRecord.status)) {
    return true;
  }

  const historyStatus = isSuccess ? 'completed' : terminalStatus === 'cancelled' ? 'cancelled' : 'failed';
  const { error: historyWriteError } = await supabase
    .from('auto_update_history')
    .update({
      status: historyStatus,
      completed_at: new Date().toISOString(),
      ...(!isSuccess && { error_message: errorMessage || `Job ${terminalStatus}` }),
    })
    .eq('id', historyId);
  if (historyWriteError) {
    console.error('[AutoUpdate Cleanup] Failed to update history:', databaseErrorCode(historyWriteError.code));
    return false;
  }

  // Update the policy tracking
  if (isSuccess) {
    // Reset failure counter on success
    const { error: policyError } = await supabase
      .from('app_update_policies')
      .update({
        consecutive_failures: 0,
        updated_at: new Date().toISOString(),
      })
      .eq('id', policyId);
    if (policyError) {
      console.error('[AutoUpdate Cleanup] Failed to update policy:', databaseErrorCode(policyError.code));
      return false;
    }
  } else {
    const superseded = terminalStatus === 'failed' && job.error_code === 'QA_SUPERSEDED_BY_NEWER_VERSION';
    // A superseded job releases the version marker without changing the failure streak.
    const { data: policy, error: policyReadError } = await supabase
      .from('app_update_policies')
      .select('consecutive_failures, policy_type, is_enabled, user_id, winget_id, tenant_id')
      .eq('id', policyId)
      .single();
    if (policyReadError) {
      console.error('[AutoUpdate Cleanup] Failed to read policy:', databaseErrorCode(policyReadError.code));
      return false;
    }

    const newFailureCount = (policy?.consecutive_failures ?? 0) + 1;
    const shouldDisable = !superseded && policy?.policy_type === 'auto_update' &&
      newFailureCount >= DEFAULT_SAFETY_CONFIG.maxConsecutiveFailures;

    const updates: Record<string, unknown> = {
      ...(preserveDispatchCheckpoint ? {} : { last_auto_update_version: null }),
      ...(!superseded && { consecutive_failures: newFailureCount }),
      updated_at: new Date().toISOString(),
    };

    if (shouldDisable) {
      updates.is_enabled = false;
      console.warn(
        `[AutoUpdate Cleanup] Circuit breaker: disabling policy ${policyId} after ${newFailureCount} consecutive failures`
      );
    }

    const { error: policyError } = await supabase.from('app_update_policies').update(updates).eq('id', policyId);
    if (policyError) {
      console.error('[AutoUpdate Cleanup] Failed to update policy:', databaseErrorCode(policyError.code));
      return false;
    }
    if (policy?.is_enabled && shouldDisable) {
      await notifyAutoUpdatePaused({ userId: policy.user_id, policyId, wingetId: policy.winget_id, tenantId: policy.tenant_id, failures: newFailureCount, lastError: errorMessage });
    }
  }

  // Auto-dismiss failed/cancelled auto-update jobs from the dashboard.
  // Successful deployments stay visible so users can see what was auto-deployed.
  if (!isSuccess) {
    try {
      if (preserveDispatchCheckpoint) {
        const { error } = await supabase.from('packaging_jobs')
          .update({ archived_at: new Date().toISOString() }).eq('id', jobId);
        if (error) console.warn('[AutoUpdate Cleanup] Dispatch checkpoint archive failed');
        return true;
      }
      // Dismissing an approval failure must not erase the retained-app checkpoint.
      if (isIntuneApprovalFailure(job)) {
        const { error } = await supabase.from('packaging_jobs')
          .update({ archived_at: new Date().toISOString() }).eq('id', jobId);
        if (error) console.warn('[AutoUpdate Cleanup] Approval checkpoint archive failed');
        return true;
      }
      // Clear FK reference in msp_batch_deployment_items before deleting
      const { error: fkClearError } = await supabase
        .from('msp_batch_deployment_items')
        .update({ packaging_job_id: null })
        .eq('packaging_job_id', jobId);

      if (fkClearError) {
        console.warn('[AutoUpdate Cleanup] Failed to clear FK before delete:', databaseErrorCode(fkClearError.code));
        return true;
      }

      const { error: jobDeleteError } = await supabase
        .from('packaging_jobs')
        .delete()
        .eq('id', jobId);

      if (jobDeleteError) {
        console.warn('[AutoUpdate Cleanup] Failed to delete job row:', databaseErrorCode(jobDeleteError.code));
      }
    } catch (deleteError) {
      // Non-critical: tracking data is already persisted, dashboard will self-clean after 7 days
      console.warn('[AutoUpdate Cleanup] Failed to auto-dismiss job from dashboard:', errorForLog(deleteError));
    }
  }
  return true;
}
