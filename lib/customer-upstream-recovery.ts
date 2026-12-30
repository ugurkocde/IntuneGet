import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@/types/database';
import type { Win32CartItem } from '@/types/upload';
import { UNCONFIRMED_AT_KEY } from '@/lib/workflow-dispatch-rate-limit';
import { qaSourceKey } from '@/lib/qa/source-backoff';
import { loadInstallerSecurityHolds } from '@/lib/qa/installer-security-holds';
import { findNewerPassedVersion } from '@/lib/qa/newer-passed-version';
import { sameAppScopeChangeMessage } from '@/lib/auto-update/stored-job-workflow-inputs';
import { automaticUpdateGuard } from '@/lib/auto-update/resume-guard';
import { handleAutoUpdateJobCompletion } from '@/lib/auto-update/cleanup';
import { createInstallerHealthKey, InstallerPreflightError } from '@/lib/installer-preflight';
import { UninstallDetectionError } from '@/lib/uninstall-detection';
import { reconcileCatalogInstaller } from '@/lib/catalog-installer-reconciliation';
import { customerUpstreamStatus, isCustomerUpstreamReason, type CustomerUpstreamReason } from './customer-upstream-status';

type Job = Database['public']['Tables']['packaging_jobs']['Row'];
const sha = /^[a-f0-9]{40}$/i;
const hash = /^[a-f0-9]{64}$/i;
const minute = 60_000;
const same = (a: string | null, b: string | null) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const details = (job: Job) => job.error_details && typeof job.error_details === 'object' && !Array.isArray(job.error_details) ? job.error_details : {};
const fingerprint = (item: Win32CartItem) => createHash('sha256').update(JSON.stringify([
  item.version, item.architecture, item.installerUrl, item.installerSha256?.toUpperCase(), item.installerType,
  item.installScope, item.installCommand, item.uninstallCommand,
])).digest('hex');

function upstreamJobItem(job: Job): Win32CartItem | null {
  const config = job.package_config;
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  if (!job.is_auto_update) return config as unknown as Win32CartItem;

  // Compact automatic updates store installer details on the row. Explicit
  // config values must still reach the identity checks, even when they differ.
  return {
    wingetId: job.winget_id, version: job.version, architecture: job.architecture,
    displayName: job.display_name, publisher: job.publisher,
    installerUrl: job.installer_url, installerSha256: job.installer_sha256,
    installerType: job.installer_type, installScope: job.install_scope,
    installCommand: job.install_command, uninstallCommand: job.uninstall_command,
    detectionRules: job.detection_rules,
    ...config,
  } as unknown as Win32CartItem;
}

async function feedHead(client: SupabaseClient<Database>) {
  // QA owns and advances this cursor through winget-changes.ts. Never poll a
  // second feed or change its cursor from customer recovery.
  const result = await client.from('qa_winget_poll_state').select('head_sha')
    .eq('id', 'microsoft/winget-pkgs').maybeSingle();
  if (result.error) throw new Error('Manifest change state is unavailable');
  return result.data?.head_sha && sha.test(result.data.head_sha) ? result.data.head_sha : null;
}

/** Only writes the observed customer job. Candidate, source and security rows
 * remain read only; a read failure must keep the caller waiting. */
