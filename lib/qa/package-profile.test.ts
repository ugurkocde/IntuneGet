import { describe, expect, it } from 'vitest';
import { generateRegistryMarkerDetectionRules } from '@/lib/detection-rules';
import { uninstallDetectionRule } from '@/lib/requirement-rules';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import { applyApplicationPackagingAdapter } from '@/lib/packaging-adapters';
import curatedDefinitions from '@/lib/curated-catalog/definitions.json';
import {
  buildQaPackageIdentity,
  buildQaPackageIdentityFromWorkflowInput,
  canonicalQaJson,
  compatiblePriorExecutionProfileReason,
  normalizeQaWorkflowPackageInput,
  QA_COMPATIBLE_PASSED_PACKAGER_COMMITS,
  QA_PACKAGE_PROFILE_SCHEMA_VERSION,
  QA_PSADT_TOOLCHAIN,
  qaSha256,
  splitQaPsadtConfig,
  validateCompatiblePassedCatalogQaProfile,
  validateCompatiblePassedDeploymentQaProfile,
  validateCurrentQaPackageProfile,
} from './package-profile';

const input = {
  profileKind: 'catalog-default' as const,
  wingetId: 'Example.App',
  displayName: 'Example',
  publisher: 'Example Corp',
  version: '2.0.0',
  architecture: 'x64',
  installerSha256: 'a'.repeat(64),
  sourceInstallerType: 'inno',
  silentArgs: '/VERYSILENT',
  uninstallCommand: 'REGISTRY_UNINSTALL:Example',
  installScope: 'machine',
  nestedInstallerType: '',
  nestedInstallerFiles: [],
  psadtConfig: DEFAULT_PSADT_CONFIG,
  detectionRules: [],
};

