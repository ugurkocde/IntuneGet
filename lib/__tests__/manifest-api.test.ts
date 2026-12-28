import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  normalizeInstaller,
  normalizeManifestInstallers,
  fetchLocaleManifest,
  getFullManifest,
  getInstallers,
  getLiveInstallers,
  clearManifestCache,
  fetchAvailableVersions,
  fetchAvailableVersionsLive,
} from '../manifest-api';
import { SupabaseCatalogSource } from '../catalog/supabase-source';
import * as catalog from '../catalog';
import type { WingetInstaller, NormalizedInstaller } from '@/types/winget';

// Mock fetch for network tests
const mockFetch = vi.fn();
global.fetch = mockFetch;

it('redacts database errors before falling back to upstream versions', async () => {
  const source = new SupabaseCatalogSource();
  const lookup = vi.spyOn(catalog, 'getCatalogSource').mockReturnValueOnce(source);
  vi.spyOn(source, 'getVersions')
    .mockRejectedValueOnce({ code: '42501', message: 'private message', details: 'private details', hint: 'private hint' });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    mockFetch.mockResolvedValueOnce(Response.json([{ name: '1.0', type: 'dir' }]));
    await expect(fetchAvailableVersions('Example.Redaction')).resolves.toEqual(['1.0']);
    expect(warn.mock.calls).toEqual([[
      'Supabase version lookup failed for Example.Redaction:', 'database error (code: 42501)',
    ]]);
  } finally {
    warn.mockRestore();
    lookup.mockRestore();
  }
});

