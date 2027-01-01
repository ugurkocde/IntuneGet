/**
 * Self-hosted auto-update path.
 *
 * The hosted service drives auto-updates from a Vercel cron that talks to
 * Supabase and dispatches packaging. A self-hosted SQLite deployment has no
 * Supabase and (by default) a local packager, so this module provides the same
 * outcome through the database adapter:
 *
 *   1. runSqliteUpdateCheck compares every recorded deployment with the catalog
 *      latest version, stores the results, and triggers enabled auto_update
 *      policies.
 *   2. triggerSqliteAutoUpdate applies the same safety gates as the hosted
 *      trigger and creates a queued packaging job that the local packager picks
 *      up.
 *
 * It intentionally skips the hosted-only steps: hosted QA demand (jobs go
 * straight to queued), tenant consent checks, notifications, and GitHub Actions
 * dispatch. Those remain hosted behaviour.
 */

import { isDeepStrictEqual } from 'node:util';
import { ACTIVE_DEPLOYMENT_STATUSES } from '@/lib/deployment-status-groups';
import { SOURCE_CHECK_CANCELLED, SOURCE_CHECK_ERROR } from '@/lib/auto-update/source-check';
import { localRemoved, resetLocalPolicy } from '@/lib/db/stop-tracking';
import { unityHubUpdateSkip } from '@/lib/unity-hub-msix';
import { repairSavedSettings, savedSettingsUnverified } from './repair-saved-settings';
import type { DatabaseAdapter, UploadHistoryRecord } from '@/lib/db/types';
import { findPendingApprovalBlocks } from '@/lib/intune-approval-guard';
import type { Json } from '@/types/database';
import type { DetectionRule } from '@/types/intune';
import { reconcileManagedMarkerDetectionRules } from '@/lib/registry-marker';
import { applyApplicationPackagingAdapter, hasReviewedInstallerScope, resolveApplicationInstallScope } from '@/lib/packaging-adapters';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import { refreshUpdateOnlyRequirementRules, removeUpdateOnlyRequirementRules } from '@/lib/requirement-rules';
import { resolveUninstallDetection } from '@/lib/uninstall-detection';
import { splitAssignments } from '@/lib/split-app';
import { companionHeld, companionRetryDue, companionRetryVersion, companionInProgress, companionActive } from './companion-retry';
import { companionAlreadyDeployed, companionUpdatePackageConfig } from './update-only-companion';
import { deferDependencyUpdate, remapDependencyRelationships } from './dependency-relationships';
import { retryPendingDependencyRewires } from './parent-dependency-rewire';
import { parseAssignmentMigration, parsePackageAssignments } from '@/lib/update-policies/build-deployment-config';
import { logAllowAvailableUninstallDecision } from '@/lib/allow-available-uninstall';
import { isX64Architecture, parseX64OnlyFromRecord } from '@/lib/x64-only';
import type { UpdateCatalog } from '@/lib/catalog/types';
import { getCatalogSource } from '@/lib/catalog';
import { needsCatalogDescription, resolveCatalogDescriptions, resolveDescription } from '@/lib/catalog-description';
import { compareVersions } from '@/lib/version-compare';
import { getLatestInstallerInfo } from '@/lib/auto-update/trigger';
import { isCuratedPackageId } from '@/lib/curated-catalog/core.mjs';
import { assertCuratedInstaller } from '@/lib/curated-catalog/server';
import { buildCuratedCartItem } from '@/lib/curated-catalog/package';
import { assertCuratedLicenceAccepted, CuratedLicenceError } from '@/lib/curated-catalog/licence';
import type { CuratedLicenceAcceptanceSnapshot } from '@/lib/curated-catalog/types';
import {
  DEFAULT_SAFETY_CONFIG,
  canAutoUpdate,
  autoUpdateScopeReason,
  classifyUpdateType,
  shouldSkipUpdate,
  type AppUpdatePolicy,
  type DeploymentConfig,
  type TriggerUpdateResponse,
} from '@/types/update-policies';

export interface SqliteUpdateInfo {
  sourceType?: 'curated';
  curatedReleaseId?: string;
  wingetId: string;
  currentVersion: string;
  latestVersion: string;
  currentIntuneAppId: string | null;
  displayName: string;
  installerUrl: string;
  installerSha256: string;
  installerType: string;
  productCode?: string;
  appsAndFeaturesEntries?: import('@/types/winget').AppsAndFeaturesEntry[];
  installCommand: string;
  uninstallCommand: string;
  detectionRules?: DetectionRule[];
  installScope: string | null;
  nestedInstallerType?: string;
  nestedInstallerPath?: string;
  installerSuccessCodes?: Array<string | number>;
}

