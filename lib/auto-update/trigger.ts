/**
 * Auto-Update Trigger Service
 * Handles automated app update deployments based on configured policies
 */

import { COUNTABLE_HISTORY, OVERLAPPING_UPDATE, POLICY_CHANGED_CANCELLED, SOURCE_CHECK_CANCELLED, SOURCE_CHECK_ERROR } from '@/lib/auto-update/source-check';
import { isRemoved, resetPolicy } from '@/lib/db/stop-tracking';
import { createHash } from 'node:crypto';
import { databaseErrorCode, databaseErrorText, databaseOperationError } from '@/lib/db/error-log';
import { findDeploymentLink } from './deployment-link';
import { compareVersions } from '@/lib/version-compare';
import { unityHubUpdateSkip } from '@/lib/unity-hub-msix';
import { repairSavedSettings, savedSettingsUnverified } from './repair-saved-settings';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { ACTIVE_DEPLOYMENT_STATUSES } from '@/lib/deployment-status-groups';
import { notifyAutoUpdatePaused } from '@/lib/notification-service';
import { supabaseDb } from '@/lib/db/supabase-adapter';
import {
  AppUpdatePolicy,
  DeploymentConfig,
  AutoUpdateSafetyConfig,
  DEFAULT_SAFETY_CONFIG,
  classifyUpdateType,
  canAutoUpdate,
  autoUpdateScopeReason,
} from '@/types/update-policies';
import type { IntuneAppCategorySelection, PackageAssignment } from '@/types/upload';
import { getCatalogSource } from '@/lib/catalog';
import { resolveDescription } from '@/lib/catalog-description';
import { CuratedCatalogError, isCuratedPackageId } from '@/lib/curated-catalog/core.mjs';
import { findCuratedApp } from '@/lib/curated-catalog/definitions';
import { assertCuratedInstaller, authorizeCuratedWorkflow, getApprovedCuratedRelease } from '@/lib/curated-catalog/server';
import { CuratedConfigVerificationError } from '@/lib/curated-catalog/custom-config';
import { buildCuratedCartItem, curatedWorkflowInput } from '@/lib/curated-catalog/package';
import { testedCuratedSettings } from '@/lib/curated-catalog/settings';
import { assertCuratedLicenceAccepted, CuratedLicenceError } from '@/lib/curated-catalog/licence';
import type { CuratedLicenceAcceptanceSnapshot } from '@/lib/curated-catalog/types';
import { normalizeInstallerSha256 } from '@/lib/qa/candidate';
import { ensureQaDemand, type QaDemandResult } from '@/lib/qa/demand';
import { knownUnavailableDisposition } from '@/lib/unsupported-dependency';
import { extractSilentSwitches } from '@/lib/msp/silent-switches';
import {
  generateDetectionRules,
  generateInstallCommand,
  generateUninstallCommand,
} from '@/lib/detection-rules';
import { refreshUpdateOnlyRequirementRules, removeUpdateOnlyRequirementRules } from '@/lib/requirement-rules';
import { resolveUninstallDetection } from '@/lib/uninstall-detection';
import { incompatibleInstaller, resolveUpdateInstallerScopes } from './installer-scope';
import { splitAssignments } from '@/lib/split-app';
import { companionHeld, companionRetryDue, companionBlock } from './companion-retry';
import { hasUnknownWorkflowResult } from './resume-guard';
import { companionAlreadyDeployed, companionUpdatePackageConfig } from './update-only-companion';
import { deferDependencyUpdate, remapDependencyRelationships } from './dependency-relationships';
import { normalizeInstaller } from '@/lib/manifest-api';
import { upgradeLegacyPackageDefaults } from '@/lib/update-policies/upgrade-legacy-package-defaults';
import {
  applyApplicationPackagingAdapter,
  resolveApplicationInstallScope,
} from '@/lib/packaging-adapters';
import type { NormalizedInstaller, WingetInstaller, WingetScope } from '@/types/winget';
import { DEFAULT_PSADT_CONFIG, type DetectionRule } from '@/types/psadt';
import { QA_PRIORITY_AUTO_UPDATE_CUSTOMER } from '@/lib/qa/constants';
import { findPendingApprovalBlocks } from '@/lib/intune-approval-guard';
import { getServicePrincipalTokenResult } from '@/lib/intune/graph-client';
import type { AppTokenError } from '@/lib/azure-app-credential';
import { readWin32AllowAvailableUninstall } from '@/lib/intune-api';
import { getFeatureFlags } from '@/lib/features';
import { isX64Architecture, parseX64OnlyFromRecord } from '@/lib/x64-only';
import {
  isHostedAllowAvailableUninstallEnabled,
  isValidUuid,
  logAllowAvailableUninstallDecision,
  parseAllowAvailableUninstallFromRecord,
  type AllowAvailableUninstallGraphReadStatus,
  type AllowAvailableUninstallSource,
} from '@/lib/allow-available-uninstall';