describe('normalizeInstaller', () => {
  it('should normalize a basic installer', () => {
    const installer: WingetInstaller = {
      Architecture: 'x64',
      InstallerUrl: 'https://example.com/installer.exe',
      InstallerSha256: 'abc123def456',
      InstallerType: 'exe',
    };

    const result = normalizeInstaller(installer);

    expect(result).toEqual({
      architecture: 'x64',
      url: 'https://example.com/installer.exe',
      sha256: 'abc123def456',
      type: 'exe',
      scope: undefined,
      silentArgs: '',
      productCode: undefined,
      packageFamilyName: undefined,
    });
  });

  it('should use Silent switch when provided', () => {
    const installer: WingetInstaller = {
      Architecture: 'x64',
      InstallerUrl: 'https://example.com/installer.exe',
      InstallerSha256: 'abc123',
      InstallerType: 'exe',
      InstallerSwitches: {
        Silent: '/VERYSILENT /SUPPRESSMSGBOXES',
      },
    };

    const result = normalizeInstaller(installer);

    expect(result.silentArgs).toBe('/VERYSILENT /SUPPRESSMSGBOXES');
  });

  it('should use SilentWithProgress when Silent is not available', () => {
    const installer: WingetInstaller = {
      Architecture: 'x64',
      InstallerUrl: 'https://example.com/installer.exe',
      InstallerSha256: 'abc123',
      InstallerType: 'exe',
      InstallerSwitches: {
        SilentWithProgress: '/S /passive',
      },
    };

    const result = normalizeInstaller(installer);

    expect(result.silentArgs).toBe('/S /passive');
  });

  it('substitutes a required default install location into the vendor switch', () => {
    const installer: WingetInstaller = {
      Architecture: 'x86',
      InstallerUrl: 'https://example.com/bootstrapper.exe',
      InstallerSha256: 'abc123',
      InstallerType: 'exe',
      InstallLocationRequired: true,
      DefaultInstallLocation: '%PROGRAMFILES(X86)%\\Contoso',
      InstallerSwitches: {
        Custom: '--lang=enUS',
        InstallLocation: '--installpath="<INSTALLPATH>"',
      },
    };

    const result = normalizeInstaller(installer);

    expect(result.silentArgs).toBe(
      '--lang=enUS --installpath="%PROGRAMFILES(X86)%\\Contoso"'
    );
    expect(result.installLocationRequired).toBe(true);
    expect(result.defaultInstallLocation).toBe('%PROGRAMFILES(X86)%\\Contoso');
  });

  it('inherits required install-location metadata from the manifest root', () => {
    const [installer] = normalizeManifestInstallers({
      InstallerType: 'exe',
      InstallLocationRequired: true,
      InstallerSwitches: {
        InstallLocation: '--installpath="<INSTALLPATH>"',
      },
      InstallationMetadata: {
        DefaultInstallLocation: '%PROGRAMFILES%\\Contoso',
      },
      Installers: [{
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/bootstrapper.exe',
        InstallerSha256: 'abc123',
      }],
    });

    expect(installer.InstallLocationRequired).toBe(true);
    expect(installer.DefaultInstallLocation).toBe('%PROGRAMFILES%\\Contoso');
    expect(normalizeInstaller(installer).silentArgs).toBe(
      '--installpath="%PROGRAMFILES%\\Contoso"'
    );
  });

  it('should include scope when provided', () => {
    const installer: WingetInstaller = {
      Architecture: 'x64',
      InstallerUrl: 'https://example.com/installer.exe',
      InstallerSha256: 'abc123',
      InstallerType: 'exe',
      Scope: 'user',
    };

    const result = normalizeInstaller(installer);

    expect(result.scope).toBe('user');
  });

  it('enforces declared machine scope for a dual-purpose MSI package', () => {
    const installer: WingetInstaller = {
      Architecture: 'x64',
      InstallerUrl: 'https://example.com/dual-purpose.msi',
      InstallerSha256: 'abc123',
      InstallerType: 'wix',
      Scope: 'machine',
    };

    expect(normalizeInstaller(installer).silentArgs).toBe(
      '/qn /norestart ALLUSERS=1'
    );
  });

  it('does not override a manifest-owned MSI ALLUSERS contract', () => {
    const installer: WingetInstaller = {
      Architecture: 'x64',
      InstallerUrl: 'https://example.com/dual-purpose.msi',
      InstallerSha256: 'abc123',
      InstallerType: 'msi',
      Scope: 'machine',
      InstallerSwitches: {
        Custom: 'ALLUSERS=2 MSIINSTALLPERUSER=""',
      },
    };

    expect(normalizeInstaller(installer).silentArgs).toBe(
      '/qn /norestart ALLUSERS=2 MSIINSTALLPERUSER=""'
    );
  });

  it('keeps user-scope MSI arguments unchanged', () => {
    const installer: WingetInstaller = {
      Architecture: 'x64',
      InstallerUrl: 'https://example.com/per-user.msi',
      InstallerSha256: 'abc123',
      InstallerType: 'msi',
      Scope: 'user',
    };

    expect(normalizeInstaller(installer).silentArgs).toBe('/qn /norestart');
  });

  it('should include productCode for MSI installers', () => {
    const installer: WingetInstaller = {
      Architecture: 'x64',
      InstallerUrl: 'https://example.com/installer.msi',
      InstallerSha256: 'abc123',
      InstallerType: 'msi',
      ProductCode: '{12345678-1234-1234-1234-123456789012}',
    };

    const result = normalizeInstaller(installer);

    expect(result.productCode).toBe('{12345678-1234-1234-1234-123456789012}');
  });

  it('should include packageFamilyName for MSIX installers', () => {
    const installer: WingetInstaller = {
      Architecture: 'x64',
      InstallerUrl: 'https://example.com/installer.msix',
      InstallerSha256: 'abc123',
      InstallerType: 'msix',
      PackageFamilyName: 'Microsoft.App_8wekyb3d8bbwe',
    };

    const result = normalizeInstaller(installer);

    expect(result.packageFamilyName).toBe('Microsoft.App_8wekyb3d8bbwe');
  });

  describe('Custom switches handling', () => {
    it('should append Custom to the default silent switch when only Custom is provided', () => {
      // e.g. Greenshot declares only Custom: '/ALLUSERS' in its manifest
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/Greenshot-INSTALLER.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'inno',
        InstallerSwitches: {
          Custom: '/ALLUSERS',
        },
      };

      const result = normalizeInstaller(installer);

      expect(result.silentArgs).toBe('/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /ALLUSERS');
    });

    it('should append Custom after Silent when both are provided', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/installer.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'exe',
        InstallerSwitches: {
          Silent: '/VERYSILENT',
          Custom: '/ALLUSERS',
        },
      };

      const result = normalizeInstaller(installer);

      expect(result.silentArgs).toBe('/VERYSILENT /ALLUSERS');
    });

    it('should append Custom after SilentWithProgress when Silent is not available', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/installer.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'exe',
        InstallerSwitches: {
          SilentWithProgress: '/S /passive',
          Custom: '/ALLUSERS',
        },
      };

      const result = normalizeInstaller(installer);

      expect(result.silentArgs).toBe('/S /passive /ALLUSERS');
    });

    it('should leave switches unchanged when Custom is not provided', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/installer.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'exe',
        InstallerSwitches: {
          Silent: '/VERYSILENT /SUPPRESSMSGBOXES',
        },
      };

      const result = normalizeInstaller(installer);

      expect(result.silentArgs).toBe('/VERYSILENT /SUPPRESSMSGBOXES');
    });

    it('should not duplicate Custom when it is already contained in the silent switch', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/installer.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'exe',
        InstallerSwitches: {
          Silent: '/VERYSILENT /ALLUSERS',
          Custom: '/ALLUSERS',
        },
      };

      const result = normalizeInstaller(installer);

      expect(result.silentArgs).toBe('/VERYSILENT /ALLUSERS');
    });

    it('should append a Custom switch that is a substring of an existing switch', () => {
      // Token-level dedupe: /S is not the same switch as /SILENT
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/installer.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'exe',
        InstallerSwitches: {
          Silent: '/SILENT',
          Custom: '/S',
        },
      };

      const result = normalizeInstaller(installer);

      expect(result.silentArgs).toBe('/SILENT /S');
    });
  });

  describe('default silent arguments', () => {
    it('should use default args for MSI', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/installer.msi',
        InstallerSha256: 'abc123',
        InstallerType: 'msi',
      };

      const result = normalizeInstaller(installer);

      expect(result.silentArgs).toBe('/qn /norestart');
    });

    it('should use default args for Inno', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/installer.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'inno',
      };

      const result = normalizeInstaller(installer);

      expect(result.silentArgs).toBe('/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-');
    });

    it('should use default args for Nullsoft (NSIS)', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/installer.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'nullsoft',
      };

      const result = normalizeInstaller(installer);

      expect(result.silentArgs).toBe('/S');
    });

    it('should use default args for WiX', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/installer.msi',
        InstallerSha256: 'abc123',
        InstallerType: 'wix',
      };

      const result = normalizeInstaller(installer);

      expect(result.silentArgs).toBe('/qn /norestart');
    });

    it('should use default args for Burn bundles', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/bundle.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'burn',
      };

      const result = normalizeInstaller(installer);

      expect(result.silentArgs).toBe('/quiet /norestart');
    });

    it('should use empty args for MSIX', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/installer.msix',
        InstallerSha256: 'abc123',
        InstallerType: 'msix',
      };

      const result = normalizeInstaller(installer);

      expect(result.silentArgs).toBe('');
    });

    it('should use empty args for portable', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/app.zip',
        InstallerSha256: 'abc123',
        InstallerType: 'portable',
      };

      const result = normalizeInstaller(installer);

      expect(result.silentArgs).toBe('');
    });
  });

  describe('nested installer handling (zip)', () => {
    it('should map nested installer type and path for zip installers', () => {
      // e.g. dotPDN.PaintDotNet ships a zip wrapping an exe installer
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/paint.net.5.1.12.install.x64.zip',
        InstallerSha256: 'abc123',
        InstallerType: 'zip',
        NestedInstallerType: 'exe',
        NestedInstallerFiles: [
          { RelativeFilePath: 'paint.net.5.1.12.install.x64.exe' },
        ],
      };

      const result = normalizeInstaller(installer);

      expect(result.type).toBe('zip');
      expect(result.nestedInstallerType).toBe('exe');
      expect(result.nestedInstallerPath).toBe('paint.net.5.1.12.install.x64.exe');
      // A nested plain EXE still requires declared vendor switches.
      expect(result.silentArgs).toBe('');
    });

    it('should pick the nested-type default switch for zip with nested inno', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/app.zip',
        InstallerSha256: 'abc123',
        InstallerType: 'zip',
        NestedInstallerType: 'inno',
        NestedInstallerFiles: [{ RelativeFilePath: 'setup.exe' }],
      };

      const result = normalizeInstaller(installer);

      expect(result.silentArgs).toBe('/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-');
    });

    it('should prefer declared Silent switches over nested-type defaults', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/app.zip',
        InstallerSha256: 'abc123',
        InstallerType: 'zip',
        NestedInstallerType: 'inno',
        NestedInstallerFiles: [{ RelativeFilePath: 'setup.exe' }],
        InstallerSwitches: {
          Silent: '/CUSTOMSILENT',
        },
      };

      const result = normalizeInstaller(installer);

      expect(result.silentArgs).toBe('/CUSTOMSILENT');
    });

    it('should leave nested fields undefined for non-zip installers', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/installer.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'exe',
      };

      const result = normalizeInstaller(installer);

      expect(result.nestedInstallerType).toBeUndefined();
      expect(result.nestedInstallerPath).toBeUndefined();
      expect(result.silentArgs).toBe('');
    });

    it('should yield undefined nestedInstallerPath for zip without NestedInstallerFiles', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/app.zip',
        InstallerSha256: 'abc123',
        InstallerType: 'zip',
        NestedInstallerType: 'exe',
      };

      const result = normalizeInstaller(installer);

      expect(result.nestedInstallerType).toBe('exe');
      expect(result.nestedInstallerPath).toBeUndefined();
    });

    it('should keep the zip default (empty) when zip has no nested type', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/app.zip',
        InstallerSha256: 'abc123',
        InstallerType: 'zip',
      };

      const result = normalizeInstaller(installer);

      expect(result.silentArgs).toBe('');
    });
  });

  describe('manifest package dependencies', () => {
    it('should map PackageDependencies to packageDependencies with identifier and minimum version', () => {
      // e.g. PowerToys depends on Microsoft.DotNet.DesktopRuntime.8
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/installer.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'exe',
        Dependencies: {
          PackageDependencies: [
            { PackageIdentifier: 'Microsoft.DotNet.DesktopRuntime.8', MinimumVersion: '8.0.0' },
            { PackageIdentifier: 'Microsoft.VCRedist.2015+.x64' },
          ],
        },
      };

      const result = normalizeInstaller(installer);

      expect(result.packageDependencies).toEqual([
        { packageIdentifier: 'Microsoft.DotNet.DesktopRuntime.8', minimumVersion: '8.0.0' },
        { packageIdentifier: 'Microsoft.VCRedist.2015+.x64', minimumVersion: undefined },
      ]);
    });

    it('should leave packageDependencies undefined when Dependencies is absent', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/installer.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'exe',
      };

      const result = normalizeInstaller(installer);

      expect(result.packageDependencies).toBeUndefined();
    });

    it('should leave packageDependencies undefined when PackageDependencies is empty', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/installer.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'exe',
        Dependencies: {
          WindowsFeatures: ['NetFx3'],
          PackageDependencies: [],
        },
      };

      const result = normalizeInstaller(installer);

      expect(result.packageDependencies).toBeUndefined();
    });

    it('should skip dependency entries without a PackageIdentifier', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/installer.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'exe',
        Dependencies: {
          PackageDependencies: [
            { PackageIdentifier: '' },
            { PackageIdentifier: 'Microsoft.DotNet.DesktopRuntime.8' },
          ],
        },
      };

      const result = normalizeInstaller(installer);

      expect(result.packageDependencies).toEqual([
        { packageIdentifier: 'Microsoft.DotNet.DesktopRuntime.8', minimumVersion: undefined },
      ]);
    });
  });

  describe('architecture handling', () => {
    it('should handle x64 architecture', () => {
      const installer: WingetInstaller = {
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/installer.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'exe',
      };

      expect(normalizeInstaller(installer).architecture).toBe('x64');
    });

    it('should handle x86 architecture', () => {
      const installer: WingetInstaller = {
        Architecture: 'x86',
        InstallerUrl: 'https://example.com/installer.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'exe',
      };

      expect(normalizeInstaller(installer).architecture).toBe('x86');
    });

    it('should handle arm64 architecture', () => {
      const installer: WingetInstaller = {
        Architecture: 'arm64',
        InstallerUrl: 'https://example.com/installer.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'exe',
      };

      expect(normalizeInstaller(installer).architecture).toBe('arm64');
    });

    it('should handle neutral architecture', () => {
      const installer: WingetInstaller = {
        Architecture: 'neutral',
        InstallerUrl: 'https://example.com/installer.exe',
        InstallerSha256: 'abc123',
        InstallerType: 'exe',
      };

      expect(normalizeInstaller(installer).architecture).toBe('neutral');
    });
  });
});

