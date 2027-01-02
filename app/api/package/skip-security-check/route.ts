import { NextRequest, NextResponse } from 'next/server';
import { parseAccessToken } from '@/lib/auth-utils';
import { getDatabase } from '@/lib/db';
import { databaseErrorCode, errorForLog } from '@/lib/db/error-log';
import { createServerClient, isSupabaseServerConfigured } from '@/lib/supabase';
import { resolveTargetTenantId } from '@/lib/msp/tenant-resolution';
import { requireTenantWriteAccess } from '@/lib/auth/tenant-write-access';
import { loadInstallerSecurityHolds } from '@/lib/qa/installer-security-holds';
import { normalizeInstallerSha256 } from '@/lib/qa/security-hold-skip';
import {
  isMissingSkipAuditTableError,
  SKIP_SECURITY_CHECK_UNAVAILABLE,
  SKIP_SECURITY_CHECK_UNAVAILABLE_MESSAGE,
} from '@/lib/qa/security-hold-skip-availability';
import { getPackageCompatibilityBlock } from '@/lib/package-eligibility';
import { describeQaGateError, exactPayloadFailureQuery, QaGateNotPassedError } from '@/lib/qa/gate';
import type { Win32CartItem } from '@/types/upload';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const validCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 9999 ? value : null;

const validTime = (value: string | null | undefined): string | null =>
  value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;

interface SkipRequestBody {
  jobId?: unknown;
  confirmed?: unknown;
  installerSha256?: unknown;
}

const NO_STORE = { 'Cache-Control': 'no-store' };

function skipUnavailableResponse() {
  return NextResponse.json(
    { error: SKIP_SECURITY_CHECK_UNAVAILABLE_MESSAGE, code: SKIP_SECURITY_CHECK_UNAVAILABLE },
    { status: 503, headers: NO_STORE }
  );
}

/**
 * GET /api/package/skip-security-check
 * Cheap availability probe for the UI: can the skip audit table be read at all?
 * Display only. It never authorizes a skip; the audit write in POST is the gate,
 * so the response is never cacheable.
 */
export async function GET(request: NextRequest) {
  try {
    const user = await parseAccessToken(request.headers.get('Authorization'));
    if (!user) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401, headers: NO_STORE });
    }

    if (!isSupabaseServerConfigured()) {
      return NextResponse.json({ available: false }, { headers: NO_STORE });
    }

    // A plain GET select with limit(0): a HEAD request to a missing table comes
    // back with an empty body, which supabase-js reports without an error code.
    const { data, count, error } = await createServerClient()
      .from('qa_security_hold_skips')
      .select('id', { count: 'exact' })
      .limit(0);

    // Only a PostgREST answer proves the table exists: it carries a rows array and a
    // Content-Range count. An empty upstream response ({ data: null }) or a 404 with an
    // array body (no count) stays unknown.
    if (!error && Array.isArray(data) && typeof count === 'number') {
      return NextResponse.json({ available: true }, { headers: NO_STORE });
    }
    if (isMissingSkipAuditTableError(error)) {
      return NextResponse.json({ available: false }, { headers: NO_STORE });
    }

    console.error('[Skip Security Check] Availability check failed.');
    return NextResponse.json(
      { error: 'Could not check whether skipping is available.' },
      { status: 503, headers: NO_STORE }
    );
  } catch {
    console.error('[Skip Security Check] Availability check failed.');
    return NextResponse.json(
      { error: 'Could not check whether skipping is available.' },
      { status: 503, headers: NO_STORE }
    );
  }
}

/**
 * POST /api/package/skip-security-check
 * Records a tenant-admin opt-in skip for one job, one tenant, one version, and
 * one exact installer SHA-256. Never modifies global qa_installer_security_holds.
 * Verdict numbers are always read server-side from hold/reputation/QA rows.
 */
