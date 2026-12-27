import { describe, expect, it } from 'vitest';
import { resolveUpdateInstallerScopes } from './installer-scope';

const machineArgs = '/qn /norestart ALLUSERS=1';
const entry = { Architecture: 'x64', InstallerType: 'zip' };
const row = {
  installer_url: 'https://example.test/setup.zip', installer_sha256: 'A'.repeat(64),
  installer_type: 'zip', silent_args: machineArgs,
};

describe('per-user update installer defaults', () => {
  it.each(['msi', 'wix'])('removes the synced ZIP row default for nested %s', (NestedInstallerType) => {
    const installers = [{ ...entry, NestedInstallerType }];
    expect(resolveUpdateInstallerScopes('Example.App', {
      ...row, installers, silent_args: '/qn ALLUSERS=1',
    }, 'x64', 'user')).toMatchObject({ runScope: 'user', rowSilentArgs: '/qn' });
  });

  it.each(['/qn', '/qn /norestart'])('removes both copies of a promoted ZIP default with %s', (args) => {
    const silent = args + ' ALLUSERS=1';
    const installers = [{ ...entry, InstallerSwitches: { Silent: silent } }];
    expect(resolveUpdateInstallerScopes('Example.App', {
      ...row, installers, silent_args: silent,
    }, 'x64', 'user')).toMatchObject({
      runScope: 'user', rowSilentArgs: args, selected: { InstallerSwitches: { Silent: args } },
    });
  });

  it.each([
    ['exe', machineArgs, machineArgs],
    [undefined, machineArgs, '/quiet'],
    [undefined, '/quiet ALLUSERS=1', '/quiet ALLUSERS=1'],
    ['msi', '/qn ALLUSERS=1 FEATURE=X', '/qn ALLUSERS=1 FEATURE=X'],
  ])('preserves ZIP arguments for %s with row %s and switch %s', (NestedInstallerType, silent_args, Silent) => {
    const selected = { ...entry, NestedInstallerType, InstallerSwitches: { Silent } };
    expect(resolveUpdateInstallerScopes('Example.App', {
      ...row, silent_args, installers: [selected],
    }, 'x64', 'user')).toMatchObject({ selected, rowSilentArgs: silent_args });
  });

  it.each([undefined, 'machine'])('uses reviewed user scope for an MSI with saved scope %s', (scope) => {
    const installers = [{ ...entry, InstallerType: 'msi', InstallerSwitches: { Silent: machineArgs } }];
    const msi = { ...row, installer_type: 'msi', installers };
    expect(resolveUpdateInstallerScopes('AvaCC.AvaDesktop', msi, 'x64', scope)).toMatchObject({
      runScope: 'user', rowSilentArgs: '/qn /norestart',
      selected: { InstallerSwitches: { Silent: '/qn /norestart' } },
    });
    expect(resolveUpdateInstallerScopes('Example.App', msi, 'x64', scope)).toMatchObject({
      runScope: undefined, rowSilentArgs: machineArgs, selected: installers[0],
    });
  });
});
