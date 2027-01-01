import { resolveInstallerFileName } from '@/lib/installer-filename';
import { isCuratedPackageId } from '@/lib/curated-catalog/core.mjs';
import { getApprovedCuratedRelease } from '@/lib/curated-catalog/server';
import {
  fetchAvailableVersions,
  getLiveInstallers,
} from '@/lib/manifest-api';
import { assertPackagingContract } from '@/lib/packaging-contract';
import { compareVersions } from '@/lib/version-compare';
import type {
  NormalizedInstaller,
  WingetArchitecture,
  WingetInstallerType,
} from '@/types/winget';

const MAX_DEPENDENCY_DEPTH = 3;
const MAX_PACKAGE_DEPENDENCIES = 8;
const SHA256_PATTERN = /^[A-F0-9]{64}$/;

// Keep dependency redistribution explicit and fail closed. Each reviewed
// family also constrains the installer formats we are prepared to invoke
// offline inside the PSADT package.
const VC_REDISTRIBUTABLE_PACKAGE_PATTERN =
  /^Microsoft\.VCRedist\.[A-Za-z0-9+.-]+\.(?:x86|x64|arm64)$/i;
const DOTNET_DESKTOP_RUNTIME_PACKAGE_PATTERN =
  /^Microsoft\.DotNet\.DesktopRuntime\.\d+$/i;
const DOTNET_ASPNETCORE_RUNTIME_PACKAGE_PATTERN =
  /^Microsoft\.DotNet\.AspNetCore\.\d+$/i;
const EDGE_WEBVIEW2_RUNTIME_PACKAGE_PATTERN =
  /^Microsoft\.EdgeWebView2Runtime$/i;
const R_PROJECT = /^RProject\.R$/;
const R_INSTALL_ARGS = '/ALLUSERS /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /MERGETASKS="recordversion,!desktopicon"';
const WINDOWS_APP_RUNTIME_2 = /^Microsoft\.WindowsAppRuntime\.2$/i;
const VCLIBS_PACKAGE_PATTERN = /^Microsoft\.VCLibs\.(?:Desktop\.)?14$/i;
const REVIEWED_VCLIBS_14 = {
  version: '14.0.33519.0',
  url: 'https://github.com/microsoft/winget-cli/releases/download/v1.12.350/DesktopAppInstaller_Dependencies.zip',
  sha256: '906CAD3B2BE067D816B20EA4EB1DF541F8A23AC4A4AA9FED70CE675CD918E6A6',
} as const;

interface PackageDependencyReference {
  packageIdentifier: string;
  minimumVersion?: string;
}

// Some vendors omit redistributable prerequisites from their WinGet
// manifests even though the installed executable imports them. Keep these
// corrections explicit and reviewed so QA and customer packages use the same
// offline dependency bundle. Qfinder Pro fails to start on a clean Windows VM
// without MSVCP140_1.dll; its current vendor manifest declares no dependency.
const REVIEWED_ROOT_DEPENDENCY_OVERRIDES: Readonly<
  Record<string, readonly PackageDependencyReference[]>
> = {
  'qnap.qfinderpro': [
    { packageIdentifier: 'Microsoft.VCRedist.2015+.x86' },
  ],
};

interface ReviewedDependencyPolicy {
  packagePattern: RegExp;
  installerTypes: ReadonlySet<WingetInstallerType>;
}

const REVIEWED_DEPENDENCY_POLICIES: readonly ReviewedDependencyPolicy[] = [
  {
    packagePattern: VC_REDISTRIBUTABLE_PACKAGE_PATTERN,
    installerTypes: new Set<WingetInstallerType>(['exe', 'burn']),
  },
  {
    packagePattern: DOTNET_DESKTOP_RUNTIME_PACKAGE_PATTERN,
    installerTypes: new Set<WingetInstallerType>(['exe', 'burn']),
  },
  {
    packagePattern: DOTNET_ASPNETCORE_RUNTIME_PACKAGE_PATTERN,
    installerTypes: new Set<WingetInstallerType>(['exe', 'burn']),
  },
  {
    packagePattern: R_PROJECT,
    installerTypes: new Set<WingetInstallerType>(['inno']),
  },
  {
    packagePattern: WINDOWS_APP_RUNTIME_2,
    installerTypes: new Set<WingetInstallerType>(['portable']),
  },
  {
    packagePattern: EDGE_WEBVIEW2_RUNTIME_PACKAGE_PATTERN,
    installerTypes: new Set<WingetInstallerType>(['exe']),
  },
  {
    packagePattern: /^Microsoft\.PowerShell$/i,
    installerTypes: new Set<WingetInstallerType>(['msi', 'wix']),
  },
  {
    packagePattern: VCLIBS_PACKAGE_PATTERN,
    installerTypes: new Set<WingetInstallerType>(['zip']),
  },
];

