/**
 * #2164 reduced scope: completing a deployment with automatic updates selected
 * must not write x64Only into the saved policy config, on hosted and self-hosted.
 * Uses the real deployment config builder with only the data layer faked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureUpdatePolicy } from '../ensure-policy';

const mocks = vi.hoisted(() => ({
  isSqlite: vi.fn(),
  getDatabase: vi.fn(),
  upsert: vi.fn(),
  packagingJob: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ isSqliteMode: mocks.isSqlite, getDatabase: mocks.getDatabase }));
vi.mock('@/lib/supabase', () => ({
  isSupabaseServerConfigured: () => true,
  createServerClient: () => ({
    from: (table: string) => {
      const builder: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'order', 'limit', 'is']) builder[m] = () => builder;
      builder.maybeSingle = async () => {
        if (table === 'upload_history') return { data: { id: 'hist-1', packaging_job_id: 'job-1' }, error: null };
        if (table === 'packaging_jobs') return { data: mocks.packagingJob(), error: null };
        return { data: null, error: null };
      };
      if (table === 'app_update_policies') builder.insert = mocks.upsert;
      return builder;
    },
  }),
}));

const storedJob = (packageConfig: Record<string, unknown>) => ({
  display_name: 'Contoso App', publisher: 'Contoso', architecture: 'x64', installer_type: 'exe',
  install_command: '/S', uninstall_command: '/U', install_scope: 'machine', detection_rules: [],
  package_config: packageConfig,
});

const ARGS = { userId: 'user-1', tenantId: 'tenant-1', wingetId: 'Contoso.App', deployedVersion: '1.0.0', policyType: 'auto_update' as const };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.upsert.mockResolvedValue({ error: null });
});

describe('policy saved on deployment completion never carries x64Only (#2164)', () => {
  it('hosted: an opted-in job saves a policy config without x64Only', async () => {
    mocks.isSqlite.mockReturnValue(false);
    mocks.packagingJob.mockReturnValue(storedJob({ x64Only: true, updatePolicy: 'auto_update' }));
    expect(await ensureUpdatePolicy(ARGS)).toEqual({ status: 'saved' });
    const saved = mocks.upsert.mock.calls[0][0];
    expect(saved.policy_type).toBe('auto_update');
    expect(saved.deployment_config).toBeTruthy();
    expect(saved.deployment_config).not.toHaveProperty('x64Only');
  });

  it('self-hosted: an opted-in job saves a policy config without x64Only', async () => {
    const policyUpsert = vi.fn(async () => true);
    mocks.isSqlite.mockReturnValue(true);
    mocks.getDatabase.mockReturnValue({
      uploadHistory: { getLatest: async () => ({ id: 'hist-1', packaging_job_id: 'job-1' }) },
      jobs: { getById: async () => storedJob({ x64Only: true, updatePolicy: 'auto_update' }) },
      updatePolicies: { getByKey: async () => null, insertIfAbsent: policyUpsert },
    });
    expect(await ensureUpdatePolicy(ARGS)).toEqual({ status: 'saved' });
    const saved = (policyUpsert.mock.calls[0] as unknown[])[0] as { deployment_config: Record<string, unknown> };
    expect(saved.deployment_config).toBeTruthy();
    expect(saved.deployment_config).not.toHaveProperty('x64Only');
  });
});
