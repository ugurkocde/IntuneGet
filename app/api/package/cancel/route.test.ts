import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  job: null as Record<string, unknown> | null,
  updates: [] as Array<{ data: Record<string, unknown>; filters: Array<[string, ...unknown[]]> }>,
  cancelWorkflowRun: vi.fn(),
  getWorkflowRun: vi.fn(),
  deleteById: vi.fn(),
  updatedRows: [{ id: 'job' }] as Array<{ id: string }>,
  lookupError: false,
  cleanup: vi.fn(async () => undefined),
}));

vi.mock('@/lib/auth-utils', () => ({
  parseAccessToken: async () => ({ userId: 'user', userEmail: 'admin@example.test' }),
}));
vi.mock('@/lib/github-actions', () => ({
  isGitHubActionsConfigured: () => true,
  cancelWorkflowRun: state.cancelWorkflowRun,
  getWorkflowRun: state.getWorkflowRun,
  UNSTARTED_WORKFLOW_RUN_STATUSES: ['queued', 'waiting', 'pending', 'requested'],
}));
vi.mock('@/lib/auto-update/cleanup', () => ({ handleAutoUpdateJobCompletion: state.cleanup }));
vi.mock('@/lib/db', () => ({ isSqliteMode: () => false, getDatabase: () => ({ jobs: {
  getById: async () => { if (state.lookupError) throw new Error('Database unavailable'); return state.job; },
  deleteById: state.deleteById,
} }) }));
vi.mock('@/lib/supabase', () => ({
  createServerClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ single: async () => ({ data: state.job, error: null }) }) }),
      update: (data: Record<string, unknown>) => {
        const entry = { data, filters: [] as Array<[string, ...unknown[]]> };
        state.updates.push(entry);
        const query = {
          eq: (...args: unknown[]) => { entry.filters.push(['eq', ...args]); return query; },
          not: (...args: unknown[]) => { entry.filters.push(['not', ...args]); return query; },
          select: () => query,
          then: (resolve: (value: { data: Array<{ id: string }>; error: null }) => unknown) =>
            resolve({ data: state.updatedRows, error: null }),
        };
        return query;
      },
    }),
  }),
}));

import { POST } from './route';
import { STORE_CANCEL_IN_PROGRESS_MESSAGE } from '@/lib/store-deploy-recovery';

const call = (body: Record<string, unknown>) => POST(new NextRequest('http://localhost/api/package/cancel', {
  method: 'POST',
  headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
}));

