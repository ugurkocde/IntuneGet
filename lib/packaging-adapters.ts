import { sanitizeProcessesToClose } from '@/types/psadt';
import type { ProcessToClose, PSADTConfig } from '@/types/psadt';
import type { WingetInstallerType, WingetScope } from '@/types/winget';

interface ApplicationPackagingAdapter {
  wingetId: string;
  requiredInstallScope?: WingetScope;
  reviewedInstallerSelectionScope?: WingetScope;
  reviewedInstallerSelectionType?: WingetInstallerType;
  reviewedInstallerSuccessCodes?: readonly number[];
  requiredProcessesToClose?: readonly ProcessToClose[];
  reviewedInstallArguments?: readonly string[];
  reviewedInstallArgumentsOverride?: string;
  reviewedArgumentlessInstall?: boolean;
  reviewedInstallCompletionTimeoutMinutes?: number;
  reviewedInstallShieldAdministrativeImage?: Readonly<{
    expectedMsiFileName: string;
  }>;
  reviewedUninstallArguments?: readonly string[];
  reviewedBurnUninstallArguments?: readonly string[];
  reviewedUninstallWindowAutomation?: Readonly<{
    processName: string;
    steps: readonly Readonly<{
      windowText?: string;
      buttonIndex: number;
      timeoutSeconds: number;
    }>[];
  }>;
  reviewedUninstallProcessGuard?: Readonly<{
    processName: string;
    argumentsPattern: string;
    graceSeconds: number;
    creationLookbackSeconds?: number;
  }>;
  reviewedUninstallServiceNames?: readonly string[];
  uninstallCompletionTimeoutMinutes?: number;
  preserveVendorInstallationOnUninstall?: boolean;
  reviewedPreferVisiblePrimaryUninstallRegistration?: boolean;
  reviewedRecoverCapturedUninstallByExactIdentity?: boolean;
  reviewedRegistryUninstallDisplayName?: string;
  reviewedManagedInstallDirectory?: string;
  reviewedManagedInstallEvidenceFile?: string;
  reviewedManagedInstallCompletionProcess?: string;
  reviewedManagedInstallCompletionTimeoutMinutes?: number;
  reviewedManagedUninstall?: Readonly<{
    executablePath: string;
    arguments: readonly string[];
    completionTimeoutMinutes: number;
  }>;
  reviewedExactUninstall?: Readonly<{
    executablePath: string;
    arguments: readonly string[];
    completionTimeoutMinutes: number;
  }>;
  reviewedArchiveUninstall?: Readonly<{
    relativePath: string;
    arguments: readonly string[];
    completionTimeoutMinutes: number;
  }>;
  reviewedMultiProductInstallDisplayNamePrefixes?: readonly string[];
  reviewedMultiProductInstallMinimumCount?: number;
  reviewedRegistryInstallEvidence?: Readonly<{
    keyPath: string;
    valueName: string;
    minimumDword: number;
  }>;
  reviewedAppxInstallEvidence?: Readonly<{
    packageName: string;
    publisherId: string;
    minimumVersion: string;
  }>;
}

const POSTGRESQL_PACKAGING_ADAPTER: ApplicationPackagingAdapter = {
  // EnterpriseDB's registered uninstaller is interactive unless BitRock's
  // unattended mode is supplied. Apply this to every versioned PostgreSQL
  // package ID so a new major release cannot silently lose the lifecycle fix.
  wingetId: 'PostgreSQL.PostgreSQL.*',
  // The vendor removes its server and bundled components asynchronously.
  // 16.15-1 needed 280 seconds; 16.15-3 was still removing files at the
  // generic five-minute deadline (QA run 34465115340). Keep exact ARP
  // removal authoritative while allowing a bounded fifteen-minute lifecycle.
  uninstallCompletionTimeoutMinutes: 15,
  reviewedUninstallArguments: [
    '--mode',
    'unattended',
    '--unattendedmodeui',
    'none',
  ],
};

export const VISUAL_STUDIO_MANAGED_INSTALL_PATHS = {
  // Visual Studio 2022 and newer full IDE editions use Program Files. Build
  // Tools 2022 remains below Program Files (x86), as documented by Microsoft's
  // unattended Build Tools deployment example. The shared Visual Studio
  // Installer also remains below Program Files (x86).
  'Microsoft.VisualStudio.BuildTools':
    '%ProgramFiles%\\Microsoft Visual Studio\\18\\BuildTools',
  'Microsoft.VisualStudio.Community':
    '%ProgramFiles%\\Microsoft Visual Studio\\18\\Community',
  'Microsoft.VisualStudio.Enterprise':
    '%ProgramFiles%\\Microsoft Visual Studio\\18\\Enterprise',
  'Microsoft.VisualStudio.Professional':
    '%ProgramFiles%\\Microsoft Visual Studio\\18\\Professional',
  // Visual Studio 2017 and 2019 are 32-bit products and use the versioned
  // Program Files (x86) instance root on 64-bit Windows.
  'Microsoft.VisualStudio.2017.BuildTools':
    '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2017\\BuildTools',
  'Microsoft.VisualStudio.2017.Community':
    '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2017\\Community',
  'Microsoft.VisualStudio.2017.Enterprise':
    '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2017\\Enterprise',
  'Microsoft.VisualStudio.2017.Professional':
    '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2017\\Professional',
  'Microsoft.VisualStudio.2019.BuildTools':
    '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2019\\BuildTools',
  'Microsoft.VisualStudio.2019.Community':
    '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2019\\Community',
  'Microsoft.VisualStudio.2019.Enterprise':
    '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2019\\Enterprise',
  'Microsoft.VisualStudio.2019.Professional':
    '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2019\\Professional',
  'Microsoft.VisualStudio.2022.BuildTools':
    '%ProgramFiles(x86)%\\Microsoft Visual Studio\\2022\\BuildTools',
  'Microsoft.VisualStudio.2022.Community':
    '%ProgramFiles%\\Microsoft Visual Studio\\2022\\Community',
  'Microsoft.VisualStudio.2022.Enterprise':
    '%ProgramFiles%\\Microsoft Visual Studio\\2022\\Enterprise',
  'Microsoft.VisualStudio.2022.Professional':
    '%ProgramFiles%\\Microsoft Visual Studio\\2022\\Professional',
} as const;

const SSMS_VISUAL_STUDIO_INSTALLER_WINGET_IDS = [
  'Microsoft.SQLServerManagementStudio.21',
  'Microsoft.SQLServerManagementStudio.21.Preview',
  'Microsoft.SQLServerManagementStudio.22',
  'Microsoft.SQLServerManagementStudio.22.Preview',
] as const;

/**
 * Reviewed application-specific behavior that cannot be derived safely from a
 * WinGet manifest. Keep this registry declarative: executable implementation
 * remains in the shared PSADT packagers and every effective value is included
 * in the QA execution-profile hash.
 */
