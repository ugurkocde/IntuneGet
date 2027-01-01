import { createHash } from 'node:crypto';
import curatedDefinitions from '@/lib/curated-catalog/definitions.json';
import { normalizeCatalogDetectionRules } from '@/lib/catalog-detection';
import { generateRegistryMarkerDetectionRules } from '@/lib/detection-rules';
import { assertPackagingContract } from '@/lib/packaging-contract';
import { inferSavedCustomMarkerPath } from '@/lib/registry-marker';
import { validateCustomDetectionRules } from '@/lib/custom-detection';
import type { DetectionRule } from '@/types/intune';
import { DEFAULT_PSADT_CONFIG, type PSADTConfig } from '@/types/psadt';
import { withoutTenantCompanyMarker } from '@/lib/package-defaults';
import {
  applyApplicationPackagingAdapter,
  resolveApplicationInstallScope,
  resolveApplicationInstallerSuccessCodes,
  resolveApplicationUninstallCommand,
} from '@/lib/packaging-adapters';
import type { PackagedWingetDependency } from '@/lib/winget-dependencies';

export const QA_PSADT_TOOLCHAIN = {
  packagerRepository: 'ugurkocde/IntuneGet',
  packagerCommit: '86349804c98d0410cd7e49d4a83b2cbb7599d64d',
  packagerScriptPath: '.github/scripts/Create-PSADTPackage.ps1',
  psadtVersion: '4.1.8',
  templateUrl:
    'https://github.com/PSAppDeployToolkit/PSAppDeployToolkit/releases/download/4.1.8/PSAppDeployToolkit_Template_v4.zip',
  templateSha256: '50CB8D32973FC7648060A48CAD63912ECB5CACA5A70754F37E83AA06BD380283',
} as const;

/**
 * Successful catalog runs produced by these packager commits remain valid for
 * background coverage. Only add a commit when every change after it is limited
 * to a failure path that a passing package could not have exercised.
 *
 * Queued-candidate dispatch still requires the exact current package profile.
 * Customer demand can reuse an older pass only after its full execution
 * profile matches with the commit removed and every intervening release is
 * proven irrelevant to the behavior that profile exercises.
 */
