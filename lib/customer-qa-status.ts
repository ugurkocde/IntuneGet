import { automaticRetryMessages } from './automatic-retry-messages';
import { SLOW_INSTALLER_MESSAGE } from '@/lib/qa/installer-messages';
import { knownUnavailableDisposition, unsupportedDependencyIdentifier } from '@/lib/unsupported-dependency';
import { COMPATIBILITY_BATCH_LIMIT, PACKAGE_VERSION_UNAVAILABLE_MESSAGE, packageCompatibilityKey } from '@/lib/package-eligibility';
import type { PackagingJob } from '@/lib/db/types';
import type { CustomerInstallerFindings, CustomerQaStatus, CustomerSecurityHoldSkip } from '@/types/customer-qa';
import { createServerClient, isSupabaseServerConfigured } from '@/lib/supabase';
import { findNewerPassedVersions } from '@/lib/qa/newer-passed-version';
import { classifyInstallerSecuritySummary, INSTALLER_SECURITY_REVIEW_MESSAGE, loadInstallerSecurityHolds, installerSecurityReason } from '@/lib/qa/installer-security-holds';
import { loadSecurityHoldSkipsByJobIds } from '@/lib/qa/security-hold-skip';
import { qaSourceKey, qaSourceRetryAtMany } from '@/lib/qa/source-backoff';
import type { Database } from '@/types/database';
import { describeQaGateError, QaGateNotPassedError } from '@/lib/qa/gate';
import { customerUpstreamStatus } from '@/lib/customer-upstream-status';

type Candidate = Pick<Database['public']['Tables']['qa_candidates']['Row'], 'id' | 'winget_id' | 'version' | 'architecture' | 'installer_url' | 'installer_sha256' | 'package_profile_sha256' | 'status' | 'phase' | 'next_retry_at'>;
type Result = Pick<Database['public']['Tables']['qa_package_results']['Row'], 'package_profile_sha256' | 'winget_id' | 'tested_version' | 'architecture' | 'installer_sha256' | 'virustotal_status' | 'virustotal_malicious' | 'virustotal_suspicious' | 'virustotal_total_engines' | 'virustotal_scanned_at_utc' | 'outcome'>;
type Reputation = Pick<Database['public']['Tables']['catalog_file_reputation']['Row'], 'sha256' | 'status' | 'malicious' | 'suspicious' | 'total_engines' | 'analyzed_at'>;
const unavailable: CustomerQaStatus = { category: 'unavailable', message: 'Validation status is temporarily unavailable. Next event: updated validation information.', nextEventAt: null };
const reputationUnknown: CustomerQaStatus = { category: 'reputation_unknown', message: 'Installer reputation is not yet verified. Next event: a verified security verdict.', nextEventAt: null };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const digest = /^[a-f0-9]{64}$/i;
const time = (value: string | null | undefined) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const same = (a: string | null, b: string | null) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const tupleMatches = (job: PackagingJob, row: Candidate) => same(job.winget_id, row.winget_id) && job.version === row.version && same(job.architecture, row.architecture) && same(job.installer_sha256, row.installer_sha256);
const terminalSecurityRefusal = (job: PackagingJob) => job.status === 'failed' && job.error_code === 'QA_SECURITY_FLAGGED_CURRENT_VERSION';
const flaggedStatus: CustomerQaStatus = { category: 'installer_security_hold', message: 'VirusTotal flagged this installer. Deployment is blocked.', nextEventAt: null };
const count = (value: number | null | undefined) => typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;