describe('PSADT QA package identity', () => {
  const buildTitleProfile = (psadtConfig: Record<string, unknown>) => normalizeQaWorkflowPackageInput({
    ...input, installerType: 'inno', silentSwitches: '/VERYSILENT',
    psadtConfig: JSON.stringify(psadtConfig), detectionRules: '[]',
  });

  it('preserves the generated uninstall script in the QA profile and workflow input', () => {
    const rules = [uninstallDetectionRule(input.displayName, 'inno', undefined, input.version, 'machine')];
    const normalized = normalizeQaWorkflowPackageInput({
      ...input, installerType: 'inno', silentSwitches: '/VERYSILENT',
      psadtConfig: JSON.stringify({ uninstallRegistryDetection: true }), detectionRules: JSON.stringify(rules),
    });
    expect(normalized.detectionRulesJson).toBe(JSON.stringify(rules));
    expect(normalized.psadtConfig).toMatchObject({ uninstallRegistryDetection: true, detectionRules: rules });
    expect(normalized.identity.packageProfileSha256).not.toBe(buildTitleProfile({}).identity.packageProfileSha256);
  });

  it('preserves the pre-split workflow hashes when no title is configured', () => {
    // Captured from the unchanged no-pattern workflow before splitting title settings.
    const execution = 'EF0AE1E12C4E1493E0BFF4A2D1EAE6A333C6FAE6EB63A0B2ACBED80591B7F5B6';
    const { identity } = buildTitleProfile({});
    expect(buildTitleProfile({ uninstallRegistryDetection: false }).identity.packageProfileSha256)
      .toBe(identity.packageProfileSha256);
    const historical = JSON.parse(identity.canonicalJson);
    historical.toolchain.packagerCommit = '998c50573650ded11d36c93ed76c80d122816e55';
    expect(qaSha256(canonicalQaJson(historical))).toBe(execution);
    const current = qaSha256(identity.canonicalJson);
    expect(identity).toMatchObject({
      psadtConfigSha256: '8847BF837DDC5DD2CB8D39832D7CFFAB843605DA46484748DC1B599462F645F2',
      packageProfileSha256: current,
      executionProfileSha256: current,
      presentationProfileSha256: 'A0F497E468398AEE94C8806EFF2F8F6968B56D43290EB8BD787847AAF56F98DB',
      detectionRulesSha256: '61B95E0523A9CDC623662702688E9372C436152281864484E479A78D95EE77D4',
    });
  });

  it('tracks effective title settings only in presentation', () => {
    const pattern = { installTitlePattern: '{AppVendor} {AppName}' };
    const baseline = buildTitleProfile({}).identity;
    const presentations = new Set([baseline.presentationProfileSha256]);
    for (const settings of [pattern, { ...pattern, omitVendorWhenNamePrefixed: true }, { installTitlePattern: '{AppName}' }]) {
      const { identity } = buildTitleProfile(settings);
      expect(identity).toMatchObject({
        psadtConfigSha256: baseline.psadtConfigSha256,
        packageProfileSha256: baseline.packageProfileSha256,
        executionProfileSha256: baseline.executionProfileSha256,
      });
      presentations.add(identity.presentationProfileSha256);
    }
    expect(presentations.size).toBe(4);
  });

  it('reuses a title-free deployment pass while dispatching the customer title', () => {
    const prior = buildTitleProfile({}).identity;
    const settings = { installTitlePattern: '{AppVendor} {AppName}', omitVendorWhenNamePrefixed: true };
    const job = buildTitleProfile(settings);
    expect(JSON.parse(job.psadtConfigJson)).toMatchObject(settings);
    expect(validateCompatiblePassedDeploymentQaProfile({
      prior: {
        testConfig: {
          profileKind: 'deployment-config',
          packageProfileCanonicalJson: prior.canonicalJson,
          packageProfileSha256: prior.packageProfileSha256,
        },
        candidatePackageProfileSha256: prior.packageProfileSha256,
        candidateWingetId: input.wingetId,
        candidateVersion: input.version,
        candidateArchitecture: input.architecture,
        candidateInstallerSha256: input.installerSha256,
      },
      currentCanonicalJson: job.identity.canonicalJson,
      currentPackageProfileSha256: job.identity.packageProfileSha256,
    })).toMatchObject({ valid: true });
  });

  it.each([
    { installTitlePattern: '', omitVendorWhenNamePrefixed: false },
    { installTitlePattern: ' ', omitVendorWhenNamePrefixed: true },
    { installTitlePattern: ' \t\uFEFF ' },
    { installTitlePattern: '\u0001\u0085' },
    { installTitlePattern: 42 },
    { installTitlePattern: ['{AppName}'] },
    { installTitlePattern: 'a'.repeat(300) },
    { omitVendorWhenNamePrefixed: true },
  ])('ignores ineffective title settings %j', (settings) => {
    expect(buildTitleProfile(settings)).toEqual(buildTitleProfile({}));
    const raw = { ...input.psadtConfig, ...settings } as typeof input.psadtConfig;
    expect(splitQaPsadtConfig(raw)).toStrictEqual(splitQaPsadtConfig(input.psadtConfig));
  });

  it('includes restartRequired in execution and dispatch only when true', () => {
    expect(DEFAULT_PSADT_CONFIG).not.toHaveProperty('restartRequired');
    expect(buildTitleProfile({ restartRequired: false })).toEqual(buildTitleProfile({}));
    const enabled = buildTitleProfile({ restartRequired: true });
    expect(enabled.psadtConfig.restartRequired).toBe(true);
    expect(enabled.identity.packageProfileSha256).not.toBe(buildTitleProfile({}).identity.packageProfileSha256);
    for (const wingetId of ['Microsoft.Office', 'Domino.MaxTo', '7zip.7zip']) {
      const app = { ...input, wingetId, psadtConfig: applyApplicationPackagingAdapter(wingetId, input.psadtConfig) };
      expect(buildQaPackageIdentity({
        ...app, psadtConfig: { ...app.psadtConfig, restartRequired: false },
      })).toEqual(buildQaPackageIdentity(app));
    }
  });

  it('keeps current-version skipping out of profiles and dispatch unless explicitly enabled', () => {
    const build = (flag?: boolean) => {
      const psadtConfig = flag === undefined ? {} : { skipInstallIfCurrentVersionPresent: flag };
      return normalizeQaWorkflowPackageInput({
        ...input, installerType: 'inno', silentSwitches: '/VERYSILENT',
        psadtConfig: JSON.stringify(psadtConfig), detectionRules: '[]',
      });
    };
    expect(build(false)).toEqual(build());
    expect(build(true).psadtConfig.skipInstallIfCurrentVersionPresent).toBe(true);
    expect(build(true).identity.executionProfileSha256).not.toBe(build().identity.executionProfileSha256);
    expect(build(true).identity.psadtConfigSha256).not.toBe(build().identity.psadtConfigSha256);
    expect(buildQaPackageIdentity({ ...input, psadtConfig: {
      ...input.psadtConfig, skipInstallIfCurrentVersionPresent: false,
    } })).toEqual(buildQaPackageIdentity(input));
  });

  it('rejects the failed GoToMeeting profile before hashing a deployment', () => {
    const msi = {
      wingetId: 'GoTo.GoToMeeting', displayName: 'GoToMeeting', publisher: 'GoTo',
      version: '10.19.0.19950', architecture: 'x86', installerType: 'msi',
      installerSha256: '4188E7735EABCC313C7F56111BD13E8B524BA0AB872D6042DE69E08657CEC3B9',
      uninstallCommand: 'msiexec /x {FEF33398-AA67-4B29-8594-4F695B8FDF76} /qn',
    };
    expect(() => normalizeQaWorkflowPackageInput({
      ...msi, installScope: 'user', silentSwitches: '/qn G2MINSTALLFORALLUSERS=0',
    })).toThrow(/Select machine scope/);
    const normalized = normalizeQaWorkflowPackageInput({
      ...msi, installScope: 'machine', silentSwitches: '/qn G2MINSTALLFORALLUSERS=1',
    });
    expect(normalized.identity.canonicalJson).toContain('G2MINSTALLFORALLUSERS=1');
  });

  it('preserves signed curated identity bytes only for exact reviewed definition metadata', () => {
    const app = curatedDefinitions[0];
    const curatedInput = { ...input, profileKind: 'deployment-config' as const,
      wingetId: app.packageId, displayName: app.name, publisher: app.publisher };
    const curated = buildQaPackageIdentity(curatedInput);
    expect(curated.profile.app.displayName).toBe(app.packageId);
    expect(curated.profile.app.publisher).toBe('IntuneGet QA');
    for (const mismatch of [{ displayName: app.name + ' changed' }, { publisher: app.publisher + ' changed' }]) {
      const changed = buildQaPackageIdentity({ ...curatedInput, ...mismatch });
      expect(changed.packageProfileSha256).not.toBe(curated.packageProfileSha256);
      expect(changed.profile.app.displayName).toBe(mismatch.displayName ?? app.name);
      expect(changed.profile.app.publisher).toBe(mismatch.publisher ?? app.publisher);
    }
  });
  it('gives LegendCTL a new capture profile without changing installer or toolchain', () => {
    const legend = { ...input, wingetId: 'EvilHumphrey.LegendCTL', displayName: 'LegendCTL',
      publisher: 'EvilHumphrey', version: '2.6.6', uninstallCommand: 'REGISTRY_UNINSTALL:LegendCTL' };
    const repaired = normalizeQaWorkflowPackageInput({
      wingetId: legend.wingetId, displayName: legend.displayName, publisher: legend.publisher,
      version: legend.version, architecture: legend.architecture,
      installerSha256: legend.installerSha256, installerType: legend.sourceInstallerType,
      silentSwitches: legend.silentArgs, installScope: legend.installScope,
      uninstallCommand: legend.uninstallCommand, detectionRules: '[]',
      psadtConfig: JSON.stringify(legend.psadtConfig),
    }).identity;
    const previous = buildQaPackageIdentity({ ...legend, profileKind: 'deployment-config',
      psadtConfig: repaired.profile.psadtConfig, detectionRules: repaired.profile.detectionRules });
    expect(repaired.profile.installer.uninstallCommand).toBe('REGISTRY_UNINSTALL:ZD Ultimate Legend Wrapper');
    expect(repaired.packageProfileSha256).not.toBe(previous.packageProfileSha256);
    expect(repaired.profile.installer.sha256).toBe(previous.profile.installer.sha256);
    expect(repaired.detectionRulesSha256).toBe(previous.detectionRulesSha256);
    expect(repaired.psadtConfigSha256).toBe(previous.psadtConfigSha256);
    expect(repaired.profile.toolchain).toEqual(previous.profile.toolchain);
    const unrelated = { ...legend, wingetId: 'Example.App' };
    expect(buildQaPackageIdentity(unrelated).profile.installer.uninstallCommand).toBe(legend.uninstallCommand);
  });

  it('changes the Breitbandmessung uninstall profile without changing detection, configuration or installer bytes', () => {
    const original = 'REGISTRY_UNINSTALL_PRODUCT:{14607473-30DB-509F-94F0-BB7C085C619E}:Breitbandmessung';
    const application = {
      ...input, wingetId: 'zafaco.Breitbandmessung', displayName: 'Breitbandmessung', publisher: 'zafaco',
      version: '3.13.0', sourceInstallerType: 'nullsoft', silentArgs: '/S',
      uninstallCommand: original,
    };
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: application.wingetId, displayName: application.displayName, publisher: application.publisher,
      version: application.version, architecture: application.architecture,
      installerSha256: application.installerSha256, installerType: application.sourceInstallerType,
      silentSwitches: application.silentArgs, installScope: application.installScope,
      uninstallCommand: original, detectionRules: JSON.stringify(application.detectionRules),
      psadtConfig: JSON.stringify(application.psadtConfig),
    }).identity;
    const previous = buildQaPackageIdentity({
      ...application, psadtConfig: normalized.profile.psadtConfig,
      detectionRules: normalized.profile.detectionRules,
    });
    expect(normalized.profile.installer.uninstallCommand).toBe(
      'REGISTRY_UNINSTALL_KEY:14607473-30db-509f-94f0-bb7c085c619e:Breitbandmessung'
    );
    expect(normalized.packageProfileSha256).not.toBe(previous.packageProfileSha256);
    expect(normalized.detectionRulesSha256).toBe(previous.detectionRulesSha256);
    expect(normalized.psadtConfigSha256).toBe(previous.psadtConfigSha256);
    expect(normalized.profile.installer.sha256).toBe(previous.profile.installer.sha256);
    expect(normalized.profile.installer.installScope).toBe('machine');
  });

  it('changes the Niko Home Control uninstall profile without changing detection, configuration or installer bytes', () => {
    const original = 'REGISTRY_UNINSTALL_PRODUCT:{E0658CE6-6ECB-5EC8-AE2F-5A81C75FBCD6}:Niko Home Control programming software';
    const application = {
      ...input, wingetId: 'Niko.HomeControlProgrammingSoftware', displayName: 'Niko Home Control programming software', publisher: 'Niko',
      version: '2.28.16662', sourceInstallerType: 'nullsoft', silentArgs: '/S',
      uninstallCommand: original,
    };
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: application.wingetId, displayName: application.displayName, publisher: application.publisher,
      version: application.version, architecture: application.architecture,
      installerSha256: application.installerSha256, installerType: application.sourceInstallerType,
      silentSwitches: application.silentArgs, installScope: application.installScope,
      uninstallCommand: original, detectionRules: JSON.stringify(application.detectionRules),
      psadtConfig: JSON.stringify(application.psadtConfig),
    }).identity;
    const previous = buildQaPackageIdentity({
      ...application, psadtConfig: normalized.profile.psadtConfig,
      detectionRules: normalized.profile.detectionRules,
    });
    expect(normalized.profile.installer.uninstallCommand).toBe(
      'REGISTRY_UNINSTALL_KEY:e0658ce6-6ecb-5ec8-ae2f-5a81c75fbcd6:Niko Home Control programming software'
    );
    expect(normalized.packageProfileSha256).not.toBe(previous.packageProfileSha256);
    expect(normalized.detectionRulesSha256).toBe(previous.detectionRulesSha256);
    expect(normalized.psadtConfigSha256).toBe(previous.psadtConfigSha256);
    expect(normalized.profile.installer.sha256).toBe(previous.profile.installer.sha256);
    expect(normalized.profile.installer.installScope).toBe('machine');
  });

  it('changes the Tuta uninstall profile without changing detection, configuration or installer bytes', () => {
    const original = 'REGISTRY_UNINSTALL_PRODUCT:{450699D2-1C81-5EE5-AEC6-08DDDB7AF9D7}:Tuta Mail';
    const tuta = {
      ...input, wingetId: 'Tutanota.Tutanota', displayName: 'Tuta Mail', publisher: 'Tutanota',
      version: '365.261030.0', sourceInstallerType: 'nullsoft', silentArgs: '/S',
      uninstallCommand: original,
    };
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: tuta.wingetId, displayName: tuta.displayName, publisher: tuta.publisher,
      version: tuta.version, architecture: tuta.architecture,
      installerSha256: tuta.installerSha256, installerType: tuta.sourceInstallerType,
      silentSwitches: tuta.silentArgs, installScope: tuta.installScope,
      uninstallCommand: original, detectionRules: JSON.stringify(tuta.detectionRules),
      psadtConfig: JSON.stringify(tuta.psadtConfig),
    }).identity;
    const previous = buildQaPackageIdentity({
      ...tuta, psadtConfig: normalized.profile.psadtConfig,
      detectionRules: normalized.profile.detectionRules,
    });
    expect(normalized.profile.installer.uninstallCommand).toBe(
      'REGISTRY_UNINSTALL_KEY:450699d2-1c81-5ee5-aec6-08dddb7af9d7:Tuta Mail'
    );
    expect(normalized.packageProfileSha256).not.toBe(previous.packageProfileSha256);
    expect(normalized.detectionRulesSha256).toBe(previous.detectionRulesSha256);
    expect(normalized.psadtConfigSha256).toBe(previous.psadtConfigSha256);
    expect(normalized.profile.installer.sha256).toBe(previous.profile.installer.sha256);
    expect(normalized.profile.installer.installScope).toBe('machine');
  });

  it('gives the UDS capture repair a new profile while preserving detection and installer identity', () => {
    const uds = {
      ...input, wingetId: 'VirtualCable.UDSClient', displayName: 'UDS Enterprise Client',
      publisher: 'VirtualCable', version: '3.6.0.18670', architecture: 'x86',
      sourceInstallerType: 'nullsoft', silentArgs: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:UDS Enterprise Client',
    };
    const previous = buildQaPackageIdentity(uds);
    const repaired = buildQaPackageIdentity({
      ...uds, psadtConfig: applyApplicationPackagingAdapter(uds.wingetId, uds.psadtConfig),
    });
    expect(repaired.profile.psadtConfig.reviewedRegistryUninstallDisplayName).toBe('UDS Client');
    expect(repaired.psadtConfigSha256).not.toBe(previous.psadtConfigSha256);
    expect(repaired.packageProfileSha256).not.toBe(previous.packageProfileSha256);
    expect(repaired.detectionRulesSha256).toBe(previous.detectionRulesSha256);
    expect(repaired.profile.installer).toEqual(previous.profile.installer);
  });

  it('preserves the exact failed Wacom driver identity for the shared registered-command adapter', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Wacom.WacomTabletDriver', displayName: 'Wacom Tablet', publisher: 'Wacom',
      version: '6.4.14-1', architecture: 'x64',
      installerSha256: '9DDB4C8FB467B1C9A9B9377F7FCD7ED481550D6F43BB9EA62E4724089EEECD63',
      installerType: 'exe', installScope: 'machine', silentSwitches: '/s',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:Wacom Tablet Driver:Wacom Tablet',
      detectionRules: '[]', psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    expect(normalized.identity.profile.installer).toMatchObject({
      sourceType: 'exe', installScope: 'machine', silentArgs: '/s',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:Wacom Tablet Driver:Wacom Tablet',
      sha256: '9DDB4C8FB467B1C9A9B9377F7FCD7ED481550D6F43BB9EA62E4724089EEECD63',
    });
  });

  it('normalizes the failed Bandizip tuple with shared silent removal', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Bandisoft.Bandizip', displayName: 'Bandizip', publisher: 'Bandisoft',
      version: '7.46', architecture: 'x64',
      installerSha256: 'D6D6489113C013ED7F44C0DCA24B1A882494ACE246E14D10533C4969A0F41CFE',
      installerType: 'exe', installScope: 'machine', silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:Bandizip:Bandizip',
      detectionRules: '[]', psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    expect(normalized.identity.profile.psadtConfig.reviewedUninstallArguments).toEqual(['/S']);
    expect(normalized.identity.profile.installer.uninstallCommand).toBe('REGISTRY_UNINSTALL_KEY:Bandizip:Bandizip');
  });
  it('normalizes ZWCAD 2025 to vendor-documented packaged removal with exact identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'ZWSOFT.ZWCAD.2025', displayName: 'ZWCAD 2025', publisher: 'ZWSOFT',
      version: '25.21.10.19929', architecture: 'x64',
      installerSha256: '018E6F9E2C5F3F7B88EA5CBF9585B204EB3F9B6536741C82FFE26F61941E0F13',
      installerType: 'exe', installScope: 'machine', silentSwitches: '/install /quiet',
      uninstallCommand: 'REGISTRY_UNINSTALL_PRODUCT:{82434F95-A001-0000-A200-7E20F67BFF3C}:ZWCAD 2025',
      detectionRules: '[]', psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    expect(normalized.identity.profile.installer).toMatchObject({
      installScope: 'machine', silentArgs: '/install /quiet',
      sha256: '018E6F9E2C5F3F7B88EA5CBF9585B204EB3F9B6536741C82FFE26F61941E0F13',
      uninstallCommand: 'REGISTRY_UNINSTALL_PRODUCT:{82434F95-A001-0000-A200-7E20F67BFF3C}:ZWCAD 2025',
    });
    expect(normalized.identity.profile.psadtConfig).toMatchObject({
      reviewedExactUninstall: { executablePath: '%PackageInstaller%', arguments: ['/q', '/u'], completionTimeoutMinutes: 10 },
    });
  });
  it('normalizes ZWCAD 2026 to vendor-documented packaged removal with exact identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'ZWSOFT.ZWCAD.2026', displayName: 'ZWCAD 2026', publisher: 'ZWSOFT',
      version: '26.10.0.20036', architecture: 'x64',
      installerSha256: '9ACBCC7CD8EFC4F2F72E529736107E47986B2E881EB8D1558261820C3083D8E8',
      installerType: 'exe', installScope: 'machine', silentSwitches: '/install /quiet',
      uninstallCommand: 'REGISTRY_UNINSTALL_PRODUCT:{CBC94276-A001-0000-A200-255782FFDEE0}:ZWCAD 2026',
      detectionRules: '[]', psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    expect(normalized.identity.profile.installer).toMatchObject({
      installScope: 'machine', silentArgs: '/install /quiet',
      sha256: '9ACBCC7CD8EFC4F2F72E529736107E47986B2E881EB8D1558261820C3083D8E8',
      uninstallCommand: 'REGISTRY_UNINSTALL_PRODUCT:{CBC94276-A001-0000-A200-255782FFDEE0}:ZWCAD 2026',
    });
    expect(normalized.identity.profile.psadtConfig).toMatchObject({
      reviewedExactUninstall: { executablePath: '%PackageInstaller%', arguments: ['/q', '/u'], completionTimeoutMinutes: 10 },
    });
  });
  it('normalizes ZCode to the observed bare key without changing its exact payload or install scope', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'ZhipuAI.ZCode', displayName: 'Z Code', publisher: 'ZhipuAI',
      version: '3.14.0', architecture: 'x64',
      installerSha256: '74AAF7DEEF9B805B993AEAF2133E70EEF74816888B326FC8B4A36C90C4ED15EE',
      installerType: 'nullsoft', installScope: 'machine', silentSwitches: '/S /allusers',
      uninstallCommand: 'REGISTRY_UNINSTALL_PRODUCT:{268CE9E6-A30B-5890-AD18-D4B3EBBA5377}:Z Code',
      detectionRules: '[]', psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    expect(normalized.identity.profile.installer).toMatchObject({
      installScope: 'machine', silentArgs: '/S /allusers',
      sha256: '74AAF7DEEF9B805B993AEAF2133E70EEF74816888B326FC8B4A36C90C4ED15EE',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:268ce9e6-a30b-5890-ad18-d4b3ebba5377:ZCode',
    });
  });
  it('retains the trusted Kiwix installer while binding its exact installed registry key', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Kiwix.Wikivoyage.Electron', displayName: 'Wikivoyage by Kiwix Electron Edition', publisher: 'Kiwix',
      version: '3.8.2-E', architecture: 'x86',
      installerSha256: '353BFC413A3787D7CEA738AB8BAAAB7E33AF42883963D2C29DDEDA438BFFF0C0',
      installerType: 'nullsoft', installScope: 'machine', silentSwitches: '/S /ALLUSERS',
      uninstallCommand: 'REGISTRY_UNINSTALL:Wikivoyage by Kiwix Electron Edition',
      detectionRules: '[]', psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    expect(normalized.identity.profile.installer).toMatchObject({
      installScope: 'machine', sha256: '353BFC413A3787D7CEA738AB8BAAAB7E33AF42883963D2C29DDEDA438BFFF0C0',
      silentArgs: '/S /ALLUSERS',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:149170a6-d630-5e6f-a054-8c34dd8a32a2:Wikivoyage by Kiwix',
    });
  });
  it('canonicalizes object keys recursively', () => {
    expect(canonicalQaJson({ z: 1, a: { y: 2, b: 3 } })).toBe(
      '{"a":{"b":3,"y":2},"z":1}'
    );
  });

  it('is stable for the same effective package inputs', () => {
    expect(buildQaPackageIdentity(input)).toEqual(buildQaPackageIdentity({ ...input }));
  });

  it('changes when a PSADT switch changes', () => {
    const changed = buildQaPackageIdentity({
      ...input,
      psadtConfig: { ...DEFAULT_PSADT_CONFIG, verifyInstall: true },
    });
    expect(changed.packageProfileSha256).not.toBe(
      buildQaPackageIdentity(input).packageProfileSha256
    );
    expect(changed.psadtConfigSha256).not.toBe(
      buildQaPackageIdentity(input).psadtConfigSha256
    );
  });

  it('reuses execution QA when only PSADT branding changes', () => {
    const deploymentInput = { ...input, profileKind: 'deployment-config' as const };
    const baseline = buildQaPackageIdentity(deploymentInput);
    const branded = buildQaPackageIdentity({
      ...deploymentInput,
      psadtConfig: {
        ...DEFAULT_PSADT_CONFIG,
        brandingCompanyName: 'Contoso',
        brandingWelcomeTitle: 'Install Example',
        brandingAccentColor: '#123456',
        progressDialog: {
          ...DEFAULT_PSADT_CONFIG.progressDialog,
          statusMessage: 'A customer-specific message',
          windowLocation: 'BottomRight',
        },
      },
    });

    expect(branded.executionProfileSha256).toBe(baseline.executionProfileSha256);
    expect(branded.packageProfileSha256).toBe(baseline.packageProfileSha256);
    expect(branded.presentationProfileSha256).not.toBe(
      baseline.presentationProfileSha256
    );
  });

  it('ignores the editor-only tenant company marker in every identity hash and normalized config', () => {
    const deploymentInput = { ...input, profileKind: 'deployment-config' as const };
    const withName = { ...DEFAULT_PSADT_CONFIG, brandingCompanyName: 'Contoso Ltd' };
    const marked = { ...withName, brandingCompanyNameFromTenant: 'Contoso Ltd' };
    const baseline = buildQaPackageIdentity({ ...deploymentInput, psadtConfig: withName });
    const identity = buildQaPackageIdentity({ ...deploymentInput, psadtConfig: marked });
    expect(identity.psadtConfigSha256).toBe(baseline.psadtConfigSha256);
    expect(identity.executionProfileSha256).toBe(baseline.executionProfileSha256);
    expect(identity.presentationProfileSha256).toBe(baseline.presentationProfileSha256);
    expect(identity.packageProfileSha256).toBe(baseline.packageProfileSha256);
    expect(splitQaPsadtConfig(marked).execution).not.toHaveProperty('brandingCompanyNameFromTenant');

    const workflow = (psadtConfig: object) => normalizeQaWorkflowPackageInput({
      wingetId: 'Example.App', displayName: 'Example', publisher: 'Example Corp', version: '2.0.0',
      architecture: 'x64', installerSha256: 'a'.repeat(64), installerType: 'inno',
      silentSwitches: '/VERYSILENT', uninstallCommand: 'REGISTRY_UNINSTALL:Example', installScope: 'machine',
      psadtConfig: JSON.stringify(psadtConfig), detectionRules: '[]',
    } as Parameters<typeof normalizeQaWorkflowPackageInput>[0]);
    const normalized = workflow(marked);
    expect(normalized.psadtConfigJson).not.toContain('brandingCompanyNameFromTenant');
    expect(JSON.parse(normalized.psadtConfigJson).brandingCompanyName).toBe('Contoso Ltd');
    expect(normalized.identity.psadtConfigSha256).toBe(workflow(withName).identity.psadtConfigSha256);
  });

  it('binds deployment app identity metadata because the packager uses it for registry selection', () => {
    const deployment = { ...input, profileKind: 'deployment-config' as const };
    const baseline = buildQaPackageIdentity(deployment);
    expect(JSON.parse(baseline.canonicalJson).app).toMatchObject({
      displayName: input.displayName, publisher: input.publisher,
    });
    for (const change of [{ publisher: 'Other Vendor' }, { displayName: 'Other Product' }]) {
      expect(buildQaPackageIdentity({ ...deployment, ...change }).executionProfileSha256)
        .not.toBe(baseline.executionProfileSha256);
    }
  });

  it('keeps interaction timing and custom command changes in the execution profile', () => {
    const baseline = buildQaPackageIdentity(input);
    const interactive = buildQaPackageIdentity({
      ...input,
      psadtConfig: {
        ...DEFAULT_PSADT_CONFIG,
        allowDefer: true,
        deferTimes: 5,
        postInstallCommands: ['echo verified'],
      },
    });

    expect(interactive.executionProfileSha256).not.toBe(
      baseline.executionProfileSha256
    );
  });

  it('changes when installer switches or detection rules change', () => {
    expect(
      buildQaPackageIdentity({ ...input, silentArgs: '/S' }).packageProfileSha256
    ).not.toBe(buildQaPackageIdentity(input).packageProfileSha256);
    expect(
      buildQaPackageIdentity({
        ...input,
        detectionRules: [
          {
            type: 'registry',
            keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Example',
            check32BitOn64System: false,
            detectionType: 'exists',
          },
        ],
      }).packageProfileSha256
    ).not.toBe(buildQaPackageIdentity(input).packageProfileSha256);
  });

  it('binds canonical-vs-deployment routing into the profile identity', () => {
    expect(
      buildQaPackageIdentity({ ...input, profileKind: 'deployment-config' })
        .packageProfileSha256
    ).not.toBe(buildQaPackageIdentity(input).packageProfileSha256);
  });

  it('hashes manifest-declared success exit codes without changing empty profiles', () => {
    const baseline = buildQaPackageIdentity(input);
    const withSuccessCode = buildQaPackageIdentity({
      ...input,
      successCodes: [1168, 3221225477, 3221226505],
    });
    expect(withSuccessCode.packageProfileSha256).not.toBe(baseline.packageProfileSha256);
    expect(withSuccessCode.profile.installer).toMatchObject({
      successCodes: [-1073741819, -1073740791, 1168],
    });
    expect(buildQaPackageIdentity({ ...input, successCodes: [] })).toEqual(baseline);
  });

  it('binds the reviewed Movavi success code to deployment QA identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Movavi.MovaviPhotoFocus',
      displayName: 'Movavi Photo Focus',
      publisher: 'Movavi',
      version: '1.1.0',
      architecture: 'x86',
      installerSha256: 'b'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:Movavi Photo Focus',
      installScope: 'machine',
    });
    const profile = normalized.identity.profile as {
      installer: { successCodes?: number[] };
    };

    expect(profile.installer.successCodes).toEqual([1223]);
  });

  it('binds SketchUp 2025 QA and customer profiles to exact unattended removal', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Trimble.SketchUp.2025',
      displayName: 'SketchUp 2025',
      publisher: 'Trimble, Inc.',
      version: '25.0.660',
      architecture: 'x64',
      installerSha256: '0AB6635E4740F415FC102F4DE23E28F6DE95BF4085E84001791A17C5FCBF320E',
      installerType: 'exe',
      silentSwitches: '/silent',
      uninstallCommand: 'REGISTRY_UNINSTALL_PRODUCT:{BF6A8902-D556-5B2D-9FD7-83F19CE65B5C}:SketchUp 2025',
      installScope: 'machine',
    });
    expect(normalized.identity.profile).toMatchObject({
      installer: {
        silentArgs: '/silent',
        uninstallCommand: 'REGISTRY_UNINSTALL_PRODUCT:{BF6A8902-D556-5B2D-9FD7-83F19CE65B5C}:SketchUp 2025',
      },
      psadtConfig: { reviewedUninstallArguments: ['-silent'] },
    });
    expect(JSON.parse(normalized.psadtConfigJson).reviewedUninstallArguments)
      .toEqual(['-silent']);
  });

  it('binds LPub3D QA profiles to managed-context NSIS removal', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'trevorsandy.lpub3d', displayName: 'LPub3D', publisher: 'trevorsandy',
      version: '2.4.9.86.4133', architecture: 'x64', installerSha256: 'b'.repeat(64),
      installerType: 'exe', sourceInstallerType: 'nullsoft', silentSwitches: '/S /allusers',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:LPub3D:LPub3D', installScope: 'machine',
    });
    expect(normalized.identity.profile.psadtConfig.reviewedUninstallArguments).toEqual(['/shelluser', '/S']);
    expect(JSON.parse(normalized.psadtConfigJson).reviewedUninstallArguments).toEqual(['/shelluser', '/S']);
    expect(normalized.identity.profile.installer.uninstallCommand).toBe('REGISTRY_UNINSTALL_KEY:LPub3D:LPub3D');
    expect(normalized.identity.profile.installer.silentArgs).toBe('/S /allusers');
  });

  it('carries Epson Scan 2 uninstall switches through the QA profile', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'EPSON.EpsonScan2', displayName: 'Epson Scan 2', publisher: 'EPSON',
      version: '6.7.89.1', architecture: 'x86', installerSha256: 'b'.repeat(64),
      installerType: 'exe', sourceInstallerType: 'exe', silentSwitches: '/NODISP',
      uninstallCommand: 'REGISTRY_UNINSTALL:Epson Scan 2', installScope: 'machine',
    });
    expect(normalized.identity.profile.psadtConfig.reviewedUninstallArguments).toEqual(['-sms', '/NODISP']);
    expect(JSON.parse(normalized.psadtConfigJson).reviewedUninstallArguments).toEqual(['-sms', '/NODISP']);
    expect(normalized.identity.profile.installer.uninstallCommand).toBe('REGISTRY_UNINSTALL:Epson Scan 2');
    expect(normalized.identity.profile.installer.silentArgs).toBe('/NODISP');
  });

  it('binds JetBrains Toolbox customer packages to headless removal', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'JetBrains.Toolbox',
      displayName: 'JetBrains Toolbox',
      publisher: 'JetBrains',
      version: '3.7.2.0',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/headless',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:Toolbox:JetBrains Toolbox',
      installScope: 'user',
    });
    const profile = normalized.identity.profile as {
      psadtConfig: { reviewedUninstallArguments?: string[] };
    };

    expect(profile.psadtConfig.reviewedUninstallArguments).toEqual(['/headless']);
    expect(JSON.parse(normalized.psadtConfigJson).reviewedUninstallArguments)
      .toEqual(['/headless']);
  });

  it('binds Total Commander customer and QA packages to unattended removal', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Ghisler.TotalCommander',
      displayName: 'Total Commander',
      publisher: 'Ghisler',
      version: '11.58',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/AHN*',
      uninstallCommand:
        'REGISTRY_UNINSTALL_KEY:Totalcmd64:Total Commander 64-bit (Remove or Repair)',
      installScope: 'machine',
    });
    const profile = normalized.identity.profile as {
      psadtConfig: { reviewedUninstallArguments?: string[] };
    };

    expect(profile.psadtConfig.reviewedUninstallArguments).toEqual(['/7']);
    expect(JSON.parse(normalized.psadtConfigJson).reviewedUninstallArguments)
      .toEqual(['/7']);
  });

  it('binds legacy Poly Lens packages to the renamed Poly Studio ARP identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Poly.PolyLens',
      displayName: 'Poly Lens',
      publisher: 'Poly',
      version: '5.1.0.1111',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'wix',
      silentSwitches: '/qn /norestart ALLUSERS=1',
      uninstallCommand:
        'msiexec /x "{50E3D49D-AAA9-45B6-B16E-ED99645C8B71}" /qn /norestart',
      installScope: 'machine',
    });
    const profile = normalized.identity.profile as {
      psadtConfig: { reviewedRegistryUninstallDisplayName?: string };
    };

    expect(profile.psadtConfig.reviewedRegistryUninstallDisplayName)
      .toBe('Poly Studio');
    expect(JSON.parse(normalized.psadtConfigJson).reviewedRegistryUninstallDisplayName)
      .toBe('Poly Studio');
  });

  it('captures the registered .NET Framework 1.1 name and retains the shared runtime on removal', () => {
    const displayName = 'Microsoft .NET Framework Version 1.1 Redistributable Package';
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Microsoft.DotNet.Framework.Redistributable.1_1',
      displayName,
      publisher: 'Microsoft',
      version: '1.1',
      architecture: 'x86',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/q:a /c:"install.exe /q"',
      uninstallCommand: `REGISTRY_UNINSTALL:${displayName}`,
      installScope: 'machine',
    });
    const expected = {
      reviewedRegistryUninstallDisplayName: 'Microsoft .NET Framework 1.1',
      preserveVendorInstallationOnUninstall: true,
    };

    expect(normalized.identity.profile).toMatchObject({ psadtConfig: expected });
    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject(expected);
  });

  it('retains the .NET Framework Developer Pack and keeps its product code for install verification', () => {
    const displayName = 'Microsoft .NET Framework Developer Pack';
    const uninstallCommand = `REGISTRY_UNINSTALL_PRODUCT:{81EF376F-C9A1-42A3-8997-22A1DE4687F0}:${displayName}`;
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Microsoft.DotNet.Framework.DeveloperPack_4',
      displayName,
      publisher: 'Microsoft',
      version: '4.8.1',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/quiet /norestart',
      uninstallCommand,
      installScope: 'machine',
    });
    const expected = { preserveVendorInstallationOnUninstall: true };

    expect(normalized.identity.profile).toMatchObject({
      installer: { uninstallCommand },
      psadtConfig: expected,
    });
    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject(expected);
  });

  it('binds Jamovi customer and QA packages to the observed jamovi ARP identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Jamovi.Desktop.Current',
      displayName: 'Jamovi Desktop',
      publisher: 'Jamovi',
      version: '2.7.18.0',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:Jamovi Desktop',
      installScope: 'machine',
    });
    const profile = normalized.identity.profile as {
      psadtConfig: { reviewedRegistryUninstallDisplayName?: string };
    };

    expect(profile.psadtConfig.reviewedRegistryUninstallDisplayName).toBe('jamovi');
    expect(JSON.parse(normalized.psadtConfigJson).reviewedRegistryUninstallDisplayName)
      .toBe('jamovi');
  });

  it('binds AionUi Community customer and QA packages to the upstream AionUi ARP identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Lumysia.AionUiCommunity',
      displayName: 'AionUi Community',
      publisher: 'Lumysia',
      version: '2.1.53',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:AionUi Community',
      installScope: 'user',
    });
    const profile = normalized.identity.profile as {
      psadtConfig: { reviewedRegistryUninstallDisplayName?: string };
    };

    expect(profile.psadtConfig.reviewedRegistryUninstallDisplayName).toBe('AionUi');
    expect(JSON.parse(normalized.psadtConfigJson).reviewedRegistryUninstallDisplayName)
      .toBe('AionUi');
  });

  it('binds TongTop Store to its registered identity without changing the installer contract', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'TongTianLu.TongTopStore',
      displayName: 'TongTop Store',
      publisher: 'TongTianLu',
      version: '0.7.1',
      architecture: 'x64',
      installerSha256: '7E91A3FFF5E6FB968B97874F9AF49AD24DD9AB08832344CD0FE7B6E57F891543',
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:TongTop Store',
      installScope: 'user',
    });
    const profile = normalized.identity.profile as {
      installer: { sha256: string; silentArgs: string; installScope: string; uninstallCommand: string };
      psadtConfig: { reviewedRegistryUninstallDisplayName?: string };
    };

    expect(profile.psadtConfig.reviewedRegistryUninstallDisplayName).toBe('tongtop-store');
    expect(JSON.parse(normalized.psadtConfigJson).reviewedRegistryUninstallDisplayName)
      .toBe('tongtop-store');
    expect(profile.installer).toMatchObject({
      sha256: '7E91A3FFF5E6FB968B97874F9AF49AD24DD9AB08832344CD0FE7B6E57F891543',
      silentArgs: '/S',
      installScope: 'user',
      uninstallCommand: 'REGISTRY_UNINSTALL:TongTop Store',
    });
    expect(applyApplicationPackagingAdapter('TongTianLu.TongTopStore.Other', DEFAULT_PSADT_CONFIG)
      .reviewedRegistryUninstallDisplayName).toBeUndefined();
  });

  it('binds QTTabBar customer and QA packages to the observed nested-MSI ARP identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'indiff.QTTabBar',
      displayName: 'QTTabBar',
      publisher: 'indiff',
      version: '1.5.6-beta.1',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'zip',
      silentSwitches: '/qn /norestart ALLUSERS=1',
      uninstallCommand: 'REGISTRY_UNINSTALL:QTTabBar',
      installScope: 'machine',
    });
    const profile = normalized.identity.profile as {
      psadtConfig: { reviewedRegistryUninstallDisplayName?: string };
    };

    expect(profile.psadtConfig.reviewedRegistryUninstallDisplayName)
      .toBe('QTTabBar 1.5.6.1 Beta(2024)');
    expect(JSON.parse(normalized.psadtConfigJson).reviewedRegistryUninstallDisplayName)
      .toBe('QTTabBar 1.5.6.1 Beta(2024)');
  });

  it('binds IrfanView customer and QA packages to the documented silent uninstall', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'IrfanSkiljan.IrfanView',
      displayName: 'IrfanView',
      publisher: 'Irfan Skiljan',
      version: '4.75',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/silent /desktop=1 /group=1 /allusers=1',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:IrfanView64:IrfanView',
      installScope: 'machine',
    });
    const profile = normalized.identity.profile as {
      psadtConfig: { reviewedUninstallArguments?: string[] };
    };

    expect(profile.psadtConfig.reviewedUninstallArguments).toEqual(['/silent']);
    expect(JSON.parse(normalized.psadtConfigJson).reviewedUninstallArguments)
      .toEqual(['/silent']);
  });

  it('binds Postgres Pro 17 customer packages to the exact vendor lifecycle', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'PostgresPro.Standard.17',
      displayName: 'Postgres Pro Standard 17',
      publisher: 'Postgres Professional',
      version: '17.7',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '--mode unattended',
      uninstallCommand: 'REGISTRY_UNINSTALL:Postgres Pro Standard 17',
      installScope: 'machine',
    });
    const profile = normalized.identity.profile as {
      installer: { uninstallCommand: string };
      psadtConfig: { reviewedUninstallArguments?: string[] };
    };

    expect(normalized.uninstallCommand).toBe(
      'REGISTRY_UNINSTALL_KEY:PostgreSQL 17 (64bit):PostgreSQL 17 (64bit)'
    );
    expect(profile.installer.uninstallCommand).toBe(normalized.uninstallCommand);
    expect(profile.psadtConfig.reviewedUninstallArguments).toEqual(['/S']);
    expect(JSON.parse(normalized.psadtConfigJson).reviewedUninstallArguments)
      .toEqual(['/S']);
  });

  it('binds ZDisk customer and QA profiles to the observed key on the approved scripts pin', () => {
    const workflow = {
      wingetId: 'YushengBeep.ZDiskCleanerPro', displayName: 'ZDiskCleaner Pro', publisher: 'YushengBeep',
      version: '3.0.0', architecture: 'x64', installerSha256: '504DED097EFDC098CBE707117A628808EA5C9F08BA03AC98CE23B8E2983B54CF',
      installerType: 'nullsoft', silentSwitches: '/S', uninstallCommand: 'REGISTRY_UNINSTALL:ZDiskCleaner Pro', installScope: 'machine' as const,
    };
    const normalized = normalizeQaWorkflowPackageInput(workflow);
    const exact = 'REGISTRY_UNINSTALL_KEY:ZDiskCleanerPro:ZDiskCleanerPro';
    expect(normalized.uninstallCommand).toBe(exact);
    const profile = normalized.identity.profile as { installer: { uninstallCommand: string }; toolchain: { packagerCommit: string } };
    expect(profile.installer.uninstallCommand).toBe(exact);
    expect(profile.toolchain.packagerCommit).toBe('86349804c98d0410cd7e49d4a83b2cbb7599d64d');
    const oldProfile = structuredClone(normalized.identity.profile) as typeof profile;
    oldProfile.installer.uninstallCommand = workflow.uninstallCommand;
    expect(qaSha256(canonicalQaJson(oldProfile))).not.toBe(normalized.identity.packageProfileSha256);
  });

  it('binds Quassel customer and QA packages to the exact NSIS registry identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Quassel.QuasselIRC',
      displayName: 'QuasselIRC',
      publisher: 'Quassel Project',
      version: '0.14.0',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:QuasselIRC',
      installScope: 'machine',
    });
    const profile = normalized.identity.profile as {
      installer: { uninstallCommand: string };
    };

    expect(normalized.uninstallCommand).toBe(
      'REGISTRY_UNINSTALL_KEY:Quassel IRC:Quassel IRC'
    );
    expect(profile.installer.uninstallCommand).toBe(normalized.uninstallCommand);
  });

  it('binds G.SKILL Trident Z customer and QA packages to one exact Inno key', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'GSKILL.TridentZLightingControl',
      displayName: 'G.SKILL Trident Z Lighting Control',
      publisher: 'GSKILL',
      version: '1.00.38',
      architecture: 'x86',
      installerSha256: 'b'.repeat(64),
      installerType: 'zip',
      silentSwitches: '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-',
      uninstallCommand: 'REGISTRY_UNINSTALL:G.SKILL Trident Z Lighting Control',
      installScope: 'machine',
    });
    const profile = normalized.identity.profile as {
      installer: { uninstallCommand: string };
    };

    expect(normalized.uninstallCommand).toBe(
      'REGISTRY_UNINSTALL_KEY:{97CD7AFC-0ED3-41B8-9CCD-22717E8631D0}_is1:Trident Z Lighting Control'
    );
    expect(profile.installer.uninstallCommand).toBe(normalized.uninstallCommand);
  });

  it('binds IDM reviewed window automation to customer and QA package identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Tonec.InternetDownloadManager',
      displayName: 'Internet Download Manager',
      publisher: 'Tonec Inc.',
      version: '6.43.10',
      architecture: 'x86',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/skipdlgs',
      uninstallCommand: 'REGISTRY_UNINSTALL:Internet Download Manager',
      installScope: 'machine',
    });
    const profile = normalized.identity.profile as {
      psadtConfig: {
        reviewedUninstallArguments?: string[];
        reviewedUninstallWindowAutomation?: unknown;
      };
    };
    const expected = {
      processName: 'Uninstall.exe',
      steps: [
        {
          windowText: 'Internet Download Manager',
          buttonIndex: 2,
          timeoutSeconds: 60,
        },
        { buttonIndex: 3, timeoutSeconds: 15 },
        {
          windowText: 'Internet protocol options',
          buttonIndex: 2,
          timeoutSeconds: 15,
        },
      ],
    };

    expect(profile.psadtConfig.reviewedUninstallArguments).toEqual([]);
    expect(profile.psadtConfig.reviewedUninstallWindowAutomation).toEqual(expected);
    expect(
      JSON.parse(normalized.psadtConfigJson).reviewedUninstallWindowAutomation
    ).toEqual(expected);
  });

  it('binds WithSecure silent removal to the normalized QA profile', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'WithSecure.ElementsAgent', displayName: 'WithSecure Elements Agent',
      publisher: 'WithSecure', version: '26.3.298.0', architecture: 'x64',
      installerSha256: '1DC76B171B77161754BA6AC883CCFD2D7730D80E7A827779BAD905B1F9483D55',
      installerType: 'msi', silentSwitches: '/quiet ALLUSERS=1',
      uninstallCommand: 'msiexec /x "{26E3718A-7CCD-40E0-BE8B-7F1E756A05F5}" /qn /norestart',
      installScope: 'machine',
    });
    expect(JSON.parse(normalized.psadtConfigJson).reviewedUninstallArguments).toEqual(['--silent']);
    expect(normalized.identity.profile.psadtConfig.reviewedUninstallArguments).toEqual(['--silent']);
  });

  it('binds FSLogix restart suppression to customer and QA package identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Microsoft.FSLogix',
      displayName: 'FSLogix',
      publisher: 'Microsoft',
      version: '3.26.126.19110',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'zip',
      nestedInstallerType: 'exe',
      nestedInstallerPath: 'x64\\Release\\FSLogixAppsSetup.exe',
      silentSwitches: '/install /quiet /norestart',
      uninstallCommand: 'REGISTRY_UNINSTALL:Microsoft FSLogix Apps',
      installScope: 'machine',
    });
    const profile = normalized.identity.profile as {
      installer: { uninstallCommand: string };
      psadtConfig: { reviewedUninstallArguments?: string[] };
    };

    expect(normalized.uninstallCommand).toBe(
      'REGISTRY_UNINSTALL:Microsoft FSLogix Apps'
    );
    expect(profile.installer.uninstallCommand).toBe(normalized.uninstallCommand);
    expect(profile.psadtConfig.reviewedUninstallArguments).toEqual([
      '/norestart',
    ]);
    expect(JSON.parse(normalized.psadtConfigJson).reviewedUninstallArguments)
      .toEqual(['/norestart']);
  });

  it('binds Chrome Beta EXE customer and QA profiles to the vendor channel key', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Google.Chrome.Beta.EXE',
      displayName: 'Google Chrome Beta (EXE)',
      publisher: 'Google',
      version: '152.0.7977.54',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '--do-not-launch-chrome --system-level --chrome-beta',
      uninstallCommand:
        'REGISTRY_UNINSTALL_KEY:Google Chrome:Google Chrome Beta (EXE)',
      installScope: 'machine',
    });
    const profile = normalized.identity.profile as {
      installer: { uninstallCommand: string };
    };

    expect(normalized.uninstallCommand).toBe(
      'REGISTRY_UNINSTALL_KEY:Google Chrome Beta:Google Chrome Beta'
    );
    expect(profile.installer.uninstallCommand).toBe(normalized.uninstallCommand);
  });

  it('binds offline dependency installers to the execution profile only when present', () => {
    const baseline = buildQaPackageIdentity(input);
    const dependency = {
      packageIdentifier: 'Microsoft.VCRedist.2015+.x64',
      version: '14.51.36210.0',
      architecture: 'x64' as const,
      installerUrl: 'https://aka.ms/vc14/vc_redist.x64.exe',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe' as const,
      silentArgs: '/install /quiet /norestart',
      successCodes: [-2147023258, 0, 1638],
      rebootCodes: [1641, 3010],
      fileName: 'Microsoft.VCRedist.2015+.x64-vc_redist.x64.exe',
      order: 1,
      depth: 1,
    };
    const withDependency = buildQaPackageIdentity({
      ...input,
      packageDependencies: [dependency],
    });
    const installer = withDependency.profile.installer as Record<string, unknown>;

    expect(withDependency.packageProfileSha256).not.toBe(
      baseline.packageProfileSha256
    );
    expect(installer.packageDependencies).toEqual([
      expect.objectContaining({
        packageIdentifier: dependency.packageIdentifier,
        sha256: dependency.installerSha256.toUpperCase(),
      }),
    ]);
    expect(installer.dependenciesSha256).toMatch(/^[A-F0-9]{64}$/);
    expect((baseline.profile.installer as Record<string, unknown>).packageDependencies)
      .toBeUndefined();
    expect(buildQaPackageIdentity({ ...input, packageDependencies: [] })).toEqual(baseline);
  });

  it('reconciles an IntuneGet marker with the current workflow scope and version', () => {
    const workflowInput = {
      wingetId: 'Asana.Asana',
      displayName: 'Asana',
      publisher: 'Asana',
      version: '2.8.0',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '--silent',
      uninstallCommand: 'REGISTRY_UNINSTALL:Asana',
      installScope: 'user' as const,
      detectionRules: JSON.stringify([
        {
          type: 'registry',
          keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\Asana_Asana',
          valueName: 'Version',
          detectionType: 'version',
          operator: 'greaterThanOrEqual',
          detectionValue: '2.7.1',
        },
      ]),
      psadtConfig: JSON.stringify({
        detectionRules: [],
        brandingCompanyName: 'Contoso',
      }),
    };
    const normalized = normalizeQaWorkflowPackageInput(workflowInput);
    const identity = buildQaPackageIdentityFromWorkflowInput(workflowInput);
    const profile = identity.profile as {
      schemaVersion: number;
      detectionRules: Array<Record<string, unknown>>;
      psadtConfig: { detectionRules: Array<Record<string, unknown>> };
    };

    expect(profile.schemaVersion).toBe(QA_PACKAGE_PROFILE_SCHEMA_VERSION);
    expect(profile.detectionRules[0]).toMatchObject({
      keyPath: 'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\Asana_Asana',
      detectionValue: '2.8.0',
    });
    expect(profile.psadtConfig.detectionRules).toEqual(profile.detectionRules);
    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject({
      brandingCompanyName: 'Contoso',
      detectionRules: profile.detectionRules,
    });
    expect(
      splitQaPsadtConfig(JSON.parse(normalized.psadtConfigJson)).execution
    ).toEqual(profile.psadtConfig);
  });

  it('keeps authored marker rules and their execution identity fixed during customer dispatch normalization', () => {
    const rules = [{ type: 'registry', keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\Example_App', valueName: 'Version', detectionType: 'version', operator: 'equal', detectionValue: '1.2.3' }];
    const workflowInput = { wingetId: 'Example.App', displayName: 'Example', publisher: 'Example', version: '2.0.0', architecture: 'x64', installerSha256: 'b'.repeat(64), installerType: 'exe', silentSwitches: '/quiet', uninstallCommand: 'REGISTRY_UNINSTALL:Example', installScope: 'user' as const, detectionRules: JSON.stringify(rules), psadtConfig: JSON.stringify({ customDetection: true, detectionRules: rules }) };
    const normalized = normalizeQaWorkflowPackageInput(workflowInput);
    expect(normalized.detectionRules).toEqual(rules);
    expect(JSON.parse(normalized.detectionRulesJson)).toEqual(rules);
    expect(normalized.psadtConfig.detectionRules).toEqual(rules);
    expect(normalized.psadtConfig.registryMarkerPath).toBe(DEFAULT_PSADT_CONFIG.registryMarkerPath);
    const profile = normalized.identity.profile as { detectionRules: unknown[]; psadtConfig: { detectionRules: unknown[] } };
    expect(profile.detectionRules).toEqual(rules);
    expect(profile.psadtConfig.detectionRules).toEqual(rules);
    expect(buildQaPackageIdentityFromWorkflowInput(workflowInput)).toEqual(normalized.identity);
    const otherRules = [{ ...rules[0], detectionValue: '1.2.4' }];
    const other = normalizeQaWorkflowPackageInput({ ...workflowInput, detectionRules: JSON.stringify(otherRules), psadtConfig: JSON.stringify({ customDetection: true, detectionRules: otherRules }) });
    expect(other.identity.packageProfileSha256).not.toBe(normalized.identity.packageProfileSha256);
  });

  it.each([[], [{ type: 'script', scriptContent: 'exit 0' }], [{ type: 'msi', productCode: '{11111111-2222-3333-4444-555555555555}', productVersionOperator: 'equal', productVersion: '256.0.0' }]])('rejects invalid authored rules before creating a workflow identity: %j', rules => {
    expect(() => normalizeQaWorkflowPackageInput({ wingetId: 'Example.App', displayName: 'Example', publisher: 'Example', version: '2.0.0', architecture: 'x64', installerSha256: 'b'.repeat(64), installerType: 'exe', silentSwitches: '/quiet', uninstallCommand: 'REGISTRY_UNINSTALL:Example', installScope: 'machine', detectionRules: JSON.stringify(rules), psadtConfig: JSON.stringify({ customDetection: true }) })).toThrow();
  });

  it('infers a custom marker root only for generated rules', () => {
    const rules = [{ type: 'registry', keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Example\\Apps\\Example_App', valueName: 'Version', detectionType: 'version', operator: 'greaterThanOrEqual', detectionValue: '2.0.0', check32BitOn64System: false }];
    const workflowInput = { wingetId: 'Example.App', displayName: 'Example', publisher: 'Example', version: '2.0.0', architecture: 'x64', installerSha256: 'b'.repeat(64), installerType: 'exe', silentSwitches: '/quiet', uninstallCommand: 'REGISTRY_UNINSTALL:Example', installScope: 'machine' as const, detectionRules: JSON.stringify(rules), psadtConfig: JSON.stringify({ detectionRules: rules }) };
    expect(normalizeQaWorkflowPackageInput(workflowInput).psadtConfig.registryMarkerPath).toBe('SOFTWARE\\Example\\Apps');
    const authored = normalizeQaWorkflowPackageInput({ ...workflowInput, psadtConfig: JSON.stringify({ customDetection: true, detectionRules: rules }) });
    expect(authored.psadtConfig.registryMarkerPath).toBe(DEFAULT_PSADT_CONFIG.registryMarkerPath);
    expect(authored.detectionRules).toEqual(rules);
    expect(authored.identity.packageProfileSha256).not.toBe(normalizeQaWorkflowPackageInput(workflowInput).identity.packageProfileSha256);
  });

  it('repairs a legacy deployment profile that has no detection rules', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Anysphere.Cursor',
      displayName: 'Cursor',
      publisher: 'Anysphere',
      version: '3.14.27',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'inno',
      silentSwitches: '/VERYSILENT',
      uninstallCommand: 'REGISTRY_UNINSTALL:Cursor',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });

    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        type: 'registry',
        keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\Anysphere_Cursor',
        detectionValue: '3.14.27',
      }),
    ]);
    expect(JSON.parse(normalized.psadtConfigJson).detectionRules).toEqual(
      normalized.detectionRules
    );
  });

  it('restores a saved custom marker root before hashing the deployment profile', () => {
    const savedRule = {
      type: 'registry',
      keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\HBX\\InstalledApps\\8x8_Work',
      valueName: 'Version',
      check32BitOn64System: false,
      detectionType: 'version',
      operator: 'greaterThanOrEqual',
      detectionValue: '8.36.2',
    };
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: '8x8.Work',
      displayName: '8x8.Work',
      publisher: 'IntuneGet QA',
      version: '8.36.2',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'wix',
      silentSwitches: '/qn /norestart',
      uninstallCommand: 'msiexec /x "{A92AC549-F4B9-4875-B02C-F51FA50A0F19}" /qn /norestart',
      installScope: 'machine',
      detectionRules: JSON.stringify([savedRule]),
      psadtConfig: JSON.stringify({ detectionRules: [savedRule] }),
    });
    const psadtConfig = JSON.parse(normalized.psadtConfigJson);

    expect(psadtConfig.registryMarkerPath).toBe('SOFTWARE\\HBX\\InstalledApps');
    expect(psadtConfig.detectionRules).toEqual(normalized.detectionRules);
    expect(normalized.detectionRules).toEqual([savedRule]);
    expect((normalized.identity.profile.psadtConfig as { registryMarkerPath?: string })
      .registryMarkerPath).toBe('SOFTWARE\\HBX\\InstalledApps');
  });

  it('repairs generated detection when a saved catalog profile changed from MSIX to MSI', () => {
    const staleMsixRule = {
      type: 'script',
      scriptContent: [
        '# MSIX Detection Script',
        '# Package Family Name: Agilebits.1Password_amwd9z03whsfe',
        'exit 0',
      ].join('\n'),
      enforceSignatureCheck: false,
      runAs32Bit: false,
    };
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'AgileBits.1Password',
      displayName: '1Password',
      publisher: 'AgileBits',
      version: '8.12.30.21',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'msi',
      silentSwitches: '/qn /norestart',
      uninstallCommand: 'msiexec /x "{598797D5-61EB-46AF-8F8B-0C2070B648A2}" /qn /norestart',
      installScope: 'machine',
      detectionRules: JSON.stringify([staleMsixRule]),
      psadtConfig: JSON.stringify({ detectionRules: [staleMsixRule] }),
    });

    expect(normalized.detectionRules).toEqual([expect.objectContaining({
      type: 'registry',
      keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\AgileBits_1Password',
      detectionValue: '8.12.30.21',
    })]);
    expect(JSON.parse(normalized.psadtConfigJson).detectionRules).toEqual(
      normalized.detectionRules
    );
  });

  it('normalizes reviewed per-user apps before hashing deployment QA identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'VNGCorp.Zalo',
      displayName: 'Zalo',
      publisher: 'VNGCorp',
      version: '26.8.10',
      architecture: 'x86',
      installerSha256: 'b'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL_PRODUCT:{F0C47DE4-C117-54E4-97D9-EB3FD2985E6C}:Zalo',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath: 'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\VNGCorp_Zalo',
      }),
    ]);
  });

  it('normalizes zyfun to the same all-users customer and QA identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'HiramWong.zyfun',
      displayName: 'zyfun',
      publisher: 'HiramWong',
      version: '3.4.7',
      architecture: 'x64',
      installerSha256: '5'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand:
        'REGISTRY_UNINSTALL_PRODUCT:{1CF4E394-3CB1-57F9-A0E2-D9ADD46AD139}:zyfun',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string; silentArgs: string };
      psadtConfig: { reviewedInstallArguments?: string[] };
    };

    expect(profile.installer.installScope).toBe('machine');
    expect(profile.installer.silentArgs).toBe('/S');
    expect(profile.psadtConfig.reviewedInstallArguments).toEqual(['/allusers']);
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath:
          'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\HiramWong_zyfun',
      }),
    ]);
  });

  it('keeps ElegantClipboard out of LocalSystem when WinGet omits its scope', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Y-ASLant.ElegantClipboard',
      displayName: 'ElegantClipboard',
      publisher: 'Y-ASLant',
      version: '1.2.7',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:ElegantClipboard',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath:
          'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\Y_ASLant_ElegantClipboard',
      }),
    ]);
  });

  it('keeps Luniq out of LocalSystem when WinGet omits its scope', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'saraansx.Luniq',
      displayName: 'Luniq',
      publisher: 'saraansx',
      version: '2.0.1',
      architecture: 'x64',
      installerSha256: 'c'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand:
        'REGISTRY_UNINSTALL_PRODUCT:{75473D6D-5D57-5DE9-A4C2-E43CA90D272C}:Luniq',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath: 'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\saraansx_Luniq',
      }),
    ]);
  });

  it('keeps Arvis out of LocalSystem when WinGet omits its scope', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'jopemachine.Arvis',
      displayName: 'Arvis',
      publisher: 'jopemachine',
      version: '0.14.6',
      architecture: 'x64',
      installerSha256: 'd'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:Arvis',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath:
          'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\jopemachine_Arvis',
      }),
    ]);
  });

  it('keeps UniClipboard out of LocalSystem when WinGet omits its scope', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'UniClipboard.UniClipboard',
      displayName: 'UniClipboard',
      publisher: 'UniClipboard',
      version: '1.5.0',
      architecture: 'x64',
      installerSha256: 'd'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:UniClipboard',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath:
          'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\UniClipboard_UniClipboard',
      }),
    ]);
  });

  it('keeps Orca out of LocalSystem when WinGet omits its scope', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'StablyAI.Orca',
      displayName: 'Orca',
      publisher: 'StablyAI',
      version: '1.4.242',
      architecture: 'x64',
      installerSha256: '9D3E8639CAACB61C3AF2510A39069016E1A744D7425A146186A050E5978224EF',
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL_PRODUCT:{2B325EC9-0ED1-575F-AD70-E08307AEE879}:Orca',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string; silentArgs: string; uninstallCommand: string };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(profile.installer.silentArgs).toBe('/S');
    expect(profile.installer.uninstallCommand).toBe(
      'REGISTRY_UNINSTALL_PRODUCT:{2B325EC9-0ED1-575F-AD70-E08307AEE879}:Orca'
    );
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath:
          'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\StablyAI_Orca',
      }),
    ]);
  });

  it('keeps Android Apps Manager out of LocalSystem when WinGet omits its scope', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'SIMSDEV.AndroidAppsManager',
      displayName: 'Android Apps Manager',
      publisher: 'SIMSDEV',
      version: '0.1.0',
      architecture: 'x64',
      installerSha256: 'c'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:Android Apps Manager',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath:
          'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\SIMSDEV_AndroidAppsManager',
      }),
    ]);
  });

  it('normalizes GreenTunnel to the vendor user scope and preserves exact removal identity', () => {
    const uninstallCommand = 'REGISTRY_UNINSTALL_KEY:ba1bb1f3-0069-5c64-9a11-479ebc0471d9:GreenTunnel';
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'SadeghHayeri.GreenTunnel', displayName: 'GreenTunnel',
      publisher: 'SadeghHayeri', version: '3.0.5', architecture: 'x86',
      installerSha256: '77CD4E08ABF2E7A0FC235821AE49BBFDD032616A9A0407902F907C96547D2659',
      installerType: 'nullsoft', silentSwitches: '/S', uninstallCommand,
      installScope: 'machine', detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    expect(normalized.identity.profile.installer).toMatchObject({ installScope: 'user' });
    expect(normalized.detectionRules).toEqual([expect.objectContaining({
      keyPath: 'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\SadeghHayeri_GreenTunnel',
    })]);
  });

  it('keeps WowUp Beta out of LocalSystem when WinGet omits its scope', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'WowUp.Wowup.Beta',
      displayName: 'WowUp',
      publisher: 'WowUp',
      version: '2.21.0-beta.6',
      architecture: 'x64',
      installerSha256: 'c'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand:
        'REGISTRY_UNINSTALL_PRODUCT:{B31CA559-50E4-54D8-A458-330E72A28314}:WowUp',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath: 'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\WowUp_Wowup_Beta',
      }),
    ]);
  });

  it('keeps Switchbar out of LocalSystem when WinGet omits its scope', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'WebCatalogLtd.Switchbar',
      displayName: 'Switchbar',
      publisher: 'WebCatalog Ltd',
      version: '32.6.0',
      architecture: 'x86',
      installerSha256: 'c'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand:
        'REGISTRY_UNINSTALL_PRODUCT:{B130AB35-9C9C-5FEC-A754-546F900521F2}:Switchbar',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath:
          'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\WebCatalogLtd_Switchbar',
      }),
    ]);
  });

  it('keeps Somiibo out of LocalSystem when WinGet omits its scope', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'ITWCreativeWorks.Somiibo',
      displayName: 'Somiibo',
      publisher: 'ITWCreativeWorks',
      version: '1.2.32',
      architecture: 'x64',
      installerSha256: '3'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:Somiibo',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath:
          'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\ITWCreativeWorks_Somiibo',
      }),
    ]);
  });

  it('keeps SeqLens out of LocalSystem when WinGet omits its scope', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'SeqLens.SeqLens',
      displayName: 'SeqLens',
      publisher: 'SeqLens',
      version: '26.13.1',
      architecture: 'x64',
      installerSha256: 'd'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand:
        'REGISTRY_UNINSTALL_PRODUCT:{30843803-C83D-591B-931A-DD9E4FBAA77C}:SeqLens',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath: 'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\SeqLens_SeqLens',
      }),
    ]);
  });

  it('keeps SeaMeet Snap Recorder out of LocalSystem when WinGet omits its scope', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'SeasaltAI.SeaMeetSnapRecorder',
      displayName: 'SeaMeet Snap Recorder',
      publisher: 'SeasaltAI',
      version: '3.6.2',
      architecture: 'x64',
      installerSha256: 'e'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand:
        'REGISTRY_UNINSTALL_PRODUCT:5fd06921-7b39-5610-a9f4-36171cefce37:SeaMeet Snap Recorder',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath:
          'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\SeasaltAI_SeaMeetSnapRecorder',
      }),
    ]);
  });

  it('keeps Zoho Mail out of LocalSystem while retaining its machine-labelled installer', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Zoho.Mail',
      displayName: 'Zoho Mail - Desktop',
      publisher: 'Zoho',
      version: '1.10.3',
      architecture: 'x64',
      installerSha256: 'f'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand:
        'REGISTRY_UNINSTALL_PRODUCT:{435BDA16-99FD-51D0-938D-C156968A2AA4}:Zoho Mail - Desktop',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath: 'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\Zoho_Mail',
      }),
    ]);
  });

  it('keeps BarryCarlyon Extension Tools out of LocalSystem while retaining its machine-labelled installer', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'BarryCarlyon.BarryCarlyonExtensionTools',
      displayName: 'BarryCarlyon Extension Tools',
      publisher: 'BarryCarlyon',
      version: '1.4.0',
      architecture: 'x64',
      installerSha256: 'a'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:BarryCarlyon Extension Tools',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath:
          'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\BarryCarlyon_BarryCarlyonExtensionTools',
      }),
    ]);
  });

  it('keeps FightPlanner out of LocalSystem while retaining its machine-labelled installer', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'ShatteredChaos.FightPlanner',
      displayName: 'FightPlanner',
      publisher: 'ShatteredChaos',
      version: '3.3.33',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:FightPlanner',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath: 'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\ShatteredChaos_FightPlanner',
      }),
    ]);
  });

  it('keeps Brity Meeting out of LocalSystem when WinGet omits its scope', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'SamsungSDS.BrityMeeting',
      displayName: 'Brity Meeting',
      publisher: 'SamsungSDS',
      version: '2.7.26.07281',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '-s',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:SamsungBrityMeeting:Brity Meeting',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath:
          'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\SamsungSDS_BrityMeeting',
      }),
    ]);
  });

  it('binds MiKTeX to its documented unattended integrated setup lifecycle', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'MiKTeX.MiKTeX',
      displayName: 'MiKTeX',
      publisher: 'MiKTeX',
      version: '25.12',
      architecture: 'x64',
      installerSha256: 'c'.repeat(64),
      installerType: 'exe',
      silentSwitches: '--unattended --shared',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:MiKTeX:MiKTeX',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      psadtConfig: {
        reviewedExactUninstall?: {
          executablePath: string;
          arguments: string[];
          completionTimeoutMinutes: number;
        };
      };
    };

    expect(profile.psadtConfig.reviewedExactUninstall).toEqual({
      executablePath:
        '%ProgramFiles%\\MiKTeX\\miktex\\bin\\x64\\miktexsetup.exe',
      arguments: ['--quiet', '--shared=yes', 'uninstall'],
      completionTimeoutMinutes: 15,
    });
  });

  it('binds Logitech Presentation remote deployment to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Logitech.Presentation',
      displayName: 'Logitech Presentation',
      publisher: 'Logitech',
      version: '2.10.34',
      architecture: 'x86',
      installerSha256: 'b'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:LogiPresentation:Logitech Presentation',
      installScope: 'user',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
      psadtConfig: { reviewedInstallArgumentsOverride?: string };
    };

    expect(profile.installer.installScope).toBe('machine');
    expect(profile.psadtConfig.reviewedInstallArgumentsOverride).toBe('/S /U:0 /A:0');
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\Logitech_Presentation',
      }),
    ]);
  });

  it('binds WatchBP Analyzer elevation handling to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Microlife.WatchBPAnalyzer',
      displayName: 'WatchBP Analyzer',
      publisher: 'Microlife',
      version: '1.7.3.1',
      architecture: 'x64',
      installerSha256: 'a'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:WatchBP Analyzer:WatchBP Analyzer',
      installScope: 'user',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string; silentArgs: string };
    };

    expect(profile.installer.installScope).toBe('machine');
    expect(profile.installer.silentArgs).toBe('/S');
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\Microlife_WatchBPAnalyzer',
      }),
    ]);
  });

  it('binds ReceitanetBX silent removal to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'ReceitaFederaldoBrasil.ReceitanetBX',
      displayName: 'Receitanet BX',
      publisher: 'Receita Federal do Brasil',
      version: '1.10.0',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/mode silent',
      uninstallCommand:
        'REGISTRY_UNINSTALL_KEY:EC016E3C-26D1-4DC8-9D8A-6AC06B3005A5:Receitanet BX',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      psadtConfig: { reviewedUninstallArguments?: string[] };
    };

    expect(profile.psadtConfig.reviewedUninstallArguments).toEqual(['/mode', 'silent']);
    expect(JSON.parse(normalized.psadtConfigJson).reviewedUninstallArguments)
      .toEqual(['/mode', 'silent']);
  });

  it('binds Logitech LGS to LocalSystem while retaining its catalog installer contract', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Logitech.LGS',
      displayName: 'Logitech Gaming Software',
      publisher: 'Logitech',
      version: '9.04.49',
      architecture: 'x64',
      installerSha256: 'c'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand:
        'REGISTRY_UNINSTALL_KEY:Logitech Gaming Software:Logitech Gaming Software',
      installScope: 'user',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string; silentArgs: string };
      psadtConfig: {
        reviewedInstallArgumentsOverride?: string;
        reviewedExactUninstall?: {
          executablePath: string;
          arguments: string[];
          completionTimeoutMinutes: number;
        };
      };
    };

    expect(profile.installer.installScope).toBe('machine');
    expect(profile.installer.silentArgs).toBe('/S');
    expect(profile.psadtConfig.reviewedInstallArgumentsOverride).toBeUndefined();
    expect(profile.psadtConfig.reviewedExactUninstall).toEqual({
      executablePath:
        '%ProgramFiles%\\Logitech Gaming Software\\uninstallhlpr.exe',
      arguments: [
        '/bitness=x64',
        '/silentmode=on',
        '/langid=ENU',
        '/downgrade=no',
        '/firstRun=yes',
        '/S',
      ],
      completionTimeoutMinutes: 5,
    });
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\Logitech_LGS',
      }),
    ]);
  });

  it('binds the reviewed Logitech G HUB lifecycle to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Logitech.GHUB',
      displayName: 'Logitech G HUB',
      publisher: 'Logitech',
      version: '2026.4.919028',
      architecture: 'x64',
      installerSha256: 'd'.repeat(64),
      installerType: 'exe',
      silentSwitches: '--silent',
      uninstallCommand: 'REGISTRY_UNINSTALL:Logitech G HUB',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      psadtConfig: {
        processesToClose: Array<{ name: string }>;
        reviewedInstallCompletionTimeoutMinutes?: number;
        reviewedExactUninstall?: {
          executablePath: string;
          arguments: string[];
          completionTimeoutMinutes: number;
        };
      };
    };

    expect(profile.psadtConfig.processesToClose.map(({ name }) => name)).toEqual([
      'lghub',
      'lghub_agent',
      'lghub_updater',
      'lghub_software_manager',
    ]);
    expect(profile.psadtConfig.reviewedInstallCompletionTimeoutMinutes).toBe(15);
    expect(profile.psadtConfig.reviewedExactUninstall).toEqual({
      executablePath: '%ProgramFiles%\\LGHUB\\lghub_updater.exe',
      arguments: ['--uninstall', '--full'],
      completionTimeoutMinutes: 10,
    });
  });

  it('binds the reviewed Autodesk Desktop Connector ODIS wait to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Autodesk.DesktopConnector',
      displayName: 'Autodesk Desktop Connector',
      publisher: 'Autodesk',
      version: '2027.2.0.85',
      architecture: 'x64',
      installerSha256: 'f'.repeat(64),
      installerType: 'exe',
      silentSwitches: '--quiet',
      uninstallCommand:
        'REGISTRY_UNINSTALL_PRODUCT:{0D3EBA46-5179-3ECC-9E63-8A0221EBFA9F}:Autodesk Desktop Connector',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { uninstallCommand: string };
      psadtConfig: {
        processesToClose: Array<{ name: string }>;
        reviewedInstallCompletionTimeoutMinutes?: number;
      };
    };

    expect(profile.psadtConfig.processesToClose.map(({ name }) => name)).toEqual([
      'DesktopConnector.Applications.Tray',
    ]);
    expect(profile.psadtConfig.reviewedInstallCompletionTimeoutMinutes).toBe(15);
    expect(profile.installer.uninstallCommand).toContain(
      '{0D3EBA46-5179-3ECC-9E63-8A0221EBFA9F}'
    );
  });

  it('binds the bounded darktable installer wait to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'darktable.darktable',
      displayName: 'darktable',
      publisher: 'darktable',
      version: '5.6.0',
      architecture: 'x64',
      installerSha256: 'e'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:darktable:darktable',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { silentArgs: string; uninstallCommand: string };
      psadtConfig: { reviewedInstallCompletionTimeoutMinutes?: number };
    };

    expect(profile.psadtConfig.reviewedInstallCompletionTimeoutMinutes).toBe(15);
    expect(profile.installer.silentArgs).toBe('/S');
    expect(profile.installer.uninstallCommand).toBe(
      'REGISTRY_UNINSTALL_KEY:darktable:darktable'
    );
  });

  it('binds the bounded ARES Commander installer wait to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Graebert.AresCommander.2022',
      displayName: 'ARES Commander 2022',
      publisher: 'Graebert',
      version: '21.3.4329',
      architecture: 'x64',
      installerSha256: '4'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/silent',
      uninstallCommand: 'REGISTRY_UNINSTALL:ARES Commander 2022',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const expectedConfig = { reviewedInstallCompletionTimeoutMinutes: 15 };
    const profile = normalized.identity.profile as {
      installer: { silentArgs: string; uninstallCommand: string };
      psadtConfig: typeof expectedConfig;
    };

    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject(expectedConfig);
    expect(profile.psadtConfig).toMatchObject(expectedConfig);
    expect(profile.installer.silentArgs).toBe('/silent');
    expect(profile.installer.uninstallCommand).toBe(
      'REGISTRY_UNINSTALL:ARES Commander 2022'
    );
  });

  it('binds MaxTo user scope and its bounded Velopack wait to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Domino.MaxTo',
      displayName: 'MaxTo',
      publisher: 'Domino',
      version: '3.0.1',
      architecture: 'x64',
      installerSha256: '6'.repeat(64),
      installerType: 'exe',
      silentSwitches: '--silent',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:MaxTo:MaxTo',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string; silentArgs: string };
      psadtConfig: { reviewedInstallCompletionTimeoutMinutes?: number };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(profile.installer.silentArgs).toBe('--silent');
    expect(profile.psadtConfig.reviewedInstallCompletionTimeoutMinutes).toBe(15);
  });

  it('binds Notesnook user scope to customer and QA packaging without changing its vendor commands', () => {
    const uninstallCommand =
      'REGISTRY_UNINSTALL_PRODUCT:{A05A6719-4910-5E6C-A2AA-9AF71CD1063B}:Notesnook';
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Streetwriters.Notesnook',
      displayName: 'Notesnook',
      publisher: 'Streetwriters',
      version: '3.4.5',
      architecture: 'x64',
      installerSha256: '1C487EAB412C101D6F82D3E1718BB3D9CF13508A664ABDDD8CA7247A594DC6FA',
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand,
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: {
        installScope: string;
        silentArgs: string;
        uninstallCommand: string;
      };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(profile.installer.silentArgs).toBe('/S');
    expect(profile.installer.uninstallCommand).toBe(uninstallCommand);
  });

  it('keeps GrokBot in the vendor-supported user context without changing its installer or removal identity', () => {
    const uninstallCommand = 'REGISTRY_UNINSTALL_PRODUCT:{8DB316BB-B3E2-5DD2-9554-ECCCB62BE362}:Grok Bot';
    const installerSha256 = 'BE14F2F2067D86334360F5D4F7C94515886EF795DF25645AA883D3983C4AB4AA';
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'xAI.GrokBot', displayName: 'Grok Bot', publisher: 'xAI',
      version: '0.71.2', architecture: 'x64', installerSha256,
      installerType: 'nullsoft', silentSwitches: '/S', uninstallCommand,
      installScope: 'machine', detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });

    expect(normalized.identity.profile).toMatchObject({ installer: {
      installScope: 'user', silentArgs: '/S', uninstallCommand, sha256: installerSha256,
    } });
  });

  it('keeps SJMCL in its supported user context while preserving the exact installer and registered removal identity', () => {
    const installerSha256 = 'D6673DA6AC1665110379F69B7DA8138506AB890AE7B6418DCE4636AA00AF619E';
    const uninstallCommand = 'REGISTRY_UNINSTALL:SJMCL';
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'SJMC.SJMCL', displayName: 'SJMCL', publisher: 'SJMCL',
      version: '1.3.2', architecture: 'x64', installerSha256,
      installerType: 'nullsoft', silentSwitches: '/S', uninstallCommand,
      installScope: 'machine', detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });

    expect(normalized.identity.profile).toMatchObject({ installer: {
      installScope: 'user', silentArgs: '/S', uninstallCommand, sha256: installerSha256,
    } });
  });

  it('uses the user context for scope-less tldraw NSIS packages without changing installer or removal identity', () => {
    const installerSha256 = '348170429F89291367A437A74CFACE9A06803EFA3E7A20016E615BB9DF55FCAB';
    const uninstallCommand = 'REGISTRY_UNINSTALL:tldraw offline';
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'tldraw.tldraw-offline', displayName: 'tldraw offline', publisher: 'tldraw.com',
      version: '1.22.0', architecture: 'x64', installerSha256,
      installerType: 'nullsoft', silentSwitches: '/S', uninstallCommand,
      installScope: 'machine', detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });

    expect(normalized.identity.profile.installer).toMatchObject({
      installScope: 'user', silentArgs: '/S', uninstallCommand, sha256: installerSha256,
    });
  });

  it('normalizes T3 Code to one user profile while preserving installer and removal identity', () => {
    const installerSha256 = '8CFF5C90FDC976C0BDEF86074A8CDE9C3784AF8DE2091759514CD9F8F1457405';
    const uninstallCommand = 'REGISTRY_UNINSTALL_PRODUCT:{E9197887-EFB3-55E0-985E-D6D3B5DD594A}:T3 Code';
    const input = {
      wingetId: 'T3Tools.T3Code', displayName: 'T3 Code', publisher: 'T3Tools',
      version: '0.1.6', architecture: 'x64', installerSha256,
      installerType: 'nullsoft', silentSwitches: '/S', uninstallCommand,
      detectionRules: '[]', psadtConfig: JSON.stringify({ detectionRules: [] }),
    };
    const machine = normalizeQaWorkflowPackageInput({ ...input, installScope: 'machine' });
    const user = normalizeQaWorkflowPackageInput({ ...input, installScope: 'user' });
    expect(machine.identity.profile.installer).toMatchObject({
      installScope: 'user', sourceType: 'nullsoft', silentArgs: '/S',
      uninstallCommand, sha256: installerSha256,
    });
    expect(machine.identity.executionProfileSha256).toBe(user.identity.executionProfileSha256);
    expect(normalizeQaWorkflowPackageInput({
      ...input, wingetId: 'T3Tools.Other', installScope: 'machine',
    }).identity.profile.installer.installScope).toBe('machine');
  });

  it('uses Negative Encoder user context while preserving the machine-labelled installer bytes and removal identity', () => {
    const installerSha256 = '7F4F03C46C657352A96694C4220AE834000F0F80E0A6D6F013C5EC865BD33413';
    const uninstallCommand = 'REGISTRY_UNINSTALL:消极压制';
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'TedZyzsdy.NegativeEncoder', displayName: '消极压制', publisher: 'TedZyzsdy',
      version: '5.2.0', architecture: 'x64', installerSha256,
      installerType: 'nullsoft', silentSwitches: '/S', uninstallCommand,
      installScope: 'machine', detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });

    expect(normalized.identity.profile.installer).toMatchObject({
      installScope: 'user', silentArgs: '/S', uninstallCommand, sha256: installerSha256,
    });
  });

  it('binds WireSock CLI QA to the shared SDK registration adapter', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'NTKERNEL.WireSockVPNClientCLI', displayName: 'WireSock Secure Connect CLI', publisher: 'NTKERNEL',
      version: '3.6.1', architecture: 'x64',
      installerSha256: 'BDB676263FFFA4E36EC6B51155A8AFE2AC6D5680DC6D22008DE9C75C8F533ECC',
      installerType: 'exe', silentSwitches: '/S /NCRC', installScope: 'machine',
      uninstallCommand: 'REGISTRY_UNINSTALL:WireSock Secure Connect CLI',
      detectionRules: '[]', psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    expect(normalized.identity.profile).toMatchObject({
      psadtConfig: {
        reviewedRegistryUninstallDisplayName: 'WireSock Secure Connect SDK',
        reviewedPreferVisiblePrimaryUninstallRegistration: true,
      },
      installer: { sourceType: 'exe', silentArgs: '/S /NCRC', installScope: 'machine' },
    });
  });

  it('binds Philips QA to its exact NSIS identity while preserving user scope and ZIP metadata', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Philips.SmartControl', displayName: 'Smart Control', publisher: 'Philips',
      version: '7.2.0', architecture: 'x64',
      installerSha256: '82D3632C51CAB9819420F98B885B8499A526CB1A96DCE6893E90E9DE6D2F7E00',
      installerType: 'zip', nestedInstallerType: 'nullsoft',
      nestedInstallerPath: 'SmartControl Setup 7.2.0.exe',
      silentSwitches: '/S', installScope: 'user',
      uninstallCommand: 'REGISTRY_UNINSTALL_PRODUCT:{EAF31A0E-C98A-5E6E-9883-2A487A3337A1}:Smart Control',
      detectionRules: '[]', psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    expect(normalized.identity.profile).toMatchObject({ installer: {
      installScope: 'user', sourceType: 'zip', nestedInstallerType: 'nullsoft',
      nestedInstallerFiles: ['SmartControl Setup 7.2.0.exe'], silentArgs: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:eaf31a0e-c98a-5e6e-9883-2a487a3337a1:SmartControl',
    } });
  });

  it('binds DSH Desktop QA to the exact NSIS key used by customer packages', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'JustGenius-s.DSHDesktop',
      displayName: 'DSH-Decktop',
      publisher: 'JustGenius-s',
      version: '0.2.0',
      architecture: 'x64',
      installerSha256: 'D08A195070FBD32D0CE2282A129145E758BFE2A28A86C0FD6F2EB2B3C6BE20CA',
      installerType: 'nullsoft',
      silentSwitches: '/S /allusers',
      uninstallCommand:
        'REGISTRY_UNINSTALL_PRODUCT:{239D4E5C-394E-5607-BF11-8B5229505789}:DSH-Decktop',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: {
        installScope: string;
        silentArgs: string;
        uninstallCommand: string;
      };
    };

    expect(profile.installer.installScope).toBe('machine');
    expect(profile.installer.silentArgs).toBe('/S /allusers');
    expect(profile.installer.uninstallCommand).toBe(
      'REGISTRY_UNINSTALL_KEY:239d4e5c-394e-5607-bf11-8b5229505789:DSH-Desktop 0.2.0'
    );
  });

  it('binds tl;dv QA to the captured NSIS key while retaining its trusted installer profile', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'tldx.tldv', displayName: 'tl;dv', publisher: 'tldx',
      version: '3.0.264', architecture: 'x64',
      installerSha256: 'BB5007C2BF94F717428D5982CF739489CB0BD0CAFD1A193DA671304AD421B25C',
      installerType: 'nullsoft', installScope: 'machine',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL_PRODUCT:{D4EF7ABC-E624-5946-B915-B84166F8A4BF}:tl;dv',
      detectionRules: '[]', psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    expect(normalized.identity.profile.installer).toMatchObject({
      installScope: 'machine',
      sha256: 'BB5007C2BF94F717428D5982CF739489CB0BD0CAFD1A193DA671304AD421B25C',
      silentArgs: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:d4ef7abc-e624-5946-b915-b84166f8a4bf:tldv',
    });
  });

  it('binds Zermelo QA to the captured NSIS key while retaining its trusted installer profile', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'ZermeloSoftwareBV.ZermeloDesktop', displayName: 'Zermelo Desktop', publisher: 'Zermelo Software BV',
      version: '26.09.1', architecture: 'x64',
      installerSha256: 'A309EB1FFA17A3978C8F2C00A82E279B913434C5AF6C9FA29EB3AAAA75AD6264',
      installerType: 'nullsoft', installScope: 'machine',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:Zermelo Desktop',
      detectionRules: '[]', psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    expect(normalized.identity.profile.installer).toMatchObject({
      installScope: 'machine',
      sha256: 'A309EB1FFA17A3978C8F2C00A82E279B913434C5AF6C9FA29EB3AAAA75AD6264',
      silentArgs: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:Zermelo:Zermelo',
    });
  });

  it('binds RackSight QA to the captured NSIS key while retaining its trusted installer profile', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'AuthorityGate.RackSight', displayName: 'RackSight Desktop', publisher: 'AuthorityGate',
      version: '1.1.9', architecture: 'x64',
      installerSha256: 'A8C2BB553DB8C7BDE28C90E1587EA6F2992862C3B9E9AC696B23FDF9ACA2B2BA',
      installerType: 'nullsoft', installScope: 'machine',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:RackSight Desktop',
      detectionRules: '[]', psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    expect(normalized.identity.profile.installer).toMatchObject({
      installScope: 'machine',
      sha256: 'A8C2BB553DB8C7BDE28C90E1587EA6F2992862C3B9E9AC696B23FDF9ACA2B2BA',
      silentArgs: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:3961d0de-ceb1-54d7-a222-b94c8b534c40:RackSight',
    });
  });

  it('binds AirUSB QA to the captured Inno key while retaining its trusted installer profile', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'AirUSB.Client', displayName: 'AirUSB Client', publisher: 'AirUSB',
      version: '1.1.2', architecture: 'x64',
      installerSha256: '5498A354C08014A2094D354FA105723246AF79085463277208700695BAFA07C5',
      installerType: 'inno', installScope: 'machine',
      silentSwitches: '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-',
      uninstallCommand: 'REGISTRY_UNINSTALL:AirUSB Client',
      detectionRules: '[]', psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    expect(normalized.identity.profile.installer).toMatchObject({
      installScope: 'machine',
      sha256: '5498A354C08014A2094D354FA105723246AF79085463277208700695BAFA07C5',
      silentArgs: '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:{B7A2E3F1-4D8C-4B2A-9E6F-1A3C5D7E9B0F}_is1:Air USB',
    });
  });

  it('binds JS8Call-improved QA to the exact Inno key used by customer packages', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'JS8Call-improved.JS8Call-improved',
      displayName: 'JS8Call-improved',
      publisher: 'JS8Call-improved',
      version: '3.0.3',
      architecture: 'x64',
      installerSha256: 'AFFDFABB91D2AA59CB81D6859679CB19E09C18AC00EA1CE9AE0E2730A5A00285',
      installerType: 'inno',
      silentSwitches: '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-',
      uninstallCommand: 'REGISTRY_UNINSTALL:JS8Call-improved',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: {
        installScope: string;
        silentArgs: string;
        uninstallCommand: string;
      };
    };

    expect(profile.installer.installScope).toBe('machine');
    expect(profile.installer.silentArgs).toBe(
      '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-'
    );
    expect(profile.installer.uninstallCommand).toBe(
      'REGISTRY_UNINSTALL_KEY:{B5281957-28FD-4BAE-8D06-FC59898D850E}_is1:JS8Call 3.0.3'
    );
  });

  it('binds the bounded Retoolkit component wait to customer and QA packaging', () => {
    const silentSwitches =
      '/VERYSILENT /NORESTART /COMPONENTS="*android,*debuggers,*utilities,!network\\\\nmap"';
    const uninstallCommand =
      "REGISTRY_UNINSTALL_KEY:{BB46345D-F5E9-408E-AA39-64A5EDD92E30}_is1:Reverse Engineer's Toolkit (retoolkit)";
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'mentebinaria.retoolkit',
      displayName: "Reverse Engineer's Toolkit (retoolkit)",
      publisher: 'mentebinaria',
      version: '2023.05',
      architecture: 'x64',
      installerSha256: '1'.repeat(64),
      installerType: 'inno',
      silentSwitches,
      uninstallCommand,
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { silentArgs: string; uninstallCommand: string };
      psadtConfig: { reviewedInstallCompletionTimeoutMinutes?: number };
    };

    expect(profile.psadtConfig.reviewedInstallCompletionTimeoutMinutes).toBe(45);
    expect(profile.installer.silentArgs).toBe(silentSwitches);
    expect(profile.installer.uninstallCommand).toBe(uninstallCommand);
    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject({
      reviewedInstallCompletionTimeoutMinutes: 45,
    });
  });

  it('binds the bounded FlashPrint nested EXE wait to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Flashforge.FlashPrint',
      displayName: 'FlashPrint',
      publisher: 'Flashforge',
      version: '5.8.3',
      architecture: 'x64',
      installerSha256: 'a'.repeat(64),
      installerType: 'zip',
      nestedInstallerType: 'exe',
      nestedInstallerPath: 'FlashPrint 5_5.8.3_x64.exe',
      silentSwitches: '/exenoui /qb! REBOOT=ReallySuppress',
      uninstallCommand: 'REGISTRY_UNINSTALL:FlashPrint',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: {
        sourceType: string;
        nestedInstallerType: string;
        nestedInstallerFiles: string[];
      };
      psadtConfig: { reviewedInstallCompletionTimeoutMinutes?: number };
    };

    expect(profile.installer.sourceType).toBe('zip');
    expect(profile.installer.nestedInstallerType).toBe('exe');
    expect(profile.installer.nestedInstallerFiles).toEqual([
      'FlashPrint 5_5.8.3_x64.exe',
    ]);
    expect(profile.psadtConfig.reviewedInstallCompletionTimeoutMinutes).toBe(15);
  });

  it('binds Teradata silent archive removal to customer and QA package identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Teradata.TTUOdbc',
      displayName: 'Teradata ODBC Driver',
      publisher: 'Teradata Corporation',
      version: '20.00.38.00',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'zip',
      nestedInstallerType: 'exe',
      nestedInstallerPath: 'TeradataODBC\\TTUSuiteSilent.exe',
      silentSwitches:
        '/silent ALLARGS="{F075B63A-C629-41F8-BA56-33D9940F2000} 20.00 "ALL" ODBC"',
      uninstallCommand:
        'REGISTRY_UNINSTALL_PRODUCT:{F075B63A-C629-41F8-BA56-33D9940F2000}:Teradata ODBC Driver',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const expectedContract = {
      relativePath: 'TeradataODBC\\silent_uninstall.bat',
      arguments: ['ALL'],
      completionTimeoutMinutes: 15,
    };
    const profile = normalized.identity.profile as {
      psadtConfig: { reviewedArchiveUninstall?: typeof expectedContract };
    };

    expect(profile.psadtConfig.reviewedArchiveUninstall).toEqual(expectedContract);
    expect(JSON.parse(normalized.psadtConfigJson).reviewedArchiveUninstall).toEqual(
      expectedContract
    );
  });

  it('binds the bounded SEGGER installer wait to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Segger.EmbeddedStudioARM',
      displayName: 'SEGGER Embedded Studio for ARM',
      publisher: 'SEGGER',
      version: '8.28',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '--silent --accept-license',
      uninstallCommand: 'REGISTRY_UNINSTALL:SEGGER Embedded Studio for ARM',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { silentArgs: string; uninstallCommand: string };
      psadtConfig: { reviewedInstallCompletionTimeoutMinutes?: number };
    };

    expect(profile.psadtConfig.reviewedInstallCompletionTimeoutMinutes).toBe(15);
    expect(profile.installer.silentArgs).toBe('--silent --accept-license');
    expect(profile.installer.uninstallCommand).toBe(
      'REGISTRY_UNINSTALL:SEGGER Embedded Studio for ARM'
    );
  });

  it('binds the bounded Webroot MSI wait to the QA execution profile', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Webroot.SecureAnywhere',
      displayName: 'Webroot SecureAnywhere',
      publisher: 'Webroot',
      version: '9.0.45.63',
      architecture: 'x86',
      installerSha256: 'b'.repeat(64),
      installerType: 'msi',
      silentSwitches: '/qn /norestart ALLUSERS=1',
      uninstallCommand: 'REGISTRY_UNINSTALL:Webroot SecureAnywhere',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { sourceType: string; silentArgs: string };
      psadtConfig: {
        reviewedInstallArguments?: string[];
        reviewedInstallCompletionTimeoutMinutes?: number;
      };
    };

    expect(profile.installer.sourceType).toBe('msi');
    expect(profile.installer.silentArgs).toBe('/qn /norestart ALLUSERS=1');
    expect(profile.psadtConfig.reviewedInstallArguments).toEqual(['CMDLINE=SME,quiet']);
    expect(profile.psadtConfig.reviewedInstallCompletionTimeoutMinutes).toBe(30);
  });

  it('binds Egnyte\'s reboot-suppressed update contract to QA and customer packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Egnyte.EgnyteDesktopApp',
      displayName: 'Egnyte Desktop App',
      publisher: 'Egnyte',
      version: '4.5.1.201',
      architecture: 'x64',
      installerSha256: 'e'.repeat(64),
      installerType: 'msi',
      silentSwitches: '/quiet ALLUSERS=1',
      uninstallCommand: 'msiexec /x "{D205BFAE-B251-4EDF-B4DF-5ABF19F96B59}" /qn /norestart',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      psadtConfig: { reviewedInstallArguments?: string[] };
    };

    expect(profile.psadtConfig.reviewedInstallArguments).toEqual([
      'ED_UPDATE_ON_BOOT=1',
    ]);
    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject({
      reviewedInstallArguments: ['ED_UPDATE_ON_BOOT=1'],
    });
  });

  it('binds reviewed Wiris and Azure Monitor removal contracts to QA profiles', () => {
    const mathType = normalizeQaWorkflowPackageInput({
      wingetId: 'Wiris.MathType.7',
      displayName: 'MathType 7',
      publisher: 'Wiris',
      version: '7.12.2',
      architecture: 'x86',
      installerSha256: 'f'.repeat(64),
      installerType: 'exe',
      silentSwitches: '-Q',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:DSMT7:MathType 7',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const azureMonitor = normalizeQaWorkflowPackageInput({
      wingetId: 'Microsoft.AzureMonitorAgent',
      displayName: 'Azure Monitor Agent',
      publisher: 'Microsoft',
      version: '1.44.0.0',
      architecture: 'x64',
      installerSha256: 'a'.repeat(64),
      installerType: 'msi',
      silentSwitches: '/qn /norestart ALLUSERS=1',
      uninstallCommand:
        'msiexec /x "{C4F6939C-A3A2-4556-AEB6-889F720A8AB8}" /qn /norestart',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });

    expect(
      (mathType.identity.profile as {
        psadtConfig: { reviewedExactUninstall?: unknown };
      }).psadtConfig.reviewedExactUninstall
    ).toEqual({
      executablePath: '%ProgramFiles(x86)%\\MathType\\Setup.exe',
      arguments: ['-Q', '-R'],
      completionTimeoutMinutes: 5,
    });
    expect(
      (azureMonitor.identity.profile as {
        psadtConfig: { reviewedUninstallServiceNames?: string[] };
      }).psadtConfig.reviewedUninstallServiceNames
    ).toEqual(['AzureMonitorAgent']);
  });

  it('binds Logi Bolt to its exact /silent uninstaller', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Logitech.LogiBolt',
      displayName: 'Logi Bolt',
      publisher: 'Logitech',
      version: '1.2.6024.0',
      architecture: 'x64',
      installerSha256: '6'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/silent',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:LogiBolt:Logi Bolt',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });

    expect(
      (normalized.identity.profile as {
        psadtConfig: { reviewedExactUninstall?: unknown };
      }).psadtConfig.reviewedExactUninstall
    ).toEqual({
      executablePath: '%ProgramFiles%\\Logi\\LogiBolt\\LogiBoltUninstaller.exe',
      arguments: ['/silent'],
      completionTimeoutMinutes: 5,
    });
  });

  it('binds BlueJ to the documented explicit per-user MSI contract', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'BlueJTeam.BlueJ',
      displayName: 'BlueJ',
      publisher: 'BlueJTeam',
      version: '6.0.0',
      architecture: 'x64',
      installerSha256: '4'.repeat(64),
      installerType: 'msi',
      silentSwitches: '/qn /norestart ALLUSERS=2',
      uninstallCommand:
        'msiexec /x "{BAF3564F-5DE4-48AC-8CC4-260BFFD56D30}" /qn /norestart',
      installScope: 'user',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string; silentArgs: string };
      psadtConfig: { reviewedInstallArgumentsOverride?: string };
    };

    expect(profile.installer.installScope).toBe('user');
    expect(profile.installer.silentArgs).toBe('/qn /norestart ALLUSERS=2');
    expect(profile.psadtConfig.reviewedInstallArgumentsOverride).toBe(
      '/qn /norestart ALLUSERS=2 MSIINSTALLPERUSER=1 INSTALLDIR="%LOCALAPPDATA%\\Programs\\BlueJ"'
    );
  });

  it('binds TreeSize to administrative Inno mode', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'JAMSoftware.TreeSize',
      displayName: 'TreeSize',
      publisher: 'JAMSoftware',
      version: '9.8.2',
      architecture: 'x64',
      installerSha256: '3'.repeat(64),
      installerType: 'inno',
      silentSwitches: '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:TreeSize_is1:TreeSize',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
      psadtConfig: { reviewedInstallArgumentsOverride?: string };
    };

    expect(profile.installer.installScope).toBe('machine');
    expect(profile.psadtConfig.reviewedInstallArgumentsOverride).toBe(
      '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /ALLUSERS'
    );
  });

  it('binds WPS Office to the elevated managed deployment context', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Kingsoft.WPSOffice',
      displayName: 'WPS Office',
      publisher: 'Kingsoft',
      version: '12.2.0.23196',
      architecture: 'x86',
      installerSha256: '1'.repeat(64),
      installerType: 'exe',
      silentSwitches: '-S',
      uninstallCommand: 'REGISTRY_UNINSTALL_KEY:Kingsoft Office:WPS Office',
      installScope: 'user',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string; silentArgs: string };
      psadtConfig: { reviewedInstallArgumentsOverride?: string };
    };

    expect(profile.installer.installScope).toBe('machine');
    expect(profile.installer.silentArgs).toBe('-S');
    expect(profile.psadtConfig.reviewedInstallArgumentsOverride).toBeUndefined();
  });

  it('binds dotPeek to JetBrains documented silent removal mode', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'JetBrains.dotPeek',
      displayName: 'JetBrains dotPeek',
      publisher: 'JetBrains',
      version: '2026.2.1',
      architecture: 'x86',
      installerSha256: 'd'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/Silent=True /PerMachine=True',
      uninstallCommand:
        'REGISTRY_UNINSTALL_KEY:{90d6dc38-94fa-5eca-b0fc-228f2e524373}:JetBrains dotPeek 2026.2.1',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      psadtConfig: { reviewedUninstallArguments?: string[] };
    };

    expect(profile.psadtConfig.reviewedUninstallArguments).toEqual(['/Silent=True']);
  });

  it('binds the elevated NVM lifecycle to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'CoreyButler.NVMforWindows',
      displayName: 'NVM for Windows',
      publisher: 'CoreyButler',
      version: '1.2.2',
      architecture: 'x86',
      installerSha256: 'c'.repeat(64),
      installerType: 'inno',
      silentSwitches: '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-',
      uninstallCommand:
        'REGISTRY_UNINSTALL_KEY:40078385-F676-4C61-9A9C-F9028599D6D3_is1:NVM for Windows',
      installScope: 'user',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
      psadtConfig: { reviewedInstallArgumentsOverride?: string };
    };

    expect(profile.installer.installScope).toBe('machine');
    expect(profile.psadtConfig.reviewedInstallArgumentsOverride).toBe(
      '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /DIR="%ProgramFiles%\\nvm"'
    );
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath:
          'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\CoreyButler_NVMforWindows',
      }),
    ]);
  });

  it('binds the reviewed Google Chrome EXE ARP identity to customer packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Google.Chrome.EXE',
      displayName: 'Google Chrome (EXE)',
      publisher: 'Google',
      version: '151.0.7922.76',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/silent /install',
      uninstallCommand: 'REGISTRY_UNINSTALL:Google Chrome (EXE)',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      installer: { uninstallCommand: string };
    };

    expect(normalized.uninstallCommand).toBe('REGISTRY_UNINSTALL:Google Chrome');
    expect(profile.installer.uninstallCommand).toBe('REGISTRY_UNINSTALL:Google Chrome');
  });

  it('binds Maestro 2025 embedded-MSI identity to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'MaestroSoft.MaestroAarsoppgjoer.2025',
      displayName: 'Maestro Årsoppgjør 2025',
      publisher: 'MaestroSoft',
      version: '38.05.21',
      architecture: 'x86',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/s',
      uninstallCommand: 'REGISTRY_UNINSTALL:Maestro Årsoppgjør 2025',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const expected =
      'REGISTRY_UNINSTALL_PRODUCT:{20C36C0E-AF6D-4C46-AA1C-39080889BE9F}:Maestro Årsoppgjør 2025';
    const profile = normalized.identity.profile as {
      installer: { uninstallCommand: string };
    };

    expect(normalized.uninstallCommand).toBe(expected);
    expect(profile.installer.uninstallCommand).toBe(expected);
  });

  it('binds PTC Creo View Express to its published MSI identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'PTC.CreoView.Express',
      displayName: 'PTC Creo View Express',
      publisher: 'PTC',
      version: '20.0.0.0',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'zip',
      silentSwitches: '/v /quiet /norestart',
      uninstallCommand: 'REGISTRY_UNINSTALL:PTC Creo View Express',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const expected =
      'REGISTRY_UNINSTALL_PRODUCT:{6DE7DB1D-27F7-46A8-AE3A-D8C2BB62870B}:PTC Creo View Express';
    const profile = normalized.identity.profile as {
      installer: { uninstallCommand: string };
      psadtConfig: { reviewedInstallArgumentsOverride?: string };
    };

    expect(normalized.uninstallCommand).toBe(expected);
    expect(profile.installer.uninstallCommand).toBe(expected);
    expect(profile.psadtConfig.reviewedInstallArgumentsOverride).toBe(
      '/vADDLOCAL="ALL" /qn /norestart'
    );
  });

  it('binds the Visual Studio 2017 instance lifecycle to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Microsoft.VisualStudio.2017.Enterprise',
      displayName: 'Visual Studio Enterprise 2017',
      publisher: 'Microsoft',
      version: '15.9.70',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '--quiet --wait',
      uninstallCommand: 'REGISTRY_UNINSTALL:Visual Studio Enterprise 2017',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const expectedPath =
      '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2017\\Enterprise';
    const expectedConfig = {
      reviewedManagedInstallDirectory: expectedPath,
      reviewedManagedUninstall: {
        executablePath:
          '%ProgramFiles(x86)%\\Microsoft Visual Studio\\Installer\\setup.exe',
        arguments: [
          'uninstall',
          '--installPath',
          expectedPath,
          '--quiet',
          '--norestart',
        ],
        completionTimeoutMinutes: 40,
      },
    };
    const profile = normalized.identity.profile as {
      psadtConfig: typeof expectedConfig;
    };

    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject(expectedConfig);
    expect(profile.psadtConfig).toMatchObject(expectedConfig);
  });

  it('binds the Visual Studio 2019 instance lifecycle to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Microsoft.VisualStudio.2019.BuildTools',
      displayName: 'Visual Studio BuildTools 2019',
      publisher: 'Microsoft',
      version: '16.11.59',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '--quiet --wait --campaign "winget"',
      uninstallCommand: 'REGISTRY_UNINSTALL:Visual Studio BuildTools 2019',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const expectedPath =
      '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2019\\BuildTools';
    const expectedConfig = {
      reviewedInstallArguments: [
        `--installPath "${expectedPath}"`,
        '--add Microsoft.VisualStudio.Workload.MSBuildTools',
        '--norestart',
      ],
      reviewedManagedInstallDirectory: expectedPath,
      reviewedManagedUninstall: {
        executablePath:
          '%ProgramFiles(x86)%\\Microsoft Visual Studio\\Installer\\setup.exe',
        arguments: [
          'uninstall',
          '--installPath',
          expectedPath,
          '--quiet',
          '--norestart',
        ],
        completionTimeoutMinutes: 40,
      },
    };
    const profile = normalized.identity.profile as {
      psadtConfig: typeof expectedConfig;
    };

    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject(expectedConfig);
    expect(profile.psadtConfig).toMatchObject(expectedConfig);
  });

  it('binds Product Portal unattended removal into the exact QA profile', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'iZotope.ProductPortal', displayName: 'Product Portal', publisher: 'iZotope',
      version: '1.4.9', architecture: 'x64', installerType: 'exe',
      installerSha256: '29D08FA0A07C93EB81095D448271D0E64C6DDECF47115F1B0DD40091622062ED',
      silentSwitches: '--mode unattended', uninstallCommand: 'REGISTRY_UNINSTALL_KEY:Product Portal:Product Portal',
      installScope: 'machine', detectionRules: '[]', psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const expectedConfig = { reviewedUninstallArguments: ['--mode', 'unattended'] };
    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject(expectedConfig);
    expect(normalized.identity.profile).toMatchObject({ psadtConfig: expectedConfig });
  });

  it('binds PostgreSQL 16 to the bounded vendor removal lifecycle', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'PostgreSQL.PostgreSQL.16',
      displayName: 'PostgreSQL 16',
      publisher: 'PostgreSQL',
      version: '16.15-3',
      architecture: 'x64',
      installerSha256: '5AE62E39571AAD71256AC20F769C01B6415E5DBB69A76B44EC643A42037FE45D',
      installerType: 'exe',
      silentSwitches: '--mode unattended --unattendedmodeui none',
      uninstallCommand: 'REGISTRY_UNINSTALL:PostgreSQL 16',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const expectedConfig = {
      reviewedUninstallArguments: ['--mode', 'unattended', '--unattendedmodeui', 'none'],
      uninstallCompletionTimeoutMinutes: 15,
    };
    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject(expectedConfig);
    expect(normalized.identity.profile).toMatchObject({ psadtConfig: expectedConfig });
  });

  it('binds SSMS 21 Preview to the unattended Visual Studio Installer removal lifecycle', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Microsoft.SQLServerManagementStudio.21.Preview',
      displayName: 'Microsoft SQL Server Management Studio 21 Preview',
      publisher: 'Microsoft',
      version: '21.0.0',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '--quiet --norestart --wait',
      uninstallCommand:
        'REGISTRY_UNINSTALL:Microsoft SQL Server Management Studio 21 Preview',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const expectedConfig = {
      reviewedUninstallArguments: ['--quiet', '--norestart', '--noweb'],
      uninstallCompletionTimeoutMinutes: 15,
    };
    const profile = normalized.identity.profile as {
      psadtConfig: typeof expectedConfig;
    };

    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject(expectedConfig);
    expect(profile.psadtConfig).toMatchObject(expectedConfig);
  });

  it('binds the Tor Browser extracted-folder lifecycle to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'TorProject.TorBrowser',
      displayName: 'Tor Browser',
      publisher: 'Tor Project',
      version: '15.0.19',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:Tor Browser',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const expectedConfig = {
      reviewedManagedInstallDirectory: '%USERPROFILE%\\Desktop\\Tor Browser',
    };
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
      psadtConfig: typeof expectedConfig;
    };

    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject(expectedConfig);
    expect(profile.installer.installScope).toBe('user');
    expect(profile.psadtConfig).toMatchObject(expectedConfig);
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath: 'HKEY_CURRENT_USER\\SOFTWARE\\IntuneGet\\Apps\\TorProject_TorBrowser',
      }),
    ]);
  });

  it('binds Olive to its exact machine-wide non-ARP lifecycle for customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'OliveTeam.OliveVideoEditor',
      displayName: 'Olive Video Editor',
      publisher: 'Olive Team',
      version: '0.1.0',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'nullsoft',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:Olive Video Editor',
      installScope: 'user',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const expectedConfig = {
      reviewedManagedInstallDirectory: '%ProgramW6432%\\Olive',
      reviewedManagedInstallEvidenceFile:
        '%ProgramW6432%\\Olive\\olive-editor.exe',
      reviewedManagedInstallCompletionTimeoutMinutes: 5,
      reviewedManagedUninstall: {
        executablePath: '%ProgramW6432%\\Olive\\uninstall.exe',
        arguments: ['/S'],
        completionTimeoutMinutes: 5,
      },
    };
    const profile = normalized.identity.profile as {
      installer: { installScope: string };
      psadtConfig: typeof expectedConfig;
    };

    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject(expectedConfig);
    expect(profile.installer.installScope).toBe('machine');
    expect(profile.psadtConfig).toMatchObject(expectedConfig);
    expect(normalized.detectionRules).toEqual([
      expect.objectContaining({
        keyPath:
          'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\OliveTeam_OliveVideoEditor',
      }),
    ]);
  });

  it('binds the Visual Studio 2022 Build Tools x86 instance root to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Microsoft.VisualStudio.2022.BuildTools',
      displayName: 'Visual Studio BuildTools 2022',
      publisher: 'Microsoft',
      version: '17.14.37',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '--quiet --wait --campaign "winget"',
      uninstallCommand: 'REGISTRY_UNINSTALL:Visual Studio BuildTools 2022',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const expectedPath =
      '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2022\\BuildTools';
    const expectedConfig = {
      reviewedInstallArguments: [
        `--installPath "${expectedPath}"`,
        '--add Microsoft.VisualStudio.Workload.MSBuildTools',
        '--norestart',
      ],
      reviewedManagedInstallDirectory: expectedPath,
      reviewedManagedUninstall: {
        executablePath:
          '%ProgramFiles(x86)%\\Microsoft Visual Studio\\Installer\\setup.exe',
        arguments: [
          'uninstall',
          '--installPath',
          expectedPath,
          '--quiet',
          '--norestart',
        ],
        completionTimeoutMinutes: 40,
      },
    };
    const profile = normalized.identity.profile as {
      psadtConfig: typeof expectedConfig;
    };

    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject(expectedConfig);
    expect(profile.psadtConfig).toMatchObject(expectedConfig);
  });

  it('binds shared-runtime retention to both the normalized config and QA identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Microsoft.EdgeWebView2Runtime',
      displayName: 'Microsoft Edge WebView2 Runtime',
      publisher: 'Microsoft',
      version: '151.0.4129.78',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/silent /install',
      uninstallCommand: 'REGISTRY_UNINSTALL:Microsoft Edge WebView2 Runtime',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      psadtConfig: { preserveVendorInstallationOnUninstall?: boolean };
    };

    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject({
      preserveVendorInstallationOnUninstall: true,
    });
    expect(profile.psadtConfig.preserveVendorInstallationOnUninstall).toBe(true);
  });

  it('binds Surfshark visible-primary ARP selection to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Surfshark.Surfshark',
      displayName: 'Surfshark',
      publisher: 'Surfshark',
      version: '6.16.0.999',
      architecture: 'x64',
      installerSha256: 'd'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/quiet',
      uninstallCommand: 'REGISTRY_UNINSTALL:Surfshark',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      psadtConfig: {
        reviewedPreferVisiblePrimaryUninstallRegistration?: boolean;
      };
    };

    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject({
      reviewedPreferVisiblePrimaryUninstallRegistration: true,
    });
    expect(
      profile.psadtConfig.reviewedPreferVisiblePrimaryUninstallRegistration
    ).toBe(true);
  });

  it('binds iFun Screenshot exact captured-identity recovery to customer and QA packaging', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'IObit.iFunScreenshot',
      displayName: 'iFun Screenshot',
      publisher: 'IObit',
      version: '1.2.0.526',
      architecture: 'x86',
      installerSha256: 'e'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-',
      uninstallCommand:
        'REGISTRY_UNINSTALL_KEY:iFun Screenshot_is1:iFun Screenshot',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const profile = normalized.identity.profile as {
      psadtConfig: {
        reviewedRecoverCapturedUninstallByExactIdentity?: boolean;
      };
    };

    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject({
      reviewedRecoverCapturedUninstallByExactIdentity: true,
    });
    expect(
      profile.psadtConfig.reviewedRecoverCapturedUninstallByExactIdentity
    ).toBe(true);
  });

  it('binds reviewed .NET Framework registry evidence to the QA identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Microsoft.DotNet.Framework.Runtime',
      displayName: 'Microsoft .NET Framework Runtime 4.8.1',
      publisher: 'Microsoft',
      version: '4.8.1',
      architecture: 'x64',
      installerSha256: 'c'.repeat(64),
      installerType: 'exe',
      silentSwitches: '/passive /AcceptEULA /norestart',
      uninstallCommand:
        'REGISTRY_UNINSTALL:Microsoft .NET Framework Runtime 4.8.1',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const expectedEvidence = {
      keyPath: 'HKLM:\\SOFTWARE\\Microsoft\\NET Framework Setup\\NDP\\v4\\Full',
      valueName: 'Release',
      minimumDword: 533320,
    };
    const profile = normalized.identity.profile as {
      psadtConfig: {
        preserveVendorInstallationOnUninstall?: boolean;
        reviewedRegistryInstallEvidence?: typeof expectedEvidence;
      };
    };

    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject({
      preserveVendorInstallationOnUninstall: true,
      reviewedRegistryInstallEvidence: expectedEvidence,
    });
    expect(profile.psadtConfig.reviewedRegistryInstallEvidence).toEqual(
      expectedEvidence
    );
  });

  it('binds reviewed Windows App Runtime Appx evidence to the QA identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Microsoft.WindowsAppRuntime.1.8',
      displayName: 'Windows App Runtime 1.8',
      publisher: 'Microsoft',
      version: '1.8.9',
      architecture: 'x64',
      installerSha256: 'd'.repeat(64),
      installerType: 'exe',
      silentSwitches: '--quiet',
      uninstallCommand: 'REGISTRY_UNINSTALL:Windows App Runtime 1.8',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const expectedEvidence = {
      packageName: 'Microsoft.WindowsAppRuntime.1.8',
      publisherId: '8wekyb3d8bbwe',
      minimumVersion: '8000.879.2017.0',
    };
    const profile = normalized.identity.profile as {
      psadtConfig: {
        preserveVendorInstallationOnUninstall?: boolean;
        reviewedAppxInstallEvidence?: typeof expectedEvidence;
      };
    };

    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject({
      preserveVendorInstallationOnUninstall: true,
      reviewedAppxInstallEvidence: expectedEvidence,
    });
    expect(profile.psadtConfig.reviewedAppxInstallEvidence).toEqual(
      expectedEvidence
    );
  });

  it('binds reviewed Windows App Runtime 1.3 Appx evidence to the QA identity', () => {
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Microsoft.WindowsAppRuntime.1.3',
      displayName: 'Windows App Runtime',
      publisher: 'Microsoft',
      version: '1.3.3',
      architecture: 'x64',
      installerSha256: 'e'.repeat(64),
      installerType: 'exe',
      silentSwitches: '--quiet',
      uninstallCommand: 'REGISTRY_UNINSTALL:Windows App Runtime',
      installScope: 'machine',
      detectionRules: '[]',
      psadtConfig: JSON.stringify({ detectionRules: [] }),
    });
    const expectedEvidence = {
      packageName: 'Microsoft.WindowsAppRuntime.1.3',
      publisherId: '8wekyb3d8bbwe',
      minimumVersion: '3000.934.1904.0',
    };
    const profile = normalized.identity.profile as {
      psadtConfig: {
        preserveVendorInstallationOnUninstall?: boolean;
        reviewedAppxInstallEvidence?: typeof expectedEvidence;
      };
    };

    expect(JSON.parse(normalized.psadtConfigJson)).toMatchObject({
      preserveVendorInstallationOnUninstall: true,
      reviewedAppxInstallEvidence: expectedEvidence,
    });
    expect(profile.psadtConfig.reviewedAppxInstallEvidence).toEqual(
      expectedEvidence
    );
  });

  it('preserves PSADT detection rules when the top-level workflow list is unusable', () => {
    const fileRule = {
      type: 'file' as const,
      path: '%ProgramFiles%\\Cursor',
      fileOrFolderName: 'Cursor.exe',
      detectionType: 'exists' as const,
    };
    const normalized = normalizeQaWorkflowPackageInput({
      wingetId: 'Anysphere.Cursor',
      displayName: 'Cursor',
      publisher: 'Anysphere',
      version: '3.14.27',
      architecture: 'x64',
      installerSha256: 'b'.repeat(64),
      installerType: 'inno',
      silentSwitches: '/VERYSILENT',
      uninstallCommand: 'REGISTRY_UNINSTALL:Cursor',
      installScope: 'machine',
      detectionRules: '[{}]',
      psadtConfig: JSON.stringify({ detectionRules: [fileRule] }),
    });

    expect(normalized.detectionRules).toEqual([fileRule]);
    expect(JSON.parse(normalized.psadtConfigJson).detectionRules).toEqual([fileRule]);
  });
});

