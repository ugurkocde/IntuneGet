import { SOURCE_CHECK_ERROR } from './source-check';
import type { SupabaseClient } from '@supabase/supabase-js';
import { compareVersions } from '@/lib/version-compare';
import { splitUploadUncertain } from '@/lib/split-app';
import { ACTIVE_DEPLOYMENT_STATUSES, FAILED_DEPLOYMENT_STATUSES } from '@/lib/deployment-status-groups';
import { DEFAULT_SAFETY_CONFIG, type AppUpdatePolicy } from '@/types/update-policies';
import type { PackagingJob } from '@/lib/db/types';

type Scope = Pick<AppUpdatePolicy, 'user_id' | 'tenant_id' | 'winget_id'>;
type Attempt = Pick<PackagingJob, 'id' | 'created_at' | 'completed_at' | 'is_auto_update' | 'auto_update_policy_id' | 'cancelled_by' | 'archived_at' | 'status' | 'cancelled_at' |
  'error_code' | 'error_details' | 'github_run_id' | 'callback_run_id' | 'upload_started_at' | 'progress_percent' |
  'intune_app_id' | 'intune_app_url' | 'error_message'> & {
  package_config?: PackagingJob['package_config'];
  uncertain?: unknown;
  standardId?: string | null;
  updateMode?: string | null;
  localConfigurationRepair?: unknown;
  pendingPackagerPolicy?: string | null;
  packager_id?: string | null;
  directPolicy?: { job_id: string } | { job_id: string }[] | null;
};
type Claim = Pick<AppUpdatePolicy, 'updated_at' | 'last_auto_update_at'>;

export function companionRetryVersion(policy: AppUpdatePolicy, version: string) {
  const child = policy.deployment_config?.updateOnlyCompanion;
  if (!child?.currentIntuneAppId || !child.uploadHistoryId || typeof child.deployedVersion !== 'string' || !child.deployedVersion.trim() ||
      compareVersions(child.deployedVersion, version) >= 0) return;
  const last = policy.last_auto_update_at;
  if (last && !(Date.parse(last) < Date.now() - DEFAULT_SAFETY_CONFIG.rateLimits.cooldownMinutes * 60_000)) return;
  return child.deployedVersion;
}

function unresolvedDispatch(row: Attempt) {
  if (row.github_run_id || row.callback_run_id) return false;
  const details = row.error_details;
  return row.error_code === 'WORKFLOW_DISPATCH_UNCONFIRMED' || row.error_code === 'WORKFLOW_DISPATCH_UNRECONCILED' ||
    (details && typeof details === 'object' && 'workflow_dispatch_unconfirmed_at' in details &&
      details.workflow_dispatch_unconfirmed_at != null);
}

// Manual retries have no policy ID. Include them and archived jobs in both reads.
export async function companionAttempts(client: SupabaseClient | null, scope: Scope, version: string): Promise<Attempt[]> {
  if (!client) return (await import('@/lib/db/sqlite')).sqliteDeployedConfig.companionAttempts(scope, version);
  const rows: Attempt[] = [];
  let after: string | undefined;
  let total: number | undefined;
  for (;;) {
    const query = client.from('packaging_jobs')
      .select('id,created_at,completed_at,is_auto_update,uncertain:error_details->workflow_dispatch_unconfirmed_at,standardId:package_config->>updateOnlyCompanionOf,status,archived_at,cancelled_at,cancelled_by,auto_update_policy_id,error_code,error_details,error_message,github_run_id,callback_run_id,packager_id,upload_started_at,progress_percent,intune_app_id,intune_app_url,updateMode:package_config->>updateMode,localConfigurationRepair:package_config->localConfigurationRepair,pendingPackagerPolicy:package_config->>pendingPackagerPolicy,directPolicy:direct_packager_policies(job_id)', { count: 'exact' })
      .eq('user_id', scope.user_id).eq('tenant_id', scope.tenant_id).eq('winget_id', scope.winget_id)
      .eq('version', version).eq('package_config->>updateOnlyCompanion', 'true').order('id').limit(500);
    if (after) query.gt('id', after);
    const { data, error, count } = await query;
    if (error || !data || count == null || data.length > count || (total != null && rows.length + count !== total)) {
      throw new Error('Incomplete companion history');
    }
    total ??= count;
    rows.push(...data);
    if (rows.length === total) return rows;
    const last = data.at(-1)?.id;
    if (!last || (after && last <= after)) throw new Error('Incomplete companion history');
    after = last;
  }
}

export const companionHeld = { success: false, skipped: true, skipReason: 'No Update Only retry is due.' };
export const redundantCompanion = 'QA_REDUNDANT_COMPANION';
export const companionActive = {
  success: false, skipped: true, code: 'UPDATE_IN_PROGRESS' as const,
  skipReason: 'An Update Only deployment of this version is still in progress. Check Deployments for its status.',
};

