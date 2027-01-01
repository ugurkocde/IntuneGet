import { describe, expect, it } from 'vitest';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import { selectTrustedCatalogInstaller } from './catalog-installer-reconciliation';
import { generateInstallCommand, generateUninstallCommand } from '@/lib/detection-rules';
import {
  VISUAL_STUDIO_MANAGED_INSTALL_PATHS,
  applyApplicationPackagingAdapter,
  stripCallerReviewedInstallFields,
  hasReviewedApplicationInstallContract,
  resolveApplicationInstallScope,
  resolveApplicationInstallerSuccessCodes,
  resolveApplicationInstallerSelectionScope,
  resolveApplicationInstallerSelectionType,
  resolveApplicationUninstallCommand,
} from './packaging-adapters';

describe('LegendCTL registry capture identity', () => {
  it('binds only the LegendCTL catalog marker to the vendor registration', () => {
    const generated = generateUninstallCommand({
      architecture: 'x64', type: 'inno', url: 'https://example.com/setup.exe',
      sha256: 'a'.repeat(64), productCode: '{ZDUltimateLegend}_is1',
    }, 'LegendCTL');
    // Keep the existing pinned marker grammar; capture persists the exact key.
    expect(generated).toBe('REGISTRY_UNINSTALL:LegendCTL');
    expect(resolveApplicationUninstallCommand('EvilHumphrey.LegendCTL', generated))
      .toBe('REGISTRY_UNINSTALL:ZD Ultimate Legend Wrapper');
    for (const command of ['custom.exe /remove', 'REGISTRY_UNINSTALL:Other',
      'REGISTRY_UNINSTALL_KEY:Other:LegendCTL']) {
      expect(resolveApplicationUninstallCommand('EvilHumphrey.LegendCTL', command)).toBe(command);
    }
    expect(resolveApplicationUninstallCommand('Example.App', generated)).toBe(generated);
  });
});

describe('OneKey exact registry identity', () => {
  const expected = 'REGISTRY_UNINSTALL_KEY:c63242f1-2b62-5725-b853-31b79889ccf8:OneKey';

  it('maps only the generated OneKey identities to the vendor NSIS key', () => {
    for (const command of [
      'REGISTRY_UNINSTALL:OneKey Wallet',
      'REGISTRY_UNINSTALL_PRODUCT:{C63242F1-2B62-5725-B853-31B79889CCF8}:OneKey Wallet',
      expected,
    ]) {
      expect(resolveApplicationUninstallCommand(' OneKey.OneKey ', command)).toBe(expected);
    }
  });

  it('preserves custom identities and other applications', () => {
    for (const command of [
      'custom.exe /remove',
      'REGISTRY_UNINSTALL_PRODUCT:{00000000-0000-0000-0000-000000000000}:OneKey Wallet',
      'REGISTRY_UNINSTALL_KEY:other:OneKey Wallet',
    ]) {
      expect(resolveApplicationUninstallCommand('OneKey.OneKey', command)).toBe(command);
    }
    expect(resolveApplicationUninstallCommand('OneKey.Other', 'REGISTRY_UNINSTALL:OneKey Wallet'))
      .toBe('REGISTRY_UNINSTALL:OneKey Wallet');
  });
});