describe('normalizeManifestInstallers', () => {
  it('merges root and installer-specific switch fields like WinGet', () => {
    const installers = normalizeManifestInstallers({
      InstallerType: 'exe',
      InstallerSwitches: {
        Silent: '--vivaldi-silent',
        SilentWithProgress: '--vivaldi-silent',
      },
      Installers: [{
        Architecture: 'x64',
        Scope: 'user',
        InstallerUrl: 'https://downloads.vivaldi.com/stable/Vivaldi.exe',
        InstallerSha256: 'abc123',
        InstallerSwitches: { Custom: '--do-not-launch-chrome' },
      }],
    });

    expect(installers[0].InstallerSwitches).toEqual({
      Silent: '--vivaldi-silent',
      SilentWithProgress: '--vivaldi-silent',
      Custom: '--do-not-launch-chrome',
    });
    expect(normalizeInstaller(installers[0]).silentArgs).toBe(
      '--vivaldi-silent --do-not-launch-chrome'
    );
  });

  it('inherits root MSI and MSIX identity fields', () => {
    const msiInstallers = normalizeManifestInstallers({
      InstallerType: 'wix',
      ProductCode: '{D1827F05-CDAB-444B-90E3-D52ACB111CBD}',
      Installers: [{
        Architecture: 'x86',
        InstallerUrl: 'https://example.com/exclaimer.msi',
        InstallerSha256: 'abc123',
      }],
    });
    const msixInstallers = normalizeManifestInstallers({
      InstallerType: 'msix',
      PackageFamilyName: 'Microsoft.WindowsTerminal_8wekyb3d8bbwe',
      Installers: [{
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/terminal.msixbundle',
        InstallerSha256: 'def456',
      }],
    });

    expect(msiInstallers[0].ProductCode).toBe(
      '{D1827F05-CDAB-444B-90E3-D52ACB111CBD}'
    );
    expect(msixInstallers[0].PackageFamilyName).toBe(
      'Microsoft.WindowsTerminal_8wekyb3d8bbwe'
    );
  });

  it('preserves manifest-declared installer success codes', () => {
    const [installer] = normalizeManifestInstallers({
      InstallerType: 'exe',
      InstallerSuccessCodes: [1168, 1168, '3010', 3221225477, 3221226505],
      Installers: [{
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/installer.exe',
        InstallerSha256: 'abc123',
      }],
    });
    expect(installer.InstallerSuccessCodes).toEqual([
      1168,
      3010,
      -1073741819,
      -1073740791,
    ]);
    expect(normalizeInstaller(installer).installerSuccessCodes).toEqual([
      1168,
      3010,
      -1073741819,
      -1073740791,
    ]);
  });

  it('normalizes installer and root AppsAndFeatures product identities', () => {
    const installerIdentity = normalizeManifestInstallers({
      InstallerType: 'exe',
      Installers: [{
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/reader.exe',
        InstallerSha256: 'abc123',
        AppsAndFeaturesEntries: [{
          DisplayName: 'Reader', DisplayVersion: '1.2.7150.0',
          ProductCode: 'ac76ba86-1033-ff00-7760-bc15014ea700',
        }],
      }],
    });
    const inheritedIdentity = normalizeManifestInstallers({
      InstallerType: 'exe',
      AppsAndFeaturesEntries: [{
        ProductCode: '{97b6de30-6082-48d1-9bb4-9f43296531a4}',
      }],
      Installers: [{
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/bundle.exe',
        InstallerSha256: 'def456',
      }],
    });

    expect(normalizeInstaller(installerIdentity[0]).appsAndFeaturesEntries).toMatchObject([
      { DisplayName: 'Reader', DisplayVersion: '1.2.7150.0' },
    ]);
    expect(normalizeInstaller(inheritedIdentity[0]).appsAndFeaturesEntries?.[0].ProductCode)
      .toBe('{97b6de30-6082-48d1-9bb4-9f43296531a4}');
    expect(installerIdentity[0].ProductCode).toBe(
      '{AC76BA86-1033-FF00-7760-BC15014EA700}'
    );
    expect(normalizeInstaller(installerIdentity[0]).productCode).toBe(
      '{AC76BA86-1033-FF00-7760-BC15014EA700}'
    );
    expect(inheritedIdentity[0].ProductCode).toBe(
      '{97B6DE30-6082-48D1-9BB4-9F43296531A4}'
    );
  });

  it('preserves an explicit non-GUID installer identity instead of replacing it', () => {
    const [installer] = normalizeManifestInstallers({
      InstallerType: 'inno',
      ProductCode: '{11111111-1111-1111-1111-111111111111}',
      Installers: [{
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/setup.exe',
        InstallerSha256: 'abc123',
        ProductCode: '{22222222-2222-2222-2222-222222222222}_is1',
      }],
    });

    expect(installer.ProductCode).toBe(
      '{22222222-2222-2222-2222-222222222222}_is1'
    );
    expect(normalizeInstaller(installer).productCode).toBe(
      '{22222222-2222-2222-2222-222222222222}_is1'
    );
  });

  it('preserves a named non-MSI ARP key inherited from the manifest root', () => {
    const [installer] = normalizeManifestInstallers({
      InstallerType: 'nullsoft',
      ProductCode: 'IntelliJ IDEA 2025.2.5',
      Installers: [{
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/idea.exe',
        InstallerSha256: 'abc123',
      }],
    });

    expect(installer.ProductCode).toBe('IntelliJ IDEA 2025.2.5');
    expect(normalizeInstaller(installer).productCode).toBe(
      'IntelliJ IDEA 2025.2.5'
    );
  });

  it('inherits root nested installer semantics before normalization', () => {
    const installers = normalizeManifestInstallers({
      InstallerType: 'zip',
      NestedInstallerType: 'inno',
      Scope: 'machine',
      Installers: [{
        Architecture: 'x64',
        InstallerUrl: 'https://example.com/app.zip',
        InstallerSha256: 'abc123',
        NestedInstallerFiles: [{ RelativeFilePath: 'setup.exe' }],
      }],
    });

    expect(installers[0].NestedInstallerType).toBe('inno');
    expect(normalizeInstaller(installers[0])).toMatchObject({
      type: 'zip',
      nestedInstallerType: 'inno',
      nestedInstallerPath: 'setup.exe',
      silentArgs: '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-',
    });
  });
});