export const QA_PACKAGER_RELEASE_HISTORY = [
  'de49775e759b693b92db09bc99aa116f197c4850',
  'c603eab9b8de23a6b5eb466f0fd8cdf2bfd04e33',
  '99edd0a9f4b7e10d4cc4272f90d763f3bd681440',
  'c1fe66c04b11f595bfaf4c9ca7cc1444186ea028',
  '42bf6e2af604a5e6bb44f2feff38e941ab2222c1',
  '430f817da1120f6a14f421b7016b628a06854aba',
  '66448ea49841c2c9f3ebf56e455ce8797e2b2abb',
  'ef75edee9fcabaf904bcf80e02ead9aa58490dc9',
  'fc18fffd40f6d362be251e05e2bc784373dfc735',
  'acfe2d8692cc2b910281236ff47d3ee5b2ce2b99',
  '354756f01cb572cfd410f95dd6af5ab3a9cb8efb',
  '267c8cbb3c520feaec04c2254de1a667b8fa90d4',
  'ca37c9eadd7b64d4d926f60a158e3dafb4554788',
  '93321ef6f7abd287f0fd6f37e37c5f4c199f3c4e',
  'f4bc37886e490ece525c701562869734a7e366d5',
  '9ff409ddabd3b1b4f8c65ad03b1f9e37778589fc',
  '7d389dbd6e55b719e3d71772717cda0c8f724469',
  '681b7510f7f30bec92c17581213c9ebc7f72765a',
  '7e83c363bcbafca153f00113b12ede2e332b2d2d',
  '670357c92fefa433036d8667dd5f382731d8326e',
  '2c40f49e2cb0b5a1f7a1c27996f5aee72553a074',
  'e6a4ae2f4f9a3a672c6912ab8e309483f53003b7',
  '2dca138ee2fe27dc45166dba536511aa80d8937e',
  '2eea7f106971cda783665a60eb4d0e25846dae46',
  '54515b6566ff4e7c9040fa24a8eba6b6347ef09e',
  'cf24633576b6c5efcca5fbde8ffe7fb4f0f57272',
  '2e68a941d3410e4eb7c6ed1e73fbc0eff290c807',
  'd0051e4b3972e9511935398e8b4f4e93e6289edd',
  '5f95d233998479791a49d1d784ea95137c098e73',
  '8235887e7126972b89c264e2053c1c4f7418ea74',
  '9214e4b5b71508bfba9aa1a2d4de5c3c771d3fea',
  '3fce249f5021c120a23ed0ab5dc726baaf060f3e',
  '4ca55ff8ac8d4d5f6d07665adbe06a07f0110006',
  '4ca2932ca8ff26578cade36457f0fcc150513e4c',
  '9f3105f568ec221fb672a53f1dbafdf01cd2e8b5',
  '34189c6876f0fe4539b971ba1b9e962ff66cd259',
  '0565fb456b7faf84cca56f2c988c99591015fe93',
  '77ed8d66246e8c7098f427e32d8488bc73f8eb3d',
  'c14531559086f83364ce69178369bf9462bcd872',
  '00fa68c7a24afe9db434cef87baa42455ed81fbb',
  '20e762d9c48a90881d9901c93d3f84f2d9474654',
  '719d7fd6db57ce5cbcecad528d53ae9c9088616f',
  '6db4e201f11e49bceb4d2729a2bc77fb0e675e89',
  '0c2765c26b69619df8f581190f4e67d97d79b589',
  '461c2757292d3b7bcde33682d3f7b33e566b1fea',
  '02f93d590887282aca0037412c8786785ddc6486',
  'ca77e52dc65a404eb81679c5188378bf4d69a692',
  'af4dfb94c9109ca598abc16a4b8cad57f6790066',
  '22b8e738d51a612f68b01c83b705d2dabc3bbcff',
  'cc143c874f2e84f06097cb199ad9998344040ded',
  // The .NET Framework registry-evidence release changed only its reviewed
  // adapter path. Preserve its passing result and every unrelated pass while
  // the Sonos-specific embedded-MSI lifecycle rolls out.
  '5569c16d136f464cbc014f40c70645414c601751',
  // The headless-extraction correction changes only the reviewed Sonos
  // adapter. Preserve Power Automate Desktop and all unrelated passing runs.
  '7c63f08735a32d428068d9e7fd467830096250a1',
  // The administrative-image correction changes only the reviewed Sonos
  // adapter. Preserve Mendeley Reference Manager and all unrelated passes.
  'e6dfe920d82e0b62c5d5e420fb603f61acdb5a42',
  // Preserve compatible passing coverage from the prior protected release.
  // The intervening changes repair reviewed failure paths while the exact
  // current profile remains mandatory for newly dispatched candidates.
  '81ad189d7e51026bd15681264f774f498429f526',
  // DWG FastView's reviewed silent-removal adapter changes only that vendor's
  // failed lifecycle. Preserve all compatible passes from the preceding
  // protected release while newly dispatched profiles use the exact pin.
  'f70f65692afddaf7b249cdacdcbacb356822f4f0',
  // The current DWG FastView silent-token correction remains confined to its
  // previously failing removal path. Preserve unrelated compatible passes.
  '4d9a1c9cae5383b6bf44f7501e4bb0dc157c7e3f',
  // Removing the ineffective DWG FastView adapter affects only an app now
  // blocked at the shared eligibility gate. Preserve every compatible pass.
  '02caa5a067569ad1d1e017fc6f52f3ee4e152120',
  // Visual Studio's managed-directory correction affects only 64-bit 2022+
  // instances. Preserve unrelated compatible passes from this release.
  '7870c214b74ac666b16573ac42cbc9e65a3848e2',
  // Build Tools 2022 remains below Program Files (x86), while the full 2022
  // IDE editions remain below Program Files. Preserve compatible passes.
  '1467e138d1e6f5f0cee3d8cda6f981c4d44f6b8f',
  // OpenWebStart's install4j uninstall adapter changes only that app's failed
  // lifecycle. Preserve compatible passes from the prior protected release.
  '82958ac0c0b39e06af14a87b70319251604910f7',
  // MSYS2's reviewed identity and official CLI removal affect only its failed
  // lifecycle. Preserve compatible passes from the prior protected release.
  '11933b94c72275551a565bed7364ebb8616e4414',
  // The MSYS2 correction preserves the reviewed path allowlist and changes
  // only its previously failing removal path. Preserve all compatible passes.
  '0b562aa574144a19a6b4c5e6c3d3d7a4c241961f',
  // Tor Browser's managed-directory adapter affects only its previously
  // failing no-ARP lifecycle. Malwarebytes is blocked at the shared
  // eligibility gate. Preserve every compatible pass from this release.
  'a48022baddf7b3f312541ef2e127220f508104a8',
  // Required WinGet install-location handling changes only profiles whose
  // arguments contain a target-machine environment token. Preserve every
  // unrelated compatible pass from the prior protected release.
  'fbb4aa2eed6cc545ec343373dd8947d04463a4a1',
  // The safe vendor-uninstall working directory changes only removal paths
  // that did not already pass. Filename normalization and dispatch budgeting
  // happen before execution, so preserve every compatible passing payload.
  '71ee706fe545cdcd8667545eb65e8ba62d82208c',
  // CutePDF's vendor-specific removal correction affects only its previously
  // failing unInstcpw helper. Preserve every unrelated compatible pass.
  '6af0cfac18f3c4653a69a01f41bc1170c1237807',
  // Autodesk Licensing Service uses its dedicated payload and documented
  // uninstaller instead of an ambiguous ARP delta. Preserve every unrelated
  // compatible pass from the preceding protected release.
  '12831539c9dc30678c6f16367faab76820502d2a',
  // Bria's process-close adapter affects only its previously failing MSI
  // removal path. Preserve every unrelated compatible passing result.
  'f426e369f2134ca5bb896170c9f7fd7e526c5916',
  // PotPlayer's all-users NSIS adapter affects only its previously failing
  // non-interactive install path. Bria and 3CX are blocked at the shared
  // eligibility gate, so preserve every unrelated compatible passing result.
  '16a626f329d93d1e499c1db30a243d9dc18a2aa6',
  // Appx provisioning heartbeats affect only machine-scoped packages whose
  // servicing operation remained silent long enough to hit the QA stall
  // detector. Preserve every previously passing package from this release.
  '77735e28d450c6b1c4f14a9a667bc5336eeeb3ea',
  // Logitech Presentation's reviewed scope correction affects only that
  // package's previously failing UAC path. Preserve every compatible pass
  // from the Appx provisioning heartbeat release.
  '7a8401469e353172b652259e731aa505cf8067bd',
  // Machine-scope normalization changes only MSI/WiX profiles that did not
  // already declare an ALLUSERS contract. The canonical silent arguments
  // invalidate those affected profiles while preserving unrelated passes.
  '4537454fe9f0f942d59a7b748505b2318cf13a6c',
  // Exact-version, strict-name-prefix ARP capture changes only packages whose
  // observed product name did not already match a stronger identity. Preserve
  // every compatible pass from the machine-scope MSI release.
  '7c74dc4412c3e6834da9935cc74ab8371a7ed71f',
  // Nested MSI ProductCode preservation changes only archive profiles that
  // previously fell back to display-name registration matching. Preserve all
  // compatible passes from the exact-version ARP capture release.
  '82de31f37d7977906153135fde2eb12cf30909c7',
  // The Visual Studio 2017 lifecycle correction affects only that previously
  // failing generation. Preserve every compatible pass from the nested MSI
  // ProductCode release.
  '63172f3739807b25bbd54b970dc6f56d1cfc2c9d',
  // darktable's bounded installer wait affects only its previously interrupted
  // NSIS lifecycle. Preserve every unrelated compatible pass from the Visual
  // Studio 2017 lifecycle release.
  '6788c71df2ec0844f829b5abe0f5b154ca3abdb4',
  // The extended darktable ceiling changes only that release's still-running
  // NSIS extraction. Preserve every compatible pass from the first bounded
  // heartbeat release.
  '7391c73a8eacb01becfc76682bfbb37b1d60b17f',
  // ZeeDrive's documented no-ARP lifecycle affects only that package. Keep
  // every unrelated compatible pass from the preceding protected release.
  '20546b8280874ba955b8d14182ad69bde8eacb58',
  // Docker Desktop Edge's registered-name correction affects only that
  // package's failed lifecycle. Preserve every unrelated compatible pass.
  'b6254d8fdf1dd50ccc95fbb3e137a5ef5717cce5',
  // Podman Desktop's all-users NSIS selection affects only that package's
  // failed LocalSystem lifecycle. Preserve every unrelated compatible pass.
  'ab045cb1da3611f91329943fade2263491bb211d',
  // RMS Client's bounded uninstall wait and Movavi's evidence-guarded vendor
  // exit code affect only their previously failing lifecycle paths. Preserve
  // every unrelated compatible pass from the Podman release.
  '4918638adf111a664f2589ce79d8aefe79c33936',
  // RMS Client's reviewed timeout and Movavi's guarded success code affect
  // only those two previously failing profiles. Preserve every unrelated pass.
  'b42fb5d02883b199e057c466a2cd9a7b86d994d9',
  // Burn-labeled packages now prefer an exact captured MSI identity. Existing
  // passes whose profile did not exercise that failure path remain compatible.
  '0a3741207b9fbab73f108b0b6f214ab9d2ffedfa',
  // DesktopOK and Ava Desktop now use their actual vendor installation scopes.
  // Every unrelated passing execution profile remains compatible.
  '4bc4126f8991da9facd520d0bc213a7dd3ebbf5c',
  // FSLogix's exact registered display identity changes only its previously
  // failing bundle lifecycle. Preserve every unrelated compatible pass.
  'f79b14647328d39bca04dada822a07f70573aa49',
  // Nested executable archives now use their effective installer engine for
  // safe wrapper identity selection. Preserve every unrelated compatible pass.
  '31faef7cae75613243bc36c9bb0af38c88761437',
  // Saved custom marker profiles now restore their exact detection root. A
  // profile that already passed did not exercise the repaired mismatch.
  'bd61ef8e81dac8b16289a4a572022d4d1702b333',
  // Speek's reviewed managed-directory adapter affects only its previously
  // failing no-ARP lifecycle. Preserve every unrelated compatible pass.
  '9aaebb8f2af8bf3144fb5358b8b34e99195c088e',
  // MathType's official exact removal command and Azure Monitor Agent's
  // reviewed service stop affect only those two failed uninstall paths.
  // Preserve every unrelated compatible pass from the preceding release.
  'b29b7b930651b6b0d98eb5985ced7ee191550a3c',
  // Logi Bolt's exact /silent helper affects only its failed uninstall path.
  // Preserve every unrelated compatible pass from the preceding release.
  'f5d7258e504f10679f54f025cebf11bfe9584221',
  // BlueJ's reviewed per-user MSI arguments affect only its previously failed
  // install path. Preserve Logi Bolt and every unrelated compatible pass.
  '8ed88e9a9889fec478235b1623e313f9fd86bd59',
  // BlueJ's explicit LocalAppData directory affects only its still-failing
  // silent install path. Preserve every unrelated compatible passing result.
  'f91af4469ba113dac1524f8764c4a03d535eb188',
  // BlueJ's modern dual-purpose MSI context changes only its still-failing
  // install path. Preserve every unrelated compatible passing result.
  '0ad6cdec44cd8ec47ce12c9ae59487f2fa9dda52',
  // Design Review's ODIS adapter changes only its previously failing
  // asynchronous lifecycle. Preserve every compatible pass from this release.
  'd7293535636c41b795088f4d265e4e085445a05c',
  // Appium Inspector's scope correction changes only its previously failing
  // systemprofile removal path. Preserve compatible passing coverage.
  '06b92432e61d66eab624085dfd6db138d3778862',
  // Windows App Runtime's exact Appx evidence changes only its previously
  // failing shared-framework lifecycle. Preserve every unrelated pass.
  '912df5d19accc0344f7538596e353076c4a6f66c',
  // FlashPrint's bounded installer wait changes only its previously
  // interrupted lifecycle. Preserve every unrelated compatible pass.
  'aeb0d77229d31867de933fa3f24ff94be7ea3eab',
  // The nested-EXE wiring repair changes only reviewed archive installers.
  // Preserve every unrelated compatible pass from the prior activation.
  'd47d2f11a544fcab04bfa20f1fc02e78940a0807',
  // The legacy chained-MSI repair changes only Burn-labeled packages whose
  // exact GUID registration launches MsiExec without WindowsInstaller=1.
  'c0bc405098e377db345bb4304fc8e46f889415b2',
  // Complete-token MSI UI normalization changes only packages whose manifest
  // uses /quiet. Preserve every unrelated compatible pass from this release.
  'fbc3d4483515b6c5e83a9c31fc46d02b4fa8abb0',
  // RobotStudio's exact MSI identity and guarded EXE fallback affect only its
  // previously failed wrapper lifecycle. Preserve every unrelated valid pass.
  '568f59b206634c6f7342f6d398cbdf7e3b650ed9',
  // Greenshot Preview's exact Inno registry identity affects only its failed
  // preview-channel lifecycle. Preserve every unrelated valid pass.
  '21fbdbc5a29ca42ac0d2dd1c5939b9ad1f94adc2',
  // Empty EXE argument handling affects only catalog installers that omit
  // silent arguments. Preserve every unrelated valid pass.
  'c2af5b6dfdd0a6bf44d344366abc23878c23d48b',
  // Amazon Music's reviewed argument-free contract affects only its failed
  // bootstrapper lifecycle. Preserve every unrelated valid pass.
  '3ce4c3b514ade5658515f6ba9d7a790f695e44f3',
  // Amazon Music's extended uninstall completion deadline affects only its
  // reviewed adapter. Preserve every unrelated valid pass.
  '3add630cf3483c2e9ecff61647ca23b727295b9a',
  // Amazon Music's longer exact-registration deadline affects only its
  // reviewed adapter. Preserve every unrelated valid pass.
  'cf5933d805df9dae22d6ff4d1ace03f5dd4c1655',
  // ElegantClipboard's publisher-declared current-user scope changes only its
  // failed systemprofile lifecycle. Preserve every unrelated valid pass.
  'ffb7638dd870b188654c84673663b8ff151a7985',
  // MiKTeX's documented unattended setup command changes only its previously
  // failed interactive cleanup lifecycle. Preserve every unrelated valid pass.
  'a2fa7cc7aec6faf0b22c0dcb7146ea8301ee9918',
  // QQ NT's reviewed /S argument changes only its previously failed hidden
  // confirmation lifecycle. Preserve every unrelated valid pass.
  '98019d2c6e06ff51a35d178bedc41f9f67a99107',
  // Removing the ineffective QQ NT /S adapter affects only an app now blocked
  // at the shared eligibility gate. Preserve every unrelated valid pass.
  '765d02a3041cc304d2df403aafc18b6f14258f59',
  // Webroot's reviewed MSI selection changes only its previously failing EXE
  // lifecycle. Preserve every unrelated valid pass from the prior release.
  '49775d3657a1b11b4ec1603e80ba8f78882b174f',
  // SketchUp 2022's reviewed silent removal argument changes only its failed
  // lifecycle. Preserve every unrelated valid pass from the prior release.
  'b67135eb2f947485e54c2583cfb6083b1e2f24ba',
  // Full-width WinGet success-code handling changes only installers that declare
  // those exit codes. Preserve every unrelated valid pass from the prior release.
  'dde6e9ae4e569568b4a15c087ba711d1bb3a8895',
  // NeoLoad's reviewed install4j quiet argument changes only its failed
  // uninstall lifecycle. Preserve every unrelated valid pass from the prior release.
  'dcaffc9d6fc7e9afb94fcf9a3035426a0156ee0d',
  // Webroot's observable MSI completion contract changes only its previously
  // interrupted custom-action lifecycle. Preserve every unrelated valid pass.
  'c163bad8c16908ada436222bc2cdba0bf49f794e',
  // The PSADT 4.1.8 asynchronous MSI correction changes only reviewed MSI
  // profiles that failed before launching. Preserve every unrelated valid pass.
  '59686c39a99aa6202d2d4c8ef947e81a4eb0ef38',
  // Webroot's measured 30-minute MSI completion ceiling changes only its
  // previously timed-out custom-action lifecycle. Preserve every unrelated pass.
  '3af4748ef271a2abb26003b2c42182a2769c8b53',
  // Webroot's reviewed vendor quiet property changes only its previously timed-out
  // MSI lifecycle. Preserve every unrelated valid pass from the prior release.
  'ecc0b406cf37259aed2947e4d9b26af5c2abf648',
  // FSLogix restart suppression changes only its previously interrupted
  // uninstall path. Webroot is blocked at the shared eligibility gate; preserve
  // every unrelated compatible pass from the prior protected release.
  'db444b2d99905ecbf17ed20e20bfa0b3abc1aeec',
  // Chrome Beta's exact vendor ARP identity and final customer-payload
  // normalization change only adapter-resolved uninstall paths. Preserve every
  // unrelated compatible pass from the prior protected release.
  '00983d36128aef319cc36f901beeff6dd03d847f',
  // Build Tools' explicit MSBuild workload changes only Visual Studio Build
  // Tools profiles that previously produced no manageable product instance.
  // Preserve Chrome Beta and every unrelated compatible passing result.
  'c1c9410f58318d055c09a60bc067996a4b9b4597',
  // Build Tools' explicit instance path changes only profiles using the
  // reviewed Build Tools lifecycle. Preserve every unrelated compatible pass.
  '20fbdeff5e6a4dc9d911019a244f7e46ab19b708',
  // Bounded ambiguous-ARP diagnostics execute only on the existing fail-closed
  // path. Preserve passing profiles while collecting exact identities for the
  // affected terminal candidate.
  '228cd9def01122182631c91910554c05e9181edb',
  // Bounded diagnostics did not change successful package behavior. Preserve
  // every passing profile while the reviewed Surfshark primary-ARP selector
  // invalidates only Surfshark through its canonical adapter field.
  'bb762159825bb59be2649f4cff4bf25fbbaef8b8',
  // The leaf-only uninstall-path repair changes only the exact registered
  // command parser exercised by Surfshark. Preserve every unrelated compatible
  // pass from the visible-primary release.
  '2d3d1b82c818613b2bd677ddbcf309e1f6dd12b1',
  // The reviewed -q argument changes only Atlassian Service Management LTS.
  // Preserve every unrelated compatible pass from the parser release.
  '326eafef044af8579bc0089c9556a3d59e26cbe0',
  // RedisInsight's reviewed per-user scope changes only its Electron NSIS
  // lifecycle. Preserve every unrelated compatible pass from the prior release.
  '2eaa857bc5a1297ec7e7b521307079de4622b0b7',
  // DesktopOK is now blocked because it has no verified unattended removal
  // contract. Preserve every compatible pass for the remaining eligible apps.
  'fe8a13f4473a3528368d7a97ff410df1961c594a',
  // Speek is now blocked after its reviewed non-ARP adapter failed to produce a
  // stable machine payload. Preserve compatible passes for all eligible apps.
  'd64f6815b43c16428d83cde1b909e6503d7cc40f',
  // Waterfox now appends the reviewed Mozilla-family /S switch only to its
  // captured ARP helper command. Preserve every unrelated compatible pass.
  '44c38ddec97b546c7423374e09387d812e2386cc',
  // Playnite now closes its two reviewed desktop frontends before the exact
  // Inno uninstall. Preserve every unrelated compatible pass from Waterfox.
  '937a4d51d8c62885f76cb896fa3d742069436ee2',
  // Internet Download Manager now supplies /S to its otherwise interactive
  // registered uninstaller. Preserve every unrelated pass from Playnite.
  'd8642e4a6e3ee867fd8dfaf5bae632fbe24200f5',
  // IDM's reviewed window sequence replaces its ineffective /S argument and
  // changes only that adapter's canonical profile. Preserve unrelated passes.
  'c649792a94f23b4c3fc04e07b81c4aa655887301',
  // IDM's exact-process window automation changes only its previously failed
  // lifecycle. Preserve every unrelated compatible pass from that release.
  '943851a66f72cf115e2d97058a6415ee71e3f50f',
  // IObit's first Inno-only correction changes only that app's failed removal
  // path. Preserve every unrelated compatible pass while its vendor-specific
  // detain switch becomes the current exact profile.
  'f7be39a95d529bc613f0ec8d4f2483762a5e02a2',
  // Desktop Connector now waits for its detached ODIS registration. Preserve
  // every package that already passed on the prior IObit detain release.
  '3400509334e29c78e960ba3b05ba3e4bec408b87',
  // Egnyte now carries the vendor-required update-on-boot property whenever
  // the managed package suppresses reboots. Preserve unrelated prior passes.
  'b798917a85465cb2fe7b55582322d1e30b20e088',
  // Stream Deck now guards only the fresh CloseApplication helper launched by
  // its MSI uninstall. Preserve every unrelated pass from the Egnyte release.
  'ab0fbf7d35ad601611d4d4ca1029df826dbdfde9',
  // Stream Deck's first exact helper guard did not see the already-running
  // process. Preserve unrelated passes while the bounded lookback rolls out.
  'eee661ae3eab578d011dd5052df5e901ffa3a4bf',
  // Removing Stream Deck's disproven adapter affects only an app now blocked
  // at the shared eligibility gate. Preserve every unrelated compatible pass.
  '63219f1fe5c953c8fd799c79030176444ba637b4',
  // Windows App Runtime 1.3 now uses its exact shared Appx framework identity
  // instead of a nonexistent ARP entry. Preserve every unrelated pass from
  // the Stream Deck eligibility-block release.
  'd30bedbc4374346b7900b4ffef2d7c77f222d3d2',
  // Total Commander now appends Ghisler's documented unattended /7 mode to
  // its exact captured uninstaller. Preserve every unrelated pass from the
  // Windows App Runtime identity release.
  '384d36477200c3410f47645e376fe2dfd3682a9e',
  // Poly Lens 5.1 now captures the exact renamed Poly Studio ARP identity,
  // while bounded zero-match diagnostics execute only on the fail-closed path.
  // Preserve every unrelated pass from the Total Commander adapter release.
  '5636cda74d31de95d9ee5689050ba04e432ede61',
  // Jamovi 2.7 captures the exact lowercase jamovi ARP identity while keeping
  // the accompanying Visual C++ registrations outside the removal boundary.
  // Preserve every unrelated pass from the Poly Lens identity release.
  '085de20195dacc66c0d465945f93c6a780cc14c4',
  // IrfanView now appends the vendor-documented, case-sensitive /silent switch
  // to its exact captured iv_uninstall.exe command. Preserve every unrelated
  // pass from the Jamovi registered-identity release.
  'e029c0e9f7884eb07ba8f277413298ec354fb597',
  // Logitech LGS keeps selecting its trusted user-scoped WinGet bytes while
  // executing the managed lifecycle as LocalSystem. Preserve every unrelated
  // pass from the IrfanView silent-uninstall release.
  'b09111db20f3aa13aced140d1bddbc83c437d459',
  // Logitech LGS now replaces the interactive mode in its exact captured ARP
  // helper contract. Preserve every unrelated pass from the machine-scope
  // execution release.
  'd019be69468b73ca47974c25e47932c589976624',
  // Android Apps Manager now runs in the publisher's current-user context
  // instead of LocalSystem's systemprofile. Preserve every unrelated pass
  // from the Logitech LGS silent-uninstall release.
  '8127bf1923e4a4863758acdebbe7f28f6a999790',
  // WowUp Beta now runs in the NSIS installer's intended signed-in user
  // context. Preserve every unrelated pass from the Android Apps Manager
  // user-scope release.
  '54f0c26d3dbda39f78367178345c7d33eb214ec3',
  // Switchbar now runs in the NSIS installer's intended signed-in user
  // context. Preserve every unrelated pass from the WowUp Beta user-scope
  // release.
  '0dfe1593dbf19ef43beceb2574c440287eaf1dc8',
  // Ximalaya Live is blocked at the shared eligibility gate after its exact
  // unattended install failed. Preserve every compatible passing result from
  // the Switchbar user-scope release.
  '8dde5049437903912ac003cea71e2fef0e85e86c',
  // SEGGER's observable install wait, SeqLens' user context, and SketchUp
  // Viewer's silent removal are all catalog-ID-scoped adapters. Preserve every
  // unrelated compatible pass from the Ximalaya eligibility release.
  '3887e769d1e6bfdea2027b73c1e287203aa8f3f7',
  // Q-Dir is now rejected by the shared eligibility gate after its exact
  // registered command failed twice. Removing its unproven adapter does not
  // invalidate any unrelated passing package profile.
  'ce809649aed63f1127aa256cbafb8d085e193951',
  // SeaMeet Snap Recorder now runs in the NSIS installer's intended signed-in
  // user context. Preserve every unrelated pass from the Q-Dir eligibility
  // release.
  '12fed0efb16de79951e9d3761c737aa382560e12',
  // Brity Meeting now runs in the desktop client's intended signed-in user
  // context. Preserve every unrelated pass from the SeaMeet user-scope release.
  '8712fc3a1a0239d34083952cda0f0a6676d0bb18',
  // Explicit reboot-required uninstall results can leave an exact registration
  // pending restart. Preserve every pass from the Brity Meeting release.
  '105adee4044b86a29f824581c8383cbd06101eae',
  // Registered PowerShell -File uninstall commands are now resolved through a
  // bounded inbox-host contract. Preserve every pass from the reboot release.
  '80675c437cc4fe894c8b65a08b8e98ed80a25138',
  // MD Editor's reviewed scope adapter changes only its previously failing
  // user-launched machine MSI. Preserve every unrelated compatible pass from
  // the registered PowerShell uninstall release.
  '68a58563b15a5b09d32afa6a4d805e61a9e5635f',
  // MD Editor's first CostFinalize workaround changes only its Tauri MSI.
  // Preserve every unrelated compatible pass from the scope release.
  '43fbb6c586da8919c35c7409a38377b8188914c2',
  // MD Editor now excludes only the vendor MSI's broken shortcut feature.
  // Preserve every unrelated pass from the public-desktop release.
  '0b1d12320b39afb69d1d1dac6db566b09ef9e2b7',
  // MD Editor now uses an explicit MSI feature allow-list because the vendor
  // rewrites REMOVE=ShortcutsFeature to REMOVE=ALL during InstallValidate.
  // Preserve every unrelated pass from the first no-shortcuts release.
  'f097b209eb78ec946e2963f96da254a52141eb08',
  // MD Editor is now eligibility-blocked after four isolated LocalSystem
  // strategies failed before MSI product registration. Removing its disproven
  // adapter cannot invalidate a passing profile for any other application.
  '83c81768f8c1800a5296251e473b758c62ec9358',
  // ROBOTC now re-enters its manifest-hashed InstallShield wrapper for silent
  // removal after the nested MSI HelpDocs action stalled. Preserve every
  // unrelated compatible pass from the MD Editor eligibility release.
  '22f30aa42fc522cf00d0fa3f1561563d0d4372d5',
  // ROBOTC is now eligibility-blocked after direct exact MSI removal and its
  // manifest-hashed InstallShield wrapper both timed out without removing the
  // exact product registration. Preserve every unrelated compatible pass.
  '3a1a14e69d4d290515e8617339dab5717cc83629',
  // League of Legends LA1 is now eligibility-blocked after its online Riot
  // bootstrapper could not complete a bounded unattended lifecycle. Preserve
  // every unrelated compatible pass from the ROBOTC eligibility release.
  '2b38ecc29469abcc4045cc7a1ff27229c196115b',
  // Zoho Mail now runs in the effective per-profile user context while keeping
  // the reviewed machine-labelled manifest bytes. Preserve every unrelated
  // compatible pass from the League eligibility release.
  '89c8a2c5ef6b2358e50984fc8357e3f56ffcc5cf',
  // BarryCarlyon Extension Tools now runs in the signed-in user's profile
  // while retaining the reviewed machine-labelled manifest bytes. Preserve
  // every unrelated compatible pass from the Zoho Mail user-scope release.
  '3d10fde499ebe5f2987a44db5df35c3801a519ea',
  // FightPlanner now runs in the signed-in user's profile while retaining the
  // reviewed machine-labelled manifest bytes. Preserve every unrelated
  // compatible pass from the BarryCarlyon user-scope release.
  'f47779dbec9572a0ad72e59413b81dee8e0d13f7',
  // Olive now uses its source-defined Program Files payload and exact NSIS
  // uninstaller without requiring an ARP registration. Preserve every
  // unrelated compatible pass from the FightPlanner user-scope release.
  '7bf6273c67d66a0d2a27e52d4fd4976b056d2f47',
  // Teradata ODBC now uses the vendor-documented silent uninstall batch from
  // its retained trusted archive. Preserve every unrelated compatible pass
  // from the Olive non-ARP release.
  '3f417a26c57c689b57c9f50914f254c3898c3356',
  // Somiibo now runs in the signed-in user's persistent profile instead of
  // LocalSystem's disposable systemprofile. Preserve every unrelated
  // compatible pass from the Teradata archive-uninstall release.
  'c96b0c7605388a652d05e226bb566d6e62f3c268',
  // Generated deployment scripts now retain non-ASCII catalog identities when
  // hosted by Windows PowerShell. Preserve every unrelated compatible pass
  // from the Somiibo user-scope release.
  '493b141d093be4d3fa25b550c41d47f7b9a91a67',
  // TeamSpeak 6 Beta now executes its reviewed all-users WiX command as
  // LocalSystem while retaining the exact user-scoped manifest bytes.
  // Preserve every unrelated compatible pass from the UTF-8 packager release.
  'e139e4cc222576f34ca905b7180ac47ea548cbab',
  // Simple Hydraulic Calculator now binds its exact NSIS uninstaller and
  // install-directory context. Preserve every unrelated compatible pass from
  // the TeamSpeak machine-scope release.
  'd2ee075ff3c717dbadef7fa2c5f480c33d256d4f',
  // Simple Hydraulic Calculator now emits the required NSIS install-directory
  // tail as one unquoted raw command-line element. Preserve every unrelated
  // compatible pass from the first exact-uninstaller release.
  '5998b0deba83c1e274e8a4249a7962f67dcb6073',
  // IJe now binds capture and removal to its stable Inno AppId-derived
  // uninstall key. Preserve every unrelated compatible pass from the bounded
  // Simple Hydraulic Calculator confirmation release.
  '5fcfe713cc45fa1c458acf895ec8827b94166dc4',
  // Ente Photos now runs in Electron Builder's per-user NSIS context instead
  // of LocalSystem's disposable systemprofile. Preserve every unrelated pass
  // from the IJe registered-identity release.
  '24ee5fb123c9817f4d2dabcbe11817472c82d1e1',
  // MaxTo now uses a reviewed bounded installer heartbeat while retaining its
  // vendor-supported per-user lifecycle. Preserve every unrelated pass from
  // the Ente Photos user-scope release.
  'd918567cb0990e546fbf92c528bbb0bf91c73525',
  // zyfun's first repair moved its assisted NSIS setup out of systemprofile.
  // Preserve every unrelated pass from that user-scope release while the
  // current release switches only zyfun to its documented all-users mode.
  'f1664e5b6c12d95c6ecde7b0999bb75582307f11',
  // G.SKILL Trident Z now binds its catalog title to the exact visible Inno
  // registry key observed during installation. Preserve every unrelated pass
  // from the zyfun all-users release.
  'b62b2c4b3b8ccaa3497ff69661bf796af5a2e272',
  // AionUi Community now binds its catalog title to the exact upstream
  // Electron Builder ARP identity. Preserve every unrelated compatible pass
  // from the G.SKILL registered-identity release.
  'd7d0c2dc287851f151cc037022137bb3506f368d',
  // UniFi OS Server now uses Electron Builder's machine-wide lifecycle under
  // LocalSystem. Preserve every unrelated compatible pass from the AionUi
  // registered-identity release.
  '772c3aae1cc5b4f13219c216bfc1220cab2bbd23',
  // Service Fabric Runtime now uses Microsoft's complete documented
  // /accepteula install contract. Preserve every unrelated compatible pass
  // from the UniFi OS Server machine-scope release.
  'de218619eb0dafb2029f777f47ee6852612527f9',
  // Nested AppX payloads now use the supported AppX lifecycle instead of
  // launching the package as a Win32 executable. Preserve every unrelated
  // compatible pass from the Service Fabric Runtime release.
  'f48e73742c96773e2b4c8c2fed200363c7b5a805',
  // SSMS 21 Preview now uses the reviewed unattended Visual Studio Installer
  // uninstall lifecycle. Preserve every unrelated compatible pass from the
  // nested AppX lifecycle release.
  '122aa9726cd4e8ab028f3953f0a9ebac452fcb8e',
  // ARES Commander 2022 now emits bounded progress heartbeats while its signed
  // bootstrapper completes. Preserve every unrelated compatible pass from the
  // SSMS 21 Preview unattended-uninstall release.
  '2a1930a201bef41c313606cf44ecd71ce1238c7a',
  // ReceitanetBX now uses the vendor-declared silent uninstall mode, and
  // WatchBP Analyzer executes its trusted user-scoped installer bytes as
  // LocalSystem. Preserve every unrelated compatible pass from the ARES
  // Commander install-heartbeat release.
  '02334f8bff1ee97e68c81ef44fd4ed256df81397',
  // Retoolkit's 30-minute ceiling changes only its previously failing long
  // installer path. Preserve every unrelated compatible pass from the first
  // Retoolkit heartbeat release.
  '92ddbf527ab5e698bb81937b97efc96523622a96',
  // Retoolkit's 45-minute ceiling changes only its still-failing long installer
  // path. Preserve every unrelated compatible pass from the 30-minute release.
  'aafd4a7dd0787ea603c1c53bb8166369f81e39a7',
  // Notesnook now runs in the vendor-supported signed-in user context. Preserve
  // every unrelated compatible pass from the Retoolkit 45-minute release.
  '96c197e74589388d9091d89e1385bbbd318f7bf8',
  // DSH Desktop now binds WinGet's braced ProductCode to the exact unbraced
  // NSIS registry key observed in QA. Preserve every unrelated compatible pass
  // from the Notesnook user-scope release.
  '52e078efa416c2de3edbbe23eecd62079ce04223',
  // JS8Call-improved now binds the official stable Inno AppId-derived key.
  // Preserve every unrelated compatible pass from the DSH Desktop release.
  '8395c85642b21b8cc23e2a4b50ebc377f9e46fbc',
  // Arvis now runs in the vendor-supported signed-in user context. Preserve
  // every unrelated compatible pass from the JS8Call exact-identity release.
  'f6bff5d1879b5cd11e285b1f1f0d140349d82215',
  // SketchUp 2025 gains unattended removal. Other application profiles keep
  // their existing execution behavior and remain eligible for compatibility.
  'd33825c2b786af7c3f22f4b828108c4129299ef9',
  // PostgreSQL receives a longer bounded vendor removal window. Its canonical
  // config changes; unrelated matching execution profiles remain compatible.
  'a27749fb895eaa142da413bb6b4b9ebaa5477ad4',
  // WithSecure gains silent removal; unchanged application profiles remain compatible.
  '0ff16a2420976f28a232ad1c015c8023f805fbb3',
  // Archived EXE-family MSI identities now survive normalization. Unchanged
  // profiles remain compatible; old archive display fallbacks are excluded below.
  '6bdefc387d1402c71d30a6fbfcf850038f60f37a',
  // Philips' exact NSIS key changes only its failing identity path. Other
  // canonical execution profiles remain compatible with the preceding pin.
  '7238616608f888449fa2e132fffc8d7314c26745',
  // AirUSB's exact Inno identity changes only its failed catalog profile.
  // Unchanged profiles remain compatible; exact-pin cohort audits stay separate.
  '5fdfc187c77c3223dc76287b41232770108ee7be',
  // RackSight gains an exact NSIS identity. Unchanged execution profiles remain
  // compatible; exact-pin cohort reporting continues to audit the current pin.
  '05f550c4ec6d14b2cf3d4c2ce32db418da3dd0ba',
  // Only WireSock CLI's previously failing SDK registration selection changes.
  // Existing successful execution profiles keep their compatibility history.
  '9e51c9ab6cc3a28346f13266e566c9896fa4101b',
  // Product Portal gains unattended uninstall arguments in its canonical
  // config. Unchanged execution profiles remain compatible. The cohort audit
  // reports compatible-lineage evidence separately from exact-current-pin passes.
  '305b9c41a4ccbd271a9873a4fd858d2515586b76',
  // LPub3D gains managed-context uninstall arguments. Its profile changes;
  // unrelated identical execution profiles retain compatibility, not strict count credit.
  'ada1a8a5d1ad0ae9ad953306a6b528c71479a803',
  // GreenTunnel gains its reviewed user scope. Other unchanged execution
  // profiles retain compatibility; this does not grant exact-pin strict credit.
  '6dfeaea03893e63cf7aba747638d7ea1768ac6b7',
  // Zermelo's exact registry key changes only its failed identity profile.
  // Unchanged profiles retain compatibility, never exact-pin strict count credit.
  'bc329cb8bfafd8d2af940bdc9f8ccf044ac15146',
  // Kiwix's exact registry identity changes only its previously failed
  // lifecycle; compatibility never grants exact-current-pin strict count credit.
  'cb3e4501fa7c4470330a1b6031dd5799fee8f9e4',
  // tl;dv gains an exact NSIS key. Unchanged profiles retain compatibility,
  // never exact-current-pin cohort credit.
  'e79da0398e3cf3c6874e53b6304a2aef54b5770f',
  // ZCode's exact NSIS key repairs only its failed identity. Unchanged
  // execution profiles retain compatibility, never exact-pin cohort credit.
  'c861e3a90f8bbf28842b86ab0070230efecaf3a9',
  // ZWCAD 2025 changes only its failed removal profile; unchanged profiles
  // retain compatibility, never exact-current-pin strict cohort credit.
  '5e561aeff961e42e63eba4fee4696c15a0cbff71',
  // ZWCAD 2026 changes only its failed removal profile. Unchanged profiles
  // retain compatibility, never exact-current-pin strict cohort credit.
  'e7410e97df040bd38f11842ccf259abd9bc757f7',
  // Bandizip's /S adapter changes only its failing removal profile.
  // Preserve approved unrelated coverage through per-profile compatibility.
  '4b4637967c6e2b0188f5713d262dd1219a02465e',
  // Wacom's exact registered removal gains /s. Preserve unrelated coverage;
  // the release-aware check below requires affected Wacom profiles to retest.
  '60395492a3d51b2ff6f14b50ed7cd0c7f558be70',
  // Retain the Wacom release and its per-profile compatibility exclusion.
  // The next activation still requires isolated guest qualification and
  // reviewed exclusions for the intervening generator changes.
  '25849ac512c211e616c135149ef1e059db367ebc',
  // The next delta adds registration diagnostics and fixes a portable archive
  // failure path that no passing package could have exercised.
  '665d6f4ec65d457edbd455605a54b4b223392457',
  // Preserve the preceding release for unchanged execution profiles. Hook and
  // MSI override behavior changed at 37cbdcdb and is excluded below.
  '1cc5fb513cf3c23120f2b0741d66f11ee435d409',
  '37cbdcdbbaedf092b39e18777c44c8d613725e14',
  'f48b417972d5b37d6d9f7271e5ddaec17f22ad8b',
  '49277e83f5cf0b1576213835a9b8ff22f8d26588',
  'a37af42a3fd84a46e9d2bf755d9e4a950fd207ed',
  'deb0be6f065a9df2609ff29d50c2d45cbc3923ff',
  '998c50573650ded11d36c93ed76c80d122816e55',
  '2cbdcd839ab99ae5c6cf91d5c57e9455bdb912ca',
  'a92931fe1316f00b3e5a4bacfb09e64310fd2b3f',
  '804a9d58c3b7baad6282c01a524a837d979a6250',
  'c527fd9f8831bf6d6e5e101912b39f4358342e3e',
  '4b775c4f6e508f9c3323b1a7efd4777b126c95d4',
  '921077e6621e18106790698220833c360299c631',
  '43e161a5eb94d6b47a49baf8d7c4b458541fb8d7',
  QA_PSADT_TOOLCHAIN.packagerCommit,
] as const;