describe('cancel packaging job', () => {
  beforeEach(() => {
    state.updates = [];
    state.cancelWorkflowRun.mockReset();
    state.getWorkflowRun.mockReset();
    state.updatedRows = [{ id: 'job' }];
    state.deleteById.mockReset();
    state.lookupError = false;
  });

  it.each([true, false])('preserves cleanup client initialization errors when dismiss is %s', async dismiss => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      state.job = { id: 'job', user_id: 'user', status: dismiss ? 'failed' : 'awaiting_qa', is_auto_update: true };
      const error = new Error('Invalid supabaseUrl');
      state.cleanup.mockRejectedValueOnce(error);
      expect((await call({ jobId: 'job', dismiss })).status).toBe(200);
      expect(log.mock.calls[0]?.[1]).toBe(error);
    } finally {
      log.mockRestore();
    }
  });

  it('returns not found without archiving or cancelling', async () => {
    state.job = null;
    expect((await call({ jobId: 'missing', dismiss: true })).status).toBe(404);
    expect(state.deleteById).not.toHaveBeenCalled();
    expect(state.cancelWorkflowRun).not.toHaveBeenCalled();
  });

  it('rejects another owner without archiving or cancelling', async () => {
    state.job = { id: 'job', user_id: 'other-user', status: 'failed' };
    expect((await call({ jobId: 'job', dismiss: true })).status).toBe(403);
    expect(state.deleteById).not.toHaveBeenCalled();
    expect(state.cancelWorkflowRun).not.toHaveBeenCalled();
  });

  it('reports a failed lookup as a server error without mutation', async () => {
    state.lookupError = true;
    expect((await call({ jobId: 'job', dismiss: true })).status).toBe(500);
    expect(state.deleteById).not.toHaveBeenCalled();
    expect(state.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(state.updates).toHaveLength(0);
  });

  it.each(['awaiting_qa', 'blocked_upstream'])('cancels a %s job without a workflow run and locks on its status', async status => {
    state.job = { id: 'job', user_id: 'user', status, github_run_id: null };
    const response = await call({ jobId: 'job' });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, githubCancelled: null });
    expect(state.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0].data).toMatchObject({
      status: 'cancelled',
      error_message: 'Job cancelled by user while waiting for QA',
    });
    expect(state.updates[0].filters).toContainEqual(['eq', 'status', status]);
  });

  it.each([true, false])('never cancels an uploading Store job, with or without a dismiss flag (dismiss: %s)', async dismiss => {
    state.job = { id: 'job', user_id: 'user', status: 'uploading', app_source: 'store', github_run_id: null };
    const response = await call({ jobId: 'job', dismiss });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: STORE_CANCEL_IN_PROGRESS_MESSAGE });
    expect(state.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(state.deleteById).not.toHaveBeenCalled();
    expect(state.updates).toHaveLength(0);
  });

  it('still cancels an uploading Win32 job through its workflow run', async () => {
    state.job = { id: 'job', user_id: 'user', status: 'uploading', app_source: 'win32', github_run_id: '7' };
    state.cancelWorkflowRun.mockResolvedValue({ success: true, status: 'cancelled', message: 'ok' });
    expect((await call({ jobId: 'job' })).status).toBe(200);
    expect(state.updates[0].data).toMatchObject({ status: 'cancelled' });
  });

  it('archives a QA failed job on dismiss', async () => {
    state.job = { id: 'job', user_id: 'user', status: 'qa_failed' };
    const response = await call({ jobId: 'job', dismiss: true });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, archived: true });
    expect(state.deleteById).toHaveBeenCalledWith('job');
  });

  it('still refuses to cancel a deployed job', async () => {
    state.job = { id: 'job', user_id: 'user', status: 'deployed' };
    expect((await call({ jobId: 'job' })).status).toBe(400);
    expect(state.updates).toHaveLength(0);
  });

  it('cancels a queued job whose GitHub run never started and cannot be cancelled there', async () => {
    state.job = { id: 'job', user_id: 'user', status: 'queued', github_run_id: '37642391824' };
    state.cancelWorkflowRun.mockResolvedValue({ success: false, status: 'not_cancellable', message: 'no' });
    state.getWorkflowRun.mockResolvedValue({ status: 'queued' });

    const response = await call({ jobId: 'job' });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, githubCancelled: false });
    expect(state.getWorkflowRun).toHaveBeenCalledWith(37642391824);
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0].data).toMatchObject({ status: 'cancelled' });
    expect(state.updates[0].filters).toContainEqual(['eq', 'status', 'queued']);
  });

  it('still refuses when GitHub cannot cancel a run that is already executing', async () => {
    state.job = { id: 'job', user_id: 'user', status: 'packaging', github_run_id: '7' };
    state.cancelWorkflowRun.mockResolvedValue({ success: false, status: 'not_cancellable', message: 'no' });
    state.getWorkflowRun.mockResolvedValue({ status: 'in_progress' });

    expect((await call({ jobId: 'job' })).status).toBe(409);
    expect(state.updates).toHaveLength(0);
  });

  it('still refuses when the run state cannot be read after GitHub rejects cancellation', async () => {
    state.job = { id: 'job', user_id: 'user', status: 'queued', github_run_id: '7' };
    state.cancelWorkflowRun.mockResolvedValue({ success: false, status: 'not_cancellable', message: 'no' });
    state.getWorkflowRun.mockRejectedValue(new Error('rate limited'));

    expect((await call({ jobId: 'job' })).status).toBe(409);
    expect(state.updates).toHaveLength(0);
  });

  it('reports a conflict when the job changed status before the cancel update', async () => {
    state.job = { id: 'job', user_id: 'user', status: 'queued', github_run_id: '7' };
    state.cancelWorkflowRun.mockResolvedValue({ success: false, status: 'not_cancellable', message: 'no' });
    state.getWorkflowRun.mockResolvedValue({ status: 'queued' });
    state.updatedRows = [];

    const response = await call({ jobId: 'job' });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ retryable: true });
  });
});