export async function POST(request: NextRequest) {
  try {
    const user = await parseAccessToken(request.headers.get('Authorization'));
    if (!user) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }

    if (!isSupabaseServerConfigured()) {
      return NextResponse.json(
        { error: 'Security check skips are only available in hosted mode.' },
        { status: 400 }
      );
    }

    let body: SkipRequestBody;
    try {
      body = (await request.json()) as SkipRequestBody;
    } catch {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : '';
    if (!UUID_PATTERN.test(jobId)) {
      return NextResponse.json({ error: 'A valid jobId is required.' }, { status: 400 });
    }

    if (body.confirmed !== true) {
      return NextResponse.json(
        { error: 'Explicit confirmation is required to skip the security check.' },
        { status: 400 }
      );
    }

    const db = getDatabase();
    const job = await db.jobs.getById(jobId);

    if (!job || job.archived_at || job.cancelled_at) {
      return NextResponse.json({ error: 'Job not found' }, { status: 404 });
    }

    if (!job.tenant_id) {
      return NextResponse.json(
        { error: 'This job is not bound to a tenant.' },
        { status: 403 }
      );
    }

    const supabase = createServerClient();
    const { tenantId, errorResponse } = await resolveTargetTenantId({
      supabase,
      userId: user.userId,
      tokenTenantId: user.tenantId,
      requestedTenantId: job.tenant_id,
      requiredPermission: 'deploy_apps',
    });

    if (errorResponse) {
      return errorResponse;
    }

    if (tenantId !== job.tenant_id) {
      return NextResponse.json(
        { error: 'Not authorized to modify deployments in this tenant.' },
        { status: 403 }
      );
    }

    const denied = await requireTenantWriteAccess({ user, authHeader: request.headers.get('Authorization'), tenantId });
    if (denied) return denied;

    if (job.github_run_id || job.callback_run_id || job.intune_app_id) {
      return NextResponse.json(
        { error: 'This deployment has already started or completed.' },
        { status: 409 }
      );
    }

    const config = job.package_config as Win32CartItem | null;
    if (config?.sourceType === 'custom') {
      return NextResponse.json(
        { error: 'Custom applications do not use hosted reputation holds.' },
        { status: 409 }
      );
    }

    const normalizedSha256 = normalizeInstallerSha256(job.installer_sha256);
    if (!normalizedSha256) {
      return NextResponse.json(
        { error: 'This deployment does not have a verified installer SHA-256 hash.' },
        { status: 409 }
      );
    }

    // If the client passed the hash displayed in the confirmation dialog,
    // verify it matches the server's current job hash (reject stale dialogs).
    if (body.installerSha256 !== undefined) {
      const clientSha256 = normalizeInstallerSha256(
        typeof body.installerSha256 === 'string' ? body.installerSha256 : null
      );
      if (!clientSha256 || clientSha256 !== normalizedSha256) {
        return NextResponse.json(
          { error: 'The installer hash has changed. Refresh the page and review the current findings before continuing.' },
          { status: 409 }
        );
      }
    }

    const isAwaitingQa = job.status === 'awaiting_qa';
    const isTerminalSecurityFlagged =
      job.status === 'failed' && job.error_code === 'QA_SECURITY_FLAGGED_CURRENT_VERSION';
    const isPretestQaFailed =
      job.status === 'qa_failed' && job.error_code === 'QA_FAILED_EXECUTION_PROFILE';

    if (!isAwaitingQa && !isTerminalSecurityFlagged && !isPretestQaFailed) {
      return NextResponse.json(
        { error: 'This deployment is not in a state where a security hold can be skipped.' },
        { status: 409 }
      );
    }

    const architecture = (job.architecture || 'x64').trim().toLowerCase();
    const payload = {
      wingetId: job.winget_id,
      version: job.version,
      architecture,
      installerSha256: normalizedSha256.toUpperCase(),
    };
    const compatibilityBlock = await getPackageCompatibilityBlock(supabase, payload);
    if (compatibilityBlock) {
      return NextResponse.json(
        { error: 'This installer has a compatibility block and cannot be skipped.' },
        { status: 409 }
      );
    }

    // Read all security hold and VirusTotal verdict evidence strictly server-side.
    const [holds, reputationRes, resultsRes, failureRes] = await Promise.all([
      loadInstallerSecurityHolds(supabase, [normalizedSha256]),
      supabase
        .from('catalog_file_reputation')
        .select('sha256,status,malicious,suspicious,total_engines,analyzed_at')
        .eq('sha256', normalizedSha256)
        .maybeSingle(),
      supabase
        .from('qa_package_results')
        .select('virustotal_status,virustotal_malicious,virustotal_suspicious,virustotal_total_engines,virustotal_scanned_at_utc')
        .eq('winget_id', job.winget_id)
        .eq('tested_version', job.version)
        .eq('architecture', architecture)
        .eq('installer_sha256', normalizedSha256.toUpperCase())
        .order('tested_at_utc', { ascending: false })
        .limit(1).maybeSingle(),
      exactPayloadFailureQuery(supabase, payload),
    ]);

    if (reputationRes.error || resultsRes.error || failureRes.error) {
      return NextResponse.json(
        { error: 'Security verdict data is temporarily unavailable. Please try again.' },
        { status: 503 }
      );
    }

    const hold = holds.get(normalizedSha256);
    const cached = reputationRes.data ?? undefined;
    const qaResult = resultsRes.data;

    if (failureRes.data || (isPretestQaFailed && !hold)) {
      return NextResponse.json(
        { error: 'This deployment failed installation testing rather than a security hold.' },
        { status: 409 }
      );
    }

    const expectedReputationMessage = describeQaGateError(
      new QaGateNotPassedError({
        wingetId: job.winget_id,
        version: job.version,
        architecture,
        installerSha256: '',
        packageProfileSha256: '',
        reason: 'reputation',
      })
    );

    const hasReputationEvidence = Boolean(
      hold ||
      isTerminalSecurityFlagged ||
      (cached?.status === 'found' && ((cached.malicious ?? 0) > 0 || (cached.suspicious ?? 0) > 0)) ||
      (qaResult && (
        (qaResult.virustotal_malicious ?? 0) > 0 ||
        (qaResult.virustotal_suspicious ?? 0) > 0 ||
        ['flagged', 'suspicious', 'not_found', 'error', 'skipped', 'unknown'].includes(qaResult.virustotal_status ?? '')
      )) ||
      (isAwaitingQa && (
        job.error_code === 'QA_NOT_PASSED_CURRENT_VERSION' ||
        job.status_message === expectedReputationMessage
      ))
    );

    if (!hasReputationEvidence) {
      return NextResponse.json(
        { error: 'This deployment is not on a security or reputation hold.' },
        { status: 409 }
      );
    }

    // Derive server-side verdict snapshot from DB rows only.
    const cachedScan = cached?.status === 'found'
      ? {
          malicious: validCount(cached.malicious),
          suspicious: validCount(cached.suspicious),
          totalEngines: validCount(cached.total_engines),
          analyzedAt: validTime(cached.analyzed_at),
        }
      : undefined;
    const qaScan = qaResult
      ? {
          malicious: validCount(qaResult.virustotal_malicious),
          suspicious: validCount(qaResult.virustotal_suspicious),
          totalEngines: validCount(qaResult.virustotal_total_engines),
          analyzedAt: validTime(qaResult.virustotal_scanned_at_utc),
        }
      : undefined;

    const heldMalicious = hold?.malicious;
    const chosenScan = [cachedScan, qaScan]
      .filter((scan): scan is NonNullable<typeof scan> => Boolean(
        scan && (
          heldMalicious === undefined
            ? (scan.malicious ?? 0) > 0 || (scan.suspicious ?? 0) > 0
            : scan.malicious === heldMalicious && (heldMalicious > 0 || (scan.suspicious ?? 0) > 0)
        )
      ))
      .sort((a, b) => (b.analyzedAt ?? '').localeCompare(a.analyzedAt ?? ''))[0];

    const maliciousVerdicts = chosenScan?.malicious ?? (heldMalicious !== undefined ? heldMalicious : null);
    const suspiciousVerdicts = chosenScan?.suspicious ?? null;
    const totalEngines = chosenScan?.totalEngines ?? null;
    const analyzedAt = chosenScan?.analyzedAt ?? null;
    const holdReason = hold?.reason ?? (isTerminalSecurityFlagged ? 'VirusTotal flagged this installer.' : 'Reputation hold');

    const now = new Date().toISOString();
    const actor = (user.userEmail && user.userEmail.trim()) || user.userId;

    const { data: insertedRows, error: insertError } = await supabase
      .from('qa_security_hold_skips')
      .insert({
        job_id: job.id,
        tenant_id: tenantId,
        winget_id: job.winget_id,
        version: job.version,
        installer_sha256: normalizedSha256,
        actor_user_id: user.userId,
        actor_email: user.userEmail || null,
        malicious_verdicts: maliciousVerdicts,
        suspicious_verdicts: suspiciousVerdicts,
        total_engines: totalEngines,
        analyzed_at: analyzedAt,
        hold_reason: holdReason,
        skipped_at: now,
      })
      .select('id');

    if (insertError) {
      if (insertError.code === '23505') {
        return NextResponse.json(
          { error: 'The security check was already skipped for this deployment.' },
          { status: 409 }
        );
      }
      if (isMissingSkipAuditTableError(insertError)) {
        // Audit table not deployed yet. Fail closed: no audit record, no skip.
        console.error('[Skip Security Check] Audit table unavailable; skip refused.');
        return skipUnavailableResponse();
      }
      console.error('[Skip Security Check] Failed to write audit record:', databaseErrorCode(insertError.code));
      return NextResponse.json(
        { error: 'Could not record the security check skip. Please try again.' },
        { status: 500 }
      );
    }

    // No error is not proof of a write: an empty upstream response also has no error.
    // Without exactly one returned audit row, fail closed and leave the job on hold.
    if (!Array.isArray(insertedRows) || insertedRows.length !== 1) {
      console.error('[Skip Security Check] Audit write not confirmed; skip refused.');
      return NextResponse.json(
        { error: 'Could not record the security check skip. Please try again.' },
        { status: 500 }
      );
    }

    // Re-enter the normal guarded QA resume -> queue/download/package path.
    const { data: updatedJob, error: updateError } = await supabase
      .from('packaging_jobs')
      .update({
        status: 'awaiting_qa',
        status_message: 'Security check skipped; queued for packaging',
        error_code: null,
        error_message: null,
        error_stage: null,
        error_category: null,
        completed_at: null,
        qa_resume_due_at: now,
      })
      .eq('id', job.id)
      .eq('status', job.status)
      .eq('installer_sha256', job.installer_sha256!)
      .is('cancelled_at', null)
      .is('archived_at', null)
      .is('github_run_id', null)
      .is('callback_run_id', null)
      .is('intune_app_id', null)
      .select('id')
      .maybeSingle();

    if (updateError) {
      console.error('[Skip Security Check] Failed to requeue job:', databaseErrorCode(updateError.code));
      return NextResponse.json(
        { error: 'Skip was audited, but the job could not be resumed. Refresh and try again.' },
        { status: 500 }
      );
    }

    if (!updatedJob) {
      return NextResponse.json(
        { error: 'This deployment changed while skipping the security check. Refresh to see its current state.' },
        { status: 409 }
      );
    }

    return NextResponse.json({
      success: true,
      jobId: job.id,
      skip: {
        actor,
        skippedAt: now,
        installerSha256: normalizedSha256,
        malicious: maliciousVerdicts,
        suspicious: suspiciousVerdicts,
        totalEngines,
      },
    });
  } catch (err) {
    console.error('[Skip Security Check] Unexpected error:', errorForLog(err));
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
