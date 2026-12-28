import { resolveUninstallDetection, UninstallDetectionError } from '@/lib/uninstall-detection';
import { isCuratedPackageId } from '@/lib/curated-catalog/core.mjs';
import { reconcileCuratedCartItem } from '@/lib/curated-catalog/server';
import {
  generateDetectionRules,
  generateInstallCommand,
  generateUninstallCommand,
} from '@/lib/detection-rules';
import {
  InstallerPreflightError,
} from '@/lib/installer-preflight';
import { getLiveInstallers, GitHubUnavailableError } from '@/lib/manifest-api';
import {
  isUnityHubConverter,
  isUnityHubMsix,
  resolveApplicationInstallScope,
  resolveApplicationInstallerSelectionScope,
  resolveApplicationInstallerSelectionType,
  resolveApplicationUninstallCommand,
} from '@/lib/packaging-adapters';
import { evaluatePackagingContract } from '@/lib/packaging-contract';
import { hashesEqual } from '@/lib/installer-download';
import type { Win32CartItem } from '@/types/upload';
import type { NormalizedInstaller, WingetScope } from '@/types/winget';
import { createClient } from '@supabase/supabase-js';

export interface TrustedCatalogInstallerRequest {
  wingetId: string;
  version: string;
  architecture?: string;
  installScope: WingetScope;
  installerUrl?: string;
  installerSha256?: string;
  localeCode?: string;
}

export interface ReconciledCatalogInstaller {
  item: Win32CartItem;
  trustedInstallers: NormalizedInstaller[];
}

function normalized(value?: string | null): string {
  return value?.trim().toLowerCase() || '';
}

function preferEnterpriseMachineInstaller(
  installers: NormalizedInstaller[],
  installScope: WingetScope,
): NormalizedInstaller[] {
  if (installScope !== 'machine') return installers;

  const enterpriseInstallers = installers.filter((installer) => {
    const effectiveType = normalized(
      installer.type === 'zip' && installer.nestedInstallerType
        ? installer.nestedInstallerType
        : installer.type,
    );
    return effectiveType === 'msi' || effectiveType === 'wix';
  });

  return enterpriseInstallers.length > 0 ? enterpriseInstallers : installers;
}

function matchesRequestedIdentity(
  installer: NormalizedInstaller,
  input: TrustedCatalogInstallerRequest,
): boolean {
  const url = input.installerUrl?.trim();
  const sha256 = input.installerSha256?.trim();
  return Boolean(
    url && sha256 && installer.url?.trim() === url &&
    hashesEqual(installer.sha256 || '', sha256)
  );
}

function selectPreferredIdentity(
  installers: NormalizedInstaller[],
  input: TrustedCatalogInstallerRequest,
): NormalizedInstaller | null {
  if (installers.length === 0) return null;

  const currentIdentity = installers.find((installer) => matchesRequestedIdentity(installer, input));
  if (currentIdentity) return currentIdentity;

  const locale = normalized(input.localeCode);
  if (locale) {
    const localized = installers.find(
      (installer) => normalized(installer.installerLocale) === locale
    );
    if (localized) return localized;
  }

  return installers.find((installer) => !installer.installerLocale?.trim()) || installers[0];
}

/**
 * Select the live WinGet installer that actually represents the requested
 * architecture and deployment scope. An installer with no declared scope is
 * compatible with either scope; an installer explicitly declaring the
 * opposite scope is never substituted.
 */
