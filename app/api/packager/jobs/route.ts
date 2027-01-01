/**
 * Packager Jobs API
 * Provides endpoints for the local packager to claim and update jobs
 */

import { NextRequest, NextResponse } from 'next/server';
import { finishDeployment, reconcileDeployments, POLICY_LEASE_MS, safeErrorCode } from '@/lib/auto-update/finish-deployment';
import { logValue } from '@/lib/server-log';
import { getDatabase, isSqliteMode, verifyPackagerApiKey } from '@/lib/db';
import { recoverStaleJobs } from '@/lib/db/recover-stale-jobs';
import { databaseErrorText } from '@/lib/db/error-log';
import { isSupabaseServerConfigured } from '@/lib/supabase';
import { enforceQaGate, describeQaGateError, isQaGateError } from '@/lib/qa/gate';
import type { Database } from '@/types/database';
import type { Win32CartItem } from '@/types/upload';
import type { AppUpdatePolicy } from '@/types/update-policies';
import { getFeatureFlags } from '@/lib/features';
import { parseCartUpdatePolicy } from '@/lib/update-policies/ensure-policy';
import { validateCuratedPackagingJob } from '@/lib/curated-catalog/server';
import { assertCuratedLicenceAccepted, CuratedLicenceError } from '@/lib/curated-catalog/licence';
import { isCuratedPackageId } from '@/lib/curated-catalog/core.mjs';
import { withoutTenantCompanyMarkerInJob } from '@/lib/package-defaults';
import {
  activationCheckpoint, configurationCheckpoint, ownsConfiguration, pendingActivation,
  publicationVersion, validConfigurationClaim, validContentVersion,
} from '@/packager/src/activation-checkpoint';
import { recoveryOwner } from '@/packager/src/job-claim';

// Verify the packager auth key (API key for SQLite, service role key for Supabase)
function verifyPackagerAuth(request: NextRequest): boolean {
  const authHeader = request.headers.get('Authorization');

  if (!authHeader?.startsWith('Bearer ')) {
    return false;
  }

  const providedKey = authHeader.slice(7);
  return verifyPackagerApiKey(providedKey);
}

/**
 * GET /api/packager/jobs
 * Get queued jobs for the packager to claim
 */
