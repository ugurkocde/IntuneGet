import type { PackageAssignment } from '@/types/upload';
import { UNCONFIRMED_AT_KEY } from './workflow-dispatch-rate-limit';

export interface PairDifferences { categories: boolean; uninstall: boolean; exclusions: boolean }

export interface DeploymentPair { standard: string; companion: string }

export function hasDeploymentEditLink(wingetId: unknown, appSource: unknown, sourceType: unknown) {
  return typeof wingetId === 'string' && !!wingetId && !/^(Custom|IntuneGet\.Curated)\./i.test(wingetId) &&
    appSource !== 'store' && sourceType !== 'custom';
}

export function splitAppRole(config: unknown) {
  if (!config || typeof config !== 'object') return null;
  if ('updateOnlyCompanion' in config && config.updateOnlyCompanion === true) return 'companion';
  if ('separateUpdateOnlyApp' in config && config.separateUpdateOnlyApp === true) return 'standard';
  return null;
}

type SplitAttempt = {
  status: string;
  progress_percent?: number | null;
  intune_app_id?: string | null;
  intune_app_url?: string | null;
  upload_started_at?: string | null;
  callback_run_id?: string | null;
  error_code?: string | null;
  error_message?: string | null;
  error_details?: unknown;
  package_config?: unknown;
};

// A linked run settles dispatch, but says nothing about a partially completed
// upload. Both scheduled and manual retries need the same publication evidence.
export function splitUploadUncertain(job: SplitAttempt) {
  const details = job.error_details as Record<string, unknown> | null;
  const config = job.package_config as Record<string, unknown> | null;
  // Older hosted callbacks recorded progress without an upload timestamp.
  // Packaging stops at 50. The first upload callback reports 70 before Graph writes.
  const legacyUpload = (job.status === 'cancelled' || (job.status === 'failed' && job.callback_run_id)) &&
    (job.progress_percent ?? 0) >= 70;
  // Only an authenticated failure with an explicit outcome settles a hosted
  // upload. A generic HTTP error can follow an earlier lost create response.
  const state = details?.intuneResourceState;
  const signedFailure = job.status === 'failed' && !!job.callback_run_id;
  const confirmedNoApp = signedFailure &&
    (state === 'create_refused' || state === 'deleted_uncommitted_app' || state === 'create_not_attempted');
  // An existing app is the expected target of a content update. The retry
  // endpoint verifies that target again. Never exempt an uncertain activation.
  // Legacy committed_not_activated can follow an ambiguous PATCH and a stale
  // read. Only a confirmed refusal rules out a delayed activation.
  const unchangedTarget = signedFailure && job.error_code !== 'INTUNE_APPROVAL_REQUIRED' &&
    config?.updateMode === 'sameApp' && (state === 'retained_existing_app' || state === 'activation_refused');
  const retainedApp = typeof state === 'string' && ((state.startsWith('retained_') && !unchangedTarget) ||
    (state === 'activation_refused' && !unchangedTarget) || state === 'committed_not_activated' ||
    ['activated_new_content', 'activation_unconfirmed', 'content_commit_unconfirmed', 'reconciliation_failed'].includes(state));
  return !!(job.intune_app_id || job.intune_app_url || retainedApp ||
    ((job.upload_started_at || legacyUpload || state === 'not_applicable') && !confirmedNoApp && !unchangedTarget) ||
    ['WORKFLOW_RESULT_UNKNOWN',
      'WORKFLOW_START_UNCONFIRMED', 'WORKFLOW_INITIAL_CALLBACK_TIMEOUT', 'WORKFLOW_PACKAGING_CALLBACK_TIMEOUT',
      'WORKFLOW_UPLOAD_CALLBACK_TIMEOUT'].includes(job.error_code ?? '') ||
    details?.intuneAppId || details?.intune_app_id ||
    config?.pendingPackagerPolicy != null || config?.localConfigurationRepair === true ||
    job.error_message?.match(/^Job dismissed by user \(was (completed|deployed|duplicate_skipped)\)/));
}