function installerFindings(hash: string, { heldMalicious, cached, result, recordedDetection }: {
  heldMalicious?: number;
  cached?: Reputation;
  result?: Result;
  recordedDetection?: boolean;
}): CustomerInstallerFindings | undefined {
  if (!digest.test(hash) || hash === '0'.repeat(64)) return undefined;
  const cachedScan = cached?.status === 'found' && {
    malicious: count(cached.malicious), suspicious: count(cached.suspicious),
    totalEngines: count(cached.total_engines), analyzedAt: time(cached.analyzed_at),
  };
  const qaScan = result && {
    malicious: count(result.virustotal_malicious), suspicious: count(result.virustotal_suspicious),
    totalEngines: count(result.virustotal_total_engines), analyzedAt: time(result.virustotal_scanned_at_utc),
  };
  // Keep the figures from a single scan. A hold can outlive a different scan
  // or be recorded from a workflow refusal that provides only the count.
  const scan = [cachedScan || undefined, qaScan]
    .filter(scan => scan && (
      heldMalicious === undefined ? (scan.malicious ?? 0) > 0 || (scan.suspicious ?? 0) > 0
        : scan.malicious === heldMalicious && (heldMalicious > 0 || (scan.suspicious ?? 0) > 0)
    ))
    .sort((a, b) => (b?.analyzedAt ?? '').localeCompare(a?.analyzedAt ?? ''))[0];
  const malicious = heldMalicious && heldMalicious > 0 ? heldMalicious : null;
  if (!scan && malicious === null && !recordedDetection) return undefined;
  return {
    ...(scan || { malicious, suspicious: null, totalEngines: null, analyzedAt: null }),
    reportUrl: `https://www.virustotal.com/gui/file/${hash}`,
  };
}

const retryMessages: ReadonlySet<string> = new Set(Object.values(automaticRetryMessages));
const isAutomaticRetry = (job: PackagingJob) =>
  job.infrastructure_retry_count === 1 && retryMessages.has(job.status_message ?? '');

/** Recognize a recorded gate disposition without rendering arbitrary stored text. */
function storedWaitingStatus(job: PackagingJob): CustomerQaStatus {
  if (job.status_message && isAutomaticRetry(job)) {
    return { category: 'automatic_retry', message: job.status_message, nextEventAt: time(job.qa_resume_due_at) };
  }
  if (job.status_message === SLOW_INSTALLER_MESSAGE) {
    return { category: 'source_retry', message: SLOW_INSTALLER_MESSAGE, nextEventAt: time(job.qa_resume_due_at) };
  }
  if (job.status_message === INSTALLER_SECURITY_REVIEW_MESSAGE) {
    return { ...reputationUnknown, message: INSTALLER_SECURITY_REVIEW_MESSAGE };
  }
  if (job.error_code !== null && job.error_code !== 'QA_NOT_PASSED_CURRENT_VERSION') return { ...unavailable };
  const expected = describeQaGateError(new QaGateNotPassedError({
    wingetId: job.winget_id, version: job.version, architecture: (job.architecture || 'x64').toLowerCase(),
    installerSha256: '', packageProfileSha256: '', reason: 'reputation',
  }));
  return { ...(job.status_message === expected ? reputationUnknown : unavailable) };
}

/** Display only: preserve the exact pre-candidate availability refusal. */
function storedAvailabilityStatus(job: PackagingJob): CustomerQaStatus | null {
  if (job.status !== 'qa_failed' || job.error_code !== 'QA_FAILED_EXECUTION_PROFILE' || job.qa_candidate_id !== null) return null;
  // ensureQaDemand returns this exact refusal for ARM64 before creating a candidate.
  if (job.architecture?.trim().toLowerCase() === 'arm64' && job.error_message === 'This app is not currently available for deployment.') {
    return { category: 'unavailable', reasonCode: 'ARCHITECTURE_UNAVAILABLE',
      message: 'Automated deployment is not available for this app architecture.', nextEventAt: null };
  }
  const disposition = knownUnavailableDisposition(job.error_message);
  if (!disposition || (disposition.code !== 'VERSION_UNAVAILABLE' && disposition.code !== 'PACKAGE_UNAVAILABLE')) return null;
  return { category: 'unavailable', reasonCode: disposition.code, message: disposition.message, nextEventAt: null };
}

