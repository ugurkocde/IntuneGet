import { runSqliteFixture } from '@/lib/auto-update/__tests__/sqlite-fixture';
/**
 * Tests for auto-update trigger psadtConfig handling:
 * per-package PSADT settings must survive app updates (issue follow-up to #96).
 */
import { describe, it, expect, vi, beforeEach, onTestFinished } from 'vitest';
import { errorForLog } from '@/lib/db/error-log';
import { AutoUpdateTrigger, getLatestInstallerInfo } from '../trigger';
import { buildDefaultDeploymentConfig, buildDeploymentConfigFromAdapter } from '@/lib/update-policies/build-deployment-config';
import { APPLICATION_PACKAGING_ADAPTERS } from '@/lib/packaging-adapters';
import { triggerSqliteAutoUpdate } from '../sqlite';
import { createClient } from '@supabase/supabase-js';
import { handleAutoUpdateJobCompletion } from '../cleanup';
import { dispatchRateLimitHold, WorkflowDispatchUnconfirmedError, WorkflowDispatchRateLimitError, UNCONFIRMED_AT_KEY } from '@/lib/workflow-dispatch-rate-limit';
import type { AppUpdatePolicy, DeploymentConfig } from '@/types/update-policies';
import type { QaResultRow } from '@/types/qa';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import { CURATED_APPS } from '@/lib/curated-catalog/definitions';
import * as supabaseClient from '@/lib/supabase';
import { normalizeQaWorkflowPackageInput, QA_PSADT_TOOLCHAIN } from '@/lib/qa/package-profile';
import { buildCuratedCartItem, curatedWorkflowInput } from '@/lib/curated-catalog/package';
import { releaseFixture, signedFixture } from '@/lib/curated-catalog/test-fixtures';
import { buildStoredJobWorkflowInputs } from '../stored-job-workflow-inputs';
import { remapDependencyRelationships } from '../dependency-relationships';

const {
  notifyPaused,
  getQaResultMock,
  getAppForInstallerMock,
  getVersionInstallerInfoMock,
  getAppDescriptionMock,
  ensureQaDemandMock,
  getApprovalFailuresMock,
  defaultApprovalFailuresMock,
  findLatestReplacementMock,
  curatedState,
} = vi.hoisted(() => ({
  notifyPaused: vi.fn(),
  curatedState: { envelope: {} as Record<string, unknown>, acceptances: new Set<string>() },
  getQaResultMock: vi.fn(),
  getAppForInstallerMock: vi.fn(),
  getVersionInstallerInfoMock: vi.fn(),
  getAppDescriptionMock: vi.fn(),
  ensureQaDemandMock: vi.fn(),
  getApprovalFailuresMock: vi.fn().mockResolvedValue([]),
  defaultApprovalFailuresMock: vi.fn().mockResolvedValue([]),
  findLatestReplacementMock: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/notification-service', () => ({ notifyAutoUpdatePaused: notifyPaused }));
vi.mock('@/lib/catalog', () => ({
  getCatalogSource: () => ({
    getQaResult: getQaResultMock,
    getAppNamePublisher: getAppForInstallerMock,
    getAppForInstaller: getAppForInstallerMock,
    getVersionInstallerInfo: getVersionInstallerInfoMock,
    getAppDescription: getAppDescriptionMock,
  }),
}));
vi.mock('@/lib/qa/demand', () => ({
  ensureQaDemand: ensureQaDemandMock,
}));
vi.mock('@/catalog/curated/catalog.json', async (importOriginal) => {
  const original = await importOriginal<{ default: Record<string, unknown> }>();
  Object.assign(curatedState.envelope, structuredClone(original.default));
  return { default: curatedState.envelope };
});
vi.mock('@/lib/db', () => ({
  getDatabase: () => ({
    jobs: { getApprovalFailures: defaultApprovalFailuresMock },
    curatedLicenceAttestations: {
      get: async (tenantId: string, id: string, version: string) => curatedState.acceptances.has(`${tenantId}|${id}|${version}`)
        ? { id: 'acceptance', tenant_id: tenantId, app_id: 'acrobat-reader', attestation_id: id, attestation_version: version,
            accepted_by_user_id: 'admin', accepted_by_email: 'admin@contoso.test', accepted_at: '2026-10-04T00:00:00.000Z' }
        : null,
    },
  }),
}));
vi.mock('@/lib/db/supabase-adapter', () => ({
  supabaseDb: { jobs: {
    getApprovalFailures: getApprovalFailuresMock,
    hasX64OnlyDeployment: vi.fn().mockResolvedValue(false),
    findLatestReplacement: findLatestReplacementMock,
  } },
}));

interface TableHandlers {
  matches?: (filters: Record<string, string>) => unknown[];
  checkpointRead?: (filters: Record<string, string>, condition: string) => unknown;
  checkpointResult?: { data: unknown; error: unknown };
  maybeSingleResult?: { data: unknown; error: unknown };
  maybeSingleSpy?: ReturnType<typeof vi.fn>;
  singleResult?: { data: unknown; error: unknown };
  updateSpy?: ReturnType<typeof vi.fn>;
  insertSpy?: ReturnType<typeof vi.fn>;
  conflict?: boolean;
  throwOnError?: ReturnType<typeof vi.fn>;
  terminalError?: unknown;
}

function createSupabaseMock(tables: Record<string, TableHandlers>) {
  return {
    from: vi.fn((table: string) => {
      const handlers = tables[table] || {};
      const builder: Record<string, unknown> = {};
      const chain = () => builder;
      for (const method of ['select', 'eq', 'match', 'is', 'or', 'not', 'contains', 'order', 'limit', 'lt']) {
        builder[method] = vi.fn(chain);
      }
      builder.in = vi.fn(chain);
      builder.throwOnError = handlers.throwOnError;
      const filters: Record<string, string> = {};
      builder.eq = vi.fn((key: string, value: string) => { filters[key] = value; return builder; });
      let checkpoint = '';
      builder.or = vi.fn((condition: string) => { checkpoint = condition; return builder; });
      builder.error = handlers.terminalError || null;
      Object.defineProperty(builder, 'data', { get: () => handlers.matches?.(filters) ?? [] });
      let policyWrite: { updated_at: string } | undefined;
      builder.maybeSingle = vi.fn(async () => policyWrite
        ? { data: filters.updated_at && !handlers.conflict ? policyWrite : null, error: handlers.terminalError }
        : checkpoint
          ? handlers.checkpointRead?.(filters, checkpoint) || handlers.checkpointResult || { data: null, error: null }
          : handlers.maybeSingleSpy
            ? handlers.maybeSingleSpy()
            : handlers.maybeSingleResult || { data: null, error: handlers.terminalError ?? null });
      builder.single = vi.fn(async () => handlers.singleResult || { data: null, error: null });
      builder.update = vi.fn((payload: unknown) => {
        if (table === 'app_update_policies') policyWrite = payload as { updated_at: string };
        handlers.updateSpy?.(payload);
        return builder;
      });
      builder.insert = vi.fn((payload: unknown) => {
        handlers.insertSpy?.(payload);
        return builder;
      });
      return builder;
    }),
  };
}

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({})),
}));

const PSADT_CONFIG = {
  deployMode: 'Silent',
  verifyInstall: true,
  removeExistingInstall: true,
  registryMarkerPath: 'SOFTWARE\\Contoso\\Apps',
  installCommand: 'msiexec /i "setup.msi" /qn',
};

function makePolicy(deploymentConfig: Partial<DeploymentConfig>): AppUpdatePolicy {
  return {
    updated_at: '2026-01-01T00:00:00.000Z',
    id: 'policy-1',
    user_id: 'user-1',
    tenant_id: 'tenant-1',
    winget_id: 'Test.App',
    policy_type: 'auto_update',
    deployment_config: deploymentConfig as DeploymentConfig,
    is_enabled: true,
  } as unknown as AppUpdatePolicy;
}

function zoomConfigForTrigger(): DeploymentConfig {
  const legacyRule = {
    type: 'file' as const,
    path: '%ProgramFiles%',
    fileOrFolderName: 'Zoom VDI Workplace',
    detectionType: 'exists' as const,
    check32BitOn64System: false,
  };
  return {
    displayName: 'Zoom VDI Workplace',
    publisher: 'Zoom',
    architecture: 'x64',
    installerType: 'msi',
    installCommand: 'msiexec /i "ZoomInstallerVDI.msi" /qn',
    uninstallCommand: 'msiexec /x {PRODUCT_CODE} /qn /norestart',
    installScope: 'machine',
    detectionRules: [legacyRule],
    psadtConfig: {
      ...DEFAULT_PSADT_CONFIG,
      detectionRules: [legacyRule],
    },
  };
}

const UPDATE_INFO = {
  wingetId: 'Test.App',
  currentVersion: '1.0.0',
  latestVersion: '2.0.0',
  displayName: 'Test App',
  installerUrl: 'https://example.com/setup-2.0.0.zip',
  installerSha256: 'abc',
  installerType: 'zip',
  installCommand: '"setup-2.0.0.exe" --current-version-silent',
  silentSwitches: '--current-version-silent',
  installScope: 'user' as const,
  nestedInstallerType: 'exe',
  nestedInstallerPath: 'setup-2.0.0.exe',
};

beforeEach(() => getApprovalFailuresMock.mockResolvedValue([]));

function makeTrigger(supabaseMock: ReturnType<typeof createSupabaseMock>): AutoUpdateTrigger {
  const trigger = new AutoUpdateTrigger('https://stub.supabase.co', 'stub-key');
  (trigger as unknown as { supabase: unknown }).supabase = supabaseMock;
  return trigger;
}

