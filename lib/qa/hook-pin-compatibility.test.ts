import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import {
  buildQaPackageIdentity, canonicalQaJson, qaSha256, QA_PACKAGER_RELEASE_HISTORY,
  QA_PSADT_TOOLCHAIN, validateCompatiblePassedDeploymentQaProfile,
} from './package-profile';
import { terminalToolchainRetryTargets } from './toolchain-backfill';

const oldPin = '1cc5fb513cf3c23120f2b0741d66f11ee435d409';
const hookPin = '37cbdcdbbaedf092b39e18777c44c8d613725e14';
const precedingPin = 'f48b417972d5b37d6d9f7271e5ddaec17f22ad8b';
const secondFollowupPin = '49277e83f5cf0b1576213835a9b8ff22f8d26588';
const thirdFollowupPin = 'a37af42a3fd84a46e9d2bf755d9e4a950fd207ed';
const fourthFollowupPin = 'deb0be6f065a9df2609ff29d50c2d45cbc3923ff';
const fifthFollowupPin = '998c50573650ded11d36c93ed76c80d122816e55';
const sixthFollowupPin = '2cbdcd839ab99ae5c6cf91d5c57e9455bdb912ca';
const seventhFollowupPin = 'a92931fe1316f00b3e5a4bacfb09e64310fd2b3f';
const eighthFollowupPin = '804a9d58c3b7baad6282c01a524a837d979a6250';
const ninthFollowupPin = 'c527fd9f8831bf6d6e5e101912b39f4358342e3e';
const tenthFollowupPin = '4b775c4f6e508f9c3323b1a7efd4777b126c95d4';
const eleventhFollowupPin = '921077e6621e18106790698220833c360299c631';
const previousPin = '43e161a5eb94d6b47a49baf8d7c4b458541fb8d7';
const currentPin = '86349804c98d0410cd7e49d4a83b2cbb7599d64d';
function check(config = {}, sourceType = 'exe', nestedType = '', priorPin = oldPin, nestedInstallerFiles: string[] = []) {
  const current = buildQaPackageIdentity({
    profileKind: 'deployment-config', wingetId: 'Synthetic.Hook', displayName: 'Fixture',
    publisher: 'Fixture', version: '1.0', architecture: 'x64', installerSha256: 'a'.repeat(64),
    sourceInstallerType: sourceType, silentArgs: '/S', uninstallCommand: 'REGISTRY_UNINSTALL:Fixture',
    installScope: 'machine', nestedInstallerType: nestedType, nestedInstallerFiles,
    psadtConfig: { ...DEFAULT_PSADT_CONFIG, ...config }, detectionRules: [],
  });
  const priorProfile = JSON.parse(current.canonicalJson);
  priorProfile.toolchain.packagerCommit = priorPin;
  const canonical = canonicalQaJson(priorProfile), hash = qaSha256(canonical);
  return validateCompatiblePassedDeploymentQaProfile({
    prior: { testConfig: { profileKind: 'deployment-config', packageProfileCanonicalJson: canonical,
      packageProfileSha256: hash }, candidatePackageProfileSha256: hash,
      candidateWingetId: 'Synthetic.Hook', candidateVersion: '1.0', candidateArchitecture: 'x64',
      candidateInstallerSha256: 'a'.repeat(64) },
    currentCanonicalJson: current.canonicalJson, currentPackageProfileSha256: current.packageProfileSha256,
  });
}
describe('coupled hook activation compatibility', () => {
  it('keeps the hook activation history and the current release ordered once', () => {
    expect(QA_PSADT_TOOLCHAIN.packagerCommit).toBe(currentPin);
    expect(QA_PACKAGER_RELEASE_HISTORY.slice(-15)).toEqual([oldPin, hookPin, precedingPin, secondFollowupPin, thirdFollowupPin, fourthFollowupPin, fifthFollowupPin, sixthFollowupPin, seventhFollowupPin, eighthFollowupPin, ninthFollowupPin, tenthFollowupPin, eleventhFollowupPin, previousPin, currentPin]);
    expect(new Set(QA_PACKAGER_RELEASE_HISTORY).size).toBe(QA_PACKAGER_RELEASE_HISTORY.length);
  });
  it.each([fifthFollowupPin, oldPin])('requires fresh coverage only for the enabled version check on %s', pin => {
    expect(check({ skipInstallIfCurrentVersionPresent: true }, 'exe', '', pin)).toEqual({
      valid: false, reason: 'compatible-skip-current-version-changed',
    });
    expect(check({}, 'exe', '', pin)).toMatchObject({ valid: true });
    expect(check({ skipInstallIfCurrentVersionPresent: false }, 'exe', '', pin)).toMatchObject({ valid: true });
  });
  it.each([sixthFollowupPin, seventhFollowupPin, eighthFollowupPin, ninthFollowupPin, tenthFollowupPin, eleventhFollowupPin, previousPin, currentPin])('retains version check coverage from %s', pin => {
    expect(check({ skipInstallIfCurrentVersionPresent: true }, 'exe', '', pin)).toMatchObject({ valid: true });
  });
  it.each(['exe', 'msi', 'portable'])('retains passing %s profiles across the Chromium failure retry', type => {
    expect(check({}, type, '', sixthFollowupPin)).toMatchObject({ valid: true });
  });
  it.each(['exe', 'msi', 'portable', 'burn'])('retains unrelated %s passes across the Okta fix', type => {
    expect(check({}, type, '', seventhFollowupPin)).toMatchObject({ valid: true });
  });
  it.each([sixthFollowupPin, seventhFollowupPin])('requires fresh machine MSIX coverage from %s', pin => {
    expect(check({}, 'msix', '', pin)).toEqual({ valid: false, reason: 'compatible-msix-provisioning-changed' });
  });
  it.each(['postInstallPowerShell', 'postUninstallPowerShell'])('rejects old passes with identical nonempty %s', field => {
    expect(check({ [field]: "Write-Output 'fixture'" })).toEqual({ valid: false, reason: 'compatible-powershell-hook-changed' });
  });
  it('retains unrelated zero-hook and whitespace-hook profiles', () => {
    expect(check()).toMatchObject({ valid: true });
    expect(check({ postInstallPowerShell: ' \r\n\t', postUninstallPowerShell: '' })).toMatchObject({ valid: true });
  });
  it('requires the new exit code handling even after hook activation', () => {
    expect(check({ postInstallPowerShell: "Write-Output 'fixture'" }, 'exe', '', hookPin)).toEqual({ valid: false, reason: 'compatible-hook-exit-code-changed' });
  });
  it.each([['msi', ''], ['wix', ''], ['zip', 'msi'], ['zip', 'wix'],
    ['exe', ''], ['inno', ''], ['nullsoft', ''], ['burn', ''], ['zip', 'exe'], ['zip', '']
  ])('rejects changed %s/%s overrides when an unseen filename may select MSI', (type, nested) => {
    expect(check({ reviewedInstallArgumentsOverride: '/S' }, type, nested)).toEqual({ valid: false, reason: 'compatible-msi-reviewed-override-changed' });
  });
  it('retains MSI-form overrides regardless of declared type', () => {
    expect(check({ reviewedInstallArgumentsOverride: '/qn PROP=1' }, 'msi')).toMatchObject({ valid: true });
    expect(check({ reviewedInstallArgumentsOverride: '/QUIET PROP="two words"' }, 'zip', 'wix')).toMatchObject({ valid: true });
    expect(check({ reviewedInstallArgumentsOverride: '/qn PROP=1' }, 'exe')).toMatchObject({ valid: true });
    expect(check({ reviewedInstallArgumentsOverride: '/qn /L*v x.log' }, 'exe')).toEqual({ valid: false, reason: 'compatible-msi-reviewed-override-changed' });
  });
  it.each([previousPin, eleventhFollowupPin, tenthFollowupPin, ninthFollowupPin, eighthFollowupPin, seventhFollowupPin])('retains ordinary ZIP passes from %s', pin => {
    expect(check({}, 'zip', '', pin)).toMatchObject({ valid: true });
    for (const nested of ['msi', 'exe', 'portable']) {
      expect(check({}, 'zip', nested, pin, [nested === 'msi' ? 'setup.msi' : 'setup.exe']))
        .toMatchObject({ valid: true });
    }
  });
  it('preserves the retry list across the Chromium fix', () => {
    expect(terminalToolchainRetryTargets(seventhFollowupPin)).toEqual(terminalToolchainRetryTargets(sixthFollowupPin));
  });
  it('keeps the MSI compatibility pattern equal to the pinned generator guard', () => {
    const generator = readFileSync('.github/scripts/Create-PSADTPackage.ps1', 'utf8');
    const profile = readFileSync('lib/qa/package-profile.ts', 'utf8');
    const pattern = generator.match(/^\$msiReviewedOverridePattern = '([^']+)'/m)?.[1];
    expect(pattern).toBeTruthy();
    expect(profile).toContain('new RegExp(String.raw`' + pattern + "`, 'i')");
  });
});
