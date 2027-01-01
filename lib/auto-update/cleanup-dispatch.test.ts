import { afterEach, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({
  job: {} as Record<string, unknown>,
  writes: [] as string[],
  changes: [] as { table: string; value: Record<string, unknown> }[],
  writeFailureTable: undefined as string | undefined,
}));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ from: (table: string) => {
  const query = {
    select: () => query, eq: () => query,
    single: async () => ({ error: table === fixture.writeFailureTable ? { code: '42501' } : null, data: table === 'packaging_jobs' ? { status: 'failed', updated_at: 'revision', ...fixture.job }
      : table === 'auto_update_history' ? { status: fixture.job.status ?? 'failed' } : { consecutive_failures: 0, policy_type: 'auto_update' } }),
    update: (value: Record<string, unknown>) => { fixture.writes.push(table + ':update'); fixture.changes.push({ table, value }); return query; },
    delete: () => { fixture.writes.push(table + ':delete'); return query; },
    then: (resolve: (value: unknown) => unknown) => Promise.resolve({
      error: table === fixture.writeFailureTable ? { message: 'synthetic write failure' } : null,
    }).then(resolve),
  };
  return query;
} }) }));
import { handleAutoUpdateJobCompletion } from './cleanup';
afterEach(() => {
  fixture.writes.length = 0;
  fixture.changes.length = 0;
  fixture.writeFailureTable = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
it.each(['WORKFLOW_DISPATCH_UNCONFIRMED', 'WORKFLOW_DISPATCH_UNRECONCILED'].flatMap(code => ['failed', 'cancelled'].map(status => [code, status] as const)))(
  'records %s/%s failure while retaining checkpoint and policy version', async (error_code, status) => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.invalid');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fixture-service');
    fixture.job = { id: 'job', is_auto_update: true, auto_update_policy_id: 'policy',
      package_config: { autoUpdateHistoryId: 'history' }, status, error_code, github_run_id: null, callback_run_id: null };
    await handleAutoUpdateJobCompletion('job', status as 'failed' | 'cancelled', 'fixture');
    expect(fixture.writes).not.toContain('app_update_policies:update');
    expect(fixture.changes).toContainEqual({ table: 'packaging_jobs', value: { archived_at: expect.any(String) } });
    expect(fixture.writes).not.toContain('packaging_jobs:delete');
    expect(fixture.writes).not.toContain('msp_batch_deployment_items:update');
  },
);
it.each(['callback_run_id', 'github_run_id', 'intune_app_id'])('preserves %s for delivery and recovery retries', async runField => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.invalid');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fixture-service');
  fixture.job = { id: 'job', is_auto_update: true, auto_update_policy_id: 'policy',
    package_config: { autoUpdateHistoryId: 'history' }, error_code: 'DOWNLOAD_FAILED',
    github_run_id: null, callback_run_id: null, [runField]: '123' };
  await handleAutoUpdateJobCompletion('job', 'failed', 'fixture');
  expect(fixture.writes).not.toContain('app_update_policies:update');
  expect(fixture.writes).not.toContain('packaging_jobs:delete');
  expect(fixture.changes).toContainEqual({ table: 'packaging_jobs', value: { archived_at: expect.any(String) } });
});

it('retains the uncertainty checkpoint after a changed-identity rejection', async () => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.invalid');vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fixture-service');
  fixture.job = { id: 'job', is_auto_update: true, auto_update_policy_id: 'policy', package_config: { autoUpdateHistoryId: 'history' },
    error_code: 'WORKFLOW_DISPATCH_IDENTITY_CHANGED', error_details: { workflow_dispatch_unconfirmed_at: '2026-11-22T00:00:00Z' },
    github_run_id: null, callback_run_id: null };
  await handleAutoUpdateJobCompletion('job', 'failed', 'fixture');
  expect(fixture.writes).not.toContain('app_update_policies:update');
  expect(fixture.writes).not.toContain('packaging_jobs:delete');
});

it('retains the job when history cannot be verified', async () => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.invalid');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fixture-service');
  fixture.job = { id: 'job', is_auto_update: true, auto_update_policy_id: 'policy',
    package_config: { autoUpdateHistoryId: 'history' } };
  fixture.writeFailureTable = 'auto_update_history';
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warningLog = vi.spyOn(console, 'warn').mockImplementation(() => {});

  await expect(handleAutoUpdateJobCompletion('job', 'failed')).resolves.toBe(false);
  expect(errorLog).toHaveBeenCalledTimes(1);
  expect(warningLog).not.toHaveBeenCalled();
  expect(fixture.writes).not.toContain('packaging_jobs:delete');
});