describe('application packaging adapters', () => {
  it('extends PowerToys uninstall completion while preserving caller settings', () => {
    const config = { ...DEFAULT_PSADT_CONFIG, deferDays: 3, restartRequired: true };
    expect(applyApplicationPackagingAdapter('Microsoft.PowerToys', config)).toMatchObject({
      uninstallCompletionTimeoutMinutes: 15,
      deferDays: 3,
      restartRequired: true,
    });
  });

  it.each(['FunRoutine.WorkFlowy', 'GarboMuffin.TurboWarp'])(
    'keeps %s per-user registration out of the SYSTEM profile',
    (wingetId) => {
      const uninstall = 'REGISTRY_UNINSTALL:Vendor Application';
      for (const id of [wingetId, ` ${wingetId.toLowerCase()} `]) {
        for (const scope of [undefined, 'machine', 'user'] as const) {
          expect(resolveApplicationInstallScope(id, scope)).toBe('user');
        }
        expect(resolveApplicationInstallerSelectionScope(id, 'machine')).toBe('machine');
        expect(resolveApplicationInstallerSelectionScope(id, 'user')).toBe('user');
        expect(resolveApplicationUninstallCommand(id, uninstall)).toBe(uninstall);
        const adapted = applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG);
        expect(adapted.reviewedInstallArguments).toEqual([]);
        expect(adapted.reviewedUninstallArguments).toEqual([]);
        expect(adapted.reviewedExactUninstall).toBeUndefined();
        expect(adapted.reviewedRecoverCapturedUninstallByExactIdentity).toBeUndefined();
        expect(applyApplicationPackagingAdapter(id, adapted)).toEqual(adapted);
      }
      expect(resolveApplicationInstallScope(`${wingetId}.Other`, 'machine')).toBe('machine');
    }
  );

  it('uses the profile-preserving Opera launcher only for the Opera Air identity', () => {
    for (const id of ['Opera.OperaAir', ' opera.operaair ']) {
      const adapted = applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG);
      expect(adapted.reviewedExactUninstall).toEqual({
        executablePath: '%ProgramFiles%\\Opera Air\\opera.exe',
        arguments: ['--uninstall', '--runimmediately', '--deleteuserprofile=0'],
        completionTimeoutMinutes: 5,
      });
      expect(adapted.processesToClose).toContainEqual({ name: 'opera', description: 'Opera Air browser' });
      expect(adapted.reviewedManagedInstallDirectory).toBeUndefined();
      expect(applyApplicationPackagingAdapter(id, adapted)).toEqual(adapted);
    }
    for (const id of ['Opera.OperaAir.Beta', 'Other.OperaAir']) {
      expect(applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG).reviewedExactUninstall).toBeUndefined();
    }
    expect(applyApplicationPackagingAdapter('Opera.OperaGX', DEFAULT_PSADT_CONFIG).reviewedExactUninstall?.executablePath)
      .toBe('%ProgramFiles%\\Opera GX\\opera.exe');
  });

  it('binds ZDisk to its observed exact NSIS key without changing custom identities', () => {
    const exact = 'REGISTRY_UNINSTALL_KEY:ZDiskCleanerPro:ZDiskCleanerPro';
    expect(resolveApplicationUninstallCommand(' YushengBeep.ZDiskCleanerPro ', 'REGISTRY_UNINSTALL:ZDiskCleaner Pro')).toBe(exact);
    for (const command of [exact, 'custom.exe /remove', 'REGISTRY_UNINSTALL:Other App', 'REGISTRY_UNINSTALL_KEY:other:ZDiskCleaner Pro']) {
      expect(resolveApplicationUninstallCommand('YushengBeep.ZDiskCleanerPro', command)).toBe(command);
    }
    expect(resolveApplicationUninstallCommand('YushengBeep.Other', 'REGISTRY_UNINSTALL:ZDiskCleaner Pro')).toBe('REGISTRY_UNINSTALL:ZDiskCleaner Pro');
  });
  it('adds documented silent removal only to the exact Bandizip identity', () => {
    for (const id of ['Bandisoft.Bandizip', ' bandisoft.bandizip ']) {
      const adapted = applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG);
      expect(adapted.reviewedUninstallArguments).toEqual(['/S']);
      expect(applyApplicationPackagingAdapter(id, adapted)).toEqual(adapted);
      expect(resolveApplicationUninstallCommand(id, 'REGISTRY_UNINSTALL_KEY:Bandizip:Bandizip')).toBe('REGISTRY_UNINSTALL_KEY:Bandizip:Bandizip');
    }
    for (const id of ['Bandisoft.Bandizip.MSE', 'Other.App']) {
      expect(applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG).reviewedUninstallArguments || []).toEqual([]);
    }
  });
  it('adds Mozilla silent removal to the curated Firefox ESR identity only', () => {
    expect(applyApplicationPackagingAdapter('IntuneGet.Curated.FirefoxESR', DEFAULT_PSADT_CONFIG).reviewedUninstallArguments).toEqual(['/S']);
    for (const id of ['IntuneGet.Curated.Chrome', 'Mozilla.Firefox.ESR']) {
      expect(applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG).reviewedUninstallArguments || []).toEqual([]);
    }
  });
  it('adds Mozilla silent removal only to the exact curated Firefox Stable identity', () => {
    for (const id of ['IntuneGet.Curated.Firefox', ' intuneget.curated.firefox ']) {
      const adapted = applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG);
      expect(adapted.reviewedUninstallArguments).toEqual(['/S']);
      expect(applyApplicationPackagingAdapter(id, adapted)).toEqual(adapted);
    }
    for (const id of ['Mozilla.Firefox', 'IntuneGet.Curated.FirefoxBeta', 'Other.Firefox']) {
      expect(applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG).reviewedUninstallArguments || []).toEqual([]);
    }
  });
  it('adds Mozilla silent removal only to the exact curated Thunderbird identity', () => {
    expect(applyApplicationPackagingAdapter('IntuneGet.Curated.Thunderbird', DEFAULT_PSADT_CONFIG).reviewedUninstallArguments).toEqual(['/S']);
    for (const id of ['Mozilla.Thunderbird', 'IntuneGet.Curated.ThunderbirdBeta']) {
      expect(applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG).reviewedUninstallArguments || []).toEqual([]);
    }
  });
  it('binds ZWCAD packaged removal only to the reviewed 2025 and 2026 editions', () => {
    for (const id of ['ZWSOFT.ZWCAD.2025', ' zwsoft.zwcad.2025 ', 'ZWSOFT.ZWCAD.2026', ' zwsoft.zwcad.2026 ']) {
      const adapted = applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG);
      expect(adapted.reviewedExactUninstall).toEqual({
        executablePath: '%PackageInstaller%', arguments: ['/q', '/u'], completionTimeoutMinutes: 10,
      });
      expect(applyApplicationPackagingAdapter(id, adapted)).toEqual(adapted);
    }
    for (const id of ['ZWSOFT.ZWCAD.2027', 'ZWSOFT.ZWCAD.Personal', 'ZWSOFT.ZWCAD.Mechanical.2026', 'ZWSOFT.NetworkLicenseManager', 'Other.App']) {
      expect(applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG).reviewedExactUninstall).toBeUndefined();
    }
  });
  it('binds only the reviewed Kiwix Electron identity and preserves custom commands', () => {
    const expected = 'REGISTRY_UNINSTALL_KEY:149170a6-d630-5e6f-a054-8c34dd8a32a2:Wikivoyage by Kiwix';
    expect(resolveApplicationUninstallCommand(' Kiwix.Wikivoyage.Electron ', 'REGISTRY_UNINSTALL:Wikivoyage by Kiwix Electron Edition')).toBe(expected);
    expect(resolveApplicationUninstallCommand('Kiwix.Wikivoyage.Electron', expected)).toBe(expected);
    expect(resolveApplicationUninstallCommand('Kiwix.Wikivoyage.Other', 'REGISTRY_UNINSTALL:Wikivoyage by Kiwix Electron Edition')).toBe('REGISTRY_UNINSTALL:Wikivoyage by Kiwix Electron Edition');
    expect(resolveApplicationUninstallCommand('Kiwix.Wikivoyage.Electron', 'custom.exe /remove')).toBe('custom.exe /remove');
  });
  it('adds unattended removal only to the exact Product Portal identity', () => {
    for (const id of ['iZotope.ProductPortal', ' izotope.productportal ']) {
      const adapted = applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG);
      expect(adapted.reviewedUninstallArguments).toEqual(['--mode', 'unattended']);
      expect(applyApplicationPackagingAdapter(id, adapted)).toEqual(adapted);
      expect(adapted.uninstallCompletionTimeoutMinutes).toBe(DEFAULT_PSADT_CONFIG.uninstallCompletionTimeoutMinutes);
    }
    expect(applyApplicationPackagingAdapter('iZotope.Other', DEFAULT_PSADT_CONFIG)
      .reviewedUninstallArguments).toEqual(DEFAULT_PSADT_CONFIG.reviewedUninstallArguments);
  });
  it('binds tl;dv to the captured exact NSIS key without changing custom commands', () => {
    const expected = 'REGISTRY_UNINSTALL_KEY:d4ef7abc-e624-5946-b915-b84166f8a4bf:tldv';
    expect(resolveApplicationUninstallCommand(' tldx.tldv ', 'REGISTRY_UNINSTALL:tl;dv')).toBe(expected);
    expect(resolveApplicationUninstallCommand('tldx.tldv', 'REGISTRY_UNINSTALL_PRODUCT:{D4EF7ABC-E624-5946-B915-B84166F8A4BF}:tl;dv')).toBe(expected);
    expect(resolveApplicationUninstallCommand('tldx.tldv', 'REGISTRY_UNINSTALL_KEY:other:tl;dv')).toBe('REGISTRY_UNINSTALL_KEY:other:tl;dv');
    expect(resolveApplicationUninstallCommand('tldx.tldv', expected)).toBe(expected);
    expect(resolveApplicationUninstallCommand('tldx.Other', 'REGISTRY_UNINSTALL:tl;dv')).toBe('REGISTRY_UNINSTALL:tl;dv');
    expect(resolveApplicationUninstallCommand('tldx.tldv', 'custom.exe /remove')).toBe('custom.exe /remove');
  });

  it('binds ZCode generated identities to its bare NSIS key and preserves custom commands', () => {
    const expected = 'REGISTRY_UNINSTALL_KEY:268ce9e6-a30b-5890-ad18-d4b3ebba5377:ZCode';
    for (const source of ['REGISTRY_UNINSTALL:Z Code', 'REGISTRY_UNINSTALL_PRODUCT:{268CE9E6-A30B-5890-AD18-D4B3EBBA5377}:Z Code', expected]) {
      expect(resolveApplicationUninstallCommand(' ZhipuAI.ZCode ', source)).toBe(expected);
    }
    for (const custom of ['custom.exe /remove', 'REGISTRY_UNINSTALL_PRODUCT:{00000000-0000-0000-0000-000000000000}:Z Code']) {
      expect(resolveApplicationUninstallCommand('ZhipuAI.ZCode', custom)).toBe(custom);
    }
    expect(resolveApplicationUninstallCommand('ZhipuAI.Other', 'REGISTRY_UNINSTALL:Z Code')).toBe('REGISTRY_UNINSTALL:Z Code');
  });

  it('binds Zermelo to the captured exact NSIS key without changing custom commands', () => {
    const expected = 'REGISTRY_UNINSTALL_KEY:Zermelo:Zermelo';
    expect(resolveApplicationUninstallCommand(' ZermeloSoftwareBV.ZermeloDesktop ', 'REGISTRY_UNINSTALL:Zermelo Desktop')).toBe(expected);
    expect(resolveApplicationUninstallCommand('ZermeloSoftwareBV.ZermeloDesktop', expected)).toBe(expected);
    expect(resolveApplicationUninstallCommand('ZermeloSoftwareBV.Other', 'REGISTRY_UNINSTALL:Zermelo Desktop')).toBe('REGISTRY_UNINSTALL:Zermelo Desktop');
    expect(resolveApplicationUninstallCommand('ZermeloSoftwareBV.ZermeloDesktop', 'custom.exe /remove')).toBe('custom.exe /remove');
  });

  it('binds RackSight to the captured exact NSIS key without changing custom commands', () => {
    const expected = 'REGISTRY_UNINSTALL_KEY:3961d0de-ceb1-54d7-a222-b94c8b534c40:RackSight';
    expect(resolveApplicationUninstallCommand(' AuthorityGate.RackSight ', 'REGISTRY_UNINSTALL:RackSight Desktop')).toBe(expected);
    expect(resolveApplicationUninstallCommand('AuthorityGate.RackSight', expected)).toBe(expected);
    expect(resolveApplicationUninstallCommand('AuthorityGate.Other', 'REGISTRY_UNINSTALL:RackSight Desktop')).toBe('REGISTRY_UNINSTALL:RackSight Desktop');
    expect(resolveApplicationUninstallCommand('AuthorityGate.RackSight', 'custom.exe /remove')).toBe('custom.exe /remove');
  });
  it('binds AirUSB to the captured exact Inno key without changing custom commands', () => {
    const expected = 'REGISTRY_UNINSTALL_KEY:{B7A2E3F1-4D8C-4B2A-9E6F-1A3C5D7E9B0F}_is1:Air USB';
    expect(resolveApplicationUninstallCommand(' AirUSB.Client ', 'REGISTRY_UNINSTALL:AirUSB Client')).toBe(expected);
    expect(resolveApplicationUninstallCommand('AirUSB.Client', expected)).toBe(expected);
    expect(resolveApplicationUninstallCommand('AirUSB.Other', 'REGISTRY_UNINSTALL:AirUSB Client')).toBe('REGISTRY_UNINSTALL:AirUSB Client');
    expect(resolveApplicationUninstallCommand('AirUSB.Client', 'custom.exe /remove')).toBe('custom.exe /remove');
  });
  it('requires WithSecure unattended removal only for its exact application identity', () => {
    expect(applyApplicationPackagingAdapter('WithSecure.ElementsAgent', DEFAULT_PSADT_CONFIG)
      .reviewedUninstallArguments).toEqual(['--silent']);
    expect(applyApplicationPackagingAdapter('WithSecure.Other', DEFAULT_PSADT_CONFIG)
      .reviewedUninstallArguments).toEqual(DEFAULT_PSADT_CONFIG.reviewedUninstallArguments);
  });
  it('attests Amazon Music as an argument-free unattended bootstrapper', () => {
    const adapted = applyApplicationPackagingAdapter(
      'Amazon.Music',
      { ...DEFAULT_PSADT_CONFIG }
    );
    expect(adapted.reviewedArgumentlessInstall).toBe(true);
    expect(adapted.uninstallCompletionTimeoutMinutes).toBe(15);
    expect(applyApplicationPackagingAdapter(
      'Example.App',
      { ...DEFAULT_PSADT_CONFIG, reviewedArgumentlessInstall: true }
    ).reviewedArgumentlessInstall).toBeUndefined();
  });

  it('adds Movavi Photo Focus vendor success code without weakening other apps', () => {
    expect(resolveApplicationInstallerSuccessCodes(
      'Movavi.MovaviPhotoFocus',
      undefined
    )).toEqual([1223]);
    expect(resolveApplicationInstallerSuccessCodes(
      ' movavi.movaviphotofocus ',
      [3010, 1223]
    )).toEqual([1223, 3010]);
    expect(resolveApplicationInstallerSuccessCodes(
      'Example.App',
      [3010]
    )).toEqual([3010]);
    expect(resolveApplicationInstallerSuccessCodes(
      'Piriform.Recuva',
      [3221225477, 3221226505]
    )).toEqual([-1073741819, -1073740791]);
  });

  it('selects Surfshark visible primary ARP registration without trusting customer config', () => {
    expect(
      applyApplicationPackagingAdapter('Surfshark.Surfshark', DEFAULT_PSADT_CONFIG)
        .reviewedPreferVisiblePrimaryUninstallRegistration
    ).toBe(true);
    expect(
      applyApplicationPackagingAdapter('Example.App', {
        ...DEFAULT_PSADT_CONFIG,
        reviewedPreferVisiblePrimaryUninstallRegistration: true,
      }).reviewedPreferVisiblePrimaryUninstallRegistration
    ).toBeUndefined();
  });

  it('binds the legacy Poly Lens catalog ID to the renamed Poly Studio ARP identity', () => {
    expect(
      applyApplicationPackagingAdapter('Poly.PolyLens', {
        ...DEFAULT_PSADT_CONFIG,
        reviewedRegistryUninstallDisplayName: 'customer override',
      }).reviewedRegistryUninstallDisplayName
    ).toBe('Poly Studio');
    expect(
      applyApplicationPackagingAdapter('Example.App', {
        ...DEFAULT_PSADT_CONFIG,
        reviewedRegistryUninstallDisplayName: 'customer override',
      }).reviewedRegistryUninstallDisplayName
    ).toBeUndefined();
  });

  it('binds UDS Enterprise Client only to its exact UDS Client registration', () => {
    const config = applyApplicationPackagingAdapter('VirtualCable.UDSClient', {
      ...DEFAULT_PSADT_CONFIG,
      reviewedRegistryUninstallDisplayName: 'customer override',
    });
    expect(config.reviewedRegistryUninstallDisplayName).toBe('UDS Client');
    expect(config.detectionRules).toEqual(DEFAULT_PSADT_CONFIG.detectionRules);
    expect(
      applyApplicationPackagingAdapter('VirtualCable.Other', config)
        .reviewedRegistryUninstallDisplayName
    ).toBeUndefined();
  });

  it('binds Jamovi Desktop to its actual lowercase jamovi ARP identity', () => {
    expect(
      applyApplicationPackagingAdapter('Jamovi.Desktop.Current', {
        ...DEFAULT_PSADT_CONFIG,
        reviewedRegistryUninstallDisplayName: 'customer override',
      }).reviewedRegistryUninstallDisplayName
    ).toBe('jamovi');
  });

  it('binds AionUi Community to the upstream AionUi ARP identity', () => {
    expect(
      applyApplicationPackagingAdapter('Lumysia.AionUiCommunity', {
        ...DEFAULT_PSADT_CONFIG,
        reviewedRegistryUninstallDisplayName: 'customer override',
      }).reviewedRegistryUninstallDisplayName
    ).toBe('AionUi');
  });

  it('binds QTTabBar to the exact ARP identity registered by its nested MSI', () => {
    expect(
      applyApplicationPackagingAdapter('indiff.QTTabBar', {
        ...DEFAULT_PSADT_CONFIG,
        reviewedRegistryUninstallDisplayName: 'customer override',
      }).reviewedRegistryUninstallDisplayName
    ).toBe('QTTabBar 1.5.6.1 Beta(2024)');
  });

  it('uses IrfanView\'s documented case-sensitive silent uninstall switch', () => {
    expect(
      applyApplicationPackagingAdapter(
        'irfanskILJan.irfanview',
        DEFAULT_PSADT_CONFIG
      ).reviewedUninstallArguments
    ).toEqual(['/silent']);
  });

  it('binds only WireSock CLI to the visible SDK registration', () => {
    const adapted = applyApplicationPackagingAdapter(' NTKERNEL.WireSockVPNClientCLI ', DEFAULT_PSADT_CONFIG);
    expect(adapted.reviewedRegistryUninstallDisplayName).toBe('WireSock Secure Connect SDK');
    expect(adapted.reviewedPreferVisiblePrimaryUninstallRegistration).toBe(true);
    const other = applyApplicationPackagingAdapter('NTKERNEL.WireSockVPNClient', adapted);
    expect(other.reviewedRegistryUninstallDisplayName).toBeUndefined();
    expect(other.reviewedPreferVisiblePrimaryUninstallRegistration).toBeUndefined();
  });

  it('uses the reviewed Chrome EXE registry identity without widening matching', () => {
    expect(resolveApplicationUninstallCommand(
      'Google.Chrome.EXE',
      'REGISTRY_UNINSTALL:Google Chrome (EXE)'
    )).toBe('REGISTRY_UNINSTALL:Google Chrome');
    expect(resolveApplicationUninstallCommand(
      'Google.Chrome',
      'REGISTRY_UNINSTALL:Google Chrome'
    )).toBe('REGISTRY_UNINSTALL:Google Chrome');
    expect(resolveApplicationUninstallCommand(
      'Google.Chrome.EXE',
      'vendor-uninstall.exe --custom'
    )).toBe('vendor-uninstall.exe --custom');
  });

  it('uses Docker Desktop Edge\'s actual registered product identity', () => {
    expect(resolveApplicationUninstallCommand(
      'Docker.DockerDesktopEdge',
      'REGISTRY_UNINSTALL:Docker Desktop Edge'
    )).toBe('REGISTRY_UNINSTALL:Docker Desktop');
    expect(resolveApplicationUninstallCommand(
      'docker.dockerdesktopedge',
      'vendor-uninstall.exe --custom'
    )).toBe('vendor-uninstall.exe --custom');
  });

  it('binds JS8Call-improved to its exact stable Inno key', () => {
    expect(resolveApplicationUninstallCommand(
      'JS8Call-improved.JS8Call-improved',
      'REGISTRY_UNINSTALL:JS8Call-improved'
    )).toBe(
      'REGISTRY_UNINSTALL_KEY:{B5281957-28FD-4BAE-8D06-FC59898D850E}_is1:JS8Call 3.0.3'
    );
    expect(resolveApplicationUninstallCommand(
      'js8call-improved.js8call-improved',
      'vendor-uninstall.exe --custom'
    )).toBe('vendor-uninstall.exe --custom');
  });

  it('binds Breitbandmessung only to its reviewed unbraced NSIS key', () => {
    const original = 'REGISTRY_UNINSTALL_PRODUCT:{14607473-30DB-509F-94F0-BB7C085C619E}:Breitbandmessung';
    const expected = 'REGISTRY_UNINSTALL_KEY:14607473-30db-509f-94f0-bb7c085c619e:Breitbandmessung';
    expect(resolveApplicationUninstallCommand(' zafaco.Breitbandmessung ', original)).toBe(expected);
    expect(resolveApplicationUninstallCommand('zafaco.Breitbandmessung', 'REGISTRY_UNINSTALL:Breitbandmessung')).toBe(expected);
    expect(resolveApplicationUninstallCommand('zafaco.Breitbandmessung', expected)).toBe(expected);
    expect(resolveApplicationUninstallCommand('zafaco.Breitbandmessung.Other', original)).toBe(original);
    for (const command of [original.replace('14607473', '00000000'), 'vendor.exe --custom']) {
      expect(resolveApplicationUninstallCommand('zafaco.Breitbandmessung', command)).toBe(command);
    }
  });

  it('binds Niko Home Control only to its reviewed unbraced NSIS key', () => {
    const original = 'REGISTRY_UNINSTALL_PRODUCT:{E0658CE6-6ECB-5EC8-AE2F-5A81C75FBCD6}:Niko Home Control programming software';
    const expected = 'REGISTRY_UNINSTALL_KEY:e0658ce6-6ecb-5ec8-ae2f-5a81c75fbcd6:Niko Home Control programming software';
    expect(resolveApplicationUninstallCommand(' Niko.HomeControlProgrammingSoftware ', original)).toBe(expected);
    expect(resolveApplicationUninstallCommand('Niko.HomeControlProgrammingSoftware', 'REGISTRY_UNINSTALL:Niko Home Control programming software')).toBe(expected);
    expect(resolveApplicationUninstallCommand('Niko.HomeControlProgrammingSoftware', expected)).toBe(expected);
    expect(resolveApplicationUninstallCommand('Niko.HomeControlProgrammingSoftware.Other', original)).toBe(original);
    for (const command of [original.replace('E0658CE6', '00000000'), 'vendor.exe --custom']) {
      expect(resolveApplicationUninstallCommand('Niko.HomeControlProgrammingSoftware', command)).toBe(command);
    }
  });

  it('binds Tuta only to its reviewed unbraced NSIS key', () => {
    const original = 'REGISTRY_UNINSTALL_PRODUCT:{450699D2-1C81-5EE5-AEC6-08DDDB7AF9D7}:Tuta Mail';
    const expected = 'REGISTRY_UNINSTALL_KEY:450699d2-1c81-5ee5-aec6-08dddb7af9d7:Tuta Mail';
    expect(resolveApplicationUninstallCommand(' Tutanota.Tutanota ', original)).toBe(expected);
    expect(resolveApplicationUninstallCommand('Tutanota.Tutanota', 'REGISTRY_UNINSTALL:Tuta Mail')).toBe(expected);
    expect(resolveApplicationUninstallCommand('Tutanota.Tutanota', expected)).toBe(expected);
    expect(resolveApplicationUninstallCommand('Tutanota.Other', original)).toBe(original);
    for (const command of [original.replace('450699D2', '450699D3'), 'vendor.exe --custom']) {
      expect(resolveApplicationUninstallCommand('Tutanota.Tutanota', command)).toBe(command);
    }
  });

  it('binds Philips SmartControl only to its reviewed exact NSIS identity', () => {
    const original = 'REGISTRY_UNINSTALL_PRODUCT:{EAF31A0E-C98A-5E6E-9883-2A487A3337A1}:Smart Control';
    const expected = 'REGISTRY_UNINSTALL_KEY:eaf31a0e-c98a-5e6e-9883-2a487a3337a1:SmartControl';
    expect(resolveApplicationUninstallCommand(' Philips.SmartControl ', original)).toBe(expected);
    expect(resolveApplicationUninstallCommand('Philips.SmartControl', expected)).toBe(expected);
    expect(resolveApplicationUninstallCommand('Philips.Other', original)).toBe(original);
    for (const command of ['vendor-uninstall.exe --custom', original.replace('EAF31A0E', 'AAF31A0E')]) {
      expect(resolveApplicationUninstallCommand('Philips.SmartControl', command)).toBe(command);
    }
  });

  it('binds DSH Desktop to its exact unbraced NSIS key despite the catalog typo', () => {
    expect(resolveApplicationUninstallCommand(
      'JustGenius-s.DSHDesktop',
      'REGISTRY_UNINSTALL_PRODUCT:{239D4E5C-394E-5607-BF11-8B5229505789}:DSH-Decktop'
    )).toBe(
      'REGISTRY_UNINSTALL_KEY:239d4e5c-394e-5607-bf11-8b5229505789:DSH-Desktop 0.2.0'
    );
    expect(resolveApplicationUninstallCommand(
      'justgenius-s.dshdesktop',
      'vendor-uninstall.exe --custom'
    )).toBe('vendor-uninstall.exe --custom');
  });

  it('uses Greenshot Preview\'s exact shared Inno registry identity', () => {
    expect(resolveApplicationUninstallCommand(
      'Greenshot.Greenshot.Preview',
      'REGISTRY_UNINSTALL:Greenshot Preview'
    )).toBe('REGISTRY_UNINSTALL_KEY:Greenshot_is1:Greenshot');
    expect(resolveApplicationUninstallCommand(
      'Greenshot.Greenshot',
      'REGISTRY_UNINSTALL:Greenshot'
    )).toBe('REGISTRY_UNINSTALL:Greenshot');
    expect(resolveApplicationUninstallCommand(
      'Greenshot.Greenshot.Preview',
      'vendor-uninstall.exe --custom'
    )).toBe('vendor-uninstall.exe --custom');
  });

  it('uses G.SKILL Trident Z\'s exact vendor Inno registry identity', () => {
    expect(resolveApplicationUninstallCommand(
      'GSKILL.TridentZLightingControl',
      'REGISTRY_UNINSTALL:G.SKILL Trident Z Lighting Control'
    )).toBe(
      'REGISTRY_UNINSTALL_KEY:{97CD7AFC-0ED3-41B8-9CCD-22717E8631D0}_is1:Trident Z Lighting Control'
    );
    expect(resolveApplicationUninstallCommand(
      'gskill.tridentzlightingcontrol',
      'vendor-uninstall.exe --custom'
    )).toBe('vendor-uninstall.exe --custom');
  });

  it('uses IJe\'s stable Inno registry key despite its versioned ARP name', () => {
    expect(resolveApplicationUninstallCommand(
      'IJe.IJe',
      'REGISTRY_UNINSTALL:IJe Programming Language'
    )).toBe(
      'REGISTRY_UNINSTALL_KEY:{C626C8D8-8095-4654-8C2A-851532029011}_is1:IJe version 1.0.1'
    );
    expect(resolveApplicationUninstallCommand(
      'ije.ije',
      'vendor-uninstall.exe --custom'
    )).toBe('vendor-uninstall.exe --custom');
  });

  it('uses FSLogix\'s registered bundle display identity', () => {
    expect(resolveApplicationUninstallCommand(
      'Microsoft.FSLogix',
      'REGISTRY_UNINSTALL:FSLogix'
    )).toBe('REGISTRY_UNINSTALL:Microsoft FSLogix Apps');
    expect(resolveApplicationUninstallCommand(
      'microsoft.fslogix',
      'vendor-uninstall.exe --custom'
    )).toBe('vendor-uninstall.exe --custom');
    expect(
      applyApplicationPackagingAdapter(
        'Microsoft.FSLogix',
        DEFAULT_PSADT_CONFIG
      ).reviewedUninstallArguments
    ).toEqual(['/norestart']);
  });

  it('uses the exact stable Inno registry key for every K-Lite edition', () => {
    for (const edition of ['Basic', 'Standard', 'Full', 'Mega']) {
      expect(resolveApplicationUninstallCommand(
        `CodecGuide.K-LiteCodecPack.${edition}`,
        `REGISTRY_UNINSTALL:K-Lite Codec Pack ${edition}`
      )).toBe(
        `REGISTRY_UNINSTALL_KEY:KLiteCodecPack_is1:K-Lite Codec Pack ${edition}`
      );
    }
    expect(resolveApplicationUninstallCommand(
      'CodecGuide.K-LiteCodecPack.Standard',
      'vendor-uninstall.exe --custom'
    )).toBe('vendor-uninstall.exe --custom');
  });

  it('uses Maestro 2025\'s reviewed embedded-MSI product key', () => {
    expect(resolveApplicationUninstallCommand(
      'MaestroSoft.MaestroAarsoppgjoer.2025',
      'REGISTRY_UNINSTALL:Maestro Årsoppgjør 2025'
    )).toBe(
      'REGISTRY_UNINSTALL_PRODUCT:{20C36C0E-AF6D-4C46-AA1C-39080889BE9F}:Maestro Årsoppgjør 2025'
    );
    expect(resolveApplicationUninstallCommand(
      'MaestroSoft.MaestroAarsoppgjoer.2025',
      'vendor-uninstall.exe --custom'
    )).toBe('vendor-uninstall.exe --custom');
  });

  it('uses PTC Creo View Express published MSI identity across prerequisite installs', () => {
    expect(resolveApplicationUninstallCommand(
      'PTC.CreoView.Express',
      'REGISTRY_UNINSTALL:PTC Creo View Express'
    )).toBe(
      'REGISTRY_UNINSTALL_PRODUCT:{6DE7DB1D-27F7-46A8-AE3A-D8C2BB62870B}:PTC Creo View Express'
    );
  });

  it('uses Timely Memory\'s published stable NSIS registry key', () => {
    expect(resolveApplicationUninstallCommand(
      'Timely.Memory',
      'REGISTRY_UNINSTALL:Memory'
    )).toBe('REGISTRY_UNINSTALL_KEY:Memory:Memory');
    expect(resolveApplicationUninstallCommand(
      'timely.memory',
      'vendor-uninstall.exe --custom'
    )).toBe('vendor-uninstall.exe --custom');
  });

  it('uses Chrome Beta EXE\'s vendor channel key instead of WinGet\'s stable key', () => {
    expect(resolveApplicationUninstallCommand(
      'Google.Chrome.Beta.EXE',
      'REGISTRY_UNINSTALL_KEY:Google Chrome:Google Chrome Beta (EXE)'
    )).toBe(
      'REGISTRY_UNINSTALL_KEY:Google Chrome Beta:Google Chrome Beta'
    );
    expect(resolveApplicationUninstallCommand(
      'google.chrome.beta.exe',
      'REGISTRY_UNINSTALL:Google Chrome Beta (EXE)'
    )).toBe(
      'REGISTRY_UNINSTALL_KEY:Google Chrome Beta:Google Chrome Beta'
    );
    expect(resolveApplicationUninstallCommand(
      'Google.Chrome.Beta.EXE',
      'REGISTRY_UNINSTALL_KEY:Different Key:Google Chrome Beta (EXE)'
    )).toBe(
      'REGISTRY_UNINSTALL_KEY:Different Key:Google Chrome Beta (EXE)'
    );
    expect(resolveApplicationUninstallCommand(
      'Google.Chrome.Beta.EXE',
      'vendor-uninstall.exe --custom'
    )).toBe('vendor-uninstall.exe --custom');
  });

  it('uses Postgres Pro 17\'s exact PostgreSQL NSIS registry identity', () => {
    expect(resolveApplicationUninstallCommand(
      'PostgresPro.Standard.17',
      'REGISTRY_UNINSTALL:Postgres Pro Standard 17'
    )).toBe(
      'REGISTRY_UNINSTALL_KEY:PostgreSQL 17 (64bit):PostgreSQL 17 (64bit)'
    );
    expect(resolveApplicationUninstallCommand(
      'PostgresPro.Standard.17',
      'REGISTRY_UNINSTALL:Postgres Pro Standard 16'
    )).toBe('REGISTRY_UNINSTALL:Postgres Pro Standard 16');
    expect(resolveApplicationUninstallCommand(
      'PostgreSQL.PostgreSQL.17',
      'REGISTRY_UNINSTALL:PostgreSQL 17'
    )).toBe('REGISTRY_UNINSTALL:PostgreSQL 17');
  });

  it('uses MSYS2\'s registered product family instead of its catalog title', () => {
    expect(resolveApplicationUninstallCommand(
      'MSYS2.MSYS2',
      'REGISTRY_UNINSTALL:MSYS2 Installer'
    )).toBe('REGISTRY_UNINSTALL:MSYS2');
    expect(resolveApplicationUninstallCommand(
      'msys2.msys2',
      'vendor-uninstall.exe --custom'
    )).toBe('vendor-uninstall.exe --custom');
  });

  it('uses Quassel IRC\'s exact NSIS registry identity', () => {
    expect(resolveApplicationUninstallCommand(
      'Quassel.QuasselIRC',
      'REGISTRY_UNINSTALL:QuasselIRC'
    )).toBe('REGISTRY_UNINSTALL_KEY:Quassel IRC:Quassel IRC');
    expect(resolveApplicationUninstallCommand(
      'quassel.quasselirc',
      'vendor-uninstall.exe --custom'
    )).toBe('vendor-uninstall.exe --custom');
  });

  it('uses Maxon App\'s exact registered identity beside bundled prerequisites', () => {
    expect(resolveApplicationUninstallCommand(
      'Maxon.MaxonApp',
      'REGISTRY_UNINSTALL:Maxon App Installer'
    )).toBe('REGISTRY_UNINSTALL:Maxon App');
    expect(resolveApplicationUninstallCommand(
      ' maxon.maxonapp ',
      'REGISTRY_UNINSTALL:Maxon App Installer'
    )).toBe('REGISTRY_UNINSTALL:Maxon App');
    expect(resolveApplicationUninstallCommand(
      'Maxon.MaxonApp',
      'vendor-uninstall.exe --custom'
    )).toBe('vendor-uninstall.exe --custom');
    expect(resolveApplicationUninstallCommand(
      'Example.App',
      'REGISTRY_UNINSTALL:Maxon App Installer'
    )).toBe('REGISTRY_UNINSTALL:Maxon App Installer');
  });

  it('forces reviewed per-user installers out of the LocalSystem profile', () => {
    expect(resolveApplicationInstallScope('SadeghHayeri.GreenTunnel', 'machine')).toBe('user');
    expect(resolveApplicationInstallScope(' sadeghhayeri.greentunnel ', undefined)).toBe('user');
    expect(resolveApplicationInstallScope('SadeghHayeri.Unrelated', 'machine')).toBe('machine');
    expect(
      resolveApplicationInstallScope('Y-ASLant.ElegantClipboard', 'machine')
    ).toBe('user');
    expect(
      resolveApplicationInstallScope(' y-aslant.elegantclipboard ', undefined)
    ).toBe('user');
    expect(
      resolveApplicationInstallScope('SIMSDEV.AndroidAppsManager', 'machine')
    ).toBe('user');
    expect(
      resolveApplicationInstallScope(' simsdev.androidappsmanager ', undefined)
    ).toBe('user');
    expect(resolveApplicationInstallScope('WowUp.Wowup.Beta', 'machine')).toBe(
      'user'
    );
    expect(
      resolveApplicationInstallScope(' wowup.wowup.beta ', undefined)
    ).toBe('user');
    expect(
      resolveApplicationInstallScope('WebCatalogLtd.Switchbar', 'machine')
    ).toBe('user');
    expect(
      resolveApplicationInstallScope(' webcatalogltd.switchbar ', undefined)
    ).toBe('user');
    expect(
      resolveApplicationInstallScope('ITWCreativeWorks.Somiibo', 'machine')
    ).toBe('user');
    expect(
      resolveApplicationInstallScope(' itwcreativeworks.somiibo ', undefined)
    ).toBe('user');
    expect(resolveApplicationInstallScope('SeqLens.SeqLens', 'machine')).toBe(
      'user'
    );
    expect(resolveApplicationInstallScope(' seqlens.seqlens ', undefined)).toBe(
      'user'
    );
    expect(resolveApplicationInstallScope('AvaCC.AvaDesktop', 'machine')).toBe(
      'user'
    );
    expect(resolveApplicationInstallScope(' avacc.avadesktop ', undefined)).toBe(
      'user'
    );
    expect(resolveApplicationInstallScope('saraansx.Luniq', 'machine')).toBe(
      'user'
    );
    expect(resolveApplicationInstallScope(' saraansx.luniq ', undefined)).toBe(
      'user'
    );
    expect(
      resolveApplicationInstallScope('ente-io.photos-desktop', 'machine')
    ).toBe('user');
    expect(
      resolveApplicationInstallScope(' ENTE-IO.PHOTOS-DESKTOP ', undefined)
    ).toBe('user');
    expect(resolveApplicationInstallScope('jopemachine.Arvis', 'machine')).toBe(
      'user'
    );
    expect(
      resolveApplicationInstallScope(' JOPEMACHINE.ARVIS ', undefined)
    ).toBe('user');
    expect(resolveApplicationInstallScope('VNGCorp.Zalo', 'machine')).toBe('user');
    expect(
      resolveApplicationInstallScope('Streetwriters.Notesnook', 'machine')
    ).toBe('user');
    expect(
      resolveApplicationInstallScope(' streetwriters.notesnook ', undefined)
    ).toBe('user');
    expect(resolveApplicationInstallScope('th-ch.YouTubeMusic', 'machine')).toBe('user');
    expect(resolveApplicationInstallScope(' TH-CH.YOUTUBEMUSIC ', undefined)).toBe('user');
    expect(
      resolveApplicationInstallScope(
        'AppiumDevelopers.AppiumInspector',
        'machine'
      )
    ).toBe('user');
    expect(resolveApplicationInstallScope('Zoho.Mail', 'machine')).toBe('user');
    expect(resolveApplicationInstallScope(' zoho.mail ', undefined)).toBe('user');
    expect(resolveApplicationInstallScope(
      'BarryCarlyon.BarryCarlyonExtensionTools',
      'machine'
    )).toBe('user');
    expect(resolveApplicationInstallScope(
      ' barrycarlyon.barrycarlyonextensiontools ',
      undefined
    )).toBe('user');
    expect(resolveApplicationInstallScope(
      'ShatteredChaos.FightPlanner',
      'machine'
    )).toBe('user');
    expect(resolveApplicationInstallScope(
      ' shatteredchaos.fightplanner ',
      undefined
    )).toBe('user');
    expect(resolveApplicationInstallScope(' vngcorp.zalo ', undefined)).toBe('user');
    expect(resolveApplicationInstallScope('Youdao.YoudaoTranslate', 'machine')).toBe('user');
    expect(resolveApplicationInstallScope(' youdao.youdaotranslate ', undefined)).toBe('user');
    expect(resolveApplicationInstallScope('Makeblock.xToolStudio', 'machine')).toBe('user');
    expect(resolveApplicationInstallScope(' makeblock.xtoolstudio ', undefined)).toBe('user');
    expect(resolveApplicationInstallScope(
      'UltimateGadgetLaboratories.UHKAgent',
      'machine'
    )).toBe('user');
    expect(resolveApplicationInstallScope(
      ' ultimategadgetlaboratories.uhkagent ',
      undefined
    )).toBe('user');
    expect(resolveApplicationInstallScope(
      'SeasaltAI.SeaMeetSnapRecorder',
      'machine'
    )).toBe('user');
    expect(resolveApplicationInstallScope(
      ' seasaltai.seameetsnaprecorder ',
      undefined
    )).toBe('user');
    expect(resolveApplicationInstallScope('SamsungSDS.BrityMeeting', 'machine')).toBe('user');
    expect(resolveApplicationInstallScope(
      ' samsungsds.britymeeting ',
      undefined
    )).toBe('user');
    expect(
      resolveApplicationInstallScope('RedisInsight.RedisInsight', 'machine')
    ).toBe('user');
    expect(
      resolveApplicationInstallScope(' redisinsight.redisinsight ', undefined)
    ).toBe('user');
    expect(resolveApplicationInstallScope('Rakuten.Viber', 'machine')).toBe('user');
    expect(resolveApplicationInstallScope(' rakuten.viber ', undefined)).toBe('user');
    expect(resolveApplicationInstallScope('TorProject.TorBrowser', 'machine')).toBe('user');
    expect(resolveApplicationInstallScope(' torproject.torbrowser ', undefined)).toBe('user');
    expect(resolveApplicationInstallScope('Example.App', 'user')).toBe('user');
    expect(resolveApplicationInstallScope('Example.App', 'machine')).toBe('machine');
  });

  it('keeps Threat Dragon one-click NSIS out of the SYSTEM profile', () => {
    const uninstall = 'REGISTRY_UNINSTALL_PRODUCT:{970B2D4F-CDCC-5118-BC8B-330D878CA743}:Threat-Dragon-ng';
    for (const id of ['OWASP.ThreatDragon', ' owasp.threatdragon ']) {
      expect(resolveApplicationInstallScope(id, 'machine')).toBe('user');
      expect(resolveApplicationInstallScope(id, undefined)).toBe('user');
      expect(resolveApplicationInstallerSelectionScope(id, 'user')).toBe('user');
      expect(resolveApplicationUninstallCommand(id, uninstall)).toBe(uninstall);
      const adapted = applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG);
      expect(adapted.reviewedInstallArguments).toEqual([]);
      expect(adapted.reviewedUninstallArguments).toEqual([]);
      expect(adapted.reviewedExactUninstall).toBeUndefined();
      expect(adapted.reviewedRecoverCapturedUninstallByExactIdentity).toBeUndefined();
      expect(applyApplicationPackagingAdapter(id, adapted)).toEqual(adapted);
    }
    expect(resolveApplicationInstallScope('OWASP.Other', 'machine')).toBe('machine');
  });

  it('keeps T3 Code one-click NSIS in the user context without changing removal behavior', () => {
    const uninstall = 'REGISTRY_UNINSTALL_PRODUCT:{E9197887-EFB3-55E0-985E-D6D3B5DD594A}:T3 Code';
    for (const id of ['T3Tools.T3Code', ' t3tools.t3code ']) {
      for (const scope of [undefined, 'machine', 'user'] as const) {
        expect(resolveApplicationInstallScope(id, scope)).toBe('user');
      }
      expect(resolveApplicationInstallerSelectionScope(id, 'user')).toBe('user');
      expect(resolveApplicationUninstallCommand(id, uninstall)).toBe(uninstall);
      const adapted = applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG);
      expect(adapted.reviewedInstallArguments).toEqual([]);
      expect(adapted.reviewedUninstallArguments).toEqual([]);
      expect(adapted.reviewedExactUninstall).toBeUndefined();
      expect(adapted.reviewedRecoverCapturedUninstallByExactIdentity).toBeUndefined();
      expect(applyApplicationPackagingAdapter(id, adapted)).toEqual(adapted);
    }
    for (const id of ['T3Tools.Other', 'T3Tools.T3CodeX', 'Example.App']) {
      expect(resolveApplicationInstallScope(id, 'machine')).toBe('machine');
    }
  });

  it('keeps Equibop assisted NSIS in the signed-in user context', () => {
    for (const id of ['Equicord.Equibop', ' equicord.equibop ']) {
      expect(resolveApplicationInstallScope(id, undefined)).toBe('user');
      expect(resolveApplicationInstallScope(id, 'machine')).toBe('user');
      const adapted = applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG);
      expect(adapted.reviewedInstallArguments).toEqual(['/currentuser']);
      expect(adapted.reviewedInstallArguments).not.toContain('/allusers');
      expect(applyApplicationPackagingAdapter(id, adapted)).toEqual(adapted);
      expect(resolveApplicationInstallerSelectionScope(id, 'user')).toBe('user');
    }
  });

  it.each([
    ['Corel.WinZip.SelfExtractor', 'msi'],
    ['Exclaimer.CloudSignatureUpdateAgent', 'wix'],
  ] as const)('packages %s at machine scope even when the customer requests user scope', (wingetId, type) => {
    const scope = resolveApplicationInstallScope(wingetId, 'user');
    const binary = {
      architecture: 'x86' as const, type, url: 'https://example.test/setup.msi', sha256: 'a'.repeat(64),
    };
    const expected = type === 'msi'
      ? binary
      : { ...binary, scope: 'machine' as const, silentArgs: '/qn ALLUSERS=1' };
    const selected = selectTrustedCatalogInstaller(
      type === 'msi' ? [binary] : [{ ...binary, scope: 'user' }, expected],
      {
        wingetId, version: '1', architecture: 'x86',
        installScope: resolveApplicationInstallerSelectionScope(wingetId, scope),
      },
    );
    expect(scope).toBe('machine');
    expect(selected).toBe(expected);
    const command = generateInstallCommand(selected!, scope);
    expect(command).toContain('ALLUSERS=1');
    expect(command).not.toContain('ALLUSERS=""');
  });

  it('keeps Numara assisted NSIS installations machine-wide', () => {
    for (const id of ['bornova.numara', ' BORNOVA.NUMARA ']) {
      expect(resolveApplicationInstallScope(id, undefined)).toBe('machine');
      expect(resolveApplicationInstallScope(id, 'user')).toBe('machine');
      const adapted = applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG);
      expect(adapted.reviewedInstallArguments).toEqual(['/allusers']);
      expect(
        applyApplicationPackagingAdapter(id, adapted).reviewedInstallArguments
      ).toEqual(['/allusers']);
    }
  });

  it('keeps OneKey assisted NSIS installations in the declared machine scope', () => {
    for (const id of ['OneKey.OneKey', ' ONEKEY.ONEKEY ']) {
      expect(resolveApplicationInstallScope(id, undefined)).toBe('machine');
      expect(resolveApplicationInstallScope(id, 'user')).toBe('machine');
      const adapted = applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG);
      expect(adapted.reviewedInstallArguments).toEqual(['/allusers']);
      expect(applyApplicationPackagingAdapter(id, adapted)).toEqual(adapted);
    }
  });

  it('selects SPlayer assisted NSIS all-users for its machine installation', () => {
    expect(resolveApplicationInstallScope('imsyy.SPlayer', undefined)).toBe('machine');
    expect(resolveApplicationInstallScope('imsyy.SPlayer', 'user')).toBe('machine');
    expect(
      applyApplicationPackagingAdapter('imsyy.SPlayer', DEFAULT_PSADT_CONFIG)
    ).toMatchObject({ reviewedInstallArguments: ['/allusers'] });
    expect(
      applyApplicationPackagingAdapter(' imsyy.splayer ', DEFAULT_PSADT_CONFIG)
    ).toMatchObject({ reviewedInstallArguments: ['/allusers'] });
  });

  it('runs zyfun assisted NSIS all-users so its VC++ prerequisite can complete', () => {
    expect(resolveApplicationInstallScope('HiramWong.zyfun', 'user')).toBe(
      'machine'
    );
    expect(
      resolveApplicationInstallScope(' hiramwong.zyfun ', undefined)
    ).toBe('machine');
    expect(
      applyApplicationPackagingAdapter(
        'HiramWong.zyfun',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedInstallArguments: ['/allusers'],
    });
  });

  it('keeps Appium Inspector on its machine-labelled manifest bytes while executing per-user', () => {
    expect(resolveApplicationInstallScope(
      'AppiumDevelopers.AppiumInspector',
      'machine'
    )).toBe('user');
    expect(resolveApplicationInstallerSelectionScope(
      'AppiumDevelopers.AppiumInspector',
      'user'
    )).toBe('machine');
  });

  it.each(['Rakuten.Viber', 'Makeblock.xToolStudio'])(
    'selects the machine-labelled installer for %s and executes per user',
    (wingetId) => {
      expect(resolveApplicationInstallScope(wingetId, 'machine')).toBe('user');
      expect(resolveApplicationInstallerSelectionScope(wingetId, 'user')).toBe('machine');
    }
  );

  it('keeps Negative Encoder on its machine-labelled manifest bytes while executing per-user', () => {
    expect(resolveApplicationInstallScope('TedZyzsdy.NegativeEncoder', 'machine')).toBe('user');
    expect(resolveApplicationInstallerSelectionScope('TedZyzsdy.NegativeEncoder', 'user')).toBe('machine');
    expect(resolveApplicationInstallScope('Example.App', 'machine')).toBe('machine');
    expect(resolveApplicationInstallerSelectionScope('Example.App', 'user')).toBe('user');
  });

  it('keeps Zoho Mail on its machine-labelled manifest bytes while executing per-user', () => {
    expect(resolveApplicationInstallScope('Zoho.Mail', 'machine')).toBe('user');
    expect(resolveApplicationInstallerSelectionScope(
      'Zoho.Mail',
      'user'
    )).toBe('machine');
  });

  it('keeps BarryCarlyon Extension Tools on its machine-labelled bytes while executing per-user', () => {
    expect(resolveApplicationInstallScope(
      'BarryCarlyon.BarryCarlyonExtensionTools',
      'machine'
    )).toBe('user');
    expect(resolveApplicationInstallerSelectionScope(
      'BarryCarlyon.BarryCarlyonExtensionTools',
      'user'
    )).toBe('machine');
  });

  it('keeps FightPlanner on its machine-labelled bytes while executing per-user', () => {
    expect(resolveApplicationInstallScope(
      'ShatteredChaos.FightPlanner',
      'machine'
    )).toBe('user');
    expect(resolveApplicationInstallerSelectionScope(
      'ShatteredChaos.FightPlanner',
      'user'
    )).toBe('machine');
  });

  it('requires Webroot SecureAnywhere to use its unattended MSI lifecycle', () => {
    expect(resolveApplicationInstallerSelectionType('Webroot.SecureAnywhere')).toBe('msi');
    expect(resolveApplicationInstallerSelectionType(' webroot.secureanywhere ')).toBe('msi');
    expect(
      applyApplicationPackagingAdapter('Webroot.SecureAnywhere', DEFAULT_PSADT_CONFIG)
    ).toMatchObject({
      reviewedInstallArguments: ['CMDLINE=SME,quiet'],
      reviewedInstallCompletionTimeoutMinutes: 30,
    });
    expect(resolveApplicationInstallerSelectionType('Example.App')).toBeUndefined();
  });

  it('runs Logitech LGS elevated without weakening catalog scope matching', () => {
    expect(resolveApplicationInstallScope('Logitech.LGS', 'user')).toBe('machine');
    expect(resolveApplicationInstallerSelectionScope(
      'Logitech.LGS',
      'machine'
    )).toBe('user');
    const adapted = applyApplicationPackagingAdapter(
      'Logitech.LGS',
      DEFAULT_PSADT_CONFIG
    );
    expect(adapted.reviewedInstallArgumentsOverride).toBeUndefined();
    expect(adapted.reviewedExactUninstall).toEqual({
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
    expect(adapted.reviewedExactUninstall?.arguments).not.toContain(
      '/silentmode=off'
    );
  });

  it('runs Logitech Presentation elevated without weakening catalog scope matching', () => {
    expect(resolveApplicationInstallScope('Logitech.Presentation', 'user')).toBe('machine');
    expect(resolveApplicationInstallerSelectionScope(
      'Logitech.Presentation',
      'machine'
    )).toBe('user');
    expect(resolveApplicationInstallerSelectionScope('Example.App', 'machine')).toBe('machine');
    expect(
      applyApplicationPackagingAdapter('Logitech.Presentation', DEFAULT_PSADT_CONFIG)
    ).toMatchObject({
      reviewedInstallArgumentsOverride: '/S /U:0 /A:0',
    });
  });

  it('runs WatchBP Analyzer elevated without weakening catalog scope matching', () => {
    expect(resolveApplicationInstallScope(
      'Microlife.WatchBPAnalyzer',
      'user'
    )).toBe('machine');
    expect(resolveApplicationInstallerSelectionScope(
      'Microlife.WatchBPAnalyzer',
      'machine'
    )).toBe('user');
    expect(resolveApplicationInstallScope('Example.App', 'user')).toBe('user');
  });

  it('runs GameMaker elevated while selecting the published user-scope installer', () => {
    expect(resolveApplicationInstallScope('YoYoGames.GameMaker.Studio.2', 'user')).toBe('machine');
    expect(resolveApplicationInstallerSelectionScope(
      'YoYoGames.GameMaker.Studio.2',
      'machine'
    )).toBe('user');
    expect(resolveApplicationInstallScope('Example.App', 'user')).toBe('user');
    expect(resolveApplicationInstallerSelectionScope('Example.App', 'machine')).toBe('machine');
  });

  it('runs NVM for Windows elevated from a deterministic machine directory', () => {
    expect(resolveApplicationInstallScope('CoreyButler.NVMforWindows', 'user')).toBe(
      'machine'
    );
    expect(resolveApplicationInstallerSelectionScope(
      'CoreyButler.NVMforWindows',
      'machine'
    )).toBe('user');
    expect(
      applyApplicationPackagingAdapter('CoreyButler.NVMforWindows', DEFAULT_PSADT_CONFIG)
    ).toMatchObject({
      reviewedInstallArgumentsOverride:
        '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /DIR="%ProgramFiles%\\nvm"',
    });
  });

  it('models Tor Browser as the vendor-documented extracted user folder', () => {
    expect(
      applyApplicationPackagingAdapter('TorProject.TorBrowser', DEFAULT_PSADT_CONFIG)
    ).toMatchObject({
      reviewedManagedInstallDirectory: '%USERPROFILE%\\Desktop\\Tor Browser',
    });
  });

  it('models Olive as the vendor-defined machine-wide non-ARP lifecycle', () => {
    expect(
      resolveApplicationInstallScope('OliveTeam.OliveVideoEditor', 'user')
    ).toBe('machine');
    expect(
      applyApplicationPackagingAdapter(
        'OliveTeam.OliveVideoEditor',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedManagedInstallDirectory: '%ProgramW6432%\\Olive',
      reviewedManagedInstallEvidenceFile:
        '%ProgramW6432%\\Olive\\olive-editor.exe',
      reviewedManagedInstallCompletionTimeoutMinutes: 5,
      reviewedManagedUninstall: {
        executablePath: '%ProgramW6432%\\Olive\\uninstall.exe',
        arguments: ['/S'],
        completionTimeoutMinutes: 5,
      },
    });
  });

  it('uses Teradata\'s suite-specific silent archive removal contract', () => {
    expect(
      applyApplicationPackagingAdapter('Teradata.TTUOdbc', DEFAULT_PSADT_CONFIG)
    ).toMatchObject({
      reviewedArchiveUninstall: {
        relativePath: 'TeradataODBC\\silent_uninstall.bat',
        arguments: ['ALL'],
        completionTimeoutMinutes: 15,
      },
    });
  });

  it('keeps the darktable NSIS extraction observable within a bounded wait', () => {
    expect(
      applyApplicationPackagingAdapter('darktable.darktable', DEFAULT_PSADT_CONFIG)
    ).toMatchObject({
      reviewedInstallCompletionTimeoutMinutes: 15,
    });
  });

  it('keeps the Retoolkit component bundle observable within a bounded wait', () => {
    expect(
      applyApplicationPackagingAdapter(
        'mentebinaria.retoolkit',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedInstallCompletionTimeoutMinutes: 45,
    });
  });

  it('gives Microsoft Office setup a reviewed 45-minute install wait', () => {
    expect(
      applyApplicationPackagingAdapter('Microsoft.Office', DEFAULT_PSADT_CONFIG)
        .reviewedInstallCompletionTimeoutMinutes
    ).toBe(45);
    expect(
      applyApplicationPackagingAdapter(
        'Microsoft.OfficeDeploymentTool',
        DEFAULT_PSADT_CONFIG
      ).reviewedInstallCompletionTimeoutMinutes
    ).toBeUndefined();
  });

  it('keeps the ARES Commander bootstrapper observable within a bounded wait', () => {
    expect(
      applyApplicationPackagingAdapter(
        'Graebert.AresCommander.2022',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedInstallCompletionTimeoutMinutes: 15,
    });
  });

  it('keeps the FlashPrint bootstrapper observable within a bounded wait', () => {
    expect(
      applyApplicationPackagingAdapter(
        'Flashforge.FlashPrint',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedInstallCompletionTimeoutMinutes: 15,
    });
  });

  it('keeps the SEGGER Embedded Studio installer observable within a bounded wait', () => {
    expect(
      applyApplicationPackagingAdapter(
        'Segger.EmbeddedStudioARM',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedInstallCompletionTimeoutMinutes: 15,
    });
  });

  it('does not extend the blocked Acronis managed-uninstall lifecycle', () => {
    expect(
      applyApplicationPackagingAdapter(
        'Acronis.CyberProtectHomeOffice',
        DEFAULT_PSADT_CONFIG
      ).uninstallCompletionTimeoutMinutes
    ).toBeUndefined();
  });

  it('adds reviewed silent removal arguments for failing vendor lifecycles', () => {
    expect(
      applyApplicationPackagingAdapter('RARLab.WinRAR', DEFAULT_PSADT_CONFIG)
        .reviewedUninstallArguments
    ).toEqual(['/S']);
    expect(
      applyApplicationPackagingAdapter('Cockos.REAPER', DEFAULT_PSADT_CONFIG)
        .reviewedUninstallArguments
    ).toEqual(['/S']);
    expect(
      applyApplicationPackagingAdapter('AnyDesk.AnyDesk', DEFAULT_PSADT_CONFIG)
    ).toMatchObject({
      processesToClose: [{ name: 'AnyDesk', description: 'AnyDesk' }],
      reviewedExactUninstall: {
        executablePath: '%ProgramFiles(x86)%\\AnyDesk\\AnyDesk.exe',
        arguments: ['--silent', '--remove'],
        completionTimeoutMinutes: 5,
      },
    });
    expect(
      applyApplicationPackagingAdapter(
        'SoftwareOK.DesktopOK',
        DEFAULT_PSADT_CONFIG
      )
    ).not.toHaveProperty('reviewedExactUninstall');
    expect(resolveApplicationInstallScope('SoftwareOK.DesktopOK', 'user')).toBe(
      'user'
    );
    expect(
      applyApplicationPackagingAdapter('SoftwareOK.Q-Dir', DEFAULT_PSADT_CONFIG)
        .reviewedUninstallArguments
    ).toEqual([]);
    expect(
      applyApplicationPackagingAdapter('Google.GoogleDrive', DEFAULT_PSADT_CONFIG)
        .reviewedUninstallArguments
    ).toEqual(['--silent', '--force_stop']);
    expect(
      applyApplicationPackagingAdapter('Apryse.XodoPDFReader', DEFAULT_PSADT_CONFIG)
        .reviewedUninstallArguments
    ).toEqual(['-q']);
    expect(
      applyApplicationPackagingAdapter('karakun.OpenWebStart', DEFAULT_PSADT_CONFIG)
        .reviewedUninstallArguments
    ).toEqual(['-q', '-Dinstall4j.suppressUnattendedReboot=true']);
    expect(
      applyApplicationPackagingAdapter('MSYS2.MSYS2', DEFAULT_PSADT_CONFIG)
        .reviewedUninstallArguments
    ).toEqual(['pr', '--confirm-command']);
    expect(
      applyApplicationPackagingAdapter(
        'Trimble.SketchUp.2022',
        DEFAULT_PSADT_CONFIG
      ).reviewedUninstallArguments
    ).toEqual(['-silent']);
    expect(
      applyApplicationPackagingAdapter(
        'Trimble.SketchUpViewer',
        DEFAULT_PSADT_CONFIG
      ).reviewedUninstallArguments
    ).toEqual(['-silent']);
    expect(
      applyApplicationPackagingAdapter('Trimble.SketchUp.2025', DEFAULT_PSADT_CONFIG)
        .reviewedUninstallArguments
    ).toEqual(['-silent']);
    expect(
      applyApplicationPackagingAdapter('Trimble.SketchUp.2025.Other', DEFAULT_PSADT_CONFIG)
        .reviewedUninstallArguments
    ).not.toContain('-silent');
    expect(
      applyApplicationPackagingAdapter('Tricentis.NeoLoad', DEFAULT_PSADT_CONFIG)
        .reviewedUninstallArguments
    ).toEqual(['-q']);
    expect(
      applyApplicationPackagingAdapter(
        'ReceitaFederaldoBrasil.ReceitanetBX',
        DEFAULT_PSADT_CONFIG
      ).reviewedUninstallArguments
    ).toEqual(['/mode', 'silent']);
    expect(
      applyApplicationPackagingAdapter(
        'Microchip.MPLABXC16CCompiler',
        DEFAULT_PSADT_CONFIG
      ).reviewedUninstallArguments
    ).toEqual(['--mode', 'unattended']);
    expect(
      applyApplicationPackagingAdapter(
        'Atlassian.ServiceManagementLTS',
        DEFAULT_PSADT_CONFIG
      ).reviewedUninstallArguments
    ).toEqual(['-q']);
    expect(
      applyApplicationPackagingAdapter('Ecosia.EcosiaBrowser', DEFAULT_PSADT_CONFIG)
        .reviewedUninstallArguments
    ).toEqual(['--force-uninstall']);
    expect(
      applyApplicationPackagingAdapter('Dropbox.Dropbox', DEFAULT_PSADT_CONFIG)
    ).toMatchObject({
      reviewedInstallArgumentsOverride: '/NOLAUNCH',
      reviewedUninstallArguments: ['/S'],
      processesToClose: [{ name: 'Dropbox', description: 'Dropbox' }],
    });
    expect(
      applyApplicationPackagingAdapter(
        'AOMEI.PartitionAssistant',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedExactUninstall: {
        executablePath:
          '%ProgramFiles(x86)%\\AOMEI Partition Assistant\\unins000.exe',
        arguments: ['/SILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-'],
        completionTimeoutMinutes: 5,
      },
      processesToClose: [
        { name: 'PartAssist', description: 'AOMEI Partition Assistant' },
      ],
    });
    expect(
      applyApplicationPackagingAdapter('Wiris.MathType.7', DEFAULT_PSADT_CONFIG)
        .reviewedExactUninstall
    ).toEqual({
      executablePath: '%ProgramFiles(x86)%\\MathType\\Setup.exe',
      arguments: ['-Q', '-R'],
      completionTimeoutMinutes: 5,
    });
    expect(
      applyApplicationPackagingAdapter('MiKTeX.MiKTeX', DEFAULT_PSADT_CONFIG)
        .reviewedExactUninstall
    ).toEqual({
      executablePath:
        '%ProgramFiles%\\MiKTeX\\miktex\\bin\\x64\\miktexsetup.exe',
      arguments: ['--quiet', '--shared=yes', 'uninstall'],
      completionTimeoutMinutes: 15,
    });
    expect(
      applyApplicationPackagingAdapter(
        'Microsoft.AzureMonitorAgent',
        DEFAULT_PSADT_CONFIG
      ).reviewedUninstallServiceNames
    ).toEqual(['AzureMonitorAgent']);
    expect(
      applyApplicationPackagingAdapter('Logitech.LogiBolt', DEFAULT_PSADT_CONFIG)
        .reviewedExactUninstall
    ).toEqual({
      executablePath: '%ProgramFiles%\\Logi\\LogiBolt\\LogiBoltUninstaller.exe',
      arguments: ['/silent'],
      completionTimeoutMinutes: 5,
    });
    expect(
      applyApplicationPackagingAdapter('Dell.Optimizer', DEFAULT_PSADT_CONFIG)
    ).toMatchObject({
      reviewedExactUninstall: {
        executablePath: '%PackageInstaller%',
        arguments: ['/passthrough', '/silent', '/remove'],
        completionTimeoutMinutes: 10,
      },
    });
    expect(
      applyApplicationPackagingAdapter(
        'Dell.DisplayAndPeripheralManager',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      processesToClose: expect.arrayContaining([
        { name: 'DPM', description: 'Dell Display and Peripheral Manager' },
        { name: 'DPMService', description: 'Dell Display and Peripheral Manager' },
        { name: 'Dell.CoreServices.Client', description: 'Dell Core Services' },
      ]),
      reviewedExactUninstall: {
        executablePath:
          '%ProgramFiles%\\Dell\\Dell Display and Peripheral Manager\\Installer\\setup.exe',
        arguments: ['/uninst', '/Silent'],
        completionTimeoutMinutes: 20,
      },
    });
    for (const wingetId of [
      'PostgreSQL.PostgreSQL.9.6',
      'PostgreSQL.PostgreSQL.13',
      'PostgreSQL.PostgreSQL.16',
      'PostgreSQL.PostgreSQL.18',
      'postgresql.postgresql.19',
    ]) {
      expect(
        applyApplicationPackagingAdapter(wingetId, DEFAULT_PSADT_CONFIG)
          .reviewedUninstallArguments
      ).toEqual(['--mode', 'unattended', '--unattendedmodeui', 'none']);
      expect(applyApplicationPackagingAdapter(wingetId, DEFAULT_PSADT_CONFIG)
        .uninstallCompletionTimeoutMinutes).toBe(15);
    }
    expect(
      applyApplicationPackagingAdapter('PostgreSQL.pgAdmin', DEFAULT_PSADT_CONFIG)
        .reviewedUninstallArguments
    ).toEqual([]);
    expect(
      applyApplicationPackagingAdapter('Evernote.Evernote', DEFAULT_PSADT_CONFIG)
        .processesToClose
    ).toEqual([{ name: 'Evernote', description: 'Evernote' }]);
    expect(
      applyApplicationPackagingAdapter('Bria.Bria', DEFAULT_PSADT_CONFIG)
        .processesToClose
    ).toEqual([{ name: 'Bria', description: 'Bria' }]);
    expect(
      applyApplicationPackagingAdapter('Insta360.Link.Controller', DEFAULT_PSADT_CONFIG)
        .processesToClose
    ).toEqual([
      { name: 'Insta360 Link Controller', description: 'Insta360 Link Controller' },
      { name: 'VirtualCameraService', description: 'Insta360 Virtual Camera' },
      { name: 'Insta360LinkDriver', description: 'Insta360 Link driver' },
    ]);
    expect(
      applyApplicationPackagingAdapter('Logitech.SetPoint', DEFAULT_PSADT_CONFIG)
        .processesToClose
    ).toEqual([
      { name: 'SetPoint', description: 'Logitech SetPoint' },
      { name: 'SetPointII', description: 'Logitech SetPoint' },
      { name: 'KHALMNPR', description: 'Logitech SetPoint device service' },
    ]);
    expect(
      applyApplicationPackagingAdapter('Opera.Opera', DEFAULT_PSADT_CONFIG)
    ).toMatchObject({
      processesToClose: [{ name: 'opera', description: 'Opera browser' }],
      reviewedExactUninstall: {
        executablePath: '%ProgramFiles%\\Opera\\opera.exe',
        arguments: ['--uninstall', '--runimmediately', '--deleteuserprofile=0'],
        completionTimeoutMinutes: 5,
      },
    });
    expect(
      applyApplicationPackagingAdapter(
        'Microsoft.OfficeDeploymentTool',
        DEFAULT_PSADT_CONFIG
      ).reviewedManagedInstallDirectory
    ).toBe('%ProgramW6432%\\OfficeDeploymentTool');
    expect(
      applyApplicationPackagingAdapter('HP.ImageAssistant', DEFAULT_PSADT_CONFIG)
        .reviewedManagedInstallDirectory
    ).toBe('%SystemDrive%\\SWSetup\\HPImageAssistant');
    expect(
      applyApplicationPackagingAdapter(
        'Autodesk.DesktopConnector',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      processesToClose: [
        {
          name: 'DesktopConnector.Applications.Tray',
          description: 'Autodesk Desktop Connector',
        },
      ],
      reviewedInstallCompletionTimeoutMinutes: 15,
    });
    expect(
      applyApplicationPackagingAdapter(
        'Autodesk.LicensingService',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedManagedInstallDirectory:
        '%ProgramFiles(x86)%\\Common Files\\Autodesk Shared\\AdskLicensing',
      reviewedManagedInstallEvidenceFile:
        '%ProgramFiles(x86)%\\Common Files\\Autodesk Shared\\AdskLicensing\\uninstall.exe',
      reviewedManagedInstallCompletionTimeoutMinutes: 5,
      reviewedManagedUninstall: {
        executablePath:
          '%ProgramFiles(x86)%\\Common Files\\Autodesk Shared\\AdskLicensing\\uninstall.exe',
        arguments: ['--mode', 'unattended'],
        completionTimeoutMinutes: 5,
      },
    });
    expect(
      applyApplicationPackagingAdapter(
        'Autodesk.DesignReview',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedManagedInstallDirectory:
        '%ProgramW6432%\\Autodesk\\Autodesk Design Review',
      reviewedManagedInstallEvidenceFile:
        '%ProgramW6432%\\Autodesk\\Autodesk Design Review\\DesignReview.exe',
      reviewedManagedInstallCompletionProcess:
        '%ProgramW6432%\\Autodesk\\AdODIS\\V1\\Installer.exe',
      reviewedManagedInstallCompletionTimeoutMinutes: 15,
      reviewedManagedUninstall: {
        executablePath: '%ProgramW6432%\\Autodesk\\AdODIS\\V1\\Installer.exe',
        arguments: [
          '-i',
          'uninstall',
          '--silent',
          '--trigger_point',
          'system',
          '-m',
          '%ProgramData%\\Autodesk\\ODIS\\metadata\\{C1AF4762-AE0A-3B4E-836B-D4C091BF46F8}\\bundleManifest.xml',
          '-x',
          '%ProgramData%\\Autodesk\\ODIS\\metadata\\{C1AF4762-AE0A-3B4E-836B-D4C091BF46F8}\\SetupRes\\manifest.xsd',
        ],
        completionTimeoutMinutes: 15,
      },
    });
    expect(
      applyApplicationPackagingAdapter(
        'Autodesk.NavisworksFreedom.2026',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedManagedInstallDirectory:
        '%ProgramW6432%\\Autodesk\\Navisworks Freedom 2026',
      reviewedManagedInstallEvidenceFile:
        '%ProgramW6432%\\Autodesk\\Navisworks Freedom 2026\\Roamer.exe',
      reviewedManagedInstallCompletionProcess:
        '%ProgramW6432%\\Autodesk\\AdODIS\\V1\\Installer.exe',
      reviewedManagedInstallCompletionTimeoutMinutes: 15,
      reviewedManagedUninstall: {
        executablePath: '%ProgramW6432%\\Autodesk\\AdODIS\\V1\\Installer.exe',
        arguments: [
          '-i',
          'uninstall',
          '--silent',
          '--trigger_point',
          'system',
          '-m',
          '%ProgramData%\\Autodesk\\ODIS\\metadata\\{BE06C262-73A9-3C2F-8982-C105E1EE9A34}\\bundleManifest.xml',
          '-x',
          '%ProgramData%\\Autodesk\\ODIS\\metadata\\{BE06C262-73A9-3C2F-8982-C105E1EE9A34}\\SetupRes\\manifest.xsd',
        ],
        completionTimeoutMinutes: 15,
      },
    });
    expect(
      applyApplicationPackagingAdapter(
        'autodesk.navisworksfreedom.2027',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedManagedInstallDirectory:
        '%ProgramW6432%\\Autodesk\\Navisworks Freedom 2027',
      reviewedManagedInstallEvidenceFile:
        '%ProgramW6432%\\Autodesk\\Navisworks Freedom 2027\\Roamer.exe',
      reviewedManagedInstallCompletionProcess:
        '%ProgramW6432%\\Autodesk\\AdODIS\\V1\\Installer.exe',
      reviewedManagedInstallCompletionTimeoutMinutes: 15,
      reviewedManagedUninstall: {
        arguments: expect.arrayContaining([
          '%ProgramData%\\Autodesk\\ODIS\\metadata\\{52AC45A2-3099-370C-8394-8B347967768B}\\bundleManifest.xml',
        ]),
        completionTimeoutMinutes: 15,
      },
    });
    expect(
      applyApplicationPackagingAdapter('Google.GoogleUpdater', DEFAULT_PSADT_CONFIG)
    ).toMatchObject({
      reviewedManagedInstallDirectory:
        '%ProgramFiles(x86)%\\Google\\GoogleUpdater',
      reviewedManagedUninstall: {
        executablePath:
          '%ProgramFiles(x86)%\\Google\\GoogleUpdater\\<VERSION>\\updater.exe',
        arguments: ['--uninstall', '--system'],
        completionTimeoutMinutes: 5,
      },
    });
    expect(
      applyApplicationPackagingAdapter(
        'Microsoft.VisualStudio.BuildTools',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedInstallArguments: [
        '--installPath "%ProgramFiles%\\Microsoft Visual Studio\\18\\BuildTools"',
        '--add Microsoft.VisualStudio.Workload.MSBuildTools',
        '--norestart',
      ],
      reviewedManagedInstallDirectory:
        '%ProgramFiles%\\Microsoft Visual Studio\\18\\BuildTools',
      reviewedManagedUninstall: {
        executablePath:
          '%ProgramFiles(x86)%\\Microsoft Visual Studio\\Installer\\setup.exe',
        arguments: [
          'uninstall',
          '--installPath',
          '%ProgramFiles%\\Microsoft Visual Studio\\18\\BuildTools',
          '--quiet',
          '--norestart',
        ],
        completionTimeoutMinutes: 40,
      },
    });
    expect(
      applyApplicationPackagingAdapter(
        'ElectronicArts.EADesktop',
        DEFAULT_PSADT_CONFIG
      ).processesToClose
    ).toEqual([
      { name: 'EADesktop', description: 'EA app' },
      { name: 'EALauncher', description: 'EA app launcher' },
      { name: 'EACefSubProcess', description: 'EA app web process' },
      { name: 'EALocalHostSvc', description: 'EA local host service' },
      { name: 'EABackgroundService', description: 'EA background service' },
    ]);
    expect(
      applyApplicationPackagingAdapter('Elgato.CameraHub', DEFAULT_PSADT_CONFIG)
    ).toMatchObject({
      processesToClose: [
        { name: 'Camera Hub', description: 'Elgato Camera Hub' },
      ],
      reviewedUninstallProcessGuard: {
        processName: 'Camera Hub.exe',
        argumentsPattern: '(?:^|\\s)--pre-uninstall(?:\\s|$).*--quit(?:\\s|$)',
        graceSeconds: 20,
      },
    });
    expect(
      applyApplicationPackagingAdapter('Microsoft.VSTOR', DEFAULT_PSADT_CONFIG)
        .reviewedUninstallArguments
    ).toEqual(['/uninstall', '/quiet', '/norestart']);
    expect(
      applyApplicationPackagingAdapter(
        'Microsoft.RMSClient',
        DEFAULT_PSADT_CONFIG
      ).uninstallCompletionTimeoutMinutes
    ).toBe(10);
    expect(
      applyApplicationPackagingAdapter(
        'Microsoft.VisualStudio.2022.BuildTools',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedInstallArguments: [
        '--installPath "%ProgramFiles(x86)%\\Microsoft Visual Studio\\2022\\BuildTools"',
        '--add Microsoft.VisualStudio.Workload.MSBuildTools',
        '--norestart',
      ],
      reviewedManagedInstallDirectory:
        '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2022\\BuildTools',
      reviewedManagedUninstall: {
        executablePath:
          '%ProgramFiles(x86)%\\Microsoft Visual Studio\\Installer\\setup.exe',
        arguments: [
          'uninstall',
          '--installPath',
          '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2022\\BuildTools',
          '--quiet',
          '--norestart',
        ],
        completionTimeoutMinutes: 40,
      },
    });
    expect(
      applyApplicationPackagingAdapter(
        'Microsoft.VisualStudio.2022.Professional',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedManagedInstallDirectory:
        '%ProgramFiles%\\Microsoft Visual Studio\\2022\\Professional',
      reviewedManagedUninstall: {
        executablePath:
          '%ProgramFiles(x86)%\\Microsoft Visual Studio\\Installer\\setup.exe',
        arguments: [
          'uninstall',
          '--installPath',
          '%ProgramFiles%\\Microsoft Visual Studio\\2022\\Professional',
          '--quiet',
          '--norestart',
        ],
        completionTimeoutMinutes: 40,
      },
    });
    expect(
      applyApplicationPackagingAdapter(
        'Microsoft.VisualStudio.2017.Enterprise',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedManagedInstallDirectory:
        '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2017\\Enterprise',
      reviewedManagedUninstall: {
        executablePath:
          '%ProgramFiles(x86)%\\Microsoft Visual Studio\\Installer\\setup.exe',
        arguments: [
          'uninstall',
          '--installPath',
          '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2017\\Enterprise',
          '--quiet',
          '--norestart',
        ],
        completionTimeoutMinutes: 40,
      },
    });
    expect(
      applyApplicationPackagingAdapter(
        'Microsoft.VisualStudio.2019.BuildTools',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedManagedInstallDirectory:
        '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2019\\BuildTools',
      reviewedManagedUninstall: {
        arguments: [
          'uninstall',
          '--installPath',
          '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2019\\BuildTools',
          '--quiet',
          '--norestart',
        ],
        completionTimeoutMinutes: 40,
      },
    });
    expect(
      applyApplicationPackagingAdapter(
        'Microsoft.SQLServerManagementStudio.22',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedUninstallArguments: ['--quiet', '--norestart', '--noweb'],
      uninstallCompletionTimeoutMinutes: 15,
    });
  });

  it('drives only IDM reviewed uninstaller windows and keeps ARP removal authoritative', () => {
    const adapted = applyApplicationPackagingAdapter(
      'Tonec.InternetDownloadManager',
      { ...DEFAULT_PSADT_CONFIG, reviewedUninstallArguments: ['/S'] }
    );

    expect(adapted.reviewedUninstallArguments).toEqual([]);
    expect(adapted.reviewedUninstallWindowAutomation).toEqual({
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
    });
    expect(adapted.uninstallCompletionTimeoutMinutes).toBe(3);
  });

  it('uses IObit detain removal with the exact captured ARP command', () => {
    const adapted = applyApplicationPackagingAdapter(
      'iobit.uninstaller',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedUninstallArguments).toEqual(['/DetainUninstall']);
  });

  it('recovers iFun Screenshot only through its reviewed exact captured identity', () => {
    const adapted = applyApplicationPackagingAdapter(
      'iobit.ifunscreenshot',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedRecoverCapturedUninstallByExactIdentity).toBe(true);
    expect(
      applyApplicationPackagingAdapter('Example.App', {
        ...DEFAULT_PSADT_CONFIG,
        reviewedRecoverCapturedUninstallByExactIdentity: true,
      }).reviewedRecoverCapturedUninstallByExactIdentity
    ).toBeUndefined();
  });

  it('uses ZeeDrive\'s documented no-ARP Intune lifecycle', () => {
    expect(
      applyApplicationPackagingAdapter(
        'Thinkscape.ZeeDrive',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      reviewedInstallArguments: ['COMMAND=Install'],
      reviewedManagedInstallDirectory:
        '%ProgramFiles%\\Thinkscape Zee Drive\\<VERSION>',
      reviewedManagedInstallEvidenceFile:
        '%ProgramFiles%\\Thinkscape Zee Drive\\<VERSION>\\ZeeDrive.exe',
      reviewedManagedInstallCompletionTimeoutMinutes: 5,
    });
  });

  it('adds the vendor-supported LTspice enterprise install mode', () => {
    const adapted = applyApplicationPackagingAdapter(
      'AnalogDevices.LTspice',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedInstallArguments).toEqual(['MY_SPECIAL_MODE=2']);
    expect(adapted.reviewedUninstallArguments).toEqual([]);
  });

  it('adds the manifest-declared Google Earth Pro silent property and nothing else', () => {
    const adapted = applyApplicationPackagingAdapter(
      'Google.EarthPro',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedInstallArguments).toEqual(['OMAHA=1']);
    expect(adapted.reviewedInstallArgumentsOverride).toBeUndefined();
    expect(adapted.reviewedUninstallArguments).toEqual([]);
    expect(hasReviewedApplicationInstallContract('Google.EarthPro')).toBe(true);
    expect(hasReviewedApplicationInstallContract('Google.EarthPro.Beta')).toBe(false);
  });

  it('stages Egnyte updates on boot when managed packaging suppresses reboot', () => {
    const adapted = applyApplicationPackagingAdapter(
      'Egnyte.EgnyteDesktopApp',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedInstallArguments).toEqual(['ED_UPDATE_ON_BOOT=1']);
    expect(adapted.reviewedUninstallArguments).toEqual([]);
  });

  it('uses Microsoft\'s documented Service Fabric runtime install contract', () => {
    const adapted = applyApplicationPackagingAdapter(
      'Microsoft.ServiceFabricRuntime',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedInstallArgumentsOverride).toBe('/accepteula');
    expect(adapted.reviewedUninstallArguments).toEqual([]);
  });

  it('uses PDFsam\'s documented managed MSI command', () => {
    const adapted = applyApplicationPackagingAdapter(
      'PDFsam.PDFsam',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedInstallArgumentsOverride).toBe(
      '/qb /norestart CHECK_FOR_UPDATES=false DONATE_NOTIFICATION=false SKIPTHANKSPAGE=Yes'
    );
    expect(adapted.reviewedUninstallArguments).toEqual([]);
  });

  it('uses BlueJ\'s documented explicit per-user MSI contract', () => {
    expect(resolveApplicationInstallScope('BlueJTeam.BlueJ', 'machine')).toBe('user');
    const adapted = applyApplicationPackagingAdapter(
      'BlueJTeam.BlueJ',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedInstallArgumentsOverride).toBe(
      '/qn /norestart ALLUSERS=2 MSIINSTALLPERUSER=1 INSTALLDIR="%LOCALAPPDATA%\\Programs\\BlueJ"'
    );
    expect(adapted.reviewedUninstallArguments).toEqual([]);
  });

  it('uses PTC Creo View Express documented MSI-forwarding syntax', () => {
    const adapted = applyApplicationPackagingAdapter(
      'PTC.CreoView.Express',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedInstallArgumentsOverride).toBe(
      '/vADDLOCAL="ALL" /qn /norestart'
    );
    expect(adapted.reviewedUninstallArguments).toEqual([]);
  });

  it('uses the reviewed InstallShield administrative-image lifecycle for Sonos', () => {
    const adapted = applyApplicationPackagingAdapter(
      'Sonos.Controller',
      { ...DEFAULT_PSADT_CONFIG, installCommand: 'customer override' }
    );

    expect(adapted.reviewedInstallArgumentsOverride).toBeUndefined();
    expect(adapted.reviewedInstallShieldAdministrativeImage).toEqual({
      expectedMsiFileName: 'Sonos.msi',
    });
    expect(adapted.installCommand).toBeUndefined();
    expect(adapted.reviewedUninstallArguments).toEqual([]);
  });

  it('selects MEGAsync all-users mode for LocalSystem deployment', () => {
    const adapted = applyApplicationPackagingAdapter(
      'Mega.MEGASync',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedInstallArgumentsOverride).toBe('/S /MULTIUSER');
    expect(adapted.reviewedUninstallArguments).toEqual([]);
  });

  it('disables only Azure Data Studio’s silent post-install launch and keeps registered removal', () => {
    const id = 'Microsoft.Azure.DataStudio';
    const adapted = applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG);
    expect(adapted.reviewedInstallArguments).toEqual(['/MERGETASKS=!runcode']);
    expect(adapted.reviewedInstallArgumentsOverride).toBeUndefined();
    expect(adapted.reviewedUninstallArguments).toEqual([]);
    const command = 'REGISTRY_UNINSTALL:Azure Data Studio';
    expect(resolveApplicationUninstallCommand(id, command)).toBe(command);
    expect(applyApplicationPackagingAdapter('Microsoft.VisualStudioCode', DEFAULT_PSADT_CONFIG))
      .toEqual(DEFAULT_PSADT_CONFIG);
  });

  it('selects TreeSize administrative Inno mode for LocalSystem deployment', () => {
    expect(resolveApplicationInstallScope('JAMSoftware.TreeSize', 'user')).toBe('machine');
    const adapted = applyApplicationPackagingAdapter(
      'JAMSoftware.TreeSize',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedInstallArgumentsOverride).toBe(
      '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /ALLUSERS'
    );
    expect(adapted.reviewedUninstallArguments).toEqual([]);
  });

  it('runs the elevation-requiring WPS Office installer as LocalSystem', () => {
    expect(resolveApplicationInstallScope('Kingsoft.WPSOffice', 'user')).toBe('machine');
    expect(resolveApplicationInstallerSelectionScope(
      'Kingsoft.WPSOffice',
      'machine'
    )).toBe('user');
    const adapted = applyApplicationPackagingAdapter(
      'kingsoft.wpsoffice',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedInstallArgumentsOverride).toBeUndefined();
    expect(adapted.reviewedUninstallArguments).toEqual([]);
  });

  it('runs TeamSpeak 6 Beta all-users MSI contract as LocalSystem', () => {
    expect(resolveApplicationInstallScope(
      'TeamSpeakSystems.TeamSpeakClient.Beta.6',
      'user'
    )).toBe('machine');
    expect(resolveApplicationInstallerSelectionScope(
      'TeamSpeakSystems.TeamSpeakClient.Beta.6',
      'machine'
    )).toBe('user');
    expect(resolveApplicationInstallScope('Example.App', 'user')).toBe('user');
  });

  it('runs the Simple Hydraulic Calculator NSIS uninstaller in place', () => {
    const adapted = applyApplicationPackagingAdapter(
      'igneus.simplehydrauliccalculator',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedExactUninstall).toEqual({
      executablePath:
        '%ProgramFiles(x86)%\\Igneus\\SHC\\shc2uninstall.exe',
      arguments: ['/S _?=%ProgramFiles(x86)%\\Igneus\\SHC'],
      completionTimeoutMinutes: 5,
    });
    expect(adapted.reviewedExactUninstall?.arguments).toHaveLength(1);
    expect(adapted.reviewedUninstallWindowAutomation).toEqual({
      processName: 'shc2uninstall.exe',
      steps: [
        {
          windowText: 'Simple Hydraulic Calculator',
          buttonIndex: 1,
          timeoutSeconds: 60,
        },
      ],
    });
  });

  it('uses JetBrains silent mode with the exact dotPeek ARP command', () => {
    const adapted = applyApplicationPackagingAdapter(
      'jetbrains.dotpeek',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedUninstallArguments).toEqual(['/Silent=True']);
    expect(adapted.reviewedInstallArgumentsOverride).toBeUndefined();
  });

  it('uses Total Commander\'s documented complete unattended uninstall mode', () => {
    const adapted = applyApplicationPackagingAdapter(
      'ghisler.totalcommander',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedUninstallArguments).toEqual(['/7']);
    expect(adapted.reviewedInstallArgumentsOverride).toBeUndefined();
  });

  it('pins RobotStudio to its complete silent install and exact 2025.2 MSI identity', () => {
    const adapted = applyApplicationPackagingAdapter(
      'abb.robotstudio',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedInstallArgumentsOverride).toBe(
      '/s /v"/qn ADDLOCAL=ALL /norestart"'
    );
    expect(adapted.reviewedInstallCompletionTimeoutMinutes).toBe(15);
    expect(
      resolveApplicationUninstallCommand(
        'ABB.RobotStudio',
        'REGISTRY_UNINSTALL:RobotStudio'
      )
    ).toBe(
      'REGISTRY_UNINSTALL_PRODUCT:{F8E387C8-8D36-4513-A1AB-9C438461D926}:ABB RobotStudio 2025.2'
    );
  });

  it('keeps MaxTo in user scope with a reviewed observable installer wait', () => {
    const adapted = applyApplicationPackagingAdapter(
      'domino.maxto',
      DEFAULT_PSADT_CONFIG
    );

    expect(resolveApplicationInstallScope('Domino.MaxTo', 'machine')).toBe('user');
    expect(adapted.reviewedInstallCompletionTimeoutMinutes).toBe(15);
  });

  it('uses Mozilla NSIS silent mode with the exact Zen Browser ARP command', () => {
    const adapted = applyApplicationPackagingAdapter(
      'zen-team.zen-browser',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedUninstallArguments).toEqual(['/S']);
    expect(adapted.reviewedInstallArgumentsOverride).toBeUndefined();
  });

  it('keeps LPub3D managed uninstall in its caller context without affecting other NSIS apps', () => {
    const adapted = applyApplicationPackagingAdapter('TREVORSANDY.LPUB3D', DEFAULT_PSADT_CONFIG);
    expect(adapted.reviewedUninstallArguments).toEqual(['/shelluser', '/S']);
    expect(adapted.reviewedInstallArgumentsOverride).toBeUndefined();
    expect(adapted.reviewedManagedUninstall).toBeUndefined();
    expect(applyApplicationPackagingAdapter('trevorsandy.Other', DEFAULT_PSADT_CONFIG)
      .reviewedUninstallArguments).not.toContain('/shelluser');
  });

  it('uses Mozilla NSIS silent mode with the exact Waterfox ARP command', () => {
    const adapted = applyApplicationPackagingAdapter(
      'waterfox.waterfox',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedUninstallArguments).toEqual(['/S']);
    expect(adapted.reviewedInstallArgumentsOverride).toBeUndefined();
  });

  it('adds Epson Scan 2 uninstall switches without overriding installation', () => {
    const adapted = applyApplicationPackagingAdapter('EPSON.EpsonScan2', DEFAULT_PSADT_CONFIG);

    expect(adapted.reviewedUninstallArguments).toEqual(['-sms', '/NODISP']);
    expect(adapted.reviewedInstallArgumentsOverride).toBeUndefined();
  });

  it('uses JetBrains Toolbox\'s documented headless uninstall mode', () => {
    const adapted = applyApplicationPackagingAdapter(
      'jetbrains.toolbox',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedUninstallArguments).toEqual(['/headless']);
    expect(adapted.reviewedInstallArgumentsOverride).toBeUndefined();
  });

  it('uses Postgres Pro 17\'s reviewed NSIS silent uninstall mode', () => {
    const adapted = applyApplicationPackagingAdapter(
      'postgrespro.standard.17',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedUninstallArguments).toEqual(['/S']);
    expect(adapted.reviewedInstallArgumentsOverride).toBeUndefined();
  });

  it('selects Podman Desktop all-users mode for the full Intune lifecycle', () => {
    const adapted = applyApplicationPackagingAdapter(
      'redhat.podman-desktop',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedInstallArgumentsOverride).toBe('/S /allusers');
    expect(adapted.reviewedUninstallArguments).toEqual(['/allusers', '/S']);
  });

  it('selects UniFi OS Server all-users mode for the full Intune lifecycle', () => {
    const adapted = applyApplicationPackagingAdapter(
      'ubiquiti.unifiosserver',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedInstallArgumentsOverride).toBe('/S /allusers');
    expect(adapted.reviewedUninstallArguments).toEqual(['/allusers', '/S']);
  });

  it('replaces Bitvise generic switches with its documented unattended mode', () => {
    const adapted = applyApplicationPackagingAdapter(
      'Bitvise.SSH.Client',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.reviewedInstallArgumentsOverride).toBe('-unat -acceptEula');
    expect(adapted.reviewedUninstallArguments).toEqual(['-unat']);
  });

  it('retains the shared WebView2 runtime while removing IntuneGet ownership', () => {
    expect(
      applyApplicationPackagingAdapter(
        'Microsoft.EdgeWebView2Runtime',
        DEFAULT_PSADT_CONFIG
      ).preserveVendorInstallationOnUninstall
    ).toBe(true);
  });

  it.each(['2', '2.0'])('preserves Windows App Runtime %s while relying on manifest AppX evidence', version => {
    const config = applyApplicationPackagingAdapter(
      `microsoft.windowsappruntime.${version}`,
      DEFAULT_PSADT_CONFIG
    );
    expect(config.preserveVendorInstallationOnUninstall).toBe(true);
    expect(config.reviewedAppxInstallEvidence).toBeUndefined();
  });

  it('uses exact Microsoft Appx evidence for Windows App Runtime 1.8', () => {
    expect(
      applyApplicationPackagingAdapter(
        'microsoft.windowsappruntime.1.8',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      preserveVendorInstallationOnUninstall: true,
      reviewedAppxInstallEvidence: {
        packageName: 'Microsoft.WindowsAppRuntime.1.8',
        publisherId: '8wekyb3d8bbwe',
        minimumVersion: '8000.879.2017.0',
      },
    });
  });

  it('uses exact Microsoft Appx evidence for Windows App Runtime 1.3', () => {
    expect(
      applyApplicationPackagingAdapter(
        'microsoft.windowsappruntime.1.3',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      preserveVendorInstallationOnUninstall: true,
      reviewedAppxInstallEvidence: {
        packageName: 'Microsoft.WindowsAppRuntime.1.3',
        publisherId: '8wekyb3d8bbwe',
        minimumVersion: '3000.934.1904.0',
      },
    });
  });

  it('uses reviewed multi-product evidence for the shared Visual C++ runtime bundle', () => {
    expect(
      applyApplicationPackagingAdapter('ABBODI1406.VCREDIST', DEFAULT_PSADT_CONFIG)
    ).toMatchObject({
      preserveVendorInstallationOnUninstall: true,
      reviewedMultiProductInstallDisplayNamePrefixes: [
        'Microsoft Visual C++',
        'Visual C++',
      ],
      reviewedMultiProductInstallMinimumCount: 10,
    });
  });

  it('uses Microsoft registry evidence for the shared .NET Framework runtime', () => {
    expect(
      applyApplicationPackagingAdapter(
        'Microsoft.DotNet.Framework.Runtime',
        DEFAULT_PSADT_CONFIG
      )
    ).toMatchObject({
      preserveVendorInstallationOnUninstall: true,
      reviewedRegistryInstallEvidence: {
        keyPath: 'HKLM:\\SOFTWARE\\Microsoft\\NET Framework Setup\\NDP\\v4\\Full',
        valueName: 'Release',
        minimumDword: 533320,
      },
    });
  });

  it('does not accept shared-runtime retention from customer-controlled config', () => {
    const adapted = applyApplicationPackagingAdapter('Example.App', {
      ...DEFAULT_PSADT_CONFIG,
      preserveVendorInstallationOnUninstall: true,
      reviewedMultiProductInstallDisplayNamePrefixes: ['Anything'],
      reviewedMultiProductInstallMinimumCount: 2,
      reviewedRegistryInstallEvidence: {
        keyPath: 'HKLM:\\SOFTWARE\\Example',
        valueName: 'Release',
        minimumDword: 1,
      },
      reviewedAppxInstallEvidence: {
        packageName: 'Example.Framework',
        publisherId: 'example1234567',
        minimumVersion: '1.0.0.0',
      },
      reviewedInstallShieldAdministrativeImage: {
        expectedMsiFileName: 'customer-controlled.msi',
      },
      reviewedInstallCompletionTimeoutMinutes: 30,
      reviewedManagedInstallDirectory: '%ProgramFiles%\\Example',
      reviewedManagedInstallEvidenceFile: '%ProgramFiles%\\Example\\app.exe',
      reviewedManagedInstallCompletionProcess:
        '%ProgramFiles%\\Example\\installer.exe',
      reviewedManagedInstallCompletionTimeoutMinutes: 5,
      reviewedManagedUninstall: {
        executablePath: '%ProgramFiles%\\Example\\uninstall.exe',
        arguments: ['/quiet'],
        completionTimeoutMinutes: 5,
      },
      reviewedExactUninstall: {
        executablePath: '%ProgramFiles%\\Example\\exact-uninstall.exe',
        arguments: ['/quiet'],
        completionTimeoutMinutes: 5,
      },
      reviewedArchiveUninstall: {
        relativePath: 'Example\\silent_uninstall.bat',
        arguments: ['ALL'],
        completionTimeoutMinutes: 5,
      },
    });

    expect(adapted.preserveVendorInstallationOnUninstall).toBeUndefined();
    expect(adapted.reviewedMultiProductInstallDisplayNamePrefixes).toBeUndefined();
    expect(adapted.reviewedMultiProductInstallMinimumCount).toBeUndefined();
    expect(adapted.reviewedRegistryInstallEvidence).toBeUndefined();
    expect(adapted.reviewedAppxInstallEvidence).toBeUndefined();
    expect(adapted.reviewedInstallShieldAdministrativeImage).toBeUndefined();
    expect(adapted.reviewedInstallCompletionTimeoutMinutes).toBeUndefined();
    expect(adapted.reviewedManagedInstallDirectory).toBeUndefined();
    expect(adapted.reviewedManagedInstallEvidenceFile).toBeUndefined();
    expect(adapted.reviewedManagedInstallCompletionProcess).toBeUndefined();
    expect(adapted.reviewedManagedInstallCompletionTimeoutMinutes).toBeUndefined();
    expect(adapted.reviewedManagedUninstall).toBeUndefined();
    expect(adapted.reviewedExactUninstall).toBeUndefined();
    expect(adapted.reviewedArchiveUninstall).toBeUndefined();
  });

  it('preserves and deduplicates reviewed install arguments case-insensitively', () => {
    const adapted = applyApplicationPackagingAdapter('AnalogDevices.LTspice', {
      ...DEFAULT_PSADT_CONFIG,
      reviewedInstallArguments: ['my_special_mode=2', 'EXAMPLE=1'],
    });

    expect(adapted.reviewedInstallArguments).toEqual([
      'my_special_mode=2',
      'EXAMPLE=1',
    ]);
  });

  it('closes both Playnite frontends before its exact Inno removal', () => {
    expect(
      applyApplicationPackagingAdapter(
        'playnite.playnite',
        DEFAULT_PSADT_CONFIG
      ).processesToClose
    ).toEqual([
      { name: 'Playnite.DesktopApp', description: 'Playnite Desktop' },
      { name: 'Playnite.FullscreenApp', description: 'Playnite Fullscreen' },
    ]);
  });

  it.each(Object.keys(VISUAL_STUDIO_MANAGED_INSTALL_PATHS))(
    'allows 40 minutes for managed uninstall of %s',
    (wingetId) => {
      const adapted = applyApplicationPackagingAdapter(wingetId, DEFAULT_PSADT_CONFIG);
      expect(adapted.reviewedManagedUninstall?.completionTimeoutMinutes).toBe(40);
    }
  );

  it.each([
    'Microsoft.SQLServerManagementStudio.21',
    'Microsoft.SQLServerManagementStudio.21.Preview',
    'Microsoft.SQLServerManagementStudio.22',
    'Microsoft.SQLServerManagementStudio.22.Preview',
  ])('applies the Visual Studio Installer lifecycle to %s', (wingetId) => {
    expect(
      applyApplicationPackagingAdapter(wingetId.toLowerCase(), DEFAULT_PSADT_CONFIG)
    ).toMatchObject({
      reviewedUninstallArguments: ['--quiet', '--norestart', '--noweb'],
      uninstallCompletionTimeoutMinutes: 15,
    });
  });

  it('preserves and deduplicates reviewed uninstall arguments case-insensitively', () => {
    const adapted = applyApplicationPackagingAdapter('RARLab.WinRAR', {
      ...DEFAULT_PSADT_CONFIG,
      reviewedUninstallArguments: ['/s', '--custom'],
    });

    expect(adapted.reviewedUninstallArguments).toEqual(['/s', '--custom']);
  });

  it('binds the reviewed Logitech G HUB install and removal lifecycle', () => {
    const adapted = applyApplicationPackagingAdapter(
      'logitech.ghub',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.processesToClose).toEqual([
      { name: 'lghub', description: 'Logitech G HUB' },
      { name: 'lghub_agent', description: 'Logitech G HUB Agent' },
      { name: 'lghub_updater', description: 'Logitech G HUB Updater' },
      {
        name: 'lghub_software_manager',
        description: 'Logitech G HUB Software Manager',
      },
    ]);
    expect(adapted.reviewedInstallCompletionTimeoutMinutes).toBe(15);
    expect(adapted.reviewedExactUninstall).toEqual({
      executablePath: '%ProgramFiles%\\LGHUB\\lghub_updater.exe',
      arguments: ['--uninstall', '--full'],
      completionTimeoutMinutes: 10,
    });
  });

  it('preserves customer Opera process settings while enforcing the exact reviewed removal contract', () => {
    const adapted = applyApplicationPackagingAdapter('opera.opera', {
      ...DEFAULT_PSADT_CONFIG,
      processesToClose: [
        { name: 'Opera.exe', description: 'Customer browser session' },
      ],
      reviewedUninstallArguments: ['--RUNIMMEDIATELY', '--custom'],
    });

    expect(adapted.processesToClose).toEqual([
      { name: 'Opera', description: 'Customer browser session' },
    ]);
    expect(adapted.reviewedUninstallArguments).toEqual(['--RUNIMMEDIATELY', '--custom']);
    expect(adapted.reviewedExactUninstall).toEqual({
      executablePath: '%ProgramFiles%\\Opera\\opera.exe',
      arguments: ['--uninstall', '--runimmediately', '--deleteuserprofile=0'],
      completionTimeoutMinutes: 5,
    });
  });

  it('uses the reviewed machine-wide Opera GX removal contract', () => {
    const adapted = applyApplicationPackagingAdapter(
      'opera.operagx',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.processesToClose).toEqual([
      { name: 'opera', description: 'Opera GX browser' },
    ]);
    expect(adapted.reviewedExactUninstall).toEqual({
      executablePath: '%ProgramFiles%\\Opera GX\\opera.exe',
      arguments: ['--uninstall', '--runimmediately', '--deleteuserprofile=0'],
      completionTimeoutMinutes: 5,
    });
  });

  it('closes the reviewed Adobe desktop processes before Creative Cloud removal', () => {
    const adapted = applyApplicationPackagingAdapter(
      'Adobe.CreativeCloud',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.processesToClose).toEqual([
      { name: 'Creative Cloud', description: 'Adobe Creative Cloud' },
      { name: 'AdobeDesktopService', description: 'Adobe Desktop Service' },
      { name: 'AdobeCEFHelper', description: 'Adobe CEF Helper' },
      { name: 'AdobeInstaller', description: 'Adobe Installer' },
      { name: 'AdobeUpdateService', description: 'Adobe Update Service' },
      { name: 'CCLibrary', description: 'Adobe Creative Cloud Library' },
      { name: 'CCXProcess', description: 'Adobe Creative Cloud Experience' },
      { name: 'CoreSync', description: 'Adobe CoreSync' },
      { name: 'AdobeIPCBroker', description: 'Adobe IPC Broker' },
      { name: 'AdobeNotificationClient', description: 'Adobe Notification Client' },
      { name: 'CreativeCloudHelper', description: 'Adobe Creative Cloud Helper' },
    ]);
  });

  it('preserves a customer Adobe process description while filling missing lifecycle entries', () => {
    const adapted = applyApplicationPackagingAdapter('Adobe.CreativeCloud', {
      ...DEFAULT_PSADT_CONFIG,
      processesToClose: [
        { name: 'Creative Cloud.exe', description: 'Customer-managed sync client' },
      ],
    });

    expect(adapted.processesToClose[0]).toEqual({
      name: 'Creative Cloud',
      description: 'Customer-managed sync client',
    });
    expect(adapted.processesToClose).toHaveLength(11);
  });

  it('does not retain the disproven Stream Deck lifecycle guard', () => {
    const adapted = applyApplicationPackagingAdapter(
      'Elgato.StreamDeck',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.processesToClose).toEqual([]);
    expect(adapted.reviewedUninstallProcessGuard).toBeUndefined();
    expect(DEFAULT_PSADT_CONFIG.processesToClose).toEqual([]);
  });

  it('closes Greenshot before install and removal lifecycle actions', () => {
    for (const wingetId of [
      'Greenshot.Greenshot',
      'Greenshot.Greenshot.Preview',
    ]) {
      const adapted = applyApplicationPackagingAdapter(
        wingetId,
        DEFAULT_PSADT_CONFIG
      );

      expect(adapted.processesToClose).toEqual([
        { name: 'Greenshot', description: 'Greenshot' },
      ]);
    }
  });

  it('closes Qfinder Pro before its NSIS removal lifecycle', () => {
    const adapted = applyApplicationPackagingAdapter(
      'QNAP.QfinderPro',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.processesToClose).toEqual([
      { name: 'QfinderPro', description: 'QNAP Qfinder Pro' },
    ]);
  });

  it('closes the vendor-documented OCS Inventory processes before package lifecycle actions', () => {
    const adapted = applyApplicationPackagingAdapter(
      'OCSInventoryNG.WindowsAgent',
      DEFAULT_PSADT_CONFIG
    );

    expect(adapted.processesToClose).toEqual([
      { name: 'OcsSystray', description: 'OCS Inventory system tray' },
      { name: 'OcsService', description: 'OCS Inventory service' },
      { name: 'OCSInventory', description: 'OCS Inventory agent' },
      { name: 'download', description: 'OCS Inventory download helper' },
    ]);
  });

  it('preserves customer OCS Inventory processes without adding duplicate executable names', () => {
    const adapted = applyApplicationPackagingAdapter('OCSInventoryNG.WindowsAgent', {
      ...DEFAULT_PSADT_CONFIG,
      processesToClose: [
        { name: 'ocsservice.exe', description: 'Customer-managed OCS service' },
        { name: 'OcsNotifyUser', description: 'Customer notification helper' },
      ],
    });

    expect(adapted.processesToClose).toEqual([
      { name: 'ocsservice', description: 'Customer-managed OCS service' },
      { name: 'OcsNotifyUser', description: 'Customer notification helper' },
      { name: 'OcsSystray', description: 'OCS Inventory system tray' },
      { name: 'OCSInventory', description: 'OCS Inventory agent' },
      { name: 'download', description: 'OCS Inventory download helper' },
    ]);
  });

  it('matches WinGet identities case-insensitively', () => {
    expect(
      applyApplicationPackagingAdapter('  elgato.camerahub  ', DEFAULT_PSADT_CONFIG)
    ).toMatchObject({
      processesToClose: [
        { name: 'Camera Hub', description: 'Elgato Camera Hub' },
      ],
      reviewedUninstallProcessGuard: {
        processName: 'Camera Hub.exe',
        argumentsPattern: '(?:^|\\s)--pre-uninstall(?:\\s|$).*--quit(?:\\s|$)',
        graceSeconds: 20,
      },
    });
  });

  it('preserves customer Stream Deck configuration without an adapter', () => {
    const config = {
      ...DEFAULT_PSADT_CONFIG,
      processesToClose: [
        { name: 'streamdeck.exe', description: 'Customer description' },
        { name: 'companion', description: 'Companion app' },
      ],
    };
    const adapted = applyApplicationPackagingAdapter('Elgato.StreamDeck', config);

    expect(adapted).toBe(config);
    expect(adapted.processesToClose).toEqual([
      { name: 'streamdeck.exe', description: 'Customer description' },
      { name: 'companion', description: 'Companion app' },
    ]);
    expect(adapted.reviewedUninstallProcessGuard).toBeUndefined();
  });

  it('does not attach an adapter to a different application identity', () => {
    const config = { ...DEFAULT_PSADT_CONFIG, processesToClose: [] };
    expect(applyApplicationPackagingAdapter('Example.StreamDeck', config)).toBe(config);
  });

  it('rejects a close-process entry without an executable name for apps without an adapter', () => {
    const config = {
      ...DEFAULT_PSADT_CONFIG,
      processesToClose: [
        { name: '', description: 'Git' },
        { name: '', description: 'Git Bash' },
      ],
    };

    expect(() => applyApplicationPackagingAdapter('Git.Git', config)).toThrow(
      'A process to close for Git.Git is missing its executable name (Git, Git Bash)'
    );
  });

  it('rejects a name that is only a .exe suffix', () => {
    const config = {
      ...DEFAULT_PSADT_CONFIG,
      processesToClose: [{ name: '.exe', description: 'Broken entry' }],
    };

    expect(() => applyApplicationPackagingAdapter('Git.Git', config)).toThrow(
      'missing its executable name'
    );
  });

  it('drops fully empty close-process rows for apps without an adapter', () => {
    const config = {
      ...DEFAULT_PSADT_CONFIG,
      processesToClose: [
        { name: 'git', description: 'Git' },
        { name: '', description: '' },
        { name: '   ', description: '' },
      ],
    };

    const adapted = applyApplicationPackagingAdapter('Git.Git', config);

    expect(adapted.processesToClose).toEqual([{ name: 'git', description: 'Git' }]);
  });

  it('keeps valid close-process rows byte-identical for apps without an adapter', () => {
    const config = {
      ...DEFAULT_PSADT_CONFIG,
      processesToClose: [{ name: 'notepad++.exe', description: 'Notepad++' }],
    };

    const adapted = applyApplicationPackagingAdapter('Notepad++.Notepad++', config);

    expect(adapted).toBe(config);
    expect(adapted.processesToClose[0]).toEqual({
      name: 'notepad++.exe',
      description: 'Notepad++',
    });
  });
});