// Rollback can archive a queued job without changing its status. Keep the attempt for the retry limit.
function attemptStatus(row: Attempt) {
  if ((row.archived_at != null || row.cancelled_at != null) && ACTIVE_DEPLOYMENT_STATUSES.includes(row.status)) return 'failed';
  return row.status;
}

export function companionUploadUncertain(row: Attempt) {
  const status = attemptStatus(row);
  if (status !== 'cancelled' && !FAILED_DEPLOYMENT_STATUSES.includes(status)) return false;
  // SQLite returns the original job. PostgREST reads only the needed fields
  // so large detection scripts and package settings stay out of the scan.
  return splitUploadUncertain({
    ...row, status, package_config: row.package_config ?? {
      updateMode: row.updateMode, pendingPackagerPolicy: row.pendingPackagerPolicy,
      localConfigurationRepair: row.localConfigurationRepair,
    },
  });
}

export function companionInProgress(rows: Attempt[]) {
  // A new standard attempt would invalidate an interrupted companion's
  // checkpoint and could force another upload of the very same version.
  return rows.some(row => {
    if (ACTIVE_DEPLOYMENT_STATUSES.includes(attemptStatus(row)) || companionUploadUncertain(row)) return true;
    // The primary-key relationship is one-to-one. Older PostgREST schemas
    // can expose a reverse relationship as an array instead.
    const direct = Array.isArray(row.directPolicy) ? row.directPolicy.length > 0 : !!row.directPolicy;
    return row.status === 'deployed' && (typeof row.pendingPackagerPolicy === 'string' || direct);
  });
}

export async function companionRetryDue(client: SupabaseClient | null, policy: AppUpdatePolicy, version: string) {
  if (!companionRetryVersion(policy, version)) return false;
  const rows = await companionAttempts(client, policy, version);
  if (companionInProgress(rows) || rows.some(row => unresolvedDispatch(row) || row.error_code === 'WORKFLOW_RESULT_UNKNOWN' ||
      row.status === 'completed' || row.status === 'deployed')) return false;
  // The cancel route's fallback writes only the status. System cancellations have a timestamp but no actor.
  if (rows.some(row => row.cancelled_by || (row.status === 'cancelled' && !row.cancelled_at))) return false;
  const attempts = rows.filter(row => row.auto_update_policy_id === policy.id &&
    !(row.status === 'duplicate_skipped' && row.error_code === redundantCompanion && row.archived_at &&
      !row.intune_app_id && !row.github_run_id && !row.callback_run_id && !row.upload_started_at) &&
    !(row.status === 'cancelled' && row.error_code === SOURCE_CHECK_ERROR));
  return attempts.length > 0 && attempts.length < DEFAULT_SAFETY_CONFIG.maxConsecutiveFailures &&
    attempts.every(row => row.status === 'cancelled' || FAILED_DEPLOYMENT_STATUSES.includes(attemptStatus(row)));
}

export async function companionBlock(
  client: SupabaseClient | null, policy: AppUpdatePolicy, version: string, retryOnly: boolean,
  claim: (patch: Claim) => Promise<boolean>,
) {
  if (!retryOnly) {
    if (!policy.deployment_config?.updateOnlyCompanion) return;
    const attempts = await companionAttempts(client, policy, version);
    if (companionInProgress(attempts)) return companionActive;
    // The local worker can settle its checkpoint between the initial policy
    // read and this check. Do not start a second copy from the old snapshot.
    if (attempts.some(row => row.status === 'deployed' && row.packager_id)) {
      if (client) {
        const { data, error } = await client.from('app_update_policies').select('id')
          .eq('id', policy.id).eq('user_id', policy.user_id).eq('tenant_id', policy.tenant_id)
          .eq('winget_id', policy.winget_id).eq('updated_at', policy.updated_at).maybeSingle();
        if (error) throw error;
        if (!data) return companionActive;
      } else {
        const { sqliteDb } = await import('@/lib/db/sqlite');
        const current = await sqliteDb.updatePolicies.getById(policy.id, policy.user_id);
        if (!current || current.updated_at !== policy.updated_at) return companionActive;
      }
    }
    return;
  }
  // A concurrent settings save or another check invalidates this snapshot.
  const now = Date.now();
  if (!await claim({
    last_auto_update_at: new Date(now).toISOString(),
    updated_at: new Date(Math.max(now, Date.parse(policy.updated_at) + 1)).toISOString(),
  }) || !await companionRetryDue(client, policy, version)) return companionHeld;
}
