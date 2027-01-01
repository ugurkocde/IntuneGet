import { describe, expect, it, vi } from 'vitest';
import type { PackagerConfig } from '../src/config';
import { IntuneUploader } from '../src/intune-uploader';
import type { PackagingJob } from '../src/job-poller';

type GraphMock = {
  post: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  patch: ReturnType<typeof vi.fn>;
};

type TestableUploader = {
  configurePublished(graphClient: GraphMock, job: PackagingJob, appId: string): Promise<{ warnings: string[] }>;
  applyAssignments(graphClient: GraphMock, appId: string, job: PackagingJob, verifyRequirements?: boolean, version?: string): Promise<boolean>;
  createWin32App(graphClient: GraphMock, job: PackagingJob, packageFileName: string): Promise<{ id: string }>;
  addRequirementRules(graphClient: GraphMock, appId: string, job: PackagingJob): Promise<void>;
};

const config: PackagerConfig = {
  packagerId: 'test-packager',
  mode: 'api',
  supabase: { url: '', serviceRoleKey: '' },
  api: { url: 'https://example.com', key: 'test-key' },
  azure: { clientId: '00000000-0000-0000-0000-000000000000', useManagedIdentity: false },
  polling: { interval: 5000, staleJobTimeout: 300000 },
  paths: { work: 'work', tools: 'tools' },
};

function packagingJob(overrides: Partial<PackagingJob> = {}): PackagingJob {
  return {
    id: 'job-1',
    user_id: 'user-1',
    user_email: 'qa@example.com',
    tenant_id: 'tenant-1',
    winget_id: 'Contoso.Example',
    version: '1.2.3',
    display_name: 'Contoso Example',
    publisher: 'Contoso',
    architecture: 'x64',
    installer_type: 'exe',
    installer_url: 'https://example.com/setup.exe',
    installer_sha256: 'A'.repeat(64),
    install_command: '',
    uninstall_command: '',
    install_scope: 'machine',
    detection_rules: [],
    package_config: {},
    status: 'queued',
    progress_percent: 0,
    created_at: '2026-08-13T00:00:00.000Z',
    ...overrides,
  };
}

function graphMock(): GraphMock {
  return {
    post: vi.fn().mockResolvedValue({ id: 'app-1' }),
    get: vi.fn(),
    patch: vi.fn().mockResolvedValue(undefined),
  };
}

