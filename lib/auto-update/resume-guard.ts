import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database';
import { isUpdateOnlyCompanion } from './update-only-companion';
import { companionAttempts, companionInProgress, companionUploadUncertain } from './companion-retry';

type Job = Database['public']['Tables']['packaging_jobs']['Row'];
const waiting = ['awaiting_qa', 'blocked_upstream'];
const columns = 'id, winget_id, standardId:package_config->>updateOnlyCompanionOf, auto_update_policy_id, user_id, tenant_id, version, status, updated_at, completed_at, archived_at, cancelled_at, github_run_id, callback_run_id, intune_app_id, error_code, uncertain:error_details->workflow_dispatch_unconfirmed_at, companion:package_config->updateOnlyCompanion';
const uncertain = (row: Pick<Job, 'error_code'> & { uncertain?: unknown }) =>
  row.uncertain != null || row.error_code === 'WORKFLOW_DISPATCH_UNCONFIRMED' || row.error_code === 'WORKFLOW_DISPATCH_UNRECONCILED';
const linked = (row: Pick<Job, 'github_run_id' | 'callback_run_id' | 'intune_app_id'>) =>
  Boolean(row.github_run_id || row.callback_run_id || row.intune_app_id);
const active = ['queued', 'packaging', 'uploading'];
const main = (job: Job) => job.is_auto_update && job.auto_update_policy_id && !isUpdateOnlyCompanion(job.package_config);

// Legacy companions form a separate group and cannot cover an explicitly linked pair.
function standardId(job: Job) {
  const config = job.package_config;
  return config && typeof config === 'object' && 'updateOnlyCompanionOf' in config
    ? config.updateOnlyCompanionOf || null : null;
}

// A run ID proves dispatch, not whether Intune was changed. Search before
// limiting so archived jobs, manual retries and replaced policies all count.
type WorkflowScope = Pick<Job, 'user_id' | 'tenant_id' | 'winget_id'>;
async function hasMatchingUnknownResult(
  client: SupabaseClient, scope: WorkflowScope, version: string, excludeActive: boolean,
) {
  const query = client.from('packaging_jobs').select('id')
    .eq('user_id', scope.user_id).eq('tenant_id', scope.tenant_id)
    .eq('winget_id', scope.winget_id).eq('version', version)
    .eq('error_code', 'WORKFLOW_RESULT_UNKNOWN');
  const matches = excludeActive ? query.not('status', 'in', `(${active.join(',')})`) : query;
  const { data, error } = await matches.limit(1);
  if (error || !data) throw new Error('Could not verify workflow results');
  return data.length > 0;
}

export async function hasUnknownWorkflowResult(client: SupabaseClient, scope: WorkflowScope, version: string) {
  return hasMatchingUnknownResult(client, scope, version, false);
}

// Date.parse handles offsets but drops the last three digits of Postgres microseconds.
function after(end: string, start: string) {
  const micros = (value: string) => (value.match(/\.(\d+)/)?.[1] ?? '').padEnd(6, '0').slice(3, 6);
  const delta = Date.parse(end) - Date.parse(start);
  return delta > 0 || (delta === 0 && micros(end) > micros(start));
}

async function loadSiblings(client: SupabaseClient<Database>, jobs: Job[]) {
  const updates = jobs.filter(main);
  const query = () => client.from('packaging_jobs')
    .select(columns, { count: 'exact' })
    .eq('is_auto_update', true)
    .in('auto_update_policy_id', [...new Set(updates.map(job => job.auto_update_policy_id!))])
    .in('version', [...new Set(updates.map(job => job.version))])
    .in('status', [...waiting, ...active, 'completed', 'deployed', 'failed', 'qa_failed'])
    .order('created_at', { ascending: false }).order('id', { ascending: false });
  try {
    const { data, error, count } = await query();
    if (error || !data || count == null) return null;
    // Usually one read. Follow the server's row cap without deciding from a partial page.
    while (data.length < count) {
      const more = await query().range(data.length, count - 1);
      if (more.error || more.count !== count || !more.data?.length) return null;
      data.push(...more.data);
    }
    return new Set(data.map(row => row.id)).size === count ? data : null;
  } catch {
    return null;
  }
}

