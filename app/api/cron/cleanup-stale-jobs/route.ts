/**
 * Cleanup Stale Jobs Cron Job
 * Runs every 5 minutes via Vercel Cron to mark stuck packaging jobs as failed.
 * Jobs in intermediate states (queued/packaging/uploading) without progress for
 * longer than STALE_JOB_TIMEOUT_MINUTES are marked as failed with a timeout
 * error.
 */

import { NextResponse } from 'next/server';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';
import { getFeatureFlags } from '@/lib/features';
import { reconcileRunnerLosses } from '@/lib/runner-loss-reconciliation';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { sendDeploymentWaitingNotices } from '@/lib/deployment-waiting-notices';
import { handleAutoUpdateJobCompletion } from '@/lib/auto-update/cleanup';
import {
  STALE_JOB_TIMEOUT_MINUTES,
  INTERMEDIATE_STATES,
  keepActuallyStaleJobs,
  staleJobFailurePatch,
} from '@/lib/stale-jobs';

export async function GET(request: Request) {
  // Verify cron secret
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !supabaseServiceKey) {
    return NextResponse.json(
      { error: 'Missing Supabase configuration' },
      { status: 500 }
    );
  }

  const supabase = createClient(supabaseUrl, supabaseServiceKey);

  const cleanup = await runStaleCleanup(supabase);
  const deploymentWaiting = await sendDeploymentWaitingNotices(supabase, Date.now()).catch(() => ({
    error: 'Waiting notification scan unavailable',
  }));
  return NextResponse.json({ ...await cleanup.json(), deploymentWaiting }, { status: cleanup.status });
}