export const QA_COMPATIBLE_PASSED_PACKAGER_COMMITS = [
  ...QA_PACKAGER_RELEASE_HISTORY,
].reverse();

/**
 * Increment this whenever profile-building semantics can change without changing a
 * canonical behavior field and there is no corresponding toolchain-pin change. A
 * scoped normalization that adds or rewrites a canonical field (such as repairing an
 * empty detection-rule list) invalidates only affected profiles through their hash and
 * does not require a global schema bump. Update the protected workflow verifier with
 * every schema bump so existing candidates fail closed before dispatch.
 */
export const QA_PACKAGE_PROFILE_SCHEMA_VERSION = 4;

export interface QaPackageProfileInput {
  profileKind: 'catalog-default' | 'deployment-config';
  wingetId: string;
  displayName: string;
  publisher: string;
  version: string;
  architecture: string;
  installerSha256: string;
  sourceInstallerType: string;
  silentArgs: string;
  successCodes?: readonly number[];
  uninstallCommand: string;
  installScope: string;
  nestedInstallerType: string;
  nestedInstallerFiles: readonly string[];
  psadtConfig: PSADTConfig;
  detectionRules: DetectionRule[];
  packageDependencies?: readonly PackagedWingetDependency[];
}

export interface QaPackageIdentity {
  profile: Record<string, unknown>;
  canonicalJson: string;
  /** Backwards-compatible name for the behavior-affecting execution profile. */
  packageProfileSha256: string;
  executionProfileSha256: string;
  presentationProfileSha256: string;
  psadtConfigSha256: string;
  detectionRulesSha256: string;
}

