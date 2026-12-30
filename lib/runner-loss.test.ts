import { checkoutCancelled, uploadCancelled, checkoutLoss, toolCacheLoss } from './__tests__/runner-loss-records.json';
import { describe, expect, it } from 'vitest';
import { classifyRunnerLoss, type RunnerLossJob, type PackagingWorkflowRun, type WorkflowAttemptJobs } from './runner-loss';

const expected = { owner: 'ugurkocde', workflowsRepo: 'IntuneGet-Workflows', workflowFile: 'package-intunewin.yml', ref: 'main' };
const started = '2026-11-10T10:00:00Z';
const job: RunnerLossJob = { id: '4a4f09e2-cc56-4ad2-a264-38b8f91e79c7', status: 'packaging', github_run_id: '42',
  packaging_started_at: started, infrastructure_retry_count: 0, qa_candidate_id: 'candidate', execution_profile_sha256: 'a'.repeat(64),
  package_config: {}, intune_app_id: null, cancelled_at: null, archived_at: null };
const run: PackagingWorkflowRun = { id: 42, repository: { full_name: 'ugurkocde/IntuneGet-Workflows' },
  path: '.github/workflows/package-intunewin.yml', event: 'repository_dispatch', run_attempt: 1, head_branch: 'main',
  display_title: `Package ${job.id}`, created_at: started, updated_at: started, status: 'completed', conclusion: 'failure' };
// Shape and annotation confirmed from the reported historical run. IDs and time are synthetic.
const attempt: WorkflowAttemptJobs = { total_count: 1, jobs: [{ id: 101, run_id: 42, run_attempt: 1,
  status: 'completed', conclusion: 'failure', steps: [] }] };
const annotations = [{ message: 'The self-hosted runner lost communication with the server. Verify the machine is running and has a healthy network connection.' }];
const classify = (j = job, r = run, a = attempt, notes = annotations, count = 1) => classifyRunnerLoss(j, r, a, notes, expected, count);

describe('customer runner loss safety proof', () => {
  it('admits one fresh QA-gated retry only with exact identity and zero steps', () => expect(classify()).toBe('retry_eligible'));
  it('never retries once even setup has started', () => expect(classify(job, run, { ...attempt, jobs: [{ ...attempt.jobs[0], steps: [{ name: 'Set up job' }] }] })).toBe('terminal_steps_ran'));
  it('does not interpret missing steps as an empty list', () => expect(classify(job, run, { ...attempt, jobs: [{ ...attempt.jobs[0], steps: undefined }] })).toBe('ambiguous'));
  it('refuses truncated job evidence', () => expect(classify(job, run, { ...attempt, total_count: 2 })).toBe('ambiguous'));
  it('refuses an empty jobs response', () => expect(classify(job, run, { total_count: 0, jobs: [] })).toBe('ambiguous'));
  it('refuses duplicate job IDs', () => expect(classify(job, run, { total_count: 2, jobs: [attempt.jobs[0], attempt.jobs[0]] })).toBe('ambiguous'));
  it.each([
    { id: 43 }, { repository: { full_name: 'other/repo' } }, { path: '.github/workflows/intune-qa.yml' },
    { event: 'workflow_dispatch' }, { run_attempt: 2 }, { display_title: `${run.display_title} extra` },
    { head_branch: 'other' }, { created_at: '2026-11-09T00:00:00Z' }, { created_at: 'invalid' },
  ])('refuses an unbound run %j', patch => expect(classify(job, { ...run, ...patch })).toBe('ambiguous'));
  it('refuses a mismatched attempt job', () => expect(classify(job, run, { ...attempt, jobs: [{ ...attempt.jobs[0], run_attempt: 2 }] })).toBe('ambiguous'));
  it('refuses a job still running', () => expect(classify(job, run, { ...attempt, jobs: [{ ...attempt.jobs[0], status: 'in_progress' }] })).toBe('ambiguous'));
  it('leaves successful runs without callbacks on the existing stale path', () => expect(classify(job, { ...run, conclusion: 'success' })).toBe('pending'));
  it('leaves in-progress runs alone', () => expect(classify(job, { ...run, status: 'in_progress' })).toBe('pending'));
  it('does not invent a runner-loss reason', () => expect(classify(job, run, attempt, [])).toBe('terminal_no_steps'));
  it('does not retry cancellation', () => expect(classify(job, { ...run, conclusion: 'cancelled' })).toBe('terminal_no_steps'));
  it.each([
    { infrastructure_retry_count: 1 }, { infrastructure_retry_count: undefined }, { infrastructure_retry_count: -1 },
    { status: 'uploading' }, { qa_candidate_id: null }, { execution_profile_sha256: null },
    { package_config: { forceCreate: true } }, { intune_app_id: 'existing-app' },
    { cancelled_at: started }, { archived_at: started },
  ])('never retries an ineligible customer job %j', patch => expect(classify({ ...job, ...patch })).toBe('terminal_no_steps'));
  it('refuses a shared run ID', () => expect(classify(job, run, attempt, annotations, 2)).toBe('terminal_no_steps'));
});

