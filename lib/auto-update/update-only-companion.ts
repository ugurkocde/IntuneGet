import { compareVersions } from '@/lib/version-compare';
import { refreshUpdateOnlyRequirementRules } from '@/lib/requirement-rules';
import type { UpdateOnlyCompanionConfig } from '@/types/update-policies';

export function isUpdateOnlyCompanion(packageConfig: unknown): boolean {
  return typeof packageConfig === 'object' && packageConfig !== null &&
    'updateOnlyCompanion' in packageConfig && packageConfig.updateOnlyCompanion === true;
}

export function companionAlreadyDeployed(companion: UpdateOnlyCompanionConfig | undefined, version: string): boolean {
  if (!companion?.currentIntuneAppId || !companion.uploadHistoryId ||
      typeof companion.deployedVersion !== 'string' || !companion.deployedVersion.trim()) return false;
  return compareVersions(companion.deployedVersion, version) === 0;
}

export function companionUpdatePackageConfig(
  standard: { autoUpdateHistoryId: string | undefined; [key: string]: unknown },
  companion: UpdateOnlyCompanionConfig,
  standardJobId: string,
  update: {
    displayName: string; installerType: string; version: string; productCode?: string; supersede: boolean;
    wingetId?: string; uninstallCommand?: string; installScope?: string | null;
  }
) {
  const {
    autoUpdateHistoryId: _historyId, assignmentsSource: _assignmentsSource,
    allowAvailableUninstall: _uninstall, allowAvailableUninstallSource: _uninstallSource,
    ...packageConfig
  } = standard;
  const autoSupersede = update.supersede && Boolean(companion.currentIntuneAppId);
  return {
    ...packageConfig,
    updateOnlyCompanion: true,
    updateOnlyCompanionOf: standardJobId,
    intuneDisplayName: companion.intuneDisplayName,
    assignments: companion.assignments,
    ...(companion.categories ? { categories: companion.categories } : {}),
    ...(companion.allowAvailableUninstall !== undefined ? {
      allowAvailableUninstall: companion.allowAvailableUninstall,
      allowAvailableUninstallSource: 'explicit_config',
    } : {}),
    requirementRules: refreshUpdateOnlyRequirementRules(
      update.displayName, update.installerType, update.version, true, companion.requirementRules, update.productCode, update,
    ),
    forceCreate: true,
    sourceIntuneAppId: companion.currentIntuneAppId,
    autoSupersede,
    supersedenceType: autoSupersede ? 'update' : undefined,
    assignmentMigration: { carryOverAssignments: false, removeAssignmentsFromPreviousApp: false },
  };
}
