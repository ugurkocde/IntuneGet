import { describe, expect, it } from 'vitest';
import { buildQaPackageIdentityFromWorkflowInput } from '@/lib/qa/package-profile';
import { resolveUpdateInstallerScopes } from './installer-scope';
import { buildStoredJobWorkflowInputs, resolveStoredJobInstallCommand, storedJobItem } from './stored-job-workflow-inputs';

const machineApp = 'TeamSpeakSystems.TeamSpeakClient.Beta.6';
const userArgs = '/qn /norestart ALLUSERS=""';
const command = 'msiexec /i "setup.msi" ' + userArgs;
const options = { callbackUrl: 'https://example.test/callback', qaOverride: false, sanitizeAssignments: true };

function resume(installerType: 'msi' | 'wix', wingetId = machineApp, override?: string) {
  const job = {
    winget_id: wingetId, display_name: 'Example', version: '1', installer_type: installerType,
    installer_sha256: 'A'.repeat(64), installer_url: 'https://example.test/setup.msi',
    install_scope: 'user', install_command: command, is_auto_update: true,
    package_config: { sourceType: 'winget', psadtConfig: override ? { installCommand: override } : {} },
  } as unknown as Parameters<typeof storedJobItem>[0];
  const item = storedJobItem(job);
  const inputs = buildStoredJobWorkflowInputs(job, item, options);
  return { inputs, resolved: resolveStoredJobInstallCommand(job, item), identity: buildQaPackageIdentityFromWorkflowInput(inputs) };
}

describe('stored installer scope on resume', () => {
  it.each(['msi', 'wix'] as const)('uses the machine property for %s in dispatch and QA', (type) => {
    const { inputs, identity, resolved } = resume(type);
    const silentSwitches = '/qn /norestart ALLUSERS=1';
    expect(resolved.command).toBe('msiexec /i "setup.msi" ' + silentSwitches);
    expect(inputs).toMatchObject({ silentSwitches, installScope: 'machine' });
    expect(identity.profile.installer).toMatchObject({ silentArgs: silentSwitches, installScope: 'machine' });
  });

  it('preserves an explicit customer command even when it matches the generated command', () => {
    const override = '  ' + command + '  ';
    const { inputs, resolved, identity } = resume('msi', machineApp, override);
    expect(resolved.command).toBe(override);
    expect(resolved.explicitOverride).toBe(true);
    expect(inputs.silentSwitches).toBe(userArgs);
    expect(identity.profile.installer).toMatchObject({ silentArgs: userArgs, installScope: 'machine' });
  });

  it('keeps the original switches and profile hash without a scope change', () => {
    const { inputs, identity } = resume('msi', 'Example.App');
    const original = { ...inputs, silentSwitches: userArgs, installScope: 'user' };
    expect(inputs).toEqual(original);
    expect(identity.packageProfileSha256).toBe(buildQaPackageIdentityFromWorkflowInput(original).packageProfileSha256);
  });

  it('keeps user selection but runs it at machine scope', () => {
    const row = {
      installer_scope: 'user', installer_type: 'wix', installer_url: 'https://example.test/setup.msi',
      installer_sha256: 'A'.repeat(64), installers: [],
    };
    expect(resolveUpdateInstallerScopes(machineApp, row, 'x64', 'user')).toMatchObject({
      runScope: 'machine', selectionScope: 'user', scopeMismatch: false,
    });
  });
});