describe('lost machine before Intune', () => {
  const owned = { ...job, callback_run_id: '42', progress_percent: 5 };
  const steps = toolCacheLoss.jobs[0].steps;
  const evidence = (list: unknown[] = steps) => ({
    total_count: 1, jobs: [{ ...attempt.jobs[0], ...toolCacheLoss.jobs[0], steps: list }],
  });
  const result = (list: unknown[]) => classify(owned, run, evidence(list), toolCacheLoss.annotations);

  it('retries the recorded checkout loss before the first callback', () => {
    expect(classify({ ...job, callback_run_id: null, progress_percent: 0 }, run,
      { total_count: 1, jobs: [{ ...attempt.jobs[0], ...checkoutLoss.jobs[0] }] }, checkoutLoss.annotations)).toBe('retry_eligible');
  });
  it.each([{}, { forceCreate: true }, { forceCreate: true, updateOnlyCompanionOf: 'standard' },
    { updateMode: 'sameApp' }])('retries the recorded cache loss with %j', package_config => {
    expect(classify({ ...owned, package_config }, run, evidence(), toolCacheLoss.annotations)).toBe('retry_eligible');
  });
  it('accepts hosted setup without the optional runner step and queued untouched steps', () => {
    expect(result(steps.filter(s => s.name !== 'Set up runner').map(s =>
      s.status === 'pending' ? { ...s, status: 'queued' } : s))).toBe('retry_eligible');
  });
  it('requires every workflow step in order and a single successful optional runner setup', () => {
    for (const [i, step] of steps.entries()) {
      if (step.name.startsWith('Post ')) continue;
      const before = steps.slice(0, i);
      const after = steps.slice(i + 1);
      if (i !== 1) expect(result([...before, ...after])).toBe('terminal_steps_ran');
      expect(result([...before, { ...step, name: 'unknown' }, ...after])).toBe('terminal_steps_ran');
      expect(result([...before, step, step, ...after])).toBe('terminal_steps_ran');
      expect(result([...before, after[0], step, ...after.slice(1)])).toBe('terminal_steps_ran');
    }
    expect(result([...steps, steps[1]])).toBe('terminal_steps_ran');
  });
  it('requires exactly one interrupted step and no evidence of later work', () => {
    const cache = steps.findIndex(s => s.status === 'in_progress');
    for (const [i, step] of steps.entries()) {
      const changes = i < cache ? [{ conclusion: 'skipped' }, { completed_at: null }, { started_at: null }]
        : i === cache ? [{ status: 'completed' }, { conclusion: 'failure' }, { started_at: null }, { completed_at: started }]
          : [{ started_at: started }, { completed_at: started }, { conclusion: 'success' }, { status: 'unknown' }, { conclusion: undefined }];
      for (const patch of changes) {
        expect(result(steps.map(s => s === step ? { ...s, ...patch } : s))).toBe('terminal_steps_ran');
      }
      if (i > cache) expect(result(steps.map((s, j) => j < i ? { ...steps[0], name: s.name }
        : j === i ? { ...steps[cache], name: s.name } : s))).toBe('terminal_steps_ran');
    }
  });
  it.each([{ progress_percent: 1 }, { progress_percent: 10 }, { progress_percent: 70 }, { progress_percent: null },
    { progress_percent: 0 }, { callback_run_id: null }, { callback_run_id: '43' }, { status: 'uploading' }])(
    'rejects inconsistent progress %j', patch => {
      expect(classify({ ...owned, ...patch }, run, evidence(), toolCacheLoss.annotations)).toBe('terminal_steps_ran');
    });
  it('rejects uncertain run evidence', () => {
    const note = toolCacheLoss.annotations[0];
    for (const notes of [[note, note], [{ ...note, annotation_level: 'warning' }], [{ message: note.message }],
      [{ ...note, message: 'Another failure' }]]) {
      expect(classify(owned, run, evidence(), notes)).toBe('terminal_steps_ran');
    }
    expect(classify(owned, run, evidence(), [])).toBe('terminal_steps_ran');
    for (const patch of [{ conclusion: 'cancelled' }, { conclusion: 'timed_out' }, { run_attempt: 2 }]) {
      expect(classify(owned, { ...run, ...patch }, evidence(), toolCacheLoss.annotations)).not.toBe('retry_eligible');
    }
    const first = evidence().jobs[0];
    expect(classify(owned, run, { total_count: 2, jobs: [first, { ...first, id: 102 }] },
      toolCacheLoss.annotations)).not.toBe('retry_eligible');
  });
  it('retains the job eligibility and exclusive run checks', () => {
    for (const patch of [{ infrastructure_retry_count: 1 }, { qa_candidate_id: null }, { execution_profile_sha256: null },
      { intune_app_id: 'app' }, { cancelled_at: started }, { archived_at: started }]) {
      expect(classify({ ...owned, ...patch }, run, evidence(), toolCacheLoss.annotations)).not.toBe('retry_eligible');
    }
    expect(classify(owned, run, evidence(), toolCacheLoss.annotations, 2)).not.toBe('retry_eligible');
  });
});