describe('getManifestPaths logic', () => {
  // Testing the path building logic indirectly through manifest expectations
  it('should handle simple package IDs', () => {
    // e.g., "Git.Git" -> "g/Git/Git"
    const wingetId = 'Git.Git';
    const parts = wingetId.split('.');
    const firstLetter = parts[0].charAt(0).toLowerCase();

    expect(firstLetter).toBe('g');
    expect(parts[0]).toBe('Git');
    expect(parts[1]).toBe('Git');
  });

  it('should handle multi-part package IDs', () => {
    // e.g., "Microsoft.VisualStudioCode" -> "m/Microsoft/VisualStudioCode"
    const wingetId = 'Microsoft.VisualStudioCode';
    const parts = wingetId.split('.');
    const firstLetter = parts[0].charAt(0).toLowerCase();

    expect(firstLetter).toBe('m');
    expect(parts.join('/')).toBe('Microsoft/VisualStudioCode');
  });

  it('should handle complex package IDs with multiple dots', () => {
    // e.g., "Adobe.Acrobat.Reader.64-bit" -> "a/Adobe/Acrobat/Reader/64-bit"
    const wingetId = 'Adobe.Acrobat.Reader.64-bit';
    const parts = wingetId.split('.');
    const firstLetter = parts[0].charAt(0).toLowerCase();

    expect(firstLetter).toBe('a');
    expect(parts.length).toBe(4);
    expect(parts.join('/')).toBe('Adobe/Acrobat/Reader/64-bit');
  });

  it('should handle uppercase and lowercase consistently', () => {
    const ids = ['Microsoft.VSCode', 'google.Chrome', 'NVIDIA.GeForceExperience'];

    for (const id of ids) {
      const parts = id.split('.');
      const firstLetter = parts[0].charAt(0).toLowerCase();

      expect(firstLetter).toMatch(/^[a-z]$/);
    }
  });
});

