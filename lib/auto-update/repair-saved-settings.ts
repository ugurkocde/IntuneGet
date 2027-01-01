import { isDeepStrictEqual } from 'node:util';
import { readDeployedApp } from '@/lib/db/deployed-app';
import { buildCartItemRequirementRules } from '@/lib/requirement-rules';
import type { getServerClientOrNull } from '@/lib/supabase';
import { isObject, parsePackageAssignments, parsePackageCategories } from '@/lib/update-policies/build-deployment-config';
import type { Json } from '@/types/database';
import type { AppUpdatePolicy, DeploymentConfig } from '@/types/update-policies';

export const savedSettingsUnverified = {
  success: false, skipped: true, code: 'SAVED_SETTINGS_UNVERIFIED',
  skipReason: 'Saved app settings could not be verified. No update was started. Try again shortly.',
} as const;

type Client = ReturnType<typeof getServerClientOrNull>;
const settingsSyncCutoff = Date.parse('2026-12-27T11:42:00Z');

async function savedLists(client: Client, policy: AppUpdatePolicy, uploadId: string | null | undefined,
  appId: string | null | undefined, current: DeploymentConfig | NonNullable<DeploymentConfig['updateOnlyCompanion']>) {
  if (!uploadId || !appId) return;
  const { user_id: user, tenant_id: tenant, winget_id: winget } = policy;
  let jobId;
  if (client) {
    const { data, error } = await client.from('upload_history').select('packaging_job_id').is('removed_at', null)
      .eq('id', uploadId).eq('user_id', user).eq('intune_tenant_id', tenant)
      .eq('winget_id', winget).eq('intune_app_id', appId).maybeSingle();
    if (error) throw error;
    jobId = data?.packaging_job_id;
  } else {
    jobId = (await import('@/lib/db/sqlite')).sqliteDeployedConfig.uploadJob(policy, uploadId, appId);
  }
  if (!jobId) return;
  const job = await readDeployedApp(client, user, tenant, winget, appId);
  if (!job || job.id !== jobId || job.archived_at || !job.rawPackageConfig) return;

  // Newer completions can legitimately have older lists than the policy.
  // Ignore callback writes, heartbeats during cleanup and dependency rewires.
  const completed = Date.parse(job.completed_at ?? '');
  const heartbeat = job.packager_heartbeat_at == null ? completed : Date.parse(job.packager_heartbeat_at);
  if (!(completed < settingsSyncCutoff && Date.parse(job.updated_at) > Math.max(completed, heartbeat) + 120_000)) return;
  const raw = job.rawPackageConfig;
  if (Array.isArray(raw.relationships) && raw.relationships.some(r => isObject(r) && r.relationshipType === 'dependency')) return;

  const fields: Pick<DeploymentConfig, 'assignments' | 'categories' | 'requirementRules'> = {};
  const source = job.package_config;
  if (Array.isArray(raw.assignments) && isObject(source) && source.assignmentsSource !== 'carryOver' &&
      source.assignmentsSource !== 'settings' && !('assignmentsSource' in current && current.assignmentsSource === 'settings')) {
    const assignments = parsePackageAssignments(raw);
    if (!isDeepStrictEqual(assignments, parsePackageAssignments(current))) {
      fields.assignments = assignments;
      if (!current.requirementRules?.length) {
        const rules = buildCartItemRequirementRules(policy.deployment_config!.displayName, job.installer_type ?? 'exe',
          typeof source.productCode === 'string' ? source.productCode : undefined, assignments, job.version,
          { wingetId: policy.winget_id, uninstallCommand: source.uninstallCommand ?? policy.deployment_config!.uninstallCommand,
            installScope: source.installScope ?? policy.deployment_config!.installScope });
        if (rules) fields.requirementRules = rules;
      }
    }
  }
  if (Array.isArray(raw.categories)) {
    const categories = parsePackageCategories({ categories: raw.categories });
    if (!isDeepStrictEqual(categories, parsePackageCategories(current))) fields.categories = categories;
  }
  return fields.assignments || fields.categories ? fields : undefined;
}

/** Repair both halves in one guarded write. False defers dispatch until the next policy read. */
export async function repairSavedSettings(client: Client, policy: AppUpdatePolicy, appId?: string | null): Promise<boolean> {
  const config = policy.deployment_config;
  if (!config || config.pendingStandard) return true;
  try {
    const companion = config.updateOnlyCompanion;
    const standard = await savedLists(client, policy, policy.original_upload_history_id, appId, config);
    const second = companion && await savedLists(client, policy, companion.uploadHistoryId, companion.currentIntuneAppId,
      { ...companion, categories: companion.categories ?? config.categories });
    if (!standard && !second) return true;
    const next = { ...config, ...standard };
    if (standard?.assignments) {
      delete next.assignedGroups;
      next.assignmentsSource = 'settings';
    }
    if (companion) {
      // A legacy companion inherited the previous standard categories at dispatch.
      next.updateOnlyCompanion = { ...companion,
        ...(standard?.categories && !companion.categories ? { categories: config.categories ?? [] } : {}), ...second };
    }

    let updated_at = new Date(Math.max(Date.now(), Date.parse(policy.updated_at) + 1)).toISOString();
    if (client) {
      const { data, error } = await client.from('app_update_policies')
        .update({ deployment_config: next as unknown as Json, updated_at, scheduler_backfill: true })
        .eq('id', policy.id).eq('user_id', policy.user_id).eq('tenant_id', policy.tenant_id)
        .eq('winget_id', policy.winget_id).eq('updated_at', policy.updated_at).select('updated_at').maybeSingle();
      if (error || !data) return false;
      updated_at = data.updated_at;
    } else if (!(await import('@/lib/db/sqlite')).sqliteDeployedConfig.savePolicySettings(policy, next, updated_at)) {
      return false;
    }
    policy.deployment_config = next;
    policy.updated_at = updated_at;
    return true;
  } catch {
    // Read errors can contain customer data. Leave the policy and failure counter alone.
    return false;
  }
}
