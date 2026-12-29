import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database as Sqlite } from 'better-sqlite3';
import { ACTIVE_DEPLOYMENT_STATUSES } from '@/lib/deployment-status-groups';
import type { Database } from '@/types/database';

type Client = SupabaseClient<Database>;
type Key = { user_id: string; tenant_id: string; winget_id: string };
type Result = { removed: boolean; updateInProgress?: boolean } |
  { code: 'CONFIGURATION_CHANGED' | 'DEPLOYMENT_ACTIVE' | 'REMOVAL_INCOMPLETE' };

export async function removalCutoff(client: Client, user: string, tenant: string, pkg: string) {
  const { data, error } = await client.from('upload_history').select('removed_at')
    .eq('user_id', user).eq('intune_tenant_id', tenant).eq('winget_id', pkg)
    .not('removed_at', 'is', null).order('removed_at', { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  return data?.removed_at;
}

export async function isRemoved(client: Client, user: string, tenant: string, app: string) {
  // Nulls first lets one active upload override any number of removed ones.
  const { data, error } = await client.from('upload_history').select('removed_at')
    .eq('user_id', user).eq('intune_tenant_id', tenant).eq('intune_app_id', app)
    .order('removed_at', { nullsFirst: true }).limit(1).maybeSingle();
  if (error) throw error;
  return !!data?.removed_at;
}

// History grows with every deployment. A server page boundary must never
// hide a removal or an active upload for the same app.
export async function historyPages<T>(load: (from: number, to: number) =>
  PromiseLike<{ data: T[] | null; error: unknown }>) {
  const rows: T[] = [];
  const size = 500;
  for (;;) {
    const { data, error } = await load(rows.length, rows.length + size - 1);
    if (error || !data) throw error ?? new Error('History unavailable');
    rows.push(...data);
    if (!data.length) return rows;
  }
}

export function removedIds(rows: { intune_app_id: string; removed_at?: string | null }[]) {
  const ids = new Set(rows.filter(row => row.removed_at).map(row => row.intune_app_id));
  for (const row of rows) if (!row.removed_at) ids.delete(row.intune_app_id);
  return ids;
}

const historyKey = (key: Key) => ({
  user_id: key.user_id, intune_tenant_id: key.tenant_id, winget_id: key.winget_id,
});

export async function trackedCount(client: Client, key: Key) {
  const rows = await historyPages((from, to) => client.from('upload_history').select('intune_app_id')
    .match(historyKey(key)).is('removed_at', null).order('id').range(from, to));
  return new Set(rows.map(row => row.intune_app_id)).size;
}

export async function trackingInfo(client: Client, key: Key) {
  const cutoff = await removalCutoff(client, key.user_id, key.tenant_id, key.winget_id);
  let jobs = client.from('packaging_jobs').select('id, completed_at, intune_app_id, version, display_name')
    .match(key).eq('status', 'deployed');
  if (cutoff) jobs = jobs.gt('completed_at', cutoff);
  const { data: job, error } = await jobs.order('completed_at', { ascending: false })
    .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  return { job, trackedAppCount: await trackedCount(client, key) };
}

async function active(client: Client, key: Key) {
  const { data, error } = await client.from('packaging_jobs').select('id').match(key)
    .in('status', ACTIVE_DEPLOYMENT_STATUSES).is('archived_at', null).is('cancelled_at', null).limit(1);
  if (error) throw error;
  return !!data.length;
}

export async function resetPolicy(client: Client, key: Key, onlyConfigured = false) {
  let query = client.from('app_update_policies').update({
    policy_type: 'notify', auto_update_scope: 'all', is_enabled: true, pinned_version: null,
    deployment_config: null, original_upload_history_id: null, last_auto_update_at: null,
    last_auto_update_version: null, consecutive_failures: 0, updated_at: new Date().toISOString(),
  }).match({ user_id: key.user_id, tenant_id: key.tenant_id, winget_id: key.winget_id });
  if (onlyConfigured) query = query.not('deployment_config', 'is', null);
  const { error } = await query;
  if (error) throw error;
}

export async function stopTracking(client: Client, key: Key, expected: string): Promise<Result> {
  const { job, trackedAppCount } = await trackingInfo(client, key);
  const removed = !!job || trackedAppCount > 0;
  if (removed && (job?.id ?? '') !== expected) return { code: 'CONFIGURATION_CHANGED' };
  if (removed && await active(client, key)) return { code: 'DEPLOYMENT_ACTIVE' };
  await resetPolicy(client, key);
  try {
    const removed_at = new Date().toISOString();
    // A previous attempt may have marked history before writing every missing marker.
    const jobs = await historyPages((from, to) => client.from('packaging_jobs')
      .select('id, completed_at, intune_app_id, version, display_name')
      .match(key).eq('status', 'deployed').order('id').range(from, to));
    const uploads = await historyPages((from, to) => client.from('upload_history')
      .select('packaging_job_id').match(historyKey(key)).order('id').range(from, to));
    const recorded = new Set(uploads.map(row => row.packaging_job_id));
    if (removed) {
      const { error } = await client.from('upload_history').update({ removed_at })
        .match(historyKey(key)).is('removed_at', null);
      if (error) throw error;
    }
    for (const deployment of jobs) {
      if (recorded.has(deployment.id)) continue;
      const { error } = await client.from('upload_history').insert({
        ...historyKey(key), id: deployment.id, packaging_job_id: deployment.id, version: deployment.version,
        display_name: deployment.display_name, intune_app_id: deployment.intune_app_id ?? '',
        deployed_at: deployment.completed_at ?? removed_at, removed_at,
      });
      if (error?.code === '23505') {
        // The callback may have won the insert after the bulk update.
        const existing = await client.from('upload_history').update({ removed_at })
          .match(historyKey(key)).eq('packaging_job_id', deployment.id).select('id');
        if (existing.error || !existing.data.length) throw existing.error ?? error;
      } else if (error) throw error;
    }
    const { error } = await client.from('update_check_results').delete().match(key);
    if (error) throw error;
    await resetPolicy(client, key, true);
    return removed && await active(client, key) ? { removed, updateInProgress: true } : { removed };
  } catch {
    console.error('Stop tracking after policy reset', 'REMOVAL_INCOMPLETE');
    return { code: 'REMOVAL_INCOMPLETE' };
  }
}

const localKey = 'user_id = @user_id AND tenant_id = @tenant_id AND winget_id = @winget_id';
const localHistory = `user_id = @user_id AND winget_id = @winget_id
  AND (intune_tenant_id = @tenant_id OR intune_tenant_id IS NULL)`;

export function localTrackingInfo(db: Sqlite, key: Key) {
  const job = db.prepare(`SELECT id FROM packaging_jobs WHERE ${localKey} AND status = 'deployed'
    AND NOT EXISTS (SELECT 1 FROM upload_history WHERE ${localHistory} AND removed_at IS NOT NULL
      AND (julianday(completed_at) IS NULL OR julianday(completed_at) <= julianday(removed_at)))
    ORDER BY completed_at DESC, created_at DESC, id DESC LIMIT 1`).get(key) as { id: string } | undefined;
  const trackedAppCount = db.prepare(`SELECT count(DISTINCT intune_app_id) FROM upload_history
    WHERE ${localHistory} AND removed_at IS NULL`).pluck().get(key) as number;
  return { job, trackedAppCount };
}

export function localRemoved(db: Sqlite, user: string, tenant: string, app: string) {
  return !!db.prepare(`SELECT 1 FROM upload_history WHERE user_id = ?
    AND (intune_tenant_id = ? OR intune_tenant_id IS NULL) AND intune_app_id = ?
    GROUP BY intune_app_id HAVING count(*) = count(removed_at)`).get(user, tenant, app);
}

export function resetLocalPolicy(db: Sqlite, key: Key) {
  db.prepare(`UPDATE app_update_policies SET policy_type = 'notify', auto_update_scope = 'all',
    is_enabled = 1, pinned_version = NULL, deployment_config = NULL, original_upload_history_id = NULL,
    last_auto_update_at = NULL, last_auto_update_version = NULL, consecutive_failures = 0,
    updated_at = CASE WHEN updated_at = @now THEN strftime('%Y-%m-%dT%H:%M:%fZ', @now, '+0.001 seconds')
      ELSE @now END WHERE ${localKey}`).run({ ...key, now: new Date().toISOString() });
}

export function stopLocalTracking(db: Sqlite, key: Key, expected: string): Result {
  return db.transaction((): Result => {
    const { job, trackedAppCount } = localTrackingInfo(db, key);
    const removed = !!job || trackedAppCount > 0;
    if (removed && (job?.id ?? '') !== expected) return { code: 'CONFIGURATION_CHANGED' };
    const activeJob = db.prepare(`SELECT 1 FROM packaging_jobs WHERE ${localKey}
      AND archived_at IS NULL AND cancelled_at IS NULL AND status IN (SELECT value FROM json_each(@statuses))`);
    if (removed && activeJob.get({ ...key, statuses: JSON.stringify(ACTIVE_DEPLOYMENT_STATUSES) })) {
      return { code: 'DEPLOYMENT_ACTIVE' };
    }
    resetLocalPolicy(db, key);
    const now = new Date().toISOString();
    db.prepare(`UPDATE upload_history SET removed_at = @now WHERE ${localHistory} AND removed_at IS NULL`)
      .run({ ...key, now });
    db.prepare(`INSERT INTO upload_history (id, packaging_job_id, user_id, intune_tenant_id,
        winget_id, version, display_name, intune_app_id, deployed_at, removed_at)
      SELECT id, id, user_id, tenant_id, winget_id, version, display_name, coalesce(intune_app_id, ''),
        coalesce(completed_at, @now), @now FROM packaging_jobs WHERE status = 'deployed' AND ${localKey}
        AND NOT EXISTS (SELECT 1 FROM upload_history WHERE packaging_job_id = packaging_jobs.id AND ${localHistory})`)
      .run({ ...key, now });
    db.prepare(`DELETE FROM update_check_results WHERE ${localKey}`).run(key);
    return { removed };
  }).immediate();
}
