/**
 * Packager Jobs API
 * Provides endpoints for the local packager to claim and update jobs
 */

import { NextRequest, NextResponse } from 'next/server';
import type { DatabaseAdapter, PackagingJob } from '@/lib/db/types';
import { logValue } from '@/lib/server-log';
import { getDatabase, isSqliteMode, verifyPackagerApiKey } from '@/lib/db';
import { databaseErrorText, errorForLog } from '@/lib/db/error-log';
import { rewireParentsAfterDeployment } from '@/lib/auto-update/parent-dependency-rewire';
import { isSupabaseServerConfigured } from '@/lib/supabase';
import { enforceQaGate, describeQaGateError, isQaGateError } from '@/lib/qa/gate';
import type { Database } from '@/types/database';
import type { Win32CartItem } from '@/types/upload';
import type { AppUpdatePolicy } from '@/types/update-policies';
import { getFeatureFlags } from '@/lib/features';
import { ensureUpdatePolicy, parseCartUpdatePolicy } from '@/lib/update-policies/ensure-policy';
import { validateCuratedPackagingJob } from '@/lib/curated-catalog/server';
import { assertCuratedLicenceAccepted, CuratedLicenceError } from '@/lib/curated-catalog/licence';
import { isCuratedPackageId } from '@/lib/curated-catalog/core.mjs';
import { withoutTenantCompanyMarkerInJob } from '@/lib/package-defaults';

const POLICY_LEASE_MS = 30_000;

function safeErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'unknown';
}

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

    if (status === 'queued') await reconcileDeployments(db);
    const jobs = await db.jobs.getByStatus(status, limit, true);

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
    const active = existingJob?.status === 'packaging' || existingJob?.status === 'uploading';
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
        ...(updateData.intune_app_id && (status === 'failed' || status === 'uploading' || status === 'deployed')
          ? { intune_app_id: existingJob?.intune_app_id ?? null } : {}),
      });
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

// A packager may exit before its terminal retries succeed. Keep the queue
// available even if an individual deployment or the maintenance scan fails.
async function reconcileDeployments(db: DatabaseAdapter) {
  try {
    const pending = await db.jobs.getPendingPackagerPolicies(5);
    for (const job of pending) {
      try {
        await finishDeployment(db, job, 'poll');
      } catch (error) {
        console.error(`[Packager Jobs API] Deployment recovery failed for job ${logValue(job.id)} (code: ${safeErrorCode(error)})`);
      }
    }
  } catch (error) {
    console.error(`[Packager Jobs API] Deployment scan failed (code: ${safeErrorCode(error)})`);
  }
}

async function recordDeployment(db: DatabaseAdapter, job: PackagingJob, pending: boolean) {
  if (!job.intune_app_id) throw new Error('Missing deployed app');
  if (!(await db.uploadHistory.hasForJob(job.id))) {
    // Older reports used random IDs. Concurrent inserts now share the job key.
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
        deployed_at: job.completed_at ?? undefined,
      });
    } catch (historyError) {
      const code = safeErrorCode(historyError);
      if (!(await db.uploadHistory.hasForJob(job.id).catch(() => false))) {
        console.error(`[Packager Jobs API] History write failed for job ${logValue(job.id)} (code: ${code})`);
        throw new Error('Upload history unavailable');
      }
      if (!pending && (code === '23505' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY')) {
        return false;
      }
    }
  }

  await rewireParentsAfterDeployment(db, job);

  return true;
}

