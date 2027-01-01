import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({ job: {} as Record<string, unknown>, update: vi.fn(), get: vi.fn(), history: vi.fn(), completed: vi.fn(), cleanup: vi.fn(), policy: vi.fn(), chosenPolicy: vi.fn(), getPolicy: vi.fn(), updatePolicy: vi.fn(), rewire: vi.fn() }));
vi.mock('@/lib/db', () => ({ getDatabase: () => ({ jobs: { getById: state.get, update: state.update, getPendingPackagerPolicies: async () => [] }, uploadHistory: { create: state.history, hasForJob: async () => false }, updatePolicies: { getByKey: state.getPolicy, update: state.updatePolicy } }) }));
vi.mock('@/lib/msp/batch-orchestrator', () => ({ onJobCompleted: state.completed }));
vi.mock('@/lib/auto-update/cleanup', () => ({ handleAutoUpdateJobCompletion: state.cleanup }));
vi.mock('@/lib/auto-update/parent-dependency-rewire', () => ({ rewireParentsAfterDeployment: state.rewire }));
vi.mock('@/lib/update-policies/ensure-policy', () => ({ ensureUpdatePolicy: state.policy, parseCartUpdatePolicy: state.chosenPolicy }));
import { toolCacheLoss } from '@/lib/__tests__/runner-loss-records.json';
import { GET as cleanupStaleJobs } from '../../cron/cleanup-stale-jobs/route';

const recovery = vi.hoisted(() => ({ from: vi.fn(), run: vi.fn(), jobAttempt: 1 as number | undefined, receipt: '', steps: undefined as unknown[] | undefined }));
vi.mock('@/lib/features', () => ({ getFeatureFlags: () => ({ localPackager: false }) }));
vi.mock('@/lib/deployment-waiting-notices', () => ({ sendDeploymentWaitingNotices: async () => ({}) }));
vi.mock('@/lib/github-actions', () => ({
  isGitHubActionsConfigured: () => true,
  getGitHubActionsConfig: () => ({ owner: 'org', workflowsRepo: 'repo', workflowFile: 'package.yml', ref: 'main' }),
  getWorkflowRun: recovery.run,
  getWorkflowRunAttemptJobs: async () => ({ total_count: 1, jobs: [{
    ...toolCacheLoss.jobs[0], ...(recovery.receipt ? { steps: recovery.steps } : {}), id: 101, run_id: 43, run_attempt: recovery.jobAttempt,
    check_run_url: 'https://api.github.com/repos/org/repo/check-runs/101',
  }] }),
  getCheckRunAnnotations: async () => recovery.receipt ? [{message: recovery.receipt}] : toolCacheLoss.annotations,
  WorkflowReadRateLimitError: class extends Error {},
}));
const upsert = vi.hoisted(() => vi.fn());
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ from: (table: string) => table === 'packaging_jobs' ? recovery.from() : { upsert } }) }));
import { resetInstallerPreflightStateForTests } from '@/lib/installer-preflight';
import { POST } from './route';

const jobId = '4a4f09e2-cc56-4ad2-a264-38b8f91e79c7';
const send = (runId: string | undefined, attemptId?: string, status = 'packaging', extra: Record<string, unknown> = {}) => {
  const body = JSON.stringify({ jobId, status, runId, attemptId, ...extra });
  const signature = createHmac('sha256', 'fixture-secret').update(body).digest('base64');
  return POST(new NextRequest('http://localhost/api/package/callback', { method: 'POST', body, headers: { 'X-Signature': signature } }));
};