export async function holdCustomerUpstreamJob(client: SupabaseClient<Database>, job: Job): Promise<boolean> {
  if (job.error_code === 'WORKFLOW_DISPATCH_UNCONFIRMED' || job.error_code === 'WORKFLOW_DISPATCH_UNRECONCILED' ||
      details(job)[UNCONFIRMED_AT_KEY] != null) return false;
  const item = upstreamJobItem(job);
  if (job.status !== 'awaiting_qa' || !job.qa_candidate_id || job.github_run_id || job.intune_app_id ||
      job.cancelled_at || job.archived_at || !item || item.sourceType === 'custom' || item.sourceType === 'curated' ||
      !job.installer_sha256 || !hash.test(job.installer_sha256) || !job.installer_url) return false;
  if (item.wingetId !== job.winget_id || item.version !== job.version ||
      !same(item.architecture || 'x64', job.architecture) || item.installerUrl !== job.installer_url ||
      !same(item.installerSha256, job.installer_sha256)) return false;
  const { data: candidate, error } = await client.from('qa_candidates')
    .select('id,winget_id,version,architecture,installer_url,installer_sha256,status,phase')
    .eq('id', job.qa_candidate_id).maybeSingle();
  if (error) throw new Error('Upstream validation evidence is unavailable');
  if (!candidate || !same(candidate.winget_id, job.winget_id) || candidate.version !== job.version ||
      !same(candidate.architecture, job.architecture) || candidate.installer_url !== job.installer_url ||
      !same(candidate.installer_sha256, job.installer_sha256) || candidate.phase === 'publishing' ||
      !['queued', 'error'].includes(candidate.status)) return false;
  const [backoff, health, holds, security, lifecycle] = await Promise.all([
    client.from('qa_source_backoff').select('failure_count,next_retry_at').eq('source_key', qaSourceKey(candidate)).maybeSingle(),
    client.from('installer_health').select('status,reason_code,actual_sha256,checked_at,expires_at')
      .eq('cache_key', createInstallerHealthKey({ wingetId: job.winget_id, version: job.version,
        architecture: job.architecture || 'x64', installerUrl: job.installer_url,
        installerSha256: job.installer_sha256, installerType: item.installerType, installScope: item.installScope })).maybeSingle(),
    loadInstallerSecurityHolds(client, [job.installer_sha256]),
    client.from('qa_package_results').select('installer_sha256').eq('winget_id', candidate.winget_id)
      .eq('tested_version', job.version).eq('architecture', candidate.architecture)
      .ilike('installer_sha256', job.installer_sha256)
      .or('virustotal_malicious.gt.0,virustotal_suspicious.gt.0').limit(1),
    client.from('qa_package_blocks').select('block_code')
      .ilike('winget_id', candidate.winget_id.replace(/[\\%_]/g, '\\$&'))
      .eq('version', job.version)
      .ilike('architecture', candidate.architecture.replace(/[\\%_]/g, '\\$&'))
      .ilike('installer_sha256', job.installer_sha256)
      .eq('block_code', 'failed_managed_lifecycle').limit(1).maybeSingle(),
  ]);
  if (backoff.error || health.error || security.error || lifecycle.error) throw new Error('Upstream validation evidence is unavailable');
  // Retain awaiting_qa while a lifecycle block needs QA's diagnostic ownership
  // guards. An upstream hold must not make that tuple appear customer-free.
  if (lifecycle.data || security.data?.length) return false;
  const quarantined = health.data?.status === 'quarantined' ? health.data : null;
  if (holds.size && holds.get(job.installer_sha256.toLowerCase())?.malicious !== 0) return false;
  const now = Date.now();
  let reason: CustomerUpstreamReason | null = null;
  let retryAt = now + 24 * 60 * minute;
  if (quarantined) {
    const actual = quarantined.actual_sha256;
    if (quarantined.reason_code !== 'HASH_MISMATCH' || !actual || !hash.test(actual) || same(actual, job.installer_sha256)) return false;
    reason = 'UPSTREAM_INSTALLER_REPLACED';
  } else if (!holds.size && health.data?.status === 'error' && health.data.reason_code === 'MANIFEST_CHANGED' &&
      Date.parse(health.data.expires_at || '') > now) {
    reason = 'UPSTREAM_METADATA_MISMATCH'; retryAt = Date.parse(health.data.expires_at!);
  } else if (!holds.size && backoff.data && backoff.data.failure_count >= 7 && Date.parse(backoff.data.next_retry_at) > now) {
    // The health cache can expire before the source cooldown ends.
    reason = health.data?.status === 'error' && health.data.reason_code === 'INSTALLER_NOT_FOUND'
      ? 'UPSTREAM_VERSION_REMOVED' : 'UPSTREAM_SOURCE_BACKOFF';
    retryAt = Date.parse(backoff.data.next_retry_at);
  } else if (health.data?.status === 'healthy' && same(health.data.actual_sha256, job.installer_sha256) &&
      health.data.checked_at && Number.isFinite(Date.parse(health.data.checked_at))) {
    // Only infer replacement after this exact installer was served. Filter before
    // limiting so a later restoration wins and unusable checks cannot hide it.
    const latest = await client.from('installer_health').select('actual_sha256')
      .eq('winget_id', job.winget_id).eq('installer_url', job.installer_url)
      .gt('checked_at', health.data.checked_at)
      .or('status.eq.healthy,and(status.eq.quarantined,reason_code.eq.HASH_MISMATCH)')
      .filter('actual_sha256', 'match', '^[a-fA-F0-9]{64}$')
      .order('checked_at', { ascending: false }).limit(1).maybeSingle();
    if (latest.error) throw new Error('Upstream validation evidence is unavailable');
    if (latest.data && !same(latest.data.actual_sha256, job.installer_sha256)) reason = 'UPSTREAM_INSTALLER_REPLACED';
  }
  if (!reason) return false;
  const head = await feedHead(client);
  const result = await client.from('packaging_jobs').update({
    status: 'blocked_upstream', error_code: reason, status_message: customerUpstreamStatus(reason).message,
    error_message: null, error_stage: 'validation', error_category: 'installer',
    error_details: { upstreamManifestSha: head, upstreamFingerprint: fingerprint(item), upstreamRetryAt: new Date(retryAt).toISOString() },
    qa_resume_due_at: new Date(now + minute).toISOString(),
  }).eq('id', job.id).eq('status', 'awaiting_qa').eq('updated_at', job.updated_at)
    .eq('qa_candidate_id', job.qa_candidate_id).eq('installer_sha256', job.installer_sha256)
    .eq('installer_url', job.installer_url).eq('version', job.version)
    .is('archived_at', null).is('cancelled_at', null).is('github_run_id', null).is('intune_app_id', null)
    .select('id').maybeSingle();
  if (result.error) throw new Error('Could not preserve the upstream job block');
  // A lost CAS means a newer owner won. Do not dispatch from this stale read.
  return true;
}