describe('version sorting', () => {
  it('should sort semantic versions correctly', () => {
    const versions = ['1.0.0', '2.0.0', '1.5.0', '10.0.0', '1.10.0'];

    const sorted = versions.sort((a, b) =>
      b.localeCompare(a, undefined, { numeric: true })
    );

    expect(sorted[0]).toBe('10.0.0');
    expect(sorted[1]).toBe('2.0.0');
    expect(sorted[2]).toBe('1.10.0');
    expect(sorted[3]).toBe('1.5.0');
    expect(sorted[4]).toBe('1.0.0');
  });

  it('should handle versions with different formats', () => {
    const versions = ['1.85.2', '1.85.10', '1.84.0', '1.9.0'];

    const sorted = versions.sort((a, b) =>
      b.localeCompare(a, undefined, { numeric: true })
    );

    expect(sorted[0]).toBe('1.85.10');
    expect(sorted[1]).toBe('1.85.2');
  });

  it('should handle versions with build numbers', () => {
    const versions = ['121.0.6167.85', '121.0.6167.160', '120.0.6099.129'];

    const sorted = versions.sort((a, b) =>
      b.localeCompare(a, undefined, { numeric: true })
    );

    expect(sorted[0]).toBe('121.0.6167.160');
    expect(sorted[1]).toBe('121.0.6167.85');
    expect(sorted[2]).toBe('120.0.6099.129');
  });
});