// Older workers did not tag a lost create response. Scheduled standard
// jobs must respect that evidence even after archival or a policy change.
// Approval has its own tenant-wide guard which verifies removal in Graph.
// A local app ID belongs to the existing activation/recovery path.
export function unknownStandardResult(job: SplitAttempt & {
  error_category?: string | null;
  companion?: unknown;
  state?: unknown;
  updateMode?: unknown;
}) {
  if (job.error_code === 'WORKFLOW_RESULT_UNKNOWN') return true;
  if (job.status !== 'failed' && job.status !== 'cancelled') return false;
  if (job.companion === true || job.companion === 1 || splitAppRole(job.package_config) === 'companion' ||
      job.error_category === 'approval' || job.error_code === 'INTUNE_APPROVAL_REQUIRED') return false;
  // Hosted workflows must acknowledge upload before writing to Graph. Only
  // scheduled standard retries can disregard a timeout before that boundary.
  if (job.error_code === 'WORKFLOW_UPLOAD_CALLBACK_TIMEOUT') return true;
  if (job.error_code === 'WORKFLOW_START_UNCONFIRMED' ||
      job.error_code === 'WORKFLOW_INITIAL_CALLBACK_TIMEOUT' ||
      job.error_code === 'WORKFLOW_PACKAGING_CALLBACK_TIMEOUT') {
    const details = job.error_details as Record<string, unknown> | null;
    return !!job.upload_started_at || (job.progress_percent ?? 0) >= 70 ||
      job.state != null || details?.intuneResourceState != null ||
      splitResultUncertain({ ...job, error_code: null });
  }
  if (!job.callback_run_id && job.intune_app_id) return false;
  return splitUploadUncertain({
    ...job,
    error_details: job.error_details ?? { intuneResourceState: job.state },
    package_config: job.package_config ?? { updateMode: job.updateMode },
  });
}

export function splitResultUncertain(job: SplitAttempt) {
  const details = job.error_details as Record<string, unknown> | null;
  return splitUploadUncertain(job) || details?.[UNCONFIRMED_AT_KEY] != null ||
    job.error_code === 'WORKFLOW_DISPATCH_UNCONFIRMED' || job.error_code === 'WORKFLOW_DISPATCH_UNRECONCILED';
}

export function mixesUpdateOnly(assignments: PackageAssignment[]) {
  return assignments.some(a => a.type !== 'exclusionGroup' && a.intent === 'updateOnly') &&
    assignments.some(a => a.type !== 'exclusionGroup' && a.intent !== 'updateOnly');
}

// Policies store the two target lists separately. Older pairs may have
// exclusions on just one side. Preserve each app's own included targets.
export function splitAssignments(list: PackageAssignment[], savedCompanion?: PackageAssignment[]) {
  if (!savedCompanion && list.every(a => a.type === 'exclusionGroup')) {
    return { standard: list.slice(), companion: [] };
  }
  const standard = list.filter(a => a.type === 'exclusionGroup' ? !!savedCompanion : a.intent !== 'updateOnly');
  const companion = savedCompanion?.slice() ?? list.filter(a => a.type !== 'exclusionGroup' && a.intent === 'updateOnly');

  function addExclusions(target: PackageAssignment[], source: PackageAssignment[]) {
    if (!target.some(a => a.type !== 'exclusionGroup')) return;
    // Both an inclusion and an existing exclusion reserve the group on this app.
    const groups = new Set(target.map(a => a.groupId?.toLowerCase()));
    for (const assignment of source) {
      if (assignment.type !== 'exclusionGroup') continue;
      const id = assignment.groupId?.toLowerCase();
      if (!groups.has(id)) {
        groups.add(id);
        target.push(assignment);
      }
    }
  }

  addExclusions(standard, savedCompanion ?? list);
  addExclusions(companion, list);
  return { standard, companion };
}
