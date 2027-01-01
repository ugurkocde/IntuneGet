/** Classify a bound packaging run without guessing its job or executing a retry. */
export interface RunnerLossJob {
  id: string;
  status: string;
  github_run_id: string | null;
  packaging_started_at: string | null;
  created_at?: string | null;
  callback_run_id?: string | null;
  progress_percent?: number | null;
  infrastructure_retry_count?: number;
  qa_candidate_id?: string | null;
  execution_profile_sha256?: string | null;
  package_config?: unknown;
  intune_app_id?: string | null;
  cancelled_at?: string | null;
  archived_at?: string | null;
}

export interface PackagingWorkflowRun {
  id: number;
  status: string;
  conclusion: string | null;
  created_at: string;
  updated_at: string;
  repository?: { full_name?: string };
  path?: string;
  event?: string;
  run_attempt?: number;
  display_title?: string;
  head_branch?: string;
}

export interface WorkflowAttemptJobs {
  total_count: number;
  jobs: Array<{
    id: number;
    run_id: number;
    run_attempt?: number;
    status: string;
    conclusion: string | null;
    steps?: unknown[];
    check_run_url?: string;
  }>;
}

export interface RunnerLossExpected {
  owner: string;
  workflowsRepo: string;
  workflowFile: string;
  ref: string;
}

