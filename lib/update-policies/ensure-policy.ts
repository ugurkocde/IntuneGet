/**
 * Save the update policy selected at deployment. A split deployment keeps its
 * companion and standard configuration on the same user, tenant and app row.
 */

import { createServerClient, isSupabaseServerConfigured } from '@/lib/supabase';
import { getDatabase, isSqliteMode } from '@/lib/db';
import type { DatabaseAdapter, PackagingJob } from '@/lib/db/types';
import { supabaseDb } from '@/lib/db/supabase-adapter';
import {
  buildDeploymentConfigForApp,
  buildDeploymentConfigFromAdapter,
} from '@/lib/update-policies/build-deployment-config';
import { DEFAULT_SAFETY_CONFIG, type AppUpdatePolicy, type DeploymentConfig, type UpdateOnlyCompanionConfig } from '@/types/update-policies';

export type CartUpdatePolicyChoice = 'auto_update' | 'ignore';

export function parseCartUpdatePolicy(packageConfig: unknown): CartUpdatePolicyChoice | null {
  if (typeof packageConfig !== 'object' || packageConfig === null || Array.isArray(packageConfig)) {
    return null;
  }
  const value = (packageConfig as Record<string, unknown>).updatePolicy;
  return value === 'auto_update' || value === 'ignore' ? value : null;
}

export type EnsureUpdatePolicyResult =
  | { status: 'saved' }
  | { status: 'skipped'; reason: 'not_configured' | 'config_unavailable' | 'no_policy_change' }
  | { status: 'error'; error: unknown };

// A settings edit changes the revision without deploying an app. Check both
// links, since a new manual split can finish either half first. Upload IDs
// can differ from job IDs, and completion order is independent of retries.
async function canMergeAutomaticLinks(database: DatabaseAdapter, policy: AppUpdatePolicy, job: PackagingJob, child: boolean) {
  if (job.packager_policy_order == null || job.auto_update_policy_id !== policy.id) return false;
  const { user_id, tenant_id, winget_id } = policy;
  const links = [
    { uploadId: policy.original_upload_history_id, isCompanion: false },
    { uploadId: policy.deployment_config?.updateOnlyCompanion?.uploadHistoryId, isCompanion: true },
  ];
  for (const { uploadId, isCompanion } of links) {
    if (!uploadId) continue;
    const upload = await database.uploadHistory.getLatest(user_id, tenant_id, winget_id, { uploadId });
    if (!upload?.packaging_job_id) continue;
    const other = await database.jobs.getById(upload.packaging_job_id);
    if (other?.packager_policy_order == null || other.packager_policy_order <= job.packager_policy_order) continue;
    // The other half of this automatic pair can finish during a settings save.
    if (isCompanion === child || !other.is_auto_update || other.auto_update_policy_id !== policy.id ||
        other.version !== job.version) return false;
    const companion = child ? job : other;
    const standard = child ? other : job;
    const config = companion.package_config;
    if (!config || typeof config !== 'object' || Array.isArray(config) || !config.updateOnlyCompanion ||
        (config.updateOnlyCompanionOf != null && config.updateOnlyCompanionOf !== standard.id)) return false;
  }
  return true;
}