describe('update installer scopes', () => {
  function catalog(scopes: string[], architecture = 'x64', type = 'nullsoft') {
    const url = 'https://example.com/setup.exe';
    getAppForInstallerMock.mockResolvedValue({ name: 'Example', publisher: 'Vendor', latest_version: '2.0' });
    const row = {
      installer_url: url, installer_type: type, installer_sha256: 'A'.repeat(64),
      installers: scopes.map(Scope => ({
        Scope, Architecture: architecture, InstallerType: type,
        InstallerUrl: url, InstallerSha256: 'A'.repeat(64),
        InstallerSwitches: { Silent: type === 'msi' ? '/qn' : scopes.length === 1 ? '/S'
          : Scope === 'user' ? '/S /currentuser' : '/S /allusers' },
      })),
    };
    getVersionInstallerInfoMock.mockResolvedValue(row);
    return row;
  }

  describe('without a reviewed rule', () => {
    const machineRules = [{ type: 'registry', keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\Example_App',
      valueName: 'Version', check32BitOn64System: false, detectionType: 'version',
      operator: 'greaterThanOrEqual', detectionValue: '2.0' }];
    const userRules = [{ ...machineRules[0], keyPath: 'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\Example_App' }];
    const exe = '"setup.exe" /row';
    const machineMsi = 'msiexec /i "setup.exe" /row ALLUSERS=1';
    const userMsi = 'msiexec /i "setup.exe" /row ALLUSERS=""';

    it.each(['msi', 'wix'])('runs unlabelled promoted and synced %s entries in the requested user scope', async type => {
      const row = catalog([], 'x64', type);
      const silent = '/qn /norestart ALLUSERS=1';
      for (const switches of [{ Silent: silent }, undefined]) {
        getVersionInstallerInfoMock.mockResolvedValue({ ...row, installer_scope: null, silent_args: silent,
          installers: [{ Architecture: 'x64', InstallerType: type, InstallerUrl: row.installer_url,
            InstallerSha256: row.installer_sha256, InstallerSwitches: switches }] });
        expect(await getLatestInstallerInfo({} as never, 'Example.App', 'x64', 'user')).toMatchObject({
          ok: true, info: { installScope: 'user', silentSwitches: '/qn /norestart',
            installCommand: 'msiexec /i "setup.exe" /qn /norestart ALLUSERS=""', detectionRules: userRules },
        });
        for (const scope of ['machine', undefined] as const) {
          expect(await getLatestInstallerInfo({} as never, 'Example.App', 'x64', scope)).toMatchObject({
            ok: true, info: { silentSwitches: silent, installCommand: 'msiexec /i "setup.exe" ' + silent },
          });
        }
        expect(await buildDefaultDeploymentConfig({} as never, 'Example.App', '2.0')).toMatchObject({
          installScope: 'machine', installCommand: 'msiexec /i "setup.exe" ' + silent,
        });
      }
    });

    describe.each([
      ['machine', undefined, 'exe', exe, '/row', exe],
      ['user', undefined, 'exe', exe, '/row', exe],
      ['machine', 'user', 'exe', exe, '/row', exe],
      ['user', 'machine', 'exe', exe, '/row', exe],
      ['machine', undefined, 'msi', machineMsi, '/row', machineMsi],
      ['user', undefined, 'msi', machineMsi, '/row', machineMsi],
      ['machine', 'user', 'msi', userMsi, '/row', machineMsi],
      ['user', 'machine', 'msi', machineMsi, '/row ALLUSERS=1', machineMsi],
      ['machine', undefined, 'wix', machineMsi, '/row', machineMsi],
      ['user', undefined, 'wix', machineMsi, '/row', machineMsi],
      ['machine', 'user', 'wix', userMsi, '/row', machineMsi],
      ['user', 'machine', 'wix', machineMsi, '/row ALLUSERS=1', machineMsi],
    ] as const)('saved %s, row %s, type %s', (saved, rowScope, type, command, switches, defaultCommand) => {
      it.each([true, false])('manifest entry present = %s', async hasEntry => {
        const row = { ...catalog([], 'x64', type), installer_scope: rowScope, silent_args: '/row' };
        const entry = { Architecture: 'x64', InstallerType: type, InstallerUrl: row.installer_url,
          InstallerSha256: row.installer_sha256 };
        getVersionInstallerInfoMock.mockResolvedValue({ ...row, installers: hasEntry ? [entry] : [] });
        const result = await getLatestInstallerInfo({} as never, 'Example.App', hasEntry ? 'x64' : undefined, saved);
        if (!result.ok) throw new Error(result.failure.message);
        const userMsiEntry = hasEntry && saved === 'user' && type !== 'exe';
        expect(result.info).toMatchObject({
          installCommand: userMsiEntry ? userMsi : command,
          silentSwitches: userMsiEntry ? '/row' : switches,
          installScope: userMsiEntry ? 'user' : rowScope,
          detectionRules: userMsiEntry || rowScope === 'user' ? userRules : machineRules,
        });
        // Defaults normalize the manifest entry alone, or use the row when there is no entry.
        expect(await buildDefaultDeploymentConfig({} as never, 'Example.App', '2.0')).toStrictEqual({
          displayName: 'Example', publisher: 'Vendor', architecture: 'x64', installerType: type,
          installScope: hasEntry ? 'machine' : rowScope || 'machine',
          installCommand: hasEntry ? defaultCommand : command, uninstallCommand: 'REGISTRY_UNINSTALL:Example',
          detectionRules: !hasEntry && rowScope === 'user' ? userRules : machineRules,
          assignments: [], categories: [], forceCreateNewApp: true,
        });
      });
    });

    it.each(['machine', 'user'])('preserves failures for saved %s scope', async saved => {
      catalog([saved === 'user' ? 'machine' : 'user']);
      expect(await getLatestInstallerInfo({} as never, 'Example.App', 'x64', saved)).toEqual({
        ok: false, failure: { reason: 'no_compatible_installer',
          message: 'No installer for Example.App 2.0 matches architecture x64 and ' + saved + ' install scope.' },
      });
      catalog([]);
      expect(await getLatestInstallerInfo({} as never, 'Example.App', 'x64', saved)).toEqual({
        ok: false, failure: { reason: 'installer_metadata_missing',
          message: 'The catalog entry for Example.App 2.0 is missing per-architecture installer metadata.' },
      });
    });
  });


  it.each([
    ['Rakuten.Viber', 'wix', null, true, '/qn /norestart ALLUSERS=1'],
    ['Rakuten.Viber', 'wix', 'machine', true, '/qn /norestart ALLUSERS=1'],
    ['Rakuten.Viber', 'wix', null, false, '/qn /norestart ALLUSERS=1'],
    ['Rakuten.Viber', 'msi', 'machine', true, '/qn allusers="1" /norestart'],
    ['Example.App', 'msi', 'machine', true, '/qn ALLUSERS=1 /norestart'],
  ] as const)('handles stored MSI scope for %s (%s, row %s, entry %s)', async (id, type, scope, hasEntry, args) => {
    const row = catalog(hasEntry ? ['machine'] : [], 'x64', type);
    const url = 'https://example.com/setup.msi';
    getVersionInstallerInfoMock.mockResolvedValue({
      ...row, installer_url: url, installer_scope: scope, silent_args: args,
      installers: row.installers.map(entry => ({ ...entry, InstallerUrl: url, InstallerSwitches: undefined })),
    });
    const expected = id === 'Rakuten.Viber'
      ? { installScope: 'user', installCommand: 'msiexec /i "setup.msi" /qn /norestart ALLUSERS=""' }
      : { installScope: 'machine', installCommand: 'msiexec /i "setup.msi" ' + args };
    for (const saved of [undefined, 'machine']) {
      const result = await getLatestInstallerInfo({} as never, id, hasEntry ? 'x64' : undefined, saved);
      expect.soft(result).toMatchObject({ ok: true, info: expected });
    }
    expect(await buildDefaultDeploymentConfig({} as never, id, '2.0')).toMatchObject(expected);
  });

  function promoted(scope: string, architecture = 'x64') {
    const row = catalog([scope], architecture, 'exe');
    const entry = { ...row.installers[0], InstallerSwitches: undefined, InstallerSha256: 'a'.repeat(64) };
    const version = { ...row, installer_scope: scope, silent_args: '/row', installers: [entry] };
    getVersionInstallerInfoMock.mockResolvedValue(version);
    return version;
  }

  it.each([
    ['Logitech.Presentation', 'x86', 'machine', 'HKEY_LOCAL_MACHINE'],
    ['AppiumDevelopers.AppiumInspector', 'x64', 'user', 'HKEY_CURRENT_USER'],
  ])('keeps the promoted switch and run scope for %s', async (id, arch, scope, hive) => {
    promoted(scope, arch);
    const expected = { installScope: scope, installCommand: '"setup.exe" /row',
      uninstallCommand: 'REGISTRY_UNINSTALL:Example',
      detectionRules: [{ keyPath: expect.stringContaining(hive) }] };
    expect(await getLatestInstallerInfo({} as never, id, arch, scope)).toMatchObject({
      ok: true, info: { ...expected, silentSwitches: '/row' },
    });
    expect(await buildDefaultDeploymentConfig({} as never, id, '2.0')).toMatchObject({
      ...expected, architecture: arch,
    });
  });

  it.each(APPLICATION_PACKAGING_ADAPTERS.filter(a =>
    a.reviewedInstallerSelectionScope && a.reviewedInstallerSelectionScope !== a.requiredInstallScope
  ))('accepts both publisher and promoted labels for $wingetId', async adapter => {
    const { wingetId, requiredInstallScope, reviewedInstallerSelectionScope } = adapter;
    for (const label of [reviewedInstallerSelectionScope!, requiredInstallScope!]) {
      promoted(label);
      expect(await getLatestInstallerInfo({} as never, wingetId, 'x64')).toMatchObject({
        ok: true, info: { installScope: requiredInstallScope },
      });
      expect(await buildDefaultDeploymentConfig({} as never, wingetId, '2.0')).toMatchObject({
        installScope: requiredInstallScope,
      });
    }
  });

  it.each(['multiple', 'url', 'hash', 'scope', 'architecture', 'same scope'])('rejects invalid promotion: %s', async kind => {
    const id = kind === 'same scope' ? 'xAI.GrokBot' : 'Logitech.Presentation';
    const row = promoted('machine');
    const entry = row.installers[0];
    if (kind === 'multiple') row.installers.push(entry);
    if (kind === 'url') entry.InstallerUrl += '.other';
    if (kind === 'hash') entry.InstallerSha256 = 'b'.repeat(64);
    if (kind === 'scope') row.installer_scope = 'user';
    if (kind === 'architecture') entry.Architecture = 'arm64';
    expect(await getLatestInstallerInfo({} as never, id, 'x64')).toMatchObject({
      ok: false, failure: { reason: 'no_compatible_installer' },
    });
    expect(await buildDefaultDeploymentConfig({} as never, id, '2.0')).toBeNull();
  });

  it('respects an explicit architecture for promoted entries', async () => {
    promoted('machine', 'x86');
    expect(await getLatestInstallerInfo({} as never, 'Logitech.Presentation', 'x64')).toMatchObject({
      ok: false, failure: { reason: 'no_compatible_installer' },
    });
  });

  it('retains the promoted scope and switch without entries or a requested architecture', async () => {
    promoted('user').installers = [];
    const id = 'AppiumDevelopers.AppiumInspector';
    expect(await getLatestInstallerInfo({} as never, id)).toMatchObject({
      ok: true, info: { installScope: 'user', silentSwitches: '/row' },
    });
    expect(await buildDefaultDeploymentConfig({} as never, id, '2.0')).toMatchObject({
      installScope: 'user', installCommand: '"setup.exe" /row',
    });
  });

  it.each([
    ['VNGCorp.Zalo', 'x86', 'machine'],
    ['OWASP.ThreatDragon', 'x64', 'user'],
  ])('runs an unlabelled %s installer as user', async (id, arch, saved) => {
    const row = catalog([''], arch);
    getVersionInstallerInfoMock.mockResolvedValue({ ...row, installers: [{ ...row.installers[0], Scope: undefined }] });
    expect(await getLatestInstallerInfo({} as never, id, arch, saved)).toMatchObject({
      ok: true, info: { installScope: 'user', detectionRules: [{ keyPath: expect.stringMatching(/^HKEY_CURRENT_USER\\/) }] },
    });
  });

  it.each(['VNGCorp.Zalo', 'Example.App'])('preserves custom rules on older SQLite policies for %s', async wingetId => {
    const marker = { type: 'registry' as const, keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\' + wingetId.replace('.', '_'),
      valueName: 'Version', detectionType: 'version' as const, operator: 'greaterThanOrEqual' as const,
      detectionValue: '1.0', check32BitOn64System: false };
    const custom = { ...marker, keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Vendor' };
    const create = vi.fn().mockResolvedValue({ id: 'job' });
    const policy = { ...makePolicy({ architecture: 'x86', installScope: 'machine', detectionRules: [marker, custom] }),
      winget_id: wingetId, consecutive_failures: 0 };
    await runSqliteFixture(create, policy, {
      ...UPDATE_INFO, wingetId, currentIntuneAppId: null, uninstallCommand: 'remove.exe',
    }, { skipRateLimits: true, skipPriorDeploymentCheck: true, catalogDescriptions: new Map() });
    expect(create.mock.calls[0][0].install_scope).toBe('user');
    expect(create.mock.calls[0][0].detection_rules).toEqual([
      wingetId === 'Example.App' ? marker : { ...marker, detectionValue: '2.0.0',
        keyPath: marker.keyPath.replace('HKEY_LOCAL_MACHINE', 'HKEY_CURRENT_USER') }, custom,
    ]);
  });

  it('queues the x86 user entry for Logitech as a machine installation on SQLite', async () => {
    catalog(['user'], 'x86');
    const wingetId = 'Logitech.Presentation';
    const result = await getLatestInstallerInfo({} as never, wingetId, 'x86', 'machine');
    if (!result.ok) throw new Error(result.failure.message);
    expect(result.info).toMatchObject({
      installScope: 'machine', installCommand: '"setup.exe" /S', silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:Example',
      detectionRules: [{ keyPath: expect.stringMatching(/^HKEY_LOCAL_MACHINE\\/) }],
    });
    const create = vi.fn().mockResolvedValue({ id: 'job' });
    const policy = { ...makePolicy({ architecture: 'x86', installScope: 'machine', psadtConfig: DEFAULT_PSADT_CONFIG }),
      winget_id: wingetId, consecutive_failures: 0 };
    await runSqliteFixture(create, policy, {
      ...result.info, currentVersion: '1.0', currentIntuneAppId: null,
      installCommand: result.info.installCommand!, uninstallCommand: result.info.uninstallCommand!,
      installScope: result.info.installScope!,
    }, { skipRateLimits: true, skipPriorDeploymentCheck: true, catalogDescriptions: new Map() });
    expect(create.mock.calls[0][0]).toMatchObject({ install_scope: 'machine', architecture: 'x86',
      detection_rules: result.info.detectionRules });
  });

  it('clears the machine default on an unlabelled MSI with a reviewed user scope', async () => {
    const row = catalog([], 'x64', 'msi');
    getVersionInstallerInfoMock.mockResolvedValue({
      ...row, silent_args: '/qn ALLUSERS=1',
      installers: [{ Architecture: 'x64', InstallerType: 'msi', InstallerUrl: row.installer_url,
        InstallerSha256: row.installer_sha256 }],
    });
    expect(await getLatestInstallerInfo({} as never, 'xAI.GrokBot', 'x64', 'user')).toMatchObject({
      ok: true, info: { installScope: 'user', installCommand: expect.stringContaining('ALLUSERS=""') },
    });
  });

  it.each(['user', undefined])('runs the reviewed machine entry as user with scope %s', async scope => {
    catalog(['machine'], 'x64', 'msi');
    expect(await getLatestInstallerInfo({} as never, 'TedZyzsdy.NegativeEncoder', 'x64', scope)).toMatchObject({
      ok: true, info: { installScope: 'user', silentSwitches: '/qn',
        installCommand: expect.stringContaining('ALLUSERS=""'),
        detectionRules: [{ keyPath: expect.stringMatching(/^HKEY_CURRENT_USER\\/) }] },
    });
  });

  it('reports the searched manifest scope without falling back to machine', async () => {
    catalog(['machine']);
    expect(await getLatestInstallerInfo({} as never, 'Logitech.Presentation', 'x64', 'machine')).toMatchObject({
      ok: false, failure: { reason: 'no_compatible_installer', message: expect.stringContaining('user install scope') },
    });
  });

  it('builds user defaults from the current-user entry of the same file', async () => {
    const row = catalog(['machine', 'user']);
    getVersionInstallerInfoMock.mockResolvedValue({
      ...row, installer_scope: 'machine', silent_args: '/S /allusers',
      installers: [row.installers[0], { ...row.installers[1], InstallerSwitches: { Custom: '/currentuser' } }],
    });
    expect(await getLatestInstallerInfo({} as never, 'xAI.GrokBot', 'x64')).toMatchObject({
      ok: true, info: { installScope: 'user', silentSwitches: '/S /currentuser' },
    });
    expect(await buildDefaultDeploymentConfig({} as never, 'xAI.GrokBot', '2.0')).toMatchObject({
      installScope: 'user', installCommand: '"setup.exe" /S /currentuser',
      detectionRules: [{ keyPath: expect.stringMatching(/^HKEY_CURRENT_USER\\/) }],
    });
  });

  it('builds machine defaults from the reviewed user entry', async () => {
    catalog(['user']);
    expect(await buildDefaultDeploymentConfig({} as never, 'Logitech.Presentation', '2.0')).toMatchObject({
      installScope: 'machine', installCommand: '"setup.exe" /S',
      detectionRules: [{ keyPath: expect.stringMatching(/^HKEY_LOCAL_MACHINE\\/) }],
    });
  });

  it('rejects a default from the wrong manifest scope', async () => {
    catalog(['machine']);
    expect(await buildDefaultDeploymentConfig({} as never, 'xAI.GrokBot', '2.0')).toBeNull();
    const db = { uploadHistory: { getLatest: vi.fn().mockResolvedValue(null) } };
    expect(await buildDeploymentConfigFromAdapter(db as never, {
      userId: 'u1', tenantId: 't1', wingetId: 'xAI.GrokBot', latestVersion: '2.0',
    })).toMatchObject({ status: 'unavailable', failure: {
      reason: 'no_compatible_installer', message: expect.stringContaining('user install scope'),
    } });
  });

  it('preserves all defaults for an app without a scope rule', async () => {
    catalog(['user', 'machine']);
    expect(await buildDefaultDeploymentConfig({} as never, 'Example.App', '2.0')).toEqual({
      displayName: 'Example', publisher: 'Vendor', architecture: 'x64', installerType: 'nullsoft',
      installScope: 'machine', installCommand: '"setup.exe" /S /allusers', uninstallCommand: 'REGISTRY_UNINSTALL:Example',
      detectionRules: [{ type: 'registry', keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\Example_App',
        valueName: 'Version', check32BitOn64System: false, detectionType: 'version',
        operator: 'greaterThanOrEqual', detectionValue: '2.0' }],
      assignments: [], categories: [], forceCreateNewApp: true,
    });
  });
});

describe('AutoUpdateTrigger psadtConfig handling', () => {
  it.each([{ latestVersion: '125' }, { latestVersion: '2024a' }, { nestedInstallerType: 'portable' }])(
    'skips unsupported uninstall detection in both update paths %j', async overrides => {
      const policy = { ...makePolicy({ displayName: 'Test App',
        psadtConfig: { ...DEFAULT_PSADT_CONFIG, uninstallRegistryDetection: true } }), consecutive_failures: 0 };
      const trigger = makeTrigger(createSupabaseMock({}));
      Object.assign(trigger, { verifyTenantConsent: async () => true, ensureCurrentPackageDefaults: async () => undefined });
      const info = { ...UPDATE_INFO, ...overrides, currentIntuneAppId: 'original', uninstallCommand: 'remove' };
      const options = { skipRateLimits: true, skipPriorDeploymentCheck: true };
      const sqlite = await triggerSqliteAutoUpdate({ jobs: { getApprovalFailures: getApprovalFailuresMock } } as never, policy, info, options);
      const hosted = await trigger.triggerAutoUpdate(policy, info, options);
      for (const result of [sqlite, hosted]) {
        expect(result).toMatchObject({ skipped: true, code: 'UNINSTALL_DETECTION_INVALID', skipReason: expect.stringMatching(/uninstall registry/i) });
      }
    });

  describe.each(['hosted', 'sqlite'])('Unity Hub updates via %s', backend => {
    it.each([
      'install command', 'uninstall command', 'custom switches', 'registry',
      'generated', 'missing commands', 'already msix', 'ordinary app', 'legacy version',
    ])('handles %s', async mode => {
      const wingetId = mode === 'ordinary app' ? 'Other.App' : 'Unity.UnityHub';
      const legacy = mode === 'legacy version';
      const saved = mode === 'already msix' ? 'msix' : 'nullsoft';
      const defaults = '"UnityHubSetup-3.22.6-x64.exe" /S';
      const custom = defaults + ' /D=C:\\Unity';
      const overrides = mode === 'registry' ? { uninstallRegistryDetection: true }
        : mode === 'uninstall command' ? { uninstallCommand: 'remove.exe /quiet' }
        : ['generated', 'custom switches', 'missing commands'].includes(mode) ? {}
        : { installCommand: saved === 'msix' ? 'custom.ps1' : custom };
      const policy = { ...makePolicy({
        displayName: 'Hub', installerType: saved, installScope: 'machine',
        installCommand: mode === 'custom switches' ? custom : defaults,
        uninstallCommand: 'REGISTRY_UNINSTALL:Hub', detectionRules: [],
        psadtConfig: { ...DEFAULT_PSADT_CONFIG, ...overrides },
      }), winget_id: wingetId, consecutive_failures: 0 };
      const info = {
        wingetId, displayName: 'Hub', currentVersion: '3.22.6', currentIntuneAppId: null,
        latestVersion: legacy ? '3.22.7' : '4.0.4', installerType: legacy ? 'nullsoft' : 'msix',
        installerUrl: legacy ? 'https://example.test/hub.exe' : 'https://example.test/hub.msix',
        installerSha256: 'A'.repeat(64), installScope: 'machine' as const,
        installCommand: mode === 'missing commands' ? '' : legacy ? '"hub.exe" /S' : 'Add-AppxPackage -Path "hub.msix"',
        uninstallCommand: legacy ? 'REGISTRY_UNINSTALL:Hub' : 'MSIX_UNINSTALL:UnityTechnologies.UnityHub',
      };
      const create = vi.fn().mockResolvedValue({ id: 'job' });
      const trigger = makeTrigger(createSupabaseMock({
        packaging_jobs: { insertSpy: create, singleResult: { data: { id: 'job' }, error: null } },
      }));
      Object.assign(trigger, { verifyTenantConsent: async () => true,
        createHistoryRecord: async () => ({ id: 'history' }) });
      const options = { skipRateLimits: true, skipPriorDeploymentCheck: true, catalogDescriptions: new Map() };
      const result = backend === 'sqlite' ? await runSqliteFixture(create, policy, info, options)
        : await trigger.triggerAutoUpdate(policy, info, options);
      if (mode === 'missing commands') {
        expect(result).toMatchObject({ skipped: true, code: 'PACKAGE_UNAVAILABLE' });
        expect(create).not.toHaveBeenCalled();
        expect(ensureQaDemandMock).not.toHaveBeenCalled();
        return;
      }
      if (['install command', 'uninstall command', 'custom switches', 'registry'].includes(mode)) {
        const registry = mode === 'registry';
        expect(result).toMatchObject({ skipped: true,
          code: registry ? 'UNINSTALL_DETECTION_INVALID' : 'INSTALLER_OVERRIDE_UNSUPPORTED',
          skipReason: expect.stringMatching(registry ? /Unity Hub MSIX.*turn off.*uninstall registry.*deploy again/i
            : mode === 'uninstall command' ? /Remove the uninstall command and deploy again/
            : /Remove the install command and deploy again/) });
        expect(create).not.toHaveBeenCalled();
        expect(ensureQaDemandMock).not.toHaveBeenCalled();
        return;
      }
      expect(result).toMatchObject({ success: true });
      expect(create.mock.calls[0][0]).toMatchObject({ install_command: info.installCommand,
        uninstall_command: info.uninstallCommand, package_config: { psadtConfig: overrides } });
      if (backend === 'hosted' && mode === 'generated') {
        expect(JSON.stringify(ensureQaDemandMock.mock.calls[0][1])).not.toContain('/S');
      }
    });
  });

  it('queues SQLite uninstall detection with the current manifest version and scope', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'job' });
    const policy = { ...makePolicy({ displayName: 'Test App', installScope: 'machine',
      psadtConfig: { ...DEFAULT_PSADT_CONFIG, uninstallRegistryDetection: true } }), consecutive_failures: 0 };
    const info = { ...UPDATE_INFO, currentIntuneAppId: null, uninstallCommand: 'remove',
      appsAndFeaturesEntries: [{ DisplayVersion: '2.0.7150.0' }] };
    const result = await runSqliteFixture(create, policy, info,
      { skipRateLimits: true, skipPriorDeploymentCheck: true, catalogDescriptions: new Map() });
    expect(result).toMatchObject({ success: true });
    const job = create.mock.calls[0][0];
    expect(job.detection_rules[0].scriptContent).toContain("[version]'2.0.7150.0'");
    expect(job.detection_rules[0].scriptContent).toContain('HKCU:');
    expect(job.package_config.psadtConfig.detectionRules).toEqual(job.detection_rules);
  });

  it.each([false, true])('dispatches saved settings without legacy groups or carry-over (populated: %s)', async populated => {
    const insert = vi.fn();
    const trigger = makeTrigger(createSupabaseMock({
      packaging_jobs: { insertSpy: insert, singleResult: { data: { id: 'policy-job' }, error: null } },
    }));
    const assignments = populated ? [{ type: 'allUsers' as const, intent: 'required' as const }] : [];
    const policy = makePolicy({ assignments, assignmentsSource: 'settings',
      assignedGroups: [{ groupId: 'legacy', groupName: 'Legacy', assignmentType: 'required' }],
      assignmentMigration: { carryOverAssignments: true, removeAssignmentsFromPreviousApp: false } });
    await trigger['createPackagingJob'](policy, { ...UPDATE_INFO, currentIntuneAppId: 'previous' }, 'history');
    const config = insert.mock.calls[0][0].package_config;
    expect(config.assignments).toEqual(assignments);
    expect(config.assignmentMigration.carryOverAssignments).toBe(false);
    expect(config.assignedGroups).toBeUndefined();
    expect(config.assignmentsSource).toBe('settings');
  });

  it.each([true, false])('keeps exclusion-only assignments (settings marker: %s)', async marked => {
    const { parsePackageAssignments } = await import('@/lib/update-policies/build-deployment-config');
    const insert = vi.fn();
    const trigger = makeTrigger(createSupabaseMock({
      packaging_jobs: { insertSpy: insert, singleResult: { data: { id: 'job' }, error: null } },
    }));
    const saved = [{ type: 'exclusionGroup', intent: 'required', groupId: 'excluded' }];
    const policy = makePolicy({ assignments: parsePackageAssignments({ assignments: saved }), assignmentsSource: marked ? 'settings' : undefined,
      assignmentMigration: { carryOverAssignments: true, removeAssignmentsFromPreviousApp: false } });
    await trigger['createPackagingJob'](policy, { ...UPDATE_INFO, currentIntuneAppId: 'previous' }, 'history');
    expect(insert.mock.calls[0][0].package_config).toMatchObject({
      assignments: saved,
    });
    const config = insert.mock.calls[0][0].package_config;
    expect(config.assignmentsSource).not.toBe('carryOver');
    if (marked) expect(config.assignmentMigration.carryOverAssignments).toBe(false);
  });

  it('keeps explicit policy assignments with carry over enabled', async () => {
    const insert = vi.fn();
    const trigger = makeTrigger(createSupabaseMock({
      packaging_jobs: { insertSpy: insert, singleResult: { data: { id: 'policy-job' }, error: null } },
    }));
    const policy = makePolicy({ assignments: [{ type: 'allUsers', intent: 'available' }],
      assignmentMigration: { carryOverAssignments: true, removeAssignmentsFromPreviousApp: false } });
    await trigger['createPackagingJob'](policy, { ...UPDATE_INFO, currentIntuneAppId: 'previous' }, 'history');
    const config = insert.mock.calls[0][0].package_config;
    expect(config.assignments).toEqual(policy.deployment_config.assignments);
    expect(config).not.toHaveProperty('assignmentsSource');
  });

  it.each([true, false])('persists the manual carry-over snapshot before dispatch: %s', async carryOverAssignments => {
    const insert = vi.fn();
    const trigger = makeTrigger(createSupabaseMock({
      packaging_jobs: { insertSpy: insert, singleResult: { data: { id: 'snapshot-job' }, error: null } },
    }));
    const policy = makePolicy({ assignmentMigration: {
      carryOverAssignments: !carryOverAssignments, removeAssignmentsFromPreviousApp: false,
    } });
    await trigger['createPackagingJob'](policy, { ...UPDATE_INFO, currentIntuneAppId: 'previous' }, 'snapshot-history', undefined, false, {
      carryOverAssignments, removeAssignmentsFromPreviousApp: false,
    });
    expect(insert.mock.calls[0][0].package_config.assignmentMigration).toEqual({
      carryOverAssignments, removeAssignmentsFromPreviousApp: false,
    });
    const config = insert.mock.calls[0][0].package_config;
    expect(config.assignments).toEqual([]);
    expect(config.assignmentsSource).toBe(carryOverAssignments ? 'carryOver' : undefined);
    expect(policy.deployment_config.assignmentMigration?.carryOverAssignments).toBe(!carryOverAssignments);
  });
  it.each([true, false])('routes passed cron work through QA resume while preserving the manual default: %s', async admitViaQaResume => {
    const insert = vi.fn();
    const trigger = makeTrigger(createSupabaseMock({
      packaging_jobs: { insertSpy: insert, singleResult: { data: { id: 'synthetic-job' }, error: null } },
    }));
    await trigger['createPackagingJob'](makePolicy({ displayName: 'Synthetic App', architecture: 'x64' }), UPDATE_INFO, 'synthetic-history', {
      state: 'passed', candidateId: null,
      identity: { executionProfileSha256: 'A'.repeat(64), presentationProfileSha256: 'B'.repeat(64) },
    }, admitViaQaResume);
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({
      status: admitViaQaResume ? 'awaiting_qa' : 'queued',
      status_message: 'Installation test passed; preparing deployment',
      execution_profile_sha256: 'A'.repeat(64), is_auto_update: true,
    }));
    expect(insert.mock.calls[0][0].qa_completed_at).not.toBeNull();
  });
  it('holds fixed rules before any database, QA or rate limit work, including manual bypass options', async () => {
    const supabase = createSupabaseMock({});
    const config = zoomConfigForTrigger();
    config.psadtConfig = { ...DEFAULT_PSADT_CONFIG, customDetection: true, detectionRules: config.detectionRules };
    const policy = makePolicy(config);
    policy.consecutive_failures = 0;
    const before = JSON.stringify(policy);
    const result = await makeTrigger(supabase).triggerAutoUpdate(policy, UPDATE_INFO, { skipRateLimits: true, skipPriorDeploymentCheck: true });
    expect(result).toEqual({ success: false, skipped: true, skipReason: 'Custom detection rules are fixed. Deploy 2.0.0 from the catalog with updated rules.' });
    expect(supabase.from).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
    expect(JSON.stringify(policy)).toBe(before);
  });
  it.each(['canonical', 'submitted', 'historical'])('blocks a mixed case curated approval checkpoint stored under the %s ID', async storedCase => {
    const canonical = CURATED_APPS[0].packageId;
    const submitted = canonical.toUpperCase();
    expect(submitted).not.toBe(canonical);
    const storedId = storedCase === 'canonical' ? canonical : storedCase === 'submitted' ? submitted : canonical.toLowerCase();
    const insert = vi.fn();
    const trigger = makeTrigger(createSupabaseMock({ auto_update_history: { insertSpy: insert }, packaging_jobs: { insertSpy: insert } }));
    (trigger as unknown as { verifyTenantConsent: unknown }).verifyTenantConsent = vi.fn().mockResolvedValue(true);
    getApprovalFailuresMock.mockImplementation(async (_tenant: string, id: string) => typeof id === 'string' && id.toLowerCase() === storedId.toLowerCase() ? [{
      tenant_id: 'tenant-1', winget_id: storedId, status: 'failed',
      error_code: 'INTUNE_APPROVAL_REQUIRED', error_details: null,
    }] : []);
    const result = await trigger.triggerAutoUpdate({ ...makePolicy({ displayName: 'App', psadtConfig: DEFAULT_PSADT_CONFIG }), consecutive_failures: 0 },
      { ...UPDATE_INFO, wingetId: submitted, sourceType: 'curated' }, { skipRateLimits: true, skipPriorDeploymentCheck: true });
    expect(result).toMatchObject({ success: false, skipped: true, code: 'INTUNE_APPROVAL_PENDING' });
    expect(getApprovalFailuresMock).toHaveBeenCalledExactlyOnceWith('tenant-1', canonical, undefined);
    expect(defaultApprovalFailuresMock).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
  });

  it('reads Supabase checkpoints even when database mode selects SQLite', async () => {
    vi.stubEnv('DATABASE_MODE', 'sqlite');
    try {
      const insert = vi.fn();
      const trigger = makeTrigger(createSupabaseMock({ packaging_jobs: { insertSpy: insert } }));
      (trigger as unknown as { verifyTenantConsent: unknown }).verifyTenantConsent = vi.fn().mockResolvedValue(true);
      getApprovalFailuresMock.mockResolvedValue([{ tenant_id: 'tenant-1', winget_id: 'Test.App',
        status: 'failed', error_category: 'approval', error_details: null }]);
      const result = await trigger.triggerAutoUpdate({ ...makePolicy({ psadtConfig: DEFAULT_PSADT_CONFIG }), consecutive_failures: 0 },
        UPDATE_INFO, { skipRateLimits: true, skipPriorDeploymentCheck: true });
      expect(result.code).toBe('INTUNE_APPROVAL_PENDING');
      expect(getApprovalFailuresMock).toHaveBeenCalledExactlyOnceWith('tenant-1', 'Test.App', undefined);
      expect(defaultApprovalFailuresMock).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
      expect(ensureQaDemandMock).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it('checks curated rate limits before either approval ID', async () => {
    const insert = vi.fn();
    const trigger = makeTrigger(createSupabaseMock({ auto_update_history: { insertSpy: insert }, packaging_jobs: { insertSpy: insert } }));
    (trigger as unknown as { checkRateLimits: unknown }).checkRateLimits = vi.fn().mockResolvedValue({
      allowed: false, code: 'RATE_LIMIT_UNVERIFIED', reason: 'Synthetic rate count failure',
    });
    const result = await trigger.triggerAutoUpdate({ ...makePolicy({ displayName: 'App', psadtConfig: DEFAULT_PSADT_CONFIG }), consecutive_failures: 0 },
      { ...UPDATE_INFO, wingetId: CURATED_APPS[0].packageId.toUpperCase() }, { skipPriorDeploymentCheck: true });
    expect(result.code).toBe('RATE_LIMIT_UNVERIFIED');
    expect(getApprovalFailuresMock).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
  });

  it.each([true, false])('keeps approval and rate limit failures separate before writes (rate allowed %s)', async allowed => {
    const insert = vi.fn();
    const trigger = makeTrigger(createSupabaseMock({ auto_update_history: { insertSpy: insert }, packaging_jobs: { insertSpy: insert } }));
    const rate = vi.fn().mockResolvedValue(allowed ? { allowed: true } : {
      allowed: false, code: 'RATE_LIMIT_UNVERIFIED', reason: 'Synthetic rate count read failure',
    });
    (trigger as unknown as { checkRateLimits: unknown }).checkRateLimits = rate;
    (trigger as unknown as { verifyTenantConsent: unknown }).verifyTenantConsent = vi.fn().mockResolvedValue(true);
    getApprovalFailuresMock.mockResolvedValue([{ tenant_id: 'tenant-1', winget_id: 'Test.App',
      status: 'failed', error_code: 'INTUNE_APPROVAL_REQUIRED', error_details: null }]);

    const result = await trigger.triggerAutoUpdate({ ...makePolicy({ displayName: 'App', psadtConfig: DEFAULT_PSADT_CONFIG }), consecutive_failures: 0 }, UPDATE_INFO,
      { skipPriorDeploymentCheck: true });

    expect(result).toMatchObject({ success: false, skipped: true,
      code: allowed ? 'INTUNE_APPROVAL_PENDING' : 'RATE_LIMIT_UNVERIFIED' });
    expect(rate).toHaveBeenCalledOnce();
    if (!allowed) expect(getApprovalFailuresMock).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
  });

  it('skips unresolved approvals before history, jobs or QA demand even with manual bypass flags', async () => {
    const insert = vi.fn();
    const supabase = createSupabaseMock({ auto_update_history: { insertSpy: insert }, packaging_jobs: { insertSpy: insert } });
    const trigger = makeTrigger(supabase);
    (trigger as unknown as { verifyTenantConsent: unknown }).verifyTenantConsent = vi.fn().mockResolvedValue(true);
    getApprovalFailuresMock.mockResolvedValue([{ tenant_id: 'tenant-1', winget_id: 'Test.App',
      status: 'failed', error_code: 'INTUNE_APPROVAL_REQUIRED', error_details: null }]);
    const result = await trigger.triggerAutoUpdate({ ...makePolicy({ displayName: 'App', psadtConfig: DEFAULT_PSADT_CONFIG }), consecutive_failures: 0 }, UPDATE_INFO,
      { skipRateLimits: true, skipPriorDeploymentCheck: true });
    expect(result).toMatchObject({ success: false, skipped: true, code: 'INTUNE_APPROVAL_PENDING' });
    expect(getApprovalFailuresMock).toHaveBeenCalledExactlyOnceWith('tenant-1', 'Test.App', undefined);
    expect(insert).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    getApprovalFailuresMock.mockResolvedValue([]);
    getQaResultMock.mockResolvedValue(null);
    getAppForInstallerMock.mockReset();
    getVersionInstallerInfoMock.mockReset();
    ensureQaDemandMock.mockResolvedValue({
      state: 'waiting',
      candidateId: 'candidate-1',
      identity: {
        executionProfileSha256: 'B'.repeat(64),
        presentationProfileSha256: 'D'.repeat(64),
      },
    });
  });

  it('22-23 G skips a blocked policy without writes and starts it on the next run after release', async () => {
    ensureQaDemandMock.mockResolvedValueOnce({ state: 'failed', candidateId: null,
      failureSummary: 'This app version is not available for automated deployment.', identity: {} });
    const trigger = makeTrigger(createSupabaseMock({}));
    const policy = makePolicy({ displayName: 'Synthetic App', architecture: 'x64' });
    policy.original_upload_history_id = 'prior-upload';
    policy.consecutive_failures = 0;
    vi.spyOn(trigger as never, 'verifyTenantConsent' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensurePsadtConfig' as never).mockResolvedValue(true as never);
    const history = vi.spyOn(trigger as never, 'createHistoryRecord' as never).mockResolvedValue({ id: 'history' } as never);
    const job = vi.spyOn(trigger as never, 'createPackagingJob' as never).mockResolvedValue({ id: 'job' } as never);
    const run = () => trigger.triggerAutoUpdate(policy, UPDATE_INFO, { skipRateLimits: true });
    expect(await run()).toMatchObject({ skipped: true, code: 'VERSION_UNAVAILABLE' });
    expect(history).not.toHaveBeenCalled();
    expect(job).not.toHaveBeenCalled();
    expect(policy.consecutive_failures).toBe(0);
    expect(await run()).toMatchObject({ success: true, packagingJobId: 'job' });
    expect(job).toHaveBeenCalledOnce();
  });

  it('builds the current version command from normalized WinGet switches', async () => {
    getAppForInstallerMock.mockResolvedValue({
      latest_version: '8.1.4087.62',
      name: 'Vivaldi',
    });
    getVersionInstallerInfoMock.mockResolvedValue({
      installer_url: 'https://example.com/Vivaldi.8.1.4087.62.x64.exe',
      installer_sha256: 'A'.repeat(64),
      installer_type: 'exe',
      installer_scope: 'user',
      silent_args: '--vivaldi-silent --do-not-launch-chrome',
      installers: [{
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/Vivaldi.8.1.4087.62.x64.exe',
        InstallerSha256: 'A'.repeat(64),
        InstallerType: 'exe',
        Scope: 'user',
        InstallerSwitches: {
          Custom: '--do-not-launch-chrome',
        },
      }],
    });

    const result = await getLatestInstallerInfo({} as never, 'Vivaldi.Vivaldi', 'x64');

    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error('Expected installer resolution to succeed');
    expect(result.info).toMatchObject({
      installCommand: '"Vivaldi.8.1.4087.62.x64.exe" --vivaldi-silent --do-not-launch-chrome',
      uninstallCommand: 'REGISTRY_UNINSTALL:Vivaldi',
      silentSwitches: '--vivaldi-silent --do-not-launch-chrome',
      installScope: 'user',
      detectionRules: [expect.objectContaining({
        type: 'registry',
        detectionValue: '8.1.4087.62',
        keyPath: 'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\Vivaldi_Vivaldi',
      })],
    });
  });

  it('does not inherit another installer family silent switch for a machine MSI', async () => {
    getAppForInstallerMock.mockResolvedValue({ latest_version: '1.0', name: 'Mixed Installer' });
    getVersionInstallerInfoMock.mockResolvedValue({
      installer_url: 'https://example.invalid/setup.exe',
      installer_sha256: 'A'.repeat(64),
      installer_type: 'nullsoft',
      silent_args: '/S',
      installers: [
        {
          Architecture: 'x64',
          InstallerType: 'nullsoft',
          InstallerUrl: 'https://example.invalid/setup.exe',
          InstallerSha256: 'A'.repeat(64),
        },
        {
          Architecture: 'x64',
          InstallerType: 'wix',
          Scope: 'machine',
          InstallerUrl: 'https://example.invalid/setup.msi',
          InstallerSha256: 'B'.repeat(64),
          InstallerSwitches: { InstallLocation: 'INSTALLDIR="<INSTALLPATH>"' },
        },
      ],
    });

    const result = await getLatestInstallerInfo({} as never, 'Example.MixedInstaller', 'x64', 'machine');

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected machine MSI resolution');
    expect(result.info.installerType).toBe('wix');
    expect(result.info.silentSwitches).toBe('/qn /norestart ALLUSERS=1');
    expect(result.info.installCommand).not.toMatch(/(^|\s)\/S(\s|$)/i);
  });

  it('selects the stored deployment scope when a release has user and machine variants', async () => {
    getAppForInstallerMock.mockResolvedValue({
      latest_version: '134.0.5954.46',
      name: 'Opera Browser',
    });
    getVersionInstallerInfoMock.mockResolvedValue({
      installer_url: 'https://example.com/opera.exe',
      installer_sha256: 'A'.repeat(64),
      installer_type: 'exe',
      installers: [
        {
          Architecture: 'x64',
          InstallerUrl: 'https://example.com/opera.exe',
          InstallerSha256: 'A'.repeat(64),
          InstallerType: 'exe',
          Scope: 'user',
          InstallerSwitches: { Silent: '/silent /allusers=0' },
        },
        {
          Architecture: 'x64',
          InstallerUrl: 'https://example.com/opera.exe',
          InstallerSha256: 'A'.repeat(64),
          InstallerType: 'exe',
          Scope: 'machine',
          InstallerSwitches: { Silent: '/silent /allusers=1' },
        },
      ],
    });

    const machine = await getLatestInstallerInfo(
      {} as never,
      'Opera.Opera',
      'x64',
      'machine'
    );
    const user = await getLatestInstallerInfo(
      {} as never,
      'Opera.Opera',
      'x64',
      'user'
    );

    expect(await getLatestInstallerInfo({} as never, 'Opera.Opera', 'x64')).toEqual(machine);
    expect(machine).toMatchObject({ ok: true });
    if (!machine.ok) throw new Error('Expected machine installer resolution to succeed');
    expect(machine.info).toMatchObject({
      installScope: 'machine',
      silentSwitches: '/silent /allusers=1',
    });
    expect(user).toMatchObject({ ok: true });
    if (!user.ok) throw new Error('Expected user installer resolution to succeed');
    expect(user.info).toMatchObject({
      installScope: 'user',
      silentSwitches: '/silent /allusers=0',
    });
  });

  it('reports when the app is not in the catalog', async () => {
    getAppForInstallerMock.mockResolvedValue(null);

    const result = await getLatestInstallerInfo({} as never, 'Missing.App');

    expect(result).toMatchObject({
      ok: false,
      failure: { reason: 'app_not_in_catalog' },
    });
    if (result.ok) throw new Error('Expected installer resolution to fail');
    expect(result.failure.message).toContain('Missing.App');
  });

  it('reports when the catalog has no latest version', async () => {
    getAppForInstallerMock.mockResolvedValue({ name: 'Test App', latest_version: null });

    const result = await getLatestInstallerInfo({} as never, 'Test.App');

    expect(result).toMatchObject({
      ok: false,
      failure: { reason: 'version_record_missing' },
    });
    if (result.ok) throw new Error('Expected installer resolution to fail');
    expect(result.failure.message).toContain('Test.App');
  });

  it('reports when the latest version manifest has not been synced', async () => {
    getAppForInstallerMock.mockResolvedValue({ name: 'Test App', latest_version: '2.0.0' });
    getVersionInstallerInfoMock.mockResolvedValue(null);

    const result = await getLatestInstallerInfo({} as never, 'Test.App');

    expect(result).toMatchObject({
      ok: false,
      failure: { reason: 'version_record_missing' },
    });
    if (result.ok) throw new Error('Expected installer resolution to fail');
    expect(result.failure.message).toContain('Test.App');
  });

  it('reports missing per-architecture installer metadata', async () => {
    getAppForInstallerMock.mockResolvedValue({ name: 'Test App', latest_version: '2.0.0' });
    getVersionInstallerInfoMock.mockResolvedValue({
      installer_url: 'https://example.com/setup.exe',
      installer_sha256: 'A'.repeat(64),
      installer_type: 'exe',
      installers: [],
    });

    const result = await getLatestInstallerInfo({} as never, 'Test.App', 'x64');

    expect(result).toMatchObject({
      ok: false,
      failure: { reason: 'installer_metadata_missing' },
    });
    if (result.ok) throw new Error('Expected installer resolution to fail');
    expect(result.failure.message).toContain('Test.App');
  });

  it('reports when no installer matches architecture and scope', async () => {
    getAppForInstallerMock.mockResolvedValue({ name: 'Test App', latest_version: '2.0.0' });
    getVersionInstallerInfoMock.mockResolvedValue({
      installer_url: 'https://example.com/setup.exe',
      installer_sha256: 'A'.repeat(64),
      installer_type: 'exe',
      installers: [{
        Architecture: 'arm64',
        Scope: 'user',
        InstallerUrl: 'https://example.com/setup.exe',
        InstallerSha256: 'A'.repeat(64),
      }],
    });

    const result = await getLatestInstallerInfo(
      {} as never,
      'Test.App',
      'x64',
      'machine'
    );

    expect(result).toMatchObject({
      ok: false,
      failure: { reason: 'no_compatible_installer' },
    });
    if (result.ok) throw new Error('Expected installer resolution to fail');
    expect(result.failure.message).toContain('Test.App');
    expect(result.failure.message).toContain('x64');
    expect(result.failure.message).toContain('machine install scope');
  });

  it('reports a missing installer URL', async () => {
    getAppForInstallerMock.mockResolvedValue({ name: 'Test App', latest_version: '2.0.0' });
    getVersionInstallerInfoMock.mockResolvedValue({
      installer_url: null,
      installer_sha256: 'A'.repeat(64),
      installer_type: 'exe',
    });

    const result = await getLatestInstallerInfo({} as never, 'Test.App');

    expect(result).toMatchObject({
      ok: false,
      failure: { reason: 'installer_url_missing' },
    });
    if (result.ok) throw new Error('Expected installer resolution to fail');
    expect(result.failure.message).toContain('Test.App');
  });

  it('reports a missing or invalid installer hash', async () => {
    getAppForInstallerMock.mockResolvedValue({ name: 'Test App', latest_version: '2.0.0' });
    getVersionInstallerInfoMock.mockResolvedValue({
      installer_url: 'https://example.com/setup.exe',
      installer_sha256: 'not-a-sha256',
      installer_type: 'exe',
    });

    const result = await getLatestInstallerInfo({} as never, 'Test.App');

    expect(result).toMatchObject({
      ok: false,
      failure: { reason: 'installer_hash_invalid' },
    });
    if (result.ok) throw new Error('Expected installer resolution to fail');
    expect(result.failure.message).toContain('Test.App');
  });

  it('records a current QA failure as a safety skip before creating history or a job', async () => {
    const failedPackageResult = {
      winget_id: 'Test.App',
      display_name: 'Test App',
      publisher: 'Test',
      tested_version: '2.0.0',
      architecture: 'x64',
      outcome: 'Failed',
      installer_sha256: 'A'.repeat(64),
      tested_at_utc: '2026-08-07T12:00:00Z',
      overall_duration_seconds: 30,
      installer_type: 'zip',
      install_command: 'setup.exe /S',
      uninstall_command: 'setup.exe /uninstall',
      detection: { type: 'fileVersion', path: 'C:\\Test\\app.exe', minimumVersion: '2.0.0' },
      phase_results: {
        install: { exitCode: 0, durationSeconds: 1, timedOut: false },
        detectionAfterInstall: { exitCode: 0, durationSeconds: 1, timedOut: false },
        uninstall: { exitCode: 1605, durationSeconds: 1, timedOut: false },
        detectionAfterUninstall: null,
      },
      changes: null,
      relevant_event_count: 0,
      environment: null,
      effective_configuration: null,
      qa_schema_version: 1,
      synced_at: '2026-08-07T12:01:00Z',
      test_level: 'psadt-package',
      package_profile_sha256: 'B'.repeat(64),
      psadt_version: '4.1.8',
      psadt_template_sha256: 'C'.repeat(64),
      psadt_config_sha256: 'D'.repeat(64),
      detection_rules_sha256: 'E'.repeat(64),
      packager_commit: 'f'.repeat(40),
      package_content_sha256: 'F'.repeat(64),
    } satisfies QaResultRow;
    getQaResultMock.mockResolvedValue(failedPackageResult);
    ensureQaDemandMock.mockResolvedValue({
      state: 'failed',
      candidateId: null,
      failureSummary: 'The isolated installation test failed.',
      identity: {
        executionProfileSha256: 'B'.repeat(64),
        presentationProfileSha256: 'D'.repeat(64),
      },
    });

    const supabase = createSupabaseMock({});
    const trigger = makeTrigger(supabase);
    const policy = makePolicy({
      displayName: 'Test App',
      architecture: 'x64',
    });
    policy.original_upload_history_id = 'prior-upload';
    policy.consecutive_failures = 0;
    vi.spyOn(trigger as never, 'verifyTenantConsent' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensurePsadtConfig' as never).mockResolvedValue(true as never);
    const createHistorySpy = vi.spyOn(trigger as never, 'createHistoryRecord' as never);

    const result = await trigger.triggerAutoUpdate(policy, UPDATE_INFO, { skipRateLimits: true });

    expect(result).toMatchObject({
      success: false,
      skipped: true,
      code: 'QA_FAILED_CURRENT_VERSION',
    });
    expect(result.skipReason).toBe('The isolated installation test failed.');
    expect(createHistorySpy).not.toHaveBeenCalled();
    expect(ensureQaDemandMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['arm64', null, 'ARCHITECTURE_UNAVAILABLE'],
    ['x64', null, 'QA_FAILED_CURRENT_VERSION'],
    ['arm64', 'synthetic-candidate', 'QA_FAILED_CURRENT_VERSION'],
  ])('classifies a no-test refusal for %s with candidate %s', async (architecture, candidateId, code) => {
    const summary = 'This app is not currently available for deployment.';
    ensureQaDemandMock.mockResolvedValue({ state: 'failed', candidateId, failureSummary: summary,
      identity: { executionProfileSha256: 'B'.repeat(64), presentationProfileSha256: 'D'.repeat(64) } });
    const trigger = makeTrigger(createSupabaseMock({}));
    const policy = makePolicy({ displayName: 'Synthetic App', architecture });
    policy.original_upload_history_id = 'prior-upload';
    policy.consecutive_failures = 0;
    vi.spyOn(trigger as never, 'verifyTenantConsent' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensurePsadtConfig' as never).mockResolvedValue(true as never);
    const history = vi.spyOn(trigger as never, 'createHistoryRecord' as never);
    const result = await trigger.triggerAutoUpdate(policy, UPDATE_INFO, { skipRateLimits: true });
    expect(result).toMatchObject({ success: false, skipped: true, code, skipReason: summary });
    expect(history).not.toHaveBeenCalled();
  });

  it.each([
    ['This app version is not available for automated deployment.', null, 'VERSION_UNAVAILABLE'],
    ['This app is not available for automated deployment.', null, 'PACKAGE_UNAVAILABLE'],
    ['This app version is not available for automated deployment.', 'synthetic-candidate', 'QA_FAILED_CURRENT_VERSION'],
    ['This app is not available for automated deployment.', 'synthetic-candidate', 'QA_FAILED_CURRENT_VERSION'],
    ['Unknown refusal', null, 'QA_FAILED_CURRENT_VERSION'],
  ])('classifies availability %s with candidate %s', async (summary, candidateId, code) => {
    ensureQaDemandMock.mockResolvedValue({ state: 'failed', candidateId, failureSummary: summary,
      identity: { executionProfileSha256: 'B'.repeat(64), presentationProfileSha256: 'D'.repeat(64) } });
    const trigger = makeTrigger(createSupabaseMock({}));
    const policy = makePolicy({ displayName: 'Synthetic App', architecture: 'x64' });
    policy.original_upload_history_id = 'prior-upload';
    policy.consecutive_failures = 0;
    vi.spyOn(trigger as never, 'verifyTenantConsent' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensurePsadtConfig' as never).mockResolvedValue(true as never);
    const history = vi.spyOn(trigger as never, 'createHistoryRecord' as never);
    const result = await trigger.triggerAutoUpdate(policy, UPDATE_INFO, { skipRateLimits: true });
    expect(result).toMatchObject({ success: false, skipped: true, code, skipReason: summary });
    expect(history).not.toHaveBeenCalled();
  });
  it.each(['The uninstall step failed.', '', '   '])('persists both failure fields in the auto-update job writer: %s', async (summary) => {
    const insert = vi.fn();
    const trigger = makeTrigger(createSupabaseMock({
      packaging_jobs: { insertSpy: insert, singleResult: { data: { id: 'synthetic-job' }, error: null } },
    }));
    const reason = summary.trim() || 'This app did not pass the isolated installation test';
    await trigger['createPackagingJob'](makePolicy({ displayName: 'Synthetic App', architecture: 'x64' }), UPDATE_INFO, 'synthetic-history', {
      state: 'failed', candidateId: 'synthetic-candidate', failureSummary: summary,
      identity: { executionProfileSha256: 'A'.repeat(64), presentationProfileSha256: 'B'.repeat(64) },
    });
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({
      status: 'qa_failed', status_message: reason, error_message: reason,
    }));
  });

  it('describes an auto-update job waiting for installation validation without claiming a running test', async () => {
    const insert = vi.fn();
    const trigger = makeTrigger(createSupabaseMock({
      packaging_jobs: { insertSpy: insert, singleResult: { data: { id: 'synthetic-job' }, error: null } },
    }));
    await trigger['createPackagingJob'](makePolicy({ displayName: 'Synthetic App', architecture: 'x64' }), UPDATE_INFO, 'synthetic-history', {
      state: 'waiting', candidateId: 'synthetic-candidate',
      identity: { executionProfileSha256: 'A'.repeat(64), presentationProfileSha256: 'B'.repeat(64) },
    });
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({
      status: 'awaiting_qa', status_message: 'Waiting for installation validation before deployment',
    }));
  });

  it('uses customer auto-update priority and applies the same app adapter to QA and packaging', async () => {
    const supabase = createSupabaseMock({});
    const trigger = makeTrigger(supabase);
    const storedConfig: DeploymentConfig = {
      displayName: 'Elgato Camera Hub',
      publisher: 'Elgato',
      architecture: 'x64',
      installerType: 'msi',
      installCommand: 'msiexec /i setup.msi /qn',
      uninstallCommand: 'msiexec /x {PRODUCT-CODE} /qn',
      installScope: 'machine',
      detectionRules: [],
      psadtConfig: { ...DEFAULT_PSADT_CONFIG, processesToClose: [] },
    };
    const policy = makePolicy(storedConfig);
    policy.original_upload_history_id = 'prior-upload';
    policy.consecutive_failures = 0;

    vi.spyOn(trigger as never, 'verifyTenantConsent' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensurePsadtConfig' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensureCurrentPackageDefaults' as never).mockResolvedValue(undefined as never);
    vi.spyOn(trigger as never, 'createHistoryRecord' as never)
      .mockResolvedValue({ id: 'history-camera-hub' } as never);
    const createPackagingJobSpy = vi.spyOn(trigger as never, 'createPackagingJob' as never)
      .mockResolvedValue({ id: 'job-camera-hub' } as never);

    const result = await trigger.triggerAutoUpdate(policy, {
      ...UPDATE_INFO,
      wingetId: 'elgato.camerahub',
      displayName: 'Elgato Camera Hub',
      installerType: 'msi',
      nestedInstallerType: undefined,
      nestedInstallerPath: undefined,
    }, { skipRateLimits: true, admitViaQaResume: true });

    expect(result).toMatchObject({ success: true, packagingJobId: 'job-camera-hub' });
    expect(createPackagingJobSpy.mock.calls[0][4]).toBe(true);
    expect(ensureQaDemandMock).toHaveBeenCalledWith(supabase, expect.objectContaining({
      priority: 2050,
      demandSource: 'auto_update',
    }));
    const qaInput = ensureQaDemandMock.mock.calls[0][1] as {
      psadtConfig: string;
    };
    expect(JSON.parse(qaInput.psadtConfig).processesToClose).toEqual([
      { name: 'Camera Hub', description: 'Elgato Camera Hub' },
    ]);
    const effectivePolicy = createPackagingJobSpy.mock.calls[0][0] as AppUpdatePolicy;
    expect(
      (effectivePolicy.deployment_config as DeploymentConfig).psadtConfig?.processesToClose
    ).toEqual([
      { name: 'Camera Hub', description: 'Elgato Camera Hub' },
    ]);
    expect(storedConfig.psadtConfig?.processesToClose).toEqual([]);
  });

  it('replaces stale installer-family detection for QA and customer packaging', async () => {
    const supabase = createSupabaseMock({});
    const trigger = makeTrigger(supabase);
    const staleMsixDetection = {
      type: 'script' as const,
      scriptContent: 'Get-AppxPackage -Name OldPackage',
      enforceSignatureCheck: false,
      runAs32Bit: false,
    };
    const currentExeDetection = {
      type: 'registry' as const,
      keyPath: 'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\Anthropic_Claude',
      valueName: 'Version',
      detectionType: 'version' as const,
      detectionValue: '1.30096.1',
      operator: 'greaterThanOrEqual' as const,
      check32BitOn64System: false,
    };
    const storedConfig: DeploymentConfig = {
      displayName: 'Claude',
      publisher: 'Anthropic',
      architecture: 'x64',
      installerType: 'msix',
      installCommand: 'Add-AppxPackage old.msix',
      uninstallCommand: 'MSIX_UNINSTALL:Claude',
      installScope: 'user',
      detectionRules: [staleMsixDetection],
      psadtConfig: { ...DEFAULT_PSADT_CONFIG, detectionRules: [staleMsixDetection] },
    };
    const policy = makePolicy(storedConfig);
    policy.original_upload_history_id = 'prior-upload';
    policy.consecutive_failures = 0;

    vi.spyOn(trigger as never, 'verifyTenantConsent' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensurePsadtConfig' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensureCurrentPackageDefaults' as never).mockResolvedValue(undefined as never);
    vi.spyOn(trigger as never, 'createHistoryRecord' as never)
      .mockResolvedValue({ id: 'history-claude' } as never);
    const createPackagingJobSpy = vi.spyOn(trigger as never, 'createPackagingJob' as never)
      .mockResolvedValue({ id: 'job-claude' } as never);

    const result = await trigger.triggerAutoUpdate(policy, {
      ...UPDATE_INFO,
      wingetId: 'Anthropic.Claude',
      latestVersion: '1.30096.1',
      installerType: 'exe',
      uninstallCommand: 'REGISTRY_UNINSTALL:Claude',
      detectionRules: [currentExeDetection],
      nestedInstallerType: undefined,
      nestedInstallerPath: undefined,
    }, { skipRateLimits: true });

    expect(result).toMatchObject({ success: true, packagingJobId: 'job-claude' });
    expect(ensureQaDemandMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        uninstallCommand: 'REGISTRY_UNINSTALL:Claude',
        detectionRules: JSON.stringify([currentExeDetection]),
      })
    );
    const effectivePolicy = createPackagingJobSpy.mock.calls[0][0] as AppUpdatePolicy;
    expect((effectivePolicy.deployment_config as DeploymentConfig)).toMatchObject({
      uninstallCommand: 'REGISTRY_UNINSTALL:Claude',
      detectionRules: [currentExeDetection],
    });
    expect(storedConfig.uninstallCommand).toBe('MSIX_UNINSTALL:Claude');
    expect(storedConfig.detectionRules).toEqual([staleMsixDetection]);
  });

  it.each([false, true])('uses reviewed user scope for QA and packaging with uninstall detection %s', async (enabled) => {
    const supabase = createSupabaseMock({});
    const trigger = makeTrigger(supabase);
    const storedConfig: DeploymentConfig = {
      displayName: 'Zalo',
      publisher: 'VNGCorp',
      architecture: 'x86',
      installerType: 'exe',
      installCommand: 'ZaloSetup.exe /S',
      uninstallCommand: 'REGISTRY_UNINSTALL:Zalo',
      installScope: 'machine',
      detectionRules: [],
      psadtConfig: enabled ? { ...DEFAULT_PSADT_CONFIG, uninstallRegistryDetection: true,
        detectionRules: [{ type: 'script', scriptContent: 'old version' }] } : DEFAULT_PSADT_CONFIG,
    };
    const policy = makePolicy(storedConfig);
    policy.original_upload_history_id = 'prior-upload';
    policy.consecutive_failures = 0;

    vi.spyOn(trigger as never, 'verifyTenantConsent' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensurePsadtConfig' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensureCurrentPackageDefaults' as never).mockResolvedValue(undefined as never);
    vi.spyOn(trigger as never, 'createHistoryRecord' as never)
      .mockResolvedValue({ id: 'history-zalo' } as never);
    const createPackagingJobSpy = vi.spyOn(trigger as never, 'createPackagingJob' as never)
      .mockResolvedValue({ id: 'job-zalo' } as never);

    const result = await trigger.triggerAutoUpdate(policy, {
      ...UPDATE_INFO,
      wingetId: 'VNGCorp.Zalo',
      displayName: 'Zalo Catalog',
      installerType: 'exe',
      installScope: 'machine',
    }, { skipRateLimits: true });

    expect(result).toMatchObject({ success: true, packagingJobId: 'job-zalo' });
    expect(ensureQaDemandMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ installScope: 'user' })
    );
    const effectivePolicy = createPackagingJobSpy.mock.calls[0][0] as AppUpdatePolicy;
    expect((effectivePolicy.deployment_config as DeploymentConfig).installScope).toBe('user');
    const effectiveUpdate = createPackagingJobSpy.mock.calls[0][1] as { installScope?: string };
    expect(effectiveUpdate.installScope).toBe('user');
    if (enabled) {
      const config = effectivePolicy.deployment_config as DeploymentConfig;
      expect(config.detectionRules).toEqual([expect.objectContaining({
        type: 'script', scriptContent: expect.stringContaining("[version]'2.0.0.0'"),
      })]);
      expect(JSON.stringify(config.detectionRules)).toContain('HKCU:');
      expect(JSON.stringify(config.detectionRules)).toContain("$name = 'Zalo'");
      expect(config.psadtConfig?.detectionRules).toEqual(config.detectionRules);
      expect(ensureQaDemandMock).toHaveBeenCalledWith(expect.anything(),
        expect.objectContaining({ detectionRules: JSON.stringify(config.detectionRules) }));
    }
    expect(storedConfig.installScope).toBe('machine');
  });

  it('uses Notesnook user scope for auto-update QA and packaging without mutating stored configuration', async () => {
    const supabase = createSupabaseMock({});
    const trigger = makeTrigger(supabase);
    const storedConfig: DeploymentConfig = {
      displayName: 'Notesnook',
      publisher: 'Streetwriters',
      architecture: 'x64',
      installerType: 'nullsoft',
      installCommand: 'notesnook_win_x64.exe /S',
      uninstallCommand:
        'REGISTRY_UNINSTALL_PRODUCT:{A05A6719-4910-5E6C-A2AA-9AF71CD1063B}:Notesnook',
      installScope: 'machine',
      detectionRules: [],
      psadtConfig: DEFAULT_PSADT_CONFIG,
    };
    const policy = makePolicy(storedConfig);
    policy.original_upload_history_id = 'prior-upload';
    policy.consecutive_failures = 0;

    vi.spyOn(trigger as never, 'verifyTenantConsent' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensurePsadtConfig' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensureCurrentPackageDefaults' as never).mockResolvedValue(undefined as never);
    vi.spyOn(trigger as never, 'createHistoryRecord' as never)
      .mockResolvedValue({ id: 'history-notesnook' } as never);
    const createPackagingJobSpy = vi.spyOn(trigger as never, 'createPackagingJob' as never)
      .mockResolvedValue({ id: 'job-notesnook' } as never);

    const result = await trigger.triggerAutoUpdate(policy, {
      ...UPDATE_INFO,
      wingetId: 'Streetwriters.Notesnook',
      displayName: 'Notesnook',
      installerType: 'nullsoft',
      installScope: 'machine',
    }, { skipRateLimits: true });

    expect(result).toMatchObject({ success: true, packagingJobId: 'job-notesnook' });
    expect(ensureQaDemandMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ installScope: 'user' })
    );
    const effectivePolicy = createPackagingJobSpy.mock.calls[0][0] as AppUpdatePolicy;
    expect((effectivePolicy.deployment_config as DeploymentConfig).installScope).toBe('user');
    const effectiveUpdate = createPackagingJobSpy.mock.calls[0][1] as { installScope?: string };
    expect(effectiveUpdate.installScope).toBe('user');
    expect(storedConfig.installScope).toBe('machine');
  });

  describe('ensurePsadtConfig', () => {
    it.each(['history error', 'job error', 'history exception'])('skips safely on %s before QA or job creation', async (failure) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const readFailure = { message: 'Synthetic database failure' };
      const supabase = createSupabaseMock({
        upload_history: failure === 'history exception'
          ? { maybeSingleSpy: vi.fn().mockRejectedValue(new Error('Synthetic read failure')) }
          : { maybeSingleResult: { data: failure === 'history error' ? null : { packaging_job_id: 'job-1' }, error: failure === 'history error' ? readFailure : null } },
        packaging_jobs: { maybeSingleResult: { data: null, error: readFailure } },
      });
      const trigger = makeTrigger(supabase);
      vi.spyOn(trigger as never, 'verifyTenantConsent').mockResolvedValue(true as never);
      const createJob = vi.spyOn(trigger as never, 'createPackagingJob');
      const incrementFailure = vi.spyOn(trigger as never, 'incrementFailureCount');
      const policy = makePolicy({ displayName: 'Test App' });
      policy.consecutive_failures = 0;
      const result = await trigger.triggerAutoUpdate(policy, UPDATE_INFO, { skipRateLimits: true, skipPriorDeploymentCheck: true });
      expect(result).toMatchObject({ success: false, skipped: true, code: 'PSADT_BACKFILL_UNAVAILABLE' });
      expect(ensureQaDemandMock).not.toHaveBeenCalled();
      expect(createJob).not.toHaveBeenCalled();
      expect(incrementFailure).not.toHaveBeenCalled();
      expect(policy.consecutive_failures).toBe(0);
      expect(warn).toHaveBeenCalled();
      if (failure !== 'history exception') {
        expect(warn).toHaveBeenCalledWith(
          failure === 'history error'
            ? 'Could not load saved deployment settings: upload history read failed.'
            : 'Could not load saved deployment settings: packaging job read failed.'
        );
      }
      warn.mockRestore();
    });

    it('continues with an empty legacy history rather than treating absence as a failed read', async () => {
      const supabase = createSupabaseMock({ upload_history: { maybeSingleResult: { data: null, error: null } } });
      const trigger = makeTrigger(supabase);
      vi.spyOn(trigger as never, 'verifyTenantConsent').mockResolvedValue(true as never);
      const policy = makePolicy({ displayName: 'Test App', architecture: 'x64' });
      policy.consecutive_failures = 0;
      const result = await trigger.triggerAutoUpdate(policy, UPDATE_INFO, { skipRateLimits: true, skipPriorDeploymentCheck: true });
      expect(result.code).not.toBe('PSADT_BACKFILL_UNAVAILABLE');
      expect(ensureQaDemandMock).toHaveBeenCalledTimes(1);
    });

    it.each(['returned error', 'exception'])('keeps recovered custom rules effective and warns privately on save %s', async failure => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const updateSpy = failure === 'exception'
        ? vi.fn(() => { throw new Error('Synthetic save failure for policy-1'); })
        : vi.fn();
      const supabase = createSupabaseMock({
        upload_history: { maybeSingleResult: { data: { packaging_job_id: 'job-1' }, error: null } },
        packaging_jobs: { maybeSingleResult: { data: { package_config: { psadtConfig: { ...DEFAULT_PSADT_CONFIG, customDetection: true } } }, error: null } },
        app_update_policies: { updateSpy, terminalError: failure === 'returned error' ? { message: 'Synthetic save failure for policy-1' } : null },
      });
      const trigger = makeTrigger(supabase);
      vi.spyOn(trigger as never, 'verifyTenantConsent').mockResolvedValue(true as never);
      const createJob = vi.spyOn(trigger as never, 'createPackagingJob');
      const policy = makePolicy({ displayName: 'Test App' });
      policy.consecutive_failures = 0;
      const result = await trigger.triggerAutoUpdate(policy, UPDATE_INFO, { skipRateLimits: true, skipPriorDeploymentCheck: true });
      expect(result).toEqual({ success: false, skipped: true, skipReason: 'Custom detection rules are fixed. Deploy 2.0.0 from the catalog with updated rules.' });
      expect(ensureQaDemandMock).not.toHaveBeenCalled();
      expect(createJob).not.toHaveBeenCalled();
      expect(updateSpy).toHaveBeenCalled();
      expect(policy.deployment_config.psadtConfig).toMatchObject({ customDetection: true });
      expect(warn).toHaveBeenCalledWith('Could not save recovered deployment settings; this update uses them and a later update retries saving.');
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/policy-1|Synthetic/);
      warn.mockRestore();
    });

    it('continues a safe update with recovered settings when saving returns an error', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const supabase = createSupabaseMock({
        upload_history: { maybeSingleResult: { data: { packaging_job_id: 'job-1' }, error: null } },
        packaging_jobs: { maybeSingleResult: { data: { package_config: { psadtConfig: PSADT_CONFIG } }, error: null } },
        app_update_policies: { terminalError: { message: 'Synthetic save failure for policy-1' } },
      });
      const trigger = makeTrigger(supabase);
      vi.spyOn(trigger as never, 'verifyTenantConsent').mockResolvedValue(true as never);
      // Isolate the recovery save from the separate legacy defaults migration.
      vi.spyOn(trigger as never, 'ensureCurrentPackageDefaults').mockResolvedValue(undefined as never);
      const policy = makePolicy({ displayName: 'Test App' });
      policy.consecutive_failures = 0;
      const result = await trigger.triggerAutoUpdate(policy, UPDATE_INFO, { skipRateLimits: true, skipPriorDeploymentCheck: true });
      expect(result.code).not.toBe('PSADT_BACKFILL_UNAVAILABLE');
      expect(policy.deployment_config.psadtConfig).toEqual(PSADT_CONFIG);
      expect(ensureQaDemandMock).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('Could not save recovered deployment settings; this update uses them and a later update retries saving.');
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/policy-1|Synthetic/);
      warn.mockRestore();
    });

    it('holds custom rules introduced by the legacy packaging job backfill before QA or dispatch', async () => {
      const updateSpy = vi.fn();
      const insertSpy = vi.fn();
      const psadtConfig = { ...DEFAULT_PSADT_CONFIG, customDetection: true };
      const supabase = createSupabaseMock({
        upload_history: { maybeSingleResult: { data: { packaging_job_id: 'job-1' }, error: null } },
        packaging_jobs: { maybeSingleResult: { data: { package_config: { psadtConfig } }, error: null }, insertSpy },
        app_update_policies: { updateSpy },
      });
      const trigger = makeTrigger(supabase);
      vi.spyOn(trigger as never, 'verifyTenantConsent').mockResolvedValue(true as never);
      const createJob = vi.spyOn(trigger as never, 'createPackagingJob');
      const policy = makePolicy({ displayName: 'Test App' });
      policy.consecutive_failures = 0;
      const result = await trigger.triggerAutoUpdate(policy, UPDATE_INFO, { skipRateLimits: true, skipPriorDeploymentCheck: true });
      expect(result).toEqual({ success: false, skipped: true, skipReason: 'Custom detection rules are fixed. Deploy 2.0.0 from the catalog with updated rules.' });
      expect(policy.deployment_config.psadtConfig).toEqual(psadtConfig);
      expect(policy.updated_at).not.toBe('2026-01-01T00:00:00.000Z');
      expect(updateSpy).toHaveBeenCalledWith({ deployment_config: policy.deployment_config, updated_at: policy.updated_at, scheduler_backfill: true });
      expect(ensureQaDemandMock).not.toHaveBeenCalled();
      expect(insertSpy).not.toHaveBeenCalled();
      expect(createJob).not.toHaveBeenCalled();
    });
    it.each(['backfill', 'defaults'])('defers a concurrent policy change during %s', async step => {
      const trigger = makeTrigger(createSupabaseMock({
        upload_history: { maybeSingleResult: { data: { packaging_job_id: 'job' }, error: null } },
        packaging_jobs: { maybeSingleResult: { data: { package_config: { psadtConfig: PSADT_CONFIG } }, error: null } },
        app_update_policies: { conflict: true },
      }));
      vi.spyOn(trigger as never, 'verifyTenantConsent').mockResolvedValue(true as never);
      const policy = makePolicy(step === 'defaults' ? zoomConfigForTrigger() : { displayName: 'Test App' });
      policy.consecutive_failures = 0;
      const result = await trigger.triggerAutoUpdate(policy, {
        ...UPDATE_INFO, wingetId: 'Zoom.Zoom.VDI', latestVersion: '7.0.27050', displayName: 'Zoom VDI Workplace',
        installerUrl: 'https://zoom.example/ZoomInstallerVDI.msi', installerType: 'msi', installScope: 'machine',
      }, { skipRateLimits: true, skipPriorDeploymentCheck: true });
      expect(result).toMatchObject({ skipped: true, code: 'POLICY_CHANGED', skipReason: expect.stringMatching(/policy changed.*try again/i) });
      expect(ensureQaDemandMock).not.toHaveBeenCalled();
    });

    it('backfills psadtConfig from the most recent packaging job and persists it', async () => {
      const updateSpy = vi.fn();
      const supabase = createSupabaseMock({
        upload_history: {
          maybeSingleResult: { data: { packaging_job_id: 'job-1' }, error: null },
        },
        packaging_jobs: {
          maybeSingleResult: {
            data: { package_config: { psadtConfig: PSADT_CONFIG, assignments: [] } },
            error: null,
          },
        },
        app_update_policies: { updateSpy },
      });
      const trigger = makeTrigger(supabase);
      const policy = makePolicy({ displayName: 'Test App' });

      await (trigger as unknown as {
        ensurePsadtConfig: (p: AppUpdatePolicy) => Promise<boolean>;
      }).ensurePsadtConfig(policy);

      const config = policy.deployment_config as DeploymentConfig;
      expect(config.psadtConfig).toEqual(PSADT_CONFIG);
      expect(updateSpy).toHaveBeenCalledWith({ deployment_config: policy.deployment_config, updated_at: policy.updated_at, scheduler_backfill: true });
    });

    it('does nothing when the policy already carries psadtConfig', async () => {
      const supabase = createSupabaseMock({});
      const trigger = makeTrigger(supabase);
      const policy = makePolicy({
        displayName: 'Test App',
        psadtConfig: PSADT_CONFIG,
      } as Partial<DeploymentConfig>);

      await (trigger as unknown as {
        ensurePsadtConfig: (p: AppUpdatePolicy) => Promise<boolean>;
      }).ensurePsadtConfig(policy);

      expect(supabase.from).not.toHaveBeenCalled();
    });

    it('leaves the policy untouched when no prior packaging job exists', async () => {
      const updateSpy = vi.fn();
      const supabase = createSupabaseMock({
        upload_history: { maybeSingleResult: { data: null, error: null } },
        app_update_policies: { updateSpy },
      });
      const trigger = makeTrigger(supabase);
      const policy = makePolicy({ displayName: 'Test App' });

      await (trigger as unknown as {
        ensurePsadtConfig: (p: AppUpdatePolicy) => Promise<boolean>;
      }).ensurePsadtConfig(policy);

      expect((policy.deployment_config as DeploymentConfig).psadtConfig).toBeUndefined();
      expect(updateSpy).not.toHaveBeenCalled();
    });
  });

  describe('ensureCurrentPackageDefaults', () => {
    it('persists corrected legacy MSI defaults before QA and packaging', async () => {
      const updateSpy = vi.fn();
      const supabase = createSupabaseMock({
        app_update_policies: { updateSpy },
      });
      const trigger = makeTrigger(supabase);
      const legacyRule = {
        type: 'file' as const,
        path: '%ProgramFiles%',
        fileOrFolderName: 'Zoom VDI Workplace',
        detectionType: 'exists' as const,
        check32BitOn64System: false,
      };
      const policy = makePolicy({
        displayName: 'Zoom VDI Workplace',
        publisher: 'Zoom',
        architecture: 'x64',
        installerType: 'msi',
        installCommand: 'msiexec /i "ZoomInstallerVDI.msi" /qn',
        uninstallCommand: 'msiexec /x {PRODUCT_CODE} /qn /norestart',
        installScope: 'machine',
        detectionRules: [legacyRule],
        psadtConfig: {
          ...DEFAULT_PSADT_CONFIG,
          deployMode: 'Silent',
          verifyInstall: true,
          removeExistingInstall: true,
          registryMarkerPath: 'SOFTWARE\\Contoso\\Apps',
          installCommand: 'msiexec /i "setup.msi" /qn',
          detectionRules: [legacyRule],
        },
      });

      await (trigger as unknown as {
        ensureCurrentPackageDefaults: (
          p: AppUpdatePolicy,
          u: Parameters<AutoUpdateTrigger['triggerAutoUpdate']>[1]
        ) => Promise<void>;
      }).ensureCurrentPackageDefaults(policy, {
        ...UPDATE_INFO,
        wingetId: 'Zoom.Zoom.VDI',
        latestVersion: '7.0.27050',
        displayName: 'Zoom VDI Workplace',
        installerUrl: 'https://zoom.example/ZoomInstallerVDI.msi',
        installerSha256: 'A'.repeat(64),
        installerType: 'msi',
        installScope: 'machine',
        nestedInstallerType: undefined,
        nestedInstallerPath: undefined,
      });

      const config = policy.deployment_config as DeploymentConfig;
      expect(config.psadtConfig).not.toHaveProperty('uninstallRegistryDetection');
      expect(config.psadtConfig?.detectionRules).toEqual(config.detectionRules);
      expect(config.uninstallCommand).toBe('REGISTRY_UNINSTALL:Zoom VDI Workplace');
      expect(config.detectionRules[0]).toMatchObject({
        type: 'registry',
        keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Contoso\\Apps\\Zoom_Zoom_VDI',
        detectionValue: '7.0.27050',
      });
      expect(updateSpy).toHaveBeenCalledWith(expect.objectContaining({
        deployment_config: config,
        updated_at: expect.any(String),
      }));
    });

    it('persists the corrected profile before looking up QA demand', async () => {
      const updateSpy = vi.fn();
      const supabase = createSupabaseMock({
        app_update_policies: { updateSpy },
      });
      const trigger = makeTrigger(supabase);
      const legacyRule = {
        type: 'file' as const,
        path: '%ProgramFiles%',
        fileOrFolderName: 'Zoom VDI Workplace',
        detectionType: 'exists' as const,
        check32BitOn64System: false,
      };
      const policy = makePolicy({
        displayName: 'Zoom VDI Workplace',
        publisher: 'Zoom',
        architecture: 'x64',
        installerType: 'msi',
        installCommand: 'msiexec /i "ZoomInstallerVDI.msi" /qn',
        uninstallCommand: 'msiexec /x {PRODUCT_CODE} /qn /norestart',
        installScope: 'machine',
        detectionRules: [legacyRule],
        psadtConfig: {
          ...DEFAULT_PSADT_CONFIG,
          detectionRules: [legacyRule],
        },
      });
      policy.original_upload_history_id = 'prior-upload';
      policy.consecutive_failures = 0;
      vi.spyOn(trigger as never, 'verifyTenantConsent' as never).mockResolvedValue(true as never);
      vi.spyOn(trigger as never, 'ensurePsadtConfig' as never).mockResolvedValue(true as never);

      await trigger.triggerAutoUpdate(policy, {
        ...UPDATE_INFO,
        wingetId: 'Zoom.Zoom.VDI',
        latestVersion: '7.0.27050',
        displayName: 'Zoom VDI Workplace',
        installerUrl: 'https://zoom.example/ZoomInstallerVDI.msi',
        installerSha256: 'A'.repeat(64),
        installerType: 'msi',
        installScope: 'machine',
      }, { skipRateLimits: true });

      expect(updateSpy).toHaveBeenCalled();
      expect(ensureQaDemandMock).toHaveBeenCalledTimes(1);
      expect(updateSpy.mock.invocationCallOrder[0]).toBeLessThan(
        ensureQaDemandMock.mock.invocationCallOrder[0]
      );
    });

    it('does not mutate the in-memory policy when persistence fails', async () => {
      const supabase = createSupabaseMock({
        app_update_policies: {
          terminalError: { code: '42501', message: 'private@example.test tenant-secret', details: 'tenant-secret', hint: 'private' },
        },
      });
      const trigger = makeTrigger(supabase);
      const policy = makePolicy({
        ...zoomConfigForTrigger(),
      });
      const originalConfig = policy.deployment_config;

      const pending = (trigger as unknown as {
        ensureCurrentPackageDefaults: (
          p: AppUpdatePolicy,
          u: Parameters<AutoUpdateTrigger['triggerAutoUpdate']>[1]
        ) => Promise<void>;
      }).ensureCurrentPackageDefaults(policy, {
        ...UPDATE_INFO,
        wingetId: 'Zoom.Zoom.VDI',
        latestVersion: '7.0.27050',
        displayName: 'Zoom VDI Workplace',
        installerUrl: 'https://zoom.example/ZoomInstallerVDI.msi',
        installerSha256: 'A'.repeat(64),
        installerType: 'msi',
        installScope: 'machine',
      });
      await expect(pending).rejects.toThrow('Could not persist corrected package defaults: private@example.test tenant-secret');
      await expect(pending.catch(errorForLog)).resolves.toBe('Could not persist corrected package defaults: database error (code: 42501)');

      expect(policy.deployment_config).toBe(originalConfig);
    });
  });

  it('defers a hosted update when a dependency replacement lookup fails', async () => {
    const insertJob = vi.fn();
    const trigger = makeTrigger(createSupabaseMock({ packaging_jobs: { insertSpy: insertJob } }));
    const policy = { ...makePolicy({
      psadtConfig: DEFAULT_PSADT_CONFIG,
      relationships: [{ relationshipType: 'dependency', targetId: 'dependency-1', targetDisplayName: 'Dependency' }],
    }), consecutive_failures: 2 };
    findLatestReplacementMock.mockRejectedValueOnce(new Error('Synthetic lookup failure for dependency-1'));
    vi.spyOn(trigger as never, 'verifyTenantConsent').mockResolvedValue(true as never);
    const createHistory = vi.spyOn(trigger as never, 'createHistoryRecord').mockResolvedValue({ id: 'history-1' } as never);
    const markFailed = vi.spyOn(trigger, 'markUpdateFailed').mockResolvedValue(true);
    const incrementFailure = vi.spyOn(trigger as never, 'incrementFailureCount').mockResolvedValue(undefined as never);

    const result = await trigger.triggerAutoUpdate(policy, UPDATE_INFO, { skipRateLimits: true, skipPriorDeploymentCheck: true });

    expect(findLatestReplacementMock).toHaveBeenCalledWith('tenant-1', 'dependency-1');
    expect(result).toMatchObject({ success: false, skipped: true, skipReason: expect.stringContaining('retry automatically') });
    expect(createHistory).not.toHaveBeenCalled();
    expect(markFailed).not.toHaveBeenCalled();
    expect(incrementFailure).not.toHaveBeenCalled();
    expect(insertJob).not.toHaveBeenCalled();
  });

  it('keeps the dependency reached after 50 replacement hops', async () => {
    const relationship = {
      relationshipType: 'dependency' as const, targetId: 'dep-0', targetDisplayName: 'Dependency',
    };
    const findLatestReplacement = vi.fn(async (_tenantId: string, appId: string) => {
      const hop = Number(appId.slice(4));
      return hop < 51 ? `dep-${hop + 1}` : null;
    });

    const result = await remapDependencyRelationships({ findLatestReplacement }, 'tenant-1', [relationship]);

    expect(result).toEqual([{ ...relationship, targetId: 'dep-50' }]);
    expect(findLatestReplacement).toHaveBeenCalledTimes(50);
  });

  describe('createPackagingJob', () => {
    it.each(['standard', 'companion', 'carryOver'])('preserves %s targeting when merging exclusions', async scenario => {
      const group = { type: 'group', groupId: 'EXCLUDED' } as const;
      const excluded = { type: 'exclusionGroup', intent: 'required', groupId: 'excluded' } as const;
      const standard = scenario === 'carryOver' ? [] : scenario === 'standard'
        ? [{ ...group, intent: 'required' }] : [{ type: 'allDevices', intent: 'required' }, excluded];
      const companion = scenario === 'companion'
        ? [{ ...group, intent: 'updateOnly' }] : [{ type: 'allDevices', intent: 'updateOnly' }, excluded];
      const config = {
        assignments: standard,
        assignmentMigration: { carryOverAssignments: true, removeAssignmentsFromPreviousApp: false },
        updateOnlyCompanion: {
          intuneDisplayName: 'App (Update Only)', assignments: companion, currentIntuneAppId: 'old-companion',
          uploadHistoryId: 'companion-upload', deployedVersion: '1.0.0',
        },
      };
      const insertSpy = vi.fn();
      const trigger = makeTrigger(createSupabaseMock({
        packaging_jobs: { insertSpy, singleResult: { data: { id: 'standard-job' }, error: null } },
      }));
      await trigger['createPackagingJob'](makePolicy(config as Partial<DeploymentConfig>),
        { ...UPDATE_INFO, currentIntuneAppId: 'previous' }, 'history');
      const [main, child] = insertSpy.mock.calls.map(([job]) => job);
      expect(main.package_config).toMatchObject({ assignments: standard });
      expect(child.package_config).toMatchObject({ assignments: companion });
      if (scenario === 'carryOver') expect(main.package_config).toHaveProperty('assignmentsSource', 'carryOver');
    });

    it.each([false, true])('creates a companion with the standard status (QA resume %s)', async admitViaQaResume => {
      const insertSpy = vi.fn();
      const supabase = createSupabaseMock({
        user_settings: { maybeSingleResult: { data: { settings: { supersedePreviousApp: true } }, error: null } },
        packaging_jobs: { insertSpy, singleResult: { data: { id: 'standard-job' }, error: null } },
      });
      const trigger = makeTrigger(supabase);
      const assignments = [{ type: 'allUsers', intent: 'updateOnly' }];
      const excluded = { type: 'exclusionGroup', intent: 'required', groupId: 'excluded' } as const;
      const policy = makePolicy({
        assignments: [...assignments, excluded],
        updateOnlyCompanion: {
          intuneDisplayName: 'Test App (Update Only)', assignments, currentIntuneAppId: 'old-companion',
          uploadHistoryId: 'companion-upload', deployedVersion: '1.0.0',
        },
      } as Partial<DeploymentConfig>);

      await (trigger as unknown as {
        createPackagingJob: (p: AppUpdatePolicy, u: typeof UPDATE_INFO, h: string, qa: undefined, resume: boolean) => Promise<{ id: string }>;
      }).createPackagingJob(policy, UPDATE_INFO, 'history-1', undefined, admitViaQaResume);

      expect(insertSpy).toHaveBeenCalledTimes(2);
      const [standard, companion] = insertSpy.mock.calls.map(([job]) => job);
      expect(standard).toMatchObject({ status: admitViaQaResume ? 'awaiting_qa' : 'queued',
        package_config: { assignments: [excluded], autoUpdateHistoryId: 'history-1' } });
      expect(companion).toMatchObject({ status: standard.status, package_config: {
        updateOnlyCompanion: true, updateOnlyCompanionOf: 'standard-job', intuneDisplayName: 'Test App (Update Only)',
        sourceIntuneAppId: 'old-companion', assignments: [...assignments, excluded], requirementRules: [expect.anything()],
      } });
      expect(companion.package_config).not.toHaveProperty('autoUpdateHistoryId');
      expect(standard.id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
      expect(companion).not.toHaveProperty('id');
    });

    it.each([true, false])('deduplicates manual and scheduled jobs until the next admission (split %s)', async split => {
      const ids: string[] = [];
      const trigger = makeTrigger(createSupabaseMock({ packaging_jobs: {
        insertSpy: vi.fn(job => { if (!job.package_config.updateOnlyCompanion) ids.push(job.id); }),
        singleResult: { data: { id: 'standard-job' }, error: null },
      } }));
      const policy = makePolicy(split ? { updateOnlyCompanion: {
        intuneDisplayName: 'Updates', assignments: [], currentIntuneAppId: 'old-companion',
        uploadHistoryId: 'prior', deployedVersion: '1.0.0',
      } } : {});
      await trigger['createPackagingJob'](policy, UPDATE_INFO, 'scheduled', undefined, true);
      await trigger['createPackagingJob']({ ...policy, updated_at: '2026-01-02T00:00:00Z' }, UPDATE_INFO, 'manual');
      await trigger['createPackagingJob']({ ...policy, last_auto_update_at: '2026-01-02T00:00:00.001234Z' }, UPDATE_INFO, 'retry');
      await trigger['createPackagingJob']({ ...policy, id: 'other' }, UPDATE_INFO, 'other');
      await trigger['createPackagingJob'](policy, { ...UPDATE_INFO, latestVersion: '3' }, 'next');
      expect(ids).toHaveLength(5);
      expect(ids[0]).toEqual(expect.any(String));
      expect(ids[0]).toBe(ids[1]);
      expect(new Set(ids)).toHaveLength(4);
    });

    it('stores psadtConfig and nested installer info on the new job package_config', async () => {
      const insertSpy = vi.fn();
      const supabase = createSupabaseMock({
        user_profiles: { singleResult: { data: { email: 'user@example.com' }, error: null } },
        user_settings: { maybeSingleResult: { data: null, error: null } },
        packaging_jobs: {
          insertSpy,
          singleResult: { data: { id: 'job-2' }, error: null },
        },
      });
      const trigger = makeTrigger(supabase);
      const policy = makePolicy({
        displayName: 'Test App',
        publisher: 'Test Publisher',
        architecture: 'x64',
        installerType: 'zip',
        installCommand: 'setup.exe /S',
        uninstallCommand: '',
        installScope: 'machine',
        detectionRules: [],
        psadtConfig: PSADT_CONFIG,
      } as Partial<DeploymentConfig>);

      const result = await (trigger as unknown as {
        createPackagingJob: (
          p: AppUpdatePolicy,
          u: typeof UPDATE_INFO,
          h: string
        ) => Promise<{ id: string }>;
      }).createPackagingJob(policy, UPDATE_INFO, 'history-1');

      expect(result.id).toBe('job-2');
      expect(insertSpy).toHaveBeenCalledTimes(1);
      const jobData = insertSpy.mock.calls[0][0] as {
        install_command: string;
        install_scope: string;
        package_config: Record<string, unknown>;
      };
      expect(jobData.install_command).toBe('"setup-2.0.0.exe" --current-version-silent');
      expect(jobData.install_scope).toBe('user');
      expect(jobData.package_config.psadtConfig).toEqual(PSADT_CONFIG);
      expect(jobData.package_config.nestedInstallerType).toBe('exe');
      expect(jobData.package_config.nestedInstallerPath).toBe('setup-2.0.0.exe');
    });

    it('carries forward the latest dependency and keeps auto supersedence information on the new job', async () => {
      findLatestReplacementMock.mockResolvedValueOnce('dep-app-2').mockResolvedValueOnce('dep-app-3');
      const relationships = [
        {
          relationshipType: 'dependency' as const,
          targetId: 'dep-app-1',
          targetDisplayName: 'Dependency App',
          dependencyType: 'autoInstall' as const,
        },
      ];
      const insertSpy = vi.fn();
      const supabase = createSupabaseMock({
        user_profiles: { singleResult: { data: { email: 'user@example.com' }, error: null } },
        user_settings: {
          maybeSingleResult: {
            data: { settings: { carryOverAssignments: true, supersedePreviousApp: true } },
            error: null,
          },
        },
        packaging_jobs: {
          insertSpy,
          singleResult: { data: { id: 'job-3' }, error: null },
        },
      });
      const trigger = makeTrigger(supabase);
      const policy = makePolicy({
        displayName: 'Test App',
        publisher: 'Test Publisher',
        architecture: 'x64',
        installerType: 'zip',
        installCommand: 'setup.exe /S',
        uninstallCommand: '',
        installScope: 'machine',
        detectionRules: [],
        relationships,
        psadtConfig: DEFAULT_PSADT_CONFIG,
      });
      policy.consecutive_failures = 0;
      vi.spyOn(trigger as never, 'verifyTenantConsent').mockResolvedValue(true as never);
      vi.spyOn(trigger as never, 'createHistoryRecord').mockResolvedValue({ id: 'history-1' } as never);

      const result = await trigger.triggerAutoUpdate(
        policy,
        { ...UPDATE_INFO, currentIntuneAppId: 'prev-app-1' },
        { skipRateLimits: true, skipPriorDeploymentCheck: true }
      );

      expect(result.success).toBe(true);
      expect(insertSpy).toHaveBeenCalledTimes(1);
      const jobData = insertSpy.mock.calls[0][0] as {
        package_config: Record<string, unknown>;
      };
      expect(jobData.package_config.relationships).toEqual([{ ...relationships[0], targetId: 'dep-app-3' }]);
      expect(findLatestReplacementMock.mock.calls).toEqual([
        ['tenant-1', 'dep-app-1'], ['tenant-1', 'dep-app-2'], ['tenant-1', 'dep-app-3'],
      ]);
      expect(policy.deployment_config?.relationships).toEqual(relationships);
      expect(jobData.package_config.assignmentMigration).toEqual({
        carryOverAssignments: true,
        removeAssignmentsFromPreviousApp: false,
      });
      expect(jobData.package_config.autoSupersede).toBe(true);
      expect(jobData.package_config.sourceIntuneAppId).toBe('prev-app-1');
      expect(jobData.package_config.supersedenceType).toBe('update');
    });

    describe('catalog description (#2163)', () => {
      const GENERIC = 'Deployed via IntuneGet from Winget: Test.App\nSource: IntuneGet.com';
      const baseConfig = {
        displayName: 'Test App',
        publisher: 'Test Publisher',
        architecture: 'x64',
        installerType: 'zip',
        installCommand: 'setup.exe /S',
        uninstallCommand: '',
        installScope: 'machine',
        detectionRules: [],
      } as Partial<DeploymentConfig>;

      async function createJob(
        config: Partial<DeploymentConfig>,
        updateInfo: typeof UPDATE_INFO = UPDATE_INFO,
        catalogDescriptions?: ReadonlyMap<string, string>
      ) {
        const insertSpy = vi.fn();
        const supabase = createSupabaseMock({
          user_profiles: { singleResult: { data: { email: 'user@example.com' }, error: null } },
          user_settings: { maybeSingleResult: { data: null, error: null } },
          packaging_jobs: { insertSpy, singleResult: { data: { id: 'job-desc' }, error: null } },
        });
        const trigger = makeTrigger(supabase);
        await (trigger as unknown as {
          createPackagingJob: (
            p: AppUpdatePolicy,
            u: typeof UPDATE_INFO,
            h: string,
            qa?: undefined,
            admit?: boolean,
            migration?: undefined,
            allow?: undefined,
            allowSource?: undefined,
            catalogDescriptions?: ReadonlyMap<string, string>
          ) => Promise<{ id: string }>;
        }).createPackagingJob(
          makePolicy(config), updateInfo, 'history-desc',
          undefined, false, undefined, undefined, undefined, catalogDescriptions
        );
        expect(insertSpy).toHaveBeenCalledTimes(1);
        const jobData = insertSpy.mock.calls[0][0] as { package_config: Record<string, unknown> };
        // Same row shape the cron and manual dispatchers read back and send to the workflow.
        const dispatched = buildStoredJobWorkflowInputs(
          { ...jobData, id: 'job-desc', is_auto_update: true } as never,
          jobData.package_config as never,
          { callbackUrl: 'https://app.example.test/api/package/callback', qaOverride: false, sanitizeAssignments: false }
        );
        return { jobData, dispatched };
      }

      beforeEach(() => { getAppDescriptionMock.mockReset(); });

      it('stores the catalog description when the policy has none, so dispatch sends it', async () => {
        getAppDescriptionMock.mockResolvedValue('A real catalog description.');

        const { jobData, dispatched } = await createJob(baseConfig);

        expect(getAppDescriptionMock).toHaveBeenCalledWith('Test.App', expect.anything());
        expect(jobData.package_config.description).toBe('A real catalog description.\nWinget: Test.App');
        expect(dispatched.description).toBe('A real catalog description.\nWinget: Test.App\nSource: IntuneGet.com');
      });

      it('never looks up a Custom. id that has no sourceType', async () => {
        getAppDescriptionMock.mockResolvedValue('A real catalog description.');
        const { jobData } = await createJob(baseConfig, { ...UPDATE_INFO, wingetId: 'Custom.Test.App' });
        expect(getAppDescriptionMock).not.toHaveBeenCalled();
        expect(jobData.package_config.description).toBeUndefined();
      });

      it('uses a prefetched map without starting its own lookup, and falls back to the generic text on a miss', async () => {
        getAppDescriptionMock.mockResolvedValue('Fetched on its own.');
        const prefetched = await createJob(baseConfig, UPDATE_INFO, new Map([['Test.App', 'Prefetched text.\nWinget: Test.App']]));
        expect(prefetched.jobData.package_config.description).toBe('Prefetched text.\nWinget: Test.App');

        const missed = await createJob(baseConfig, UPDATE_INFO, new Map());
        expect(missed.jobData.package_config.description).toBeUndefined();
        expect(missed.dispatched.description).toBe(GENERIC);
        expect(getAppDescriptionMock).not.toHaveBeenCalled();
      });

      it('keeps an explicit policy description unchanged and skips the lookup', async () => {
        getAppDescriptionMock.mockResolvedValue('A real catalog description.');

        const { jobData, dispatched } = await createJob({ ...baseConfig, description: 'Our own description' });

        expect(getAppDescriptionMock).not.toHaveBeenCalled();
        expect(jobData.package_config.description).toBe('Our own description');
        expect(dispatched.description).toBe('Our own description\nSource: IntuneGet.com');
      });

      it('skips the lookup for a custom source policy, as the cart path does', async () => {
        getAppDescriptionMock.mockResolvedValue('A real catalog description.');

        const { jobData } = await createJob({ ...baseConfig, sourceType: 'custom' });

        expect(getAppDescriptionMock).not.toHaveBeenCalled();
        expect(jobData.package_config.description).toBeUndefined();
      });

      it.each([
        ['a lookup error', () => getAppDescriptionMock.mockImplementation(async () => { throw new Error('catalog unavailable'); })],
        ['an empty result', () => getAppDescriptionMock.mockResolvedValue('')],
        ['a whitespace result', () => getAppDescriptionMock.mockResolvedValue('   ')],
        ['no catalog entry', () => getAppDescriptionMock.mockResolvedValue(undefined)],
      ])('falls back to the generic text without failing the job on %s', async (_label, arrange) => {
        arrange();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const { jobData, dispatched } = await createJob(baseConfig);

        expect(getAppDescriptionMock).toHaveBeenCalledWith('Test.App', expect.anything());
        expect(jobData.package_config.description).toBeUndefined();
        expect(dispatched.description).toBe(GENERIC);
        warn.mockRestore();
      });
    });

    it.each([true, false])('preserves old assignments for stored copy choice %s with legacy removal enabled', async (carryOverAssignments) => {
      const insertSpy = vi.fn();
      const supabase = createSupabaseMock({
        user_profiles: { singleResult: { data: { email: 'user@example.com' }, error: null } },
        user_settings: { maybeSingleResult: { data: { settings: { carryOverAssignments: !carryOverAssignments } }, error: null } },
        packaging_jobs: { insertSpy, singleResult: { data: { id: 'job-legacy' }, error: null } },
      });
      const trigger = makeTrigger(supabase);
      const policy = makePolicy({ assignmentMigration: {
        carryOverAssignments,
        removeAssignmentsFromPreviousApp: true,
      } });
      await (trigger as unknown as {
        createPackagingJob: (p: AppUpdatePolicy, u: typeof UPDATE_INFO, h: string) => Promise<{ id: string }>;
      }).createPackagingJob(policy, UPDATE_INFO, 'history-legacy');
      expect(insertSpy.mock.calls[0][0].package_config.assignmentMigration).toEqual({
        carryOverAssignments,
        removeAssignmentsFromPreviousApp: false,
      });
      expect(policy.deployment_config.assignmentMigration?.removeAssignmentsFromPreviousApp).toBe(true);
    });

    it('does not flag auto-supersedence when the user setting is off', async () => {
      const insertSpy = vi.fn();
      const supabase = createSupabaseMock({
        user_profiles: { singleResult: { data: { email: 'user@example.com' }, error: null } },
        user_settings: { maybeSingleResult: { data: null, error: null } },
        packaging_jobs: {
          insertSpy,
          singleResult: { data: { id: 'job-4' }, error: null },
        },
      });
      const trigger = makeTrigger(supabase);
      const policy = makePolicy({
        displayName: 'Test App',
        publisher: 'Test Publisher',
        architecture: 'x64',
        installerType: 'zip',
        installCommand: 'setup.exe /S',
        uninstallCommand: '',
        installScope: 'machine',
        detectionRules: [],
      } as Partial<DeploymentConfig>);

      await (trigger as unknown as {
        createPackagingJob: (
          p: AppUpdatePolicy,
          u: typeof UPDATE_INFO & { currentIntuneAppId?: string },
          h: string
        ) => Promise<{ id: string }>;
      }).createPackagingJob(
        policy,
        { ...UPDATE_INFO, currentIntuneAppId: 'prev-app-1' },
        'history-1'
      );

      expect(insertSpy).toHaveBeenCalledTimes(1);
      const jobData = insertSpy.mock.calls[0][0] as {
        package_config: Record<string, unknown>;
      };
      expect(jobData.package_config.autoSupersede).toBe(false);
      expect(jobData.package_config.supersedenceType).toBeUndefined();
    });
  });
});

