import { toolCacheLoss } from '@/lib/__tests__/runner-loss-records.json';
import { WorkflowDispatchUnconfirmedError, WorkflowDispatchRateLimitError } from '@/lib/workflow-dispatch-rate-limit';
import { QaGateNotPassedError } from '@/lib/qa/gate';
import { NextRequest } from 'next/server';
import type { AppUpdatePolicy, DeploymentConfig } from '@/types/update-policies';
import { canAutoUpdate } from '@/types/update-policies';

const {
  parseAccessTokenMock,
  createServerClientMock,
  getLatestInstallerInfoMock,
  triggerAutoUpdateMock,
  isGitHubActionsConfiguredMock,
  triggerPackagingWorkflowMock,
  getAppConfigMock,
  getFeatureFlagsMock,
} = vi.hoisted(() => ({
  parseAccessTokenMock: vi.fn(),
  createServerClientMock: vi.fn(),
  getLatestInstallerInfoMock: vi.fn(),
  triggerAutoUpdateMock: vi.fn(),
  isGitHubActionsConfiguredMock: vi.fn(),
  triggerPackagingWorkflowMock: vi.fn(),
  getAppConfigMock: vi.fn(),
  getFeatureFlagsMock: vi.fn(),
}));

vi.mock('@/lib/catalog', () => ({
  getCatalogSource: () => ({
    getAppNamePublisher: async () => ({ name: 'GrokBot', publisher: 'xAI' }),
    getVersionInstallerInfo: async () => ({
      installer_url: 'https://example.com/setup.exe',
      installers: [{ Architecture: 'x64', Scope: 'machine' }],
    }),
  }),
}));

vi.mock('@/lib/auth-utils', () => ({
  parseAccessToken: parseAccessTokenMock,
}));

vi.mock('@/lib/supabase', () => ({
  createServerClient: createServerClientMock,
  isSupabaseConfigured: () => true,
  isSupabaseServerConfigured: () => true,
}));

vi.mock('@/lib/auto-update/trigger', () => ({
  AutoUpdateTrigger: class {
    triggerAutoUpdate = triggerAutoUpdateMock;
  },
  getLatestInstallerInfo: getLatestInstallerInfoMock,
}));

vi.mock('@/lib/github-actions', () => ({
  isGitHubActionsConfigured: isGitHubActionsConfiguredMock,
  triggerPackagingWorkflow: triggerPackagingWorkflowMock,
  getGitHubActionsConfig: () => ({ owner: 'org', workflowsRepo: 'repo', workflowFile: 'package.yml', ref: 'main' }),
  getWorkflowRun: vi.fn(),
  getWorkflowRunAttemptJobs: vi.fn(async () => ({ total_count: 1, jobs: [{
    id: 1, run_id: 42, run_attempt: 1, status: 'completed', conclusion: 'failure', steps: [],
    check_run_url: 'https://api.github.com/repos/org/repo/check-runs/1',
  }] })),
  getCheckRunAnnotations: async () => toolCacheLoss.annotations,
}));

vi.mock('@/lib/config', () => ({
  getAppConfig: getAppConfigMock,
}));

vi.mock('@/lib/features', () => ({
  getFeatureFlags: getFeatureFlagsMock,
}));

// Tenant authorization has its own tests in lib/msp/tenant-resolution.test.ts.
// Here it allows the requested tenant unless a test says otherwise.
const { resolveTargetTenantIdMock } = vi.hoisted(() => ({ resolveTargetTenantIdMock: vi.fn() }));
vi.mock('@/lib/msp/tenant-resolution', () => ({
  resolveTargetTenantId: resolveTargetTenantIdMock,
}));
const allowRequestedTenant = async ({ requestedTenantId }: { requestedTenantId: string }) => ({
  tenantId: requestedTenantId,
  errorResponse: null,
});

import { NextResponse } from 'next/server';
import { reconcileRunnerLosses } from '@/lib/runner-loss-reconciliation';
import { POST } from '@/app/api/updates/trigger/route';

interface TriggerSupabaseMocks {
  supabase: {
    from: (table: string) => {
      select?: (...args: unknown[]) => {
        eq: (...args: unknown[]) => unknown;
      };
      update?: (payload: Record<string, unknown>) => {
        eq: (column: string, value: string) => Promise<{ data: null; error: null }>;
      };
    };
  };
  policyUpdatePayloads: Array<Record<string, unknown>>;
}

