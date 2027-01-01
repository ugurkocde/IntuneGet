/**
 * Versioned SQLite migrations.
 *
 * The self-hosted database previously created its schema inline on every start
 * and grew with a hand-maintained column map. That works for additive columns
 * on one table but has no history, no ordering, and no way to add a table or
 * backfill data safely.
 *
 * This runner keeps a schema version in SQLite's built-in `user_version`
 * pragma and applies each migration exactly once, in order, inside a
 * transaction. Existing databases that predate the runner report version 0, so
 * migration 1 reproduces the original baseline idempotently before later
 * migrations run.
 */

import type BetterSqlite3 from 'better-sqlite3';

export interface SqliteMigration {
  version: number;
  name: string;
  up: (db: BetterSqlite3.Database) => void;
}

function addColumnIfMissing(
  db: BetterSqlite3.Database,
  table: string,
  column: string,
  definition: string
): void {
  const columns = new Set(
    (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map((entry) => entry.name)
  );
  if (!columns.has(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function installPackagerPolicyTriggers(db: BetterSqlite3.Database, ordered: boolean) {
  // Early automatic companions lack a standard ID. Only a tracked standard
  // for the same policy and version can advance that legacy checkpoint.
  const legacyPair = (child: string, standard: string) => ordered ? `
      OR (json_extract(${child}.package_config, '$.updateOnlyCompanionOf') IS NULL
        AND ${child}.is_auto_update = 1 AND ${standard}.is_auto_update = 1
        AND ${child}.auto_update_policy_id = NEW.id AND ${standard}.auto_update_policy_id = NEW.id
        AND ${child}.version = ${standard}.version AND EXISTS (
          SELECT 1 FROM auto_update_history h WHERE h.policy_id = NEW.id
            AND h.packaging_job_id = ${standard}.id AND h.to_version = ${child}.version
        ))` : '';
  const matchesPair = (child: string, standard: string) => `(
    json_extract(${child}.package_config, '$.updateOnlyCompanion') = 1
    AND json_extract(${standard}.package_config, '$.updateOnlyCompanion') IS NOT 1
    AND (json_extract(${child}.package_config, '$.updateOnlyCompanionOf') = ${standard}.id
      OR (json_extract(${standard}.package_config, '$.separateUpdateOnlyApp') = 1
        AND json_extract(${child}.package_config, '$.updateOnlyCompanionOf')
          = json_extract(${standard}.package_config, '$.splitStandardJobId')) ${legacyPair(child, standard)}))`;
  const later = ordered
    ? `OR (sibling.is_auto_update IS NOT 1 AND saved.is_auto_update = 1 AND saved.auto_update_policy_id = NEW.id)
       OR (saved.is_auto_update IS NOT 1 AND sibling.packager_policy_order > saved.packager_policy_order
         AND (sibling.is_auto_update IS NOT 1 OR (sibling.auto_update_policy_id = NEW.id
           AND json_extract(sibling.package_config, '$.updateOnlyCompanion') IS NOT 1)))`
    : '';
  // A first HTTP report may merge its upload into edited settings. The
  // sibling must still match the exact revision following the edit.
  const automaticMerge = ordered ? `
      OR (saved.is_auto_update = 1 AND saved.auto_update_policy_id = NEW.id
        AND saved.packager_policy_order IS NOT NULL AND u.removed_at IS NULL
        AND u.intune_app_id = saved.intune_app_id AND u.user_id = NEW.user_id
        AND u.intune_tenant_id = NEW.tenant_id AND u.winget_id = NEW.winget_id
        AND json_extract(saved.package_config, '$.pendingPackagerPolicy') GLOB ('saving:[0-9]*:' || NEW.id || ':*'))` : '';
  for (const event of ['INSERT', 'UPDATE']) {
    const previous = event === 'INSERT' ? "'absent'" : "OLD.id || ':' || OLD.updated_at";
    const oldStandard = event === 'INSERT' ? 'NULL' : 'OLD.original_upload_history_id';
    const oldChild = event === 'INSERT' ? 'NULL' : "json_extract(OLD.deployment_config, '$.updateOnlyCompanion.uploadHistoryId')";
    // Keep an active lease but invalidate its stale acknowledgement.
    db.exec(`
      CREATE TRIGGER advance_packager_pair_${event}
      AFTER ${event === 'INSERT' ? event : 'UPDATE OF original_upload_history_id, deployment_config'} ON app_update_policies
      BEGIN
        UPDATE packaging_jobs SET package_config = json_set(package_config, '$.pendingPackagerPolicy',
          substr(json_extract(package_config, '$.pendingPackagerPolicy'), 1,
            length(json_extract(package_config, '$.pendingPackagerPolicy')) - length(${previous}))
            || NEW.id || ':' || NEW.updated_at)
        WHERE id IN (
          SELECT sibling.id FROM upload_history u
          JOIN packaging_jobs saved ON saved.id = u.packaging_job_id
          JOIN packaging_jobs sibling ON sibling.user_id = saved.user_id AND sibling.tenant_id = saved.tenant_id
            AND sibling.winget_id = saved.winget_id AND sibling.status = 'deployed'
          WHERE u.id = CASE
            WHEN NEW.original_upload_history_id IS NOT ${oldStandard} THEN NEW.original_upload_history_id
            WHEN json_extract(NEW.deployment_config, '$.updateOnlyCompanion.uploadHistoryId') IS NOT ${oldChild}
              THEN json_extract(NEW.deployment_config, '$.updateOnlyCompanion.uploadHistoryId') END
            AND saved.user_id = NEW.user_id AND saved.tenant_id = NEW.tenant_id AND saved.winget_id = NEW.winget_id
            AND saved.status = 'deployed'
            AND (json_extract(saved.package_config, '$.pendingPackagerPolicy') GLOB ('saving:[0-9]*:' || ${previous})
              ${automaticMerge})
            AND (json_extract(sibling.package_config, '$.pendingPackagerPolicy') = ${previous}
              OR json_extract(sibling.package_config, '$.pendingPackagerPolicy') GLOB ('saving:[0-9]*:' || ${previous}))
            AND (${matchesPair('sibling', 'saved')} OR ${matchesPair('saved', 'sibling')} ${later})
        );
      END;
    `);
  }
}

export const MIGRATIONS: SqliteMigration[] = [
  {
    version: 1,
    name: 'baseline packaging jobs and upload history',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS packaging_jobs (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          user_email TEXT,
          tenant_id TEXT,
          winget_id TEXT NOT NULL,
          version TEXT NOT NULL,
          display_name TEXT NOT NULL,
          publisher TEXT,
          architecture TEXT,
          installer_type TEXT NOT NULL,
          installer_url TEXT NOT NULL,
          installer_sha256 TEXT,
          install_command TEXT,
          uninstall_command TEXT,
          install_scope TEXT,
          silent_switches TEXT,
          detection_rules TEXT,
          package_config TEXT,
          github_run_id TEXT,
          github_run_url TEXT,
          intunewin_url TEXT,
          intunewin_size_bytes INTEGER,
          unencrypted_content_size INTEGER,
          encryption_info TEXT,
          intune_app_id TEXT,
          intune_app_url TEXT,
          app_source TEXT DEFAULT 'win32',
          status TEXT NOT NULL DEFAULT 'queued',
          status_message TEXT,
          progress_percent INTEGER DEFAULT 0,
          progress_message TEXT,
          error_message TEXT,
          error_stage TEXT,
          error_category TEXT,
          error_code TEXT,
          error_details TEXT,
          warnings TEXT,
          execution_profile_sha256 TEXT,
          presentation_profile_sha256 TEXT,
          qa_candidate_id TEXT,
          qa_requested_at TEXT,
          qa_completed_at TEXT,
          packager_id TEXT,
          packager_heartbeat_at TEXT,
          claimed_at TEXT,
          packaging_started_at TEXT,
          packaging_completed_at TEXT,
          upload_started_at TEXT,
          completed_at TEXT,
          cancelled_at TEXT,
          cancelled_by TEXT,
          archived_at TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        )
      `);

      // Databases created before the runner may miss columns added by the old
      // compatibleColumns map. Keep the additive repair for those.
      const legacyColumns: Record<string, string> = {
        app_source: "TEXT DEFAULT 'win32'",
        error_stage: 'TEXT',
        error_category: 'TEXT',
        error_code: 'TEXT',
        error_details: 'TEXT',
        warnings: 'TEXT',
        archived_at: 'TEXT',
        execution_profile_sha256: 'TEXT',
        presentation_profile_sha256: 'TEXT',
        qa_candidate_id: 'TEXT',
        qa_requested_at: 'TEXT',
        qa_completed_at: 'TEXT',
      };
      for (const [column, definition] of Object.entries(legacyColumns)) {
        addColumnIfMissing(db, 'packaging_jobs', column, definition);
      }

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_packaging_jobs_status ON packaging_jobs(status);
        CREATE INDEX IF NOT EXISTS idx_packaging_jobs_user_id ON packaging_jobs(user_id);
        CREATE INDEX IF NOT EXISTS idx_packaging_jobs_created_at ON packaging_jobs(created_at);
        CREATE INDEX IF NOT EXISTS idx_packaging_jobs_packager_heartbeat ON packaging_jobs(packager_heartbeat_at);

        CREATE TABLE IF NOT EXISTS upload_history (
          id TEXT PRIMARY KEY,
          packaging_job_id TEXT,
          user_id TEXT NOT NULL,
          winget_id TEXT NOT NULL,
          version TEXT NOT NULL,
          display_name TEXT NOT NULL,
          publisher TEXT,
          intune_app_id TEXT NOT NULL,
          intune_app_url TEXT,
          intune_tenant_id TEXT,
          deployed_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (packaging_job_id) REFERENCES packaging_jobs(id)
        );

        CREATE INDEX IF NOT EXISTS idx_upload_history_user_id ON upload_history(user_id);
        CREATE INDEX IF NOT EXISTS idx_upload_history_deployed_at ON upload_history(deployed_at);
      `);
    },
  },
  {
    version: 2,
    name: 'update policies and auto update history',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS app_update_policies (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          tenant_id TEXT NOT NULL,
          winget_id TEXT NOT NULL,
          policy_type TEXT NOT NULL DEFAULT 'notify',
          pinned_version TEXT,
          deployment_config TEXT,
          original_upload_history_id TEXT,
          last_auto_update_at TEXT,
          last_auto_update_version TEXT,
          is_enabled INTEGER NOT NULL DEFAULT 1,
          consecutive_failures INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE (user_id, tenant_id, winget_id)
        );

        CREATE INDEX IF NOT EXISTS idx_app_update_policies_user_id ON app_update_policies(user_id);
        CREATE INDEX IF NOT EXISTS idx_app_update_policies_tenant_id ON app_update_policies(tenant_id);

        CREATE TABLE IF NOT EXISTS auto_update_history (
          id TEXT PRIMARY KEY,
          policy_id TEXT NOT NULL,
          packaging_job_id TEXT,
          from_version TEXT NOT NULL,
          to_version TEXT NOT NULL,
          update_type TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          error_message TEXT,
          triggered_at TEXT NOT NULL DEFAULT (datetime('now')),
          completed_at TEXT,
          FOREIGN KEY (policy_id) REFERENCES app_update_policies(id) ON DELETE CASCADE,
          FOREIGN KEY (packaging_job_id) REFERENCES packaging_jobs(id) ON DELETE SET NULL
        );

        CREATE INDEX IF NOT EXISTS idx_auto_update_history_policy_id ON auto_update_history(policy_id);
        CREATE INDEX IF NOT EXISTS idx_auto_update_history_triggered_at ON auto_update_history(triggered_at);
      `);

      // Auto-update packaging jobs link back to the policy that created them.
      addColumnIfMissing(db, 'packaging_jobs', 'is_auto_update', 'INTEGER DEFAULT 0');
      addColumnIfMissing(db, 'packaging_jobs', 'auto_update_policy_id', 'TEXT');
    },
  },
  {
    version: 3,
    name: 'update check results',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS update_check_results (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          tenant_id TEXT NOT NULL,
          winget_id TEXT NOT NULL,
          intune_app_id TEXT NOT NULL,
          display_name TEXT NOT NULL,
          current_version TEXT NOT NULL,
          latest_version TEXT NOT NULL,
          is_critical INTEGER NOT NULL DEFAULT 0,
          is_managed INTEGER NOT NULL DEFAULT 1,
          large_icon_type TEXT,
          large_icon_value TEXT,
          notified_at TEXT,
          dismissed_at TEXT,
          detected_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE (user_id, tenant_id, winget_id, intune_app_id)
        );

        CREATE INDEX IF NOT EXISTS idx_update_check_results_user_id ON update_check_results(user_id);
        CREATE INDEX IF NOT EXISTS idx_update_check_results_tenant_id ON update_check_results(tenant_id);
      `);
    },
  },
  {
    version: 4,
    name: 'curated licence attestations',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS curated_licence_attestations (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          app_id TEXT NOT NULL,
          attestation_id TEXT NOT NULL,
          attestation_version TEXT NOT NULL,
          accepted_by_user_id TEXT NOT NULL,
          accepted_by_email TEXT,
          accepted_at TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE (tenant_id, attestation_id, attestation_version)
        );
      `);
    },
  },
  {
    version: 5,
    name: 'claimed apps',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS claimed_apps (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          tenant_id TEXT NOT NULL,
          discovered_app_id TEXT NOT NULL,
          discovered_app_name TEXT NOT NULL,
          winget_package_id TEXT NOT NULL,
          intune_app_id TEXT,
          device_count_at_claim INTEGER DEFAULT 0,
          claimed_at TEXT NOT NULL DEFAULT (datetime('now')),
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK (status IN ('pending', 'deploying', 'deployed', 'failed')),
          UNIQUE (tenant_id, discovered_app_id)
        );
      `);
    },
  },
  {
    version: 6,
    name: 'saved custom app definitions',
    up: db => {
      db.exec(`CREATE TABLE custom_app_definitions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        definition TEXT NOT NULL CHECK (json_valid(definition) AND json_type(definition) = 'object' AND length(CAST(definition AS BLOB)) <= 16384),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_custom_app_definitions_owner ON custom_app_definitions(user_id, tenant_id, updated_at DESC, id DESC);`);
    },
  },
  {
    version: 7,
    name: 'local manual application mappings',
    up: database => {
      database.exec(`CREATE TABLE manual_app_mappings (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        created_by TEXT NOT NULL,
        discovered_app_name TEXT NOT NULL,
        discovered_publisher TEXT,
        winget_package_id TEXT NOT NULL,
        is_verified INTEGER NOT NULL DEFAULT 0 CHECK (is_verified IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (tenant_id, discovered_app_name)
      );`);
    },
  },
  {
    version: 8,
    name: 'automatic update scope',
    up: db => {
      db.exec("ALTER TABLE app_update_policies ADD COLUMN auto_update_scope TEXT NOT NULL DEFAULT 'all' CHECK (auto_update_scope IN ('all', 'minor', 'major'));");
    },
  },
  {
    version: 9,
    name: 'authenticated callback run ownership',
    up: db => addColumnIfMissing(db, 'packaging_jobs', 'callback_run_id', 'TEXT'),
  },
  {
    version: 10,
    name: 'automatic dependency rewires',
    up: db => db.exec(`
      CREATE TABLE app_dependency_rewires (
        replacement_job_id TEXT NOT NULL REFERENCES packaging_jobs(id) ON DELETE CASCADE,
        parent_app_id TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        available_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z',
        locked_parent TEXT UNIQUE,
        PRIMARY KEY (replacement_job_id, parent_app_id)
      );
      CREATE INDEX app_dependency_rewires_due_idx
        ON app_dependency_rewires (available_at, replacement_job_id, parent_app_id);
      CREATE TRIGGER enqueue_app_dependency_rewires
      AFTER UPDATE OF status ON packaging_jobs
      WHEN OLD.status IS NOT 'deployed' AND NEW.status = 'deployed'
        AND NEW.is_auto_update = 1 AND NEW.tenant_id IS NOT NULL
        AND json_extract(NEW.package_config, '$.updateMode') IS NOT 'sameApp'
        AND lower(NEW.intune_app_id) <> lower(json_extract(NEW.package_config, '$.sourceIntuneAppId'))
      BEGIN
        INSERT INTO app_dependency_rewires (replacement_job_id, parent_app_id)
        SELECT NEW.id, parent.intune_app_id
        FROM packaging_jobs AS parent
        WHERE parent.tenant_id = NEW.tenant_id AND parent.status = 'deployed'
          AND parent.intune_app_id <> NEW.intune_app_id
          AND EXISTS (
            SELECT 1
            FROM json_each(CASE WHEN json_valid(parent.package_config)
              AND json_type(parent.package_config, '$.relationships') = 'array'
              THEN json_extract(parent.package_config, '$.relationships') ELSE '[]' END) AS relationship
            WHERE CASE WHEN relationship.type = 'object' THEN
              json_extract(relationship.value, '$.relationshipType') = 'dependency'
                AND lower(json_extract(relationship.value, '$.targetId'))
                  = lower(json_extract(NEW.package_config, '$.sourceIntuneAppId'))
              ELSE 0 END
          )
        ON CONFLICT (replacement_job_id, parent_app_id) DO NOTHING;
      END;
    `),
  },
  {
    version: 11,
    name: 'ensure pre-migration packaging jobs have both message columns',
    up: db => {
      addColumnIfMissing(db, 'packaging_jobs', 'status_message', 'TEXT');
      addColumnIfMissing(db, 'packaging_jobs', 'progress_message', 'TEXT');
    },
  },
  {
    version: 12,
    name: 'remember when an owner stopped tracking an upload',
    up: db => addColumnIfMissing(db, 'upload_history', 'removed_at', 'TEXT'),
  },
  {
    version: 13,
    name: 'advance interrupted split deployments with their sibling policy write',
    up: db => installPackagerPolicyTriggers(db, false),
  },
  {
    version: 14,
    name: 'remember which worker timeout paused an automatic update policy',
    up: db => db.exec(`
      CREATE TABLE auto_update_timeout_owners (
        policy_id TEXT PRIMARY KEY REFERENCES app_update_policies(id) ON DELETE CASCADE,
        history_id TEXT NOT NULL REFERENCES auto_update_history(id) ON DELETE CASCADE,
        packager_id TEXT NOT NULL,
        paused_by_timeout INTEGER NOT NULL
      );

      -- A settings save (including disabling an already paused policy)
      -- supersedes a timeout. Linking the same attempt's companion does not.
      CREATE TRIGGER expire_auto_update_timeout AFTER UPDATE ON app_update_policies
      WHEN EXISTS (SELECT 1 FROM auto_update_timeout_owners WHERE policy_id = OLD.id)
      BEGIN
        DELETE FROM auto_update_timeout_owners WHERE policy_id = OLD.id AND NOT EXISTS (
          SELECT 1 FROM auto_update_history h
          JOIN upload_history u ON u.id = json_extract(NEW.deployment_config, '$.updateOnlyCompanion.uploadHistoryId')
          JOIN packaging_jobs child ON child.id = u.packaging_job_id AND child.intune_app_id = u.intune_app_id
          WHERE h.id = auto_update_timeout_owners.history_id AND h.policy_id = OLD.id AND h.status = 'failed'
            AND child.user_id = OLD.user_id AND child.tenant_id = OLD.tenant_id AND child.winget_id = OLD.winget_id
            AND child.is_auto_update = 1 AND child.auto_update_policy_id = OLD.id AND child.version = h.to_version
            AND child.status = 'deployed' AND json_extract(child.package_config, '$.updateOnlyCompanion') = 1
            AND json_extract(child.package_config, '$.updateOnlyCompanionOf') = h.packaging_job_id
            AND child.intune_app_id = json_extract(NEW.deployment_config, '$.updateOnlyCompanion.currentIntuneAppId')
            AND u.id IS NOT json_extract(OLD.deployment_config, '$.updateOnlyCompanion.uploadHistoryId')
            AND json_remove(NEW.deployment_config, '$.updateOnlyCompanion') IS json_remove(OLD.deployment_config, '$.updateOnlyCompanion')
            AND NEW.is_enabled IS OLD.is_enabled AND NEW.policy_type IS OLD.policy_type
            AND NEW.pinned_version IS OLD.pinned_version AND NEW.auto_update_scope IS OLD.auto_update_scope
            AND NEW.consecutive_failures IS OLD.consecutive_failures AND NEW.last_auto_update_at IS OLD.last_auto_update_at
            AND NEW.last_auto_update_version IS OLD.last_auto_update_version
            AND NEW.original_upload_history_id IS OLD.original_upload_history_id
        );
      END;

      CREATE TRIGGER replace_auto_update_timeout AFTER INSERT ON auto_update_history
      BEGIN
        DELETE FROM auto_update_timeout_owners WHERE policy_id = NEW.policy_id;
      END;
    `),
  },
  {
    version: 15,
    name: 'order local policy checkpoints by deployment, independently of retry order',
    up: db => {
      addColumnIfMissing(db, 'packaging_jobs', 'packager_policy_order', 'INTEGER');
      db.exec(`
        CREATE INDEX packager_policy_order_idx ON packaging_jobs(packager_policy_order)
          WHERE packager_policy_order IS NOT NULL;
        CREATE TRIGGER order_packager_policy AFTER UPDATE OF status ON packaging_jobs
        WHEN NEW.status = 'deployed' AND OLD.status IS NOT NEW.status
          AND (NEW.packager_id IS NOT NULL OR NEW.callback_run_id IS NOT NULL) AND NEW.intune_app_id IS NOT NULL
          AND NEW.packager_policy_order IS NULL
          AND json_extract(NEW.package_config, '$.localConfigurationRepair') IS NOT 1
        BEGIN
          -- Refresh manual and unknown snapshots. A known automatic snapshot
          -- may predate a settings save, so only tracking may advance it.
          UPDATE packaging_jobs SET
            packager_policy_order = (
              SELECT coalesce(max(packager_policy_order), 0) + 1 FROM packaging_jobs WHERE packager_policy_order IS NOT NULL
            ),
            package_config = CASE
              WHEN json_extract(NEW.package_config, '$.pendingPackagerPolicy') = 'unknown'
                OR (NEW.is_auto_update IS NOT 1 AND json_extract(NEW.package_config, '$.pendingPackagerPolicy') <> 'history')
              THEN json_set(NEW.package_config, '$.pendingPackagerPolicy', coalesce((
                SELECT id || ':' || updated_at FROM app_update_policies
                WHERE user_id = NEW.user_id AND tenant_id = NEW.tenant_id AND winget_id = NEW.winget_id
              ), 'absent'))
              ELSE NEW.package_config END
          WHERE id = NEW.id;
        END;

        -- The scheduler records a claim or admission without changing settings.
        -- A disable or a scope change must still invalidate the checkpoint.
        CREATE TRIGGER advance_manual_on_admission AFTER UPDATE OF last_auto_update_at ON app_update_policies
        WHEN (NEW.last_auto_update_at IS NOT OLD.last_auto_update_at OR NEW.last_auto_update_version IS NOT OLD.last_auto_update_version)
          AND NEW.policy_type IS OLD.policy_type AND NEW.is_enabled IS OLD.is_enabled
          AND NEW.deployment_config IS OLD.deployment_config AND NEW.pinned_version IS OLD.pinned_version
          AND NEW.auto_update_scope IS OLD.auto_update_scope AND NEW.original_upload_history_id IS OLD.original_upload_history_id
        BEGIN
          UPDATE packaging_jobs SET package_config = json_set(package_config, '$.pendingPackagerPolicy',
            substr(json_extract(package_config, '$.pendingPackagerPolicy'), 1,
              length(json_extract(package_config, '$.pendingPackagerPolicy')) - length(OLD.id || ':' || OLD.updated_at))
            || NEW.id || ':' || NEW.updated_at)
          WHERE status = 'deployed' AND is_auto_update IS NOT 1 AND user_id = NEW.user_id
            AND tenant_id = NEW.tenant_id AND winget_id = NEW.winget_id
            AND (json_extract(package_config, '$.pendingPackagerPolicy') = OLD.id || ':' || OLD.updated_at
              OR json_extract(package_config, '$.pendingPackagerPolicy') GLOB ('saving:[0-9]*:' || OLD.id || ':' || OLD.updated_at));
        END;

        -- A delayed choice may change the settings, but cannot move the
        -- standard link behind a newer successful automatic deployment.
        CREATE TRIGGER retain_newer_packager_upload AFTER UPDATE OF original_upload_history_id ON app_update_policies
        WHEN NEW.original_upload_history_id IS NOT OLD.original_upload_history_id AND EXISTS (
          SELECT 1 FROM upload_history prior JOIN packaging_jobs newer ON newer.id = prior.packaging_job_id
          JOIN upload_history incoming ON incoming.id = NEW.original_upload_history_id
          JOIN packaging_jobs older ON older.id = incoming.packaging_job_id
          WHERE prior.id = OLD.original_upload_history_id AND prior.removed_at IS NULL
            AND newer.user_id = NEW.user_id AND newer.tenant_id = NEW.tenant_id AND newer.winget_id = NEW.winget_id
            AND ((newer.is_auto_update = 1 AND newer.auto_update_policy_id = NEW.id)
              OR (older.is_auto_update = 1 AND older.auto_update_policy_id = NEW.id))
            AND newer.packager_policy_order > older.packager_policy_order
            AND json_extract(older.package_config, '$.pendingPackagerPolicy') GLOB 'saving:[0-9]*'
        )
        BEGIN
          UPDATE app_update_policies SET original_upload_history_id = OLD.original_upload_history_id WHERE id = NEW.id;
        END;
        DROP TRIGGER IF EXISTS advance_packager_pair_INSERT;
        DROP TRIGGER IF EXISTS advance_packager_pair_UPDATE;
      `);
      installPackagerPolicyTriggers(db, true);
    },
  },
];

export function getSqliteSchemaVersion(db: BetterSqlite3.Database): number {
  const value = db.pragma('user_version', { simple: true });
  return typeof value === 'number' ? value : 0;
}

/**
 * Apply every migration newer than the database's recorded version. Each
 * migration and its version bump share one transaction, so a failure leaves the
 * database on its previous version.
 */
export function runSqliteMigrations(db: BetterSqlite3.Database): void {
  const currentVersion = getSqliteSchemaVersion(db);
  const pending = MIGRATIONS.filter((migration) => migration.version > currentVersion).sort(
    (a, b) => a.version - b.version
  );

  for (const migration of pending) {
    db.transaction(() => {
      migration.up(db);
      db.pragma(`user_version = ${migration.version}`);
    })();
  }
}
