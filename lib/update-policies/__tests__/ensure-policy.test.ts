/**
 * Tests for deploy-time update policy creation: the cart's updatePolicy choice
 * must materialize as a usable app_update_policies row once a deployment
 * completes, and must never write a null-config auto_update row.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ensureUpdatePolicy, parseCartUpdatePolicy } from '../ensure-policy';

const {
  isSupabaseServerConfiguredMock,
  buildDeploymentConfigForAppMock,
  insertMock,
  maybeSingleMock,
  policyTableMock,
} = vi.hoisted(() => ({
  isSupabaseServerConfiguredMock: vi.fn(),
  buildDeploymentConfigForAppMock: vi.fn(),
  insertMock: vi.fn(),
  maybeSingleMock: vi.fn(),
  policyTableMock: vi.fn(),
}));

vi.mock('@/lib/supabase', () => ({
  isSupabaseServerConfigured: isSupabaseServerConfiguredMock,
  createServerClient: vi.fn(() => ({
    from: vi.fn((table: string) => {
      if (table === 'app_update_policies' && policyTableMock.getMockImplementation()) return policyTableMock();
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      builder.select = vi.fn(chain);
      builder.eq = vi.fn(chain);
      builder.maybeSingle = table === 'app_update_policies' ? async () => ({ data: null, error: null }) : maybeSingleMock;
      builder.insert = insertMock;
      return builder;
    }),
  })),
}));

vi.mock('@/lib/update-policies/build-deployment-config', () => ({
  buildDeploymentConfigForApp: buildDeploymentConfigForAppMock,
}));

const ARGS = {
  userId: 'user-1',
  tenantId: 'tenant-1',
  wingetId: 'Publisher.App',
  deployedVersion: '1.2.3',
};

const DEPLOYMENT_CONFIG = {
  displayName: 'App',
  publisher: 'Publisher',
  architecture: 'x64',
  installerType: 'msi',
  installCommand: 'msiexec /i app.msi /qn',
  uninstallCommand: 'msiexec /x {GUID} /qn',
  installScope: 'system',
  detectionRules: [],
};

describe('parseCartUpdatePolicy', () => {
  it('returns the choice for valid values', () => {
    expect(parseCartUpdatePolicy({ updatePolicy: 'auto_update' })).toBe('auto_update');
    expect(parseCartUpdatePolicy({ updatePolicy: 'ignore' })).toBe('ignore');
  });

  it('returns null for absent, invalid, or malformed configs', () => {
    expect(parseCartUpdatePolicy({})).toBeNull();
    expect(parseCartUpdatePolicy({ updatePolicy: 'notify' })).toBeNull();
    expect(parseCartUpdatePolicy({ updatePolicy: 'pin_version' })).toBeNull();
    expect(parseCartUpdatePolicy(null)).toBeNull();
    expect(parseCartUpdatePolicy('auto_update')).toBeNull();
    expect(parseCartUpdatePolicy([])).toBeNull();
  });
});

describe('ensureUpdatePolicy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isSupabaseServerConfiguredMock.mockReturnValue(true);
    maybeSingleMock.mockResolvedValue({ data: { settings: { carryOverAssignments: true } }, error: null });
    insertMock.mockResolvedValue({ error: null });
    policyTableMock.mockReset();
  });

  it.each(['standard first', 'companion first', 'concurrent', 'unsplit redeploy', 'unsplit notify redeploy'])('merges both uploads (%s)', async order => {
    let row: Record<string, unknown> | null = null;
    const table = () => {
      let patch: Record<string, unknown> | undefined;
      let expected: unknown;
      const builder = {
        eq: (key: string, value: unknown) => {
          if (key === 'updated_at') expected = value;
          return builder;
        },
        select: () => builder,
        update: (value: Record<string, unknown>) => { patch = value; return builder; },
        insert: async (value: Record<string, unknown>) => {
          if (row) return { error: { code: '23505' } };
          row = { id: 'policy-1', ...value };
          return { error: null };
        },
        maybeSingle: async () => {
          if (patch && row?.updated_at !== expected) return { data: null, error: null };
          if (patch) row = { ...row, ...patch };
          return { data: row, error: null };
        },
        upsert: async (value: Record<string, unknown>) => { row = value; return { error: null }; },
      };
      return builder;
    };
    policyTableMock.mockImplementation(table);
    const assignments = [{ type: 'allUsers', intent: 'updateOnly' }];
    const companion = {
      intuneDisplayName: 'App (Update Only)', assignments, currentIntuneAppId: 'companion-app',
      uploadHistoryId: 'companion-upload', deployedVersion: ARGS.deployedVersion,
    };
    buildDeploymentConfigForAppMock.mockImplementation(async (_client, { packagingJobId }) => ({
      status: 'ok',
      deploymentConfig: packagingJobId === 'companion'
        ? { ...DEPLOYMENT_CONFIG, intuneDisplayName: companion.intuneDisplayName, assignments }
        : DEPLOYMENT_CONFIG,
      originalUploadHistoryId: packagingJobId === 'companion' ? 'companion-upload' : 'standard-upload',
    }));

    const complete = (packagingJobId: string) => ensureUpdatePolicy({
      ...ARGS, policyType: 'auto_update', packagingJobId, intuneAppId: `${packagingJobId}-app`,
      separateUpdateOnlyApp: true, updateOnlyCompanion: packagingJobId === 'companion',
    });
    if (order === 'concurrent') {
      expect(await Promise.all([complete('standard'), complete('companion')])).toEqual([{ status: 'saved' }, { status: 'saved' }]);
    } else {
      const [first, second] = order === 'companion first' ? ['companion', 'standard'] : ['standard', 'companion'];
      expect(await complete(first)).toEqual({ status: 'saved' });
      if (first === 'companion') expect(row).toMatchObject({
        deployment_config: { pendingStandard: true, updateOnlyCompanion: companion }, original_upload_history_id: null,
      });
      expect(await complete(second)).toEqual({ status: 'saved' });
    }
    expect(row).toMatchObject({
      deployment_config: { ...DEPLOYMENT_CONFIG, updateOnlyCompanion: companion },
      original_upload_history_id: 'standard-upload',
    });
    expect(row).not.toHaveProperty('deployment_config.pendingStandard');
    if (order.startsWith('unsplit')) {
      const policyType = order === 'unsplit notify redeploy' ? null : 'auto_update';
      expect(await ensureUpdatePolicy({ ...ARGS, policyType, packagingJobId: 'standard' })).toEqual({ status: 'saved' });
      expect(row).toMatchObject({
        policy_type: 'auto_update', deployment_config: DEPLOYMENT_CONFIG, original_upload_history_id: 'standard-upload',
      });
      expect(row).not.toHaveProperty('deployment_config.updateOnlyCompanion');
    }
  });

  it('skips when Supabase is not configured', async () => {
    isSupabaseServerConfiguredMock.mockReturnValue(false);

    const result = await ensureUpdatePolicy({ ...ARGS, policyType: 'auto_update' });

    expect(result).toEqual({ status: 'skipped', reason: 'not_configured' });
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('saves an auto_update policy with config and upload history link', async () => {
    buildDeploymentConfigForAppMock.mockResolvedValue({
      status: 'ok',
      deploymentConfig: DEPLOYMENT_CONFIG,
      originalUploadHistoryId: 'history-1',
    });

    const result = await ensureUpdatePolicy({ ...ARGS, policyType: 'auto_update' });

    expect(result).toEqual({ status: 'saved' });
    expect(buildDeploymentConfigForAppMock).toHaveBeenCalledWith(expect.anything(), {
      userId: 'user-1',
      tenantId: 'tenant-1',
      wingetId: 'Publisher.App',
      latestVersion: '1.2.3',
    });
    expect(insertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: 'user-1',
        tenant_id: 'tenant-1',
        winget_id: 'Publisher.App',
        policy_type: 'auto_update',
        deployment_config: DEPLOYMENT_CONFIG,
        original_upload_history_id: 'history-1',
      }),
    );
  });

  it('refreshes fixed rules only from a completed explicit redeployment', async () => {
    const config = {...DEPLOYMENT_CONFIG, detectionRules:[{type:'registry',keyPath:'HKEY_LOCAL_MACHINE\\Vendor',detectionType:'exists'}],psadtConfig:{customDetection:true,detectionRules:[{type:'registry',keyPath:'HKEY_LOCAL_MACHINE\\Vendor',detectionType:'exists'}]}};
    buildDeploymentConfigForAppMock.mockResolvedValue({status:'ok',deploymentConfig:config,originalUploadHistoryId:'new-history'});
    expect(parseCartUpdatePolicy({psadtConfig:config.psadtConfig})).toBeNull();
    expect(insertMock).not.toHaveBeenCalled();
    await ensureUpdatePolicy({...ARGS,policyType:'auto_update'});
    expect(insertMock).toHaveBeenCalledWith(expect.objectContaining({deployment_config:config,original_upload_history_id:'new-history'}));
  });

  it.each(['orphaned_job', 'read_error'])('skips auto_update without saving when the builder returns %s', async status => {
    buildDeploymentConfigForAppMock.mockResolvedValue({ status });

    const result = await ensureUpdatePolicy({ ...ARGS, policyType: 'auto_update' });

    expect(result).toEqual({ status: 'skipped', reason: 'config_unavailable' });
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('saves an ignore policy without building a deployment config', async () => {
    const result = await ensureUpdatePolicy({ ...ARGS, policyType: 'ignore' });

    expect(result).toEqual({ status: 'saved' });
    expect(buildDeploymentConfigForAppMock).not.toHaveBeenCalled();
    expect(insertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        policy_type: 'ignore',
        deployment_config: null,
        original_upload_history_id: null,
      }),
    );
  });

  it('returns error instead of throwing when the insert fails', async () => {
    insertMock.mockResolvedValue({ error: { message: 'boom' } });

    const result = await ensureUpdatePolicy({ ...ARGS, policyType: 'ignore' });

    expect(result).toEqual({ status: 'error', error: { message: 'boom' } });
  });

  it('returns error instead of throwing on unexpected failures', async () => {
    buildDeploymentConfigForAppMock.mockRejectedValue(new Error('network down'));

    const result = await ensureUpdatePolicy({ ...ARGS, policyType: 'auto_update' });

    expect(result.status).toBe('error');
  });
});
