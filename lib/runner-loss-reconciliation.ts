import { errorForLog } from '@/lib/db/error-log';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database';
import { isGitHubActionsConfigured, getGitHubActionsConfig, getWorkflowRun, getWorkflowRunAttemptJobs, getCheckRunAnnotations, findPackagingWorkflowRun, WorkflowReadRateLimitError } from './github-actions';
import { mayHaveDeploymentResult, workflowResult } from './workflow-result';
import { classifyRunnerLoss, isExactPackagingRun, isOwnedReceiptRun, stoppedBeforeIntune, type RunnerLossJob } from './runner-loss';
import { handleAutoUpdateJobCompletion } from './auto-update/cleanup';

function beforeIntuneMessage(retry: boolean, count: number | undefined): string {
  if (retry) return 'The build machine was lost before the app reached Intune. Retrying once automatically.';
  if (count === 1) return 'The build machine was lost again before the app reached Intune. Nothing was changed in Intune. Deploy again to retry.';
  return 'The build machine was lost before the app reached Intune. Nothing was changed in Intune. No automatic retry was made.';
}

/** One bounded pass through existing customer jobs, never an Actions rerun. */
export async function reconcileRunnerLosses(supabase: SupabaseClient, inspectedJobs?: Set<string>) {
  const result = { reconciled: 0, deferred: false, autoUpdateCleanupFailures: 0 };
  if (!isGitHubActionsConfigured()) return result;
  const started = Date.now();
  const deadline = started + 20_000;
  const cutoff = new Date(started - 10 * 60_000).toISOString();
  const { data, error } = await supabase.from('packaging_jobs')
    .select('id,status,github_run_id,callback_run_id,progress_percent,created_at,updated_at,packaging_started_at,infrastructure_retry_count,qa_candidate_id,execution_profile_sha256,package_config,intune_app_id,cancelled_at,archived_at,is_auto_update')
    .in('status', ['packaging', 'uploading']).not('github_run_id', 'is', null)
    .is('intune_app_id', null).is('cancelled_at', null).is('archived_at', null)
    .lt('updated_at', cutoff).order('updated_at', { ascending: true }).order('id', { ascending: true }).limit(100);
  // A deployment without the required migration keeps the existing stale path.
  if (error) return result;
  const expected = getGitHubActionsConfig();
  const candidates = data ?? [];
  const batchSize = 5;
  // Advance five places each cron tick, wrapping the last partial batch.
  const tick = Math.floor(started / (5 * 60_000));
  const start = candidates.length > batchSize ? (tick * batchSize) % candidates.length : 0;
  for (let i = 0; i < Math.min(batchSize, candidates.length); i++) {
    const raw = candidates[(start + i) % candidates.length];
    if (Date.now() >= deadline) { result.deferred = true; break; }
    const job = raw as RunnerLossJob & { updated_at: string; is_auto_update?: boolean };
    inspectedJobs?.add(job.id);
    if (!/^[1-9]\d*$/.test(job.github_run_id ?? '') || !Number.isSafeInteger(Number(job.github_run_id))) continue;
    if (job.callback_run_id != null && job.callback_run_id !== job.github_run_id) continue;
    const timeout = () => Math.max(1, Math.min(8_000, deadline - Date.now()));
    try {
      const run = await getWorkflowRun(Number(job.github_run_id), expected, timeout());
      if (run.status !== 'completed') continue;
      const exact = isExactPackagingRun(job, run, expected);
      if (!exact && !isOwnedReceiptRun(job, run, expected)) continue;
      const attempt = await getWorkflowRunAttemptJobs(run.id, expected, timeout());
      let annotations: Awaited<ReturnType<typeof getCheckRunAnnotations>> = [];
      const beforeIntune = stoppedBeforeIntune(attempt);
      const failures = Array.isArray(attempt.jobs) ? attempt.jobs.filter(j => j.conclusion === 'failure') : [];
      const owned = job.callback_run_id === String(run.id);
      const check = attempt.jobs?.[0];
      // A signed receipt is independent of the step timeline. Only the
      // infrastructure retry classifier needs complete step evidence.
      const resultCheck = owned && attempt.total_count === 1 && attempt.jobs.length === 1
        && Number.isSafeInteger(check.id) && check.id > 0
        && check.run_id === run.id && (check.run_attempt === undefined || check.run_attempt === 1) && check.status === 'completed';
      const lossCheck = beforeIntune || (failures.length === 1
        && attempt.jobs.every(j => Array.isArray(j.steps) && j.steps.length === 0));
      if (!exact && !resultCheck) continue;
      if (resultCheck || lossCheck) {
        const prefix = `https://api.github.com/repos/${expected.owner}/${expected.workflowsRepo}/check-runs/`;
        const url = (resultCheck ? check : failures[0]).check_run_url;
        const id = typeof url === 'string' && url.startsWith(prefix) ? url.slice(prefix.length) : '';
        if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) continue;
        annotations = await getCheckRunAnnotations(Number(id), expected, timeout());
      }
      if (Date.now() >= deadline) { result.deferred = true; break; }
      const { data: siblings, error: sharedError } = await supabase.from('packaging_jobs')
        .select('id').eq('github_run_id', job.github_run_id).limit(2);
      if (sharedError || !siblings || siblings.length !== 1 || siblings[0].id !== job.id) continue;
      const receipt = resultCheck && workflowResult(annotations, job.id, run.id);
      if (receipt) {
        const { applyPackageCallback } = await import('./apply-package-callback');
        const response = await applyPackageCallback(receipt, job);
        const saved = await response.json();
        if (saved.success && !saved.ignored) result.reconciled++;
        continue;
      }
      // Only a signed terminal result can resolve an interrupted upload.
      // Step data may be absent, incomplete or stale after the runner disappears.
      if (!exact || job.status === 'uploading' || run.conclusion === 'success' || mayHaveDeploymentResult(attempt)) continue;
      const disposition = classifyRunnerLoss(job, run, attempt, annotations, expected, siblings.length);
      if (disposition === 'ambiguous' || disposition === 'pending') continue;
      if ((beforeIntune || disposition === 'terminal_steps_ran')
        && (!Number.isFinite(Date.parse(run.updated_at)) || Date.parse(run.updated_at) > started - 10 * 60_000)) continue;
      const retry = disposition === 'retry_eligible';
      const runnerLost = disposition === 'terminal_before_intune'
        || (disposition === 'terminal_no_steps' && run.conclusion === 'failure'
          && annotations.some(a => /\bself-hosted runner lost communication with the server\b/i.test(a.message)));
      const exhausted = job.infrastructure_retry_count === 1 && disposition === 'terminal_no_steps' && runnerLost;
      const mayHaveStarted = disposition === 'terminal_steps_ran' || job.callback_run_id != null
        || (job.progress_percent ?? 0) > 0 || job.status === 'uploading';
      const message = beforeIntune && (retry || disposition === 'terminal_before_intune')
        ? beforeIntuneMessage(retry, job.infrastructure_retry_count)
        : retry
          ? mayHaveStarted
            ? 'The build runner lost contact. Retrying once automatically.'
            : 'The build runner lost contact before any packaging step started. Retrying once automatically.'
          : mayHaveStarted
            ? 'The packaging run ended without reporting a result. No further automatic retry was made because it may have reached Intune. Check Intune before deploying again.'
            : exhausted ? 'The packaging run ended before any step started after one automatic retry. Deploy again to retry.'
              : runnerLost ? 'The build runner lost contact before any packaging step started. No automatic retry was made.'
                : `The packaging run ended (${run.conclusion}) before any step started. No automatic retry was made.`;
      const now = new Date().toISOString();
      const patch: Database['public']['Tables']['packaging_jobs']['Update'] = retry ? {
        status: 'awaiting_qa', status_message: message, infrastructure_retry_count: 1,
        infrastructure_retry_run_id: job.github_run_id, github_run_id: null, github_run_url: null, callback_run_id: null,
        packaging_started_at: null, progress_percent: 0,
        error_message: null, error_code: null, error_category: null, error_stage: null,
        error_details: null, completed_at: null, qa_resume_due_at: new Date(Date.now() + 60_000).toISOString(), updated_at: now,
      } : { status: 'failed', status_message: message, error_message: message,
        error_code: runnerLost ? 'WORKFLOW_RUNNER_LOST' : 'WORKFLOW_ENDED_WITHOUT_RESULT',
        error_category: 'system', error_stage: 'unknown', completed_at: now, updated_at: now };
      let update = supabase.from('packaging_jobs').update(patch).eq('id', job.id)
        .eq('status', job.status).eq('updated_at', job.updated_at).eq('github_run_id', job.github_run_id)
        .is('intune_app_id', null).is('cancelled_at', null).is('archived_at', null);
      update = job.callback_run_id == null
        ? update.is('callback_run_id', null)
        : update.eq('callback_run_id', job.callback_run_id);
      if (retry) update = update.eq('qa_candidate_id', job.qa_candidate_id)
        .eq('execution_profile_sha256', job.execution_profile_sha256).eq('infrastructure_retry_count', 0);
      const { data: changed, error: writeError } = await update.select('id');
      if (writeError || changed?.length !== 1) continue;
      result.reconciled++;
      if (!retry && job.is_auto_update) {
        const cleaned = await handleAutoUpdateJobCompletion(job.id, 'failed', message).catch(error => {
          console.error(`[CronCleanup] Auto-update cleanup failed for job ${job.id}:`, errorForLog(error));
          return false;
        });
        if (cleaned === false) {
          result.autoUpdateCleanupFailures++;
        }
      }
    } catch (e) {
      if (e instanceof WorkflowReadRateLimitError) { result.deferred = true; break; }
      // Unavailable evidence never authorizes retry or a guessed terminal write.
    }
  }
  // Recover at most one uncaptured identity after the existing bound-run pass.
  // Binding alone never retries, completes or changes the customer job status.
  if (result.deferred || Date.now() >= deadline) return result;
  const missingQuery = (head = false) => supabase.from('packaging_jobs')
    .select('id,status,github_run_id,updated_at,packaging_started_at,infrastructure_retry_count,infrastructure_retry_run_id', { head, count: head ? 'exact' : undefined })
    .in('status', ['packaging', 'uploading']).is('github_run_id', null)
    .is('intune_app_id', null).is('cancelled_at', null).is('archived_at', null)
    .not('packaging_started_at', 'is', null).in('infrastructure_retry_count', [0, 1])
    .lt('updated_at', cutoff).order('packaging_started_at', { ascending: false }).order('id', { ascending: true })
    .abortSignal(AbortSignal.timeout(Math.max(1, deadline - Date.now())));
  const { count, error: countError } = await missingQuery(true);
  if (countError || !Number.isSafeInteger(count) || count == null || count <= 0 || Date.now() >= deadline) return result;
  // The cron runs every five minutes. Rotate over the whole eligible set so
  // an unmatched row cannot keep the only lookup slot on every pass. No job
  // timestamp is written on a miss, preserving the existing stale timeout.
  const offset = Math.floor(started / (5 * 60_000)) % count;
  const { data: missing, error: missingError } = await missingQuery().range(offset, offset);
  if (missingError || !missing?.length || Date.now() >= deadline) return result;
  const job = missing[0];
  if (!job.packaging_started_at || ![0, 1].includes(job.infrastructure_retry_count)) return result;
  try {
    const run = await findPackagingWorkflowRun(job.id, job.packaging_started_at, expected, Math.max(1, Math.min(8_000, deadline - Date.now())));
    if (!run || !Number.isSafeInteger(run.id) || run.id <= 0 || String(run.id) === job.infrastructure_retry_run_id || Date.now() >= deadline) return result;
    const { data: owners, error: ownerError } = await supabase.from('packaging_jobs').select('id').eq('github_run_id', String(run.id)).limit(1);
    if (ownerError || !owners || owners.length || Date.now() >= deadline) return result;
    let bind = supabase.from('packaging_jobs').update({ github_run_id: String(run.id),
      github_run_url: `https://github.com/${encodeURIComponent(expected.owner)}/${encodeURIComponent(expected.workflowsRepo)}/actions/runs/${run.id}` })
      .eq('id', job.id).eq('status', job.status).eq('updated_at', job.updated_at).is('github_run_id', null)
      .eq('packaging_started_at', job.packaging_started_at).eq('infrastructure_retry_count', job.infrastructure_retry_count)
      .is('intune_app_id', null).is('cancelled_at', null).is('archived_at', null);
    bind = job.infrastructure_retry_run_id == null ? bind.is('infrastructure_retry_run_id', null) : bind.eq('infrastructure_retry_run_id', job.infrastructure_retry_run_id);
    const { data: changed, error: bindError } = await bind.select('id');
    if (!bindError && changed?.length === 1) result.reconciled++;
  } catch (e) {
    if (e instanceof WorkflowReadRateLimitError) result.deferred = true;
  }
  return result;
}
