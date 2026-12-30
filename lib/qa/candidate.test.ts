import { generateInstallCommand } from '@/lib/detection-rules';
import { buildQaCatalogTestConfig } from './test-config';
import { describe, expect, it } from 'vitest';
import {
  isQaRunnerArchitectureSupported,
  normalizeInstallerSha256,
  normalizeQaArchitecture,
  normalizeQaInstallerType,
  qaInstallerFileName,
  selectQaVmInstaller,
  selectWingetInstaller,
} from './candidate';

describe('QA candidate normalization', () => {
  const installers = [
    { Architecture: 'x86', InstallerUrl: 'https://example.test/x86.exe' },
    { Architecture: 'x64', InstallerUrl: 'https://example.test/x64.exe' },
  ];

  it('selects the exact requested architecture', () => {
    expect(selectWingetInstaller(installers, 'x86')?.InstallerUrl).toContain('x86');
    expect(selectWingetInstaller(installers, 'x64')?.InstallerUrl).toContain('x64');
  });

  it('does not silently substitute a different architecture', () => {
    expect(selectWingetInstaller(installers, 'arm64')).toBeNull();
    expect(normalizeQaArchitecture(undefined)).toBe('x64');
  });

  it('only sends architectures executable by the current x64 VM to QA', () => {
    expect(isQaRunnerArchitectureSupported('x64')).toBe(true);
    expect(isQaRunnerArchitectureSupported('x86')).toBe(true);
    expect(isQaRunnerArchitectureSupported('arm64')).toBe(false);
  });

  it('uses x86 only as an explicit fallback supported by the x64 QA VM', () => {
    expect(selectQaVmInstaller(installers)).toMatchObject({ architecture: 'x64' });
    expect(selectQaVmInstaller([installers[0]])).toMatchObject({ architecture: 'x86' });
    expect(selectQaVmInstaller([{ Architecture: 'arm64' }])).toBeNull();
  });

  const binary = {
    Architecture: 'x64',
    InstallerType: 'nullsoft',
    InstallerUrl: 'https://example.test/setup.exe',
    InstallerSha256: 'A'.repeat(64),
  };
  const user = { ...binary, Scope: 'user', InstallerSwitches: { Custom: '/currentuser' } };
  const machine = { ...binary, Scope: 'machine', InstallerSwitches: { Custom: '/allusers' } };

  it.each([
    ['xAI.GrokBot', '/currentuser'],
    ['bornova.numara', '/allusers'],
    ['Example.Unreviewed', '/allusers'],
    ['Kingsoft.WPSOffice', '/currentuser'],
  ])('selects the expected QA switches for %s', (wingetId, expected) => {
    const selection = selectQaVmInstaller([user, machine], wingetId);
    expect(selection?.installer.InstallerSwitches?.Custom).toBe(expected);
  });

  it.each([
    ['Corel.WinZip.SelfExtractor', 'msi'],
    ['Exclaimer.CloudSignatureUpdateAgent', 'wix'],
  ] as const)('runs the %s QA candidate at machine scope even with user metadata', (wingetId, type) => {
    const msi = { ...binary, Architecture: 'x86', InstallerType: type, InstallerUrl: 'https://example.test/setup.msi' };
    const expected = type === 'msi'
      ? msi
      : { ...msi, Scope: 'machine', InstallerSwitches: { Custom: 'ALLUSERS=1' } };
    const selection = selectQaVmInstaller(
      type === 'msi' ? [msi] : [{ ...msi, Scope: 'user' }, expected],
      wingetId,
    );
    expect(selection?.installer).toBe(expected);

    // Exercise explicit user metadata separately because VM selection already prefers machine scope.
    const config = buildQaCatalogTestConfig({
      app: { wingetId, name: wingetId, publisher: 'Vendor', version: '1' },
      manifest: { InstallerType: type },
      installer: { ...msi, Scope: 'user' },
    });
    expect(config.scope).toBe('machine');
    const command = generateInstallCommand({
      architecture: 'x86', type, url: msi.InstallerUrl, sha256: msi.InstallerSha256, silentArgs: config.silentArgs,
    }, config.scope === 'user' ? 'user' : 'machine');
    expect(command).toContain('ALLUSERS=1');
    expect(command).not.toContain('ALLUSERS=""');
  });

  it('tests YouTube Music in user scope when the manifest omits scope', () => {
    const wingetId = 'th-ch.YouTubeMusic';
    const installer = { ...binary, Architecture: 'x86' };
    expect(selectQaVmInstaller([installer], wingetId)?.installer).toBe(installer);
    const config = buildQaCatalogTestConfig({
      app: { wingetId, name: 'YouTube Music', publisher: 'th-ch', version: '3.12.1' },
      manifest: { InstallerType: 'nullsoft' },
      installer,
    });
    expect(config.scope).toBe('user');
    expect(config.detectionRules).toEqual([
      expect.objectContaining({
        keyPath: 'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\th_ch_YouTubeMusic',
      }),
    ]);
  });

  it('prefers unspecified scope before falling back to the opposite scope', () => {
    expect(selectQaVmInstaller([machine, binary], 'xAI.GrokBot')?.installer).toBe(binary);
    expect(selectQaVmInstaller([machine], 'xAI.GrokBot')?.installer).toBe(machine);
  });

  it('prefers a machine-scope installer within the selected architecture', () => {
    const scopedInstallers = [
      {
        Architecture: 'x64',
        Scope: 'user',
        InstallerUrl: 'https://example.test/current-user.exe',
      },
      {
        Architecture: 'x64',
        Scope: 'machine',
        InstallerUrl: 'https://example.test/all-users.exe',
      },
    ];

    expect(selectQaVmInstaller(scopedInstallers)?.installer.InstallerUrl).toContain('all-users');
    expect(selectWingetInstaller(scopedInstallers, 'x64')?.InstallerUrl).toContain('all-users');
  });

  it('prefers an admin MSI over a bootstrapper for machine-scope QA', () => {
    const ringCentralInstallers = [
      {
        Architecture: 'x64',
        Scope: 'machine',
        InstallerType: 'nullsoft',
        InstallerUrl: 'https://example.test/ringcentral-user.exe',
      },
      {
        Architecture: 'x64',
        Scope: 'machine',
        InstallerType: 'wix',
        InstallerUrl: 'https://example.test/ringcentral-admin.msi',
        ProductCode: '{1DE15838-06D0-4C9D-B513-F86B806149D5}',
      },
    ];

    expect(selectQaVmInstaller(ringCentralInstallers)?.installer.InstallerType).toBe('wix');
    expect(selectWingetInstaller(ringCentralInstallers, 'x64')?.InstallerType).toBe('wix');
    expect(selectWingetInstaller(ringCentralInstallers, 'x64', 'machine')?.InstallerType)
      .toBe('wix');
  });

  it('requires Webroot MSI across QA and deployment selection', () => {
    const webrootInstallers = [
      {
        Architecture: 'x86',
        InstallerType: 'msi',
        InstallerUrl: 'https://example.test/wsainstall.msi',
      },
      {
        Architecture: 'x86',
        InstallerType: 'exe',
        Scope: 'machine',
        InstallerUrl: 'https://example.test/wsainstall.exe',
      },
    ];

    expect(
      selectQaVmInstaller(webrootInstallers, 'Webroot.SecureAnywhere')?.installer.InstallerType
    ).toBe('msi');
    expect(
      selectWingetInstaller(
        webrootInstallers,
        'x86',
        'machine',
        'Webroot.SecureAnywhere',
      )?.InstallerType
    ).toBe('msi');
    expect(
      selectQaVmInstaller([webrootInstallers[1]], 'Webroot.SecureAnywhere')
    ).toBeNull();
  });

  it('falls back to user scope when no machine or unspecified-scope installer exists', () => {
    const userInstaller = {
      Architecture: 'x64',
      Scope: 'user',
      InstallerUrl: 'https://example.test/current-user.exe',
    };

    expect(selectQaVmInstaller([userInstaller])?.installer).toBe(userInstaller);
  });

  it('honors an explicit deployment scope and never substitutes the opposite scope', () => {
    const scopedInstallers = [
      {
        Architecture: 'x64',
        Scope: 'user',
        InstallerUrl: 'https://example.test/current-user.exe',
      },
      {
        Architecture: 'x64',
        Scope: 'machine',
        InstallerUrl: 'https://example.test/all-users.exe',
      },
    ];

    expect(selectWingetInstaller(scopedInstallers, 'x64', 'user')?.InstallerUrl)
      .toContain('current-user');
    expect(selectWingetInstaller([scopedInstallers[0]], 'x64', 'machine')).toBeNull();
  });

  it('accepts and uppercases only complete SHA-256 values', () => {
    expect(normalizeInstallerSha256('a'.repeat(64))).toBe('A'.repeat(64));
    expect(normalizeInstallerSha256('abc')).toBe('');
  });

  it('maps WinGet technology-specific types to supported package types', () => {
    expect(normalizeQaInstallerType('inno', 'exe')).toBe('exe');
    expect(normalizeQaInstallerType('nullsoft', 'exe')).toBe('exe');
    expect(normalizeQaInstallerType('wix', 'exe')).toBe('msi');
    expect(normalizeQaInstallerType('portable', 'exe')).toBe('portable');
    expect(normalizeQaInstallerType(null, 'portable')).toBe('portable');
  });

  it('gives extensionless executable URLs a runnable filename', () => {
    expect(
      qaInstallerFileName(
        'https://dl.pstmn.io/download/version/12.23.1/windows_64',
        'exe'
      )
    ).toBe('windows_64.exe');
  });
});
