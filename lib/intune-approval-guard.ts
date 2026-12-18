import { getDatabase } from '@/lib/db';
import { isCuratedPackageId } from '@/lib/curated-catalog/core.mjs';
import type { DatabaseAdapter } from '@/lib/db/types';
import { acquireGraphToken } from '@/lib/graph-token';
import { isIntuneApprovalFailure, INTUNE_APPROVAL_PENDING_MESSAGE, INTUNE_APPROVAL_CHECKPOINT_STATUSES } from '@/lib/intune-approval';

type RetainedAppState = 'present' | 'absent' | 'unknown';
type Dependencies = {
  db?: DatabaseAdapter;
  checkRetainedApp?: (tenantId: string, appId: string) => Promise<RetainedAppState>;
  signal?: AbortSignal;
  /** Shared across guard calls in one release cycle; consumed only by new probes. */
  probeBudget?: { remaining: number; /** Set when a needed probe was refused for lack of budget. */ exhausted?: boolean };
};

// Legacy callers retain their existing behavior. On cancellation, outstanding
// token/database reads may finish, but their results cannot start another probe.
async function approvalRead<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return read();
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason || new Error('Approval check cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => { signal.throwIfAborted(); return read(); })
      .then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
export interface IntuneApprovalBlock {
  wingetId: string;
  code: 'INTUNE_APPROVAL_PENDING';
  message: string;
  reason: 'retained_app_present' | 'retained_app_unverified' | 'release_check_failed';
}
const GUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

/** Never create another app while a prior protected upload remains unresolved. */
export async function findPendingApprovalBlocks(
  input: { tenantId: string; wingetIds: string[] },
  deps: Dependencies = {}
): Promise<IntuneApprovalBlock[]> {
  const db = deps.db || getDatabase();
  let accessToken: string | undefined;
  const checkRetainedApp = deps.checkRetainedApp || (async (tenantId, appId) => {
    accessToken ||= (await approvalRead(() => acquireGraphToken(tenantId), deps.signal)).accessToken;
    deps.signal?.throwIfAborted();
    const response = await fetch(
      `https://graph.microsoft.com/beta/deviceAppManagement/mobileApps/${appId}?$select=id`,
      { headers: { Authorization: `Bearer ${accessToken}` }, signal: deps.signal
        ? AbortSignal.any([deps.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000) }
    );
    if (response.status === 404) return 'absent';
    if (response.status !== 200) return 'unknown';
    const body = await approvalRead(() => response.json(), deps.signal);
    return typeof body?.id === 'string' && body.id.toLowerCase() === appId.toLowerCase()
      ? 'present' : 'unknown';
  });
  const blocks: IntuneApprovalBlock[] = [];
  // Cache only within this request, including IDs repeated across version checkpoints.
  const checked = new Map<string, RetainedAppState>();
  const uniqueIds = new Map<string, string>();
  for (const id of input.wingetIds) {
    const key = isCuratedPackageId(id) ? id.toLowerCase() : id;
    if (!uniqueIds.has(key)) uniqueIds.set(key, id);
  }
  for (const wingetId of uniqueIds.values()) {
    let reason: IntuneApprovalBlock['reason'] | undefined;
    try {
      let cursor: { createdAt: string; id: string } | undefined;
      for (let page = 0; page < 10; page++) {
        const jobs = await approvalRead(() => db.jobs.getApprovalFailures(input.tenantId, wingetId, cursor), deps.signal);
        deps.signal?.throwIfAborted();
        for (const job of jobs) {
          const samePackage = isCuratedPackageId(wingetId)
            ? job.winget_id.toLowerCase() === wingetId.toLowerCase()
            : job.winget_id === wingetId;
          if (job.tenant_id !== input.tenantId || !samePackage ||
              !INTUNE_APPROVAL_CHECKPOINT_STATUSES.some(status => status === job.status) || !isIntuneApprovalFailure(job)) {
            reason = 'release_check_failed'; break;
          }
          const details = job.error_details;
          const appId = details && typeof details === 'object' && !Array.isArray(details)
            ? details.intuneAppId : undefined;
          if (typeof appId !== 'string' || !GUID.test(appId)) {
            reason = 'retained_app_unverified'; break;
          }
          const key = appId.toLowerCase();
          if (!checked.has(key)) {
            // The caller's tick budget is checked before the per-call ceiling, so a
            // refused probe is always reported as exhaustion and never as a block.
            if (deps.probeBudget) {
              if (!Number.isInteger(deps.probeBudget.remaining) || deps.probeBudget.remaining <= 0) {
                deps.probeBudget.exhausted = true;
                reason = 'release_check_failed'; break;
              }
            }
            if (checked.size >= 20) { reason = 'release_check_failed'; break; }
            if (deps.probeBudget) deps.probeBudget.remaining--;
            checked.set(key, await approvalRead(() => checkRetainedApp(input.tenantId, appId), deps.signal));
            deps.signal?.throwIfAborted();
          }
          const state = checked.get(key);
          if (state !== 'absent') {
            reason = state === 'present' ? 'retained_app_present' : 'release_check_failed'; break;
          }
        }
        if (reason || jobs.length < 100) break;
        if (page === 9) { reason = 'release_check_failed'; break; }
        const last = jobs.at(-1)!;
        const next = { createdAt: last.created_at, id: last.id };
        if (cursor && cursor.createdAt === next.createdAt && cursor.id === next.id) {
          reason = 'release_check_failed'; break;
        }
        cursor = next;
      }
    } catch {
      // Do not expose Graph responses, credentials, or another user's job metadata.
      reason = 'release_check_failed';
    }
    if (reason) blocks.push({ wingetId, code: 'INTUNE_APPROVAL_PENDING', reason,
      message: reason === 'retained_app_unverified'
        ? `${INTUNE_APPROVAL_PENDING_MESSAGE} The earlier app identity was not recorded; contact support to reconcile it.`
        : reason === 'release_check_failed'
          ? 'IntuneGet could not confirm that an earlier approval failure is resolved. No new deployment was started. Try again when the approval check is available.'
          : INTUNE_APPROVAL_PENDING_MESSAGE });
  }
  return blocks;
}
