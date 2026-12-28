import { beforeEach, describe, expect, it, vi } from 'vitest';

const upsert = vi.hoisted(() => vi.fn().mockResolvedValue({ error: null }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ from: () => ({ upsert }) }) }));

const { getLiveInstallersMock } = vi.hoisted(() => ({
  getLiveInstallersMock: vi.fn(),
}));

vi.mock('@/lib/manifest-api', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/manifest-api')>(),
  getLiveInstallers: getLiveInstallersMock,
}));

import {
  reconcileCatalogInstaller,
  selectTrustedCatalogInstaller,
} from '@/lib/catalog-installer-reconciliation';
import { selectQaVmInstaller, selectWingetInstaller } from './qa/candidate';
import { buildQaCatalogTestConfig } from './qa/test-config';
import { resolveUpdateInstallerScopes } from './auto-update/installer-scope';
import { InstallerPreflightError } from '@/lib/installer-preflight';
import { GitHubUnavailableError, normalizeInstaller } from '@/lib/manifest-api';
import type { Win32CartItem } from '@/types/upload';
import type { NormalizedInstaller } from '@/types/winget';

const sha256 = 'A'.repeat(64);
const operaInstallers: NormalizedInstaller[] = [
  {
    architecture: 'x64',
    url: 'https://example.test/opera.exe',
    sha256,
    type: 'exe',
    scope: 'user',
    silentArgs: '/silent /allusers=0',
  },
  {
    architecture: 'x64',
    url: 'https://example.test/opera.exe',
    sha256,
    type: 'exe',
    scope: 'machine',
    silentArgs: '/silent /allusers=1',
  },
];

