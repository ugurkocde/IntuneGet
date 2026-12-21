import { describe, expect, it } from 'vitest';
import { evaluatePackagingContract } from './packaging-contract';
import { extractSilentSwitches } from './msp/silent-switches';

describe('evaluatePackagingContract', () => {
  it('distinguishes the two GoToMeeting modes even with identical MSI bytes', () => {
    const msi = {
      wingetId: 'GoTo.GoToMeeting', installerType: 'msi',
      installerSha256: '4188e7735eabcc313c7f56111bd13e8b524ba0ab872d6042de69e08657cec3b9',
      silentArgs: '/qn G2MINSTALLFORALLUSERS=1',
    };
    expect(evaluatePackagingContract({ ...msi, installScope: 'machine' }).valid).toBe(true);
    expect(evaluatePackagingContract({ ...msi, installScope: 'user' })).toMatchObject({
      valid: false, code: 'unsupported-install-scope',
    });
    expect(evaluatePackagingContract({ ...msi, silentArgs: '/qn G2MINSTALLFORALLUSERS=0' }).valid).toBe(false);
    expect(evaluatePackagingContract({ ...msi, installScope: 'user', installerSha256: 'A'.repeat(64) }).valid).toBe(true);
  });

  it('rejects a plain EXE when no unattended command is declared', () => {
    const result = evaluatePackagingContract({
      wingetId: 'Contoso.OpaqueSetup',
      installerType: 'exe',
      silentArgs: '',
    });

    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.code).toBe('silent-install-contract-missing');
  });

  it('accepts a plain EXE with explicit vendor silent arguments', () => {
    expect(evaluatePackagingContract({
      wingetId: 'Contoso.DocumentedSetup',
      installerType: 'exe',
      silentArgs: '--quiet --norestart',
    }).valid).toBe(true);
  });

  it('accepts Amazon Music through its reviewed argument-free adapter', () => {
    expect(evaluatePackagingContract({
      wingetId: 'Amazon.Music',
      installerType: 'exe',
      silentArgs: '',
    })).toEqual({
      valid: true,
      family: 'standard-exe',
      dependencyMode: 'self-contained',
    });
  });

  it('accepts an EXE whose reviewed adapter supplies the install contract', () => {
    expect(evaluatePackagingContract({
      wingetId: 'Bitvise.SSH.Client',
      installerType: 'exe',
      silentArgs: '',
    }).valid).toBe(true);
  });

  it('rejects a nested plain EXE without silent arguments', () => {
    const result = evaluatePackagingContract({
      wingetId: 'Contoso.OpaqueArchive',
      installerType: 'zip',
      nestedInstallerType: 'exe',
      nestedInstallerFiles: ['setup.exe'],
      silentArgs: '',
    });

    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.code).toBe('silent-install-contract-missing');
  });

  it('recognizes complete Office Deployment Tool configuration arguments', () => {
    expect(evaluatePackagingContract({
      wingetId: 'Microsoft.Office',
      installerType: 'exe',
      silentArgs: '/configure https://aka.ms/fhlwingetconfig',
    })).toEqual({
      valid: true,
      family: 'vendor-bootstrapper',
      dependencyMode: 'remote-configuration',
    });
  });

  it('rejects Office when the configuration operand was discarded', () => {
    const result = evaluatePackagingContract({
      wingetId: 'Microsoft.Office',
      installerType: 'exe',
      silentArgs: '/configure',
    });
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.code).toBe('required-argument-missing');
  });

  it('accepts an archive without a nested installer contract as portable', () => {
    expect(evaluatePackagingContract({
      wingetId: 'Contoso.Archive',
      installerType: 'zip',
      silentArgs: '/S',
    }).valid).toBe(true);
  });

  it.each([
    { nestedInstallerType: 'nullsoft' },
    { nestedInstallerFiles: ['setup.exe'] },
  ])('rejects a half-declared archive contract: %o', (nestedContract) => {
    const result = evaluatePackagingContract({
      wingetId: 'Contoso.Archive',
      installerType: 'zip',
      silentArgs: '/S',
      ...nestedContract,
    });
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.code).toBe('archive-contract-incomplete');
  });

  it('accepts a typed archive with a nested installer path', () => {
    expect(evaluatePackagingContract({
      wingetId: 'Contoso.Archive',
      installerType: 'zip',
      silentArgs: '/S',
      nestedInstallerType: 'nullsoft',
      nestedInstallerFiles: ['setup.exe'],
    }).valid).toBe(true);
  });

  it('rejects installer types without an adapter', () => {
    const result = evaluatePackagingContract({
      wingetId: 'Contoso.Unknown',
      installerType: 'script',
      silentArgs: '--silent',
    });
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.code).toBe('unsupported-installer-type');
  });

  it('accepts an explicit EXE property-tail override but not the same command as a default', () => {
    const command = '"googleearth-win-pro-7.3.7.1327-x64.exe" OMAHA=1';
    // Same unreviewed id for both cases, so only the explicit override decides.
    const accepted = evaluatePackagingContract({
      wingetId: 'Contoso.UnreviewedPlainExe',
      installerType: 'exe',
      silentArgs: extractSilentSwitches(command, 'exe', undefined, { explicitOverride: true }),
    });
    const rejected = evaluatePackagingContract({
      wingetId: 'Contoso.UnreviewedPlainExe',
      installerType: 'exe',
      silentArgs: extractSilentSwitches(command, 'exe'),
    });

    expect(accepted.valid).toBe(true);
    expect(rejected.valid).toBe(false);
    if (!rejected.valid) expect(rejected.code).toBe('silent-install-contract-missing');
  });

  it('accepts the Google Earth Pro catalog default through its reviewed application adapter', () => {
    // The winget manifest declares InstallerSwitches.Silent as OMAHA=1, which the
    // generic switch parser drops for plain EXE installers, leaving no arguments.
    const result = evaluatePackagingContract({
      wingetId: 'Google.EarthPro',
      installerType: 'exe',
      silentArgs: '',
    });
    expect(result.valid).toBe(true);
  });

  it('gives the reviewed adapter exception to catalog sources but never to a custom source', () => {
    const input = { wingetId: 'Google.EarthPro', installerType: 'exe', silentArgs: '' };

    for (const sourceType of [undefined, 'winget', 'curated']) {
      expect(evaluatePackagingContract({ ...input, sourceType }).valid).toBe(true);
    }
    const custom = evaluatePackagingContract({ ...input, sourceType: 'custom' });
    expect(custom.valid).toBe(false);
    if (!custom.valid) expect(custom.code).toBe('silent-install-contract-missing');
  });

  it('still accepts a custom source that supplies its own silent switches', () => {
    expect(evaluatePackagingContract({
      wingetId: 'Google.EarthPro',
      installerType: 'exe',
      silentArgs: '/S',
      sourceType: 'custom',
    }).valid).toBe(true);
  });
});