export function selectTrustedCatalogInstaller(
  installers: NormalizedInstaller[],
  input: TrustedCatalogInstallerRequest,
): NormalizedInstaller | null {
  const requestedArchitecture = normalized(input.architecture) || 'x64';
  const exactArchitecture = installers.filter(
    (installer) => normalized(installer.architecture) === requestedArchitecture
  );
  const architectureCandidates = exactArchitecture.length > 0
    ? exactArchitecture
    : installers.filter((installer) => normalized(installer.architecture) === 'neutral');
  const reviewedInstallerType = resolveApplicationInstallerSelectionType(input.wingetId, installers, requestedArchitecture);
  const typeCandidates = reviewedInstallerType
    ? architectureCandidates.filter(
        (installer) => normalized(installer.type) === reviewedInstallerType
      )
    : architectureCandidates;

  const exactScope = typeCandidates.filter(
    (installer) => normalized(installer.scope) === input.installScope
  );
  if (exactScope.length > 0) {
    return selectPreferredIdentity(
      preferEnterpriseMachineInstaller(exactScope, input.installScope),
      input,
    );
  }

  const unspecifiedScope = typeCandidates.filter(
    (installer) => !installer.scope?.trim()
  );
  return selectPreferredIdentity(
    preferEnterpriseMachineInstaller(unspecifiedScope, input.installScope),
    input,
  );
}

function validateConverterSettings(item: Win32CartItem, converter?: NormalizedInstaller) {
  const config = item.psadtConfig;
  if (config?.uninstallRegistryDetection) {
    throw new InstallerPreflightError('UNINSTALL_DETECTION_INVALID',
      'Unity Hub MSIX does not support uninstall registry detection. Turn off "Detect installed versions in the uninstall registry" and deploy again.');
  }

  // PSADT command fields are explicit edits. Older jobs may have only the
  // generated full command, its switch tail, or an uninstall identity on the row.
  const install = item.installCommand?.trim();
  const uninstall = item.uninstallCommand?.trim();
  const generated = converter && generateInstallCommand(converter, item.installScope);
  const generatedInstall = !install || install === generated || install === converter?.silentArgs ||
    /^(?:(?:"setup\.exe"|setup\.exe) )?\/S$/.test(install);
  const generatedUninstall = !uninstall || uninstall === 'REGISTRY_UNINSTALL:' + item.displayName ||
    uninstall === 'REGISTRY_UNINSTALL_KEY:UnityHub' ||
    (converter && uninstall === generateUninstallCommand(converter, item.displayName));
  const override = config?.installCommand?.trim() || !generatedInstall ? 'install command'
    : config?.uninstallCommand?.trim() || !generatedUninstall ? 'uninstall command'
    : config?.customDetection ? 'custom detection rule' : null;
  if (override) {
    throw new InstallerPreflightError('INSTALLER_OVERRIDE_UNSUPPORTED',
      `Unity Hub MSIX cannot use the EXE ${override}. Remove the ${override} and deploy again.`);
  }
}

