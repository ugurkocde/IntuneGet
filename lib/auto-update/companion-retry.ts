import type { SupabaseClient } from '@supabase/supabase-js';
import { compareVersions } from '@/lib/version-compare';
import { ACTIVE_DEPLOYMENT_STATUSES, FAILED_DEPLOYMENT_STATUSES, SUCCEEDED_DEPLOYMENT_STATUSES } from '@/lib/deployment-status-groups';
import { DEFAULT_SAFETY_CONFIG, type AppUpdatePolicy } from '@/types/update-policies';
import type { PackagingJob } from '@/lib/db/types';

type Scope = Pick<AppUpdatePolicy, 'user_id' | 'tenant_id' | 'winget_id'>;
type Attempt = Pick<PackagingJob, 'auto_update_policy_id' | 'cancelled_by' | 'status' | 'cancelled_at' | 'error_code' | 'error_details' | 'github_run_id' | 'callback_run_id'>;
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
    .select('status,cancelled_at,cancelled_by,auto_update_policy_id,error_code,error_details,github_run_id,callback_run_id', { count: 'exact' })
    .eq('user_id', scope.user_id).eq('tenant_id', scope.tenant_id).eq('winget_id', scope.winget_id)
    .eq('version', version).eq('package_config->>updateOnlyCompanion', 'true');
  if (error || !data || data.length !== count) throw new Error('Incomplete companion history');
  return data;
}

export function companionInProgress(rows: Attempt[]) {
  return rows.some(row => ACTIVE_DEPLOYMENT_STATUSES.includes(row.status) || unresolved(row));
}

function disposition(rows: Attempt[], retryPolicyId?: string) {
  if (companionInProgress(rows)) return 'hold';
  if (rows.some(row => SUCCEEDED_DEPLOYMENT_STATUSES.includes(row.status))) return retryPolicyId ? 'hold' : 'reuse';
  if (retryPolicyId) {
    // The cancel route's fallback writes only the status. System cancellations have a timestamp but no actor.
    if (rows.some(row => row.cancelled_by || (row.status === 'cancelled' && !row.cancelled_at))) return 'hold';
    const attempts = rows.filter(row => row.auto_update_policy_id === retryPolicyId);
    if (!attempts.length || attempts.length >= DEFAULT_SAFETY_CONFIG.maxConsecutiveFailures ||
        attempts.some(row => row.status !== 'cancelled' && !FAILED_DEPLOYMENT_STATUSES.includes(row.status))) return 'hold';
  }
  return 'create';
}

export async function companionRetryDue(client: SupabaseClient | null, policy: AppUpdatePolicy, version: string) {
  return Boolean(companionRetryVersion(policy, version)) &&
    disposition(await companionAttempts(client, policy, version), policy.id) === 'create';
}

export async function planCompanion(
  client: SupabaseClient | null, policy: AppUpdatePolicy, version: string, retryOnly: boolean,
  claim: (patch: Claim) => Promise<boolean>,
) {
  if (!policy.deployment_config?.updateOnlyCompanion) return retryOnly ? 'hold' : 'create';
  if (!retryOnly) return disposition(await companionAttempts(client, policy, version));
  // A concurrent settings save or another check invalidates this snapshot.
  const now = Date.now();
  if (!await claim({
    last_auto_update_at: new Date(now).toISOString(),
    updated_at: new Date(Math.max(now, Date.parse(policy.updated_at) + 1)).toISOString(),
  })) return 'hold';
  return disposition(await companionAttempts(client, policy, version), policy.id);
}

export const companionHeld = { success: false, skipped: true, skipReason: 'No Update Only retry is due.' };