export const APPLICATION_PACKAGING_ADAPTERS: readonly ApplicationPackagingAdapter[] = [
  {
    // The vendor manual section 2.3.2 documents quiet removal. Omit the optional
    // userfilesdelete flag so its default preserves the user's ELSTER data.
    // https://download.elster.de/download/authenticator/ElsterAuthenticator-Benutzerhandbuch.pdf
    wingetId: 'BayerischesLandesamtfuerSteuern.ElsterAuthenticator',
    reviewedUninstallArguments: ['-q'],
  },
  {
    // Lansweeper's Intune deployment guide documents this removal mode for
    // the registered LsAgent uninstaller; installation switches are separate.
    // https://www.lansweeper.com/blog/pro-tips/deploying-lsagent-with-intune/
    wingetId: 'Lansweeper.LsAgent',
    reviewedUninstallArguments: ['--mode', 'unattended'],
  },
  {
    // WithSecure's Intune deployment guide requires --silent for the registered
    // OneClient uninstaller. QA run 34599096712 captured fs_uninstall_32.exe
    // without arguments and correctly failed while its exact ARP key remained.
    // https://support.withsecure.com/userguides/data/pdf/wseep_portal_adminguide_eng.pdf
    wingetId: 'WithSecure.ElementsAgent',
    reviewedUninstallArguments: ['--silent'],
  },
  {
    // Amazon's official WinGet submission intentionally declares its user-scope
    // bootstrapper without switches and passed Microsoft's unattended validation
    // (winget-pkgs#94441). Preserve that exact argument-free vendor contract.
    wingetId: 'Amazon.Music',
    reviewedArgumentlessInstall: true,
    // The signed vendor uninstaller removes the app immediately but its exact
    // per-user registration remained for slightly more than ten minutes in
    // isolated QA run 32557346184.
    // Keep waiting for that exact identity rather than reporting failure while
    // the verified removal is still completing.
    uninstallCompletionTimeoutMinutes: 15,
  },
  {
    // ABB documents ADDLOCAL=ALL for a complete unattended RobotStudio
    // installation. The 2025.2 InstallShield wrapper also services Edge while
    // it runs, so keep the long-running nested process observable and bind the
    // resulting package to RobotStudio's exact MSI identity below.
    wingetId: 'ABB.RobotStudio',
    reviewedInstallArgumentsOverride: '/s /v"/qn ADDLOCAL=ALL /norestart"',
    reviewedInstallCompletionTimeoutMinutes: 15,
  },
  {
    // Ava Desktop's NSIS bootstrapper installs below the invoking account's
    // LocalAppData even though its WinGet manifest omits Scope. Running it as
    // LocalSystem records a systemprofile uninstaller that is absent by the
    // removal cycle. Keep the package in the intended signed-in user context.
    wingetId: 'AvaCC.AvaDesktop',
    requiredInstallScope: 'user',
  },
  {
    // Grok Bot installs per user below LocalAppData. Its deployment guidance
    // requires user context, so select WinGet's /currentuser entry.
    // https://docs.x.ai/grok-bot/deployment
    wingetId: 'xAI.GrokBot',
    requiredInstallScope: 'user',
  },
  {
    // SJMCL's Tauri NSIS configuration uses the default currentUser install
    // mode. WinGet omits Scope; keep QA and customer packages in user context.
    // https://github.com/UNIkeEN/SJMCL/blob/v1.3.2/src-tauri/tauri.windows.conf.json
    wingetId: 'SJMC.SJMCL',
    requiredInstallScope: 'user',
  },
  {
    // WinGet omits Scope. Run 38882720391 registered tldraw in SYSTEM's
    // user hive with the vendor uninstaller already missing at install capture.
    // Use the real user context; the physical missing-file mechanism is unconfirmed.
    wingetId: 'tldraw.tldraw-offline',
    requiredInstallScope: 'user',
  },
  {
    // Vendor NSIS uses the one-click per-user defaults; WinGet omits Scope.
    // Run 41131197837 captured an already-missing SYSTEM-profile uninstaller.
    // The physical missing-file mechanism remains unconfirmed.
    // https://github.com/OWASP/threat-dragon/blob/v2.6.2/td.vue/vue.config.js
    wingetId: 'OWASP.ThreatDragon',
    requiredInstallScope: 'user',
  },
  {
    // WinGet omits Scope; silent installation registers removal in HKCU.
    // Use the signed-in user instead of LocalSystem's disposable profile.
    wingetId: 'FunRoutine.WorkFlowy',
    requiredInstallScope: 'user',
  },
  {
    // T3 Code uses Electron Builder 26.16.1 one-click NSIS with the default
    // per-user mode. WinGet omits Scope; do not install in SYSTEM's profile.
    // https://github.com/pingdotgg/t3code/blob/v0.1.6/scripts/build-desktop-artifact.ts
    wingetId: 'T3Tools.T3Code',
    requiredInstallScope: 'user',
  },
  {
    // The vendor's assisted NSIS build retains the per-user default.
    // WinGet omits Scope, so do not run it below SYSTEM's user profile.
    wingetId: 'GarboMuffin.TurboWarp',
    requiredInstallScope: 'user',
  },
  {
    // The vendor NSIS source requests user execution, installs in LocalAppData
    // and registers removal in HKCU. WinGet explicitly labels these bytes as
    // machine scope; retain that selection while correcting execution context.
    // https://github.com/zyzsdy/NegativeEncoder/blob/v5.2.0.0/install/NegativeEncoder.nsi
    wingetId: 'TedZyzsdy.NegativeEncoder',
    requiredInstallScope: 'user',
    reviewedInstallerSelectionScope: 'machine',
  },
  {
    // Luniq's published Electron Builder configuration sets NSIS perMachine to
    // false and allowElevation to false. WinGet currently omits Scope, so the
    // generic machine default installs below LocalSystem's systemprofile and
    // captures an uninstaller path that is unavailable by the removal cycle.
    // Keep QA and customer Intune packages in the vendor-supported user context.
    // https://github.com/saraansx/Luniq-Music/blob/main/electron-builder.json
    wingetId: 'saraansx.Luniq',
    requiredInstallScope: 'user',
  },
  {
    // Ente Photos 1.7.27 is built with Electron Builder's one-click NSIS
    // target and does not enable perMachine. Electron Builder therefore uses
    // its per-user default. WinGet omits Scope; running the same installer as
    // LocalSystem placed its registration below systemprofile and the captured
    // uninstaller was unavailable by the removal cycle. Keep both QA and the
    // shared customer PSADT package in the vendor-supported user context.
    // https://github.com/ente/ente/blob/photos-desktop-v1.7.27/desktop/electron-builder.yml
    wingetId: 'ente-io.photos-desktop',
    requiredInstallScope: 'user',
  },
  {
    // GreenTunnel's assisted NSIS installer explicitly sets perMachine: false.
    // WinGet omits Scope; the LocalSystem lifecycle captured an unavailable
    // systemprofile uninstaller. Use the supported signed-in user context in
    // both QA and customer packages, retaining the exact registered identity.
    // https://github.com/SadeghHayeri/GreenTunnel/blob/v3.0.5/apps/desktop/electron-builder.yml
    wingetId: 'SadeghHayeri.GreenTunnel',
    requiredInstallScope: 'user',
  },
  {
    // Arvis 0.14.6 is built with Electron Builder's default one-click NSIS
    // target and does not enable perMachine. WinGet omits Scope, so the generic
    // machine default installs below LocalSystem's disposable systemprofile and
    // captures an uninstaller path that is unavailable by the removal cycle.
    // Keep QA and customer Intune packages in the vendor-supported user context.
    // https://github.com/jopemachine/arvis/blob/v0.14.6/package.json
    wingetId: 'jopemachine.Arvis',
    requiredInstallScope: 'user',
  },
  {
    // UniClipboard's NSIS installer supports only HKCU/current-user scope.
    // https://github.com/UniClipboard/UniClipboard/blob/v1.5.0/apps/gui-go/windows/installer.nsi
    // Run 40449849261 captured SYSTEM registration; its missing-file cause is unconfirmed.
    wingetId: 'UniClipboard.UniClipboard',
    requiredInstallScope: 'user',
  },
  {
    // Orca 1.4.242 uses Electron Builder 26.15.3's default one-click NSIS
    // target without perMachine. Run 40473461347 registered an unavailable
    // systemprofile uninstaller; keep QA and customer packages in user scope.
    // The physical missing-file mechanism remains unconfirmed.
    // https://github.com/stablyai/orca/blob/v1.4.242/config/electron-builder.config.cjs
    wingetId: 'StablyAI.Orca',
    requiredInstallScope: 'user',
  },
  {
    // YouTube Music 3.12.1 uses Electron Builder's one-click NSIS web
    // installer without perMachine. Run 52793126278 registered a per-user
    // uninstaller under systemprofile that QA could not find.
    // https://github.com/pear-devs/pear-desktop/blob/v3.12.1/electron-builder.yml
    wingetId: 'th-ch.YouTubeMusic',
    requiredInstallScope: 'user',
  },
  {
    // Numara's assisted NSIS installer defaults to per-user mode. Select its
    // supported all-users mode explicitly for the machine installation profile.
    // https://github.com/bornova/numara-calculator/blob/v7.6.3/electron-builder.yml
    wingetId: 'bornova.numara',
    requiredInstallScope: 'machine',
    reviewedInstallArguments: ['/allusers'],
  },
  {
    // OneKey 6.6.3 uses Electron Builder 26.4.0 assisted NSIS, which defaults
    // to per-user installation. Select its supported all-users mode explicitly
    // so the machine profile installs and captures the same vendor identity.
    // https://github.com/OneKeyHQ/app-monorepo/blob/v6.6.3/apps/desktop/electron-builder-win.config.js
    wingetId: 'OneKey.OneKey',
    requiredInstallScope: 'machine',
    reviewedInstallArguments: ['/allusers'],
  },
  {
    // SPlayer 3.1.1 uses Electron Builder 26.8.1 assisted NSIS, whose silent
    // default is per-user. Select its supported all-users mode so the declared
    // machine scope does not register a remover below LocalSystem's profile.
    // https://github.com/SPlayer-Dev/SPlayer/blob/v3.1.1/electron-builder.config.ts
    wingetId: 'imsyy.SPlayer',
    requiredInstallScope: 'machine',
    reviewedInstallArguments: ['/allusers'],
  },
  {
    // zyfun 3.4.7 uses Electron Builder's assisted NSIS mode and a custom
    // installer hook that installs the machine-wide VC++ runtime when missing.
    // Its default current-user silent path can therefore wait indefinitely on
    // prerequisite elevation. Electron Builder 26.8.1 explicitly accepts
    // /allusers for this assisted mode; run the signed installer as LocalSystem
    // so the prerequisite and app both complete in a serviceable machine scope.
    // https://github.com/Hiram-Wong/zyfun/blob/v3.4.7/electron-builder.yml
    // https://github.com/Hiram-Wong/zyfun/blob/v3.4.7/build/nsis-installer.nsh
    // https://github.com/electron-userland/electron-builder/blob/electron-builder%4026.8.1/packages/app-builder-lib/templates/nsis/assistedInstaller.nsh
    wingetId: 'HiramWong.zyfun',
    requiredInstallScope: 'machine',
    reviewedInstallArguments: ['/allusers'],
  },
  {
    // ElegantClipboard's tagged Tauri v2 configuration explicitly builds its
    // NSIS installer with installMode=currentUser, while the WinGet manifest
    // omits Scope. The generic machine default installs below LocalSystem's
    // systemprofile and registers an uninstall.exe path that is already absent
    // by the managed removal cycle. Keep the package in the intended signed-in
    // user context so customer deployment and QA share the vendor's lifecycle.
    wingetId: 'Y-ASLant.ElegantClipboard',
    requiredInstallScope: 'user',
  },
  {
    // Android Apps Manager is built with Tauri v2 and does not override the
    // NSIS install mode, so Tauri's current-user default applies. Its WinGet
    // manifest omits Scope; running those bytes as LocalSystem installs below
    // systemprofile and registers an uninstall.exe path that is unavailable by
    // the managed removal cycle. Keep QA and customer packages in the intended
    // signed-in user context instead.
    // https://github.com/SimStm/android-apps-manager/blob/main/app/src-tauri/tauri.conf.json
    wingetId: 'SIMSDEV.AndroidAppsManager',
    requiredInstallScope: 'user',
  },
  {
    // WowUp Beta's NSIS installer registers its application below the invoking
    // account's LocalAppData even though WinGet omits Scope. Running it as
    // LocalSystem records an uninstaller below systemprofile that is already
    // unavailable by the managed removal cycle. Keep QA and customer packages
    // in the intended signed-in user context instead.
    // https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32948950629
    wingetId: 'WowUp.Wowup.Beta',
    requiredInstallScope: 'user',
  },
  {
    // Switchbar's NSIS installer also registers below the invoking account's
    // LocalAppData while WinGet omits Scope. LocalSystem therefore captures an
    // uninstaller below systemprofile that is unavailable by the managed
    // removal cycle. Keep QA and customer packages in the signed-in user's
    // context instead.
    // https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32951625105
    wingetId: 'WebCatalogLtd.Switchbar',
    requiredInstallScope: 'user',
  },
  {
    // Somiibo's NSIS installer registers its application below the invoking
    // account's LocalAppData even though WinGet omits Scope. Isolated QA run
    // 33164837340 captured an uninstaller below LocalSystem's systemprofile
    // that was already unavailable by the managed removal cycle. Keep QA and
    // customer Intune packages in the signed-in user's persistent profile.
    wingetId: 'ITWCreativeWorks.Somiibo',
    requiredInstallScope: 'user',
  },
  {
    // SeqLens' NSIS installer registers below the invoking account's
    // LocalAppData even though WinGet omits Scope. Running it as LocalSystem
    // records an uninstaller below systemprofile that is unavailable for the
    // managed removal cycle. Keep QA and customer Intune packages in the
    // intended signed-in user context instead.
    // https://github.com/ugurkocde/IntuneGet-Workflows/actions/runs/32977854917
    wingetId: 'SeqLens.SeqLens',
    requiredInstallScope: 'user',
  },
  {
    // Zalo's NSIS bootstrapper is per-user even though its WinGet manifest
    // currently omits Scope. Under LocalSystem it registers a disposable
    // systemprofile path and leaves no usable vendor uninstaller.
    wingetId: 'VNGCorp.Zalo',
    requiredInstallScope: 'user',
  },
  {
    // Notesnook's official Electron Builder configuration uses one-click NSIS
    // without enabling perMachine. Its WinGet manifest omits Scope, so the
    // generic machine default registers an uninstaller below LocalSystem's
    // disposable systemprofile. Keep QA, portal packages, and auto-updates in
    // the vendor-supported signed-in user context.
    // https://github.com/streetwriters/notesnook/blob/v3.4.5/apps/desktop/electron-builder.config.js
    wingetId: 'Streetwriters.Notesnook',
    requiredInstallScope: 'user',
  },
  {
    // Youdao's signed NSIS installer requests `asInvoker` and its WinGet
    // manifest omits Scope. Treating that omission as machine scope launches
    // the per-user bootstrapper under LocalSystem, where it exits immediately
    // without creating an application or uninstall registration.
    wingetId: 'Youdao.YoudaoTranslate',
    requiredInstallScope: 'user',
  },
  {
    // xTool Studio's NSIS bootstrapper likewise installs below the invoking
    // account's LocalAppData even when the WinGet manifest is selected as a
    // machine package. LocalSystem therefore registers an uninstaller below
    // systemprofile that is unavailable for the later Intune removal cycle.
    wingetId: 'Makeblock.xToolStudio',
    requiredInstallScope: 'user',
    // Select and attest the machine-labelled Nullsoft installer for per-user execution.
    reviewedInstallerSelectionScope: 'machine',
  },
  {
    // Appium Inspector's own Electron Builder configuration uses assisted NSIS
    // without enabling perMachine. WinGet currently labels the installer as
    // machine scope, which installs into LocalSystem's disposable systemprofile
    // and registers an uninstaller that is unavailable for the later Intune
    // removal cycle. Run the package in the intended signed-in user context.
    wingetId: 'AppiumDevelopers.AppiumInspector',
    requiredInstallScope: 'user',
    // Keep selecting and attesting the exact machine-labelled WinGet bytes;
    // only their execution context is corrected by the reviewed adapter.
    reviewedInstallerSelectionScope: 'machine',
  },
  {
    // Zoho Mail's WinGet manifest labels its Nullsoft installer as machine
    // scope, but isolated QA run 33130665727 proved that it registers the app
    // below the invoking account's LocalAppData. Under LocalSystem, the exact
    // captured uninstaller resolves below systemprofile and is already absent
    // by the managed removal cycle. Keep selecting the same machine-labelled
    // bytes while executing the shared QA/customer package as the signed-in
    // user, where the vendor's per-profile lifecycle can persist.
    wingetId: 'Zoho.Mail',
    requiredInstallScope: 'user',
    reviewedInstallerSelectionScope: 'machine',
  },
  {
    // BarryCarlyon Extension Tools is cataloged as a machine-scoped Nullsoft
    // installer, but isolated LocalSystem QA run 33145440547 captured its
    // application and uninstall registration below systemprofile LocalAppData.
    // The registered uninstaller was already unavailable by managed removal.
    // Keep selecting the exact machine-labelled bytes while executing the
    // shared QA/customer package in the signed-in user's persistent profile.
    wingetId: 'BarryCarlyon.BarryCarlyonExtensionTools',
    requiredInstallScope: 'user',
    reviewedInstallerSelectionScope: 'machine',
  },
  {
    // FightPlanner is cataloged as a machine-scoped Nullsoft installer, but
    // isolated LocalSystem QA run 33148960390 captured its application and
    // uninstall registration below systemprofile LocalAppData. The registered
    // uninstaller was already unavailable by managed removal. Keep selecting
    // the exact machine-labelled bytes while executing the shared QA/customer
    // package in the signed-in user's persistent profile.
    wingetId: 'ShatteredChaos.FightPlanner',
    requiredInstallScope: 'user',
    reviewedInstallerSelectionScope: 'machine',
  },
  {
    // UHK Agent is built with Electron Builder's assisted NSIS profile
    // (oneClick: false) without perMachine. Electron Builder defaults that
    // profile to per-user installation. WinGet currently omits Scope, so the
    // generic machine default installs below LocalSystem's LocalAppData and
    // registers an unusable systemprofile uninstaller. Keep QA and customer
    // Intune packages in the intended signed-in user context instead.
    wingetId: 'UltimateGadgetLaboratories.UHKAgent',
    requiredInstallScope: 'user',
  },
  {
    // Equibop's assisted NSIS hook seeds both scopes with LocalAppData.
    // Select the signed-in user and explicit current-user mode together so
    // the seeded HKLM value cannot force a silent machine installation.
    // https://github.com/Equicord/Equibop/blob/v3.3.2/build/installer.nsh
    wingetId: 'Equicord.Equibop',
    requiredInstallScope: 'user',
    reviewedInstallArguments: ['/currentuser'],
  },
  {
    // SeaMeet Snap Recorder's Nullsoft installer writes its application and
    // exact uninstall registration below the invoking account's LocalAppData,
    // while its WinGet manifest omits Scope. Under LocalSystem, QA run
    // 33046444278 captured a systemprofile uninstaller that was already absent
    // by the managed removal cycle. Keep the shared customer package and QA
    // lifecycle in the intended signed-in user context instead.
    wingetId: 'SeasaltAI.SeaMeetSnapRecorder',
    requiredInstallScope: 'user',
  },
  {
    // Brity Meeting is an interactive desktop client whose WinGet manifest
    // supplies -s but omits Scope. Under LocalSystem, QA run 33050008107 saw
    // the installer exit 1 without creating its declared uninstall entry or
    // any detectable application. Run the identical reviewed vendor command
    // in the intended signed-in user context instead of systemprofile.
    wingetId: 'SamsungSDS.BrityMeeting',
    requiredInstallScope: 'user',
  },
  {
    // RedisInsight 3.4.2's tagged Electron Builder configuration explicitly
    // sets NSIS perMachine=false. WinGet omits Scope, so the generic machine
    // default installs below LocalSystem's disposable systemprofile and records
    // an uninstaller that is gone by the removal cycle. Keep the shared customer
    // package and QA lifecycle in the vendor's intended signed-in user context.
    // https://github.com/RedisInsight/RedisInsight/blob/3.4.2/electron-builder.json
    wingetId: 'RedisInsight.RedisInsight',
    requiredInstallScope: 'user',
  },
  {
    // Viber's MSI is declared machine-scope by WinGet, but its Directory
    // table targets LocalAppData. Under LocalSystem that resolves to the
    // system profile and the vendor's VerifyInstalledFiles action rolls the
    // installation back with 1603. Run the same PSADT package in the signed-in
    // user's context so both the application and its uninstall registration
    // belong to the intended user instead of the disposable system profile.
    wingetId: 'Rakuten.Viber',
    requiredInstallScope: 'user',
    // Select and attest the machine-labelled MSI for per-user execution.
    reviewedInstallerSelectionScope: 'machine',
  },
  {
    // Tor Browser's official Windows package is a user-scope NSIS extractor,
    // not an ARP-registered application. Tor documents that the default
    // installation is the user's Desktop\Tor Browser folder and that removal
    // consists of deleting that folder. Model that exact extracted-directory
    // lifecycle instead of waiting for an uninstall registry entry that the
    // vendor intentionally does not create.
    wingetId: 'TorProject.TorBrowser',
    requiredInstallScope: 'user',
    reviewedManagedInstallDirectory: '%USERPROFILE%\\Desktop\\Tor Browser',
  },
  {
    // Olive 0.1.x's official NSIS source installs the x64 payload directly to
    // $PROGRAMFILES64\Olive and writes $INSTDIR\uninstall.exe, but deliberately
    // creates no Add/Remove Programs registration. Verify the exact application
    // binary and invoke that exact vendor uninstaller instead of attempting to
    // select unrelated ARP changes made while the installer is running.
    wingetId: 'OliveTeam.OliveVideoEditor',
    requiredInstallScope: 'machine',
    reviewedManagedInstallDirectory: '%ProgramW6432%\\Olive',
    reviewedManagedInstallEvidenceFile:
      '%ProgramW6432%\\Olive\\olive-editor.exe',
    reviewedManagedInstallCompletionTimeoutMinutes: 5,
    reviewedManagedUninstall: {
      executablePath: '%ProgramW6432%\\Olive\\uninstall.exe',
      arguments: ['/S'],
      completionTimeoutMinutes: 5,
    },
  },
  {
    // Teradata documents silent suite removal through the suite-specific
    // silent_uninstall.bat file shipped in the same Windows archive. The
    // generic InstallShield ARP command is asynchronous and leaves the exact
    // suite registration installed under LocalSystem. Retain the trusted
    // archive in every PSADT package and execute the documented batch contract
    // so QA and customer Intune deployments share the same lifecycle.
    wingetId: 'Teradata.TTUOdbc',
    reviewedArchiveUninstall: {
      relativePath: 'TeradataODBC\\silent_uninstall.bat',
      arguments: ['ALL'],
      completionTimeoutMinutes: 15,
    },
  },
  {
    // ARES Commander 2022's signed 578 MB bootstrapper keeps its MSI
    // transaction alive without PSADT log activity beyond the generic QA
    // inactivity window. Production QA run 33353784275 observed the exact MSI
    // registration while that transaction still owned Windows Installer. Keep
    // the manifest-provided /silent contract and exact ARP lifecycle, but make
    // the shared customer and QA wait observable and bounded.
    wingetId: 'Graebert.AresCommander.2022',
    reviewedInstallCompletionTimeoutMinutes: 15,
  },
  {
    // darktable's official CPack/NSIS installer writes its ARP registration
    // only after the complete application tree has been extracted. The signed
    // 5.6.0 package can therefore remain quiet longer than the generic QA
    // inactivity window even though /S is the correct vendor contract. A
    // clean 8 GB VM extracted 3,071 files without reaching ARP registration
    // inside ten minutes, so use the reviewed long-installer ceiling. Keep the
    // same installer and ARP lifecycle, while the shared wait makes both QA
    // and customer Intune packages observable and fail closed.
    wingetId: 'darktable.darktable',
    reviewedInstallCompletionTimeoutMinutes: 15,
  },
  {
    // Retoolkit's official Inno package installs a large, explicitly selected
    // reverse-engineering toolset. Isolated LocalSystem QA runs 33428216044 and
    // 33434832863 showed the exact vendor process active at the reviewed 15- and
    // 30-minute ceilings respectively. In both cases its exact ARP entry appeared
    // shortly after the timeout and its registered uninstaller removed the app
    // cleanly. Preserve WinGet's /VERYSILENT component contract and use a
    // reviewed 45-minute ceiling to leave bounded headroom on slower Intune
    // devices while keeping QA and customer packages observable and fail closed.
    wingetId: 'mentebinaria.retoolkit',
    reviewedInstallCompletionTimeoutMinutes: 45,
  },
  {
    // Office Click-to-Run downloads the full build during setup. Keep WinGet's
    // configure arguments and allow a bounded wait on slower connections.
    wingetId: 'Microsoft.Office',
    reviewedInstallCompletionTimeoutMinutes: 45,
  },
  {
    // FlashPrint 5.8.3 is distributed as a ZIP containing an Advanced
    // Installer bootstrapper. Its manifest-provided unattended command stays
    // alive without observable file-system activity for longer than the
    // generic QA inactivity window before it completes registration. Keep the
    // vendor command and normal ARP lifecycle, but make the shared packager
    // wait observable and bounded for both QA and customer Intune packages.
    wingetId: 'Flashforge.FlashPrint',
    reviewedInstallCompletionTimeoutMinutes: 15,
  },
  {
    // MaxTo 3 uses Velopack's documented per-user Setup.exe contract. Its
    // --silent installation can remain quiet beyond the generic QA inactivity
    // window while app hooks finish. Keep that vendor command and user scope,
    // but opt the shared QA/customer package into the observable, bounded wait.
    wingetId: 'Domino.MaxTo',
    requiredInstallScope: 'user',
    reviewedInstallCompletionTimeoutMinutes: 15,
  },
  {
    // SEGGER Embedded Studio's official unattended command created the full
    // application tree and ARP registration during QA, but the vendor process
    // remained quiet longer than the generic inactivity window. Preserve the
    // official --silent --accept-license contract and make the shared PSADT
    // wait observable and bounded for both QA and customer Intune packages.
    wingetId: 'Segger.EmbeddedStudioARM',
    reviewedInstallCompletionTimeoutMinutes: 15,
  },
  {
    // ZeeDrive's official MSI is a command wrapper that deliberately does not
    // register in Add/Remove Programs. Thinkscape documents COMMAND=Install,
    // versioned Program Files detection, and direct directory removal for its
    // Intune lifecycle. Keep that exact no-ARP contract shared by QA and
    // customer packages instead of attempting to capture dependency ARP noise.
    wingetId: 'Thinkscape.ZeeDrive',
    reviewedInstallArguments: ['COMMAND=Install'],
    reviewedManagedInstallDirectory:
      '%ProgramFiles%\\Thinkscape Zee Drive\\<VERSION>',
    reviewedManagedInstallEvidenceFile:
      '%ProgramFiles%\\Thinkscape Zee Drive\\<VERSION>\\ZeeDrive.exe',
    reviewedManagedInstallCompletionTimeoutMinutes: 5,
  },
  {
    // Analog Devices documents this enterprise/server mode for silent SYSTEM
    // deployment. It prevents the MSI from extracting example data into the
    // LocalSystem AppData profile, which otherwise rolls back with exit 1603.
    wingetId: 'AnalogDevices.LTspice',
    reviewedInstallArguments: ['MY_SPECIAL_MODE=2'],
  },
  {
    // Google Earth Pro is a plain EXE whose winget manifest declares
    // InstallerSwitches.Silent as OMAHA=1 (Google's only unattended property).
    // The generic parser drops a leading NAME=value tail for EXE installers, so
    // the catalog default carried no arguments and the packaging contract
    // rejected every deployment. Supply the manifest-declared property here for
    // both QA and customer packages; the installer still passes the hash and
    // reputation checks. Reviewed install arguments are honored by the hosted
    // PowerShell generator only; the self-hosted packager keeps the generic
    // switch handling (known gap, issue 2240).
    wingetId: 'Google.EarthPro',
    reviewedInstallArguments: ['OMAHA=1'],
  },
  {
    // Egnyte Desktop App 4.2.1 and newer requires this documented property
    // whenever an MDM package suppresses the installer-requested reboot.
    // PSADT adds REBOOT=ReallySuppress for managed installs, so keep the
    // vendor's update-on-boot contract in both QA and customer packages.
    wingetId: 'Egnyte.EgnyteDesktopApp',
    reviewedInstallArguments: ['ED_UPDATE_ON_BOOT=1'],
  },
  {
    // BlueJ 6.0.0 is a dual-purpose WiX MSI. Windows Installer 5 requires
    // ALLUSERS=2 with MSIINSTALLPERUSER=1 to select its per-user registration
    // context; the older ALLUSERS=0 example leaves this package failing under a
    // limited-rights account. Its silent UI also leaves INSTALLDIR rooted below
    // Program Files, so pin that directory to LocalAppData for QA and customers.
    wingetId: 'BlueJTeam.BlueJ',
    requiredInstallScope: 'user',
    reviewedInstallArgumentsOverride:
      '/qn /norestart ALLUSERS=2 MSIINSTALLPERUSER=1 INSTALLDIR="%LOCALAPPDATA%\\Programs\\BlueJ"',
  },
  {
    // PDFsam documents this exact MSI command for managed Windows deployment.
    // WinGet currently publishes /quiet with only SKIPTHANKSPAGE, which can
    // leave the WiX install inactive under non-interactive LocalSystem. Keep
    // the vendor's full property set in both customer and QA packages.
    wingetId: 'PDFsam.PDFsam',
    reviewedInstallArgumentsOverride:
      '/qb /norestart CHECK_FOR_UPDATES=false DONATE_NOTIFICATION=false SKIPTHANKSPAGE=Yes',
  },
  {
    // PTC's bootstrapper forwards MSI properties only when they immediately
    // follow /v. The community manifest's separated `/v /quiet /norestart`
    // command can install the payload but return an error before IntuneGet can
    // verify it and write detection evidence. PTC documents ADDLOCAL="ALL"
    // with /qn for a complete unattended Creo View Express installation.
    wingetId: 'PTC.CreoView.Express',
    reviewedInstallArgumentsOverride: '/vADDLOCAL="ALL" /qn /norestart',
  },
  {
    // Total Commander registers its exact tcunin64.exe/tcuninst.exe product
    // uninstaller without arguments, which opens the interactive removal UI
    // behind a non-interactive Intune session. Ghisler documents /0 through /7
    // as the unattended uninstall modes; /7 removes the program, shortcuts,
    // and settings. Append it only to the exact captured Total Commander ARP
    // command so QA and customer packages share the supported lifecycle.
    wingetId: 'Ghisler.TotalCommander',
    reviewedUninstallArguments: ['/7'],
  },
  {
    // Apryse documents -q as the unattended Windows uninstall switch for the
    // install4j-based Xodo/PDF Studio family. The registered Xodo PDF Reader
    // command omits it, which leaves the confirmation flow waiting in a
    // non-interactive Intune session. Append the vendor's quiet contract to
    // the exact captured product-specific uninstaller for QA and customers.
    wingetId: 'Apryse.XodoPDFReader',
    reviewedUninstallArguments: ['-q'],
  },
  {
    // Product Portal registers its exact product uninstaller without quiet
    // arguments (QA run 34878280391). WinGet declares --mode unattended;
    // InstallBuilder supports the same mode for its generated uninstallers:
    // https://installbuilder.com/uninstall-functionality-screenshot
    // Keep registry-owned identity, bounded completion, and removal verification.
    wingetId: 'iZotope.ProductPortal',
    reviewedUninstallArguments: ['--mode', 'unattended'],
  },
  {
    // OpenWebStart documents its Windows payload as an install4j application
    // with a root-level uninstall.exe. The registered command is interactive,
    // and the generic framework detector cannot infer install4j from WinGet's
    // bare `-q` install switch. Append install4j's unattended removal contract
    // to the exact captured product uninstaller for both QA and customers.
    wingetId: 'karakun.OpenWebStart',
    reviewedUninstallArguments: [
      '-q',
      '-Dinstall4j.suppressUnattendedReboot=true',
    ],
  },
  {
    // The official MSYS2 installer always targets C:\msys64 for this WinGet
    // profile and documents its Qt Installer Framework removal command. The
    // catalog name (`MSYS2 Installer`) differs from the registered product
    // (`MSYS2 <version>`), so capture that reviewed identity and use the
    // vendor's headless arguments with the registry-discovered uninstaller for
    // QA and customer packages. Keeping path discovery registry-owned avoids
    // weakening the reviewed exact-path allowlist for root-level executables.
    wingetId: 'MSYS2.MSYS2',
    reviewedUninstallArguments: ['pr', '--confirm-command'],
  },
  {
    // Sonos' compressed InstallShield launcher does not reliably install in a
    // non-interactive LocalSystem session. Create the vendor-supported
    // administrative image in the target context, validate its MSI against the
    // manifest-owned product identity, and install that MSI through PSADT for
    // both QA and customers.
    wingetId: 'Sonos.Controller',
    reviewedInstallShieldAdministrativeImage: {
      expectedMsiFileName: 'Sonos.msi',
    },
  },
  {
    // Surfshark 6.16 registers the same exact display identity twice: one
    // visible primary MSI and one hidden MSI system component. QA run
    // 32654170672 proved that SystemComponent is the only bounded distinction.
    // Select the single visible entry only after ordinary identity matching;
    // zero or multiple visible matches remain an ambiguity failure.
    wingetId: 'Surfshark.Surfshark',
    reviewedPreferVisiblePrimaryUninstallRegistration: true,
  },
  {
    // The official CLI manifest distributes the Secure Connect SDK bundle.
    // Run 34838391079 observed its visible SDK wrapper, hidden SDK/driver
    // MSIs, and an unrelated Edge update. Bind the exact registered SDK name;
    // select only one visible match and retain its captured removal command.
    wingetId: 'NTKERNEL.WireSockVPNClientCLI',
    reviewedRegistryUninstallDisplayName: 'WireSock Secure Connect SDK',
    reviewedPreferVisiblePrimaryUninstallRegistration: true,
  },
  {
    // HP replaced Poly Lens Desktop with Poly Studio Desktop in 5.1 while the
    // old Poly.PolyLens WinGet entry remained mapped to the exact same MSI as
    // Poly.PolyStudio. The transitional MSI does not retain its own published
    // ProductCode or the old `Poly Lens` ARP name after its chained install.
    // Capture the single observed `Poly Studio` registration instead; the
    // generated package persists its exact key and command for safe removal.
    wingetId: 'Poly.PolyLens',
    reviewedRegistryUninstallDisplayName: 'Poly Studio',
  },
  {
    // The catalog title differs from the vendor's exact registration. Bind only
    // UDS Client so its bundled runtimes cannot become uninstall candidates.
    wingetId: 'VirtualCable.UDSClient',
    reviewedRegistryUninstallDisplayName: 'UDS Client',
  },
  {
    // The 2.7.18 NSIS installer registers its primary product as `jamovi`,
    // despite the WinGet manifest declaring `Jamovi Desktop`. QA run
    // 32913050396 observed that exact ARP identity alongside Visual C++ runtime
    // changes, so capture only `jamovi` and keep every broader match fail-closed.
    wingetId: 'Jamovi.Desktop.Current',
    reviewedRegistryUninstallDisplayName: 'jamovi',
  },
  {
    // AionUi Community 2.1.53 is rebuilt from the exact upstream AionUi tag,
    // whose Electron Builder configuration fixes `productName` and
    // `uninstallDisplayName` to `AionUi`. The community WinGet entry instead
    // uses `AionUi Community` as its catalog title. QA run 33323249252 observed
    // one added ARP entry but correctly refused to capture it through the
    // mismatched catalog name. Bind QA and customer packages to the exact,
    // vendor-defined `AionUi` identity while every broader match stays closed.
    // https://github.com/iOfficeAI/AionUi/blob/v2.1.53/packages/desktop/electron-builder.yml
    wingetId: 'Lumysia.AionUiCommunity',
    reviewedRegistryUninstallDisplayName: 'AionUi',
  },
  {
    // The Tauri NSIS package registers the vendor productName rather than
    // its catalog title. Capture only that exact registration for both QA
    // and customer packages; other changed registrations remain excluded.
    wingetId: 'TongTianLu.TongTopStore',
    reviewedRegistryUninstallDisplayName: 'tongtop-store',
  },
  {
    // The 1.5.6-beta.1 catalog metadata calls the product `QTTabBar`, while the
    // nested MSI registers `QTTabBar 1.5.6.1 Beta(2024)`. QA run 33202083278
    // observed exactly one visible indiff MSI registration with that identity.
    // Bind both QA and customer packages to the exact ARP name so the stable
    // key and uninstall command can be captured without widening matching.
    wingetId: 'indiff.QTTabBar',
    reviewedRegistryUninstallDisplayName: 'QTTabBar 1.5.6.1 Beta(2024)',
  },
  {
    // IrfanView registers iv_uninstall.exe without the vendor's case-sensitive
    // unattended switch. Under LocalSystem the interactive command exits while
    // IrfanView64 remains registered (QA run 32918339448). IrfanView's official
    // FAQ documents `iv_uninstall.exe /silent` for unattended removal, so append
    // that exact switch to the captured ARP command for QA and customer packages.
    wingetId: 'IrfanSkiljan.IrfanView',
    reviewedUninstallArguments: ['/silent'],
  },
  {
    // Azure Data Studio 1.52.0 enables runcode on silent installs. Its Inno
    // AppMutex can then block removal while the editor is running. Deselect
    // only that launch task, as in the VS Code package.
    wingetId: 'Microsoft.Azure.DataStudio',
    reviewedInstallArguments: ['/MERGETASKS=!runcode'],
  },
  {
    // WinZip 4.0.12218.0 rolled back at ProcessComponents in user scope.
    // It registers a component under Program Files (x86), likely requiring elevation.
    wingetId: 'Corel.WinZip.SelfExtractor',
    requiredInstallScope: 'machine',
  },
  {
    // Exclaimer 1.21.0.0 rolled back at ProcessComponents in user scope.
    // The same MSI passed QA with the published machine scope entry.
    wingetId: 'Exclaimer.CloudSignatureUpdateAgent',
    requiredInstallScope: 'machine',
  },
  {
    // TreeSize's dual-mode Inno installer defaults to the invoking account even
    // when the catalog declares machine scope. Under LocalSystem that places the
    // app and its uninstaller below the 32-bit system profile, where silent
    // removal never clears the exact registration. Inno's reviewed /ALLUSERS
    // contract selects administrative install mode and the machine-wide
    // Program Files/HKLM lifecycle required by Intune.
    wingetId: 'JAMSoftware.TreeSize',
    requiredInstallScope: 'machine',
    reviewedInstallArgumentsOverride:
      '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /ALLUSERS',
  },
  {
    // WPS Office is cataloged as a per-user EXE, but the signed installer
    // elevates even with its exact -S switch. A standard-user launch therefore
    // ends at the unattended UAC boundary without creating the registered
    // product. Run that same vendor command in the already-elevated
    // LocalSystem context used by managed Intune deployment.
    wingetId: 'Kingsoft.WPSOffice',
    requiredInstallScope: 'machine',
    reviewedInstallerSelectionScope: 'user',
  },
  {
    // TeamSpeak 6 Beta's WinGet manifest declares Scope: user while its WiX
    // command explicitly requests ALLUSERS=1 and its installation metadata
    // targets Program Files. Running that contradictory contract as a standard
    // user makes Windows Installer fail with 1603 before registering the
    // product (QA run 33215101419). Keep selecting the exact user-scoped
    // manifest entry, but execute its reviewed all-users MSI contract as
    // LocalSystem so QA and customer Intune packages share the machine-wide
    // lifecycle authored by the vendor command.
    wingetId: 'TeamSpeakSystems.TeamSpeakClient.Beta.6',
    requiredInstallScope: 'machine',
    reviewedInstallerSelectionScope: 'user',
  },
  {
    // Simple Hydraulic Calculator registers a small NSIS bootstrap uninstaller
    // that does not complete for a bare /S invocation (QA runs 33219132479 and
    // 33220015102). NSIS requires the special _?= install-directory tail to
    // remain last and unquoted. PSADT quotes a multi-item argument array when
    // this path contains spaces, so keep the complete vendor command line in
    // one element; PSADT 4.1.8 passes a single element through verbatim. Even
    // with that exact command the vendor process remains blocked behind its
    // product-specific confirmation in session 0 (run 33223161038). Drive only
    // the first button on a window that contains the exact product name and is
    // owned by the newly started, path-verified uninstaller. The captured ARP
    // key remains the authoritative completion signal for QA and customers.
    wingetId: 'Igneus.SimpleHydraulicCalculator',
    reviewedExactUninstall: {
      executablePath:
        '%ProgramFiles(x86)%\\Igneus\\SHC\\shc2uninstall.exe',
      arguments: ['/S _?=%ProgramFiles(x86)%\\Igneus\\SHC'],
      completionTimeoutMinutes: 5,
    },
    reviewedUninstallWindowAutomation: {
      processName: 'shc2uninstall.exe',
      steps: [
        {
          windowText: 'Simple Hydraulic Calculator',
          buttonIndex: 1,
          timeoutSeconds: 60,
        },
      ],
    },
  },
  {
    // dotPeek registers a versioned JetBrains.Platform.Installer command with
    // /HostsToRemove and /PerMachine, but that command opens the interactive
    // removal path unless JetBrains' documented /Silent=True switch is also
    // present. Append only that vendor-owned mode to the exact captured ARP
    // command and keep the versioned host identity unchanged.
    wingetId: 'JetBrains.dotPeek',
    reviewedUninstallArguments: ['/Silent=True'],
  },
  {
    // Epson's setup.exe /R opens a window. The winget manifest uses /NODISP
    // for silent installation. A published deployment pairs it with -sms:
    // https://forum.tranquil.it/en/viewtopic.php?t=4337
    // Epson does not document this combination. Verify it in the QA lifecycle.
    wingetId: 'EPSON.EpsonScan2',
    reviewedUninstallArguments: ['-sms', '/NODISP'],
  },
  {
    // JetBrains Toolbox registers its per-user Uninstall.exe without a quiet
    // argument. JetBrains documents /headless as the completely background
    // Windows uninstall mode; append it to the exact captured Toolbox ARP
    // command so Intune removal cannot wait behind an invisible UI.
    wingetId: 'JetBrains.Toolbox',
    reviewedUninstallArguments: ['/headless'],
  },
  {
    // LPub3D's un.onInit restarts elevated uninstallers via ExecShellAsUser
    // unless /shelluser is present. Preserve the managed execution context,
    // exact registered scope, single-instance checks, and normal NSIS removal.
    // Source: trevorsandy/lpub3d at 717082cdde0c7a1a34ce66cf1361c1f9ff418d18,
    // builds/utilities/nsis-scripts/Uninstall.nsh (un.onInit).
    wingetId: 'trevorsandy.lpub3d',
    reviewedUninstallArguments: ['/shelluser', '/S'],
  },
  {
    // Zen Browser uses Mozilla's NSIS helper.exe lifecycle. Its captured ARP
    // command omits the silent switch and opens the hidden uninstall wizard
    // under SYSTEM, leaving the exact registration present until timeout.
    // Mozilla's enterprise removal contract documents helper.exe /S.
    wingetId: 'Zen-Team.Zen-Browser',
    reviewedUninstallArguments: ['/S'],
  },
  {
    // Since v6 Bandisoft uses its own installer. Its argumentless ARP command
    // needs the documented /S switch to suppress the hidden SYSTEM wizard.
    // https://en.bandisoft.com/bandizip/help/uninstall/
    wingetId: 'Bandisoft.Bandizip',
    reviewedUninstallArguments: ['/S'],
  },
  {
    // The curated Firefox ESR MSI hands removal to Mozilla's NSIS helper.exe,
    // whose captured ARP command has no silent switch. Under SYSTEM it opened
    // an invisible wizard and the registration outlived the deadline (curated
    // verification run 37291324155). Apply Mozilla's documented /S contract.
    wingetId: 'IntuneGet.Curated.FirefoxESR',
    reviewedUninstallArguments: ['/S'],
  },
  {
    // Stable Firefox uses the same Mozilla helper as ESR. Curated verification
    // run 37675391823 left its registration present after an interactive removal.
    // https://support.mozilla.org/en-US/kb/silently-install-uninstall-firefox-enterprise
    wingetId: 'IntuneGet.Curated.Firefox',
    reviewedUninstallArguments: ['/S'],
  },
  {
    // The curated Thunderbird MSI wraps the same Mozilla NSIS helper.exe
    // lifecycle as Firefox, so its captured removal command needs the same
    // documented /S switch to stay silent under SYSTEM.
    wingetId: 'IntuneGet.Curated.Thunderbird',
    reviewedUninstallArguments: ['/S'],
  },
  {
    // Waterfox uses Mozilla's NSIS helper.exe lifecycle. Its captured ARP
    // command contains only the helper path, so invoking it unchanged opens an
    // uninstall wizard that is invisible under SYSTEM and leaves the exact
    // registration present. Append the Mozilla-family /S contract to that
    // captured, version-specific command for both QA and customer packages.
    wingetId: 'Waterfox.Waterfox',
    reviewedUninstallArguments: ['/S'],
  },
  {
    // MEGA's installer source makes silent installs current-user by default.
    // Its reviewed /MULTIUSER option selects the AllUsers path required for
    // non-interactive LocalSystem deployment and machine-wide detection.
    wingetId: 'Mega.MEGASync',
    reviewedInstallArgumentsOverride: '/S /MULTIUSER',
  },
  {
    // Podman Desktop uses Electron Builder's assisted NSIS installer without
    // a per-machine default. A bare /S therefore selects the invoking account,
    // which installs below LocalSystem's profile and leaves an unusable vendor
    // uninstall path. Electron Builder's /allusers contract selects the
    // machine-wide Program Files/HKLM lifecycle required by Intune. Preserve
    // that scope on removal as well for both QA and customer packages.
    wingetId: 'RedHat.Podman-Desktop',
    reviewedInstallArgumentsOverride: '/S /allusers',
    reviewedUninstallArguments: ['/allusers', '/S'],
  },
  {
    // UniFi OS Server uses Electron Builder's assisted installer mode. Under
    // Intune's LocalSystem account, a bare /S installs into the system profile
    // and registers an uninstaller there. Force Electron Builder's documented
    // all-users mode so installation and removal share the machine-wide path.
    wingetId: 'Ubiquiti.UniFiOSServer',
    reviewedInstallArgumentsOverride: '/S /allusers',
    reviewedUninstallArguments: ['/allusers', '/S'],
  },
  {
    // Google documents that Drive for desktop must be removed through its
    // versioned registered uninstaller with both --silent and --force_stop.
    // The latter is required whenever Drive is running; without it the helper
    // exits asynchronously while the exact ARP product remains installed.
    // Append the documented arguments to the captured version-specific path
    // so QA and customer Intune packages share the same safe lifecycle.
    wingetId: 'Google.GoogleDrive',
    reviewedUninstallArguments: ['--silent', '--force_stop'],
  },
  {
    // Ecosia Browser uses Chromium's setup.exe lifecycle. Its captured ARP
    // command contains --uninstall but omits --force-uninstall, so setup opens
    // the confirmation UI and cannot complete in a non-interactive Intune
    // session. Chromium defines --force-uninstall as the silent removal switch;
    // append it to the exact captured per-user command for QA and customers.
    wingetId: 'Ecosia.EcosiaBrowser',
    reviewedUninstallArguments: ['--force-uninstall'],
  },
  {
    // Dropbox documents /NOLAUNCH for unattended enterprise installs that must
    // not start the client. Its Windows support guidance also requires Dropbox
    // processes to be closed before removal. The registered machine uninstaller
    // needs NSIS /S in addition to its captured /InstallType:MACHINE argument;
    // otherwise it returns while the exact ARP registration remains installed.
    wingetId: 'Dropbox.Dropbox',
    reviewedInstallArgumentsOverride: '/NOLAUNCH',
    reviewedUninstallArguments: ['/S'],
    requiredProcessesToClose: [
      { name: 'Dropbox', description: 'Dropbox' },
    ],
  },
  {
    // AOMEI registers /SILENT as its quiet uninstall contract, but its custom
    // prompts still require Inno message-box and restart suppression under
    // SYSTEM. Preserve /SILENT and add the companion unattended switches; the
    // generic normalization path must not replace the registered quiet mode.
    wingetId: 'AOMEI.PartitionAssistant',
    requiredProcessesToClose: [
      { name: 'PartAssist', description: 'AOMEI Partition Assistant' },
    ],
    reviewedExactUninstall: {
      executablePath:
        '%ProgramFiles(x86)%\\AOMEI Partition Assistant\\unins000.exe',
      arguments: ['/SILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-'],
      completionTimeoutMinutes: 5,
    },
  },
  {
    // Wiris documents MathType 7's unattended removal command as Setup.exe
    // with -Q -R, in that order. The registered command contains only -R, and
    // the generic Nullsoft /S fallback leaves the exact DSMT7 registration
    // installed. Bind the official Program Files (x86) command to QA and
    // customer packages while retaining DSMT7 as authoritative evidence.
    wingetId: 'Wiris.MathType.7',
    reviewedExactUninstall: {
      executablePath: '%ProgramFiles(x86)%\\MathType\\Setup.exe',
      arguments: ['-Q', '-R'],
      completionTimeoutMinutes: 5,
    },
  },
  {
    // MiKTeX registers its Console cleanup page as the ARP uninstall command.
    // That command opens an interactive Qt workflow and leaves the exact
    // registration installed under non-interactive LocalSystem. MiKTeX's
    // integrated setup utility is the documented unattended removal path;
    // --shared=yes is required for the all-users installation selected here.
    wingetId: 'MiKTeX.MiKTeX',
    reviewedExactUninstall: {
      executablePath:
        '%ProgramFiles%\\MiKTeX\\miktex\\bin\\x64\\miktexsetup.exe',
      arguments: ['--quiet', '--shared=yes', 'uninstall'],
      completionTimeoutMinutes: 15,
    },
  },
  {
    // Bitvise uses its own unattended switch rather than the generic /S that
    // WinGet currently publishes. The vendor documents -unat together with
    // explicit EULA acceptance for scripted installation.
    wingetId: 'Bitvise.SSH.Client',
    reviewedInstallArgumentsOverride: '-unat -acceptEula',
    reviewedUninstallArguments: ['-unat'],
  },
  {
    // Evernote's machine-wide NSIS installer can launch the desktop client
    // before the later removal cycle. Its registered uninstaller exits without
    // removing the exact ARP entry while that client is still running, even
    // with NSIS /S. Close every Evernote process through PSADT before install,
    // upgrade, or uninstall so the vendor's silent lifecycle can complete.
    wingetId: 'Evernote.Evernote',
    requiredProcessesToClose: [
      { name: 'Evernote', description: 'Evernote' },
    ],
  },
  {
    // Bria keeps its desktop client running in the notification area when its
    // window is closed. The MSI uninstall can then return 1603 and leave the
    // exact product registration installed. CounterPath's removal guidance
    // requires Bria to be exited first, so close only the reviewed Bria client
    // through PSADT before install, upgrade, or uninstall.
    wingetId: 'Bria.Bria',
    requiredProcessesToClose: [
      { name: 'Bria', description: 'Bria' },
    ],
  },
  {
    // Microsoft's Azure Monitor Agent client guidance says to stop the agent
    // service before retrying an uninstall that cannot stop it. The signed MSI
    // otherwise returns 1601 and leaves its exact product registration behind.
    wingetId: 'Microsoft.AzureMonitorAgent',
    reviewedUninstallServiceNames: ['AzureMonitorAgent'],
  },
  {
    // Microsoft documents /accepteula as the complete Service Fabric Runtime
    // command-line install contract. The WinGet manifest's additional
    // /quiet /qn switches make the signed 11.3.475.1 bootstrapper exit 1 before
    // it creates an exact vendor identity (isolated QA run 33341797950).
    // Replace that manifest command for both QA and customer PSADT packages.
    // https://learn.microsoft.com/azure/service-fabric/service-fabric-get-started
    wingetId: 'Microsoft.ServiceFabricRuntime',
    reviewedInstallArgumentsOverride: '/accepteula',
  },
  {
    // Logi Bolt's dedicated uninstaller is not a conventional NSIS helper:
    // the generic /S fallback returns while leaving the exact LogiBolt ARP
    // registration installed. Its unattended removal verb is /silent. Bind
    // that switch to the exact machine-wide helper captured by QA so hidden
    // SYSTEM sessions never wait behind Logitech's confirmation dialog.
    wingetId: 'Logitech.LogiBolt',
    reviewedExactUninstall: {
      executablePath: '%ProgramFiles%\\Logi\\LogiBolt\\LogiBoltUninstaller.exe',
      arguments: ['/silent'],
      completionTimeoutMinutes: 5,
    },
  },
  {
    // Link Controller remains active in the notification area after its UI is
    // closed, and its optional camera helper can hold the Inno installation
    // directory open. The silent uninstaller then exits without removing the
    // exact ARP registration. Close only Insta360's reviewed process family
    // through PSADT before invoking the captured vendor uninstaller.
    wingetId: 'Insta360.Link.Controller',
    requiredProcessesToClose: [
      { name: 'Insta360 Link Controller', description: 'Insta360 Link Controller' },
      { name: 'VirtualCameraService', description: 'Insta360 Virtual Camera' },
      { name: 'Insta360LinkDriver', description: 'Insta360 Link driver' },
    ],
  },
  {
    // WinGet publishes the legacy Logitech Gaming Software bootstrapper as a
    // user-scope NSIS package. In an isolated standard-user lifecycle, its
    // catalog /S invocation returned success without creating the exact
    // Logitech Gaming Software registration or installing the product. Keep
    // selecting and attesting those user-scoped catalog bytes, but execute the
    // managed package in Intune's LocalSystem context so the silent installer
    // can complete. The resulting ARP command explicitly registers
    // /silentmode=off; use the same captured helper contract with only that
    // vendor mode inverted and NSIS /S retained. This prevents the interactive
    // helper from remaining behind an invisible Intune session while keeping
    // the exact ARP registration authoritative for completion.
    wingetId: 'Logitech.LGS',
    requiredInstallScope: 'machine',
    reviewedInstallerSelectionScope: 'user',
    reviewedExactUninstall: {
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
    },
  },
  {
    // Logitech publishes Presentation as a user-scope NSIS package, but the
    // signed bootstrapper requests elevation even when /S is supplied. A
    // standard Intune user therefore receives an unserviceable UAC credential
    // prompt. Logitech documents the same binary for remote deployment with
    // /S plus the update and analytics controls below. Select the published
    // user-scoped binary while executing the managed package as LocalSystem.
    wingetId: 'Logitech.Presentation',
    requiredInstallScope: 'machine',
    reviewedInstallerSelectionScope: 'user',
    reviewedInstallArgumentsOverride: '/S /U:0 /A:0',
  },
  {
    // WinGet publishes NVM for Windows as a user-scope Inno package whose own
    // setup source requires administrative privileges and writes machine-wide
    // environment values. A standard Intune user cannot satisfy the vendor's
    // self-elevation prompt. Keep selecting the trusted user-scoped bytes, but
    // execute the managed package as LocalSystem and place the payload in a
    // deterministic machine directory instead of the SYSTEM profile.
    wingetId: 'CoreyButler.NVMforWindows',
    requiredInstallScope: 'machine',
    reviewedInstallerSelectionScope: 'user',
    reviewedInstallArgumentsOverride:
      '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /DIR="%ProgramFiles%\\nvm"',
  },
  {
    // G HUB's evergreen bootstrapper can spend several minutes installing
    // child packages after its silent launcher starts. Keep PSADT alive and
    // observable for that reviewed window instead of treating the quiet
    // bootstrapper as stalled. Logitech's registered software-manager command
    // is interactive and does not remove the product under LocalSystem; close
    // the documented G HUB process family and invoke the installed updater's
    // full unattended removal contract while retaining the exact ARP identity
    // as the authoritative completion signal.
    wingetId: 'Logitech.GHUB',
    requiredProcessesToClose: [
      { name: 'lghub', description: 'Logitech G HUB' },
      { name: 'lghub_agent', description: 'Logitech G HUB Agent' },
      { name: 'lghub_updater', description: 'Logitech G HUB Updater' },
      { name: 'lghub_software_manager', description: 'Logitech G HUB Software Manager' },
    ],
    reviewedInstallCompletionTimeoutMinutes: 15,
    reviewedExactUninstall: {
      executablePath: '%ProgramFiles%\\LGHUB\\lghub_updater.exe',
      arguments: ['--uninstall', '--full'],
      completionTimeoutMinutes: 10,
    },
  },
  {
    // Logitech's own removal guidance requires the SetPoint notification-area
    // client to be exited first. Under non-interactive LocalSystem the generic
    // NSIS /S uninstaller otherwise removes part of the product but leaves the
    // SetPoint 6.90 ARP identity and payload behind. Close the reviewed SetPoint
    // client family through PSADT before invoking the captured vendor removal.
    wingetId: 'Logitech.SetPoint',
    requiredProcessesToClose: [
      { name: 'SetPoint', description: 'Logitech SetPoint' },
      { name: 'SetPointII', description: 'Logitech SetPoint' },
      { name: 'KHALMNPR', description: 'Logitech SetPoint device service' },
    ],
  },
  {
    // AnyDesk's ARP entry can invoke its interactive removal path, which exits
    // without removing the product under Intune's non-interactive SYSTEM
    // context. AnyDesk documents this exact CLI contract for automated silent
    // removal. Close the desktop/service process family first, then keep the
    // captured ARP identity as the authoritative completion signal.
    wingetId: 'AnyDesk.AnyDesk',
    requiredProcessesToClose: [
      { name: 'AnyDesk', description: 'AnyDesk' },
    ],
    reviewedExactUninstall: {
      executablePath: '%ProgramFiles(x86)%\\AnyDesk\\AnyDesk.exe',
      arguments: ['--silent', '--remove'],
      completionTimeoutMinutes: 5,
    },
  },
  {
    wingetId: 'RARLab.WinRAR',
    reviewedUninstallArguments: ['/S'],
  },
  {
    // Internet Download Manager 6.43.10 ignores /S and leaves its ARP entry
    // intact. Its vendor uninstaller requires three deterministic wizard
    // control actions. Drive only the exact newly-started Uninstall.exe window
    // on the SYSTEM desktop, then keep exact ARP removal as the completion
    // signal. This same adapter is emitted into QA and customer PSADT packages.
    wingetId: 'Tonec.InternetDownloadManager',
    reviewedUninstallWindowAutomation: {
      processName: 'Uninstall.exe',
      steps: [
        { windowText: 'Internet Download Manager', buttonIndex: 2, timeoutSeconds: 60 },
        { buttonIndex: 3, timeoutSeconds: 15 },
        { windowText: 'Internet protocol options', buttonIndex: 2, timeoutSeconds: 15 },
      ],
    },
    uninstallCompletionTimeoutMinutes: 3,
  },
  {
    // iFun Screenshot's Inno bootstrapper initially registers the manifest ARP
    // key, then replaces that key before a fresh LocalSystem removal starts.
    // Recover only one visible non-MSI registration whose exact display name
    // and publisher still match the ARP identity observed during this install.
    // QA run 33189870114 proved the original key was gone and the manifest
    // publisher did not identify the replacement. Broad name/publisher searches
    // stay off; the generated package persists the observed publisher instead.
    wingetId: 'IObit.iFunScreenshot',
    reviewedRecoverCapturedUninstallByExactIdentity: true,
  },
  {
    // IObit Uninstaller is published as an Inno Setup package, but its ARP
    // command contains only the uninstaller path. Standard Inno unattended
    // switches make the launcher exit without removing the product. IObit's
    // maintained deployment package adds the vendor-specific /DetainUninstall
    // switch; append it to the captured product command for both QA and customer
    // Intune packages. The shared Inno normalizer supplies the standard silent,
    // message-box, restart, and startup-prompt suppression switches.
    wingetId: 'IObit.Uninstaller',
    reviewedUninstallArguments: ['/DetainUninstall'],
  },
  {
    // REAPER registers an interactive uninstall command without a separate
    // QuietUninstallString. Its vendor installer and uninstaller both accept
    // the manifest's case-sensitive /S switch; without it, a SYSTEM removal
    // waits behind the hidden uninstall wizard and leaves the ARP identity.
    wingetId: 'Cockos.REAPER',
    reviewedUninstallArguments: ['/S'],
  },
  {
    // Dell Optimizer's registered InstallShield helper exits without removing
    // the product even with Dell's documented switches. Invoke the original,
    // hash-verified Dell Update Package instead; Dell documents the
    // /passthrough /silent /remove lifecycle for this outer package.
    wingetId: 'Dell.Optimizer',
    reviewedExactUninstall: {
      executablePath: '%PackageInstaller%',
      arguments: ['/passthrough', '/silent', '/remove'],
      completionTimeoutMinutes: 10,
    },
  },
  {
    // ZWCAD 2025's cached ARP helper returns without removing its exact
    // registration (QA run 35624376194). ZWSOFT documents removal through
    // the original installer: https://confluence.zwcad.com/pages/viewpage.action?pageId=314348444
    // Retain exact registration completion checks and the verified payload.
    wingetId: 'ZWSOFT.ZWCAD.2025',
    reviewedExactUninstall: {
      executablePath: '%PackageInstaller%',
      arguments: ['/q', '/u'],
      completionTimeoutMinutes: 10,
    },
  },
  {
    // The same cached-helper failure affects 2026 (QA run 35681512218).
    // ZWSOFT's original-installer /q /u contract above applies to 2023+.
    // Bind this to the exact edition and preserve exact registration removal.
    wingetId: 'ZWSOFT.ZWCAD.2026',
    reviewedExactUninstall: {
      executablePath: '%PackageInstaller%',
      arguments: ['/q', '/u'],
      completionTimeoutMinutes: 10,
    },
  },
  {
    // DDPM registers its private setup helper with interactive removal
    // arguments. Replaying that ARP command from Intune leaves the exact
    // product registration, services, and drivers installed. Stop the reviewed
    // DDPM process family, then invoke the installed helper's unattended
    // uninstall contract exactly. Customer packaging remains QA-gated, so a
    // new version cannot inherit this lifecycle until isolated removal passes.
    wingetId: 'Dell.DisplayAndPeripheralManager',
    requiredProcessesToClose: [
      { name: 'DDPM.Subagent', description: 'Dell Display and Peripheral Manager' },
      { name: 'DDPM.Subagent.User', description: 'Dell Display and Peripheral Manager' },
      { name: 'Dell.CoreServices.Client', description: 'Dell Core Services' },
      { name: 'Dell.TechHub.Analytics.SubAgent', description: 'Dell TechHub' },
      { name: 'Dell.TechHub.DataManager.SubAgent', description: 'Dell TechHub' },
      { name: 'Dell.TechHub', description: 'Dell TechHub' },
      { name: 'Dell.TechHub.Instrumentation.SubAgent', description: 'Dell TechHub' },
      { name: 'Dell.TechHub.Instrumentation.UserProcess', description: 'Dell TechHub' },
      { name: 'Dell.UCA.Manager', description: 'Dell Update' },
      { name: 'Dell.Update.SubAgent', description: 'Dell Update' },
      { name: 'DPM', description: 'Dell Display and Peripheral Manager' },
      { name: 'DPMCrashHandler', description: 'Dell Display and Peripheral Manager' },
      { name: 'DPMService', description: 'Dell Display and Peripheral Manager' },
    ],
    reviewedExactUninstall: {
      executablePath:
        '%ProgramFiles%\\Dell\\Dell Display and Peripheral Manager\\Installer\\setup.exe',
      arguments: ['/uninst', '/Silent'],
      completionTimeoutMinutes: 20,
    },
  },
  {
    // Opera registers `opera.exe /uninstall`, but its current launcher expects
    // the double-dash uninstall verb for a non-interactive removal. Appending
    // unattended arguments to the registered slash command exits successfully
    // without removing the application. Execute the reviewed launcher command
    // exactly and retain the captured ARP identity as the completion signal.
    // Opera removes its browser registration but intentionally leaves a small
    // assistant payload, so directory disappearance would be a false failure.
    // Keep the browser profile and close it before upgrades/removals.
    wingetId: 'Opera.Opera',
    requiredProcessesToClose: [
      { name: 'opera', description: 'Opera browser' },
    ],
    reviewedExactUninstall: {
      executablePath: '%ProgramFiles%\\Opera\\opera.exe',
      arguments: ['--uninstall', '--runimmediately', '--deleteuserprofile=0'],
      completionTimeoutMinutes: 5,
    },
  },
  {
    // Opera GX uses the same launcher contract as the standard Opera browser,
    // but installs into its own machine-wide directory. Its registered slash
    // command can exit without removing the browser, leaving the exact ARP
    // identity behind. Invoke Opera's reviewed double-dash lifecycle directly
    // and preserve the user profile during managed removal.
    wingetId: 'Opera.OperaGX',
    requiredProcessesToClose: [
      { name: 'opera', description: 'Opera GX browser' },
    ],
    reviewedExactUninstall: {
      executablePath: '%ProgramFiles%\\Opera GX\\opera.exe',
      arguments: ['--uninstall', '--runimmediately', '--deleteuserprofile=0'],
      completionTimeoutMinutes: 5,
    },
  },
  {
    // Apply the existing profile-preserving Opera launcher contract to Air.
    // Completion still requires removal of the captured exact registry identity.
    wingetId: 'Opera.OperaAir',
    requiredProcessesToClose: [
      { name: 'opera', description: 'Opera Air browser' },
    ],
    reviewedExactUninstall: {
      executablePath: '%ProgramFiles%\\Opera Air\\opera.exe',
      arguments: ['--uninstall', '--runimmediately', '--deleteuserprofile=0'],
      completionTimeoutMinutes: 5,
    },
  },
  {
    // The Office Deployment Tool is a self-extracting payload, not an
    // installed application. It intentionally creates no ARP registration.
    // WinGet extracts it to this machine-wide directory, so verify that exact
    // payload and remove it directly instead of capturing an unrelated ARP
    // change made by Windows servicing during the extraction.
    wingetId: 'Microsoft.OfficeDeploymentTool',
    reviewedManagedInstallDirectory: '%ProgramW6432%\\OfficeDeploymentTool',
  },
  {
    // HP Image Assistant is distributed as a SoftPaq extractor rather than an
    // ARP-installed application. Its reviewed WinGet command extracts the
    // portable payload to this exact machine-wide SWSetup directory. Verify
    // and own only that directory instead of requiring a nonexistent vendor
    // uninstall registration.
    wingetId: 'HP.ImageAssistant',
    reviewedManagedInstallDirectory: '%SystemDrive%\\SWSetup\\HPImageAssistant',
  },
  {
    // Desktop Connector is delivered by Autodesk ODIS. The signed bootstrapper
    // can exit before ODIS creates the exact product registration, so the
    // ordinary one-minute ARP capture races a still-running installation.
    // Autodesk's current administrator sample also closes this exact tray
    // process before install and removal. Keep the dynamic manifest product
    // identity and registered ODIS uninstall command, but give registration
    // the same reviewed completion window as the vendor installer.
    wingetId: 'Autodesk.DesktopConnector',
    requiredProcessesToClose: [
      {
        name: 'DesktopConnector.Applications.Tray',
        description: 'Autodesk Desktop Connector',
      },
    ],
    reviewedInstallCompletionTimeoutMinutes: 15,
  },
  {
    // Autodesk documents Desktop Licensing Service as a shared component that
    // does not appear in Programs and Features. Verify its dedicated payload
    // instead of trying to select one of the unrelated Autodesk ARP changes,
    // and use the vendor's documented unattended uninstaller during removal.
    wingetId: 'Autodesk.LicensingService',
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
  },
  {
    // Design Review is delivered by Autodesk ODIS. Its SFX bootstrapper exits
    // before ODIS finishes registering the product, so generic ARP capture can
    // race the background install. Wait for the reviewed product evidence and
    // ODIS completion, then use the exact manifest lifecycle observed from the
    // vendor registration and installer URL.
    wingetId: 'Autodesk.DesignReview',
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
  },
  {
    // Navisworks Freedom 2026 is installed by Autodesk ODIS. The bootstrapper
    // changes multiple Autodesk registrations, so a generic ARP capture cannot
    // identify the product safely. Autodesk documents the ODIS manifest-based
    // uninstall workflow, and this product GUID is also the exact GUID in the
    // vendor installer URL published by WinGet.
    wingetId: 'Autodesk.NavisworksFreedom.2026',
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
  },
  {
    // Navisworks Freedom 2027 uses the same documented ODIS lifecycle with a
    // release-specific manifest GUID from Autodesk's WinGet installer URL.
    wingetId: 'Autodesk.NavisworksFreedom.2027',
    reviewedManagedInstallDirectory:
      '%ProgramW6432%\\Autodesk\\Navisworks Freedom 2027',
    reviewedManagedInstallEvidenceFile:
      '%ProgramW6432%\\Autodesk\\Navisworks Freedom 2027\\Roamer.exe',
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
        '%ProgramData%\\Autodesk\\ODIS\\metadata\\{52AC45A2-3099-370C-8394-8B347967768B}\\bundleManifest.xml',
        '-x',
        '%ProgramData%\\Autodesk\\ODIS\\metadata\\{52AC45A2-3099-370C-8394-8B347967768B}\\SetupRes\\manifest.xsd',
      ],
      completionTimeoutMinutes: 15,
    },
  },
  {
    // Google Updater is a shared system updater, not a conventional ARP app.
    // Its enterprise installer can update an existing registration without
    // creating a new uninstall entry, so ARP delta capture is not a reliable
    // lifecycle identity. Verify Google's machine-wide payload and invoke the
    // documented versioned updater command during managed removal.
    wingetId: 'Google.GoogleUpdater',
    reviewedManagedInstallDirectory:
      '%ProgramFiles(x86)%\\Google\\GoogleUpdater',
    reviewedManagedUninstall: {
      executablePath:
        '%ProgramFiles(x86)%\\Google\\GoogleUpdater\\<VERSION>\\updater.exe',
      arguments: ['--uninstall', '--system'],
      completionTimeoutMinutes: 5,
    },
  },
  {
    // EA Desktop's registered EAUninstall.exe helper is unattended, but it
    // leaves the product registration intact while the client or its
    // background service still owns the installation. Close the reviewed EA
    // process family before both upgrades and Intune removal so the exact
    // registered helper can complete under LocalSystem.
    wingetId: 'ElectronicArts.EADesktop',
    requiredProcessesToClose: [
      { name: 'EADesktop', description: 'EA app' },
      { name: 'EALauncher', description: 'EA app launcher' },
      { name: 'EACefSubProcess', description: 'EA app web process' },
      { name: 'EALocalHostSvc', description: 'EA local host service' },
      { name: 'EABackgroundService', description: 'EA background service' },
    ],
  },
  {
    // Camera Hub starts its desktop process after MSI installation. The MSI
    // Pre_Uninstall custom action launches a new Camera Hub helper with
    // --pre-uninstall --quit and can wait indefinitely even after the original
    // desktop process is closed. Close the user process first, then allow the
    // reviewed custom-action helper a short grace period before ending only
    // that exact newly spawned command line.
    wingetId: 'Elgato.CameraHub',
    requiredProcessesToClose: [
      { name: 'Camera Hub', description: 'Elgato Camera Hub' },
    ],
    reviewedUninstallProcessGuard: {
      processName: 'Camera Hub.exe',
      argumentsPattern: '(?:^|\\s)--pre-uninstall(?:\\s|$).*--quit(?:\\s|$)',
      graceSeconds: 20,
    },
  },
  {
    // QA repeatedly found the bundle still registered after /uninstall /quiet /norestart.
    // Use Okta's documented arguments with the installed version when available.
    // https://support.okta.com/help/s/article/how-to-silently-uninstall-okta-verify-for-windows
    wingetId: 'Okta.OktaVerify',
    reviewedBurnUninstallArguments: ['/uninstall', '/q'],
    uninstallCompletionTimeoutMinutes: 10,
  },
  {
    // Microsoft's FSLogix bundle documents /norestart for suppressing every
    // restart attempt. The registered Burn uninstall command contains only
    // /uninstall /quiet; production QA run 32622117211 confirmed that exact
    // command powered off the isolated endpoint before the lifecycle report
    // could be written. Append the vendor-supported restart suppression to the
    // exact captured command for both customer Intune removal and QA.
    wingetId: 'Microsoft.FSLogix',
    reviewedUninstallArguments: ['/norestart'],
  },
  {
    // The VSTO redistributable registers a visible External Installer command
    // with no arguments. Invoking that bare install.exe returns successfully
    // without removing the runtime. Supply the redistributable's unattended
    // removal switches so Intune and QA use the same deterministic lifecycle.
    wingetId: 'Microsoft.VSTOR',
    reviewedUninstallArguments: ['/uninstall', '/quiet', '/norestart'],
  },
  {
    // PowerToys 0.103.3622 still had its Burn registration at the five-minute
    // deadline in QA. Allow longer for that exact registration to disappear.
    wingetId: 'Microsoft.PowerToys',
    uninstallCompletionTimeoutMinutes: 15,
  },
  {
    // The RMS client uses a Burn bootstrapper whose uninstall parent exits
    // before the bundle registration is removed. The default five-minute
    // registry-aware completion window can expire even though the vendor child
    // process finishes successfully shortly afterward. Keep the exact
    // registration check authoritative, but allow this reviewed lifecycle the
    // bounded time it needs in both QA and customer deployments.
    wingetId: 'Microsoft.RMSClient',
    uninstallCompletionTimeoutMinutes: 10,
  },
  {
    // Movavi Photo Focus 1.1.0's signed NSIS installer returns the Windows
    // ERROR_CANCELLED code (1223) after it has successfully created the exact
    // product ARP registration. The shared packager still requires that
    // post-install registry identity before it writes detection evidence, so
    // a genuine cancellation without an installed product continues to fail.
    wingetId: 'Movavi.MovaviPhotoFocus',
    reviewedInstallerSuccessCodes: [1223],
  },
  {
    // Windows App Runtime 1.3 is a shared MSIX framework. The 1.3.3 x64
    // installer deploys Microsoft.WindowsAppRuntime.1.3 version
    // 3000.934.1904.0 under Microsoft's publisher and does not create one
    // authoritative ARP entry. Verify the exact framework identity and retain
    // it when Intune relinquishes ownership so dependent apps are not broken.
    wingetId: 'Microsoft.WindowsAppRuntime.1.3',
    preserveVendorInstallationOnUninstall: true,
    reviewedAppxInstallEvidence: {
      packageName: 'Microsoft.WindowsAppRuntime.1.3',
      publisherId: '8wekyb3d8bbwe',
      minimumVersion: '3000.934.1904.0',
    },
  },
  {
    // Windows App Runtime is a shared MSIX framework. Microsoft's package
    // identity is Microsoft.WindowsAppRuntime.1.8, and the 1.8.9 installer
    // deploys framework version 8000.879.2017.0 under Microsoft's publisher.
    // Verify that exact Appx identity and retain it when Intune relinquishes
    // ownership; ARP activity from WebView2 or other servicing is unrelated.
    wingetId: 'Microsoft.WindowsAppRuntime.1.8',
    preserveVendorInstallationOnUninstall: true,
    reviewedAppxInstallEvidence: {
      packageName: 'Microsoft.WindowsAppRuntime.1.8',
      publisherId: '8wekyb3d8bbwe',
      minimumVersion: '8000.879.2017.0',
    },
  },
  {
    // The EXE manifest supplies the AppX package family for the bootstrapper
    // presence check. Its WinGet version is not a framework version floor.
    // Keep this shared dependency when removing the management marker.
    // https://learn.microsoft.com/windows/apps/windows-app-sdk/remove-windows-app-sdk-versions
    wingetId: 'Microsoft.WindowsAppRuntime.2',
    preserveVendorInstallationOnUninstall: true,
  },
  {
    // Separate WinGet and AppX identity from .2. Use the manifest family
    // for verification without inferring a framework version from the EXE.
    wingetId: 'Microsoft.WindowsAppRuntime.2.0',
    preserveVendorInstallationOnUninstall: true,
  },
  {
    // The Evergreen WebView2 Runtime is shared by every WebView2 application,
    // automatically serviced by Microsoft, and preinstalled on Windows 11.
    // Removing the shared runtime can break unrelated applications, while the
    // Windows 11 registration can remain even after its vendor command exits.
    // IntuneGet accepts an exact preinstalled identity at the requested or a
    // newer version, then removes only its own management marker on uninstall.
    wingetId: 'Microsoft.EdgeWebView2Runtime',
    preserveVendorInstallationOnUninstall: true,
  },
  {
    // The 1.1 redistributable registers a shorter name than its catalog title.
    // Keep the shared runtime installed when removing the management marker.
    wingetId: 'Microsoft.DotNet.Framework.Redistributable.1_1',
    reviewedRegistryUninstallDisplayName: 'Microsoft .NET Framework 1.1',
    preserveVendorInstallationOnUninstall: true,
  },
  {
    // The Developer Pack bundle disables removal and installs the shared 4.8.1 runtime.
    // WiX dependency checks can leave the SDK registered after msiexec reports success.
    wingetId: 'Microsoft.DotNet.Framework.DeveloperPack_4',
    preserveVendorInstallationOnUninstall: true,
  },
  {
    // .NET Framework 4.8.1 is a shared Windows runtime and does not expose one
    // dependable ARP identity. Microsoft documents the Full\Release DWORD as
    // the authoritative version signal; 533320 is the minimum for 4.8.1.
    // Keep the runtime during Intune removal and remove only our marker.
    wingetId: 'Microsoft.DotNet.Framework.Runtime',
    preserveVendorInstallationOnUninstall: true,
    reviewedRegistryInstallEvidence: {
      keyPath: 'HKLM:\\SOFTWARE\\Microsoft\\NET Framework Setup\\NDP\\v4\\Full',
      valueName: 'Release',
      minimumDword: 533320,
    },
  },
  {
    // VisualCppRedist AIO is intentionally a bundle of independently registered
    // Visual C++ runtimes. Version 104+ creates several unified ARP entries, so
    // no single vendor identity represents the package. These runtimes are also
    // shared prerequisites: Intune removal relinquishes the IntuneGet marker
    // instead of invoking the vendor's /aiR switch, which removes every runtime.
    wingetId: 'abbodi1406.vcredist',
    preserveVendorInstallationOnUninstall: true,
    reviewedMultiProductInstallDisplayNamePrefixes: [
      'Microsoft Visual C++',
      'Visual C++',
    ],
    reviewedMultiProductInstallMinimumCount: 10,
  },
  ...Object.entries(VISUAL_STUDIO_MANAGED_INSTALL_PATHS).map(
    ([wingetId, installPath]) => ({
      // Visual Studio Installer instances create several component records,
      // not one reliable ARP delta named after the bootstrapper. Verify the
      // exact edition directory and use Microsoft's setup.exe instance
      // lifecycle for every supported Visual Studio generation and edition.
      wingetId,
      // A Build Tools bootstrapper without an explicit workload only installs
      // or updates the shared Visual Studio Installer and leaves no product
      // instance to detect or manage. Microsoft's unattended examples require
      // a deterministic --installPath together with --add; MSBuildTools is the
      // smallest useful, generation-stable workload. Keep install, evidence,
      // and uninstall pinned to the same reviewed instance path.
      reviewedInstallArguments: wingetId.endsWith('.BuildTools')
        ? [
            `--installPath "${installPath}"`,
            '--add Microsoft.VisualStudio.Workload.MSBuildTools',
            '--norestart',
          ]
        : undefined,
      reviewedManagedInstallDirectory: installPath,
      reviewedManagedUninstall: {
        executablePath:
          '%ProgramFiles(x86)%\\Microsoft Visual Studio\\Installer\\setup.exe',
        arguments: [
          'uninstall',
          '--installPath',
          installPath,
          '--quiet',
          '--norestart',
        ],
        completionTimeoutMinutes: 40,
      },
    })
  ),
  ...SSMS_VISUAL_STUDIO_INSTALLER_WINGET_IDS.map((wingetId) => ({
    wingetId,
    // SSMS 21+ is serviced by the Visual Studio Installer. Its setup.exe
    // parent can return while the installer engine is still removing the
    // product, so keep exact ARP polling active for the longer lifecycle.
    // --noweb is part of Microsoft's documented SSMS removal command and
    // prevents an unnecessary installer update check during unattended runs.
    reviewedUninstallArguments: ['--quiet', '--norestart', '--noweb'],
    uninstallCompletionTimeoutMinutes: 15,
  })),
  {
    wingetId: 'Adobe.CreativeCloud',
    requiredProcessesToClose: [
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
    ],
  },
  {
    wingetId: 'Greenshot.Greenshot',
    requiredProcessesToClose: [
      { name: 'Greenshot', description: 'Greenshot' },
    ],
  },
  {
    // Preview builds use the same executable and Inno AppId as stable builds.
    // Close the tray process before the exact vendor uninstaller runs.
    wingetId: 'Greenshot.Greenshot.Preview',
    requiredProcessesToClose: [
      { name: 'Greenshot', description: 'Greenshot' },
    ],
  },
  {
    // Playnite can keep either of its signed desktop frontends running after
    // installation. Its Inno uninstaller then exits with code 1 even with the
    // full unattended switch set and leaves the exact Playnite_is1 registration
    // installed. Close only the executable identities published by Playnite so
    // QA and customer Intune packages share the same reliable removal path.
    wingetId: 'Playnite.Playnite',
    requiredProcessesToClose: [
      { name: 'Playnite.DesktopApp', description: 'Playnite Desktop' },
      { name: 'Playnite.FullscreenApp', description: 'Playnite Fullscreen' },
    ],
  },
  {
    // Qfinder Pro starts its desktop process after a silent install. Close it
    // before removal so the NSIS uninstaller can delete the product instead
    // of waiting behind the running application or its startup-error dialog.
    wingetId: 'QNAP.QfinderPro',
    requiredProcessesToClose: [
      { name: 'QfinderPro', description: 'QNAP Qfinder Pro' },
    ],
  },
  {
    wingetId: 'OCSInventoryNG.WindowsAgent',
    requiredProcessesToClose: [
      { name: 'OcsSystray', description: 'OCS Inventory system tray' },
      { name: 'OcsService', description: 'OCS Inventory service' },
      { name: 'OCSInventory', description: 'OCS Inventory agent' },
      { name: 'download', description: 'OCS Inventory download helper' },
    ],
  },
  {
    // SketchUp Pro 2022 registers its cached InstallShield wrapper with
    // -remove -runfromtemp, but that command remains interactive and left the
    // exact {C631706C-...} registration after the bounded QA deadline. The
    // vendor-family wrapper supports -silent on removal; append only that
    // missing argument to the exact captured command.
    wingetId: 'Trimble.SketchUp.2022',
    reviewedUninstallArguments: ['-silent'],
  },
  {
    // SketchUp Viewer 2022 registers the same cached InstallShield removal
    // contract as SketchUp Pro: -remove -runfromtemp without its unattended
    // mode. QA run 32997644078 observed that command remained interactive under
    // LocalSystem until the exact registration deadline. Reuse the proven
    // SketchUp 2022 -silent removal argument for this specific catalog ID.
    wingetId: 'Trimble.SketchUpViewer',
    reviewedUninstallArguments: ['-silent'],
  },
  {
    // QA run 34414113432 observed the exact SketchUp 2025 InstallShield
    // registration invoking -remove -runfromtemp without unattended mode.
    // Reuse the reviewed wrapper contract; retain exact registration lookup
    // and bounded removal verification for QA and customer packages.
    // https://forums.sketchup.com/t/unattended-uninstall-leaves-sketchup-entry-in-the-control-panel/342617
    wingetId: 'Trimble.SketchUp.2025',
    reviewedUninstallArguments: ['-silent'],
  },
  {
    // NeoLoad registers its install4j uninstaller without an unattended
    // argument. install4j documents -q for both installers and uninstallers;
    // append it to the exact captured registration instead of guessing a
    // product path or replacing the vendor command.
    wingetId: 'Tricentis.NeoLoad',
    reviewedUninstallArguments: ['-q'],
  },
  {
    // Jira Service Management registers its install4j uninstaller without an
    // unattended argument. Atlassian documents `uninstall.exe -q` for quiet
    // Windows removal; append only -q to the exact captured ARP command.
    wingetId: 'Atlassian.ServiceManagementLTS',
    reviewedUninstallArguments: ['-q'],
  },
  {
    // Postgres Pro's Windows installer is built from the vendor's PostgreSQL
    // NSIS source and registers an ordinary `PostgreSQL <major> (64bit)` ARP
    // entry. Its generated uninstaller accepts NSIS /S; append that reviewed
    // switch to the exact captured command for unattended Intune removal.
    wingetId: 'PostgresPro.Standard.17',
    reviewedUninstallArguments: ['/S'],
  },
  {
    // Receita Federal publishes /mode silent for the exact ReceitanetBX
    // executable. Isolated QA run 33369272908 proved installation and exact
    // ARP capture, but the captured vendor uninstaller omitted that mode,
    // printed an interactive key prompt, and retained its exact registration.
    // Append only the publisher-declared silent mode to that captured command;
    // the exact registry identity remains authoritative for completion.
    // https://github.com/microsoft/winget-pkgs/blob/master/manifests/r/ReceitaFederaldoBrasil/ReceitanetBX/1.10.0/ReceitaFederaldoBrasil.ReceitanetBX.installer.yaml
    wingetId: 'ReceitaFederaldoBrasil.ReceitanetBX',
    reviewedUninstallArguments: ['/mode', 'silent'],
  },
  {
    // MPLAB XC16 is built with VMware InstallBuilder and registers the exact
    // versioned `Uninstall-xc16-<version>.exe` without unattended arguments.
    // Production QA run 33384127456 observed that argumentless command exited
    // after roughly ten seconds while leaving the exact ARP registration in
    // place. InstallBuilder documents `--mode unattended` for automated
    // uninstallation, so append only that vendor-family mode to the captured
    // versioned command rather than guessing or replacing its path.
    // https://releases.installbuilder.com/installbuilder/docs/installbuilder-userguide.html
    wingetId: 'Microchip.MPLABXC16CCompiler',
    reviewedUninstallArguments: ['--mode', 'unattended'],
  },
  {
    // Microlife publishes WatchBP Analyzer as a user-scope Nullsoft package,
    // but its installer raises an elevation request even with /S. Isolated QA
    // run 33374926585 therefore failed before registration in the standard-user
    // context. Keep selecting and attesting the exact published user-scoped
    // bytes while executing the managed lifecycle as LocalSystem.
    // https://github.com/microsoft/winget-pkgs/blob/master/manifests/m/Microlife/WatchBPAnalyzer/1.7.3.1/Microlife.WatchBPAnalyzer.installer.yaml
    wingetId: 'Microlife.WatchBPAnalyzer',
    requiredInstallScope: 'machine',
    reviewedInstallerSelectionScope: 'user',
  },
  {
    // GameMaker documents administrator privileges for silent installation.
    // Its published Nullsoft installer is user-scoped; retain that exact
    // installer selection while running the managed lifecycle as LocalSystem.
    // https://gamemaker.io/en/help/articles/gamemaker-silent-installation
    wingetId: 'YoYoGames.GameMaker.Studio.2',
    requiredInstallScope: 'machine',
    reviewedInstallerSelectionScope: 'user',
  },
  {
    // Webroot publishes both an MSI and a machine-scoped EXE. The EXE's
    // registered WRUNINST removal route is interactive, while the MSI has the
    // standard unattended Windows Installer lifecycle required by Intune.
    // Never fall back to the EXE if the reviewed MSI entry disappears. The
    // MSI's MainWSAInstall custom action can remain quiet beyond the generic
    // QA inactivity window. The exact 9.0.45.63 MSI exposes Webroot's documented
    // CMDLINE property but defaults it to -null. Production QA run 32617479599
    // showed that default still owning the global MSI mutex at the reviewed
    // 30-minute ceiling. Select Webroot's documented SME quiet mode while
    // retaining the observable, fail-closed bound for customer Intune execution
    // and QA alike.
    wingetId: 'Webroot.SecureAnywhere',
    reviewedInstallerSelectionType: 'msi',
    reviewedInstallArguments: ['CMDLINE=SME,quiet'],
    reviewedInstallCompletionTimeoutMinutes: 30,
  },
];

