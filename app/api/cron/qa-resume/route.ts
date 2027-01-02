import { SLOW_INSTALLER_MESSAGE } from '@/lib/qa/installer-messages';
import { LATEST_CHECK_START_MS, PICKUP_CUTOFF_MS, slowInstallerRetry } from '@/lib/qa/resume-preflight';
import { QA_DEPLOYMENT_TEST_PSADT_CONFIG } from '@/lib/qa/deployment-test-config';
import { isUnityHubConverter, isUnityHubMsix, resolveApplicationInstallScope } from '@/lib/packaging-adapters';
import { buildQaPackageIdentityFromWorkflowInput, differsOnlyByPackagerCommit } from '@/lib/qa/package-profile';
import { resolveWingetPackageDependencies, WingetDependencyCompatibilityError } from '@/lib/winget-dependencies';
import { sameAppScopeChangeMessage, storedJobItem, buildStoredJobWorkflowInputs, resolveStoredJobInstallCommand } from '@/lib/auto-update/stored-job-workflow-inputs';
import { isHostedAllowAvailableUninstallEnabled } from '@/lib/allow-available-uninstall';
import {
  classifyInstallerSecuritySummary,
  installerHoldReleasedAt,
  INSTALLER_SECURITY_REVIEW_MESSAGE,
  installerSecurityReason,
  loadInstallerSecurityHolds,
} from '@/lib/qa/installer-security-holds';
import { loadVerifiedSecurityHoldSkip } from '@/lib/qa/security-hold-skip';
import { isQaMaintenanceMode } from '@/lib/qa/maintenance';
import { reopenSupersededQaFailures } from '@/lib/qa/customer-failure-recovery';
import { NextResponse } from 'next/server';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';
import { getDatabase } from '@/lib/db';
import { dispatchRateLimitHold, WorkflowDispatchRateLimitError, WorkflowDispatchUnconfirmedError, WorkflowDispatchRetryStopped, DISPATCH_IDENTITY_KEY, UNCONFIRMED_AT_KEY } from '@/lib/workflow-dispatch-rate-limit';
import { unsupportedDependencyMessage, knownUnavailableDisposition, isExactPretestCandidate } from '@/lib/unsupported-dependency';
import { findPendingApprovalBlocks, type IntuneApprovalBlock } from '@/lib/intune-approval-guard';
import { createServerClient } from '@/lib/supabase';
import { getFeatureFlags } from '@/lib/features';
import { getAppConfig } from '@/lib/config';
import { extractSilentSwitches } from '@/lib/msp/silent-switches';
import { triggerPackagingWorkflow, findPackagingWorkflowRun, getGitHubActionsConfig } from '@/lib/github-actions';
import { assertCuratedLicenceAccepted, CuratedLicenceError } from '@/lib/curated-catalog/licence';
import { automaticUpdateGuard } from '@/lib/auto-update/resume-guard';
import { handleAutoUpdateJobCompletion } from '@/lib/auto-update/cleanup';
import { ensureQaDemand } from '@/lib/qa/demand';
import { isDeferredCustomerQaEnabled } from '@/lib/qa/continuity';
import { QA_PRIORITY_AUTO_UPDATE_CUSTOMER, QA_PRIORITY_CUSTOMER } from '@/lib/qa/constants';
import { InstallerPreflightError, isRetryableForBackgroundDispatch } from '@/lib/installer-preflight';
import { fetchAvailableVersionsLive, getLiveInstallers } from '@/lib/manifest-api';
import { resolveListedWingetVersion } from '@/lib/winget-version';
import { blockedPublications } from '@/lib/customer-qa-status';
import { findNewerPassedVersion } from '@/lib/qa/newer-passed-version';
import { UninstallDetectionError } from '@/lib/uninstall-detection';
import { reconcileCatalogInstaller } from '@/lib/catalog-installer-reconciliation';
import { getPackageCompatibilityBlock, PACKAGE_VERSION_UNAVAILABLE_MESSAGE } from '@/lib/package-eligibility';
import { enforceQaGate, describeQaGateError, QaGateError, QaGateNotPassedError, QaSecurityGateError, QaCompatibilityGateError } from '@/lib/qa/gate';
import { CuratedCatalogError, CuratedEvidenceMismatchError, isCuratedPackageId } from '@/lib/curated-catalog/core.mjs';
import type { Win32CartItem } from '@/types/upload';
import type { Database, Json } from '@/types/database';
import { holdCustomerUpstreamJob, reopenCustomerUpstreamJobs } from '@/lib/customer-upstream-recovery';
import { RESUME_BATCH_SIZE, RESUME_PROBE_LIMIT, resumeProbeShares, loadDecidedResumeJobs, loadRelinkResumeJobs, mergeResumeLanes } from '@/lib/qa/resume-lanes';

const MANIFEST_FAILURE_MESSAGE = 'The selected package could not be validated. Review your selection before trying again.';
const TERMINAL_MANIFEST_CODES = new Set(['MANIFEST_UNAVAILABLE', 'INSTALLER_TYPE_UNAVAILABLE', 'INSTALL_SCOPE_UNAVAILABLE', 'SILENT_INSTALL_UNAVAILABLE']);
export const maxDuration = 300;

// Only qa_results mirrors the current qaResult. Package history can retain discarded rows.
async function hasHeldCurrentResult(client: ReturnType<typeof createServerClient>, wingetId: string, signal?: AbortSignal) {
  const query = client.from('qa_results').select('installer_sha256').eq('winget_id', wingetId);
  if (signal) query.abortSignal(signal);
  const { data, error } = await query.maybeSingle();
  if (error) throw new Error('Publication result unavailable');
  const hash = data?.installer_sha256?.toLowerCase();
  if (!hash) return false;
  return (await loadInstallerSecurityHolds(client, [hash], signal)).has(hash);
}

function securityResumeDueAt(next: number, now: number, malicious: number | undefined) {
  // Coverage uploads can bring a zero-detection recheck forward to 15 minutes.
  const hours = malicious != null && malicious > 0 ? 6 : 2;
  return new Date(Math.max(now + 60_000, Math.min(next, now + hours * 3_600_000))).toISOString();
}