const PRESENTATION_PLACEHOLDER = 'IntuneGet QA';

function normalizeInstallTitleSettings(config: Partial<PSADTConfig>): void {
  const pattern = config.installTitlePattern;
  if (typeof pattern !== 'string' || pattern.length > 256 || !/[^\s\p{Cc}]/u.test(pattern)) {
    delete config.installTitlePattern;
  }
  if (!config.installTitlePattern || config.omitVendorWhenNamePrefixed !== true) {
    delete config.omitVendorWhenNamePrefixed;
  }
}

/**
 * Split PSADT configuration into the fields that can change execution and the
 * fields that only change what a user sees. QA is deduplicated by execution;
 * presentation remains auditable on the packaging job without multiplying VM runs.
 */
export function splitQaPsadtConfig(input: PSADTConfig): {
  execution: PSADTConfig;
  presentation: Record<string, unknown>;
} {
  // The editor-only tenant marker is neither execution nor presentation.
  const { installTitlePattern, omitVendorWhenNamePrefixed, ...config } = withoutTenantCompanyMarker(input);
  const title = { installTitlePattern, omitVendorWhenNamePrefixed };
  normalizeInstallTitleSettings(title);
  const presentation = {
    ...title,
    brandingCompanyName: config.brandingCompanyName,
    brandingWelcomeTitle: config.brandingWelcomeTitle,
    brandingWelcomeMessage: config.brandingWelcomeMessage,
    brandingAccentColor: config.brandingAccentColor,
    brandingLogoPath: config.brandingLogoPath,
    brandingLogoDarkPath: config.brandingLogoDarkPath,
    brandingBannerPath: config.brandingBannerPath,
    windowLocation: config.windowLocation,
    progressDialog: {
      statusMessage: config.progressDialog.statusMessage,
      windowLocation: config.progressDialog.windowLocation,
    },
    processesToClose: config.processesToClose.map(({ description }) => ({ description })),
    customPrompts: config.customPrompts.map((prompt) => ({
      title: prompt.title,
      message: prompt.message,
      icon: prompt.icon,
      buttonLeftText: prompt.buttonLeftText,
      buttonMiddleText: prompt.buttonMiddleText,
      buttonRightText: prompt.buttonRightText,
    })),
    balloonTips: config.balloonTips.map((tip) => ({
      title: tip.title,
      text: tip.text,
      icon: tip.icon,
    })),
  };

  const execution: PSADTConfig = {
    ...config,
    brandingCompanyName: undefined,
    brandingWelcomeTitle: undefined,
    brandingWelcomeMessage: undefined,
    brandingAccentColor: undefined,
    brandingLogoPath: undefined,
    brandingLogoDarkPath: undefined,
    brandingBannerPath: undefined,
    windowLocation: 'Default',
    progressDialog: {
      ...config.progressDialog,
      statusMessage: config.progressDialog.enabled ? PRESENTATION_PLACEHOLDER : undefined,
      windowLocation: undefined,
    },
    processesToClose: config.processesToClose.map(({ name }) => ({
      name,
      description: name,
    })),
    customPrompts: config.customPrompts.map((prompt) => ({
      ...prompt,
      title: PRESENTATION_PLACEHOLDER,
      message: PRESENTATION_PLACEHOLDER,
      icon: 'Information',
      buttonLeftText: prompt.buttonLeftText ? 'Left' : undefined,
      buttonMiddleText: prompt.buttonMiddleText ? 'Middle' : undefined,
      buttonRightText: prompt.buttonRightText ? 'Right' : undefined,
    })),
    balloonTips: config.balloonTips.map((tip) => ({
      ...tip,
      title: PRESENTATION_PLACEHOLDER,
      text: PRESENTATION_PLACEHOLDER,
      icon: 'Info',
    })),
  };

  if (execution.skipInstallIfCurrentVersionPresent !== true) delete execution.skipInstallIfCurrentVersionPresent;
  if (execution.restartRequired !== true) delete execution.restartRequired;
  return { execution, presentation };
}

