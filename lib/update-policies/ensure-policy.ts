/**
 * Save the update policy selected at deployment. A split deployment keeps its
 * companion and standard configuration on the same user, tenant and app row.
 */

import { createServerClient, isSupabaseServerConfigured } from '@/lib/supabase';
import { getDatabase, isSqliteMode } from '@/lib/db';
import { supabaseDb } from '@/lib/db/supabase-adapter';
import {
  buildDeploymentConfigForApp,
  buildDeploymentConfigFromAdapter,
} from '@/lib/update-policies/build-deployment-config';
import type { DeploymentConfig, UpdateOnlyCompanionConfig } from '@/types/update-policies';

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
      if (args.expectedPolicy !== undefined &&
          args.expectedPolicy !== (existing ? existing.id + ':' + existing.updated_at : 'absent')) {
        return { status: 'skipped', reason: 'no_policy_change' };
      }
      const previousUpdateTime = existing ? Date.parse(existing.updated_at) : NaN;
      const updatedAt = new Date(Math.max(Date.now(), (previousUpdateTime || 0) + 1)).toISOString();

      // Automatic jobs carry a dispatch snapshot, not a new policy choice.
      // Only advance the standard upload, retrying against the latest settings.
      if (args.isAutoUpdate && !args.updateOnlyCompanion) {
        if (!existing || (existing.deployment_config?.pendingStandard && !existing.deployment_config.displayName)) {
          return { status: 'skipped', reason: 'no_policy_change' };
        }
        if (!packagingJobId) return unavailable;
        const upload = await database.uploadHistory.getLatest(userId, tenantId, wingetId, { packagingJobId });
        if (!upload?.id) return unavailable;
        const config = existing.deployment_config?.pendingStandard ? { ...existing.deployment_config } : undefined;
        if (config) delete config.pendingStandard;
        const written = await policies.update(existing.id, userId, {
          original_upload_history_id: upload.id,
          ...(config ? { deployment_config: config } : {}),
          updated_at: updatedAt,
        }, existing.updated_at);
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
        const standardFields = {
          original_upload_history_id: originalUploadHistoryId,
          ...(choice ? { policy_type: choice, pinned_version: null, is_enabled: true } : {}),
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