function createTriggerSupabaseMocks(
  policy: AppUpdatePolicy | null,
  options?: {
    removed?: boolean;
    latestUploadIntuneAppId?: string;
    settingsError?: Record<string, string>;
    userSettings?: Record<string, unknown>;
    storedJob?: Record<string, unknown>;
    readError?: boolean;
  }
): TriggerSupabaseMocks {
  const policyUpdatePayloads: Array<Record<string, unknown>> = [];

  const createSingleResultChain = <T,>(data: T) => {
    const chain: {
      eq: ReturnType<typeof vi.fn>;
      maybeSingle: ReturnType<typeof vi.fn>;
      order: ReturnType<typeof vi.fn>;
    } = {
      eq: vi.fn(),
      maybeSingle: vi.fn(),
      order: vi.fn(),
    };
    chain.eq.mockImplementation((key: string, value: unknown) => {
      if (key === 'tenant_id' && data && typeof data === 'object' && 'tenant_id' in data) Object.assign(data, { tenant_id: value });
      return chain;
    });
    chain.order.mockResolvedValue({ data: [data], error: null });
    chain.maybeSingle.mockResolvedValue({ data, error: null });
    return chain;
  };

  const supabase = {
    from: (table: string) => {
      if (table === 'update_check_results') {
        return {
          select: vi.fn(() =>
            createSingleResultChain({
              id: 'update-1', intune_app_id: 'target',
              current_version: '1.0.0', latest_version: '2.0.0',
            })
          ),
        };
      }

      if (table === 'app_update_policies') {
        return {
          select: vi.fn(() => createSingleResultChain(policy && { ...policy })),
          update: vi.fn((payload: Record<string, unknown>) => {
            policyUpdatePayloads.push(payload);
            const query = {
              eq: () => query, is: () => query, select: () => query,
              maybeSingle: async () => ({ data: { ...policy, ...payload }, error: null }),
              then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(resolve),
            };
            return query;
          }),
        };
      }

      if (table === 'upload_history') {
        const uploadChain: Record<string, ReturnType<typeof vi.fn>> = {
          select: vi.fn(),
          eq: vi.fn(),
          filter: vi.fn(),
          is: vi.fn(),
          not: vi.fn(),
          order: vi.fn(),
          limit: vi.fn(),
          maybeSingle: vi.fn().mockResolvedValue({
            data: options?.removed ? { removed_at: 'today' } : options?.latestUploadIntuneAppId
              ? { intune_app_id: options.latestUploadIntuneAppId, version: '1.0.0' }
              : null,
            error: null,
          }),
        };
        for (const key of Object.keys(uploadChain)) {
          if (key !== 'maybeSingle') {
            uploadChain[key].mockReturnValue(uploadChain);
          }
        }
        return { select: uploadChain.select };
      }

      if (table === 'packaging_jobs' && policy) {
        return { select: () => {
          const filters: Array<(row: Record<string, unknown>) => boolean> = [];
          const query = {
            eq: (key: string, value: unknown) => { filters.push(row => row[key] === value); return query; },
            is: (key: string, value: unknown) => { filters.push(row => (row[key] ?? null) === value); return query; },
            in: (key: string, values: unknown[]) => { filters.push(row => values.includes(row[key])); return query; },
            maybeSingle: async () => {
              const info = (await getLatestInstallerInfoMock.mock.results.at(-1)?.value)?.info ?? {};
              const config = policy.deployment_config ?? {};
              const result = await triggerAutoUpdateMock.mock.results.at(-1)?.value;
              const id = [result?.packagingJobId, result?.companionPackagingJobId]
                .find(id => id && filters.every(filter => filter({
                  id, user_id: policy.user_id, tenant_id: triggerAutoUpdateMock.mock.calls.at(-1)?.[0]?.tenant_id ?? policy.tenant_id,
                  auto_update_policy_id: policy.id, is_auto_update: true, status: 'queued', ...options?.storedJob,
                }))) ?? result?.packagingJobId;
              const row = { id, user_id: policy.user_id, tenant_id: triggerAutoUpdateMock.mock.calls.at(-1)?.[0]?.tenant_id ?? policy.tenant_id,
                auto_update_policy_id: policy.id, is_auto_update: true, status: 'queued',
                winget_id: policy.winget_id, version: info.latestVersion,
                display_name: config.displayName || info.displayName, publisher: config.publisher,
                architecture: config.architecture, installer_type: info.installerType || config.installerType,
                installer_url: info.installerUrl, installer_sha256: info.installerSha256,
                install_command: info.installCommand || config.installCommand, uninstall_command: config.uninstallCommand,
                install_scope: info.installScope || config.installScope, detection_rules: config.detectionRules,
                package_config: { ...config, sourceType: info.sourceType || config.sourceType,
                  installerSuccessCodes: info.installerSuccessCodes, nestedInstallerType: info.nestedInstallerType,
                  nestedInstallerPath: info.nestedInstallerPath, forceCreate: config.forceCreateNewApp !== false,
                  sourceIntuneAppId: options?.latestUploadIntuneAppId,
                  autoSupersede: Boolean(options?.userSettings?.supersedePreviousApp && options?.latestUploadIntuneAppId),
                  supersedenceType: options?.userSettings?.supersedePreviousApp && options?.latestUploadIntuneAppId ? 'update' : undefined,
                  assignmentMigration: { carryOverAssignments: options?.userSettings?.carryOverAssignments ?? false },
                  // The production snapshot keeps the refreshed command on the row.
                  installCommand: undefined,
                }, ...options?.storedJob };
              return { data: !options?.readError && filters.every(f => f(row)) ? row : null,
                error: options?.readError ? { message: 'synthetic private read error' } : null };
            },
          };
          return query;
        } };
      }

      if (table === 'user_settings') {
        const settingsChain: Record<string, ReturnType<typeof vi.fn>> = {
          select: vi.fn(),
          eq: vi.fn(),
          maybeSingle: vi.fn().mockResolvedValue({
            data: options?.userSettings ? { settings: options.userSettings } : null,
            error: options?.settingsError ?? null,
          }),
        };
        for (const key of Object.keys(settingsChain)) {
          if (key !== 'maybeSingle') {
            settingsChain[key].mockReturnValue(settingsChain);
          }
        }
        return { select: settingsChain.select };
      }

      throw new Error(`Unexpected table used in test: ${table}`);
    },
  };

  return {
    supabase,
    policyUpdatePayloads,
  };
}

