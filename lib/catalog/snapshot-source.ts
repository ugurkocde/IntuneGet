import { packageColumns, resolveDeployedPackages, type PackageRow } from './deployed-packages';
import { enrichRelease, type ReleaseMetadata, type FileReputation } from './release-enrichment';
import { normalizeStoredInstallers } from './stored-installers';
import type { CatalogRelease, ReleaseHistoryFilters, ReleaseHistoryResult } from './release-history';
/**
 * SQLite-snapshot-backed CatalogSource (self-hosted / Supabase-less mode).
 *
 * Answers every CatalogSource method by querying the downloaded, verified
 * catalog snapshot (see snapshot-store.ts) instead of Supabase. Each method
 * mirrors the return shape and degradation behavior of SupabaseCatalogSource:
 * when the snapshot is unavailable, methods that return `{ data, error }`
 * surface the error, and methods that return null/[]/undefined degrade to
 * their empty value rather than throwing.
 *
 * Native dependencies (node:fs, better-sqlite3) are only reachable through
 * snapshot-store.ts, which is lazy-loaded by the catalog selector so nothing
 * here is pulled into Supabase-mode or edge bundles.
 */

import type BetterSqlite3 from 'better-sqlite3';
import { getSnapshotDb, SnapshotUnavailableError } from './snapshot-store';
import { registerDatabaseError } from '@/lib/db/error-log';
import { getLocaleDisplay } from '@/lib/locale-utils';
import type { LocaleVariant } from '@/types/winget';
import type { CuratedAppMatch } from '@/lib/app-mappings';
import type { InstallationSnapshot } from '@/lib/winget-api';
import type {
  QaCandidateStatusRow,
  QaChanges,
  QaDetectionRule,
  QaEffectiveConfiguration,
  QaEnvironment,
  QaPhaseResults,
  QaResultRow,
  QaStatusRow,
} from '@/types/qa';
import type {
  CatalogSource,
  CategoryCount,
  CuratedAppRpcRow,
  CuratedAppWithDetails,
  OnCatalogUnavailable,
  PopularCuratedAppRow,
  PopularPackagesResult,
  SccmCuratedAppRow,
  SccmMappingQuery,
  SccmMappingResult,
  SearchSort,
  VersionInstallerInfo,
  WingetIdLatestVersion,
} from './types';

type DB = BetterSqlite3.Database;

function readSnapshotInstallers(value: string | null): { installers: unknown[] | null } | null {
  try {
    // SQLite encodes every JSONB value once, including legacy JSONB strings.
    return { installers: normalizeStoredInstallers(value !== null ? JSON.parse(value) : null) };
  } catch {
    return null;
  }
}

const qaTableAvailability = new WeakMap<object, boolean>();
const REQUIRED_QA_COLUMNS = [
  'test_level',
  'package_profile_sha256',
  'psadt_version',
  'package_content_sha256',
] as const;

export function hasCompatibleQaResultsTable(db: DB): boolean {
  const cached = qaTableAvailability.get(db);
  if (cached !== undefined) return cached;

  const columns = db.prepare('PRAGMA table_info(qa_results)').all() as Array<{ name: string }>;
  const names = new Set(columns.map((column) => column.name));
  const available = REQUIRED_QA_COLUMNS.every((column) => names.has(column));
  qaTableAvailability.set(db, available);
  return available;
}

function parseJson<T>(value: string | null): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

/**
 * Run a snapshot query, degrading gracefully when the snapshot is unavailable.
 * `onUnavailable` provides the per-method empty value so each method matches
 * the corresponding SupabaseCatalogSource degradation semantics.
 */
async function withDb<T>(
  run: (db: DB) => T,
  onUnavailable: () => T
): Promise<T> {
  try {
    let db: DB;
    try {
      db = await getSnapshotDb();
    } catch (err) {
      if (err instanceof SnapshotUnavailableError) {
        return onUnavailable();
      }
      throw err;
    }
    return run(db);
  } catch (err) {
    if (err instanceof Error && 'code' in err && typeof err.code === 'string' && err.code.startsWith('SQLITE_')) {
      registerDatabaseError(err, 'Catalog snapshot', err.code);
    }
    throw err;
  }
}

/** Columns selected for the RPC-row mapping (curated_apps). */
interface CuratedAppDbRow {
  id: number;
  winget_id: string;
  name: string;
  publisher: string;
  latest_version: string | null;
  description: string | null;
  homepage: string | null;
  category: string | null;
  tags: string | null;
  icon_path: string | null;
  popularity_rank: number | null;
  app_source: string | null;
  store_package_id: string | null;
}