export class WingetDependencyCompatibilityError extends Error {
  readonly blockCode:
    | 'user_scope_machine_dependencies'
    | 'user_scope_elevation_required'
    | 'trusted_installer_tuple_unavailable'
    | 'unsupported_dependency_shape'
    | 'unreviewed_dependency';

  constructor(
    message: string,
    blockCode:
      | 'user_scope_machine_dependencies'
      | 'user_scope_elevation_required'
      | 'trusted_installer_tuple_unavailable'
      | 'unsupported_dependency_shape'
      | 'unreviewed_dependency' = 'user_scope_machine_dependencies',
    readonly hasMachineInstaller = false
  ) {
    super(message);
    this.name = 'WingetDependencyCompatibilityError';
    this.blockCode = blockCode;
  }
}

export function isWingetDependencyCompatibilityError(
  value: unknown
): value is WingetDependencyCompatibilityError {
  return value instanceof WingetDependencyCompatibilityError;
}

function reviewedDependencyPolicy(
  packageIdentifier: string
): ReviewedDependencyPolicy | null {
  return REVIEWED_DEPENDENCY_POLICIES.find((policy) =>
    policy.packagePattern.test(packageIdentifier)
  ) || null;
}

export function isReviewedWingetDependency(packageIdentifier: string): boolean {
  return reviewedDependencyPolicy(packageIdentifier) !== null;
}

export interface PackagedWingetDependency {
  packageIdentifier: string;
  minimumVersion?: string;
  version: string;
  architecture: WingetArchitecture;
  installerUrl: string;
  installerSha256: string;
  installerType: WingetInstallerType;
  nestedInstallerType?: WingetInstallerType;
  nestedInstallerPath?: string;
  packageFamilyName?: string;
  silentArgs: string;
  successCodes: number[];
  rebootCodes: number[];
  fileName: string;
  order: number;
  depth: number;
}

export interface WingetDependencyResolverIo {
  getInstallers(packageIdentifier: string, version: string): Promise<NormalizedInstaller[]>;
  getVersions(packageIdentifier: string): Promise<string[]>;
}

const defaultIo: WingetDependencyResolverIo = {
  getInstallers: getLiveInstallers,
  // Version history is already synchronized into the catalog. Using it first
  // avoids spending GitHub API quota on one directory listing per dependency;
  // exact installer metadata still comes from the raw signed manifest below.
  getVersions: fetchAvailableVersions,
};

function normalizeSha256(value: string): string {
  const normalized = value.trim().toUpperCase();
  return SHA256_PATTERN.test(normalized) ? normalized : '';
}

function normalizedArchitecture(value: string): 'x64' | 'x86' | 'arm64' {
  const normalized = value.trim().toLowerCase();
  return normalized === 'x86' || normalized === 'arm64' ? normalized : 'x64';
}

function chooseInstaller(
  installers: NormalizedInstaller[],
  targetArchitecture: 'x64' | 'x86' | 'arm64',
  allowedTypes?: ReadonlySet<WingetInstallerType>
): NormalizedInstaller | null {
  const reviewedInstallers = allowedTypes
    ? installers.filter((installer) => allowedTypes.has(installer.type))
    : installers;
  const exact = reviewedInstallers.find(
    (installer) => installer.architecture === targetArchitecture
  );
  if (exact) return exact;
  const neutral = reviewedInstallers.find((installer) => installer.architecture === 'neutral');
  if (neutral) return neutral;
  // WinGet's dependency resolver permits an x86 prerequisite for an x64 app.
  // Never make the inverse substitution and never use x86 for ARM64.
  if (targetArchitecture === 'x64') {
    return reviewedInstallers.find((installer) => installer.architecture === 'x86') || null;
  }
  return null;
}