export interface QaWorkflowPackageInput {
  wingetId: string;
  displayName: string;
  publisher: string;
  version: string;
  architecture?: string;
  installerSha256: string;
  installerType: string;
  nestedInstallerType?: string;
  nestedInstallerPath?: string;
  silentSwitches: string;
  installerSuccessCodes?: number[];
  uninstallCommand: string;
  installScope?: string;
  psadtConfig?: string;
  detectionRules?: string;
  packageDependencies?: readonly PackagedWingetDependency[];
}

export type QaPackageProfileValidation =
  | {
      valid: true;
      canonicalJson: string;
      packageProfileSha256: string;
    }
  | {
      valid: false;
      reason: string;
    };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function sha256(value: unknown): string {
  const normalized = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return /^[A-F0-9]{64}$/.test(normalized) ? normalized : '';
}

function textValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function lowerTextValue(value: unknown): string {
  return textValue(value).toLowerCase();
}

// Keep this case-insensitive grammar aligned with the pinned generator guard.
const MSI_REVIEWED_OVERRIDE_PATTERN = new RegExp(String.raw`^(?:\s*(?:/(?:quiet|passive|norestart|promptrestart|forcerestart|q[nbrfu]?[+!-]?)|[A-Za-z_][A-Za-z0-9_.]*=(?:"[^"]*"|[^\s"]*)))+\s*$`, 'i');