export async function reconcileCatalogInstaller(
  item: Win32CartItem,
): Promise<ReconciledCatalogInstaller> {
  if (isCuratedPackageId(item.wingetId) || item.sourceType === 'curated') {
    return reconcileCuratedCartItem(item);
  }
  let installScope = resolveApplicationInstallScope(item.wingetId, item.installScope);
  const installerSelectionScope = resolveApplicationInstallerSelectionScope(
    item.wingetId,
    installScope,
  );
  let trustedInstallers: NormalizedInstaller[];
  try {
    trustedInstallers = await getLiveInstallers(item.wingetId, item.version);
  } catch (error) {
    if (error instanceof GitHubUnavailableError) {
      throw new InstallerPreflightError(
        'UPSTREAM_UNAVAILABLE',
        `GitHub is temporarily unavailable, so the trusted manifest for ${item.wingetId} ${item.version} could not be verified. Please try again in a minute.`,
        true,
      );
    }
    throw error;
  }
  if (trustedInstallers.length === 0) {
    throw new InstallerPreflightError(
      'MANIFEST_UNAVAILABLE',
      `Version ${item.version} of ${item.displayName || item.wingetId} is no longer available from WinGet. Review the current version to update your selection.`,
    );
  }

  const selection: TrustedCatalogInstallerRequest = {
    wingetId: item.wingetId,
    version: item.version,
    architecture: item.architecture,
    installScope: installerSelectionScope,
    installerUrl: item.installerUrl,
    installerSha256: item.installerSha256,
    localeCode: item.localeCode,
  };
  let installer = selectTrustedCatalogInstaller(trustedInstallers, selection);

  // Recover the exact per-user payload when the machine selection only
  // found an unrelated, unscoped installer or had no match.
  if (
    installScope === 'machine' &&
    installerSelectionScope === 'machine' &&
    normalized(installer?.scope) !== 'machine' &&
    (!installer || !matchesRequestedIdentity(installer, selection)) &&
    resolveApplicationInstallScope(item.wingetId, 'user') === 'user' &&
    resolveApplicationInstallerSelectionScope(item.wingetId, 'user') === 'user'
  ) {
    const userInstaller = selectTrustedCatalogInstaller(trustedInstallers, {
      ...selection,
      installScope: 'user',
    });
    if (
      userInstaller &&
      normalized(userInstaller.scope) === 'user' &&
      matchesRequestedIdentity(userInstaller, selection)
    ) {
      installer = userInstaller;
      installScope = 'user';
    }
  }
  const converter = isUnityHubConverter(item.wingetId, item.installerUrl);
  if (converter && !isUnityHubMsix(item.wingetId, installer?.type)) {
    throw new InstallerPreflightError('INSTALLER_TYPE_UNAVAILABLE',
      'No compatible Unity Hub MSIX is available for this version, architecture and install scope.');
  }
  if (!installer) {
    const reviewedInstallerType = resolveApplicationInstallerSelectionType(item.wingetId, trustedInstallers, item.architecture);
    throw new InstallerPreflightError(
      reviewedInstallerType ? 'INSTALLER_TYPE_UNAVAILABLE' : 'INSTALL_SCOPE_UNAVAILABLE',
      reviewedInstallerType
        ? `WinGet does not publish the reviewed ${reviewedInstallerType.toUpperCase()} lifecycle for ${item.wingetId} ${item.version} (${item.architecture || 'x64'}, ${installerSelectionScope} scope)`
        : `WinGet does not publish a ${item.architecture || 'x64'} ${installerSelectionScope}-scope installer for ${item.wingetId} ${item.version}`,
    );
  }
  if (!installer.url?.trim() || !/^[A-Fa-f0-9]{64}$/.test(installer.sha256?.trim() || '')) {
    throw new InstallerPreflightError(
      'MANIFEST_CHANGED',
      converter ? 'The Unity Hub MSIX is missing its trusted URL or SHA256.' :
      `The selected installer for ${item.wingetId} ${item.version} is missing its trusted URL or SHA256`,
    );
  }

  if (converter) {
    if (!installer.packageFamilyName?.trim()) {
      throw new InstallerPreflightError('MANIFEST_CHANGED', 'The Unity Hub MSIX is missing its package family name.');
    }
    validateConverterSettings(item, trustedInstallers.find(entry => entry.url === item.installerUrl));
  }
  if (isUnityHubMsix(item.wingetId, installer.type) &&
      !item.psadtConfig?.customDetection && !item.psadtConfig?.uninstallRegistryDetection) {
    const detectionRules = generateDetectionRules({ ...installer, scope: installScope }, item.displayName);
    item = { ...item, detectionRules, psadtConfig: { ...item.psadtConfig, detectionRules } };
  }
  const customInstallCommand = item.psadtConfig?.installCommand?.trim();
  const requestedUninstallCommand = item.psadtConfig?.uninstallCommand?.trim();
  // Hosted dispatch can pass a previously generated ARP identity through the
  // override slot. Refresh that marker when the trusted manifest declares AppX.
  const customUninstallCommand = installer.msixBootstrapperPackageFamilyName &&
    /^REGISTRY_UNINSTALL(?:_PRODUCT|_KEY)?:/.test(requestedUninstallCommand || '')
    ? undefined
    : requestedUninstallCommand;
  const uninstallCommand = customUninstallCommand || resolveApplicationUninstallCommand(
    item.wingetId, generateUninstallCommand(installer, item.displayName),
  );
  if (item.psadtConfig?.uninstallRegistryDetection === true) {
    const detection = resolveUninstallDetection({
      ...item, installerType: installer.type, nestedInstallerType: installer.nestedInstallerType, installScope, uninstallCommand,
    }, item.psadtConfig, item.version, installer);
    if (detection.error) throw new UninstallDetectionError(detection.error);
    item = { ...item, detectionRules: detection.rules, psadtConfig: { ...item.psadtConfig, detectionRules: detection.rules },
      uninstallIdentity: { productCode: installer.productCode, appsAndFeaturesEntries: installer.appsAndFeaturesEntries } };
  }
  const packagingContract = evaluatePackagingContract({
    wingetId: item.wingetId,
    installerType: installer.type,
    installerSha256: installer.sha256,
    installScope,
    silentArgs: customInstallCommand || installer.silentArgs || '',
    nestedInstallerType: installer.nestedInstallerType,
    nestedInstallerFiles: installer.nestedInstallerPath
      ? [installer.nestedInstallerPath]
      : undefined,
  });
  if (!packagingContract.valid) {
    throw new InstallerPreflightError(
      packagingContract.code === 'unsupported-install-scope'
        ? 'INSTALL_SCOPE_UNAVAILABLE'
        : 'SILENT_INSTALL_UNAVAILABLE',
      packagingContract.message,
    );
  }
  const refreshedItem: Win32CartItem = {
    ...item,
    installScope,
    installerUrl: installer.url,
    installerSha256: installer.sha256.toUpperCase(),
    installerType: installer.type,
    nestedInstallerType: installer.nestedInstallerType,
    nestedInstallerPath: installer.nestedInstallerPath,
    installerSuccessCodes: installer.installerSuccessCodes,
    manifestDependencies: installer.packageDependencies,
    installCommand: customInstallCommand || generateInstallCommand(installer, installScope),
    uninstallCommand,
  };

  if (
    item.installerUrl !== refreshedItem.installerUrl ||
    !hashesEqual(item.installerSha256, refreshedItem.installerSha256)
  ) {
    await healCatalogInstaller(item.wingetId, item.version, installer, trustedInstallers);
  }

  return {
    item: refreshedItem,
    trustedInstallers,
  };
}