describe('clean shutdown before Intune', () => {
  const owned = { ...job, callback_run_id: '42', progress_percent: 5 };
  const { annotations: notes } = checkoutCancelled;
  const steps = checkoutCancelled.jobs[0].steps;
  const evidence = (list: unknown[] = steps) => ({
    total_count: 1, jobs: [{ ...attempt.jobs[0], ...checkoutCancelled.jobs[0], steps: list }],
  });
  const result = (list: unknown[]) => classify(owned, run, evidence(list), notes);

  it.each([{ callback_run_id: null, progress_percent: 0 }, { callback_run_id: '42', progress_percent: 5 }])(
    'retries a shutdown during checkout with %j', progress => {
      expect(classify({ ...job, ...progress }, run, evidence(), notes)).toBe('retry_eligible');
    });
  it('refuses an interrupted upload even with early progress and a cancellation annotation', () => {
    const upload = evidence(uploadCancelled.jobs[0].steps);
    expect(classify({ ...owned, status: 'uploading', progress_percent: 70 }, run, upload, uploadCancelled.annotations))
      .toBe('terminal_steps_ran');
    expect(classify(owned, run, upload, notes)).toBe('terminal_steps_ran');
  });
  it('requires the single failure annotation matching the interruption', () => {
    const [note] = notes;
    for (const other of [checkoutLoss.annotations, [], [note, note], [{ ...note, message: note.message + ' Extra' }],
      [{ ...note, annotation_level: 'warning' }]]) {
      expect(classify(owned, run, evidence(), other)).toBe('terminal_steps_ran');
    }
    expect(result(checkoutLoss.jobs[0].steps)).toBe('terminal_steps_ran');
    expect(classify(owned, run, attempt, notes)).toBe('terminal_no_steps');
  });
  it('requires one timed cancellation, skipped later steps and successful completion', () => {
    const interrupted = steps.findIndex(s => s.conclusion === 'cancelled');
    for (const [i, step] of steps.entries()) {
      const changes = i < interrupted ? [{ conclusion: 'failure' }]
        : i === interrupted ? [{ started_at: null }, { completed_at: 'invalid' }, { completed_at: started }, { conclusion: 'success' }]
          : step.name === 'Complete job' ? [{ conclusion: 'skipped' }, { status: 'pending' }]
            : [{ conclusion: 'success' }, { conclusion: 'failure' }, { conclusion: 'cancelled' },
              { status: 'pending', conclusion: null, started_at: null, completed_at: null }];
      for (const patch of changes) {
        expect(result(steps.map(s => s === step ? { ...s, ...patch } : s))).toBe('terminal_steps_ran');
      }
    }
    expect(result(steps.slice(0, -1))).toBe('terminal_steps_ran');
  });
  it('allows cancellation at Cache packaging tools but no later', () => {
    const cache = steps.findIndex(s => s.name === 'Cache packaging tools');
    for (let i = cache; i < steps.length - 1; i++) {
      const moved = steps.map((s, j) => j <= i ? { ...s, conclusion: j === i ? 'cancelled' : 'success' } : s);
      expect(result(moved)).toBe(i === cache ? 'retry_eligible' : 'terminal_steps_ran');
    }
  });
  it('excludes cancelled runs and reports a second shutdown before Intune', () => {
    expect(classify(owned, { ...run, conclusion: 'cancelled' }, evidence(), notes)).toBe('terminal_steps_ran');
    expect(classify({ ...owned, infrastructure_retry_count: 1 }, run, evidence(), notes)).toBe('terminal_before_intune');
  });
});