// The tracking trigger advances last_auto_update_at in the same transaction
// as the standard insert. Concurrent callers of the same update must
// compete for one primary key, including manual requests that bypass QA resume.
function standardJobId(policy: AppUpdatePolicy, version: string) {
  // A settings edit cannot start a second generation. Relinking an app after
  // tracking was stopped has a new source even if the previous timestamp was cleared.
  const attempt = policy.last_auto_update_at ?? `initial:${policy.original_upload_history_id ?? 'unlinked'}`;
  const bytes = createHash('sha256').update(JSON.stringify(['split-standard', policy.id, version, attempt])).digest();
  // RFC 9562 UUIDv8 with an application-defined payload.
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

interface TriggerResult {
  success: boolean;
  packagingJobId?: string;
  companionPackagingJobId?: string;
  historyId?: string;
  packageProfileSha256?: string;
  error?: string;
  logError?: string;
  tokenError?: AppTokenError;
  skipped?: boolean;
  skipReason?: string;
  code?:
    | 'POLICY_CHANGED'
    | 'SAVED_SETTINGS_UNVERIFIED'
    | 'UNINSTALL_DETECTION_INVALID'
    | 'INSTALLER_OVERRIDE_UNSUPPORTED'
    | 'ARCHITECTURE_UNAVAILABLE'
    | 'VERSION_UNAVAILABLE'
    | 'PACKAGE_UNAVAILABLE'
    | 'QA_FAILED_CURRENT_VERSION'
    | 'QA_NOT_PASSED_CURRENT_VERSION'
    | 'QA_SECURITY_FLAGGED_CURRENT_VERSION'
    | 'QA_PACKAGE_COMPATIBILITY_BLOCKED'
    | 'CURATED_RELEASE_UNAVAILABLE'
    | 'CURATED_CATALOG_EXPIRED'
    | 'CURATED_LICENCE_NOT_ACCEPTED'
    | 'CURATED_CONFIG_VERIFICATION_REQUIRED'
    | 'INTUNE_APPROVAL_PENDING'
    | 'CURATED_CONFIG_VERIFICATION_FAILED'
    | 'UPDATE_IN_PROGRESS'
    | 'UPDATE_SCOPE_HELD'
    | 'RATE_LIMIT_UNVERIFIED'
    | 'PSADT_BACKFILL_UNAVAILABLE'
    | 'INTUNE_SETTINGS_UNVERIFIED';
}

export interface UpdateInfo {
  sourceType?: 'curated';
  curatedReleaseId?: string;
  curatedLicenceAcceptance?: CuratedLicenceAcceptanceSnapshot;
  wingetId: string;
  currentVersion: string;
  latestVersion: string;
  displayName: string;
  installerUrl: string;
  installerSha256: string;
  installerType: string;
  productCode?: string;
  appsAndFeaturesEntries?: import('@/types/winget').AppsAndFeaturesEntry[];
  installCommand?: string;
  uninstallCommand?: string;
  detectionRules?: DetectionRule[];
  silentSwitches?: string;
  installerSuccessCodes?: number[];
  installScope?: WingetScope;
  nestedInstallerType?: string;
  nestedInstallerPath?: string;
  currentIntuneAppId?: string;
}

export type InstallerResolutionFailureReason =
  | 'curated_release_unavailable'
  | 'app_not_in_catalog'
  | 'version_record_missing'
  | 'installer_metadata_missing'
  | 'no_compatible_installer'
  | 'installer_url_missing'
  | 'installer_hash_invalid';

export interface InstallerResolutionFailure {
  reason: InstallerResolutionFailureReason;
  /** Human-readable, user-facing message with app/version/arch/scope context. */
  message: string;
}

export type InstallerResolutionResult =
  | { ok: true; info: UpdateInfo }
  | { ok: false; failure: InstallerResolutionFailure };

interface RateLimitCheck {
  allowed: boolean;
  reason?: string;
  logError?: string;
  retryAfterMinutes?: number;
  // Set when a read failed, so callers can report it instead of treating it
  // as an ordinary skip.
  code?: 'RATE_LIMIT_UNVERIFIED';
}

type RecentUpdateCount = { count: number } | { count: null; error: string; logError?: string };

function rateReadFailure(operation: string, error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return {
    error: `${operation}: ${readErrorMessage(error)}`,
    logError: error ? `${operation}: database error (code: ${databaseErrorCode(code)})` : undefined,
  };
}

function readErrorMessage(error: unknown): string {
  if (error && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return 'no data returned';
}

function buildCurrentVersionInstallCommand(installer: NormalizedInstaller): string {
  // The packager extracts arguments from this command and separately resolves
  // the nested payload path. Keep a command-shaped value for archive packages
  // so their nested installer's current silent switches are retained.
  if (installer.type === 'zip') {
    const nestedFileName = installer.nestedInstallerPath || 'installer.exe';
    return `"${nestedFileName}" ${installer.silentArgs || ''}`.trim();
  }

  return generateInstallCommand(installer, installer.scope || 'machine');
}

function normalizeAssignments(config: DeploymentConfig): PackageAssignment[] {
  if (Array.isArray(config.assignments) && (config.assignments.length > 0 || config.assignmentsSource === 'settings')) {
    return config.assignments;
  }

  if (!Array.isArray(config.assignedGroups) || config.assignedGroups.length === 0) {
    return [];
  }

  return config.assignedGroups
    .filter((group) => Boolean(group.groupId))
    .map((group) => ({
      type: 'group',
      groupId: group.groupId,
      groupName: group.groupName,
      intent: group.assignmentType,
    }));
}

function normalizeCategories(config: DeploymentConfig): IntuneAppCategorySelection[] {
  if (!Array.isArray(config.categories) || config.categories.length === 0) {
    return [];
  }

  const seen = new Set<string>();
  const normalized: IntuneAppCategorySelection[] = [];

  for (const category of config.categories) {
    if (!category || typeof category.id !== 'string' || category.id.length === 0) {
      continue;
    }
    if (!category.displayName || typeof category.displayName !== 'string') {
      continue;
    }
    if (seen.has(category.id)) {
      continue;
    }

    seen.add(category.id);
    normalized.push({
      id: category.id,
      displayName: category.displayName,
    });
  }

  return normalized;
}

// Rate limit reads: keyset page size for policy ids, and how many ids go into
// one `policy_id=in.(...)` count so the request stays inside URL limits.
const RATE_LIMIT_PAGE_SIZE = 1000;
const RATE_LIMIT_ID_CHUNK_SIZE = 100;

class PolicyChangedError extends Error {}
class UpdateAlreadyStartedError extends Error {}
class StaleAdmissionError extends PolicyChangedError {}

/**
 * Main service for triggering auto-updates
 */
export class AutoUpdateTrigger {
  private supabase: SupabaseClient;
  private safetyConfig: AutoUpdateSafetyConfig;
  // Per instance (one cron run or one request) rate limit state, so many
  // candidates in one run do not rescan the same policy lists. Policy ids
  // hardly change within a run, and a scope at its limit stays there for the
  // few minutes a run takes, because the counted window is one hour.
  private ratePolicyIds = new Map<string, string[]>();
  private rateLimitedScopes = new Map<string, RateLimitCheck>();

  constructor(
    supabaseUrl: string,
    supabaseServiceKey: string,
    safetyConfig: AutoUpdateSafetyConfig = DEFAULT_SAFETY_CONFIG
  ) {
    this.supabase = createClient(supabaseUrl, supabaseServiceKey);
    this.safetyConfig = safetyConfig;
  }

  /**
   * Trigger an auto-update for a specific policy
   */
  async triggerAutoUpdate(
    policy: AppUpdatePolicy,
    updateInfo: UpdateInfo,
    options?: {
      retryStandardJobId?: string;
      skipRateLimits?: boolean;
      skipPriorDeploymentCheck?: boolean;
      bypassUpdateScope?: boolean;
      admitViaQaResume?: boolean;
      assignmentMigrationOverride?: DeploymentConfig['assignmentMigration'];
      allowAvailableUninstallOverride?: boolean;
      /**
       * Catalog descriptions already resolved for this pass (the cron run does
       * one lookup under one deadline). Without it the job looks its own up.
       */
      catalogDescriptions?: ReadonlyMap<string, string>;
    }
  ): Promise<TriggerResult> {
    let historyId: string | undefined;
    try {
      // Safety check 1: Verify policy allows auto-update
      if (!canAutoUpdate(policy)) {
        return {
          success: false,
          skipped: true,
          skipReason: 'Policy does not allow auto-update or is disabled',
        };
      }

      if (policy.deployment_config?.updateOnlyCompanion) {
        try {
          await this.refreshCompanion(policy);
        } catch (error) {
          if (error instanceof PolicyChangedError) throw error;
          return { success: false, error: 'Could not verify earlier Update Only jobs.' };
        }
        if (options?.retryStandardJobId) {
          updateInfo = { ...updateInfo, currentVersion: policy.deployment_config.updateOnlyCompanion.deployedVersion };
        }
      }

      const scopeReason = !options?.bypassUpdateScope && autoUpdateScopeReason(policy.auto_update_scope, updateInfo.currentVersion, updateInfo.latestVersion);
      if (scopeReason) return { success: false, skipped: true, code: 'UPDATE_SCOPE_HELD', skipReason: scopeReason };

      // Safety check 2: Verify deployment config exists
      if (!policy.deployment_config || policy.deployment_config.pendingStandard) {
        return {
          success: false,
          error: 'No deployment configuration saved for this policy',
        };
      }

      // Custom detection belongs to the administrator and stays fixed until edited.
      if (policy.deployment_config.psadtConfig?.customDetection) {
        return { success: false, skipped: true, skipReason: customDetectionUpdateHold(updateInfo.latestVersion) };
      }

      // Safety check 3: Verify prior deployment exists (if required)
      if (this.safetyConfig.requirePriorDeployment && !options?.skipPriorDeploymentCheck && !policy.original_upload_history_id) {
        try {
          if (!await this.restoreDeploymentLink(policy, updateInfo)) {
            return { success: false, error: 'Auto-update requires a prior manual deployment' };
          }
        } catch (error) {
          if (error instanceof PolicyChangedError) throw error;
          const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
          console.warn('Could not verify previous deployment:', databaseErrorCode(code));
          return { success: false, skipped: true, skipReason: 'Could not verify the previous deployment. Try again shortly.' };
        }
      }

      // Safety check 4: Check rate limits (skipped for manual bulk triggers)
      if (!options?.skipRateLimits) {
        const rateLimitResult = await this.checkRateLimits(policy.user_id, policy.tenant_id, policy.id);
        if (!rateLimitResult.allowed) {
          return {
            success: false,
            skipped: true,
            skipReason: rateLimitResult.reason,
            logError: rateLimitResult.logError,
            code: rateLimitResult.code,
          };
        }
      }

      // Safety check 5: Verify tenant consent is still active
      if (this.safetyConfig.verifyConsentBeforeDeployment) {
        const consentValid = await this.verifyTenantConsent(policy.tenant_id);
        if (!consentValid) {
          return {
            success: false,
            error: 'Tenant consent is no longer active',
          };
        }
      }

      // Active jobs still count after a workflow run is linked.
      const active = `and(archived_at.is.null,cancelled_at.is.null,status.in.(${ACTIVE_DEPLOYMENT_STATUSES.join(',')}))`;
      const uncertain = 'and(github_run_id.is.null,callback_run_id.is.null,' +
        'or(error_code.in.(WORKFLOW_DISPATCH_UNCONFIRMED,WORKFLOW_DISPATCH_UNRECONCILED),error_details->>workflow_dispatch_unconfirmed_at.not.is.null))';
      const readError = 'Could not verify earlier updates. No update was started. Try again shortly.';
      try {
        // Only the confirmed manual bulk action bypasses scheduling limits.
        // Scheduled split jobs must also respect an unknown result on either half.
        if ((!options?.skipRateLimits || options.admitViaQaResume) &&
            await hasUnknownWorkflowResult(this.supabase, policy, updateInfo.latestVersion)) {
          return { success: false, skipped: true,
            skipReason: 'An earlier workflow may have deployed this version. Check Intune before redeploying.' };
        }
        const unavailable = !options?.skipRateLimits || options.admitViaQaResume
          ? ',and(status.eq.failed,error_code.eq.QA_RESULT_UNAVAILABLE)' : '';
        const { data: existing, error } = await this.supabase
          .from('packaging_jobs').select('status, archived_at, cancelled_at, error_code')
          .eq('auto_update_policy_id', policy.id).eq('user_id', policy.user_id)
          .eq('tenant_id', policy.tenant_id).eq('version', updateInfo.latestVersion)
          .or(`${active},${uncertain}${unavailable}`).limit(1).maybeSingle();
        if (error) return { success: false, error: readError };
        if (existing) {
          if (existing.error_code === 'QA_RESULT_UNAVAILABLE') {
            return { success: false, skipped: true,
              skipReason: 'The installation test for this version could not be confirmed. Choose a newer version in the app catalog.' };
          }
          if (!existing.archived_at && !existing.cancelled_at && ACTIVE_DEPLOYMENT_STATUSES.includes(existing.status)) {
            return { success: false, skipped: true, code: 'UPDATE_IN_PROGRESS',
              skipReason: `An update to version ${updateInfo.latestVersion} is already in progress. Check Deployments for its status.` };
          }
          return { success: false, skipped: true,
            skipReason: 'An earlier workflow dispatch for this version is unresolved. No new update was started.' };
        }
      } catch {
        return { success: false, error: readError };
      }

      const retryId = options?.retryStandardJobId;
      try {
        if (retryId && !await companionRetryDue(this.supabase, policy, updateInfo.latestVersion)) return companionHeld;
      } catch {
        return { success: false, error: 'Could not verify earlier Update Only jobs.' };
      }

      const curated = isCuratedPackageId(updateInfo.wingetId) || updateInfo.sourceType === 'curated'
        ? findCuratedApp(updateInfo.wingetId) : undefined;
      const approvalBlocks = await findPendingApprovalBlocks({ tenantId: policy.tenant_id,
        wingetIds: curated ? [curated.packageId, updateInfo.wingetId] : [updateInfo.wingetId] }, { db: supabaseDb });
      if (approvalBlocks.length) {
        return { success: false, skipped: true, code: approvalBlocks[0].code,
          skipReason: approvalBlocks[0].message };
      }

      if (!(await repairSavedSettings(this.supabase, policy, updateInfo.currentIntuneAppId))) {
        return savedSettingsUnverified;
      }
      // Backfill PSADT settings from the original deployment for policies
      // created before psadtConfig was stored on deployment_config
      if (!(await this.ensurePsadtConfig(policy))) {
        return {
          success: false,
          skipped: true,
          code: 'PSADT_BACKFILL_UNAVAILABLE',
          skipReason: 'IntuneGet could not load the original deployment settings for this policy. The update was not started. Try again shortly.',
        };
      }
      if (policy.deployment_config.psadtConfig?.customDetection) {
        return { success: false, skipped: true, skipReason: customDetectionUpdateHold(updateInfo.latestVersion) };
      }

      const skip = unityHubUpdateSkip(updateInfo, policy.deployment_config);
      if (skip) return skip;

      // Policies created by older IntuneGet releases can contain generated
      // defaults that were never valid at runtime (for example an MSI
      // {PRODUCT_CODE} token and a guessed installation folder). Upgrade only
      // those exact legacy shapes before QA so the same corrected profile is
      // later used by both GitHub Actions and the self-hosted packager.
      await this.ensureCurrentPackageDefaults(policy, updateInfo);

      const storedDeploymentConfig = policy.deployment_config as DeploymentConfig;
      const effectiveInstallScope = resolveApplicationInstallScope(
        updateInfo.wingetId,
        storedDeploymentConfig.installScope || updateInfo.installScope
      );
      updateInfo = { ...updateInfo, installScope: effectiveInstallScope };
      let psadtConfig = storedDeploymentConfig.psadtConfig || DEFAULT_PSADT_CONFIG;
      if (psadtConfig.uninstallRegistryDetection === true) {
        const detection = resolveUninstallDetection({
          ...updateInfo, architecture: storedDeploymentConfig.architecture || 'x64', displayName: storedDeploymentConfig.displayName || updateInfo.displayName,
          installScope: effectiveInstallScope, sourceType: updateInfo.sourceType || storedDeploymentConfig.sourceType,
          uninstallCommand: updateInfo.uninstallCommand || storedDeploymentConfig.uninstallCommand,
        }, psadtConfig, updateInfo.latestVersion, updateInfo);
        if (detection.error) return { success: false, skipped: true, code: 'UNINSTALL_DETECTION_INVALID', skipReason: detection.error };
        const detectionRules = detection.rules;
        updateInfo.detectionRules = detectionRules;
        psadtConfig = { ...psadtConfig, detectionRules };
      }
      let deploymentConfig: DeploymentConfig = {
        ...storedDeploymentConfig,
        installScope: effectiveInstallScope,
        uninstallCommand:
          updateInfo.uninstallCommand || storedDeploymentConfig.uninstallCommand,
        detectionRules:
          updateInfo.detectionRules || storedDeploymentConfig.detectionRules,
        psadtConfig: applyApplicationPackagingAdapter(updateInfo.wingetId, psadtConfig),
      };
      if (isCuratedPackageId(updateInfo.wingetId)) {
        const approved = assertCuratedInstaller({
          wingetId: updateInfo.wingetId, version: updateInfo.latestVersion,
          architecture: deploymentConfig.architecture, installScope: effectiveInstallScope,
          installerUrl: updateInfo.installerUrl, installerSha256: updateInfo.installerSha256,
          installerType: updateInfo.installerType, curatedReleaseId: updateInfo.curatedReleaseId,
        });
        const current = buildCuratedCartItem(approved.app, approved.release);
        deploymentConfig = {
          ...deploymentConfig, sourceType: 'curated', curatedReleaseId: approved.release.id,
          displayName: current.displayName, publisher: current.publisher,
          architecture: current.architecture, installScope: current.installScope,
          installerType: current.installerType, installCommand: current.installCommand,
          uninstallCommand: current.uninstallCommand, detectionRules: current.detectionRules,
          // Keep the tenant's PSADT settings. Custom execution settings must be
          // verified for this release; until then the update waits (queued for
          // verification) without counting a failure.
          psadtConfig: deploymentConfig.curatedSettingsMode === 'tested-defaults'
            ? testedCuratedSettings(current.psadtConfig, deploymentConfig.psadtConfig || current.psadtConfig)
            : deploymentConfig.psadtConfig || current.psadtConfig,
        };
        try {
          await authorizeCuratedWorkflow({
            ...curatedWorkflowInput({ ...current, psadtConfig: deploymentConfig.psadtConfig || current.psadtConfig }),
            installerUrl: current.installerUrl, curatedReleaseId: approved.release.id,
          }, { tenantId: policy.tenant_id, userId: policy.user_id });
        } catch (error) {
          if (!(error instanceof CuratedConfigVerificationError)) throw error;
          return { success: false, skipped: true, skipReason: error.message, code: error.verificationCode };
        }
        updateInfo = { ...updateInfo, sourceType: 'curated', curatedReleaseId: approved.release.id };
        // Automatic updates never imply licence acceptance: skip (without
        // counting a failure) until the tenant accepts the current agreement.
        try {
          const acceptance = await assertCuratedLicenceAccepted(policy.tenant_id, approved.app.packageId);
          if (acceptance) updateInfo = { ...updateInfo, curatedLicenceAcceptance: acceptance };
        } catch (error) {
          if (!(error instanceof CuratedLicenceError)) throw error;
          return { success: false, skipped: true, skipReason: error.message, code: error.code };
        }
      }
      // Keep the effective adapter in this update attempt so QA and the job
      // receive the same config, without persisting derived adapter output into
      // the customer's policy. A later adapter revision is therefore reapplied.
      policy.deployment_config = deploymentConfig;
      const sourceInstallerType =
        updateInfo.installerType || deploymentConfig.installerType || 'exe';
      // Curated overrides are VM-verified inside PSADT. The vendor switches
      // must still match the signed release during QA authorization.
      const customInstallCommand = isCuratedPackageId(updateInfo.wingetId)
        ? undefined
        : deploymentConfig.psadtConfig?.installCommand?.trim();
      const effectiveInstallCommand =
        customInstallCommand || updateInfo.installCommand || deploymentConfig.installCommand || '';
      const qaDemand = await ensureQaDemand(this.supabase, {
        wingetId: updateInfo.wingetId,
        displayName: deploymentConfig.displayName || updateInfo.displayName,
        publisher: deploymentConfig.publisher || 'Unknown Publisher',
        version: updateInfo.latestVersion,
        architecture: deploymentConfig.architecture || 'x64',
        installerUrl: updateInfo.installerUrl,
        installerSha256: updateInfo.installerSha256,
        installerType: sourceInstallerType,
        nestedInstallerType: updateInfo.nestedInstallerType,
        nestedInstallerPath: updateInfo.nestedInstallerPath,
        // For non-curated apps an explicit PSADT override remains authoritative. Otherwise QA must
        // exercise the current version's manifest-derived command, not the
        // generated command saved with the previous deployment.
        silentSwitches: updateInfo.silentSwitches && !customInstallCommand
          ? updateInfo.silentSwitches
          : extractSilentSwitches(
              effectiveInstallCommand,
              sourceInstallerType,
              updateInfo.nestedInstallerType,
              { explicitOverride: Boolean(customInstallCommand) }
            ),
        installerSuccessCodes: updateInfo.installerSuccessCodes,
        uninstallCommand: updateInfo.uninstallCommand || deploymentConfig.uninstallCommand || '',
        installScope: updateInfo.installScope ||
          (deploymentConfig.installScope === 'user' ? 'user' : 'machine'),
        psadtConfig: deploymentConfig.psadtConfig
          ? JSON.stringify(deploymentConfig.psadtConfig)
          : undefined,
        detectionRules: JSON.stringify(
          updateInfo.detectionRules || deploymentConfig.detectionRules || []
        ),
        priority: QA_PRIORITY_AUTO_UPDATE_CUSTOMER,
        demandSource: 'auto_update',
      });
      if (qaDemand.state === 'failed') {
        const unavailable = !qaDemand.candidateId
          ? knownUnavailableDisposition(qaDemand.failureSummary, { architecture: deploymentConfig.architecture })
          : null;
        return {
          success: false,
          skipped: true,
          skipReason: qaDemand.failureSummary,
          code: unavailable?.code === 'ARCHITECTURE_UNAVAILABLE'
            || unavailable?.code === 'VERSION_UNAVAILABLE'
            || unavailable?.code === 'PACKAGE_UNAVAILABLE'
            ? unavailable.code
            : 'QA_FAILED_CURRENT_VERSION',
          packageProfileSha256: qaDemand.identity.executionProfileSha256,
        };
      }

      // Determine update type
      const updateType = classifyUpdateType(updateInfo.currentVersion, updateInfo.latestVersion);

      const allowAvailableUninstallResolution = await this.resolveAllowAvailableUninstall(
        policy,
        updateInfo,
        options?.allowAvailableUninstallOverride
      );
      if (!allowAvailableUninstallResolution.ok) {
        return {
          success: false,
          skipped: true,
          code: 'INTUNE_SETTINGS_UNVERIFIED',
          tokenError: allowAvailableUninstallResolution.tokenError,
          skipReason: 'IntuneGet could not verify the existing app allowAvailableUninstall setting. The update was deferred and will retry automatically.',
        };
      }
      const hostedAllowAvailableUninstallSupported =
        getFeatureFlags().localPackager || isHostedAllowAvailableUninstallEnabled();
      const skipCompanion = !hostedAllowAvailableUninstallSupported &&
        !companionAlreadyDeployed(deploymentConfig.updateOnlyCompanion, updateInfo.latestVersion) &&
        deploymentConfig.updateOnlyCompanion?.allowAvailableUninstall === true;
      if (allowAvailableUninstallResolution.value === true && !hostedAllowAvailableUninstallSupported) {
        return {
          success: false,
          skipped: true,
          code: 'INTUNE_SETTINGS_UNVERIFIED',
          skipReason: 'Hosted auto-update cannot preserve allowAvailableUninstall=true until hosted workflow support is enabled. The update was deferred and will retry automatically.',
        };
      }

      let relationships: DeploymentConfig['relationships'];
      try {
        relationships = await remapDependencyRelationships(supabaseDb.jobs, policy.tenant_id, deploymentConfig.relationships);
      } catch {
        return deferDependencyUpdate();
      }

      let claimVersion: string | undefined;
      if (retryId && skipCompanion) return companionHeld;
      try {
        const block = await companionBlock(this.supabase, policy, updateInfo.latestVersion, Boolean(retryId), async patch => {
          const { data, error } = await this.supabase.from('app_update_policies').update(patch)
            .eq('id', policy.id).eq('user_id', policy.user_id).eq('tenant_id', policy.tenant_id)
            .eq('updated_at', policy.updated_at).select('updated_at').maybeSingle();
          claimVersion = data?.updated_at;
          return !error && Boolean(data);
        });
        if (block) return block;
      } catch {
        return { success: false, error: 'Could not verify earlier Update Only jobs.' };
      }

      // Only a standard job owns history and policy failure tracking.
      const historyRecord = retryId ? undefined : await this.createHistoryRecord(policy.id, updateInfo, updateType, skipCompanion);
      historyId = historyRecord?.id;

      // Create packaging job
      const packagingJob = await this.createPackagingJob(
        policy,
        updateInfo,
        historyId,
        qaDemand,
        options?.admitViaQaResume === true,
        options?.assignmentMigrationOverride,
        hostedAllowAvailableUninstallSupported ? allowAvailableUninstallResolution.value : undefined,
        hostedAllowAvailableUninstallSupported ? allowAvailableUninstallResolution.source : undefined,
        options?.catalogDescriptions,
        relationships,
        skipCompanion,
        retryId
      );
      // Removal checks for jobs after marking history. Check in the opposite
      // order here so a concurrent insert cannot silently resume tracking.
      const source = updateInfo.currentIntuneAppId;
      const removed = source
        ? await isRemoved(this.supabase, policy.user_id, policy.tenant_id, source).catch(() => undefined)
        : false;
      if (removed !== false) {
        const ids = [retryId ? undefined : packagingJob.id, packagingJob.companionPackagingJobId]
          .filter((id): id is string => !!id);
        const now = new Date().toISOString();
        const cancelJobs = async () => this.supabase.from('packaging_jobs').update({
            status: 'cancelled', cancelled_at: now, error_code: removed ? 'UPDATE_SOURCE_REMOVED' : SOURCE_CHECK_ERROR,
            ...(!removed && { error_message: SOURCE_CHECK_CANCELLED }),
          })
            .in('id', ids).eq('user_id', policy.user_id).eq('tenant_id', policy.tenant_id)
            .in('status', ['queued', 'awaiting_qa']).is('github_run_id', null).is('callback_run_id', null).throwOnError();
        const cleanup = await Promise.allSettled([
          cancelJobs().catch(cancelJobs),
          removed && resetPolicy(this.supabase, policy),
          // Release only our companion retry claim, never a concurrent settings edit.
          !removed && claimVersion && this.supabase.from('app_update_policies')
            .update({ last_auto_update_at: policy.last_auto_update_at, updated_at: policy.updated_at })
            .eq('id', policy.id).eq('user_id', policy.user_id).eq('tenant_id', policy.tenant_id)
            .eq('updated_at', claimVersion).throwOnError(),
        ]);
        if (cleanup.some(result => result.status === 'rejected')) {
          console.error('Stop tracking after job insert', 'CANCELLATION_INCOMPLETE');
        }
        if (!removed) return savedSettingsUnverified;
        throw new PolicyChangedError();
      }
      if (!historyRecord) return { success: true, companionPackagingJobId: packagingJob.companionPackagingJobId };

      return {
        success: true,
        packagingJobId: packagingJob.id,
        ...(packagingJob.companionPackagingJobId ? { companionPackagingJobId: packagingJob.companionPackagingJobId } : {}),
        historyId: historyRecord.id,
        packageProfileSha256: qaDemand.identity.executionProfileSha256,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';

      if ((error instanceof UpdateAlreadyStartedError || error instanceof StaleAdmissionError) && historyId) {
        const reason = error instanceof StaleAdmissionError ? POLICY_CHANGED_CANCELLED : OVERLAPPING_UPDATE;
        // Never cancel the winning history, even if a response was lost.
        const { error: closeError } = await this.supabase.from('auto_update_history')
          .update({ status: 'cancelled', completed_at: new Date().toISOString(), error_message: reason })
          .eq('id', historyId).eq('policy_id', policy.id).eq('status', 'pending').is('packaging_job_id', null);
        if (closeError) console.error('Could not close skipped update history:', databaseErrorCode(closeError.code));
        if (error instanceof UpdateAlreadyStartedError) {
          return { success: false, skipped: true, code: 'UPDATE_IN_PROGRESS', skipReason: reason };
        }
      }

      if (error instanceof PolicyChangedError) {
        return { success: false, skipped: true, code: 'POLICY_CHANGED', skipReason: 'The policy changed. Try again.' };
      }
      if (!historyId && error instanceof CuratedCatalogError) {
        return { success: false, skipped: true, skipReason: error.message, code: error.code };
      }
      let countFailure = !historyId;
      if (historyId) {
        try { countFailure = await this.markUpdateFailed(historyId, errorMessage); } catch {
          // Preserve the original failure even when its history cannot be saved.
        }
      }
      // Increment failure counter
      if (countFailure && !options?.retryStandardJobId) await this.incrementFailureCount(policy.id, errorMessage);

      return {
        success: false,
        error: errorMessage,
        logError: databaseErrorText(error),
      };
    }
  }

  /**
   * Count auto-update history rows since `since` for every policy of one
   * tenant or one user. Policy ids are read with keyset paging and counted in
   * small chunks, so a large policy list cannot exceed URL limits. Returns
   * the read error when any read fails, so callers can fail closed and say why.
   */
  private async countRecentUpdates(
    scope: { column: 'tenant_id' | 'user_id'; value: string },
    since: string,
    completedOnly: boolean
  ): Promise<RecentUpdateCount> {
    const scopeKey = `${scope.column}:${scope.value}`;
    const cachedIds = this.ratePolicyIds.get(scopeKey);
    const policyIds: string[] = cachedIds ? [...cachedIds] : [];
    let afterId: string | null = null;
    while (!cachedIds) {
      const query = this.supabase
        .from('app_update_policies')
        .select('id')
        .eq(scope.column, scope.value);
      const page: { data: Array<{ id: unknown }> | null; error: unknown } = await (afterId
        ? query.gt('id', afterId)
        : query
      )
        .order('id')
        .limit(RATE_LIMIT_PAGE_SIZE);
      const { data, error } = page;
      if (error || !data) {
        return { count: null, ...rateReadFailure('policy read failed', error) };
      }
      if (data.length === 0) {
        this.ratePolicyIds.set(scopeKey, [...policyIds]);
        break;
      }
      const lastId: unknown = data[data.length - 1].id;
      if (typeof lastId !== 'string' || lastId === afterId) {
        return { count: null, error: 'policy read did not return an advancing id' };
      }
      policyIds.push(...data.map((row) => String(row.id)));
      afterId = lastId;
    }

    let total = 0;
    for (let start = 0; start < policyIds.length; start += RATE_LIMIT_ID_CHUNK_SIZE) {
      let query = this.supabase
        .from('auto_update_history')
        .select('id', { count: 'exact', head: true })
        .gte('triggered_at', since)
        .in('policy_id', policyIds.slice(start, start + RATE_LIMIT_ID_CHUNK_SIZE));
      if (completedOnly) {
        query = query.eq('status', 'completed');
      } else {
        query = query.or(COUNTABLE_HISTORY);
      }
      const { count, error } = await query;
      if (error || typeof count !== 'number') {
        return { count: null, ...rateReadFailure('update count failed', error) };
      }
      total += count;
    }
    return { count: total };
  }

  // Only confirmed hourly limits are cached, never failed reads or cooldowns.
  isRateLimited(userId: string, tenantId: string): boolean {
    return this.rateLimitedScopes.has(`user_id:${userId}`) || this.rateLimitedScopes.has(`tenant_id:${tenantId}`);
  }

  /**
   * Check rate limits for auto-updates. A count that cannot be read counts as
   * a reached limit, so a failed or oversized query never lets updates through.
   */
  private async checkRateLimits(userId: string, tenantId: string, policyId: string): Promise<RateLimitCheck> {
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { rateLimits } = this.safetyConfig;
    const unverified = ({ error, logError }: { error: string; logError?: string }): RateLimitCheck => ({
      logError,
      allowed: false,
      reason: `Rate limit could not be verified (${error}), the update will be retried later`,
      retryAfterMinutes: rateLimits.cooldownMinutes,
      code: 'RATE_LIMIT_UNVERIFIED',
    });

    const tenantScope = `tenant_id:${tenantId}`;
    const userScope = `user_id:${userId}`;
    const limited = this.rateLimitedScopes.get(tenantScope) ?? this.rateLimitedScopes.get(userScope);
    if (limited) {
      return limited;
    }

    // Check per-tenant rate limit
    const tenantCount = await this.countRecentUpdates(
      { column: 'tenant_id', value: tenantId },
      oneHourAgo,
      true
    );
    if (tenantCount.count === null) {
      return unverified(tenantCount);
    }
    if (tenantCount.count >= rateLimits.maxUpdatesPerTenant) {
      const denial: RateLimitCheck = {
        allowed: false,
        reason: `Rate limit exceeded: ${rateLimits.maxUpdatesPerTenant} updates per tenant per hour`,
        retryAfterMinutes: 60,
      };
      this.rateLimitedScopes.set(tenantScope, denial);
      return denial;
    }

    // Check global hourly rate limit for this user
    const userCount = await this.countRecentUpdates(
      { column: 'user_id', value: userId },
      oneHourAgo,
      false
    );
    if (userCount.count === null) {
      return unverified(userCount);
    }
    if (userCount.count >= rateLimits.maxUpdatesPerHour) {
      const denial: RateLimitCheck = {
        allowed: false,
        reason: `Rate limit exceeded: ${rateLimits.maxUpdatesPerHour} updates per hour`,
        retryAfterMinutes: 60,
      };
      this.rateLimitedScopes.set(userScope, denial);
      return denial;
    }

    // Check cooldown since last update for this specific policy
    const cooldownTime = new Date(
      Date.now() - rateLimits.cooldownMinutes * 60 * 1000
    ).toISOString();

    const { data: recentUpdate, error: recentUpdateError } = await this.supabase
      .from('auto_update_history')
      .select('id')
      .eq('policy_id', policyId)
      .gte('triggered_at', cooldownTime)
      .or(COUNTABLE_HISTORY)
      .limit(1);

    if (recentUpdateError) {
      return unverified(rateReadFailure('cooldown read failed', recentUpdateError));
    }

    if (recentUpdate && recentUpdate.length > 0) {
      return {
        allowed: false,
        reason: `Cooldown period: wait ${rateLimits.cooldownMinutes} minutes between updates`,
        retryAfterMinutes: rateLimits.cooldownMinutes,
      };
    }

    return { allowed: true };
  }

  /**
   * Verify tenant consent is still active
   */
  private async verifyTenantConsent(tenantId: string): Promise<boolean> {
    const { data: consent } = await this.supabase
      .from('tenant_consent')
      .select('is_active')
      .eq('tenant_id', tenantId)
      .eq('is_active', true)
      .single();

    return !!consent;
  }

  /**
   * Create auto-update history record
   */
  private async createHistoryRecord(
    policyId: string,
    updateInfo: UpdateInfo,
    updateType: 'patch' | 'minor' | 'major',
    skipCompanion: boolean
  ): Promise<{ id: string }> {
    const { data, error } = await this.supabase
      .from('auto_update_history')
      .insert({
        policy_id: policyId,
        from_version: updateInfo.currentVersion,
        to_version: updateInfo.latestVersion,
        update_type: updateType,
        status: 'pending',
        // Workers can finish as soon as the job is inserted. Store the warning
        // before admission rather than modifying a possibly terminal history.
        ...(skipCompanion ? {
          error_message: 'Hosted updates skipped the Update Only app. Turn off "Allow available uninstall" on the Update Only app to include it in future updates.',
        } : {}),
        triggered_at: new Date().toISOString(),
      })
      .select('id')
      .single();

    if (error) {
      throw databaseOperationError('Failed to create history record', error);
    }

    return data;
  }

  /**
   * Read the user's current global update settings (carryOverAssignments
   * and supersedePreviousApp). These are the single source of truth, not
   * the stored policy values.
   */
  private async getUserUpdateSettings(
    userId: string
  ): Promise<{ carryOverAssignments: boolean; supersedePreviousApp: boolean }> {
    const { data, error } = await this.supabase
      .from('user_settings')
      .select('settings')
      .eq('user_id', userId)
      .maybeSingle();

    if (error) {
      console.warn(
        `Failed to read user_settings: ${databaseErrorCode(error.code)}`
      );
      return { carryOverAssignments: false, supersedePreviousApp: false };
    }

    const settings = data?.settings as Record<string, unknown> | null;
    return {
      carryOverAssignments: Boolean(settings?.carryOverAssignments),
      supersedePreviousApp: Boolean(settings?.supersedePreviousApp),
    };
  }

  private async refreshCompanion(policy: AppUpdatePolicy) {
    const config = policy.deployment_config;
    const companion = config?.updateOnlyCompanion;
    if (!companion) return;

    // Direct packagers write the job and then its history without a policy callback.
    // Include hosted jobs in the ordering so an older local deployment cannot win.
    const { data: job, error } = await this.supabase.from('packaging_jobs')
      .select('id,version,display_name,publisher,intune_app_url,intune_app_id,completed_at,packager_id,upload_history(removed_at,id,user_id,intune_tenant_id,winget_id,intune_app_id)')
      .eq('user_id', policy.user_id).eq('tenant_id', policy.tenant_id).eq('winget_id', policy.winget_id)
      .eq('upload_history.user_id', policy.user_id)
      .eq('status', 'deployed').contains('package_config', { updateOnlyCompanion: true })
      .order('completed_at', { ascending: false, nullsFirst: false }).limit(1).maybeSingle();
    if (error) throw error;
    if (!job?.packager_id || compareVersions(job.version, companion.deployedVersion || '0') <= 0) return;
    if (!job.intune_app_id) throw new Error('Missing Update Only app ID');

    const matches = (row: typeof job.upload_history[number]) => row.user_id === policy.user_id &&
      row.intune_tenant_id === policy.tenant_id && row.winget_id === policy.winget_id && row.intune_app_id === job.intune_app_id;
    const upload = job.upload_history.find(matches);
    if (upload?.removed_at) return;
    let uploadHistoryId = upload?.id;
    if (!uploadHistoryId) {
      // job-poller retries both writes: 2 x 68s backoff + 7 x 3 requests at 15s.
      // Legacy rows without a completion time can be repaired immediately by job ID.
      if (job.completed_at && Date.now() - Date.parse(job.completed_at) < 8 * 60_000) {
        throw new Error('Waiting for Update Only deployment history');
      }
      const record = {
        ...(job.completed_at != null ? { deployed_at: job.completed_at } : {}),
        packaging_job_id: job.id, user_id: policy.user_id, intune_tenant_id: policy.tenant_id,
        winget_id: policy.winget_id, version: job.version, display_name: job.display_name,
        publisher: job.publisher, intune_app_id: job.intune_app_id, intune_app_url: job.intune_app_url,
      };
      uploadHistoryId = job.id;
      for (;;) {
        const { error: insertError } = await this.supabase.from('upload_history').insert({ ...record, id: uploadHistoryId });
        if (!insertError) break;
        if (insertError.code !== '23505') throw insertError;
        const { data: existing, error: readError } = await this.supabase.from('upload_history')
          .select('removed_at,id,user_id,intune_tenant_id,winget_id,intune_app_id')
          .eq('id', uploadHistoryId).eq('packaging_job_id', job.id).maybeSingle();
        if (readError || !existing) throw readError || insertError;
        if (matches(existing)) {
          if (existing.removed_at) return;
          break;
        }
        if (uploadHistoryId !== job.id) throw insertError;
        // Preserve contradictory history. Concurrent repairs must share a separate UUID.
        const hash = createHash('sha256').update('companion-history:' + job.id).digest('hex');
        uploadHistoryId = [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-');
      }
    }

    const next = { ...config, updateOnlyCompanion: { ...companion,
      currentIntuneAppId: job.intune_app_id, uploadHistoryId, deployedVersion: job.version,
    } };
    const writeError = await this.savePolicyConfig(policy, next);
    if (writeError) throw writeError;
    policy.deployment_config = next;
  }

  private async restoreDeploymentLink(policy: AppUpdatePolicy, info: UpdateInfo): Promise<boolean> {
    const upload = await findDeploymentLink(this.supabase, policy, policy.deployment_config?.intuneDisplayName ?? null, info);
    if (!upload) return false;

    const updated_at = new Date(Math.max(Date.now(), Date.parse(policy.updated_at) + 1)).toISOString();
    const { data, error: writeError } = await this.supabase.from('app_update_policies')
      .update({ original_upload_history_id: upload.id, updated_at, scheduler_backfill: true })
      .eq('id', policy.id).eq('user_id', policy.user_id).eq('tenant_id', policy.tenant_id)
      .eq('updated_at', policy.updated_at).is('original_upload_history_id', null).select('updated_at').maybeSingle();
    if (writeError) throw writeError;
    if (!data) throw new PolicyChangedError();
    policy.original_upload_history_id = upload.id;
    policy.updated_at = data.updated_at;
    return true;
  }

  private async savePolicyConfig(policy: AppUpdatePolicy, config: DeploymentConfig) {
    const updated_at = new Date(Math.max(Date.now(), Date.parse(policy.updated_at) + 1)).toISOString();
    const { data, error } = await this.supabase.from('app_update_policies')
      .update({ deployment_config: config, updated_at, scheduler_backfill: true })
      .eq('id', policy.id).eq('user_id', policy.user_id).eq('tenant_id', policy.tenant_id)
      .eq('updated_at', policy.updated_at).select('updated_at').maybeSingle();
    if (error) return error;
    if (!data) throw new PolicyChangedError();
    policy.updated_at = data.updated_at;
    return null;
  }

  private latestStandardUpload(policy: AppUpdatePolicy) {
    // Exclude every companion version before limiting, keeping unmarked legacy jobs.
    return this.supabase
      .from('upload_history')
      .select('packaging_job_id,companion_job:packaging_jobs()').is('removed_at', null)
      .eq('companion_job.package_config->>updateOnlyCompanion', 'true')
      .is('companion_job', null)
      .eq('user_id', policy.user_id)
      .eq('intune_tenant_id', policy.tenant_id)
      .eq('winget_id', policy.winget_id)
      .not('packaging_job_id', 'is', null)
      .order('deployed_at', { ascending: false })
      .limit(1)
      .maybeSingle();
  }

  /**
   * Ensure deployment_config carries the PSADT settings from the original
   * deployment. Policies created before psadtConfig was persisted lack it;
   * read it from the most recent packaging job for this app and store it
   * back on the policy so per-package settings (deploy mode, command
   * overrides, verifyInstall, removeExistingInstall, registryMarkerPath)
   * survive updates. Mutates policy.deployment_config in place. A failed
   * read stops the update rather than discarding the administrator's settings.
   */
  private async ensurePsadtConfig(policy: AppUpdatePolicy): Promise<boolean> {
    const config = policy.deployment_config as DeploymentConfig | null;
    if (!config || config.psadtConfig) {
      return true;
    }

    try {
      const { data: uploadHistory, error: historyError } = await this.latestStandardUpload(policy);

      if (historyError) {
        console.warn('Could not load saved deployment settings: upload history read failed.');
        return false;
      }
      if (!uploadHistory?.packaging_job_id) {
        return true;
      }

      const { data: packagingJob, error: jobError } = await this.supabase
        .from('packaging_jobs')
        .select('package_config')
        .eq('id', uploadHistory.packaging_job_id)
        .maybeSingle();

      if (jobError) {
        console.warn('Could not load saved deployment settings: packaging job read failed.');
        return false;
      }
      const packageConfig = packagingJob?.package_config;
      if (
        !packageConfig ||
        typeof packageConfig !== 'object' ||
        Array.isArray(packageConfig)
      ) {
        return true;
      }

      const psadtConfig = (packageConfig as Record<string, unknown>).psadtConfig;
      if (!psadtConfig || typeof psadtConfig !== 'object' || Array.isArray(psadtConfig)) {
        return true;
      }

      config.psadtConfig = psadtConfig as DeploymentConfig['psadtConfig'];

      // The recovered settings already protect this run if persistence fails.
      try {
        const persistError = await this.savePolicyConfig(policy, config);
        if (persistError) {
          console.warn('Could not save recovered deployment settings; this update uses them and a later update retries saving.');
        }
      } catch (error) {
        if (error instanceof PolicyChangedError) throw error;
        console.warn('Could not save recovered deployment settings; this update uses them and a later update retries saving.');
      }
      return true;
    } catch (error) {
      if (error instanceof PolicyChangedError) throw error;
      console.warn('Could not load saved deployment settings: backfill read failed.');
      return false;
    }
  }

  private async ensureCurrentPackageDefaults(
    policy: AppUpdatePolicy,
    updateInfo: UpdateInfo
  ): Promise<void> {
    const current = policy.deployment_config as DeploymentConfig | null;
    if (!current) return;

    const upgraded = upgradeLegacyPackageDefaults(current, {
      wingetId: updateInfo.wingetId,
      version: updateInfo.latestVersion,
      displayName: updateInfo.displayName,
      installerUrl: updateInfo.installerUrl,
      installerSha256: updateInfo.installerSha256,
      installerType: updateInfo.installerType || current.installerType,
      installScope: updateInfo.installScope ||
        (current.installScope === 'user' ? 'user' : 'machine'),
    });
    if (!upgraded.changed) return;

    const error = await this.savePolicyConfig(policy, upgraded.config);
    if (error) {
      throw databaseOperationError('Could not persist corrected package defaults', error);
    }
    policy.deployment_config = upgraded.config;
  }

  /**
   * Resolve allowAvailableUninstall for a new-app auto-update with deterministic precedence:
   * 1. explicit_override -> 2. explicit_config -> 3. inherited_upload_history ->
   * 4. inherited_graph (live win32LobApp, without persisting back to deployment_config) -> 5. default_omitted.
   * Transient read errors fail closed (INTUNE_SETTINGS_UNVERIFIED) without tripping the circuit breaker.
   */
  private async resolveAllowAvailableUninstall(
    policy: AppUpdatePolicy,
    updateInfo: UpdateInfo,
    override?: boolean
  ): Promise<{ ok: true; value: boolean | undefined; source: AllowAvailableUninstallSource } | { ok: false; tokenError?: AppTokenError }> {
    const logDecision = (
      value: boolean | undefined,
      source: AllowAvailableUninstallSource,
      graphReadStatus: AllowAvailableUninstallGraphReadStatus
    ) => {
      logAllowAvailableUninstallDecision({
        policyId: policy.id,
        wingetId: updateInfo.wingetId,
        updateMode: 'auto_update',
        allowAvailableUninstall: value ?? null,
        source,
        graphReadStatus,
      });
    };

    if (typeof override === 'boolean') {
      logDecision(override, 'explicit_override', 'not_needed');
      return { ok: true, value: override, source: 'explicit_override' };
    }

    const config = policy.deployment_config as DeploymentConfig | null;
    if (typeof config?.allowAvailableUninstall === 'boolean') {
      logDecision(config.allowAvailableUninstall, 'explicit_config', 'not_needed');
      return { ok: true, value: config.allowAvailableUninstall, source: 'explicit_config' };
    }

    // Step 3: Check prior upload_history -> packaging_jobs.package_config
    try {
      const { data: uploadHistory, error: historyError } = await this.latestStandardUpload(policy);

      if (historyError) {
        logDecision(undefined, 'default_omitted', 'error');
        return { ok: false };
      }

      if (uploadHistory?.packaging_job_id) {
        const { data: priorJob, error: jobError } = await this.supabase
          .from('packaging_jobs')
          .select('package_config')
          .eq('id', uploadHistory.packaging_job_id)
          .maybeSingle();
        if (jobError) {
          logDecision(undefined, 'default_omitted', 'error');
          return { ok: false };
        }
        const priorRecord = priorJob?.package_config;
        const priorSource =
          priorRecord && typeof priorRecord === 'object' && !Array.isArray(priorRecord)
            ? (priorRecord as Record<string, unknown>).allowAvailableUninstallSource
            : undefined;
        // Skip Step 3 if the prior job's value was Graph-inferred so subsequent
        // Intune Portal edits continue to be respected via Step 4.
        const inheritedFromHistory =
          priorSource === 'inherited_graph'
            ? undefined
            : parseAllowAvailableUninstallFromRecord(priorRecord);
        if (inheritedFromHistory !== undefined) {
          logDecision(inheritedFromHistory, 'inherited_upload_history', 'not_needed');
          return { ok: true, value: inheritedFromHistory, source: 'inherited_upload_history' };
        }
      }
    } catch {
      logDecision(undefined, 'default_omitted', 'error');
      return { ok: false };
    }

    // Step 4: Live Intune Graph read for the current Win32 app (UUID only)
    if (isValidUuid(updateInfo.currentIntuneAppId)) {
      try {
        const tokenResult = await getServicePrincipalTokenResult(policy.tenant_id);
        if (!tokenResult.ok) {
          logDecision(undefined, 'default_omitted', 'error');
          return { ok: false, tokenError: tokenResult.error };
        }
        const readResult = await readWin32AllowAvailableUninstall(
          tokenResult.token,
          updateInfo.currentIntuneAppId
        );
        if (readResult.status === 'hit') {
          logDecision(readResult.value, 'inherited_graph', 'hit');
          return { ok: true, value: readResult.value, source: 'inherited_graph' };
        }
        if (readResult.status === 'field_missing') {
          logDecision(undefined, 'default_graph_field_missing', 'field_missing');
          return { ok: true, value: undefined, source: 'default_graph_field_missing' };
        }
        logDecision(undefined, 'default_source_missing', 'not_found');
        return { ok: true, value: undefined, source: 'default_source_missing' };
      } catch {
        logDecision(undefined, 'default_omitted', 'error');
        return { ok: false };
      }
    }

    logDecision(undefined, 'default_omitted', 'not_needed');
    return { ok: true, value: undefined, source: 'default_omitted' };
  }

  /**
   * Create a packaging job for the update
   */
  private async createPackagingJob(
    policy: AppUpdatePolicy,
    updateInfo: UpdateInfo,
    historyId: string | undefined,
    qaDemand?: QaDemandResult,
    admitViaQaResume = false,
    assignmentMigrationOverride?: DeploymentConfig['assignmentMigration'],
    resolvedAllowAvailableUninstall?: boolean,
    resolvedAllowAvailableUninstallSource?: AllowAvailableUninstallSource,
    catalogDescriptions?: ReadonlyMap<string, string>,
    relationships?: DeploymentConfig['relationships'],
    skipCompanion = false,
    retryStandardJobId?: string
  ): Promise<{ id: string; companionPackagingJobId?: string }> {
    const config = policy.deployment_config as DeploymentConfig;
    const companion = config.updateOnlyCompanion;
    const reuseCompanion = companionAlreadyDeployed(companion, updateInfo.latestVersion);
    const normalized = normalizeAssignments(config);
    const split = companion && splitAssignments(normalized, companion.assignments);
    const assignments = split?.standard ?? normalized;
    const categories = normalizeCategories(config);

    // Re-read the user's current global settings so policies without an
    // explicit per-app choice follow the settings toggle live. An explicit
    // assignmentMigration on the policy config (set via the deployment
    // flow's App Updates checkbox) wins over the global value.
    const { carryOverAssignments: globalCarryOver, supersedePreviousApp } =
      await this.getUserUpdateSettings(policy.user_id);
    const savedAssignments = config.assignmentsSource === 'settings';
    const assignmentMigration = savedAssignments ? { carryOverAssignments: false } : assignmentMigrationOverride ?? config.assignmentMigration ?? {
      carryOverAssignments: globalCarryOver,
      removeAssignmentsFromPreviousApp: false,
    };
    const sourceIntuneAppId = updateInfo.currentIntuneAppId || null;
    const autoSupersede = supersedePreviousApp && Boolean(sourceIntuneAppId);
    const architecture = config.architecture ?? 'x64';
    const x64Only = parseX64OnlyFromRecord(config, architecture) ||
      (isX64Architecture(architecture) && sourceIntuneAppId &&
        await supabaseDb.jobs.hasX64OnlyDeployment(policy.tenant_id, sourceIntuneAppId));

    // Get user email for the job
    const { data: userProfile } = await this.supabase
      .from('user_profiles')
      .select('email')
      .eq('id', policy.user_id)
      .single();

    const jobData = {
      user_id: policy.user_id,
      user_email: userProfile?.email || null,
      tenant_id: policy.tenant_id,
      winget_id: updateInfo.wingetId,
      version: updateInfo.latestVersion,
      display_name: config.displayName || updateInfo.displayName,
      publisher: config.publisher,
      architecture: config.architecture,
      installer_type: updateInfo.installerType || config.installerType,
      installer_url: updateInfo.installerUrl,
      installer_sha256: updateInfo.installerSha256,
      // Refresh vendor-controlled installer arguments for each version. A
      // user-supplied psadtConfig.installCommand is kept in package_config and
      // still takes precedence inside the packager.
      install_command: updateInfo.installCommand || config.installCommand,
      uninstall_command: config.uninstallCommand,
      install_scope: updateInfo.installScope || config.installScope,
      detection_rules: config.detectionRules,
      package_config: {
        ...(config.intuneDisplayName ? { intuneDisplayName: config.intuneDisplayName } : {}),
        ...(reuseCompanion ? { separateUpdateOnlyApp: true } : {}),
        sourceType: updateInfo.sourceType || config.sourceType,
        curatedReleaseId: updateInfo.curatedReleaseId,
        curatedSettingsMode: config.curatedSettingsMode,
        curatedLicenceAcceptance: updateInfo.curatedLicenceAcceptance,
        assignments,
        // Keep [] for dispatch. Omitting it enables the legacy assignedGroups fallback.
        ...(sourceIntuneAppId && assignmentMigration.carryOverAssignments && !assignments.length
          ? { assignmentsSource: 'carryOver' } : savedAssignments ? { assignmentsSource: 'settings' } : {}),
        categories,
        assignedGroups: companion || savedAssignments ? undefined : config.assignedGroups,
        requirementRules: companion ? removeUpdateOnlyRequirementRules(config.requirementRules, updateInfo.productCode)
          : refreshUpdateOnlyRequirementRules(
          config.displayName || updateInfo.displayName,
          updateInfo.installerType || config.installerType,
          updateInfo.latestVersion,
          assignments.some((assignment) => assignment.intent === 'updateOnly'),
          config.requirementRules,
          updateInfo.productCode,
          { wingetId: updateInfo.wingetId, uninstallCommand: config.uninstallCommand, installScope: updateInfo.installScope || config.installScope }
        ),
        // App relationships (dependencies/supersedence) from the original
        // deployment are read from package_config by the packager
        relationships,
        // PSADT settings and nested installer info are read from
        // package_config by the local packager (job-processor.ts)
        psadtConfig: config.psadtConfig,
        nestedInstallerType: updateInfo.nestedInstallerType,
        nestedInstallerPath: updateInfo.nestedInstallerPath,
        installerSuccessCodes: updateInfo.installerSuccessCodes,
        ...(typeof resolvedAllowAvailableUninstall === 'boolean'
          ? {
              allowAvailableUninstall: resolvedAllowAvailableUninstall,
              ...(resolvedAllowAvailableUninstallSource
                ? { allowAvailableUninstallSource: resolvedAllowAvailableUninstallSource }
                : {}),
            }
          : {}),
        // Automatic updates keep the x64-only opt-in (#2164) of the original deployment.
        ...(x64Only ? { x64Only: true } : {}),
        forceCreate: config.forceCreateNewApp !== false,
        sourceIntuneAppId,
        autoSupersede,
        supersedenceType: autoSupersede ? 'update' : undefined,
        assignmentMigration: {
          carryOverAssignments: Boolean(assignmentMigration.carryOverAssignments),
          // Older copy policies derived removal from the copy checkbox.
          removeAssignmentsFromPreviousApp: false,
        },
        // Stored here so every dispatch path and retry sends the same text.
        description: await resolveDescription(updateInfo.wingetId, config.description, {
          sourceType: updateInfo.sourceType || config.sourceType,
        }, catalogDescriptions),
        notes: config.notes,
        autoUpdateHistoryId: historyId,
      },
      status: !qaDemand || qaDemand.state === 'passed'
        ? admitViaQaResume ? 'awaiting_qa' : 'queued'
        : qaDemand.state === 'waiting'
          ? 'awaiting_qa'
          : 'qa_failed',
      status_message: !qaDemand || qaDemand.state === 'passed'
        ? 'Installation test passed; preparing deployment'
        : qaDemand.state === 'waiting'
          ? 'Waiting for installation validation before deployment'
          : qaDemand.failureSummary?.trim() || 'This app did not pass the isolated installation test',
      error_message: qaDemand?.state === 'failed'
        ? qaDemand.failureSummary?.trim() || 'This app did not pass the isolated installation test'
        : null,
      progress_percent: 0,
      execution_profile_sha256: qaDemand?.identity.executionProfileSha256 || null,
      presentation_profile_sha256: qaDemand?.identity.presentationProfileSha256 || null,
      qa_candidate_id: qaDemand?.candidateId || null,
      qa_requested_at: qaDemand ? new Date().toISOString() : null,
      qa_completed_at: !qaDemand || qaDemand.state === 'waiting' ? null : new Date().toISOString(),
      is_auto_update: true,
      auto_update_policy_id: policy.id,
    };

    const standardId = !retryStandardJobId ? standardJobId(policy, updateInfo.latestVersion) : undefined;
    const { data, error } = retryStandardJobId ? { data: { id: retryStandardJobId }, error: null } : await this.supabase
      .from('packaging_jobs')
      .insert({
        ...jobData, id: standardId,
        package_config: { ...jobData.package_config, autoUpdatePolicyRevision: policy.updated_at },
      })
      .select('id')
      .single();

    if (error) {
      if (standardId && error.code === 'IG001') throw new StaleAdmissionError();
      if (standardId && (error.code === '23505' || error.code === 'IG002')) throw new UpdateAlreadyStartedError();
      throw databaseOperationError('Failed to create packaging job', error);
    }

    if (!companion || !split || reuseCompanion || skipCompanion) return data;

    const { data: companionJob, error: companionError } = await this.supabase
      .from('packaging_jobs')
      .insert({
        ...jobData,
        package_config: companionUpdatePackageConfig(jobData.package_config, { ...companion, assignments: split.companion }, data.id, {
          displayName: jobData.display_name, installerType: jobData.installer_type,
          wingetId: jobData.winget_id, uninstallCommand: jobData.uninstall_command, installScope: jobData.install_scope,
          version: jobData.version, productCode: updateInfo.productCode, supersede: supersedePreviousApp,
        }),
      })
      .select('id')
      .single();
    if (companionError) {
      if (retryStandardJobId) throw databaseOperationError('Failed to create Update Only job', companionError);
      console.error('Failed to create Update Only companion packaging job:', databaseErrorCode(companionError.code));
      return data;
    }
    return { ...data, companionPackagingJobId: companionJob.id };
  }

  /**
   * Increment failure count for circuit breaker
   */
  private async incrementFailureCount(policyId: string, lastError?: string): Promise<void> {
    // The database recognizes a single increment as scheduler bookkeeping.
    // Never reset the count on a failed read or write a stale count after a race.
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data: policy, error: readError } = await this.supabase.from('app_update_policies')
        .select('consecutive_failures, policy_type, is_enabled, user_id, winget_id, tenant_id, updated_at')
        .eq('id', policyId).single();
      if (readError || !policy) {
        console.error('Failed to read failure count:', databaseErrorCode(readError?.code));
        return;
      }

      const newCount = (policy.consecutive_failures ?? 0) + 1;
      const shouldDisable = policy.policy_type === 'auto_update' && newCount >= this.safetyConfig.maxConsecutiveFailures;
      const { data, error } = await this.supabase.from('app_update_policies')
        .update({ consecutive_failures: newCount, updated_at: new Date().toISOString(),
          ...(shouldDisable ? { is_enabled: false } : {}) })
        .eq('id', policyId).eq('updated_at', policy.updated_at).select('id').maybeSingle();
      if (error) {
        console.error('Failed to update failure count:', databaseErrorCode(error.code));
        return;
      }
      if (!data) continue;
      if (policy.is_enabled && shouldDisable) {
        console.warn(`Circuit breaker triggered for policy ${policyId}: disabled after ${newCount} consecutive failures`);
        await notifyAutoUpdatePaused({ userId: policy.user_id, policyId, wingetId: policy.winget_id, tenantId: policy.tenant_id, failures: newCount, lastError });
      }
      return;
    }
    console.error('Failed to update failure count: policy kept changing');
  }

  /**
   * Mark an auto-update as failed
   */
  async markUpdateFailed(historyId: string, errorMessage: string): Promise<boolean> {
    // A lost insert response may hide an admitted (even completed) job.
    const { error, data } = await this.supabase
      .from('auto_update_history')
      .update({
        status: 'failed',
        error_message: errorMessage,
        completed_at: new Date().toISOString(),
      })
      .eq('id', historyId).eq('status', 'pending').is('packaging_job_id', null)
      .select('id').maybeSingle();

    if (error) console.error('Failed to mark update as failed:', databaseErrorCode(error.code));
    return !!data && !error;
  }

  /**
   * Get policies eligible for auto-update
   */
  async getEligiblePolicies(userId?: string, tenantId?: string): Promise<AppUpdatePolicy[]> {
    let query = this.supabase
      .from('app_update_policies')
      .select('*')
      .eq('policy_type', 'auto_update')
      .eq('is_enabled', true)
      .lt('consecutive_failures', this.safetyConfig.maxConsecutiveFailures);

    if (userId) {
      query = query.eq('user_id', userId);
    }

    if (tenantId) {
      query = query.eq('tenant_id', tenantId);
    }

    const { data, error } = await query;

    if (error) {
      console.error('Failed to fetch eligible policies:', databaseErrorCode(error.code));
      return [];
    }

    return data || [];
  }
}

/**
 * Create a singleton instance for use in API routes
 */
export function createAutoUpdateTrigger(): AutoUpdateTrigger | null {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !supabaseServiceKey) {
    console.error('Missing Supabase configuration for auto-update trigger');
    return null;
  }

  return new AutoUpdateTrigger(supabaseUrl, supabaseServiceKey);
}

/**
 * Get installer info from curated_apps and version_history
 */
export async function getLatestInstallerInfo(
  // Kept for call-site compatibility; the catalog source owns client creation.
  _supabase: SupabaseClient,
  wingetId: string,
  architecture?: string,
  installScope?: string
): Promise<InstallerResolutionResult> {
  if (isCuratedPackageId(wingetId)) {
    try {
      const { app, release } = getApprovedCuratedRelease(wingetId);
      if ((architecture && architecture !== app.architecture) || (installScope && installScope !== app.scope)) {
        throw new Error('The curated pilot supports x64 machine installations.');
      }
      const item = buildCuratedCartItem(app, release);
      return { ok: true, info: {
        wingetId: app.packageId, currentVersion: '', latestVersion: item.version,
        displayName: item.displayName, installerUrl: item.installerUrl,
        installerSha256: item.installerSha256, installerType: item.installerType,
        installCommand: item.installCommand, uninstallCommand: item.uninstallCommand,
        detectionRules: item.detectionRules,
        // Use the signed workflow's arguments, including generated MSI scope properties.
        silentSwitches: curatedWorkflowInput(item).silentSwitches,
        installScope: app.scope, sourceType: 'curated', curatedReleaseId: release.id,
      } };
    } catch {
      return { ok: false, failure: { reason: 'curated_release_unavailable',
        message: 'No approved curated release is available for this application and installation configuration.' } };
    }
  }
  const catalog = getCatalogSource();

  // Get the curated app info
  const curatedApp = await catalog.getAppForInstaller(wingetId);

  if (!curatedApp) {
    return {
      ok: false,
      failure: {
        reason: 'app_not_in_catalog',
        message: `${wingetId} is not in the app catalog, so an update cannot be packaged for it.`,
      },
    };
  }

  if (!curatedApp.latest_version) {
    return {
      ok: false,
      failure: {
        reason: 'version_record_missing',
        message: `The catalog has no latest version recorded for ${wingetId} yet. Try again after the next catalog sync.`,
      },
    };
  }

  const latestVersion = curatedApp.latest_version;

  // Get the version history for the latest version
  const versionInfo = await catalog.getVersionInstallerInfo(
    wingetId,
    latestVersion
  );

  if (!versionInfo) {
    return {
      ok: false,
      failure: {
        reason: 'version_record_missing',
        message: `The catalog has not synced the installer manifest for ${wingetId} ${latestVersion} yet. Try again after the next catalog sync.`,
      },
    };
  }

  // Bind the selected installer to the deployment's requested architecture.
  let installerUrl = versionInfo.installer_url;
  let installerSha256 = versionInfo.installer_sha256;
  let installerType = versionInfo.installer_type;
  let nestedInstallerType: string | undefined;
  let nestedInstallerPath: string | undefined;
  const { runScope, selectionScope, scopeMismatch, rowSilentArgs, selected: selectedManifestInstaller } = resolveUpdateInstallerScopes(
    wingetId, versionInfo, architecture ?? 'x64', installScope
  );

  // The installers JSONB uses PascalCase from WinGet manifests.
  if (Array.isArray(versionInfo.installers) && versionInfo.installers.length > 0) {
    if (!selectedManifestInstaller) {
      return {
        ok: false,
        failure: incompatibleInstaller(wingetId, latestVersion, architecture, selectionScope),
      };
    }
    installerUrl = selectedManifestInstaller.InstallerUrl || installerUrl;
    installerSha256 = selectedManifestInstaller.InstallerSha256 || installerSha256;
    installerType = selectedManifestInstaller.InstallerType || installerType;
    nestedInstallerType = selectedManifestInstaller.NestedInstallerType || undefined;
    nestedInstallerPath = Array.isArray(selectedManifestInstaller.NestedInstallerFiles)
      ? selectedManifestInstaller.NestedInstallerFiles[0]?.RelativeFilePath
      : undefined;
  } else if (architecture) {
    return {
      ok: false,
      failure: {
        reason: 'installer_metadata_missing',
        message: `The catalog entry for ${wingetId} ${latestVersion} is missing per-architecture installer metadata.`,
      },
    };
  } else if (scopeMismatch) {
    return { ok: false, failure: incompatibleInstaller(wingetId, latestVersion, architecture, selectionScope) };
  }

  if (!installerUrl) {
    return {
      ok: false,
      failure: {
        reason: 'installer_url_missing',
        message: `The installer manifest for ${wingetId} ${latestVersion} does not include a download URL.`,
      },
    };
  }

  const normalizedSha256 = normalizeInstallerSha256(installerSha256);
  if (!normalizedSha256) {
    return {
      ok: false,
      failure: {
        reason: 'installer_hash_invalid',
        message: `The installer manifest for ${wingetId} ${latestVersion} has a missing or invalid SHA-256 hash, so the download cannot be verified.`,
      },
    };
  }

  const rowType = versionInfo.installer_type?.trim().toLowerCase();
  const selectedType = selectedManifestInstaller?.InstallerType?.trim().toLowerCase();
  const rowSwitchesApply = !scopeMismatch && (!selectedType || rowType === selectedType ||
    (!!rowType && ['msi', 'wix'].includes(selectedType) && ['msi', 'wix'].includes(rowType)));

  const manifestInstaller = {
    ...(selectedManifestInstaller || {}),
    Architecture: (selectedManifestInstaller?.Architecture || architecture || 'x64'),
    InstallerUrl: installerUrl,
    InstallerSha256: normalizedSha256,
    InstallerType: (installerType || 'exe'),
    NestedInstallerType: selectedManifestInstaller?.NestedInstallerType || nestedInstallerType,
    NestedInstallerFiles: selectedManifestInstaller?.NestedInstallerFiles ||
      (nestedInstallerPath ? [{ RelativeFilePath: nestedInstallerPath }] : undefined),
    Scope: runScope || selectedManifestInstaller?.Scope || versionInfo.installer_scope || undefined,
    // The flattened row describes one installer, not manifest-wide defaults.
    // Only inherit its silent switch within the same family and any reviewed scope;
    // installer-specific switches remain authoritative.
    InstallerSwitches: {
      ...(rowSilentArgs && rowSwitchesApply ? { Silent: rowSilentArgs } : {}),
      ...(selectedManifestInstaller?.InstallerSwitches || {}),
    },
  } as WingetInstaller;
  const normalizedInstaller = normalizeInstaller(manifestInstaller);

  return {
    ok: true,
    info: {
      wingetId,
      currentVersion: '', // Will be filled by caller
      latestVersion,
      displayName: curatedApp.name,
      installerUrl,
      installerSha256: normalizedSha256,
      installerType: installerType || 'exe',
      productCode: normalizedInstaller.productCode,
      appsAndFeaturesEntries: normalizedInstaller.appsAndFeaturesEntries,
      installCommand: buildCurrentVersionInstallCommand(normalizedInstaller),
      uninstallCommand: generateUninstallCommand(
        normalizedInstaller,
        curatedApp.name
      ),
      detectionRules: generateDetectionRules(
        normalizedInstaller,
        curatedApp.name,
        wingetId,
        latestVersion
      ),
      silentSwitches: normalizedInstaller.silentArgs,
      installerSuccessCodes: normalizedInstaller.installerSuccessCodes,
      installScope: normalizedInstaller.scope,
      nestedInstallerType,
      nestedInstallerPath,
    },
  };
}
import { customDetectionUpdateHold } from '@/lib/custom-detection';