describe('IntuneUploader Win32 app payload', () => {
  it.each([
    { scope: 'user', runAsAccount: 'user' },
    { scope: 'machine', runAsAccount: 'system' },
  ])('uses the $scope job scope for the Win32 lifecycle', async ({ scope, runAsAccount }) => {
    const graph = graphMock();
    const uploader = new IntuneUploader(config) as unknown as TestableUploader;
    await uploader.createWin32App(graph, packagingJob({ install_scope: scope }), 'app.intunewin');

    expect(graph.post.mock.calls[0][1]).toMatchObject({
      installExperience: { runAsAccount },
      installCommandLine: expect.stringMatching(/^Invoke-AppDeployToolkit\.exe(?: -DeployMode \w+)?$/),
      uninstallCommandLine: expect.stringContaining('-DeploymentType Uninstall'),
    });
  });

  it.each([
    { restartBehavior: 'Suppress', expected: 'suppress' },
    { restartBehavior: 'Prompt', expected: 'basedOnReturnCode' },
    { restartBehavior: 'Force', expected: 'force' },
    { restartBehavior: 'Defer', expected: 'basedOnReturnCode' },
    { restartBehavior: undefined, expected: 'suppress' },
    { restartBehavior: null, expected: 'suppress' },
    { restartBehavior: 'unknown', expected: 'suppress' },
    { restartBehavior: ['Force'], expected: 'suppress' },
    { restartBehavior: 'constructor', expected: 'suppress' },
  ])('maps restart behavior $restartBehavior to $expected', async ({ restartBehavior, expected }) => {
    const graph = graphMock();
    const uploader = new IntuneUploader(config) as unknown as TestableUploader;
    const psadtConfig = restartBehavior === undefined ? {} : { restartBehavior };
    const job = packagingJob({ package_config: { psadtConfig } });

    await uploader.createWin32App(graph, job, 'app.intunewin');

    expect(graph.post.mock.calls[0][1]).toMatchObject({
      installExperience: { deviceRestartBehavior: expected },
    });
  });

  it.each([
    { package_config: null },
    { package_config: { psadtConfig: null } },
    { package_config: { psadtConfig: 'Force' } },
    { package_config: { psadtConfig: [{ restartBehavior: 'Force' }] } },
  ])('suppresses restarts for invalid package_config $package_config', async ({ package_config }) => {
    const graph = graphMock();
    const uploader = new IntuneUploader(config) as unknown as TestableUploader;
    await uploader.createWin32App(graph, packagingJob({ package_config }), 'app.intunewin');

    expect(graph.post.mock.calls[0][1]).toMatchObject({
      installExperience: { deviceRestartBehavior: 'suppress' },
    });
  });

  it('creates the app with package metadata and unified detection rules', async () => {
    const graph = graphMock();
    const uploader = new IntuneUploader(config) as unknown as TestableUploader;
    const job = packagingJob({
      detection_rules: [
        {
          type: 'file',
          path: '%ProgramFiles%\\Contoso',
          fileOrFolderName: 'example.exe',
          detectionType: 'notExists',
        },
        {
          type: 'registry',
          keyPath: 'HKEY_LOCAL_MACHINE\\Software\\Contoso',
          valueName: 'Version',
          detectionType: 'version',
          operator: 'greaterThanOrEqual',
          detectionValue: '1.2.3',
        },
        { type: 'msi', productCode: '{00000000-0000-0000-0000-000000000001}' },
        { type: 'script', scriptContent: 'Write-Output installed' },
      ],
    });

    await uploader.createWin32App(graph, job, 'Invoke-AppDeployToolkit.intunewin');

    const body = graph.post.mock.calls[0][1] as Record<string, unknown>;
    const rules = body.rules as Array<Record<string, unknown>>;
    expect(body).toMatchObject({
      displayName: 'Contoso Example',
      fileName: 'Invoke-AppDeployToolkit.intunewin',
      setupFilePath: 'Invoke-AppDeployToolkit.exe',
      minimumSupportedWindowsRelease: '1903',
    });
    expect(rules).toHaveLength(4);
    expect(rules.map((rule) => rule['@odata.type'])).toEqual([
      '#microsoft.graph.win32LobAppFileSystemRule',
      '#microsoft.graph.win32LobAppRegistryRule',
      '#microsoft.graph.win32LobAppProductCodeRule',
      '#microsoft.graph.win32LobAppPowerShellScriptRule',
    ]);
    expect(rules.every((rule) => rule.ruleType === 'detection')).toBe(true);
    expect(rules[0]).toMatchObject({
      operationType: 'doesNotExist',
      operator: 'notConfigured',
    });
    expect(rules[1]).toMatchObject({
      operationType: 'version',
      operator: 'greaterThanOrEqual',
      comparisonValue: '1.2.3',
    });
    expect(rules[3].scriptContent).toBe(
      Buffer.from('Write-Output installed').toString('base64'),
    );
  });

  it('uses the custom name in Graph and preserves the catalog package metadata', async () => {
    const graph = graphMock();
    const uploader = new IntuneUploader(config) as unknown as TestableUploader;
    const job = packagingJob({ package_config: { intuneDisplayName: "Update Only - O'Brien" } });
    await uploader.createWin32App(graph, job, 'Contoso Example.intunewin');
    expect(graph.post.mock.calls[0][1]).toMatchObject({
      displayName: "Update Only - O'Brien",
      description: expect.stringContaining('Contoso Example 1.2.3'),
      fileName: 'Contoso Example.intunewin',
    });
  });

  it('uses a unified fallback detection rule when none are configured', async () => {
    const graph = graphMock();
    const uploader = new IntuneUploader(config) as unknown as TestableUploader;

    await uploader.createWin32App(
      graph,
      packagingJob(),
      'Invoke-AppDeployToolkit.intunewin',
    );

    const rules = graph.post.mock.calls[0][1].rules as Array<Record<string, unknown>>;
    expect(rules).toEqual([
      expect.objectContaining({
        '@odata.type': '#microsoft.graph.win32LobAppFileSystemRule',
        ruleType: 'detection',
        operationType: 'exists',
      }),
    ]);
  });

  it('appends requirement rules while preserving existing detection rules', async () => {
    const graph = graphMock();
    const detectionRule = { ruleType: 'detection', operationType: 'exists' };
    const requirementRule = { ruleType: 'requirement', operationType: 'exists' };
    graph.get.mockResolvedValue({ rules: [detectionRule] });
    const uploader = new IntuneUploader(config) as unknown as TestableUploader;

    await uploader.addRequirementRules(
      graph,
      'app-1',
      packagingJob({ package_config: { requirementRules: [requirementRule] } }),
    );

    expect(graph.get).toHaveBeenCalledOnce();
    expect(graph.patch).toHaveBeenCalledWith('/deviceAppManagement/mobileApps/app-1', {
      '@odata.type': '#microsoft.graph.win32LobApp',
      rules: [detectionRule, requirementRule],
    });
  });

  it('recognizes Graph defaults on MSI registry requirements without ignoring a targeting change', async () => {
    const graph = graphMock();
    const uploader = new IntuneUploader(config) as unknown as TestableUploader;
    const rule = { '@odata.type': '#microsoft.graph.win32LobAppRegistryRule', ruleType: 'requirement',
      operationType: 'exists', keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Example', check32BitOn64System: false };
    const readback = { ...rule, operator: 'notConfigured', comparisonValue: null, valueName: null };
    const job = packagingJob({ package_config: { requirementRules: [rule] } });
    graph.get.mockResolvedValue({ rules: [readback] });
    await uploader.addRequirementRules(graph, 'app-1', job);
    for (const change of [{ valueName: 'Name' }, { operator: 'equal' }, { comparisonValue: '1' },
      { keyPath: 'Different' }, { check32BitOn64System: true }]) {
      graph.get.mockResolvedValue({ rules: [{ ...readback, ...change }] });
      await expect(uploader.addRequirementRules(graph, 'app-1', job)).rejects.toThrow('different requirement rules');
    }
    expect(graph.patch).not.toHaveBeenCalled();
  });

  it('skips the post-create read and patch when no requirement rules exist', async () => {
    const graph = graphMock();
    const uploader = new IntuneUploader(config) as unknown as TestableUploader;

    await uploader.addRequirementRules(graph, 'app-1', packagingJob());

    expect(graph.get).not.toHaveBeenCalled();
    expect(graph.patch).not.toHaveBeenCalled();
  });
});


describe('IntuneUploader legacy automatic assignment copies', () => {
  it.each([false, true])('accepts a first deployment with carry-over enabled and no prior app (repair=%s)', async repair => {
    const graph = graphMock();
    const uploader = new IntuneUploader(config) as unknown as TestableUploader;
    for (const move of [false, true]) {
      const job = packagingJob({
        ...(repair ? { intune_app_id: 'new' } : {}),
        package_config: {
          updatePolicy: 'auto_update', assignmentMigration: { carryOverAssignments: true, removeAssignmentsFromPreviousApp: move },
          ...(repair ? { localConfigurationRepair: true, localRepairSteps: ['assignments'] } : {}),
        },
      });
      expect((await uploader.configurePublished(graph, job, 'new')).warnings).toEqual([]);
    }
    expect(graph.get).not.toHaveBeenCalled();
    expect(graph.post).not.toHaveBeenCalled();
    expect(graph.patch).not.toHaveBeenCalled();
  });

  it.each(['NEW', 'bad/source', ' ', '', 42])('rejects a supplied invalid assignment source %j', async sourceIntuneAppId => {
    const graph = graphMock();
    const uploader = new IntuneUploader(config) as unknown as TestableUploader;
    const job = packagingJob({ package_config: { carryOverAssignments: true, sourceIntuneAppId } });
    await expect(uploader.applyAssignments(graph, 'new', job)).rejects.toThrow('Invalid assignment source');
    expect(graph.get).not.toHaveBeenCalled();
    expect(graph.post).not.toHaveBeenCalled();
  });

  it('still applies explicit assignments on a first deployment with a future move preference', async () => {
    const graph = graphMock();
    graph.get.mockImplementation(async () => ({ value: graph.post.mock.calls[0]?.[1].mobileAppAssignments ?? [] }));
    const uploader = new IntuneUploader(config) as unknown as TestableUploader;
    const job = packagingJob({ package_config: { carryOverAssignments: true, removeAssignmentsFromPreviousApp: true,
      assignments: [{ type: 'group', groupId: 'target', intent: 'required' }] } });
    expect((await uploader.configurePublished(graph, job, 'new')).warnings).toEqual([]);
    expect(graph.post).toHaveBeenCalledOnce();
    expect(graph.post.mock.calls[0][0]).toBe('/deviceAppManagement/mobileApps/new/assign');
    expect(graph.get).toHaveBeenCalledTimes(2);
  });

  for (const marker of [true, 1, false, 0, undefined] as const) {
    for (const nested of [true, false, 'marked'] as const) {
      it(`preserves source assignments only for automatic jobs marker=${marker} nested=${nested}`, async () => {
        const graph = graphMock();
        graph.get.mockImplementation(async (path: string) => {
          if (path.endsWith('/new-app')) {
            return { id: 'new-app', notes: `IntuneGet job ${job.id}`, committedContentVersion: '9' };
          }
          const empty = path.includes('/new-app/') ? !graph.post.mock.calls.length : graph.post.mock.calls.length === 2;
          return { value: empty ? [] : [{ intent: 'available', target: {
            '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: 'fixture-group',
          } }] };
        });
        const uploader = new IntuneUploader(config) as unknown as TestableUploader;
        const job = packagingJob({
          ...({ is_auto_update: marker } as Partial<PackagingJob>),
          package_config: {
            sourceIntuneAppId: 'source-app',
            ...(nested === 'marked' ? { assignments: [], assignmentsSource: 'carryOver' } : {}),
            ...(nested ? { assignmentMigration: {
              carryOverAssignments: true, removeAssignmentsFromPreviousApp: true,
            } } : { carryOverAssignments: true, removeAssignmentsFromPreviousApp: true }),
          },
        });
        const original = structuredClone(job);
        await uploader.applyAssignments(graph, 'new-app', job, false, '9');
        expect(graph.get).toHaveBeenCalledWith('/deviceAppManagement/mobileApps/source-app/assignments');
        expect(graph.post).toHaveBeenCalledWith('/deviceAppManagement/mobileApps/new-app/assign', {
          mobileAppAssignments: [expect.objectContaining({ intent: 'available', target: {
            '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: 'fixture-group',
          } })],
        });
        if (marker === true || marker === 1) {
          expect(graph.post).toHaveBeenCalledTimes(1);
        } else {
          expect(graph.post).toHaveBeenCalledTimes(2);
          expect(graph.post).toHaveBeenLastCalledWith('/deviceAppManagement/mobileApps/source-app/assign', {
            mobileAppAssignments: [],
          });
        }
        expect(job).toEqual(original);
      });
    }
  }
});

describe('assignment move verification', () => {
  const uploader = new IntuneUploader(config) as unknown as TestableUploader;
  const job = packagingJob({ package_config: {
    sourceIntuneAppId: 'old', carryOverAssignments: true, removeAssignmentsFromPreviousApp: true,
  } });
  const row = {
    intent: 'required', target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
    settings: { notifications: 'hideAll', restartSettings: { gracePeriodInMinutes: 45 } },
  };

  it('distinguishes an empty collection from a failed second page without writing either', async () => {
    const graph = graphMock();
    graph.get.mockResolvedValueOnce({ value: [] })
      .mockResolvedValueOnce({ value: [row], '@odata.nextLink': '/beta/deviceAppManagement/mobileApps/old/assignments?page=2' })
      .mockRejectedValueOnce(new Error('page two unavailable'));
    await expect(uploader.applyAssignments(graph, 'new', job)).resolves.toBe(false);
    await expect(uploader.applyAssignments(graph, 'new', job)).rejects.toThrow('page two unavailable');
    expect(graph.post).not.toHaveBeenCalled();
  });

  it.each(['changed settings', 'changed source', 'missing replacement'])('retains the original on %s', async mode => {
    const graph = graphMock();
    graph.get.mockResolvedValueOnce({ value: [row] })
      .mockResolvedValueOnce({ value: [] })
      .mockResolvedValueOnce({ value: mode === 'missing replacement' ? [] :
        [mode === 'changed settings' ? { ...row, settings: { notifications: 'showAll' } } : row] })
      .mockResolvedValueOnce({ value: [row] })
      .mockResolvedValueOnce({ value: [row, row] });
    await expect(uploader.applyAssignments(graph, 'new', job)).rejects.toThrow(/could not be confirmed/);
    expect(graph.post).toHaveBeenCalledTimes(1);
    expect(graph.post.mock.calls[0][0]).toContain('/new/assign');
  });

  it('does not follow a continuation to another host', async () => {
    const graph = graphMock();
    graph.get.mockResolvedValue({ value: [row], '@odata.nextLink': 'https://other.invalid/beta/deviceAppManagement/mobileApps/old/assignments' });
    await expect(uploader.applyAssignments(graph, 'new', job)).rejects.toThrow('Unexpected Graph next link');
    expect(graph.get).toHaveBeenCalledOnce();
    expect(graph.post).not.toHaveBeenCalled();
  });
});