function passingProfileCompatibilityReason(
  priorPackagerCommit: string,
  profile: Record<string, unknown>
): string | null {
  const priorIndex = QA_PACKAGER_RELEASE_HISTORY.indexOf(
    priorPackagerCommit as (typeof QA_PACKAGER_RELEASE_HISTORY)[number]
  );
  const currentIndex = QA_PACKAGER_RELEASE_HISTORY.indexOf(
    QA_PSADT_TOOLCHAIN.packagerCommit
  );
  if (priorIndex < 0 || currentIndex < 0 || priorIndex > currentIndex) {
    return 'compatible-packager-history-unknown';
  }

  const psadtConfig = record(profile.psadtConfig);
  if (!psadtConfig) return 'compatible-profile-invalid';
  const installer = record(profile.installer);
  if (!installer) return 'compatible-profile-invalid';
  const configuredProcesses = Array.isArray(psadtConfig.processesToClose)
    ? psadtConfig.processesToClose
    : [];

  for (const release of QA_PACKAGER_RELEASE_HISTORY.slice(priorIndex + 1, currentIndex + 1)) {
    if (
      release === '86349804c98d0410cd7e49d4a83b2cbb7599d64d' &&
      Array.isArray(installer.packageDependencies) &&
      installer.packageDependencies.some(dependency =>
        lowerTextValue(record(dependency)?.packageIdentifier) === 'rproject.r'
      )
    ) {
      return 'compatible-rproject-dependency-changed';
    }
    if (
      release === '43e161a5eb94d6b47a49baf8d7c4b458541fb8d7' &&
      Array.isArray(installer.packageDependencies) &&
      installer.packageDependencies.some(dependency =>
        lowerTextValue(record(dependency)?.packageIdentifier) === 'microsoft.windowsappruntime.2'
      )
    ) {
      return 'compatible-windows-app-runtime-changed';
    }
    if (release === '921077e6621e18106790698220833c360299c631') {
      if (psadtConfig.restartRequired === true) return 'compatible-required-restart-changed';
      if (textValue(psadtConfig.postInstallPowerShell) || textValue(psadtConfig.postUninstallPowerShell)) {
        return 'compatible-hook-exit-code-changed';
      }
      // Empty catalog rules fall back to the managed marker. A profile cannot
      // rule out a stored reboot code masking a later verification failure.
      const app = record(profile.app);
      const marker = generateRegistryMarkerDetectionRules(
        textValue(app?.wingetId), textValue(app?.version),
        String(installer.installScope).toLowerCase() === 'user' ? 'user' : 'machine',
        textValue(psadtConfig.registryMarkerPath)
      );
      if (
        psadtConfig.customDetection === true || psadtConfig.uninstallRegistryDetection === true ||
        [profile.detectionRules, psadtConfig.detectionRules].some(rules =>
          Array.isArray(rules) && rules.length > 0 && canonicalQaJson(rules) !== canonicalQaJson(marker)
        )
      ) {
        return 'compatible-detection-exit-code-changed';
      }
      if (psadtConfig.reviewedInstallCompletionTimeoutMinutes != null) {
        return 'compatible-reviewed-install-exit-code-changed';
      }
    }
    if (
      release === '4b775c4f6e508f9c3323b1a7efd4777b126c95d4' &&
      String(installer.installScope).toLowerCase() !== 'user'
    ) {
      // Direct bundle extensions map to MSIX/AppX. ZIP dispatch uses only the nested type.
      const sourceType = lowerTextValue(installer.sourceType);
      if (
        ['msix', 'appx', 'msixbundle', 'appxbundle'].includes(sourceType) ||
        (sourceType === 'zip' && ['msix', 'appx'].includes(lowerTextValue(installer.nestedInstallerType)))
      ) {
        return 'compatible-msix-provisioning-changed';
      }
      // Machine installs now skip a satisfied WebView2 runtime and use a different timeout.
      if (
        Array.isArray(installer.packageDependencies) &&
        installer.packageDependencies.some(dependency =>
          lowerTextValue(record(dependency)?.packageIdentifier) === 'microsoft.edgewebview2runtime'
        )
      ) {
        return 'compatible-webview2-dependency-changed';
      }
    }
    // Earlier generators ignored this option even when the profile enabled it.
    if (
      release === '2cbdcd839ab99ae5c6cf91d5c57e9455bdb912ca' &&
      psadtConfig.skipInstallIfCurrentVersionPresent === true
    ) {
      return 'compatible-skip-current-version-changed';
    }
    if (release === '37cbdcdbbaedf092b39e18777c44c8d613725e14') {
      // Older generators ignored these fields even when the profile contained
      // identical hook text. Their passes cannot certify hook execution.
      if (textValue(psadtConfig.postInstallPowerShell) || textValue(psadtConfig.postUninstallPowerShell)) {
        return 'compatible-powershell-hook-changed';
      }
      // The generator can select MSI from the downloaded filename even when
      // the profile declares EXE or ZIP. The profile does not identify that
      // filename, so retain no old non-MSI-form override as compatible.
      const override = textValue(psadtConfig.reviewedInstallArgumentsOverride);
      if (override && !MSI_REVIEWED_OVERRIDE_PATTERN.test(override)) {
        return 'compatible-msi-reviewed-override-changed';
      }
    }
    if (
      release === '25849ac512c211e616c135149ef1e059db367ebc' &&
      lowerTextValue(record(profile.app)?.wingetId) === 'wacom.wacomtabletdriver'
    ) {
      return 'compatible-application-adapter-changed';
    }
    if (
      release === '7238616608f888449fa2e132fffc8d7314c26745' &&
      lowerTextValue(installer.sourceType) === 'zip' &&
      ['exe', 'inno', 'nullsoft', 'burn'].includes(lowerTextValue(installer.nestedInstallerType)) &&
      textValue(installer.uninstallCommand).startsWith('REGISTRY_UNINSTALL:')
    ) {
      return 'compatible-archive-product-identity-changed';
    }
    // 42bf6e2 introduced the reviewed process-close lifecycle. A prior pass
    // with no configured process list remains valid; one that expected this
    // behavior must be exercised again. Later releases inherit the behavior
    // and must not repeatedly invalidate the same profile.
    if (
      release === '42bf6e2af604a5e6bb44f2feff38e941ab2222c1' &&
      configuredProcesses.length > 0
    ) {
      return 'compatible-process-lifecycle-changed';
    }

    // 66448ea corrected PSADT's zero-day deferral sentinel. Only profiles
    // that actually contain that value can exercise the changed branch.
    if (
      release === '66448ea49841c2c9f3ebf56e455ce8797e2b2abb' &&
      psadtConfig.deferDays === 0
    ) {
      return 'compatible-zero-day-deferral-changed';
    }

    // 71ee706 expands WinGet install-location environment variables inside
    // the target VM. A prior pass without such a token cannot exercise this
    // branch and remains compatible.
    if (
      release === '71ee706fe545cdcd8667545eb65e8ba62d82208c' &&
      /%[A-Za-z][A-Za-z0-9()_]*%/.test(textValue(installer.silentArgs))
    ) {
      return 'compatible-install-location-expansion-changed';
    }
  }

  return null;
}

// A publication delay never grants compatibility or authorizes a prior pass.
export function differsOnlyByPackagerCommit(input: QaPackageProfileValidationInput, current: QaPackageIdentity): boolean {
  const config = record(input.testConfig);
  const canonical = config?.packageProfileCanonicalJson;
  if (typeof canonical !== 'string') return false;
  let prior: Record<string, unknown> | null;
  try { prior = record(JSON.parse(canonical)); } catch { return false; }
  const pin = record(prior?.toolchain)?.packagerCommit;
  if (!prior || typeof pin !== 'string' || !/^[a-f0-9]{40}$/i.test(pin) ||
      pin === QA_PSADT_TOOLCHAIN.packagerCommit || !validateQaPackageProfile(input, [pin]).valid) return false;
  return canonicalQaJson(profileWithoutPackagerCommit(prior)) ===
    canonicalQaJson(profileWithoutPackagerCommit(current.profile));
}

function profileWithoutPackagerCommit(profile: Record<string, unknown>): Record<string, unknown> {
  const toolchain = record(profile.toolchain);
  return {
    ...profile,
    toolchain: toolchain
      ? Object.fromEntries(
          Object.entries(toolchain).filter(([field]) => field !== 'packagerCommit')
        )
      : toolchain,
  };
}

function normalizeForJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeForJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, normalizeForJson(entry)])
    );
  }
  return value;
}

export function canonicalQaJson(value: unknown): string {
  return JSON.stringify(normalizeForJson(value));
}

export function qaSha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').toUpperCase();
}

/**
 * Validates that a queued package candidate was produced by the complete current QA toolchain.
 * The hash is calculated over the stored canonical string itself; parsing and re-serializing it
 * would make the result dependent on object key order.
 */
type QaPackageProfileValidationInput = {
  testConfig: unknown;
  candidatePackageProfileSha256: unknown;
  candidateWingetId: unknown;
  candidateVersion: unknown;
  candidateArchitecture: unknown;
  candidateInstallerSha256: unknown;
};

