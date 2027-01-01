import { isQaMaintenanceMode } from '@/lib/qa/maintenance';
import { getPackageCompatibilityCodes, packageCompatibilityKey } from '@/lib/package-eligibility';
import { NextResponse } from 'next/server';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';
import { createServerClient } from '@/lib/supabase';
import { dispatchQaCandidate, dispatchReaderStaticScan } from '@/lib/qa/dispatch';
import { QA_PSADT_TOOLCHAIN } from '@/lib/qa/package-profile';
import { getQaPipelineControl, isQaPackagerReleaseReady } from '@/lib/qa/pipeline-control';
import { qaTimeoutRecoveryUpdate } from '@/lib/qa/recovery';
import { buildQaCandidatePreflightRequest } from '@/lib/qa/candidate-preflight';
import { diagnoseInstallerSource, InstallerPreflightError, isRetryableForBackgroundDispatch } from '@/lib/installer-preflight';
import { loadStaleQaCatalogCandidateIds, orderQaQueue, planQaQueue, qaQueueCandidateReason } from '@/lib/qa/queue-selection';
import { loadInstallerSecurityHolds } from '@/lib/qa/installer-security-holds';
import { getGitHubActionsHealth } from '@/lib/qa/github-actions-health';
import { cancelStaleWaitingQaRuns } from '@/lib/qa/github-actions-waiting-runs';
import { isQaWorkflowRunCompleted, QaRunRateLimitError } from '@/lib/qa/github-actions-run-status';
import { qaSourceKey, qaSourceRetryAt } from '@/lib/qa/source-backoff';
import { dispatchCuratedQueue } from '@/lib/qa/curated-queue';
import { readLiveQaInventory } from '@/lib/qa/github-live-qa-inventory';
import { classifyForeignQaRuns } from '@/lib/qa/foreign-workflow-runs';
import { getGitHubActionsConfig } from '@/lib/github-actions';
import type { Database } from '@/types/database';

const DISPATCH_TIMEOUT_MS = 15 * 60 * 1000;
const RUN_TIMEOUT_MS = 5 * 60 * 60 * 1000;
const STALE_HEARTBEAT_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 2;
// GitHub can leave an unlinked queued run permanently uncancellable (cancel 409,
// delete 403, no jobs). It does not hold the concurrency group, so after the
// stale-waiting cancel attempt it must not block dispatch forever.
const UNCANCELLABLE_QUEUED_RUN_MS = 2 * 60 * 60 * 1000;
const QUEUE_SCAN_PAGE_SIZE = 100;
const MAX_QUEUE_SCAN_PAGES = 10;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function queueCursor(candidate: {
  id: unknown;
  priority: unknown;
  enqueued_at: unknown;
}): { priority: number; enqueuedAt: string; id: string } | null {
  if (!Number.isInteger(candidate.priority)) return null;
  if (typeof candidate.id !== 'string' || !UUID_PATTERN.test(candidate.id)) return null;
  if (
    typeof candidate.enqueued_at !== 'string' ||
    !candidate.enqueued_at ||
    Number.isNaN(Date.parse(candidate.enqueued_at))
  ) {
    return null;
  }
  return {
    priority: candidate.priority as number,
    enqueuedAt: candidate.enqueued_at,
    id: candidate.id,
  };
}

