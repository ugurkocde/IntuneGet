import { NextResponse } from 'next/server';
import type { DatabaseAdapter, PackagingJob } from '@/lib/db/types';
import type { AppUpdatePolicy } from '@/types/update-policies';
import { logValue } from '@/lib/server-log';
import { errorForLog } from '@/lib/db/error-log';
import { rewireParentsAfterDeployment } from '@/lib/auto-update/parent-dependency-rewire';
import { withoutTenantCompanyMarkerInJob } from '@/lib/package-defaults';
import { ensureUpdatePolicy, parseCartUpdatePolicy } from '@/lib/update-policies/ensure-policy';

export const POLICY_LEASE_MS = 30_000;

export function safeErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'unknown';
}

// A packager may exit before its terminal retries succeed. Keep the queue
// available even if an individual deployment or the maintenance scan fails.
export async function reconcileDeployments(db: DatabaseAdapter, hosted = false) {
  try {
    const pending = await db.jobs.getPendingPackagerPolicies(5, hosted);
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

export async function finishDeployment(db: DatabaseAdapter, job: PackagingJob, source: 'initial' | 'retry' | 'poll',
  initialPolicy?: AppUpdatePolicy | null) {
  if (!job.intune_app_id) return;
  const owner = job.callback_run_id ? { callback_run_id: job.callback_run_id } : { packager_id: job.packager_id };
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
            status: 'deployed', ...owner, intune_app_id: job.intune_app_id,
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
    // An unupgraded database cannot supply the locked snapshot. Never
    // acknowledge the obligation or apply an unfenced policy in that case.
    if (revision === 'unknown') throw new Error('Deployment policy snapshot unavailable');
    const busy = lease && Number(lease[1]) > Date.now();
    const token = 'saving:' + (Date.now() + POLICY_LEASE_MS) + ':' + revision;
    const claimed = busy ? null : await db.jobs.update(job.id, {
      package_config: { ...settings, pendingPackagerPolicy: token },
    }, {
      status: 'deployed', ...owner, intune_app_id: appId,
      updated_at: job.updated_at, 'package_config->>pendingPackagerPolicy': pendingPackagerPolicy,
    });
    if (!claimed) {
      if (source === 'poll') return;
      if (busy) await new Promise(resolve => setTimeout(resolve, 25));
      const latest = await db.jobs.getById(job.id);
      if (!latest || latest.packager_id !== job.packager_id || latest.callback_run_id !== job.callback_run_id || latest.intune_app_id !== appId || latest.status !== 'deployed') {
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
      status: 'deployed', ...owner, intune_app_id: appId,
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

  if (!job.callback_run_id && tenantId && job.completed_at && variant.updateOnlyCompanion !== true) {
    try {
      await db.updateCheckResults.deleteBeforeDeployment(job.user_id, tenantId, job.winget_id, job.completed_at);
    } catch (error) {
      console.error(`[Packager Jobs API] Cleanup failed for job ${logValue(job.id)} (code: ${safeErrorCode(error)})`);
    }
  }
  if (source !== 'poll') return NextResponse.json({ updated: true, job: withoutTenantCompanyMarkerInJob(job) });
}