function validateQaPackageProfile(
  input: QaPackageProfileValidationInput,
  acceptedPackagerCommits: readonly string[]
): QaPackageProfileValidation {
  const config = record(input.testConfig);
  if (!config) return { valid: false, reason: 'test-config-invalid' };
  if (config.profileKind !== 'catalog-default' && config.profileKind !== 'deployment-config') {
    return { valid: false, reason: 'wrong-profile-kind' };
  }

  const canonicalJson =
    typeof config.packageProfileCanonicalJson === 'string'
      ? config.packageProfileCanonicalJson
      : '';
  if (!canonicalJson) return { valid: false, reason: 'canonical-json-missing' };

  let profile: Record<string, unknown> | null = null;
  try {
    profile = record(JSON.parse(canonicalJson));
  } catch {
    return { valid: false, reason: 'canonical-json-invalid' };
  }
  if (!profile) return { valid: false, reason: 'canonical-json-invalid' };
  if (profile.schemaVersion !== QA_PACKAGE_PROFILE_SCHEMA_VERSION) {
    return { valid: false, reason: 'canonical-schema-version-mismatch' };
  }
  if (profile.testLevel !== 'psadt-package') {
    return { valid: false, reason: 'canonical-test-level-mismatch' };
  }
  if (profile.profileKind !== config.profileKind) {
    return { valid: false, reason: 'canonical-profile-kind-mismatch' };
  }

  const calculatedSha256 = qaSha256(canonicalJson);
  const configSha256 = sha256(config.packageProfileSha256);
  if (!configSha256) return { valid: false, reason: 'config-profile-sha-invalid' };
  if (configSha256 !== calculatedSha256) {
    return { valid: false, reason: 'config-profile-sha-mismatch' };
  }
  const candidateSha256 = sha256(input.candidatePackageProfileSha256);
  if (!candidateSha256) return { valid: false, reason: 'candidate-profile-sha-invalid' };
  if (candidateSha256 !== calculatedSha256) {
    return { valid: false, reason: 'candidate-profile-sha-mismatch' };
  }

  const toolchain = record(profile.toolchain);
  if (!toolchain) return { valid: false, reason: 'toolchain-missing' };
  for (const [field, expected] of Object.entries(QA_PSADT_TOOLCHAIN)) {
    if (field === 'packagerCommit') {
      if (!acceptedPackagerCommits.includes(textValue(toolchain[field]))) {
        return { valid: false, reason: `toolchain-mismatch:${field}` };
      }
      continue;
    }
    if (toolchain[field] !== expected) {
      return { valid: false, reason: `toolchain-mismatch:${field}` };
    }
  }

  const embeddedPsadtConfigSha256 = sha256(profile.psadtConfigSha256);
  if (!embeddedPsadtConfigSha256) {
    return { valid: false, reason: 'canonical-psadt-config-sha-invalid' };
  }
  if (embeddedPsadtConfigSha256 !== qaSha256(canonicalQaJson(profile.psadtConfig))) {
    return { valid: false, reason: 'canonical-psadt-config-sha-mismatch' };
  }
  const embeddedDetectionRulesSha256 = sha256(profile.detectionRulesSha256);
  if (!embeddedDetectionRulesSha256) {
    return { valid: false, reason: 'canonical-detection-rules-sha-invalid' };
  }
  if (embeddedDetectionRulesSha256 !== qaSha256(canonicalQaJson(profile.detectionRules))) {
    return { valid: false, reason: 'canonical-detection-rules-sha-mismatch' };
  }

  const app = record(profile.app);
  if (!app) return { valid: false, reason: 'canonical-app-missing' };
  const canonicalWingetId = lowerTextValue(app.wingetId);
  const candidateWingetId = lowerTextValue(input.candidateWingetId);
  if (!canonicalWingetId) return { valid: false, reason: 'canonical-winget-id-invalid' };
  if (!candidateWingetId) return { valid: false, reason: 'candidate-winget-id-invalid' };
  if (canonicalWingetId !== candidateWingetId) {
    return { valid: false, reason: 'candidate-winget-id-mismatch' };
  }
  const canonicalVersion = textValue(app.version);
  const candidateVersion = textValue(input.candidateVersion);
  if (!canonicalVersion) return { valid: false, reason: 'canonical-version-invalid' };
  if (!candidateVersion) return { valid: false, reason: 'candidate-version-invalid' };
  if (canonicalVersion !== candidateVersion) {
    return { valid: false, reason: 'candidate-version-mismatch' };
  }
  const canonicalArchitecture = lowerTextValue(app.architecture);
  const candidateArchitecture = lowerTextValue(input.candidateArchitecture);
  if (!canonicalArchitecture) {
    return { valid: false, reason: 'canonical-architecture-invalid' };
  }
  if (!candidateArchitecture) {
    return { valid: false, reason: 'candidate-architecture-invalid' };
  }
  if (canonicalArchitecture !== candidateArchitecture) {
    return { valid: false, reason: 'candidate-architecture-mismatch' };
  }
  const installer = record(profile.installer);
  if (!installer) return { valid: false, reason: 'canonical-installer-missing' };
  const canonicalInstallerSha256 = sha256(installer.sha256);
  const candidateInstallerSha256 = sha256(input.candidateInstallerSha256);
  if (!canonicalInstallerSha256) {
    return { valid: false, reason: 'canonical-installer-sha-invalid' };
  }
  if (!candidateInstallerSha256) {
    return { valid: false, reason: 'candidate-installer-sha-invalid' };
  }
  if (canonicalInstallerSha256 !== candidateInstallerSha256) {
    return { valid: false, reason: 'candidate-installer-sha-mismatch' };
  }
  if (installer.packageDependencies !== undefined) {
    if (!Array.isArray(installer.packageDependencies) || installer.packageDependencies.length === 0) {
      return { valid: false, reason: 'canonical-dependencies-invalid' };
    }
    const dependencySha256 = sha256(installer.dependenciesSha256);
    if (!dependencySha256) {
      return { valid: false, reason: 'canonical-dependencies-sha-invalid' };
    }
    if (
      dependencySha256 !== qaSha256(canonicalQaJson(installer.packageDependencies))
    ) {
      return { valid: false, reason: 'canonical-dependencies-sha-mismatch' };
    }
    for (const dependencyValue of installer.packageDependencies) {
      const dependency = record(dependencyValue);
      if (
        !dependency ||
        !textValue(dependency.packageIdentifier) ||
        !textValue(dependency.version) ||
        !sha256(dependency.sha256) ||
        !textValue(dependency.fileName)
      ) {
        return { valid: false, reason: 'canonical-dependency-entry-invalid' };
      }
    }
  }

  return {
    valid: true,
    canonicalJson,
    packageProfileSha256: calculatedSha256,
  };
}

export function validateCurrentQaPackageProfile(
  input: QaPackageProfileValidationInput
): QaPackageProfileValidation {
  return validateQaPackageProfile(input, [QA_PSADT_TOOLCHAIN.packagerCommit]);
}

/** Historical evidence is a comparison witness, never a source of executable commands. */
export function validateRecordedQaPackageProfile(
  input: QaPackageProfileValidationInput
): QaPackageProfileValidation {
  return validateQaPackageProfile(input, QA_PACKAGER_RELEASE_HISTORY);
}

export function validateCompatiblePassedCatalogQaProfile(
  input: QaPackageProfileValidationInput
): QaPackageProfileValidation {
  const validation = validateQaPackageProfile(
    input,
    QA_COMPATIBLE_PASSED_PACKAGER_COMMITS
  );
  if (!validation.valid || !validation.canonicalJson) return validation;

  // A passed result remains reusable through a later release only when none
  // of the intervening changes can alter the behavior that profile exercises.
  // This is release-aware: a process-close profile tested after the lifecycle
  // release is not invalidated again by every later unrelated packager fix.
  const profile = record(JSON.parse(validation.canonicalJson));
  const toolchain = record(profile?.toolchain);
  const priorPackagerCommit = textValue(toolchain?.packagerCommit);
  if (priorPackagerCommit === QA_PSADT_TOOLCHAIN.packagerCommit) {
    return validation;
  }

  const compatibilityReason = profile
    ? passingProfileCompatibilityReason(priorPackagerCommit, profile)
    : 'compatible-profile-invalid';
  if (compatibilityReason) return { valid: false, reason: compatibilityReason };

  const psadtConfig = record(profile?.psadtConfig);
  const app = record(profile?.app);
  const wingetId = textValue(app?.wingetId);
  if (!wingetId || !psadtConfig) {
    return { valid: false, reason: 'compatible-profile-invalid' };
  }
  const typedPsadtConfig = psadtConfig as unknown as PSADTConfig;
  const adapted = applyApplicationPackagingAdapter(wingetId, typedPsadtConfig);
  if (canonicalQaJson(adapted) !== canonicalQaJson(typedPsadtConfig)) {
    return { valid: false, reason: 'compatible-application-adapter-changed' };
  }
  const uninstallCommand = textValue(record(profile?.installer)?.uninstallCommand);
  if (resolveApplicationUninstallCommand(wingetId, uninstallCommand) !== uninstallCommand) {
    return { valid: false, reason: 'compatible-uninstall-identity-changed' };
  }

  return validation;
}

/**
 * A curated release binds the execution profile hash it was tested with. That
 * hash includes the packager commit, so a later unrelated packager release
 * must not strand it. The prior profile is the current one with only the
 * packager commit swapped back; it must hash to the tested value and no
 * intervening release may change behavior that profile exercises.
 */
export function compatiblePriorExecutionProfileReason(
  currentCanonicalJson: string,
  priorPackagerCommit: string,
  priorExecutionProfileSha256: string
): string | null {
  let current: Record<string, unknown> | null = null;
  try { current = record(JSON.parse(currentCanonicalJson)); } catch { current = null; }
  const toolchain = record(current?.toolchain);
  if (!current || !toolchain || textValue(toolchain.packagerCommit) !== QA_PSADT_TOOLCHAIN.packagerCommit) {
    return 'compatible-profile-invalid';
  }
  const prior = { ...current, toolchain: { ...toolchain, packagerCommit: priorPackagerCommit } };
  if (qaSha256(canonicalQaJson(prior)).toLowerCase() !== priorExecutionProfileSha256.toLowerCase()) {
    return 'compatible-execution-profile-changed';
  }
  if (priorPackagerCommit === QA_PSADT_TOOLCHAIN.packagerCommit) return null;
  return passingProfileCompatibilityReason(priorPackagerCommit, prior);
}

export function validateCompatiblePassedDeploymentQaProfile(input: {
  prior: QaPackageProfileValidationInput;
  currentCanonicalJson: string;
  currentPackageProfileSha256: string;
}): QaPackageProfileValidation {
  const priorValidation = validateQaPackageProfile(
    input.prior,
    QA_COMPATIBLE_PASSED_PACKAGER_COMMITS
  );
  if (!priorValidation.valid || !priorValidation.canonicalJson) return priorValidation;

  let priorProfile: Record<string, unknown> | null = null;
  let currentProfile: Record<string, unknown> | null = null;
  try {
    priorProfile = record(JSON.parse(priorValidation.canonicalJson));
    currentProfile = record(JSON.parse(input.currentCanonicalJson));
  } catch {
    return { valid: false, reason: 'compatible-profile-invalid' };
  }
  if (!priorProfile || !currentProfile) {
    return { valid: false, reason: 'compatible-profile-invalid' };
  }
  if (priorProfile.profileKind !== 'deployment-config' || currentProfile.profileKind !== 'deployment-config') {
    return { valid: false, reason: 'compatible-profile-kind-mismatch' };
  }
  if (qaSha256(input.currentCanonicalJson) !== sha256(input.currentPackageProfileSha256)) {
    return { valid: false, reason: 'compatible-current-profile-sha-mismatch' };
  }
  const currentToolchain = record(currentProfile.toolchain);
  if (textValue(currentToolchain?.packagerCommit) !== QA_PSADT_TOOLCHAIN.packagerCommit) {
    return { valid: false, reason: 'compatible-current-packager-mismatch' };
  }

  const priorComparable = canonicalQaJson(profileWithoutPackagerCommit(priorProfile));
  const currentComparable = canonicalQaJson(profileWithoutPackagerCommit(currentProfile));
  if (priorComparable !== currentComparable) {
    return { valid: false, reason: 'compatible-execution-profile-changed' };
  }

  const priorToolchain = record(priorProfile.toolchain);
  const compatibilityReason = passingProfileCompatibilityReason(
    textValue(priorToolchain?.packagerCommit),
    priorProfile
  );
  if (compatibilityReason) return { valid: false, reason: compatibilityReason };

  return priorValidation;
}