function operaItem(overrides: Partial<Win32CartItem> = {}): Win32CartItem {
  return {
    appSource: 'win32',
    wingetId: 'Opera.Opera',
    displayName: 'Opera Browser',
    publisher: 'Opera Software',
    version: '134.0.5954.46',
    architecture: 'x64',
    installScope: 'machine',
    installerType: 'exe',
    installerUrl: 'https://example.test/opera.exe',
    installerSha256: sha256,
    installCommand: '"opera.exe" /silent /allusers=0',
    uninstallCommand: 'REGISTRY_UNINSTALL:Opera Stable',
    detectionRules: [],
    psadtConfig: {} as Win32CartItem['psadtConfig'],
    id: 'opera',
    addedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('Unity Hub installer lifecycle', () => {
  const wingetId = 'Unity.UnityHub';
  const version = '4.0.4';
  const family = 'UnityTechnologies.UnityHub_2vrhnee42bhxm';
  const entries = (['x64', 'arm64'] as const).flatMap(Architecture => {
    const base = `https://public-cdn.cloud.unity3d.com/hub/prod/${version}/UnityHubSetup-${version}-${Architecture}`;
    return [
      { Architecture, InstallerType: 'nullsoft', Scope: 'machine', InstallerSha256: sha256,
        InstallerUrl: base + '-msix-converter.exe' },
      { Architecture, InstallerType: 'msix', PackageFamilyName: family,
        InstallerSha256: (Architecture === 'x64' ? 'B' : 'C').repeat(64), InstallerUrl: base + '.msix' },
    ] as const;
  });
  const request = { wingetId, version, installScope: 'machine' } as const;

  it.each([
    { installCommand: 'custom.exe /quiet' },
    { uninstallCommand: 'remove.exe' },
    { customDetection: true },
  ])('rejects a converter override %j', async override => {
    getLiveInstallersMock.mockResolvedValueOnce(entries.map(i => normalizeInstaller(i)));
    await expect(reconcileCatalogInstaller(operaItem({
      ...request, displayName: 'Unity Hub', installerUrl: entries[0].InstallerUrl,
      installCommand: '/S', uninstallCommand: 'REGISTRY_UNINSTALL:Unity Hub',
      psadtConfig: override as Win32CartItem['psadtConfig'],
    }))).rejects.toMatchObject({ retryable: false, message: expect.stringMatching(/remove.*deploy again/i) });
  });

  it.each(['REGISTRY_UNINSTALL', 'REGISTRY_UNINSTALL_KEY', 'REGISTRY_UNINSTALL_PRODUCT'])(
    'replaces generated %s markers after a display name change', async marker => {
      getLiveInstallersMock.mockResolvedValueOnce(entries.map(i => normalizeInstaller(i)));
      const { item } = await reconcileCatalogInstaller(operaItem({
        ...request, displayName: 'Unity Hub (Contoso)', installerUrl: entries[0].InstallerUrl,
        installCommand: '/S', uninstallCommand: marker + ':Unity Technologies - Hub:Unity Hub',
      }));
      expect(item.uninstallCommand).toBe('MSIX_UNINSTALL:UnityTechnologies.UnityHub');
    });

  it.each([{ installCommand: 'custom.exe /quiet' }, { uninstallCommand: 'remove.exe' }])(
    'rejects a legacy converter command outside PSADT %j', async command => {
      getLiveInstallersMock.mockResolvedValueOnce(entries.map(i => normalizeInstaller(i)));
      await expect(reconcileCatalogInstaller(operaItem({
        ...request, displayName: 'Unity Hub', installerUrl: entries[0].InstallerUrl,
        installCommand: '/S', uninstallCommand: 'REGISTRY_UNINSTALL:Unity Hub', ...command,
      }))).rejects.toMatchObject({ retryable: false, message: expect.stringMatching(/remove.*deploy again/i) });
    });

  it.each(['x64', 'arm64'] as const)('uses the trusted %s MSIX across paths', async architecture => {
    const expected = entries.find(i => i.Architecture === architecture && i.InstallerType === 'msix')!;
    expect(selectWingetInstaller(entries, architecture, 'machine', wingetId)).toBe(expected);
    expect(resolveUpdateInstallerScopes(wingetId, {
      installers: entries, installer_type: 'nullsoft', installer_scope: 'machine',
      installer_url: entries[0].InstallerUrl, installer_sha256: sha256, silent_args: '/S',
    }, architecture).selected).toBe(expected);
    if (architecture === 'x64') expect(selectQaVmInstaller(entries, wingetId)?.installer).toBe(expected);
    const qa = buildQaCatalogTestConfig({ app: { wingetId, version, name: 'Unity Hub', publisher: 'Unity' },
      installer: expected, manifest: {} });
    getLiveInstallersMock.mockResolvedValueOnce(entries.map(i => normalizeInstaller(i)));
    const { item } = await reconcileCatalogInstaller(operaItem({
      ...request, architecture, displayName: 'Unity Hub', installerType: 'nullsoft',
      installerUrl: entries.find(i => i.Architecture === architecture)!.InstallerUrl,
      installCommand: 'setup.exe /S', uninstallCommand: 'REGISTRY_UNINSTALL:Unity Hub',
    }));
    expect(item).toMatchObject({ installerType: 'msix', installerUrl: expected.InstallerUrl,
      installerSha256: expected.InstallerSha256, installScope: 'machine',
      uninstallCommand: 'MSIX_UNINSTALL:UnityTechnologies.UnityHub' });
    expect(item.installCommand).toContain('.msix');
    expect(qa.scope).toBe('machine');
    expect(qa.uninstallCommand).toBe(item.uninstallCommand);
    expect(qa.detectionRules).toEqual(item.detectionRules);
    expect(JSON.stringify(item.detectionRules)).toContain('Get-AppxProvisionedPackage');
    expect(item.psadtConfig.detectionRules).toEqual(item.detectionRules);
  });

  it.each(['3.22.6', '3.22.2'])('keeps the normal %s EXE', oldVersion => {
    const exe = { ...entries[0], InstallerUrl: `https://example.test/UnityHubSetup-${oldVersion}-x64.exe` };
    const installers = oldVersion === '3.22.6' ? [entries[1], exe] : [exe];
    expect(selectQaVmInstaller(installers, wingetId)?.installer).toBe(exe);
    expect(selectTrustedCatalogInstaller(installers.map(i => normalizeInstaller(i)),
      { ...request, version: oldVersion })?.url).toBe(exe.InstallerUrl);
  });

  it('prevents update fallback to the converter row or its hash', () => {
    for (const installers of [[], [entries[0]], [entries[0], { ...entries[1], InstallerSha256: '' }]]) {
      expect(resolveUpdateInstallerScopes(wingetId, {
        installers, installer_scope: 'machine', installer_type: 'nullsoft', installer_url: entries[0].InstallerUrl, installer_sha256: sha256,
      })).toMatchObject({ selected: null, scopeMismatch: true });
    }
  });

  it('refuses the converter when only another architecture has an MSIX', () => {
    const missing = [entries[0], entries[3]];
    expect(selectQaVmInstaller(missing, wingetId)).toBeNull();
    expect(selectWingetInstaller(missing, 'x64', 'machine', wingetId)).toBeNull();
    expect(selectTrustedCatalogInstaller(missing.map(i => normalizeInstaller(i)), request)).toBeNull();
    expect(selectQaVmInstaller(missing, 'Other.App')?.installer).toBe(entries[0]);
  });
});

describe('catalog installer reconciliation', () => {
  it('retains the registered version when refreshing a stale catalog installer', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.test');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'stub');
    try {
      const entries = [{ DisplayVersion: '3.12.10150.0' }];
      getLiveInstallersMock.mockResolvedValueOnce([{ ...operaInstallers[1], appsAndFeaturesEntries: entries }]);
      await reconcileCatalogInstaller(operaItem({ wingetId: 'Python.Python.3.12', displayName: 'Python 3.12',
        version: '3.12.10', installerUrl: 'https://example.test/old.exe' }));
      expect(upsert.mock.calls[0][0].installers[0].AppsAndFeaturesEntries).toEqual(entries);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('redacts database errors when refreshing a stale installer', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.test');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'stub');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      upsert.mockResolvedValueOnce({ error: { code: '42501', message: 'private message', details: 'private details', hint: 'private hint' } });
      await reconcileCatalogInstaller(operaItem({ installerUrl: 'https://example.test/old.exe' }));
      expect(warn.mock.calls).toEqual([[
        'Could not refresh catalog installer for Opera.Opera 134.0.5954.46: database error (code: 42501)',
      ]]);
    } finally {
      warn.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('requires a new version selection when the trusted manifest was removed', async () => {
    getLiveInstallersMock.mockResolvedValue([]);
    await expect(reconcileCatalogInstaller(operaItem())).rejects.toMatchObject({
      code: 'MANIFEST_UNAVAILABLE', retryable: false,
    });
  });

  it('keeps upstream outages retryable', async () => {
    getLiveInstallersMock.mockRejectedValue(new GitHubUnavailableError(429));
    await expect(reconcileCatalogInstaller(operaItem())).rejects.toMatchObject({
      code: 'UPSTREAM_UNAVAILABLE', retryable: true,
    });
  });
  beforeEach(() => {
    vi.clearAllMocks();
    getLiveInstallersMock.mockResolvedValue(operaInstallers);
  });

  it('selects the requested scope even when user and machine entries share bytes', () => {
    expect(selectTrustedCatalogInstaller(operaInstallers, {
      wingetId: 'Opera.Opera',
      version: '134.0.5954.46',
      architecture: 'x64',
      installScope: 'machine',
      installerUrl: operaInstallers[0].url,
      installerSha256: sha256,
    })?.silentArgs).toBe('/silent /allusers=1');

    expect(selectTrustedCatalogInstaller(operaInstallers, {
      wingetId: 'Opera.Opera',
      version: '134.0.5954.46',
      architecture: 'x64',
      installScope: 'user',
    })?.silentArgs).toBe('/silent /allusers=0');
  });

  it('blocks the affected GoToMeeting MSI in user scope and accepts the same bytes in machine scope', async () => {
    const installer = {
      architecture: 'x86',
      url: 'https://example.test/gotomeeting.msi',
      sha256: '4188E7735EABCC313C7F56111BD13E8B524BA0AB872D6042DE69E08657CEC3B9',
      type: 'msi',
    } satisfies Partial<NormalizedInstaller>;
    getLiveInstallersMock.mockResolvedValue([
      { ...installer, scope: 'user', silentArgs: '/qn' },
      { ...installer, scope: 'machine', silentArgs: '/qn G2MINSTALLFORALLUSERS=1' },
    ] satisfies NormalizedInstaller[]);
    const item = operaItem({
      wingetId: 'GoTo.GoToMeeting',
      displayName: 'GoToMeeting',
      version: '10.19.0.19950',
      architecture: installer.architecture,
      installerType: installer.type,
      installerUrl: installer.url,
      installerSha256: installer.sha256,
    });

    await expect(reconcileCatalogInstaller({ ...item, installScope: 'machine' })).resolves.toMatchObject({
      item: { installScope: 'machine', installerSha256: installer.sha256 },
    });
    await expect(reconcileCatalogInstaller({ ...item, installScope: 'user' })).rejects.toMatchObject({
      code: 'INSTALL_SCOPE_UNAVAILABLE',
      retryable: false,
    } satisfies Partial<InstallerPreflightError>);
  });

  it('does not substitute an explicitly opposite installer scope', () => {
    expect(selectTrustedCatalogInstaller([operaInstallers[0]], {
      wingetId: 'Opera.Opera',
      version: '134.0.5954.46',
      architecture: 'x64',
      installScope: 'machine',
    })).toBeNull();
  });

  it('prefers an enterprise MSI over a per-user bootstrapper for machine packaging', () => {
    const ringCentralInstallers: NormalizedInstaller[] = [
      {
        architecture: 'x64',
        url: 'https://example.test/ringcentral-user.exe',
        sha256: 'A'.repeat(64),
        type: 'nullsoft',
        scope: 'machine',
        silentArgs: '/S',
      },
      {
        architecture: 'x64',
        url: 'https://example.test/ringcentral-admin.msi',
        sha256: 'B'.repeat(64),
        type: 'wix',
        scope: 'machine',
        silentArgs: '/qn /norestart',
        productCode: '{1DE15838-06D0-4C9D-B513-F86B806149D5}',
      },
    ];

    const selected = selectTrustedCatalogInstaller(ringCentralInstallers, {
      wingetId: 'RingCentral.RingCentralTeamsDesktopPlugin',
      version: '26.2.20-build.233',
      architecture: 'x64',
      installScope: 'machine',
      installerUrl: ringCentralInstallers[0].url,
      installerSha256: ringCentralInstallers[0].sha256,
    });

    expect(selected?.type).toBe('wix');
    expect(selected?.url).toBe('https://example.test/ringcentral-admin.msi');
    expect(selected?.productCode).toBe('{1DE15838-06D0-4C9D-B513-F86B806149D5}');
  });

  it('selects Webroot MSI instead of its machine EXE lifecycle', () => {
    const webrootInstallers: NormalizedInstaller[] = [
      {
        architecture: 'x86',
        url: 'https://example.test/wsainstall.msi',
        sha256: 'A'.repeat(64),
        type: 'msi',
        silentArgs: '/qn /norestart',
        productCode: '{11111111-1111-1111-1111-111111111111}',
      },
      {
        architecture: 'x86',
        url: 'https://example.test/wsainstall.exe',
        sha256: 'B'.repeat(64),
        type: 'exe',
        scope: 'machine',
        silentArgs: '/silent /exeshowaddremove /lang=en',
      },
    ];

    const selected = selectTrustedCatalogInstaller(webrootInstallers, {
      wingetId: 'Webroot.SecureAnywhere',
      version: '9.0.45.63',
      architecture: 'x86',
      installScope: 'machine',
      installerUrl: webrootInstallers[1].url,
      installerSha256: webrootInstallers[1].sha256,
    });

    expect(selected?.type).toBe('msi');
    expect(selected?.url).toBe('https://example.test/wsainstall.msi');
  });

  it('fails closed when Webroot no longer publishes its reviewed MSI lifecycle', () => {
    const selected = selectTrustedCatalogInstaller([{
      architecture: 'x86',
      url: 'https://example.test/wsainstall.exe',
      sha256,
      type: 'exe',
      scope: 'machine',
      silentArgs: '/silent /exeshowaddremove /lang=en',
    }], {
      wingetId: 'Webroot.SecureAnywhere',
      version: '9.0.45.63',
      architecture: 'x86',
      installScope: 'machine',
    });

    expect(selected).toBeNull();
  });

  it('rebuilds Webroot packaging around the manifest MSI lifecycle', async () => {
    getLiveInstallersMock.mockResolvedValue([
      {
        architecture: 'x86',
        url: 'https://example.test/wsainstall.msi',
        sha256: 'B'.repeat(64),
        type: 'msi',
      },
      {
        architecture: 'x86',
        url: 'https://example.test/wsainstall.exe',
        sha256,
        type: 'exe',
        scope: 'machine',
        silentArgs: '/silent /exeshowaddremove /lang=en',
      },
    ] satisfies NormalizedInstaller[]);

    const reconciled = await reconcileCatalogInstaller(operaItem({
      wingetId: 'Webroot.SecureAnywhere',
      displayName: 'Webroot SecureAnywhere',
      version: '9.0.45.63',
      architecture: 'x86',
      installerType: 'exe',
      installerUrl: 'https://example.test/wsainstall.exe',
      installCommand: '"wsainstall.exe" /silent /exeshowaddremove /lang=en',
      uninstallCommand: 'REGISTRY_UNINSTALL:Webroot SecureAnywhere',
    }));

    expect(reconciled.item.installerType).toBe('msi');
    expect(reconciled.item.installerUrl).toBe('https://example.test/wsainstall.msi');
    expect(reconciled.item.installCommand).toBe(
      'msiexec /i "wsainstall.msi" /qn /norestart ALLUSERS=1'
    );
    expect(reconciled.item.uninstallCommand).toBe(
      'REGISTRY_UNINSTALL:Webroot SecureAnywhere'
    );
  });

  it('keeps vendor-required MSI properties when rebuilding a customer package', async () => {
    getLiveInstallersMock.mockResolvedValue([{
      architecture: 'x64',
      url: 'https://downloads.example.test/Macabacus-9.9.2.msi',
      sha256,
      type: 'wix',
      silentArgs: '/qn /norestart OFFICE2016X64FOUND=1 EULA=1',
      productCode: '{0B0CCAB5-2957-4FB4-9F55-EAEE1A613023}',
    }] satisfies NormalizedInstaller[]);

    const reconciled = await reconcileCatalogInstaller(operaItem({
      wingetId: 'Macabacus.Macabacus',
      displayName: 'Macabacus',
      version: '9.9.2',
      installerType: 'wix',
      installerUrl: 'https://downloads.example.test/Macabacus-9.9.2.msi',
      installCommand: 'msiexec /i "Macabacus-9.9.2.msi" /qn ALLUSERS=1 /norestart',
      uninstallCommand:
        'msiexec /x "{0B0CCAB5-2957-4FB4-9F55-EAEE1A613023}" /qn /norestart',
    }));

    expect(reconciled.item.installCommand).toBe(
      'msiexec /i "Macabacus-9.9.2.msi" /qn /norestart OFFICE2016X64FOUND=1 EULA=1 ALLUSERS=1'
    );
  });

  it('rebuilds a stale cart command from the trusted machine manifest entry', async () => {
    const reconciled = await reconcileCatalogInstaller(operaItem());

    expect(reconciled.item.installScope).toBe('machine');
    expect(reconciled.item.installCommand).toBe('"opera.exe" /silent /allusers=1');
    expect(reconciled.item.installCommand).not.toContain('/allusers=0');
    expect(reconciled.trustedInstallers).toBe(operaInstallers);
  });

  it('rebuilds customer archive packages with the nested MSI product identity', async () => {
    getLiveInstallersMock.mockResolvedValue([{
      architecture: 'x86',
      url: 'https://example.test/bankid.zip',
      sha256,
      type: 'zip',
      nestedInstallerType: 'msi',
      nestedInstallerPath: 'BankID.msi',
      scope: 'machine',
      silentArgs: '/qn /norestart ALLUSERS=1',
      productCode: '{77B5BCDC-5496-48DA-8B16-5EE2AF08CA31}',
    } satisfies NormalizedInstaller]);

    const reconciled = await reconcileCatalogInstaller(operaItem({
      wingetId: 'FinancialID.BankID',
      displayName: 'BankID säkerhetsprogram',
      version: '7.17.101.2526',
      architecture: 'x86',
      installerType: 'zip',
      installerUrl: 'https://example.test/bankid.zip',
      installCommand: '',
      uninstallCommand: 'REGISTRY_UNINSTALL:BankID säkerhetsprogram',
    }));

    expect(reconciled.item.nestedInstallerType).toBe('msi');
    expect(reconciled.item.uninstallCommand).toBe(
      'REGISTRY_UNINSTALL_PRODUCT:{77B5BCDC-5496-48DA-8B16-5EE2AF08CA31}:BankID säkerhetsprogram'
    );
  });

  it.each([
    ['Rakuten.Viber', '29.11.0.0', 'wix', 'Viber.msi'],
    ['Makeblock.xToolStudio', '1.12.9', 'nullsoft', 'xToolStudio.exe'],
  ] as const)('selects the only machine-labelled %s installer for user execution', async (wingetId, version, installerType, file) => {
    const installerUrl = `https://example.test/${file}`;
    const productCode = installerType === 'wix'
      ? '{2115F4FF-3584-4365-8838-9111B9BB96A9}'
      : '71997596-3f09-5674-8564-4abeb420e9d2';
    const installer = normalizeInstaller({
      Architecture: 'x64',
      InstallerUrl: installerUrl,
      InstallerSha256: sha256,
      InstallerType: installerType,
      Scope: 'machine',
      ProductCode: productCode,
    }, wingetId);
    getLiveInstallersMock.mockResolvedValueOnce([installer]);

    const { item } = await reconcileCatalogInstaller(operaItem({
      wingetId, version, installerType, installerUrl, displayName: file.split('.')[0],
      installCommand: '', uninstallCommand: '',
    }));

    expect(item).toMatchObject({ installerUrl, installerType, installerSha256: sha256, installScope: 'user' });
    if (installerType === 'wix') {
      expect(item.installCommand).toBe('msiexec /i "Viber.msi" /qn /norestart ALLUSERS=""');
      expect(item.uninstallCommand).toBe(`msiexec /x "${productCode}" /qn /norestart`);
    } else {
      expect(item.installCommand).toBe('"xToolStudio.exe" /S');
      expect(item.uninstallCommand).toBe(`REGISTRY_UNINSTALL_PRODUCT:{${productCode.toUpperCase()}}:xToolStudio`);
    }
  });

  it('selects Logitech Presentation user bytes for reviewed LocalSystem execution', async () => {
    getLiveInstallersMock.mockResolvedValue([{
      architecture: 'x86',
      url: 'https://example.test/logitech-presentation.exe',
      sha256,
      type: 'nullsoft',
      scope: 'user',
      silentArgs: '/S',
      productCode: 'LogiPresentation',
    } satisfies NormalizedInstaller]);

    const reconciled = await reconcileCatalogInstaller(operaItem({
      wingetId: 'Logitech.Presentation',
      displayName: 'Logitech Presentation',
      version: '2.10.34',
      architecture: 'x86',
      installScope: 'user',
      installerUrl: 'https://example.test/logitech-presentation.exe',
      installCommand: '"logitech-presentation.exe" /S',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:LogiPresentation:Logitech Presentation',
    }));

    expect(reconciled.item.installScope).toBe('machine');
    expect(reconciled.item.installerUrl).toBe(
      'https://example.test/logitech-presentation.exe'
    );
    expect(reconciled.item.installCommand).toBe('"logitech-presentation.exe" /S');
  });

  it('selects WatchBP Analyzer user bytes for reviewed LocalSystem execution', async () => {
    getLiveInstallersMock.mockResolvedValue([{
      architecture: 'x64',
      url: 'https://example.test/watchbp-analyzer.exe',
      sha256,
      type: 'nullsoft',
      scope: 'user',
      silentArgs: '/S',
      productCode: 'WatchBP Analyzer',
    } satisfies NormalizedInstaller]);

    const reconciled = await reconcileCatalogInstaller(operaItem({
      wingetId: 'Microlife.WatchBPAnalyzer',
      displayName: 'WatchBP Analyzer',
      version: '1.7.3.1',
      architecture: 'x64',
      installScope: 'user',
      installerUrl: 'https://example.test/watchbp-analyzer.exe',
      installCommand: '"watchbp-analyzer.exe" /S',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:WatchBP Analyzer:WatchBP Analyzer',
    }));

    expect(reconciled.item.installScope).toBe('machine');
    expect(reconciled.item.installerUrl).toBe(
      'https://example.test/watchbp-analyzer.exe'
    );
    expect(reconciled.item.installCommand).toBe('"watchbp-analyzer.exe" /S');
  });

  it('selects TeamSpeak 6 Beta user manifest bytes for all-users MSI execution', async () => {
    getLiveInstallersMock.mockResolvedValue([{
      architecture: 'x64',
      url: 'https://example.test/teamspeak-client.msi',
      sha256,
      type: 'wix',
      scope: 'user',
      silentArgs: '/qn /norestart ALLUSERS=1',
      productCode: '{7BC5AB94-97F7-480C-A8A0-3D334A3A56DC}',
    } satisfies NormalizedInstaller]);

    const reconciled = await reconcileCatalogInstaller(operaItem({
      wingetId: 'TeamSpeakSystems.TeamSpeakClient.Beta.6',
      displayName: 'TeamSpeak 6 Beta',
      version: '6.0.0-beta4.1',
      installScope: 'user',
      installerType: 'wix',
      installerUrl: 'https://example.test/teamspeak-client.msi',
      installCommand: 'msiexec /i "teamspeak-client.msi" /qn /norestart ALLUSERS=1',
      uninstallCommand:
        'msiexec /x "{7BC5AB94-97F7-480C-A8A0-3D334A3A56DC}" /qn /norestart',
    }));

    expect(reconciled.item.installScope).toBe('machine');
    expect(reconciled.item.installerUrl).toBe(
      'https://example.test/teamspeak-client.msi'
    );
    expect(reconciled.item.installCommand).toBe(
      'msiexec /i "teamspeak-client.msi" /qn /norestart ALLUSERS=1'
    );
  });

  it('selects NVM user bytes for reviewed LocalSystem execution', async () => {
    getLiveInstallersMock.mockResolvedValue([{
      architecture: 'x86',
      url: 'https://example.test/nvm-setup.exe',
      sha256,
      type: 'inno',
      scope: 'user',
      silentArgs: '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-',
      productCode: '40078385-F676-4C61-9A9C-F9028599D6D3_is1',
    } satisfies NormalizedInstaller]);

    const reconciled = await reconcileCatalogInstaller(operaItem({
      wingetId: 'CoreyButler.NVMforWindows',
      displayName: 'NVM for Windows',
      version: '1.2.2',
      architecture: 'x86',
      installScope: 'user',
      installerUrl: 'https://example.test/nvm-setup.exe',
      installCommand: '"nvm-setup.exe" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-',
      uninstallCommand:
        'REGISTRY_UNINSTALL_KEY:40078385-F676-4C61-9A9C-F9028599D6D3_is1:NVM for Windows',
    }));

    expect(reconciled.item.installScope).toBe('machine');
    expect(reconciled.item.installerUrl).toBe('https://example.test/nvm-setup.exe');
    expect(reconciled.item.installCommand).toBe(
      '"nvm-setup.exe" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-'
    );
  });

  it('preserves explicit PSADT command overrides', async () => {
    const reconciled = await reconcileCatalogInstaller(operaItem({
      psadtConfig: {
        installCommand: 'custom-install.exe /tenant-approved',
        uninstallCommand: 'custom-uninstall.exe /tenant-approved',
      } as Win32CartItem['psadtConfig'],
    }));

    expect(reconciled.item.installCommand).toBe('custom-install.exe /tenant-approved');
    expect(reconciled.item.uninstallCommand).toBe('custom-uninstall.exe /tenant-approved');
  });

  it.each([
    ['REGISTRY_UNINSTALL_KEY:Legacy.Key:Contoso Example', true, 'MSIX_UNINSTALL:Contoso.Example'],
    ['REGISTRY_UNINSTALL_KEY:Legacy.Key:Contoso Example', false, 'REGISTRY_UNINSTALL_KEY:Legacy.Key:Contoso Example'],
    ['custom-uninstall.exe /quiet', true, 'custom-uninstall.exe /quiet'],
  ])('reconciles uninstall command %s with AppX delivery %s', async (uninstallCommand, deliversAppx, expected) => {
    getLiveInstallersMock.mockResolvedValue([{
      ...operaInstallers[1],
      msixBootstrapperPackageFamilyName: deliversAppx ? 'Contoso.Example_v10z8vjag6ke6' : undefined,
    }]);

    const { item } = await reconcileCatalogInstaller(operaItem({
      wingetId: 'Contoso.Example',
      displayName: 'Contoso Example',
      psadtConfig: { uninstallCommand } as Win32CartItem['psadtConfig'],
    }));

    expect(item.installerType).toBe('exe');
    expect(item.uninstallCommand).toBe(expected);
  });

  it('blocks an opaque EXE before a customer package can be created', async () => {
    getLiveInstallersMock.mockResolvedValue([{
      ...operaInstallers[1],
      silentArgs: '',
    }]);

    await expect(reconcileCatalogInstaller(operaItem({
      wingetId: 'Contoso.OpaqueSetup',
    }))).rejects.toMatchObject({
      code: 'SILENT_INSTALL_UNAVAILABLE',
      retryable: false,
    } satisfies Partial<InstallerPreflightError>);
  });

  it('allows an explicit PSADT command for an otherwise opaque EXE', async () => {
    getLiveInstallersMock.mockResolvedValue([{
      ...operaInstallers[1],
      silentArgs: '',
    }]);
    const reconciled = await reconcileCatalogInstaller(operaItem({
      wingetId: 'Contoso.OpaqueSetup',
      psadtConfig: {
        installCommand: 'setup.exe --quiet --norestart',
      } as Win32CartItem['psadtConfig'],
    }));

    expect(reconciled.item.installCommand).toBe('setup.exe --quiet --norestart');
  });

  it('uses the reviewed vendor ARP identity for the Chrome EXE catalog package', async () => {
    getLiveInstallersMock.mockResolvedValue([{ ...operaInstallers[1], silentArgs: '/S' }]);
    const reconciled = await reconcileCatalogInstaller(operaItem({
      wingetId: 'Google.Chrome.EXE',
      displayName: 'Google Chrome (EXE)',
      uninstallCommand: 'REGISTRY_UNINSTALL:Google Chrome (EXE)',
    }));

    expect(reconciled.item.uninstallCommand).toBe('REGISTRY_UNINSTALL:Google Chrome');
  });

  it('uses Postgres Pro 17\'s exact vendor ARP identity for customer packages', async () => {
    getLiveInstallersMock.mockResolvedValue([{
      architecture: 'x64',
      url: 'https://example.test/postgrespro-17.exe',
      sha256,
      type: 'nullsoft',
      scope: 'machine',
      silentArgs: '--mode unattended',
    } satisfies NormalizedInstaller]);

    const reconciled = await reconcileCatalogInstaller(operaItem({
      wingetId: 'PostgresPro.Standard.17',
      displayName: 'Postgres Pro Standard 17',
      version: '17.7',
      installerType: 'nullsoft',
      installerUrl: 'https://example.test/postgrespro-17.exe',
      installCommand: '--mode unattended',
      uninstallCommand: 'REGISTRY_UNINSTALL:Postgres Pro Standard 17',
    }));

    expect(reconciled.item.uninstallCommand).toBe(
      'REGISTRY_UNINSTALL_KEY:PostgreSQL 17 (64bit):PostgreSQL 17 (64bit)'
    );
  });
});
