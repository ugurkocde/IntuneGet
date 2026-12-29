import { removalCutoff } from './stop-tracking';
import { splitAppRole } from '@/lib/split-app';
import type { Json } from '@/types/database';
import { isSqliteMode } from '@/lib/db';
import { getLatestSupabaseUpload } from '@/lib/db/supabase-upload-history';
import type { DeploymentConfig } from '@/types/update-policies';
import type { getServerClientOrNull } from '@/lib/supabase';

// Content jobs replace the installer but omit settings kept by Intune. A later
// settings patch can write any of these fields onto a content job, including [].
const retainedFields = [
  'assignments', 'assignedGroups', 'categories', 'relationships', 'espProfiles',
  'allowAvailableUninstall', 'allowAvailableUninstallSource', 'assignmentMigration', 'updatePolicy',
  'separateUpdateOnlyApp', 'updateOnlyCompanion', 'updateOnlyCompanionOf', 'intuneDisplayName',
];

// Legacy automatic jobs used [] to request a copy. A settings save on
// that job can also be [], but records the origin of the replacement.
function copiedAssignments(config: Record<string, Json | undefined>, automatic: boolean) {
  if (config.assignmentsSource === 'carryOver') return true;
  if (!automatic || !config.sourceIntuneAppId || config.assignmentsSource === 'settings' ||
      (Array.isArray(config.assignments) && config.assignments.length)) return false;
  const migration = config.assignmentMigration;
  const nested = migration && typeof migration === 'object' && !Array.isArray(migration)
    ? migration.carryOverAssignments : undefined;
  return (nested ?? config.carryOverAssignments) === true;
}

export class DeploymentHistoryUnavailable extends Error {}

