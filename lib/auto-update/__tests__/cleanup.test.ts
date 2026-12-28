import { afterEach, describe, expect, it, vi, onTestFinished } from 'vitest';
import { handleAutoUpdateJobCompletion } from '../cleanup';
const { from, notifyPaused } = vi.hoisted(() => ({ from: vi.fn(), notifyPaused: vi.fn() }));
vi.mock('@/lib/notification-service', () => ({ notifyAutoUpdatePaused: notifyPaused }));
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
          is_auto_update: true, auto_update_policy_id: 'policy',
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
    from.mockImplementation((table: string) => {
      const builder = {
        error: null, select: vi.fn().mockImplementation(() => builder), eq: vi.fn().mockImplementation(() => builder),
        single: vi.fn(async () => ({ data: table === 'packaging_jobs'
          ? { is_auto_update: true, auto_update_policy_id: 'policy', package_config: { autoUpdateHistoryId: 'history' },
              error_category: category, error_code: code }
          : table === 'auto_update_history' ? { status: 'pending' } : { consecutive_failures: 0 }, error: null })),
        update: vi.fn((value: Record<string, unknown>) => { updates.push({ table, value }); return builder; }),
        delete: vi.fn(() => { deletions.push(table); return builder; }),
      };
      return builder;
    });
    await handleAutoUpdateJobCompletion('job', 'failed');
    if (retained) {
      expect(updates).toContainEqual({ table: 'packaging_jobs', value: { archived_at: expect.any(String) } });
      expect(deletions).toEqual([]);
      expect(updates.some(u => u.table === 'msp_batch_deployment_items')).toBe(false);
    } else expect(deletions).toEqual(['packaging_jobs']);
  });
});


describe('completion failure tracking preserves manual policy choices', () => {
  it.each(['auto_update', 'notify', 'ignore', 'pin_version'] as const)('only disables automatic policies: %s', async policyType => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-key');
    const updates: Array<{ table: string; value: Record<string, unknown> }> = [];
    from.mockImplementation((table: string) => {
      const builder = { error: null,
        select: vi.fn(() => builder), eq: vi.fn(() => builder), delete: vi.fn(() => builder),
        single: vi.fn(async () => ({ data: table === 'packaging_jobs'
          ? { is_auto_update: true, auto_update_policy_id: 'policy', package_config: { autoUpdateHistoryId: 'history' } }
          : table === 'auto_update_history' ? { status: 'pending' }
          : { consecutive_failures: 2, policy_type: policyType }, error: null })),
        update: vi.fn((value: Record<string, unknown>) => { updates.push({ table, value }); return builder; }),
      };
      return builder;
    });
    await handleAutoUpdateJobCompletion('job', 'failed', 'synthetic failure');
    const policyChange = updates.find(u => u.table === 'app_update_policies')!.value;
    expect(policyChange.consecutive_failures).toBe(3);
    if (policyType === 'auto_update') expect(policyChange.is_enabled).toBe(false);
    else expect(policyChange).not.toHaveProperty('is_enabled');
  });
});


describe('pause owner notices', () => {
  it.each([
    ['auto_update', true, 2, null, true], ['auto_update', false, 2, null, false],
    ['notify', true, 2, null, false], ['auto_update', true, 1, null, false],
    ['auto_update', true, 2, { message: 'fixture write failure' }, false],
  ] as const)('notifies only a successful enabled automatic transition: %s/%s/%s', async (policyType, enabled, failures, policyError, expected) => {
    notifyPaused.mockClear();
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fixture-key');
    from.mockImplementation((table: string) => {
      const b = { error: table === 'app_update_policies' ? policyError : null,
        select: vi.fn(() => b), eq: vi.fn(() => b), delete: vi.fn(() => b), update: vi.fn(() => b),
        single: vi.fn(async () => ({ data: table === 'packaging_jobs' ? { is_auto_update: true, auto_update_policy_id: 'fixture-policy', package_config: { autoUpdateHistoryId: 'fixture-history' } } : table === 'auto_update_history' ? { status: 'pending' } : { consecutive_failures: failures, policy_type: policyType, is_enabled: enabled, user_id: 'fixture-owner', winget_id: 'Fixture.App', tenant_id: 'fixture-tenant' }, error: null })),
      }; return b;
    });
    await handleAutoUpdateJobCompletion('fixture-job', 'failed', 'Fixture failure');
    expect(notifyPaused).toHaveBeenCalledTimes(expected ? 1 : 0);
    if (expected) expect(notifyPaused).toHaveBeenCalledWith({ userId: 'fixture-owner', policyId: 'fixture-policy', wingetId: 'Fixture.App', tenantId: 'fixture-tenant', failures: 3, lastError: 'Fixture failure' });
  });
});