describe('installer type mapping', () => {
  const testCases: Array<{ input: string; expected: string }> = [
    { input: 'msix', expected: 'msix' },
    { input: 'msi', expected: 'msi' },
    { input: 'appx', expected: 'appx' },
    { input: 'exe', expected: 'exe' },
    { input: 'zip', expected: 'zip' },
    { input: 'inno', expected: 'inno' },
    { input: 'nullsoft', expected: 'nullsoft' },
    { input: 'wix', expected: 'wix' },
    { input: 'burn', expected: 'burn' },
    { input: 'pwa', expected: 'pwa' },
    { input: 'portable', expected: 'portable' },
    // Case insensitive
    { input: 'MSI', expected: 'msi' },
    { input: 'EXE', expected: 'exe' },
    { input: 'Inno', expected: 'inno' },
  ];

  it.each(testCases)('should map "$input" to "$expected"', ({ input, expected }) => {
    const typeMap: Record<string, string> = {
      msix: 'msix',
      msi: 'msi',
      appx: 'appx',
      exe: 'exe',
      zip: 'zip',
      inno: 'inno',
      nullsoft: 'nullsoft',
      wix: 'wix',
      burn: 'burn',
      pwa: 'pwa',
      portable: 'portable',
    };

    const result = typeMap[input.toLowerCase()] || 'exe';

    expect(result).toBe(expected);
  });

  it('should default to "exe" for unknown types', () => {
    const typeMap: Record<string, string> = {
      msix: 'msix',
      msi: 'msi',
      exe: 'exe',
    };

    const result = typeMap['unknown'?.toLowerCase()] || 'exe';

    expect(result).toBe('exe');
  });
});

describe('architecture priority', () => {
  it('should prefer x64 architecture when x64 is preferred', () => {
    const archPriority: Record<string, string[]> = {
      x64: ['x64', 'neutral', 'x86'],
      x86: ['x86', 'neutral', 'x64'],
      arm64: ['arm64', 'arm', 'neutral', 'x64'],
    };

    const installers: NormalizedInstaller[] = [
      { architecture: 'x86', url: '', sha256: '', type: 'exe' },
      { architecture: 'x64', url: '', sha256: '', type: 'exe' },
      { architecture: 'neutral', url: '', sha256: '', type: 'exe' },
    ];

    const priority = archPriority['x64'];
    let selected: NormalizedInstaller | undefined;

    for (const arch of priority) {
      selected = installers.find((i) => i.architecture === arch);
      if (selected) break;
    }

    expect(selected?.architecture).toBe('x64');
  });

  it('should fall back to neutral when preferred arch is not available', () => {
    const archPriority: Record<string, string[]> = {
      x64: ['x64', 'neutral', 'x86'],
    };

    const installers: NormalizedInstaller[] = [
      { architecture: 'x86', url: '', sha256: '', type: 'exe' },
      { architecture: 'neutral', url: '', sha256: '', type: 'exe' },
    ];

    const priority = archPriority['x64'];
    let selected: NormalizedInstaller | undefined;

    for (const arch of priority) {
      selected = installers.find((i) => i.architecture === arch);
      if (selected) break;
    }

    expect(selected?.architecture).toBe('neutral');
  });

  it('should fall back to x86 when only x86 is available for x64 preference', () => {
    const archPriority: Record<string, string[]> = {
      x64: ['x64', 'neutral', 'x86'],
    };

    const installers: NormalizedInstaller[] = [
      { architecture: 'x86', url: '', sha256: '', type: 'exe' },
    ];

    const priority = archPriority['x64'];
    let selected: NormalizedInstaller | undefined;

    for (const arch of priority) {
      selected = installers.find((i) => i.architecture === arch);
      if (selected) break;
    }

    expect(selected?.architecture).toBe('x86');
  });

  it('should handle arm64 preference correctly', () => {
    const archPriority: Record<string, string[]> = {
      arm64: ['arm64', 'arm', 'neutral', 'x64'],
    };

    const installers: NormalizedInstaller[] = [
      { architecture: 'x64', url: '', sha256: '', type: 'exe' },
      { architecture: 'arm', url: '', sha256: '', type: 'exe' },
    ];

    const priority = archPriority['arm64'];
    let selected: NormalizedInstaller | undefined;

    for (const arch of priority) {
      selected = installers.find((i) => i.architecture === arch);
      if (selected) break;
    }

    expect(selected?.architecture).toBe('arm');
  });
});

function yamlResponse(body: string) {
  return { ok: true, status: 200, text: async () => body };
}

function notFound() {
  return { ok: false, status: 404, text: async () => '' };
}

function liveInstallerYaml(id = 'Foo.Bar', version = '1.0.0') {
  return `PackageIdentifier: ${id}\nPackageVersion: ${version}\nInstallers:\n  - Architecture: x64\n    InstallerUrl: https://example.test/setup.exe\n    InstallerSha256: ${'A'.repeat(64)}\n`;
}