async function runStaleCleanup(supabase: SupabaseClient) {
  try {
    const { localPackager } = getFeatureFlags();
    const { autoUpdateCleanupFailures: earlyCleanupFailures, ...reconciliation } = localPackager
      ? { reconciled: 0, deferred: false, autoUpdateCleanupFailures: 0 }
      : await reconcileRunnerLosses(supabase);
    const cutoffTime = new Date(
      Date.now() - STALE_JOB_TIMEOUT_MINUTES * 60 * 1000
    ).toISOString();

    // Find stale jobs (include auto-update fields for cleanup)
    const { data: staleJobs, error: fetchError } = await supabase
      .from('packaging_jobs')
      .select('id, status, winget_id, tenant_id, updated_at, created_at, github_run_id, callback_run_id, is_auto_update, auto_update_policy_id, app_source, error_code, progress_percent')
      .in('status', INTERMEDIATE_STATES)
      .lt('updated_at', cutoffTime);

    if (fetchError) {
      return NextResponse.json(
        { error: 'Failed to fetch stale jobs', details: fetchError.message },
        { status: 500 }
      );
    }

    // A queued run only waits legitimately while its tenant has an executing
    // job, because the workflow runs one job per tenant at a time. A running
    // workflow reports progress well inside the timeout, so only jobs updated
    // since the cutoff count. That also keeps a stuck job, which may already be
    // marked packaging, from counting as the job it waits behind. Only the
    // candidate tenants are queried so the result stays far below row limits.
    const candidateTenantIds = [...new Set(
      (staleJobs || [])
        .filter((job) => job.tenant_id)
        .map((job) => job.tenant_id as string)
    )];
    const { data: executingJobs, error: executingError } = candidateTenantIds.length === 0
      ? { data: [], error: null }
      : await supabase
        .from('packaging_jobs')
        .select('tenant_id')
        .in('status', ['packaging', 'uploading'])
        .in('tenant_id', candidateTenantIds)
        .gte('updated_at', cutoffTime);

    if (executingError) {
      return NextResponse.json(
        { error: 'Failed to fetch executing jobs', details: executingError.message },
        { status: 500 }
      );
    }

    const tenantsWithExecutingJobs = new Set(
      (executingJobs || [])
        .map((job) => job.tenant_id)
        .filter((tenantId): tenantId is string => typeof tenantId === 'string' && tenantId.length > 0)
    );

    const confirmedStaleJobs = await keepActuallyStaleJobs(staleJobs || [], { tenantsWithExecutingJobs });

    if (confirmedStaleJobs.length === 0) {
      return NextResponse.json({
        success: earlyCleanupFailures === 0,
        message: 'No stale jobs found',
        cleaned: 0,
        ...reconciliation,
        ...(earlyCleanupFailures > 0 && { autoUpdateCleanupFailures: earlyCleanupFailures }),
      }, { status: earlyCleanupFailures > 0 ? 500 : 200 });
    }

    const now = new Date().toISOString();
    const failures = confirmedStaleJobs.map(job => ({ job, patch: staleJobFailurePatch(job, now, localPackager) }));
    // Batch unowned rows with the same failure fields. Owned rows keep their
    // individual owner and revision predicates.
    const unownedGroups = new Map<string | undefined, { ids: string[]; patch: ReturnType<typeof staleJobFailurePatch> }>();
    for (const { job, patch } of failures) {
      if (job.callback_run_id != null) continue;
      const group = unownedGroups.get(patch.error_code);
      if (group) group.ids.push(job.id);
      else unownedGroups.set(patch.error_code, { ids: [job.id], patch });
    }
    const updates = await Promise.all([
      ...[...unownedGroups.values()].map(group => supabase.from('packaging_jobs').update(group.patch)
        .in('id', group.ids).in('status', INTERMEDIATE_STATES)
        .lt('updated_at', cutoffTime).is('callback_run_id', null).select('id')),
      ...failures.filter(({ job }) => job.callback_run_id != null).map(({ job, patch }) =>
        supabase.from('packaging_jobs').update(patch).eq('id', job.id)
          .eq('status', job.status).eq('updated_at', job.updated_at)
          .eq('callback_run_id', job.callback_run_id).select('id')),
    ]);
    const updateError = updates.find(update => update.error)?.error;
    const failedRows = updates.flatMap(update => update.data || []);

    const failedIds = new Set((failedRows || []).map((row) => row.id));
    const failedJobs = failures.filter(({ job }) => failedIds.has(job.id));

    // Clean up auto-update tracking for stale auto-update jobs
    const autoUpdateJobs = failedJobs.filter(({ job }) => job.is_auto_update);
    let autoUpdateCleanupFailures = earlyCleanupFailures;
    if (autoUpdateJobs.length > 0) {
      const cleanupResults = await Promise.allSettled(
        autoUpdateJobs.map(({ job, patch }) =>
          handleAutoUpdateJobCompletion(job.id, 'failed', patch.error_message)
        )
      );

      for (let i = 0; i < cleanupResults.length; i++) {
        const result = cleanupResults[i];
        if (result.status === 'rejected') {
          autoUpdateCleanupFailures++;
          console.error(
            `[CronCleanup] Auto-update cleanup failed for job ${autoUpdateJobs[i].job.id}:`,
            result.reason
          );
        } else if (result.value === false) {
          autoUpdateCleanupFailures++;
        }
      }
    }

    if (updateError) {
      return NextResponse.json(
        { error: 'Failed to update stale jobs', details: updateError.message },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: autoUpdateCleanupFailures === 0,
      message: `Marked ${failedJobs.length} stale job(s) as failed`,
      cleaned: failedJobs.length,
      ...reconciliation,
      ...(autoUpdateCleanupFailures > 0 && { autoUpdateCleanupFailures }),
      jobs: failedJobs.map(({ job }) => ({
        id: job.id,
        previousStatus: job.status,
        wingetId: job.winget_id,
      })),
    }, { status: autoUpdateCleanupFailures > 0 ? 500 : 200 });
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error';
    return NextResponse.json({ error: errorMessage }, { status: 500 });
  }
}

export const maxDuration = 60;