export async function readDeployedApp(
  supabase: ReturnType<typeof getServerClientOrNull>,
  userId: string, tenantId: string, wingetId: string, intuneAppId: string | null
) {
  const cutoff = supabase && await removalCutoff(supabase, userId, tenantId, wingetId);
  let job;
  if (supabase) {
    let query = supabase.from('packaging_jobs').select('id, package_config, is_auto_update, completed_at, intune_app_id, updated_at, packager_heartbeat_at, archived_at, version, architecture, install_scope, installer_type, uninstall_command')
      .eq('user_id', userId).eq('tenant_id', tenantId).eq('winget_id', wingetId).eq('status', 'deployed');
    if (cutoff) query = query.gt('completed_at', cutoff);
    if (intuneAppId !== null) query = query.eq('intune_app_id', intuneAppId);
    const { data, error } = await query
      .order('completed_at', { ascending: false }).order('created_at', { ascending: false })
      .order('id', { ascending: false }).limit(1).maybeSingle();
    if (error && intuneAppId !== null) throw error;
    job = error ? null : data;
  } else {
    if (!isSqliteMode()) throw new Error('Deployment database unavailable');
    const { sqliteDeployedConfig } = await import('@/lib/db/sqlite');
    job = sqliteDeployedConfig.history(userId, tenantId, wingetId, intuneAppId, 0, 1)[0];
  }

  if (!job) return null;
  const raw = job.package_config;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...job, sourceId: null, rawPackageConfig: null };
  const config: Record<string, Json | undefined> = { ...raw };
  config.version ??= job.version;
  config.architecture ??= job.architecture ?? undefined;
  config.installScope ??= job.install_scope ?? undefined;
  config.installerType ??= job.installer_type ?? undefined;
  if (config.installerType === 'msix') config.uninstallCommand ??= job.uninstall_command ?? undefined;

  let sourceId = job.id;
  let automatic = !!job.is_auto_update || !!config.autoUpdateHistoryId;
  let copied = copiedAssignments(raw, automatic);
  if (config.updateMode === 'sameApp') {
    const appId = job.intune_app_id;
    const pageSize = 25;
    const maxRows = 200;
    let found = false;
    history: for (let offset = 0; appId && !found && offset < maxRows; offset += pageSize) {
      const historyQuery = supabase?.from('packaging_jobs').select('id, package_config, is_auto_update')
          .eq('user_id', userId).eq('tenant_id', tenantId).eq('winget_id', wingetId)
          .eq('intune_app_id', appId).eq('status', 'deployed');
      if (cutoff) historyQuery?.gt('completed_at', cutoff);
      const rows = historyQuery
        ? (await historyQuery.order('completed_at', { ascending: false }).order('created_at', { ascending: false })
          .order('id', { ascending: false }).range(offset, offset + pageSize - 1).throwOnError()).data
        : (await import('@/lib/db/sqlite')).sqliteDeployedConfig.history(userId, tenantId, wingetId, appId, offset, pageSize);
      if (!offset && rows[0]?.id !== job.id) throw new Error('Deployment changed during lookup');
      for (const row of rows) {
        const prior = row.package_config;
        if (!prior || typeof prior !== 'object' || Array.isArray(prior)) break history;
        // Only settings saves put a list on a content job, including [].
        const hasSavedList = Array.isArray(config.assignments);
        // Only inherit the settings marker from the row supplying the list.
        if (!hasSavedList && Array.isArray(prior.assignments) && prior.assignmentsSource === 'settings') {
          config.assignmentsSource = 'settings';
        }
        for (const field of retainedFields) {
          if (config[field] == null && field in prior) config[field] = prior[field];
        }
        if (prior.updateMode !== 'sameApp') {
          sourceId = row.id;
          automatic = !!row.is_auto_update || !!prior.autoUpdateHistoryId;
          copied = !hasSavedList && copiedAssignments(prior, automatic);
          found = true;
          break;
        }
      }
      if (rows.length < pageSize) break;
    }
    if (!found) {
      if (intuneAppId === null) throw new DeploymentHistoryUnavailable();
      return null;
    }
  }

  if (copied) config.assignmentsSource = 'carryOver';
  else if (config.assignmentsSource === 'carryOver') delete config.assignmentsSource;

  // The linked job identifies the standard half even before deployment
  // or after a failure. The standard job itself must still be deployed.
  if (automatic && !config.separateUpdateOnlyApp && !config.updateOnlyCompanion) {
    const hasCompanion = supabase
      ? (await supabase.from('packaging_jobs').select('id')
        .eq('user_id', userId).eq('tenant_id', tenantId).eq('winget_id', wingetId)
        .eq('package_config->>updateOnlyCompanion', 'true')
        .eq('package_config->>updateOnlyCompanionOf', sourceId).limit(1).maybeSingle().throwOnError()).data
      : (await import('@/lib/db/sqlite')).sqliteDeployedConfig.hasCompanion(userId, tenantId, wingetId, sourceId);
    if (hasCompanion) config.separateUpdateOnlyApp = true;
    else if (job.intune_app_id) {
      // A skipped or failed companion insert leaves no linked job. Only the
      // current standard source of the split policy needs the same protection.
      const policy = supabase
        ? (await supabase.from('app_update_policies').select('deployment_config')
          .eq('user_id', userId).eq('tenant_id', tenantId).eq('winget_id', wingetId)
          .maybeSingle().throwOnError()).data
        : await (await import('@/lib/db/sqlite')).sqliteDb.updatePolicies.getByKey(userId, tenantId, wingetId);
      const deployment = policy?.deployment_config as DeploymentConfig | null;
      const companionId = deployment?.updateOnlyCompanion?.currentIntuneAppId;
      if (companionId && companionId !== job.intune_app_id && !deployment?.pendingStandard) {
        const filter = { intuneDisplayName: deployment?.intuneDisplayName ?? null };
        const source = supabase
          ? await getLatestSupabaseUpload(supabase, userId, tenantId, wingetId, filter)
          : await (await import('@/lib/db/sqlite')).sqliteDb.uploadHistory.getLatest(userId, tenantId, wingetId, filter);
        if (source?.intune_app_id === job.intune_app_id) config.separateUpdateOnlyApp = true;
      }
    }
  }
  return { ...job, sourceId, rawPackageConfig: raw, package_config: config };
}

type Deployment = Awaited<ReturnType<typeof readDeployedApp>>;

function knownSettings(job: Deployment): (Record<string, Json | undefined> & { assignments: Json[] }) | null {
  const config = job?.package_config;
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      config.assignmentsSource === 'carryOver' || !Array.isArray(config.assignments)) return null;
  const companion = splitAppRole(config) === 'companion';
  if (!config.assignments.every(a => a && typeof a === 'object' && !Array.isArray(a) &&
    (companion ? a.intent === 'updateOnly' || (a.type === 'exclusionGroup' && a.intent === 'required') : a.intent === 'available' || a.intent === 'required' || a.intent === 'uninstall'))) return null;
  return { ...config, assignments: config.assignments };
}

