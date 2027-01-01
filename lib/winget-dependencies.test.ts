import { describe, expect, it, vi } from 'vitest';
import type { NormalizedInstaller } from '@/types/winget';
import {
  resolveWingetPackageDependencies,
  type WingetDependencyResolverIo,
} from './winget-dependencies';

const ROOT_SHA = 'A'.repeat(64);
const VC_SHA = 'B'.repeat(64);

function installer(
  overrides: Partial<NormalizedInstaller> = {}
): NormalizedInstaller {
  return {
    architecture: 'x64',
    url: 'https://example.invalid/setup.exe',
    sha256: ROOT_SHA,
    type: 'exe',
    silentArgs: '/quiet',
    ...overrides,
  };
}

function fixtureIo(
  installers: Record<string, NormalizedInstaller[]>,
  versions: Record<string, string[]>
): WingetDependencyResolverIo {
  return {
    getInstallers: async (packageIdentifier, version) =>
      installers[`${packageIdentifier}@${version}`] || [],
    getVersions: async (packageIdentifier) => versions[packageIdentifier] || [],
  };
}

describe('resolveWingetPackageDependencies', () => {
  it('returns no bundle metadata when the exact root installer has no dependencies', async () => {
    const io = fixtureIo(
      { 'Example.App@1.0.0': [installer()] },
      {}
    );

    await expect(resolveWingetPackageDependencies({
      wingetId: 'Example.App',
      version: '1.0.0',
      architecture: 'x64',
      installerSha256: ROOT_SHA,
    }, io)).resolves.toEqual([]);
  });

  it('bundles the current VC++ runtime for VirtualBox with idempotent exit codes', async () => {
    const io = fixtureIo(
      {
        'Oracle.VirtualBox@7.2.14': [installer({
          packageDependencies: [{
            packageIdentifier: 'Microsoft.VCRedist.2015+.x64',
          }],
        })],
        'Microsoft.VCRedist.2015+.x64@14.51.36210.0': [installer({
          url: 'https://aka.ms/vc14/vc_redist.x64.exe',
          sha256: VC_SHA,
          silentArgs: '/install /quiet /norestart',
        })],
      },
      {
        'Microsoft.VCRedist.2015+.x64': ['14.51.36210.0'],
      }
    );

    const result = await resolveWingetPackageDependencies({
      wingetId: 'Oracle.VirtualBox',
      version: '7.2.14',
      architecture: 'x64',
      installerSha256: ROOT_SHA,
    }, io);

    expect(result).toEqual([
      expect.objectContaining({
        packageIdentifier: 'Microsoft.VCRedist.2015+.x64',
        version: '14.51.36210.0',
        installerSha256: VC_SHA,
        order: 1,
        successCodes: [-2147023258, 0, 1638],
        rebootCodes: [1641, 3010],
      }),
    ]);
    expect(result[0].fileName).toBe(
      'Microsoft.VCRedist.2015+.x64-vc_redist.x64.exe'
    );
  });

  it('adds the reviewed x86 VC++ runtime omitted by the Qfinder Pro manifest', async () => {
    const io = fixtureIo(
      {
        'QNAP.QfinderPro@7.14.0.0626': [installer({
          architecture: 'x86',
          type: 'nullsoft',
          sha256: ROOT_SHA,
        })],
        'Microsoft.VCRedist.2015+.x86@14.51.36210.0': [installer({
          architecture: 'x86',
          url: 'https://aka.ms/vc14/vc_redist.x86.exe',
          sha256: VC_SHA,
          silentArgs: '/install /quiet /norestart',
        })],
      },
      {
        'Microsoft.VCRedist.2015+.x86': ['14.51.36210.0'],
      }
    );

    const result = await resolveWingetPackageDependencies({
      wingetId: 'QNAP.QfinderPro',
      version: '7.14.0.0626',
      architecture: 'x86',
      installerSha256: ROOT_SHA,
      installScope: 'machine',
    }, io);

    expect(result).toEqual([
      expect.objectContaining({
        packageIdentifier: 'Microsoft.VCRedist.2015+.x86',
        architecture: 'x86',
        version: '14.51.36210.0',
        installerSha256: VC_SHA,
        successCodes: [-2147023258, 0, 1638],
      }),
    ]);
  });

  describe('RProject.R', () => {
    const id = 'RProject.R';
    const base = 'https://cloud.r-project.org/bin/windows/base/';
    const url = base + 'old/4.6.2/R-4.6.2-win.exe';
    function resolve(overrides: Partial<NormalizedInstaller> = {}, packageIdentifier = id,
      minimumVersion = '3.3.0', installScope = 'machine') {
      return resolveWingetPackageDependencies({
        wingetId: 'Posit.RStudio', version: '1', architecture: 'x64', installerSha256: ROOT_SHA, installScope,
      }, fixtureIo({
        'Posit.RStudio@1': (['user', 'machine'] as const).map(scope =>
          installer({ scope, packageDependencies: [{ packageIdentifier, minimumVersion }] })),
        [packageIdentifier + '@4.6.2']: [installer({ url, type: 'inno', scope: 'machine', ...overrides })],
      }, { [packageIdentifier]: ['4.6.2'] }));
    }

    it('accepts an empty nested installer list', async () => {
      const metadata = { type: 'inno', nestedInstallerFiles: [] } as const;
      await expect(resolve(metadata)).resolves.toHaveLength(1);
    });
    it.each([url, base + 'R-4.6.2-win.exe'])('bundles %s', async url => {
      await expect(resolve({ url })).resolves.toMatchObject([{
        packageIdentifier: id, minimumVersion: '3.3.0', version: '4.6.2', architecture: 'x64',
        installerType: 'inno', silentArgs: '/ALLUSERS /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /MERGETASKS="recordversion,!desktopicon"',
        successCodes: [0], rebootCodes: [1641, 3010],
      }]);
    });
    it('rejects unreviewed sources and metadata', async () => {
      for (const host of ['user@cloud.r-project.org', 'cloud.r-project.org:443', 'cloud.r-project.org/extra/..', 'evil.invalid']) {
        await expect(resolve({ url: url.replace('cloud.r-project.org', host) })).rejects.toThrow();
      }
      for (const bad of [url + '?q', url + '#frag', url + '/', url.replace('https:', 'http:'),
        url.replace('old/', 'other/'), url.replace('4.6.2/', '4.6.1/'), url.replace('R-4.6.2', 'R-4.6.1')]) {
        await expect(resolve({ url: bad })).rejects.toThrow();
      }
      for (const change of [{ type: 'exe' }, { architecture: 'x86' }, { architecture: 'neutral' },
        { scope: 'user' }, { sha256: '' }, { sha256: 'bad' }, { nestedInstallerType: 'exe' },
        { nestedInstallerPath: 'nested' }] as const) await expect(resolve(change)).rejects.toThrow();
      const nested = { type: 'inno', nestedInstallerFiles: ['bad'] } as const;
      await expect(resolve(nested)).rejects.toThrow();
      for (const other of ['RProject.Rtools', 'rproject.r']) await expect(resolve({}, other)).rejects.toThrow();
      for (const min of ['4.6.3', '3.3-preview', '3.2147483648']) await expect(resolve({}, id, min)).rejects.toThrow();
      await expect(resolve({}, id, '3.3.0', 'user')).rejects.toThrow(/machine install/i);
    });
  });

  describe('Windows App Runtime', () => {
    const id = 'Microsoft.WindowsAppRuntime.2';
    const url = 'https://aka.ms/windowsappsdk/2.7/2.7.2/windowsappruntimeinstall-x64.exe';
    function resolve(overrides: Partial<NormalizedInstaller> = {}, packageIdentifier = id,
      architecture: 'x64' | 'arm64' | 'x86' = 'x64', minimumVersion = '2.7.0', installScope = 'machine') {
      return resolveWingetPackageDependencies({
        wingetId: 'Example.App', version: '1', architecture, installerSha256: ROOT_SHA, installScope,
      }, fixtureIo({
        'Example.App@1': [installer({ architecture, packageDependencies: [{ packageIdentifier, minimumVersion }] })],
        [packageIdentifier + '@2.7.2']: [installer({
          architecture, type: 'portable', silentArgs: '--quiet', elevationRequirement: 'elevationRequired',
          packageFamilyName: 'Microsoft.WindowsAppRuntime.2_8wekyb3d8bbwe',
          url: url.replace('x64', architecture), ...overrides,
        })],
      }, { [packageIdentifier]: ['2.7.2'] }));
    }

    it.each(['x86', 'x64', 'arm64'] as const)('bundles %s as an installer', async architecture => {
      await expect(resolve({}, id, architecture)).resolves.toMatchObject([{
        packageIdentifier: id, version: '2.7.2', minimumVersion: '2.7.0', architecture,
        installerType: 'portable', silentArgs: '--quiet', successCodes: [0], rebootCodes: [1641, 3010],
        fileName: id + '-windowsappruntimeinstall-' + architecture + '.exe',
      }]);
    });
    it.each(['2.0', '1.5', '1.7', '1.8', '2.Evil'])('rejects sibling %s', async suffix => {
      await expect(resolve({}, 'Microsoft.WindowsAppRuntime.' + suffix)).rejects.toThrow();
    });
    it.each([
      { type: 'exe' }, { type: 'burn' }, { type: 'msi' }, { architecture: 'neutral' },
      { architecture: 'x86', url: url.replace('x64', 'x86') },
      { sha256: '' }, { sha256: 'bad' }, { nestedInstallerType: 'exe' }, { nestedInstallerPath: 'nested' },
      { packageFamilyName: 'wrong' }, { silentArgs: '--force' },
      ...['?q', '#frag', '/'].map(extra => ({ url: url + extra })),
      ...['user@aka.ms', 'aka.ms:443', 'download.microsoft.com', 'aka.ms/extra/..'].map(host => ({
        url: url.replace('aka.ms', host),
      })),
      ...['2.8/2.7.2', '2.7/2.7.1'].map(path => ({ url: url.replace('2.7/2.7.2', path) })),
      { url: url.replace('x64', 'arm64') }, { url: url.replace('https:', 'http:') },
    ] satisfies Partial<NormalizedInstaller>[])('rejects %j', async change => {
      await expect(resolve(change)).rejects.toThrow();
    });
    it.each(['2.7', '2.7.2', '2.7.2.0'])('accepts minimum %s', async minimum => {
      await expect(resolve({}, id, 'x64', minimum)).resolves.toHaveLength(1);
    });
    it.each(['2', '2.7.0-preview', '2.7.0.0.0', '2..0', ' 2.7', '1.2147483648', '2.7.3'])(
      'rejects minimum %s', async minimum => {
        await expect(resolve({}, id, 'x64', minimum)).rejects.toThrow();
      }
    );
    it('reports an unreviewed installer type before falling back', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const result = await resolveWingetPackageDependencies({
          wingetId: 'Example.App', version: '1', architecture: 'x64', installerSha256: ROOT_SHA, installScope: 'machine',
        }, fixtureIo({
          'Example.App@1': [installer({ packageDependencies: [{ packageIdentifier: id }] })],
          [id + '@2.8.0']: [installer({ type: 'exe' })],
          [id + '@2.7.2']: [installer({
            type: 'portable', silentArgs: '--quiet', url, packageFamilyName: id + '_8wekyb3d8bbwe',
          })],
        }, { [id]: ['2.7.2', '2.8.0'] }));
        expect(result[0].version).toBe('2.7.2');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(id + ' 2.8.0 for x64: unreviewed installer type exe'));
      } finally {
        warn.mockRestore();
      }
    });
    it('enforces minimum and machine scope', async () => {
      await expect(resolve({}, id, 'x64', '2.7.3')).rejects.toThrow(/No compatible/);
      await expect(resolve({}, id, 'x64', '2.7.0', 'user')).rejects.toThrow(/user scope/);
    });
  });

  describe('Microsoft Edge WebView2 Runtime', () => {
    const packageIdentifier = 'Microsoft.EdgeWebView2Runtime';
    const version = '159.0.4402.55';
    const url = 'https://msedge.sf.dl.delivery.mp.microsoft.com/filestreamingservice/files/43207df9-e138-4c66-b6d4-73b5f82d6702/MicrosoftEdgeWebView2RuntimeInstallerX64.exe';
    const sha256 = '00E9D4B9A1FC262393234092F4AA5EC565479CAED2801D2DF01634A7429674EB';
    const orcaSlicer = {
      wingetId: 'SoftFever.OrcaSlicer',
      version: '2.5.3',
      architecture: 'x64',
      installerSha256: ROOT_SHA,
      installScope: 'machine',
    };

    function webView2Io(
      dependencyId: string,
      overrides: Partial<NormalizedInstaller> = {}
    ): WingetDependencyResolverIo {
      return fixtureIo(
        {
          'SoftFever.OrcaSlicer@2.5.3': [installer({
            packageDependencies: [{ packageIdentifier: dependencyId }],
          })],
          [`${dependencyId}@${version}`]: [installer({
            url,
            sha256,
            silentArgs: '/silent /install',
            ...overrides,
          })],
        },
        { [dependencyId]: [version] }
      );
    }

    it.each([
      {
        dependencyId: packageIdentifier,
        installerSuccessCodes: [-2147219416, -2147219187],
        successCodes: [-2147219416, -2147219187, 0],
      },
      {
        dependencyId: packageIdentifier,
        installerSuccessCodes: undefined,
        successCodes: [-2147219416, -2147219187, 0],
      },
      {
        dependencyId: 'microsoft.edgewebview2runtime',
        installerSuccessCodes: undefined,
        successCodes: [-2147219416, -2147219187, 0],
      },
    ])('bundles the pinned x64 dependency ($dependencyId) with success codes $successCodes', async ({
      dependencyId, installerSuccessCodes, successCodes,
    }) => {
      const io = webView2Io(dependencyId, { installerSuccessCodes });

      await expect(resolveWingetPackageDependencies(orcaSlicer, io)).resolves.toEqual([
        expect.objectContaining({
          packageIdentifier: dependencyId,
          version,
          architecture: 'x64',
          installerType: 'exe',
          installerUrl: url,
          installerSha256: sha256,
          silentArgs: '/silent /install',
          successCodes,
        }),
      ]);
    });

    it.each([
      'Microsoft.EdgeWebView2Runtime.Evil',
      'Contoso.EdgeWebView2Runtime',
    ])('rejects the unreviewed lookalike %s', async (dependencyId) => {
      const io = webView2Io(dependencyId);

      await expect(resolveWingetPackageDependencies(orcaSlicer, io)).rejects.toMatchObject({
        blockCode: 'unreviewed_dependency',
        message: expect.stringContaining('not in the reviewed redistribution allowlist'),
      });
    });

    it.each([
      {
        type: 'msi' as const,
        url: 'https://example.invalid/WebView2Runtime.msi',
        silentArgs: '/qn',
      },
      {
        type: 'burn' as const,
        url,
        silentArgs: '/silent /install',
      },
    ])('rejects a WebView2 Runtime installer type ($type) outside the reviewed policy', async (overrides) => {
      const io = webView2Io(packageIdentifier, overrides);

      await expect(resolveWingetPackageDependencies(orcaSlicer, io)).rejects.toThrow(
        `No compatible installer was found for WinGet dependency ${packageIdentifier}.`
      );
    });

    it('rejects a non-HTTPS URL for WebView2 Runtime', async () => {
      const io = webView2Io(packageIdentifier, {
        url: url.replace(/^https:/, 'http:'),
      });

      await expect(resolveWingetPackageDependencies(orcaSlicer, io)).rejects.toThrow(
        `WinGet dependency ${packageIdentifier} is missing a trusted HTTPS URL or SHA-256.`
      );
    });

    it.each([
      '',
      'not-a-valid-sha256',
    ])('rejects missing or invalid SHA-256 (%j) for WebView2 Runtime', async (badSha256) => {
      const io = webView2Io(packageIdentifier, {
        sha256: badSha256,
      });

      await expect(resolveWingetPackageDependencies(orcaSlicer, io)).rejects.toThrow(
        `WinGet dependency ${packageIdentifier} is missing a trusted HTTPS URL or SHA-256.`
      );
    });
  });

  it('selects the newest version satisfying the declared minimum', async () => {
    const io = fixtureIo(
      {
        'Example.App@1.0.0': [installer({
          packageDependencies: [{
            packageIdentifier: 'Microsoft.VCRedist.2015+.x64',
            minimumVersion: '14.40.0.0',
          }],
        })],
        'Microsoft.VCRedist.2015+.x64@14.30.0.0': [installer({ sha256: VC_SHA })],
        'Microsoft.VCRedist.2015+.x64@14.40.0.0': [installer({ sha256: VC_SHA })],
        'Microsoft.VCRedist.2015+.x64@14.50.0.0': [installer({ sha256: VC_SHA })],
      },
      {
        'Microsoft.VCRedist.2015+.x64': ['14.40.0.0', '14.30.0.0', '14.50.0.0'],
      }
    );

    const [dependency] = await resolveWingetPackageDependencies({
      wingetId: 'Example.App',
      version: '1.0.0',
      architecture: 'x64',
      installerSha256: ROOT_SHA,
    }, io);
    expect(dependency.version).toBe('14.50.0.0');
    expect(dependency.minimumVersion).toBe('14.40.0.0');
  });

  it('bundles a reviewed .NET Desktop Runtime Burn prerequisite', async () => {
    const io = fixtureIo(
      {
        'Example.App@1.0.0': [installer({
          packageDependencies: [{
            packageIdentifier: 'Microsoft.DotNet.DesktopRuntime.10',
            minimumVersion: '10.0.10',
          }],
        })],
        'Microsoft.DotNet.DesktopRuntime.10@10.0.11': [installer({
          type: 'burn',
          url: 'https://download.microsoft.com/windowsdesktop-runtime-10.0.11-win-x64.exe',
          sha256: VC_SHA,
          silentArgs: '/quiet /norestart',
        })],
      },
      { 'Microsoft.DotNet.DesktopRuntime.10': ['10.0.11'] }
    );

    const [dependency] = await resolveWingetPackageDependencies({
      wingetId: 'Example.App',
      version: '1.0.0',
      architecture: 'x64',
      installerSha256: ROOT_SHA,
    }, io);

    expect(dependency).toMatchObject({
      packageIdentifier: 'Microsoft.DotNet.DesktopRuntime.10',
      version: '10.0.11',
      installerType: 'burn',
      silentArgs: '/quiet /norestart',
    });
  });

  it('bundles a reviewed ASP.NET Core Runtime Burn prerequisite', async () => {
    const io = fixtureIo(
      {
        'Example.App@1.0.0': [installer({
          packageDependencies: [{
            packageIdentifier: 'Microsoft.DotNet.AspNetCore.8',
            minimumVersion: '8.0.29',
          }],
        })],
        'Microsoft.DotNet.AspNetCore.8@8.0.30': [installer({
          type: 'burn',
          url: 'https://download.microsoft.com/aspnetcore-runtime-8.0.30-win-x64.exe',
          sha256: VC_SHA,
          silentArgs: '/quiet /norestart',
        })],
      },
      { 'Microsoft.DotNet.AspNetCore.8': ['8.0.30'] }
    );

    const [dependency] = await resolveWingetPackageDependencies({
      wingetId: 'Example.App',
      version: '1.0.0',
      architecture: 'x64',
      installerSha256: ROOT_SHA,
    }, io);

    expect(dependency).toMatchObject({
      packageIdentifier: 'Microsoft.DotNet.AspNetCore.8',
      minimumVersion: '8.0.29',
      version: '8.0.30',
      installerType: 'burn',
      silentArgs: '/quiet /norestart',
    });
  });

  it('selects the reviewed PowerShell Wix installer instead of its MSIX variant', async () => {
    const io = fixtureIo(
      {
        'Example.App@1.0.0': [installer({
          packageDependencies: [{ packageIdentifier: 'Microsoft.PowerShell' }],
        })],
        'Microsoft.PowerShell@7.6.4.0': [
          installer({
            type: 'msix',
            url: 'https://github.com/PowerShell/PowerShell/releases/PowerShell-7.6.4.msixbundle',
            sha256: 'C'.repeat(64),
            silentArgs: '',
          }),
          installer({
            type: 'wix',
            url: 'https://github.com/PowerShell/PowerShell/releases/PowerShell-7.6.4-win-x64.msi',
            sha256: VC_SHA,
            silentArgs: '/qn /norestart',
          }),
        ],
      },
      { 'Microsoft.PowerShell': ['7.6.4.0'] }
    );

    const [dependency] = await resolveWingetPackageDependencies({
      wingetId: 'Example.App',
      version: '1.0.0',
      architecture: 'x64',
      installerSha256: ROOT_SHA,
    }, io);

    expect(dependency).toMatchObject({
      packageIdentifier: 'Microsoft.PowerShell',
      installerType: 'wix',
      silentArgs: '/qn /norestart',
      installerSha256: VC_SHA,
    });
  });

  function resolveVCLibs(
    architecture: 'x64' | 'arm64' | 'x86',
    overrides: Partial<NormalizedInstaller> = {},
    packageIdentifier = 'Microsoft.VCLibs.14',
    minimumVersion = '14.0.33519.0'
  ) {
    const version = '14.0.33519.0';
    const io = fixtureIo({
      'HP.SupportAssistant@9.55.10.0': [installer({
        architecture, packageDependencies: [{ packageIdentifier, minimumVersion }],
      })],
      [packageIdentifier + '@14.0.33520.0']: [installer({
        architecture, type: 'zip', nestedInstallerType: 'msix', silentArgs: '',
        nestedInstallerPath: architecture + '/Microsoft.VCLibs.140.00_14.0.33520.0_' + architecture + '.appx',
        packageFamilyName: 'Microsoft.VCLibs.140.00_8wekyb3d8bbwe',
        url: 'https://github.com/microsoft/winget-cli/releases/download/v1.12.351/DesktopAppInstaller_Dependencies.zip',
        sha256: VC_SHA,
      })],
      [packageIdentifier + '@' + version]: [installer({
        architecture, type: 'zip', nestedInstallerType: 'msix', silentArgs: '',
        nestedInstallerPath: architecture + '\\Microsoft.VCLibs.140.00_' + version + '_' + architecture + '.appx',
        packageFamilyName: 'Microsoft.VCLibs.140.00_8wekyb3d8bbwe',
        url: 'https://github.com/microsoft/winget-cli/releases/download/v1.12.350/DesktopAppInstaller_Dependencies.zip',
        sha256: '906CAD3B2BE067D816B20EA4EB1DF541F8A23AC4A4AA9FED70CE675CD918E6A6',
        ...overrides,
      })],
    }, { [packageIdentifier]: packageIdentifier === 'Microsoft.VCLibs.14' ? [version, '14.0.33520.0'] : [version] });
    return resolveWingetPackageDependencies({
      wingetId: 'HP.SupportAssistant', version: '9.55.10.0', architecture, installerSha256: ROOT_SHA,
    }, io);
  }

  it('chooses the reviewed VCLibs.14 when a newer version is published', async () => {
    await expect(resolveVCLibs('x64')).resolves.toMatchObject([{ version: '14.0.33519.0' }]);
  });

  it('rejects a VCLibs.14 minimum above the reviewed version', async () => {
    await expect(resolveVCLibs('x64', {}, 'Microsoft.VCLibs.14', '14.0.33520.0')).rejects.toThrow(
      'No compatible installer was found for WinGet dependency Microsoft.VCLibs.14 >= 14.0.33520.0.'
    );
  });

  it.each(['x86', 'x64', 'arm64'] as const)('normalizes the reviewed VCLibs.14 %s APPX', async architecture => {
    await expect(resolveVCLibs(architecture)).resolves.toMatchObject([{
      packageIdentifier: 'Microsoft.VCLibs.14', architecture, installerType: 'zip',
      nestedInstallerType: 'appx', packageFamilyName: 'Microsoft.VCLibs.140.00_8wekyb3d8bbwe',
      nestedInstallerPath: architecture + '/Microsoft.VCLibs.140.00_14.0.33519.0_' + architecture + '.appx',
    }]);
  });

  it.each([
    { url: 'https://example.org/microsoft/winget-cli/releases/download/v1.12.350/DesktopAppInstaller_Dependencies.zip' },
    { url: 'https://github.com/microsoft/winget-cli/releases/download/v1.12.351/DesktopAppInstaller_Dependencies.zip' },
    { sha256: VC_SHA }, { sha256: '' }, { type: 'exe' }, { nestedInstallerType: 'exe' },
    { packageFamilyName: 'Microsoft.VCLibs.140.00.UWPDesktop_8wekyb3d8bbwe' },
    { nestedInstallerPath: 'x64/Microsoft.VCLibs.140.00_14.0.33520.0_x64.appx' },
    { nestedInstallerPath: 'x64/Microsoft.VCLibs.140.00_14.0.33519.0_x86.appx' },
    { nestedInstallerPath: 'arm64/Microsoft.VCLibs.140.00_14.0.33519.0_x64.appx' },
    { nestedInstallerPath: 'x64/microsoft.vclibs.140.00_14.0.33519.0_x64.appx' },
    { nestedInstallerPath: '../x64/Microsoft.VCLibs.140.00_14.0.33519.0_x64.appx' },
    { nestedInstallerPath: 'x64/Microsoft.VCLibs.140.00.UWPDesktop_14.0.33519.0_x64.appx' },
  ] satisfies Partial<NormalizedInstaller>[])('rejects altered VCLibs.14 metadata %j', async override => {
    await expect(resolveVCLibs('x64', override)).rejects.toThrow();
  });

  it('canonicalizes uppercase VCLibs architecture and path segments', async () => {
    await expect(resolveVCLibs('x64', {
      architecture: 'X64' as NormalizedInstaller['architecture'],
      nestedInstallerPath: 'X64/Microsoft.VCLibs.140.00_14.0.33519.0_X64.appx',
    })).resolves.toMatchObject([{
      architecture: 'x64', nestedInstallerPath: 'x64/Microsoft.VCLibs.140.00_14.0.33519.0_x64.appx',
    }]);
  });

  it('rejects unsupported VCLibs architecture', async () => {
    await expect(resolveVCLibs('x64', {
      architecture: 'neutral', nestedInstallerPath: 'neutral/Microsoft.VCLibs.140.00_14.0.33519.0_neutral.appx',
    })).rejects.toThrow('Unreviewed VCLibs');
  });

  it.each([
    { packageFamilyName: 'Microsoft.VCLibs.140.00.UWPDesktop_8wekyb3d8bbwe' },
    { nestedInstallerPath: 'x64/Microsoft.VCLibs.140.00.UWPDesktop_14.0.33519.0_x64.appx' },
  ])('rejects mixed Desktop and non-Desktop VCLibs metadata %j', async override => {
    await expect(resolveVCLibs('x64', { nestedInstallerType: 'appx', ...override }, 'Microsoft.VCLibs.Desktop.14'))
      .rejects.toThrow('Unreviewed VCLibs');
  });

  it('rejects VCLibs.14 supplied as VCLibs.Desktop.14', async () => {
    await expect(resolveVCLibs('x64', { nestedInstallerType: 'appx' }, 'Microsoft.VCLibs.Desktop.14')).rejects.toThrow();
  });

  it('bundles the reviewed Microsoft VCLibs APPX payload for MSIX packages', async () => {
    const io = fixtureIo(
      {
        'Microsoft.WindowsApp@2.0.1314.0': [installer({
          type: 'msix',
          packageDependencies: [{ packageIdentifier: 'Microsoft.VCLibs.Desktop.14' }],
        })],
        'Microsoft.VCLibs.Desktop.14@14.0.33728.0': [installer({
          type: 'zip',
          nestedInstallerType: 'appx',
          nestedInstallerPath: 'x64/Microsoft.VCLibs.140.00.UWPDesktop_14.0.33728.0_x64.appx',
          packageFamilyName: 'Microsoft.VCLibs.140.00.UWPDesktop_8wekyb3d8bbwe',
          url: 'https://github.com/microsoft/winget-cli/releases/download/v1.9.25180/DesktopAppInstaller_Dependencies.zip',
          sha256: VC_SHA,
          silentArgs: '',
        })],
      },
      { 'Microsoft.VCLibs.Desktop.14': ['14.0.33728.0'] }
    );

    const [dependency] = await resolveWingetPackageDependencies({
      wingetId: 'Microsoft.WindowsApp',
      version: '2.0.1314.0',
      architecture: 'x64',
      installerSha256: ROOT_SHA,
    }, io);

    expect(dependency).toMatchObject({
      packageIdentifier: 'Microsoft.VCLibs.Desktop.14',
      installerType: 'zip',
      nestedInstallerType: 'appx',
      nestedInstallerPath: 'x64/Microsoft.VCLibs.140.00.UWPDesktop_14.0.33728.0_x64.appx',
      packageFamilyName: 'Microsoft.VCLibs.140.00.UWPDesktop_8wekyb3d8bbwe',
    });
  });

  it('fails closed for dependency families that have not been reviewed', async () => {
    const io = fixtureIo(
      { 'Example.App@1.0.0': [installer({
        packageDependencies: [{ packageIdentifier: 'Vendor.Runtime' }],
      })] },
      {}
    );

    await expect(resolveWingetPackageDependencies({
      wingetId: 'Example.App',
      version: '1.0.0',
      architecture: 'x64',
      installerSha256: ROOT_SHA,
    }, io)).rejects.toMatchObject({
      blockCode: 'unreviewed_dependency',
      message: expect.stringContaining('not in the reviewed redistribution allowlist'),
    });
  });

  it('fails closed when WinGet declares an unsupported external dependency', async () => {
    const io = fixtureIo(
      { 'Example.App@1.0.0': [installer({ externalDependencies: ['Vendor account'] })] },
      {}
    );

    await expect(resolveWingetPackageDependencies({
      wingetId: 'Example.App',
      version: '1.0.0',
      architecture: 'x64',
      installerSha256: ROOT_SHA,
    }, io)).rejects.toMatchObject({
      blockCode: 'unsupported_dependency_shape',
      message: expect.stringContaining('declares unsupported dependencies'),
    });
  });

  it('refuses machine-wide prerequisites in a user-scope package', async () => {
    const io = fixtureIo(
      { 'Example.App@1.0.0': [installer({
        packageDependencies: [{
          packageIdentifier: 'Microsoft.VCRedist.2015+.x64',
        }],
      })] },
      {}
    );

    await expect(resolveWingetPackageDependencies({
      wingetId: 'Example.App',
      version: '1.0.0',
      architecture: 'x64',
      installerSha256: ROOT_SHA,
      installScope: 'user',
    }, io)).rejects.toThrow('cannot be installed safely in user scope');
  });

  it('refuses a user-scope installer that explicitly requires elevation', async () => {
    const io = fixtureIo(
      { 'Example.App@1.0.0': [installer({
        scope: 'user',
        elevationRequirement: 'elevationRequired',
      })] },
      {}
    );

    await expect(resolveWingetPackageDependencies({
      wingetId: 'Example.App',
      version: '1.0.0',
      architecture: 'x64',
      installerSha256: ROOT_SHA,
      installScope: 'user',
    }, io)).rejects.toMatchObject({
      blockCode: 'user_scope_elevation_required',
      message: expect.stringContaining('requires elevation'),
    });
  });

  it('requires the exact trusted root installer hash', async () => {
    const io = fixtureIo(
      { 'Example.App@1.0.0': [installer()] },
      {}
    );

    await expect(resolveWingetPackageDependencies({
      wingetId: 'Example.App',
      version: '1.0.0',
      architecture: 'x64',
      installerSha256: 'C'.repeat(64),
    }, io)).rejects.toMatchObject({
      blockCode: 'trusted_installer_tuple_unavailable',
      message: expect.stringContaining('trusted WinGet installer tuple'),
    });
  });
});