describe('POST /api/updates/trigger', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';

    parseAccessTokenMock.mockResolvedValue({
      userId: 'user-1',
      userEmail: 'user@example.com',
      tenantId: 'home-tenant',
      userName: 'User',
    });
    resolveTargetTenantIdMock.mockImplementation(allowRequestedTenant);
  });

  it('refuses the whole request when one of the named tenants is not the caller\'s to deploy to', async () => {
    const from = vi.fn(() => {
      throw new Error('no table may be touched before authorization');
    });
    createServerClientMock.mockReturnValue({ from });
    resolveTargetTenantIdMock.mockImplementation(async ({ requestedTenantId }: { requestedTenantId: string }) =>
      requestedTenantId === 'someone-elses-tenant'
        ? { tenantId: 'home-tenant', errorResponse: NextResponse.json({ error: 'Not authorized to access other tenants' }, { status: 403 }) }
        : { tenantId: requestedTenantId, errorResponse: null }
    );

    const response = await POST(
      new NextRequest('http://localhost:3000/api/updates/trigger', {
        method: 'POST',
        headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          updates: [
            { winget_id: 'Vendor.One', tenant_id: 'tenant-1' },
            { winget_id: 'Vendor.Two', tenant_id: 'someone-elses-tenant' },
          ],
        }),
      })
    );

    expect(response.status).toBe(403);
    expect(from).not.toHaveBeenCalled();
    expect(triggerAutoUpdateMock).not.toHaveBeenCalled();
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    expect(resolveTargetTenantIdMock).toHaveBeenCalledWith(
      expect.objectContaining({ requestedTenantId: 'tenant-1', requiredPermission: 'deploy_apps', tokenTenantId: 'home-tenant' })
    );
  });

  it('19 rejects manual updates from a stale result after removal', async () => {
    createServerClientMock.mockReturnValue(createTriggerSupabaseMocks(null, { removed: true }).supabase);
    const response = await POST(new NextRequest('http://localhost/api/updates/trigger', {
      method: 'POST', headers: { Authorization: 'Bearer fixture' },
      body: JSON.stringify({ winget_id: 'Vendor.App', tenant_id: 'tenant-1' }),
    }));
    expect((await response.json()).results[0].error).toContain('Update not found');
    expect(triggerAutoUpdateMock).not.toHaveBeenCalled();
  });

  it('continues with defaults and logs only the user_settings error code', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      createServerClientMock.mockReturnValue(createTriggerSupabaseMocks(null, {
        settingsError: { code: '42501', message: 'private@example.test', details: 'private tenant', hint: 'private hint' },
      }).supabase);
      const response = await POST(new NextRequest('http://localhost:3000/api/updates/trigger', {
        method: 'POST',
        headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ winget_id: 'xAI.GrokBot', tenant_id: 'tenant-1' }),
      }));
      expect((await response.json()).results[0].error).toContain('No installer');
      expect(warn.mock.calls).toEqual([['Failed to read user_settings: 42501']]);
    } finally {
      warn.mockRestore();
    }
  });

  it('reports the searched scope when a manual update needs a catalog default', async () => {
    createServerClientMock.mockReturnValue(createTriggerSupabaseMocks(null).supabase);
    const response = await POST(new NextRequest('http://localhost:3000/api/updates/trigger', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ winget_id: 'xAI.GrokBot', tenant_id: 'tenant-1' }),
    }));
    expect((await response.json()).results[0].error).toBe(
      'No installer for xAI.GrokBot 2.0.0 matches architecture x64 and user install scope.'
    );
  });

  it('only fills missing deployment settings when installer lookup fails', async () => {
    const policy: AppUpdatePolicy = {
      id: 'policy-1',
      user_id: 'user-1',
      tenant_id: 'tenant-1',
      winget_id: 'Microsoft.Edge',
      policy_type: 'notify',
      pinned_version: null,
      deployment_config: null,
      original_upload_history_id: null,
      last_auto_update_at: null,
      last_auto_update_version: null,
      is_enabled: false,
      consecutive_failures: 0,
      created_at: '2026-02-01T00:00:00Z',
      updated_at: '2026-02-01T00:00:00Z',
    };

    const { supabase, policyUpdatePayloads } = createTriggerSupabaseMocks(policy);
    createServerClientMock.mockReturnValue(supabase);
    const failureMessage = 'The catalog has not synced the installer manifest for Microsoft.Edge 2.0.0 yet. Try again after the next catalog sync.';
    getLatestInstallerInfoMock.mockResolvedValue({
      ok: false,
      failure: {
        reason: 'version_record_missing',
        message: failureMessage,
      },
    });

    const request = new NextRequest('http://localhost:3000/api/updates/trigger', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        winget_id: 'Microsoft.Edge',
        tenant_id: 'tenant-1',
      }),
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(false);
    expect(body.failed).toBe(1);
    expect(body.results[0].error).toBe(failureMessage);
    expect(policyUpdatePayloads).toEqual([{
      deployment_config: expect.objectContaining({ architecture: 'x64' }),
      original_upload_history_id: null,
      updated_at: expect.any(String),
    }]);
  });

  it('only fills missing deployment settings when trigger throws', async () => {
    const policy: AppUpdatePolicy = {
      id: 'policy-1',
      user_id: 'user-1',
      tenant_id: 'tenant-1',
      winget_id: 'Microsoft.Edge',
      policy_type: 'notify',
      pinned_version: null,
      deployment_config: null,
      original_upload_history_id: null,
      last_auto_update_at: null,
      last_auto_update_version: null,
      is_enabled: false,
      consecutive_failures: 0,
      created_at: '2026-02-01T00:00:00Z',
      updated_at: '2026-02-01T00:00:00Z',
    };

    const { supabase, policyUpdatePayloads } = createTriggerSupabaseMocks(policy);
    createServerClientMock.mockReturnValue(supabase);
    getLatestInstallerInfoMock.mockResolvedValue({
      ok: true,
      info: { currentVersion: '' },
    });
    triggerAutoUpdateMock.mockRejectedValue(new Error('trigger crashed'));

    const request = new NextRequest('http://localhost:3000/api/updates/trigger', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        winget_id: 'Microsoft.Edge',
        tenant_id: 'tenant-1',
      }),
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(false);
    expect(body.failed).toBe(1);
    expect(body.results[0].error).toContain('trigger crashed');
    expect(policyUpdatePayloads).toEqual([{
      deployment_config: expect.objectContaining({ architecture: 'x64' }),
      original_upload_history_id: null,
      updated_at: expect.any(String),
    }]);
  });

  it('reports an update already in progress without counting a failure or dispatching', async () => {
    const policy = { id: 'policy-1', user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Microsoft.Edge',
      policy_type: 'auto_update', is_enabled: true, deployment_config: { architecture: 'x64' } } as AppUpdatePolicy;
    createServerClientMock.mockReturnValue(createTriggerSupabaseMocks(policy).supabase);
    getLatestInstallerInfoMock.mockResolvedValue({ ok: true, info: { wingetId: 'Microsoft.Edge', latestVersion: '2.0.0' } });
    const skipReason = 'An update to version 2.0.0 is already in progress.';
    triggerAutoUpdateMock.mockResolvedValue({ success: false, skipped: true, code: 'UPDATE_IN_PROGRESS', skipReason, logError: 'internal only' });
    const response = await POST(new NextRequest('http://localhost:3000/api/updates/trigger', {
      method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ winget_id: 'Microsoft.Edge', tenant_id: 'tenant-1' }),
    }));
    const body = await response.json();
    expect(body).toMatchObject({ triggered: 0, failed: 0, results: [{ skipped: true, error: skipReason }] });
    expect(JSON.stringify(body)).not.toMatch(/logError|internal only/);
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it('preserves stored manual policy settings and never dispatches when fixed rules hold the update', async () => {
    const policy = {id:'policy-1',user_id:'user-1',tenant_id:'tenant-1',winget_id:'Microsoft.Edge',policy_type:'notify',is_enabled:false,consecutive_failures:0,deployment_config:{architecture:'x64',psadtConfig:{customDetection:true}},original_upload_history_id:null} as AppUpdatePolicy;
    const {supabase,policyUpdatePayloads}=createTriggerSupabaseMocks(policy);
    createServerClientMock.mockReturnValue(supabase);
    getLatestInstallerInfoMock.mockResolvedValue({ok:true,info:{wingetId:'Microsoft.Edge',currentVersion:'',latestVersion:'2.0.0'}});
    triggerAutoUpdateMock.mockResolvedValue({success:false,skipped:true,skipReason:'Custom detection rules are fixed. Deploy 2.0.0 from the catalog with updated rules.'});
    const response=await POST(new NextRequest('http://localhost:3000/api/updates/trigger',{method:'POST',headers:{Authorization:'Bearer test-token','Content-Type':'application/json'},body:JSON.stringify({winget_id:'Microsoft.Edge',tenant_id:'tenant-1'})}));
    expect((await response.json()).results[0]).toMatchObject({success:false,skipped:true});
    expect(policyUpdatePayloads).toEqual([]);
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('runs a paused automatic policy once without enabling stored state, trigger failure: %s', async fails => {
    const policy = { id: 'policy-1', user_id: 'user-1', tenant_id: 'tenant-1',
      winget_id: 'Microsoft.Edge', policy_type: 'auto_update', is_enabled: false,
      consecutive_failures: 3, deployment_config: { architecture: 'x64' },
      original_upload_history_id: null } as AppUpdatePolicy;
    const { supabase, policyUpdatePayloads } = createTriggerSupabaseMocks(policy);
    createServerClientMock.mockReturnValue(supabase);
    getLatestInstallerInfoMock.mockResolvedValue({ ok: true, info: {
      wingetId: 'Microsoft.Edge', currentVersion: '', latestVersion: '2.0.0' } });
    triggerAutoUpdateMock.mockImplementation(async (attempt: AppUpdatePolicy) => {
      expect(canAutoUpdate(attempt)).toBe(true);
      expect(attempt.consecutive_failures).toBe(0);
      if (fails) throw new Error('synthetic trigger failure');
      return { success: true, packagingJobId: 'manual-job' };
    });
    getFeatureFlagsMock.mockReturnValue({ localPackager: true });
    const response = await POST(new NextRequest('http://localhost:3000/api/updates/trigger', {
      method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ winget_id: 'Microsoft.Edge', tenant_id: 'tenant-1' }),
    }));
    expect(response.status).toBe(200);
    expect((await response.json()).triggered).toBe(fails ? 0 : 1);
    expect(triggerAutoUpdateMock).toHaveBeenCalledOnce();
    expect(policyUpdatePayloads).toEqual([]);
    expect(policy).toMatchObject({ policy_type: 'auto_update', is_enabled: false, consecutive_failures: 3 });
  });

  it('returns an explicit skipped result when auto-update is blocked by current QA', async () => {
    const policy: AppUpdatePolicy = {
      id: 'policy-1',
      user_id: 'user-1',
      tenant_id: 'tenant-1',
      winget_id: 'Microsoft.Edge',
      policy_type: 'auto_update',
      pinned_version: null,
      deployment_config: { architecture: 'x64' } as DeploymentConfig,
      original_upload_history_id: null,
      last_auto_update_at: null,
      last_auto_update_version: null,
      is_enabled: true,
      consecutive_failures: 0,
      created_at: '2026-02-01T00:00:00Z',
      updated_at: '2026-02-01T00:00:00Z',
    };

    const { supabase } = createTriggerSupabaseMocks(policy);
    createServerClientMock.mockReturnValue(supabase);
    getLatestInstallerInfoMock.mockResolvedValue({
      ok: true,
      info: {
        wingetId: 'Microsoft.Edge',
        currentVersion: '',
        latestVersion: '2.0.0',
      },
    });
    triggerAutoUpdateMock.mockResolvedValue({
      success: false,
      skipped: true,
      code: 'QA_FAILED_CURRENT_VERSION',
      skipReason: 'QA failed; correct the uninstall command and rerun QA.',
    });

    const response = await POST(new NextRequest('http://localhost:3000/api/updates/trigger', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ winget_id: 'Microsoft.Edge', tenant_id: 'tenant-1' }),
    }));
    const body = await response.json();

    expect(body).toMatchObject({
      success: false,
      failed: 1,
      results: [{
        success: false,
        skipped: true,
        code: 'QA_FAILED_CURRENT_VERSION',
      }],
    });
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
  });

  it.each(['standard only', 'paired', 'standard cancelled', 'cancellation query failure', 'standard deferred'])(
    'sequences manual dispatch for %s', async mode => {
    const cancellationError = mode === 'cancellation query failure' ? { code: '42501', message: 'private@example.test tenant-secret', details: 'tenant-secret private@example.test', hint: 'private hint' } : null;
    const withCompanion = mode !== 'standard only';
    const jobWrites: Array<{ id?: string; status: unknown }> = [];
    const relationships = [
      {
        relationshipType: 'dependency' as const,
        targetId: 'dep-app-1',
        targetDisplayName: 'Dependency App',
        dependencyType: 'autoInstall' as const,
      },
    ];

    const deploymentConfig: DeploymentConfig = {
      displayName: 'Microsoft Edge',
      publisher: 'Microsoft',
      architecture: 'x64',
      installerType: 'exe',
      installCommand: 'setup.exe /silent',
      uninstallCommand: '',
      installScope: 'system',
      detectionRules: [],
      assignments: [],
      relationships,
    };

    const policy: AppUpdatePolicy = {
      id: 'policy-1',
      user_id: 'user-1',
      tenant_id: 'tenant-1',
      winget_id: 'Microsoft.Edge',
      policy_type: 'auto_update',
      pinned_version: null,
      deployment_config: deploymentConfig,
      original_upload_history_id: null,
      last_auto_update_at: null,
      last_auto_update_version: null,
      is_enabled: true,
      consecutive_failures: 0,
      created_at: '2026-02-01T00:00:00Z',
      updated_at: '2026-02-01T00:00:00Z',
    };

    const { supabase } = createTriggerSupabaseMocks(policy, {
      latestUploadIntuneAppId: 'prev-app-1',
      userSettings: { carryOverAssignments: true, supersedePreviousApp: true },
    });
    const from = supabase.from;
    supabase.from = ((table: string) => {
      if (table !== 'packaging_jobs') return from(table);
      return { ...from(table), update: (patch: Record<string, unknown>) => {
        let id: string | undefined;
        const query = {
          eq: (key: string, value: string) => { if (key === 'id') id = value; return query; },
          in: () => query,
          is: () => query,
          select: () => query,
          maybeSingle: async () => {
            jobWrites.push({ id, status: patch.status });
            if (id === 'companion-job' && cancellationError) return { data: null, error: cancellationError };
            return { data: { id }, error: null };
          },
        };
        return query;
      } };
    }) as typeof supabase.from;
    createServerClientMock.mockReturnValue(supabase);
    getLatestInstallerInfoMock.mockResolvedValue({
      ok: true,
      info: {
        wingetId: 'Microsoft.Edge',
        currentVersion: '',
        latestVersion: '2.0.0',
        displayName: 'Microsoft Edge',
        installerUrl: 'https://example.com/edge.exe',
        installerSha256: 'abc123',
        installerType: 'exe',
        installerSuccessCodes: [0, 3010],
      },
    });
    triggerAutoUpdateMock.mockResolvedValue({
      success: true,
      packagingJobId: 'pkg-job-1',
      ...(withCompanion ? { companionPackagingJobId: 'companion-job' } : {}),
    });
    getFeatureFlagsMock.mockReturnValue({ pipeline: true, localPackager: false });
    isGitHubActionsConfiguredMock.mockReturnValue(true);
    getAppConfigMock.mockReturnValue({ app: { url: 'http://localhost:3000' } });
    triggerPackagingWorkflowMock.mockImplementation(async ({ jobId }, _ref, options) => {
      await options.beforeDispatch('b'.repeat(64));
      if (jobId === 'pkg-job-1' && (mode === 'standard cancelled' || cancellationError)) {
        throw new QaGateNotPassedError({ wingetId: 'Microsoft.Edge', version: '2.0.0', architecture: 'x64',
          installerSha256: 'a'.repeat(64), packageProfileSha256: 'b'.repeat(64), reason: 'missing' });
      }
      if (jobId === 'pkg-job-1' && mode === 'standard deferred') {
        throw new WorkflowDispatchUnconfirmedError(503, Date.now(), 'a'.repeat(64));
      }
      await options.beforeRunCapture();
      return { success: true };
    });

    const request = new NextRequest('http://localhost:3000/api/updates/trigger', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        winget_id: 'Microsoft.Edge',
        tenant_id: 'tenant-1',
      }),
    });

    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let response;
    try {
      response = await POST(request);
      if (cancellationError) {
        const logs = JSON.stringify([errors.mock.calls, warnings.mock.calls]);
        expect(logs).not.toMatch(/private@example\.test|tenant-secret|private hint/);
        expect(logs).toContain('42501');
      }
    } finally {
      errors.mockRestore();
      warnings.mockRestore();
    }
    const body = await response.json();

    expect(response.status).toBe(200);
    if (mode === 'standard cancelled' || cancellationError) {
      expect(body.success).toBe(false);
      expect(body.triggered).toBe(0);
      expect(triggerPackagingWorkflowMock.mock.calls.map(([input]) => input.jobId)).toEqual(['pkg-job-1']);
      expect(jobWrites).toContainEqual({ id: 'companion-job', status: 'cancelled' });
      return;
    }
    expect(body.success).toBe(true);
    expect(body.triggered).toBe(1);
    if (withCompanion) expect(jobWrites).toContainEqual({ id: 'companion-job', status: 'packaging' });
    expect(triggerPackagingWorkflowMock.mock.calls.map(([input]) => input.jobId))
      .toEqual(withCompanion ? ['pkg-job-1', 'companion-job'] : ['pkg-job-1']);
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'pkg-job-1',
        installerSuccessCodes: [0, 3010],
        relationships: JSON.stringify(relationships),
        sourceIntuneAppId: 'prev-app-1',
        carryOverAssignments: true,
        removeAssignmentsFromPreviousApp: false,
        autoSupersede: true,
        supersedenceType: 'update',
      }),
      undefined,
      expect.any(Object)
    );
  });

  it('does not request auto-supersedence when the user setting is off', async () => {
    const policy: AppUpdatePolicy = {
      id: 'policy-1',
      user_id: 'user-1',
      tenant_id: 'tenant-1',
      winget_id: 'Microsoft.Edge',
      policy_type: 'auto_update',
      pinned_version: null,
      deployment_config: {
        displayName: 'Microsoft Edge',
        publisher: 'Microsoft',
        architecture: 'x64',
        installerType: 'exe',
        installCommand: 'setup.exe /silent',
        uninstallCommand: '',
        installScope: 'system',
        detectionRules: [],
        assignments: [],
      } as DeploymentConfig,
      original_upload_history_id: null,
      last_auto_update_at: null,
      last_auto_update_version: null,
      is_enabled: true,
      consecutive_failures: 0,
      created_at: '2026-02-01T00:00:00Z',
      updated_at: '2026-02-01T00:00:00Z',
    };

    const { supabase } = createTriggerSupabaseMocks(policy, {
      latestUploadIntuneAppId: 'prev-app-1',
    });
    createServerClientMock.mockReturnValue(supabase);
    getLatestInstallerInfoMock.mockResolvedValue({
      ok: true,
      info: {
        wingetId: 'Microsoft.Edge',
        currentVersion: '',
        latestVersion: '2.0.0',
        displayName: 'Microsoft Edge',
        installerUrl: 'https://example.com/edge.exe',
        installerSha256: 'abc123',
        installerType: 'exe',
      },
    });
    triggerAutoUpdateMock.mockResolvedValue({
      success: true,
      packagingJobId: 'pkg-job-2',
    });
    getFeatureFlagsMock.mockReturnValue({ pipeline: true, localPackager: false });
    isGitHubActionsConfiguredMock.mockReturnValue(true);
    getAppConfigMock.mockReturnValue({ app: { url: 'http://localhost:3000' } });
    triggerPackagingWorkflowMock.mockResolvedValue({ success: true });

    const request = new NextRequest('http://localhost:3000/api/updates/trigger', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        winget_id: 'Microsoft.Edge',
        tenant_id: 'tenant-1',
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
    const workflowInputs = triggerPackagingWorkflowMock.mock.calls[0][0];
    expect(workflowInputs.autoSupersede).toBe(false);
    expect(workflowInputs.supersedenceType).toBeUndefined();
    expect(workflowInputs.relationships).toBeUndefined();
  });
  it.each(['503', 'network', 'miss', 'write error', 'stored custom', 'custom', 'missing pin', 'invalid pin', 'rate limit', 'rate limit no pin', 'rate limit invalid pin', 'rate limit custom', 'rate limit miss', 'rate limit write error', 'batch', 'awaiting QA'])('handles a manual update dispatch with %s safely', async kind => {
    const policy: AppUpdatePolicy = {
      id: 'policy-1',
      user_id: 'user-1',
      tenant_id: 'tenant-1',
      winget_id: 'Microsoft.Edge',
      policy_type: 'auto_update',
      pinned_version: null,
      deployment_config: {
        displayName: 'Microsoft Edge',
        publisher: 'Microsoft',
        architecture: 'x64',
        installerType: 'exe',
        installCommand: 'setup.exe /silent',
        uninstallCommand: '',
        installScope: 'system',
        detectionRules: [],
        assignments: [],
      } as DeploymentConfig,
      original_upload_history_id: null,
      last_auto_update_at: null,
      last_auto_update_version: null,
      is_enabled: true,
      consecutive_failures: 0,
      created_at: '2026-02-01T00:00:00Z',
      updated_at: '2026-02-01T00:00:00Z',
    };

    const { supabase } = createTriggerSupabaseMocks(policy, {
      latestUploadIntuneAppId: 'prev-app-1',
    });
    if (['stored custom', 'rate limit custom'].includes(kind)) policy.deployment_config = { ...policy.deployment_config, sourceType: 'custom' } as DeploymentConfig;
    const writes: Array<{ table: string; patch: Record<string, unknown>; guards: Record<string, unknown> }> = [];
    const from = supabase.from;
    supabase.from = ((table: string) => {
      if (!['packaging_jobs', 'auto_update_history'].includes(table)) return from(table);
      return { ...(table === 'packaging_jobs' ? from(table) : {}), update: (patch: Record<string, unknown>) => {
        const guards: Record<string, unknown> = {};
        writes.push({ table, patch, guards });
        const result = { data: ['miss', 'rate limit miss'].includes(kind) ? null : { id: 'pkg-job-2' }, error: ['write error', 'rate limit write error'].includes(kind) ? { message: 'synthetic write failure' } : null };
        const query = {
          eq: (key: string, value: unknown) => { guards[key] = value; return query; },
          is: (key: string, value: unknown) => { guards[key] = value; return query; },
          in: (key: string, value: unknown) => { guards[key] = value; return query; },
          select: () => query, maybeSingle: vi.fn(async () => {
            const status = kind === 'awaiting QA' ? 'awaiting_qa' : 'queued';
            const accepted = Array.isArray(guards.status) ? guards.status.includes(status) : guards.status === status;
            return accepted ? result : { data: null, error: null };
          }),
          then: (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve),
        };
        return query;
      } };
    }) as typeof supabase.from;
    createServerClientMock.mockReturnValue(supabase);
    getLatestInstallerInfoMock.mockResolvedValue({
      ok: true,
      info: {
        sourceType: kind === 'custom' ? 'custom' : undefined,
        wingetId: 'Microsoft.Edge',
        currentVersion: '',
        latestVersion: '2.0.0',
        displayName: 'Microsoft Edge',
        installerUrl: 'https://example.com/edge.exe',
        installerSha256: 'abc123',
        installerType: 'exe',
      },
    });
    triggerAutoUpdateMock.mockResolvedValue({
      success: true,
      packagingJobId: 'pkg-job-2', historyId: 'history-2',
    });
    getFeatureFlagsMock.mockReturnValue({ pipeline: true, localPackager: false });
    isGitHubActionsConfiguredMock.mockReturnValue(true);
    getAppConfigMock.mockReturnValue({ app: { url: 'http://localhost:3000' } });
    const error = kind.startsWith('rate limit')
      ? Object.assign(new WorkflowDispatchRateLimitError(429, new Date(Date.now() + 60_000).toISOString()), { dispatchIdentity: kind === 'rate limit no pin' ? undefined : kind === 'rate limit invalid pin' ? 'bad' : 'a'.repeat(64) })
      : new WorkflowDispatchUnconfirmedError(kind === 'network' ? null : 503, Date.now(), kind === 'missing pin' ? undefined : kind === 'invalid pin' ? 'bad' : 'a'.repeat(64));
    triggerPackagingWorkflowMock.mockRejectedValue(error);
    if (kind === 'batch') {
      triggerAutoUpdateMock.mockResolvedValueOnce({ success: true, packagingJobId: 'pkg-job-2', historyId: 'history-2' })
        .mockResolvedValueOnce({ success: true, packagingJobId: 'pkg-job-3', historyId: 'history-3' });
      triggerPackagingWorkflowMock.mockRejectedValueOnce(error).mockImplementationOnce(async (_, __, options) => {
        await options.beforeDispatch('b'.repeat(64));
        return { success: true };
      });
    }

    const request = new NextRequest('http://localhost:3000/api/updates/trigger', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...(kind === 'batch' ? { updates: [{ winget_id: 'Microsoft.Edge', tenant_id: 'tenant-1' }, { winget_id: 'Microsoft.Edge', tenant_id: 'tenant-2' }] } : { winget_id: 'Microsoft.Edge', tenant_id: 'tenant-1' }),
      }),
    });

    const requestedAt = Date.now();
    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(kind === 'batch' ? 2 : 1);
    expect(triggerPackagingWorkflowMock.mock.calls[0][2]).toMatchObject({ requireQaPass: true, newJobAdmission: !['stored custom', 'custom', 'rate limit custom'].includes(kind) });
    const body = await response.json();
    const terminal = ['stored custom', 'custom', 'missing pin', 'invalid pin', 'rate limit no pin', 'rate limit invalid pin', 'rate limit custom'].includes(kind);
    expect(writes[0]).toMatchObject({ table: 'packaging_jobs', guards: {
      id: 'pkg-job-2', github_run_id: null, callback_run_id: null,
      cancelled_at: null, archived_at: null, error_details: null,
    } });
    if (terminal) {
      expect(writes[0].patch).toMatchObject({ status: 'failed', error_code: error.code });
      expect(writes[0].patch.error_details).toBeUndefined();
      expect(writes).toHaveLength(1);
      expect(body.failed).toBe(1);
    } else {
      expect(writes).toHaveLength(kind === 'batch' ? 2 : 1);
      if (kind === 'batch') {
        expect(triggerPackagingWorkflowMock.mock.calls[1][2].skipRunCapture).toBe(true);
        expect(writes[1]).toMatchObject({ guards: { id: 'pkg-job-3', status: 'queued' },
          patch: { status: 'packaging', packaging_started_at: expect.any(String) } });
        expect(writes[1].patch.github_run_id ?? null).toBeNull();
      }
      expect(writes[0].patch).toMatchObject({ status: 'awaiting_qa', completed_at: null, error_code: error.code,
        error_details: { workflow_dispatch_unconfirmed_identity: 'a'.repeat(64), workflow_dispatch_rate_limit_attempts: 1 } });
      expect(Date.parse(writes[0].patch.qa_resume_due_at as string)).toBeGreaterThanOrEqual(requestedAt + 60_000);
      const success = ['503', 'network', 'batch', 'awaiting QA', 'rate limit'].includes(kind);
      expect(body.failed).toBe(success ? 0 : 1);
      expect(body.triggered).toBe(kind === 'batch' ? 2 : success ? 1 : 0);
      if (success) expect(body.results[0]).toMatchObject({ success: true, packaging_job_id: 'pkg-job-2', code: error.code });
      else expect(body.results[0].error).toMatch(['miss', 'rate limit miss'].includes(kind) ? /status changed/ : /Could not schedule/);
    }
  });

  it.each(['user_id', 'tenant_id', 'auto_update_policy_id', 'is_auto_update', 'status',
    'github_run_id', 'callback_run_id', 'cancelled_at', 'archived_at', 'read error', 'read error lost', 'read error write error'])
  ('does not dispatch a stored job with a changed ownership guard: %s', async field => {
    const policy = { id: 'policy-1', user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Microsoft.Edge',
      policy_type: 'auto_update', is_enabled: true, deployment_config: {} } as AppUpdatePolicy;
    const { supabase, policyUpdatePayloads } = createTriggerSupabaseMocks(policy, {
      storedJob: field.startsWith('read error') ? {} : { [field]: field === 'is_auto_update' ? false : 'changed' },
      readError: field.startsWith('read error'),
    });
    const writes: Array<{ table: string; patch: Record<string, unknown> }> = [];
    const from = supabase.from;
    const policyFilters: Record<string, unknown> = {};
    supabase.from = ((table: string) => {
      if (table === 'app_update_policies') return { ...from(table), update: (patch: Record<string, unknown>) => {
        policyUpdatePayloads.push(patch);
        const query = { eq: (key: string, value: unknown) => { policyFilters[key] = value; return query; },
          then: (resolve: (v: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve) };
        return query;
      } };
      if (!['packaging_jobs', 'auto_update_history'].includes(table)) return from(table);
      return { ...(table === 'packaging_jobs' ? from(table) : {}), update: (patch: Record<string, unknown>) => {
        writes.push({ table, patch });
        const query = { eq: () => query, is: () => query, in: () => query, select: () => query,
          maybeSingle: async () => ({ data: field === 'read error lost' ? null : { id: 'job-guard' }, error: field === 'read error write error' ? { message: 'synthetic write error' } : null }),
          then: (resolve: (v: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve) };
        return query;
      } };
    }) as typeof supabase.from;
    createServerClientMock.mockReturnValue(supabase);
    triggerAutoUpdateMock.mockResolvedValue({ success: true, packagingJobId: 'job-guard', historyId: 'history-guard' });
    getLatestInstallerInfoMock.mockResolvedValue({ ok: true, info: { latestVersion: '2.0.0' } });
    getFeatureFlagsMock.mockReturnValue({ localPackager: false });
    isGitHubActionsConfiguredMock.mockReturnValue(true);
    getAppConfigMock.mockReturnValue({ app: { url: 'https://example.test' } });
    const response = await POST(new NextRequest('https://example.test/api/updates/trigger', {
      method: 'POST', headers: { authorization: 'Bearer test-token' },
      body: JSON.stringify({ updates: [{ winget_id: 'Microsoft.Edge', tenant_id: 'tenant-1' }] }),
    }));
    const body = await response.json();
    expect(body).toMatchObject({ failed: 1, triggered: 0 });
    expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
    expect(writes.map(w => [w.table, w.patch.status])).toEqual(field.startsWith('read error') ? [['packaging_jobs', 'failed']] : []);
    expect(response.status).toBe(200);
    expect(policyUpdatePayloads).toHaveLength(0);
    expect(policyFilters).toEqual({});
    expect(JSON.stringify(body)).not.toContain('synthetic private');
  });


  it.each(['lost', 'won', 'claim error', '503', 'custom 503', 'custom queued 503 delayed', '429', '429 no pin', '429 invalid pin', 'custom 429', '429 lost', '400', 'queued', 'lookup interrupted', 'first write fails', 'both early writes fail', 'lost start response', 'gate stale',
    'callback', 'cancel', 'resume', 'write failure', 'write throws', 'local', 'custom success', 'sameApp'])('guards the manual dispatch claim: %s', async mode => {
    const policy = { id: 'policy-1', user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Microsoft.Edge',
      policy_type: 'auto_update', is_enabled: true, deployment_config: {} } as AppUpdatePolicy;
    const queued = ['queued', 'lookup interrupted', 'first write fails', 'both early writes fail', 'lost start response', 'custom queued 503 delayed', 'callback', 'cancel', 'write failure', 'write throws', 'local', 'custom success', 'sameApp'].includes(mode);
    const row: Record<string, unknown> = { id: '11111111-2222-3333-4444-555555555555', user_id: 'user-1', tenant_id: 'tenant-1',
      auto_update_policy_id: 'policy-1', is_auto_update: true, status: queued ? 'queued' : 'awaiting_qa',
      package_config: mode.startsWith('custom ') ? { sourceType: 'custom' } : mode === 'sameApp'
        ? { wingetId: policy.winget_id, updateMode: 'sameApp', targetIntuneAppId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }
        : { forceCreate: true, autoUpdateHistoryId: 'history' },
      callback_run_id: null, progress_percent: 0,
      execution_profile_sha256: 'b'.repeat(64), infrastructure_retry_count: 0,
      qa_resume_due_at: '2026-01-01T00:00:00Z', qa_candidate_id: 'candidate', installer_sha256: 'a'.repeat(64), architecture: 'x64' };
    const { supabase } = createTriggerSupabaseMocks(policy, { storedJob: { ...row } });
    const from = supabase.from;
    let attempts = 0;
    const writes: Array<{ patch: Record<string, unknown>; filters: Record<string, unknown>; won: boolean }> = [];
    supabase.from = ((table: string) => {
      if (table !== 'packaging_jobs') return from(table);
      return { ...from(table), update: (patch: Record<string, unknown>) => {
        const filters: Record<string, unknown> = {};
        const predicates: Array<() => boolean> = [];
        const query = {
          eq: (k: string, v: unknown) => { filters[k] = v; predicates.push(() => row[k] === v); return query; },
          is: (k: string, v: unknown) => { filters[k] = v; predicates.push(() => (row[k] ?? null) === v); return query; },
          in: (k: string, v: unknown[]) => { filters[k] = v; predicates.push(() => v.includes(row[k])); return query; },
          select: () => query,
          maybeSingle: async () => {
            if (mode === 'both early writes fail' && ++attempts <= 2) return { data: null, error: { message: 'temporary' } };
            if (mode === 'first write fails' && ++attempts === 1) return { data: null, error: { message: 'temporary' } };
            if (mode === 'claim error') return { data: null, error: { message: 'synthetic claim error' } };
            if (mode === 'write throws') throw new Error('tenant-private');
            if (mode === 'write failure') return { data: null, error: { message: 'tenant-private' } };
            const won = predicates.every(f => f());
            writes.push({ patch, filters, won });
            if (won) Object.assign(row, patch);
            if (mode === 'lost start response' && writes.length === 1) throw new Error('response lost');
            return { data: won ? { id: row.id } : null, error: null };
          },
        };
        return query;
      } };
    }) as typeof supabase.from;
    createServerClientMock.mockReturnValue(supabase);
    triggerAutoUpdateMock.mockResolvedValue({ success: true, packagingJobId: row.id });
    getLatestInstallerInfoMock.mockResolvedValue({ ok: true, info: { latestVersion: '2.0.0', displayName: 'Microsoft Edge',
      installerUrl: 'https://example.test/edge.exe', installerSha256: 'a'.repeat(64), installerType: 'exe',
      sourceType: mode.startsWith('custom ') ? 'custom' : 'winget' } });
    getFeatureFlagsMock.mockReturnValue({ localPackager: mode === 'local' });
    isGitHubActionsConfiguredMock.mockReturnValue(true);
    getAppConfigMock.mockReturnValue({ app: { url: 'https://example.test' } });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    let signalLookup!: () => void;
    const lookup = new Promise<void>(resolve => { signalLookup = resolve; });
    let posts = 0;
    triggerPackagingWorkflowMock.mockImplementation(async (_inputs, _ref, options) => {
      if (mode === 'gate stale') {
        row.status = 'packaging';
        throw new QaGateNotPassedError({ wingetId: 'Microsoft.Edge', version: '2.0.0', architecture: 'x64',
          installerSha256: 'a'.repeat(64), packageProfileSha256: 'b'.repeat(64), reason: 'missing' });
      }
      if (mode === 'lost') row.status = 'packaging'; // cron wins during preparation
      if (queued) { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-20T10:00:00Z')); }
      await options?.beforeDispatch?.('b'.repeat(64));
      expect(row.status).toBe(queued ? 'queued' : 'packaging');
      if (queued) vi.setSystemTime(new Date('2026-11-20T10:02:00Z'));
      posts++;
      if (mode.includes('503')) throw new WorkflowDispatchUnconfirmedError(503, Date.now(), 'b'.repeat(64));
      if (mode.includes('429')) {
        if (mode === '429 lost') row.packaging_started_at = 'new-owner';
        throw Object.assign(new WorkflowDispatchRateLimitError(429, new Date(Date.now() + 60_000).toISOString()), { dispatchIdentity: mode === '429 no pin' ? undefined : mode === '429 invalid pin' ? 'bad' : 'b'.repeat(64) });
      }
      if (mode === '400') throw new Error('Definite GitHub 400 rejection');
      if (mode === 'callback') row.callback_run_id = '99';
      if (mode === 'cancel') row.cancelled_at = 'cancelled';
      await options.beforeRunCapture?.();
      if (mode === 'both early writes fail') expect(attempts).toBe(2);
      if (mode === 'lookup interrupted') { signalLookup(); return new Promise(() => {}); }
      if (mode === 'resume') row.packaging_started_at = 'new-owner';
      return { success: true, runId: 42, runUrl: 'https://example.test/42' };
    });
    const pending = POST(new NextRequest('https://example.test/api/updates/trigger', {
      method: 'POST', headers: { authorization: 'Bearer test-token' },
      body: JSON.stringify({ updates: [{ winget_id: 'Microsoft.Edge', tenant_id: 'tenant-1' }] }),
    }));
    if (mode === 'lookup interrupted') {
      await lookup;
      vi.useRealTimers();
      log.mockRestore();
      expect(posts).toBe(1);
      expect(row).toMatchObject({ status: 'packaging', packaging_started_at: '2026-11-20T10:00:00.000Z' });
      return;
    }
    const body = await (await pending).json();
    vi.useRealTimers();
    const errors = [...log.mock.calls];
    log.mockRestore();
    if (mode === 'local') {
      expect(triggerPackagingWorkflowMock).not.toHaveBeenCalled();
      expect(writes).toHaveLength(0);
      expect(body.triggered).toBe(1);
      return;
    }
    expect(triggerPackagingWorkflowMock).toHaveBeenCalledTimes(1);
    expect(posts).toBe(['lost', 'claim error', 'gate stale'].includes(mode) ? 0 : 1);
    if (mode === 'custom queued 503 delayed') {
      expect(row.status).toBe('awaiting_qa');
      expect(row.error_details).toHaveProperty('workflow_dispatch_unconfirmed_at', '2026-11-20T10:00:00.000Z');
      expect(body.triggered).toBe(1); return;
    }
    if (queued || mode === 'resume') {
      expect(body).toMatchObject({ triggered: 1, failed: 0 });
      if (mode.startsWith('write ')) {
        expect(errors).toHaveLength(1);
        expect(JSON.stringify(errors)).not.toMatch(/tenant-private|tenant-1/);
        expect(row.status).toBe('queued');
      } else if (['callback', 'cancel', 'resume'].includes(mode)) {
        expect(writes.at(-1)?.won).toBe(false);
        expect(row.github_run_id).toBeUndefined();
        if (mode === 'resume') expect(row.packaging_started_at).toBe('new-owner');
        else expect(row.status).toBe('queued');
      } else {
        expect(row).toMatchObject({ status: 'packaging', packaging_started_at: '2026-11-20T10:00:00.000Z',
          github_run_id: '42', github_run_url: 'https://example.test/42' });
        if (mode === 'queued') {
          expect(triggerPackagingWorkflowMock.mock.calls[0][0]).toMatchObject({ forceCreate: true });
          await expectRunnerLossRetry({ ...row });
          const { getWorkflowRunAttemptJobs } = await import('@/lib/github-actions');
          const attempt = await getWorkflowRunAttemptJobs(42);
          attempt.jobs[0].steps = toolCacheLoss.jobs[0].steps;
          vi.mocked(getWorkflowRunAttemptJobs).mockResolvedValueOnce(attempt);
          await expectRunnerLossRetry({ ...row, callback_run_id: '42', progress_percent: 5 });
        }
      }
      return;
    }
    if (mode === 'claim error') { expect(writes).toHaveLength(0); expect(body.triggered).toBe(0); return; }
    expect(writes[0].filters).toMatchObject({ id: row.id, user_id: 'user-1', tenant_id: 'tenant-1',
      auto_update_policy_id: 'policy-1', is_auto_update: true, status: 'awaiting_qa',
      qa_resume_due_at: '2026-01-01T00:00:00Z', qa_candidate_id: 'candidate',
      installer_sha256: 'a'.repeat(64), architecture: 'x64', github_run_id: null, callback_run_id: null,
      cancelled_at: null, archived_at: null, error_details: null });
    if (mode === 'lost' || mode === 'gate stale') { expect(writes).toHaveLength(1); expect(writes[0].won).toBe(false); expect(body.triggered).toBe(0); return; }
    if (['503', 'custom 503', '429', '429 no pin', '429 invalid pin', 'custom 429', '429 lost', '400'].includes(mode)) {
      expect(writes).toHaveLength(2);
      expect(writes[1].filters).toMatchObject({ status: 'packaging', packaging_started_at: writes[0].patch.packaging_started_at });
      if (mode === '429 lost') { expect(writes[1].won).toBe(false); expect(body.results[0].error).toMatch(/status changed/); expect(row.packaging_started_at).toBe('new-owner'); return; }
      expect(writes[1].won).toBe(true);
      const terminal = ['429 no pin', '429 invalid pin'].includes(mode);
      expect(row.status).toBe(terminal ? 'failed' : 'awaiting_qa');
      if (mode === '503' || mode === 'custom 503' || mode === '429' || mode === 'custom 429') { expect(row.error_details).toHaveProperty('workflow_dispatch_unconfirmed_identity', 'b'.repeat(64)); expect(body.triggered).toBe(1); }
      if (terminal) expect(body.failed).toBe(1);
    } else {
      expect(body.triggered).toBe(1);
      expect(writes[1].filters).toMatchObject({ status: 'packaging', packaging_started_at: writes[0].patch.packaging_started_at });
      expect(row).toMatchObject({ github_run_id: '42', github_run_url: 'https://example.test/42' });
    }
  });

});

it.each([
  { callback_run_id: '42' },
  { progress_percent: 5, infrastructure_retry_count: 1 },
])('warns about a possible Intune deployment with empty steps and %o', async evidence => {
  const row: Record<string, unknown> = {
    id: '11111111-2222-3333-4444-555555555555', status: 'packaging', github_run_id: '42',
    packaging_started_at: '2026-11-20T10:00:00Z', infrastructure_retry_count: 0, ...evidence,
  };
  isGitHubActionsConfiguredMock.mockReturnValue(true);
  await reconcileFixture(row, 'failure');
  expect(row.status).toBe('failed');
  expect(row.error_message).toMatch(/Check Intune before deploying again/);
  expect(row.error_message).not.toMatch(/before any .*step started/);
  expect(row.status_message).toBe(row.error_message);
});

it('preserves interrupted uploads without step records for receipt recovery', async () => {
  const row = {
    id: '11111111-2222-3333-4444-555555555555', status: 'uploading', github_run_id: '42',
    packaging_started_at: '2026-11-20T10:00:00Z', infrastructure_retry_count: 0,
  };
  isGitHubActionsConfiguredMock.mockReturnValue(true);
  await reconcileFixture(row, 'cancelled', 0);
  expect(row).toMatchObject({ status: 'uploading', github_run_id: '42', infrastructure_retry_count: 0 });
  expect(row).not.toHaveProperty('error_code');
});

async function reconcileFixture(row: Record<string, unknown>, conclusion: 'failure' | 'cancelled', reconciled = 1) {
  const { getWorkflowRun } = await import('@/lib/github-actions');
  vi.mocked(getWorkflowRun).mockResolvedValueOnce({
    id: 42, name: 'Package', html_url: 'https://example.test/42', status: 'completed', conclusion, created_at: '2026-11-20T10:00:01Z',
    updated_at: '2026-11-20T10:00:02Z', repository: { full_name: 'org/repo' },
    path: '.github/workflows/package.yml', event: 'repository_dispatch', run_attempt: 1,
    head_branch: 'main', display_title: `Package ${row.id}`,
  });
  row.updated_at = row.packaging_started_at;
  const client = { from: () => {
    let patch: Record<string, unknown> | undefined;
    let matches = true;
    let columns: string[] = [];
    const query = {
      select: (fields: string) => { columns = fields.split(','); return query; },
      order: () => query, abortSignal: () => query, limit: () => query,
      update: (value: Record<string, unknown>) => { patch = value; return query; },
      eq: (k: string, v: unknown) => { matches &&= row[k] === v; return query; },
      is: (k: string, v: unknown) => { matches &&= (row[k] ?? null) === v; return query; },
      not: (k: string) => { matches &&= row[k] != null; return query; },
      in: (k: string, values: unknown[]) => { matches &&= values.includes(row[k]); return query; },
      lt: (k: string, v: string) => { matches &&= String(row[k]) < v; return query; },
      then: (resolve: (value: unknown) => unknown) => {
        if (matches && patch) Object.assign(row, patch);
        const selected = Object.fromEntries(columns.map(key => [key, row[key]]));
        return resolve({ data: matches ? [selected] : [], count: matches ? 1 : 0, error: null });
      },
    };
    return query;
  } } as unknown as Parameters<typeof reconcileRunnerLosses>[0];
  expect(await reconcileRunnerLosses(client)).toMatchObject({ reconciled });
  return client;
}

async function expectRunnerLossRetry(row: Record<string, unknown>) {
  const client = await reconcileFixture(row, 'failure');
  expect(row).toMatchObject({ status: 'awaiting_qa', infrastructure_retry_count: 1,
    infrastructure_retry_run_id: '42', github_run_id: null, qa_resume_due_at: expect.any(String),
    is_auto_update: true, package_config: { forceCreate: true, autoUpdateHistoryId: 'history' } });
  expect(row).not.toHaveProperty('progress_message');
  expect(await reconcileRunnerLosses(client)).toMatchObject({ reconciled: 0 });
}