describe('AutoUpdateTrigger curated licence attestation', () => {
  const acrobat = CURATED_APPS.find(app => app.id === 'acrobat-reader')!;
  const attestation = acrobat.licenceAttestation!;
  function setup(app = acrobat) {
    vi.clearAllMocks();
    curatedState.acceptances.clear();
    const fixture = signedFixture([releaseFixture(app)]);
    const original = { ...curatedState.envelope };
    Object.assign(curatedState.envelope, fixture.envelope);
    vi.stubEnv('CURATED_CATALOG_PUBLIC_KEYS', JSON.stringify(fixture.keys));
    const item = buildCuratedCartItem(app, fixture.envelope.payload.releases[0]);
    ensureQaDemandMock.mockResolvedValue({ state: 'passed', candidateId: null,
      identity: { executionProfileSha256: 'B'.repeat(64), presentationProfileSha256: 'D'.repeat(64) } });
    const insertSpy = vi.fn();
    const supabase = createSupabaseMock({ packaging_jobs: { insertSpy, singleResult: { data: { id: 'job-1' }, error: null } } });
    const trigger = makeTrigger(supabase);
    const policy = makePolicy({ ...item, assignments: [] } as unknown as DeploymentConfig);
    policy.winget_id = item.wingetId;
    policy.original_upload_history_id = 'prior-upload';
    policy.consecutive_failures = 0;
    vi.spyOn(trigger as never, 'verifyTenantConsent' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensurePsadtConfig' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensureCurrentPackageDefaults' as never).mockResolvedValue(undefined as never);
    vi.spyOn(trigger as never, 'createHistoryRecord' as never).mockResolvedValue({ id: 'history-1' } as never);
    const run = () => trigger.triggerAutoUpdate(policy, {
      wingetId: item.wingetId, currentVersion: '119.0.0.0', latestVersion: item.version,
      displayName: item.displayName, installerUrl: item.installerUrl, installerSha256: item.installerSha256,
      installerType: item.installerType, installScope: 'machine',
    }, { skipRateLimits: true });
    const restore = () => {
      ensureQaDemandMock.mockReset();
      Object.keys(curatedState.envelope).forEach(key => delete curatedState.envelope[key]);
      Object.assign(curatedState.envelope, original);
      vi.unstubAllEnvs();
    };
    // Exercise the second curated authorization inside the real QA demand path.
    const runResolved = async (overrides: { silentSwitches?: string } = {}) => {
      const resolved = await getLatestInstallerInfo({} as never, item.wingetId, app.architecture, app.scope);
      if (!resolved.ok) throw new Error(resolved.failure.message);
      const { ensureQaDemand } = await vi.importActual<typeof import('@/lib/qa/demand')>('@/lib/qa/demand');
      ensureQaDemandMock.mockImplementation(ensureQaDemand);
      return trigger.triggerAutoUpdate(policy, {
        ...resolved.info, currentVersion: '119.0.0.0', ...overrides,
      }, { skipRateLimits: true });
    };
    return { run, runResolved, insertSpy, restore, policy, trigger, item };
  }

  it.each(CURATED_APPS)('authorizes the resolved curated $id update through QA', async app => {
    const { runResolved, restore } = setup(app);
    try {
      const licence = app.licenceAttestation;
      if (licence) curatedState.acceptances.add(`tenant-1|${licence.id}|${licence.version}`);
      expect(await runResolved()).toMatchObject({ success: true, packagingJobId: 'job-1' });
      expect(ensureQaDemandMock).toHaveBeenCalledOnce();
    } finally { restore(); }
  });

  it('skips a curated QA profile mismatch without counting a policy failure', async () => {
    const { runResolved, trigger, insertSpy, restore } = setup(CURATED_APPS.find(app => app.id === 'zoom')!);
    try {
      const increment = vi.spyOn(trigger as never, 'incrementFailureCount' as never);
      const result = await runResolved({ silentSwitches: '/qn /norestart EXTRA=1' });
      expect(result).toMatchObject({ success: false, skipped: true, code: 'CURATED_RELEASE_UNAVAILABLE', skipReason: expect.stringContaining('differs from the approved curated release') });
      expect(increment).not.toHaveBeenCalled();
      expect(insertSpy).not.toHaveBeenCalled();
    } finally { restore(); }
  });

  it.each(['passed', 'verifying'])('keeps a custom install command in PSADT when verification is %s', async status => {
    const { policy, runResolved, item, insertSpy, restore } = setup(CURATED_APPS.find(app => app.id === 'zoom')!);
    const client = vi.spyOn(supabaseClient, 'getServerClientOrNull');
    try {
      const psadtConfig = { ...item.psadtConfig, installCommand: 'msiexec /i "test.msi" /qn EXTRA=1' };
      policy.deployment_config!.curatedSettingsMode = 'custom';
      policy.deployment_config!.psadtConfig = psadtConfig;
      const { identity } = normalizeQaWorkflowPackageInput(curatedWorkflowInput({ ...item, psadtConfig }));
      client.mockReturnValue(createSupabaseMock({
        curated_config_verifications: { maybeSingleResult: { data: {
          status, packager_commit: QA_PSADT_TOOLCHAIN.packagerCommit,
          execution_profile_sha256: identity.executionProfileSha256,
        }, error: null } },
      }) as never);
      const result = await runResolved();
      if (status === 'passed') {
        expect(result).toMatchObject({ success: true, packageProfileSha256: identity.executionProfileSha256 });
        expect(insertSpy).toHaveBeenCalledWith(expect.objectContaining({
          install_command: item.installCommand,
          package_config: expect.objectContaining({ psadtConfig: expect.objectContaining({ installCommand: psadtConfig.installCommand }) }),
        }));
      } else {
        expect(result).toMatchObject({ skipped: true, code: 'CURATED_CONFIG_VERIFICATION_REQUIRED' });
        expect(insertSpy).not.toHaveBeenCalled();
      }
    } finally { client.mockRestore(); restore(); }
  });

  it('counts an ordinary QA error before history creation as a policy failure', async () => {
    const { trigger, run, restore } = setup();
    try {
      curatedState.acceptances.add(`tenant-1|${attestation.id}|${attestation.version}`);
      const increment = vi.spyOn(trigger as never, 'incrementFailureCount' as never).mockResolvedValue(undefined as never);
      ensureQaDemandMock.mockRejectedValueOnce(new Error('QA unreachable'));
      expect(await run()).toMatchObject({ success: false, error: 'QA unreachable' });
      expect(increment).toHaveBeenCalledWith('policy-1', 'QA unreachable');
    } finally { restore(); }
  });

  it('skips without creating a job or QA demand until the tenant accepts the agreement', async () => {
    const { run, insertSpy, restore } = setup();
    try {
      curatedState.acceptances.add(`other-tenant|${attestation.id}|${attestation.version}`);
      curatedState.acceptances.add(`tenant-1|${attestation.id}|2025-01-01`);
      const result = await run();
      expect(result).toMatchObject({ success: false, skipped: true, code: 'CURATED_LICENCE_NOT_ACCEPTED' });
      expect(result.skipReason).toContain(attestation.title);
      expect(ensureQaDemandMock).not.toHaveBeenCalled();
      expect(insertSpy).not.toHaveBeenCalled();
    } finally { restore(); }
  });

  it('creates the job with an audit snapshot of the current acceptance', async () => {
    const { run, insertSpy, restore } = setup();
    try {
      curatedState.acceptances.add(`tenant-1|${attestation.id}|${attestation.version}`);
      const result = await run();
      expect(result).toMatchObject({ success: true, packagingJobId: 'job-1' });
      expect(insertSpy).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: 'tenant-1', package_config: expect.objectContaining({
        sourceType: 'curated',
        curatedLicenceAcceptance: expect.objectContaining({ attestationId: attestation.id, attestationVersion: attestation.version, acceptedByEmail: 'admin@contoso.test' }),
      }) }));
    } finally { restore(); }
  });
  it('uses the new release defaults for a tested-defaults policy without custom-settings QA', async () => {
    const { run, insertSpy, restore, policy } = setup();
    try {
      curatedState.acceptances.add(`tenant-1|${attestation.id}|${attestation.version}`);
      const config = policy.deployment_config as unknown as DeploymentConfig;
      config.curatedSettingsMode = 'tested-defaults';
      const title = { installTitlePattern: '{AppVendor} {AppName}', omitVendorWhenNamePrefixed: true };
      config.psadtConfig = { ...DEFAULT_PSADT_CONFIG, ...title, processesToClose: [{ name: 'old-custom', description: '' }], brandingCompanyName: 'Example Company' };
      expect(await run()).toMatchObject({ success: true });
      expect(insertSpy).toHaveBeenCalledWith(expect.objectContaining({ package_config: expect.objectContaining({
        curatedSettingsMode: 'tested-defaults', psadtConfig: expect.objectContaining({ ...title, processesToClose: [], brandingCompanyName: 'Example Company' }),
      }) }));
    } finally { restore(); }
  });
});