describe('getLiveInstallers trust semantics', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('retains the Viber machine label without forcing a machine MSI install', async () => {
    mockFetch.mockResolvedValue(yamlResponse(
      liveInstallerYaml('Rakuten.Viber', '29.11.0.0') + 'InstallerType: wix\nScope: machine\n'
    ));

    await expect(getLiveInstallers('Rakuten.Viber', '29.11.0.0')).resolves.toMatchObject([
      { type: 'wix', scope: 'machine', silentArgs: '/qn /norestart' },
    ]);
  });

  it('uses the authenticated GitHub Contents API raw media endpoint', async () => {
    mockFetch.mockResolvedValue(
      yamlResponse(liveInstallerYaml('Foo.Bar', '1.0+build'))
    );

    await expect(getLiveInstallers('Foo.Bar', '1.0+build')).resolves.toMatchObject([{ architecture: 'x64' }]);

    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.github.com/repos/microsoft/winget-pkgs/contents/manifests/f/Foo/Bar/1.0%2Bbuild/Foo.Bar.installer.yaml?ref=master',
      expect.objectContaining({
        cache: 'no-store',
        headers: expect.objectContaining({
          Accept: 'application/vnd.github.raw+json',
          'X-GitHub-Api-Version': '2022-11-28',
        }),
      })
    );
  });

  it('returns an empty list for an authoritative missing manifest', async () => {
    mockFetch.mockResolvedValue(notFound());

    await expect(getLiveInstallers('Foo.Missing', '1.0.0')).resolves.toEqual([]);
  });

  it('propagates GitHub throttling instead of treating it as a missing manifest', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 429, text: async () => '' });

    await expect(getLiveInstallers('Foo.Throttled', '1.0.0')).rejects.toThrow(
      'GitHub fetch error: 429'
    );
  });

  it('falls back to an anonymous raw fetch when the Contents API is throttled', async () => {
    mockFetch.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('https://api.github.com/')) {
        return { ok: false, status: 403, text: async () => '' };
      }
      return yamlResponse(
        liveInstallerYaml()
      );
    });

    await expect(getLiveInstallers('Foo.Bar', '1.0.0')).resolves.toMatchObject([{ architecture: 'x64' }]);

    const rawCall = mockFetch.mock.calls.find((call) =>
      String(call[0]).startsWith('https://raw.githubusercontent.com/')
    );
    expect(rawCall?.[0]).toBe(
      'https://raw.githubusercontent.com/microsoft/winget-pkgs/master/manifests/f/Foo/Bar/1.0.0/Foo.Bar.installer.yaml'
    );
    const rawHeaders = (rawCall?.[1] as { headers?: Record<string, string> })?.headers;
    expect(rawHeaders?.Authorization).toBeUndefined();
  });

  it('reports a retryable outage when both GitHub hosts fail', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 403, text: async () => '' });

    const attempt = getLiveInstallers('Foo.Down', '1.0.0');
    await expect(attempt).rejects.toThrow('GitHub fetch error: 403');
    await expect(attempt).rejects.toMatchObject({
      name: 'GitHubUnavailableError',
      status: 403,
    });
  });

  it('does not treat a fallback 404 as an authoritative missing manifest', async () => {
    mockFetch.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('https://api.github.com/')) {
        return { ok: false, status: 403, text: async () => '' };
      }
      return notFound();
    });

    await expect(getLiveInstallers('Foo.Ambiguous', '1.0.0')).rejects.toMatchObject({
      name: 'GitHubUnavailableError',
      status: 403,
    });
  });

  it('propagates network failures instead of creating a compatibility block', async () => {
    mockFetch.mockRejectedValue(new Error('network unavailable'));

    await expect(getLiveInstallers('Foo.Offline', '1.0.0')).rejects.toMatchObject({
      name: 'GitHubUnavailableError', status: 0,
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('recovers from a primary timeout using the anonymous fallback with bounded requests', async () => {
    mockFetch.mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'))
      .mockResolvedValueOnce(yamlResponse(liveInstallerYaml()));
    await expect(getLiveInstallers('Foo.Bar', '1.0.0')).resolves.toMatchObject([{ architecture: 'x64' }]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    for (const call of mockFetch.mock.calls) expect(call[1].signal).toBeInstanceOf(AbortSignal);
  });

  it('recovers when reading the primary response body fails', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, text: async () => { throw new Error('stream reset'); } })
      .mockResolvedValueOnce(yamlResponse(liveInstallerYaml()));
    await expect(getLiveInstallers('Foo.Bar', '1.0.0')).resolves.toHaveLength(1);
  });

  it.each([
    'PackageIdentifier: Foo.Bar\nPackageVersion: 1.0.0\nInstallers: []\n',
    liveInstallerYaml('Foo.Bar', '2.0.0'),
    liveInstallerYaml('Other.App'),
  ])('does not label a malformed or wrong-identity response as a removed version', async (yaml) => {
    mockFetch.mockResolvedValue(yamlResponse(yaml));
    await expect(getLiveInstallers('Foo.Bar', '1.0.0')).rejects.toMatchObject({
      name: 'GitHubUnavailableError', status: 502,
    });
  });

  it('excludes channel directories from available versions', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ['Beta', 'EXE', '1.0', '2.0', 'v3.0'].map(name => ({ type: 'dir', name })) });
    await expect(fetchAvailableVersionsLive('Google.Chrome', { strict: true })).resolves.toEqual(['v3.0', '2.0', '1.0']);
  });

  it('keeps strict version-list outages distinct from an empty catalog', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 429 });
    await expect(fetchAvailableVersionsLive('Google.Chrome', { strict: true })).rejects.toMatchObject({ status: 429 });
    await expect(fetchAvailableVersionsLive('Google.Chrome')).resolves.toEqual([]);
  });
});