function applicationPackagingAdapter(
  wingetId: string
): ApplicationPackagingAdapter | undefined {
  const normalizedWingetId = wingetId.trim().toLowerCase();
  const exactAdapter = APPLICATION_PACKAGING_ADAPTERS.find(
    ({ wingetId: adapterWingetId }) => adapterWingetId.toLowerCase() === normalizedWingetId
  );
  if (exactAdapter) return exactAdapter;
  if (/^postgresql\.postgresql\.\d+(?:\.\d+)?$/.test(normalizedWingetId)) {
    return POSTGRESQL_PACKAGING_ADAPTER;
  }
  return undefined;
}

function normalizeInstallerSuccessCodes(
  successCodes: readonly number[] | undefined
): number[] {
  return Array.from(new Set((successCodes || [])
    .map(Number)
    .filter((code) => Number.isInteger(code) && code >= -2147483648 && code <= 4294967295)
    .map((code) => code > 2147483647 ? code - 4294967296 : code)))
    .sort((left, right) => left - right);
}

/**
 * Add reviewed vendor exit codes at the final shared packaging boundary.
 * These codes never replace post-install evidence: the generated PSADT package
 * must still capture the application's exact installation identity.
 */
export function resolveApplicationInstallerSuccessCodes(
  wingetId: string,
  successCodes: readonly number[] | undefined
): number[] {
  const adapter = applicationPackagingAdapter(wingetId);
  return normalizeInstallerSuccessCodes([
    ...(successCodes || []),
    ...(adapter?.reviewedInstallerSuccessCodes || []),
  ]);
}