export function normalizeQaPsadtConfig(
  value: Partial<PSADTConfig> | null | undefined,
  detectionRules: DetectionRule[]
): PSADTConfig {
  // The editor-only tenant marker is not part of the package identity.
  const { postInstallPowerShell, postUninstallPowerShell, brandingCompanyNameFromTenant: _tenantMarker, ...config } = value || {};
  if (config.uninstallRegistryDetection !== true) delete config.uninstallRegistryDetection;
  if (config.skipInstallIfCurrentVersionPresent !== true) delete config.skipInstallIfCurrentVersionPresent;
  if (config.restartRequired !== true) delete config.restartRequired;
  normalizeInstallTitleSettings(config);
  return {
    ...DEFAULT_PSADT_CONFIG,
    ...config,
    ...(postInstallPowerShell?.trim() ? { postInstallPowerShell } : {}),
    ...(postUninstallPowerShell?.trim() ? { postUninstallPowerShell } : {}),
    processesToClose: value?.processesToClose || [],
    progressDialog: {
      ...DEFAULT_PSADT_CONFIG.progressDialog,
      ...(value?.progressDialog || {}),
    },
    customPrompts: value?.customPrompts || [],
    restartPrompt: {
      ...DEFAULT_PSADT_CONFIG.restartPrompt,
      ...(value?.restartPrompt || {}),
    },
    balloonTips: value?.balloonTips || [],
    detectionRules,
    postInstallCommands: value?.postInstallCommands || [],
    postUninstallCommands: value?.postUninstallCommands || [],
    reviewedInstallArguments: value?.reviewedInstallArguments || [],
    reviewedInstallArgumentsOverride: value?.reviewedInstallArgumentsOverride,
    reviewedArgumentlessInstall: value?.reviewedArgumentlessInstall,
    reviewedUninstallArguments: value?.reviewedUninstallArguments || [],
    reviewedUninstallWindowAutomation: value?.reviewedUninstallWindowAutomation
      ? {
          processName: value.reviewedUninstallWindowAutomation.processName,
          steps: value.reviewedUninstallWindowAutomation.steps.map((step) => ({
            ...step,
          })),
        }
      : undefined,
    reviewedUninstallServiceNames: value?.reviewedUninstallServiceNames,
  };
}

export function buildQaPackageIdentity(input: QaPackageProfileInput): QaPackageIdentity {
  const { execution: executionPsadtConfig, presentation } = splitQaPsadtConfig(
    input.psadtConfig
  );
  const psadtConfigSha256 = qaSha256(canonicalQaJson(executionPsadtConfig));
  const presentationProfileSha256 = qaSha256(canonicalQaJson({
    app: { displayName: input.displayName, publisher: input.publisher },
    psadt: presentation,
  }));
  const detectionRulesSha256 = qaSha256(canonicalQaJson(input.detectionRules));
  const packageDependencies = (input.packageDependencies || []).map((dependency) => ({
    packageIdentifier: dependency.packageIdentifier,
    ...(dependency.minimumVersion
      ? { minimumVersion: dependency.minimumVersion }
      : {}),
    version: dependency.version,
    architecture: dependency.architecture,
    sha256: dependency.installerSha256.toUpperCase(),
    installerType: dependency.installerType,
    ...(dependency.nestedInstallerType
      ? { nestedInstallerType: dependency.nestedInstallerType }
      : {}),
    ...(dependency.nestedInstallerPath
      ? { nestedInstallerPath: dependency.nestedInstallerPath }
      : {}),
    silentArgs: dependency.silentArgs,
    successCodes: dependency.successCodes,
    rebootCodes: dependency.rebootCodes,
    fileName: dependency.fileName,
    order: dependency.order,
  }));
  const dependenciesSha256 = packageDependencies.length > 0
    ? qaSha256(canonicalQaJson(packageDependencies))
    : '';
  // Signed curated releases already bind these real execution inputs through
  // their reviewed definition and committed workflow evidence. Preserve their
  // canonical bytes only for that exact identity; altered metadata hashes anew.
  const curatedIdentity = input.profileKind === 'deployment-config'
    && curatedDefinitions.some(app => app.packageId === input.wingetId
      && app.name === input.displayName && app.publisher === input.publisher);
  const profile = {
    schemaVersion: QA_PACKAGE_PROFILE_SCHEMA_VERSION,
    testLevel: 'psadt-package',
    profileKind: input.profileKind,
    toolchain: QA_PSADT_TOOLCHAIN,
    app: {
      wingetId: input.wingetId,
      // The shared packager uses both fields to select the installed registry
      // identity. They affect execution even when the profile is customer configured.
      displayName: curatedIdentity ? input.wingetId : input.displayName,
      publisher: curatedIdentity ? PRESENTATION_PLACEHOLDER : input.publisher,
      version: input.version,
      architecture: input.architecture.toLowerCase(),
    },
    installer: {
      sha256: input.installerSha256.toUpperCase(),
      sourceType: input.sourceInstallerType.toLowerCase(),
      silentArgs: input.silentArgs,
      ...(normalizeSuccessCodes(input.successCodes).length > 0
        ? { successCodes: normalizeSuccessCodes(input.successCodes) }
        : {}),
      uninstallCommand: input.uninstallCommand,
      installScope: input.installScope || 'machine',
      nestedInstallerType: input.nestedInstallerType.toLowerCase(),
      nestedInstallerFiles: input.nestedInstallerFiles,
      ...(packageDependencies.length > 0
        ? { packageDependencies, dependenciesSha256 }
        : {}),
    },
    psadtConfig: executionPsadtConfig,
    detectionRules: input.detectionRules,
    psadtConfigSha256,
    detectionRulesSha256,
  };
  const canonicalJson = canonicalQaJson(profile);
  const executionProfileSha256 = qaSha256(canonicalJson);
  return {
    profile,
    canonicalJson,
    packageProfileSha256: executionProfileSha256,
    executionProfileSha256,
    presentationProfileSha256,
    psadtConfigSha256,
    detectionRulesSha256,
  };
}

function parseJsonObject<T>(value: string | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function normalizeSuccessCodes(value: readonly number[] | undefined): number[] {
  return Array.from(new Set((value || [])
    .map((code) => Number(code))
    .filter((code) => Number.isInteger(code) && code >= -2147483648 && code <= 4294967295)
    .map((code) => code > 2147483647 ? code - 4294967296 : code)))
    .sort((left, right) => left - right);
}

export function normalizeQaWorkflowPackageInput(input: QaWorkflowPackageInput): {
  detectionRules: DetectionRule[];
  psadtConfig: PSADTConfig;
  detectionRulesJson: string;
  psadtConfigJson: string;
  uninstallCommand: string;
  identity: QaPackageIdentity;
} {
  assertPackagingContract({
    wingetId: input.wingetId,
    installerType: input.installerType,
    silentArgs: input.silentSwitches,
    installerSha256: input.installerSha256,
    installScope: input.installScope,
    nestedInstallerType: input.nestedInstallerType,
    nestedInstallerFiles: input.nestedInstallerPath ? [input.nestedInstallerPath] : [],
  });
  const parsedDetectionRulesValue = parseJsonObject<unknown>(input.detectionRules, []);
  const parsedDetectionRules = Array.isArray(parsedDetectionRulesValue)
    ? (parsedDetectionRulesValue as DetectionRule[])
    : [];
  const parsedConfig = parseJsonObject<unknown>(input.psadtConfig, {});
  const rawConfig = (record(parsedConfig) || {}) as Partial<PSADTConfig>;
  const preserveCustomDetection = rawConfig.customDetection === true;
  if (preserveCustomDetection) {
    const validation = validateCustomDetectionRules(parsedDetectionRulesValue);
    if (!validation.valid) throw new Error(validation.errors.join(' '));
  }
  const preliminaryConfig = normalizeQaPsadtConfig(rawConfig, parsedDetectionRules);
  const installScope = resolveApplicationInstallScope(
    input.wingetId,
    input.installScope || 'machine'
  );
  let detectionRules = preserveCustomDetection ? parsedDetectionRules : normalizeCatalogDetectionRules({
    detectionRules: parsedDetectionRules,
    fallbackDetectionRules: rawConfig.detectionRules,
    wingetId: input.wingetId,
    version: input.version,
    installScope,
    markerPath: preliminaryConfig.registryMarkerPath,
    installerType: input.nestedInstallerType || input.installerType,
  });
  const inferredMarkerPath = preserveCustomDetection || preliminaryConfig.registryMarkerPath
    ? null
    : inferSavedCustomMarkerPath({
        detectionRules,
        wingetId: input.wingetId,
        version: input.version,
        installScope,
      });
  const effectiveRawConfig = inferredMarkerPath
    ? { ...rawConfig, registryMarkerPath: inferredMarkerPath }
    : rawConfig;
  if (inferredMarkerPath) {
    detectionRules = normalizeCatalogDetectionRules({
      detectionRules,
      wingetId: input.wingetId,
      version: input.version,
      installScope,
      markerPath: inferredMarkerPath,
      installerType: input.nestedInstallerType || input.installerType,
    });
  }
  const psadtConfig = applyApplicationPackagingAdapter(
    input.wingetId,
    normalizeQaPsadtConfig(effectiveRawConfig, detectionRules)
  );
  const uninstallCommand = resolveApplicationUninstallCommand(
    input.wingetId,
    input.uninstallCommand
  );
  const identity = buildQaPackageIdentity({
    profileKind: 'deployment-config',
    wingetId: input.wingetId,
    displayName: input.displayName,
    publisher: input.publisher,
    version: input.version,
    architecture: input.architecture || 'x64',
    installerSha256: input.installerSha256,
    sourceInstallerType: input.installerType,
    silentArgs: input.silentSwitches,
    successCodes: resolveApplicationInstallerSuccessCodes(
      input.wingetId,
      input.installerSuccessCodes
    ),
    uninstallCommand,
    installScope,
    nestedInstallerType: input.nestedInstallerType || '',
    nestedInstallerFiles: input.nestedInstallerPath ? [input.nestedInstallerPath] : [],
    psadtConfig,
    detectionRules,
    packageDependencies: input.packageDependencies,
  });

  return {
    detectionRules,
    psadtConfig,
    detectionRulesJson: JSON.stringify(detectionRules),
    psadtConfigJson: JSON.stringify(psadtConfig),
    uninstallCommand,
    identity,
  };
}

export function buildQaPackageIdentityFromWorkflowInput(
  input: QaWorkflowPackageInput
): QaPackageIdentity {
  return normalizeQaWorkflowPackageInput(input).identity;
}
