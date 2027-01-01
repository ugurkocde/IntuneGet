import { unknownStandardResult } from '@/lib/split-app';
import { STALE_JOB_BATCH_SIZE } from './recover-stale-jobs';
import { claimJob, localUpload, ordinaryQueue, recoveryOwner, waitingForRecovery } from '@/packager/src/job-claim';
import { SOURCE_CHECK_CANCELLED } from '@/lib/auto-update/source-check';
import { compareVersions } from '@/lib/version-compare';
import { saveAssignmentList } from '@/lib/intune/assignment-settings';
import { localRemoved } from './stop-tracking';
import type { AppRelationship } from '@/types/intune';
/**
 * SQLite Database Implementation for Self-Hosted Mode
 * Provides a simple, zero-dependency database for true self-hosting
 */

import Database from 'better-sqlite3';
import { syncSqliteAutoUpdate } from './sqlite-auto-update';
import type { PackageAssignment, IntuneAppCategorySelection } from '@/types/upload';
import type { Json } from '@/types/database';
import type { SavedCustomAppDefinition } from '@/lib/custom-app-definitions';
import type { Database as HostedSchema } from '@/types/database';
import { isCuratedPackageId } from '@/lib/curated-catalog/core.mjs';
import path from 'path';
import fs from 'fs';
import type {
  DatabaseAdapter,
  AppDependencyRewire,
  AnalyticsJob,
  AnalyticsJobScope,
  PackagingJob,
  UploadHistoryRecord,
  AutoUpdateHistoryQuery,
  UpdateCheckResult,
  UpdateCheckQuery,
  CuratedLicenceAttestationRecord,
  CuratedLicenceAttestationInput,
  ClaimedAppInput,
  ClaimedAppRecord,
} from './types';
import type {
  AppUpdatePolicy,
  AutoUpdateHistory,
  AutoUpdateHistoryWithPolicy,
  AutoUpdateStatus,
} from '@/types/update-policies';
import { runSqliteMigrations } from './sqlite-migrations';
import { INTUNE_APPROVAL_CHECKPOINT_STATUSES } from '@/lib/intune-approval';
import { STORE_JOB_IN_PROGRESS_STATUS, STORE_POST_CREATE_FAILURE_CODES, storeRepeatBlockCutoff } from '@/lib/store-deploy-recovery';

// Singleton database instance
let db: Database.Database | null = null;

/**
 * Get or create the SQLite database instance
 */
export function getDb(): Database.Database {
  if (db) return db;

  const dbPath = process.env.DATABASE_PATH || './data/intuneget.db';
  const dbDir = path.dirname(dbPath);

  // Ensure the data directory exists
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  db = new Database(dbPath);

  // Enable WAL mode for better concurrent access
  db.pragma('journal_mode = WAL');

  // Required for the ON DELETE CASCADE / SET NULL rules in migration 2.
  db.pragma('foreign_keys = ON');

  // Apply versioned migrations (baseline, then additive changes)
  try {
    runSqliteMigrations(db);

    // Repair history left pending by older local packagers, once per connection.
    const database = db;
    database.transaction(() => {
      const jobs = database.prepare(`SELECT DISTINCT j.id FROM packaging_jobs j
        JOIN auto_update_history h ON h.packaging_job_id = j.id
        WHERE j.status IN ('deployed', 'duplicate_skipped', 'failed', 'cancelled')
        AND h.status IN ('pending', 'packaging', 'deploying') ORDER BY j.updated_at, j.id`).all() as { id: string }[];
      for (const job of jobs) syncSqliteAutoUpdate(database, job.id);
    })();

  } catch (error) {
    db.close();
    db = null;
    throw error;
  }

  return db;
}

/**
 * Parse JSON fields from database row
 */
function parseJobRow(row: Record<string, unknown>): PackagingJob {
  return {
    ...row,
    detection_rules: row.detection_rules ? JSON.parse(row.detection_rules as string) : null,
    package_config: row.package_config ? JSON.parse(row.package_config as string) : null,
    encryption_info: row.encryption_info ? JSON.parse(row.encryption_info as string) : null,
    error_details: row.error_details ? JSON.parse(row.error_details as string) : null,
    warnings: row.warnings ? JSON.parse(row.warnings as string) : null,
  } as PackagingJob;
}

function parsePolicyRow(row: Record<string, unknown>): AppUpdatePolicy {
  return {
    ...row,
    is_enabled: Boolean(row.is_enabled),
    deployment_config: row.deployment_config ? JSON.parse(row.deployment_config as string) : null,
  } as unknown as AppUpdatePolicy;
}

function parseHistoryRow(row: Record<string, unknown>): AutoUpdateHistory {
  return row as unknown as AutoUpdateHistory;
}

function parseCheckResultRow(row: Record<string, unknown>): UpdateCheckResult {
  return {
    ...row,
    is_critical: Boolean(row.is_critical),
    is_managed: row.is_managed === undefined ? true : Boolean(row.is_managed),
  } as unknown as UpdateCheckResult;
}

/**
 * Build the SET clause shared by the dynamic update methods.
 */
function buildSetClause(
  data: Record<string, unknown>,
  options: { json?: Set<string>; boolean?: Set<string> } = {}
): { clause: string; values: unknown[] } {
  const assignments: string[] = [];
  const values: unknown[] = [];
  for (const [key, value] of Object.entries(data)) {
    assignments.push(`${key} = ?`);
    if (options.json?.has(key)) {
      values.push(value != null ? JSON.stringify(value) : null);
    } else if (options.boolean?.has(key)) {
      values.push(value ? 1 : 0);
    } else {
      values.push(value);
    }
  }
  return { clause: assignments.join(', '), values };
}

const afterRemoval = `NOT EXISTS (
  SELECT 1 FROM upload_history h WHERE h.user_id = packaging_jobs.user_id
    AND (h.intune_tenant_id = packaging_jobs.tenant_id OR h.intune_tenant_id IS NULL)
    AND h.winget_id = packaging_jobs.winget_id AND h.removed_at IS NOT NULL
    AND (julianday(packaging_jobs.completed_at) IS NULL OR julianday(packaging_jobs.completed_at) <= julianday(h.removed_at))
)`;

// Synchronous inserts can also participate in a single better-sqlite3 transaction.
export function insertSqliteJob(job: Partial<PackagingJob>): string {
  const database = getDb();
  const id = job.id || crypto.randomUUID();
  const now = new Date().toISOString();

  const stmt = database.prepare(`
    INSERT INTO packaging_jobs (
      id, user_id, user_email, tenant_id, winget_id, version, display_name,
      publisher, architecture, installer_type, installer_url, installer_sha256,
      install_command, uninstall_command, install_scope, detection_rules,
      package_config, app_source, status, status_message, error_message, progress_percent,
      error_stage, error_category, error_code, execution_profile_sha256,
      presentation_profile_sha256, qa_candidate_id, qa_requested_at,
      qa_completed_at, is_auto_update, auto_update_policy_id, created_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    )
  `);

  stmt.run(
    id,
    job.user_id,
    job.user_email || null,
    job.tenant_id || null,
    job.winget_id,
    job.version,
    job.display_name,
    job.publisher || null,
    job.architecture || null,
    job.installer_type,
    job.installer_url,
    job.installer_sha256 || null,
    job.install_command || null,
    job.uninstall_command || null,
    job.install_scope || null,
    job.detection_rules ? JSON.stringify(job.detection_rules) : null,
    job.package_config ? JSON.stringify(job.package_config) : null,
    job.app_source || 'win32',
    job.status || 'queued',
    job.status_message || null,
    job.error_message ?? null,
    job.progress_percent || 0,
    job.error_stage || null,
    job.error_category || null,
    job.error_code || null,
    job.execution_profile_sha256 || null,
    job.presentation_profile_sha256 || null,
    job.qa_candidate_id || null,
    job.qa_requested_at || null,
    job.qa_completed_at || null,
    (job as Record<string, unknown>).is_auto_update ? 1 : 0,
    (job as Record<string, unknown>).auto_update_policy_id || null,
    now,
    now
  );

  return id;
}