describe('hosted automatic scope gate', () => {
  it.each(['minor', 'major'] as const)('holds patch and unparseable changes before any DB work with %s', async scope => {
    const supabase = createSupabaseMock({});
    const trigger = makeTrigger(supabase);
    const policy = { ...makePolicy({}), consecutive_failures: 0, auto_update_scope: scope };
    for (const [currentVersion, latestVersion] of [['1.0.0', '1.0.1'], ['unknown', '2.0']]) {
      const result = await trigger.triggerAutoUpdate(policy, { ...UPDATE_INFO, currentVersion, latestVersion });
      expect(result).toMatchObject({ success: false, skipped: true, code: 'UPDATE_SCOPE_HELD' });
      expect(result.skipReason).toContain('scope');
    }
    expect(supabase.from).not.toHaveBeenCalled();
  });
  it('manual bypass retains the normal deployment configuration guard', async () => {
    const supabase = createSupabaseMock({});
    const policy = { ...makePolicy({}), deployment_config: null, consecutive_failures: 0, auto_update_scope: 'major' as const };
    const result = await makeTrigger(supabase).triggerAutoUpdate(policy, { ...UPDATE_INFO, latestVersion: '1.0.1' }, { bypassUpdateScope: true });
    expect(result.error).toBe('No deployment configuration saved for this policy');
    expect(result.skipped).not.toBe(true);
  });
});


