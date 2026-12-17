import { afterEach, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({
  job: {} as Record<string, unknown>,
  writes: [] as string[],
  changes: [] as { table: string; value: Record<string, unknown> }[],
  writeFailureTable: undefined as string | undefined,
}));
vi.mock('@/lib/notification-service', () => ({ notifyAutoUpdatePaused: vi.fn() }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ from: (table: string) => {
  const query = {
    select: () => query, eq: () => query,
    single: async () => ({ error: null, data: table === 'packaging_jobs' ? fixture.job
      : table === 'auto_update_history' ? { status: 'pending' } : { consecutive_failures: 0, policy_type: 'auto_update' } }),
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
      package_config: { autoUpdateHistoryId: 'history' }, error_code, github_run_id: null, callback_run_id: null };
    await handleAutoUpdateJobCompletion('job', status as 'failed' | 'cancelled', 'fixture');
    expect(fixture.changes).toContainEqual({ table: 'auto_update_history', value: { status, error_message: 'fixture', completed_at: expect.any(String) } });
    const policy = fixture.changes.find(c => c.table === 'app_update_policies')!.value;
    expect(policy).toMatchObject({ consecutive_failures: 1 });
    expect(policy).not.toHaveProperty('last_auto_update_version');
    expect(fixture.changes).toContainEqual({ table: 'packaging_jobs', value: { archived_at: expect.any(String) } });
    expect(fixture.writes).not.toContain('packaging_jobs:delete');
    expect(fixture.writes).not.toContain('msp_batch_deployment_items:update');
  },
);
it.each(['callback_run_id', 'github_run_id'])('still completes cleanup when %s establishes the run', async runField => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.invalid');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fixture-service');
  fixture.job = { id: 'job', is_auto_update: true, auto_update_policy_id: 'policy',
    package_config: { autoUpdateHistoryId: 'history' }, error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED',
    github_run_id: null, callback_run_id: null, [runField]: '123' };
  await handleAutoUpdateJobCompletion('job', 'failed', 'fixture');
  expect(fixture.writes).toContain('app_update_policies:update');
  expect(fixture.writes).toContain('packaging_jobs:delete');
});

it('retains the uncertainty checkpoint after a changed-identity rejection', async () => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.invalid');vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fixture-service');
  fixture.job = { id: 'job', is_auto_update: true, auto_update_policy_id: 'policy', package_config: { autoUpdateHistoryId: 'history' },
    error_code: 'WORKFLOW_DISPATCH_IDENTITY_CHANGED', error_details: { workflow_dispatch_unconfirmed_at: '2026-11-22T00:00:00Z' },
    github_run_id: null, callback_run_id: null };
  await handleAutoUpdateJobCompletion('job', 'failed', 'fixture');
  expect(fixture.changes.find(c => c.table === 'app_update_policies')!.value).not.toHaveProperty('last_auto_update_version');
  expect(fixture.writes).not.toContain('packaging_jobs:delete');
});

it.each([
  ['auto_update_history', false, 'error'],
  ['msp_batch_deployment_items', true, 'warn'],
] as const)('reports a write failure on %s at the matching level', async (table, succeeded, level) => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.invalid');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fixture-service');
  fixture.job = { id: 'job', is_auto_update: true, auto_update_policy_id: 'policy',
    package_config: { autoUpdateHistoryId: 'history' } };
  fixture.writeFailureTable = table;
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warningLog = vi.spyOn(console, 'warn').mockImplementation(() => {});

  await expect(handleAutoUpdateJobCompletion('job', 'failed')).resolves.toBe(succeeded);
  expect(errorLog).toHaveBeenCalledTimes(level === 'error' ? 1 : 0);
  expect(warningLog).toHaveBeenCalledTimes(level === 'warn' ? 1 : 0);
  expect(fixture.writes).not.toContain('packaging_jobs:delete');
});
