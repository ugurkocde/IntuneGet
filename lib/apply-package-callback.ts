import { checkoutRetryPatch, refusedCreateRetryPatch } from '@/lib/checkout-retry';
import { NextResponse } from 'next/server';
import { getDatabase } from '@/lib/db';
import { errorForLog } from '@/lib/db/error-log';
import { onJobCompleted } from '@/lib/msp/batch-orchestrator';
import { handleAutoUpdateJobCompletion } from '@/lib/auto-update/cleanup';
import { finishDeployment, POLICY_LEASE_MS } from '@/lib/auto-update/finish-deployment';
import { parseCartUpdatePolicy } from '@/lib/update-policies/ensure-policy';
import { quarantineInstaller } from '@/lib/installer-preflight';
import {
  type PackageCallback,
  callbackRunIdentity,
  sanitizeErrorDetails,
  shouldApplyCallback,
  isRetiredRunCallback,
  terminalPackageStatuses,
} from '@/lib/package-callback';

/** Shared transition for authenticated HTTP callbacks and signed workflow receipts. */
export async function applyPackageCallback(data: PackageCallback, recovery?: { updated_at: string; github_run_id: string | null }) {
  const original = { ...data };
  const db = getDatabase();
  let currentJob = await db.jobs.getById(data.jobId);
  if (!currentJob) {
    return NextResponse.json({ error: 'Job not found' }, { status: 404 });
  }

  const incomingRun = callbackRunIdentity(data.runId, data.attemptId);
  if (recovery && (currentJob.updated_at !== recovery.updated_at || currentJob.github_run_id !== recovery.github_run_id
    || currentJob.callback_run_id !== incomingRun || currentJob.cancelled_at || currentJob.archived_at || currentJob.intune_app_id)) {
    return NextResponse.json({ success: false, ignored: true });
  }
  if (!incomingRun || (currentJob.callback_run_id && currentJob.callback_run_id !== incomingRun)
    || isRetiredRunCallback(currentJob.infrastructure_retry_run_id, data.runId, data.attemptId)) {
    return NextResponse.json({ success: false, ignored: true,
      reason: currentJob.callback_run_id ? 'run_not_owner' : 'run_identity_missing', job: currentJob });
  }
  const matchesResult = (job: NonNullable<typeof currentJob>) =>
    !terminalPackageStatuses.has(original.status) || (job.id === original.jobId && job.status === original.status
      && (original.status === 'failed' || (!!original.intuneAppId && job.intune_app_id === original.intuneAppId)));
  // The workflow must persist this transition before its first Intune write,
  // even when the confirmed owner's clock is behind the database.
  const enteringUpload = currentJob.status === 'packaging' && data.status === 'uploading'
    && currentJob.callback_run_id === incomingRun;
  if (!shouldApplyCallback(currentJob.status, data.status, currentJob.updated_at, enteringUpload ? undefined : data.heartbeatAt, currentJob.callback_run_id === incomingRun)) {
    return NextResponse.json({
      success: currentJob.callback_run_id === incomingRun && matchesResult(currentJob),
      ignored: true,
      reason: currentJob.callback_run_id === incomingRun ? 'stale_or_terminal_callback' : 'ownership_unconfirmed',
      job: currentJob,
    });
  }

  const binding = (job: NonNullable<typeof currentJob>) => {
    const config = job.package_config as { updateMode?: unknown; targetIntuneAppId?: unknown } | null;
    return JSON.stringify([job.user_id, job.tenant_id, job.winget_id,
      config?.updateMode, config?.targetIntuneAppId]);
  };
  const retryPatch = data.errorCode === 'INTUNE_SERVICE_TRANSIENT' ? refusedCreateRetryPatch : checkoutRetryPatch;
  let retry = retryPatch(currentJob, data, incomingRun, new Date().toISOString());
  if (retry) {
    // A lost retry claim must never fall through to a terminal failure write.
    for (let attempt = 0; attempt < 2; attempt++) {
      const job = await db.jobs.update(data.jobId, retry, { status: currentJob.status,
        updated_at: currentJob.updated_at, callback_run_id: currentJob.callback_run_id ?? null, infrastructure_retry_count: 0 });
      if (job) {
        console.warn(retryPatch === refusedCreateRetryPatch
          ? '[Callback] Intune refused app creation. Scheduled one automatic retry.'
          : '[Callback] Packaging checkout failed. Scheduled one automatic retry.');
        return NextResponse.json({ success: true, job });
      }
      const latest = await db.jobs.getById(data.jobId);
      if (!latest || binding(latest) !== binding(currentJob)
        || latest.infrastructure_retry_run_id !== currentJob.infrastructure_retry_run_id
        || !shouldApplyCallback(latest.status, data.status, latest.updated_at)) break;
      retry = retryPatch(latest, data, incomingRun, new Date().toISOString());
      if (!retry) break;
      // Receipts are bound to one revision. HTTP callbacks can retry one write locally.
      if (attempt || recovery) {
        return NextResponse.json({ success: false, ignored: true, reason: 'job_changed_during_callback' }, { status: 409 });
      }
      currentJob = latest;
    }
    return NextResponse.json({ success: false, ignored: true, reason: 'job_changed_during_callback' });
  }

  const config = currentJob.package_config as { updateMode?: unknown; targetIntuneAppId?: unknown } | null;
  const sameApp = config?.updateMode === 'sameApp';
  if (sameApp) {
    const target = config?.targetIntuneAppId;
    const validTarget = typeof target === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(target);
    if (data.status === 'duplicate_skipped' || (data.status === 'deployed'
      && (!validTarget || data.intuneAppId?.toLowerCase() !== target.toLowerCase()))) {
      // A signed callback still cannot substitute another app for this job.
      // Run ownership and the normal revision guard protect this failure too.
      data.status = 'failed';
      data.errorCode = 'SAME_APP_CALLBACK_BINDING_MISMATCH';
      data.errorCategory = 'validation';
      data.errorStage = 'finalize';
      data.message = 'The same app update result does not match its saved target. Verify the existing app before retrying.';
      data.retryable = false;
    }
    if (data.status === 'failed' && data.errorDetails?.intuneResourceState === 'activated_new_content') {
      data.message = 'New content is active in the existing app, but follow-up processing failed. Verify the app before retrying.';
    }
  }

  const updateData: Partial<typeof currentJob> = {
    callback_run_id: incomingRun,
    status: data.status,
    status_message: data.message ?? currentJob.status_message,
  };

  // Persist the first upload transition with its ownership and revision check.
  // Cancellation can win before the app ID or the final receipt reaches us.
  if (data.status === 'uploading' && !currentJob.upload_started_at) {
    updateData.upload_started_at = new Date().toISOString();
  }

  if (data.progress !== undefined) {
    updateData.progress_percent = data.progress;
  }

  updateData.github_run_id = incomingRun;
  if (data.runUrl) {
    updateData.github_run_url = data.runUrl;
  }
  if (data.installerSha256) {
    updateData.installer_sha256 = data.installerSha256.toUpperCase();
  }

  // Handle deployed status
  if (data.status === 'deployed') {
    updateData.intune_app_id = data.intuneAppId;
    updateData.intune_app_url = data.intuneAppUrl;
    updateData.completed_at = new Date().toISOString();
    updateData.progress_percent = 100;

    if (data.warnings && data.warnings.length > 0) {
      updateData.warnings = data.warnings;
    }
  }

  // Handle duplicate_skipped status
  if (data.status === 'duplicate_skipped') {
    updateData.intune_app_id = data.intuneAppId;
    updateData.intune_app_url = data.intuneAppUrl;
    updateData.completed_at = new Date().toISOString();
    updateData.progress_percent = 100;

    if (data.duplicateInfo) {
      updateData.error_details = data.duplicateInfo;
    }
  }

  // Handle failure
  if (data.status === 'failed') {
    updateData.error_message = data.message || 'Unknown error';
    updateData.completed_at = new Date().toISOString();

    if (data.errorStage) {
      updateData.error_stage = data.errorStage;
    }
    if (data.errorCategory) {
      updateData.error_category = data.errorCategory;
    }
    if (data.errorCode) {
      updateData.error_code = data.errorCode;
    }
    if (data.errorDetails) {
      updateData.error_details = {
        ...sanitizeErrorDetails(data.errorDetails),
        retryable: data.retryable,
        retryAfterSeconds: data.retryAfterSeconds,
      };
    }

    // The signed message and Graph details can contain a private approval ID.
    console.error('[Callback] Job failed', {
      jobId: data.jobId,
      stage: data.errorStage,
      category: data.errorCategory,
      code: data.errorCode,
    });
  }

  // Write the recovery marker with the winning transition. The deployment
  // trigger replaces "unknown" with the policy revision under the row lock.
  const deploymentPatch = (job: typeof currentJob) => {
    if (!job?.tenant_id || data.status !== 'deployed' || !data.intuneAppId) return {};
    const config = job.package_config;
    const variant = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
    const savePolicy = !sameApp && (!job.is_auto_update || parseCartUpdatePolicy(config) ||
      variant.separateUpdateOnlyApp === true || variant.updateOnlyCompanion === true);
    return { package_config: { ...variant, pendingPackagerPolicy: savePolicy ? 'unknown' : 'history',
      pendingPackagerReportUntil: Date.now() + POLICY_LEASE_MS } };
  };

  // Optimistic status condition prevents a cancellation or another terminal
  // callback from being overwritten between the read and the update.
  let updatedJob = await db.jobs.update(data.jobId, { ...updateData, ...deploymentPatch(currentJob) }, { status: currentJob.status, updated_at: currentJob.updated_at,
    callback_run_id: currentJob.callback_run_id ?? null });

  if (!updatedJob) {
    let latestJob = await db.jobs.getById(data.jobId);
    // Same-run progress can advance the status and database clock before a
    // terminal callback lands. Recheck eligibility and fence the retry by
    // the fresh owner and revision before running terminal side effects.
    if (!recovery && latestJob && (terminalPackageStatuses.has(data.status)
      || (!currentJob.callback_run_id && !latestJob.callback_run_id))
      && (latestJob.status === currentJob.status
        || (terminalPackageStatuses.has(data.status) && latestJob.callback_run_id === incomingRun))
      && ((latestJob.callback_run_id ?? null) === (currentJob.callback_run_id ?? null)
        || (!currentJob.callback_run_id && latestJob.callback_run_id === incomingRun))
      && (!currentJob.callback_run_id || latestJob.github_run_id === currentJob.github_run_id)
      && latestJob.infrastructure_retry_run_id === currentJob.infrastructure_retry_run_id
      && binding(latestJob) === binding(currentJob)
      && !isRetiredRunCallback(latestJob.infrastructure_retry_run_id, data.runId, data.attemptId)
      && shouldApplyCallback(latestJob.status, data.status, latestJob.updated_at)) {
      updatedJob = await db.jobs.update(data.jobId, {
        ...updateData, ...deploymentPatch(latestJob),
        status_message: data.message ?? latestJob.status_message,
      }, { status: latestJob.status, updated_at: latestJob.updated_at, callback_run_id: latestJob.callback_run_id ?? null });
      if (updatedJob) currentJob = latestJob;
      else latestJob = await db.jobs.getById(data.jobId);
    }
    if (!updatedJob) {
      if (data.status === 'uploading' && latestJob?.status !== 'uploading') {
        return NextResponse.json({ success: false, ignored: true, reason: 'job_changed_during_callback', job: latestJob },
          { status: 409 });
      }
      return NextResponse.json({
        success: latestJob?.callback_run_id === incomingRun
          && !isRetiredRunCallback(latestJob.infrastructure_retry_run_id, data.runId, data.attemptId)
          && matchesResult(latestJob),
        ignored: true,
        reason: latestJob?.callback_run_id && latestJob.callback_run_id !== incomingRun
          ? 'run_not_owner' : latestJob?.callback_run_id === incomingRun ? 'job_changed_during_callback' : 'ownership_unconfirmed',
        job: latestJob,
      });
    }
  }

  if (data.status === 'failed') {
    // Only the callback that won the owner and revision checks can quarantine
    // the trusted installer tuple.
    if (data.errorCode === 'HASH_MISMATCH') {
      const packageConfig = currentJob.package_config && typeof currentJob.package_config === 'object'
        && !Array.isArray(currentJob.package_config)
        ? currentJob.package_config as Record<string, unknown>
        : {};
      const actualHash = data.errorDetails && typeof data.errorDetails.actualHash === 'string'
        ? data.errorDetails.actualHash
        : undefined;
      try {
        await quarantineInstaller({
          wingetId: currentJob.winget_id,
          version: currentJob.version,
          architecture: currentJob.architecture || 'x64',
          installerUrl: currentJob.installer_url || '',
          installerSha256: currentJob.installer_sha256 || '',
          installerType: currentJob.installer_type || undefined,
          installScope: currentJob.install_scope === 'user' ? 'user' : 'machine',
          sourceType: packageConfig.sourceType === 'custom' ? 'custom' : packageConfig.sourceType === 'curated' ? 'curated' : 'winget',
        }, actualHash, 'HASH_MISMATCH', data.message || 'The installer failed SHA256 verification');
      } catch (quarantineError) {
        console.error('Could not persist installer quarantine from callback:', errorForLog(quarantineError));
      }
    }
  }

  // A failed follow-up cannot undo Intune's successful deployment. The
  // cleanup sweep will reclaim the checkpoint without replaying the callback.
  if (data.status === 'deployed' && data.intuneAppId) {
    try {
      await finishDeployment(db, updatedJob, 'initial');
    } catch (error) {
      console.error(`[Callback] Deployment follow-up deferred for ${data.jobId}:`, errorForLog(error));
    }
  }

  // Check if this job belongs to a batch deployment item.
  if (data.status === 'deployed' || data.status === 'failed' || data.status === 'duplicate_skipped') {
    const jobStatus = data.status === 'failed' ? 'failed' : 'completed';
    await onJobCompleted(data.jobId, jobStatus, data.message).catch((err) => {
      console.error('[Callback] Batch orchestrator error:', errorForLog(err));
    });

    await handleAutoUpdateJobCompletion(data.jobId, data.status, data.message).catch((err) => {
      console.error('[Callback] Auto-update cleanup error:', errorForLog(err));
    });
  }

  return NextResponse.json({
    success: matchesResult(updatedJob),
    job: updatedJob,
  });
}