/** Call after upload history exists. Deployment succeeds independently of this write. */
export async function ensureUpdatePolicy(args: {
  userId: string;
  tenantId: string;
  wingetId: string;
  policyType: CartUpdatePolicyChoice | null;
  deployedVersion: string;
  packagingJobId?: string;
  /** A delayed local result may only apply to the policy seen at deployment. */
  expectedPolicy?: string;
  /** Only the first HTTP report may merge a simultaneous scope-only save. */
  initialPolicy?: AppUpdatePolicy | null;
  /** The initial HTTP claim, never a delayed replay or direct recovery. */
  initialAutomaticJob?: PackagingJob;
  isAutoUpdate?: boolean;
  startOver?: boolean;
  splitStandardJobId?: string;
  updateOnlyCompanionOf?: string;
  separateUpdateOnlyApp?: boolean;
  updateOnlyCompanion?: boolean;
  intuneAppId?: string;
}): Promise<EnsureUpdatePolicyResult> {
  const { userId, tenantId, wingetId, policyType, deployedVersion, packagingJobId } = args;
  const unavailable = { status: 'skipped', reason: 'config_unavailable' } as const;

  try {
    const sqlite = isSqliteMode();
    if (!sqlite && !isSupabaseServerConfigured()) return { status: 'skipped', reason: 'not_configured' };
    const database = sqlite ? getDatabase() : supabaseDb;
    let deploymentConfig: DeploymentConfig | null = null;
    let originalUploadHistoryId: string | null = null;
    let companion: UpdateOnlyCompanionConfig | undefined;

    const policies = database.updatePolicies;
    const startOver = args.startOver === true && !args.isAutoUpdate;
    const isUnsplitNotify = !policyType && !args.separateUpdateOnlyApp && !args.updateOnlyCompanion;
    for (let attempt = 0; attempt < 3; attempt++) {
      const existing = await policies.getByKey(userId, tenantId, wingetId);
      let mergeLinksOnly = false;
      if (args.expectedPolicy !== undefined &&
          args.expectedPolicy !== (existing ? existing.id + ':' + existing.updated_at : 'absent')) {
        const initial = args.initialPolicy;
        if (args.isAutoUpdate && args.initialAutomaticJob && existing && args.expectedPolicy.startsWith(existing.id + ':') &&
            await canMergeAutomaticLinks(database, existing, args.initialAutomaticJob, !!args.updateOnlyCompanion)) {
          mergeLinksOnly = true;
        } else if (!initial || !existing || initial.id !== existing.id || initial.auto_update_scope === existing.auto_update_scope ||
            initial.policy_type !== existing.policy_type || initial.is_enabled !== existing.is_enabled ||
            initial.pinned_version !== existing.pinned_version || initial.original_upload_history_id !== existing.original_upload_history_id ||
            JSON.stringify(initial.deployment_config) !== JSON.stringify(existing.deployment_config)) {
          return { status: 'skipped', reason: 'no_policy_change' };
        }
      }
      const previousUpdateTime = existing ? Date.parse(existing.updated_at) : NaN;
      const updatedAt = new Date(Math.max(Date.now(), (previousUpdateTime || 0) + 1)).toISOString();

      // Automatic jobs carry a dispatch snapshot, not a new policy choice.
      // Rebuild a link-only patch against the latest settings on each attempt.
      if (args.isAutoUpdate && (!args.updateOnlyCompanion || mergeLinksOnly)) {
        if (!existing) return { status: 'skipped', reason: 'no_policy_change' };
        if (!packagingJobId) return unavailable;
        const upload = await database.uploadHistory.getLatest(userId, tenantId, wingetId, { packagingJobId });
        if (!upload?.id) return unavailable;
        const config = existing.deployment_config;
        const patch: Partial<AppUpdatePolicy> = { updated_at: updatedAt };
        if (args.updateOnlyCompanion) {
          if (!config?.updateOnlyCompanion) return { status: 'skipped', reason: 'no_policy_change' };
          if (!args.intuneAppId) return unavailable;
          patch.deployment_config = { ...config, updateOnlyCompanion: {
            ...config.updateOnlyCompanion, currentIntuneAppId: args.intuneAppId, uploadHistoryId: upload.id, deployedVersion,
          } };
        } else {
          patch.original_upload_history_id = upload.id;
          if (config?.pendingStandard) {
            if (!config.displayName) return { status: 'skipped', reason: 'no_policy_change' };
            patch.deployment_config = { ...config };
            delete patch.deployment_config.pendingStandard;
          }
        }
        const written = await policies.update(existing.id, userId, patch, existing.updated_at);
        if (written) return { status: 'saved' };
        continue;
      }

      const storedCompanion = existing?.deployment_config?.updateOnlyCompanion;
      // Ordinary Notify preserves the current policy. Starting over explicitly resets it.
      const preservePolicy = isUnsplitNotify && (!startOver || !existing);
      if (!storedCompanion && (preservePolicy ||
          (args.updateOnlyCompanion && !args.separateUpdateOnlyApp))) {
        return { status: 'skipped', reason: 'no_policy_change' };
      }

      const needsConfig = policyType === 'auto_update' || args.separateUpdateOnlyApp ||
        args.updateOnlyCompanion || isUnsplitNotify;
      // Ignore needs no deployment config. Keep its local upload identity so
      // the database can distinguish this write from a manual settings edit.
      if (!needsConfig && args.expectedPolicy !== undefined && packagingJobId && !originalUploadHistoryId) {
        const upload = await database.uploadHistory.getLatest(userId, tenantId, wingetId, { packagingJobId });
        if (!upload?.id) return unavailable;
        originalUploadHistoryId = upload.id;
      }
      if (needsConfig && !deploymentConfig && !companion) {
        const input = {
          userId, tenantId, wingetId, latestVersion: deployedVersion,
          ...(packagingJobId ? { packagingJobId } : {}),
        };
        const built = sqlite ? await buildDeploymentConfigFromAdapter(database, input)
          : await buildDeploymentConfigForApp(createServerClient(), input);
        if (built.status !== 'ok') return unavailable;

        if (args.updateOnlyCompanion) {
          const { intuneDisplayName, assignments, categories, allowAvailableUninstall, requirementRules } = built.deploymentConfig;
          if (!intuneDisplayName || !args.intuneAppId || !built.originalUploadHistoryId) return unavailable;
          companion = {
            intuneDisplayName,
            // Split jobs already contain only this app's assignments.
            assignments: assignments ?? [],
            categories,
            allowAvailableUninstall,
            requirementRules,
            ...(startOver && args.updateOnlyCompanionOf ? { standardJobId: args.updateOnlyCompanionOf } : {}),
            currentIntuneAppId: args.intuneAppId,
            uploadHistoryId: built.originalUploadHistoryId,
            deployedVersion,
          };
        } else {
          deploymentConfig = built.deploymentConfig;
          originalUploadHistoryId = built.originalUploadHistoryId;
        }
      }

      // A settings save can race dispatch or this write. On every retry merge
      // the completed deployment metadata with the latest saved choices.
      // A retry gets a new upload but still belongs to the original pair.
      const standardJobId = args.splitStandardJobId ?? packagingJobId;
      const keepCompanion = args.separateUpdateOnlyApp &&
        (!startOver || (standardJobId && storedCompanion?.standardJobId === standardJobId));
      let savedCompanion = companion ?? (keepCompanion ? storedCompanion : undefined);
      if (companion && storedCompanion && !args.separateUpdateOnlyApp) {
        savedCompanion = {
          ...storedCompanion,
          intuneDisplayName: companion.intuneDisplayName,
          requirementRules: companion.requirementRules,
          currentIntuneAppId: companion.currentIntuneAppId,
          uploadHistoryId: companion.uploadHistoryId,
          deployedVersion: companion.deployedVersion,
        };
      }
      // A companion finishing first has no standard deployment data to save yet.
      const base = companion
        ? existing ? existing.deployment_config : { pendingStandard: true as const }
        : deploymentConfig;
      const config = (savedCompanion ? { ...base, updateOnlyCompanion: savedCompanion } : base) as DeploymentConfig | null;

      if (existing) {
        const choice = policyType ?? (startOver ? 'notify' as const : null);
        // Applying a queued choice must not resume a policy paused by the
        // failure threshold. Only the settings flow clears that counter.
        const paused = choice === 'auto_update' && !existing.is_enabled &&
          existing.consecutive_failures >= DEFAULT_SAFETY_CONFIG.maxConsecutiveFailures;
        const standardFields = {
          original_upload_history_id: originalUploadHistoryId,
          ...(choice ? { policy_type: choice, pinned_version: null, is_enabled: !paused } : {}),
        };
        const written = await policies.update(existing.id, userId, {
          ...(companion ? {} : standardFields),
          deployment_config: config,
          updated_at: updatedAt,
        }, existing.updated_at);
        if (written) return { status: 'saved' };
      } else if (await policies.insertIfAbsent({
        user_id: userId, tenant_id: tenantId, winget_id: wingetId,
        policy_type: companion ? 'notify' : policyType ?? 'notify',
        deployment_config: config,
        original_upload_history_id: originalUploadHistoryId,
        updated_at: updatedAt,
      })) {
        return { status: 'saved' };
      }
    }

    return { status: 'error', error: new Error('Update policy changed during deployment completion') };
  } catch (error) {
    return { status: 'error', error };
  }
}