describe('manual update failure tracking preserves stored policy choices', () => {
  it.each(['auto_update', 'notify', 'ignore', 'pin_version'] as const)('only pauses a stored automatic policy: %s', async policyType => {
    const updateSpy = vi.fn();
    const trigger = makeTrigger(createSupabaseMock({ app_update_policies: {
      singleResult: { data: { policy_type: policyType, consecutive_failures: 2, updated_at: 'revision' }, error: null }, updateSpy,
    } }));
    vi.spyOn(trigger as unknown as { verifyTenantConsent: () => Promise<boolean> }, 'verifyTenantConsent')
      .mockRejectedValueOnce(new Error('synthetic consent read failure'));
    const policy = { ...makePolicy({ displayName: 'App' }), consecutive_failures: 0 };
    const result = await trigger.triggerAutoUpdate(policy, UPDATE_INFO,
      { skipRateLimits: true, skipPriorDeploymentCheck: true });
    expect(result).toMatchObject({ success: false, error: 'synthetic consent read failure' });
    expect(updateSpy).toHaveBeenCalledOnce();
    const change = updateSpy.mock.calls[0][0];
    expect(change.consecutive_failures).toBe(3);
    if (policyType === 'auto_update') expect(change.is_enabled).toBe(false);
    else expect(change).not.toHaveProperty('is_enabled');
  });
});


