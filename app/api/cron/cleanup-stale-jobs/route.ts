/**
 * Cleanup Stale Jobs Cron Job
 * Runs every 5 minutes via Vercel Cron to mark stuck packaging jobs as failed.
 * Check for active workflows and legitimate queue waits before failing
 * jobs without progress for longer than STALE_JOB_TIMEOUT_MINUTES.
 */

import { errorForLog } from '@/lib/db/error-log';
import { TERMINAL_DEPLOYMENT_STATUSES } from '@/lib/deployment-status-groups';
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

// Allow time for the next run to finish setup and send its first callback.
const RUNNER_HANDOFF_MINUTES = 15;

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

async function lookupSharedRunnerActivity(supabase: SupabaseClient, cutoffTime: string) {
  // Dispatch alone sets packaging, so require a callback from a shared runner.
  const runnerJobs = () => supabase.from('packaging_jobs').select('id').not('callback_run_id', 'is', null);
  const finishedCutoff = new Date(Date.now() - RUNNER_HANDOFF_MINUTES * 60_000).toISOString();
  const active = await runnerJobs()
    .in('status', ['packaging', 'uploading'])
    .gte('updated_at', cutoffTime)
    .limit(1);

  if (active.error || active.data?.length) return active;

  // Keep the unindexed completion check out of the active query.
  return runnerJobs()
    .in('status', TERMINAL_DEPLOYMENT_STATUSES)
    .gte('completed_at', finishedCutoff)
    .limit(1);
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

    // Each tenant runs one workflow at a time. Only look up candidate tenants
    // and exclude stale rows so a stuck job cannot count as its own activity.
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

    const { data: busyRunners, error: runnerError } = staleJobs?.length
      ? await lookupSharedRunnerActivity(supabase, cutoffTime)
      : { data: [], error: null };

    if (runnerError) {
      return NextResponse.json(
        { error: 'Failed to fetch shared runner activity', details: runnerError.message },
        { status: 500 }
      );
    }

    const confirmedStaleJobs = await keepActuallyStaleJobs(staleJobs || [], {
      tenantsWithExecutingJobs,
      sharedRunnerBusy: Boolean(busyRunners?.length),
    });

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
            errorForLog(result.reason)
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