/** Re-evaluate the selected version after QA's existing manifest feed moves.
 * This returns jobs to normal validation only, never directly to packaging. */
export async function reopenCustomerUpstreamJobs(client: SupabaseClient<Database>, deadline = Date.now() + 10_000): Promise<number> {
  const now = Date.now();
  const { data: jobs, error } = await client.from('packaging_jobs').select('*')
    .eq('status', 'blocked_upstream').lte('qa_resume_due_at', new Date(now).toISOString())
    .is('archived_at', null).is('cancelled_at', null).is('intune_app_id', null).is('github_run_id', null)
    .order('qa_resume_due_at', { ascending: true }).order('id', { ascending: true }).limit(10);
  if (error) throw new Error('Could not read upstream blocked jobs');
  if (!jobs?.length) return 0;
  const head = await feedHead(client);
  const repeats = automaticUpdateGuard(client, jobs);
  let reopened = 0;
  for (const job of jobs) {
    if (Date.now() >= deadline) break;
    if (repeats.retired.has(job.id)) continue;
    const write = async (patch: Database['public']['Tables']['packaging_jobs']['Update']) => {
      let query = client.from('packaging_jobs').update(patch).eq('id', job.id)
        .eq('status', 'blocked_upstream').eq('updated_at', job.updated_at).eq('version', job.version)
        .is('archived_at', null).is('cancelled_at', null).is('github_run_id', null).is('intune_app_id', null);
      query = job.error_code == null ? query.is('error_code', null) : query.eq('error_code', job.error_code);
      const result = await query.select('id').maybeSingle();
      if (result.error) throw new Error('Could not recheck the upstream job block');
      return result.data;
    };
    const fail = async (code: string, message: string, category: 'installer' | 'validation') => {
      if (!await repeats.allowOutcome(job)) return;
      const ended = await write({
        status: 'failed', status_message: message, error_message: message,
        error_code: code, error_stage: 'validation', error_category: category,
        qa_completed_at: null, completed_at: new Date().toISOString(),
      });
      if (ended) {
        try { await handleAutoUpdateJobCompletion(job.id, 'failed', message); }
        catch { console.error('[QA Resume] Could not finish auto update tracking for a failed upstream job.'); }
      }
    };
    const defer = () => write({ qa_resume_due_at: new Date(Date.now() + 15 * minute).toISOString() });
    if (!isCustomerUpstreamReason(job.error_code)) { await defer(); continue; }
    const previous = details(job);
    const item = upstreamJobItem(job);
    if (!item || item.version !== job.version || item.wingetId !== job.winget_id) { await defer(); continue; }
    const fallbackDue = Date.parse(String(previous.upstreamRetryAt || '')) <= now;
    const replaced = job.error_code === 'UPSTREAM_INSTALLER_REPLACED';
    if (replaced || job.error_code === 'UPSTREAM_VERSION_REMOVED') {
      const newer = await findNewerPassedVersion(client, job.winget_id, job.architecture || 'x64', job.version, job.created_at, deadline);
      if (Date.now() >= deadline) break;
      if (newer === undefined) { await defer(); continue; }
      if (newer) {
        const change = replaced ? 'replaced the installer' : 'removed the download';
        const message = `The publisher ${change} for this version. Version ${newer} has since passed validation. Deploy ${newer} instead.`;
        await fail('QA_SUPERSEDED_BY_NEWER_VERSION', message, 'installer');
        continue;
      }
    }
    const wakeOnTimeout = fallbackDue && !replaced;
    let refreshed: Win32CartItem | undefined;
    let wake = false;
    let retryAt = new Date(now + 5 * minute).toISOString();
    const manifestPaused = replaced && previous.upstreamManifestUnavailable === true && !fallbackDue;
    let unavailable = false;
    if (!manifestPaused && ((head && head !== previous.upstreamManifestSha) || fallbackDue)) {
      let scopeChange: string | null = null;
      try {
        const reconciled = await reconcileCatalogInstaller(item);
        // Even a malformed provider response cannot switch a customer's version.
        if (reconciled.item.version !== job.version || reconciled.item.wingetId !== job.winget_id) throw new Error('Selected version changed');
        if (replaced) {
          wake = reconciled.item.installerUrl !== item.installerUrl || !same(reconciled.item.installerSha256, item.installerSha256);
          if (wake && item.updateMode === 'sameApp') {
            scopeChange = sameAppScopeChangeMessage(item.installScope || job.install_scope, reconciled.item.installScope);
          }
          if (wake && !scopeChange) refreshed = reconciled.item;
        } else {
          wake = wakeOnTimeout || fingerprint(reconciled.item) !== previous.upstreamFingerprint;
        }
      } catch (error) {
        if (error instanceof UninstallDetectionError) {
          await fail('UNINSTALL_DETECTION_INVALID', error.message, 'validation');
          continue;
        }
        // Pause only manifest reads. Newer validated versions still get checked every five minutes.
        if (replaced && error instanceof InstallerPreflightError && !error.retryable) unavailable = true;
        else if (wakeOnTimeout) wake = true;
        else { await defer(); continue; }
      }
      if (scopeChange) {
        await fail('SAME_APP_RUN_AS_ACCOUNT_CHANGE', scopeChange, 'validation');
        continue;
      }
    }
    if (wake) retryAt = new Date(now).toISOString();
    const patch: Database['public']['Tables']['packaging_jobs']['Update'] = wake ? {
      status: 'awaiting_qa', status_message: 'Waiting for installation validation. Next event: an available validation slot.',
      // A verified skip can precede normal reconciliation. Bind the job to the
      // refreshed hash now so an old installer skip cannot apply to new bytes.
      ...(refreshed && {
        execution_profile_sha256: null, presentation_profile_sha256: null,
        ...(refreshed.psadtConfig?.uninstallRegistryDetection === true && { detection_rules: refreshed.detectionRules as unknown as Json }),
        package_config: refreshed as unknown as Json, installer_url: refreshed.installerUrl,
        installer_sha256: refreshed.installerSha256, installer_type: refreshed.installerType,
        install_command: refreshed.installCommand, uninstall_command: refreshed.uninstallCommand,
        install_scope: refreshed.installScope,
      }),
      qa_candidate_id: null, error_code: null, error_message: null, error_stage: null, error_category: null,
      error_details: null, qa_resume_due_at: retryAt,
    } : {
      error_details: {
        ...previous, upstreamManifestSha: head,
        ...(replaced && (fallbackDue || unavailable) && {
          upstreamManifestUnavailable: unavailable, upstreamRetryAt: new Date(now + 24 * 60 * minute).toISOString(),
        }),
      } as Json,
      qa_resume_due_at: retryAt,
    };
    if (await write(patch) && wake) reopened++;
  }
  return reopened;
}