function categoryIds(categories: Json | undefined) {
  return JSON.stringify(Array.isArray(categories) ? categories.map(category =>
    category && typeof category === 'object' && !Array.isArray(category) ? category.id : category
  ).sort() : []);
}

// The link names the original standard job, never the latest content replacement.
// Require the current history of both apps to lead back to the same unique link.
export async function readDeploymentPair(
  supabase: ReturnType<typeof getServerClientOrNull>,
  userId: string, tenantId: string, wingetId: string, selected: Deployment
) {
  const role = splitAppRole(selected?.package_config);
  const settings = knownSettings(selected);
  if (!role || !selected?.sourceId || !selected.intune_app_id || !settings) return null;
  const sourceId = role === 'standard' ? selected.sourceId : settings.updateOnlyCompanionOf;
  if (typeof sourceId !== 'string' || !sourceId) return null;

  const sqlite = !supabase ? (await import('@/lib/db/sqlite')).sqliteDeployedConfig : null;
  const links = supabase
    ? (await supabase.from('packaging_jobs').select('id, intune_app_id')
      .eq('user_id', userId).eq('tenant_id', tenantId).eq('winget_id', wingetId).eq('status', 'deployed')
      .eq('package_config->>updateOnlyCompanion', 'true').eq('package_config->>updateOnlyCompanionOf', sourceId)
      .or('package_config->>updateMode.is.null,package_config->>updateMode.neq.sameApp')
      .limit(2).throwOnError()).data
    : sqlite!.companions(userId, tenantId, wingetId, sourceId);
  if (links.length !== 1 || !links[0].intune_app_id) return null;
  const companion = links[0].intune_app_id;
  if (role === 'companion' && selected.intune_app_id !== companion) return null;
  const standard = role === 'standard' ? selected.intune_app_id : supabase
    ? (await supabase.from('packaging_jobs').select('intune_app_id')
      .eq('user_id', userId).eq('tenant_id', tenantId).eq('winget_id', wingetId).eq('status', 'deployed')
      .eq('id', sourceId).maybeSingle().throwOnError()).data?.intune_app_id
    : sqlite!.standardAppId(userId, tenantId, wingetId, sourceId);
  if (!standard || standard.toLowerCase() === companion.toLowerCase()) return null;

  const other = await readDeployedApp(supabase, userId, tenantId, wingetId, role === 'standard' ? companion : standard);
  const main = role === 'standard' ? selected : other;
  const child = role === 'companion' ? selected : other;
  const mainConfig = knownSettings(main);
  const childConfig = knownSettings(child);
  if (!mainConfig || !childConfig || main?.sourceId !== sourceId || child?.sourceId !== links[0].id ||
      main.intune_app_id !== standard || child.intune_app_id !== companion ||
      splitAppRole(mainConfig) !== 'standard' || splitAppRole(childConfig) !== 'companion' ||
      childConfig.updateOnlyCompanionOf !== sourceId) return null;
  // The pair editor shows shared exclusions once, including legacy one-sided exclusions.
  const excluded = new Set<string>();
  const assignments = [...mainConfig.assignments, ...childConfig.assignments].filter(a => {
    if (!a || typeof a !== 'object' || Array.isArray(a) || a.type !== 'exclusionGroup') return true;
    if (typeof a.groupId !== 'string') return true;
    const id = a.groupId.toLowerCase();
    if (excluded.has(id)) return false;
    excluded.add(id);
    return true;
  });
  // Only report differences that saving the merged list can repair.
  const missingExclusions = (list: Json[]) => {
    const missing = new Set(excluded);
    let targeted = false;
    for (const a of list) {
      if (!a || typeof a !== 'object' || Array.isArray(a)) continue;
      if (a.type !== 'exclusionGroup') targeted = true;
      if (typeof a.groupId === 'string') missing.delete(a.groupId.toLowerCase());
    }
    return targeted && missing.size > 0;
  };
  return { pair: { standard, companion }, main, child,
    savedAssignments: { standard: mainConfig.assignments, companion: childConfig.assignments },
    pairDifferences: {
      exclusions: missingExclusions(mainConfig.assignments) || missingExclusions(childConfig.assignments),
      categories: categoryIds(mainConfig.categories) !== categoryIds(childConfig.categories),
      uninstall: (mainConfig.allowAvailableUninstall === true) !== (childConfig.allowAvailableUninstall === true),
    },
    config: { ...settings, assignments } };
}