async function finishDeployment(db: DatabaseAdapter, job: PackagingJob, source: 'initial' | 'retry' | 'poll',
  initialPolicy?: AppUpdatePolicy | null) {
  if (!job.intune_app_id) return;
  const { packager_id: packagerId } = job;
  const config = job.package_config;
  let variant = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const reportUntil = variant.pendingPackagerReportUntil;
  if (source !== 'initial' && typeof reportUntil === 'number' && reportUntil > Date.now()) {
    if (source === 'poll') return;
    return NextResponse.json({ error: 'Deployment is still being recorded' }, { status: 503 });
  }
  if (source !== 'poll') {
    try {
      if (!await recordDeployment(db, job, !!variant.pendingPackagerPolicy)) {
        return NextResponse.json({ updated: true, job: withoutTenantCompanyMarkerInJob(job) });
      }
    } catch (error) {
      // Release a failed report immediately. Tracking or a paired deployment
      // may have advanced the revision since the original status write.
      if (source === 'initial' && typeof reportUntil === 'number') {
        const latest = await db.jobs.getById(job.id);
        const current = latest?.package_config;
        if (latest && current && typeof current === 'object' && !Array.isArray(current) &&
            current.pendingPackagerReportUntil === reportUntil && typeof current.pendingPackagerPolicy === 'string') {
          const { pendingPackagerReportUntil: _until, ...pending } = current;
          await db.jobs.update(job.id, { package_config: pending }, {
            status: 'deployed', packager_id: packagerId, intune_app_id: job.intune_app_id,
            updated_at: latest.updated_at, 'package_config->>pendingPackagerPolicy': current.pendingPackagerPolicy,
          });
        }
      }
      throw error;
    }
  }
  const { tenant_id: tenantId, intune_app_id: appId } = job;
  for (let attempt = 0; tenantId && typeof variant.pendingPackagerPolicy === 'string'; attempt++) {
    const { pendingPackagerPolicy, pendingPackagerReportUntil: _until, ...settings } = variant;
    const lease = /^saving:(\d+):(.+)$/.exec(pendingPackagerPolicy);
    const revision = lease?.[2] ?? pendingPackagerPolicy;
    const busy = lease && Number(lease[1]) > Date.now();
    const token = 'saving:' + (Date.now() + POLICY_LEASE_MS) + ':' + revision;
    const claimed = busy ? null : await db.jobs.update(job.id, {
      package_config: { ...settings, pendingPackagerPolicy: token },
    }, {
      status: 'deployed', packager_id: packagerId, intune_app_id: appId,
      updated_at: job.updated_at, 'package_config->>pendingPackagerPolicy': pendingPackagerPolicy,
    });
    if (!claimed) {
      if (source === 'poll') return;
      if (busy) await new Promise(resolve => setTimeout(resolve, 25));
      const latest = await db.jobs.getById(job.id);
      if (latest?.packager_id !== packagerId || latest?.intune_app_id !== appId || latest.status !== 'deployed') {
        return NextResponse.json({ error: 'Deployment changed' }, { status: 409 });
      }
      job = latest;
      const current = latest.package_config;
      variant = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
      if (!variant.pendingPackagerPolicy) break;
      if (attempt >= 2) return NextResponse.json({ error: 'Deployment policy is still being saved' }, { status: 503 });
      continue;
    }
    // Claim before poll-side history work so a failed insert rotates to the
    // back of the queue and a crashed writer can be reclaimed after expiry.
    if (source === 'poll') await recordDeployment(db, claimed, true);
    const policyResult = revision === 'history'
      ? { status: 'skipped', reason: 'no_policy_change' } as const
      : await ensureUpdatePolicy({
        userId: job.user_id,
        tenantId,
        wingetId: job.winget_id,
        policyType: parseCartUpdatePolicy(settings),
        // Only a first report may merge concurrent edits. A replay must
        // still respect the policy revision captured at deployment.
        expectedPolicy: revision,
        initialPolicy: source === 'initial' && !lease ? initialPolicy : undefined,
        initialAutomaticJob: source === 'initial' && !lease && job.is_auto_update ? claimed : undefined,
        deployedVersion: job.version,
        packagingJobId: job.id,
        ...(job.is_auto_update ? { isAutoUpdate: true } : {}),
        ...(!job.is_auto_update && variant?.startOver === true ? {
          startOver: true,
          ...(typeof variant.splitStandardJobId === 'string' ? { splitStandardJobId: variant.splitStandardJobId } : {}),
          ...(variant.updateOnlyCompanion === true && typeof variant.updateOnlyCompanionOf === 'string'
            ? { updateOnlyCompanionOf: variant.updateOnlyCompanionOf } : {}),
        } : {}),
        ...(variant?.separateUpdateOnlyApp === true ? { separateUpdateOnlyApp: true } : {}),
        ...(variant?.updateOnlyCompanion === true ? { updateOnlyCompanion: true, intuneAppId: appId } : {}),
      });
    const settled = policyResult.status === 'saved' ||
      (policyResult.status === 'skipped' && policyResult.reason === 'no_policy_change');
    const saved = await db.jobs.update(job.id, {
      package_config: settled ? settings : { ...settings, pendingPackagerPolicy: revision },
    }, {
      status: 'deployed', packager_id: packagerId, intune_app_id: appId,
      updated_at: claimed.updated_at, 'package_config->>pendingPackagerPolicy': token,
    });
    if (!settled) {
      console.warn(`[Packager Jobs API] Update policy not saved for job ${job.id}:`,
        policyResult.status === 'error' ? { ...policyResult, error: errorForLog(policyResult.error) } : policyResult);
    }
    if (!settled || !saved) return NextResponse.json({ error: 'Deployment policy needs a retry' }, { status: 503 });
    job = saved;
    break;
  }

  if (tenantId && job.completed_at && variant.updateOnlyCompanion !== true) {
    try {
      await db.updateCheckResults.deleteBeforeDeployment(job.user_id, tenantId, job.winget_id, job.completed_at);
    } catch (error) {
      console.error(`[Packager Jobs API] Cleanup failed for job ${logValue(job.id)} (code: ${safeErrorCode(error)})`);
    }
  }
  if (source !== 'poll') return NextResponse.json({ updated: true, job: withoutTenantCompanyMarkerInJob(job) });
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