function matchesPackagingIdentity(job: RunnerLossJob, run: PackagingWorkflowRun, expected: RunnerLossExpected): boolean {
  return /^[1-9]\d*$/.test(job.github_run_id ?? '') && Number.isSafeInteger(run.id)
    && String(run.id) === job.github_run_id
    && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(job.id)
    && run.repository?.full_name?.toLowerCase() === `${expected.owner}/${expected.workflowsRepo}`.toLowerCase()
    && run.path?.split('@')[0] === `.github/workflows/${expected.workflowFile}`
    && run.event === 'repository_dispatch' && Number.isSafeInteger(run.run_attempt) && (run.run_attempt ?? 0) >= 1
    && run.head_branch === expected.ref.replace(/^refs\/heads\//, '')
    && run.display_title === `Package ${job.id}`
    && Number.isFinite(Date.parse(run.created_at));
}

export function isExactPackagingRun(job: RunnerLossJob, run: PackagingWorkflowRun, expected: RunnerLossExpected): boolean {
  const started = Date.parse(job.packaging_started_at ?? '');
  const created = Date.parse(run.created_at);
  return run.run_attempt === 1 && matchesPackagingIdentity(job, run, expected) && withinDispatchWindow(started, created);
}

function withinDispatchWindow(started: number, created: number): boolean {
  return Number.isFinite(started)
    && created >= started - 60_000 && created <= started + 10 * 60_000;
}

/** A confirmed owner can supply a signed receipt even if the dispatch write was lost.
 * Job creation and the saved callback bracket run creation, but do not prove dispatch timing. */
export function isOwnedReceiptRun(job: RunnerLossJob & { updated_at: string }, run: PackagingWorkflowRun, expected: RunnerLossExpected): boolean {
  const created = Date.parse(run.created_at);
  // The run summary reports the latest attempt. Only the pinned attempt-1 jobs
  // endpoint and its signed receipt may resolve an owned job after a rerun.
  if (job.callback_run_id !== String(run.id) || !matchesPackagingIdentity(job, run, expected)) return false;
  if (job.packaging_started_at !== null) return withinDispatchWindow(Date.parse(job.packaging_started_at), created);
  return (job.created_at == null || created >= Date.parse(job.created_at) - 60_000)
    && created <= Date.parse(job.updated_at) + 60_000;
}

export const packagingSteps = [
  'Prepare callback helper',
  'Reset workspace missing git metadata before checkout',
  'Checkout private repository',
  'Clean workspace while retaining the public Git objects',
  'Checkout public repository for scripts',
  'Capture IntuneGet ref',
  'Setup callback helper function',
  'Check disk space',
  'Validate installer filename resolver',
  'Validate dispatch payload and callback boundary',
  'Send initial status callback',
  'Cache packaging tools',
  'Download tools',
  'Download and verify installer',
  'Create PSADT package',
  'Create IntuneWin package',
  'Extract encryption info and encrypted content file',
  'Clean up temp files',
  'Authenticate to Microsoft Graph',
  'Check for duplicate app',
  'Verify source app still exists',
  'Upload to Intune',
  'Apply assignments',
  'Apply categories',
  'Apply ESP profiles',
  'Apply app relationships',
  'Send success callback',
  'Remove sensitive temporary data',
  'Send failure callback (fallback)',
] as const;

function hasTime(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

/** Only a complete, known workflow with a single interrupted early step is safe. */
function earlyInterruption(attempt: WorkflowAttemptJobs): 'lost' | 'shutdown' | false {
  if (attempt.total_count !== 1 || !Array.isArray(attempt.jobs) || attempt.jobs.length !== 1) return false;
  const job = attempt.jobs[0];
  if (job?.status !== 'completed' || job.conclusion !== 'failure' || !Array.isArray(job.steps)) return false;
  const steps = job.steps as Record<string, unknown>[];
  const names = ['Set up job', ...packagingSteps];
  if (steps[1]?.name === 'Set up runner') {
    if (steps[1].status !== 'completed') return false;
    names.splice(1, 0, 'Set up runner');
  }
  if (steps.length < names.length) return false;
  let interrupted: 'lost' | 'shutdown' | false = false;
  for (const [index, step] of steps.entries()) {
    if (!step || typeof step.name !== 'string') return false;
    if (index < names.length ? step.name !== names[index]
      : step.name !== 'Complete job' && !/^Post .+/.test(step.name)) return false;
    if (interrupted === 'shutdown') {
      const complete = index === steps.length - 1;
      if ((step.name === 'Complete job') !== complete || step.status !== 'completed'
        || step.conclusion !== (complete ? 'success' : 'skipped')) return false;
    } else if (interrupted === 'lost') {
      if ((step.status !== 'pending' && step.status !== 'queued') || step.conclusion !== null
        || step.started_at !== null || step.completed_at !== null) return false;
    } else {
      if (step.name === 'Download tools' || !hasTime(step.started_at)) return false;
      if (step.status === 'in_progress' && step.conclusion === null && step.completed_at === null) {
        interrupted = 'lost';
      } else {
        if (step.status !== 'completed' || !hasTime(step.completed_at)
          || Date.parse(step.completed_at) < Date.parse(step.started_at)) return false;
        if (step.conclusion === 'cancelled') interrupted = 'shutdown';
        else if (step.conclusion !== 'success') return false;
      }
    }
  }
  return interrupted;
}

export function stoppedBeforeIntune(attempt: WorkflowAttemptJobs): boolean {
  return earlyInterruption(attempt) !== false;
}

export type RunnerLossDisposition = 'pending' | 'ambiguous' | 'retry_eligible' | 'terminal_no_steps' | 'terminal_steps_ran' | 'terminal_before_intune';

export function classifyRunnerLoss(
  job: RunnerLossJob,
  run: PackagingWorkflowRun,
  attempt: WorkflowAttemptJobs,
  annotations: Array<{ message: string; annotation_level?: string }>,
  expected: RunnerLossExpected,
  sharedRunCount: number,
): RunnerLossDisposition {
  if (!isExactPackagingRun(job, run, expected)) return 'ambiguous';
  if (run.status !== 'completed' || run.conclusion === 'success') return 'pending';
  if (!['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure'].includes(run.conclusion ?? '')) return 'ambiguous';
  if (!Array.isArray(attempt.jobs) || attempt.jobs.length === 0 || attempt.jobs.length > 100
    || !Number.isSafeInteger(attempt.total_count) || attempt.total_count !== attempt.jobs.length
    || new Set(attempt.jobs.map(j => j.id)).size !== attempt.jobs.length
    || attempt.jobs.some(j => !Number.isSafeInteger(j.id) || j.id <= 0 || j.run_id !== run.id
      || j.run_attempt !== 1 || j.status !== 'completed' || !Array.isArray(j.steps))) return 'ambiguous';
  const hasSteps = attempt.jobs.some(j => j.steps!.length > 0);
  if (hasSteps) {
    const initialProgress = (job.callback_run_id === null && job.progress_percent === 0)
      || (job.callback_run_id === job.github_run_id && job.progress_percent === 5);
    const interruption = earlyInterruption(attempt);
    if (!interruption || job.status !== 'packaging' || !initialProgress
      || run.conclusion !== 'failure' || annotations.length !== 1 || annotations[0]?.annotation_level !== 'failure'
      || (interruption === 'shutdown'
        ? annotations[0].message !== 'The operation was canceled.'
        : !/^The self-hosted runner lost communication with the server\./.test(annotations[0].message))) {
      return 'terminal_steps_ran';
    }
  }
  const config = job.package_config;
  const forceCreate = config !== null && typeof config === 'object' && !Array.isArray(config)
    && (config as Record<string, unknown>).forceCreate === true;
  const runnerLost = hasSteps || annotations.some(a => typeof a.message === 'string'
    && /\bself-hosted runner lost communication with the server\b/i.test(a.message));
  if (run.conclusion === 'failure' && runnerLost && job.status === 'packaging'
    && !!job.qa_candidate_id && /^[a-f0-9]{64}$/i.test(job.execution_profile_sha256 ?? '')
    // With no step record, forced creates still require zero callback activity.
    && (hasSteps || !forceCreate || (job.callback_run_id === null && job.progress_percent === 0))
    && !job.intune_app_id && !job.cancelled_at && !job.archived_at
    && job.infrastructure_retry_count === 0 && sharedRunCount === 1) return 'retry_eligible';
  return hasSteps ? 'terminal_before_intune' : 'terminal_no_steps';
}
