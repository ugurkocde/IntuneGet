/**
 * Packager Jobs API
 * Provides endpoints for the local packager to claim and update jobs
 */

import { NextRequest, NextResponse } from 'next/server';
import { logValue } from '@/lib/server-log';
import { getDatabase, isSqliteMode, verifyPackagerApiKey } from '@/lib/db';
import { rewireParentsAfterDeployment } from '@/lib/auto-update/parent-dependency-rewire';
import { createServerClient, isSupabaseServerConfigured } from '@/lib/supabase';
import { enforceQaGate, describeQaGateError, isQaGateError } from '@/lib/qa/gate';
import type { Database } from '@/types/database';
import type { Win32CartItem } from '@/types/upload';
import { getFeatureFlags } from '@/lib/features';
import { ensureUpdatePolicy, parseCartUpdatePolicy } from '@/lib/update-policies/ensure-policy';
import { validateCuratedPackagingJob } from '@/lib/curated-catalog/server';
import { assertCuratedLicenceAccepted, CuratedLicenceError } from '@/lib/curated-catalog/licence';
import { isCuratedPackageId } from '@/lib/curated-catalog/core.mjs';
import { withoutTenantCompanyMarkerInJob } from '@/lib/package-defaults';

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

    const jobs = await db.jobs.getByStatus(status, limit, true);

    return NextResponse.json({ jobs: (jobs || []).map(withoutTenantCompanyMarkerInJob) });
  } catch (error) {
    console.error(`[Packager Jobs API] Failed to list jobs: ${logValue(error instanceof Error ? error.message : String(error))}`);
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
    const { jobId, packagerId } = body;

    if (!jobId || !packagerId) {
      return NextResponse.json(
        { error: 'jobId and packagerId are required' },
        { status: 400 }
      );
    }

    const db = getDatabase();

    // Atomically claim the job (only if still queued)
    const job = await db.jobs.claim(jobId, packagerId);

    if (!job) {
      // Job was already claimed or doesn't exist
      return NextResponse.json(
        { error: 'Job not available for claiming', claimed: false },
        { status: 409 }
      );
    }

    try {
      await validateCuratedPackagingJob(job);
    } catch {
      const message = 'The curated release is no longer approved for this packaging configuration.';
      await db.jobs.update(job.id, {
        status: 'failed', error_code: 'CURATED_RELEASE_UNAVAILABLE',
        error_message: message,
        completed_at: new Date().toISOString(),
      }, { status: 'packaging' });
      console.error(`[Packager Jobs API] Job ${logValue(job.id)} (${logValue(job.winget_id)} ${logValue(job.version)}) failed: ${message}`);
      return NextResponse.json({ claimed: false, error: 'This curated release is unavailable.' }, { status: 409 });
    }
    try {
      await assertCuratedLicenceAccepted(job.tenant_id, job.winget_id, db);
    } catch (error) {
      if (!(error instanceof CuratedLicenceError)) throw error;
      await db.jobs.update(job.id, {
        status: 'failed', error_code: error.code, error_message: error.message,
        completed_at: new Date().toISOString(),
      }, { status: 'packaging' });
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
        const held = await db.jobs.update(job.id, {
          status: 'awaiting_qa', status_message: message, completed_at: null,
          packager_id: null, packager_heartbeat_at: null, claimed_at: null, packaging_started_at: null,
        }, { status: 'packaging', packaging_started_at: job.packaging_started_at });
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
    console.error(`[Packager Jobs API] Failed to claim job: ${logValue(error instanceof Error ? error.message : String(error))}`);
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

    if (!jobId || !packagerId) {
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
    if (status === 'uploading') {
      updateData.upload_started_at = now;
      updateData.packaging_completed_at = now;
    } else if (status === 'deployed') {
      updateData.completed_at = now;
      if (intuneAppId) updateData.intune_app_id = intuneAppId;
      if (intuneAppUrl) updateData.intune_app_url = intuneAppUrl;
    } else if (status === 'failed') {
      updateData.completed_at = now;
      if (errorMessage) updateData.error_message = errorMessage;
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
    let job = await db.jobs.update(jobId, data, {
      packager_id: packagerId,
      ...(status && existingJob ? { status: existingJob.status } : {}),
    });

    if (!job && updateData.completed_at) {
      // Cleanup can fail the job between the read and write without releasing the claim.
      job = await db.jobs.update(jobId, data, { packager_id: packagerId, status: 'failed' });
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
        { status: 400 }
      );
    }

    // Log terminal transitions once, so the server log shows the outcome of
    // every deployment the local packager runs.
    if (status && status !== existingJob?.status) {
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
    if (status === 'deployed' && job.intune_app_id && !(await db.uploadHistory.hasForJob(job.id))) {
      // Older reports used random IDs. New reports share a primary key even across concurrent retries.
      try {
        await db.uploadHistory.create({
          id: job.id,
          packaging_job_id: job.id,
          user_id: job.user_id,
          winget_id: job.winget_id,
          version: job.version,
          display_name: job.display_name,
          publisher: job.publisher,
          intune_app_id: job.intune_app_id,
          intune_app_url: job.intune_app_url,
          intune_tenant_id: job.tenant_id,
        });
      } catch (historyError) {
        if (!(await db.uploadHistory.hasForJob(job.id))) throw historyError;
        // Only a key conflict identifies another writer. A lost response still needs follow-up work.
        const code = (historyError as { code?: string } | null)?.code;
        if (code === '23505' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
          return NextResponse.json({ updated: true, job: withoutTenantCompanyMarkerInJob(job) });
        }
      }

      await rewireParentsAfterDeployment(db, job);

      // Materialize an update policy chosen in the cart, now that the
      // upload_history row exists to anchor original_upload_history_id.
      const variant = job.package_config as {
        updateMode?: string; separateUpdateOnlyApp?: true; updateOnlyCompanion?: true;
      } | null;
      const chosenPolicy = parseCartUpdatePolicy(job.package_config);
      if (variant?.updateMode !== 'sameApp' && job.tenant_id && (!job.is_auto_update || chosenPolicy ||
          variant?.separateUpdateOnlyApp === true || variant?.updateOnlyCompanion === true)) {
        const policyResult = await ensureUpdatePolicy({
          userId: job.user_id,
          tenantId: job.tenant_id,
          wingetId: job.winget_id,
          policyType: chosenPolicy,
          deployedVersion: job.version,
          packagingJobId: job.id,
          ...(variant?.separateUpdateOnlyApp === true ? { separateUpdateOnlyApp: true } : {}),
          ...(variant?.updateOnlyCompanion === true ? { updateOnlyCompanion: true, intuneAppId: job.intune_app_id } : {}),
        });
        if (policyResult.status !== 'saved' &&
            !(policyResult.status === 'skipped' && policyResult.reason === 'no_policy_change')) {
          console.warn(`[Packager Jobs API] Update policy not saved for job ${job.id}:`, policyResult);
        }
      }

      // Clean up stale update_check_results so the Updates page no longer
      // shows "update available" for the app that was just deployed.
      if (job.tenant_id && job.winget_id && variant?.updateOnlyCompanion !== true) {
        try {
          const supabase = createServerClient();
          await supabase
            .from('update_check_results')
            .delete()
            .eq('user_id', job.user_id)
            .eq('tenant_id', job.tenant_id)
            .eq('winget_id', job.winget_id);
        } catch (cleanupError) {
          console.error(
            `[Packager Jobs API] Failed to clean up update_check_results for job ${job.id}:`,
            cleanupError
          );
        }
      }
    }

    return NextResponse.json({ updated: true, job: withoutTenantCompanyMarkerInJob(job) });
  } catch (error) {
    console.error(`[Packager Jobs API] Failed to update job: ${logValue(error instanceof Error ? error.message : String(error))}`);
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

    if (!jobId || !packagerId) {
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