export async function blockedPublications<T extends Pick<Candidate, 'winget_id' | 'version' | 'architecture' | 'installer_sha256'>>(
  client: ReturnType<typeof createServerClient>, candidates: T[],
) {
  const { data, error, count } = await client.from('qa_repair_requests')
    .select('winget_id,version,architecture,status,qa_candidates!inner(installer_sha256)', { count: 'exact' })
    .ilikeAnyOf('qa_candidates.installer_sha256', [...new Set(candidates.map(row => row.installer_sha256))])
    .in('version', [...new Set(candidates.map(row => row.version))])
    .order('updated_at', { ascending: false }).limit(COMPATIBILITY_BATCH_LIMIT).abortSignal(AbortSignal.timeout(3000));
  if (error || !data || count !== data.length) return [];

  // A sibling candidate can own the latest repair for the same installer.
  return candidates.filter(candidate => data.find(row => {
    const source = row.qa_candidates as unknown as { installer_sha256: string };
    return same(row.winget_id, candidate.winget_id) && row.version === candidate.version
      && same(row.architecture, candidate.architecture) && same(source?.installer_sha256, candidate.installer_sha256);
  })?.status === 'blocked');
}

// Called only with jobs already authorized by the package GET route. These
// SELECTs supply display evidence; none of their results decide a write.
async function enrichExistingCustomerQaStatus<T extends PackagingJob>(jobs: T[]): Promise<Array<T & { qa_status?: CustomerQaStatus }>> {
  jobs = jobs.map(job => {
    if (job.status === 'blocked_upstream') return { ...job, qa_status: customerUpstreamStatus(job.error_code) };
    if (job.status === 'failed' && (job.error_code === 'QA_SUPERSEDED_BY_NEWER_VERSION' || job.error_code === 'QA_RESULT_UNAVAILABLE')) {
      const superseded: CustomerQaStatus = {
        category: 'unavailable', reasonCode: job.error_code,
        message: job.error_message || job.status_message || 'Choose a newer version from the app catalog.',
        nextEventAt: null,
      };
      return { ...job, qa_status: superseded };
    }
    const availability = storedAvailabilityStatus(job);
    return availability ? { ...job, qa_status: availability } : job;
  });
  const waiting = jobs.filter(job => job.status === 'awaiting_qa');
  const flagged = jobs.filter(terminalSecurityRefusal);
  const eligibleFailed = jobs.filter(job => job.status === 'qa_failed' && job.error_code === 'QA_FAILED_EXECUTION_PROFILE'
    && [installerSecurityReason(0), installerSecurityReason(1)].includes(job.error_message || ''));
  if (!waiting.length && !eligibleFailed.length && !flagged.length) return jobs;
  const fallback = () => jobs.map(job => {
    if (terminalSecurityRefusal(job)) {
      const findings = installerFindings(job.installer_sha256?.toLowerCase() ?? '', { recordedDetection: true });
      return { ...job, qa_status: findings ? { ...flaggedStatus, installerFindings: findings } : flaggedStatus };
    }
    return job.status === 'awaiting_qa' ? { ...job, qa_status: storedWaitingStatus(job) } : job;
  });
  const ids = [...new Set([...waiting, ...eligibleFailed, ...flagged].map(job => job.qa_candidate_id).filter((id): id is string => typeof id === 'string' && uuid.test(id)))];
  const evidenceJobs = [...waiting, ...eligibleFailed, ...flagged].filter(job =>
    digest.test(job.installer_sha256 ?? '') &&
    (terminalSecurityRefusal(job) || job.qa_candidate_id === null || uuid.test(job.qa_candidate_id ?? '')));
  const hashes = [...new Set(evidenceJobs.map(job => job.installer_sha256!.toLowerCase()))];
  if (!isSupabaseServerConfigured() || (!ids.length && !hashes.length) || ids.length > 50 || hashes.length > 50) return fallback();
  try {
    const client = createServerClient();
    // Hash evidence applies even when demand never linked a QA candidate.
    // An unavailable candidate, cache, or retry lookup cannot hide a known hold.
    const [candidates, holds, reputation] = await Promise.all([
      (async () => {
        if (!ids.length) return [];
        const { data, error } = await client.from('qa_candidates')
          .select('id,winget_id,version,architecture,installer_url,installer_sha256,package_profile_sha256,status,phase,next_retry_at')
          .in('id', ids).limit(ids.length + 1);
        return error || (data?.length ?? 0) > ids.length ? null : (data ?? []);
      })().catch(() => null),
      loadInstallerSecurityHolds(client, hashes).catch(() => null),
      (async () => {
        if (!hashes.length) return [];
        const { data, error } = await client.from('catalog_file_reputation').select('sha256,status,malicious,suspicious,total_engines,analyzed_at')
          .in('sha256', hashes).limit(hashes.length + 1);
        return error || (data?.length ?? 0) > hashes.length ? null : (data ?? []);
      })().catch(() => null),
    ]);
    const rows = (candidates ?? []).filter(row => ids.includes(row.id) && digest.test(row.installer_sha256));
    const profiles = [...new Set([...rows.map(row => row.package_profile_sha256), ...evidenceJobs.map(job => job.execution_profile_sha256)]
      .filter((p): p is string => typeof p === 'string' && digest.test(p)))];
    const [retries, results] = await Promise.all([
      qaSourceRetryAtMany(client, rows.map(qaSourceKey)).catch(() => null),
      (async () => {
        if (!profiles.length) return [];
        const { data, error } = await client.from('qa_package_results')
          .select('package_profile_sha256,winget_id,tested_version,architecture,installer_sha256,virustotal_status,virustotal_malicious,virustotal_suspicious,virustotal_total_engines,virustotal_scanned_at_utc,outcome')
          .in('package_profile_sha256', profiles).limit(profiles.length + 1);
        return error || (data?.length ?? 0) > profiles.length ? null : (data ?? []);
      })().catch(() => null),
    ]);
    const resultMatches = (job: PackagingJob, result: Result, profile: string | null | undefined) =>
      same(result.package_profile_sha256, profile ?? null) && same(result.winget_id, job.winget_id)
      && result.tested_version === job.version && same(result.architecture, job.architecture)
      && same(result.installer_sha256, job.installer_sha256);
    const publicationErrors = new Map<T, Candidate>();
    const enriched = jobs.map(job => {
      const candidate = rows.find(row => row.id === job.qa_candidate_id && tupleMatches(job, row));
      const hash = evidenceJobs.includes(job) ? job.installer_sha256!.toLowerCase() : '';
      const hold = holds?.get(hash);
      const cached = reputation?.find(row => same(row.sha256, hash));
      const result = results?.find(row => resultMatches(job, row, candidate?.package_profile_sha256 ?? job.execution_profile_sha256));
      const recordedDetection = terminalSecurityRefusal(job);
      const findings = installerFindings(hash, { heldMalicious: hold?.malicious, cached, result, recordedDetection });
      const evidence = findings ? { installerFindings: findings } : {};
      if (job.status === 'qa_failed') {
        if (!eligibleFailed.some(row => row.id === job.id)) return job;
        if (!candidate || candidate.status !== 'error' || candidate.phase !== 'scanning_installer'
          || !digest.test(job.execution_profile_sha256 || '') || !digest.test(candidate.package_profile_sha256 || '')
          || !same(job.execution_profile_sha256, candidate.package_profile_sha256)) return job;
        if (!hold || !results || ![installerSecurityReason(0), installerSecurityReason(1)].includes(hold.reason)) return job;
        if (results.some(row => row.outcome === 'Failed' && resultMatches(job, row, candidate.package_profile_sha256))) return job;
        return { ...job, qa_status: { category: 'installer_security_hold' as const,
          message: 'A security check stopped this deployment before the installation test ran.', nextEventAt: null, ...evidence } };
      }
      if (recordedDetection) return { ...job, qa_status: { ...flaggedStatus, ...evidence } };
      if (job.status !== 'awaiting_qa') return job;
      let status: CustomerQaStatus;
      if (hold) status = { category: 'installer_security_hold', message: hold.reason + ' Next event: a scheduled security check.', nextEventAt: time(hold.nextCheckAt), ...evidence };
      else if (findings || ['flagged', 'suspicious'].includes(result?.virustotal_status ?? '')) {
        status = { ...flaggedStatus, message: 'Installer security review is required. Next event: updated security evidence.', ...evidence };
      } else if (job.status_message === SLOW_INSTALLER_MESSAGE) {
        status = candidate?.status === 'failed' || result?.outcome === 'Failed' ? { ...unavailable } : storedWaitingStatus(job);
      } else if ((!candidate || !holds || !reputation || !results || !retries) && !isAutomaticRetry(job)) {
        status = storedWaitingStatus(job);
      } else {
        // Keep known validation evidence ahead of a scheduled retry even if another lookup failed.
        const sourceTimes = (candidate ? [candidate.next_retry_at, retries?.get(qaSourceKey(candidate))] : []).map(time).filter((t): t is string => t !== null && Date.parse(t) > Date.now()).sort();
        if (sourceTimes.length) status = { category: 'source_retry', message: 'Installer source checks are deferred. Next event: a scheduled source check.', nextEventAt: sourceTimes.at(-1)! };
        else if (result && (!result.virustotal_status || ['not_found', 'error', 'skipped', 'unknown'].includes(result.virustotal_status))) status = { ...reputationUnknown };
        else if (candidate?.phase === 'publishing') {
          if (candidate.status === 'error') publicationErrors.set(job, candidate);
          status = { category: 'publication', message: 'Installation validation has finished. Next event: publication of the verified result.', nextEventAt: null };
        } else if (candidate && ['dispatched', 'running'].includes(candidate.status)) status = { category: 'testing', message: 'Installation validation is in progress. Next event: the completed validation result.', nextEventAt: null };
        else if (candidate?.status === 'queued') status = { category: 'queued', message: 'Waiting for installation validation. Next event: an available validation slot.', nextEventAt: null };
        else status = storedWaitingStatus(job);
      }
      return { ...job, qa_status: status };
    });
    if (!publicationErrors.size) return enriched;
    const blocked = await blockedPublications(client, [...publicationErrors.values()]).catch(() => null);
    if (!blocked?.length) return enriched;
    return enriched.map((job, index) => {
      const candidate = publicationErrors.get(jobs[index]);
      if (!candidate || !blocked.includes(candidate)) return job;
      return { ...job, qa_status: { category: 'unavailable' as const, reasonCode: 'PUBLICATION_BLOCKED' as const, nextEventAt: null,
        message: 'This version cannot be deployed automatically. Choose another version in the catalog.' } };
    });
  } catch {
    // Never fail the authorized job list or expose raw database/provider errors.
    return fallback();
  }
}

