import { beforeEach, describe, expect, it, vi } from 'vitest';

const github = vi.hoisted(() => ({
  getWorkflowRun: vi.fn(),
  getWorkflowRunAttemptJobs: vi.fn(),
  cancelWorkflowRun: vi.fn(),
}));

vi.mock('@/lib/github-actions', () => ({
  isGitHubActionsConfigured: () => true,
  getWorkflowRun: github.getWorkflowRun,
  getWorkflowRunAttemptJobs: github.getWorkflowRunAttemptJobs,
  cancelWorkflowRun: github.cancelWorkflowRun,
  UNSTARTED_WORKFLOW_RUN_STATUSES: ['queued', 'waiting', 'pending', 'requested'],
}));

import { keepActuallyStaleJobs } from './stale-jobs';

const job = (overrides: Record<string, unknown> = {}) => ({
  id: 'job',
  github_run_id: '42',
  tenant_id: 'tenant-a',
  updated_at: new Date(Date.now() - 80 * 60 * 1000).toISOString(),
  ...overrides,
});

describe('keepActuallyStaleJobs', () => {
  beforeEach(() => {
    github.getWorkflowRun.mockReset();
    github.cancelWorkflowRun.mockReset();
    github.cancelWorkflowRun.mockResolvedValue({ success: false, status: 'not_cancellable', message: '' });
  });

  it('keeps running workflows alive', async () => {
    github.getWorkflowRun.mockResolvedValue({ status: 'in_progress' });
    expect(await keepActuallyStaleJobs([job()], { tenantsWithExecutingJobs: new Set() })).toEqual([]);
  });

  it.each(['success', 'failure'])('defers a published app to receipt recovery (%s)', async conclusion => {
    github.getWorkflowRun.mockResolvedValue({ status: 'completed', conclusion });
    github.getWorkflowRunAttemptJobs.mockResolvedValue({ jobs: [{ steps: [{ name: 'Upload to Intune', conclusion: 'success' }] }] });
    expect(await keepActuallyStaleJobs([job({ callback_run_id: '42', status: 'uploading',
      updated_at: new Date(Date.now() - 180 * 60_000).toISOString() })])).toEqual([]);
  });

  it.each(['in_progress', 'cancelled', 'failure', 'timed_out'])('protects an interrupted upload (%s) even before the status change is visible', async status => {
    github.getWorkflowRun.mockResolvedValue({ status: 'completed', conclusion: 'failure' });
    github.getWorkflowRunAttemptJobs.mockResolvedValue({ jobs: [{ steps: [{ name: 'Upload to Intune',
      status: status === 'in_progress' ? status : 'completed', conclusion: status === 'in_progress' ? null : status }] }] });
    const row = job({ callback_run_id: '42', status: 'packaging' });
    expect(await keepActuallyStaleJobs([row])).toEqual([]);
    const expired = { ...row, updated_at: new Date(Date.now() - 25 * 3600_000).toISOString() };
    expect(await keepActuallyStaleJobs([expired])).toEqual([{ ...expired, workflowResultUnknown: true }]);
  });

  it('fails jobs whose workflow completed without a callback', async () => {
    github.getWorkflowRun.mockResolvedValue({ status: 'completed' });
    expect(await keepActuallyStaleJobs([job()])).toHaveLength(1);
  });

  it('checks the authenticated owner instead of a different captured run', async () => {
    github.getWorkflowRun.mockImplementation(async (id: number) => ({ status: id === 43 ? 'in_progress' : 'completed' }));
    expect(await keepActuallyStaleJobs([job({ callback_run_id: '43' })])).toEqual([]);
    expect(github.getWorkflowRun).toHaveBeenCalledWith(43);
    expect(github.cancelWorkflowRun).not.toHaveBeenCalled();
  });

  it.each([80, 160])('never cancels a mismatched owner waiting for %s minutes', async minutes => {
    github.getWorkflowRun.mockResolvedValue({ status: 'queued' });
    const result = await keepActuallyStaleJobs([job({ callback_run_id: '43',
      updated_at: new Date(Date.now() - minutes * 60_000).toISOString() })], { tenantsWithExecutingJobs: new Set() });
    expect(result).toHaveLength(minutes >= 150 ? 1 : 0);
    expect(github.getWorkflowRun).toHaveBeenCalledWith(43);
    expect(github.cancelWorkflowRun).not.toHaveBeenCalled();
  });

  it('permits failure of a completed authenticated owner with a different capture', async () => {
    github.getWorkflowRun.mockResolvedValue({ status: 'completed' });
    expect(await keepActuallyStaleJobs([job({ callback_run_id: '43' })])).toHaveLength(1);
    expect(github.getWorkflowRun).toHaveBeenCalledWith(43);
    expect(github.cancelWorkflowRun).not.toHaveBeenCalled();
  });

  it('leaves queued runs alone when the caller cannot tell whether they wait legitimately', async () => {
    github.getWorkflowRun.mockResolvedValue({ status: 'queued' });
    expect(await keepActuallyStaleJobs([job()])).toEqual([]);
    expect(github.cancelWorkflowRun).not.toHaveBeenCalled();
  });

  it('leaves queued runs alone while the tenant has an executing job ahead of them', async () => {
    github.getWorkflowRun.mockResolvedValue({ status: 'queued' });
    const result = await keepActuallyStaleJobs([job()], { tenantsWithExecutingJobs: new Set(['tenant-a']) });
    expect(result).toEqual([]);
    expect(github.cancelWorkflowRun).not.toHaveBeenCalled();
  });

  it.each(['queued', 'pending', 'waiting', 'requested'])('keeps a %s run while another tenant uses a runner', async status => {
    github.getWorkflowRun.mockResolvedValue({ status });
    expect(await keepActuallyStaleJobs([job()], {
      tenantsWithExecutingJobs: new Set(), sharedRunnerBusy: true,
    })).toEqual([]);
    expect(github.cancelWorkflowRun).not.toHaveBeenCalled();
  });

  it('fails and cancels after 24 hours even while a shared runner is busy', async () => {
    github.getWorkflowRun.mockResolvedValue({ status: 'queued' });
    const waiting = job({ updated_at: new Date(Date.now() - 25 * 60 * 60_000).toISOString() });
    expect(await keepActuallyStaleJobs([waiting], {
      tenantsWithExecutingJobs: new Set(), sharedRunnerBusy: true,
    })).toEqual([waiting]);
    expect(github.cancelWorkflowRun).toHaveBeenCalledWith('42');
  });

  it('fails and cancels a queued run when no runner shows progress', async () => {
    github.getWorkflowRun.mockResolvedValue({ status: 'queued' });
    const result = await keepActuallyStaleJobs([job()], { tenantsWithExecutingJobs: new Set(['tenant-b']), sharedRunnerBusy: false });
    expect(result).toHaveLength(1);
    expect(github.cancelWorkflowRun).toHaveBeenCalledWith('42');
  });

  it('keeps a stuck queued run without a tenant, since its queue cannot be checked', async () => {
    github.getWorkflowRun.mockResolvedValue({ status: 'queued' });
    const result = await keepActuallyStaleJobs([job({ tenant_id: null })], { tenantsWithExecutingJobs: new Set() });
    expect(result).toEqual([]);
  });
});
