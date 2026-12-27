import type { PSADTConfig } from '@/types/psadt';
import type { Win32CartItem } from '@/types/upload';
import type { NormalizedInstaller } from '@/types/winget';
import { canUseCustomDetection } from '@/lib/custom-detection';
import { hasReviewedInstallEvidence, preservesVendorInstallationOnUninstall, resolveApplicationInstallScope } from '@/lib/packaging-adapters';
import { uninstallDetectionRule, validUninstallVersion } from '@/lib/requirement-rules';

export function supportsSkipCurrentInstall(
  config: PSADTConfig, installerType?: string, nestedInstallerType?: string, uninstallCommand?: string,
) {
  const type = (installerType?.toLowerCase() === 'zip' ? nestedInstallerType : installerType)?.toLowerCase();
  return !!type && !['portable', 'msix', 'appx'].includes(type) && !uninstallCommand?.startsWith('MSIX_UNINSTALL:') &&
    config.reviewedMultiProductInstallMinimumCount == null && config.reviewedRegistryInstallEvidence == null;
}

type Identity = Pick<NormalizedInstaller, 'productCode' | 'appsAndFeaturesEntries' | 'msixBootstrapperPackageFamilyName'>;

// An empty object means we checked the installer and it supplied no registered identity.
export function installerUninstallIdentity({ productCode, appsAndFeaturesEntries, msixBootstrapperPackageFamilyName }: Identity): Identity {
  return { productCode, appsAndFeaturesEntries, msixBootstrapperPackageFamilyName };
}

type Target = {
  wingetId: string; displayName: string; installerType: string; nestedInstallerType?: string;
  architecture?: string; sourceType?: string; uninstallCommand?: string; installScope?: string | null;
};

export function supportsUninstallDetection(item: Target, config: PSADTConfig) {
  if (typeof item.wingetId !== 'string' || !item.wingetId.trim() || typeof item.installerType !== 'string' ||
      (item.nestedInstallerType != null && typeof item.nestedInstallerType !== 'string')) return false;
  const type = item.installerType.toLowerCase();
  const effective = (item.nestedInstallerType || type)?.toLowerCase();
  return canUseCustomDetection(item) && !/^Custom\./i.test(item.wingetId) &&
    item.sourceType !== 'store' && !config.customDetection && !hasReviewedInstallEvidence(item.wingetId) &&
    !preservesVendorInstallationOnUninstall(item.wingetId) &&
    ['exe', 'msi', 'wix', 'burn', 'inno', 'nullsoft'].includes(effective) &&
    (type === 'zip' || type === effective) &&
    supportsSkipCurrentInstall(config, type, effective, item.uninstallCommand);
}

export function unsupportedUninstallDetection(wingetId: string) {
  return typeof wingetId === 'string' && preservesVendorInstallationOnUninstall(wingetId)
    ? 'Uninstall registry detection is not available because this app stays installed when the Intune assignment is removed.'
    : 'Uninstall registry detection requires a supported Win32 installer and cannot be combined with custom detection.';
}

export function resolveUninstallDetection(
  item: Target, config: PSADTConfig, version: string, identity?: Identity
) {
  if (identity?.msixBootstrapperPackageFamilyName || !supportsUninstallDetection(item, config)) {
    return { error: unsupportedUninstallDetection(item.wingetId) } as const;
  }
  const entries = Array.isArray(identity?.appsAndFeaturesEntries) ? identity.appsAndFeaturesEntries : [];
  const values = (source: typeof entries, field: 'DisplayName' | 'DisplayVersion' | 'ProductCode') =>
    [...new Set(source.flatMap(entry => {
      const value = entry?.[field];
      return typeof value === 'string' && value.trim() ? [value.trim()] : [];
    }))];
  const versions = values(entries, 'DisplayVersion');
  const target = versions[0] ?? version;
  if (typeof item.displayName !== 'string' || !item.displayName.trim() || versions.length > 1 || !validUninstallVersion(target)) {
    return { error: 'Uninstall registry detection needs an app name and one numeric version such as 1.2.3.' } as const;
  }
  // Unversioned companion entries cannot identify the app that supplied the registered version.
  const matchingEntries = versions.length
    ? entries.filter(entry => typeof entry?.DisplayVersion === 'string' && entry.DisplayVersion.trim() === target)
    : entries;
  return { rules: [uninstallDetectionRule(
    item.displayName, item.nestedInstallerType || item.installerType, identity?.productCode,
    target, resolveApplicationInstallScope(item.wingetId, item.installScope),
    values(matchingEntries, 'DisplayName'), values(matchingEntries, 'ProductCode')
  )] };
}

// Only new cart items can fall back to their generated rules. Deployment still
// validates the selected installer against the current manifest.
export function withUninstallDetection(
  item: Omit<Win32CartItem, 'id' | 'addedAt' | 'uninstallIdentity' | 'detectionRules'>,
  installer: Identity,
  resolved?: ReturnType<typeof resolveUninstallDetection>,
): Omit<Win32CartItem, 'id' | 'addedAt'> {
  const { psadtConfig, version } = item;
  const uninstallIdentity = installerUninstallIdentity(installer);
  if (!psadtConfig.uninstallRegistryDetection || psadtConfig.customDetection) {
    return { ...item, uninstallIdentity, detectionRules: psadtConfig.detectionRules };
  }
  const { rules } = resolved ?? resolveUninstallDetection(item, psadtConfig, version, uninstallIdentity);
  if (rules) {
    return { ...item, uninstallIdentity, detectionRules: rules, psadtConfig: { ...psadtConfig, detectionRules: rules } };
  }
  const { uninstallRegistryDetection: _flag, ...fallback } = psadtConfig;
  return { ...item, uninstallIdentity, psadtConfig: fallback, detectionRules: fallback.detectionRules };
}

export class UninstallDetectionError extends Error {}