/** Current availability only: this lookup never attributes an old failure to a dependency. */
async function annotateCurrentDependency<T extends PackagingJob>(jobs: Array<T & { qa_status?: CustomerQaStatus }>) {
  const eligible = jobs.filter(job => job.status === 'qa_failed' && job.error_code === 'QA_FAILED_EXECUTION_PROFILE'
    && job.qa_candidate_id === null && job.error_message === PACKAGE_VERSION_UNAVAILABLE_MESSAGE
    && job.qa_status?.category === 'unavailable' && job.qa_status.reasonCode === 'VERSION_UNAVAILABLE'
    && job.winget_id.trim() && job.version.trim() && typeof job.architecture === 'string'
    && ['x64', 'x86', 'arm64'].includes(job.architecture.trim().toLowerCase())
    && digest.test(job.installer_sha256 ?? ''));
  if (!eligible.length || eligible.length > 50 || !isSupabaseServerConfigured()) return jobs;
  const tuple = (job: PackagingJob) => ({ wingetId: job.winget_id, version: job.version,
    architecture: job.architecture!, installerSha256: job.installer_sha256! });
  try {
    const unique = (values: string[]) => [...new Set(values)];
    const blocks = await createServerClient().from('qa_package_blocks')
      .select('winget_id,version,architecture,installer_sha256,block_code,detail')
      .in('winget_id', unique(eligible.map(job => job.winget_id.trim())))
      .in('version', unique(eligible.map(job => job.version.trim())))
      .in('architecture', unique(eligible.map(job => job.architecture!.trim().toLowerCase())) as Array<'x64' | 'x86' | 'arm64'>)
      .in('installer_sha256', unique(eligible.map(job => job.installer_sha256!.toUpperCase())))
      .limit(COMPATIBILITY_BATCH_LIMIT);
    if (blocks.error || (blocks.data?.length ?? 0) >= COMPATIBILITY_BATCH_LIMIT) return jobs;
    const byKey = new Map<string, NonNullable<typeof blocks.data>[number] | null>();
    for (const block of blocks.data ?? []) {
      const key = packageCompatibilityKey({ wingetId: block.winget_id, version: block.version,
        architecture: block.architecture, installerSha256: block.installer_sha256 });
      byKey.set(key, byKey.has(key) ? null : block);
    }
    return jobs.map(job => {
      if (!eligible.includes(job)) return job;
      const block = byKey.get(packageCompatibilityKey(tuple(job)));
      const identifier = block && unsupportedDependencyIdentifier({ code: block.block_code, detail: block.detail });
      return identifier ? { ...job, qa_status: { category: 'unavailable' as const, reasonCode: 'VERSION_UNAVAILABLE' as const,
        message: `This app version currently requires ${identifier}, which is not supported for automated deployment.`, nextEventAt: null } } : job;
    });
  } catch {
    return jobs;
  }
}

