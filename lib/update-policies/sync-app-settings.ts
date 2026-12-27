import { getDatabase } from '@/lib/db';
import { getLatestSupabaseUpload } from '@/lib/db/supabase-upload-history';
import type { getServerClientOrNull } from '@/lib/supabase';
import type { Json } from '@/types/database';
import type { DeploymentConfig } from '@/types/update-policies';

type Client = ReturnType<typeof getServerClientOrNull>;
type Settings = Pick<DeploymentConfig, 'assignments' | 'categories' | 'allowAvailableUninstall' | 'requirementRules'> & {
  userId: string;
  tenantId: string;
  wingetId: string;
  intuneAppId: string;
  isCompanion: boolean;
};

/** Merge only settings already applied to Graph and the exact deployed job. */
export async function syncAppSettings(supabase: Client, edit: Settings): Promise<boolean> {
  const { userId, tenantId, wingetId, intuneAppId, assignments, categories, allowAvailableUninstall } = edit;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = supabase
        ? await supabase.from('app_update_policies').select('id, deployment_config, updated_at')
          .eq('user_id', userId).eq('tenant_id', tenantId).eq('winget_id', wingetId)
          .maybeSingle().then(({ data, error }) => {
            if (error) throw error;
            return data;
          })
        : await getDatabase().updatePolicies.getByKey(userId, tenantId, wingetId);
      if (!row?.deployment_config || typeof row.deployment_config !== 'object' || Array.isArray(row.deployment_config)) return true;
      const config = row.deployment_config as DeploymentConfig;
      const companion = config.updateOnlyCompanion;
      const fields = {
        ...(assignments ? { assignments } : {}),
        ...(categories ? { categories } : {}),
        ...(allowAvailableUninstall !== undefined ? { allowAvailableUninstall } : {}),
      };
      const next = { ...config };
      if (companion?.currentIntuneAppId === intuneAppId) {
        next.updateOnlyCompanion = { ...companion, ...fields };
        if (edit.requirementRules && !companion.requirementRules?.length) {
          next.updateOnlyCompanion.requirementRules = edit.requirementRules;
        }
      } else {
        if (config.pendingStandard || edit.isCompanion) return true;
        // Match the source selection used by the scheduled update. The original
        // upload can point to an older app after supersedence.
        const filter = { intuneDisplayName: config.intuneDisplayName ?? null };
        const source = supabase
          ? await getLatestSupabaseUpload(supabase, userId, tenantId, wingetId, filter)
          : await getDatabase().uploadHistory.getLatest(userId, tenantId, wingetId, filter);
        if (source?.intune_app_id !== intuneAppId) return true;
        Object.assign(next, fields);
        // Older split policies inherited the standard categories at dispatch.
        // Keep that previous list until the companion itself is edited.
        if (categories && companion && !companion.categories) {
          next.updateOnlyCompanion = { ...companion, categories: config.categories ?? [] };
        }
        if (assignments) {
          delete next.assignedGroups;
          next.assignmentsSource = 'settings';
          if (edit.requirementRules && !config.requirementRules?.length) next.requirementRules = edit.requirementRules;
        }
      }

      if (!row.updated_at) return false;
      const updated_at = new Date(Math.max(Date.now(), Date.parse(row.updated_at) + 1)).toISOString();
      if (supabase) {
        const { data, error } = await supabase.from('app_update_policies')
          .update({ deployment_config: next as unknown as Json, updated_at })
          .eq('id', row.id).eq('user_id', userId).eq('tenant_id', tenantId).eq('winget_id', wingetId)
          .eq('updated_at', row.updated_at).select('id').maybeSingle();
        if (error) return false;
        if (data) return true;
      } else if (await getDatabase().updatePolicies.update(row.id, userId, {
        deployment_config: next, updated_at,
      }, row.updated_at)) return true;
    }
  } catch {
    // Database errors can contain customer data. The caller reports a retryable conflict.
  }
  return false;
}