describe('current catalog QA package validation', () => {
  function candidateFromIdentity(identity: ReturnType<typeof buildQaPackageIdentity>) {
    const profile = identity.profile as {
      app: { wingetId: string; version: string; architecture: string };
      installer: { sha256: string };
    };
    return {
      testConfig: {
        profileKind: 'catalog-default',
        packageProfileCanonicalJson: identity.canonicalJson,
        packageProfileSha256: identity.packageProfileSha256,
      },
      candidatePackageProfileSha256: identity.packageProfileSha256,
      candidateWingetId: profile.app.wingetId,
      candidateVersion: profile.app.version,
      candidateArchitecture: profile.app.architecture,
      candidateInstallerSha256: profile.installer.sha256,
    };
  }

  function identityWithPackagerCommit(
    identity: ReturnType<typeof buildQaPackageIdentity>,
    packagerCommit: string
  ) {
    const profile = {
      ...identity.profile,
      toolchain: { ...QA_PSADT_TOOLCHAIN, packagerCommit },
    };
    const canonicalJson = canonicalQaJson(profile);
    const packageProfileSha256 = qaSha256(canonicalJson);
    return { ...identity, profile, canonicalJson, packageProfileSha256 };
  }

  function currentCandidate() {
    const identity = buildQaPackageIdentity(input);
    return {
      testConfig: {
        profileKind: 'catalog-default',
        packageProfileCanonicalJson: identity.canonicalJson,
        packageProfileSha256: identity.packageProfileSha256,
      },
      candidatePackageProfileSha256: identity.packageProfileSha256,
      candidateWingetId: input.wingetId,
      candidateVersion: input.version,
      candidateArchitecture: input.architecture,
      candidateInstallerSha256: input.installerSha256,
    };
  }

  it('accepts a fully current profile identity', () => {
    expect(validateCurrentQaPackageProfile(currentCandidate())).toMatchObject({
      valid: true,
    });
  });

  it('reuses an older catalog pass only when lifecycle behavior is unaffected', () => {
    const priorCommit = QA_COMPATIBLE_PASSED_PACKAGER_COMMITS.find(
      (commit) => commit !== QA_PSADT_TOOLCHAIN.packagerCommit
    );
    expect(priorCommit).toBeTruthy();
    const legacyIdentity = identityWithPackagerCommit(
      buildQaPackageIdentity(input),
      priorCommit!
    );

    expect(
      validateCompatiblePassedCatalogQaProfile(candidateFromIdentity(legacyIdentity))
    ).toMatchObject({ valid: true });
  });

  it('requires fresh archive identity evidence but preserves unrelated prior passes', () => {
    const archive = identityWithPackagerCommit(buildQaPackageIdentity({
      ...input, sourceInstallerType: 'zip', nestedInstallerType: 'exe',
      nestedInstallerFiles: ['setup.exe'],
    }), '6bdefc387d1402c71d30a6fbfcf850038f60f37a');
    expect(validateCompatiblePassedCatalogQaProfile(candidateFromIdentity(archive)))
      .toEqual({ valid: false, reason: 'compatible-archive-product-identity-changed' });
    const unaffected = identityWithPackagerCommit(buildQaPackageIdentity(input),
      '6bdefc387d1402c71d30a6fbfcf850038f60f37a');
    expect(validateCompatiblePassedCatalogQaProfile(candidateFromIdentity(unaffected)))
      .toMatchObject({ valid: true });
  });

  it('does not reuse a process lifecycle pass from before the lifecycle release', () => {
    const priorCommit = 'c1fe66c04b11f595bfaf4c9ca7cc1444186ea028';
    const legacyIdentity = identityWithPackagerCommit(
      buildQaPackageIdentity({
        ...input,
        psadtConfig: {
          ...DEFAULT_PSADT_CONFIG,
          processesToClose: [{ name: 'Example', description: 'Example' }],
        },
      }),
      priorCommit
    );

    expect(
      validateCompatiblePassedCatalogQaProfile(candidateFromIdentity(legacyIdentity))
    ).toEqual({ valid: false, reason: 'compatible-process-lifecycle-changed' });
  });

  it('reuses a process lifecycle pass through later unrelated releases', () => {
    const legacyIdentity = identityWithPackagerCommit(
      buildQaPackageIdentity({
        ...input,
        psadtConfig: {
          ...DEFAULT_PSADT_CONFIG,
          processesToClose: [{ name: 'Example', description: 'Example' }],
        },
      }),
      '66448ea49841c2c9f3ebf56e455ce8797e2b2abb'
    );

    expect(
      validateCompatiblePassedCatalogQaProfile(candidateFromIdentity(legacyIdentity))
    ).toMatchObject({ valid: true });
  });

  it('retests only a profile that exercises the zero-day deferral branch', () => {
    const legacyIdentity = identityWithPackagerCommit(
      buildQaPackageIdentity({
        ...input,
        psadtConfig: {
          ...DEFAULT_PSADT_CONFIG,
          allowDefer: true,
          deferDays: 0,
        },
      }),
      '430f817da1120f6a14f421b7016b628a06854aba'
    );

    expect(
      validateCompatiblePassedCatalogQaProfile(candidateFromIdentity(legacyIdentity))
    ).toEqual({ valid: false, reason: 'compatible-zero-day-deferral-changed' });
  });

  it('retests a prior profile that needs target-machine install-location expansion', () => {
    const legacyIdentity = identityWithPackagerCommit(
      buildQaPackageIdentity({
        ...input,
        silentArgs: '/S --installpath="%PROGRAMFILES(X86)%\\Contoso"',
      }),
      'fbb4aa2eed6cc545ec343373dd8947d04463a4a1'
    );

    expect(
      validateCompatiblePassedCatalogQaProfile(candidateFromIdentity(legacyIdentity))
    ).toEqual({
      valid: false,
      reason: 'compatible-install-location-expansion-changed',
    });
  });

  it('reuses the same deployment execution profile across an unrelated packager release', () => {
    const currentIdentity = buildQaPackageIdentity({
      ...input,
      profileKind: 'deployment-config',
      psadtConfig: {
        ...DEFAULT_PSADT_CONFIG,
        processesToClose: [{ name: 'Example', description: 'Example' }],
      },
    });
    const priorIdentity = identityWithPackagerCommit(
      currentIdentity,
      '66448ea49841c2c9f3ebf56e455ce8797e2b2abb'
    );

    expect(validateCompatiblePassedDeploymentQaProfile({
      prior: {
        testConfig: {
          profileKind: 'deployment-config',
          packageProfileCanonicalJson: priorIdentity.canonicalJson,
          packageProfileSha256: priorIdentity.packageProfileSha256,
        },
        candidatePackageProfileSha256: priorIdentity.packageProfileSha256,
        candidateWingetId: input.wingetId,
        candidateVersion: input.version,
        candidateArchitecture: input.architecture,
        candidateInstallerSha256: input.installerSha256,
      },
      currentCanonicalJson: currentIdentity.canonicalJson,
      currentPackageProfileSha256: currentIdentity.packageProfileSha256,
    })).toMatchObject({ valid: true });
  });

  it('does not reuse a different deployment execution profile', () => {
    const currentIdentity = buildQaPackageIdentity({
      ...input,
      profileKind: 'deployment-config',
      psadtConfig: { ...DEFAULT_PSADT_CONFIG, deployMode: 'Auto' },
    });
    const priorIdentity = identityWithPackagerCommit(
      buildQaPackageIdentity({ ...input, profileKind: 'deployment-config' }),
      '66448ea49841c2c9f3ebf56e455ce8797e2b2abb'
    );

    expect(validateCompatiblePassedDeploymentQaProfile({
      prior: {
        testConfig: {
          profileKind: 'deployment-config',
          packageProfileCanonicalJson: priorIdentity.canonicalJson,
          packageProfileSha256: priorIdentity.packageProfileSha256,
        },
        candidatePackageProfileSha256: priorIdentity.packageProfileSha256,
        candidateWingetId: input.wingetId,
        candidateVersion: input.version,
        candidateArchitecture: input.architecture,
        candidateInstallerSha256: input.installerSha256,
      },
      currentCanonicalJson: currentIdentity.canonicalJson,
      currentPackageProfileSha256: currentIdentity.packageProfileSha256,
    })).toEqual({ valid: false, reason: 'compatible-execution-profile-changed' });
  });

  it.each([
    ['7.0.1.0', '1cc5fb513cf3c23120f2b0741d66f11ee435d409'],
    ['6.12.2.0', '25849ac512c211e616c135149ef1e059db367ebc'],
  ])('rejects Okta Verify %s passes using the generic Burn uninstall command', (version, pin) => {
    const okta = {
      ...input, wingetId: 'Okta.OktaVerify', displayName: 'Okta Verify', version,
      sourceInstallerType: 'burn', silentArgs: '/q', uninstallCommand: 'REGISTRY_UNINSTALL:Okta Verify',
    };
    const catalog = identityWithPackagerCommit(buildQaPackageIdentity(okta), pin);
    expect(validateCompatiblePassedCatalogQaProfile(candidateFromIdentity(catalog)))
      .toEqual({ valid: false, reason: 'compatible-application-adapter-changed' });

    const deployment = { ...okta, profileKind: 'deployment-config' as const };
    const prior = candidateFromIdentity(identityWithPackagerCommit(buildQaPackageIdentity(deployment), pin));
    prior.testConfig.profileKind = deployment.profileKind;
    const psadtConfig = applyApplicationPackagingAdapter(okta.wingetId, okta.psadtConfig);
    expect(psadtConfig.reviewedBurnUninstallArguments).toEqual(['/uninstall', '/q']);
    const current = buildQaPackageIdentity({ ...deployment, psadtConfig });
    expect(validateCompatiblePassedDeploymentQaProfile({
      prior, currentCanonicalJson: current.canonicalJson,
      currentPackageProfileSha256: current.packageProfileSha256,
    })).toEqual({ valid: false, reason: 'compatible-execution-profile-changed' });
  });

  describe('bundled dependency compatibility', () => {
    const runtimePin = '43e161a5eb94d6b47a49baf8d7c4b458541fb8d7';
    const previousPin = '921077e6621e18106790698220833c360299c631';
    const dependency = {
      packageIdentifier: 'Microsoft.VCRedist.2015+.x64', version: '14.0', architecture: 'x64',
      installerUrl: 'https://example.com/runtime.exe', installerSha256: 'b'.repeat(64),
      installerType: 'exe', silentArgs: '/quiet', successCodes: [0], rebootCodes: [], fileName: 'runtime.exe',
      order: 1, depth: 1,
    } satisfies import('@/lib/winget-dependencies').PackagedWingetDependency;
    const runtime = {
      ...dependency, packageIdentifier: 'microsoft.WindowsAppRuntime.2', version: '2.0.1',
      installerType: 'portable', silentArgs: '--quiet', order: 2, fileName: 'app-runtime.exe',
      installerUrl: 'https://aka.ms/windowsappsdk/2.0/2.0.1/windowsappruntimeinstall-x64.exe',
      packageFamilyName: 'Microsoft.WindowsAppRuntime.2_8wekyb3d8bbwe',
    } as const;
    function check(packageDependencies: import('@/lib/winget-dependencies').PackagedWingetDependency[], pin = previousPin) {
      const identity = buildQaPackageIdentity({ ...input, packageDependencies });
      return validateCompatiblePassedCatalogQaProfile(candidateFromIdentity(identityWithPackagerCommit(identity, pin)));
    }

    it('keeps Windows App Runtime 2 passes only from its release onward', () => {
      expect(check([dependency, runtime])).toEqual({ valid: false, reason: 'compatible-windows-app-runtime-changed' });
      expect(check([dependency])).toMatchObject({ valid: true });
      expect(check([dependency, runtime], runtimePin)).toMatchObject({ valid: true });
      expect(check([dependency, runtime], QA_PSADT_TOOLCHAIN.packagerCommit)).toMatchObject({ valid: true });
    });

    it.each(['RProject.R', 'rPrOjEcT.r'])('requires fresh coverage for bundled %s', packageIdentifier => {
      const r = { ...dependency, packageIdentifier, installerType: 'inno', order: 2 } as const;
      expect(check([dependency, r], runtimePin)).toEqual({ valid: false, reason: 'compatible-rproject-dependency-changed' });
      expect(check([dependency, r], QA_PSADT_TOOLCHAIN.packagerCommit)).toMatchObject({ valid: true });
    });

    it('retains a plain package pass from the Windows App Runtime release', () => {
      expect(check([], runtimePin)).toMatchObject({ valid: true });
    });
  });

  describe('verified exit code compatibility', () => {
    const previousPin = '4b775c4f6e508f9c3323b1a7efd4777b126c95d4';
    const marker = generateRegistryMarkerDetectionRules(input.wingetId, input.version, 'machine');
    const file = {
      type: 'file', path: '%ProgramFiles%\\Example', fileOrFolderName: 'Example.exe', detectionType: 'exists',
    } as const;

    function check(config = {}, detectionRules = marker, pin = previousPin) {
      const identity = buildQaPackageIdentity({
        ...input, detectionRules, psadtConfig: { ...input.psadtConfig, ...config, detectionRules },
      });
      return validateCompatiblePassedCatalogQaProfile(candidateFromIdentity(identityWithPackagerCommit(identity, pin)));
    }

    it('requires fresh coverage for required restarts', () => {
      expect(check({ restartRequired: true })).toEqual({ valid: false, reason: 'compatible-required-restart-changed' });
    });

    it.each(['postInstallPowerShell', 'postUninstallPowerShell'])('requires fresh coverage for %s failures', field => {
      expect(check({ [field]: 'throw 1' })).toEqual({ valid: false, reason: 'compatible-hook-exit-code-changed' });
    });

    it.each([
      ['file', {}, [file]],
      ['mixed', {}, [...marker, file]],
      ['custom', { customDetection: true }, marker],
      ['uninstall', { uninstallRegistryDetection: true }, [uninstallDetectionRule(input.displayName, 'inno', undefined, input.version, 'machine')]],
      ['other registry key', {}, [{ ...marker[0], keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Example' }]],
    ] as const)('requires fresh coverage for %s detection', (_, config, rules) => {
      expect(check(config, [...rules])).toEqual({ valid: false, reason: 'compatible-detection-exit-code-changed' });
    });

    it('requires fresh coverage for reviewed installer timeouts', () => {
      expect(check({ reviewedInstallCompletionTimeoutMinutes: 10 }))
        .toEqual({ valid: false, reason: 'compatible-reviewed-install-exit-code-changed' });
    });

    it('retains passes without detection rules', () => {
      expect(check({}, [])).toMatchObject({ valid: true });
    });

    it.each([
      ['user scope', 'user', input.version],
      ['opaque version', 'machine', 'nightly'],
    ] as const)('retains marker passes with %s', (_, installScope, version) => {
      const detectionRules = generateRegistryMarkerDetectionRules(input.wingetId, version, installScope);
      const identity = buildQaPackageIdentity({
        ...input, installScope, version, detectionRules, psadtConfig: { ...input.psadtConfig, detectionRules },
      });
      const prior = candidateFromIdentity(identityWithPackagerCommit(identity, previousPin));
      expect(validateCompatiblePassedCatalogQaProfile(prior)).toMatchObject({ valid: true });
    });

    it('retains managed marker passes including a configured marker root', () => {
      expect(check()).toMatchObject({ valid: true });
      const registryMarkerPath = 'SOFTWARE\\Example\\Apps';
      expect(check({ registryMarkerPath }, generateRegistryMarkerDetectionRules(input.wingetId, input.version, 'machine', registryMarkerPath)))
        .toMatchObject({ valid: true });
    });

    it('accepts fresh coverage for changed profiles', () => {
      expect(check({ restartRequired: true, postInstallPowerShell: 'throw 1', reviewedInstallCompletionTimeoutMinutes: 10 },
        [file], QA_PSADT_TOOLCHAIN.packagerCommit)).toMatchObject({ valid: true });
    });
  });

  describe('machine provisioning and WebView2 compatibility', () => {
    const previousPin = 'c527fd9f8831bf6d6e5e101912b39f4358342e3e';
    function check(overrides: Partial<Parameters<typeof buildQaPackageIdentity>[0]>, pin = previousPin) {
      const identity = identityWithPackagerCommit(buildQaPackageIdentity({ ...input, ...overrides }), pin);
      return validateCompatiblePassedCatalogQaProfile(candidateFromIdentity(identity));
    }

    it.each(['msix', 'appx', 'msixbundle', 'appxbundle'])('checks direct and archived %s provisioning', type => {
      const direct = { sourceInstallerType: type };
      const archived = {
        sourceInstallerType: 'zip', nestedInstallerType: type.replace('bundle', ''),
        nestedInstallerFiles: ['payload/Setup.' + type.toUpperCase()],
      };
      for (const profile of [direct, archived]) {
        for (const installScope of ['machine', '', 'unknown']) {
          expect(check({ ...profile, installScope }))
            .toEqual({ valid: false, reason: 'compatible-msix-provisioning-changed' });
        }
        expect(check({ ...profile, installScope: 'User' })).toMatchObject({ valid: true });
        expect(check(profile, QA_PSADT_TOOLCHAIN.packagerCommit)).toMatchObject({ valid: true });
      }
    });

    it('uses the nested type only for ZIPs and does not infer it from the path', () => {
      expect(check({ sourceInstallerType: 'exe', nestedInstallerType: 'appx' })).toMatchObject({ valid: true });
      expect(check({ sourceInstallerType: 'zip', nestedInstallerType: 'exe', nestedInstallerFiles: ['setup.appx'] }))
        .toMatchObject({ valid: true });
      expect(check({ sourceInstallerType: 'zip', nestedInstallerType: 'msix' }))
        .toEqual({ valid: false, reason: 'compatible-msix-provisioning-changed' });
    });

    it('requires new coverage only for bundled non-user WebView2 installs', () => {
      const dependency = {
        packageIdentifier: 'Microsoft.VCRedist.2015+.x64', version: '1.0', architecture: 'x64',
        installerUrl: 'https://example.com/runtime.exe', installerSha256: 'b'.repeat(64),
        installerType: 'exe', silentArgs: '/quiet', successCodes: [0], rebootCodes: [], fileName: 'runtime.exe',
        order: 1, depth: 1,
      } satisfies import('@/lib/winget-dependencies').PackagedWingetDependency;
      const profile = { packageDependencies: [dependency, {
        ...dependency, packageIdentifier: 'microsoft.EdgeWebView2Runtime', order: 2, fileName: 'webview.exe',
      }] };
      for (const installScope of ['machine', '', 'unknown']) {
        expect(check({ ...profile, installScope }))
          .toEqual({ valid: false, reason: 'compatible-webview2-dependency-changed' });
      }
      expect(check({ ...profile, installScope: 'USER' })).toMatchObject({ valid: true });
      expect(check({ packageDependencies: [dependency] })).toMatchObject({ valid: true });
      expect(check(profile, QA_PSADT_TOOLCHAIN.packagerCommit)).toMatchObject({ valid: true });
    });
  });

  it('requires fresh coverage when HP gains VCLibs.14 but retains unchanged dependencies', () => {
    const pin = '804a9d58c3b7baad6282c01a524a837d979a6250';
    const hp = { ...input, wingetId: 'HP.SupportAssistant', version: '9.55.10.0' };
    const prior = identityWithPackagerCommit(buildQaPackageIdentity(hp), pin);
    const current = buildQaPackageIdentity({
      ...hp,
      packageDependencies: [{
        packageIdentifier: 'Microsoft.VCLibs.14', version: '14.0.33519.0', architecture: 'x64',
        installerUrl: 'https://github.com/microsoft/winget-cli/releases/download/v1.12.350/DesktopAppInstaller_Dependencies.zip',
        installerSha256: '906CAD3B2BE067D816B20EA4EB1DF541F8A23AC4A4AA9FED70CE675CD918E6A6',
        installerType: 'zip', nestedInstallerType: 'appx',
        nestedInstallerPath: 'x64/Microsoft.VCLibs.140.00_14.0.33519.0_x64.appx',
        silentArgs: '', successCodes: [0], rebootCodes: [], fileName: 'DesktopAppInstaller_Dependencies.zip',
        order: 1, depth: 1,
      }],
    });
    expect(compatiblePriorExecutionProfileReason(current.canonicalJson, pin, prior.packageProfileSha256))
      .toBe('compatible-execution-profile-changed');
    expect(compatiblePriorExecutionProfileReason(buildQaPackageIdentity(hp).canonicalJson, pin, prior.packageProfileSha256))
      .toBeNull();
  });

  it('rejects prior Azure Data Studio passes without the launch override', () => {
    const prior = (overrides: Partial<Parameters<typeof buildQaPackageIdentity>[0]>) =>
      validateCompatiblePassedCatalogQaProfile(candidateFromIdentity(identityWithPackagerCommit(
        buildQaPackageIdentity({ ...input, ...overrides }), '804a9d58c3b7baad6282c01a524a837d979a6250'
      )));
    const wingetId = 'Microsoft.Azure.DataStudio';
    expect(prior({ wingetId })).toEqual({ valid: false, reason: 'compatible-application-adapter-changed' });
    expect(prior({ wingetId, psadtConfig: applyApplicationPackagingAdapter(wingetId, input.psadtConfig) }))
      .toMatchObject({ valid: true });
    expect(prior({})).toMatchObject({ valid: true });
  });

  it('does not reuse an older pass when the current app adapter adds behavior', () => {
    const priorCommit = QA_COMPATIBLE_PASSED_PACKAGER_COMMITS.find(
      (commit) => commit !== QA_PSADT_TOOLCHAIN.packagerCommit
    )!;
    const legacyIdentity = identityWithPackagerCommit(
      buildQaPackageIdentity({
        ...input,
        wingetId: 'Elgato.CameraHub',
      }),
      priorCommit
    );

    expect(
      validateCompatiblePassedCatalogQaProfile(candidateFromIdentity(legacyIdentity))
    ).toEqual({ valid: false, reason: 'compatible-application-adapter-changed' });
  });

  it.each(['Wacom.WacomTabletDriver', 'Example.App'])('scopes Wacom release compatibility to %s', (wingetId) => {
    const legacyIdentity = identityWithPackagerCommit(
      buildQaPackageIdentity({ ...input, wingetId }),
      '60395492a3d51b2ff6f14b50ed7cd0c7f558be70'
    );
    const candidate = { ...candidateFromIdentity(legacyIdentity), candidateWingetId: wingetId };
    expect(validateCompatiblePassedCatalogQaProfile(candidate)).toMatchObject(
      wingetId === 'Wacom.WacomTabletDriver'
        ? { valid: false, reason: 'compatible-application-adapter-changed' }
        : { valid: true }
    );
  });

  it('rejects a prior-release ZDisk name-only profile instead of reusing a pass', () => {
    const legacyIdentity = identityWithPackagerCommit(buildQaPackageIdentity({ ...input, wingetId: 'YushengBeep.ZDiskCleanerPro', uninstallCommand: 'REGISTRY_UNINSTALL:ZDiskCleaner Pro' }), 'bc329cb8bfafd8d2af940bdc9f8ccf044ac15146');
    expect(validateCompatiblePassedCatalogQaProfile(candidateFromIdentity(legacyIdentity))).toMatchObject({ valid: false, reason: 'compatible-uninstall-identity-changed' });
  });

  it.each([
    ['REGISTRY_UNINSTALL:Zermelo Desktop', false],
    ['REGISTRY_UNINSTALL_KEY:Zermelo:Zermelo', true],
  ])('checks prior catalog uninstall identity %s before reusing a pass', (uninstallCommand, valid) => {
    const legacyIdentity = identityWithPackagerCommit(
      buildQaPackageIdentity({
        ...input,
        wingetId: 'ZermeloSoftwareBV.ZermeloDesktop',
        uninstallCommand,
      }),
      'bc329cb8bfafd8d2af940bdc9f8ccf044ac15146'
    );
    expect(validateCompatiblePassedCatalogQaProfile(candidateFromIdentity(legacyIdentity)))
      .toMatchObject(valid ? { valid: true } : {
        valid: false, reason: 'compatible-uninstall-identity-changed',
      });
  });

  it('reuses an adapted pass when a later release leaves its behavior unchanged', () => {
    const legacyIdentity = identityWithPackagerCommit(
      buildQaPackageIdentity({
        ...input,
        wingetId: 'Google.GoogleDrive',
        psadtConfig: applyApplicationPackagingAdapter(
          'Google.GoogleDrive',
          DEFAULT_PSADT_CONFIG
        ),
      }),
      'ca77e52dc65a404eb81679c5188378bf4d69a692'
    );

    expect(
      validateCompatiblePassedCatalogQaProfile(candidateFromIdentity(legacyIdentity))
    ).toMatchObject({ valid: true });
  });

  it('normalizes case and whitespace on both sides of candidate bindings', () => {
    const identity = buildQaPackageIdentity(input);
    const profile = identity.profile as {
      app: Record<string, unknown>;
      installer: Record<string, unknown>;
    };
    const normalizedProfile = {
      ...profile,
      app: {
        ...profile.app,
        wingetId: ` ${input.wingetId.toUpperCase()} `,
        version: ` ${input.version} `,
        architecture: 'X64',
      },
      installer: {
        ...profile.installer,
        sha256: input.installerSha256.toLowerCase(),
      },
    };
    const canonicalJson = canonicalQaJson(normalizedProfile);
    const hash = qaSha256(canonicalJson);

    expect(
      validateCurrentQaPackageProfile({
        ...currentCandidate(),
        testConfig: {
          profileKind: 'catalog-default',
          packageProfileCanonicalJson: canonicalJson,
          packageProfileSha256: hash,
        },
        candidatePackageProfileSha256: hash.toLowerCase(),
        candidateWingetId: ` ${input.wingetId.toLowerCase()} `,
        candidateVersion: ` ${input.version} `,
        candidateArchitecture: ' x64 ',
        candidateInstallerSha256: ` ${input.installerSha256.toLowerCase()} `,
      })
    ).toMatchObject({ valid: true });
  });

  it('hashes the stored JSON bytes without re-serializing them', () => {
    const identity = buildQaPackageIdentity(input);
    const nonCanonicalJson = JSON.stringify(identity.profile);
    const hash = qaSha256(nonCanonicalJson);
    expect(
      validateCurrentQaPackageProfile({
        testConfig: {
          profileKind: 'catalog-default',
          packageProfileCanonicalJson: nonCanonicalJson,
          packageProfileSha256: hash,
        },
        candidatePackageProfileSha256: hash,
        candidateWingetId: input.wingetId,
        candidateVersion: input.version,
        candidateArchitecture: input.architecture,
        candidateInstallerSha256: input.installerSha256,
      })
    ).toMatchObject({ valid: true, packageProfileSha256: hash });
  });

  it.each([
    ['profileKind', 'wrong-profile-kind'],
    ['packageProfileCanonicalJson', 'canonical-json-missing'],
    ['packageProfileSha256', 'config-profile-sha-invalid'],
  ])('rejects an invalid %s', (field, reason) => {
    const candidate = currentCandidate();
    delete candidate.testConfig[field as keyof typeof candidate.testConfig];
    expect(validateCurrentQaPackageProfile(candidate)).toEqual({ valid: false, reason });
  });

  it('rejects malformed canonical JSON', () => {
    const candidate = currentCandidate();
    candidate.testConfig.packageProfileCanonicalJson = '{';
    expect(validateCurrentQaPackageProfile(candidate)).toEqual({
      valid: false,
      reason: 'canonical-json-invalid',
    });
  });

  it('rejects independent config and candidate hash mismatches', () => {
    const configMismatch = currentCandidate();
    configMismatch.testConfig.packageProfileSha256 = 'B'.repeat(64);
    expect(validateCurrentQaPackageProfile(configMismatch)).toEqual({
      valid: false,
      reason: 'config-profile-sha-mismatch',
    });

    const candidateMismatch = currentCandidate();
    candidateMismatch.candidatePackageProfileSha256 = 'B'.repeat(64);
    expect(validateCurrentQaPackageProfile(candidateMismatch)).toEqual({
      valid: false,
      reason: 'candidate-profile-sha-mismatch',
    });
  });

  it('accepts a current deployment-config profile', () => {
    const identity = buildQaPackageIdentity({ ...input, profileKind: 'deployment-config' });
    expect(
      validateCurrentQaPackageProfile({
        testConfig: {
          profileKind: 'deployment-config',
          packageProfileCanonicalJson: identity.canonicalJson,
          packageProfileSha256: identity.packageProfileSha256,
        },
        candidatePackageProfileSha256: identity.packageProfileSha256,
        candidateWingetId: input.wingetId,
        candidateVersion: input.version,
        candidateArchitecture: input.architecture,
        candidateInstallerSha256: input.installerSha256,
      })
    ).toMatchObject({ valid: true });
  });

  it('rejects a missing test config and an invalid candidate hash', () => {
    const candidate = currentCandidate();
    expect(
      validateCurrentQaPackageProfile({ ...candidate, testConfig: null })
    ).toEqual({ valid: false, reason: 'test-config-invalid' });
    expect(
      validateCurrentQaPackageProfile({
        ...candidate,
        candidatePackageProfileSha256: 'not-a-hash',
      })
    ).toEqual({ valid: false, reason: 'candidate-profile-sha-invalid' });
  });

  it.each([
    ['schemaVersion', QA_PACKAGE_PROFILE_SCHEMA_VERSION + 1, 'canonical-schema-version-mismatch'],
    ['testLevel', 'other', 'canonical-test-level-mismatch'],
    ['profileKind', 'deployment-config', 'canonical-profile-kind-mismatch'],
    ['toolchain', null, 'toolchain-missing'],
  ])('rejects canonical %s inconsistency', (field, value, reason) => {
    const identity = buildQaPackageIdentity(input);
    const profile = { ...identity.profile, [field]: value };
    const canonicalJson = canonicalQaJson(profile);
    const hash = qaSha256(canonicalJson);
    expect(
      validateCurrentQaPackageProfile({
        testConfig: {
          profileKind: 'catalog-default',
          packageProfileCanonicalJson: canonicalJson,
          packageProfileSha256: hash,
        },
        candidatePackageProfileSha256: hash,
        candidateWingetId: input.wingetId,
        candidateVersion: input.version,
        candidateArchitecture: input.architecture,
        candidateInstallerSha256: input.installerSha256,
      })
    ).toEqual({ valid: false, reason });
  });

  it.each([
    ['candidateWingetId', 'Different.App', 'candidate-winget-id-mismatch'],
    ['candidateVersion', '9.9.9', 'candidate-version-mismatch'],
    ['candidateArchitecture', 'x86', 'candidate-architecture-mismatch'],
    ['candidateInstallerSha256', 'B'.repeat(64), 'candidate-installer-sha-mismatch'],
  ])('binds %s to the canonical profile', (field, value, reason) => {
    const candidate = currentCandidate();
    candidate[field as keyof typeof candidate] = value as never;
    expect(validateCurrentQaPackageProfile(candidate)).toEqual({ valid: false, reason });
  });

  it.each(Object.keys(QA_PSADT_TOOLCHAIN))(
    'rejects a mismatch in toolchain field %s',
    (field) => {
      const identity = buildQaPackageIdentity(input);
      const profile = {
        ...identity.profile,
        toolchain: {
          ...QA_PSADT_TOOLCHAIN,
          [field]: 'stale-value',
        },
      };
      const canonicalJson = canonicalQaJson(profile);
      const hash = qaSha256(canonicalJson);
      expect(
        validateCurrentQaPackageProfile({
          testConfig: {
            profileKind: 'catalog-default',
            packageProfileCanonicalJson: canonicalJson,
            packageProfileSha256: hash,
          },
          candidatePackageProfileSha256: hash,
          candidateWingetId: input.wingetId,
          candidateVersion: input.version,
          candidateArchitecture: input.architecture,
          candidateInstallerSha256: input.installerSha256,
        })
      ).toEqual({ valid: false, reason: `toolchain-mismatch:${field}` });
    }
  );

  it.each([
    ['psadtConfigSha256', 'canonical-psadt-config-sha-mismatch'],
    ['detectionRulesSha256', 'canonical-detection-rules-sha-mismatch'],
  ])('rejects an inconsistent embedded %s', (field, reason) => {
    const identity = buildQaPackageIdentity(input);
    const profile = { ...identity.profile, [field]: 'B'.repeat(64) };
    const canonicalJson = canonicalQaJson(profile);
    const hash = qaSha256(canonicalJson);

    expect(
      validateCurrentQaPackageProfile({
        ...currentCandidate(),
        testConfig: {
          profileKind: 'catalog-default',
          packageProfileCanonicalJson: canonicalJson,
          packageProfileSha256: hash,
        },
        candidatePackageProfileSha256: hash,
      })
    ).toEqual({ valid: false, reason });
  });
});