export async function GET(request: Request) {
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const startedAt = Date.now();
  const approvalSignal = AbortSignal.timeout(40_000);
  const probeBudget = { remaining: RESUME_PROBE_LIMIT };
  const probesSpent = { priority: 0, due: 0 };
  const probeShares = resumeProbeShares(startedAt);
  const approvalCache = new Map<string, IntuneApprovalBlock[]>();
  const supabase = createServerClient();
  const dueBefore = new Date(startedAt).toISOString();
  const decidedRead = loadDecidedResumeJobs(supabase, dueBefore);
  const relinkRead = loadRelinkResumeJobs(supabase, dueBefore);
  const { data: dueJobs, error: jobsError } = await supabase
    .from('packaging_jobs')
    .select('*')
    .eq('status', 'awaiting_qa')
    .lte('qa_resume_due_at', dueBefore)
    .order('qa_resume_due_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(RESUME_BATCH_SIZE);
  if (jobsError) throw new Error(`Could not read QA-waiting jobs: ${jobsError.message}`);
  const [decidedLane, relinkLane] = await Promise.all([decidedRead, relinkRead]);
  type DueJobs = NonNullable<typeof dueJobs>;
  const { jobs, decidedSelected, priorityIds, relinkIds } = mergeResumeLanes(
    decidedLane.rows as unknown as DueJobs, dueJobs || [], relinkLane.rows as unknown as DueJobs,
  );
  const repeats = automaticUpdateGuard(supabase, jobs);
  let approvalWriteFailed = false;

  const features = getFeatureFlags();
  const config = getAppConfig();
  const baseUrl = config.app.url || (process.env.VERCEL_URL
    ? `https://${process.env.VERCEL_URL}`
    : 'http://localhost:3000');
  const callbackUrl = `${baseUrl}/api/package/callback`;
  let resumed = 0;
  let failed = 0;
  let waiting = 0;
  let held = 0;
  let deferred = 0;
  let budgetExhausted = false;
  let visited = 0;
  let cutoffSeconds: number | null = null;
  let timeDeferredFrom = jobs.length;
  let rotationsAttempted = 0;
  let rotationsMatched = 0;
  let dueLaneRotationsAttempted = 0;
  let dueLaneRotationsMatched = 0;
  const keepDueIds = new Set<string>();
  type IdentityGuard = <T extends { eq: (key: string, value: string) => T; is: (key: string, value: null) => T }>(query: T) => T;
  const queuedHolds = new Map<string, { next: number; malicious: number; guard: IdentityGuard }>();
  let schedulingHolds: ReturnType<typeof loadInstallerSecurityHolds> | undefined;

  const dispatchHash = (row: Pick<(typeof jobs)[number], 'package_config' | 'installer_sha256'>) => {
    const config = row.package_config as unknown as Win32CartItem | null;
    const hash = (!features.localPackager && config?.installerSha256) || row.installer_sha256;
    return typeof hash === 'string' ? hash : '';
  };

  async function rotateObservedJob(job: (typeof jobs)[number], dueAt: string) {
    const isDueLane = !priorityIds.has(job.id);
    rotationsAttempted++;
    if (isDueLane) dueLaneRotationsAttempted++;
    const hold = queuedHolds.get(job.id);
    let rotate = supabase.from('packaging_jobs').update({
      qa_resume_due_at: hold ? securityResumeDueAt(hold.next, Date.now(), hold.malicious) : dueAt,
    })
      .eq('id', job.id).eq('status', 'awaiting_qa');
    if (hold) rotate = hold.guard(rotate);
    // Keep the database timestamp as returned, including submillisecond precision.
    const { data, error } = await (job.qa_resume_due_at == null
      ? rotate.is('qa_resume_due_at', null)
      : rotate.eq('qa_resume_due_at', job.qa_resume_due_at)).select('id');
    const matched = data?.length ?? 0;
    rotationsMatched += matched;
    if (isDueLane) dueLaneRotationsMatched += matched;
    return error;
  }

  // The turn lane's first guarded job gets the whole probe limit (see resumeProbeShares).
  let turnPending = true;

  const jobErrors: unknown[] = [];
  for (const job of jobs) {
    if (Date.now() - startedAt >= PICKUP_CUTOFF_MS) {
      cutoffSeconds = PICKUP_CUTOFF_MS / 1000;
      timeDeferredFrom = visited;
      budgetExhausted = true;
      deferred += jobs.length - visited;
      break;
    }
    visited++;
    const jobStartedAt = Date.now();
    try {
      if (repeats.retired.has(job.id)) continue;
      const stopRepeat = async () => {
        if (await repeats.allowOutcome(job)) return false;
        if (!repeats.retired.has(job.id)) waiting++;
        return true;
      };
      try {
        if (await holdCustomerUpstreamJob(supabase, job)) { held++; continue; }
      } catch {
        waiting++; continue;
      }
      const skipCustomerQa = !job.is_auto_update && isQaMaintenanceMode();
      let item = storedJobItem(job);
      const customRetry = item?.sourceType === 'custom' &&
        Boolean(job.error_details && typeof job.error_details === 'object' && Object.hasOwn(job.error_details, DISPATCH_IDENTITY_KEY));
      let skipCandidateQa = customRetry || skipCustomerQa;
      let securityHoldSkipped = false;
      let observed = {
        qa_candidate_id: job.qa_candidate_id,
        installer_sha256: job.installer_sha256,
        architecture: job.architecture,
        package_config: job.package_config,
      };
      let candidate: {
        id: string;
        status: string;
        priority: number;
        phase: string | null;
        github_run_id: string | null;
        enqueued_at: string | null;
        finished_at: string | null;
        failure_summary: string | null;
        package_profile_sha256: string | null;
        test_config: Json;
        winget_id: string | null; version: string | null; architecture: string | null; installer_sha256: string | null;
      } | null = null;
      if (job.qa_candidate_id && !skipCandidateQa) {
        const { data, error: candidateError } = await supabase
          .from('qa_candidates')
          .select('id, status, priority, phase, github_run_id, enqueued_at, finished_at, failure_summary, package_profile_sha256, test_config, winget_id, version, architecture, installer_sha256')
          .eq('id', job.qa_candidate_id)
          .maybeSingle();
        if (candidateError) {
          waiting++;
          continue;
        }
        candidate = data;
      }

      const customerPriority = job.is_auto_update ? QA_PRIORITY_AUTO_UPDATE_CUSTOMER : QA_PRIORITY_CUSTOMER;
      if (candidate?.status === 'queued' && candidate.priority < customerPriority) {
        const { error: priorityError } = await supabase.from('qa_candidates')
          .update({ priority: customerPriority })
          .eq('id', candidate.id)
          .eq('status', 'queued')
          .lt('priority', customerPriority);
        if (priorityError) {
          waiting++;
          continue;
        }
      }

      let candidateStatus = candidate?.status;
      let candidateFailureSummary = candidate?.failure_summary;
      let appVersionAlreadyPassed = false;
      let customerResultRecovered = false;
      let customerResultDependencies: Awaited<ReturnType<typeof resolveWingetPackageDependencies>> | undefined;
      let demandWasEvaluated = false;

      const loadSkip = () => loadVerifiedSecurityHoldSkip(supabase, {
        jobId: job.id,
        tenantId: job.tenant_id,
        wingetId: job.winget_id,
        version: job.version,
        installerSha256: dispatchHash(observed),
      });
      if (!skipCandidateQa && candidateStatus !== 'passed' && job.tenant_id) {
        const verifiedSkip = await loadSkip();
        if (verifiedSkip) {
          securityHoldSkipped = true;
          skipCandidateQa = true;
        }
      }

      const failUnchangedManifestJob = async (code: string, message = MANIFEST_FAILURE_MESSAGE) => {
        if (await stopRepeat()) return;
        // Fail only this unchanged execution input. Never expose producer text,
        // or overwrite a cancellation, relink, or concurrently dispatched job.
        let update = supabase.from('packaging_jobs').update({
          status: 'failed', status_message: message,
          error_message: message, error_code: code,
          error_stage: 'validation', error_category: 'validation',
          completed_at: new Date().toISOString(),
        }).eq('id', job.id).eq('status', 'awaiting_qa')
          .eq('updated_at', job.updated_at).eq('winget_id', job.winget_id).eq('version', job.version)
          .is('cancelled_at', null).is('archived_at', null).is('github_run_id', null).is('callback_run_id', null).is('intune_app_id', null);
        for (const [field, value] of [
          ['qa_resume_due_at', job.qa_resume_due_at], ['execution_profile_sha256', job.execution_profile_sha256],
          ['qa_candidate_id', job.qa_candidate_id], ['installer_url', job.installer_url],
          ['installer_sha256', job.installer_sha256], ['architecture', job.architecture],
          ['package_config->>installerSha256', item?.installerSha256], ['package_config->>architecture', item?.architecture],
        ] as const) update = value == null ? update.is(field, null) : update.eq(field, value);
        const result = await update.select('id').maybeSingle();
        if (result.error) { waiting++; return; }
        if (result.data) {
          failed++;
          await handleAutoUpdateJobCompletion(job.id, 'failed', message);
        }
      };

      const converter = item?.sourceType !== 'custom' && isUnityHubConverter(job.winget_id, job.installer_url || item?.installerUrl);
      const canDeferCandidate = (status?: string | null) => !job.is_auto_update &&
        isDeferredCustomerQaEnabled() && !!status && ['queued', 'dispatched', 'running'].includes(status);
      if (converter && candidate?.phase === 'publishing') {
        waiting++;
        continue;
      }
      const replaceConverter = converter &&
        (skipCandidateQa || candidateStatus === 'failed' || candidateStatus === 'error' || canDeferCandidate(candidateStatus));
      if (replaceConverter || (!skipCandidateQa && (!candidate || candidateStatus === 'superseded'))) {
        // A waiting job can outlive the catalog metadata and packager revision
        // that created it. Reconcile the exact version against the trusted live
        // manifest before rebuilding QA demand, then persist that refreshed
        // execution input so the eventual customer package uses the same
        // installer command that passed in the VM. Explicit PSADT command
        // overrides remain authoritative inside reconcileCatalogInstaller.
        if (item.sourceType !== 'custom') {
          try {
            const reconciled = await reconcileCatalogInstaller({
              ...item,
              wingetId: job.winget_id,
              displayName: job.display_name || item.displayName,
              publisher: job.publisher || item.publisher,
              version: job.version,
              architecture: (job.architecture || item.architecture) as Win32CartItem['architecture'],
              installerUrl: job.installer_url || item.installerUrl,
              installerSha256: job.installer_sha256 || item.installerSha256,
              installerType: (job.installer_type || item.installerType) as Win32CartItem['installerType'],
              installCommand: job.install_command || item.installCommand,
              uninstallCommand: job.uninstall_command || item.uninstallCommand,
              installScope: (job.install_scope || item.installScope) as Win32CartItem['installScope'],
            });
            if (item.updateMode === 'sameApp') {
              const message = sameAppScopeChangeMessage(item.installScope || job.install_scope, reconciled.item.installScope);
              if (message) {
                await failUnchangedManifestJob('SAME_APP_RUN_AS_ACCOUNT_CHANGE', message);
                continue;
              }
            }
            item = reconciled.item;
          } catch (error) {
            if (error instanceof UninstallDetectionError) {
              await failUnchangedManifestJob('UNINSTALL_DETECTION_INVALID', error.message);
              continue;
            }
            if (converter && error instanceof InstallerPreflightError && !error.retryable) {
              const reason = ['INSTALLER_OVERRIDE_UNSUPPORTED', 'UNINSTALL_DETECTION_INVALID', 'INSTALLER_TYPE_UNAVAILABLE', 'MANIFEST_CHANGED']
                .includes(error.code) ? error.message : 'No usable Unity Hub MSIX is available for this selection.';
              await failUnchangedManifestJob(error.code, reason);
              continue;
            }
            const terminal = error instanceof InstallerPreflightError && !error.retryable && TERMINAL_MANIFEST_CODES.has(error.code);
            if (!terminal) {
              waiting++; continue;
            }
            await failUnchangedManifestJob(error.code);
            continue;
          }
        }
        const installerType = item.installerType || job.installer_type || 'exe';
        const storedInstallCommand = resolveStoredJobInstallCommand(job, item);
        demandWasEvaluated = true;
        let demand: Awaited<ReturnType<typeof ensureQaDemand>>;
        try {
          demand = await ensureQaDemand(supabase, {
          wingetId: job.winget_id,
          displayName: item.displayName || job.display_name,
          publisher: item.publisher || job.publisher || 'Unknown Publisher',
          version: job.version,
          architecture: item.architecture || job.architecture || 'x64',
          installerUrl: item.installerUrl || job.installer_url || '',
          installerSha256: item.installerSha256 || job.installer_sha256 || '',
          installerType,
          nestedInstallerType: item.nestedInstallerType,
          nestedInstallerPath: item.nestedInstallerPath,
          silentSwitches: extractSilentSwitches(
            storedInstallCommand.command,
            installerType,
            item.nestedInstallerType,
            { explicitOverride: storedInstallCommand.explicitOverride }
          ),
          installerSuccessCodes: item.installerSuccessCodes,
          uninstallCommand: item.uninstallCommand || job.uninstall_command || '',
          installScope: storedInstallCommand.installScope || item.installScope || job.install_scope || 'machine',
          psadtConfig: item.psadtConfig ? JSON.stringify(item.psadtConfig) : undefined,
          detectionRules: item.detectionRules ? JSON.stringify(item.detectionRules) : undefined,
          priority: customerPriority,
          demandSource: job.is_auto_update ? 'auto_update' : 'customer',
          // An unlinked customer job needs its own execution profile in the queue.
          requireExactProfile: !job.is_auto_update && !job.qa_candidate_id,
          });
        } catch {
          // A transient manifest or demand read must not stop unrelated jobs.
          waiting++; continue;
        }
        candidateStatus = demand.state === 'waiting' ? 'queued' : demand.state;
        candidateFailureSummary = demand.failureSummary || null;
        appVersionAlreadyPassed = demand.state === 'passed';

        const { data: relinkedJob, error: relinkError } = await supabase
          .from('packaging_jobs')
          .update({
            qa_candidate_id: demand.candidateId || (converter ? null : job.qa_candidate_id),
            execution_profile_sha256: demand.identity.executionProfileSha256,
            presentation_profile_sha256: demand.identity.presentationProfileSha256,
            qa_requested_at: new Date().toISOString(),
            ...((item.psadtConfig?.uninstallRegistryDetection === true ||
              isUnityHubMsix(job.winget_id, item.installerType)) &&
              { detection_rules: item.detectionRules as unknown as Json }),
            package_config: item as unknown as Json,
            installer_url: item.installerUrl || job.installer_url,
            installer_sha256: item.installerSha256 || job.installer_sha256,
            installer_type: item.installerType || job.installer_type,
            install_command: item.installCommand || job.install_command,
            uninstall_command: item.uninstallCommand || job.uninstall_command,
            install_scope: item.installScope || job.install_scope,
            status_message: demand.state === 'waiting' || job.status_message === SLOW_INSTALLER_MESSAGE
              ? 'Waiting for installation validation before deployment'
              : job.status_message,
          })
          .eq('id', job.id)
          .eq('status', 'awaiting_qa')
          .select('qa_candidate_id, installer_sha256, architecture, package_config')
          .maybeSingle();
        if (relinkError) throw new Error(`Could not relink superseded QA demand: ${relinkError.message}`);
        if (!relinkedJob) continue;
        observed = relinkedJob;
        if (converter) {
          // A skip verified for the EXE hash cannot authorize its replacement.
          securityHoldSkipped = false;
          skipCandidateQa = skipCustomerQa;
          candidate = null;
          job.execution_profile_sha256 = demand.identity.executionProfileSha256;
        }
        if (demand.state === 'waiting') {
          // Demand can reuse a completed run awaiting publication. Read its
          // actual state before continuity decides whether packaging may start.
          if (!demand.candidateId) {
            waiting++;
            continue;
          }
          const { data, error: candidateError } = await supabase
            .from('qa_candidates')
            .select('id, status, priority, phase, github_run_id, enqueued_at, finished_at, failure_summary, package_profile_sha256, test_config, winget_id, version, architecture, installer_sha256')
            .eq('id', demand.candidateId)
            .maybeSingle();
          if (candidateError || !data) {
            waiting++;
            continue;
          }
          candidate = data;
          candidateStatus = candidate.status;
          candidateFailureSummary = candidate.failure_summary;
        }
      }

      // Waiting jobs may have been linked before this payload was quarantined.
      // Check the execution input after reconciliation, including continuity and
      // maintenance releases: local packaging has no later workflow QA gate.
      let compatibilityBlock;
      const observedConfig = observed.package_config as unknown as Win32CartItem | null;
      try {
        compatibilityBlock = await getPackageCompatibilityBlock(supabase, {
          wingetId: job.winget_id,
          version: job.version,
          architecture: features.localPackager
            ? observed.architecture || 'x64'
            : observedConfig?.architecture || observed.architecture || 'x64',
          installerSha256: dispatchHash(observed),
        });
      } catch {
        // An unavailable lookup is not evidence of eligibility. Keep this job
        // waiting while allowing unrelated verified jobs in the batch to proceed.
        waiting++;
        continue;
      }
      const guardObservedIdentity = <T extends { eq: (key: string, value: string) => T; is: (key: string, value: null) => T }>(query: T, guardDueTime = false, guardUpdatedAt = true): T => {
        const identityFields = [
          ['qa_candidate_id', observed.qa_candidate_id],
          ['installer_sha256', observed.installer_sha256],
          ['architecture', observed.architecture],
          ['package_config->>installerSha256', observedConfig?.installerSha256],
          ['package_config->>architecture', observedConfig?.architecture],
        ] as const;
        for (const [column, value] of identityFields) {
          query = value == null ? query.is(column, null) : query.eq(column, value);
        }
        if (customerResultRecovered) {
          query = query.eq('execution_profile_sha256', job.execution_profile_sha256!);
          // A successful claim changes updated_at through the database trigger.
          // Keep the snapshot guard until claiming, then use status and identity.
          if (guardUpdatedAt) query = query.eq('updated_at', job.updated_at);
        }
        if (!guardDueTime) return query;
        return job.qa_resume_due_at == null
          ? query.is('qa_resume_due_at', null)
          : query.eq('qa_resume_due_at', job.qa_resume_due_at);
      };
      // Scheduling only. Never reuse this snapshot for eligibility or release decisions.
      const nextHeldCheck = async () => {
        const hash = observed.installer_sha256?.toLowerCase();
        if (!hash || !/^[a-f0-9]{64}$/.test(hash) || job.installer_sha256?.toLowerCase() !== hash ||
            !candidate || candidate.id !== observed.qa_candidate_id ||
            candidate.installer_sha256?.toLowerCase() !== hash ||
            (observedConfig?.installerSha256 != null && String(observedConfig.installerSha256).toLowerCase() !== hash)) return;
        schedulingHolds ??= loadInstallerSecurityHolds(supabase, jobs.map(row => row.installer_sha256 || ''))
          .catch(() => new Map());
        const hold = (await schedulingHolds).get(hash);
        if (!hold) return;
        const next = Date.parse(hold.nextCheckAt);
        return next > Date.now() ? { next, malicious: hold.malicious } : undefined;
      };
      if (compatibilityBlock) {
        if (await stopRepeat()) continue;
        const now = new Date().toISOString();
        const unsupportedMessage = unsupportedDependencyMessage(compatibilityBlock);
        const message = unsupportedMessage || PACKAGE_VERSION_UNAVAILABLE_MESSAGE;
        let failureUpdate = supabase
          .from('packaging_jobs')
          .update({
            status: unsupportedMessage ? 'failed' : 'qa_failed',
            status_message: message,
            error_message: message,
            error_code: unsupportedMessage ? 'DEPENDENCY_NOT_SUPPORTED' : 'QA_PACKAGE_COMPATIBILITY_BLOCKED',
            error_stage: 'validation',
            error_category: unsupportedMessage ? 'validation' : 'installer',
            completed_at: now,
          })
          .eq('id', job.id)
          .eq('status', 'awaiting_qa');
        // Another invocation can relink this job without changing its status.
        // Fail only the raw stored identity that the lookup actually observed.
        failureUpdate = guardObservedIdentity(failureUpdate);
        const { data: blockedJob, error: blockError } = await failureUpdate
          .select('id')
          .maybeSingle();
        if (blockError) throw new Error(`Could not hold quarantined QA job: ${blockError.message}`);
        if (blockedJob) {
          failed++;
          await handleAutoUpdateJobCompletion(job.id, 'failed', message);
        }
        continue;
      }


      const unavailable = !skipCandidateQa && demandWasEvaluated && candidateStatus === 'failed' && !observed.qa_candidate_id
        ? knownUnavailableDisposition(candidateFailureSummary, { architecture: item.architecture || job.architecture || 'x64' }) : null;
      if (unavailable) {
        if (await stopRepeat()) continue;
        const { data: changed, error: unavailableError } = await guardObservedIdentity(supabase.from('packaging_jobs').update({
          status: 'failed', status_message: unavailable.message, error_message: unavailable.message,
          error_code: unavailable.code, error_stage: 'validation', error_category: 'validation',
          qa_completed_at: null, completed_at: new Date().toISOString(),
        }).eq('id', job.id).eq('status', 'awaiting_qa')).select('id').maybeSingle();
        if (unavailableError) { waiting++; }
        else if (changed) { failed++; await handleAutoUpdateJobCompletion(job.id, 'failed', unavailable.message); }
        continue;
      }

      // Rebuild the profile from the stored dispatch inputs and current trusted dependencies.
      let dependencyLookupFailed = false;
      const currentProfile = async (linked: NonNullable<typeof candidate>) => {
        const inputs = buildStoredJobWorkflowInputs(job, item, {
          callbackUrl, qaOverride: false, sanitizeAssignments: false,
        });
        if (item.sourceType === 'curated' || item.sourceType === 'custom' ||
            !/^[a-f0-9]{64}$/i.test(job.execution_profile_sha256 || '') ||
            linked.id !== observed.qa_candidate_id || linked.winget_id !== job.winget_id ||
            linked.version !== job.version || linked.architecture !== inputs.architecture ||
            linked.installer_sha256?.toUpperCase() !== inputs.installerSha256.toUpperCase() ||
            inputs.architecture !== observed.architecture ||
            inputs.installerSha256.toUpperCase() !== observed.installer_sha256?.toUpperCase()) throw new Error('Unverified customer identity');
        const installScope = resolveApplicationInstallScope(inputs.wingetId, inputs.installScope);
        const packageDependencies = await resolveWingetPackageDependencies({
          wingetId: inputs.wingetId, version: inputs.version, architecture: inputs.architecture,
          installerSha256: inputs.installerSha256, installScope,
        }).catch(error => {
          dependencyLookupFailed = true;
          throw error;
        });
        const identity = buildQaPackageIdentityFromWorkflowInput({ ...inputs, installScope, psadtConfig: JSON.stringify(QA_DEPLOYMENT_TEST_PSADT_CONFIG), packageDependencies });
        return { inputs, installScope, identity, packageDependencies };
      };
      const relinkProfile = (patch: Database['public']['Tables']['packaging_jobs']['Update']) => {
        let relink = supabase.from('packaging_jobs').update(patch).eq('id', job.id).eq('status', 'awaiting_qa').eq('updated_at', job.updated_at)
          .eq('winget_id', job.winget_id).eq('version', job.version)
          .is('github_run_id', null).is('callback_run_id', null).is('intune_app_id', null)
          .is('cancelled_at', null).is('archived_at', null);
        relink = job.execution_profile_sha256 == null
          ? relink.is('execution_profile_sha256', null)
          : relink.eq('execution_profile_sha256', job.execution_profile_sha256);
        relink = guardObservedIdentity(relink, true);
        return relink.select('id').maybeSingle();
      };

      const saveDemand = async (
        identity: ReturnType<typeof buildQaPackageIdentityFromWorkflowInput>,
        demand: Awaited<ReturnType<typeof ensureQaDemand>>,
        terminal: boolean,
        pending: string,
      ) => {
        const now = new Date().toISOString();
        if (terminal && await stopRepeat()) return;
        const changed = await relinkProfile({
          execution_profile_sha256: identity.executionProfileSha256,
          presentation_profile_sha256: identity.presentationProfileSha256,
          qa_candidate_id: demand.candidateId, qa_requested_at: now,
          ...(terminal ? {
            status: 'qa_failed', status_message: demand.failureSummary || 'The required installation test could not complete.',
            error_message: demand.failureSummary || 'The required installation test could not complete.',
            error_code: 'QA_FAILED_EXECUTION_PROFILE', error_stage: 'validation', error_category: 'installer',
            qa_completed_at: now, completed_at: now,
          } : { status_message: pending }),
        });
        if (changed.error) throw new Error('Customer requalification unavailable');
        if (changed.data && terminal) {
          failed++;
          try {
            await handleAutoUpdateJobCompletion(job.id, 'failed', demand.failureSummary || 'The required installation test could not complete.');
          } catch {
            console.error('[QA Resume] Could not finish auto update tracking after validation failure.');
          }
        } else if (changed.data) {
          waiting++;
        }
      };

      // A completed VM run may still be awaiting result publication. Give
      // reconciliation and an independent customer pass precedence.
      if (!skipCandidateQa && candidateStatus === 'error' &&
          candidate?.phase === 'publishing' && candidate.github_run_id) {
        const linked = candidate;
        const endBlockedPublication = async (requireMissingVersion = false) => {
          const deadline = startedAt + PICKUP_CUTOFF_MS;
          if (job.is_auto_update !== false || Date.now() >= deadline) return false;
          const finished = Date.parse(linked.finished_at ?? '');
          if (!Number.isFinite(finished) || Date.now() - finished <= 7 * 86400000 ||
              linked.id !== observed.qa_candidate_id || linked.winget_id !== job.winget_id || linked.version !== job.version ||
              !linked.architecture || linked.architecture !== observed.architecture ||
              !linked.installer_sha256 || linked.installer_sha256.toUpperCase() !== observed.installer_sha256?.toUpperCase()) return false;
          const blocked = await blockedPublications(supabase, [{
            winget_id: linked.winget_id, version: linked.version, architecture: linked.architecture, installer_sha256: linked.installer_sha256,
          }]);
          if (!blocked.length) return false;

          // A hold or a pass under any profile takes precedence over a blocked repair.
          const hash = linked.installer_sha256.toLowerCase();
          const signal = AbortSignal.timeout(3000);
          const holds = await loadInstallerSecurityHolds(supabase, [hash], signal);
          if (holds.has(hash) || await hasHeldCurrentResult(supabase, job.winget_id, signal)) return false;
          const { data: pass, error: passError } = await supabase.from('qa_package_results')
            .select('outcome').eq('winget_id', job.winget_id).eq('tested_version', job.version)
            .eq('architecture', linked.architecture).eq('installer_sha256', hash.toUpperCase())
            .eq('outcome', 'Passed').limit(1).abortSignal(signal).maybeSingle();
          if (passError || pass || signal.aborted) return false;

          // A dependency error alone says nothing about whether a manifest still exists.
          if (requireMissingVersion) {
            if (Date.now() + 5000 >= deadline) return false;
            const versions = await fetchAvailableVersionsLive(job.winget_id, { strict: true });
            if (!versions.length || resolveListedWingetVersion(job.version, versions)) return false;
          }
          if (Date.now() >= deadline) return false;
          if (await stopRepeat()) return true;
          const newer = await findNewerPassedVersion(supabase, job.winget_id, linked.architecture, job.version, job.created_at, deadline);
          const message = 'We could not confirm the installation test for this version, so we ended this deployment and nothing was deployed. ' +
            (newer ? `Version ${newer} passed validation. ` : '') + 'Choose the newest version in the app catalog and deploy again.';
          const { data, error } = await guardObservedIdentity(supabase.from('packaging_jobs').update({
            status: 'failed', status_message: message, error_message: message,
            error_code: 'QA_RESULT_UNAVAILABLE', error_stage: 'validation', error_category: 'installer',
            qa_completed_at: null, completed_at: new Date().toISOString(),
          }).eq('id', job.id).eq('status', 'awaiting_qa').eq('is_auto_update', false)).select('id').maybeSingle();
          if (error) throw new Error('Could not end blocked publication');
          if (data) failed++;
          return true;
        };
        // Publication state belongs to the linked QA candidate. A different
        // customer profile may already have its own exact passing result.
        // Recompute from dispatch inputs and today's trusted dependency graph;
        // the stored profile hash alone cannot authorize changed commands.
        try {
          const { inputs, installScope, identity, packageDependencies } = await currentProfile(candidate);
          if (identity.executionProfileSha256 !== job.execution_profile_sha256?.toUpperCase()) {
            // A fresh run cannot clear a hold on the current QA result.
            if (differsOnlyByPackagerCommit({
              testConfig: candidate.test_config, candidatePackageProfileSha256: candidate.package_profile_sha256,
              candidateWingetId: candidate.winget_id, candidateVersion: candidate.version,
              candidateArchitecture: candidate.architecture, candidateInstallerSha256: candidate.installer_sha256,
            }, identity) && await hasHeldCurrentResult(supabase, job.winget_id)) {
              waiting++;
              continue;
            }
            // Requalify changed execution inputs through normal demand. Never use
            // the old payload-wide pass or alter its pending publication record.
            const demand = await ensureQaDemand(supabase, {
              ...inputs, installScope, psadtConfig: JSON.stringify(QA_DEPLOYMENT_TEST_PSADT_CONFIG),
              priority: customerPriority,
              demandSource: job.is_auto_update ? 'auto_update' : 'customer',
              requireExactProfile: true,
            });
            // Demand resolves dependencies independently. If trust changed during
            // this request, do not persist a profile other than the one observed.
            if (demand.identity.executionProfileSha256 !== identity.executionProfileSha256 ||
                (demand.state === 'waiting' && !demand.candidateId)) throw new Error('Requalification pending');
            if (demand.state === 'waiting' && demand.candidateId === linked.id && await endBlockedPublication()) continue;
            await saveDemand(identity, demand, demand.state === 'failed', 'Waiting for installation validation before deployment');
            // No claim or dispatch in the requalification cycle. The next tick
            // observes the new candidate through all existing security gates.
            continue;
          }
          const { data: result, error } = await supabase.from('qa_package_results')
            .select('outcome').eq('package_profile_sha256', identity.executionProfileSha256)
            .eq('winget_id', job.winget_id).eq('tested_version', job.version)
            .eq('architecture', (inputs.architecture || 'x64').toLowerCase())
            .eq('installer_sha256', inputs.installerSha256.toUpperCase())
            .eq('outcome', 'Passed').limit(1).maybeSingle();
          if (error || result?.outcome !== 'Passed') {
            if (!error && await endBlockedPublication()) continue;
            waiting++;
            continue;
          }
          candidateStatus = 'passed';
          appVersionAlreadyPassed = true;
          customerResultRecovered = true;
          customerResultDependencies = packageDependencies;
        } catch {
          if (dependencyLookupFailed && await endBlockedPublication(true).catch(() => false)) continue;
          waiting++; continue;
        }
      }


      let pretestSecurityRefusal: string | null = null;
      let pretestHasFailedResult = false;
      if (!skipCandidateQa && isExactPretestCandidate(candidate, {
        candidateId: observed.qa_candidate_id, wingetId: job.winget_id, version: job.version,
        architecture: observedConfig?.architecture || observed.architecture || 'x64',
        hash: observedConfig?.installerSha256 || observed.installer_sha256 || '', profile: job.execution_profile_sha256,
      })) {
        try {
          const holds = await loadInstallerSecurityHolds(supabase, [candidate.installer_sha256!]);
          const hold = holds.get(candidate.installer_sha256!.toLowerCase());
          if (hold && [installerSecurityReason(0), installerSecurityReason(1), installerSecurityReason(2)].includes(hold.reason)) {
            const { data: failedResult, error: failedError } = await supabase.from('qa_package_results').select('outcome')
              .eq('package_profile_sha256', candidate.package_profile_sha256!).eq('winget_id', job.winget_id)
              .eq('tested_version', job.version).eq('architecture', candidate.architecture!)
              .eq('installer_sha256', candidate.installer_sha256!).eq('outcome', 'Failed').limit(1).maybeSingle();
            if (failedError) throw new Error('Security hold evidence unavailable');
            pretestHasFailedResult = Boolean(failedResult);
            if (!pretestHasFailedResult) {
              if (hold.reason === installerSecurityReason(2)) {
                pretestSecurityRefusal = hold.reason;
              } else {
                const newerVersion = await findNewerPassedVersion(supabase, job.winget_id, candidate.architecture!, job.version, job.created_at);
                if (newerVersion) {
                  if (await stopRepeat()) continue;
                  const message = `A security check is still holding this version. Version ${newerVersion} has since passed validation. Deploy ${newerVersion} instead.`;
                  const { data: supersededJob, error: supersededError } = await guardObservedIdentity(supabase.from('packaging_jobs').update({
                    status: 'failed', status_message: message, error_message: message,
                    error_code: 'QA_SUPERSEDED_BY_NEWER_VERSION', error_stage: 'validation', error_category: 'installer',
                    qa_completed_at: null, completed_at: new Date().toISOString(),
                  }).eq('id', job.id).eq('status', 'awaiting_qa')).select('id').maybeSingle();
                  if (supersededError) throw new Error('Could not end superseded security-held deployment');
                  if (supersededJob) {
                    failed++;
                    try { await handleAutoUpdateJobCompletion(job.id, 'failed', message); }
                    catch { console.error('[QA Resume] Could not finish auto update tracking after superseding a security-held deployment.'); }
                  }
                  continue;
                }
                const now = Date.now();
                const next = Date.parse(hold.nextCheckAt);
                if (!Number.isFinite(next)) throw new Error('Security hold schedule unavailable');
                const { data: heldJob, error: holdError } = await guardObservedIdentity(supabase.from('packaging_jobs').update({
                  status_message: hold.reason, qa_resume_due_at: securityResumeDueAt(next, now, hold.malicious),
                }).eq('id', job.id).eq('status', 'awaiting_qa'), true).select('id').maybeSingle();
                if (holdError) throw new Error('Could not defer security-held deployment');
                if (heldJob) held++;
                continue;
              }
            }
          }
        } catch {
          waiting++; continue;
        }
      }

      // Older candidates can record a scanner stop without the pretest metadata.
      // An exact Failed result takes precedence over that summary.
      const candidateSecurityStatus = !skipCandidateQa && !pretestHasFailedResult && candidateStatus === 'error'
        ? classifyInstallerSecuritySummary(candidateFailureSummary)
        : null;
      const securityRefusal = pretestSecurityRefusal ??
        (candidateSecurityStatus === 'refused' ? installerSecurityReason(2) : null);
      if (securityRefusal) {
        if (await stopRepeat()) continue;
        const { data: refusedJob, error: refusalError } = await guardObservedIdentity(supabase.from('packaging_jobs').update({
          status: 'failed', status_message: securityRefusal, error_message: securityRefusal,
          error_code: 'QA_SECURITY_FLAGGED_CURRENT_VERSION', error_stage: 'validation', error_category: 'installer',
          qa_completed_at: null, completed_at: new Date().toISOString(),
        }).eq('id', job.id).eq('status', 'awaiting_qa'), !pretestSecurityRefusal).select('id').maybeSingle();
        if (refusalError) { waiting++; }
        else if (refusedJob) {
          failed++;
          await handleAutoUpdateJobCompletion(job.id, 'failed', securityRefusal);
        }
        continue;
      }

      if (candidateSecurityStatus === 'hold') {
        const releasedAt = candidate && candidate.installer_sha256?.toLowerCase() === observed.installer_sha256?.toLowerCase()
          ? await installerHoldReleasedAt(supabase, candidate.installer_sha256, candidate.finished_at) : null;
        if (candidate && releasedAt) {
          const deferRelease = async (reason: string, pending?: string) => {
            console.warn(`[QA Resume] Released hold: ${reason}`);
            waiting++;
            try {
              const result = await relinkProfile({
                qa_resume_due_at: new Date(Date.now() + 300_000).toISOString(),
                ...(pending && { status_message: pending }),
              });
              if (!result.error) return;
            } catch {
              // The ordinary rotation can still schedule this job.
            }
            console.warn('[QA Resume] Released hold: retry schedule unavailable');
          };
          const validationPending = 'Waiting for installation validation before deployment';
          if (!/^[a-f0-9]{64}$/i.test(job.execution_profile_sha256 || '')) {
            await deferRelease('invalid stored profile', validationPending);
            continue;
          }
          try {
            const requestValidation = (inputs: ReturnType<typeof buildStoredJobWorkflowInputs>,
              packageDependencies?: Awaited<ReturnType<typeof resolveWingetPackageDependencies>>) =>
              ensureQaDemand(supabase, {
                ...inputs, installScope: resolveApplicationInstallScope(inputs.wingetId, inputs.installScope),
                packageDependencies, psadtConfig: JSON.stringify(QA_DEPLOYMENT_TEST_PSADT_CONFIG),
                priority: customerPriority, demandSource: job.is_auto_update ? 'auto_update' : 'customer',
                requireExactProfile: true,
              });
            let profile;
            try {
              profile = await currentProfile(candidate);
            } catch (error) {
              if (!(error instanceof WingetDependencyCompatibilityError)) throw error;
              // Only stored compatibility blocks can supply a more specific message on the next tick.
              const demand = await requestValidation(buildStoredJobWorkflowInputs(job, item, {
                callbackUrl, qaOverride: false, sanitizeAssignments: false,
              }));
              if (demand.state === 'failed' && !demand.candidateId && demand.noStoredBlock) {
                await saveDemand(demand.identity, demand, true, validationPending);
              } else {
                await deferRelease('dependency compatibility check', validationPending);
              }
              continue;
            }
            const { inputs, identity, packageDependencies } = profile;
            // Only a linked request marks this release and profile as requested.
            const pending = 'Waiting for installation validation after security review';
            if (job.status_message === pending && job.execution_profile_sha256 === identity.executionProfileSha256 &&
                Date.parse(job.qa_requested_at || '') >= releasedAt) {
              await deferRelease('already requested');
              continue;
            }
            const demand = await requestValidation(inputs, packageDependencies);
            if (demand.identity.executionProfileSha256 !== identity.executionProfileSha256) {
              await deferRelease('profile changed');
              continue;
            }
            if (demand.state === 'waiting' && !demand.candidateId) {
              // Keep the old link and request time. A different profile may own the queue.
              await deferRelease('no candidate available', validationPending);
              continue;
            }
            // A linked failure needs the normal candidate checks on the next tick.
            // In particular, the stopped row itself is not a new failure.
            await saveDemand(identity, demand, demand.state === 'failed' && !demand.candidateId, pending);
          } catch {
            await deferRelease('requalification unavailable');
          }
          // The next tick checks the linked candidate through all normal gates.
          continue;
        }
        const schedule = await nextHeldCheck();
        const { data: heldJob, error: holdError } = await guardObservedIdentity(supabase.from('packaging_jobs').update({
          status_message: INSTALLER_SECURITY_REVIEW_MESSAGE,
          qa_resume_due_at: securityResumeDueAt(schedule?.next ?? 0, Date.now(), schedule?.malicious),
        }).eq('id', job.id).eq('status', 'awaiting_qa'), true).select('id').maybeSingle();
        if (holdError) throw new Error('Could not preserve the customer installer security hold');
        if (heldJob) held++;
        continue;
      }

      if (!skipCandidateQa && (!candidateStatus || ['failed', 'error'].includes(candidateStatus))) {
        if (candidate && candidate.id === observed.qa_candidate_id && ['failed', 'error'].includes(candidate.status) &&
            candidate.finished_at && Number.isFinite(Date.parse(candidate.finished_at)) &&
            candidate.winget_id === job.winget_id && candidate.version === job.version &&
            candidate.architecture && candidate.architecture === (observed.architecture || 'x64') &&
            candidate.installer_sha256 && /^[a-f0-9]{64}$/i.test(candidate.installer_sha256) &&
            candidate.installer_sha256.toUpperCase() === observed.installer_sha256?.toUpperCase()) {
          try {
            // A retest can use a new profile. Its own result must pass on a later tick.
            const { data: retest, error } = await supabase.from('qa_candidates').select('id')
              .eq('winget_id', job.winget_id).eq('version', job.version).eq('architecture', candidate.architecture)
              .ilike('installer_sha256', candidate.installer_sha256).neq('id', candidate.id)
              .in('status', ['queued', 'dispatched', 'running']).gt('enqueued_at', candidate.finished_at)
              .order('enqueued_at', { ascending: false }).limit(1).maybeSingle();
            if (error) { waiting++; continue; }
            if (retest) {
              // A lost claim or write error also leaves this tick without a verdict.
              await guardObservedIdentity(supabase.from('packaging_jobs').update({
                qa_candidate_id: retest.id,
                status_message: 'Waiting for installation validation before deployment',
                qa_resume_due_at: new Date(Date.now() + 60_000).toISOString(),
              }).eq('id', job.id).eq('status', 'awaiting_qa')
                .eq('winget_id', job.winget_id).eq('version', job.version)
                .is('cancelled_at', null).is('archived_at', null)
                .is('github_run_id', null).is('callback_run_id', null).is('intune_app_id', null), true);
              waiting++;
              continue;
            }
          } catch {
            waiting++;
            continue;
          }
        }
        const now = new Date().toISOString();
        if (await stopRepeat()) continue;
        const failureReason = candidateFailureSummary?.trim() || 'The required installation test could not complete.';
        const { data: updated, error: candidateFailureWriteError } = await guardObservedIdentity(supabase
          .from('packaging_jobs')
          .update({
            status: 'qa_failed',
            status_message: failureReason,
            error_message: failureReason,
            error_code: 'QA_FAILED_EXECUTION_PROFILE',
            error_stage: 'validation',
            error_category: 'installer',
            qa_completed_at: now,
            completed_at: now,
          })
          .eq('id', job.id)
          .eq('status', 'awaiting_qa'), true)
          .select('id')
          .maybeSingle();
        if (candidateFailureWriteError) throw candidateFailureWriteError;
        if (updated) {
          failed++;
          await handleAutoUpdateJobCompletion(
            job.id,
            'failed',
            failureReason
          );
        }
        continue;
      }
      let qaDeferred = customRetry || skipCustomerQa || securityHoldSkipped;
      if (!qaDeferred && canDeferCandidate(candidateStatus)) {
        // A live retest must earn its own pass even if the window opened after relinking.
        if (!candidate?.id || candidate.id !== observed.qa_candidate_id ||
            !candidate.winget_id || candidate.winget_id !== job.winget_id ||
            !candidate.version || candidate.version !== job.version ||
            !candidate.architecture || candidate.architecture !== (observed.architecture || 'x64') ||
            !candidate.installer_sha256 || !/^[a-f0-9]{64}$/i.test(candidate.installer_sha256) ||
            candidate.installer_sha256.toUpperCase() !== observed.installer_sha256?.toUpperCase() ||
            !candidate.enqueued_at || !Number.isFinite(Date.parse(candidate.enqueued_at))) {
          waiting++;
          continue;
        }
        try {
          const { data: priorFailure, error } = await supabase.from('qa_candidates').select('id')
            .eq('winget_id', job.winget_id).eq('version', job.version).eq('architecture', candidate.architecture)
            .ilike('installer_sha256', candidate.installer_sha256).neq('id', candidate.id)
            .in('status', ['failed', 'error']).lt('enqueued_at', candidate.enqueued_at)
            .limit(1).maybeSingle();
          qaDeferred = !error && !priorFailure;
        } catch {
          waiting++;
          continue;
        }
      }
      if (candidateStatus !== 'passed' && !qaDeferred) {
        if (candidateStatus === 'queued') {
          const schedule = await nextHeldCheck();
          if (schedule) queuedHolds.set(job.id, { ...schedule, guard: guardObservedIdentity });
        }
        if (job.status_message === SLOW_INSTALLER_MESSAGE) {
          try {
            await guardObservedIdentity(supabase.from('packaging_jobs').update({
              status_message: 'Waiting for installation validation before deployment',
            }).eq('id', job.id).eq('status', 'awaiting_qa')
              .eq('winget_id', job.winget_id).eq('version', job.version)
              .is('cancelled_at', null).is('archived_at', null)
              .is('github_run_id', null).is('callback_run_id', null).is('intune_app_id', null), true);
          } catch {
            // A message update can wait until the next tick.
          }
        }
        waiting++;
        continue;
      }

      if (!appVersionAlreadyPassed && !qaDeferred) {
        const { data: result, error: resultError } = candidate?.package_profile_sha256
          ? await supabase
              .from('qa_package_results')
              .select('outcome')
              .eq('package_profile_sha256', candidate.package_profile_sha256)
              .maybeSingle()
          : { data: null, error: null };
        // A failed receipt read is not a verdict: keep this job waiting so one bad
        // job cannot abort the tick before the waiting reschedules are saved.
        if (resultError || result?.outcome !== 'Passed') {
          waiting++;
          continue;
        }
      }

      const retryDetails = job.error_details && typeof job.error_details === 'object' && !Array.isArray(job.error_details)
        ? job.error_details : {};
      const hasUnconfirmedDispatch =
        job.error_code === 'WORKFLOW_DISPATCH_UNCONFIRMED' ||
        Object.hasOwn(retryDetails, UNCONFIRMED_AT_KEY);

      // Maintenance can defer candidate checks, but curated releases never allow an override.
      const qaOverride = skipCustomerQa && !isCuratedPackageId(job.winget_id);
      const installerSha256 = dispatchHash(observed);
      // Keep reputation holds waiting before any claim. Local packaging has no
      // later workflow gate, and a hosted dispatch failure must not turn a
      // pending verdict into a terminal job failure.
      try {
        const gateInput = {
          wingetId: job.winget_id,
          version: job.version,
          architecture: features.localPackager
            ? observed.architecture || 'x64'
            : observedConfig?.architecture || observed.architecture || 'x64',
          installerSha256,
          packageProfileSha256: job.execution_profile_sha256 || '',
          resolvedPackageDependencies: customerResultDependencies,
          qaOverride,
          securityHoldSkipped,
          sourceType: observedConfig?.sourceType,
          curatedReleaseId: observedConfig?.curatedReleaseId,
          jobId: job.id,
          tenantId: job.tenant_id || undefined,
        };
        await enforceQaGate(gateInput);

        // A clean receipt can predate a renewed hold. Read each job's effective
        // hash after the gate so its terminal decisions take precedence.
        if (observedConfig?.sourceType !== 'custom' && observedConfig?.sourceType !== 'curated' &&
            !isCuratedPackageId(job.winget_id)) {
          const hash = installerSha256.trim().toLowerCase();
          const holds = await loadInstallerSecurityHolds(supabase, [hash]).catch(() => null);
          const hold = holds?.get(hash);
          if (hold && !securityHoldSkipped && await loadSkip()) {
            // A late skip must also pass the gate's audit and exact failure checks.
            await enforceQaGate({ ...gateInput, securityHoldSkipped: true });
            securityHoldSkipped = true;
          }
          const validHash = /^[a-f0-9]{64}$/.test(hash);
          if (!holds || (hold && !securityHoldSkipped) || !validHash) {
            const now = Date.now();
            const { data: heldJob, error } = await guardObservedIdentity(supabase.from('packaging_jobs').update({
              status_message: validHash ? INSTALLER_SECURITY_REVIEW_MESSAGE : 'Waiting for installer verification before deployment',
              qa_resume_due_at: hold ? securityResumeDueAt(Date.parse(hold.nextCheckAt), now, hold.malicious)
                : new Date(now + 300_000).toISOString(),
            }).eq('id', job.id).eq('status', 'awaiting_qa').eq('winget_id', job.winget_id).eq('version', job.version)
              .is('cancelled_at', null).is('archived_at', null), true).select('id').maybeSingle();
            if (error) waiting++;
            else if (heldJob) held++;
            continue;
          }
        }
      } catch (error) {
        if (!hasUnconfirmedDispatch && candidate?.status === 'passed' && !demandWasEvaluated && !qaDeferred &&
            error instanceof QaGateNotPassedError && error.details.reason === 'reputation' &&
            error.cause instanceof WingetDependencyCompatibilityError &&
            error.cause.blockCode === 'trusted_installer_tuple_unavailable' && Date.now() - startedAt < 30_000) {
          // Withdrawal cannot settle an earlier dispatch. For other jobs a tuple
          // mismatch alone can mean a changed hash, so confirm withdrawal
          // independently, preserving the hold on ambiguous or transient reads.
          let removed = false;
          try {
            const versions = await fetchAvailableVersionsLive(job.winget_id, { strict: true });
            if (!resolveListedWingetVersion(job.version, versions)) {
              removed = (await getLiveInstallers(job.winget_id, job.version)).length === 0;
            }
          } catch {
            // Keep the existing guarded reputation retry.
          }
          if (removed) {
            await failUnchangedManifestJob('MANIFEST_UNAVAILABLE');
            continue;
          }
        }
        const terminal = error instanceof QaGateError || error instanceof QaCompatibilityGateError ||
          error instanceof CuratedEvidenceMismatchError ||
          (error instanceof QaSecurityGateError && error.details.malicious >= 2);
        const message = error instanceof CuratedEvidenceMismatchError
          ? 'The requested package does not match its approved curated test evidence.'
          : error instanceof CuratedCatalogError ? 'Curated release verification is pending. Packaging remains on hold.'
          : error instanceof QaSecurityGateError ? installerSecurityReason(error.details.malicious)
          : error instanceof QaGateError || error instanceof QaCompatibilityGateError || error instanceof QaGateNotPassedError
            ? describeQaGateError(error) : 'Installer security verification is temporarily unavailable. Packaging remains on hold.';
        if (terminal && await stopRepeat()) continue;
        const patch = terminal ? {
          status: error instanceof QaSecurityGateError && error.details.malicious >= 2 ? 'failed' : 'qa_failed', status_message: message, error_message: message,
          error_code: error.code, error_stage: 'validation', error_category: error instanceof CuratedEvidenceMismatchError ? 'validation' : 'installer',
          completed_at: new Date().toISOString(),
        } : { status_message: message };
        const result = await guardObservedIdentity(supabase.from('packaging_jobs').update(patch)
          .eq('id', job.id).eq('status', 'awaiting_qa')).select('id').maybeSingle();
        if (result.error) throw new Error('Could not preserve the customer gate disposition');
        if (!result.data) continue;
        if (terminal) {
          failed++;
          await handleAutoUpdateJobCompletion(job.id, 'failed', message);
        } else {
          waiting++;
        }
        continue;
      }

      if (features.localPackager) {
        // The local packager can claim queued jobs straight from the database,
        // so the licence must be checked before the job is released to it.
        try {
          await assertCuratedLicenceAccepted(job.tenant_id, job.winget_id);
        } catch (error) {
          if (!(error instanceof CuratedLicenceError)) {
            waiting++;
            continue;
          }
          if (await stopRepeat()) continue;
          const { data: failedJob, error: licenceWriteError } = await supabase
            .from('packaging_jobs')
            .update({
              status: 'failed',
              status_message: 'The tenant has not accepted the publisher licence agreement for this application',
              error_code: error.code,
              error_stage: 'validation',
              error_category: 'validation',
              error_message: error.message,
              completed_at: new Date().toISOString(),
            })
            .eq('id', job.id)
            .eq('status', 'awaiting_qa')
            .select('id')
            .maybeSingle();
          if (licenceWriteError) throw licenceWriteError;
          if (failedJob) await handleAutoUpdateJobCompletion(job.id, 'failed', error.message);
          failed++;
          continue;
        }
      }

      // Recheck existing jobs too: an earlier upload can fail approval while
      // this job is waiting on QA. This narrows, but does not serialize, that race.
      const cacheKey = JSON.stringify([job.tenant_id, job.winget_id]);
      let blocks = approvalCache.get(cacheKey);
      if (!blocks && job.tenant_id) {
        if (Date.now() - startedAt >= 30_000 || approvalSignal.aborted) {
          cutoffSeconds = 30;
          timeDeferredFrom = visited - 1;
          if (visited > 1 && Date.now() - jobStartedAt < 30_000) keepDueIds.add(job.id);
          budgetExhausted = true;
          deferred += (jobs?.length || 0) - visited + 1;
          break;
        }
        // A lane may spend what the other lane has not reserved. The other lane's
        // reserve is released once none of its jobs is left to visit. The guard
        // always runs, so a job that needs no probe is never deferred for budget.
        // Membership comes from priorityIds, so a job found by both reads is passed.
        const lane = priorityIds.has(job.id) ? 'priority' : 'due';
        const otherLane = lane === 'priority' ? 'due' : 'priority';
        const otherLaneWaiting = jobs.slice(visited).some(next => priorityIds.has(next.id) === (lane === 'due'));
        let otherReserve = otherLaneWaiting ? Math.max(0, probeShares[otherLane] - probesSpent[otherLane]) : 0;
        if (turnPending) {
          // Until the turn lane's first guarded job has run, the other lane may
          // not spend, so that job meets the untouched limit. It then keeps the
          // normal floors, and a lane with no jobs left never holds the turn back.
          if (lane === probeShares.turn) { otherReserve = 0; turnPending = false; }
          else if (otherLaneWaiting) otherReserve = RESUME_PROBE_LIMIT;
        }
        const laneBudget: { remaining: number; exhausted?: boolean } =
          { remaining: Math.max(0, probeBudget.remaining - otherReserve) };
        const probesBefore = laneBudget.remaining;
        try {
          blocks = await findPendingApprovalBlocks({
            tenantId: job.tenant_id, wingetIds: [job.winget_id],
          }, { db: getDatabase(), signal: approvalSignal, probeBudget: laneBudget });
        } catch {
          blocks = [{ wingetId: job.winget_id, code: 'INTUNE_APPROVAL_PENDING',
            reason: 'release_check_failed',
            message: 'The earlier deployment approval could not be verified. No new deployment was started.' }];
        }
        const spent = Math.max(0, probesBefore - laneBudget.remaining);
        probeBudget.remaining -= spent;
        probesSpent[lane] += spent;
        if (laneBudget.exhausted && !approvalSignal.aborted) {
          // Running out of probes defers this job without caching a hold.
          budgetExhausted = true;
          deferred++;
          if (probesBefore < RESUME_PROBE_LIMIT) {
            keepDueIds.add(job.id);
          } else {
            // The full limit was not enough, so this job would block every later
            // passed job on each tick. Move it back by ten minutes (one or two cron
            // slots); its status and message stay unchanged. The write matches the
            // observed due time, so a newer schedule saved meanwhile is kept.
            const rotateError = await rotateObservedJob(job, new Date(Date.now() + 600_000).toISOString());
            if (rotateError) approvalWriteFailed = true;
          }
          continue;
        }
        if (approvalSignal.aborted || probeBudget.remaining <= 0) budgetExhausted = true;
        approvalCache.set(cacheKey, blocks);
      }
      // Even a cached clean check must never release after cancellation.
      const block = blocks?.[0];
      if (!job.tenant_id || block || approvalSignal.aborted) {
        const present = block?.reason === 'retained_app_present';
        const { error: holdError } = await supabase.from('packaging_jobs').update({
          status_message: block?.message || 'The earlier deployment approval could not be verified. No new deployment was started.',
          qa_resume_due_at: new Date(Date.now() + (present ? 600_000 : 300_000)).toISOString(),
        }).eq('id', job.id).eq('status', 'awaiting_qa');
        if (holdError) {
          // One failed hold write must not stop the rest of the batch. It is reported after the tick.
          approvalWriteFailed = true;
          continue;
        }
        held++;
        continue;
      }

      // From this point the job either fails hosted validation or enters dispatch.
      if (await stopRepeat()) continue;
      const canReconcileUnconfirmedDispatch =
        customRetry && job.error_code === 'WORKFLOW_DISPATCH_UNCONFIRMED';

      if (
        !canReconcileUnconfirmedDispatch &&
        !features.localPackager &&
        item.updateMode !== 'sameApp' &&
        item.allowAvailableUninstall === true &&
        !isHostedAllowAvailableUninstallEnabled()
      ) {
        const message = hasUnconfirmedDispatch
          ? 'GitHub did not confirm packaging startup and hosted packaging does not yet support Allow available uninstall. Check deployment status before trying again.'
          : 'Hosted packaging does not yet support Allow available uninstall. Disable this option or use the self-hosted packager.';
        const { data: unsupportedJob, error: unsupportedError } = await guardObservedIdentity(
          supabase
            .from('packaging_jobs')
            .update({
              status: 'failed',
              status_message: message,
              error_message: message,
              error_code: hasUnconfirmedDispatch
                ? 'WORKFLOW_DISPATCH_UNRECONCILED'
                : 'ALLOW_AVAILABLE_UNINSTALL_UNSUPPORTED_HOSTED',
              error_stage: 'validation',
              error_category: 'validation',
              completed_at: new Date().toISOString(),
            })
            .eq('id', job.id)
            .eq('status', 'awaiting_qa')
            .is('callback_run_id', null)
            .is('github_run_id', null)
            .is('cancelled_at', null)
            .is('archived_at', null),
          true
        )
          .select('id')
          .maybeSingle();
        if (unsupportedError) {
          waiting++;
        } else if (unsupportedJob) {
          failed++;
          await handleAutoUpdateJobCompletion(job.id, 'failed', message);
        }
        continue;
      }

      const now = new Date().toISOString();
      const nextStatus = features.localPackager ? 'queued' : 'packaging';
      const retryIdentity = retryDetails[DISPATCH_IDENTITY_KEY];
      const uncertainUpdate = Boolean(job.is_auto_update && job.auto_update_policy_id) &&
        (hasUnconfirmedDispatch || job.error_code === 'WORKFLOW_DISPATCH_UNRECONCILED');
      const deferredClaim = customRetry || Object.hasOwn(retryDetails, DISPATCH_IDENTITY_KEY) ||
        job.error_code === 'WORKFLOW_DISPATCH_UNCONFIRMED' || uncertainUpdate;
      const { slowInstallerRetry: priorSlowRetry, ...otherDetails } = retryDetails;
      const clearedDetails = priorSlowRetry === undefined ? job.error_details :
        Object.keys(otherDetails).length ? otherDetails : null;
      let claimedPackaging = false;
      let dispatchAttemptAt: string | null = null;
      const claimForDispatch = async () => {
        const claim = guardObservedIdentity(supabase
        .from('packaging_jobs')
        .update({
          status: nextStatus,
          // Restore the prior budget on a retryable check failure below.
          ...(priorSlowRetry !== undefined && !features.localPackager ? { error_details: clearedDetails } : {}),
          status_message: customRetry ? 'Preparing deployment' : qaDeferred
            ? securityHoldSkipped
              ? 'Security check skipped; packaging started'
              : skipCustomerQa ? 'Preparing deployment' : 'Preparing deployment while installation validation remains scheduled'
            : 'Installation test passed; packaging started automatically',
          qa_completed_at: customRetry ? job.qa_completed_at ?? null : qaDeferred ? null : now,
          packaging_started_at: features.localPackager ? null : now,
          ...(['WORKFLOW_DISPATCH_RATE_LIMITED', 'WORKFLOW_DISPATCH_UNCONFIRMED'].includes(job.error_code ?? '') ? {
            error_code: null, error_message: null, error_stage: null, error_category: null,
          } : {}),
        })
        .eq('id', job.id)
        .eq('status', 'awaiting_qa')
        .is('callback_run_id', null).is('github_run_id', null)
        .is('cancelled_at', null).is('archived_at', null));
        const { data: claimed, error: claimError } = await (job.qa_resume_due_at == null
          ? claim.is('qa_resume_due_at', null)
          : claim.eq('qa_resume_due_at', job.qa_resume_due_at))
        .select('id')
        .maybeSingle();
        if (claimError) throw claimError;
        if (!claimed) throw new WorkflowDispatchRetryStopped();
        claimedPackaging = !features.localPackager;
      };
      // Both paths start verification next. A deferred claim itself runs after verification.
      if (!features.localPackager && Date.now() - startedAt >= LATEST_CHECK_START_MS) {
        cutoffSeconds = LATEST_CHECK_START_MS / 1000;
        timeDeferredFrom = visited - 1;
        if (visited > 1 && Date.now() - jobStartedAt < 30_000) keepDueIds.add(job.id);
        budgetExhausted = true;
        deferred += jobs.length - timeDeferredFrom;
        break;
      }
      if (!deferredClaim) {
        try { await claimForDispatch(); }
        catch (error) { if (error instanceof WorkflowDispatchRetryStopped) continue; throw error; }
      }

      if (features.localPackager && !deferredClaim) {
        resumed++;
        continue;
      }

      try {
        const rejectChangedRetry = async () => {
          const message = 'Packaging inputs changed after GitHub did not confirm startup. Start a new deployment.';
          const { data: changed, error: writeError } = await guardObservedIdentity(supabase.from('packaging_jobs').update({
            status: 'failed',
            // Rejection cannot prove an earlier dispatch did not start, even if
            // its original timestamp is missing. Keep cleanup/admission blocked.
            error_code: job.error_code === 'WORKFLOW_DISPATCH_UNCONFIRMED' || uncertainUpdate
              ? 'WORKFLOW_DISPATCH_UNRECONCILED' : 'WORKFLOW_DISPATCH_IDENTITY_CHANGED',
            status_message: message, error_message: message, error_stage: 'validation', error_category: 'validation',
            completed_at: new Date().toISOString(),
          }).eq('id', job.id).eq('status', 'awaiting_qa').is('callback_run_id', null).is('github_run_id', null)
            .is('cancelled_at', null).is('archived_at', null), true).select('id').maybeSingle();
          if (writeError) { waiting++; }
          if (changed) {
            failed++;
            try { await handleAutoUpdateJobCompletion(job.id, 'failed', message); }
            catch { console.error('[QA Resume] Could not finish auto update tracking after a changed retry payload.'); }
          }
          throw new WorkflowDispatchRetryStopped();
        };
        if (deferredClaim && ((customRetry && !['WORKFLOW_DISPATCH_RATE_LIMITED', 'WORKFLOW_DISPATCH_UNCONFIRMED'].includes(job.error_code ?? '')) || features.localPackager || typeof retryIdentity !== 'string' || !/^[a-f0-9]{64}$/i.test(retryIdentity))) {
          await rejectChangedRetry();
        }
        const workflowInputs = buildStoredJobWorkflowInputs(job, item, {
          callbackUrl, qaOverride, sanitizeAssignments: deferredClaim,
        });
        const trigger = await triggerPackagingWorkflow(workflowInputs, undefined, deferredClaim ? {
          reconcileUnconfirmedDispatch: canReconcileUnconfirmedDispatch,
          beforeDispatch: async identity => {
            if (identity !== retryIdentity) await rejectChangedRetry();
            if (customRetry && job.error_code === 'WORKFLOW_DISPATCH_UNCONFIRMED') {
              const at = retryDetails[UNCONFIRMED_AT_KEY];
              if (typeof at !== 'string' || !Number.isFinite(Date.parse(at)) || Date.parse(at) > Date.now()) await rejectChangedRetry();
              const originalAt = at as string;
              let found: { id: number } | null = null;
              let githubConfig: ReturnType<typeof getGitHubActionsConfig> | null = null;
              try {
                githubConfig = getGitHubActionsConfig();
                found = await findPackagingWorkflowRun(job.id, originalAt, githubConfig);
              } catch { /* A failed read cannot prove dispatch rejection. */ }
              const hold = found ? null : dispatchRateLimitHold(new WorkflowDispatchUnconfirmedError(null, Date.now(), identity), clearedDetails);
              const message = 'GitHub did not confirm packaging startup. No retry was sent. Check deployment status before trying again.';
              const patch = found ? {
                status: 'packaging', github_run_id: String(found.id),
                github_run_url: 'https://github.com/' + githubConfig!.owner + '/' + githubConfig!.workflowsRepo + '/actions/runs/' + found.id,
                packaging_started_at: originalAt,
                error_code: null, error_message: null, error_stage: null, error_category: null, error_details: null,
                status_message: 'Preparing deployment',
              } : hold ? { ...hold, status_message: 'Checking whether GitHub started packaging. No retry has been sent.' } : {
                status: 'failed', error_code: 'WORKFLOW_DISPATCH_UNRECONCILED',
                status_message: message, error_message: message, completed_at: new Date().toISOString(),
              };
              const { data: won, error: writeError } = await guardObservedIdentity(supabase.from('packaging_jobs').update(patch)
                .eq('id', job.id).eq('status', 'awaiting_qa').is('github_run_id', null).is('callback_run_id', null)
                .is('cancelled_at', null).is('archived_at', null), true).select('id').maybeSingle();
              // A failed reconciliation write keeps the pinned identity for the next cron check.
              if (writeError) throw new WorkflowDispatchRetryStopped();
              if (won && found) resumed++;
              else if (won && hold) held++;
              else if (won) { failed++; await handleAutoUpdateJobCompletion(job.id, 'failed', message); }
              // This boundary is immediately before POST. Always abort it after reconciliation.
              throw new WorkflowDispatchRetryStopped();
            }
            dispatchAttemptAt = new Date().toISOString();
            await claimForDispatch();
          },
        } : undefined);
        await supabase
          .from('packaging_jobs')
          .update({
            github_run_id: trigger.runId?.toString() || null,
            github_run_url: trigger.runUrl || null,
          })
          .eq('id', job.id)
          .eq('status', 'packaging')
          .is('callback_run_id', null);
        resumed++;
      } catch (error) {
        if (error instanceof WorkflowDispatchRetryStopped) continue;
        const failureStatus = claimedPackaging ? 'packaging' : 'awaiting_qa';
        const licenceRequired = error instanceof CuratedLicenceError;
        const invalidDetection = error instanceof UninstallDetectionError;
        const scopeChanged = error instanceof InstallerPreflightError && error.code === 'SAME_APP_RUN_AS_ACCOUNT_CHANGE';
        const rateLimit = error instanceof WorkflowDispatchRateLimitError || error instanceof WorkflowDispatchUnconfirmedError ? error : null;
        const rateHold = rateLimit ? dispatchRateLimitHold(rateLimit, customRetry && rateLimit instanceof WorkflowDispatchUnconfirmedError
          ? { ...otherDetails, [UNCONFIRMED_AT_KEY]: dispatchAttemptAt ?? new Date().toISOString() } : clearedDetails) : null;
        if (customRetry && rateHold && rateLimit instanceof WorkflowDispatchUnconfirmedError) rateHold.status_message = 'Checking whether GitHub started packaging. No retry has been sent.';
        if (rateLimit) {
          const { data: heldJob, error: holdError } = await guardObservedIdentity(supabase
            .from('packaging_jobs')
            .update(rateHold ? { ...rateHold, qa_completed_at: job.qa_completed_at ?? null } : {
              status: 'failed',
              status_message: 'Automatic packaging retries have stopped. Check deployment status before trying again.',
              error_code: rateLimit.code,
              error_stage: 'authenticate', error_category: 'network', error_message: rateLimit.message,
              completed_at: new Date().toISOString(),
            })
            .eq('id', job.id)
            .eq('status', failureStatus)
            .is('github_run_id', null)
            .is('callback_run_id', null)
            .is('cancelled_at', null)
            .is('archived_at', null), !claimedPackaging, !claimedPackaging)
            .select('id')
            .maybeSingle();
          if (holdError) throw holdError;
          if (heldJob && rateHold) held++;
          if (heldJob && !rateHold) {
            await handleAutoUpdateJobCompletion(job.id, 'failed', rateLimit.message);
            failed++;
          }
          continue;
        }
        // Preflight failures can occur before a deferred retry claims the job.
        if (error instanceof InstallerPreflightError && isRetryableForBackgroundDispatch(error)) {
          const slow = error.code === 'PREFLIGHT_DEADLINE_EXCEEDED'
            ? slowInstallerRetry(priorSlowRetry, error.health) : null;
          const { data: heldJob, error: holdError } = await guardObservedIdentity(supabase
            .from('packaging_jobs')
            .update({
              status: 'awaiting_qa',
              status_message: slow
                ? SLOW_INSTALLER_MESSAGE
                : 'Installer verification is temporarily unavailable. Packaging remains on hold.',
              ...(slow ? { error_details: { ...otherDetails, slowInstallerRetry: slow.state } }
                : priorSlowRetry !== undefined && claimedPackaging ? { error_details: job.error_details } : {}),
              qa_completed_at: job.qa_completed_at ?? null,
              packaging_started_at: null,
              qa_resume_due_at: new Date(Date.now() + (slow?.delayMs ?? 60_000)).toISOString(),
            })
            .eq('id', job.id)
            .eq('status', failureStatus)
            .is('github_run_id', null).is('callback_run_id', null), !claimedPackaging, !claimedPackaging)
            .select('id')
            .maybeSingle();
          if (holdError) throw holdError;
          if (heldJob) held++;
          continue;
        }
        const { data: failedJob, error: dispatchFailureWriteError } = await guardObservedIdentity(supabase
          .from('packaging_jobs')
          .update({
            status: 'failed',
            status_message: scopeChanged ? error.message : licenceRequired
              ? 'The tenant has not accepted the publisher licence agreement for this application'
              : qaDeferred
              ? 'Packaging could not start during the continuity window'
              : 'Installation test passed, but packaging could not start automatically',
            error_code: licenceRequired || scopeChanged ? error.code : invalidDetection ? 'UNINSTALL_DETECTION_INVALID' : 'QA_RESUME_DISPATCH_FAILED',
            error_stage: licenceRequired || scopeChanged ? 'validation' : 'authenticate',
            error_category: licenceRequired || invalidDetection || scopeChanged ? 'validation' : 'network',
            error_message: error instanceof Error ? error.message : 'Unknown resume error',
            completed_at: new Date().toISOString(),
          })
          .eq('id', job.id)
          .eq('status', failureStatus)
          .is('github_run_id', null).is('callback_run_id', null)
          .is('cancelled_at', null).is('archived_at', null), !claimedPackaging, !claimedPackaging)
          .select('id')
          .maybeSingle();
        if (dispatchFailureWriteError) throw dispatchFailureWriteError;
        if (failedJob) {
          failed++;
          await handleAutoUpdateJobCompletion(
            job.id,
            'failed',
            error instanceof Error ? error.message : 'Unknown resume error'
          );
        }
      }
    } catch (error) {
      // Keep later jobs moving and rotate this job if it is still awaiting QA.
      jobErrors.push(error);
    }
  }

  // Keep fresh probe retries in place during ordinary ticks. On cutoff ticks,
  // also move unvisited and kept due-lane jobs behind the overdue backlog.
  const reschedules = await Promise.allSettled(jobs.map(async (job, index) => {
    if (repeats.retired.has(job.id)) return;
    const keepDue = keepDueIds.has(job.id);
    // Unvisited relinks keep their place. A deferred relink on a priority turn
    // keeps it for the next due turn, when even a deferred visit rotates.
    if (relinkIds.has(job.id)) {
      if (index >= visited || (keepDue && probeShares.turn === 'priority')) return;
    } else if ((keepDue || index >= visited) && (cutoffSeconds === null || priorityIds.has(job.id))) return;
    // Let deferred due jobs retry ahead of jobs that completed this tick's checks.
    const rotationTime = keepDue || index >= timeDeferredFrom ? startedAt : Date.now();
    const error = await rotateObservedJob(job, new Date(rotationTime + 60_000).toISOString());
    if (error) throw new Error(`Could not save a waiting QA reschedule: ${error.message}`);
  }));
  const rescheduleFailures = reschedules.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
  if (rescheduleFailures.length) {
    throw new AggregateError([...jobErrors, ...rescheduleFailures],
      jobErrors.length ? 'QA resume jobs failed and waiting QA jobs could not be scheduled' : 'Could not schedule waiting QA jobs');
  }
  if (jobErrors.length === 1) throw jobErrors[0];
  if (jobErrors.length > 1) throw new AggregateError(jobErrors, 'Multiple QA resume jobs could not be processed');
  if (approvalWriteFailed) throw new Error('Could not schedule approval verification retry');
  // Existing waiting jobs get the full batch first. Recovered failures enter the
  // same guarded path on the next invocation, never a separate dispatch path.
  let reopened = 0;
  let recoveryDeferred = false;
  let upstreamReopened = 0;
  if (Date.now() - startedAt < 35_000) {
    try { upstreamReopened = await reopenCustomerUpstreamJobs(supabase, startedAt + PICKUP_CUTOFF_MS); }
    catch { recoveryDeferred = true; }
  }
  const recoveryDeadline = Math.max(startedAt + PICKUP_CUTOFF_MS, Date.now() + 8_000);
  // Reserve the extended runtime for installer checks. Recovery cannot interrupt in-flight requests.
  if (recoveryDeadline <= startedAt + 55_000) {
    try {
      reopened = await reopenSupersededQaFailures(supabase, recoveryDeadline);
    } catch {
      recoveryDeferred = true;
    }
  } else {
    recoveryDeferred = true;
  }
  const tickCounts = { visited, cutoffSeconds, rotationsAttempted, rotationsMatched,
    dueLaneRotationsAttempted, dueLaneRotationsMatched,
    ...(relinkIds.size ? { relinkSelected: relinkIds.size } : {}),
    ...(relinkLane.deferred ? { relinkLaneDeferred: true } : {}) };
  console.info('[QA Resume] tick', tickCounts);
  return NextResponse.json({ success: true, scanned: jobs?.length || 0, resumed, failed, waiting,
    held, deferred, budgetExhausted, ...tickCounts,
    reopened: reopened + upstreamReopened, recoveryDeferred,
    ...(decidedSelected ? { decidedSelected } : {}), ...(decidedLane.deferred ? { decidedLaneDeferred: true } : {}) });
}