/** Share one ordered snapshot per page. Only invoke at a terminal decision or dispatch. */
export function automaticUpdateGuard(client: SupabaseClient<Database>, jobs: Job[]) {
  let snapshot: ReturnType<typeof loadSiblings> | undefined;
  const retired = new Set<string>();
  async function allowOutcome(job: Job) {
    if (!job.is_auto_update || !job.auto_update_policy_id) return true;
    try {
      if (await hasUnknownWorkflowResult(client, job, job.version)) {
        // Activation writes the marker before deployment. Defer while it is in flight,
        // but never let an active first match hide an older unresolved result.
        if (!await hasMatchingUnknownResult(client, job, job.version, true)) return false;
        await retire([job.id], job, 'unknown');
        return false;
      }
      if (isUpdateOnlyCompanion(job.package_config)) {
        // A previous attempt can settle after admission, while this copy waits
        // for QA. Check manual and archived attempts in the same version too.
        if (!job.tenant_id) return false;
        const attempts = await companionAttempts(client, { ...job, tenant_id: job.tenant_id }, job.version);
        if (attempts.some(companionUploadUncertain)) {
          await retire([job.id], job, 'unknown');
          return false;
        }
        // A manual retry need not have the same policy or pair ID. Let it
        // finish first, then skip the automatic copy only if it succeeded
        // during this wait. Never retire a customer's manual job here.
        const manual = attempts.filter(row => !row.is_auto_update && row.id !== job.id);
        if (companionInProgress(manual)) return false;
        if (manual.some(row => ['completed', 'deployed'].includes(row.status) &&
            (after(row.created_at, job.created_at) || (row.completed_at && after(row.completed_at, job.created_at))))) {
          await retire([job.id], job, 'covered');
          return false;
        }
        // Reuse the complete, app-scoped history, including siblings outside this QA page.
        // A deployed companion covers its pair even while policy activation is pending.
        const pair = standardId(job);
        const matches = attempts.filter(row => row.is_auto_update && row.auto_update_policy_id === job.auto_update_policy_id &&
          (row.standardId || null) === pair && (
            ['completed', 'deployed'].includes(row.status) ||
            (!row.archived_at && !row.cancelled_at && (waiting.includes(row.status) || active.includes(row.status))) ||
            (['failed', 'qa_failed'].includes(row.status) && uncertain(row) && !row.github_run_id && !row.callback_run_id)))
          .sort((a, b) => after(a.created_at, b.created_at) ? -1 : after(b.created_at, a.created_at) ? 1 : b.id.localeCompare(a.id));
        return decide(job, matches);
      }
    } catch {
      return false;
    }
    if (!main(job)) return true;
    const siblings = await (snapshot ??= loadSiblings(client, jobs));
    const matches = siblings?.filter(row => row.auto_update_policy_id === job.auto_update_policy_id &&
      row.user_id === job.user_id && row.tenant_id === job.tenant_id && row.version === job.version &&
      row.companion !== true && (!waiting.includes(row.status) || (!row.archived_at && !row.cancelled_at)) &&
      (!['failed', 'qa_failed'].includes(row.status) || (uncertain(row) && !row.github_run_id && !row.callback_run_id)));
    return decide(job, matches);
  }

  async function decide(job: Job, matches: (Pick<Job, 'id' | 'status' | 'github_run_id' | 'callback_run_id' |
    'intune_app_id' | 'error_code' | 'completed_at'> & { uncertain?: unknown })[] | undefined) {
    const index = matches?.findIndex(row => row.id === job.id && row.status === job.status) ?? -1;
    if (!matches || index < 0 || linked(matches[index])) return false;
    // A prior unresolved failure still blocks dispatch, just as it does at admission.
    // Standards require overlap. A linked companion covers the pair regardless of timing.
    const companion = isUpdateOnlyCompanion(job.package_config);
    const covered = matches.some((row, i) => active.includes(row.status) || ['failed', 'qa_failed'].includes(row.status) ||
      (waiting.includes(row.status) && linked(row)) ||
      (['completed', 'deployed'].includes(row.status) && (companion || i < index || (row.completed_at && after(row.completed_at, job.created_at)))));
    const pending = matches.filter(row => waiting.includes(row.status) && !retired.has(row.id));
    const retry = pending.find(uncertain);
    // Let only the existing bounded retry proceed. Its siblings wait for the next snapshot.
    if (retry && !covered) return retry.id === job.id;
    const winner = index === 0 && !covered;
    const targets = pending.filter(row => winner ? row.id !== job.id : row.id === job.id);

    try {
      for (let i = 0; i < targets.length; i += 40) {
        const batch = targets.slice(i, i + 40).map(row => row.id);
        if (!await retire(batch, job, covered ? 'covered' : 'superseded')) return false;
      }
      return winner;
    } catch {
      return false;
    }
  }

  async function retire(batch: string[], job: Job, reason: 'unknown' | 'covered' | 'superseded') {
    // Holds and retest links can change updated_at earlier in this same tick.
    const fresh = await client.from('packaging_jobs').select(columns).in('id', batch).eq('is_auto_update', true);
    if (fresh.error || fresh.data?.length !== batch.length) return false;
    const targets = fresh.data.filter(row => row.status !== 'duplicate_skipped');
    if (!targets.length) return true;
    if (targets.some(row => row.auto_update_policy_id !== job.auto_update_policy_id ||
      row.user_id !== job.user_id || row.tenant_id !== job.tenant_id || row.version !== job.version ||
      (row.companion === true) !== isUpdateOnlyCompanion(job.package_config) ||
      (row.companion === true && (row.winget_id !== job.winget_id || (row.standardId || null) !== standardId(job))) ||
      !waiting.includes(row.status) || row.archived_at || row.cancelled_at ||
      linked(row) || (uncertain(row) && reason === 'superseded'))) return false;

    const now = new Date().toISOString();
    // Retain dispatch evidence when another deployment already covers an uncertain copy.
    const { data, error } = await client.from('packaging_jobs').update({
      status: 'duplicate_skipped', completed_at: now, archived_at: now,
      status_message: reason === 'unknown'
        ? 'Skipped because the earlier deployment result was unknown. Check Intune before redeploying.'
        : 'Skipped because another automatic update covers this version.',
    }).or(targets.map(row => `and(id.eq.${row.id},updated_at.eq.${row.updated_at})`).join(','))
      .in('status', waiting).is('archived_at', null).is('cancelled_at', null)
      .is('github_run_id', null).is('callback_run_id', null).is('intune_app_id', null).select('id');
    if (error || !data) return false;
    const ids = data.map(row => row.id);
    for (const id of ids) retired.add(id);
    // Normal completion resets policy failures. A repeat has no policy outcome.
    if (ids.length) {
      try {
        const history = await client.from('auto_update_history').update({ status: 'cancelled', completed_at: now })
          .in('packaging_job_id', ids).in('status', ['pending', 'packaging']);
        if (history.error) throw history.error;
      } catch {
        console.error('[QA Resume] Could not close skipped automatic update history', ids);
      }
    }
    const lost = targets.filter(row => !retired.has(row.id)).map(row => row.id);
    if (!lost.length) return true;
    // A concurrent cron may already have retired these rows. Any other change needs a fresh tick.
    const check = await client.from('packaging_jobs').select('id').in('id', lost).eq('status', 'duplicate_skipped');
    return !check.error && check.data?.length === lost.length;
  }
  return { allowOutcome, retired };
}
