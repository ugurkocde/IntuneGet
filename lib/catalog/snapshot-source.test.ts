/**
 * SnapshotCatalogSource tests.
 *
 * Builds a real catalog snapshot file from mock rows using buildSqlite (the
 * same builder the production snapshot pipeline uses), points
 * CATALOG_SNAPSHOT_FILE at it, and asserts the source's behavior matches the
 * SupabaseCatalogSource semantics it replaces.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import * as catalog from './index';
import * as store from './snapshot-store';
import { searchPackages } from '../winget-api';
import { fetchAvailableVersions } from '../manifest-api';
import Database from 'better-sqlite3';
import { buildSqlite, markQaDeploymentBlocks } from '../../scripts/build-catalog-snapshot.mjs';
import { hasCompatibleQaResultsTable, SnapshotCatalogSource } from './snapshot-source';
import { _resetSnapshotStoreForTest } from './snapshot-store';

let tmpDir: string;
let dbPath: string;

const curatedApps = [
  {
    id: 1,
    winget_id: 'Google.Chrome',
    name: 'Google Chrome',
    publisher: 'Google LLC',
    latest_version: '120.0',
    description: 'Fast web browser',
    homepage: 'https://google.com',
    tags: ['browser', 'web'],
    category: 'Browsers',
    is_verified: true,
    is_locale_variant: false,
    popularity_rank: 1,
    app_source: 'winget',
    has_icon: true,
  },
  {
    id: 2,
    winget_id: 'Mozilla.Firefox',
    name: 'Mozilla Firefox',
    publisher: 'Mozilla',
    latest_version: '121.0',
    description: 'Open source browser',
    tags: ['browser'],
    category: 'Browsers',
    is_verified: true,
    is_locale_variant: false,
    popularity_rank: 2,
  },
  {
    id: 3,
    winget_id: 'Zoom.Zoom',
    name: 'Zoom Workplace',
    publisher: 'Zoom',
    latest_version: '6.0',
    tags: null,
    category: 'Communication',
    is_verified: true,
    is_locale_variant: false,
    popularity_rank: 5,
  },
  {
    id: 5,
    winget_id: 'Example.Unverified',
    name: 'Unverified Example',
    publisher: 'Example',
    latest_version: '1.0',
    category: 'Utilities',
    is_verified: false,
    is_locale_variant: false,
    popularity_rank: 99,
  },
  {
    id: 4,
    winget_id: 'Google.Chrome.de',
    name: 'Google Chrome (German)',
    publisher: 'Google LLC',
    latest_version: '120.0',
    category: 'Browsers',
    is_verified: true,
    is_locale_variant: true,
    parent_winget_id: 'Google.Chrome',
    locale_code: 'de',
    popularity_rank: 10,
  },
];

const versionHistory = [
  {
    winget_id: 'Example.Legacy',
    version: '1.0',
    installers: JSON.stringify([{ Architecture: 'x64', Scope: 'machine', InstallerSha256: 'A'.repeat(64) }]),
  },
  {
    winget_id: 'Example.Malformed',
    version: '1.0',
    installers: '{invalid',
  },
  {
    winget_id: 'Google.Chrome',
    version: '120.0',
    installer_url: 'https://x/chrome.msi',
    installer_sha256: 'abc',
    installer_type: 'msi',
    installer_scope: 'machine',
    installers: [{ Architecture: 'x64', InstallerUrl: 'https://x/chrome.msi' }],
    created_at: '2026-01-02T00:00:00Z',
  },
  {
    winget_id: 'Google.Chrome',
    version: '119.0',
    installer_url: 'https://x/chrome119.msi',
    installer_sha256: 'def',
    installer_type: 'msi',
    installers: [{ Architecture: 'x64', InstallerUrl: 'https://x/chrome119.msi' }],
    created_at: '2026-01-01T00:00:00Z',
  },
];

const sccmMappings = [
  {
    id: 'm1',
    sccm_display_name_normalized: 'google chrome',
    sccm_ci_id: '123',
    sccm_product_code: null,
    winget_package_id: 'Google.Chrome',
    winget_package_name: 'Google Chrome',
    confidence: 1,
    is_verified: true,
  },
];

const qaResults = [
  {
    winget_id: 'Google.Chrome',
    display_name: 'Google Chrome',
    publisher: 'Google LLC',
    tested_version: '120.0',
    architecture: 'x64',
    outcome: 'Passed',
    installer_sha256: 'A'.repeat(64),
    tested_at_utc: '2026-01-03T00:00:00Z',
    overall_duration_seconds: 12.5,
    installer_type: 'msi',
    install_command: 'msiexec /i chrome.msi /qn',
    uninstall_command: 'msiexec /x {PRODUCT} /qn',
    detection: { type: 'fileVersion', path: 'C:\\Program Files\\Chrome\\chrome.exe', minimumVersion: '120.0' },
    phase_results: {
      install: { exitCode: 0, durationSeconds: 3, timedOut: false },
      detectionAfterInstall: { exitCode: 0, durationSeconds: 1, timedOut: false },
      uninstall: { exitCode: 0, durationSeconds: 2, timedOut: false },
      detectionAfterUninstall: { exitCode: 1, durationSeconds: 1, timedOut: false },
    },
    changes: null,
    relevant_event_count: 0,
    environment: { executionContext: 'LocalSystem' },
    effective_configuration: {
      deployMode: 'Silent',
      vendorSilentArguments: '/qn',
      restartBehavior: 'Suppress',
      promptConfiguration: {
        closePrompt: false,
        deferral: false,
        progressDialog: false,
        customPromptCount: 0,
        restartPrompt: false,
        balloonTipCount: 0,
      },
      processCloseCount: 0,
      uiEvidenceExpected: false,
    },
    qa_schema_version: 1,
    synced_at: '2026-01-03T00:01:00Z',
    test_level: 'psadt-package',
    package_profile_sha256: 'B'.repeat(64),
    psadt_version: '4.1.8',
    psadt_template_sha256: 'C'.repeat(64),
    psadt_config_sha256: 'D'.repeat(64),
    detection_rules_sha256: 'E'.repeat(64),
    packager_commit: 'f'.repeat(40),
    package_content_sha256: 'F'.repeat(64),
  },
];

beforeAll(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'snapshot-source-test-'));
  dbPath = path.join(tmpDir, 'catalog.sqlite');
  buildSqlite(dbPath, { curatedApps, versionHistory, sccmMappings, qaResults });
  process.env.CATALOG_SNAPSHOT_FILE = dbPath;
  _resetSnapshotStoreForTest();
});

afterEach(() => {
  // keep the same open handle across assertions; nothing to reset per-test
});

afterAll(() => {
  _resetSnapshotStoreForTest();
  delete process.env.CATALOG_SNAPSHOT_FILE;
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('snapshot API logging', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function failSnapshot(stage: 'open' | 'query', error: Error) {
    vi.spyOn(catalog, 'getCatalogSource').mockReturnValue(new SnapshotCatalogSource());
    if (stage === 'open') {
      vi.spyOn(store, 'getSnapshotDb').mockRejectedValue(error);
    } else {
      const db = await store.getSnapshotDb();
      vi.spyOn(db, 'prepare').mockImplementation(() => { throw error; });
    }
    const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
    const spies = methods.map(method => vi.spyOn(console, method).mockImplementation(() => {}));
    return () => inspect(spies.map(spy => spy.mock.calls), { depth: null });
  }

  it.each(['open', 'query'] as const)('redacts SQLite errors during %s and preserves search rejection', async stage => {
    const error = new Database.SqliteError('no such column: PRIVATE_COLUMN', 'SQLITE_ERROR');
    const logs = await failSnapshot(stage, error);
    await expect(searchPackages('Example')).rejects.toBe(error);
    expect(logs()).not.toContain('PRIVATE_COLUMN');
    expect(console.error).toHaveBeenCalledWith(
      'Error searching packages:', 'Catalog snapshot: database error (code: SQLITE_ERROR)'
    );
  });

  it('redacts snapshot errors before falling back to upstream versions', async () => {
    const error = new Database.SqliteError('no such column: PRIVATE_COLUMN', 'SQLITE_ERROR');
    const logs = await failSnapshot('query', error);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json([{ name: '1.0', type: 'dir' }])));
    await expect(fetchAvailableVersions('Example.App')).resolves.toEqual(['1.0']);
    expect(logs()).not.toContain('PRIVATE_COLUMN');
    expect(console.warn).toHaveBeenCalledWith(
      'Supabase version lookup failed for Example.App:', 'Catalog snapshot: database error (code: SQLITE_ERROR)'
    );
  });

  it('logs ordinary errors unchanged', async () => {
    const error = Object.assign(new Error('read failed'), { code: 'EIO' });
    await failSnapshot('query', error);
    await expect(searchPackages('Example')).rejects.toBe(error);
    expect(vi.mocked(console.error).mock.calls[0][1]).toBe(error);
  });
});

describe('SnapshotCatalogSource', () => {
  const source = new SnapshotCatalogSource();

  it('searchApps("chrome") returns the Chrome row (FTS path)', async () => {
    const { data, error } = await source.searchApps('chrome', { limit: 10 });
    expect(error).toBeNull();
    expect(data).not.toBeNull();
    const ids = (data || []).map((r) => r.winget_id);
    expect(ids).toContain('Google.Chrome');
    // locale variant must be excluded
    expect(ids).not.toContain('Google.Chrome.de');
    // tags parsed back to an array
    const chrome = (data || []).find((r) => r.winget_id === 'Google.Chrome');
    expect(chrome?.tags).toEqual(['browser', 'web']);
    expect(chrome?.installer_type).toBeNull();
  });

  it('searchApps falls back to ILIKE for non-FTS-matching publisher terms', async () => {
    const { data } = await source.searchApps('Mozilla', { limit: 10 });
    const ids = (data || []).map((r) => r.winget_id);
    expect(ids).toContain('Mozilla.Firefox');
  });

  it('getPopularApps orders by popularity and counts verified non-variant apps', async () => {
    const result = await source.getPopularApps({
      limit: 10,
      offset: 0,
      sort: 'popular',
    });
    expect(result).not.toBeNull();
    expect(result?.data[0].winget_id).toBe('Google.Chrome');
    // 3 verified non-variant apps (locale variant excluded)
    expect(result?.total).toBe(3);
  });

  it('can skip the count without changing category matching or popularity order', async () => {
    const result = await source.getPopularApps({
      limit: 7, offset: 0, sort: 'popular', category: 'bRoWsErS', skipCount: true,
    });
    expect(result?.data.map(row => row.winget_id)).toEqual(['Google.Chrome', 'Mozilla.Firefox']);
    expect(result?.total).toBe(0);
  });

  it('getPopularPackages returns popularity-ordered rows', async () => {
    const { data, error } = await source.getPopularPackages(10);
    expect(error).toBeNull();
    expect((data || [])[0].winget_id).toBe('Google.Chrome');
  });

  it('getPopularApps can include the full non-variant catalog', async () => {
    const result = await source.getPopularApps({
      limit: 10,
      offset: 0,
      sort: 'name',
      verifiedOnly: false,
    });
    expect(result?.data.map((app) => app.winget_id)).toContain('Example.Unverified');
    expect(result?.data.map((app) => app.winget_id)).not.toContain('Google.Chrome.de');
    expect(result?.total).toBe(4);
  });

  it('getVerifiedAppIds returns canonical apps in popularity order', async () => {
    const ids = await source.getVerifiedAppIds(2);
    expect(ids.map((row) => row.winget_id)).toEqual(['Google.Chrome', 'Mozilla.Firefox']);
  });

  it('getCategories returns per-category counts', async () => {
    const cats = await source.getCategories();
    const browsers = cats.find((c) => c.category === 'Browsers');
    // Google.Chrome, Mozilla.Firefox, Google.Chrome.de are all verified Browsers
    expect(browsers?.count).toBe(3);
    const comms = cats.find((c) => c.category === 'Communication');
    expect(comms?.count).toBe(1);
  });

  it('getAppByWingetId returns versions (newest first) and locale variants', async () => {
    const details = await source.getAppByWingetId('Google.Chrome');
    expect(details).not.toBeNull();
    expect(details?.app.winget_id).toBe('Google.Chrome');
    expect(details?.versions).toEqual(['120.0', '119.0']);
    expect(details?.app.tags).toEqual(['browser', 'web']);
    expect(details?.localeVariants?.[0].wingetId).toBe('Google.Chrome.de');
    expect(details?.localeVariants?.[0].localeCode).toBe('de');
  });

  it('getVersionInstallerInfo parses installers JSON', async () => {
    const info = await source.getVersionInstallerInfo('Google.Chrome', '120.0');
    expect(info?.installer_url).toBe('https://x/chrome.msi');
    expect(Array.isArray(info?.installers)).toBe(true);
    expect((info?.installers as Array<{ Architecture: string }>)[0].Architecture).toBe('x64');
  });

  it('getLatestVersionInstallerInfo returns the row for a version', async () => {
    const info = await source.getLatestVersionInstallerInfo('Google.Chrome', '119.0');
    expect(info?.installer_url).toBe('https://x/chrome119.msi');
  });

  it.each(['getVersionInstallerInfo', 'getLatestVersionInstallerInfo'] as const)(
    '%s restores a legacy string through the real snapshot builder', async (method) => {
      const info = await source[method]('Example.Legacy', '1.0');
      expect(info?.installers).toEqual([{ Architecture: 'x64', Scope: 'machine', InstallerSha256: 'A'.repeat(64) }]);
    }
  );

  it.each(['getVersionInstallerInfo', 'getLatestVersionInstallerInfo'] as const)(
    '%s leaves malformed metadata unavailable', async (method) => {
      expect((await source[method]('Example.Malformed', '1.0'))?.installers).toBeNull();
    }
  );

  it.each(['getVersionInstallerInfo', 'getLatestVersionInstallerInfo'] as const)(
    '%s does not throw for corrupt SQLite JSON text', async (method) => {
      const writable = new Database(dbPath);
      try {
        for (const value of ['{invalid', '', ' ']) {
          writable.prepare('UPDATE version_history SET installers = ? WHERE winget_id = ?')
            .run(value, 'Example.Malformed');
          expect(await source[method]('Example.Malformed', '1.0')).toBeNull();
        }
      } finally {
        writable.prepare('UPDATE version_history SET installers = ? WHERE winget_id = ?')
          .run(JSON.stringify('{invalid'), 'Example.Malformed');
        writable.close();
      }
    }
  );

  it('getInstallationChangelog returns null (not shipped in snapshot)', async () => {
    expect(await source.getInstallationChangelog('Google.Chrome')).toBeNull();
  });

  it('returns compact QA statuses and lazy full details from the snapshot', async () => {
    const statuses = await source.getQaStatuses(['Google.Chrome', 'Mozilla.Firefox']);
    expect(statuses).toEqual([
      expect.objectContaining({
        winget_id: 'Google.Chrome',
        outcome: 'Passed',
        tested_version: '120.0',
      }),
    ]);

    const result = await source.getQaResult('Google.Chrome');
    expect(result?.detection.minimumVersion).toBe('120.0');
    expect(result?.phase_results.detectionAfterUninstall?.exitCode).toBe(1);
    expect(result?.effective_configuration?.deployMode).toBe('Silent');
    expect(await source.getQaResult('Google.Chrome', 'B'.repeat(64))).not.toBeNull();
    expect(await source.getQaResult('Google.Chrome', 'A'.repeat(64))).toBeNull();
    expect(await source.getQaResult('Mozilla.Firefox')).toBeNull();
  });

  it('getAllLatestVersions returns rows with non-null latest_version', async () => {
    const all = await source.getAllLatestVersions();
    const map = new Map(all.map((r) => [r.winget_id, r.latest_version]));
    expect(map.get('Google.Chrome')).toBe('120.0');
    expect(map.get('Mozilla.Firefox')).toBe('121.0');
  });

  it('getAppsByWingetIds returns latest versions for the given ids', async () => {
    const rows = await source.getAppsByWingetIds(['Google.Chrome', 'Zoom.Zoom']);
    const map = new Map(rows.map((r) => [r.winget_id, r.latest_version]));
    expect(map.get('Google.Chrome')).toBe('120.0');
    expect(map.get('Zoom.Zoom')).toBe('6.0');
    expect(map.size).toBe(2);
  });

  it('getSccmMapping("google chrome") resolves to Google.Chrome via mapping', async () => {
    const result = await source.getSccmMapping(
      { displayNameNormalized: 'google chrome', ciId: 'unknown', productCode: null },
      'tenant-xyz'
    );
    expect(result?.status).toBe('matched');
    expect(result?.wingetId).toBe('Google.Chrome');
    expect(result?.wingetName).toBe('Google Chrome');
    expect(result?.matchedBy).toBe('mapping');
    expect(result?.mappingId).toBe('m1');
  });

  it('searchCuratedAppsForMatching returns CuratedAppMatch shape', async () => {
    const matches = await source.searchCuratedAppsForMatching('chrome');
    expect(matches[0]).toMatchObject({
      wingetId: 'Google.Chrome',
      name: 'Google Chrome',
      publisher: 'Google LLC',
      latestVersion: '120.0',
    });
  });

  it('existence checks behave like the Supabase source', async () => {
    expect(await source.appExists('Google.Chrome')).toBe(true);
    expect(await source.appExists('Does.NotExist')).toBe(false);
    expect(await source.appExistsCaseInsensitive('google.chrome')).toEqual({
      winget_id: 'Google.Chrome',
    });
    const similar = await source.findSimilarVerifiedApps('chrome', 5);
    expect(similar.map((a) => a.winget_id)).toContain('Google.Chrome');
  });

  it('getCatalogStats counts all curated apps', async () => {
    const stats = await source.getCatalogStats();
    expect(stats.totalApps).toBe(5);
  });

  it('getCategoryCount respects verifiedOnly', async () => {
    expect(await source.getCategoryCount({ verifiedOnly: true })).toBe(4);
    expect(await source.getCategoryCount({ verifiedOnly: false })).toBe(5);
  });
});

describe('snapshot QA schema compatibility', () => {
  it('includes the malicious count for badges when the snapshot has the column', async () => {
    const file = path.join(tmpDir, 'flagged.sqlite');
    buildSqlite(file, { curatedApps, versionHistory, sccmMappings,
      qaResults: [{ ...qaResults[0], virustotal_malicious: 2 }] });
    _resetSnapshotStoreForTest(); process.env.CATALOG_SNAPSHOT_FILE = file;
    try {
      const source = new SnapshotCatalogSource();
      expect(await source.getQaStatuses(['Google.Chrome'])).toEqual([
        expect.objectContaining({ virustotal_malicious: 2 }),
      ]);
      _resetSnapshotStoreForTest();
      const db = new Database(file);
      db.exec('ALTER TABLE qa_results DROP COLUMN virustotal_malicious');
      db.close();
      expect(await source.getQaStatuses(['Google.Chrome'])).toHaveLength(1);
    } finally {
      _resetSnapshotStoreForTest(); process.env.CATALOG_SNAPSHOT_FILE = dbPath;
    }
  });

  it('preserves exact blocked availability and truthful outcome in the exported snapshot', async () => {
    const file = path.join(tmpDir, 'blocked.sqlite');
    const rows = markQaDeploymentBlocks(qaResults, [{ winget_id: 'Google.Chrome', version: '120.0',
      architecture: 'x64', installer_sha256: 'a'.repeat(64) }]);
    buildSqlite(file, { curatedApps, versionHistory, sccmMappings, qaResults: rows });
    _resetSnapshotStoreForTest(); process.env.CATALOG_SNAPSHOT_FILE = file;
    try {
      const source = new SnapshotCatalogSource();
      expect((await source.getQaStatuses(['Google.Chrome']))[0]).toMatchObject({ outcome: 'Passed', deployment_blocked: true });
      expect(await source.getQaResult('Google.Chrome')).toMatchObject({ outcome: 'Passed', deployment_blocked: true });
      _resetSnapshotStoreForTest();
      const db = new Database(file); db.exec('ALTER TABLE qa_results DROP COLUMN deployment_blocked'); db.close();
      expect((await source.getQaStatuses(['Google.Chrome']))[0].deployment_blocked).toBeUndefined();
    } finally {
      _resetSnapshotStoreForTest(); process.env.CATALOG_SNAPSHOT_FILE = dbPath;
    }
  });
  it('does not query PSADT fields from a legacy QA table', () => {
    const legacy = new Database(':memory:');
    legacy.exec('CREATE TABLE qa_results (winget_id TEXT PRIMARY KEY)');
    expect(hasCompatibleQaResultsTable(legacy)).toBe(false);
    legacy.close();

    const current = new Database(':memory:');
    current.exec(`CREATE TABLE qa_results (
      winget_id TEXT PRIMARY KEY,
      test_level TEXT,
      package_profile_sha256 TEXT,
      psadt_version TEXT,
      package_content_sha256 TEXT
    )`);
    expect(hasCompatibleQaResultsTable(current)).toBe(true);
    current.close();
  });
});


describe('catalog release history', () => {
  it('filters observations and retains the previous version across month/type filters', async () => {
    const source = new SnapshotCatalogSource();
    const result = await source.getReleaseHistory({ query: 'Chrome', month: '2026-01', kind: 'updated', page: 1 });
    expect(result.total).toBe(1);
    expect(result.apps).toBe(1);
    expect(result.firstTracked).toBe(0);
    expect(result.rows[0]).toMatchObject({ version: '120.0', previous_version: '119.0', detected_at: '2026-01-02T00:00:00Z' });
    expect(result.months).toEqual(['2026-01']);
    expect(result.sync).toBeNull();
  });
  it('does not treat wildcard search characters as SQL patterns', async () => {
    const result = await new SnapshotCatalogSource().getReleaseHistory({ query: '%', month: '', kind: 'all', page: 1 });
    expect(result.rows).toEqual([]);
    expect(result.total).toBe(0);
  });
});

describe('release history filtering', () => {
  it('filters exact app, date and architecture before counting while preserving predecessor', async () => {
    const result = await new SnapshotCatalogSource().getReleaseHistory({query: '', month: '', kind: 'all', page: 1, app: 'google.chrome', from: '2026-01-02', to: '2026-01-02', architecture: 'x64'});
    expect(result.total).toBe(1);
    expect(result.apps).toBe(1);
    expect(result.rows[0].winget_id).toBe('Google.Chrome');
    const empty = await new SnapshotCatalogSource().getReleaseHistory({query: '', month: '', kind: 'all', page: 1, app: 'Google.Chrome', architecture: 'arm64'});
    expect(empty.total).toBe(0);
  });
});
