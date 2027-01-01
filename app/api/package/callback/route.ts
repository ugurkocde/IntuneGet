/**
 * Package Callback API Route
 * Receives results from GitHub Actions packaging workflow
 * Protected by HMAC-SHA256 signature verification
 */

import { NextRequest, NextResponse } from 'next/server';
import { checkoutRetryPatch } from '@/lib/checkout-retry';
import { getDatabase } from '@/lib/db';
import { errorForLog } from '@/lib/db/error-log';
import { verifyCallbackSignature } from '@/lib/callback-signature';
import { onJobCompleted } from '@/lib/msp/batch-orchestrator';
import { handleAutoUpdateJobCompletion } from '@/lib/auto-update/cleanup';
import { rewireParentsAfterDeployment } from '@/lib/auto-update/parent-dependency-rewire';
import { ensureUpdatePolicy, parseCartUpdatePolicy } from '@/lib/update-policies/ensure-policy';
import { quarantineInstaller } from '@/lib/installer-preflight';
import {
  packageCallbackSchema,
  callbackRunIdentity,
  sanitizeErrorDetails,
  shouldApplyCallback,
  isRetiredRunCallback,
  terminalPackageStatuses,
  type PackageJobStatus,
} from '@/lib/package-callback';

export async function POST(request: NextRequest) {
  try {
    const body = await request.text();
    const signature = request.headers.get('X-Signature');
    const callbackSecret = process.env.CALLBACK_SECRET;

    if (!callbackSecret && process.env.NODE_ENV === 'production') {
      console.error('[Callback] CALLBACK_SECRET is required in production');
      return NextResponse.json({ error: 'Callback verification is unavailable' }, { status: 503 });
    }

    if (callbackSecret && !verifyCallbackSignature(body, signature, callbackSecret)) {
      return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(body);
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const parsed = packageCallbackSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid callback payload', issues: parsed.error.issues },
        { status: 400 },
      );
    }
    const data = parsed.data;
    const db = getDatabase();
    let currentJob = await db.jobs.getById(data.jobId);
    if (!currentJob) {
      return NextResponse.json({ error: 'Job not found' }, { status: 404 });
    }

    const incomingRun = callbackRunIdentity(data.runId, data.attemptId);
    if (!incomingRun || (currentJob.callback_run_id && currentJob.callback_run_id !== incomingRun)
      || isRetiredRunCallback(currentJob.infrastructure_retry_run_id, data.runId, data.attemptId)) {
      return NextResponse.json({ success: false, ignored: true,
        reason: currentJob.callback_run_id ? 'run_not_owner' : 'run_identity_missing', job: currentJob });
    }
    // The workflow must persist this transition before its first Intune write,
    // even when the confirmed owner's clock is behind the database.
    const enteringUpload = currentJob.status === 'packaging' && data.status === 'uploading'
      && currentJob.callback_run_id === incomingRun;
    if (!shouldApplyCallback(currentJob.status, data.status, currentJob.updated_at, enteringUpload ? undefined : data.heartbeatAt)) {
      return NextResponse.json({
        success: currentJob.callback_run_id === incomingRun,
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
    let retry = checkoutRetryPatch(currentJob, data, incomingRun, new Date().toISOString());
    if (retry) {
      // A lost retry claim must never fall through to a terminal failure write.
      for (let attempt = 0; attempt < 2; attempt++) {
        const job = await db.jobs.update(data.jobId, retry, { status: currentJob.status,
          updated_at: currentJob.updated_at, callback_run_id: currentJob.callback_run_id ?? null, infrastructure_retry_count: 0 });
        if (job) {
          console.warn('[Callback] Packaging checkout failed. Scheduled one automatic retry.');
          return NextResponse.json({ success: true, job });
        }
        const latest = await db.jobs.getById(data.jobId);
        if (!latest || binding(latest) !== binding(currentJob)
          || latest.infrastructure_retry_run_id !== currentJob.infrastructure_retry_run_id
          || !shouldApplyCallback(latest.status, data.status, latest.updated_at)) break;
        retry = checkoutRetryPatch(latest, data, incomingRun, new Date().toISOString());
        if (!retry) break;
        // Retry one write locally while the job remains eligible.
        if (attempt) {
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

      console.error(`Job ${data.jobId} failed: ${data.message}`, {
        stage: data.errorStage,
        category: data.errorCategory,
        code: data.errorCode,
      });
    }

    // Optimistic status condition prevents a cancellation or another terminal
    // callback from being overwritten between the read and the update.
    let updatedJob = await db.jobs.update(data.jobId, updateData, { status: currentJob.status, updated_at: currentJob.updated_at,
      callback_run_id: currentJob.callback_run_id ?? null });

    if (!updatedJob) {
      let latestJob = await db.jobs.getById(data.jobId);
      // Same-run progress can advance the status and database clock before a
      // terminal callback lands. Recheck eligibility and fence the retry by
      // the fresh owner and revision before running terminal side effects.
      if (latestJob && (terminalPackageStatuses.has(data.status)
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
          ...updateData,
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
            && (!terminalPackageStatuses.has(data.status)
              || terminalPackageStatuses.has(latestJob.status as PackageJobStatus)),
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

    // Side effects run only after the state transition succeeds, making callback
    // retries idempotent and preventing duplicate history rows.
    if (data.status === 'deployed' && data.intuneAppId) {
      try {
        await db.uploadHistory.create({
          id: currentJob.id,
          packaging_job_id: data.jobId,
          user_id: currentJob.user_id,
          winget_id: currentJob.winget_id,
          version: currentJob.version,
          display_name: currentJob.display_name,
          publisher: currentJob.publisher,
          intune_app_id: data.intuneAppId,
          intune_app_url: data.intuneAppUrl,
          intune_tenant_id: currentJob.tenant_id,
        });
      } catch (historyError) {
        // The terminal job state is authoritative. Do not ask the workflow to
        // retry a callback that can no longer repeat this side effect.
        console.error(`[Callback] Failed to create upload history for ${data.jobId}:`, errorForLog(historyError));
      }

      await rewireParentsAfterDeployment(db, updatedJob);

      // Materialize an update policy chosen in the cart, now that the
      // upload_history row exists to anchor original_upload_history_id.
      const chosenPolicy = sameApp ? null : parseCartUpdatePolicy(currentJob.package_config);
      const variant = currentJob.package_config as {
        separateUpdateOnlyApp?: true; updateOnlyCompanion?: true; startOver?: true;
        updateOnlyCompanionOf?: string; splitStandardJobId?: string;
      } | null;
      if (!sameApp && currentJob.tenant_id && (!currentJob.is_auto_update || chosenPolicy ||
          variant?.separateUpdateOnlyApp === true || variant?.updateOnlyCompanion === true)) {
        const policyResult = await ensureUpdatePolicy({
          userId: currentJob.user_id,
          tenantId: currentJob.tenant_id,
          wingetId: currentJob.winget_id,
          policyType: chosenPolicy,
          deployedVersion: currentJob.version,
          packagingJobId: currentJob.id,
          ...(currentJob.is_auto_update ? { isAutoUpdate: true } : {}),
          ...(!currentJob.is_auto_update && variant?.startOver === true ? {
            startOver: true,
            ...(typeof variant.splitStandardJobId === 'string' ? { splitStandardJobId: variant.splitStandardJobId } : {}),
            ...(variant.updateOnlyCompanion === true && typeof variant.updateOnlyCompanionOf === 'string'
              ? { updateOnlyCompanionOf: variant.updateOnlyCompanionOf } : {}),
          } : {}),
          ...(variant?.separateUpdateOnlyApp === true ? { separateUpdateOnlyApp: true } : {}),
          ...(variant?.updateOnlyCompanion === true ? { updateOnlyCompanion: true, intuneAppId: data.intuneAppId } : {}),
        });
        if (policyResult.status !== 'saved' &&
            !(policyResult.status === 'skipped' && policyResult.reason === 'no_policy_change')) {
          console.warn(`[Callback] Update policy not saved for ${data.jobId}:`,
            policyResult.status === 'error' ? { ...policyResult, error: errorForLog(policyResult.error) } : policyResult);
        }
      }
    }

    // Check if this job belongs to a batch deployment item.
    if (data.status === 'deployed' || data.status === 'failed' || data.status === 'duplicate_skipped') {
      const jobStatus = data.status === 'failed' ? 'failed' : 'completed';
      onJobCompleted(data.jobId, jobStatus, data.message).catch((err) => {
        console.error('[Callback] Batch orchestrator error:', errorForLog(err));
      });

      handleAutoUpdateJobCompletion(data.jobId, data.status, data.message).catch((err) => {
        console.error('[Callback] Auto-update cleanup error:', errorForLog(err));
      });
    }

    return NextResponse.json({
      success: true,
      job: updatedJob,
    });
  } catch (error) {
    console.error('[Callback] Unhandled callback error:', errorForLog(error));
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * GET handler for health check / verification
 */
export async function GET() {
  const databaseMode = process.env.DATABASE_MODE || 'supabase';

  const healthInfo: Record<string, unknown> = {
    status: 'ok',
    message: 'Package callback endpoint is active',
    signatureRequired: Boolean(process.env.CALLBACK_SECRET),
    databaseMode,
    timestamp: new Date().toISOString(),
  };

  // Check configuration status
  const configStatus = {
    callbackSecret: Boolean(process.env.CALLBACK_SECRET),
    databaseMode,
    supabaseUrl: Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL),
    packagerApiKey: Boolean(process.env.PACKAGER_API_KEY),
    publicUrl: process.env.NEXT_PUBLIC_URL || process.env.VERCEL_URL || 'not configured',
  };
  healthInfo.configuration = configStatus;

  // Try to get job stats from database
  try {
    const db = getDatabase();
    const stats = await db.jobs.getStats();

    healthInfo.jobStats = stats;
    healthInfo.databaseConnected = true;
  } catch {
    healthInfo.databaseConnected = false;
  }

  return NextResponse.json(healthInfo);
}
