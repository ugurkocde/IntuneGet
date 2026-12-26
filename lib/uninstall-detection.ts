import type { PSADTConfig } from '@/types/psadt';
import type { NormalizedInstaller } from '@/types/winget';
import { canUseCustomDetection } from '@/lib/custom-detection';
import { hasReviewedInstallEvidence, resolveApplicationInstallScope } from '@/lib/packaging-adapters';
import { uninstallDetectionRule, validUninstallVersion } from '@/lib/requirement-rules';

export function supportsSkipCurrentInstall(
  config: PSADTConfig, installerType?: string, nestedInstallerType?: string, uninstallCommand?: string,
) {
  const type = (installerType?.toLowerCase() === 'zip' ? nestedInstallerType : installerType)?.toLowerCase();
  return !!type && !['portable', 'msix', 'appx'].includes(type) && !uninstallCommand?.startsWith('MSIX_UNINSTALL:') &&
    config.reviewedMultiProductInstallMinimumCount == null && config.reviewedRegistryInstallEvidence == null;
}

type Identity = Pick<NormalizedInstaller, 'productCode' | 'appsAndFeaturesEntries' | 'msixBootstrapperPackageFamilyName'>;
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
    ['exe', 'msi', 'wix', 'burn', 'inno', 'nullsoft'].includes(effective) &&
    (type === 'zip' || type === effective) &&
    supportsSkipCurrentInstall(config, type, effective, item.uninstallCommand);
}

export const unsupportedUninstallDetection = 'Uninstall registry detection requires a supported Win32 installer and cannot be combined with custom detection.';

export function resolveUninstallDetection(
  item: Target, config: PSADTConfig, version: string, identity?: Identity
) {
  if (identity?.msixBootstrapperPackageFamilyName || !supportsUninstallDetection(item, config)) {
    return { error: unsupportedUninstallDetection } as const;
  }
  const entries = Array.isArray(identity?.appsAndFeaturesEntries) ? identity.appsAndFeaturesEntries : [];
  const values = (source: typeof entries, field: 'DisplayName' | 'DisplayVersion' | 'ProductCode') =>
    [...new Set(source.flatMap(entry => {
      const value = entry?.[field];
      return typeof value === 'string' && value.trim() ? [value.trim()] : [];
    }))];
  const versions = values(entries, 'DisplayVersion');
  const target = versions[0] ?? version;
  const invalidTarget = 'Uninstall registry detection needs an app name and one numeric version such as 1.2.3.';
  if (typeof item.displayName !== 'string' || !item.displayName.trim() || versions.length > 1 || !validUninstallVersion(target)) {
    return { error: invalidTarget } as const;
  }
  let matchingEntries = versions.length
    ? entries.filter(entry => typeof entry?.DisplayVersion === 'string' && entry.DisplayVersion.trim() === target)
    : entries;
  // Only borrow a companion identity when the versioned entries supply none.
  const companionCount = entries.length - matchingEntries.length;
  if (companionCount && !values(matchingEntries, 'DisplayName').length && !values(matchingEntries, 'ProductCode').length) {
    if (companionCount !== 1) return { error: invalidTarget } as const;
    matchingEntries = entries;
  }
  return { rules: [uninstallDetectionRule(
    item.displayName, item.nestedInstallerType || item.installerType, identity?.productCode,
    target, resolveApplicationInstallScope(item.wingetId, item.installScope),
    values(matchingEntries, 'DisplayName'), values(matchingEntries, 'ProductCode')
  )] };
}

export class UninstallDetectionError extends Error {}