/**
 * Return whether a reviewed application adapter supplies the install-side
 * contract that an opaque EXE manifest does not. Uninstall-only and
 * verification-only adapters deliberately do not qualify.
 */
export function hasReviewedApplicationInstallContract(wingetId: string): boolean {
  const adapter = applicationPackagingAdapter(wingetId);
  return Boolean(
    adapter && (
      adapter.reviewedInstallArguments?.some((argument) => argument.trim()) ||
      adapter.reviewedInstallArgumentsOverride?.trim() ||
      adapter.reviewedArgumentlessInstall ||
      adapter.reviewedInstallCompletionTimeoutMinutes ||
      adapter.reviewedInstallShieldAdministrativeImage
    )
  );
}

export function preservesVendorInstallationOnUninstall(wingetId: string): boolean {
  return applicationPackagingAdapter(wingetId)?.preserveVendorInstallationOnUninstall === true;
}

export function hasReviewedInstallEvidence(wingetId: string): boolean {
  const adapter = applicationPackagingAdapter(wingetId);
  return adapter?.reviewedMultiProductInstallMinimumCount != null ||
    adapter?.reviewedRegistryInstallEvidence != null || adapter?.reviewedAppxInstallEvidence != null;
}

export function hasReviewedInstallerScope(wingetId: string): boolean {
  const adapter = applicationPackagingAdapter(wingetId);
  return !!(adapter?.requiredInstallScope || adapter?.reviewedInstallerSelectionScope);
}