async function attachSecurityHoldSkips<T extends PackagingJob>(
  jobs: Array<T & { qa_status?: CustomerQaStatus }>
): Promise<Array<T & { qa_status?: CustomerQaStatus; security_hold_skip?: CustomerSecurityHoldSkip }>> {
  if (!jobs.length || !isSupabaseServerConfigured()) return jobs;
  const ids = jobs.map(job => job.id).filter(id => uuid.test(id));
  if (!ids.length) return jobs;
  const skips = await loadSecurityHoldSkipsByJobIds(createServerClient(), ids);
  if (!skips.size) return jobs;
  return jobs.map(job => {
    const skip = skips.get(job.id);
    return skip ? { ...job, security_hold_skip: skip } : job;
  });
}

export async function enrichCustomerQaStatus<T extends PackagingJob>(
  jobs: T[]
): Promise<Array<T & { qa_status?: CustomerQaStatus; security_hold_skip?: CustomerSecurityHoldSkip; newer_passed_version?: string }>> {
  const enriched = await attachSecurityHoldSkips(await annotateCurrentDependency(await enrichExistingCustomerQaStatus(jobs)));
  const eligible = enriched.filter(job => {
    const config = job.package_config;
    return job.status === 'qa_failed' && job.app_source !== 'store' && job.installer_type !== 'msstore'
      && !(config && typeof config === 'object' && !Array.isArray(config) && config.appSource === 'store')
      && job.qa_status?.category !== 'installer_security_hold' && job.error_code !== 'QA_SECURITY_FLAGGED_CURRENT_VERSION'
      && !classifyInstallerSecuritySummary(job.error_message) && !classifyInstallerSecuritySummary(job.status_message)
      && job.status_message !== INSTALLER_SECURITY_REVIEW_MESSAGE
      && job.winget_id && job.version && job.architecture && Number.isFinite(Date.parse(job.created_at));
  });
  if (!eligible.length || eligible.length > 50 || !isSupabaseServerConfigured()) return enriched;
  const controller = new AbortController();
  const deadline = Date.now() + 3000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const versions = await Promise.race([
      findNewerPassedVersions(createServerClient(), eligible.map(job => ({
        wingetId: job.winget_id, architecture: job.architecture!, version: job.version, jobCreatedAt: job.created_at,
      })), deadline, controller.signal),
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(undefined); }, 3000);
      }),
    ]);
    if (!versions) return enriched;
    const byJob = new Map(eligible.map((job, i) => [job, versions[i]]));
    return enriched.map(job => {
      const version = byJob.get(job);
      return version ? { ...job, newer_passed_version: version } : job;
    });
  } catch {
    return enriched;
  } finally {
    clearTimeout(timer);
  }
}
