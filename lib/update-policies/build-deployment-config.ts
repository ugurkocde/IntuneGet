/**
 * Shared deployment-config builder for update policies.
 *
 * These helpers and the orchestrator below are used by both the manual
 * trigger route (`app/api/updates/trigger`) and the policy POST route
 * (`app/api/update-policies`) so that pin_version / auto_update can derive a
 * deployment configuration server-side from a prior deployment or the catalog.
 */

import { createServerClient } from '@/lib/supabase';
import { isValidIntuneDisplayName } from '@/lib/intune-display-name';
import { readDeployedApp } from '@/lib/db/deployed-app';
import { getLatestSupabaseUpload } from '@/lib/db/supabase-upload-history';
import type { DatabaseAdapter, UploadHistoryRecord } from '@/lib/db/types';
import { getCatalogSource } from '@/lib/catalog';
import { isCuratedPackageId } from '@/lib/curated-catalog/core.mjs';
import { getApprovedCuratedRelease } from '@/lib/curated-catalog/server';
import { buildCuratedCartItem } from '@/lib/curated-catalog/package';
import { normalizeInstaller } from '@/lib/manifest-api';
import { incompatibleInstaller, resolveUpdateInstallerScopes } from '@/lib/auto-update/installer-scope';
import {
  generateDetectionRules,
  generateInstallCommand,
  generateUninstallCommand,
} from '@/lib/detection-rules';
import type { DeploymentConfig } from '@/types/update-policies';
import type { IntuneAppCategorySelection, PackageAssignment } from '@/types/upload';
import type { AppRelationship, DetectionRule, RequirementRule } from '@/types/intune';
import type { NormalizedInstaller } from '@/types/winget';
import { parseAllowAvailableUninstallFromRecord } from '@/lib/allow-available-uninstall';