function postgrestQuoted(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/** Count unlinked queued runs older than the threshold. Any doubt means the run still blocks. */
async function countUncancellableQueuedRuns(
  runs: readonly { id: number; status: string }[],
  foreignRunIds: readonly number[],
  now: Date
): Promise<number> {
  const queued = runs.filter(run => run.status === 'queued' && foreignRunIds.includes(run.id));
  if (!queued.length) return 0;
  try {
    const config = getGitHubActionsConfig();
    const base = `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.workflowsRepo)}`;
    let stale = 0;
    const get = (path: string) => fetch(`${base}${path}`, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${config.token}`, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(10_000),
    });
    for (const { id } of queued) {
      const response = await get(`/actions/runs/${id}`);
      if (!response.ok) continue;
      const run = await response.json() as { id?: unknown; status?: unknown; path?: unknown;
        event?: unknown; head_branch?: unknown; created_at?: unknown };
      const createdAt = typeof run.created_at === 'string' ? Date.parse(run.created_at) : Number.NaN;
      // Same identity criteria cancelStaleWaitingQaRuns uses, so only runs it
      // would have cancelled (and could not) are ever discounted.
      if (!(run.id === id && run.status === 'queued' && run.path === '.github/workflows/intune-qa.yml' &&
          run.event === 'workflow_dispatch' && run.head_branch === config.ref &&
          Number.isFinite(createdAt) && now.getTime() - createdAt >= UNCANCELLABLE_QUEUED_RUN_MS)) continue;
      // A run between jobs is real work. Only a run with no jobs at all is an orphan.
      const jobsResponse = await get(`/actions/runs/${id}/jobs?filter=latest&per_page=1`);
      if (!jobsResponse.ok) continue;
      const jobs = await jobsResponse.json() as { total_count?: unknown; jobs?: unknown };
      if (jobs.total_count === 0 && Array.isArray(jobs.jobs) && jobs.jobs.length === 0) stale++;
    }
    return stale;
  } catch {
    return 0;
  }
}

// An empty *live* inventory does not rule out a completed workflow. Refund
// at most two missed dispatches, only after the full dispatch window is empty.
async function missedDispatchRetry(row: Database['public']['Tables']['qa_candidates']['Row'], now: Date) {
  const dispatchedAt = Date.parse(row.dispatched_at || '');
  if (row.status !== 'dispatched' || row.github_run_id || row.github_run_url || row.started_at || row.phase ||
      row.attempts < 1 || row.attempts > MAX_ATTEMPTS ||
      !Number.isFinite(dispatchedAt) || now.getTime() - dispatchedAt <= DISPATCH_TIMEOUT_MS ||
      !Array.isArray(row.recovery_history)) return;
  const history = row.recovery_history;
  const missed = history.filter(event => event && typeof event === 'object' && !Array.isArray(event) &&
    event.kind === 'dispatch_not_created').length;
  if (missed >= 2) return;

  try {
    const { owner, workflowsRepo, token } = getGitHubActionsConfig();
    const repo = encodeURIComponent(owner) + '/' + encodeURIComponent(workflowsRepo);
    // Include all conclusions and allow for clock skew between GitHub and the database.
    const params = new URLSearchParams({ created: '>=' + new Date(dispatchedAt - 60_000).toISOString(), per_page: '1' });
    const response = await fetch('https://api.github.com/repos/' + repo +
      '/actions/workflows/intune-qa.yml/runs?' + params, {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5_000),
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28' },
    });
    if (response.status !== 200) return;
    const runs = await response.json();
    if (runs?.total_count !== 0 || !Array.isArray(runs.workflow_runs) || runs.workflow_runs.length !== 0) return;
  } catch { return; }

  const attempts = row.attempts - 1;
  return {
    ...qaTimeoutRecoveryUpdate({ ...row, attempts }, now.toISOString(), MAX_ATTEMPTS),
    attempts,
    next_retry_at: new Date(now.getTime() + (missed + 1) * DISPATCH_TIMEOUT_MS).toISOString(),
    recovery_history: [...history, { kind: 'dispatch_not_created', at: now.toISOString(), dispatchedAt: row.dispatched_at }].slice(-20),
  };
}

export async function GET(request: Request) {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const startedAt = Date.now();
  const supabase = createServerClient();
  type Candidate = Database['public']['Tables']['qa_candidates'];
  // A heartbeat or a new claim can retain the same status and attempt number.
  function updateOwned(row: Candidate['Row'], values: Candidate['Update']) {
    const query = supabase.from('qa_candidates').update(values)
      .eq('id', row.id).eq('status', row.status).eq('attempts', row.attempts)
      .eq('updated_at', row.updated_at);
    for (const column of ['dispatched_at', 'github_run_id', 'activity_updated_at', 'phase_updated_at'] as const) {
      const value = row[column];
      if (value == null) query.is(column, null);
      else query.eq(column, value);
    }
    return query.select('id');
  }
  const lostOwnership = () => NextResponse.json({ success: true, dispatched: false, reason: 'claim_lost' });

  const control = await getQaPipelineControl(supabase);
  if (control.paused || isQaMaintenanceMode()) {
    return NextResponse.json({
      success: true,
      dispatched: false,
      reason: 'maintenance_paused',
      maintenanceReason: control.reason,
      pausedAt: control.updatedAt,
    });
  }
  if (!isQaPackagerReleaseReady(control, QA_PSADT_TOOLCHAIN.packagerCommit)) {
    return NextResponse.json({
      success: true,
      dispatched: false,
      reason: 'packager_release_pending',
    });
  }
  const githubActions = await getGitHubActionsHealth();
  if (!githubActions.operational) {
    return NextResponse.json({
      success: true,
      dispatched: false,
      reason: 'github_actions_unavailable',
      githubActionsStatus: githubActions.status,
    });
  }
  const now = new Date();
  const { data: active, error: activeError } = await supabase
    .from('qa_candidates')
    .select('*')
    .eq('test_level', 'psadt-package')
    .in('status', ['dispatched', 'running']);
  if (activeError) throw new Error(`Could not reconcile QA candidates: ${activeError.message}`);

  // A slow Actions start should not cost an app a retry.
  if (githubActions.status === 'degraded_performance' &&
      active?.some(candidate => candidate.status === 'dispatched' && !candidate.started_at)) {
    return NextResponse.json({
      success: true,
      dispatched: false,
      reason: 'github_actions_unavailable',
      githubActionsStatus: githubActions.status,
    });
  }

  // A queued GitHub owner can strand a newer pending dispatch indefinitely.
  // Repair the owner before burning the pending app's timeout/retry budget.
  // Healthy VM work never pays for GitHub inventory inspection.
  const stalledDispatch = (active || []).some(candidate => {
    const running = candidate.status === 'running';
    const start = Date.parse((running ? candidate.started_at : candidate.dispatched_at) || '');
    if (running) return !candidate.github_run_id && (!Number.isFinite(start) || now.getTime() - start > RUN_TIMEOUT_MS);
    return !Number.isFinite(start) || now.getTime() - start >= STALE_HEARTBEAT_MS;
  });
  let liveRunsAtStart: number | undefined;
  if (!active?.length || stalledDispatch) {
    const result = await readLiveQaInventory();
    if (result.state !== 'complete') {
      return NextResponse.json({ success: true, dispatched: false, reason: 'qa_inventory_unknown' });
    }
    const foreign = classifyForeignQaRuns(result.inventory, (active || []).map(candidate => candidate.github_run_id));
    if (foreign.state === 'unknown') {
      return NextResponse.json({ success: true, dispatched: false, reason: 'qa_inventory_unknown' });
    }
    // An executing unlinked owner makes queued dispatches legitimate waiters.
    // Preserve their retry budget and do not cancel anything behind that owner.
    if (result.inventory.workflow_runs.some(run =>
      run.status === 'in_progress' && foreign.runIds.includes(run.id))) {
      return NextResponse.json({ success: true, dispatched: false, reason: 'foreign_qa_run_active' });
    }
    liveRunsAtStart = result.inventory.total_count;
    const { cancelledRunIds, conflictedRunIds } = await cancelStaleWaitingQaRuns(now);
    if (cancelledRunIds.length > 0) {
      return NextResponse.json({ success: true, dispatched: false,
        reason: 'stale_waiting_run_cancelled', cancelledRuns: cancelledRunIds.length });
    }
    // An expired dispatch and a permanently jobless run can be the same age.
    // Require a failed cancel for that exact run plus fresh evidence, even
    // when an ambiguous POST never returned a run ID. Protect running owners.
    if (!active?.some(row => !row.github_run_id && (row.status === 'running' || row.started_at))) {
      liveRunsAtStart -= await countUncancellableQueuedRuns(
        result.inventory.workflow_runs, foreign.runIds.filter(id => conflictedRunIds.includes(id)), now
      );
    }
  }

  let reconciled = 0;
  for (const candidate of active || []) {
    const timestamp = candidate.status === 'running' ? candidate.started_at : candidate.dispatched_at;
    const timeout = candidate.status === 'running' ? RUN_TIMEOUT_MS : DISPATCH_TIMEOUT_MS;
    const lifecycleStartedAt = typeof timestamp === 'string' ? Date.parse(timestamp) : Number.NaN;
    const hardTimedOut = !Number.isFinite(lifecycleStartedAt) ||
      now.getTime() - lifecycleStartedAt > timeout;
    if (!hardTimedOut) {
      const heartbeatCandidates = [
        candidate.activity_updated_at,
        candidate.phase_updated_at,
        candidate.updated_at,
        timestamp,
      ]
        .filter((value): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value)))
        .map((value) => Date.parse(value));
      const latestHeartbeat = heartbeatCandidates.length ? Math.max(...heartbeatCandidates) : null;
      if (latestHeartbeat === null || now.getTime() - latestHeartbeat <= STALE_HEARTBEAT_MS) continue;
      if (!candidate.github_run_id) continue;
    }
    // A dispatch with a missing callback may own an unlinked queued run.
    if (!candidate.github_run_id && liveRunsAtStart) continue;
    let completedWithoutCallback = false;
    if (candidate.github_run_id) {
      // Do not erase the only link to a workflow that still owns GitHub's
      // concurrency slot (including a queued result publisher). The guardian
      // can recover that exact run without repeating its completed VM test.
      try {
        completedWithoutCallback = await isQaWorkflowRunCompleted(candidate.github_run_id);
      } catch (error) {
        if (!(error instanceof QaRunRateLimitError)) throw error;
        return NextResponse.json({
          success: true, dispatched: false, reason: 'github_actions_unavailable',
          githubActionsStatus: 'rate_limited', retryAt: error.retryAt,
        });
      }
      if (!completedWithoutCallback) continue;
    }

    const missed = liveRunsAtStart === 0 ? await missedDispatchRetry(candidate, now) : undefined;
    const recovery = missed ?? (completedWithoutCallback && candidate.phase === 'publishing' ? {
      // The cron may observe cancellation before the guardian's next tick.
      // Preserve the completed VM/run identity for publication-only recovery.
      status: 'error', finished_at: now.toISOString(), updated_at: now.toISOString(),
      failure_summary: 'QA result publication did not complete; inspect the protected workflow run.',
    } : qaTimeoutRecoveryUpdate(
      candidate,
      now.toISOString(),
      MAX_ATTEMPTS,
      completedWithoutCallback
        ? 'The QA workflow completed without reporting a terminal candidate result.'
        : candidate.status === 'dispatched' && !candidate.started_at
          ? 'The QA workflow did not start before the dispatch timeout.'
        : undefined
    ));
    const { data: recovered, error } = await updateOwned(candidate, recovery);
    if (!error && recovered?.length !== 1) return lostOwnership();
    if (error) {
      if (recovery.status !== 'queued' || error.code !== 'P0001' ||
        error.message !== 'Active VC++ authorization cannot be requeued') throw error;
      // The database rejected the retry before changing the row. Preserve the
      // single attempt and run identity, rather than aborting every cron tick.
      // Authorization finalization and result admission remain separate gates.
      const { data: terminal, error: terminalError } = await updateOwned(candidate,
        qaTimeoutRecoveryUpdate(candidate, now.toISOString(), 0,
          'Single-attempt VC++ dispatch ended without a terminal report; automatic retry is forbidden.'));
      if (terminalError) throw terminalError;
      if (terminal?.length !== 1) return lostOwnership();
    }
    reconciled++;
  }

  const { data: stillActive, error: stillActiveError } = await supabase
    .from('qa_candidates')
    .select('id')
    .eq('test_level', 'psadt-package')
    .in('status', ['dispatched', 'running'])
    .limit(1);
  if (stillActiveError) throw stillActiveError;
  if (stillActive?.length) {
    return NextResponse.json({ success: true, dispatched: false, reason: 'qa_active', reconciled });
  }

  // Reconciliation can free the candidate slot without visiting cleanup above.
  // Both curated and ordinary claims require complete, empty live inventory.
  if (liveRunsAtStart === undefined) {
    const result = await readLiveQaInventory();
    if (result.state !== 'complete') {
      return NextResponse.json({ success: true, dispatched: false, reason: 'qa_inventory_unknown', reconciled });
    }
    liveRunsAtStart = result.inventory.total_count;
  }
  if (liveRunsAtStart > 0) {
    return NextResponse.json({ success: true, dispatched: false, reason: 'foreign_qa_run_pending', reconciled });
  }

  let cursor: { priority: number; enqueuedAt: string; id: string } | null = null;
  const refreshedHolds = await supabase.rpc('refresh_qa_installer_security_holds', {});
  if (refreshedHolds.error) throw new Error('Installer security checks could not be refreshed');
  const curated = await dispatchCuratedQueue(supabase, now);
  if (curated.handled) return NextResponse.json({ success: true, ...curated, reconciled });
  let scanned = 0;
  let dispatchRejections = 0;
  let superseded = 0;
  let vtBudgetDeferred = 0;
  let lastInstallerQuarantine: { candidateId: string; code: string } | null = null;
  let lastInstallerUnavailable: {
    candidateId: string;
    code: string;
    attempts: number;
    exhausted: boolean;
  } | null = null;
  const supersededAt = new Date().toISOString();

  const plan = await planQaQueue(supabase, now);
  const plannedPages = plan.reordered;
  for (let pageIndex = 0; pageIndex < MAX_QUEUE_SCAN_PAGES; pageIndex++) {
    let queueQuery = orderQaQueue(supabase
      .from('qa_candidates')
      .select(
        'id, winget_id, version, architecture, installer_url, installer_sha256, package_profile_sha256, test_config, priority, enqueued_at, attempts, updated_at, next_retry_at, status, test_level, demand_source, catalog_version_at_enqueue'
      )
      .eq('test_level', 'psadt-package')
      .eq('status', 'queued')
      .lte('next_retry_at', now.toISOString()))
      .limit(QUEUE_SCAN_PAGE_SIZE);
    if (plannedPages) {
      const ids = plan.ordered.slice(pageIndex * QUEUE_SCAN_PAGE_SIZE, (pageIndex + 1) * QUEUE_SCAN_PAGE_SIZE);
      if (!ids.length) break;
      queueQuery = queueQuery.in('id', ids);
    } else if (cursor) {
      const enqueuedAt = postgrestQuoted(cursor.enqueuedAt);
      const id = postgrestQuoted(cursor.id);
      queueQuery = queueQuery.or(
        `priority.lt.${cursor.priority},and(priority.eq.${cursor.priority},enqueued_at.gt.${enqueuedAt}),and(priority.eq.${cursor.priority},enqueued_at.eq.${enqueuedAt},id.gt.${id})`
      );
    }

    const { data: page, error: queueError } = await queueQuery;
    if (queueError) throw queueError;
    if (!page?.length) {
      if (plannedPages) continue;
      break;
    }
    scanned += page.length;

    const eligible = [];
    const securityHolds = await loadInstallerSecurityHolds(supabase, page.map(row => row.installer_sha256));
    const invalidByReason = new Map<string, string[]>();
    const addInvalid = (reason: string, id: string) => {
      const ids = invalidByReason.get(reason) || [];
      ids.push(id);
      invalidByReason.set(reason, ids);
    };
    const valid = page.filter(candidate => {
      const reason = qaQueueCandidateReason(candidate, now, securityHolds);
      if (!reason) return true;
      if (reason !== 'source-retry-pending' && reason !== 'installer-security-hold') addInvalid(reason, candidate.id);
      return false;
    });
    const tuples = valid.map(candidate => ({
      wingetId: candidate.winget_id, version: candidate.version,
      architecture: candidate.architecture, installerSha256: candidate.installer_sha256,
    }));
    const blocks = await getPackageCompatibilityCodes(supabase, tuples);
    for (const [index, candidate] of valid.entries()) {
      const code = blocks.get(packageCompatibilityKey(tuples[index]));
      if (code) {
        const grant = code === 'failed_managed_lifecycle'
          ? await supabase.rpc('qa_retest_grant_eligible', { p_candidate_id: candidate.id })
          : { data: false, error: null };
        if (grant.error) throw grant.error;
        if (grant.data !== true) {
          addInvalid('package-compatibility-blocked', candidate.id);
          continue;
        }
      }
      eligible.push(candidate);
    }

    const staleIds = await loadStaleQaCatalogCandidateIds(supabase, eligible);
    if (staleIds.size) {
      const { data: updated, error } = await supabase.from('qa_candidates')
        .update({ status: 'superseded', finished_at: supersededAt,
          failure_summary: 'Superseded before dispatch: catalog-version-changed.', updated_at: supersededAt })
        .in('id', [...staleIds]).eq('status', 'queued').eq('test_level', 'psadt-package')
        .in('demand_source', ['managed', 'catalog']).contains('test_config', { profileKind: 'catalog-default' })
        .select('id');
      if (error) throw error;
      superseded += updated?.length || 0;
    }

    for (const [reason, ids] of invalidByReason) {
      const { data: updated, error: supersedeError } = await supabase
        .from('qa_candidates')
        .update({
          status: 'superseded',
          finished_at: supersededAt,
          failure_summary: `Superseded before dispatch: ${reason}.`,
          updated_at: supersededAt,
        })
        .in('id', ids)
        .eq('status', 'queued')
        .select('id');
      if (supersedeError) throw supersedeError;
      superseded += updated?.length || 0;
    }

    let nextCursor: { priority: number; enqueuedAt: string; id: string } | null = null;
    for (let index = page.length - 1; index >= 0; index--) {
      nextCursor = queueCursor(page[index]);
      if (nextCursor) break;
    }
    if (!nextCursor) {
      return NextResponse.json({
        success: true,
        dispatched: false,
        reason: 'queue_metadata_invalid',
        reconciled,
        scanned,
        superseded,
        vtBudgetDeferred,
      });
    }
    cursor = nextCursor;

    const ready = eligible.filter(row => !staleIds.has(row.id));
    for (const candidate of plan.apply(ready)) {
      const sourceKey = qaSourceKey(candidate);
      const sourceRetryAt = await qaSourceRetryAt(supabase, sourceKey);
      if (sourceRetryAt) {
        const { data: delayed, error } = await supabase.from('qa_candidates')
          .update({ next_retry_at: sourceRetryAt })
          .eq('id', candidate.id).eq('status', 'queued')
          .eq('attempts', candidate.attempts).eq('updated_at', candidate.updated_at).select('id');
        if (error) throw error;
        if (delayed?.length !== 1) return lostOwnership();
        continue;
      }
      let vtRetryAt: string | null = null;
      try {
        const { data, error } = await supabase.rpc('qa_vt_candidate_lookup_retry_at', {
          p_sha256: candidate.installer_sha256.toLowerCase(),
        });
        if (error) throw error;
        vtRetryAt = data;
      } catch {
        // The workflow still checks the authoritative request budget.
        console.warn('Could not check the VirusTotal budget before QA dispatch');
      }
      if (vtRetryAt && Date.parse(vtRetryAt) > Date.now()) {
        const { data: delayed, error } = await supabase.from('qa_candidates')
          .update({ next_retry_at: vtRetryAt })
          .eq('id', candidate.id).eq('status', 'queued')
          .eq('attempts', candidate.attempts).eq('updated_at', candidate.updated_at).select('id');
        if (error) throw error;
        if (delayed?.length !== 1) return lostOwnership();
        vtBudgetDeferred++;
        continue;
      }
      // Reserve the preflight's 240s wait plus room for dispatch and recovery.
      if (Date.now() - startedAt >= 45_000) {
        return NextResponse.json({ success: true, dispatched: false, reason: 'dispatch_deadline',
          reconciled, scanned, superseded, vtBudgetDeferred });
      }
      const { data: claimData, error: claimError } = await supabase.rpc('claim_qa_work', {
        p_kind: 'ordinary', p_id: candidate.id, p_packager_commit: QA_PSADT_TOOLCHAIN.packagerCommit,
      });
      const claim = claimData as { row?: Database['public']['Tables']['qa_candidates']['Row']; reason?: string } | null;
      const claimed = claim?.row;
      if (claimError?.code === '23505') {
        return NextResponse.json({
          success: true,
          dispatched: false,
          reason: claim?.reason || 'claim_lost',
          reconciled,
          scanned,
          superseded,
          vtBudgetDeferred,
        });
      }
      if (claimError) throw claimError;
      // The grant can expire or gain a customer/security hold after preflight.
      // The locked claim rechecks it without occupying the VM; keep the queue moving.
      if (!claimed && claim?.reason === 'package_compatibility_blocked') {
        const { data: updated, error } = await supabase.from('qa_candidates')
          .update({ status: 'superseded', finished_at: supersededAt,
            failure_summary: 'Superseded before dispatch: package-compatibility-blocked.',
            updated_at: supersededAt })
          .eq('id', candidate.id).eq('status', 'queued')
          .eq('attempts', candidate.attempts).eq('updated_at', candidate.updated_at).select('id');
        if (error) throw error;
        if (updated?.length !== 1) return lostOwnership();
        superseded++;
        continue;
      }
      // A lost compare-and-set means another dispatcher is already making
      // progress. Do not move on to a second row and violate single-flight QA.
      if (!claimed) {
        return NextResponse.json({
          success: true,
          dispatched: false,
          reason: claim?.reason || 'claim_lost',
          reconciled,
          scanned,
          superseded,
          vtBudgetDeferred,
        });
      }

      try {
        await dispatchQaCandidate(claimed);
        try { plan.logDispatch(candidate); } catch { /* Logging cannot undo a successful dispatch. */ }
        // Dispatch has already succeeded; never roll back its claim if bookkeeping fails.
        try {
          const { error: clearError } = await supabase.from('qa_source_backoff')
            .delete().eq('source_key', sourceKey);
          if (clearError) console.warn('Could not clear completed installer cooldown', clearError.code);
        } catch { console.warn('Could not clear completed installer cooldown'); }
        return NextResponse.json({
          success: true,
          dispatched: true,
          candidateId: claimed.id,
          reconciled,
          scanned,
          superseded,
          vtBudgetDeferred,
        });
      } catch (error) {
        console.error(`QA dispatch failed for candidate ${claimed.id}:`, error);
        const retryablePreflight = error instanceof InstallerPreflightError && isRetryableForBackgroundDispatch(error);
        if (error instanceof InstallerPreflightError && !retryablePreflight) {
          const quarantinedAt = new Date().toISOString();
          const summary = `Installer source quarantined before QA: ${error.code}. ${error.message}`
            .slice(0, 1000);
          const { data: quarantinedRows, error: quarantineError } = await updateOwned(claimed, {
            status: 'superseded',
            finished_at: quarantinedAt,
            phase: 'preparing_package',
            phase_started_at: claimed.dispatched_at || quarantinedAt,
            phase_updated_at: quarantinedAt,
            failure_summary: summary,
            updated_at: quarantinedAt,
          });
          if (quarantineError) throw quarantineError;
          if (quarantinedRows?.length !== 1) return lostOwnership();
          superseded += quarantinedRows?.length || 0;
          lastInstallerQuarantine = {
            candidateId: claimed.id,
            code: error.code,
          };
          // A deterministic bad tuple must not consume the entire dispatch
          // tick. Continue scanning the already-validated queue page so one
          // high-priority candidate cannot starve unrelated applications.
          continue;
        }
        if (retryablePreflight) {
          const deferredAt = new Date().toISOString();
          const attempts = Number.isInteger(claimed.attempts)
            ? claimed.attempts
            : candidate.attempts + 1;
          const exhausted = false;
          const { data: nextRetryAt, error: backoffError } = await supabase.rpc('record_qa_source_failure', {
            p_source_key: sourceKey, p_candidate_id: claimed.id, p_attempt: attempts,
          });
          if (backoffError) throw backoffError;
          const { data: deferred, error: deferError } = await updateOwned(claimed, {
            status: 'queued',
            attempts,
            next_retry_at: nextRetryAt,
            enqueued_at: deferredAt,
            dispatched_at: null,
            phase: null,
            phase_started_at: null,
            phase_updated_at: null,
            failure_summary:
              'Installer verification is blocked. The app was not tested. Automatic source rechecks remain scheduled.',
            updated_at: deferredAt,
          });
          if (deferError) throw deferError;
          if (deferred?.length !== 1) return lostOwnership();
          lastInstallerUnavailable = {
            candidateId: claimed.id,
            code: error.code,
            attempts,
            exhausted,
          };
          console.warn('QA installer preflight deferred', lastInstallerUnavailable);
          if (error.code === 'PREFLIGHT_DEADLINE_EXCEEDED') {
            return NextResponse.json({
              success: true,
              dispatched: false,
              reason: 'installer_unavailable',
              reconciled,
              scanned,
              superseded,
              vtBudgetDeferred,
              installerUnavailable: lastInstallerUnavailable,
            });
          }
          // A transient publisher/CDN response must not block unrelated apps.
          // Persist an increasing cooldown on the same row and exact source.
          continue;
        }
        // A 422 explicitly rejects the workflow inputs. Give peers a turn
        // without spending an installation attempt or retrying an ambiguous POST.
        const status = error instanceof Error && 'dispatchStatus' in error ? error.dispatchStatus : undefined;
        const rejected = status === 422;
        // Transport errors and server failures can follow an accepted POST.
        // Leave the dispatch identity intact for callbacks and reconciliation.
        // Explicit auth and quota refusals affect the whole workflow. Release
        // this claim without consuming a test attempt or trying more POSTs.
        if (!rejected && status !== 401 && status !== 403 && status !== 404 && status !== 429) throw error;
        const { data: rolledBack, error: rollbackError } = await updateOwned(claimed, {
          status: 'queued',
          attempts: claimed.attempts - 1,
          ...(rejected && { next_retry_at: new Date(Date.now() + 15 * 60_000).toISOString() }),
          dispatched_at: null,
          phase: null,
          phase_started_at: null,
          phase_updated_at: null,
          failure_summary: 'The installation test could not start; retry scheduled.',
          updated_at: new Date().toISOString(),
        });
        if (rollbackError) throw rollbackError;
        if (rolledBack?.length !== 1) return lostOwnership();
        // Repeated rejections may also indicate a global workflow configuration error.
        if (rejected && ++dispatchRejections < 3) continue;
        throw error;
      }
    }

    if (!plannedPages && page.length < QUEUE_SCAN_PAGE_SIZE) break;
  }

  const reason = dispatchRejections > 0
    ? 'workflow_rejected'
    : lastInstallerQuarantine
      ? 'installer_quarantined'
      : lastInstallerUnavailable
        ? 'installer_unavailable'
      : scanned >= QUEUE_SCAN_PAGE_SIZE * MAX_QUEUE_SCAN_PAGES
        ? 'scan_limit'
        : 'queue_empty';
  if (reason !== 'scan_limit' && await dispatchReaderStaticScan(supabase)) {
    return NextResponse.json({ success: true, dispatched: true,
      reason: 'reader_static_scan_dispatched', reconciled, scanned, superseded, vtBudgetDeferred });
  }
  return NextResponse.json({
    success: true,
    dispatched: false,
    reason,
    ...(lastInstallerQuarantine || {}),
    ...(lastInstallerUnavailable || {}),
    reconciled,
    scanned,
    superseded,
    vtBudgetDeferred,
  });
}

/** Operator recovery for a terminal infrastructure error; protected by CRON_SECRET. */
export async function POST(request: Request) {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const body = (await request.json().catch(() => null)) as { candidateId?: string; mode?: string } | null;
  if (!body?.candidateId || !/^[0-9a-fA-F-]{36}$/.test(body.candidateId)) {
    return NextResponse.json({ error: 'A candidate UUID is required' }, { status: 400 });
  }

  if (body.mode !== undefined && body.mode !== 'source-diagnostic') {
    return NextResponse.json({ error: 'Unknown operation mode' }, { status: 400 });
  }
  const supabase = createServerClient();
  if (body.mode === 'source-diagnostic') {
    if (!UUID_PATTERN.test(body.candidateId)) return NextResponse.json({ error: 'A candidate UUID is required' }, { status: 400 });
    const { data, error } = await supabase.from('qa_candidates')
      .select('winget_id,version,architecture,installer_url,installer_sha256,installer_type,test_config,test_level')
      .eq('id', body.candidateId).eq('test_level', 'psadt-package').maybeSingle();
    if (error) return NextResponse.json({ error: 'Candidate state unavailable' }, { status: 503 });
    if (!data) return NextResponse.json({ error: 'Candidate not found' }, { status: 404 });
    const result = await diagnoseInstallerSource(buildQaCandidatePreflightRequest(data));
    return NextResponse.json({ success: true, mode: body.mode, candidateId: body.candidateId, ...result });
  }
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from('qa_candidates')
    .update({
      status: 'queued',
      attempts: 0,
      dispatched_at: null,
      started_at: null,
      finished_at: null,
      github_run_id: null,
      github_run_url: null,
      phase: null,
      phase_started_at: null,
      phase_updated_at: null,
      failure_summary: null,
      updated_at: now,
    })
    .eq('id', body.candidateId)
    .eq('test_level', 'psadt-package')
    .in('status', ['error', 'superseded'])
    .or('phase.is.null,phase.neq.publishing')
    .select('id')
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    return NextResponse.json({ error: 'Candidate is not retryable' }, { status: 409 });
  }
  return NextResponse.json({ success: true, candidateId: data.id });
}

// Installer preflight downloads and hashes the exact vendor payload before
// dispatching a runner job. Large installers need the same bounded function
// window as the customer packaging route; otherwise the function can be
// terminated after claiming a candidate but before GitHub receives a run.
export const maxDuration = 300;