describe('fetchLocaleManifest locale resolution', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('returns the en-US locale manifest when it has a description', async () => {
    mockFetch.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.endsWith('Git.Git.locale.en-US.yaml')) {
        return yamlResponse('PackageLocale: en-US\nShortDescription: Distributed version control\n');
      }
      return notFound();
    });

    const manifest = await fetchLocaleManifest('Git.Git', '2.44.0');

    expect(manifest?.ShortDescription).toBe('Distributed version control');
    // en-US hit short-circuits: no version-manifest or default-locale fetch
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('falls back to the DefaultLocale file when there is no en-US locale', async () => {
    mockFetch.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.endsWith('/3.0.0.0/xkonglong.gongwen.yaml')) {
        return yamlResponse('PackageIdentifier: xkonglong.gongwen\nDefaultLocale: zh-CN\nManifestType: version\n');
      }
      if (url.endsWith('xkonglong.gongwen.locale.zh-CN.yaml')) {
        return yamlResponse('PackageLocale: zh-CN\nShortDescription: Chinese-only description\n');
      }
      return notFound();
    });

    const manifest = await fetchLocaleManifest('xkonglong.gongwen', '3.0.0.0');

    expect(manifest?.ShortDescription).toBe('Chinese-only description');
  });

  it('uses singleton manifests that carry locale fields in <id>.yaml', async () => {
    mockFetch.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.endsWith('/1.0.0/Foo.Bar.yaml')) {
        return yamlResponse('PackageIdentifier: Foo.Bar\nShortDescription: Singleton description\nManifestType: singleton\n');
      }
      return notFound();
    });

    const manifest = await fetchLocaleManifest('Foo.Bar', '1.0.0');

    expect(manifest?.ShortDescription).toBe('Singleton description');
  });

  it('builds slash-joined paths for multi-part package IDs', async () => {
    mockFetch.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.includes('/m/MongoDB/Compass/Full/1.49.0/MongoDB.Compass.Full.locale.en-US.yaml')) {
        return yamlResponse('PackageLocale: en-US\nShortDescription: The GUI for MongoDB\n');
      }
      return notFound();
    });

    const manifest = await fetchLocaleManifest('MongoDB.Compass.Full', '1.49.0');

    expect(manifest?.ShortDescription).toBe('The GUI for MongoDB');
  });

  it('returns null when no manifest carries a description', async () => {
    mockFetch.mockImplementation(async () => notFound());

    const manifest = await fetchLocaleManifest('Foo.Missing', '1.0.0');

    expect(manifest).toBeNull();
  });

  it('resolves the DefaultLocale file when en-US exists but has no description', async () => {
    mockFetch.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.endsWith('Foo.German.locale.en-US.yaml')) {
        // Additional-locale files may omit ShortDescription/Description
        return yamlResponse('PackageLocale: en-US\nReleaseNotesUrl: https://example.com/notes\n');
      }
      if (url.endsWith('/2.0.0/Foo.German.yaml')) {
        return yamlResponse('PackageIdentifier: Foo.German\nDefaultLocale: de-DE\nManifestType: version\n');
      }
      if (url.endsWith('Foo.German.locale.de-DE.yaml')) {
        return yamlResponse('PackageLocale: de-DE\nShortDescription: Deutsche Beschreibung\n');
      }
      return notFound();
    });

    const manifest = await fetchLocaleManifest('Foo.German', '2.0.0');

    expect(manifest?.ShortDescription).toBe('Deutsche Beschreibung');
    // en-US file + version manifest + DefaultLocale file
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('still returns a description-less requested locale when nothing better exists', async () => {
    mockFetch.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.endsWith('Foo.Bare.locale.en-US.yaml')) {
        return yamlResponse('PackageLocale: en-US\nReleaseNotesUrl: https://example.com/notes\n');
      }
      return notFound();
    });

    const manifest = await fetchLocaleManifest('Foo.Bare', '1.0.0');

    // The pre-change behavior of returning the en-US manifest even without
    // a description is preserved (callers may want other locale fields)
    expect(manifest?.ReleaseNotesUrl).toBe('https://example.com/notes');
  });
});

describe('getFullManifest description order', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    clearManifestCache();
  });

  it('does not replace a rejected MSI product code on the second normalization pass', async () => {
    mockFetch.mockImplementation(async input => String(input).includes('Foo.App.installer.yaml')
      ? yamlResponse(`PackageIdentifier: Foo.App
InstallerType: msi
Installers:
  - Architecture: x64
    InstallerUrl: https://example.com/foo.msi
    InstallerSha256: abc123
    ProductCode: invalid
    AppsAndFeaturesEntries:
      - ProductCode: '{11111111-1111-1111-1111-111111111111}'`)
      : notFound());
    const [installer] = await getInstallers('Foo.App', '1.0.0');
    expect(installer.appsAndFeaturesEntries).toHaveLength(1);
    expect(installer.productCode).toBeUndefined();
  });

  it('prefers ShortDescription over Description, matching the catalog syncs', async () => {
    mockFetch.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.includes('Foo.App.installer.yaml')) {
        return yamlResponse(
          [
            'PackageIdentifier: Foo.App',
            'InstallerType: exe',
            'Installers:',
            '  - Architecture: x64',
            '    InstallerUrl: https://example.com/foo.exe',
            '    InstallerSha256: abc123',
          ].join('\n')
        );
      }
      if (url.endsWith('Foo.App.locale.en-US.yaml')) {
        return yamlResponse(
          'PackageLocale: en-US\nShortDescription: Short text\nDescription: Much longer marketing text\n'
        );
      }
      if (url.endsWith('/1.0.0/Foo.App.yaml')) {
        return yamlResponse('PackageIdentifier: Foo.App\nDefaultLocale: en-US\nManifestType: version\n');
      }
      return notFound();
    });

    const manifest = await getFullManifest('Foo.App', '1.0.0');

    expect(manifest?.Description).toBe('Short text');
    expect(manifest?.ShortDescription).toBe('Short text');

    // Common case stays at 3 parallel GitHub fetches (installer + en-US
    // locale + version manifest) with no extra DefaultLocale request
    const githubCalls = mockFetch.mock.calls.filter((call) => {
      const url = String(call[0]);
      return url.includes('api.github.com') || url.includes('raw.githubusercontent.com');
    });
    expect(githubCalls).toHaveLength(3);
  });
});