async function healCatalogInstaller(
  wingetId: string,
  version: string,
  selected: NormalizedInstaller,
  installers: NormalizedInstaller[],
): Promise<void> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return;

  const rawInstallers = installers.map((value) => ({
    Architecture: value.architecture,
    InstallerLocale: value.installerLocale,
    InstallerUrl: value.url,
    InstallerSha256: value.sha256,
    InstallerType: value.type,
    InstallerSwitches: value.silentArgs
      ? { Silent: value.silentArgs }
      : undefined,
    NestedInstallerType: value.nestedInstallerType,
    Scope: value.scope,
    InstallerSuccessCodes: value.installerSuccessCodes,
    ProductCode: value.productCode,
    AppsAndFeaturesEntries: value.appsAndFeaturesEntries,
    PackageFamilyName: value.packageFamilyName,
    MsixBootstrapperPackageFamilyName: value.msixBootstrapperPackageFamilyName,
  }));
  const { error } = await createClient(url, key).from('version_history').upsert({
    winget_id: wingetId,
    version,
    installer_url: selected.url,
    installer_sha256: selected.sha256.toUpperCase(),
    installer_type: selected.type,
    installer_scope: selected.scope || null,
    silent_args: selected.silentArgs || null,
    installers: rawInstallers,
    manifest_fetched_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }, { onConflict: 'winget_id,version' });
  if (error) {
    console.warn(`Could not refresh catalog installer for ${wingetId} ${version}: ${error.message}`);
  }
}
