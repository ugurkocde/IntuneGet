import { compareVersions } from '@/lib/version-compare';
import { ACTIVE_DEPLOYMENT_STATUSES, FAILED_DEPLOYMENT_STATUSES, SUCCEEDED_DEPLOYMENT_STATUSES } from '@/lib/deployment-status-groups';
import { DEFAULT_SAFETY_CONFIG, type AppUpdatePolicy } from '@/types/update-policies';
import type { PackagingJob } from '@/lib/db/types';

type Attempt = Pick<PackagingJob, 'status' | 'cancelled_at' | 'error_code' | 'error_details' | 'github_run_id' | 'callback_run_id'>;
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

// Include archived rows. Only a series of confirmed failures can be retried.
function disposition(rows: Attempt[]) {
  if (rows.some(row => ACTIVE_DEPLOYMENT_STATUSES.includes(row.status) || unresolved(row))) return 'hold';
  if (rows.some(row => SUCCEEDED_DEPLOYMENT_STATUSES.includes(row.status))) return 'reuse';
  if (rows.some(row => row.cancelled_at || !FAILED_DEPLOYMENT_STATUSES.includes(row.status)) ||
      rows.length >= DEFAULT_SAFETY_CONFIG.maxConsecutiveFailures) return 'omit';
  return rows.length ? 'retry' : 'new';
}

export async function planCompanion(
  policy: AppUpdatePolicy, version: string, retryOnly: boolean,
  read: () => Promise<Attempt[]>, claim: (patch: Claim) => Promise<boolean>,
) {
  if (!policy.deployment_config?.updateOnlyCompanion) return retryOnly ? 'hold' : 'new';
  if (retryOnly && !companionRetryVersion(policy, version)) return 'hold';
  const state = disposition(await read());
  if (!retryOnly) return state;
  if (state !== 'retry') return 'hold';
  // A concurrent settings save or another check invalidates this snapshot.
  const now = Date.now();
  if (!await claim({
    last_auto_update_at: new Date(now).toISOString(),
    updated_at: new Date(Math.max(now, Date.parse(policy.updated_at) + 1)).toISOString(),
  })) return 'hold';
  return disposition(await read()) === 'retry' ? 'retry' : 'hold';
}

export const companionHeld = { success: false, skipped: true, skipReason: 'No Update Only retry is due.' };
