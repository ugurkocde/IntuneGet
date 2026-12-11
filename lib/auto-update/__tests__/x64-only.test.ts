import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { AutoUpdateTrigger, type UpdateInfo } from '../trigger';
import { triggerSqliteAutoUpdate } from '../sqlite';
import { buildDeploymentConfigFromAdapter } from '@/lib/update-policies/build-deployment-config';
import type { AppUpdatePolicy, DeploymentConfig } from '@/types/update-policies';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';

const mocks = vi.hoisted(() => ({
  ensureQaDemand: vi.fn(),
  getApprovalFailures: vi.fn().mockResolvedValue([]),
  getServicePrincipalToken: vi.fn(),
  readWin32AllowAvailableUninstall: vi.fn(),
}));

vi.mock('@supabase/supabase-js', () => ({ createClient: vi.fn() }));
vi.mock('@/lib/notification-service', () => ({ notifyAutoUpdatePaused: vi.fn() }));
vi.mock('@/lib/qa/demand', () => ({ ensureQaDemand: mocks.ensureQaDemand }));
vi.mock('@/lib/db/supabase-adapter', () => ({
  supabaseDb: { jobs: { getApprovalFailures: mocks.getApprovalFailures } },
}));
vi.mock('@/lib/intune/graph-client', () => ({ getServicePrincipalToken: mocks.getServicePrincipalToken }));
vi.mock('@/lib/intune-api', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, readWin32AllowAvailableUninstall: mocks.readWin32AllowAvailableUninstall };
});

const SOURCE_APP_UUID = '11111111-1111-4111-8111-111111111111';

function makePolicy(overrides: Partial<DeploymentConfig> = {}): AppUpdatePolicy {
  return {
    id: 'policy-2164', user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Contoso.App', policy_type: 'auto_update',
    pinned_version: null,
    deployment_config: {
      displayName: 'Contoso App', publisher: 'Contoso', architecture: 'x64', installerType: 'exe',
      installCommand: 'setup.exe /S', uninstallCommand: 'uninstall.exe /S', installScope: 'machine',
      detectionRules: [], psadtConfig: { ...DEFAULT_PSADT_CONFIG }, ...overrides,
    },
    original_upload_history_id: 'hist-1', last_auto_update_at: null, last_auto_update_version: null, is_enabled: true,
    consecutive_failures: 0, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z',
  };
}

function makeUpdateInfo(): UpdateInfo {
  return {
    wingetId: 'Contoso.App', currentVersion: '1.0.0', latestVersion: '2.0.0', displayName: 'Contoso App',
    installerUrl: 'https://example.test/setup.exe', installerSha256: 'a'.repeat(64), installerType: 'exe',
    installCommand: 'setup.exe /S', uninstallCommand: 'uninstall.exe /S', installScope: 'machine',
    currentIntuneAppId: SOURCE_APP_UUID,
  };
}

function buildSupabaseMock(insertedJobs: Array<Record<string, unknown>>) {
  return {
    from: vi.fn((table: string) => {
      let checkpoint = false;
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      for (const m of ['select', 'eq', 'is', 'not', 'contains', 'order', 'limit', 'gt', 'gte', 'in']) {
        builder[m] = vi.fn(chain);
      }
      builder.or = vi.fn(() => { checkpoint = true; return builder; });
      builder.single = vi.fn(async () => {
        if (table === 'tenant_consent') return { data: { is_active: true }, error: null };
        if (table === 'user_profiles') return { data: { email: 'admin@contoso.test' }, error: null };
        return { data: { id: `${table}-1` }, error: null };
      });
      builder.maybeSingle = vi.fn(async () => {
        if (checkpoint) return { data: null, error: null };
        if (table === 'user_settings') return { data: { settings: {} }, error: null };
        return { data: null, error: null };
      });
      builder.insert = vi.fn((payload: Record<string, unknown>) => {
        if (table === 'packaging_jobs') insertedJobs.push(payload);
        return { select: () => ({ single: async () => ({ data: { id: `${table}-created-1` }, error: null }) }) };
      });
      builder.update = vi.fn(() => ({ eq: async () => ({ error: null }) }));
      return builder;
    }),
  };
}

const sentConfig = (job: Record<string, unknown>) => job.package_config as Record<string, unknown>;

