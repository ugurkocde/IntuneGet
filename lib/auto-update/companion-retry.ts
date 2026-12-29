import { SOURCE_CHECK_ERROR } from './source-check';
import type { SupabaseClient } from '@supabase/supabase-js';
import { compareVersions } from '@/lib/version-compare';
import { ACTIVE_DEPLOYMENT_STATUSES, FAILED_DEPLOYMENT_STATUSES } from '@/lib/deployment-status-groups';
import { DEFAULT_SAFETY_CONFIG, type AppUpdatePolicy } from '@/types/update-policies';
import type { PackagingJob } from '@/lib/db/types';

type Scope = Pick<AppUpdatePolicy, 'user_id' | 'tenant_id' | 'winget_id'>;
type Attempt = Pick<PackagingJob, 'auto_update_policy_id' | 'cancelled_by' | 'archived_at' | 'status' | 'cancelled_at' | 'error_code' | 'error_details' | 'github_run_id' | 'callback_run_id'>;
type Claim = Pick<AppUpdatePolicy, 'updated_at' | 'last_auto_update_at'>;

export function companionRetryVersion(policy: AppUpdatePolicy, version: string) {
  const child = policy.deployment_config?.updateOnlyCompanion;
  if (!child?.currentIntuneAppId || !child.uploadHistoryId || typeof child.deployedVersion !== 'string' || !child.deployedVersion.trim() ||
      compareVersions(child.deployedVersion, version) >= 0) return;
  const last = policy.last_auto_update_at;
  if (last && !(Date.parse(last) < Date.now() - DEFAULT_SAFETY_CONFIG.rateLimits.cooldownMinutes * 60_000)) return;
  return child.deployedVersion;
}

function unresolved(row: Attempt) {
  if (row.github_run_id || row.callback_run_id) return false;
  const details = row.error_details;
  return row.error_code === 'WORKFLOW_DISPATCH_UNCONFIRMED' || row.error_code === 'WORKFLOW_DISPATCH_UNRECONCILED' ||
    (details && typeof details === 'object' && 'workflow_dispatch_unconfirmed_at' in details &&
      details.workflow_dispatch_unconfirmed_at != null);
}

// Manual retries have no policy ID. Include them and archived jobs in both reads.
export async function companionAttempts(client: SupabaseClient | null, scope: Scope, version: string): Promise<Attempt[]> {
  if (!client) return (await import('@/lib/db/sqlite')).sqliteDeployedConfig.companionAttempts(scope, version);
  const { data, error, count } = await client.from('packaging_jobs')
    .select('status,archived_at,cancelled_at,cancelled_by,auto_update_policy_id,error_code,error_details,github_run_id,callback_run_id', { count: 'exact' })
    .eq('user_id', scope.user_id).eq('tenant_id', scope.tenant_id).eq('winget_id', scope.winget_id)
    .eq('version', version).eq('package_config->>updateOnlyCompanion', 'true');
  if (error || !data || data.length !== count) throw new Error('Incomplete companion history');
  return data;
}

export const companionHeld = { success: false, skipped: true, skipReason: 'No Update Only retry is due.' };
export const companionActive = {
  success: false, skipped: true, code: 'UPDATE_IN_PROGRESS' as const,
  skipReason: 'An Update Only deployment of this version is still in progress. Check Deployments for its status.',
};

// Rollback can archive a queued job without changing its status. Keep the attempt for the retry limit.
function attemptStatus(row: Attempt) {
  if ((row.archived_at != null || row.cancelled_at != null) && ACTIVE_DEPLOYMENT_STATUSES.includes(row.status)) return 'failed';
  return row.status;
}

export function companionInProgress(rows: Attempt[]) {
  return rows.some(row => ACTIVE_DEPLOYMENT_STATUSES.includes(attemptStatus(row)));
}

export async function companionRetryDue(client: SupabaseClient | null, policy: AppUpdatePolicy, version: string) {
  if (!companionRetryVersion(policy, version)) return false;
  const rows = await companionAttempts(client, policy, version);
  if (companionInProgress(rows) || rows.some(row => unresolved(row) || row.status === 'completed' || row.status === 'deployed')) return false;
  // The cancel route's fallback writes only the status. System cancellations have a timestamp but no actor.
  if (rows.some(row => row.cancelled_by || (row.status === 'cancelled' && !row.cancelled_at))) return false;
  const attempts = rows.filter(row => row.auto_update_policy_id === policy.id &&
    !(row.status === 'cancelled' && row.error_code === SOURCE_CHECK_ERROR));
  return attempts.length > 0 && attempts.length < DEFAULT_SAFETY_CONFIG.maxConsecutiveFailures &&
    attempts.every(row => row.status === 'cancelled' || FAILED_DEPLOYMENT_STATUSES.includes(attemptStatus(row)));
}

export async function companionBlock(
  client: SupabaseClient | null, policy: AppUpdatePolicy, version: string, retryOnly: boolean,
  claim: (patch: Claim) => Promise<boolean>,
) {
  if (!retryOnly) {
    if (policy.deployment_config?.updateOnlyCompanion && companionInProgress(await companionAttempts(client, policy, version))) return companionActive;
    return;
  }
  // A concurrent settings save or another check invalidates this snapshot.
  const now = Date.now();
  if (!await claim({
    last_auto_update_at: new Date(now).toISOString(),
    updated_at: new Date(Math.max(now, Date.parse(policy.updated_at) + 1)).toISOString(),
  }) || !await companionRetryDue(client, policy, version)) return companionHeld;
}
