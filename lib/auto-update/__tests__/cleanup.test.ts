import { afterEach, describe, expect, it, vi, onTestFinished } from 'vitest';
import { handleAutoUpdateJobCompletion } from '../cleanup';
const { from } = vi.hoisted(() => ({ from: vi.fn() }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ from }) }));
afterEach(() => vi.unstubAllEnvs());

describe('auto-update approval checkpoint retention', () => {
  it.each(['deployed', 'failed'] as const)('leaves history and counters alone when a companion is %s', async status => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-key');
    from.mockClear();
    from.mockImplementation(table => {
      if (table !== 'packaging_jobs') throw new Error(`Unexpected table ${table}`);
      const builder = {
        select: () => builder, eq: () => builder,
        single: async () => ({ data: {
          status, is_auto_update: true, auto_update_policy_id: 'policy',
          package_config: { updateOnlyCompanion: true, updateOnlyCompanionOf: 'standard-job' },
        } }),
      };
      return builder;
    });
    expect(await handleAutoUpdateJobCompletion('companion-job', status)).toBe(true);
    expect(from.mock.calls).toEqual([['packaging_jobs']]);
  });

  it.each([
    ['approval', null, true], ['system', 'INTUNE_APPROVAL_REQUIRED', true], ['network', 'DOWNLOAD_FAILED', false],
  ])('dismisses %s failures without losing approval evidence', async (category, code, retained) => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-key');
    const updates: Array<{ table: string; value: Record<string, unknown> }> = [];
    const deletions: string[] = [];
    const guards: Record<string, unknown> = {};
    from.mockImplementation((table: string) => {
      const builder = {
        error: null, select: () => builder,
        eq(key: string, value: unknown) {
          if (table === 'packaging_jobs' && (updates.length || deletions.length)) guards[key] = value;
          return builder;
        },
        single: vi.fn(async () => ({ data: table === 'packaging_jobs'
          ? { status: 'failed', updated_at: 'revision', is_auto_update: true, auto_update_policy_id: 'policy', package_config: { autoUpdateHistoryId: 'history' },
              error_category: category, error_code: code }
          : table === 'auto_update_history' ? { status: 'failed' } : { consecutive_failures: 0 }, error: null })),
        update: vi.fn((value: Record<string, unknown>) => { updates.push({ table, value }); return builder; }),
        delete: vi.fn(() => { deletions.push(table); return builder; }),
      };
      return builder;
    });
    await handleAutoUpdateJobCompletion('job', 'failed');
    expect(guards).toEqual({ id: 'job', status: 'failed', updated_at: 'revision' });
    if (retained) {
      expect(updates).toContainEqual({ table: 'packaging_jobs', value: { archived_at: expect.any(String) } });
      expect(deletions).toEqual([]);
      expect(updates.some(u => u.table === 'msp_batch_deployment_items')).toBe(false);
    } else expect(deletions).toEqual(['packaging_jobs']);
  });
});


it.each([
  'job read', 'history read',
  'archive linked job', 'delete job', 'delete exception',
])('logs only the code on %s failure', async failure => {
  const error = { code: '42501', message: 'private@example.test tenant-secret', details: 'tenant-secret private@example.test', hint: 'private hint' };
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => { errors.mockRestore(); warnings.mockRestore(); });
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-key');
  from.mockImplementation((table: string) => {
    const job = table === 'packaging_jobs';
    const history = table === 'auto_update_history';
    const query = {
      select: () => query,
      single: async () => ({
        data: job ? { status: 'failed', updated_at: 'revision', is_auto_update: true, auto_update_policy_id: 'p', package_config: { autoUpdateHistoryId: 'h' } } : { status: 'failed' },
        error: failure === (job ? 'job read' : history ? 'history read' : 'policy read') ? error : null,
      }),
      update: () => ({ ...query, error }),
      delete: () => {
        if (failure === 'delete exception') throw error;
        return { ...query, error: failure === 'archive linked job' ? { code: '23503' } : error };
      },
      eq(this: unknown) { return this; },
    };
    return query;
  });
  await handleAutoUpdateJobCompletion('job', 'failed');
  const logs = JSON.stringify([errors.mock.calls, warnings.mock.calls]);
  expect(logs).not.toMatch(/private@example\.test|tenant-secret|private hint/);
  expect(logs).toContain('42501');
});