export interface SqliteTriggerResult {
  success: boolean;
  skipped?: boolean;
  skipReason?: string;
  code?: TriggerUpdateResponse['results'][number]['code'];
  error?: string;
  packagingJobId?: string;
  companionPackagingJobId?: string;
  historyId?: string;
}

export interface SqliteUpdateCheckSummary {
  available: number;
  triggered: number;
  skipped: number;
  errors: number;
  catalogErrors?: string[];
}

function isMajorBump(current: string, latest: string): boolean {
  const currentMajor = Number.parseInt(current.split('.')[0] ?? '', 10);
  const latestMajor = Number.parseInt(latest.split('.')[0] ?? '', 10);
  return Number.isFinite(currentMajor) && Number.isFinite(latestMajor) && latestMajor > currentMajor;
}

async function checkRateLimits(
  db: DatabaseAdapter,
  policy: AppUpdatePolicy
): Promise<{ allowed: boolean; reason?: string }> {
  const { rateLimits } = DEFAULT_SAFETY_CONFIG;
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();

  const policies = await db.updatePolicies.listAll();

  const tenantPolicyIds = policies.filter((entry) => entry.tenant_id === policy.tenant_id).map((entry) => entry.id);
  if (tenantPolicyIds.length > 0) {
    const tenantCount = await db.autoUpdateHistory.countForPolicies(tenantPolicyIds, oneHourAgo, 'completed');
    if (tenantCount >= rateLimits.maxUpdatesPerTenant) {
      return {
        allowed: false,
        reason: `Rate limit exceeded: ${rateLimits.maxUpdatesPerTenant} updates per tenant per hour`,
      };
    }
  }

  const userPolicyIds = policies.filter((entry) => entry.user_id === policy.user_id).map((entry) => entry.id);
  if (userPolicyIds.length > 0) {
    const userCount = await db.autoUpdateHistory.countForPolicies(userPolicyIds, oneHourAgo);
    if (userCount >= rateLimits.maxUpdatesPerHour) {
      return {
        allowed: false,
        reason: `Rate limit exceeded: ${rateLimits.maxUpdatesPerHour} updates per hour`,
      };
    }
  }

  const cooldownSince = new Date(Date.now() - rateLimits.cooldownMinutes * 60 * 1000).toISOString();
  const recent = await db.autoUpdateHistory.countForPolicies([policy.id], cooldownSince);
  if (recent > 0) {
    return {
      allowed: false,
      reason: `Cooldown period: wait ${rateLimits.cooldownMinutes} minutes between updates`,
    };
  }

  return { allowed: true };
}

/**
 * Apply the safety gates and create a queued packaging job for an update.
 */
