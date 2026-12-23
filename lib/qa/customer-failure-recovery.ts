import type { PostgrestError, SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@/types/database';
import { buildStoredJobWorkflowInputs, storedJobItem } from '@/lib/auto-update/stored-job-workflow-inputs';
import { getAppConfig } from '@/lib/config';
import { verifyTenantConsent } from '@/lib/msp/consent-verification';
import { resolveApplicationInstallScope } from '@/lib/packaging-adapters';
import { QA_DEPLOYMENT_TEST_PSADT_CONFIG } from '@/lib/qa/deployment-test-config';
import {
  buildQaPackageIdentityFromWorkflowInput, canonicalQaJson, compatiblePriorExecutionProfileReason, qaSha256,
} from '@/lib/qa/package-profile';
import { resolveWingetPackageDependencies } from '@/lib/winget-dependencies';

const RECOVERY_BATCH_SIZE = 10;
const RECOVERY_SCAN_SIZE = 100;
const CANDIDATE_SCAN_SIZE = 25;
const INITIAL_RECOVERY_COUNTS = {
  visited: 0,
  examined: 0,
  reopened: 0,
  interruptedByDeadline: false,
  reasons: {
    invalidJob: 0, candidateReadError: 0, noCandidate: 0, duplicate: 0, history: 0,
    consent: 0, profileMismatch: 0, resultReadError: 0, resultMismatch: 0,
  },
};
const RECOVERY_CURSOR_ID = 'customer-qa-failure-recovery';
const LIVE_STATUSES = new Set([
  'awaiting_qa', 'blocked_upstream', 'queued', 'packaging', 'uploading', 'completed', 'deployed',
  'awaiting_approval', 'awaiting_intune_approval',
]);
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const equalHash = (left: string | null, right: string | null) =>
  Boolean(left && right && SHA256_PATTERN.test(left) && left.toUpperCase() === right.toUpperCase());

async function rebuildJobIdentity(job: Database['public']['Tables']['packaging_jobs']['Row']) {
  const item = storedJobItem(job);
  if (!item || item.sourceType === 'curated' || item.sourceType === 'custom') return;
  const baseUrl = getAppConfig().app.url || (process.env.VERCEL_URL
    ? `https://${process.env.VERCEL_URL}`
    : 'http://localhost:3000');
  const inputs = buildStoredJobWorkflowInputs(job, item, {
    callbackUrl: `${baseUrl}/api/package/callback`, qaOverride: false, sanitizeAssignments: false,
  });
  if (inputs.architecture !== job.architecture || !equalHash(inputs.installerSha256, job.installer_sha256)) return;
  const installScope = resolveApplicationInstallScope(inputs.wingetId, inputs.installScope);
  const packageDependencies = await resolveWingetPackageDependencies({
    wingetId: inputs.wingetId, version: inputs.version, architecture: inputs.architecture,
    installerSha256: inputs.installerSha256, installScope,
  });
  return buildQaPackageIdentityFromWorkflowInput({
    ...inputs, installScope, psadtConfig: JSON.stringify(QA_DEPLOYMENT_TEST_PSADT_CONFIG), packageDependencies,
  });
}

function candidatePackagerCommit(config: Json): unknown {
  if (!config || typeof config !== 'object' || Array.isArray(config)
    || typeof config.packageProfileCanonicalJson !== 'string') return;
  try {
    return JSON.parse(config.packageProfileCanonicalJson)?.toolchain?.packagerCommit;
  } catch {
    return;
  }
}

/** Reopen only failures superseded by a later matching QA pass. The next normal
 * resume invocation applies the existing compatibility, licence and dispatch gates.
 * Candidate and result rows remain read only; dismissed jobs remain dismissed. */
export async function reopenSupersededQaFailures(
  supabase: SupabaseClient<Database>,
  deadline = Date.now() + 10_000,
): Promise<number> {
  const counts = { ...INITIAL_RECOVERY_COUNTS, reasons: { ...INITIAL_RECOVERY_COUNTS.reasons } };
  try {
    return await scanSupersededQaFailures(supabase, deadline, counts);
  } finally {
    console.info(JSON.stringify({ event: 'qa_failure_recovery', ...counts }));
  }
}

async function scanSupersededQaFailures(
  supabase: SupabaseClient<Database>,
  deadline: number,
  counts: typeof INITIAL_RECOVERY_COUNTS,
): Promise<number> {
  const { reasons } = counts;
  const deadlineReached = () => {
    if (Date.now() < deadline) return false;
    counts.interruptedByDeadline = true;
    return true;
  };
  if (deadlineReached()) return 0;
  const { data: checkpoint, error: checkpointError } = await supabase.from('qa_automation_state')
    .select('value, updated_at').eq('id', RECOVERY_CURSOR_ID).maybeSingle();
  if (checkpointError) throw checkpointError;
  if (deadlineReached()) return 0;
  const cursor = checkpoint?.value;
  const afterId = cursor && typeof cursor === 'object' && !Array.isArray(cursor)
    && typeof cursor.afterId === 'string' ? cursor.afterId : null;
  // Use the immutable job ID so scanning never changes a legacy fallback failure time.
  let scan = supabase.from('packaging_jobs')
    .select('*')
    .eq('status', 'qa_failed').eq('error_code', 'QA_FAILED_EXECUTION_PROFILE')
    .eq('is_auto_update', false).is('archived_at', null).is('cancelled_at', null)
    .is('intune_app_id', null);
  if (afterId) scan = scan.gt('id', afterId);
  const { data, error } = await scan.order('id', { ascending: true }).limit(RECOVERY_SCAN_SIZE);
  if (error) throw error;
  const jobs = data ?? [];
  let resultReadError: PostgrestError | undefined;
  const seen = new Set<string>();
  // Exiting on a deadline bypasses the increment and keeps the job eligible for the next scan.
  scanJobs: for (; counts.visited < jobs.length; counts.visited++) {
    if (counts.examined >= RECOVERY_BATCH_SIZE || deadlineReached()) break;
    const job = jobs[counts.visited];
    if (job.status !== 'qa_failed' || job.error_code !== 'QA_FAILED_EXECUTION_PROFILE'
      || job.archived_at || job.cancelled_at || job.intune_app_id || job.is_auto_update
      || !job.tenant_id || !job.execution_profile_sha256 || !SHA256_PATTERN.test(job.execution_profile_sha256)
      || !job.installer_sha256 || !SHA256_PATTERN.test(job.installer_sha256)
      || !job.architecture || !job.updated_at) {
      reasons.invalidJob++;
      continue;
    }
    const key = JSON.stringify([job.tenant_id, job.winget_id, job.version]);
    if (seen.has(key)) {
      reasons.duplicate++;
      continue;
    }
    const failureTimes = [job.qa_completed_at, job.completed_at].filter(Boolean).map(value => Date.parse(value!));
    // Legacy failure rows lack completion times. Their server maintained update
    // time still proves that the observed failure preceded the later pass.
    if (!failureTimes.length) failureTimes.push(Date.parse(job.updated_at));
    if (failureTimes.some(value => !Number.isFinite(value))) {
      reasons.invalidJob++;
      continue;
    }
    const failureTime = Math.max(...failureTimes);

    const { data: candidates, error: candidateError } = await supabase.from('qa_candidates')
      .select('id, status, winget_id, version, architecture, installer_sha256, package_profile_sha256, finished_at, test_config')
      .eq('status', 'passed').eq('winget_id', job.winget_id).eq('version', job.version)
      .eq('architecture', job.architecture).ilike('installer_sha256', job.installer_sha256)
      .gt('finished_at', new Date(failureTime).toISOString())
      .order('finished_at', { ascending: false }).limit(CANDIDATE_SCAN_SIZE);
    if (candidateError) {
      reasons.candidateReadError++;
      continue;
    }
    if (!candidates?.length) {
      reasons.noCandidate++;
      continue;
    }
    if (deadlineReached()) break;
    // Failures without a later pass spend scan capacity only.
    counts.examined++;

    const { data: otherJobs, error: duplicateError } = await supabase.from('packaging_jobs')
      .select('id, status, intune_app_id, created_at, archived_at, cancelled_at')
      .eq('tenant_id', job.tenant_id).eq('winget_id', job.winget_id).eq('version', job.version)
      .neq('id', job.id).limit(51);
    if (duplicateError || !otherJobs || otherJobs.length >= 51 || otherJobs.some(other =>
      other.intune_app_id || LIVE_STATUSES.has(other.status)
      || (!other.archived_at && !other.cancelled_at && other.status === 'qa_failed'
        && Date.parse(other.created_at) >= Date.parse(job.created_at)))) {
      reasons.duplicate++;
      continue;
    }
    // ID order can visit an older sibling before the latest request for this tuple.
    seen.add(key);
    if (deadlineReached()) break;
    const { data: history, error: historyError } = await supabase.from('upload_history')
      .select('id').eq('intune_tenant_id', job.tenant_id)
      .eq('winget_id', job.winget_id).eq('version', job.version).limit(1);
    if (historyError || !history || history.length) {
      reasons.history++;
      continue;
    }
    if (deadlineReached()) break;

    const consent = await verifyTenantConsent(job.tenant_id);
    if (!consent.verified) {
      reasons.consent++;
      continue;
    }
    if (deadlineReached()) break;

    // A rebuild failure still allows the job's original exact profile.
    const identity = candidates.some(candidate =>
      candidate.package_profile_sha256 && SHA256_PATTERN.test(candidate.package_profile_sha256)
      && !equalHash(candidate.package_profile_sha256, job.execution_profile_sha256))
      ? await rebuildJobIdentity(job).catch(() => undefined)
      : undefined;
    if (deadlineReached()) break;
    const storedProfile = job.execution_profile_sha256.toUpperCase();
    const acceptedProfiles = new Set([storedProfile]);
    if (identity && SHA256_PATTERN.test(identity.executionProfileSha256)) {
      acceptedProfiles.add(identity.executionProfileSha256.toUpperCase());
      // Catalog coverage requires the profile kind to be the only difference
      // between the stored deployment profile and the catalog variant.
      if (equalHash(identity.executionProfileSha256, storedProfile)) {
        acceptedProfiles.add(qaSha256(canonicalQaJson({ ...identity.profile, profileKind: 'catalog-default' })).toUpperCase());
      }
    }

    // Keep an eligible linked pass first. Other passes are tried newest first.
    const linkedPass = candidates.find(candidate => candidate.id === job.qa_candidate_id);
    const orderedCandidates = linkedPass
      ? [linkedPass, ...candidates.filter(candidate => candidate !== linkedPass)]
      : candidates;
    for (const candidate of orderedCandidates) {
      if (deadlineReached()) break scanJobs;
      // Recheck the candidate tuple and finish time for defense in depth.
      if (candidate.status !== 'passed'
        || candidate.winget_id !== job.winget_id || candidate.version !== job.version
        || candidate.architecture !== job.architecture
        || !equalHash(candidate.installer_sha256, job.installer_sha256)
        || !candidate.finished_at || !(Date.parse(candidate.finished_at) > failureTime)) continue;
      const candidateProfile = candidate.package_profile_sha256;
      if (!candidateProfile || !SHA256_PATTERN.test(candidateProfile)) {
        reasons.profileMismatch++;
        continue;
      }
      const exactProfile = acceptedProfiles.has(candidateProfile.toUpperCase());
      const priorCommit = !exactProfile && identity ? candidatePackagerCommit(candidate.test_config) : undefined;
      const compatiblePrior = identity && typeof priorCommit === 'string' && priorCommit.length > 0
        && compatiblePriorExecutionProfileReason(identity.canonicalJson, priorCommit, candidateProfile) === null;
      if (!exactProfile && !compatiblePrior) {
        reasons.profileMismatch++;
        continue;
      }

      const { data: result, error: resultError } = await supabase.from('qa_package_results')
        .select('outcome, winget_id, tested_version, architecture, installer_sha256')
        .eq('package_profile_sha256', candidateProfile).maybeSingle();
      if (resultError) {
        resultReadError ??= resultError;
        reasons.resultReadError++;
        break;
      }
      if (!result || result.outcome !== 'Passed'
        || result.winget_id !== job.winget_id || result.tested_version !== job.version
        || result.architecture !== job.architecture
        || !equalHash(result.installer_sha256, job.installer_sha256)) {
        reasons.resultMismatch++;
        continue;
      }
      if (deadlineReached()) break scanJobs;

      const repairedIdentity = !equalHash(candidateProfile, storedProfile)
        && identity && (compatiblePrior || equalHash(identity.executionProfileSha256, candidateProfile))
        ? identity : undefined;

      // Bind the write to the full observed execution identity and the dismissal
      // state. A concurrent edit, dismissal, cancellation or another invocation wins.
      let update = supabase.from('packaging_jobs').update({
        status: 'awaiting_qa', status_message: 'Installation test passed; deployment eligibility will be checked again',
        error_code: null, error_stage: null, error_category: null, error_message: null,
        completed_at: null, qa_completed_at: null, qa_candidate_id: candidate.id,
        ...(repairedIdentity && {
          execution_profile_sha256: repairedIdentity.executionProfileSha256,
          presentation_profile_sha256: repairedIdentity.presentationProfileSha256,
        }),
      }).eq('id', job.id).eq('tenant_id', job.tenant_id).eq('winget_id', job.winget_id)
        .eq('version', job.version).eq('status', 'qa_failed').eq('error_code', 'QA_FAILED_EXECUTION_PROFILE')
        .eq('is_auto_update', false).is('archived_at', null).is('cancelled_at', null).is('intune_app_id', null)
        .eq('execution_profile_sha256', job.execution_profile_sha256)
        .eq('installer_sha256', job.installer_sha256).eq('architecture', job.architecture);
      update = job.qa_candidate_id == null ? update.is('qa_candidate_id', null) : update.eq('qa_candidate_id', job.qa_candidate_id);
      update = job.qa_completed_at == null ? update.is('qa_completed_at', null) : update.eq('qa_completed_at', job.qa_completed_at);
      update = job.completed_at == null ? update.is('completed_at', null) : update.eq('completed_at', job.completed_at);
      // The database update trigger advances this value for configuration and
      // presentation edits too. JSON objects are not scalar PostgREST eq values.
      update = update.eq('updated_at', job.updated_at);
      const { data: changed, error: updateError } = await update.select('id').maybeSingle();
      if (updateError) throw updateError;
      if (changed) counts.reopened++;
      break;
    }
  }
  // A short, fully visited page reaches the end and lets the next scan start over.
  const nextAfterId = counts.visited === jobs.length && jobs.length < RECOVERY_SCAN_SIZE
    ? null
    : jobs[counts.visited - 1]?.id ?? afterId;
  if (nextAfterId !== afterId) {
    const state = { value: { afterId: nextAfterId }, updated_at: new Date().toISOString() };
    const { error: saveError } = await (checkpoint
      ? supabase.from('qa_automation_state').update(state)
        .eq('id', RECOVERY_CURSOR_ID).eq('updated_at', checkpoint.updated_at)
      : supabase.from('qa_automation_state').upsert({ id: RECOVERY_CURSOR_ID, ...state }, { ignoreDuplicates: true }));
    if (saveError) throw saveError;
  }
  if (resultReadError) throw resultReadError;
  return counts.reopened;
}
