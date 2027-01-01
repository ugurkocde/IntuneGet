import type Database from 'better-sqlite3';
import { DEFAULT_SAFETY_CONFIG } from '@/types/update-policies';

/** Run inside the job write transaction so history and policy cannot lag behind it. */
export function syncSqliteAutoUpdate(database: Database.Database, jobId: string, failedAt?: string): void {
  const row = database.prepare(`
    SELECT h.id, h.policy_id, h.status AS history_status, h.to_version, p.updated_at AS policy_revision,
      p.is_enabled, j.status, j.packager_id, j.error_code, j.error_message, j.completed_at, j.updated_at
    FROM packaging_jobs j
    JOIN app_update_policies p ON p.id = j.auto_update_policy_id AND p.user_id = j.user_id AND p.tenant_id = j.tenant_id AND p.winget_id = j.winget_id
    JOIN auto_update_history h ON h.policy_id = p.id AND h.packaging_job_id = j.id
    WHERE j.id = ? AND j.is_auto_update = 1
      AND j.status IN ('deployed', 'duplicate_skipped', 'failed', 'cancelled')
      AND (h.status IN ('pending', 'packaging', 'deploying') OR
        (h.status = 'failed' AND j.status = 'deployed' AND h.completed_at = ?
          AND j.packager_id IS NOT NULL AND j.intune_app_id IS NOT NULL AND j.version = h.to_version
          AND json_extract(j.package_config, '$.localConfigurationRepair') IS NOT 1))
  `).get(jobId, failedAt ?? null) as {
    id: string; policy_id: string; history_status: string; to_version: string; policy_revision: string;
    is_enabled: number; status: string; packager_id: string | null; error_message: string | null;
    error_code: string | null; completed_at: string | null; updated_at: string;
  } | undefined;
  if (!row) return;
  // An older completion must not clear the version or reset failure tracking
  // belonging to a newer attempt, whether that attempt is still running or done.
  const latest = database.prepare(`SELECT id FROM auto_update_history WHERE policy_id = ?
    ORDER BY triggered_at DESC, rowid DESC LIMIT 1`).get(row.policy_id) as { id: string };
  const success = row.status === 'deployed' || row.status === 'duplicate_skipped';
  const now = row.completed_at || row.updated_at;
  const changed = database.prepare(`UPDATE auto_update_history SET status = ?, completed_at = ?, error_message = ?
    WHERE id = ? AND packaging_job_id = ? AND status = ?`)
    .run(success ? 'completed' : row.status, now, success ? null : row.error_message || `Job ${row.status}`, row.id, jobId, row.history_status);
  if (!changed.changes || latest.id !== row.id) return;
  const previous = row.policy_revision;
  if (row.history_status === 'failed') {
    // History can be corrected after a settings save, but only the original
    // timeout can undo a pause. The policy write consumes the checkpoint.
    const owner = database.prepare(`SELECT paused_by_timeout FROM auto_update_timeout_owners
      WHERE policy_id = ? AND history_id = ? AND packager_id = ?`)
      .get(row.policy_id, row.id, row.packager_id) as { paused_by_timeout: number } | undefined;
    if (!owner) return;
    database.prepare(`UPDATE app_update_policies SET consecutive_failures = 0, last_auto_update_version = ?,
      is_enabled = CASE WHEN ? THEN 1 ELSE is_enabled END, updated_at = ? WHERE id = ?`)
      .run(row.to_version, owner.paused_by_timeout, now, row.policy_id);
  } else if (success) {
    database.prepare('UPDATE app_update_policies SET consecutive_failures = 0, updated_at = ? WHERE id = ?').run(now, row.policy_id);
  } else {
    database.prepare(`UPDATE app_update_policies SET last_auto_update_version = ?,
      consecutive_failures = consecutive_failures + 1,
      is_enabled = CASE WHEN policy_type = 'auto_update' AND consecutive_failures + 1 >= ? THEN 0 ELSE is_enabled END,
      updated_at = ? WHERE id = ?`).run(row.error_code === 'WORKFLOW_RESULT_UNKNOWN' ? row.to_version : null,
        DEFAULT_SAFETY_CONFIG.maxConsecutiveFailures, now, row.policy_id);
    if (row.status === 'failed' && row.packager_id) {
      database.prepare(`INSERT INTO auto_update_timeout_owners(policy_id, history_id, packager_id, paused_by_timeout)
        SELECT id, ?, ?, (? = 1 AND is_enabled = 0) FROM app_update_policies WHERE id = ?`)
        .run(row.id, row.packager_id, row.is_enabled, row.policy_id);
    }
  }
  // Tracking is not a settings save. Advance outstanding manual work and
  // this attempt's own checkpoints, but never across a later user edit.
  if (typeof previous === 'string') {
    const revision = row.policy_id + ':' + previous;
    database.prepare(`UPDATE packaging_jobs SET package_config = json_set(package_config, '$.pendingPackagerPolicy',
      substr(json_extract(package_config, '$.pendingPackagerPolicy'), 1,
        length(json_extract(package_config, '$.pendingPackagerPolicy')) - length(@revision))
        || @policy || ':' || @now)
      WHERE status = 'deployed'
        AND (user_id, tenant_id, winget_id) IN (SELECT user_id, tenant_id, winget_id FROM app_update_policies
          WHERE id = @policy AND updated_at = @now)
        AND (is_auto_update IS NOT 1 OR (auto_update_policy_id = @policy
          AND (id = @jobId OR (json_extract(package_config, '$.updateOnlyCompanion') = 1
            AND (json_extract(package_config, '$.updateOnlyCompanionOf') = @jobId
              OR (json_extract(package_config, '$.updateOnlyCompanionOf') IS NULL AND version = @version))))))
        AND (json_extract(package_config, '$.pendingPackagerPolicy') = @revision
          OR json_extract(package_config, '$.pendingPackagerPolicy') GLOB ('saving:[0-9]*:' || @revision))`)
      .run({ revision, policy: row.policy_id, now, jobId, version: row.to_version });
  }
}
