import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { AutoUpdateTrigger, type UpdateInfo } from '../trigger';
import { triggerSqliteAutoUpdate } from '../sqlite';
import { buildStoredJobWorkflowInputs, storedJobItem } from '../stored-job-workflow-inputs';
import { buildDeploymentConfigFromAdapter } from '@/lib/update-policies/build-deployment-config';
import type { AppUpdatePolicy, DeploymentConfig } from '@/types/update-policies';
import { buildCartItemRequirementRules } from '@/lib/requirement-rules';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';

const mocks = vi.hoisted(() => ({
  ensureQaDemand: vi.fn(),
  getApprovalFailures: vi.fn().mockResolvedValue([]),
  hasX64OnlyDeployment: vi.fn(),
  getServicePrincipalTokenResult: vi.fn(),
  readWin32AllowAvailableUninstall: vi.fn(),
}));

vi.mock('@supabase/supabase-js', () => ({ createClient: vi.fn() }));
vi.mock('@/lib/notification-service', () => ({ notifyAutoUpdatePaused: vi.fn() }));
vi.mock('@/lib/qa/demand', () => ({ ensureQaDemand: mocks.ensureQaDemand }));
vi.mock('@/lib/db/sqlite', () => ({ getDb: () => ({ prepare: () => ({ get: () => undefined }) }), sqliteDeployedConfig: { companionAttempts: () => [], uploadJob: () => undefined } }));
vi.mock('@/lib/db/supabase-adapter', () => ({
  supabaseDb: { jobs: {
    getApprovalFailures: mocks.getApprovalFailures,
    hasX64OnlyDeployment: mocks.hasX64OnlyDeployment,
  } },
}));
vi.mock('@/lib/intune/graph-client', () => ({ getServicePrincipalTokenResult: mocks.getServicePrincipalTokenResult }));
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

function makeUpdateInfo() {
  return {
    wingetId: 'Contoso.App', currentVersion: '1.0.0', latestVersion: '2.0.0', displayName: 'Contoso App',
    installerUrl: 'https://example.test/setup.exe', installerSha256: 'a'.repeat(64), installerType: 'exe',
    installCommand: 'setup.exe /S', uninstallCommand: 'uninstall.exe /S', installScope: 'machine',
    currentIntuneAppId: SOURCE_APP_UUID,
  } satisfies UpdateInfo;
}

function buildSupabaseMock(insertedJobs: Array<Record<string, unknown>>, updateHistory: (payload: unknown) => void) {
  return {
    from: vi.fn((table: string) => {
      let checkpoint = false;
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      for (const m of ['select', 'eq', 'is', 'not', 'contains', 'order', 'limit', 'gt', 'gte', 'in']) {
        builder[m] = vi.fn(chain);
      }
      builder.then = (resolve: (result: unknown) => void) => resolve({ data: [], count: 0, error: null });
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
      builder.update = vi.fn((payload: unknown) => {
        if (table === 'auto_update_history') updateHistory(payload);
        return { eq: async () => ({ error: null }) };
      });
      return builder;
    }),
  };
}

const sentConfig = (job: Record<string, unknown>) => job.package_config as Record<string, unknown>;