export function resolveApplicationInstallScope(
  wingetId: string,
  requestedScope?: string | null
): WingetScope {
  const requested = requestedScope?.trim().toLowerCase() === 'user' ? 'user' : 'machine';
  return applicationPackagingAdapter(wingetId)?.requiredInstallScope || requested;
}

/**
 * Return the manifest scope used to select the trusted installer bytes. This
 * normally matches the managed execution scope. A reviewed adapter may select
 * a vendor-published user entry while still requiring LocalSystem execution;
 * that exception is app-specific and cannot be supplied by customer input.
 */
export function resolveApplicationInstallerSelectionScope(
  wingetId: string,
  executionScope: WingetScope
): WingetScope {
  return applicationPackagingAdapter(wingetId)?.reviewedInstallerSelectionScope ||
    executionScope;
}

export function isUnityHubMsix(wingetId: string, type?: string | null): boolean {
  return wingetId.trim().toLowerCase() === 'unity.unityhub' && type?.trim().toLowerCase() === 'msix';
}

export function isUnityHubConverter(wingetId: string, url?: string | null): boolean {
  return !!url && wingetId?.trim().toLowerCase() === 'unity.unityhub' &&
    /\/UnityHubSetup-[^/?#]+-msix-converter\.exe(?:[?#]|$)/i.test(url);
}

// Preserve the caller's architecture order and first match for ordinary installers.
export function firstCatalogInstaller<T extends {
  architecture?: string; Architecture?: string; type?: string; InstallerType?: string;
  url?: string; InstallerUrl?: string;
}>(wingetId: string, entries: T[], architectures: string[]): T | null {
  for (const architecture of architectures) {
    const matches = entries.filter(i => (i.Architecture ?? i.architecture) === architecture);
    if (!matches.length) continue;
    if (resolveApplicationInstallerSelectionType(wingetId, matches, architecture) === 'msix') {
      return matches.find(i => isUnityHubMsix(wingetId, i.InstallerType ?? i.type)) ?? null;
    }
    return matches[0];
  }
  return null;
}

/**
 * Return an app-specific trusted manifest installer type. A reviewed type is a
 * strict lifecycle requirement: callers must fail closed rather than fall back
 * to a different wrapper when the requested type is absent.
 */
export function resolveApplicationInstallerSelectionType(
  wingetId: string,
  entries: readonly { Architecture?: string; InstallerUrl?: string; architecture?: string; url?: string }[] = [],
  architecture = 'x64',
): WingetInstallerType | undefined {
  // Older Unity Hub releases also publish MSIX alongside a working NSIS installer.
  // Only the converter wrapper requires the native package for this architecture.
  if (entries.some(entry =>
    (entry.Architecture ?? entry.architecture)?.trim().toLowerCase() === architecture.trim().toLowerCase() &&
    isUnityHubConverter(wingetId, entry.InstallerUrl ?? entry.url)
  )) return 'msix';
  return applicationPackagingAdapter(wingetId)?.reviewedInstallerSelectionType;
}

const REVIEWED_REGISTRY_UNINSTALL_IDENTITIES: Readonly<Record<string, Readonly<{
  generatedDisplayName: string;
  manifestRegistryKey?: string;
  registeredDisplayName: string;
  registeredRegistryKey?: string;
}>>> = {
  // WinGet declares this base name; the observed Inno registration appends
  // "version <version>". Reuse the existing unique prefix/version selection
  // among changed entries, then persist the selected exact key for removal.
  'evilhumphrey.legendctl': {
    generatedDisplayName: 'LegendCTL',
    registeredDisplayName: 'ZD Ultimate Legend Wrapper',
  },
  // These NSIS registrations use unbraced keys and renamed vendor products.
  // Keep the catalog names as fallbacks so an unreviewed key for the renamed
  // product cannot be captured by a broader registered-name match.
  'zafaco.breitbandmessung': {
    generatedDisplayName: 'Breitbandmessung',
    manifestRegistryKey: '{14607473-30DB-509F-94F0-BB7C085C619E}',
    registeredDisplayName: 'Breitbandmessung',
    registeredRegistryKey: '14607473-30db-509f-94f0-bb7c085c619e',
  },
  'niko.homecontrolprogrammingsoftware': {
    generatedDisplayName: 'Niko Home Control programming software',
    manifestRegistryKey: '{E0658CE6-6ECB-5EC8-AE2F-5A81C75FBCD6}',
    registeredDisplayName: 'Niko Home Control programming software',
    registeredRegistryKey: 'e0658ce6-6ecb-5ec8-ae2f-5a81c75fbcd6',
  },
  // This NSIS registration uses the manifest GUID without braces. Keep the
  // catalog name as fallback so a different-key Tuta version cannot be captured
  // by a broader "Tuta*" name match when the reviewed key is absent.
  'tutanota.tutanota': {
    generatedDisplayName: 'Tuta Mail',
    manifestRegistryKey: '{450699D2-1C81-5EE5-AEC6-08DDDB7AF9D7}',
    registeredDisplayName: 'Tuta Mail',
    registeredRegistryKey: '450699d2-1c81-5ee5-aec6-08dddb7af9d7',
  },
  // OneKey's electron-builder installer registers the bare NSIS key, while
  // WinGet publishes a braced ProductCode and the catalog title OneKey Wallet.
  // Bind capture and removal to the vendor key so unrelated Edge servicing
  // cannot become the selected uninstall identity.
  'onekey.onekey': {
    generatedDisplayName: 'OneKey Wallet',
    manifestRegistryKey: '{C63242F1-2B62-5725-B853-31B79889CCF8}',
    registeredDisplayName: 'OneKey',
    registeredRegistryKey: 'c63242f1-2b62-5725-b853-31b79889ccf8',
  },
  // WinGet 3.14.0 and isolated run 35536993050 identify this bare NSIS key.
  // The generated braced product code does not match it; Edge servicing must
  // never become the uninstall target when the catalog title also differs.
  'zhipuai.zcode': {
    generatedDisplayName: 'Z Code',
    manifestRegistryKey: '{268CE9E6-A30B-5890-AD18-D4B3EBBA5377}',
    registeredDisplayName: 'ZCode',
    registeredRegistryKey: '268ce9e6-a30b-5890-ad18-d4b3ebba5377',
  },
  // WinGet's tldx.tldv 3.0.264 manifest and isolated run 35500166302 agree
  // on this exact NSIS key and `tldv 3.0.264` registration. The catalog
  // title `tl;dv` is not its installed name. Keep removal bound to the key.
  'tldx.tldv': {
    generatedDisplayName: 'tl;dv',
    manifestRegistryKey: '{D4EF7ABC-E624-5946-B915-B84166F8A4BF}',
    registeredDisplayName: 'tldv',
    registeredRegistryKey: 'd4ef7abc-e624-5946-b915-b84166f8a4bf',
  },
  // Kiwix's v3.8.2-Wikivoyage package.json declares productName
  // `Wikivoyage by Kiwix` and appId `kiwix.js.wikivoyage`. Isolated run
  // 35429157707 observed this exact electron-builder key alongside unrelated
  // Edge servicing. The catalog's `Electron Edition` suffix is not registered.
  'kiwix.wikivoyage.electron': {
    generatedDisplayName: 'Wikivoyage by Kiwix Electron Edition',
    registeredDisplayName: 'Wikivoyage by Kiwix',
    registeredRegistryKey: '149170a6-d630-5e6f-a054-8c34dd8a32a2',
  },
  // Zermelo 26.09.1 registers the exact NSIS key/name `Zermelo`, not its
  // catalog title `Zermelo Desktop`. Isolated run 35420836685 observed this
  // alongside Edge/WebView2 servicing. Preserve the exact captured vendor
  // command and keep unrelated registrations outside the removal identity.
  'zermelosoftwarebv.zermelodesktop': {
    generatedDisplayName: 'Zermelo Desktop',
    registeredDisplayName: 'Zermelo',
    registeredRegistryKey: 'Zermelo',
  },
  // RackSight v1.1.9 uses electron-builder appId net.authoritygate.racksight
  // and productName RackSight. Isolated run 34787649769 captured this exact
  // NSIS key alongside WebView2 servicing; never select the runtime instead.
  'authoritygate.racksight': {
    generatedDisplayName: 'RackSight Desktop',
    registeredDisplayName: 'RackSight',
    registeredRegistryKey: '3961d0de-ceb1-54d7-a222-b94c8b534c40',
  },
  // RobotStudio's InstallShield wrapper updates Edge during installation. The
  // exact 2025.2 MSI identity prevents that unrelated servicing delta from
  // being captured as RobotStudio's uninstall command.
  'abb.robotstudio': {
    generatedDisplayName: 'RobotStudio',
    registeredDisplayName: 'ABB RobotStudio 2025.2',
    registeredRegistryKey: '{F8E387C8-8D36-4513-A1AB-9C438461D926}',
  },
  // The EXE package's catalog name distinguishes it from Google.Chrome, but
  // Google's machine installer registers the ordinary `Google Chrome` ARP
  // identity. Keep that exact vendor identity for capture, verification, and
  // Intune removal instead of weakening the generic one-product matcher.
  'google.chrome.exe': {
    generatedDisplayName: 'Google Chrome (EXE)',
    registeredDisplayName: 'Google Chrome',
  },
  // Chromium's own install-mode contract registers the Beta channel below the
  // `Google Chrome Beta` uninstall key with the same long display name. WinGet's
  // EXE manifest currently combines the stable-channel `Google Chrome` key with
  // the catalog-only `Google Chrome Beta (EXE)` label. Bind the vendor's exact
  // channel identity so Google Updater ARP changes cannot make capture ambiguous.
  'google.chrome.beta.exe': {
    generatedDisplayName: 'Google Chrome Beta (EXE)',
    manifestRegistryKey: 'Google Chrome',
    registeredDisplayName: 'Google Chrome Beta',
    registeredRegistryKey: 'Google Chrome Beta',
  },
  // AirUSB 1.1.2 registered this exact Inno identity in isolated run
  // 34781866170. Its catalog name and publisher differ from Air USB / Zed Axis;
  // an unrelated Edge update must never become an uninstall candidate.
  'airusb.client': {
    generatedDisplayName: 'AirUSB Client',
    registeredDisplayName: 'Air USB',
    registeredRegistryKey: '{B7A2E3F1-4D8C-4B2A-9E6F-1A3C5D7E9B0F}_is1',
  },
  // JS8Call-improved's catalog title differs from the vendor's Inno AppName.
  // The official installer source keeps a stable AppId while AppVerName adds
  // the release version to the visible ARP name. QA run 33471597387 observed
  // that exact entry alongside an unrelated Edge update, so bind the stable
  // vendor key instead of widening selection across the install delta.
  'js8call-improved.js8call-improved': {
    generatedDisplayName: 'JS8Call-improved',
    registeredDisplayName: 'JS8Call 3.0.3',
    registeredRegistryKey: '{B5281957-28FD-4BAE-8D06-FC59898D850E}_is1',
  },
  // DSH Desktop's WinGet locale has a `Decktop` typo and publishes its NSIS
  // ProductCode as a GUID. Electron Builder registers the same stable NSIS key
  // without braces and uses the versioned `DSH-Desktop 0.2.0` display name.
  // QA run 33468742080 also observed an unrelated Edge ARP update, so bind the
  // exact vendor key instead of guessing from the two-entry install delta.
  'justgenius-s.dshdesktop': {
    generatedDisplayName: 'DSH-Decktop',
    manifestRegistryKey: '{239D4E5C-394E-5607-BF11-8B5229505789}',
    registeredDisplayName: 'DSH-Desktop 0.2.0',
    registeredRegistryKey: '239d4e5c-394e-5607-bf11-8b5229505789',
  },
  // The legacy Edge-channel package is still named `Docker Desktop Edge` in
  // the catalog, but Docker registers the installed product as the ordinary
  // `Docker Desktop` ARP entry. Use that exact vendor identity so install
  // capture, Intune detection, and unattended removal all address the same
  // product without broadening the generic registry matcher.
  'docker.dockerdesktopedge': {
    generatedDisplayName: 'Docker Desktop Edge',
    registeredDisplayName: 'Docker Desktop',
  },
  // Greenshot's preview catalog title is `Greenshot Preview`, while the
  // vendor's Inno source keeps AppId and AppName fixed at `Greenshot` for both
  // channels. Bind the stable `_is1` key so background ARP changes cannot be
  // selected and stable/preview packages never rely on broad name matching.
  'greenshot.greenshot.preview': {
    generatedDisplayName: 'Greenshot Preview',
    registeredDisplayName: 'Greenshot',
    registeredRegistryKey: 'Greenshot_is1',
  },
  // G.SKILL's ZIP-wrapped Inno installer registers the visible application as
  // `Trident Z Lighting Control` from publisher `ENG`, not the catalog title
  // `G.SKILL Trident Z Lighting Control`. QA run 33316792996 also observed
  // three unrelated/hidden ARP changes, so bind the stable Inno AppId key and
  // never guess among the install delta when capturing customer removal.
  'gskill.tridentzlightingcontrol': {
    generatedDisplayName: 'G.SKILL Trident Z Lighting Control',
    registeredDisplayName: 'Trident Z Lighting Control',
    registeredRegistryKey: '{97CD7AFC-0ED3-41B8-9CCD-22717E8631D0}_is1',
  },
  // IJe's catalog name is `IJe Programming Language`, but its Inno installer
  // registers the versioned display name `IJe version 1.0.1` below a stable
  // AppId-derived `_is1` key. QA run 33227580169 observed exactly that one
  // visible IJe Team registration. Bind the immutable key so capture,
  // detection, and removal never rely on the versioned catalog/display rename.
  'ije.ije': {
    generatedDisplayName: 'IJe Programming Language',
    registeredDisplayName: 'IJe version 1.0.1',
    registeredRegistryKey: '{C626C8D8-8095-4654-8C2A-851532029011}_is1',
  },
  // FSLogix is distributed as a ZIP containing Microsoft's Burn-style EXE.
  // WinGet publishes `Microsoft FSLogix Apps` in ProductCode, but the bundle
  // creates a generated GUID ARP key with that value as its DisplayName. Bind
  // the reviewed display identity so prerequisite ARP changes cannot prevent
  // install capture and the same exact vendor entry drives customer removal.
  // The application adapter also appends Microsoft's documented /norestart so
  // that removal cannot unexpectedly restart the managed endpoint.
  'microsoft.fslogix': {
    generatedDisplayName: 'FSLogix',
    registeredDisplayName: 'Microsoft FSLogix Apps',
  },
  // K-Lite inserts the version between the family and edition in DisplayName
  // (for example `K-Lite Codec Pack 19.9.0 Standard`). All four mutually
  // exclusive editions use the same stable Inno registry key, so use that
  // exact vendor identity instead of weakening the generic display-name
  // matcher to a broad prefix search that also captures unrelated servicing.
  'codecguide.k-litecodecpack.basic': {
    generatedDisplayName: 'K-Lite Codec Pack Basic',
    registeredDisplayName: 'K-Lite Codec Pack Basic',
    registeredRegistryKey: 'KLiteCodecPack_is1',
  },
  'codecguide.k-litecodecpack.standard': {
    generatedDisplayName: 'K-Lite Codec Pack Standard',
    registeredDisplayName: 'K-Lite Codec Pack Standard',
    registeredRegistryKey: 'KLiteCodecPack_is1',
  },
  'codecguide.k-litecodecpack.full': {
    generatedDisplayName: 'K-Lite Codec Pack Full',
    registeredDisplayName: 'K-Lite Codec Pack Full',
    registeredRegistryKey: 'KLiteCodecPack_is1',
  },
  'codecguide.k-litecodecpack.mega': {
    generatedDisplayName: 'K-Lite Codec Pack Mega',
    registeredDisplayName: 'K-Lite Codec Pack Mega',
    registeredRegistryKey: 'KLiteCodecPack_is1',
  },
  // Maestro's signed EXE wraps an MSI whose authoritative ProductCode is not
  // published in the WinGet manifest. The wrapper updates that existing ARP
  // key rather than adding a new display-name entry. Bind the reviewed key so
  // both customer packages and QA verify and remove the exact MSI product.
  'maestrosoft.maestroaarsoppgjoer.2025': {
    generatedDisplayName: 'Maestro Årsoppgjør 2025',
    registeredDisplayName: 'Maestro Årsoppgjør 2025',
    registeredRegistryKey: '{20C36C0E-AF6D-4C46-AA1C-39080889BE9F}',
  },
  // Creo View Express installs several prerequisite products, and its ARP
  // display name carries the embedded product release rather than WinGet's
  // package version. WinGet publishes the main MSI ProductCode, so bind that
  // immutable identity instead of selecting from multiple changed entries.
  'ptc.creoview.express': {
    generatedDisplayName: 'PTC Creo View Express',
    registeredDisplayName: 'PTC Creo View Express',
    registeredRegistryKey: '{6DE7DB1D-27F7-46A8-AE3A-D8C2BB62870B}',
  },
  // Timely publishes the stable NSIS uninstall registry key as ProductCode
  // `Memory`. It is not an MSI GUID, so the generic manifest conversion treats
  // it as a display name and misses the vendor entry when background servicing
  // changes unrelated ARP records at the same time. Bind the published key so
  // install verification, the Intune marker, and removal all use one exact
  // user-scoped identity.
  'timely.memory': {
    generatedDisplayName: 'Memory',
    registeredDisplayName: 'Memory',
    registeredRegistryKey: 'Memory',
  },
  // Postgres Pro's official Windows build scripts keep PRODUCT_NAME set to
  // PostgreSQL and derive the x64 ARP branding as `PostgreSQL <major>
  // (64bit)`. Bind that exact stable NSIS key so prerequisite registry deltas
  // cannot win capture and the same identity drives customer detection and
  // removal.
  'postgrespro.standard.17': {
    generatedDisplayName: 'Postgres Pro Standard 17',
    registeredDisplayName: 'PostgreSQL 17 (64bit)',
    registeredRegistryKey: 'PostgreSQL 17 (64bit)',
  },
  'msys2.msys2': {
    generatedDisplayName: 'MSYS2 Installer',
    registeredDisplayName: 'MSYS2',
  },
  // The bootstrapper's catalog title differs from the installed product,
  // which is registered beside its bundled WebView2 prerequisite.
  'maxon.maxonapp': {
    generatedDisplayName: 'Maxon App Installer',
    registeredDisplayName: 'Maxon App',
  },
  // WinGet 7.2.0 and QA run 34666488057 agree on this unbraced NSIS
  // key. The generated catalog command incorrectly decorates it as an MSI
  // GUID and uses a spaced title. Preserve the exact vendor registration.
  'philips.smartcontrol': {
    generatedDisplayName: 'Smart Control',
    manifestRegistryKey: '{EAF31A0E-C98A-5E6E-9883-2A487A3337A1}',
    registeredDisplayName: 'SmartControl',
    registeredRegistryKey: 'eaf31a0e-c98a-5e6e-9883-2a487a3337a1',
  },
  // Quassel's WinGet ProductCode omits the space used by the application's
  // actual NSIS ARP identity, and the registered build version is a Git
  // revision instead of the manifest version. Bind the observed stable key so
  // unrelated Edge servicing cannot enter capture selection while the exact
  // vendor-created uninstaller remains authoritative for removal.
  'quassel.quasselirc': {
    generatedDisplayName: 'QuasselIRC',
    registeredDisplayName: 'Quassel IRC',
    registeredRegistryKey: 'Quassel IRC',
  },
  // QA run 38446100499 registered this exact NSIS key and name, alongside
  // an unrelated WebView2 update. The catalog title contains a space that
  // the vendor registration does not. Keep capture and removal key-bound.
  'yushengbeep.zdiskcleanerpro': {
    generatedDisplayName: 'ZDiskCleaner Pro',
    registeredDisplayName: 'ZDiskCleanerPro',
    registeredRegistryKey: 'ZDiskCleanerPro',
  },
};

export function resolveApplicationUninstallCommand(
  wingetId: string,
  uninstallCommand: string
): string {
  const reviewed = REVIEWED_REGISTRY_UNINSTALL_IDENTITIES[wingetId.trim().toLowerCase()];
  if (!reviewed) return uninstallCommand;
  const expected = `REGISTRY_UNINSTALL:${reviewed.generatedDisplayName}`;
  const exactRegistryIdentity = (registryKey: string, displayName: string) => {
    const isMsiProductCode = /^\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\}$/.test(
      registryKey
    );
    return `${isMsiProductCode ? 'REGISTRY_UNINSTALL_PRODUCT' : 'REGISTRY_UNINSTALL_KEY'}:${registryKey}:${displayName}`;
  };
  const expectedManifestKey = reviewed.manifestRegistryKey
    ? exactRegistryIdentity(reviewed.manifestRegistryKey, reviewed.generatedDisplayName)
    : undefined;
  const normalizedUninstallCommand = uninstallCommand.trim();
  if (
    normalizedUninstallCommand !== expected &&
    normalizedUninstallCommand !== expectedManifestKey
  ) return uninstallCommand;
  if (!reviewed.registeredRegistryKey) {
    return `REGISTRY_UNINSTALL:${reviewed.registeredDisplayName}`;
  }
  return exactRegistryIdentity(
    reviewed.registeredRegistryKey,
    reviewed.registeredDisplayName
  );
}