export async function GET(request: NextRequest) {
  const features = getFeatureFlags();

  if (!features.localPackager) {
    return NextResponse.json(
      { error: 'Local packager mode is not enabled' },
      { status: 400 }
    );
  }

  if (!verifyPackagerAuth(request)) {
    return NextResponse.json(
      { error: 'Unauthorized - invalid packager credentials' },
      { status: 401 }
    );
  }

  try {
    const db = getDatabase();
    const { searchParams } = new URL(request.url);
    const limit = Math.min(parseInt(searchParams.get('limit') || '10'), 50);
    const status = searchParams.get('status') || 'queued';

    const recoverUploads = status === 'queued' && searchParams.get('recoverUploads') === '1';
    if (recoverUploads) await recoverStaleJobs(db);
    if (status === 'queued') await reconcileDeployments(db);
    const jobs = await db.jobs.getByStatus(status, limit, true, recoverUploads);

    return NextResponse.json({ jobs: (jobs || []).map(withoutTenantCompanyMarkerInJob) });
  } catch (error) {
    console.error(`[Packager Jobs API] Failed to list jobs: ${logValue(databaseErrorText(error) ?? (error instanceof Error ? error.message : String(error)))}`);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/packager/jobs
 * Claim a job for processing (atomic operation)
 */
export async function POST(request: NextRequest) {
  const features = getFeatureFlags();

  if (!features.localPackager) {
    return NextResponse.json(
      { error: 'Local packager mode is not enabled' },
      { status: 400 }
    );
  }

  if (!verifyPackagerAuth(request)) {
    return NextResponse.json(
      { error: 'Unauthorized - invalid packager credentials' },
      { status: 401 }
    );
  }

  try {
    const body = await request.json();
    const { jobId, packagerId, recoveryAppId } = body;

    if (!jobId || typeof packagerId !== 'string' || !packagerId || packagerId === recoveryOwner) {
      return NextResponse.json(
        { error: 'jobId and packagerId are required' },
        { status: 400 }
      );
    }

    const db = getDatabase();

    // Older clients never supply an app ID and can only take ordinary work.
    if (recoveryAppId !== undefined && (typeof recoveryAppId !== 'string' || !recoveryAppId.trim())) {
      return NextResponse.json({ error: 'Invalid recovery app ID' }, { status: 400 });
    }
    const job = await db.jobs.claim(jobId, packagerId, recoveryAppId);

    if (!job) {
      // Job was already claimed or doesn't exist
      return NextResponse.json(
        { error: 'Job not available for claiming', claimed: false },
        { status: 409 }
      );
    }

    // A reclaimed activation may already be live. Failed admission must
    // preserve that evidence, including when a release was withdrawn.
    const verifyingActivation = !!publicationVersion(job);
    const claim = job.intune_app_id ? {
      status: 'uploading', intune_app_id: job.intune_app_id, packager_id: packagerId, claimed_at: job.claimed_at,
    } : { status: 'packaging' };
    try {
      await validateCuratedPackagingJob(job);
    } catch {
      const message = 'The curated release is no longer approved for this packaging configuration.';
      await db.jobs.update(job.id, {
        status: 'failed', ...(!verifyingActivation && { error_code: 'CURATED_RELEASE_UNAVAILABLE' }),
        error_message: message,
        completed_at: new Date().toISOString(),
      }, claim);
      console.error(`[Packager Jobs API] Job ${logValue(job.id)} (${logValue(job.winget_id)} ${logValue(job.version)}) failed: ${message}`);
      return NextResponse.json({ claimed: false, error: 'This curated release is unavailable.' }, { status: 409 });
    }
    try {
      await assertCuratedLicenceAccepted(job.tenant_id, job.winget_id, db);
    } catch (error) {
      if (!(error instanceof CuratedLicenceError)) throw error;
      await db.jobs.update(job.id, {
        status: 'failed', ...(!verifyingActivation && { error_code: error.code }), error_message: error.message,
        completed_at: new Date().toISOString(),
      }, claim);
      console.error(`[Packager Jobs API] Job ${logValue(job.id)} (${logValue(job.winget_id)} ${logValue(job.version)}) failed: ${logValue(error.message)}`);
      return NextResponse.json({ claimed: false, error: error.message, code: error.code }, { status: 409 });
    }
    if (isSupabaseServerConfigured() || isCuratedPackageId(job.winget_id) ||
        (job.package_config as Win32CartItem | null)?.sourceType === 'curated') {
      const item = job.package_config as Win32CartItem | null;
      try {
        await enforceQaGate({
          wingetId: job.winget_id, version: job.version, architecture: job.architecture || undefined,
          installerSha256: job.installer_sha256 || undefined,
          packageProfileSha256: job.execution_profile_sha256 || undefined,
          qaOverride: item?.qaOverride, sourceType: item?.sourceType, curatedReleaseId: item?.curatedReleaseId,
          jobId: job.id, tenantId: job.tenant_id || undefined,
        });
      } catch (error) {
        const message = isQaGateError(error) ? describeQaGateError(error)
          : 'Installer security verification is temporarily unavailable. Packaging remains on hold.';
        // A QA wait can be released into the legacy queue. Keep any existing
        // app on the original job for a safe retry after the hold is lifted.
        const held = await db.jobs.update(job.id, job.intune_app_id ? {
          status: 'failed', error_message: message, completed_at: new Date().toISOString(),
        } : {
          status: 'awaiting_qa', status_message: message, completed_at: null,
          packager_id: null, packager_heartbeat_at: null, claimed_at: null, packaging_started_at: null,
        }, { ...claim, packaging_started_at: job.packaging_started_at });
        if (!held) throw new Error('Could not preserve the installer security hold');
        return NextResponse.json({ claimed: false, error: message }, { status: 409 });
      }
    }
    console.info(`[Packager Jobs API] Job ${logValue(job.id)} (${logValue(job.winget_id)} ${logValue(job.version)}) claimed by packager ${logValue(packagerId)}`);
    return NextResponse.json({
      claimed: true,
      job: withoutTenantCompanyMarkerInJob(job),
    });
  } catch (error) {
    console.error(`[Packager Jobs API] Failed to claim job: ${logValue(databaseErrorText(error) ?? (error instanceof Error ? error.message : String(error)))}`);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/packager/jobs
 * Update job status and progress (heartbeat and status updates)
 */
export async function PATCH(request: NextRequest) {
  const features = getFeatureFlags();

  if (!features.localPackager) {
    return NextResponse.json(
      { error: 'Local packager mode is not enabled' },
      { status: 400 }
    );
  }

  if (!verifyPackagerAuth(request)) {
    return NextResponse.json(
      { error: 'Unauthorized - invalid packager credentials' },
      { status: 401 }
    );
  }

  try {
    const body = await request.json();
    const { jobId, packagerId, status, progressPercent, progressMessage, error: errorMessage, intuneAppId, intuneAppUrl, duplicateInfo } = body;

    if (!jobId || typeof packagerId !== 'string' || !packagerId || packagerId === recoveryOwner) {
      return NextResponse.json(
        { error: 'jobId and packagerId are required' },
        { status: 400 }
      );
    }

    const db = getDatabase();
    const existingJob = await db.jobs.getById(jobId);
    const now = new Date().toISOString();

    // Build update object
    const updateData: Database['public']['Tables']['packaging_jobs']['Update'] = {
      packager_heartbeat_at: now,
    };

    if (status) {
      updateData.status = status;
    }

    if (progressPercent !== undefined) {
      updateData.progress_percent = progressPercent;
    }

    if (progressMessage) {
      updateData.status_message = progressMessage;
    }

    // Handle status transitions
    const active = existingJob?.status === 'packaging' || existingJob?.status === 'uploading';
    const { activationVersion, rejectedActivationVersion, configurationClaim } = body;
    const changingActivation = activationVersion !== undefined || rejectedActivationVersion !== undefined;
    const clearUpload = status === 'failed' && body.noAppCreated === true;
    const protectedFailure = body.errorCode === 'INTUNE_APPROVAL_REQUIRED' || body.errorCode === 'WORKFLOW_RESULT_UNKNOWN';
    if (configurationClaim !== undefined) {
      if (!validConfigurationClaim(configurationClaim) || changingActivation || protectedFailure ||
          status !== 'uploading' || existingJob?.status !== 'uploading' || !intuneAppId ||
          existingJob.intune_app_id !== intuneAppId || !existingJob.claimed_at || body.claimedAt !== existingJob.claimed_at ||
          (existingJob.error_code && pendingActivation(existingJob) !== configurationClaim.version &&
            !ownsConfiguration(existingJob, configurationClaim))) {
        return NextResponse.json({ error: 'Invalid configuration checkpoint' }, { status: 409 });
      }
      Object.assign(updateData, configurationCheckpoint(intuneAppId, configurationClaim));
    }
    if (protectedFailure) {
      // Only a matching worker claim can replace a pending activation with an
      // approval checkpoint. Never turn either outcome into proof of refusal.
      const approval = body.errorCode === 'INTUNE_APPROVAL_REQUIRED';
      const retained = typeof intuneAppId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(intuneAppId);
      if (status !== 'failed' || changingActivation || clearUpload || existingJob?.status !== 'uploading' ||
          !existingJob.claimed_at || body.claimedAt !== existingJob.claimed_at ||
          (existingJob.error_code && !(approval && pendingActivation(existingJob))) ||
          (existingJob.intune_app_id && existingJob.intune_app_id !== intuneAppId) ||
          (intuneAppId != null && (!approval || !retained)) || (intuneAppUrl && !retained) ||
          (body.errorDetails?.intuneAppId ?? null) !== (intuneAppId ?? null)) {
        return NextResponse.json({ error: 'Conflicting upload outcome' }, { status: 409 });
      }
      updateData.error_code = body.errorCode;
      updateData.error_category = approval ? 'approval' : 'system';
      updateData.error_stage = 'upload';
      updateData.error_details = retained
        ? { intuneResourceState: 'retained_existing_app', intuneAppId }
        : { intuneResourceState: 'reconciliation_failed' };
    }
    if (clearUpload) {
      if (intuneAppId || intuneAppUrl || changingActivation || existingJob?.status !== 'uploading' ||
          !existingJob.claimed_at || body.claimedAt !== existingJob.claimed_at ||
          existingJob.intune_app_id || existingJob.intune_app_url || existingJob.error_code) {
        return NextResponse.json({ error: 'Conflicting upload checkpoint' }, { status: 409 });
      }
      updateData.upload_started_at = null;
    }
    if (changingActivation) {
      // Activation is a second checkpoint on the existing app. An acknowledgement
      // lost in transit may be retried, but must never replace a different version.
      const version = activationVersion ?? rejectedActivationVersion;
      if (!validContentVersion(version) || !intuneAppId || existingJob?.status !== 'uploading' ||
          existingJob.intune_app_id !== intuneAppId ||
          (existingJob.error_code && pendingActivation(existingJob) !== version)) {
        return NextResponse.json({ error: 'Invalid activation checkpoint' }, { status: 409 });
      }
      if (status === 'uploading' && activationVersion === version && rejectedActivationVersion === undefined) {
        Object.assign(updateData, activationCheckpoint(intuneAppId, version));
      } else if (status === 'failed' && activationVersion === undefined && pendingActivation(existingJob) === version) {
        updateData.error_code = null;
        updateData.error_details = null;
      } else {
        return NextResponse.json({ error: 'Invalid activation transition' }, { status: 409 });
      }
    }
    if (status === 'uploading') {
      if (!active) {
        return NextResponse.json({ error: 'Job is no longer available for upload' }, { status: 409 });
      }
      if (intuneAppId) {
        if (existingJob?.status !== 'uploading' || (existingJob.intune_app_id && existingJob.intune_app_id !== intuneAppId)) {
          return NextResponse.json({ error: 'Invalid app checkpoint' }, { status: 409 });
        }
        updateData.intune_app_id = intuneAppId;
        if (intuneAppUrl) updateData.intune_app_url = intuneAppUrl;
      }
      updateData.upload_started_at = now;
      updateData.packaging_completed_at = now;
    } else if (status === 'deployed') {
      if (Array.isArray(body.warnings)) {
        Object.assign(updateData, { warnings: body.warnings.filter((w: unknown) => typeof w === 'string') });
      }
      updateData.error_message = null;
      updateData.error_stage = null;
      updateData.error_category = null;
      updateData.error_code = null;
      updateData.error_details = null;
      updateData.completed_at = now;
      if (intuneAppId) updateData.intune_app_id = intuneAppId;
      if (intuneAppUrl) updateData.intune_app_url = intuneAppUrl;
    } else if (status === 'failed') {
      updateData.completed_at = now;
      if (errorMessage) updateData.error_message = errorMessage;
      if (intuneAppId && !existingJob?.intune_app_id) {
        updateData.intune_app_id = intuneAppId;
        if (intuneAppUrl) updateData.intune_app_url = intuneAppUrl;
      }
    } else if (status === 'duplicate_skipped') {
      // Same handling as the hosted callback route: link the existing app and
      // keep duplicateInfo in error_details for the uploads UI; no
      // upload_history record is written for a skip.
      updateData.completed_at = now;
      if (intuneAppId) updateData.intune_app_id = intuneAppId;
      if (intuneAppUrl) updateData.intune_app_url = intuneAppUrl;
      if (duplicateInfo) updateData.error_details = duplicateInfo;
    }

    // Update the job (only if owned by this packager)
    // Preserve the legacy progress field for SQLite clients alongside the uploads message.
    const data = progressMessage && isSqliteMode()
      ? { ...updateData, progress_message: progressMessage }
      : updateData;
    if (status && (!existingJob || ['cancelled', 'queued'].includes(existingJob.status))) {
      return NextResponse.json({ error: 'Job unavailable or cancelled' }, { status: 409 });
    }
    const storedConfig = existingJob?.package_config;
    const repairing = status === 'deployed' && storedConfig && typeof storedConfig === 'object'
      && !Array.isArray(storedConfig) && storedConfig.localConfigurationRepair === true;
    if (repairing && (!intuneAppId || existingJob?.intune_app_id !== intuneAppId ||
        existingJob.packager_id !== packagerId || !(await db.uploadHistory.hasForJob(jobId)))) {
      return NextResponse.json({ error: 'Configuration repair does not match the recorded deployment' }, { status: 409 });
    }
    const repeat = status === 'deployed' && existingJob?.status === 'deployed';
    if (status === 'deployed' && existingJob?.intune_app_id && existingJob.intune_app_id !== intuneAppId) {
      return NextResponse.json({ error: 'Deployment does not match the app checkpoint' }, { status: 409 });
    }
    if (repeat && (!intuneAppId || existingJob.packager_id !== packagerId || existingJob.intune_app_id !== intuneAppId)) {
      return NextResponse.json({ error: 'Deployment does not match the stored result' }, { status: 409 });
    }

    // Every local deployment needs a durable upload-history record. Use the
    // same recovery lease even when there is no cart policy to apply.
    let initialPolicy: AppUpdatePolicy | null | undefined;
    if (!repeat && !repairing && status === 'deployed' && existingJob?.tenant_id && existingJob.packager_id === packagerId) {
      const config = existingJob.package_config;
      const variant = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
      let pendingPackagerPolicy = 'history';
      if (variant.updateMode !== 'sameApp' && (!existingJob.is_auto_update || parseCartUpdatePolicy(config) ||
          variant.separateUpdateOnlyApp === true || variant.updateOnlyCompanion === true)) {
        // The deployment trigger captures the manual revision and fills in
        // any failed lookup, including one for an automatic deployment.
        pendingPackagerPolicy = 'unknown';
        try {
          const policy = await db.updatePolicies.getByKey(existingJob.user_id, existingJob.tenant_id, existingJob.winget_id);
          if (!existingJob.is_auto_update) initialPolicy = policy;
          pendingPackagerPolicy = policy ? policy.id + ':' + policy.updated_at : 'absent';
        } catch (error) {
          console.error(`[Packager Jobs API] Policy version read failed for job ${logValue(existingJob.id)} (code: ${safeErrorCode(error)})`);
        }
      }
      // Only this report has the original policy snapshot. Reserve it in
      // the deployment write, before history insertion and dependency work.
      data.package_config = { ...variant, pendingPackagerPolicy, pendingPackagerReportUntil: Date.now() + POLICY_LEASE_MS };
    }
    let job = repeat ? existingJob : null;
    if (!repeat && (status !== 'failed' || active)) {
      job = await db.jobs.update(jobId, data, {
        packager_id: packagerId,
        ...(status && existingJob ? { status: existingJob.status } : {}),
        ...(clearUpload ? { claimed_at: body.claimedAt, intune_app_id: null, intune_app_url: null, error_code: null } : {}),
        ...(status === 'deployed' && body.claimedAt ? { claimed_at: body.claimedAt } : {}),
        // Activation and configuration both use WORKFLOW_RESULT_UNKNOWN.
        // Match the exact prior details so a delayed writer cannot roll back
        // a configuration claim or take over a different worker's operation.
        ...(changingActivation || configurationClaim || protectedFailure ? {
          error_code: existingJob?.error_code ?? null, claimed_at: existingJob?.claimed_at ?? null,
          intune_app_id: existingJob?.intune_app_id ?? null,
          ...(existingJob?.error_code && { error_details: JSON.stringify(existingJob.error_details) }),
        } : {}),
        ...(updateData.intune_app_id && (status === 'failed' || status === 'uploading' || status === 'deployed')
          ? { intune_app_id: existingJob?.intune_app_id ?? null } : {}),
      });
    }

    if (!job && protectedFailure) {
      return NextResponse.json({ error: 'Upload checkpoint changed' }, { status: 409 });
    }
    if (!job && status === 'failed') {
      // A worker can report a failed create after cleanup already timed it out.
      // Only fill a missing checkpoint. Keep the original error and completion.
      const checkpoint = intuneAppId && await db.jobs.update(jobId, {
        intune_app_id: intuneAppId, ...(intuneAppUrl ? { intune_app_url: intuneAppUrl } : {}),
      }, { packager_id: packagerId, status: 'failed', intune_app_id: null });
      return checkpoint
        ? NextResponse.json({ updated: true, job: withoutTenantCompanyMarkerInJob(checkpoint) })
        : NextResponse.json({ error: 'Job is no longer active' }, { status: 409 });
    }

    let transitioned = !!job && !repeat;
    if (!job && updateData.completed_at) {
      // Cleanup can fail the job between the read and write without releasing the claim.
      job = await db.jobs.update(jobId, data, {
        packager_id: packagerId, status: 'failed',
        ...(status === 'deployed' && body.claimedAt ? { claimed_at: body.claimedAt } : {}),
        ...(status === 'deployed' ? { intune_app_id: existingJob?.intune_app_id ?? null } : {}),
      });
      transitioned = !!job;
      if (!job && status === 'deployed' && intuneAppId) {
        const current = await db.jobs.getById(jobId);
        if (current?.status === 'deployed' && current.packager_id === packagerId && current.intune_app_id === intuneAppId) {
          job = current;
        }
      }
    }
    if (!job) {
      return NextResponse.json(
        { error: 'Failed to update job or job not owned by this packager' },
        { status: status === 'uploading' ? 409 : 400 }
      );
    }

    // Log terminal transitions once, so the server log shows the outcome of
    // every deployment the local packager runs.
    if (transitioned && status && status !== existingJob?.status) {
      const label = `Job ${logValue(job.id)} (${logValue(job.winget_id)} ${logValue(job.version)})`;
      if (status === 'failed') {
        console.error(`[Packager Jobs API] ${label} failed: ${logValue(errorMessage) || 'Unknown error'}`);
      } else if (status === 'deployed') {
        console.info(`[Packager Jobs API] ${label} deployed to Intune`);
      } else if (status === 'duplicate_skipped') {
        console.info(`[Packager Jobs API] ${label} skipped as a duplicate of an existing Intune app`);
      }
    }

    // Record deployments in upload_history so update checks can track versions.
    if (!repairing && status === 'deployed' && job.intune_app_id) {
      const result = await finishDeployment(db, job, transitioned ? 'initial' : 'retry', initialPolicy);
      if (result) return result;
    }

    return NextResponse.json({ updated: true, job: withoutTenantCompanyMarkerInJob(job) });
  } catch (error) {
    console.error(`[Packager Jobs API] Failed to update job: ${logValue(databaseErrorText(error) ?? (error instanceof Error ? error.message : String(error)))}`);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/packager/jobs
 * Release a claimed job (allows re-claiming by another packager)
 */
export async function DELETE(request: NextRequest) {
  const features = getFeatureFlags();

  if (!features.localPackager) {
    return NextResponse.json(
      { error: 'Local packager mode is not enabled' },
      { status: 400 }
    );
  }

  if (!verifyPackagerAuth(request)) {
    return NextResponse.json(
      { error: 'Unauthorized - invalid packager credentials' },
      { status: 401 }
    );
  }

  try {
    const { searchParams } = new URL(request.url);
    const jobId = searchParams.get('jobId');
    const packagerId = searchParams.get('packagerId');

    if (!jobId || !packagerId || packagerId === recoveryOwner) {
      return NextResponse.json(
        { error: 'jobId and packagerId query parameters are required' },
        { status: 400 }
      );
    }

    const db = getDatabase();

    // Release the job back to queued state
    const job = await db.jobs.release(jobId, packagerId);

    if (!job) {
      return NextResponse.json(
        { error: 'Failed to release job or job not owned by this packager' },
        { status: 400 }
      );
    }

    return NextResponse.json({ released: true, job: withoutTenantCompanyMarkerInJob(job) });
  } catch {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