export function insertSqliteHistory(
  record: Partial<AutoUpdateHistory> & Pick<AutoUpdateHistory, 'policy_id' | 'from_version' | 'to_version' | 'update_type'>
): string {
  const database = getDb();
  const id = record.id || crypto.randomUUID();
  const now = new Date().toISOString();

  database
    .prepare(
      `INSERT INTO auto_update_history (
         id, policy_id, packaging_job_id, from_version, to_version,
         update_type, status, error_message, triggered_at, completed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      record.policy_id,
      record.packaging_job_id ?? null,
      record.from_version,
      record.to_version,
      record.update_type,
      record.status ?? 'pending',
      record.error_message ?? null,
      record.triggered_at || now,
      record.completed_at ?? null
    );

  return id;
}

export const sqliteDeployedConfig = {
  hasUnknownResult(policy: Pick<AppUpdatePolicy, 'user_id' | 'tenant_id' | 'winget_id'>, version: string) {
    // Include archived attempts and jobs belonging to an older policy.
    const rows = getDb().prepare(`SELECT status, error_code, error_category, intune_app_id, intune_app_url,
        callback_run_id, upload_started_at, progress_percent,
        json_extract(error_details, '$.intuneResourceState') AS state,
        json_extract(package_config, '$.updateOnlyCompanion') AS companion,
        json_extract(package_config, '$.updateMode') AS updateMode
      FROM packaging_jobs WHERE user_id = ? AND tenant_id = ? AND winget_id = ? AND version = ?
        AND (error_code = 'WORKFLOW_RESULT_UNKNOWN' OR status IN ('failed','cancelled'))`)
      .all(policy.user_id, policy.tenant_id, policy.winget_id, version) as Parameters<typeof unknownStandardResult>[0][];
    return rows.some(unknownStandardResult);
  },

  deployedWingetIds(userId: string, tenantId: string) {
    const rows = getDb().prepare(`SELECT DISTINCT winget_id FROM upload_history
      WHERE removed_at IS NULL AND user_id = ? AND (intune_tenant_id = ? OR intune_tenant_id IS NULL)`)
      .all(userId, tenantId) as { winget_id: string }[];
    return rows.map(row => row.winget_id).filter(Boolean);
  },

  companionAttempts(policy: Pick<AppUpdatePolicy, 'user_id' | 'tenant_id' | 'winget_id'>, version: string) {
    const rows = getDb().prepare(`SELECT *, json_extract(package_config, '$.pendingPackagerPolicy') AS pendingPackagerPolicy
      FROM packaging_jobs
      WHERE winget_id = ? AND user_id = ? AND tenant_id = ? AND version = ?
        AND json_extract(package_config, '$.updateOnlyCompanion') = 1`)
      .all(policy.winget_id, policy.user_id, policy.tenant_id, version) as Record<string, unknown>[];
    return rows.map(row => ({ ...parseJobRow(row), pendingPackagerPolicy: row.pendingPackagerPolicy as string | null }));
  },

  refreshCompanion(policy: AppUpdatePolicy): boolean {
    const config = policy.deployment_config;
    const child = config?.updateOnlyCompanion;
    if (!config || !child || config.pendingStandard) return true;
    const database = getDb();
    const scope = [policy.user_id, policy.tenant_id, policy.winget_id];
    return database.transaction(() => {
      // Order jobs before checking history. An interrupted or removed latest
      // deployment must never expose an earlier app as the current one.
      const job = database.prepare(`
        SELECT id, version, intune_app_id, coalesce(packager_id, callback_run_id) AS owner, auto_update_policy_id, ${afterRemoval} AS active,
          json_extract(package_config, '$.sourceIntuneAppId') AS source,
          json_extract(package_config, '$.pendingPackagerPolicy') AS pending
        FROM packaging_jobs WHERE user_id = ? AND tenant_id = ? AND winget_id = ?
          AND status = 'deployed' AND json_type(package_config, '$.updateOnlyCompanion') = 'true'
          AND (auto_update_policy_id = ? OR auto_update_policy_id IS NULL)
        ORDER BY julianday(completed_at) DESC, created_at DESC, id DESC LIMIT 1
      `).get(...scope, policy.id) as {
        id: string; version: string; intune_app_id: string | null; owner: string | null;
        auto_update_policy_id: string | null; source: string | null; pending: string | null; active: number;
      } | undefined;
      if (!job?.owner || compareVersions(job.version, child.deployedVersion || '0') <= 0) return true;
      // A manual retry has no policy ID. Require its source to identify this app.
      if (!job.active || job.pending || !job.intune_app_id || (!job.auto_update_policy_id && !job.source) ||
          (job.source && job.source !== child.currentIntuneAppId)) return false;
      const upload = database.prepare(`SELECT id FROM upload_history
        WHERE user_id = ? AND intune_tenant_id = ? AND winget_id = ? AND packaging_job_id = ?
          AND intune_app_id = ? AND version = ? AND removed_at IS NULL
        ORDER BY deployed_at DESC, id DESC LIMIT 1`)
        .get(...scope, job.id, job.intune_app_id, job.version) as { id: string } | undefined;
      if (!upload) return false;
      const current = database.prepare(`SELECT * FROM app_update_policies
        WHERE user_id = ? AND tenant_id = ? AND winget_id = ? AND id = ? AND updated_at = ?
          AND policy_type = 'auto_update' AND is_enabled = 1`)
        .get(...scope, policy.id, policy.updated_at) as Record<string, unknown> | undefined;
      if (!current || current.deployment_config !== JSON.stringify(config)) return false;
      const next = { ...config, updateOnlyCompanion: { ...child,
        currentIntuneAppId: job.intune_app_id, deployedVersion: job.version, uploadHistoryId: upload.id,
      } };
      const updatedAt = new Date(Math.max(Date.now(), Date.parse(policy.updated_at) + 1)).toISOString();
      if (!sqliteDeployedConfig.savePolicySettings(policy, next, updatedAt)) return false;
      policy.deployment_config = next;
      policy.updated_at = updatedAt;
      return true;
    }).immediate();
  },

  uploadJob(policy: AppUpdatePolicy, uploadId: string, appId: string) {
    const row = getDb().prepare(`SELECT packaging_job_id FROM upload_history
      WHERE removed_at IS NULL AND id = ? AND user_id = ? AND intune_tenant_id = ? AND winget_id = ? AND intune_app_id = ?`)
      .get(uploadId, policy.user_id, policy.tenant_id, policy.winget_id, appId) as { packaging_job_id: string | null } | undefined;
    return row?.packaging_job_id;
  },

  savePolicySettings(policy: AppUpdatePolicy, config: AppUpdatePolicy['deployment_config'], updatedAt: string) {
    // A settings backfill must not supersede a manual choice awaiting recovery.
    return getDb().prepare(`UPDATE app_update_policies SET deployment_config = ?, updated_at = ?
      WHERE id = ? AND user_id = ? AND tenant_id = ? AND winget_id = ? AND updated_at = ?
        AND NOT EXISTS (
          SELECT 1 FROM packaging_jobs j WHERE j.user_id = app_update_policies.user_id
            AND j.tenant_id = app_update_policies.tenant_id AND j.winget_id = app_update_policies.winget_id
            AND j.status = 'deployed' AND j.is_auto_update IS NOT 1
            AND (json_extract(j.package_config, '$.pendingPackagerPolicy') = app_update_policies.id || ':' || app_update_policies.updated_at
              OR json_extract(j.package_config, '$.pendingPackagerPolicy') GLOB
                ('saving:[0-9]*:' || app_update_policies.id || ':' || app_update_policies.updated_at))
        )`)
      .run(JSON.stringify(config), updatedAt, policy.id, policy.user_id, policy.tenant_id, policy.winget_id, policy.updated_at).changes === 1;
  },

  // Dismissing a card changes visibility only. Both the latest row and the
  // settings inherited from earlier content updates use this same ordering.
  history(userId: string, tenantId: string, wingetId: string, appId: string | null, offset: number, limit: number) {
    const values = [userId, tenantId, wingetId];
    if (appId !== null) values.push(appId);
    const rows = getDb().prepare(`
      SELECT id, package_config, is_auto_update, completed_at, intune_app_id, updated_at, packager_heartbeat_at, archived_at, version, architecture, install_scope, installer_type, uninstall_command
      FROM packaging_jobs
      WHERE user_id = ? AND tenant_id = ? AND winget_id = ? AND status = 'deployed'
        AND ${afterRemoval}
        ${appId !== null ? 'AND intune_app_id = ?' : ''}
      ORDER BY completed_at DESC, created_at DESC, id DESC LIMIT ? OFFSET ?
    `).all(...values, limit, offset) as Record<string, unknown>[];
    return rows.map(parseJobRow);
  },

  hasCompanion(userId: string, tenantId: string, wingetId: string, jobId: string): boolean {
    return Boolean(getDb().prepare(`
      SELECT 1 FROM packaging_jobs WHERE user_id = ? AND tenant_id = ? AND winget_id = ?
        AND json_extract(package_config, '$.updateOnlyCompanion') = 1
        AND json_extract(package_config, '$.updateOnlyCompanionOf') = ? LIMIT 1
    `).get(userId, tenantId, wingetId, jobId));
  },

  standardAppId(userId: string, tenantId: string, wingetId: string, jobId: string) {
    const row = getDb().prepare(`
      SELECT intune_app_id FROM packaging_jobs WHERE user_id = ? AND tenant_id = ? AND winget_id = ?
        AND status = 'deployed' AND id = ?
    `).get(userId, tenantId, wingetId, jobId) as { intune_app_id: string | null } | undefined;
    return row?.intune_app_id;
  },

  companions(userId: string, tenantId: string, wingetId: string, jobId: string) {
    return getDb().prepare(`
      SELECT id, intune_app_id FROM packaging_jobs WHERE user_id = ? AND tenant_id = ? AND winget_id = ?
        AND status = 'deployed' AND json_extract(package_config, '$.updateOnlyCompanion') = 1
        AND json_extract(package_config, '$.updateOnlyCompanionOf') = ?
        AND json_extract(package_config, '$.updateMode') IS NOT 'sameApp' LIMIT 2
    `).all(userId, tenantId, wingetId, jobId) as { id: string; intune_app_id: string | null }[];
  },

  /** Merge settings against the current row while holding the local write lock. */
  mergeFields(
    id: string,
    identity: { userId: string; tenantId: string; wingetId: string; intuneAppId: string },
    patch: { assignments?: PackageAssignment[]; categories?: IntuneAppCategorySelection[]; relationships?: AppRelationship[]; allowAvailableUninstall?: boolean },
    expectedUpdatedAt?: string
  ): PackagingJob | null {
    const database = getDb();
    const where = "id = ? AND user_id = ? AND tenant_id = ? AND winget_id = ? AND intune_app_id = ? AND status = 'deployed'";
    const values = [id, identity.userId, identity.tenantId, identity.wingetId, identity.intuneAppId];
    return database.transaction(() => {
      const row = database.prepare(`SELECT * FROM packaging_jobs WHERE ${where}`).get(...values) as Record<string, unknown> | undefined;
      if (!row) return null;
      const job = parseJobRow(row);
      if (expectedUpdatedAt !== undefined && job.updated_at !== expectedUpdatedAt) return null;
      const config = job.package_config;
      if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
      const merged = { ...config };
      if (patch.assignments) saveAssignmentList(merged, patch.assignments);
      if (patch.categories) merged.categories = patch.categories as unknown as Json;
      if (patch.relationships) merged.relationships = patch.relationships as unknown as Json;
      if (typeof patch.allowAvailableUninstall === 'boolean') {
        merged.allowAvailableUninstall = patch.allowAvailableUninstall;
        merged.allowAvailableUninstallSource = 'explicit_settings_patch';
      }
      const result = database.prepare(`UPDATE packaging_jobs SET package_config = ?, updated_at = ? WHERE ${where}`)
        .run(JSON.stringify(merged), new Date().toISOString(), ...values);
      return result.changes === 1 ? { ...job, package_config: merged } : null;
    }).immediate();
  },
};

type MappingRow = HostedSchema['public']['Tables']['manual_app_mappings']['Row'];
type LocalMappingInput = Pick<MappingRow, 'discovered_app_name' | 'discovered_publisher' | 'winget_package_id'> & { tenant_id: string; created_by: string };
const mappingRow = (row: unknown): MappingRow => {
  const stored = row as Omit<MappingRow, 'is_verified'> & { is_verified: number };
  return { ...stored, is_verified: stored.is_verified === 1 };
};

/** Local-only mappings share the adapter's connection and migration lifecycle. */
export const sqliteManualMappings = {
  async list(tenantId: string): Promise<MappingRow[]> {
    return getDb().prepare('SELECT * FROM manual_app_mappings WHERE tenant_id = ? ORDER BY created_at DESC, id DESC').all(tenantId).map(mappingRow);
  },
  async save(input: LocalMappingInput): Promise<{ record: MappingRow; updated: boolean }> {
    const database = getDb();
    return database.transaction(() => {
      const name = input.discovered_app_name.toLowerCase().trim();
      const existing = database.prepare('SELECT id FROM manual_app_mappings WHERE tenant_id = ? AND discovered_app_name = ?').get(input.tenant_id, name) as { id: string } | undefined;
      const now = new Date().toISOString();
      const id = existing?.id ?? crypto.randomUUID();
      if (existing) {
        database.prepare('UPDATE manual_app_mappings SET discovered_publisher = ?, winget_package_id = ?, updated_at = ? WHERE tenant_id = ? AND id = ?').run(input.discovered_publisher, input.winget_package_id, now, input.tenant_id, id);
      } else {
        database.prepare('INSERT INTO manual_app_mappings (id, tenant_id, created_by, discovered_app_name, discovered_publisher, winget_package_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, input.tenant_id, input.created_by, name, input.discovered_publisher, input.winget_package_id, now, now);
      }
      return { record: mappingRow(database.prepare('SELECT * FROM manual_app_mappings WHERE tenant_id = ? AND id = ?').get(input.tenant_id, id)), updated: Boolean(existing) };
    })();
  },
  async delete(id: string, tenantId: string): Promise<boolean> {
    return getDb().prepare('DELETE FROM manual_app_mappings WHERE tenant_id = ? AND id = ?').run(tenantId, id).changes > 0;
  },
};

/** SQLite implementation of the database adapter. */
export const sqliteDb: DatabaseAdapter = {
  dependencyRewires: {
    async list(now, limit, replacementJobId) {
      return getDb().prepare(`
        SELECT * FROM app_dependency_rewires WHERE available_at <= ?
        ${replacementJobId ? 'AND replacement_job_id = ?' : ''}
        ORDER BY available_at, replacement_job_id, parent_app_id LIMIT ?
      `).all(now, ...(replacementJobId ? [replacementJobId] : []), limit) as AppDependencyRewire[];
    },
    async claim(item, parentKey, now, expiresAt) {
      const database = getDb();
      return database.transaction(() => {
        database.prepare('UPDATE app_dependency_rewires SET locked_parent = NULL WHERE locked_parent = ? AND available_at <= ?')
          .run(parentKey, now);
        const result = database.prepare(`
          UPDATE OR IGNORE app_dependency_rewires SET locked_parent = ?, available_at = ?, attempts = attempts + 1
          WHERE replacement_job_id = ? AND parent_app_id = ? AND attempts = ? AND available_at <= ?
        `).run(parentKey, expiresAt, item.replacement_job_id, item.parent_app_id, item.attempts, now);
        return result.changes === 1;
      })();
    },
    async finish(item, retryAt) {
      const where = 'WHERE replacement_job_id = ? AND parent_app_id = ? AND attempts = ?';
      const identity = [item.replacement_job_id, item.parent_app_id, item.attempts];
      if (retryAt) {
        getDb().prepare(`UPDATE app_dependency_rewires SET locked_parent = NULL, available_at = ? ${where}`).run(retryAt, ...identity);
      } else {
        getDb().prepare(`DELETE FROM app_dependency_rewires ${where}`).run(...identity);
      }
    },
  },
  customAppDefinitions: {
    async list(userId, tenantId, limit, offset) {
      const rows = getDb().prepare('SELECT * FROM custom_app_definitions WHERE user_id = ? AND tenant_id = ? ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?').all(userId, tenantId, limit, offset) as Array<Omit<SavedCustomAppDefinition, 'definition'> & { definition: string }>;
      return rows.map(row => ({ ...row, definition: JSON.parse(row.definition) }));
    },
    async save(userId, tenantId, definition, id) {
      const database = getDb();
      const now = new Date().toISOString();
      if (id) {
        if (!database.prepare('UPDATE custom_app_definitions SET definition = ?, updated_at = ? WHERE id = ? AND user_id = ? AND tenant_id = ?').run(JSON.stringify(definition), now, id, userId, tenantId).changes) return null;
      } else {
        id = crypto.randomUUID();
        database.prepare('INSERT INTO custom_app_definitions (id, user_id, tenant_id, definition, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, userId, tenantId, JSON.stringify(definition), now, now);
      }
      const row = database.prepare('SELECT * FROM custom_app_definitions WHERE id = ? AND user_id = ? AND tenant_id = ?').get(id, userId, tenantId) as Omit<SavedCustomAppDefinition, 'definition'> & { definition: string };
      return { ...row, definition: JSON.parse(row.definition) };
    },
    async delete(userId, tenantId, id) {
      return getDb().prepare('DELETE FROM custom_app_definitions WHERE id = ? AND user_id = ? AND tenant_id = ?').run(id, userId, tenantId).changes > 0;
    },
  },
  jobs: {
    async getPendingPackagerPolicies(limit, hosted = false) {
      const rows = getDb().prepare(`
        SELECT * FROM packaging_jobs
        WHERE status = 'deployed' AND ${hosted ? 'callback_run_id' : 'packager_id'} IS NOT NULL
          AND tenant_id IS NOT NULL AND intune_app_id IS NOT NULL
          AND json_type(package_config, '$.pendingPackagerPolicy') = 'text'
        ORDER BY updated_at, id LIMIT ?
      `).all(limit) as Record<string, unknown>[];
      return rows.map(parseJobRow);
    },

    /**
     * Get jobs by status
     */
    async getByStatus(status: string, limit = 10, ascending = true, recoverUploads = false): Promise<PackagingJob[]> {
      const database = getDb();
      const order = ascending ? 'ASC' : 'DESC';
      const includeRecovery = status === 'queued' && recoverUploads;
      const filter = status !== 'queued' ? 'status = ?' : `(status = ? AND intune_app_id IS NULL)${includeRecovery ? `
        OR (status = 'uploading' AND packager_id = ? AND packager_heartbeat_at IS NULL
          AND claimed_at IS NULL AND intune_app_id IS NOT NULL AND app_source = 'win32'
          AND github_run_id IS NULL AND callback_run_id IS NULL)` : ''}`;
      const stmt = database.prepare(`
        SELECT * FROM packaging_jobs
        WHERE (${filter}) AND archived_at IS NULL AND cancelled_at IS NULL
        ORDER BY created_at ${order}
        LIMIT ?
      `);
      const rows = stmt.all(status, ...(includeRecovery ? [recoveryOwner] : []), limit) as Record<string, unknown>[];
      return rows.map(parseJobRow);
    },

    /**
     * Get a job by ID
     */
    async getById(id: string): Promise<PackagingJob | null> {
      const database = getDb();
      const stmt = database.prepare('SELECT * FROM packaging_jobs WHERE id = ?');
      const row = stmt.get(id) as Record<string, unknown> | undefined;
      return row ? parseJobRow(row) : null;
    },

    // Dismissed deployments still establish ownership of an exact Intune app.
    async getLatestDeployed(userId, tenantId, wingetId, intuneAppId) {
      const values: string[] = [userId, tenantId, wingetId];
      const appFilter = intuneAppId === undefined ? ' AND archived_at IS NULL' : ' AND intune_app_id = ?';
      if (intuneAppId !== undefined) values.push(intuneAppId);
      const row = getDb().prepare(`
        SELECT * FROM packaging_jobs
        WHERE user_id = ? AND tenant_id = ? AND winget_id = ?
          AND status = 'deployed'${appFilter} AND ${afterRemoval}
        ORDER BY completed_at DESC, created_at DESC, id DESC LIMIT 1
      `).get(...values) as Record<string, unknown> | undefined;
      return row ? parseJobRow(row) : null;
    },

    async getLatestDeployedByApp(tenantId, intuneAppId) {
      const row = getDb().prepare(`
        SELECT id, user_id, package_config, updated_at FROM packaging_jobs
        WHERE tenant_id = ? AND intune_app_id = ? AND status = 'deployed'
          AND (json_extract(package_config, '$.updateMode') IS NOT 'sameApp'
            OR json_type(package_config, '$.relationships') = 'array')
        ORDER BY completed_at DESC, created_at DESC, id DESC LIMIT 1
      `).get(tenantId, intuneAppId) as { id: string; user_id: string; package_config: string | null; updated_at: string } | undefined;
      if (row && localRemoved(getDb(), row.user_id, tenantId, intuneAppId)) return null;
      return row ? { ...row, package_config: row.package_config ? JSON.parse(row.package_config) as Json : null } : null;
    },

    async findLatestReplacement(tenantId, sourceAppId) {
      // App IDs are tenant-scoped, so other users' uploads count. Archived jobs count because archiving leaves the upload in Intune.
      const row = getDb().prepare(`
        SELECT intune_app_id FROM packaging_jobs
        WHERE tenant_id = ? AND status = 'deployed'
          AND json_extract(package_config, '$.sourceIntuneAppId') = ?
          AND intune_app_id <> ?
        ORDER BY completed_at DESC, created_at DESC, id DESC LIMIT 1
      `).get(tenantId, sourceAppId, sourceAppId) as { intune_app_id: string } | undefined;
      return row?.intune_app_id ?? null;
    },

    async hasX64OnlyDeployment(tenantId, intuneAppId) {
      return Boolean(getDb().prepare(`
        SELECT 1 FROM packaging_jobs
        WHERE tenant_id = ? AND intune_app_id = ? AND status = 'deployed'
          AND json_extract(package_config, '$.x64Only') = 1 LIMIT 1
      `).get(tenantId, intuneAppId));
    },

    async getByUserId(userId: string, limit: number = 50): Promise<PackagingJob[]> {
      const database = getDb();
      // Return the most recent jobs for the user with no age cutoff, so the
      // Uploads (all activities) view shows older completed deployments too.
      const stmt = database.prepare(`
        SELECT * FROM packaging_jobs
        WHERE user_id = ? AND archived_at IS NULL
        ORDER BY created_at DESC
        LIMIT ?
      `);
      const rows = stmt.all(userId, limit) as Record<string, unknown>[];
      return rows.map(parseJobRow);
    },

    async getAnalyticsJobs(scope: AnalyticsJobScope): Promise<AnalyticsJob[]> {
      const key = scope.tenantId === undefined ? 'user_id' : 'tenant_id';
      const identity = scope.tenantId ?? scope.userId;
      if (!identity) throw new Error('Statistics identity required');
      const rows = getDb().prepare(`
        SELECT id, user_id, user_email, status, completed_at, created_at, winget_id, display_name, intune_app_url, publisher, error_message, version, architecture, installer_type, intune_app_id
        FROM packaging_jobs WHERE ${key} = ? AND archived_at IS NULL
        ORDER BY created_at DESC, id DESC LIMIT 100001
      `).all(identity) as AnalyticsJob[];
      if (rows.length > 100000) throw new Error('Statistics read limit exceeded');
      return rows;
    },

    async getByTenantId(tenantId: string, limit: number = 50): Promise<PackagingJob[]> {
      const database = getDb();
      // Every user's jobs in this tenant, most recent first, no age cutoff.
      const stmt = database.prepare(`
        SELECT * FROM packaging_jobs
        WHERE tenant_id = ? AND archived_at IS NULL
        ORDER BY created_at DESC
        LIMIT ?
      `);
      const rows = stmt.all(tenantId, limit) as Record<string, unknown>[];
      return rows.map(parseJobRow);
    },

    async getUnresolvedStoreJob(tenantId, wingetId) {
      // Mirrors storeJobBlocksRepeat. Filters by tenant_id and winget_id and returns one row.
      // Earlier rows may hold the id in lowercase or padded, so the id match ignores case and spaces.
      const row = getDb().prepare(`
        SELECT * FROM packaging_jobs
        WHERE tenant_id = ? AND upper(trim(winget_id)) = ? AND app_source = 'store' AND archived_at IS NULL
          AND created_at >= ?
          AND (status = ?
            OR (status = 'failed' AND (
              error_code IN (${STORE_POST_CREATE_FAILURE_CODES.map(() => '?').join(',')})
              OR (error_code = 'STORE_APP_CREATE_FAILED' AND (error_category IS NULL OR error_category <> 'permission'))
            )))
        ORDER BY created_at DESC, id DESC LIMIT 1
      `).get(tenantId, wingetId.trim().toUpperCase(), storeRepeatBlockCutoff(), STORE_JOB_IN_PROGRESS_STATUS, ...STORE_POST_CREATE_FAILURE_CODES) as Record<string, unknown> | undefined;
      return row ? parseJobRow(row) : null;
    },

    async getApprovalFailures(tenantId, wingetId, cursor) {
      const curated = isCuratedPackageId(wingetId);
      if (curated && !/^[A-Za-z0-9.-]+$/.test(wingetId)) {
        throw new Error('Invalid curated approval checkpoint ID');
      }
      const rows = getDb().prepare(`
        SELECT * FROM packaging_jobs
        WHERE tenant_id = ? AND winget_id = ? ${curated ? 'COLLATE NOCASE' : ''} AND status IN (${INTUNE_APPROVAL_CHECKPOINT_STATUSES.map(() => '?').join(',')})
          AND (error_category = 'approval' OR error_code = 'INTUNE_APPROVAL_REQUIRED')
          ${cursor ? 'AND (created_at < ? OR (created_at = ? AND id < ?))' : ''}
        ORDER BY created_at DESC, id DESC LIMIT 100
      `).all(tenantId, wingetId, ...INTUNE_APPROVAL_CHECKPOINT_STATUSES,
        ...(cursor ? [cursor.createdAt, cursor.createdAt, cursor.id] : [])) as Record<string, unknown>[];
      return rows.map(parseJobRow);
    },

    /**
     * Create a new job
     */
    async create(job: Partial<PackagingJob>): Promise<PackagingJob> {
      const id = insertSqliteJob(job);
      return this.getById(id) as Promise<PackagingJob>;
    },

    /**
     * Update a job
     */
    async update(id: string, data: Partial<PackagingJob>, conditions?: Record<string, unknown>): Promise<PackagingJob | null> {
      const database = getDb();
      const now = new Date().toISOString();

      // Build the SET clause
      const updates: string[] = ['updated_at = ?'];
      const values: unknown[] = [now];

      for (const [key, value] of Object.entries(data)) {
        if (key === 'detection_rules' || key === 'package_config' || key === 'encryption_info' || key === 'warnings' || key === 'error_details') {
          updates.push(`${key} = ?`);
          values.push(value ? JSON.stringify(value) : null);
        } else if (key === 'is_auto_update') {
          updates.push(`${key} = ?`);
          values.push(value ? 1 : 0);
        } else {
          updates.push(`${key} = ?`);
          values.push(value);
        }
      }

      // Build the WHERE clause
      let whereClause = 'id = ?';
      values.push(id);

      if (conditions) {
        for (const [key, value] of Object.entries(conditions)) {
          if (key === 'package_config->>pendingPackagerPolicy') {
            whereClause += " AND json_extract(package_config, '$.pendingPackagerPolicy') = ?";
            values.push(value);
          } else if (value === null) {
            whereClause += ` AND ${key} IS NULL`;
          } else {
            whereClause += ` AND ${key} = ?`;
            values.push(value);
          }
        }
      }

      const stmt = database.prepare(`
        UPDATE packaging_jobs
        SET ${updates.join(', ')}
        WHERE ${whereClause}
      `);

      const result = database.transaction(() => {
        const failure = data.status === 'deployed'
          ? database.prepare(`SELECT COALESCE(completed_at, updated_at) AS failed_at FROM packaging_jobs
              WHERE id = ? AND status = 'failed' AND is_auto_update = 1
                AND packager_id IS NOT NULL AND packager_id = coalesce(?, packager_id)
                AND github_run_id IS NULL AND callback_run_id IS NULL
                AND (intune_app_id IS NULL OR intune_app_id = coalesce(?, intune_app_id))
                AND (error_message LIKE 'Job timed out after % minutes without progress.%'
                  OR error_code IN ('WORKFLOW_START_UNCONFIRMED', 'WORKFLOW_PACKAGING_CALLBACK_TIMEOUT',
                    'WORKFLOW_UPLOAD_CALLBACK_TIMEOUT'))`)
            .get(id, data.packager_id ?? null, data.intune_app_id ?? null) as { failed_at: string } | undefined
          : undefined;
        const result = stmt.run(...values);
        if (result.changes > 0) syncSqliteAutoUpdate(database, id, failure?.failed_at);
        return result;
      }).immediate();

      // Check if the update was successful
      if (result.changes === 0) {
        return null;
      }

      return this.getById(id);
    },

    /**
     * A recovery claim must also match the app observed by the worker.
     */
    async claim(jobId: string, packagerId: string, recoveryAppId?: string): Promise<PackagingJob | null> {
      if (packagerId === recoveryOwner) return null;
      const { data, conditions } = claimJob(packagerId, recoveryAppId);
      return this.update(jobId, data, conditions);
    },

    /**
     * Release a job back to queued state
     */
    async release(jobId: string, packagerId: string): Promise<PackagingJob | null> {
      return this.update(
        jobId,
        { ...ordinaryQueue, progress_message: null },
        { packager_id: packagerId, status: 'packaging', intune_app_id: null, archived_at: null, cancelled_at: null }
      );
    },

    /**
     * Release only if the stale claim is unchanged.
     */
    async forceRelease(jobId: string, observed: PackagingJob): Promise<PackagingJob | null> {
      if (!observed.packager_heartbeat_at) return null;
      const uploading = observed.status === 'uploading';
      if (uploading ? !observed.packager_id || !observed.intune_app_id : observed.status !== 'packaging') return null;
      const released = observed.intune_app_id ? waitingForRecovery : ordinaryQueue;
      return this.update(jobId, { ...released, progress_message: null }, {
        status: observed.status, archived_at: null, cancelled_at: null,
        intune_app_id: observed.intune_app_id ?? null,
        ...localUpload,
        packager_id: observed.packager_id,
        packager_heartbeat_at: observed.packager_heartbeat_at,
      });
    },

    /**
     * An interrupted upload can be reclaimed only with its original app checkpoint.
     */
    async getStaleJobs(staleThreshold: Date, limit = STALE_JOB_BATCH_SIZE): Promise<PackagingJob[]> {
      const database = getDb();
      const stmt = database.prepare(`
        SELECT * FROM packaging_jobs
        WHERE app_source = 'win32' AND github_run_id IS NULL AND callback_run_id IS NULL
          AND (status = 'packaging' OR (status = 'uploading' AND intune_app_id <> '' AND packager_id <> ''))
          AND (intune_app_id IS NULL OR intune_app_id <> '')
          AND archived_at IS NULL AND cancelled_at IS NULL
          AND packager_heartbeat_at < ?
        ORDER BY packager_heartbeat_at, id
        LIMIT ?
      `);
      const rows = stmt.all(staleThreshold.toISOString(), limit) as Record<string, unknown>[];
      return rows.map(parseJobRow);
    },

    /**
     * Get job statistics
     */
    async getStats(): Promise<{
      queued: number;
      packaging: number;
      uploading: number;
      deployed: number;
      failed: number;
      cancelled: number;
      activePackagers: number;
      waitingForRecovery: number;
    }> {
      const database = getDb();
      const stmt = database.prepare(`
        SELECT CASE WHEN status = 'uploading' AND packager_id = ? THEN 'waitingForRecovery'
          ELSE status END AS status, COUNT(*) as count
        FROM packaging_jobs
        WHERE archived_at IS NULL
        GROUP BY 1
      `);
      const rows = stmt.all(recoveryOwner) as Array<{ status: string; count: number }>;

      const stats = {
        queued: 0,
        packaging: 0,
        uploading: 0,
        deployed: 0,
        failed: 0,
        cancelled: 0,
        waitingForRecovery: 0,
        // Recent job heartbeats measure observed workers, including just-finished jobs.
        activePackagers: (database.prepare(`SELECT COUNT(DISTINCT packager_id) AS count
          FROM packaging_jobs WHERE packager_id IS NOT NULL
          AND packager_heartbeat_at >= ?`).get(new Date(Date.now() - 5 * 60 * 1000).toISOString()) as { count: number }).count,
      };

      for (const row of rows) {
        if (row.status in stats) {
          stats[row.status as keyof typeof stats] = row.count;
        }
      }

      stats.queued += stats.waitingForRecovery;
      return stats;
    },

    /** Soft-archive a single job by ID. */
    async deleteById(id: string): Promise<boolean> {
      const database = getDb();
      const now = new Date().toISOString();
      const stmt = database.prepare(
        'UPDATE packaging_jobs SET archived_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL',
      );
      const result = stmt.run(now, now, id);
      return result.changes > 0;
    },

    /** Bulk-archive jobs matching a user ID and a set of statuses. */
    async deleteByUserIdAndStatuses(userId: string, statuses: string[]): Promise<number> {
      const database = getDb();
      const placeholders = statuses.map(() => '?').join(', ');
      const stmt = database.prepare(`
        UPDATE packaging_jobs
        SET archived_at = ?, updated_at = ?
        WHERE user_id = ? AND status IN (${placeholders}) AND archived_at IS NULL
      `);
      const now = new Date().toISOString();
      const result = stmt.run(now, now, userId, ...statuses);
      return result.changes;
    },
  },

  uploadHistory: {
    async hasForJob(jobId: string) {
      return !!getDb().prepare('SELECT 1 FROM upload_history WHERE packaging_job_id = ? LIMIT 1').get(jobId);
    },

    /**
     * Create an upload history record
     */
    async create(record: Partial<UploadHistoryRecord>): Promise<UploadHistoryRecord> {
      const database = getDb();
      const id = record.id || crypto.randomUUID();
      const now = new Date().toISOString();

      const stmt = database.prepare(`
        INSERT INTO upload_history (
          id, packaging_job_id, user_id, winget_id, version, display_name,
          publisher, intune_app_id, intune_app_url, intune_tenant_id, deployed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      stmt.run(
        id,
        record.packaging_job_id || null,
        record.user_id,
        record.winget_id,
        record.version,
        record.display_name,
        record.publisher || null,
        record.intune_app_id,
        record.intune_app_url || null,
        record.intune_tenant_id || null,
        record.deployed_at || now
      );

      const result = database.prepare('SELECT * FROM upload_history WHERE id = ?').get(id);
      return result as UploadHistoryRecord;
    },

    /**
     * Get upload history by user ID
     */
    async getByUserId(userId: string, limit: number = 50): Promise<UploadHistoryRecord[]> {
      const database = getDb();
      const stmt = database.prepare(`
        SELECT * FROM upload_history
        WHERE user_id = ?
        ORDER BY deployed_at DESC
        LIMIT ?
      `);
      return stmt.all(userId, limit) as UploadHistoryRecord[];
    },

    async getLatest(userId, tenantId, wingetId, filter): Promise<UploadHistoryRecord | null> {
      const database = getDb();
      const filters = ['history.removed_at IS NULL', 'history.user_id = ?', 'history.intune_tenant_id = ?', 'history.winget_id = ?'];
      const params = [userId, tenantId, wingetId];
      if (filter?.packagingJobId !== undefined) {
        filters.push('history.packaging_job_id = ?');
        params.push(filter.packagingJobId);
      }
      if (filter?.uploadId !== undefined) {
        filters.push('history.id = ?');
        params.push(filter.uploadId);
      }
      if (filter?.packagingJobId === undefined && filter?.uploadId === undefined) {
        filters.push("json_extract(job.package_config, '$.updateOnlyCompanion') IS NOT 1");
      }
      if (filter?.intuneDisplayName !== undefined) {
        const name = "json_extract(job.package_config, '$.intuneDisplayName')";
        if (filter.intuneDisplayName === null) {
          filters.push(`${name} IS NULL`);
        } else {
          filters.push(`${name} = ?`);
          params.push(filter.intuneDisplayName);
        }
      }
      const row = database
        .prepare(
          `SELECT history.* FROM upload_history AS history
           LEFT JOIN packaging_jobs AS job ON job.id = history.packaging_job_id
           WHERE ${filters.join(' AND ')}
           ORDER BY history.deployed_at DESC, history.rowid DESC
           LIMIT 1`
        )
        .get(...params) as UploadHistoryRecord | undefined;
      return row ?? null;
    },

    async listForUpdateCheck(userId) {
      // A replacement may have a new Intune id. First discard obsolete versions
      // of the same object, then let the scheduler compare replacement objects.
      return getDb().prepare(`
        WITH ranked AS (
          SELECT history.rowid AS upload_row, ROW_NUMBER() OVER (
            PARTITION BY history.user_id, history.intune_tenant_id, history.winget_id, history.intune_app_id
            ORDER BY history.deployed_at DESC, history.rowid DESC
          ) AS position,
          COALESCE(NULLIF(TRIM(json_extract(job.package_config, '$.intuneDisplayName')), ''), history.display_name) AS deployment_name
          FROM upload_history AS history
          LEFT JOIN packaging_jobs AS job ON job.id = history.packaging_job_id
          WHERE history.removed_at IS NULL
            AND json_extract(job.package_config, '$.updateOnlyCompanion') IS NOT 1
            ${userId ? 'AND history.user_id = ?' : ''}
        )
        SELECT history.*, ranked.deployment_name FROM ranked
        JOIN upload_history AS history ON history.rowid = ranked.upload_row
        WHERE ranked.position = 1 ORDER BY history.deployed_at DESC, history.rowid DESC
      `).all(...(userId ? [userId] : [])) as Array<UploadHistoryRecord & { deployment_name: string }>;
    },

    async listAll(limit: number = 1000, excludeUpdateOnlyCompanions = false): Promise<UploadHistoryRecord[]> {
      const query = excludeUpdateOnlyCompanions
        ? `SELECT history.* FROM upload_history AS history
           LEFT JOIN packaging_jobs AS job ON job.id = history.packaging_job_id
           WHERE history.removed_at IS NULL AND json_extract(job.package_config, '$.updateOnlyCompanion') IS NOT 1
           ORDER BY history.deployed_at DESC LIMIT ?`
        : 'SELECT * FROM upload_history WHERE removed_at IS NULL ORDER BY deployed_at DESC LIMIT ?';
      return getDb().prepare(query).all(limit) as UploadHistoryRecord[];
    },
  },

  updatePolicies: {
    async list(userId: string, tenantId?: string): Promise<AppUpdatePolicy[]> {
      const database = getDb();
      const stmt = tenantId
        ? database.prepare(
            'SELECT * FROM app_update_policies WHERE user_id = ? AND tenant_id = ? ORDER BY updated_at DESC'
          )
        : database.prepare('SELECT * FROM app_update_policies WHERE user_id = ? ORDER BY updated_at DESC');
      const rows = (tenantId ? stmt.all(userId, tenantId) : stmt.all(userId)) as Record<string, unknown>[];
      return rows.map(parsePolicyRow);
    },

    async getById(id: string, userId: string): Promise<AppUpdatePolicy | null> {
      const database = getDb();
      const row = database
        .prepare('SELECT * FROM app_update_policies WHERE id = ? AND user_id = ?')
        .get(id, userId) as Record<string, unknown> | undefined;
      return row ? parsePolicyRow(row) : null;
    },

    async getByKey(userId: string, tenantId: string, wingetId: string): Promise<AppUpdatePolicy | null> {
      const database = getDb();
      const row = database
        .prepare(
          'SELECT * FROM app_update_policies WHERE user_id = ? AND tenant_id = ? AND winget_id = ?'
        )
        .get(userId, tenantId, wingetId) as Record<string, unknown> | undefined;
      return row ? parsePolicyRow(row) : null;
    },

    async listAll(): Promise<AppUpdatePolicy[]> {
      const database = getDb();
      const rows = database
        .prepare('SELECT * FROM app_update_policies ORDER BY updated_at DESC')
        .all() as Record<string, unknown>[];
      return rows.map(parsePolicyRow);
    },

    async upsert(
      policy: Partial<AppUpdatePolicy> & Pick<AppUpdatePolicy, 'user_id' | 'tenant_id' | 'winget_id' | 'policy_type'>
    ): Promise<AppUpdatePolicy> {
      const database = getDb();
      const id = policy.id || crypto.randomUUID();
      const now = new Date().toISOString();

      database
        .prepare(
          `INSERT INTO app_update_policies (
             id, user_id, tenant_id, winget_id, policy_type, auto_update_scope, pinned_version,
             deployment_config, original_upload_history_id, last_auto_update_at,
             last_auto_update_version, is_enabled, consecutive_failures, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (user_id, tenant_id, winget_id) DO UPDATE SET
             policy_type = excluded.policy_type,
             auto_update_scope = CASE WHEN ? THEN excluded.auto_update_scope ELSE app_update_policies.auto_update_scope END,
             pinned_version = excluded.pinned_version,
             deployment_config = excluded.deployment_config,
             original_upload_history_id = excluded.original_upload_history_id,
             is_enabled = excluded.is_enabled,
             updated_at = excluded.updated_at`
        )
        .run(
          id,
          policy.user_id,
          policy.tenant_id,
          policy.winget_id,
          policy.policy_type,
          policy.auto_update_scope ?? 'all',
          policy.pinned_version ?? null,
          policy.deployment_config ? JSON.stringify(policy.deployment_config) : null,
          policy.original_upload_history_id ?? null,
          policy.last_auto_update_at ?? null,
          policy.last_auto_update_version ?? null,
          policy.is_enabled === false ? 0 : 1,
          policy.consecutive_failures ?? 0,
          policy.created_at || now,
          policy.updated_at || now,
          policy.auto_update_scope === undefined ? 0 : 1
        );

      const row = database
        .prepare(
          'SELECT * FROM app_update_policies WHERE user_id = ? AND tenant_id = ? AND winget_id = ?'
        )
        .get(policy.user_id, policy.tenant_id, policy.winget_id) as Record<string, unknown>;
      return parsePolicyRow(row);
    },

    async insertIfAbsent(policy) {
      const result = getDb().prepare(
        `INSERT INTO app_update_policies (id, user_id, tenant_id, winget_id, policy_type,
            deployment_config, original_upload_history_id, updated_at, auto_update_scope, pinned_version, is_enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, tenant_id, winget_id) DO NOTHING`
      ).run(crypto.randomUUID(), policy.user_id, policy.tenant_id, policy.winget_id, policy.policy_type,
        policy.deployment_config ? JSON.stringify(policy.deployment_config) : null,
        policy.original_upload_history_id, policy.updated_at, policy.auto_update_scope ?? 'all',
        policy.pinned_version ?? null, policy.is_enabled === false ? 0 : 1);
      return result.changes > 0;
    },

    async update(id: string, userId: string, data: Partial<AppUpdatePolicy>, expectedUpdatedAt?: string): Promise<AppUpdatePolicy | null> {
      const database = getDb();
      const { clause, values } = buildSetClause(data as Record<string, unknown>, {
        json: new Set(['deployment_config']),
        boolean: new Set(['is_enabled']),
      });
      if (!clause) {
        return this.getById(id, userId);
      }

      const versionGuard = expectedUpdatedAt === undefined ? '' : ' AND updated_at = ?';
      const params = expectedUpdatedAt === undefined ? [id, userId] : [id, userId, expectedUpdatedAt];
      const result = database
        .prepare(`UPDATE app_update_policies SET ${clause} WHERE id = ? AND user_id = ?${versionGuard}`)
        .run(...values, ...params);

      if (result.changes === 0) {
        return null;
      }
      return this.getById(id, userId);
    },

    async delete(id: string, userId: string): Promise<boolean> {
      const database = getDb();
      const result = database
        .prepare('DELETE FROM app_update_policies WHERE id = ? AND user_id = ?')
        .run(id, userId);
      return result.changes > 0;
    },
  },

  autoUpdateHistory: {
    async create(
      record: Partial<AutoUpdateHistory> &
        Pick<AutoUpdateHistory, 'policy_id' | 'from_version' | 'to_version' | 'update_type'>
    ): Promise<AutoUpdateHistory> {
      const database = getDb();
      const id = insertSqliteHistory(record);
      const row = database.prepare('SELECT * FROM auto_update_history WHERE id = ?').get(id) as Record<string, unknown>;
      return parseHistoryRow(row);
    },

    async update(id: string, data: Partial<AutoUpdateHistory>): Promise<AutoUpdateHistory | null> {
      const database = getDb();
      const { clause, values } = buildSetClause(data as Record<string, unknown>);
      if (!clause) {
        const row = database.prepare('SELECT * FROM auto_update_history WHERE id = ?').get(id) as
          | Record<string, unknown>
          | undefined;
        return row ? parseHistoryRow(row) : null;
      }

      const result = database
        .prepare(`UPDATE auto_update_history SET ${clause} WHERE id = ?`)
        .run(...values, id);
      if (result.changes === 0) {
        return null;
      }
      const row = database.prepare('SELECT * FROM auto_update_history WHERE id = ?').get(id) as Record<string, unknown>;
      return parseHistoryRow(row);
    },

    async list(userId: string, query: AutoUpdateHistoryQuery): Promise<AutoUpdateHistoryWithPolicy[]> {
      const database = getDb();
      const conditions = ['p.user_id = ?'];
      const values: unknown[] = [userId];

      if (query.tenantId) {
        conditions.push('p.tenant_id = ?');
        values.push(query.tenantId);
      }
      if (query.wingetId) {
        conditions.push('p.winget_id = ?');
        values.push(query.wingetId);
      }
      if (query.status) {
        conditions.push('h.status = ?');
        values.push(query.status);
      }

      const stmt = database.prepare(`
        SELECT
          h.*,
          p.winget_id AS policy_winget_id,
          p.tenant_id AS policy_tenant_id,
          j.display_name AS packaging_display_name
        FROM auto_update_history h
        JOIN app_update_policies p ON h.policy_id = p.id
        LEFT JOIN packaging_jobs j ON h.packaging_job_id = j.id
        WHERE ${conditions.join(' AND ')}
        ORDER BY h.triggered_at DESC
        LIMIT ? OFFSET ?
      `);

      const rows = stmt.all(...values, query.limit, query.offset) as Record<string, unknown>[];
      return rows.map((row) => ({
        id: row.id as string,
        policy_id: row.policy_id as string,
        packaging_job_id: (row.packaging_job_id as string | null) ?? null,
        from_version: row.from_version as string,
        to_version: row.to_version as string,
        update_type: row.update_type as AutoUpdateHistory['update_type'],
        status: row.status as AutoUpdateHistory['status'],
        error_message: (row.error_message as string | null) ?? null,
        triggered_at: row.triggered_at as string,
        completed_at: (row.completed_at as string | null) ?? null,
        policy: {
          winget_id: row.policy_winget_id as string,
          tenant_id: row.policy_tenant_id as string,
        },
        display_name: (row.packaging_display_name as string | null) ?? undefined,
      }));
    },

    async countForPolicies(policyIds: string[], since: string, status?: AutoUpdateStatus): Promise<number> {
      if (policyIds.length === 0) return 0;
      const database = getDb();
      const placeholders = policyIds.map(() => '?').join(', ');
      const conditions = [`policy_id IN (${placeholders})`, 'triggered_at >= ?'];
      const values: unknown[] = [...policyIds, since];
      if (status) {
        conditions.push('status = ?');
        values.push(status);
      } else {
        // Rate limits ignore only attempts cancelled before dispatch by the source check.
        conditions.push("(status <> 'cancelled' OR error_message IS NOT ?)");
        values.push(SOURCE_CHECK_CANCELLED);
      }
      const row = database
        .prepare(`SELECT COUNT(*) AS count FROM auto_update_history WHERE ${conditions.join(' AND ')}`)
        .get(...values) as { count: number };
      return row.count;
    },
  },

  updateCheckResults: {
    async deleteBeforeDeployment(userId, tenantId, wingetId, completedAt) {
      getDb().prepare(`DELETE FROM update_check_results WHERE user_id = ? AND tenant_id = ? AND winget_id = ?
        AND julianday(updated_at) < julianday(?)`).run(userId, tenantId, wingetId, completedAt);
    },

    async list(userId: string, query: UpdateCheckQuery): Promise<UpdateCheckResult[]> {
      const database = getDb();
      const conditions = ['user_id = ?'];
      const values: unknown[] = [userId];
      if (query.tenantId) {
        conditions.push('tenant_id = ?');
        values.push(query.tenantId);
      }
      if (!query.includeDismissed) {
        conditions.push('dismissed_at IS NULL');
      }
      if (query.criticalOnly) {
        conditions.push('is_critical = 1');
      }
      const rows = database
        .prepare(
          `SELECT * FROM update_check_results r WHERE ${conditions.join(' AND ')}
            AND NOT EXISTS (SELECT 1 FROM upload_history h WHERE h.user_id = r.user_id
              AND (h.intune_tenant_id = r.tenant_id OR h.intune_tenant_id IS NULL)
              AND h.intune_app_id = r.intune_app_id GROUP BY h.intune_app_id HAVING count(*) = count(h.removed_at))
            ORDER BY detected_at DESC`
        )
        .all(...values) as Record<string, unknown>[];
      return rows.map(parseCheckResultRow);
    },

    async upsert(
      record: Partial<UpdateCheckResult> &
        Pick<
          UpdateCheckResult,
          'user_id' | 'tenant_id' | 'winget_id' | 'intune_app_id' | 'display_name' | 'current_version' | 'latest_version'
        >
    ): Promise<UpdateCheckResult> {
      const database = getDb();
      const id = record.id || crypto.randomUUID();
      const now = new Date().toISOString();

      database
        .prepare(
          `INSERT INTO update_check_results (
             id, user_id, tenant_id, winget_id, intune_app_id, display_name,
             current_version, latest_version, is_critical, is_managed, large_icon_type,
             large_icon_value, notified_at, dismissed_at, detected_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (user_id, tenant_id, winget_id, intune_app_id) DO UPDATE SET
             display_name = excluded.display_name,
             current_version = excluded.current_version,
             latest_version = excluded.latest_version,
             is_critical = excluded.is_critical,
             is_managed = excluded.is_managed,
             updated_at = excluded.updated_at`
        )
        .run(
          id,
          record.user_id,
          record.tenant_id,
          record.winget_id,
          record.intune_app_id,
          record.display_name,
          record.current_version,
          record.latest_version,
          record.is_critical ? 1 : 0,
          record.is_managed === false ? 0 : 1,
          record.large_icon_type ?? null,
          record.large_icon_value ?? null,
          record.notified_at ?? null,
          record.dismissed_at ?? null,
          record.detected_at || now,
          record.updated_at || now
        );

      const row = database
        .prepare(
          `SELECT * FROM update_check_results
           WHERE user_id = ? AND tenant_id = ? AND winget_id = ? AND intune_app_id = ?`
        )
        .get(record.user_id, record.tenant_id, record.winget_id, record.intune_app_id) as Record<string, unknown>;
      return parseCheckResultRow(row);
    },

    async setDismissed(ids: string[], userId: string, dismissedAt: string | null): Promise<number> {
      if (ids.length === 0) return 0;
      const database = getDb();
      const placeholders = ids.map(() => '?').join(', ');
      const result = database
        .prepare(
          `UPDATE update_check_results
           SET dismissed_at = ?, updated_at = ?
           WHERE user_id = ? AND id IN (${placeholders})`
        )
        .run(dismissedAt, new Date().toISOString(), userId, ...ids);
      return result.changes;
    },

    async deleteMissing(
      userId: string,
      tenantId: string,
      keep: Array<{ wingetId: string; intuneAppId: string }>
    ): Promise<number> {
      const database = getDb();
      if (keep.length === 0) {
        const result = database
          .prepare('DELETE FROM update_check_results WHERE user_id = ? AND tenant_id = ?')
          .run(userId, tenantId);
        return result.changes;
      }
      // Bind one JSON array so a large fleet cannot exceed SQLite's variable limit.
      const result = database.prepare(`
        DELETE FROM update_check_results
        WHERE user_id = ? AND tenant_id = ? AND (winget_id, intune_app_id) NOT IN (
          SELECT json_extract(value, '$.wingetId'), json_extract(value, '$.intuneAppId') FROM json_each(?)
        )
      `).run(userId, tenantId, JSON.stringify(keep));
      return result.changes;
    },
  },

  curatedLicenceAttestations: {
    async get(
      tenantId: string,
      attestationId: string,
      attestationVersion: string
    ): Promise<CuratedLicenceAttestationRecord | null> {
      const database = getDb();
      const row = database
        .prepare(
          `SELECT * FROM curated_licence_attestations
           WHERE tenant_id = ? AND attestation_id = ? AND attestation_version = ?`
        )
        .get(tenantId, attestationId, attestationVersion) as CuratedLicenceAttestationRecord | undefined;
      return row ?? null;
    },

    async listByTenant(tenantId: string): Promise<CuratedLicenceAttestationRecord[]> {
      const database = getDb();
      return database
        .prepare('SELECT * FROM curated_licence_attestations WHERE tenant_id = ? ORDER BY accepted_at DESC')
        .all(tenantId) as CuratedLicenceAttestationRecord[];
    },

    async accept(record: CuratedLicenceAttestationInput): Promise<CuratedLicenceAttestationRecord> {
      const database = getDb();
      database
        .prepare(
          `INSERT INTO curated_licence_attestations (
             id, tenant_id, app_id, attestation_id, attestation_version,
             accepted_by_user_id, accepted_by_email, accepted_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, attestation_id, attestation_version) DO NOTHING`
        )
        .run(
          crypto.randomUUID(),
          record.tenant_id,
          record.app_id,
          record.attestation_id,
          record.attestation_version,
          record.accepted_by_user_id,
          record.accepted_by_email,
          new Date().toISOString()
        );
      const stored = await sqliteDb.curatedLicenceAttestations.get(
        record.tenant_id,
        record.attestation_id,
        record.attestation_version
      );
      if (!stored) throw new Error('Failed to record licence acceptance');
      return stored;
    },
  },

  claimedApps: {
    async upsert(claim: ClaimedAppInput): Promise<ClaimedAppRecord> {
      const database = getDb();
      // Re-claiming keeps the row id and original app name, matching the
      // hosted route, and resets the claim to pending for the new claimant.
      database
        .prepare(
          `INSERT INTO claimed_apps (
             id, user_id, tenant_id, discovered_app_id, discovered_app_name,
             winget_package_id, device_count_at_claim, status, claimed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
           ON CONFLICT (tenant_id, discovered_app_id) DO UPDATE SET
             user_id = excluded.user_id,
             winget_package_id = excluded.winget_package_id,
             device_count_at_claim = excluded.device_count_at_claim,
             status = 'pending',
             claimed_at = excluded.claimed_at
           WHERE claimed_apps.status IN ('pending', 'failed')`
        )
        .run(
          crypto.randomUUID(),
          claim.user_id,
          claim.tenant_id,
          claim.discovered_app_id,
          claim.discovered_app_name,
          claim.winget_package_id,
          claim.device_count_at_claim ?? 0,
          new Date().toISOString()
        );
      const stored = database
        .prepare('SELECT * FROM claimed_apps WHERE tenant_id = ? AND discovered_app_id = ?')
        .get(claim.tenant_id, claim.discovered_app_id) as ClaimedAppRecord | undefined;
      if (!stored) throw new Error('Failed to record claim');
      return stored;
    },

    async listByTenant(tenantId: string): Promise<ClaimedAppRecord[]> {
      const database = getDb();
      return database
        .prepare('SELECT * FROM claimed_apps WHERE tenant_id = ? ORDER BY claimed_at DESC')
        .all(tenantId) as ClaimedAppRecord[];
    },

    async update(
      id: string,
      tenantId: string,
      data: Partial<Pick<ClaimedAppRecord, 'status' | 'intune_app_id'>>
    ): Promise<ClaimedAppRecord | null> {
      const database = getDb();
      const fields: Record<string, unknown> = {};
      if (data.status !== undefined) fields.status = data.status;
      if (data.intune_app_id !== undefined) fields.intune_app_id = data.intune_app_id;
      const { clause, values } = buildSetClause(fields);
      if (!clause) return null;
      const result = database
        .prepare(`UPDATE claimed_apps SET ${clause} WHERE id = ? AND tenant_id = ?`)
        .run(...values, id, tenantId);
      if (result.changes === 0) return null;
      return (database
        .prepare('SELECT * FROM claimed_apps WHERE id = ?')
        .get(id) as ClaimedAppRecord | undefined) ?? null;
    },
  },
};

/**
 * Close the database connection (for cleanup)
 */
export function closeSqliteDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}