function normalizeProcessName(name: string): string {
  return name.trim().replace(/\.exe$/i, '');
}

function normalizeReviewedArgument(argument: string, wingetId: string): string {
  const normalized = argument.trim();
  if (!normalized || normalized.length > 256 || /[\x00-\x1f\x7f]/.test(normalized)) {
    throw new Error(`Invalid reviewed uninstall argument for ${wingetId}`);
  }
  return normalized;
}

function normalizeReviewedDisplayNamePrefix(
  prefix: string,
  wingetId: string
): string {
  const normalized = prefix.trim();
  if (!normalized || normalized.length > 128 || /[\x00-\x1f\x7f]/.test(normalized)) {
    throw new Error(`Invalid reviewed install display-name prefix for ${wingetId}`);
  }
  return normalized;
}

/**
 * Reviewed install and Burn arguments are trusted adapter data, never caller input. The
 * package API calls this on every submitted PSADT config before an adapter is
 * applied, so the only reviewed fields listed here that reach a stored job or a
 * hosted dispatch are the ones the adapter table writes afterwards. A custom
 * job has no adapter at all, so it receives none of these fields.
 */
export function stripCallerReviewedInstallFields<T extends object>(config: T): T {
  if (
    !('reviewedInstallArguments' in config) &&
    !('reviewedInstallArgumentsOverride' in config) &&
    !('reviewedBurnUninstallArguments' in config)
  ) {
    return config;
  }
  const {
    reviewedInstallArguments: _arguments,
    reviewedInstallArgumentsOverride: _override,
    reviewedBurnUninstallArguments: _burnArguments,
    ...rest
  } = config as T & {
    reviewedInstallArguments?: unknown;
    reviewedInstallArgumentsOverride?: unknown;
    reviewedBurnUninstallArguments?: unknown;
  };
  return rest as T;
}