describe('automatic policy failure counter', () => {
  it.each([
    ['failed', 'QA_SUPERSEDED_BY_NEWER_VERSION', 1, 2, true],
    ['failed', 'QA_SUPERSEDED_BY_NEWER_VERSION', 3, 2, true],
    ['failed', 'DOWNLOAD_FAILED', 1, 3, false],
    ['deployed', null, 1, 0, true],
  ] as const)('handles %s with code %s across %i jobs', async (status, code, count, failures, enabled) => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-key');
    notifyPaused.mockClear();
    const policy = { policy_type: 'auto_update', is_enabled: true, consecutive_failures: 2, last_auto_update_version: '1' };
    const dismissed = vi.fn();
    for (let i = 0; i < count; i++) {
      const history = { status: 'pending' };
      const job = { is_auto_update: true, auto_update_policy_id: 'policy', error_code: code,
        package_config: { autoUpdateHistoryId: `history-${i}` } };
      from.mockImplementation((table: string) => {
        const row = table === 'packaging_jobs' ? job : table === 'auto_update_history' ? history : policy;
        const builder = {
          error: null, select: () => builder, eq: () => builder,
          single: async () => ({ data: { ...row }, error: null }),
          update: (value: Record<string, unknown>) => {
            if (table !== 'msp_batch_deployment_items') Object.assign(row, value);
            return builder;
          },
          delete: () => { dismissed(table); return builder; },
        };
        return builder;
      });
      expect(await handleAutoUpdateJobCompletion(`job-${i}`, status, 'Job ended')).toBe(true);
      expect(history).toMatchObject(status === 'failed'
        ? { status: 'failed', completed_at: expect.any(String), error_message: 'Job ended' }
        : { status: 'completed', completed_at: expect.any(String) });
    }
    expect(policy.consecutive_failures).toBe(failures);
    expect(policy.is_enabled).toBe(enabled);
    expect(notifyPaused).toHaveBeenCalledTimes(enabled ? 0 : 1);
    if (status === 'failed') {
      expect(policy.last_auto_update_version).toBeNull();
      expect(dismissed).toHaveBeenCalledTimes(count);
    }
  });
});

it.each([
  'job read', 'history read', 'history update', 'policy reset', 'policy read', 'policy update',
  'clear foreign key', 'delete job', 'delete exception',
])('logs only the code on %s failure', async failure => {
  const error = { code: '42501', message: 'private@example.test tenant-secret', details: 'tenant-secret private@example.test', hint: 'private hint' };
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => { errors.mockRestore(); warnings.mockRestore(); });
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-key');
  const success = failure === 'policy reset';
  from.mockImplementation((table: string) => {
    const job = table === 'packaging_jobs';
    const history = table === 'auto_update_history';
    const query = {
      select: () => query, eq: () => query,
      single: async () => ({
        data: job ? { is_auto_update: true, auto_update_policy_id: 'p', package_config: { autoUpdateHistoryId: 'h' } } : {},
        error: failure === (job ? 'job read' : history ? 'history read' : 'policy read') ? error : null,
      }),
      update: () => {
        const operation = history ? 'history update' : table === 'msp_batch_deployment_items'
          ? 'clear foreign key' : success ? 'policy reset' : 'policy update';
        return { eq: async () => ({ error: failure === operation ? error : null }) };
      },
      delete: () => ({ eq: async () => {
        if (failure === 'delete exception') throw error;
        return { error: failure === 'delete job' ? error : null };
      } }),
    };
    return query;
  });
  await handleAutoUpdateJobCompletion('job', success ? 'deployed' : 'failed');
  const logs = JSON.stringify([errors.mock.calls, warnings.mock.calls]);
  expect(logs).not.toMatch(/private@example\.test|tenant-secret|private hint/);
  expect(logs).toContain('42501');
});
