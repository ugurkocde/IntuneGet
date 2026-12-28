import { isMsixInstallerPath } from '../custom-msix';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildCustomAppCartItem } from '../custom-app';
import { customAppVersionInput, parseCustomAppDefinition } from '../custom-app-definitions';
import { generateDetectionRules, generateMsixDetectionScript } from '../detection-rules';

const definition = {
  displayName: 'App', publisher: 'Vendor', installerType: 'msix', architecture: 'x64',
  installScope: 'machine', packageName: 'Vendor.App_8wekyb3d8bbwe',
} as const;
const input = { ...definition, version: '1.2', installerUrl: 'https://example.test/app.msix' };

describe('custom MSIX', () => {
  it('checks the raw path when a bare percent prevents decoding', () => {
    const base = 'https://example.test/100%/app.';
    expect(isMsixInstallerPath(base + 'msix')).toBe(true);
    for (const ext of ['EXE', 'msi', 'zip', 'appinstaller']) {
      expect(isMsixInstallerPath(base + ext + '?file=app.msix')).toBe(false);
    }
  });

  it.each(['machine', 'user'] as const)('builds exact removal and version detection for %s', installScope => {
    const item = buildCustomAppCartItem({ ...input, installScope, silentSwitches: '/ignore', uninstallCommand: 'ignore' });
    expect(item.uninstallCommand).toBe('MSIX_UNINSTALL:Vendor.App');
    expect(item.installCommand).not.toContain('ignore');
    expect(item.psadtConfig.detectionRules).toEqual(item.detectionRules);
    const [rule] = item.detectionRules;
    if (rule.type !== 'script') throw Error('Expected script');
    expect(rule.scriptContent).toContain('[version]::TryParse');
    expect(rule.scriptContent).toContain('1.2.0.0');
    if (installScope === 'machine') {
      expect(rule.scriptContent).toContain('Get-AppxProvisionedPackage -Online | Where-Object { $_.DisplayName -eq "Vendor.App" }');
      expect(rule.scriptContent).not.toContain('Get-AppxPackage');
    } else {
      expect(rule.scriptContent).toContain('Get-AppxPackage -Name "Vendor.App" -AllUsers');
      expect(rule.scriptContent).toContain('IsSystem');
      expect(rule.scriptContent).not.toContain('Provisioned');
    }
    const [catalog] = generateDetectionRules({ type: 'msix', scope: installScope, packageFamilyName: input.packageName,
      architecture: 'x64', url: input.installerUrl, sha256: '', silentArgs: '' }, 'App', 'Vendor.App', '1.2');
    if (catalog.type !== 'script') throw Error('Expected catalog script');
    // Byte fingerprints from before custom MSIX support.
    expect(createHash('sha256').update(catalog.scriptContent).digest('hex')).toBe(installScope === 'user'
      ? 'a2230fc8473ba839b76bb6eaf5932e414d93deef725e991a7583b0218afb4fc2'
      : '3ab1ce5da32e82bd0c2f7dfeda1a2aba4d4dbca48d767a367426eb21ba538338');
  });

  it.each(['', 'ab', 'a'.repeat(51), 'App_*', 'App_8wekyb3d8bbwi', 'Bad name', 'App;'])('rejects name %j', packageName => {
    expect(() => buildCustomAppCartItem({ ...input, packageName })).toThrow(/package name/i);
  });
  it.each(['1', '1.-2', '1.65536', '1.2.3.4.5', '1.2x'])('rejects version %s', version => {
    expect(() => buildCustomAppCartItem({ ...input, version })).toThrow(/version/i);
    expect(() => generateMsixDetectionScript('App', 'machine', version)).toThrow(/version/i);
  });
  it.each(['EXE', 'msi', 'zip', 'appinstaller'])('rejects .%s paths', ext => {
    expect(() => buildCustomAppCartItem({ ...input, installerUrl: input.installerUrl + '.' + ext + '?x=.msix' })).toThrow(/URL/);
  });
  it.each(['.msix', '.msixbundle', '.appx', '.appxbundle', ''])('accepts download%s', ext => {
    expect(buildCustomAppCartItem({ ...input, packageName: 'App', version: '65535.0.1.2',
      installerUrl: 'https://example.test/download' + ext }).uninstallCommand).toBe('MSIX_UNINSTALL:App');
  });
  it('round trips identity without commands and keeps legacy definitions valid', () => {
    const saved = parseCustomAppDefinition({ ...definition, silentSwitches: '/ignore', uninstallCommand: 'ignore' });
    expect(saved).toEqual(definition);
    expect(customAppVersionInput(saved)).toEqual({ ...definition, version: '', installerUrl: '', sha256: '' });
    expect(() => parseCustomAppDefinition({ ...definition, installerType: 'msi' })).toThrow();
    expect(() => parseCustomAppDefinition({ ...definition, packageName: undefined })).toThrow();
    const legacy = { ...definition, installerType: 'msi', packageName: undefined };
    expect(parseCustomAppDefinition(legacy)).toEqual(legacy);
  });
});