export interface PackageConfigWithAssignments {
  assignments?: PackageAssignment[];
  categories?: IntuneAppCategorySelection[];
  categoryIds?: string[];
  assignedGroups?: Array<{
    groupId?: string;
    groupName?: string;
    assignmentType?: 'required' | 'available' | 'uninstall' | 'updateOnly';
  }>;
  requirementRules?: RequirementRule[];
  relationships?: AppRelationship[];
  assignmentMigration?: {
    carryOverAssignments?: boolean;
    removeAssignmentsFromPreviousApp?: boolean;
  };
  carryOverAssignments?: boolean;
  removeAssignmentsFromPreviousApp?: boolean;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function parsePackageAssignments(packageConfig: unknown): PackageAssignment[] {
  if (!isObject(packageConfig)) {
    return [];
  }

  const assignments = packageConfig.assignments;
  if (Array.isArray(assignments)) {
    return assignments.filter((assignment): assignment is PackageAssignment => {
      if (!isObject(assignment)) {
        return false;
      }

      const type = assignment.type;
      const intent = assignment.intent;
      if (
        type !== 'allUsers' &&
        type !== 'allDevices' &&
        type !== 'group' &&
        type !== 'exclusionGroup'
      ) {
        return false;
      }

      if (
        intent !== 'required' &&
        intent !== 'available' &&
        intent !== 'uninstall' &&
        intent !== 'updateOnly'
      ) {
        return false;
      }

      if (type === 'group' || type === 'exclusionGroup') {
        return typeof assignment.groupId === 'string' && assignment.groupId.length > 0;
      }

      return true;
    }).map((assignment) => {
      const { autoUpdateSupersededApps, ...rest } = assignment;
      return autoUpdateSupersededApps === true ? { ...rest, autoUpdateSupersededApps: true } : rest;
    });
  }

  const assignedGroups = packageConfig.assignedGroups;
  if (!Array.isArray(assignedGroups)) {
    return [];
  }

  return assignedGroups
    .filter((group): group is { groupId: string; groupName?: string; assignmentType?: 'required' | 'available' | 'uninstall' | 'updateOnly' } => {
      return isObject(group) && typeof group.groupId === 'string' && group.groupId.length > 0;
    })
    .map((group) => ({
      type: 'group',
      groupId: group.groupId,
      groupName: typeof group.groupName === 'string' ? group.groupName : undefined,
      intent: group.assignmentType || 'required',
    }));
}

export function parseRequirementRules(packageConfig: unknown): RequirementRule[] | undefined {
  if (!isObject(packageConfig)) {
    return undefined;
  }
  const typedConfig = packageConfig as PackageConfigWithAssignments;
  if (Array.isArray(typedConfig.requirementRules) && typedConfig.requirementRules.length > 0) {
    return typedConfig.requirementRules as RequirementRule[];
  }
  return undefined;
}

export function parseAppRelationships(packageConfig: unknown): AppRelationship[] {
  if (!isObject(packageConfig)) {
    return [];
  }

  const relationships = packageConfig.relationships;
  if (!Array.isArray(relationships)) {
    return [];
  }

  return relationships.filter((relationship): relationship is AppRelationship => {
    if (!isObject(relationship)) {
      return false;
    }

    const relationshipType = relationship.relationshipType;
    if (relationshipType !== 'dependency' && relationshipType !== 'supersedence') {
      return false;
    }

    if (typeof relationship.targetId !== 'string' || relationship.targetId.length === 0) {
      return false;
    }

    if (
      relationship.dependencyType !== undefined &&
      relationship.dependencyType !== 'detect' &&
      relationship.dependencyType !== 'autoInstall'
    ) {
      return false;
    }

    if (
      relationship.supersedenceType !== undefined &&
      relationship.supersedenceType !== 'update' &&
      relationship.supersedenceType !== 'replace'
    ) {
      return false;
    }

    return true;
  });
}

export function parseAssignmentMigration(packageConfig: unknown): DeploymentConfig['assignmentMigration'] | undefined {
  if (!isObject(packageConfig)) {
    return undefined;
  }

  const typedConfig = packageConfig as PackageConfigWithAssignments;
  const nested = typedConfig.assignmentMigration;

  // If no migration config was explicitly set, return undefined so the
  // caller can fall back to the user's global setting.
  const hasExplicitNested = nested && (
    nested.carryOverAssignments !== undefined ||
    nested.removeAssignmentsFromPreviousApp !== undefined
  );
  const hasExplicitTop =
    typedConfig.carryOverAssignments !== undefined ||
    typedConfig.removeAssignmentsFromPreviousApp !== undefined;

  if (!hasExplicitNested && !hasExplicitTop) {
    return undefined;
  }

  const carryOverAssignments = Boolean(
    nested?.carryOverAssignments ?? typedConfig.carryOverAssignments
  );
  const removeAssignmentsFromPreviousApp = Boolean(
    nested?.removeAssignmentsFromPreviousApp ?? typedConfig.removeAssignmentsFromPreviousApp
  );

  return {
    carryOverAssignments,
    removeAssignmentsFromPreviousApp,
  };
}

export function parsePackageCategories(packageConfig: unknown): IntuneAppCategorySelection[] {
  if (!isObject(packageConfig)) {
    return [];
  }

  const typedConfig = packageConfig as PackageConfigWithAssignments;
  const parsedCategories: IntuneAppCategorySelection[] = [];

  if (Array.isArray(typedConfig.categories)) {
    for (const category of typedConfig.categories) {
      if (!isObject(category)) {
        continue;
      }

      if (typeof category.id !== 'string' || category.id.length === 0) {
        continue;
      }

      if (typeof category.displayName !== 'string' || category.displayName.length === 0) {
        continue;
      }

      parsedCategories.push({
        id: category.id,
        displayName: category.displayName,
      });
    }
  }

  // Backward-compatible support for legacy shape with category IDs only
  if (parsedCategories.length === 0 && Array.isArray(typedConfig.categoryIds)) {
    for (const categoryId of typedConfig.categoryIds) {
      if (typeof categoryId !== 'string' || categoryId.length === 0) {
        continue;
      }
      parsedCategories.push({
        id: categoryId,
        displayName: categoryId,
      });
    }
  }

  const seen = new Set<string>();
  return parsedCategories.filter((category) => {
    if (seen.has(category.id)) {
      return false;
    }
    seen.add(category.id);
    return true;
  });
}

export function parseDetectionRules(value: unknown): DetectionRule[] {
  return Array.isArray(value) ? (value as DetectionRule[]) : [];
}

export function parsePsadtConfig(packageConfig: unknown): DeploymentConfig['psadtConfig'] {
  if (!isObject(packageConfig)) {
    return undefined;
  }
  const psadtConfig = packageConfig.psadtConfig;
  if (!isObject(psadtConfig)) {
    return undefined;
  }
  return psadtConfig as unknown as DeploymentConfig['psadtConfig'];
}

/**
 * Build a deployment config from curated catalog data for apps
 * that were never deployed through IntuneGet.
 */
export async function buildDefaultDeploymentConfig(
  // Kept for call-site compatibility; the catalog source owns client creation.
  _supabase: ReturnType<typeof createServerClient>,
  wingetId: string,
  latestVersion: string
): Promise<DeploymentConfig | null> {
  const result = await buildCatalogConfig(wingetId, latestVersion);
  return result.status === 'ok' ? result.deploymentConfig : null;
}

async function buildCatalogConfig(wingetId: string, latestVersion: string): Promise<BuildDeploymentConfigResult> {
  if (isCuratedPackageId(wingetId)) {
    try {
      const { app, release } = getApprovedCuratedRelease(wingetId, latestVersion);
      const item = buildCuratedCartItem(app, release);
      return { status: 'ok', deploymentConfig: { ...item, forceCreateNewApp: true }, originalUploadHistoryId: null };
    } catch { return { status: 'unavailable' }; }
  }
  // Get curated app info
  const curatedApp = await getCatalogSource().getAppNamePublisher(wingetId);

  if (!curatedApp) {
    return { status: 'unavailable' };
  }

  // Get version history for installer metadata
  const versionInfo = await getCatalogSource().getVersionInstallerInfo(
    wingetId,
    latestVersion
  );

  if (!versionInfo?.installer_url) {
    return { status: 'unavailable' };
  }

  // Resolve architecture and scope together. WinGet can publish separate x64
  // user and machine entries whose URLs and hashes are identical but whose
  // vendor switches differ.
  const { runScope, selectionScope, scopeMismatch, rowSilentArgs, selected: selectedManifestInstaller } =
    resolveUpdateInstallerScopes(wingetId, versionInfo);
  const hasEntries = Array.isArray(versionInfo.installers) && versionInfo.installers.length > 0;
  if (!selectedManifestInstaller && ((selectionScope && hasEntries) || scopeMismatch)) {
    return { status: 'unavailable', failure: incompatibleInstaller(wingetId, latestVersion, 'x64', selectionScope) };
  }
  const rowType = versionInfo.installer_type?.trim().toLowerCase();
  const selectedType = selectedManifestInstaller?.InstallerType?.trim().toLowerCase();
  const rowSwitchesApply = !scopeMismatch && (!selectedType || rowType === selectedType ||
    (!!rowType && ['msi', 'wix'].includes(selectedType) && ['msi', 'wix'].includes(rowType)));
  const normalizedInstaller: NormalizedInstaller = selectedManifestInstaller
    ? normalizeInstaller({
        ...selectedManifestInstaller,
        Scope: runScope || selectedManifestInstaller.Scope,
        InstallerSwitches: {
          // The flattened row describes one installer, not every installer family.
          ...(rowSilentArgs && rowSwitchesApply ? { Silent: rowSilentArgs } : {}),
          ...(selectedManifestInstaller.InstallerSwitches || {}),
        },
      })
    : {
        architecture: 'x64',
        url: versionInfo.installer_url,
        sha256: versionInfo.installer_sha256 || '',
        type: (versionInfo.installer_type || 'exe') as NormalizedInstaller['type'],
        scope: runScope || (versionInfo.installer_scope === 'user' ? 'user' : 'machine'),
        silentArgs: rowSilentArgs || undefined,
      };
  const architecture = normalizedInstaller.architecture;
  const installerType = normalizedInstaller.type;
  const installScope = normalizedInstaller.scope || 'machine';

  const installCommand = generateInstallCommand(normalizedInstaller, installScope);
  const uninstallCommand = generateUninstallCommand(normalizedInstaller, curatedApp.name);
  const detectionRules = generateDetectionRules(
    normalizedInstaller,
    curatedApp.name,
    wingetId,
    latestVersion
  );

  const deploymentConfig: DeploymentConfig = {
    displayName: curatedApp.name,
    publisher: curatedApp.publisher || 'Unknown Publisher',
    architecture,
    installerType,
    installCommand,
    uninstallCommand,
    installScope,
    detectionRules,
    assignments: [],
    categories: [],
    forceCreateNewApp: true,
  };
  return { status: 'ok', deploymentConfig, originalUploadHistoryId: null };
}

/**
 * Result of buildDeploymentConfigForApp.
 *  - ok: a config was built (from a prior deployment or the catalog default).
 *  - read_error: deployment history or its job could not be read.
 *  - orphaned_job: a prior deployment exists but its packaging job is gone, so
 *    the saved config cannot be retrieved (distinct from "no deployment").
 *  - unavailable: no prior packaging job AND the catalog cannot produce a
 *    default config.
 */
export type BuildDeploymentConfigResult =
  | { status: 'ok'; deploymentConfig: DeploymentConfig; originalUploadHistoryId: string | null }
  | { status: 'read_error'; message: string }
  | { status: 'orphaned_job' }
  | { status: 'unavailable'; failure?: ReturnType<typeof incompatibleInstaller> };

const NON_EXPLICIT_ALLOW_AVAILABLE_UNINSTALL_SOURCES = new Set([
  'inherited_graph',
  'default_graph_field_missing',
  'default_source_missing',
  'default_omitted',
]);

export function parseAllowAvailableUninstall(packageConfig: unknown): boolean | undefined {
  if (
    isObject(packageConfig) &&
    typeof packageConfig.allowAvailableUninstallSource === 'string' &&
    NON_EXPLICIT_ALLOW_AVAILABLE_UNINSTALL_SOURCES.has(packageConfig.allowAvailableUninstallSource)
  ) {
    return undefined;
  }
  return parseAllowAvailableUninstallFromRecord(packageConfig);
}

/**
 * Assemble a deployment config from a stored packaging job. Shared by the
 * Supabase and adapter-backed builders so both produce identical configs.
 */
type DeploymentJob = {
  display_name: string;
  publisher: string | null;
  architecture: string | null;
  installer_type: string | null;
  install_command: string | null;
  uninstall_command: string | null;
  install_scope: string | null;
  detection_rules: unknown;
  package_config: unknown;
};

function assembleDeploymentConfigFromJob(job: DeploymentJob, appSettings: unknown): DeploymentConfig {
  const packageConfig = job.package_config;
  const parsedAssignments = parsePackageAssignments(appSettings);
  const parsedCategories = parsePackageCategories(appSettings);
  const parsedRequirementRules = parseRequirementRules(packageConfig);
  const parsedRelationships = parseAppRelationships(appSettings);
  // Explicit per-app choice only. When the packaging job stored no migration
  // config, leave it undefined so the auto-update trigger falls back to the
  // user's current global carryOverAssignments setting at update time.
  const assignmentMigration = parseAssignmentMigration(appSettings);
  const allowAvailableUninstall = parseAllowAvailableUninstall(appSettings);
  const intuneDisplayName = isObject(packageConfig) ? packageConfig.intuneDisplayName : undefined;

  return {
    displayName: job.display_name,
    ...(isValidIntuneDisplayName(intuneDisplayName) ? { intuneDisplayName } : {}),
    sourceType: isObject(packageConfig) && packageConfig.sourceType === 'curated' ? 'curated' : undefined,
    curatedReleaseId: isObject(packageConfig) && typeof packageConfig.curatedReleaseId === 'string' ? packageConfig.curatedReleaseId : undefined,
    curatedSettingsMode: isObject(packageConfig) && ['tested-defaults', 'custom'].includes(String(packageConfig.curatedSettingsMode))
      ? packageConfig.curatedSettingsMode as 'tested-defaults' | 'custom' : undefined,
    publisher: job.publisher || 'Unknown Publisher',
    architecture: job.architecture || 'x64',
    installerType: job.installer_type || 'exe',
    installCommand: job.install_command || '',
    uninstallCommand: job.uninstall_command || '',
    installScope: job.install_scope || 'system',
    detectionRules: parseDetectionRules(job.detection_rules),
    assignments: parsedAssignments,
    ...(isObject(appSettings) && appSettings.assignmentsSource === 'settings'
      ? { assignmentsSource: 'settings' as const } : {}),
    categories: parsedCategories,
    requirementRules: parsedRequirementRules,
    relationships: parsedRelationships.length > 0 ? parsedRelationships : undefined,
    psadtConfig: parsePsadtConfig(packageConfig),
    forceCreateNewApp: true,
    ...(allowAvailableUninstall !== undefined ? { allowAvailableUninstall } : {}),
    assignmentMigration,
  };
}

const readError = { status: 'read_error', message: 'Could not load deployment settings. Try again.' } as const;

async function buildFromUpload(
  upload: UploadHistoryRecord,
  job: DeploymentJob,
  supabase: ReturnType<typeof createServerClient> | null,
  args: { userId: string; tenantId: string; wingetId: string; packagingJobId?: string; excludeContentUpdates?: boolean },
): Promise<BuildDeploymentConfigResult> {
  let appSettings = job.package_config;
  if (!args.packagingJobId && !args.excludeContentUpdates && isObject(appSettings) && appSettings.updateMode === 'sameApp') {
    // Content jobs omit retained settings at creation, but later edits can be saved on them.
    const deployed = upload.intune_app_id && await readDeployedApp(
      supabase, args.userId, args.tenantId, args.wingetId, upload.intune_app_id);
    if (deployed && isObject(deployed.package_config)) appSettings = deployed.package_config;
    else if (!Array.isArray(appSettings.assignments)) return { status: 'orphaned_job' };
  }
  return { status: 'ok', deploymentConfig: assembleDeploymentConfigFromJob(job, appSettings), originalUploadHistoryId: upload.id };
}

// Policy selection uses the newest standard upload across names. Preview only
// the upload branch: catalog fallback always produces a null link. Propagate
// lookup failures so the portal never turns an outage into redeployment advice.
export async function canRelinkFromDeployment(
  source: ReturnType<typeof createServerClient> | DatabaseAdapter,
  userId: string, tenantId: string, wingetId: string,
): Promise<boolean> {
  const args = { userId, tenantId, wingetId };
  if ('uploadHistory' in source) {
    const upload = await source.uploadHistory.getLatest(userId, tenantId, wingetId);
    if (!upload?.packaging_job_id) return false;
    const job = await source.jobs.getById(upload.packaging_job_id);
    if (!job || job.user_id !== userId || job.tenant_id !== tenantId || job.winget_id !== wingetId) return false;
    const built = await buildFromUpload(upload, job, null, args);
    return built.status === 'ok' && !!built.originalUploadHistoryId;
  }

  const upload = await getLatestSupabaseUpload(source, userId, tenantId, wingetId);
  if (!upload?.packaging_job_id) return false;
  const { data: job, error } = await source.from('packaging_jobs')
    .select('display_name,publisher,architecture,installer_type,install_command,uninstall_command,install_scope,detection_rules,package_config')
    .eq('id', upload.packaging_job_id).eq('user_id', userId).eq('tenant_id', tenantId).eq('winget_id', wingetId)
    .maybeSingle();
  if (error) throw error;
  if (!job) return false;
  const built = await buildFromUpload(upload, job, source, args);
  return built.status === 'ok' && !!built.originalUploadHistoryId;
}

/**
 * Orchestrator: build a deployment config for an app, replicating the
 * trigger route's "no policy yet" branch.
 */
export async function buildDeploymentConfigForApp(
  supabase: ReturnType<typeof createServerClient>,
  args: {
    userId: string;
    tenantId: string;
    wingetId: string;
    latestVersion: string;
    packagingJobId?: string;
    excludeContentUpdates?: boolean;
  }
): Promise<BuildDeploymentConfigResult> {
  const { userId, tenantId, wingetId, latestVersion, packagingJobId } = args;

  try {
    const uploadHistory = await getLatestSupabaseUpload(supabase, userId, tenantId, wingetId,
      packagingJobId ? { packagingJobId } : { excludeContentUpdates: args.excludeContentUpdates });
    if (uploadHistory?.packaging_job_id) {
      const { data: job, error } = await supabase.from('packaging_jobs').select('*')
        .eq('id', uploadHistory.packaging_job_id).maybeSingle();
      if (error) return readError;
      if (!job) return { status: 'orphaned_job' };
      return await buildFromUpload(uploadHistory, job, supabase, args);
    }
  } catch {
    return readError;
  }

  if (packagingJobId) return { status: 'unavailable' };

  // No prior deployment: build config from curated catalog data
  return buildCatalogConfig(wingetId, latestVersion);
}

/**
 * Adapter-backed variant of buildDeploymentConfigForApp. The self-hosted SQLite
 * adapter has no Supabase client, so it reads the same prior deployment through
 * the DatabaseAdapter interface and assembles an identical config.
 */
export async function buildDeploymentConfigFromAdapter(
  db: DatabaseAdapter,
  args: {
    userId: string;
    tenantId: string;
    wingetId: string;
    latestVersion: string;
    packagingJobId?: string;
  }
): Promise<BuildDeploymentConfigResult> {
  const { userId, tenantId, wingetId, latestVersion, packagingJobId } = args;

  try {
    const uploadHistory = await db.uploadHistory.getLatest(userId, tenantId, wingetId,
      packagingJobId ? { packagingJobId } : undefined);
    if (uploadHistory?.packaging_job_id) {
      const job = await db.jobs.getById(uploadHistory.packaging_job_id);
      if (!job) return { status: 'orphaned_job' };
      return await buildFromUpload(uploadHistory, job, null, args);
    }
  } catch {
    return readError;
  }

  if (packagingJobId) return { status: 'unavailable' };

  return buildCatalogConfig(wingetId, latestVersion);
}