describe.each(['hosted', 'self-hosted'])('%s automatic update packaging', (backend) => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hasX64OnlyDeployment.mockReset().mockResolvedValue(false);
    mocks.ensureQaDemand.mockResolvedValue({
      state: 'passed', candidateId: 'cand-1',
      identity: { executionProfileSha256: 'exec-sha', presentationProfileSha256: 'pres-sha' },
    });
    mocks.getServicePrincipalTokenResult.mockResolvedValue({ ok: true, token: 'fixture-token' });
    mocks.readWin32AllowAvailableUninstall.mockResolvedValue({ status: 'not_found' });
  });

  const runUpdate = async (policy: AppUpdatePolicy, info: UpdateInfo = makeUpdateInfo()) => {
    const insertedJobs: Array<Record<string, unknown>> = [];
    const updateHistory = vi.fn();
    if (backend === 'hosted') {
      vi.mocked(createClient).mockReturnValue(buildSupabaseMock(insertedJobs, updateHistory) as never);
      const result = await new AutoUpdateTrigger('https://sb.test', 'key').triggerAutoUpdate(policy, info, { skipRateLimits: true });
      return { result, insertedJobs, updateHistory };
    }
    const db = {
      jobs: {
        getApprovalFailures: async () => [],
        hasX64OnlyDeployment: mocks.hasX64OnlyDeployment,
        create: async (job: Record<string, unknown>) => {
          insertedJobs.push(job);
          return { id: 'sqlite-job' };
        },
      },
      autoUpdateHistory: {
        create: async () => ({ id: 'sqlite-hist' }),
        update: async (_id: string, payload: unknown) => updateHistory(payload),
      },
      updatePolicies: { update: async () => undefined },
    };
    const result = await triggerSqliteAutoUpdate(db as never, policy, info, { skipRateLimits: true });
    return { result, insertedJobs, updateHistory };
  };

  it.each([false, true])('refreshes custom MSIX by saved id (split %s)', async split => {
    const msix = { installerType: 'msix', uninstallCommand: 'MSIX_UNINSTALL:Vendor.App', installScope: 'user' } as const;
    const assignments = [{ type: 'allUsers' as const, intent: 'updateOnly' as const }];
    const policy = makePolicy({ ...msix, assignments: split ? [{ type: 'allDevices', intent: 'required' }] : assignments,
      updateOnlyCompanion: split ? { intuneDisplayName: 'App (Update Only)', assignments,
        currentIntuneAppId: 'old', uploadHistoryId: 'upload', deployedVersion: '1.0' } : undefined });
    policy.winget_id = 'Custom.App';
    const { result, insertedJobs } = await runUpdate(policy, {
      ...makeUpdateInfo(), ...msix, installerUrl: 'https://example.test/app.msix', wingetId: policy.winget_id,
    });
    expect(result.success).toBe(true);
    expect(insertedJobs).toHaveLength(split ? 2 : 1);
    if (split) expect(sentConfig(insertedJobs[0]).requirementRules).toBeUndefined();
    const [rule] = sentConfig(insertedJobs[split ? 1 : 0]).requirementRules as { scriptContent: string }[];
    const script = Buffer.from(rule.scriptContent, 'base64').toString();
    expect(script).toContain("Get-AppxPackage -Name 'Vendor.App'");
    expect(script).toContain('2.0.0.0');
  });

  it.each(['assignments', 'assignedGroups'] as const)('regenerates the Update Only requirement from %s', async (field) => {
    const assignments = [{ type: 'group', groupId: 'target-group', groupName: 'Target group', intent: 'updateOnly' }] as const;
    const requirementRules = buildCartItemRequirementRules('Contoso App', 'exe', undefined, [...assignments], '1.0.0');
    const targets = field === 'assignments'
      ? { assignments: [...assignments] }
      : { assignedGroups: [{ groupId: 'target-group', groupName: 'Target group', assignmentType: 'updateOnly' as const }] };
    const { result, insertedJobs } = await runUpdate(makePolicy({ ...targets, requirementRules }));
    expect(result.success).toBe(true);
    const job = insertedJobs[0] as unknown as Parameters<typeof buildStoredJobWorkflowInputs>[0];
    const item = storedJobItem(job);
    expect(item.assignments).toEqual(assignments);
    const storedRules = item.requirementRules;
    const rule = storedRules?.[0];
    expect(rule?.['@odata.type']).toBe('#microsoft.graph.win32LobAppPowerShellScriptRule');
    if (rule?.['@odata.type'] !== '#microsoft.graph.win32LobAppPowerShellScriptRule') {
      throw new Error('Expected a PowerShell script requirement rule');
    }
    const script = Buffer.from(rule.scriptContent, 'base64').toString('utf8');
    expect(script).toContain("[version]'2.0.0.0'");
    expect(script).not.toContain("[version]'1.0.0.0'");
    if (backend === 'hosted') {
      const inputs = buildStoredJobWorkflowInputs(job, item, {
        callbackUrl: 'https://app.example.test/api/package/callback', qaOverride: false, sanitizeAssignments: true,
      });
      expect(inputs.requirementRules).toBe(JSON.stringify(storedRules));
    }
  });

  it('keeps x64Only from the current Intune app history when the policy lacks it', async () => {
    mocks.hasX64OnlyDeployment.mockResolvedValue(true);
    const { result, insertedJobs } = await runUpdate(makePolicy());
    expect(result.success).toBe(true);
    expect(sentConfig(insertedJobs[0]).x64Only).toBe(true);
    expect(mocks.hasX64OnlyDeployment).toHaveBeenCalledWith('tenant-1', SOURCE_APP_UUID);
    if (backend === 'hosted') {
      const job = insertedJobs[0] as Parameters<typeof storedJobItem>[0];
      expect(buildStoredJobWorkflowInputs(job, storedJobItem(job), {
        callbackUrl: 'https://example.test/callback', qaOverride: false, sanitizeAssignments: true,
      }).x64Only).toBe(true);
    }
  });

  it.each([undefined, false])('omits x64Only with no matching history and policy value %s', async (value) => {
    const { result, insertedJobs } = await runUpdate(makePolicy({ x64Only: value }));
    expect(result.success).toBe(true);
    expect(sentConfig(insertedJobs[0])).not.toHaveProperty('x64Only');
  });

  it.each(['x64', undefined] as const)('keeps the explicit policy opt-in with architecture %s', async (architecture) => {
    const { result, insertedJobs } = await runUpdate(makePolicy({ architecture, x64Only: true }));
    expect(result.success).toBe(true);
    expect(sentConfig(insertedJobs[0]).x64Only).toBe(true);
    expect(mocks.hasX64OnlyDeployment).not.toHaveBeenCalled();
  });

  it.each(['arm64', 'x86'] as const)('omits x64Only for architecture %s', async (architecture) => {
    mocks.hasX64OnlyDeployment.mockResolvedValue(true);
    const { result, insertedJobs } = await runUpdate(makePolicy({ architecture, x64Only: true }));
    expect(result.success).toBe(true);
    expect(sentConfig(insertedJobs[0])).not.toHaveProperty('x64Only');
    expect(mocks.hasX64OnlyDeployment).not.toHaveBeenCalled();
  });

  it('records a failed update and creates no job if deployment history cannot be read', async () => {
    const error = 'Deployment history unavailable';
    mocks.hasX64OnlyDeployment.mockRejectedValue(new Error(error));
    const { result, insertedJobs, updateHistory } = await runUpdate(makePolicy());
    expect(result).toMatchObject({ success: false, error });
    expect(insertedJobs).toHaveLength(0);
    expect(updateHistory).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', error_message: error }));
  });
});

describe('deployment config built from a stored job never writes x64Only (#2164)', () => {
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

  it.each([{ x64Only: true }, {}, { x64Only: false }, { x64Only: 'true' }])('leaves it out for %j', async (packageConfig) => {
    expect(await build(packageConfig)).not.toHaveProperty('x64Only');
  });

  it('leaves it out for a non x64 stored job', async () => {
    expect(await build({ x64Only: true }, 'arm64')).not.toHaveProperty('x64Only');
  });
});