function ensureSupportedDependencyShape(
  packageIdentifier: string,
  installer: NormalizedInstaller
): void {
  const unsupported = [
    ...(installer.windowsFeatures || []).map((value) => `Windows feature ${value}`),
    ...(installer.windowsLibraries || []).map((value) => `Windows library ${value}`),
    ...(installer.externalDependencies || []).map((value) => `external dependency ${value}`),
  ];
  if (unsupported.length > 0) {
    throw new WingetDependencyCompatibilityError(
      `${packageIdentifier} declares unsupported dependencies: ${unsupported.join(', ')}`,
      'unsupported_dependency_shape'
    );
  }
}

function safeDependencyFileName(
  packageIdentifier: string,
  installerUrl: string,
  installerType: WingetInstallerType
): string {
  const packagePrefix = packageIdentifier
    .replace(/[^A-Za-z0-9._+-]/g, '_')
    .slice(0, 80);
  const installerName = resolveInstallerFileName(installerUrl, installerType)
    .replace(/[\\/:*?"<>|]/g, '_')
    .slice(-140);
  return `${packagePrefix}-${installerName}`;
}

function dependencySuccessCodes(packageIdentifier: string, installer: NormalizedInstaller): number[] {
  const codes = new Set<number>([0, ...(installer.installerSuccessCodes || [])]);
  if (VC_REDISTRIBUTABLE_PACKAGE_PATTERN.test(packageIdentifier)) {
    // VC++ redistributables return ERROR_PRODUCT_VERSION (1638), sometimes
    // surfaced as signed HRESULT 0x80070666, when the same or a newer runtime
    // is already installed. Both are successful idempotent outcomes.
    codes.add(1638);
    codes.add(-2147023258);
  }
  if (EDGE_WEBVIEW2_RUNTIME_PACKAGE_PATTERN.test(packageIdentifier)) {
    // Edge WebView2 Runtime returns already-installed HRESULTs (-2147219416,
    // -2147219187) when the same or a newer runtime is already installed.
    codes.add(-2147219416);
    codes.add(-2147219187);
  }
  return Array.from(codes).sort((left, right) => left - right);
}

function highestMinimum(left?: string, right?: string): string | undefined {
  if (!left) return right;
  if (!right) return left;
  return compareVersions(left, right) >= 0 ? left : right;
}

function validateRuntimeMinimum(id: string, minimum?: string) {
  if ((WINDOWS_APP_RUNTIME_2.test(id) || R_PROJECT.test(id)) && minimum &&
      (!/^[0-9]+(?:\.[0-9]+){1,3}$/.test(minimum) ||
       minimum.split('.').some(part => Number(part) > 2147483647))) {
    throw new Error(R_PROJECT.test(id) ? 'Invalid RProject.R minimumVersion' : 'Invalid Windows App Runtime minimumVersion');
  }
}

function rootPackageDependencies(
  wingetId: string,
  declared: readonly PackageDependencyReference[] | undefined
): PackageDependencyReference[] {
  const merged = new Map<string, PackageDependencyReference>();
  for (const dependency of [
    ...(declared || []),
    ...(REVIEWED_ROOT_DEPENDENCY_OVERRIDES[wingetId.toLowerCase()] || []),
  ]) {
    validateRuntimeMinimum(dependency.packageIdentifier, dependency.minimumVersion);
    const key = dependency.packageIdentifier.toLowerCase();
    const existing = merged.get(key);
    merged.set(key, {
      packageIdentifier: existing?.packageIdentifier || dependency.packageIdentifier,
      ...(highestMinimum(existing?.minimumVersion, dependency.minimumVersion)
        ? {
            minimumVersion: highestMinimum(
              existing?.minimumVersion,
              dependency.minimumVersion
            ),
          }
        : {}),
    });
  }
  return Array.from(merged.values());
}

export async function resolveWingetPackageDependencies(
  input: {
    wingetId: string;
    version: string;
    architecture?: string;
    installerSha256: string;
    installScope?: string;
  },
  io: WingetDependencyResolverIo = defaultIo
): Promise<PackagedWingetDependency[]> {
  if (isCuratedPackageId(input.wingetId)) {
    const { app, release } = getApprovedCuratedRelease(input.wingetId, input.version);
    if (input.installerSha256.toLowerCase() !== release.installerSha256.toLowerCase() ||
        (input.architecture || 'x64') !== app.architecture || (input.installScope || 'machine') !== app.scope) {
      throw new Error('Curated dependencies require the approved installer profile.');
    }
    // Pilot profiles must pass on the clean VM without an additional bundle.
    // Prerequisites need a separately reviewed signed dependency model.
    return [];
  }
  const targetArchitecture = normalizedArchitecture(input.architecture || 'x64');
  const rootSha256 = normalizeSha256(input.installerSha256);
  if (!rootSha256) throw new Error('Primary installer SHA-256 is invalid.');

  const rootInstallers = await io.getInstallers(input.wingetId, input.version);
  const rootCandidates = rootInstallers.filter(
    (installer) => normalizeSha256(installer.sha256) === rootSha256
  );
  const rootInstaller = chooseInstaller(rootCandidates, targetArchitecture);
  if (!rootInstaller) {
    throw new WingetDependencyCompatibilityError(
      `The trusted WinGet installer tuple for ${input.wingetId} ${input.version} could not be resolved.`,
      'trusted_installer_tuple_unavailable'
    );
  }
  ensureSupportedDependencyShape(input.wingetId, rootInstaller);
  const rootScope = (input.installScope || rootInstaller.scope || '').trim().toLowerCase();
  if (
    rootScope === 'user' &&
    rootInstaller.elevationRequirement === 'elevationRequired'
  ) {
    throw new WingetDependencyCompatibilityError(
      `${input.wingetId} declares a user-scope installer that requires elevation and cannot run under the supported Intune user-install contract.`,
      'user_scope_elevation_required'
    );
  }
  const rootDependencies = rootPackageDependencies(
    input.wingetId,
    rootInstaller.packageDependencies
  );
  if (
    (input.installScope?.trim().toLowerCase() === 'user' ||
      (rootScope === 'user' && rootDependencies.some(dep => R_PROJECT.test(dep.packageIdentifier)))) &&
    rootDependencies.length > 0
  ) {
    const hasMachineInstaller = rootCandidates.some(candidate =>
      candidate.scope === 'machine' && candidate.architecture === rootInstaller.architecture
    );
    throw new WingetDependencyCompatibilityError(
      `${input.wingetId} declares machine-wide package dependencies that cannot be installed safely in user scope.` +
        (hasMachineInstaller ? ' Select a machine install.' : ''),
      'user_scope_machine_dependencies',
      hasMachineInstaller
    );
  }

  const ordered: PackagedWingetDependency[] = [];
  const resolved = new Map<string, PackagedWingetDependency>();
  const minimums = new Map<string, string | undefined>();
  const activePath: string[] = [];

  const visit = async (
    packageIdentifier: string,
    minimumVersion: string | undefined,
    depth: number
  ): Promise<void> => {
    if (depth > MAX_DEPENDENCY_DEPTH) {
      throw new Error(
        `WinGet dependency depth exceeds ${MAX_DEPENDENCY_DEPTH} at ${packageIdentifier}.`
      );
    }
    const dependencyPolicy = reviewedDependencyPolicy(packageIdentifier);
    if (!dependencyPolicy) {
      throw new WingetDependencyCompatibilityError(
        `WinGet dependency ${packageIdentifier} is not in the reviewed redistribution allowlist.`,
        'unreviewed_dependency'
      );
    }

    const key = packageIdentifier.toLowerCase();
    const cycleIndex = activePath.indexOf(key);
    if (cycleIndex >= 0) {
      throw new Error(
        `WinGet dependency cycle detected: ${[
          ...activePath.slice(cycleIndex),
          key,
        ].join(' -> ')}`
      );
    }
    validateRuntimeMinimum(packageIdentifier, minimumVersion);
    const effectiveMinimum = highestMinimum(minimums.get(key), minimumVersion);
    minimums.set(key, effectiveMinimum);
    const existing = resolved.get(key);
    if (
      existing &&
      (!effectiveMinimum || compareVersions(existing.version, effectiveMinimum) >= 0)
    ) {
      if (R_PROJECT.test(packageIdentifier) && effectiveMinimum) existing.minimumVersion = effectiveMinimum;
      return;
    }
    if (!existing && resolved.size >= MAX_PACKAGE_DEPENDENCIES) {
      throw new Error(
        `WinGet package dependency count exceeds ${MAX_PACKAGE_DEPENDENCIES}.`
      );
    }

    activePath.push(key);
    try {
      const versions = (await io.getVersions(packageIdentifier))
        .filter((version) => key !== 'microsoft.vclibs.14' || version === REVIEWED_VCLIBS_14.version)
        .filter((version) => !effectiveMinimum || compareVersions(version, effectiveMinimum) >= 0)
        .sort((left, right) => compareVersions(right, left));

      let selectedVersion = '';
      let selectedInstaller: NormalizedInstaller | null = null;
      for (const version of versions) {
        const installers = await io.getInstallers(packageIdentifier, version);
        const candidate = chooseInstaller(
          VCLIBS_PACKAGE_PATTERN.test(packageIdentifier)
            ? installers.map(installer => ({
                ...installer,
                architecture: installer.architecture.toLowerCase() as WingetArchitecture,
              }))
            : installers,
          targetArchitecture,
          dependencyPolicy.installerTypes
        );
        if (candidate) {
          selectedVersion = version;
          selectedInstaller = candidate;
          break;
        }
        if (WINDOWS_APP_RUNTIME_2.test(packageIdentifier)) {
          const skipped = chooseInstaller(installers, targetArchitecture);
          if (skipped) {
            console.warn(`Skipping ${packageIdentifier} ${version} for ${targetArchitecture}: unreviewed installer type ${skipped.type}`);
          }
        }
      }
      if (!selectedInstaller || !selectedVersion) {
        throw new Error(
          `No compatible installer was found for WinGet dependency ${packageIdentifier}` +
            (effectiveMinimum ? ` >= ${effectiveMinimum}.` : '.')
        );
      }
      ensureSupportedDependencyShape(packageIdentifier, selectedInstaller);
      if (!dependencyPolicy.installerTypes.has(selectedInstaller.type)) {
        throw new Error(
          `WinGet dependency ${packageIdentifier} uses unreviewed installer type ${selectedInstaller.type}.`
        );
      }
      const installerSha256 = normalizeSha256(selectedInstaller.sha256);
      let protocol = '';
      try {
        protocol = new URL(selectedInstaller.url).protocol;
      } catch {
        // The actionable error below covers malformed URLs without exposing them.
      }
      if (protocol !== 'https:' || !installerSha256) {
        throw new Error(
          `WinGet dependency ${packageIdentifier} is missing a trusted HTTPS URL or SHA-256.`
        );
      }
      if (R_PROJECT.test(packageIdentifier)) {
        const base = 'https://cloud.r-project.org/bin/windows/base/';
        const file = 'R-' + selectedVersion + '-win.exe';
        if (!/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(selectedVersion) ||
            selectedVersion.split('.').some(part => Number(part) > 2147483647) ||
            ![base + file, base + 'old/' + selectedVersion + '/' + file].includes(selectedInstaller.url) ||
            selectedInstaller.architecture !== 'x64' || selectedInstaller.scope !== 'machine' ||
            ('nestedInstallerFiles' in selectedInstaller && selectedInstaller.nestedInstallerFiles != null &&
              (!Array.isArray(selectedInstaller.nestedInstallerFiles) || selectedInstaller.nestedInstallerFiles.length > 0)) ||
            selectedInstaller.nestedInstallerType || selectedInstaller.nestedInstallerPath ||
            selectedInstaller.sha256.trim() !== selectedInstaller.sha256) {
          throw new Error('Unreviewed RProject.R metadata');
        }
        selectedInstaller = { ...selectedInstaller, silentArgs: R_INSTALL_ARGS, installerSuccessCodes: [0] };
      }
      if (WINDOWS_APP_RUNTIME_2.test(packageIdentifier)) {
        const channel = selectedVersion.match(/^(2\.(?:0|[1-9]\d*))\.(?:0|[1-9]\d*)$/)?.[1];
        const expectedUrl = 'https://aka.ms/windowsappsdk/' + channel + '/' + selectedVersion +
          '/windowsappruntimeinstall-' + targetArchitecture + '.exe';
        // Validate the original string before URL normalization or any redirect.
        if (!channel || selectedInstaller.url !== expectedUrl ||
            selectedInstaller.architecture !== targetArchitecture ||
            selectedInstaller.packageFamilyName !== 'Microsoft.WindowsAppRuntime.2_8wekyb3d8bbwe' ||
            selectedInstaller.nestedInstallerType || selectedInstaller.nestedInstallerPath ||
            selectedInstaller.silentArgs !== '--quiet' || selectedInstaller.sha256.trim() !== selectedInstaller.sha256) {
          throw new Error('Unreviewed Windows App Runtime metadata for ' + packageIdentifier);
        }
      }
      if (VCLIBS_PACKAGE_PATTERN.test(packageIdentifier)) {
        const desktop = packageIdentifier.toLowerCase() === 'microsoft.vclibs.desktop.14';
        const name = desktop ? 'Microsoft.VCLibs.140.00.UWPDesktop' : 'Microsoft.VCLibs.140.00';
        const arch = selectedInstaller.architecture;
        const path = selectedInstaller.nestedInstallerPath?.replaceAll('\\', '/');
        const expectedPath = arch + '/' + name + '_' + selectedVersion + '_' + arch + '.appx';
        // Normalize only architecture tokens. Keep the reviewed file name and extension exact.
        const canonicalPath = path?.replace(/^[A-Za-z0-9]+(?=\/)|[A-Za-z0-9]+(?=\.appx$)/g, token => token.toLowerCase());
        const reviewedRelease = desktop
          ? /^https:\/\/github\.com\/microsoft\/winget-cli\/releases\/download\/v\d+\.\d+\.\d+\/DesktopAppInstaller_Dependencies\.zip$/.test(selectedInstaller.url)
          : selectedVersion === REVIEWED_VCLIBS_14.version &&
            selectedInstaller.url === REVIEWED_VCLIBS_14.url &&
            installerSha256 === REVIEWED_VCLIBS_14.sha256;
        if (!reviewedRelease || !['x64', 'x86', 'arm64'].includes(arch) ||
            !/^\d+\.\d+\.\d+\.\d+$/.test(selectedVersion) ||
            selectedInstaller.packageFamilyName !== name + '_8wekyb3d8bbwe' ||
            canonicalPath !== expectedPath ||
            (selectedInstaller.nestedInstallerType !== 'appx' &&
              (desktop || selectedInstaller.nestedInstallerType !== 'msix'))) {
          throw new Error('Unreviewed VCLibs APPX metadata for ' + packageIdentifier);
        }
        // WinGet labels the verified non-Desktop APPX as MSIX and uses Windows separators.
        selectedInstaller = { ...selectedInstaller, nestedInstallerType: 'appx', nestedInstallerPath: expectedPath };
      }
      assertPackagingContract({
        wingetId: packageIdentifier,
        installerType: selectedInstaller.type,
        silentArgs: selectedInstaller.silentArgs || '',
        nestedInstallerType: selectedInstaller.nestedInstallerType,
        nestedInstallerFiles: selectedInstaller.nestedInstallerPath
          ? [selectedInstaller.nestedInstallerPath]
          : [],
      });

      for (const child of selectedInstaller.packageDependencies || []) {
        await visit(child.packageIdentifier, child.minimumVersion, depth + 1);
      }

      const dependency: PackagedWingetDependency = {
        packageIdentifier,
        ...(effectiveMinimum ? { minimumVersion: effectiveMinimum } : {}),
        version: selectedVersion,
        architecture: selectedInstaller.architecture,
        installerUrl: selectedInstaller.url,
        installerSha256,
        installerType: selectedInstaller.type,
        ...(selectedInstaller.nestedInstallerType
          ? { nestedInstallerType: selectedInstaller.nestedInstallerType }
          : {}),
        ...(selectedInstaller.nestedInstallerPath
          ? { nestedInstallerPath: selectedInstaller.nestedInstallerPath }
          : {}),
        ...(selectedInstaller.packageFamilyName
          ? { packageFamilyName: selectedInstaller.packageFamilyName }
          : {}),
        silentArgs: selectedInstaller.silentArgs || '',
        successCodes: dependencySuccessCodes(packageIdentifier, selectedInstaller),
        rebootCodes: [1641, 3010],
        fileName: safeDependencyFileName(
          packageIdentifier,
          selectedInstaller.url,
          selectedInstaller.type
        ),
        order: existing?.order || ordered.length + 1,
        depth,
      };

      if (existing) {
        const index = ordered.findIndex(
          (item) => item.packageIdentifier.toLowerCase() === key
        );
        if (index >= 0) ordered[index] = dependency;
      } else {
        ordered.push(dependency);
      }
      resolved.set(key, dependency);
    } finally {
      activePath.pop();
    }
  };

  for (const dependency of rootDependencies) {
    await visit(dependency.packageIdentifier, dependency.minimumVersion, 1);
  }

  return ordered.map((dependency, index) => ({ ...dependency, order: index + 1 }));
}

export function hasPackagedDependencies(
  value: readonly PackagedWingetDependency[] | null | undefined
): value is readonly PackagedWingetDependency[] {
  return Array.isArray(value) && value.length > 0;
}