export function applyApplicationPackagingAdapter(
  wingetId: string,
  config: PSADTConfig
): PSADTConfig {
  const adapter = applicationPackagingAdapter(wingetId);
  // The packaging pipeline rejects close-process entries without an executable
  // name. Validate for every app here, not just adapter apps, so a bad config
  // fails at dispatch with a clear per-app error instead of minutes later
  // inside the packaging workflow.
  const { processes: keptProcesses, invalid: invalidProcesses } =
    sanitizeProcessesToClose(config.processesToClose);
  if (invalidProcesses.length > 0) {
    const labels = invalidProcesses
      .map((process) => process.description?.trim() || 'unnamed entry')
      .join(', ');
    throw new Error(
      `A process to close for ${wingetId} is missing its executable name (${labels}). Edit the app configuration and set the process name or remove the entry.`
    );
  }
  if (keptProcesses.length !== (config.processesToClose || []).length) {
    config = { ...config, processesToClose: keptProcesses };
  }
  if (!adapter) {
    // These internal lifecycle fields are never accepted from customer config.
    if (
      !config.preserveVendorInstallationOnUninstall &&
      !config.reviewedPreferVisiblePrimaryUninstallRegistration &&
      !config.reviewedRecoverCapturedUninstallByExactIdentity &&
      !config.reviewedRegistryUninstallDisplayName &&
      !config.reviewedInstallArgumentsOverride &&
      !config.reviewedArgumentlessInstall &&
      !config.reviewedInstallCompletionTimeoutMinutes &&
      !config.reviewedInstallShieldAdministrativeImage &&
      !config.reviewedMultiProductInstallDisplayNamePrefixes &&
      !config.reviewedMultiProductInstallMinimumCount &&
      !config.reviewedRegistryInstallEvidence &&
      !config.reviewedAppxInstallEvidence &&
      !config.reviewedUninstallProcessGuard &&
      !config.reviewedUninstallServiceNames &&
      !config.reviewedManagedInstallDirectory &&
      !config.reviewedManagedInstallEvidenceFile &&
      !config.reviewedManagedInstallCompletionProcess &&
      !config.reviewedManagedInstallCompletionTimeoutMinutes &&
      !config.reviewedManagedUninstall &&
      config.reviewedBurnUninstallArguments === undefined &&
      !config.reviewedExactUninstall &&
      !config.reviewedArchiveUninstall
    ) return config;
    return {
      ...config,
      preserveVendorInstallationOnUninstall: undefined,
      reviewedPreferVisiblePrimaryUninstallRegistration: undefined,
      reviewedRecoverCapturedUninstallByExactIdentity: undefined,
      reviewedRegistryUninstallDisplayName: undefined,
      reviewedInstallArgumentsOverride: undefined,
      reviewedArgumentlessInstall: undefined,
      reviewedInstallCompletionTimeoutMinutes: undefined,
      reviewedInstallShieldAdministrativeImage: undefined,
      reviewedMultiProductInstallDisplayNamePrefixes: undefined,
      reviewedMultiProductInstallMinimumCount: undefined,
      reviewedRegistryInstallEvidence: undefined,
      reviewedAppxInstallEvidence: undefined,
      reviewedUninstallWindowAutomation: undefined,
      reviewedUninstallProcessGuard: undefined,
      reviewedUninstallServiceNames: undefined,
      reviewedManagedInstallDirectory: undefined,
      reviewedManagedInstallEvidenceFile: undefined,
      reviewedManagedInstallCompletionProcess: undefined,
      reviewedManagedInstallCompletionTimeoutMinutes: undefined,
      reviewedManagedUninstall: undefined,
      reviewedBurnUninstallArguments: undefined,
      reviewedExactUninstall: undefined,
      reviewedArchiveUninstall: undefined,
    };
  }

  const processesToClose = keptProcesses.map((process) => ({
    ...process,
    name: normalizeProcessName(process.name),
  }));
  const configuredNames = new Set(
    processesToClose.map(({ name }) => name.toLowerCase())
  );

  for (const required of adapter.requiredProcessesToClose || []) {
    const normalizedName = normalizeProcessName(required.name);
    if (!configuredNames.has(normalizedName.toLowerCase())) {
      processesToClose.push({ ...required, name: normalizedName });
      configuredNames.add(normalizedName.toLowerCase());
    }
  }

  const reviewedInstallArguments = (config.reviewedInstallArguments || []).map(
    (argument) => normalizeReviewedArgument(argument, adapter.wingetId)
  );
  const configuredInstallArguments = new Set(
    reviewedInstallArguments.map((argument) => argument.toLowerCase())
  );
  for (const required of adapter.reviewedInstallArguments || []) {
    const normalized = normalizeReviewedArgument(required, adapter.wingetId);
    if (!configuredInstallArguments.has(normalized.toLowerCase())) {
      reviewedInstallArguments.push(normalized);
      configuredInstallArguments.add(normalized.toLowerCase());
    }
  }

  const reviewedInstallArgumentsOverride = adapter.reviewedInstallArgumentsOverride
    ? normalizeReviewedArgument(
        adapter.reviewedInstallArgumentsOverride,
        adapter.wingetId
      )
    : undefined;

  // A reviewed window sequence replaces a previously learned command-line
  // contract. This deliberately clears stale arguments (such as IDM's former
  // /S adapter) when a failed candidate is regenerated from an older profile.
  const reviewedUninstallArguments = (
    adapter.reviewedUninstallWindowAutomation
      ? []
      : config.reviewedUninstallArguments || []
  ).map((argument) => normalizeReviewedArgument(argument, adapter.wingetId));
  const configuredArguments = new Set(
    reviewedUninstallArguments.map((argument) => argument.toLowerCase())
  );
  for (const required of adapter.reviewedUninstallArguments || []) {
    const normalized = normalizeReviewedArgument(required, adapter.wingetId);
    if (!configuredArguments.has(normalized.toLowerCase())) {
      reviewedUninstallArguments.push(normalized);
      configuredArguments.add(normalized.toLowerCase());
    }
  }

  const reviewedMultiProductInstallDisplayNamePrefixes =
    adapter.reviewedMultiProductInstallDisplayNamePrefixes?.map((prefix) =>
      normalizeReviewedDisplayNamePrefix(prefix, adapter.wingetId)
    );

  const reviewedRegistryUninstallDisplayName =
    adapter.reviewedRegistryUninstallDisplayName
      ? normalizeReviewedDisplayNamePrefix(
          adapter.reviewedRegistryUninstallDisplayName,
          adapter.wingetId
        )
      : undefined;

  return {
    ...config,
    processesToClose,
    reviewedInstallArguments,
    reviewedInstallArgumentsOverride,
    reviewedArgumentlessInstall: adapter.reviewedArgumentlessInstall || undefined,
    reviewedInstallCompletionTimeoutMinutes:
      adapter.reviewedInstallCompletionTimeoutMinutes,
    installCommand: adapter.reviewedInstallShieldAdministrativeImage
      ? undefined
      : config.installCommand,
    reviewedInstallShieldAdministrativeImage:
      adapter.reviewedInstallShieldAdministrativeImage
      ? { ...adapter.reviewedInstallShieldAdministrativeImage }
      : undefined,
    reviewedUninstallArguments,
    reviewedBurnUninstallArguments: adapter.reviewedBurnUninstallArguments?.slice(),
    reviewedUninstallWindowAutomation: adapter.reviewedUninstallWindowAutomation
      ? {
          processName: adapter.reviewedUninstallWindowAutomation.processName,
          steps: adapter.reviewedUninstallWindowAutomation.steps.map((step) => ({
            ...step,
          })),
        }
      : undefined,
    reviewedUninstallProcessGuard: adapter.reviewedUninstallProcessGuard
      ? { ...adapter.reviewedUninstallProcessGuard }
      : undefined,
    reviewedUninstallServiceNames: adapter.reviewedUninstallServiceNames
      ? [...adapter.reviewedUninstallServiceNames]
      : undefined,
    ...(adapter.uninstallCompletionTimeoutMinutes
      ? { uninstallCompletionTimeoutMinutes: adapter.uninstallCompletionTimeoutMinutes }
      : {}),
    preserveVendorInstallationOnUninstall:
      adapter.preserveVendorInstallationOnUninstall || undefined,
    reviewedPreferVisiblePrimaryUninstallRegistration:
      adapter.reviewedPreferVisiblePrimaryUninstallRegistration || undefined,
    reviewedRecoverCapturedUninstallByExactIdentity:
      adapter.reviewedRecoverCapturedUninstallByExactIdentity || undefined,
    reviewedRegistryUninstallDisplayName,
    reviewedManagedInstallDirectory:
      adapter.reviewedManagedInstallDirectory || undefined,
    reviewedManagedInstallEvidenceFile:
      adapter.reviewedManagedInstallEvidenceFile || undefined,
    reviewedManagedInstallCompletionProcess:
      adapter.reviewedManagedInstallCompletionProcess || undefined,
    reviewedManagedInstallCompletionTimeoutMinutes:
      adapter.reviewedManagedInstallCompletionTimeoutMinutes,
    reviewedManagedUninstall: adapter.reviewedManagedUninstall
      ? {
          executablePath: adapter.reviewedManagedUninstall.executablePath,
          arguments: [...adapter.reviewedManagedUninstall.arguments],
          completionTimeoutMinutes:
            adapter.reviewedManagedUninstall.completionTimeoutMinutes,
        }
      : undefined,
    reviewedExactUninstall: adapter.reviewedExactUninstall
      ? {
          executablePath: adapter.reviewedExactUninstall.executablePath,
          arguments: [...adapter.reviewedExactUninstall.arguments],
          completionTimeoutMinutes:
            adapter.reviewedExactUninstall.completionTimeoutMinutes,
        }
      : undefined,
    reviewedArchiveUninstall: adapter.reviewedArchiveUninstall
      ? {
          relativePath: adapter.reviewedArchiveUninstall.relativePath,
          arguments: [...adapter.reviewedArchiveUninstall.arguments],
          completionTimeoutMinutes:
            adapter.reviewedArchiveUninstall.completionTimeoutMinutes,
        }
      : undefined,
    reviewedMultiProductInstallDisplayNamePrefixes,
    reviewedMultiProductInstallMinimumCount:
      adapter.reviewedMultiProductInstallMinimumCount,
    reviewedRegistryInstallEvidence: adapter.reviewedRegistryInstallEvidence
      ? { ...adapter.reviewedRegistryInstallEvidence }
      : undefined,
    reviewedAppxInstallEvidence: adapter.reviewedAppxInstallEvidence
      ? { ...adapter.reviewedAppxInstallEvidence }
      : undefined,
  };
}