describe('retired customer run callback fences', () => {
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(() => {
    recovery.receipt = '';
    recovery.jobAttempt = 1;
    recovery.steps = [{ name: 'Upload to Intune', conclusion: 'success' }];
    vi.stubEnv('CALLBACK_SECRET', 'fixture-secret');
    state.job = { id: jobId, status: 'packaging', updated_at: '2026-11-10T10:00:00Z', github_run_id: '43', callback_run_id: '43', infrastructure_retry_run_id: '42' };
    state.get.mockReset().mockImplementation(async () => state.job);
    state.history.mockReset().mockResolvedValue({});
    state.completed.mockReset().mockResolvedValue(undefined);
    state.cleanup.mockReset().mockResolvedValue(undefined);
    state.rewire.mockReset().mockResolvedValue(undefined);
    state.policy.mockReset().mockResolvedValue({ status: 'saved' });
    state.chosenPolicy.mockReset().mockReturnValue(null);
    state.getPolicy.mockReset().mockResolvedValue(null);
    state.updatePolicy.mockReset().mockResolvedValue(null);
    state.update.mockReset().mockImplementation(async (_id, patch) => {
      const row = { ...state.job, ...patch };
      if (row.package_config?.pendingPackagerPolicy === 'unknown') {
        row.package_config = { ...row.package_config, pendingPackagerPolicy: 'absent' };
      }
      return row;
    });
  });
  describe('refused Intune create', () => {
    const details = { statusCode: 401, intuneResourceState: 'create_refused' };
    const refuse = (extra = {}) => send('43', undefined, 'failed', { errorCode: 'INTUNE_SERVICE_TRANSIENT',
      errorStage: 'upload', errorCategory: 'intune_api', errorDetails: details, ...extra });
    beforeEach(() => {
      Object.assign(state.job, { status: 'uploading', upload_started_at: state.job.updated_at, progress_percent: 70,
        infrastructure_retry_count: 0, infrastructure_retry_run_id: null,
        qa_candidate_id: 'candidate', execution_profile_sha256: 'a'.repeat(64) });
    });

    it('requeues for five minutes without failure effects and ignores the retired run', async () => {
      const error = vi.spyOn(console, 'error');
      try {
        const result = await (await refuse()).json();
        expect(result).toMatchObject({ success: true, job: { status: 'awaiting_qa', infrastructure_retry_count: 1,
          infrastructure_retry_run_id: '43', github_run_id: null, callback_run_id: null,
          packaging_started_at: null, upload_started_at: null, progress_percent: 0, error_details: null } });
        expect(Date.parse(result.job.qa_resume_due_at) - Date.parse(result.job.updated_at)).toBe(300_000);
        expect(state.update.mock.calls[0][2]).toMatchObject({ status: 'uploading', updated_at: state.job.updated_at,
          callback_run_id: '43', infrastructure_retry_count: 0 });
        state.job = { ...result.job, status: 'packaging' };
        expect(await (await refuse()).json()).toMatchObject({ ignored: true, success: false });
        expect(state.update).toHaveBeenCalledOnce();
        expect(state.completed).not.toHaveBeenCalled();
        expect(state.cleanup).not.toHaveBeenCalled();
        expect(state.history).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
      } finally { error.mockRestore(); }
    });

    it.each([
      [{ infrastructure_retry_count: 1, infrastructure_retry_run_id: '42' }, {}],
      [{}, { errorDetails: { ...details, statusCode: 403 } }], [{}, { errorDetails: { ...details, statusCode: 503 } }],
      [{}, { errorDetails: { ...details, intuneResourceState: 'not_applicable' } }],
      [{}, { errorDetails: { ...details, intuneResourceState: 'deleted_uncommitted_app' } }],
      [{ package_config: { updateMode: 'sameApp' } }, {}], [{ package_config: { targetIntuneAppId: 'target' } }, {}],
      [{ intune_app_id: 'app' }, {}], [{}, { intuneAppId: 'app' }], [{ status: 'packaging' }, {}],
      [{ qa_candidate_id: null }, {}], [{ execution_profile_sha256: null }, {}],
      [{}, { errorStage: 'package' }], [{}, { errorCategory: 'permission' }], [{}, { errorCode: 'OTHER' }],
    ])('keeps failure effects for %j %j', async (job, extra) => {
      Object.assign(state.job, job);
      expect(await (await refuse(extra)).json()).toMatchObject({ success: true, job: { status: 'failed' } });
      expect(state.completed).toHaveBeenCalledOnce();
      expect(state.cleanup).toHaveBeenCalledOnce();
    });

    it('ignores a refusal from another run', async () => {
      expect(await (await refuse({ runId: '44' })).json()).toMatchObject({ ignored: true });
      expect(state.update).not.toHaveBeenCalled();
    });

    it.each(['uploading', 'cancelled'])('rechecks a lost fence against %s', async status => {
      state.update.mockResolvedValueOnce(null);
      state.get.mockResolvedValueOnce(state.job).mockResolvedValueOnce({ ...state.job, status, updated_at: '2026-11-10T10:00:02Z' });
      const result = await (await refuse()).json();
      if (status === 'uploading') {
        expect(result.job).toMatchObject({ status: 'awaiting_qa', upload_started_at: null });
        expect(state.update).toHaveBeenCalledTimes(2);
      } else {
        expect(result.ignored).toBe(true);
        expect(state.update).toHaveBeenCalledOnce();
      }
      expect(state.completed).not.toHaveBeenCalled();
    });
  });

  describe('checkout failure', () => {
    beforeEach(() => {
      Object.assign(state.job, { infrastructure_retry_count: 0, infrastructure_retry_run_id: null,
        progress_percent: 5, qa_candidate_id: 'candidate', execution_profile_sha256: 'a'.repeat(64) });
    });
    const checkoutFailure = (extra = {}) => send('43', undefined, 'failed', { progress: 0, errorCode: 'CHECKOUT_FAILED',
      errorStage: 'package', errorCategory: 'system', ...extra });
    const fail = (extra = {}) => checkoutFailure(extra).then(response => response.json());

    it('requeues once without failure effects and ignores a retired duplicate', async () => {
      Object.assign(state.job, { github_run_id: null, callback_run_id: null });
      const error = vi.spyOn(console, 'error');
      try {
        const result = await fail();
        expect(result).toMatchObject({ success: true, job: { status: 'awaiting_qa', infrastructure_retry_count: 1,
          infrastructure_retry_run_id: '43', github_run_id: null, github_run_url: null, callback_run_id: null,
          packaging_started_at: null, progress_percent: 0, error_code: null, error_details: null, completed_at: null } });
        expect(state.update.mock.calls[0][2]).toMatchObject({ status: 'packaging', updated_at: state.job.updated_at,
          callback_run_id: null, infrastructure_retry_count: 0 });
        state.job = { ...result.job, status: 'packaging' };
        expect(await fail()).toMatchObject({ ignored: true, success: false });
        expect(state.update).toHaveBeenCalledOnce();
        expect(state.completed).not.toHaveBeenCalled();
        expect(state.cleanup).not.toHaveBeenCalled();
        expect(state.history).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
      } finally { error.mockRestore(); }
    });

    it.each([
      [{ infrastructure_retry_count: 1, infrastructure_retry_run_id: '42' }, {}],
      [{ upload_started_at: 'then' }, {}], [{ qa_candidate_id: null }, {}], [{ execution_profile_sha256: null }, {}],
      [{}, { errorCode: 'OTHER' }], [{}, { errorStage: 'upload' }], [{}, { errorCategory: 'network' }],
      [{}, { progress: 6 }],
    ])('keeps terminal handling for %j %j', async (job, extra) => {
      Object.assign(state.job, job);
      expect(await fail(extra)).toMatchObject({ success: true, job: { status: 'failed' } });
      expect(state.completed).toHaveBeenCalledOnce();
      expect(state.cleanup).toHaveBeenCalledOnce();
    });

    it.each(['packaging', 'cancelled', 'uploading'])('rechecks a lost fence against %s', async status => {
      Object.assign(state.job, { github_run_id: null, callback_run_id: null });
      const updated_at = '2026-11-10T10:00:02Z';
      state.update.mockResolvedValueOnce(null);
      state.get.mockResolvedValueOnce(state.job).mockResolvedValueOnce({ ...state.job, status, github_run_id: '43', updated_at });
      const result = await fail({ heartbeatAt: '2026-11-10T10:00:01Z' });
      if (status === 'packaging') {
        expect(result).toMatchObject({ success: true, job: { status: 'awaiting_qa' } });
        expect(state.update.mock.calls[1][2]).toMatchObject({ updated_at, infrastructure_retry_count: 0 });
      } else {
        expect(result.ignored).toBe(true);
        expect(state.update).toHaveBeenCalledOnce();
      }
      expect(state.completed).not.toHaveBeenCalled();
    });

    it.each([
      [{}, 409], [{ callback_run_id: null, github_run_id: null }, 409],
      [{ status: 'cancelled' }, 200], [{ status: 'failed' }, 200],
      [{ infrastructure_retry_run_id: '43' }, 200], [{ callback_run_id: '44' }, 200],
      [{ upload_started_at: '2026-11-10T10:00:02Z' }, 200],
    ] as const)('after two lost writes with %j responds with %i', async (change, status) => {
      const latest = { ...state.job, updated_at: '2026-11-10T10:00:01Z' };
      state.get.mockResolvedValueOnce(state.job).mockResolvedValueOnce(latest)
        .mockResolvedValueOnce({ ...latest, updated_at: '2026-11-10T10:00:02Z', ...change });
      state.update.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      const response = await checkoutFailure();
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ success: false, ignored: true });
      expect(state.update).toHaveBeenCalledTimes(2);
      expect(state.completed).not.toHaveBeenCalled();
    });

    it('leaves a cancelled job alone', async () => {
      state.job.status = 'cancelled';
      expect(await fail()).toMatchObject({ ignored: true });
      expect(state.update).not.toHaveBeenCalled();
    });
  });

  const oldUpload = (run = '43') => send(run, undefined, 'uploading', {
    heartbeatAt: '2026-11-10T09:59:00Z', progress: 70,
  });
  it('records the upload fence despite clock skew for the confirmed owner', async () => {
    expect(await (await oldUpload()).json()).toMatchObject({ success: true, job: { status: 'uploading' } });
    expect(state.update).toHaveBeenCalledOnce();
  });
  it.each(['packaging', 'uploading'])('checks the saved fence after losing the progress write to %s', async status => {
    state.update.mockResolvedValueOnce(null);
    state.get.mockResolvedValueOnce(state.job).mockResolvedValueOnce({ ...state.job, status });
    const response = await send('43', undefined, 'uploading');
    expect(response.status).toBe(status === 'uploading' ? 200 : 409);
    expect(await response.json()).toMatchObject({ ignored: true, success: status === 'uploading' });
  });
  it.each(['awaiting_qa', 'packaging', 'uploading', 'failed'])('rejects retired uploads during %s', async status => {
    Object.assign(state.job, { status, callback_run_id: null });
    expect(await (await oldUpload('42')).json()).toMatchObject({ success: false });
    expect(state.update).not.toHaveBeenCalled();
  });
  it('does not waive the timestamp for an unconfirmed owner', async () => {
    state.job.callback_run_id = null;
    expect(await (await oldUpload()).json()).toMatchObject({ success: false });
    expect(state.update).not.toHaveBeenCalled();
  });

  it('awaits both follow-ups before acknowledging an older owning final result', async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    state.completed.mockReturnValueOnce(pending);
    state.cleanup.mockReturnValueOnce(pending);
    let acknowledged = false;
    const response = send('43', '43-1', 'deployed', {
      heartbeatAt: '2026-11-10T09:59:00Z', intuneAppId: 'one-app',
    }).then(async r => { acknowledged = true; return r.json(); });
    await vi.waitFor(() => expect(state.completed).toHaveBeenCalledOnce());
    expect(acknowledged).toBe(false);
    finish();
    expect(await response).toMatchObject({ success: true, job: { intune_app_id: 'one-app' } });
    expect(state.cleanup).toHaveBeenCalledOnce();
  });

  it.each([false, true, 'success', 'failure', 'missing dispatch', 'empty steps', 'missing steps',
    'empty steps bad signature', 'missing steps bad signature', 'rerun create', 'rerun sameApp', 'rerun wrong job attempt'] as const)('allows one deployment across cron and callbacks (%s)', async uploadFirst => {
    vi.stubEnv('CRON_SECRET', 'cron');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://localhost');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fixture');
    const started = new Date(Date.now() - (uploadFirst === 'missing dispatch' ? 25 * 60 : 20) * 60_000).toISOString();
    const row = state.job;
    const rerun = typeof uploadFirst === 'string' && uploadFirst.startsWith('rerun');
    const appId = rerun ? '11111111-1111-4111-8111-111111111111' : 'one-app';
    Object.assign(row, { updated_at: started, packaging_started_at: started, infrastructure_retry_count: 0,
      infrastructure_retry_run_id: null, progress_percent: 5, qa_candidate_id: 'candidate',
      execution_profile_sha256: 'a'.repeat(64), package_config: { forceCreate: true } });
    if (typeof uploadFirst === 'string') {
      if (uploadFirst.startsWith('empty steps')) recovery.steps = [];
      if (uploadFirst.startsWith('missing steps')) recovery.steps = undefined;
      row.status = 'uploading';
      if (uploadFirst === 'missing dispatch') {
        Object.assign(row, { status: 'queued', github_run_id: null, callback_run_id: null,
          packaging_started_at: null, created_at: started });
        state.update.mockImplementationOnce(async (_id, patch) => Object.assign(row, patch));
        expect(await (await send('43', '43-1', 'packaging', { progress: 5 })).json()).toMatchObject({
          success: true, job: { github_run_id: '43', callback_run_id: '43', packaging_started_at: null },
        });
        row.status = 'uploading';
      }
      if (rerun) {
        recovery.jobAttempt = uploadFirst === 'rerun wrong job attempt' ? 2 : undefined;
        row.package_config = uploadFirst === 'rerun sameApp'
          ? { updateMode: 'sameApp', targetIntuneAppId: appId } : { updateMode: 'create' };
        row.progress_percent = 95;
        for (const status of ['packaging', 'uploading', 'failed', 'deployed']) {
          expect(await (await send('43', '43-2', status, { progress: 5, intuneAppId: appId })).json())
            .toMatchObject({ success: false, ignored: true });
        }
        expect(state.update).not.toHaveBeenCalled();
        expect(state.history).not.toHaveBeenCalled();
      }
      const encoded = Buffer.from(JSON.stringify({ jobId, attemptId: '43-1', status: 'deployed', intuneAppId: appId,
        warnings: ['Review assignments'] })).toString('base64');
      const message = 'intuneget-result-v1:' + encoded;
      recovery.receipt = message + ':' + createHmac('sha256', uploadFirst.endsWith('bad signature') ? 'wrong-key' : 'fixture-secret').update(message).digest('base64');
    }
    recovery.run.mockResolvedValue({ id: 43, status: 'completed', conclusion: uploadFirst === 'success' || uploadFirst === 'empty steps' ? 'success' : 'failure', created_at: started,
      updated_at: started, repository: { full_name: 'org/repo' }, path: '.github/workflows/package.yml',
      event: 'repository_dispatch', run_attempt: rerun ? 2 : 1, head_branch: 'main', display_title: 'Package ' + jobId });
    state.get.mockImplementation(async () => ({ ...row }));
    state.update.mockImplementation(async (id, patch, guard) => {
      if (id !== row.id || !Object.entries(guard).every(([key, value]) => row[key] === value)) return null;
      Object.assign(row, patch, { updated_at: new Date().toISOString() });
      return { ...row };
    });
    let upload: Response | undefined;
    recovery.from.mockImplementation(() => {
      const filters: (() => boolean)[] = [];
      let patch: Record<string, unknown> | undefined;
      const query = {
        select: () => query, limit: () => query, order: () => query, abortSignal: () => query,
        update: (data: Record<string, unknown>) => { patch = data; return query; },
        eq: (k: string, v: unknown) => { filters.push(() => row[k] === v); return query; },
        is: (k: string, v: unknown) => { filters.push(() => (row[k] ?? null) === v); return query; },
        not: (k: string, op: string, v: unknown) => { filters.push(() => op === 'is' && (row[k] ?? null) !== v); return query; },
        in: (k: string, values: unknown[]) => { filters.push(() => values.includes(row[k])); return query; },
        lt: (k: string, v: string) => { filters.push(() => String(row[k]) < v); return query; },
        then: async (resolve: (value: unknown) => void) => {
          if (patch && uploadFirst === true) upload = await send('43', undefined, 'uploading', { progress: 70 });
          const matches = filters.every(test => test());
          if (matches && patch) Object.assign(row, patch);
          resolve({ data: matches ? [{ ...row }] : [], count: Number(matches), error: null });
        },
      };
      return query;
    });
    const response = await cleanupStaleJobs(new Request('http://localhost/api/cron/cleanup-stale-jobs',
      { headers: { authorization: 'Bearer cron' } }));
    if (typeof uploadFirst === 'string' && (uploadFirst.endsWith('bad signature') || uploadFirst === 'rerun wrong job attempt')) {
      expect(await response.json()).toMatchObject({ reconciled: 0 });
      expect(row).toMatchObject({ status: 'uploading', infrastructure_retry_count: 0 });
      expect(state.history).not.toHaveBeenCalled();
      return;
    }
    expect(await response.json()).toMatchObject({ reconciled: uploadFirst === true ? 0 : 1 });
    if (typeof uploadFirst === 'string') {
      expect(row).toMatchObject({ status: 'deployed', intune_app_id: appId, warnings: ['Review assignments'] });
      expect(await (await send('43', '43-1', 'deployed', { intuneAppId: appId })).json())
        .toMatchObject({ success: true, ignored: true });
      expect(await (await send('43', '43-1', 'deployed', { intuneAppId: 'other' })).json())
        .toMatchObject({ success: false, ignored: true });
      expect(await (await send('43', '43-2', 'deployed', { intuneAppId: appId })).json())
        .toMatchObject({ success: false, ignored: true });
      expect(state.history).toHaveBeenCalledOnce();
      expect(state.completed).toHaveBeenCalledOnce();
      expect(state.cleanup).toHaveBeenCalledOnce();
      return;
    }
    if (uploadFirst) {
      expect(await upload!.json()).toMatchObject({ success: true });
      expect(row).toMatchObject({ status: 'uploading', infrastructure_retry_count: 0 });
    } else {
      expect(row).toMatchObject({ status: 'awaiting_qa', infrastructure_retry_run_id: '43' });
      // Simulate the QA dispatcher starting a replacement on the same row.
      Object.assign(row, { status: 'packaging', github_run_id: '44', packaging_started_at: new Date().toISOString() });
      expect(await (await send('43', undefined, 'uploading')).json()).toMatchObject({ success: false });
      expect(await (await send('44', undefined, 'packaging', { progress: 5 })).json()).toMatchObject({ success: true });
      expect(await (await send('44', undefined, 'uploading', { progress: 70 })).json()).toMatchObject({ success: true });
    }
    const winner = uploadFirst ? '43' : '44';
    await send(winner, undefined, 'deployed', { intuneAppId: 'one-app' });
    await send('43', undefined, 'deployed', { intuneAppId: 'late' });
    expect(row).toMatchObject({ status: 'deployed', intune_app_id: 'one-app', callback_run_id: winner });
    expect(state.history).toHaveBeenCalledOnce();
    expect(state.history).toHaveBeenCalledWith(expect.objectContaining({ id: jobId, intune_app_id: 'one-app' }));
  });

  it('retains the approval request for the job without logging private callback data', async () => {
    const approvalRequestId = '8efed040-b5db-4145-a235-07d2eb6ed919';
    const message = 'Intune requires approval for request ' + approvalRequestId;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await send('43', '43-1', 'failed', {
        message, errorStage: 'upload', errorCategory: 'approval', errorCode: 'INTUNE_APPROVAL_REQUIRED',
        errorDetails: { approvalRequestId, errorDetail: 'private Graph response' }, retryable: false,
      });
      expect(await response.json()).toMatchObject({ success: true, job: {
        error_message: message, error_details: { approvalRequestId, retryable: false },
      } });
      expect(JSON.stringify(log.mock.calls)).not.toContain(approvalRequestId);
      expect(JSON.stringify(log.mock.calls)).not.toContain('private Graph response');
      expect(log).toHaveBeenCalledWith('[Callback] Job failed', {
        jobId, stage: 'upload', category: 'approval', code: 'INTUNE_APPROVAL_REQUIRED',
      });
    } finally {
      log.mockRestore();
    }
  });

  it('logs only the database code when quarantine persistence fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      resetInstallerPreflightStateForTests();
      vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://health.example.test');
      vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-key');
      Object.assign(state.job, { winget_id: 'Example.App', version: '1.0', installer_sha256: 'A'.repeat(64),
        installer_url: 'https://example.test/setup.exe' });
      upsert.mockResolvedValueOnce({ error: { code: '42501', message: 'private@example.test', details: 'private tenant', hint: 'private hint' } });
      const response = await send('43', undefined, 'failed', { errorCode: 'HASH_MISMATCH' });
      expect((await response.json()).success).toBe(true);
      expect(upsert).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledWith('Could not persist installer quarantine from callback:',
        'Installer health state could not be saved: database error (code: 42501)');
      expect(JSON.stringify(log.mock.calls)).not.toContain('private');
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    ['orchestrator', state.completed], ['cleanup', state.cleanup],
  ] as const)('preserves %s client initialization errors', async (_, operation) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const error = new Error('Invalid supabaseUrl');
      operation.mockRejectedValueOnce(error);
      expect((await send('43', undefined, 'deployed')).status).toBe(200);
      expect(log.mock.calls.at(-1)?.[1]).toBe(error);
    } finally {
      log.mockRestore();
    }
  });

  it('redacts upload history and policy errors after a successful deployment', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      state.job.tenant_id = 'fixture-tenant';
      const error = { code: '23505', message: 'private', details: 'private', hint: null };
      state.history.mockRejectedValueOnce(error);
      state.policy.mockResolvedValueOnce({ status: 'error', error });

      const response = await send('43', undefined, 'deployed', { intuneAppId: 'standard-app' });

      expect(await response.json()).toMatchObject({ success: true });
      expect(log.mock.calls[0]).toEqual([`[Packager Jobs API] History write failed for job ${jobId} (code: 23505)`]);
      expect(JSON.stringify(log.mock.calls)).not.toContain('private');
      expect(state.policy).not.toHaveBeenCalled();
      await send('43', undefined, 'deployed', { intuneAppId: 'standard-app' });
      expect(warn.mock.calls).toEqual([[`[Packager Jobs API] Update policy not saved for job ${jobId}:`,
        { status: 'error', error: 'database error (code: 23505)' }]]);
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it('logs only the database code when a job lookup rejects', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      state.get.mockRejectedValueOnce({
        code: '42501', message: 'Access denied', hint: 'Check permissions',
        details: 'email=admin@example.test tenant_id=11111111-1111-4111-8111-111111111111',
      });

      const response = await send('43');

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'Internal server error' });
      expect(log.mock.calls).toEqual([['[Callback] Unhandled callback error:', 'database error (code: 42501)']]);
    } finally {
      log.mockRestore();
    }
  });

  it('passes the verified split retry binding to policy completion', async () => {
    Object.assign(state.job, { user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Vendor.App', version: '1.0',
      is_auto_update: false, package_config: { startOver: true, separateUpdateOnlyApp: true, splitStandardJobId: 'original' } });
    expect((await send('43', undefined, 'deployed', { intuneAppId: 'standard' })).status).toBe(200);
    expect(state.policy).toHaveBeenCalledWith(expect.objectContaining({ startOver: true, splitStandardJobId: 'original' }));
  });

  it('passes the stored start over companion binding', async () => {
    Object.assign(state.job, { user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Vendor.App', version: '1.0',
      is_auto_update: false, package_config: { startOver: true, separateUpdateOnlyApp: true,
        updateOnlyCompanion: true, updateOnlyCompanionOf: 'standard' } });
    expect((await send('43', undefined, 'deployed', { intuneAppId: 'child' })).status).toBe(200);
    expect(state.policy).toHaveBeenCalledWith(expect.objectContaining({ startOver: true, updateOnlyCompanionOf: 'standard' }));
  });

  it.each([false, true])('checks an unsplit notify deployment for a policy change when automatic is %s', async isAutoUpdate => {
    Object.assign(state.job, {
      user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Vendor.App', version: '1.0',
      is_auto_update: isAutoUpdate, package_config: {},
    });
    const response = await send('43', undefined, 'deployed', { intuneAppId: 'standard-app' });

    expect(response.status).toBe(200);
    if (isAutoUpdate) {
      expect(state.policy).not.toHaveBeenCalled();
    } else {
      expect(state.policy).toHaveBeenCalledWith({
        userId: 'user-1', tenantId: 'tenant-1', wingetId: 'Vendor.App', deployedVersion: '1.0',
        policyType: null, packagingJobId: jobId, expectedPolicy: 'absent',
      });
    }
  });

  it('starts parent rewires after the winning replacement callback records the deployment', async () => {
    const sourceIntuneAppId = '11111111-1111-4111-8111-111111111111';
    const intuneAppId = '22222222-2222-4222-8222-222222222222';
    Object.assign(state.job, { is_auto_update: true, tenant_id: 'fixture-tenant', package_config: { sourceIntuneAppId } });
    expect(await (await send('43', undefined, 'deployed', { intuneAppId })).json()).toMatchObject({ success: true });
    expect(state.rewire).toHaveBeenCalledOnce();
    expect(state.rewire).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ id: jobId, status: 'deployed', intune_app_id: intuneAppId }),
    );
    expect(state.history).toHaveBeenCalledWith(expect.objectContaining({ id: jobId, packaging_job_id: jobId }));
    expect(state.rewire.mock.invocationCallOrder[0]).toBeGreaterThan(state.history.mock.invocationCallOrder[0]);
  });

  it('ignores a late callback while fresh QA admission is pending', async () => {
    state.job.status = 'awaiting_qa';
    state.job.callback_run_id = null;
    state.job.infrastructure_retry_run_id = null;
    expect(await (await send('43')).json()).toMatchObject({ success: false, ignored: true, reason: 'ownership_unconfirmed' });
    expect(state.update).not.toHaveBeenCalled();
  });
  it.each(['awaiting_qa', 'packaging'])('rejects a retired update before the new callback owns %s', async status => {
    Object.assign(state.job, { status, callback_run_id: null, github_run_id: status === 'packaging' ? '43' : null,
      is_auto_update: true, package_config: { forceCreate: true } });
    expect(await (await send('42', '42-1', 'deployed', { intuneAppId: 'old' })).json())
      .toMatchObject({ success: false, ignored: true });
    expect(state.update).not.toHaveBeenCalled();
    expect(state.cleanup).not.toHaveBeenCalled();
    expect(state.history).not.toHaveBeenCalled();
  });
  it('ignores the retired run even after the replacement is packaging', async () => {
    expect(await (await send('42')).json()).toMatchObject({ ignored: true });
    expect(state.update).not.toHaveBeenCalled();
  });
  it('ignores unidentified callbacks after a run has been retired', async () => {
    expect(await (await send(undefined)).json()).toMatchObject({ ignored: true });
    expect(state.update).not.toHaveBeenCalled();
  });
  it('applies replacement upload progress whose identity is carried only by attemptId', async () => {
    expect((await send(undefined, '43-1', 'uploading')).status).toBe(200);
    expect(state.update).toHaveBeenCalledWith(jobId, expect.objectContaining({ status: 'uploading' }),
      { status: 'packaging', updated_at: '2026-11-10T10:00:00Z', callback_run_id: '43' });
  });
  it('rejects a retired attempt without an explicit runId', async () => {
    expect(await (await send(undefined, '42-1', 'uploading')).json()).toMatchObject({ ignored: true });
    expect(state.update).not.toHaveBeenCalled();
  });
  it('rejects contradictory explicit and attempt identities', async () => {
    expect(await (await send('43', '42-1')).json()).toMatchObject({ ignored: true });
    expect(state.update).not.toHaveBeenCalled();
  });
  it('rejects malformed or unsafe attempt identities after retirement', async () => {
    for (const attempt of ['43-0', '43-1-extra', '9007199254740993-1']) {
      expect(await (await send(undefined, attempt)).json()).toMatchObject({ ignored: true });
    }
    expect(state.update).not.toHaveBeenCalled();
  });
  it('allows a different authenticated run and guards the observed row revision', async () => {
    expect((await send('43')).status).toBe(200);
    expect(state.update).toHaveBeenCalledWith(jobId, expect.objectContaining({ github_run_id: '43' }),
      { status: 'packaging', updated_at: '2026-11-10T10:00:00Z', callback_run_id: '43' });
  });
  it('preserves legitimate callback correction of a historical guessed run ID', async () => {
    state.job.infrastructure_retry_run_id = null;
    state.job.github_run_id = '41';
    expect((await send('43')).status).toBe(200);
    expect(state.update).toHaveBeenCalled();
  });
  it('claims an authenticated callback separately from a historical captured run', async () => {
    state.job.infrastructure_retry_run_id = null;
    state.job.github_run_id = '41';
    state.job.callback_run_id = null;
    expect((await send('43', '43-1')).status).toBe(200);
    expect(state.update).toHaveBeenCalledWith(jobId,
      expect.objectContaining({ github_run_id: '43', callback_run_id: '43' }),
      expect.objectContaining({ callback_run_id: null }));
  });
  it.each(['packaging', 'deployed'])('refuses a foreign callback owner before stale or %s status checks', async status => {
    state.job.callback_run_id = '43';
    state.job.status = status;
    expect(await (await send('44', '44-1', 'packaging', {
      heartbeatAt: '2026-11-10T09:59:59Z',
    })).json()).toMatchObject({ success: false, reason: 'run_not_owner' });
    expect(state.update).not.toHaveBeenCalled();
    expect(state.history).not.toHaveBeenCalled();
  });
  it('refuses a first-claim CAS loser instead of returning an active winner as success', async () => {
    state.job.github_run_id = '41';
    state.job.callback_run_id = null;
    const winner = { ...state.job, github_run_id: '43', callback_run_id: '43', updated_at: '2026-11-10T10:00:01Z' };
    state.get.mockResolvedValueOnce({ ...state.job }).mockResolvedValueOnce(winner);
    state.update.mockResolvedValueOnce(null);
    expect(await (await send('44', '44-1')).json()).toMatchObject({
      success: false, reason: 'run_not_owner',
    });
    expect(state.update).toHaveBeenCalledTimes(1);
    expect(state.history).not.toHaveBeenCalled();
    expect(state.completed).not.toHaveBeenCalled();
    expect(state.cleanup).not.toHaveBeenCalled();
  });
  it.each([undefined, '43'])('refuses a rerun before or after ownership is claimed (%s)', async owner => {
    state.job.callback_run_id = owner;
    expect(await (await send(undefined, '43-2')).json()).toMatchObject({ success: false, ignored: true });
    expect(state.update).not.toHaveBeenCalled();
  });
  it.each([undefined, '22222222-2222-4222-8222-222222222222'])('fails a same app deployment with a different or missing target: %s', async intuneAppId => {
    state.job.package_config = { updateMode: 'sameApp', targetIntuneAppId: '11111111-1111-4111-8111-111111111111' };
    const result = await (await send('43', '43-1', 'deployed', { intuneAppId })).json();
    expect(result.job).toMatchObject({ status: 'failed', error_code: 'SAME_APP_CALLBACK_BINDING_MISMATCH' });
    expect(state.update.mock.calls[0][1]).not.toHaveProperty('intune_app_id');
    expect(state.history).not.toHaveBeenCalled();
    expect(state.completed).toHaveBeenCalledWith(jobId, 'failed', expect.any(String));
  });
  it('refuses duplicate skipped as a successful same app update', async () => {
    state.job.package_config = { updateMode: 'sameApp', targetIntuneAppId: '11111111-1111-4111-8111-111111111111' };
    expect(await (await send('43', '43-1', 'duplicate_skipped', { intuneAppId: '11111111-1111-4111-8111-111111111111' })).json())
      .toMatchObject({ job: { status: 'failed', error_code: 'SAME_APP_CALLBACK_BINDING_MISMATCH' } });
    expect(state.update.mock.calls[0][1]).not.toHaveProperty('intune_app_id');
    expect(state.history).not.toHaveBeenCalled();
  });
  it('records a matching same app deployment without creating an update policy', async () => {
    state.job.package_config = { updateMode: 'sameApp', targetIntuneAppId: '11111111-1111-4111-8111-111111111111' };
    state.job.tenant_id = 'fixture-tenant';
    state.chosenPolicy.mockReturnValue('auto');
    expect(await (await send('43', '43-1', 'deployed', { intuneAppId: '11111111-1111-4111-8111-111111111111' })).json())
      .toMatchObject({ job: { status: 'deployed', intune_app_id: '11111111-1111-4111-8111-111111111111' } });
    expect(state.history).toHaveBeenCalledTimes(1);
    expect(state.policy).not.toHaveBeenCalled();
  });
  it.each([
    ['a same app update', { updateMode: 'sameApp', targetIntuneAppId: '11111111-1111-4111-8111-111111111111', architecture: 'x64', x64Only: true }],
    ['a new app', { architecture: 'x64', x64Only: true }],
  ])('never reads or writes an auto-update policy for an opted-in x64 only deployment of %s (#2164)', async (_label, packageConfig) => {
    state.job.package_config = packageConfig;
    state.job.architecture = 'x64';
    state.job.user_id = 'fixture-user';
    state.job.tenant_id = 'fixture-tenant';
    state.job.winget_id = 'Vendor.App';
    state.getPolicy.mockResolvedValue({ id: 'policy-1', user_id: 'fixture-user', tenant_id: 'fixture-tenant', winget_id: 'Vendor.App',
      deployment_config: { architecture: 'x64' } });
    expect((await send('43', '43-1', 'deployed', { intuneAppId: '11111111-1111-4111-8111-111111111111' })).status).toBe(200);
    expect(state.history).toHaveBeenCalledTimes(1);
    expect(state.getPolicy).not.toHaveBeenCalled();
    expect(state.updatePolicy).not.toHaveBeenCalled();
  });
  it('makes content activation explicit after a failed same app update', async () => {
    state.job.package_config = { updateMode: 'sameApp', targetIntuneAppId: '11111111-1111-4111-8111-111111111111' };
    expect(await (await send('43', '43-1', 'failed', { message: 'Follow-up failed', errorDetails: { intuneResourceState: 'activated_new_content' } })).json())
      .toMatchObject({ job: { status: 'failed', status_message: expect.stringContaining('New content is active'), error_details: { intuneResourceState: 'activated_new_content' } } });
    expect(state.history).not.toHaveBeenCalled();
  });
  it('does not rescue a callback after the stored same app target changes', async () => {
    state.job.package_config = { updateMode: 'sameApp', targetIntuneAppId: '11111111-1111-4111-8111-111111111111' };
    const fresh = { ...state.job, updated_at: '2026-11-10T10:00:11Z', package_config: { updateMode: 'sameApp', targetIntuneAppId: '22222222-2222-4222-8222-222222222222' } };
    state.get.mockResolvedValueOnce({ ...state.job }).mockResolvedValueOnce(fresh);
    state.update.mockResolvedValueOnce(null);
    expect(await (await send('43', '43-1', 'deployed', { intuneAppId: '11111111-1111-4111-8111-111111111111' })).json()).toMatchObject({ ignored: true });
    expect(state.update).toHaveBeenCalledTimes(1);
    expect(state.history).not.toHaveBeenCalled();
  });
  it('never acknowledges a retired runner with the active replacement job', async () => {
    state.job.callback_run_id = '43';
    expect(await (await send('42', '42-1')).json()).toMatchObject({ success: false });
    expect(state.update).not.toHaveBeenCalled();
  });
  it('does not acknowledge an unowned stale heartbeat as an active claim', async () => {
    state.job.callback_run_id = null;
    expect(await (await send('43', '43-1', 'packaging', {
      heartbeatAt: '2026-11-10T09:59:59Z',
    })).json()).toMatchObject({ success: false, reason: 'ownership_unconfirmed' });
    expect(state.update).not.toHaveBeenCalled();
  });
  it.each([[undefined, undefined], ['43', '44-1'], ['0', undefined]])('rejects an unowned callback with invalid identity %s/%s', async (run, attempt) => {
    state.job.callback_run_id = null;
    state.job.infrastructure_retry_run_id = null;
    expect(await (await send(run, attempt)).json()).toMatchObject({ success: false, reason: 'run_identity_missing' });
    expect(state.update).not.toHaveBeenCalled();
  });
  it('retries an unowned claim once after a dispatcher capture write', async () => {
    state.job.callback_run_id = null;
    const fresh = { ...state.job, github_run_id: '41', updated_at: '2026-11-10T10:00:01Z' };
    state.get.mockResolvedValueOnce({ ...state.job }).mockResolvedValueOnce(fresh);
    state.update.mockResolvedValueOnce(null).mockImplementationOnce(async (_id, patch) => ({ ...fresh, ...patch }));
    expect(await (await send('43', '43-1')).json()).toMatchObject({ success: true, job: { callback_run_id: '43', github_run_id: '43' } });
    expect(state.update).toHaveBeenLastCalledWith(jobId, expect.objectContaining({ callback_run_id: '43' }), expect.objectContaining({ callback_run_id: null, updated_at: fresh.updated_at }));
  });
  it('refuses a competing claim that wins the second CAS', async () => {
    state.job.callback_run_id = null;
    const fresh = { ...state.job, updated_at: '2026-11-10T10:00:01Z' };
    state.get.mockResolvedValueOnce({ ...state.job }).mockResolvedValueOnce(fresh)
      .mockResolvedValueOnce({ ...fresh, callback_run_id: '44' });
    state.update.mockResolvedValue(null);
    expect(await (await send('43', '43-1')).json()).toMatchObject({ success: false, reason: 'run_not_owner' });
    expect(state.update).toHaveBeenCalledTimes(2);
    expect(state.completed).not.toHaveBeenCalled();
  });
  it('acknowledges an ambiguous write only after the same owner is read back', async () => {
    state.job.callback_run_id = null;
    state.get.mockResolvedValueOnce({ ...state.job }).mockResolvedValueOnce({ ...state.job, callback_run_id: '43' });
    state.update.mockResolvedValueOnce(null);
    expect(await (await send('43', '43-1')).json()).toMatchObject({ success: true, ignored: true });
    expect(state.update).toHaveBeenCalledTimes(1);
    expect(state.completed).not.toHaveBeenCalled();
  });
  it('applies a terminal callback after a concurrent progress callback claimed the same run', async () => {
    state.job.callback_run_id = null;
    const fresh = { ...state.job, callback_run_id: '43', updated_at: '2026-11-10T10:00:01Z' };
    state.get.mockResolvedValueOnce({ ...state.job }).mockResolvedValueOnce(fresh);
    state.update.mockResolvedValueOnce(null).mockImplementationOnce(async (_id, patch) => ({ ...fresh, ...patch }));
    expect(await (await send('43', '43-1', 'deployed', { intuneAppId: 'fixture-app' })).json())
      .toMatchObject({ success: true, job: { status: 'deployed' } });
    expect(state.update).toHaveBeenLastCalledWith(jobId, expect.objectContaining({ status: 'deployed' }),
      { status: 'packaging', updated_at: fresh.updated_at, callback_run_id: '43' });
    expect(state.history).toHaveBeenCalledTimes(1);
  });
  it.each(['deployed', 'failed', 'duplicate_skipped'])('applies %s after same-run progress advances to uploading', async status => {
    const fresh = { ...state.job, status: 'uploading', updated_at: '2026-11-10T10:00:01Z' };
    state.get.mockResolvedValueOnce({ ...state.job }).mockResolvedValueOnce(fresh);
    state.update.mockResolvedValueOnce(null).mockImplementationOnce(async (_id, patch) => ({ ...fresh, ...patch }));
    expect(await (await send('43', '43-1', status, { intuneAppId: 'fixture-app' })).json())
      .toMatchObject({ success: true, job: { status } });
    expect(state.update).toHaveBeenLastCalledWith(jobId, expect.objectContaining({ status }),
      { status: 'uploading', updated_at: fresh.updated_at, callback_run_id: '43' });
    expect(state.completed).toHaveBeenCalledTimes(1);
    expect(state.cleanup).toHaveBeenCalledTimes(1);
    expect(state.history).toHaveBeenCalledTimes(status === 'deployed' ? 1 : 0);
  });
  it('does not acknowledge an unapplied terminal callback after two lost writes', async () => {
    state.job.callback_run_id = null;
    const fresh = { ...state.job, callback_run_id: '43', updated_at: '2026-11-10T10:00:01Z' };
    state.get.mockResolvedValueOnce({ ...state.job }).mockResolvedValueOnce(fresh).mockResolvedValueOnce(fresh);
    state.update.mockResolvedValue(null);
    expect(await (await send('43', '43-1', 'deployed', { intuneAppId: 'fixture-app' })).json())
      .toMatchObject({ success: false, job: { status: 'packaging' } });
    expect(state.history).not.toHaveBeenCalled();
    expect(state.completed).not.toHaveBeenCalled();
  });
  it.each(['deployed', 'failed', 'duplicate_skipped'])('retries one eligible %s transition against a freshly read revision', async status => {
    const fresh: typeof state.job = { ...state.job, updated_at: '2026-11-10T10:00:05Z' };
    state.get.mockResolvedValueOnce({ ...state.job }).mockResolvedValueOnce(fresh);
    state.update.mockResolvedValueOnce(null).mockImplementationOnce(async (_id, patch) => ({ ...fresh, ...patch }));
    const response = await send('43', '43-1', status, { heartbeatAt: '2026-11-10T10:00:10Z', intuneAppId: 'fixture-app' });
    expect(await response.json()).toMatchObject({ success: true, job: { status } });
    expect(state.get).toHaveBeenCalledTimes(2);
    expect(state.update).toHaveBeenCalledTimes(2);
    expect(state.update).toHaveBeenLastCalledWith(jobId, expect.objectContaining({ status }),
      { status: fresh.status, updated_at: fresh.updated_at, callback_run_id: fresh.callback_run_id });
    expect(state.completed).toHaveBeenCalledTimes(1);
    expect(state.cleanup).toHaveBeenCalledTimes(1);
    expect(state.history).toHaveBeenCalledTimes(status === 'deployed' ? 1 : 0);
  });
  it.each(['cancelled', 'deployed', 'awaiting_qa'])('does not overwrite a fresh %s state after a lost compare and set', async status => {
    state.get.mockResolvedValueOnce({ ...state.job }).mockResolvedValueOnce({ ...state.job, status });
    state.update.mockResolvedValueOnce(null);
    expect(await (await send('43', '43-1', 'deployed')).json()).toMatchObject({ ignored: true });
    expect(state.update).toHaveBeenCalledTimes(1);
    expect(state.completed).not.toHaveBeenCalled();
    expect(state.history).not.toHaveBeenCalled();
  });
  it('rechecks the retired run fence against the fresh row', async () => {
    state.get.mockResolvedValueOnce({ ...state.job }).mockResolvedValueOnce({ ...state.job, infrastructure_retry_run_id: '43' });
    state.update.mockResolvedValueOnce(null);
    expect(await (await send('43', '43-1', 'failed')).json()).toMatchObject({ ignored: true });
    expect(state.update).toHaveBeenCalledTimes(1);
    expect(state.cleanup).not.toHaveBeenCalled();
  });
  it.each(['deployed', 'failed', 'duplicate_skipped'])('preserves %s after a concurrent same-status write with a later database timestamp', async status => {
    state.get.mockResolvedValueOnce({ ...state.job }).mockResolvedValueOnce({ ...state.job, updated_at: '2026-11-10T10:00:11Z' });
    state.update.mockResolvedValueOnce(null).mockImplementationOnce(async (_id, patch) => ({ ...state.job, ...patch }));
    expect(await (await send('43', '43-1', status, { heartbeatAt: '2026-11-10T10:00:10Z', intuneAppId: 'fixture-app' })).json()).toMatchObject({ success: true, job: { status } });
    expect(state.update).toHaveBeenCalledTimes(2);
    expect(state.update).toHaveBeenLastCalledWith(jobId, expect.objectContaining({ status }),
      { status: 'packaging', updated_at: '2026-11-10T10:00:11Z', callback_run_id: '43' });
    expect(state.completed).toHaveBeenCalledTimes(1);
    expect(state.history).toHaveBeenCalledTimes(status === 'deployed' ? 1 : 0);
  });
  it.each([
    { status: 'uploading', callback_run_id: '44' },
    { status: 'uploading', infrastructure_retry_run_id: '43' },
    { status: 'uploading', infrastructure_retry_run_id: '44' },
    { github_run_id: '44' },
    { infrastructure_retry_run_id: '44' },
  ])('does not rescue a terminal callback after execution state changes: %j', async change => {
    state.get.mockResolvedValueOnce({ ...state.job }).mockResolvedValueOnce({ ...state.job, ...change, updated_at: '2026-11-10T10:00:11Z' });
    state.update.mockResolvedValueOnce(null);
    expect(await (await send('43', '43-1', 'deployed', { heartbeatAt: '2026-11-10T10:00:10Z' })).json()).toMatchObject({ ignored: true });
    expect(state.update).toHaveBeenCalledTimes(1);
    expect(state.history).not.toHaveBeenCalled();
    expect(state.completed).not.toHaveBeenCalled();
  });
  it('does not rescue changed progress without a confirmed callback owner', async () => {
    state.job.callback_run_id = null;
    state.get.mockResolvedValueOnce({ ...state.job }).mockResolvedValueOnce({ ...state.job, status: 'uploading' });
    state.update.mockResolvedValueOnce(null);
    expect(await (await send('43', '43-1', 'deployed')).json()).toMatchObject({ success: false, ignored: true });
    expect(state.update).toHaveBeenCalledTimes(1);
    expect(state.history).not.toHaveBeenCalled();
    expect(state.completed).not.toHaveBeenCalled();
  });
  it('does not retry a progress callback after a lost compare and set', async () => {
    state.get.mockResolvedValueOnce({ ...state.job }).mockResolvedValueOnce({ ...state.job, updated_at: '2026-11-10T10:00:01Z' });
    state.update.mockResolvedValueOnce(null);
    expect(await (await send('43', '43-1', 'uploading')).json()).toMatchObject({ ignored: true });
    expect(state.update).toHaveBeenCalledTimes(1);
  });
  it('stops after a second lost compare and set without terminal side effects', async () => {
    state.get.mockResolvedValueOnce({ ...state.job }).mockResolvedValueOnce({ ...state.job, updated_at: '2026-11-10T10:00:01Z' });
    state.update.mockResolvedValue(null);
    expect(await (await send('43', '43-1', 'deployed')).json()).toMatchObject({ ignored: true });
    expect(state.update).toHaveBeenCalledTimes(2);
    expect(state.get).toHaveBeenCalledTimes(3);
    expect(state.history).not.toHaveBeenCalled();
    expect(state.completed).not.toHaveBeenCalled();
  });
  it('does not retry when the fresh row was removed', async () => {
    state.get.mockResolvedValueOnce({ ...state.job }).mockResolvedValueOnce(null);
    state.update.mockResolvedValueOnce(null);
    expect(await (await send('43', '43-1', 'deployed')).json()).toMatchObject({ ignored: true, job: null });
    expect(state.update).toHaveBeenCalledTimes(1);
  });

});