function parseTags(tags: string | null): string[] | null {
  if (!tags) return null;
  try {
    const parsed = JSON.parse(tags);
    return Array.isArray(parsed) ? (parsed as string[]) : null;
  } catch {
    return null;
  }
}

function toRpcRow(r: CuratedAppDbRow): CuratedAppRpcRow {
  return {
    id: r.id,
    winget_id: r.winget_id,
    name: r.name,
    publisher: r.publisher,
    latest_version: r.latest_version ?? '',
    description: r.description,
    homepage: r.homepage,
    category: r.category,
    tags: parseTags(r.tags),
    icon_path: r.icon_path,
    popularity_rank: r.popularity_rank,
    // installer_type is not carried in the curated_apps snapshot table.
    installer_type: null,
    app_source: r.app_source,
    store_package_id: r.store_package_id,
  };
}

function toPopularRow(r: CuratedAppDbRow): PopularCuratedAppRow {
  return {
    id: r.id,
    winget_id: r.winget_id,
    name: r.name,
    publisher: r.publisher,
    latest_version: r.latest_version ?? '',
    description: r.description,
    homepage: r.homepage,
    category: r.category,
    tags: parseTags(r.tags),
    icon_path: r.icon_path,
    popularity_rank: r.popularity_rank,
    app_source: r.app_source,
    store_package_id: r.store_package_id,
  };
}

const CURATED_RPC_COLUMNS =
  'id, winget_id, name, publisher, latest_version, description, homepage, category, tags, icon_path, popularity_rank, app_source, store_package_id';

/**
 * Build a safe FTS5 MATCH expression from user input. Splits into terms,
 * strips FTS5 special characters, quotes each term, and joins with spaces
 * (implicit AND). Returns null when no usable term remains (caller falls back
 * to ILIKE). Never passes raw user input to MATCH.
 */