describe('UniClipboard vendor user scope', () => {
  it.each(['UniClipboard.UniClipboard', ' UNICLIPBOARD.UNICLIPBOARD '])(
    'keeps %s in user scope without changing the installer identity', wingetId => {
      const scope = resolveApplicationInstallScope(wingetId, 'machine');
      expect(scope).toBe('user');
      expect(resolveApplicationInstallerSelectionScope(wingetId, scope)).toBe('user');
      expect(resolveApplicationUninstallCommand(wingetId, 'custom.exe /remove')).toBe('custom.exe /remove');
    }
  );
  it('preserves other application scope', () => {
    expect(resolveApplicationInstallScope('UniClipboard.Other', 'machine')).toBe('machine');
  });
});

describe('Orca vendor user scope', () => {
  it.each(['StablyAI.Orca', ' STABLYAI.ORCA '])(
    'keeps %s in user scope without changing the installer identity', wingetId => {
      const scope = resolveApplicationInstallScope(wingetId, 'machine');
      expect(scope).toBe('user');
      expect(resolveApplicationInstallerSelectionScope(wingetId, scope)).toBe('user');
      expect(resolveApplicationInstallScope(wingetId, undefined)).toBe('user');
      expect(applyApplicationPackagingAdapter(wingetId, { ...DEFAULT_PSADT_CONFIG }).reviewedInstallArguments || []).toEqual([]);
      expect(resolveApplicationUninstallCommand(wingetId, 'custom.exe /remove')).toBe('custom.exe /remove');
    }
  );
  it('preserves other application scope', () => {
    expect(resolveApplicationInstallScope('StablyAI.Other', 'machine')).toBe('machine');
  });
});
describe('reviewed Burn arguments', () => {
  it.each(['Okta.OktaVerify', '  okta.OKTAVerify  '])('selects only the vendor switches for %s', id => {
    const config = applyApplicationPackagingAdapter(id, {
      ...DEFAULT_PSADT_CONFIG, reviewedBurnUninstallArguments: ['/injected'],
    });
    expect(config.reviewedBurnUninstallArguments).toEqual(['/uninstall', '/q']);
    expect(config.uninstallCompletionTimeoutMinutes).toBe(10);
  });

  it.each(['Okta.OktaVerify.Beta', 'Other.OktaVerify', 'Microsoft.FSLogix'])('rejects caller overrides for %s', id => {
    expect(applyApplicationPackagingAdapter(id, {
      ...DEFAULT_PSADT_CONFIG, reviewedBurnUninstallArguments: ['/injected'],
    }).reviewedBurnUninstallArguments).toBeUndefined();
  });

  it('strips the field from custom packages', () => {
    expect(stripCallerReviewedInstallFields({ reviewedBurnUninstallArguments: ['/injected'] })).toEqual({});
  });
});