export async function triggerSqliteAutoUpdate(
  db: DatabaseAdapter,
  policy: AppUpdatePolicy,
  updateInfo: SqliteUpdateInfo,
  options?: {
    retryStandardJobId?: string;
    skipRateLimits?: boolean;
    skipPriorDeploymentCheck?: boolean;
    bypassUpdateScope?: boolean;
    /**
     * Catalog descriptions already resolved for this pass (runSqliteUpdateCheck
     * does one lookup under one deadline). A miss in the map uses the generic
     * text with no further lookup; without the map the job looks its own up.
     */
    catalogDescriptions?: ReadonlyMap<string, string>;
  }
): Promise<SqliteTriggerResult> {
  try {
    if (!canAutoUpdate(policy)) {
      return { success: false, skipped: true, skipReason: 'Policy does not allow auto-update or is disabled' };
    }

const scopeReason = !options?.bypassUpdateScope && autoUpdateScopeReason(policy.auto_update_scope, updateInfo.currentVersion, updateInfo.latestVersion);
    if (scopeReason) return { success: false, skipped: true, code: 'UPDATE_SCOPE_HELD', skipReason: scopeReason };

    let config = policy.deployment_config as DeploymentConfig | null;
    if (!config || config.pendingStandard) {
      return { success: false, error: 'No deployment configuration saved for this policy' };
    }
    const retryId = options?.retryStandardJobId;
    const deployed = config.updateOnlyCompanion?.deployedVersion;
    if (deployed && compareVersions(deployed, updateInfo.latestVersion) > 0) return companionHeld;

    if (!(await repairSavedSettings(null, policy, updateInfo.currentIntuneAppId))) {
      return savedSettingsUnverified;
    }
    config = policy.deployment_config!;
    const skip = unityHubUpdateSkip(updateInfo, config);
    if (skip) return skip;
    if (config.psadtConfig?.customDetection) {
      return { success: false, skipped: true, skipReason: customDetectionUpdateHold(updateInfo.latestVersion) };
    }
    let resolvedScope = updateInfo.installScope || config.installScope;
    // Older policies without settings keep administrator rules. Only a reviewed
    // scope can move an existing managed marker to the correct hive.
    if (config.psadtConfig?.uninstallRegistryDetection === true) {
      resolvedScope = resolveApplicationInstallScope(updateInfo.wingetId, resolvedScope);
      const detection = resolveUninstallDetection({
        ...updateInfo, architecture: config.architecture || 'x64', displayName: config.displayName || updateInfo.displayName,
        installScope: resolvedScope, sourceType: updateInfo.sourceType || config.sourceType,
        uninstallCommand: updateInfo.uninstallCommand || config.uninstallCommand,
      }, config.psadtConfig, updateInfo.latestVersion, updateInfo);
      if (detection.error) return { success: false, skipped: true, code: 'UNINSTALL_DETECTION_INVALID', skipReason: detection.error };
      const detectionRules = detection.rules;
      config = { ...config, detectionRules, psadtConfig: { ...config.psadtConfig, detectionRules } };
    } else if (config.psadtConfig && updateInfo.detectionRules) {
      // Change scope casing only together with the rules. Retained legacy
      // rules must keep the packager's original hive selection behavior.
      resolvedScope = resolvedScope?.toLowerCase();
      const detectionRules = reconcileManagedMarkerDetectionRules({
        detectionRules: updateInfo.detectionRules,
        wingetId: updateInfo.wingetId,
        version: updateInfo.latestVersion,
        installScope: resolvedScope,
        markerPath: config.psadtConfig.registryMarkerPath,
      });
      config = { ...config, detectionRules,
        psadtConfig: { ...config.psadtConfig, detectionRules } };
    } else if (!config.psadtConfig && config.detectionRules && hasReviewedInstallerScope(updateInfo.wingetId)) {
      resolvedScope = resolveApplicationInstallScope(updateInfo.wingetId, resolvedScope);
      config = { ...config, detectionRules: reconcileManagedMarkerDetectionRules({
        detectionRules: config.detectionRules,
        wingetId: updateInfo.wingetId,
        version: updateInfo.latestVersion,
        installScope: resolvedScope,
      }) };
    }
    let curatedLicenceAcceptance: CuratedLicenceAcceptanceSnapshot | null = null;
    let approvalIds = [updateInfo.wingetId];
    if (isCuratedPackageId(updateInfo.wingetId)) {
      const approved = assertCuratedInstaller({
        wingetId: updateInfo.wingetId, version: updateInfo.latestVersion,
        architecture: config.architecture, installScope: config.installScope,
        installerUrl: updateInfo.installerUrl, installerSha256: updateInfo.installerSha256,
        installerType: updateInfo.installerType, curatedReleaseId: updateInfo.curatedReleaseId,
      });
      approvalIds = [approved.app.packageId, updateInfo.wingetId];
      const item = buildCuratedCartItem(approved.app, approved.release);
      config = { ...config, ...item };
      updateInfo = { ...updateInfo, sourceType: 'curated', curatedReleaseId: approved.release.id,
        installCommand: item.installCommand, uninstallCommand: item.uninstallCommand };
      // Automatic updates never imply licence acceptance: skip until the
      // tenant accepts the current agreement version.
      try {
        curatedLicenceAcceptance = await assertCuratedLicenceAccepted(policy.tenant_id, approved.app.packageId, db);
      } catch (error) {
        if (!(error instanceof CuratedLicenceError)) throw error;
        return { success: false, skipped: true, skipReason: error.message, code: error.code };
      }
    }

    if (
      DEFAULT_SAFETY_CONFIG.requirePriorDeployment &&
      !options?.skipPriorDeploymentCheck &&
      !policy.original_upload_history_id
    ) {
      return { success: false, error: 'Auto-update requires a prior manual deployment' };
    }

    if (!options?.skipRateLimits) {
      const { sqliteDeployedConfig } = await import('@/lib/db/sqlite');
      if (sqliteDeployedConfig.hasUnknownResult(policy, updateInfo.latestVersion)) {
        return { success: false, skipped: true,
          skipReason: 'An earlier deployment may have published this version. Check Intune before redeploying.' };
      }
      const rateLimit = await checkRateLimits(db, policy);
      if (!rateLimit.allowed) {
        return { success: false, skipped: true, skipReason: rateLimit.reason };
      }
    }

    const approvalBlocks = await findPendingApprovalBlocks({ tenantId: policy.tenant_id,
      wingetIds: approvalIds }, { db });
    if (approvalBlocks.length) {
      return { success: false, skipped: true, code: approvalBlocks[0].code,
        skipReason: approvalBlocks[0].message };
    }

    let relationships: DeploymentConfig['relationships'];
    try {
      relationships = await remapDependencyRelationships(db.jobs, policy.tenant_id, config.relationships);
    } catch {
      return deferDependencyUpdate();
    }

    const historyId = retryId ? undefined : crypto.randomUUID();
    const updateType = classifyUpdateType(updateInfo.currentVersion, updateInfo.latestVersion);
    const sourceIntuneAppId = updateInfo.currentIntuneAppId || null;
    const architecture = config.architecture ?? 'x64';
    const x64Only = parseX64OnlyFromRecord(config, architecture) ||
      (isX64Architecture(architecture) && sourceIntuneAppId &&
        await db.jobs.hasX64OnlyDeployment(policy.tenant_id, sourceIntuneAppId));
    const savedAssignments = config.assignmentsSource === 'settings';
    const migration = savedAssignments ? undefined : parseAssignmentMigration(config);
    const requirementAssignments = savedAssignments || config.assignments?.length
      ? config.assignments ?? []
      : parsePackageAssignments({ assignedGroups: config.assignedGroups });
    const updateOnly = requirementAssignments.some((assignment) => assignment.intent === 'updateOnly');
    const autoSupersede = Boolean(sourceIntuneAppId);
    const explicitAllowAvailableUninstall =
      typeof config.allowAvailableUninstall === 'boolean' ? config.allowAvailableUninstall : undefined;
    logAllowAvailableUninstallDecision({
      policyId: policy.id,
      wingetId: updateInfo.wingetId,
      updateMode: 'auto_update',
      allowAvailableUninstall: explicitAllowAvailableUninstall ?? null,
      source: explicitAllowAvailableUninstall !== undefined ? 'explicit_config' : 'default_omitted',
      graphReadStatus: 'not_needed',
    });

    const companion = config.updateOnlyCompanion;
    const reuseCompanion = companionAlreadyDeployed(companion, updateInfo.latestVersion);
    const split = companion && splitAssignments(requirementAssignments, companion.assignments);
    const assignments = split?.standard ?? (updateOnly ? requirementAssignments : config.assignments ?? []);
    const jobData = {
      user_id: policy.user_id,
      tenant_id: policy.tenant_id,
      winget_id: updateInfo.wingetId,
      version: updateInfo.latestVersion,
      display_name: config.displayName || updateInfo.displayName,
      publisher: config.publisher || 'Unknown Publisher',
      architecture: config.architecture || 'x64',
      installer_type: updateInfo.installerType || config.installerType,
      installer_url: updateInfo.installerUrl,
      installer_sha256: updateInfo.installerSha256,
      install_command: updateInfo.installCommand || config.installCommand,
      uninstall_command: updateInfo.uninstallCommand || config.uninstallCommand,
      install_scope: resolvedScope,
      detection_rules: (config.detectionRules ?? []) as unknown as Json,
      package_config: {
        ...(config.intuneDisplayName ? { intuneDisplayName: config.intuneDisplayName } : {}),
        ...(reuseCompanion ? { separateUpdateOnlyApp: true } : {}),
        sourceType: updateInfo.sourceType || config.sourceType,
        curatedReleaseId: updateInfo.curatedReleaseId,
        curatedLicenceAcceptance: curatedLicenceAcceptance ?? undefined,
        assignments,
        ...(sourceIntuneAppId && migration?.carryOverAssignments && !assignments.length
          ? { assignmentsSource: 'carryOver' } : savedAssignments ? { assignmentsSource: 'settings' } : {}),
        categories: config.categories ?? [],
        assignedGroups: companion || savedAssignments ? undefined : config.assignedGroups,
        requirementRules: companion ? removeUpdateOnlyRequirementRules(config.requirementRules, updateInfo.productCode)
          : refreshUpdateOnlyRequirementRules(
          config.displayName || updateInfo.displayName,
          updateInfo.installerType || config.installerType,
          updateInfo.latestVersion,
          updateOnly,
          config.requirementRules,
          updateInfo.productCode,
          { wingetId: updateInfo.wingetId, uninstallCommand: updateInfo.uninstallCommand || config.uninstallCommand, installScope: resolvedScope }
        ),
        relationships,
        psadtConfig: applyApplicationPackagingAdapter(updateInfo.wingetId, config.psadtConfig ?? DEFAULT_PSADT_CONFIG),
        nestedInstallerType: updateInfo.nestedInstallerType,
        nestedInstallerPath: updateInfo.nestedInstallerPath,
        installerSuccessCodes: updateInfo.installerSuccessCodes,
        ...(explicitAllowAvailableUninstall !== undefined
          ? { allowAvailableUninstall: explicitAllowAvailableUninstall }
          : {}),
        ...(x64Only ? { x64Only: true } : {}),
        forceCreate: config.forceCreateNewApp !== false,
        sourceIntuneAppId,
        autoSupersede,
        supersedenceType: autoSupersede ? 'update' : undefined,
        assignmentMigration: {
          carryOverAssignments: Boolean(migration?.carryOverAssignments),
          // Copying an update must preserve the original assignments.
          removeAssignmentsFromPreviousApp: false,
        },
        // Same lookup and skip rules as the hosted trigger (#2163), so the local
        // packager sends the catalog text instead of the generic fallback.
        description: await resolveDescription(updateInfo.wingetId, config.description, {
          sourceType: updateInfo.sourceType || config.sourceType,
        }, options?.catalogDescriptions),
        notes: config.notes,
        autoUpdateHistoryId: historyId,
      },
      status: 'queued' as const,
      status_message: 'Auto-update queued for packaging',
      progress_percent: 0,
      is_auto_update: true,
      auto_update_policy_id: policy.id,
    };

    const { getDb, insertSqliteJob, insertSqliteHistory, sqliteDeployedConfig } = await import('@/lib/db/sqlite');
    const database = getDb();
    const version = updateInfo.latestVersion;
    // The shared retry decision is asynchronous. Only consume it if its inputs
    // are still identical under the write lock, including manual cancellations.
    const retryAttempts = retryId ? sqliteDeployedConfig.companionAttempts(policy, version) : undefined;
    if (retryId && (!companion || !split || reuseCompanion || !await companionRetryDue(null, policy, version))) {
      return companionHeld;
    }

    return database.transaction((): SqliteTriggerResult => {
      const changed = { success: false, skipped: true, code: 'POLICY_CHANGED' as const, skipReason: 'The policy changed. Try again.' };
      const current = database.prepare(`SELECT 1 FROM app_update_policies
        WHERE id = ? AND user_id = ? AND tenant_id = ? AND winget_id = ? AND updated_at = ?
          AND is_enabled = 1 AND policy_type = 'auto_update' AND consecutive_failures = ?
          AND last_auto_update_version IS ? AND last_auto_update_at IS ?`)
        .get(policy.id, policy.user_id, policy.tenant_id, policy.winget_id, policy.updated_at,
          policy.consecutive_failures, policy.last_auto_update_version, policy.last_auto_update_at);
      if (!current) return changed;
      if (!options?.skipRateLimits && sqliteDeployedConfig.hasUnknownResult(policy, version)) {
        return { success: false, skipped: true,
          skipReason: 'An earlier deployment may have published this version. Check Intune before redeploying.' };
      }

      if (companion) {
        const attempts = sqliteDeployedConfig.companionAttempts(policy, version);
        if (companionInProgress(attempts)) return companionActive;
        if (retryId && !isDeepStrictEqual(attempts, retryAttempts)) return companionHeld;
      }
      const active = database.prepare(`SELECT 1 FROM packaging_jobs
        WHERE auto_update_policy_id = ? AND version = ? AND archived_at IS NULL AND cancelled_at IS NULL
          AND status IN (${ACTIVE_DEPLOYMENT_STATUSES.map(() => '?').join(',')}) LIMIT 1`)
        .get(policy.id, version, ...ACTIVE_DEPLOYMENT_STATUSES);
      if (active) return { success: false, skipped: true, code: 'UPDATE_IN_PROGRESS',
        skipReason: 'This version is already in progress. Check Deployments for its status.' };

      const now = new Date().toISOString();
      const updatedAt = new Date(Math.max(Date.now(), Date.parse(policy.updated_at) + 1)).toISOString();
      const packagingJobId = retryId ?? insertSqliteJob({ ...jobData, package_config: jobData.package_config as unknown as Json });
      const companionPackagingJobId = companion && split && !reuseCompanion ? insertSqliteJob({
        ...jobData,
        package_config: companionUpdatePackageConfig(jobData.package_config, { ...companion, assignments: split.companion }, packagingJobId, {
          displayName: jobData.display_name, installerType: jobData.installer_type,
          wingetId: jobData.winget_id, uninstallCommand: jobData.uninstall_command, installScope: jobData.install_scope,
          version: jobData.version, productCode: updateInfo.productCode, supersede: true,
        }) as unknown as Json,
      }) : undefined;

      let removed: boolean | undefined = false;
      if (sourceIntuneAppId) {
        try {
          removed = localRemoved(database, policy.user_id, policy.tenant_id, sourceIntuneAppId);
        } catch {
          removed = undefined;
        }
      }
      if (historyId) insertSqliteHistory({
        id: historyId, policy_id: policy.id, packaging_job_id: packagingJobId,
        from_version: updateInfo.currentVersion, to_version: version, update_type: updateType,
        triggered_at: now, status: removed === false ? 'packaging' : 'cancelled',
        completed_at: removed === false ? null : now,
        error_message: removed === undefined ? SOURCE_CHECK_CANCELLED : null,
      });
      if (removed !== false) {
        const cancel = database.prepare(`UPDATE packaging_jobs SET status = 'cancelled', cancelled_at = ?, error_code = ?
          WHERE id = ? AND status = 'queued'`);
        for (const id of [retryId ? undefined : packagingJobId, companionPackagingJobId]) {
          if (id && !cancel.run(now, removed ? null : SOURCE_CHECK_ERROR, id).changes) throw new Error('Job cancellation failed');
        }
        if (!removed) return savedSettingsUnverified;
        resetLocalPolicy(database, policy);
        return changed;
      }

      const claim = database.prepare(`UPDATE app_update_policies SET last_auto_update_at = ?,
        last_auto_update_version = ?, updated_at = ? WHERE id = ? AND updated_at = ?`)
        .run(now, retryId ? policy.last_auto_update_version : version, updatedAt, policy.id, policy.updated_at);
      if (!claim.changes) throw new Error('Policy changed during admission');
      if (retryId) return { success: true, companionPackagingJobId };
      return { success: true, packagingJobId, historyId, ...(companionPackagingJobId ? { companionPackagingJobId } : {}) };
    }).immediate();
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

/**
 * Compare every recorded deployment with the catalog latest version, store the
 * results, and trigger enabled auto_update policies.
 */
export async function runSqliteUpdateCheck(
  db: DatabaseAdapter,
  options?: { userId?: string; now?: Date }
): Promise<SqliteUpdateCheckSummary> {
  if (!options?.userId) await retryPendingDependencyRewires(db);

  const catalog = getCatalogSource();
  if (!db.uploadHistory.listForUpdateCheck) throw new Error('Complete deployment inventory unavailable');
  const deployments = await db.uploadHistory.listForUpdateCheck(options?.userId);
  const now = options?.now ?? new Date();
  const nowIso = now.toISOString();

  // Match hosted version precedence, breaking ties by deployment time. Keep
  // differently named deployments (e.g. separate rollout groups) independent.
  const newest = new Map<string, UploadHistoryRecord>();
  const deploymentKeys = new Map<string, string>();
  for (const deployment of deployments) {
    const key = JSON.stringify([deployment.user_id, deployment.intune_tenant_id ?? '',
      deployment.winget_id, deployment.deployment_name.trim()]);
    deploymentKeys.set(deployment.id, key);
    const previous = newest.get(key);
    if (!previous || compareVersions(deployment.version, previous.version) > 0) newest.set(key, deployment);
  }

  const wingetIds = [...new Set([...newest.values()].map((deployment) => deployment.winget_id))];
  const catalogFor = (id: string): UpdateCatalog => isCuratedPackageId(id) ? 'curated' : 'WinGet';
  const unavailable = new Set<UpdateCatalog>();
  // The scoped inventory can exceed both the SQLite variable limit and
  // a hosted catalog's URL limit. Fail closed per catalog on a partial scan.
  const latestVersionByWinget = new Map<string, string>();
  for (let offset = 0; offset < wingetIds.length; offset += 40) {
    const ids = wingetIds.slice(offset, offset + 40);
    try {
      const apps = await catalog.getAppsByWingetIds(ids, name => unavailable.add(name));
      for (const app of apps) {
        if (app.latest_version) latestVersionByWinget.set(app.winget_id, app.latest_version);
      }
    } catch {
      for (const id of ids) unavailable.add(catalogFor(id));
    }
  }
  for (const id of wingetIds) if (unavailable.has(catalogFor(id))) latestVersionByWinget.delete(id);
  const catalogErrors = [...unavailable].map(name => `The ${name} catalog was unavailable.`);
  if (catalogErrors.length) console.warn('[check-updates]', catalogErrors.join(' '));
  if (unavailable.size && wingetIds.every(id => unavailable.has(catalogFor(id)))) {
    return { available: 0, triggered: 0, skipped: 0, errors: 0, catalogErrors };
  }


  const keepByScope = new Map<string, Array<{ wingetId: string; intuneAppId: string }>>();
  const allScopes = new Set<string>();
  let available = 0;

  // Fetch policies once: they both drive triggering and mark scopes that must
  // be cleaned even when their app is no longer deployed.
  const policies = options?.userId
    ? await db.updatePolicies.list(options.userId)
    : await db.updatePolicies.listAll();
  for (const policy of policies) {
    // A user-scoped check (the on-demand refresh) must never clean another
    // user's scopes, so only their own policies seed the cleanup set.
    if (options?.userId && policy.user_id !== options.userId) continue;
    allScopes.add(`${policy.user_id}|${policy.tenant_id}`);
  }

  for (const deployment of newest.values()) {
    const tenantId = deployment.intune_tenant_id ?? '';
    const scopeKey = `${deployment.user_id}|${tenantId}`;
    allScopes.add(scopeKey);

    const latestVersion = latestVersionByWinget.get(deployment.winget_id);
    if (!latestVersion) continue;
    if (compareVersions(deployment.version, latestVersion) >= 0) continue;

    await db.updateCheckResults.upsert({
      user_id: deployment.user_id,
      tenant_id: tenantId,
      winget_id: deployment.winget_id,
      intune_app_id: deployment.intune_app_id,
      display_name: deployment.display_name,
      current_version: deployment.version,
      latest_version: latestVersion,
      is_critical: isMajorBump(deployment.version, latestVersion),
      is_managed: true,
      detected_at: nowIso,
      updated_at: nowIso,
    });
    available += 1;

    const keep = keepByScope.get(scopeKey) ?? [];
    keep.push({ wingetId: deployment.winget_id, intuneAppId: deployment.intune_app_id });
    keepByScope.set(scopeKey, keep);
  }

  // Clean every known scope. A scope whose apps are all up to date gets an empty
  // keep list, so its previously detected updates are removed.
  for (const scopeKey of allScopes) {
    const [userId, tenantId] = scopeKey.split('|');
    const keep = keepByScope.get(scopeKey) ?? [];
    if (unavailable.size) {
      // Keep dismissed results too when their catalog could not be checked.
      const stored = await db.updateCheckResults.list(userId, { tenantId, includeDismissed: true });
      for (const row of stored) {
        if (row.tenant_id === tenantId && unavailable.has(catalogFor(row.winget_id))) {
          keep.push({ wingetId: row.winget_id, intuneAppId: row.intune_app_id });
        }
      }
    }
    await db.updateCheckResults.deleteMissing(userId, tenantId, keep);
  }

  let triggered = 0;
  let skipped = 0;
  let errors = 0;

  // Select the policies that will trigger first, so the catalog descriptions
  // they still need are resolved once for the whole pass (#2163): every distinct
  // id in parallel under one shared deadline, not one deadline per job. A stalled
  // catalog then costs the pass one deadline; ids that have not answered keep
  // the generic text.
  const due: Array<{ policy: AppUpdatePolicy; deployment: UploadHistoryRecord; latestVersion: string; retryFrom?: string }> = [];
  for (const policy of policies) {
    if (options?.userId && policy.user_id !== options.userId) continue;
    if (!canAutoUpdate(policy)) continue;

    const latestVersion = latestVersionByWinget.get(policy.winget_id);
    if (!latestVersion) continue;
    // Replay leaves an edited policy untouched. Reconcile its identity before
    // deciding whether to retry a companion or reuse it for a standard retry.
    if (policy.deployment_config?.updateOnlyCompanion) {
      try {
        const { sqliteDeployedConfig } = await import('@/lib/db/sqlite');
        if (!sqliteDeployedConfig.refreshCompanion(policy)) {
          skipped += 1;
          continue;
        }
      } catch {
        errors += 1;
        continue;
      }
    }
    const retryFrom = companionRetryVersion(policy, latestVersion);
    if (!retryFrom && policy.last_auto_update_version === latestVersion) continue;
    if (shouldSkipUpdate(policy, latestVersion)) continue;

    // Use the last upload to identify the policy's deployment, then use the
    // same winning version as detection. An older version may have finished last.
    const lastUpload = await db.uploadHistory.getLatest(policy.user_id, policy.tenant_id, policy.winget_id, {
      intuneDisplayName: policy.deployment_config?.intuneDisplayName ?? null,
    });
    const key = lastUpload && deploymentKeys.get(lastUpload.id);
    const deployment = key && newest.get(key);
    if (!deployment) continue;
    if (retryFrom && deployment.packaging_job_id && compareVersions(deployment.version, latestVersion) === 0) {
      if (!autoUpdateScopeReason(policy.auto_update_scope, retryFrom, latestVersion)) {
        due.push({ policy, deployment, latestVersion, retryFrom });
      }
      continue;
    }
    if (policy.last_auto_update_version === latestVersion) continue;
    if (autoUpdateScopeReason(policy.auto_update_scope, deployment.version, latestVersion)) {
      skipped += 1;
      continue;
    }
    // Only act when the deployed version is actually behind the catalog.
    if (compareVersions(deployment.version, latestVersion) >= 0) continue;
    due.push({ policy, deployment, latestVersion });
  }

  const catalogDescriptions = await resolveCatalogDescriptions(
    due.flatMap(({ policy }) => {
      const config = policy.deployment_config as DeploymentConfig | null;
      return needsCatalogDescription(config?.description, {
        sourceType: config?.sourceType,
        wingetId: policy.winget_id,
      })
        ? [policy.winget_id]
        : [];
    })
  );

  for (const { policy, deployment, latestVersion, retryFrom } of due) {
    const config = policy.deployment_config as DeploymentConfig | null;
    const resolution = await getLatestInstallerInfo(
      null as never,
      policy.winget_id,
      config?.architecture,
      config?.installScope
    );
    if (!resolution.ok || (retryFrom && resolution.info.latestVersion !== latestVersion)) {
      skipped += 1;
      continue;
    }

    const result = await triggerSqliteAutoUpdate(db, policy, {
      sourceType: resolution.info.sourceType,
      curatedReleaseId: resolution.info.curatedReleaseId,
      wingetId: policy.winget_id,
      currentVersion: retryFrom ?? deployment.version,
      latestVersion: resolution.info.latestVersion,
      currentIntuneAppId: deployment.intune_app_id,
      displayName: resolution.info.displayName,
      installerUrl: resolution.info.installerUrl,
      installerSha256: resolution.info.installerSha256,
      installerType: resolution.info.installerType,
      productCode: resolution.info.productCode,
      appsAndFeaturesEntries: resolution.info.appsAndFeaturesEntries,
      installCommand: resolution.info.installCommand ?? '',
      uninstallCommand: resolution.info.uninstallCommand ?? '',
      detectionRules: resolution.info.detectionRules,
      installScope: resolution.info.installScope ?? null,
      nestedInstallerType: resolution.info.nestedInstallerType,
      nestedInstallerPath: resolution.info.nestedInstallerPath,
      installerSuccessCodes: resolution.info.installerSuccessCodes,
    }, { catalogDescriptions, retryStandardJobId: retryFrom ? deployment.packaging_job_id! : undefined });

    if (result.success) triggered += 1;
    else if (result.skipped) {
      skipped += 1;
      if (result.code === 'UNINSTALL_DETECTION_INVALID') {
        console.warn(`[auto-update] ${policy.winget_id} skipped (${result.code})`);
      } else if (result.code === 'SAVED_SETTINGS_UNVERIFIED') {
        console.warn('[auto-update] Skipped update (SAVED_SETTINGS_UNVERIFIED)');
      } else if (result.code) console.warn(`[auto-update] ${policy.winget_id} skipped for tenant ${policy.tenant_id}: ${result.skipReason}`);
    } else errors += 1;
  }

  return { available, triggered, skipped, errors, catalogErrors: catalogErrors.length ? catalogErrors : undefined };
}
import { customDetectionUpdateHold } from '@/lib/custom-detection';