function buildFtsMatch(query: string): string | null {
  const terms = query
    .split(/\s+/)
    .map((t) => t.replace(/["*^():\-+]/g, '').trim())
    .filter((t) => t.length > 0);
  if (terms.length === 0) return null;
  return terms.map((t) => `"${t}"`).join(' ');
}

export class SnapshotCatalogSource implements CatalogSource {
  async countReleaseHistory(filters: ReleaseHistoryFilters): Promise<number> {
    // Local sqlite enrichment of one page is cheap, so reuse the full query.
    return (await this.getReleaseHistory(filters)).total;
  }

  async getReleaseHistory(filters: ReleaseHistoryFilters): Promise<ReleaseHistoryResult> {
    return withDb((db) => {
      // Older snapshots remain readable; release dates were not exported then.
      const columns = db.prepare('PRAGMA table_info(version_history)').all() as { name: string }[];
      const releaseDate = columns.some(c => c.name === 'release_date') ? 'v.release_date' : 'NULL';
      const history = `WITH history AS (
        SELECT v.winget_id, c.name, c.publisher, v.version, ${releaseDate} AS release_date,
          v.created_at AS detected_at,
          lag(v.version) OVER (PARTITION BY v.winget_id ORDER BY v.created_at, v.version) AS previous_version
        FROM version_history v JOIN curated_apps c USING (winget_id)
        WHERE (@app = '' OR lower(v.winget_id) = lower(@app)) AND coalesce(c.is_locale_variant, 0) = 0 AND v.created_at IS NOT NULL
      )`;
      const where = ` WHERE (@month = '' OR substr(detected_at, 1, 7) = @month)
        AND (@from = '' OR detected_at >= @from)
        AND (@to = '' OR substr(detected_at, 1, 10) <= @to)
        AND (@architecture = '' OR EXISTS (SELECT 1 FROM version_history av, json_each(CASE WHEN json_valid(av.installers) THEN av.installers ELSE '[]' END) ai WHERE av.winget_id = history.winget_id AND av.version = history.version AND lower(json_extract(ai.value, '$.Architecture')) = @architecture))
        AND (@query = '' OR instr(lower(name || ' ' || coalesce(publisher, '') || ' ' || winget_id), lower(@query)) > 0)
        AND (@kind = 'all' OR (@kind = 'first' AND previous_version IS NULL) OR (@kind = 'updated' AND previous_version IS NOT NULL))`;
      const params = { month: filters.month, query: filters.query, kind: filters.kind, app: filters.app ?? "", from: filters.from ?? "", to: filters.to ?? "", architecture: filters.architecture ?? "" };
      const rows = db.prepare(`${history} SELECT * FROM history ${where} ORDER BY detected_at DESC, winget_id, version DESC LIMIT 40 OFFSET @offset`)
        .all({ ...params, offset: (filters.page - 1) * 40 }) as CatalogRelease[];
      const stats = db.prepare(`${history} SELECT count(*) AS total, count(DISTINCT winget_id) AS apps,
        coalesce(sum(previous_version IS NULL), 0) AS firstTracked FROM history ${where}`).get(params) as { total: number; apps: number; firstTracked: number };
      const months = db.prepare(`${history} SELECT DISTINCT substr(detected_at, 1, 7) AS month FROM history ORDER BY month DESC`).all({app: filters.app ?? ''}) as { month: string }[];
      const coverage = db.prepare(`${history} SELECT min(detected_at) AS start FROM history`).get({app: filters.app ?? ''}) as { start: string | null };
      const notesColumn = columns.some(c => c.name === 'release_notes_url') ? 'release_notes_url' : 'NULL AS release_notes_url';
      const metadataQuery = db.prepare(`SELECT winget_id, version, installer_sha256, installers, ${notesColumn} FROM version_history WHERE winget_id = ? AND version = ?`);
      const reputationExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'catalog_file_reputation'").get();
      const reputationQuery = reputationExists ? db.prepare('SELECT * FROM catalog_file_reputation WHERE sha256 = ?') : null;
      const qaColumns = db.prepare('PRAGMA table_info(qa_results)').all() as {name: string}[];
      const legacyQuery = qaColumns.some(c => c.name === 'virustotal_status') ? db.prepare("SELECT lower(installer_sha256) AS sha256, 'found' AS status, virustotal_malicious AS malicious, virustotal_suspicious AS suspicious, virustotal_total_engines AS total_engines, virustotal_scanned_at_utc AS analyzed_at FROM qa_results WHERE lower(installer_sha256) = ? AND virustotal_status IN ('clean', 'flagged', 'suspicious') ORDER BY virustotal_scanned_at_utc DESC LIMIT 1") : null;
      const enriched = rows.map(row => {
        const metadata = metadataQuery.get(row.winget_id, row.version) as ReleaseMetadata | undefined;
        const hash = enrichRelease(row, metadata ? [metadata] : [], [], Date.now(), filters.architecture).virusTotal?.hash ?? '';
        const reputation = (reputationQuery ?? legacyQuery)?.get(hash) as FileReputation | undefined;
        return enrichRelease(row, metadata ? [metadata] : [], reputation ? [reputation] : [], Date.now(), filters.architecture);
      });
      return { rows: enriched, ...stats, months: months.map(m => m.month), coverageStart: coverage.start, sync: null };
    }, () => { throw new Error('Catalog snapshot unavailable'); });
  }

  // ---------------------------------------------------------------------------
  // search / discovery
  // ---------------------------------------------------------------------------

  async searchApps(
    query: string,
    opts: { limit: number; category?: string | null; sort?: SearchSort }
  ): Promise<{ data: CuratedAppRpcRow[] | null; error: { message: string } | null }> {
    return withDb<{ data: CuratedAppRpcRow[] | null; error: { message: string } | null }>(
      (db) => {
        const category = opts.category || null;
        const limit = opts.limit;
        const ftsMatch = buildFtsMatch(query);

        const categoryClause = category ? 'AND ca.category = @category' : '';
        const params: Record<string, unknown> = {
          q: query,
          limit,
          ...(category ? { category } : {}),
        };

        let rows: CuratedAppDbRow[] = [];

        if (ftsMatch) {
          // FTS path: relevance bucket, then bm25, then popularity (nulls last).
          const ftsSql = `
            SELECT ${CURATED_RPC_COLUMNS.split(', ').map((c) => `ca.${c}`).join(', ')}
            FROM curated_fts f
            JOIN curated_apps ca ON ca.id = f.rowid
            WHERE curated_fts MATCH @match
              AND ca.is_verified = 1
              AND ca.latest_version IS NOT NULL
              AND ca.is_locale_variant = 0
              ${categoryClause}
            ORDER BY
              CASE
                WHEN lower(ca.name) = lower(@q) OR lower(ca.winget_id) = lower(@q) OR ca.winget_id LIKE '%.' || @q THEN 0
                WHEN lower(ca.name) LIKE lower(@q) || '%' OR ca.winget_id LIKE '%.' || @q || '%' THEN 1
                ELSE 2
              END,
              -- Weight name matches highest, then publisher/tags, then
              -- description. Mirrors the weighted tsvector the Postgres catalog
              -- uses, so a name hit beats an incidental description hit. Column
              -- order matches the curated_fts(name, publisher, description, tags)
              -- definition; lower bm25 = better.
              bm25(curated_fts, 10.0, 4.0, 1.0, 2.0) ASC,
              ca.popularity_rank IS NULL,
              ca.popularity_rank ASC
            LIMIT @limit
          `;
          rows = db
            .prepare(ftsSql)
            .all({ ...params, match: ftsMatch }) as CuratedAppDbRow[];
        }

        // ILIKE fallback when FTS returns nothing (or was skipped).
        if (rows.length === 0) {
          const fallbackSql = `
            SELECT ${CURATED_RPC_COLUMNS}
            FROM curated_apps ca
            WHERE ca.is_verified = 1
              AND ca.latest_version IS NOT NULL
              AND ca.is_locale_variant = 0
              ${categoryClause}
              AND (
                ca.name LIKE '%' || @q || '%'
                OR ca.publisher LIKE '%' || @q || '%'
                OR ca.winget_id LIKE '%' || @q || '%'
                OR ca.description LIKE '%' || @q || '%'
              )
            ORDER BY
              CASE
                WHEN lower(ca.name) = lower(@q) OR lower(ca.winget_id) = lower(@q) OR ca.winget_id LIKE '%.' || @q THEN 1
                WHEN lower(ca.name) LIKE lower(@q) || '%' THEN 2
                WHEN ca.winget_id LIKE '%.' || @q || '%' OR ca.name LIKE '%' || @q || '%' THEN 3
                ELSE 4
              END,
              ca.popularity_rank IS NULL,
              ca.popularity_rank ASC
            LIMIT @limit
          `;
          // The fallback selects ca.* columns without the join alias on FTS;
          // re-key params so prepared statement names resolve.
          rows = db.prepare(fallbackSql).all(params) as CuratedAppDbRow[];
        }

        return { data: rows.map(toRpcRow), error: null };
      },
      () => ({ data: null, error: { message: 'Catalog snapshot is not available' } })
    );
  }

  async getPopularApps(opts: {
    limit: number;
    offset: number;
    category?: string | null;
    sort: SearchSort;
    verifiedOnly?: boolean;
    skipCount?: boolean;
  }): Promise<PopularPackagesResult | null> {
    return withDb(
      (db) => {
        const { limit, offset, category, sort, verifiedOnly = true } = opts;
        const categoryClause = category ? 'AND category = @category COLLATE NOCASE' : '';
        const verifiedClause = verifiedOnly ? 'AND is_verified = 1' : '';
        const baseParams: Record<string, unknown> = category ? { category } : {};

        const countRow = opts.skipCount ? null : db
          .prepare(
            `SELECT COUNT(*) AS c FROM curated_apps
             WHERE latest_version IS NOT NULL AND is_locale_variant = 0 ${verifiedClause} ${categoryClause}`
          )
          .get(baseParams) as { c: number };

        let orderBy: string;
        switch (sort) {
          case 'name':
            orderBy = 'name ASC';
            break;
          case 'newest':
            orderBy = 'created_at DESC';
            break;
          case 'popular':
          default:
            orderBy = 'popularity_rank IS NULL, popularity_rank ASC, name ASC';
            break;
        }

        const rows = db
          .prepare(
            `SELECT ${CURATED_RPC_COLUMNS}
             FROM curated_apps
             WHERE latest_version IS NOT NULL AND is_locale_variant = 0 ${verifiedClause} ${categoryClause}
             ORDER BY ${orderBy}
             LIMIT @limit OFFSET @offset`
          )
          .all({ ...baseParams, limit, offset }) as CuratedAppDbRow[];

        return {
          data: rows.map(toPopularRow),
          total: countRow?.c || 0,
        };
      },
      () => null
    );
  }

  async getPopularPackages(
    limit: number,
    category?: string | null
  ): Promise<{ data: CuratedAppRpcRow[] | null; error: { message: string } | null }> {
    return withDb<{ data: CuratedAppRpcRow[] | null; error: { message: string } | null }>(
      (db) => {
        const cat = category || null;
        const categoryClause = cat ? 'AND category = @category' : '';
        const params: Record<string, unknown> = cat ? { category: cat, limit } : { limit };

        const rows = db
          .prepare(
            `SELECT ${CURATED_RPC_COLUMNS}
             FROM curated_apps
             WHERE is_verified = 1 AND latest_version IS NOT NULL AND is_locale_variant = 0 ${categoryClause}
             ORDER BY popularity_rank IS NULL, popularity_rank ASC, name ASC
             LIMIT @limit`
          )
          .all(params) as CuratedAppDbRow[];

        return { data: rows.map(toRpcRow), error: null };
      },
      () => ({ data: null, error: { message: 'Catalog snapshot is not available' } })
    );
  }

  async getCategories(): Promise<CategoryCount[]> {
    return withDb(
      (db) => {
        const rows = db
          .prepare(
            `SELECT category, COUNT(*) AS count
             FROM curated_apps
             WHERE is_verified = 1 AND latest_version IS NOT NULL AND category IS NOT NULL
             GROUP BY category`
          )
          .all() as { category: string; count: number }[];

        return rows.map((r) => ({ category: r.category, count: r.count }));
      },
      () => []
    );
  }

  async getVerifiedAppIds(
    limit?: number
  ): Promise<{ winget_id: string; updated_at?: string | null }[]> {
    return withDb(
      (db) => {
        const limitClause = limit === undefined ? '' : 'LIMIT @limit';
        // The snapshot schema has no updated_at; created_at is the closest
        // last-changed signal it carries.
        return db
          .prepare(
            `SELECT winget_id, created_at AS updated_at FROM curated_apps
             WHERE is_verified = 1 AND is_locale_variant = 0 AND latest_version IS NOT NULL
             ORDER BY popularity_rank IS NULL, popularity_rank ASC, winget_id ASC
             ${limitClause}`
          )
          .all(limit === undefined ? {} : { limit }) as {
          winget_id: string;
          updated_at: string | null;
        }[];
      },
      () => []
    );
  }

  async getCategoryCount(opts: { verifiedOnly: boolean }): Promise<number | null> {
    return withDb(
      (db) => {
        const where = opts.verifiedOnly
          ? 'WHERE is_verified = 1 AND latest_version IS NOT NULL'
          : 'WHERE latest_version IS NOT NULL';
        const row = db
          .prepare(`SELECT COUNT(*) AS c FROM curated_apps ${where}`)
          .get() as { c: number };
        return row.c ?? null;
      },
      () => null
    );
  }

  // ---------------------------------------------------------------------------
  // app detail
  // ---------------------------------------------------------------------------

  async getAppByWingetId(wingetId: string, options: { presentationOnly?: boolean } = {}): Promise<CuratedAppWithDetails | null> {
    return withDb(
      (db) => {
        const app = db
          .prepare(`SELECT * FROM curated_apps WHERE winget_id = ?`)
          .get(wingetId) as Record<string, unknown> | undefined;

        if (!app) {
          return null;
        }

        const versionRows = db
          .prepare(
            `SELECT version FROM version_history WHERE winget_id = ? ORDER BY created_at DESC${options.presentationOnly ? " LIMIT 10" : ""}`
          )
          .all(wingetId) as { version: string }[];
        const versions = versionRows.map((v) => v.version);

        // tags are stored as a JSON string; restore the array to match the
        // Supabase row shape (CuratedAppFullRow.tags is string[] | null).
        const tags = parseTags((app.tags as string | null) ?? null);
        const isLocaleVariant = Boolean(app.is_locale_variant);

        let localeVariants: LocaleVariant[] | undefined;
        if (!isLocaleVariant && !options.presentationOnly) {
          const variantRows = db
            .prepare(
              `SELECT winget_id, locale_code, latest_version
               FROM curated_apps
               WHERE parent_winget_id = ?`
            )
            .all(wingetId) as {
            winget_id: string;
            locale_code: string | null;
            latest_version: string | null;
          }[];

          if (variantRows.length > 0) {
            localeVariants = variantRows.map((v) => {
              const display = getLocaleDisplay(v.locale_code || '');
              return {
                wingetId: v.winget_id,
                localeCode: v.locale_code || '',
                localeName: display.name,
                countryFlag: display.flag,
                version: v.latest_version || undefined,
              };
            });
          }
        }

        return {
          app: {
            ...app,
            tags,
            is_locale_variant: isLocaleVariant,
            has_icon: Boolean(app.has_icon),
            is_verified: Boolean(app.is_verified),
          } as unknown as CuratedAppWithDetails['app'],
          versions,
          localeVariants,
        };
      },
      () => null
    );
  }

  async getVersions(wingetId: string): Promise<string[]> {
    return withDb(
      (db) => {
        const rows = db
          .prepare(
            `SELECT version FROM version_history WHERE winget_id = ? ORDER BY created_at DESC`
          )
          .all(wingetId) as { version: string }[];
        return rows.map((v) => v.version);
      },
      () => []
    );
  }

  async getVersionInstallerInfo(
    wingetId: string,
    version: string
  ): Promise<VersionInstallerInfo | null> {
    return withDb(
      (db) => {
        const row = db
          .prepare(
            `SELECT installer_url, installer_sha256, installer_type, installer_scope, silent_args, installers
             FROM version_history
             WHERE winget_id = ? AND version = ?`
          )
          .get(wingetId, version) as
          | {
              installer_url: string | null;
              installer_sha256: string | null;
              installer_type: string | null;
              installer_scope: string | null;
              silent_args: string | null;
              installers: string | null;
            }
          | undefined;

        if (!row) return null;
        const metadata = readSnapshotInstallers(row.installers);
        if (!metadata) return null;
        return {
          installer_url: row.installer_url,
          installer_sha256: row.installer_sha256,
          installer_type: row.installer_type,
          installer_scope: row.installer_scope,
          silent_args: row.silent_args,
          installers: metadata.installers,
        };
      },
      () => null
    );
  }

  async getLatestVersionInstallerInfo(
    wingetId: string,
    version: string
  ): Promise<VersionInstallerInfo | null> {
    return withDb(
      (db) => {
        const row = db
          .prepare(
            `SELECT installer_url, installer_sha256, installer_type, installer_scope, silent_args, installers
             FROM version_history
             WHERE winget_id = ? AND version = ?
             ORDER BY created_at DESC
             LIMIT 1`
          )
          .get(wingetId, version) as
          | {
              installer_url: string | null;
              installer_sha256: string | null;
              installer_type: string | null;
              installer_scope: string | null;
              silent_args: string | null;
              installers: string | null;
            }
          | undefined;

        if (!row) return null;
        const metadata = readSnapshotInstallers(row.installers);
        if (!metadata) return null;
        return {
          installer_url: row.installer_url,
          installer_sha256: row.installer_sha256,
          installer_type: row.installer_type,
          installer_scope: row.installer_scope,
          silent_args: row.silent_args,
          installers: metadata.installers,
        };
      },
      () => null
    );
  }

  async getInstallationChangelog(
    _wingetId: string,
    _version?: string
  ): Promise<InstallationSnapshot | null> {
    // installation_snapshots is operational data, not catalog data, so it is
    // not shipped in the snapshot. There is nothing to return in sqlite mode.
    return null;
  }

  async getQaStatuses(ids: string[]): Promise<QaStatusRow[]> {
    return withDb(
      (db) => {
        if (ids.length === 0 || !hasCompatibleQaResultsTable(db)) return [];
        const placeholders = ids.map(() => '?').join(', ');
        const columns = db.prepare('PRAGMA table_info(qa_results)').all() as Array<{ name: string }>;
        const hasBlocked = columns.some(column => column.name === 'deployment_blocked');
        const hasMalicious = columns.some(column => column.name === 'virustotal_malicious');
        return db
          .prepare(
            `SELECT winget_id, outcome, tested_version, architecture, tested_at_utc,
                    test_level, package_profile_sha256, installer_sha256${hasBlocked ? ', deployment_blocked' : ''}
                    ${hasMalicious ? ', virustotal_malicious' : ''}
             FROM qa_results
             WHERE test_level = 'psadt-package' AND winget_id IN (${placeholders})`
          )
          .all(...ids).map(value => {
            const row = value as Omit<QaStatusRow, 'deployment_blocked'> & { deployment_blocked?: number };
            return { ...row, deployment_blocked: hasBlocked ? row.deployment_blocked === 1 : undefined };
          }) as QaStatusRow[];
      },
      () => []
    );
  }

  async getQaResult(
    wingetId: string,
    packageProfileSha256?: string
  ): Promise<QaResultRow | null> {
    return withDb(
      (db) => {
        if (!hasCompatibleQaResultsTable(db)) return null;
        const sql = packageProfileSha256
          ? "SELECT * FROM qa_results WHERE winget_id = ? AND test_level = 'psadt-package' AND package_profile_sha256 = ? LIMIT 1"
          : "SELECT * FROM qa_results WHERE winget_id = ? AND test_level = 'psadt-package' LIMIT 1";
        const row = db
          .prepare(sql)
          .get(...(packageProfileSha256 ? [wingetId, packageProfileSha256.toUpperCase()] : [wingetId])) as
          | (Omit<QaResultRow, 'detection' | 'phase_results' | 'changes' | 'environment' | 'effective_configuration'> & {
              detection: string;
              phase_results: string;
              changes: string | null;
              environment: string | null;
              effective_configuration: string | null;
            })
          | undefined;

        if (!row) return null;
        const detection = parseJson<QaDetectionRule>(row.detection);
        const phaseResults = parseJson<QaPhaseResults>(row.phase_results);
        if (!detection || !phaseResults) return null;

        return {
          ...row,
          deployment_blocked: row.deployment_blocked === undefined ? undefined : Number(row.deployment_blocked) === 1,
          detection,
          phase_results: phaseResults,
          changes: parseJson<QaChanges>(row.changes),
          environment: parseJson<QaEnvironment>(row.environment),
          effective_configuration: parseJson<QaEffectiveConfiguration>(row.effective_configuration),
        };
      },
      () => null
    );
  }

  async getQaCandidateStatuses(_ids: string[]): Promise<QaCandidateStatusRow[]> {
    // Candidate state is operational and intentionally absent from snapshots.
    return [];
  }

  // ---------------------------------------------------------------------------
  // update detection
  // ---------------------------------------------------------------------------

  async getPackagesByWingetIds(ids: string[]) {
    const db = await getSnapshotDb();
    return resolveDeployedPackages(ids, async batch => {
      const placeholders = batch.map(() => '?').join(',');
      const rows = db.prepare(`SELECT ${packageColumns} FROM curated_apps WHERE winget_id IN (${placeholders})`)
        .all(...batch) as (Omit<PackageRow, 'tags' | 'is_verified' | 'is_locale_variant'> & {
          tags: string | null; is_verified: number; is_locale_variant: number | null;
        })[];
      return rows.map(row => ({
        ...row, tags: parseTags(row.tags), is_verified: row.is_verified === 1,
        is_locale_variant: row.is_locale_variant === 1,
      }));
    });
  }

  async getAppsByWingetIds(ids: string[], onUnavailable?: OnCatalogUnavailable): Promise<WingetIdLatestVersion[]> {
    return withDb(
      (db) => {
        if (ids.length === 0) return [];
        const placeholders = ids.map(() => '?').join(', ');
        const rows = db
          .prepare(
            `SELECT winget_id, latest_version FROM curated_apps WHERE winget_id IN (${placeholders})`
          )
          .all(...ids) as WingetIdLatestVersion[];
        return rows;
      },
      () => {
        onUnavailable?.('WinGet');
        return [];
      }
    );
  }

  async getAllLatestVersions(): Promise<WingetIdLatestVersion[]> {
    return withDb(
      (db) => {
        const rows = db
          .prepare(
            `SELECT winget_id, latest_version FROM curated_apps WHERE latest_version IS NOT NULL`
          )
          .all() as WingetIdLatestVersion[];
        return rows;
      },
      () => []
    );
  }

  // ---------------------------------------------------------------------------
  // small metadata lookups
  // ---------------------------------------------------------------------------

  async getAppNamePublisher(
    wingetId: string
  ): Promise<{ name: string; publisher: string | null } | null> {
    return withDb(
      (db) => {
        const row = db
          .prepare(`SELECT name, publisher FROM curated_apps WHERE winget_id = ?`)
          .get(wingetId) as { name: string; publisher: string | null } | undefined;
        return row ?? null;
      },
      () => null
    );
  }

  async getAppForInstaller(wingetId: string): Promise<{
    winget_id: string;
    name: string;
    latest_version: string | null;
  } | null> {
    return withDb(
      (db) => {
        const row = db
          .prepare(
            `SELECT winget_id, name, latest_version FROM curated_apps WHERE winget_id = ?`
          )
          .get(wingetId) as
          | { winget_id: string; name: string; latest_version: string | null }
          | undefined;
        return row ?? null;
      },
      () => null
    );
  }

  async getSccmCuratedApp(wingetId: string): Promise<SccmCuratedAppRow | null> {
    return withDb(
      (db) => {
        const row = db
          .prepare(
            `SELECT winget_id, name, publisher, latest_version, description, homepage, license, tags, category, icon_path
             FROM curated_apps WHERE winget_id = ?`
          )
          .get(wingetId) as
          | (Omit<SccmCuratedAppRow, 'tags'> & { tags: string | null })
          | undefined;

        if (!row) return null;
        return { ...row, tags: parseTags(row.tags) };
      },
      () => null
    );
  }

  async getAppDescription(wingetId: string): Promise<string | undefined> {
    return withDb(
      (db) => {
        const row = db
          .prepare(`SELECT description FROM curated_apps WHERE winget_id = ? LIMIT 1`)
          .get(wingetId) as { description: string | null } | undefined;
        if (!row?.description || typeof row.description !== 'string') {
          return undefined;
        }
        return row.description;
      },
      () => undefined
    );
  }

  // ---------------------------------------------------------------------------
  // matching
  // ---------------------------------------------------------------------------

  async searchCuratedAppsForMatching(term: string): Promise<CuratedAppMatch[]> {
    if (!term || term.length < 2) {
      return [];
    }
    const normalizedSearch = term.toLowerCase().trim();

    return withDb(
      (db) => {
        const rows = db
          .prepare(
            `SELECT winget_id, name, publisher, latest_version
             FROM curated_apps
             WHERE latest_version IS NOT NULL
               AND (
                 lower(name) LIKE '%' || @term || '%'
                 OR lower(publisher) LIKE '%' || @term || '%'
                 OR lower(winget_id) LIKE '%' || @term || '%'
               )
             ORDER BY popularity_rank IS NULL, popularity_rank ASC
             LIMIT 10`
          )
          .all({ term: normalizedSearch }) as {
          winget_id: string;
          name: string;
          publisher: string;
          latest_version: string | null;
        }[];

        return rows.map((app) => ({
          wingetId: app.winget_id,
          name: app.name,
          publisher: app.publisher,
          latestVersion: app.latest_version,
        }));
      },
      () => []
    );
  }

  async getSccmMapping(
    query: SccmMappingQuery,
    _tenantId: string
  ): Promise<SccmMappingResult | null> {
    return withDb(
      (db) => {
        const { displayNameNormalized, ciId, productCode } = query;

        const conditions = [
          'sccm_display_name_normalized = @displayNameNormalized',
          'sccm_ci_id = @ciId',
        ];
        const params: Record<string, unknown> = { displayNameNormalized, ciId };
        if (productCode) {
          conditions.push('sccm_product_code = @productCode');
          params.productCode = productCode;
        }

        const mapping = db
          .prepare(
            `SELECT id, winget_package_id, winget_package_name, confidence, is_verified, sccm_product_code
             FROM sccm_winget_mappings
             WHERE ${conditions.join(' OR ')}
             ORDER BY is_verified DESC
             LIMIT 1`
          )
          .get(params) as
          | {
              id: string;
              winget_package_id: string | null;
              winget_package_name: string | null;
              confidence: number | null;
              is_verified: number | null;
              sccm_product_code: string | null;
            }
          | undefined;

        // The snapshot only ships global mappings (no tenant_id column), so
        // there is no tenant-scope rejection to perform here.
        if (!mapping) return null;

        const wingetId = mapping.winget_package_id;
        if (!wingetId) return null;

        return {
          status: 'matched',
          wingetId,
          wingetName: mapping.winget_package_name || wingetId.split('.').pop() || wingetId,
          confidence: mapping.confidence ?? 1.0,
          partialMatches: [],
          matchedBy: mapping.sccm_product_code && productCode ? 'product_code' : 'mapping',
          mappingId: mapping.id,
        };
      },
      () => null
    );
  }

  // ---------------------------------------------------------------------------
  // existence checks
  // ---------------------------------------------------------------------------

  async appExists(wingetId: string): Promise<boolean> {
    return withDb(
      (db) => {
        const row = db
          .prepare(`SELECT id, winget_id FROM curated_apps WHERE winget_id = ?`)
          .get(wingetId);
        return Boolean(row);
      },
      () => false
    );
  }

  async appExistsCaseInsensitive(
    wingetId: string
  ): Promise<{ winget_id: string } | null> {
    return withDb(
      (db) => {
        const row = db
          .prepare(
            `SELECT id, winget_id FROM curated_apps WHERE winget_id = ? COLLATE NOCASE LIMIT 1`
          )
          .get(wingetId) as { winget_id: string } | undefined;
        return row ? { winget_id: row.winget_id } : null;
      },
      () => null
    );
  }

  async findSimilarVerifiedApps(
    term: string,
    limit: number
  ): Promise<{ winget_id: string; name: string }[]> {
    return withDb(
      (db) => {
        const rows = db
          .prepare(
            `SELECT winget_id, name
             FROM curated_apps
             WHERE is_verified = 1
               AND (winget_id LIKE '%' || @term || '%' OR name LIKE '%' || @term || '%')
             LIMIT @limit`
          )
          .all({ term, limit }) as { winget_id: string; name: string }[];
        return rows;
      },
      () => []
    );
  }

  // ---------------------------------------------------------------------------
  // stats
  // ---------------------------------------------------------------------------

  async getCatalogStats(): Promise<{ totalApps: number }> {
    return withDb(
      (db) => {
        const row = db
          .prepare(`SELECT COUNT(*) AS c FROM curated_apps`)
          .get() as { c: number };
        return { totalApps: row.c ?? 0 };
      },
      () => ({ totalApps: 0 })
    );
  }
}