describe('automatic updates keep x64Only (#2164)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ensureQaDemand.mockResolvedValue({
      state: 'passed', candidateId: 'cand-1',
      identity: { executionProfileSha256: 'exec-sha', presentationProfileSha256: 'pres-sha' },
    });
    mocks.getServicePrincipalToken.mockResolvedValue('fixture-token');
    mocks.readWin32AllowAvailableUninstall.mockResolvedValue({ status: 'not_found' });
  });

  const runHosted = async (policy: AppUpdatePolicy) => {
    const insertedJobs: Array<Record<string, unknown>> = [];
    vi.mocked(createClient).mockReturnValue(buildSupabaseMock(insertedJobs) as never);
    const result = await new AutoUpdateTrigger('https://sb.test', 'key').triggerAutoUpdate(policy, makeUpdateInfo(), { skipRateLimits: true });
    expect(result.success).toBe(true);
    return sentConfig(insertedJobs[0]);
  };

  it('writes x64Only true into the hosted auto-update job when the policy has it', async () => {
    expect((await runHosted(makePolicy({ x64Only: true }))).x64Only).toBe(true);
  });

  it.each([undefined, false])('writes no x64Only key when the policy has %s', async (value) => {
    expect(await runHosted(makePolicy({ x64Only: value }))).not.toHaveProperty('x64Only');
  });

  it('keeps x64Only in the hosted and self-hosted job when the policy architecture is unset', async () => {
    const { architecture: _unset, ...config } = makePolicy({ x64Only: true }).deployment_config;
    const policy = { ...makePolicy(), deployment_config: config as DeploymentConfig };
    expect((await runHosted(policy)).x64Only).toBe(true);

    const created: Array<Record<string, unknown>> = [];
    const db = {
      jobs: { getApprovalFailures: async () => [], create: async (job: Record<string, unknown>) => { created.push(job); return { id: 'sqlite-job' }; } },
      autoUpdateHistory: { create: async () => ({ id: 'sqlite-hist' }), update: async () => undefined },
      updatePolicies: { update: async () => undefined },
    };
    await triggerSqliteAutoUpdate(db as never, policy, { ...makeUpdateInfo(), installCommand: '/S', uninstallCommand: '/U' }, { skipRateLimits: true });
    expect(sentConfig(created[0]).x64Only).toBe(true);
  });

  it('does not write x64Only for a non x64 policy', async () => {
    expect(await runHosted(makePolicy({ architecture: 'arm64', x64Only: true }))).not.toHaveProperty('x64Only');
  });

  it('writes x64Only true into the self-hosted auto-update job', async () => {
    const created: Array<Record<string, unknown>> = [];
    const db = {
      jobs: { getApprovalFailures: async () => [], create: async (job: Record<string, unknown>) => { created.push(job); return { id: 'sqlite-job' }; } },
      autoUpdateHistory: { create: async () => ({ id: 'sqlite-hist' }), update: async () => undefined },
      updatePolicies: { update: async () => undefined },
    };
    const info = { ...makeUpdateInfo(), installCommand: '/S', uninstallCommand: '/U' };
    await triggerSqliteAutoUpdate(db as never, makePolicy({ x64Only: true }), info, { skipRateLimits: true });
    await triggerSqliteAutoUpdate(db as never, makePolicy(), info, { skipRateLimits: true });
    expect(sentConfig(created[0]).x64Only).toBe(true);
    expect(sentConfig(created[1])).not.toHaveProperty('x64Only');
  });
});

describe('deployment config built from a stored job keeps x64Only (#2164)', () => {
  const build = async (packageConfig: Record<string, unknown>, architecture = 'x64') => {
    const db = {
      uploadHistory: { getLatest: async () => ({ id: 'hist-1', packaging_job_id: 'job-1' }) },
      jobs: {
        getById: async () => ({
          display_name: 'Contoso App', publisher: 'Contoso', architecture, installer_type: 'exe', install_command: '/S',
          uninstall_command: '/U', install_scope: 'machine', detection_rules: [], package_config: packageConfig,
        }),
      },
    };
    const result = await buildDeploymentConfigFromAdapter(db as never, { userId: 'u', tenantId: 't', wingetId: 'Contoso.App', latestVersion: '2' });
    if (result.status !== 'ok') throw new Error('expected ok');
    return result.deploymentConfig;
  };

  it('carries true from the stored package config', async () => {
    expect((await build({ x64Only: true })).x64Only).toBe(true);
  });

  it.each([{}, { x64Only: false }, { x64Only: 'true' }])('leaves it out for %j', async (packageConfig) => {
    expect(await build(packageConfig)).not.toHaveProperty('x64Only');
  });

  it('leaves it out for a non x64 stored job', async () => {
    expect(await build({ x64Only: true }, 'arm64')).not.toHaveProperty('x64Only');
  });
});