describe('trigger pause owner notices', () => {
  it('leaves the policy alone when the failure counter cannot be read', async () => {
    const updateSpy = vi.fn();
    const trigger = makeTrigger(createSupabaseMock({ app_update_policies: {
      singleResult: { data: null, error: { code: '503' } }, updateSpy,
    } }));
    await trigger['incrementFailureCount']('policy');
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('re-reads a conflicting increment and only notifies after the pause commits', async () => {
    notifyPaused.mockClear();
    const state = { policy_type: 'auto_update', is_enabled: true, consecutive_failures: 1, updated_at: 'first' };
    const table = { conflict: true, singleResult: { data: state, error: null }, updateSpy: vi.fn() };
    table.updateSpy.mockImplementationOnce(() => {
      state.consecutive_failures = 2;
      state.updated_at = 'second';
    }).mockImplementationOnce(() => { table.conflict = false; });
    const trigger = makeTrigger(createSupabaseMock({ app_update_policies: table }));
    await trigger['incrementFailureCount']('policy');
    expect(table.updateSpy).toHaveBeenCalledTimes(2);
    expect(table.updateSpy).toHaveBeenLastCalledWith(expect.objectContaining({ consecutive_failures: 3, is_enabled: false }));
    expect(notifyPaused).toHaveBeenCalledOnce();
  });

  it.each([['auto_update', true, true], ['auto_update', false, false], ['notify', true, false]] as const)('notifies the owner only on an enabled automatic pause: %s/%s', async (policyType, enabled, expected) => {
    notifyPaused.mockClear();
    const trigger = makeTrigger(createSupabaseMock({ app_update_policies: { singleResult: { data: { policy_type: policyType, is_enabled: enabled, consecutive_failures: 2, updated_at: 'revision', user_id: 'fixture-owner', winget_id: 'Fixture.App', tenant_id: 'fixture-tenant' }, error: null } } }));
    await (trigger as unknown as { incrementFailureCount: (id: string, error: string) => Promise<void> }).incrementFailureCount('fixture-policy', 'Fixture failure');
    expect(notifyPaused).toHaveBeenCalledTimes(expected ? 1 : 0);
    if (expected) expect(notifyPaused).toHaveBeenCalledWith({ userId: 'fixture-owner', policyId: 'fixture-policy', wingetId: 'Fixture.App', tenantId: 'fixture-tenant', failures: 3, lastError: 'Fixture failure' });
  });
  it('records a created history row as failed when job creation throws', async () => {
    const trigger = makeTrigger(createSupabaseMock({}));
    const policy = { ...makePolicy({ displayName: 'Fixture app' }), consecutive_failures: 0 };
    vi.spyOn(trigger as never, 'verifyTenantConsent' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensurePsadtConfig' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensureCurrentPackageDefaults' as never).mockResolvedValue(undefined as never);
    vi.spyOn(trigger as never, 'createHistoryRecord' as never).mockResolvedValue({ id: 'fixture-history' } as never);
    vi.spyOn(trigger as never, 'createPackagingJob' as never).mockRejectedValue(new Error('Fixture job failure') as never);
    const failed = vi.spyOn(trigger, 'markUpdateFailed').mockResolvedValue(true);
    ensureQaDemandMock.mockResolvedValue({ state: 'passed', identity: { executionProfileSha256: 'A'.repeat(64) } });
    const result = await trigger.triggerAutoUpdate(policy, UPDATE_INFO, { skipRateLimits: true, skipPriorDeploymentCheck: true, bypassUpdateScope: true });
    expect(result).toMatchObject({ success: false, error: 'Fixture job failure' });
    expect(failed).toHaveBeenCalledWith('fixture-history', 'Fixture job failure');
  });
});


describe('unresolved hosted dispatch admission', () => {
  it.each([false, true])('keeps uncertain dispatch through cleanup/admission after an intervening 429: %s', async intervening429 => {
    vi.clearAllMocks(); getApprovalFailuresMock.mockResolvedValue([]);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.invalid');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fixture-service');
    const retained: Record<string, unknown> = { id: 'uncertain-job', is_auto_update: true,
      status: 'failed', updated_at: '2026-11-22T00:00:00Z',
      auto_update_policy_id: 'policy-1', package_config: { autoUpdateHistoryId: 'prior-history' },
      error_code: 'WORKFLOW_DISPATCH_UNRECONCILED', error_details: {}, github_run_id: null, callback_run_id: null };
    if (intervening429) {
      const at = Date.parse('2026-11-22T00:00:00Z');
      const uncertain = dispatchRateLimitHold(new WorkflowDispatchUnconfirmedError(503, at, 'A'.repeat(64)), null, at)!;
      const rejected = dispatchRateLimitHold(new WorkflowDispatchRateLimitError(429, new Date(at + 180_000).toISOString()), uncertain.error_details, at + 120_000)!;
      // The following identity rejection is no longer marked UNCONFIRMED.
      Object.assign(retained, { error_code: 'WORKFLOW_DISPATCH_IDENTITY_CHANGED', error_details: rejected.error_details });
      expect(rejected.error_details).toMatchObject({ [UNCONFIRMED_AT_KEY]: new Date(at).toISOString() });
    }
    let deleted = false;
    const policyWrite = vi.fn();
    const cleanupClient = { from: (table: string) => {
      const query = { select: () => query, eq: () => query,
        single: async () => ({ error: null, data: table === 'packaging_jobs' ? retained
          : table === 'auto_update_history' ? { status: 'failed' } : { consecutive_failures: 0, policy_type: 'auto_update' } }),
        update: (value: Record<string, unknown>) => {
          if (table === 'packaging_jobs') Object.assign(retained, value);
          if (table === 'app_update_policies') policyWrite(value);
          return query;
        },
        delete: () => { deleted = true; return query; },
        then: (resolve: (value: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve),
      }; return query;
    } };
    vi.mocked(createClient).mockReturnValueOnce(cleanupClient as never);
    try {
      await handleAutoUpdateJobCompletion('uncertain-job', 'failed', 'Changed inputs');
      expect(deleted).toBe(false);
      expect(retained.archived_at).toEqual(expect.any(String));
      expect(policyWrite).not.toHaveBeenCalled();
      const supabase = createSupabaseMock({ packaging_jobs: { checkpointResult: {
        data: deleted ? null : { id: retained.id }, error: null,
      } } });
      const trigger = makeTrigger(supabase);
      const policy = { ...makePolicy({ displayName: 'App', psadtConfig: DEFAULT_PSADT_CONFIG }),
        original_upload_history_id: 'prior-upload', consecutive_failures: 0, last_auto_update_version: null };
      vi.spyOn(trigger as never, 'verifyTenantConsent' as never).mockResolvedValue(true as never);
      const history = vi.spyOn(trigger as never, 'createHistoryRecord' as never);
      const job = vi.spyOn(trigger as never, 'createPackagingJob' as never);
      expect(await trigger.triggerAutoUpdate(policy, UPDATE_INFO, { skipRateLimits: true }))
        .toMatchObject({ success: false, skipped: true, skipReason: expect.stringContaining('unresolved') });
      expect(history).not.toHaveBeenCalled(); expect(job).not.toHaveBeenCalled();
      const lookup = supabase.from.mock.results[0].value;
      expect(lookup.or).toHaveBeenCalledWith(expect.stringContaining(intervening429 ? UNCONFIRMED_AT_KEY : String(retained.error_code)));
    } finally { vi.unstubAllEnvs(); }
  });
  it.each([null, '2.0.0'])('holds an existing same-version checkpoint even when the policy marker is %s', async marker => {
    vi.clearAllMocks(); getApprovalFailuresMock.mockResolvedValue([]);
    ensureQaDemandMock.mockResolvedValue({ state: 'passed', candidateId: null,
      identity: { executionProfileSha256: 'A'.repeat(64), presentationProfileSha256: 'B'.repeat(64) } });
    const supabase = createSupabaseMock({ packaging_jobs: { checkpointResult: { data: { id: 'prior-uncertain' }, error: null } } });
    const trigger = makeTrigger(supabase);
    const policy = { ...makePolicy({ displayName: 'App', psadtConfig: DEFAULT_PSADT_CONFIG }),
      original_upload_history_id: 'prior-upload', consecutive_failures: 0, last_auto_update_version: marker };
    vi.spyOn(trigger as never, 'verifyTenantConsent' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensurePsadtConfig' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'ensureCurrentPackageDefaults' as never).mockResolvedValue(undefined as never);
    const history = vi.spyOn(trigger as never, 'createHistoryRecord' as never).mockResolvedValue({ id: 'new-history' } as never);
    const job = vi.spyOn(trigger as never, 'createPackagingJob' as never).mockResolvedValue({ id: 'new-job' } as never);
    const result = await trigger.triggerAutoUpdate(policy, UPDATE_INFO, { skipRateLimits: true });
    expect(result).toMatchObject({ success: false, skipped: true, skipReason: expect.stringContaining('unresolved') });
    expect(history).not.toHaveBeenCalled();expect(job).not.toHaveBeenCalled();
    const lookup = supabase.from.mock.results.find((_, index) => supabase.from.mock.calls[index][0] === 'packaging_jobs')!.value;
    expect(lookup.eq).toHaveBeenCalledWith('version', UPDATE_INFO.latestVersion);
    expect(lookup.eq).toHaveBeenCalledWith('auto_update_policy_id', policy.id);
    expect(lookup.eq).toHaveBeenCalledWith('user_id', policy.user_id);
    expect(lookup.eq).toHaveBeenCalledWith('tenant_id', policy.tenant_id);
  });
});

describe('unfinished hosted auto-updates', () => {
  function setup(cancel?: ReturnType<typeof vi.fn>, removed = false) {
    vi.clearAllMocks();
    const jobs: Record<string, unknown>[] = [];
    const read = vi.fn((filters: Record<string, string>, condition: string) => {
      const statuses = condition.match(/status\.in\.\(([^)]+)\)/)?.[1].split(',') ?? [];
      const codes = condition.match(/error_code\.in\.\(([^)]+)\)/)?.[1].split(',') ?? [];
      const data = jobs.find(job => {
        if (!Object.entries(filters).every(([key, value]) => job[key] === value)) return false;
        const active = statuses.includes(String(job.status))
          && !(condition.includes('archived_at.is.null') && job.archived_at)
          && !(condition.includes('cancelled_at.is.null') && job.cancelled_at);
        const uncertain = condition.includes('github_run_id.is.null,callback_run_id.is.null')
          && !job.github_run_id && !job.callback_run_id && codes.includes(String(job.error_code));
        return active || uncertain || (condition.includes('and(status.eq.failed,error_code.eq.QA_RESULT_UNAVAILABLE)')
          && job.status === 'failed' && job.error_code === 'QA_RESULT_UNAVAILABLE');
      });
      return { data: data ?? null, error: null };
    });
    const policyWrite = vi.fn();
    const supabase = createSupabaseMock({ packaging_jobs: {
      checkpointRead: read, insertSpy: vi.fn(job => jobs.push(job)), throwOnError: cancel,
      matches: filters => jobs.filter(job => Object.entries(filters).every(([key, value]) => job[key] === value)),
      singleResult: { data: { id: 'new-job' }, error: null },
    }, upload_history: { maybeSingleSpy: vi.fn(() => ({
      data: removed && jobs.length ? { removed_at: new Date().toISOString() } : null,
      error: !removed && cancel && jobs.length ? {} : null,
    })) },
      app_update_policies: { updateSpy: policyWrite } });
    const trigger = makeTrigger(supabase);
    const policy = { ...makePolicy({ displayName: 'App', psadtConfig: DEFAULT_PSADT_CONFIG }),
      original_upload_history_id: 'prior-upload', consecutive_failures: 0 };
    ensureQaDemandMock.mockResolvedValue({ state: 'waiting', candidateId: 'candidate',
      identity: { executionProfileSha256: 'A'.repeat(64), presentationProfileSha256: 'B'.repeat(64) } });
    vi.spyOn(trigger as never, 'verifyTenantConsent' as never).mockResolvedValue(true as never);
    vi.spyOn(trigger as never, 'checkRateLimits' as never).mockResolvedValue({ allowed: true } as never);
    vi.spyOn(trigger as never, 'ensureCurrentPackageDefaults' as never).mockResolvedValue(undefined as never);
    const history = vi.spyOn(trigger as never, 'createHistoryRecord' as never).mockResolvedValue({ id: 'history' } as never);
    const failures = vi.spyOn(trigger as never, 'incrementFailureCount' as never).mockResolvedValue(undefined as never);
    const run = (latestVersion = UPDATE_INFO.latestVersion, manual = false) =>
      trigger.triggerAutoUpdate(policy, { ...UPDATE_INFO, latestVersion, currentIntuneAppId: cancel ? 'app' : null }, manual
        ? { skipRateLimits: true, skipPriorDeploymentCheck: true, bypassUpdateScope: true }
        : { admitViaQaResume: true });
    return { jobs, run, history, failures, read, policyWrite, supabase };
  }

  it.each([[true, false], [false, false], [true, true]])(
    'retries only the guarded cancellation once, retry succeeds: %s, removed: %s', async (succeeds, removed) => {
      const cancel = vi.fn().mockRejectedValueOnce(new Error('private'));
      if (succeeds) cancel.mockResolvedValue({});
      else cancel.mockRejectedValue(new Error('private'));
      const { run, policyWrite, supabase } = setup(cancel, removed);
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      onTestFinished(() => log.mockRestore());
      expect(await run()).toMatchObject({ skipped: true, code: removed ? 'POLICY_CHANGED' : 'SAVED_SETTINGS_UNVERIFIED' });
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(policyWrite).toHaveBeenCalledTimes(removed ? 1 : 0);
      expect(log.mock.calls).toEqual(succeeds ? [] : [['Stop tracking after job insert', 'CANCELLATION_INCOMPLETE']]);
      const writes = supabase.from.mock.results.map(result => result.value)
        .filter(query => query.update.mock.calls[0]?.[0].status === 'cancelled' && query.in.mock.calls.length);
      expect(writes).toHaveLength(2);
      for (const query of writes) {
        expect(query.update.mock.calls[0][0].error_code).toBe(removed ? 'UPDATE_SOURCE_REMOVED' : 'UPDATE_SOURCE_UNVERIFIED');
        expect(query.in.mock.calls).toEqual([['id', ['new-job']], ['status', ['queued', 'awaiting_qa']]]);
        expect(query.eq.mock.calls).toEqual([['user_id', 'user-1'], ['tenant_id', 'tenant-1']]);
        expect(query.is.mock.calls).toEqual([['github_run_id', null], ['callback_run_id', null]]);
      }
    });

  it.each([
    [null, true], ['not_applicable', true], ['retained_committed_app', true],
    ['create_refused', false], ['deleted_uncommitted_app', false], ['create_not_attempted', false],
  ])('checks prior create evidence before scheduling with state %s', async (state, held) => {
    const { jobs, run, history } = setup();
    await run();
    Object.assign(jobs[0], { status: 'failed', callback_run_id: '123', upload_started_at: 'earlier',
      archived_at: 'earlier', auto_update_policy_id: null, is_auto_update: false, state });
    expect(await run()).toMatchObject(held ? { skipped: true, skipReason: expect.stringContaining('Check Intune') } : { success: true });
    expect(history).toHaveBeenCalledTimes(held ? 1 : 2);
    expect(await run('3.0.0')).toMatchObject({ success: true });
  });

  it('does not automatically repeat an unavailable test result for the same version', async () => {
    const { jobs, run, history } = setup();
    await run();
    Object.assign(jobs[0], { status: 'failed', error_code: 'QA_RESULT_UNAVAILABLE' });
    expect(await run()).toMatchObject({ skipped: true, skipReason: expect.stringContaining('installation test') });
    expect(history).toHaveBeenCalledOnce();
    expect(await run('3.0.0')).toMatchObject({ success: true });
  });

  it('holds scheduling while a manual upload has a pending publication marker', async () => {
    const { jobs, run, history } = setup();
    await run();
    Object.assign(jobs[0], { status: 'uploading', auto_update_policy_id: null, is_auto_update: false,
      error_code: 'WORKFLOW_RESULT_UNKNOWN' });
    expect(await run()).toMatchObject({ skipped: true, skipReason: expect.stringContaining('Check Intune') });
    expect(history).toHaveBeenCalledOnce();
  });

  it('holds a possible publication for the scheduler and permits a confirmed manual redeploy', async () => {
    const { jobs, run, history } = setup();
    expect(await run()).toMatchObject({ success: true });
    Object.assign(jobs[0], { status: 'failed', github_run_id: '123', error_code: 'WORKFLOW_RESULT_UNKNOWN' });
    expect(await run()).toMatchObject({ skipped: true, skipReason: expect.stringContaining('Check Intune') });
    expect(history).toHaveBeenCalledOnce();
    expect(await run(undefined, true)).toMatchObject({ success: true });
    expect(jobs).toHaveLength(2);
  });

  it('blocks an archived uncertain dispatch even when no active job remains', async () => {
    const { jobs, run, history } = setup();
    await run();
    Object.assign(jobs[0], { status: 'failed', archived_at: 'yesterday', error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED' });
    expect(await run()).toMatchObject({ skipped: true, skipReason: expect.stringContaining('unresolved') });
    expect(history).toHaveBeenCalledOnce();
    expect(jobs).toHaveLength(1);
  });

  it.each(['awaiting_qa', 'blocked_upstream', 'queued', 'packaging', 'uploading'])(
    'creates one job across two daily runs and explains a manual retry while %s', async status => {
      const { jobs, run, history, failures } = setup();
      expect(await run()).toMatchObject({ success: true });
      expect(jobs[0].status).toBe('awaiting_qa');
      Object.assign(jobs[0], { status, github_run_id: '123' });
      expect(await run()).toMatchObject({ skipped: true, code: 'UPDATE_IN_PROGRESS' });
      expect(await run(undefined, true)).toMatchObject({ skipped: true, skipReason: expect.stringContaining('2.0.0') });
      expect(jobs).toHaveLength(1);
      expect(history).toHaveBeenCalledOnce();
      expect(failures).not.toHaveBeenCalled();
      expect(await run('3.0.0')).toMatchObject({ success: true });
    });

  it.each([
    { status: 'completed' }, { status: 'deployed' }, { status: 'duplicate_skipped' },
    { status: 'failed' }, { status: 'qa_failed' }, { status: 'cancelled' },
    { archived_at: 'yesterday' }, { cancelled_at: 'yesterday' },
    { auto_update_policy_id: 'other' }, { tenant_id: 'other' },
  ])('allows another job after %j', async change => {
    const { jobs, run } = setup();
    expect(await run()).toMatchObject({ success: true });
    Object.assign(jobs[0], change);
    expect(await run()).toMatchObject({ success: true });
    expect(jobs).toHaveLength(2);
  });

  it.each(['returned', 'thrown'])('fails closed on a %s read error without penalizing the policy', async kind => {
    const { read, run, jobs, history, failures } = setup();
    read.mockImplementationOnce(() => {
      if (kind === 'thrown') throw new Error('unavailable');
      return { data: null, error: { message: 'unavailable' } } as never;
    });
    expect(await run()).toMatchObject({ success: false, error: expect.stringContaining('Try again') });
    expect(jobs).toHaveLength(0);
    expect(history).not.toHaveBeenCalled();
    expect(failures).not.toHaveBeenCalled();
  });
});

describe('hosted saved settings repair', () => {
  it.each(['edit', 'heartbeat', 'read error', 'conflict'])('handles %s before building the next job', async scenario => {
    const insertSpy = vi.fn();
    const updateSpy = vi.fn();
    const assignments = [{ type: 'allUsers', intent: 'required' }] as const;
    const updated_at = '2026-12-20T10:10:00Z';
    const tables = {
      upload_history: { maybeSingleResult: { data: { packaging_job_id: 'prior' }, error: scenario === 'read error' ? {} : null } },
      packaging_jobs: { insertSpy, singleResult: { data: { id: 'new' }, error: null },
        maybeSingleResult: { data: { id: 'prior', package_config: { assignments: [] },
          completed_at: '2026-12-20T10:00:00Z', updated_at,
          packager_heartbeat_at: scenario === 'heartbeat' ? updated_at : null }, error: null } },
      app_update_policies: { updateSpy, conflict: scenario === 'conflict' },
    };
    const client = createSupabaseMock(tables);
    const trigger = makeTrigger(client);
    const policy = { ...makePolicy({ assignments: [...assignments], displayName: 'App', psadtConfig: DEFAULT_PSADT_CONFIG,
      allowAvailableUninstall: false }), original_upload_history_id: 'upload', consecutive_failures: 0 };
    vi.spyOn(trigger as never, 'verifyTenantConsent').mockResolvedValue(true as never);
    const backfill = vi.spyOn(trigger as never, 'ensurePsadtConfig').mockResolvedValue(true as never);
    const failure = vi.spyOn(trigger as never, 'incrementFailureCount');
    vi.spyOn(trigger as never, 'ensureCurrentPackageDefaults').mockResolvedValue(undefined as never);
    vi.spyOn(trigger as never, 'createHistoryRecord').mockResolvedValue({ id: 'history' } as never);
    ensureQaDemandMock.mockResolvedValue({ state: 'passed', identity: { executionProfileSha256: 'A'.repeat(64) } });
    const run = () => trigger.triggerAutoUpdate(policy, { ...UPDATE_INFO, currentIntuneAppId: 'app' }, { skipRateLimits: true });
    if (scenario === 'read error' || scenario === 'conflict') {
      expect(await run()).toMatchObject({
        skipped: true, code: 'SAVED_SETTINGS_UNVERIFIED',
        skipReason: 'Saved app settings could not be verified. No update was started. Try again shortly.',
      });
      expect(backfill).not.toHaveBeenCalled();
      expect(failure).not.toHaveBeenCalled();
      expect(insertSpy).not.toHaveBeenCalled();
      tables.upload_history.maybeSingleResult.error = null;
      tables.app_update_policies.conflict = false;
    }
    expect(await run()).toMatchObject({ success: true });
    expect(insertSpy).toHaveBeenCalledTimes(1);
    expect(insertSpy.mock.calls[0][0].package_config).toMatchObject(scenario === 'heartbeat'
      ? { assignments } : { assignments: [], assignmentsSource: 'settings' });
    if (scenario === 'heartbeat') expect(updateSpy).not.toHaveBeenCalled();
    else expect(updateSpy.mock.invocationCallOrder[0]).toBeLessThan(backfill.mock.invocationCallOrder[0]);
  });
});

it.each([
  'settings', 'failure count', 'failed', 'eligible', 'companion',
] as const)('logs only the code for %s query failures', async failure => {
  const error = { code: '42501', message: 'private@example.test tenant-secret', details: 'tenant-secret private@example.test', hint: 'private hint' };
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => { errors.mockRestore(); warnings.mockRestore(); });
  const jobs = { singleResult: { data: { id: 'standard' }, error: null as unknown }, insertSpy: vi.fn() };
  jobs.insertSpy.mockImplementationOnce(() => {}).mockImplementationOnce(() => { jobs.singleResult.error = error; });
  const trigger = makeTrigger(createSupabaseMock({
    user_settings: { maybeSingleResult: { data: null, error: failure === 'settings' ? error : null } },
    auto_update_history: { terminalError: error },
    app_update_policies: { terminalError: error, singleResult: { data: null, error } },
    packaging_jobs: jobs,
  }));
  const assignments = [{ type: 'allUsers', intent: 'updateOnly' }];
  const policy = makePolicy({ assignments, updateOnlyCompanion: {
    intuneDisplayName: 'Companion', assignments, currentIntuneAppId: 'old', uploadHistoryId: 'upload', deployedVersion: '1',
  } } as Partial<DeploymentConfig>);
  await ({
    settings: () => trigger['getUserUpdateSettings']('secret-user'),
    'failure count': () => trigger['incrementFailureCount']('policy'),
    failed: () => trigger.markUpdateFailed('history', 'failure'),
    eligible: () => trigger.getEligiblePolicies(),
    companion: () => trigger['createPackagingJob'](policy, UPDATE_INFO, 'history'),
  })[failure]();
  const logs = JSON.stringify([errors.mock.calls, warnings.mock.calls]);
  expect(logs).not.toMatch(/private@example\.test|tenant-secret|private hint|secret-user/);
  expect(logs).toContain('42501');
});
