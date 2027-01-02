import { NextRequest } from 'next/server';
import { QaGateNotPassedError } from '@/lib/qa/gate';
import { beforeEach, afterEach, onTestFinished, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;

// The PostgREST double does not run track_automatic_packaging_job. Mirror
// admission and pre-dispatch cancellation here. The SQL is exercised with
// PostgreSQL in tracking-postgres.test.ts.
function trackJob(job: Row) {
  const config = job.package_config as Row | undefined;
  if (!job.is_auto_update || !config?.autoUpdateHistoryId || config.updateOnlyCompanion) return;
  const history = state.tables.auto_update_history?.find(row => row.id === config.autoUpdateHistoryId);
  const policy = state.tables.app_update_policies?.find(row => row.id === job.auto_update_policy_id);
  if (!history || !policy || history.policy_id !== policy.id) return;
  if (job.status === 'cancelled' && history.packaging_job_id === job.id) {
    history.status = 'cancelled';
    history.error_message = job.error_message ?? 'Job cancelled';
    if (policy.active_update_history_id === history.id) {
      policy.active_update_history_id = null;
      policy.last_auto_update_version = null;
    }
  } else if (job.status === 'queued' || job.status === 'awaiting_qa') {
    history.packaging_job_id = job.id;
    history.status = job.status === 'queued' ? 'packaging' : 'pending';
    policy.active_update_history_id = history.id;
    policy.last_auto_update_version = job.version;
    policy.last_auto_update_at = new Date().toISOString();
  }
}

const state = vi.hoisted(() => ({
  tables: {} as Record<string, Array<Record<string, unknown>>>,
  catalog: [] as Array<{ winget_id: string; latest_version: string }>,
  scan: null as null | ((users: string[], projection: string) => Promise<void | string>),
  failDeployedFetch: false,
  failQuery: null as string | null,
  failure: { code: '42501', message: 'private@example.test tenant-secret', details: 'tenant-secret private@example.test', hint: 'private hint' },
  failPriorFetch: false,
  failUpsert: false,
  // Paged reads (ordered by id) filtered with this `column=value` pair fail.
  // PostgREST returns at most this many rows per response (1000 by default).
  maxRows: 1000,
  // Called after every read, to simulate concurrent writes between pages.
  afterSelect: null as null | ((table: string, projection?: string) => void),
  demand: vi.fn(),
  dispatch: vi.fn(),
  isRateLimited: vi.fn(),
  uploadLookup: vi.fn(),
  triggerAutoUpdate: vi.fn(),
  getLatestInstallerInfo: vi.fn(),
  getAppDescription: vi.fn(),
}));

// Longest `in` filter value list the fake accepts, like a URL length limit.
const MAX_IN_FILTER_CHARS = 8000;

// Minimal in-memory stand-in for the Supabase query builder calls the cron uses.
function query(table: string) {
  const filters: Array<(row: Row) => boolean> = [];
  let mode: 'select' | 'delete' = 'select';
  let single = false;
  let changes: Row | undefined;
  let limit: number | null = null;
  let offset = 0;
  let ascending = true;
  let orderBy: string | null = null;
  let scanUsers: string[] | undefined;
  let inFilterChars = 0;
  let projection: string | undefined;
  let exactCount = false;
  let matchesNamedJob = (row: Row) => row.intuneDisplayName != null;
  const eqPairs: string[] = [];
  const rows = () => (state.tables[table] ??= []);

  let inserting = false;
  let conflict = false;
  let historyUser: unknown;
  function projectJob(id: unknown) {
    const job = state.tables.packaging_jobs?.find(job => job.id === id);
    return job ? { updateOnlyCompanion: (job.package_config as Row)?.updateOnlyCompanion ?? null } : null;
  }
  const run = () => {
    if (conflict) return { data: null, error: { code: '23505' } };
    const operation = inserting ? 'insert' : mode === 'delete' ? (inFilterChars ? 'stale' : 'cleanup')
      : table === 'packaging_jobs' && eqPairs.includes('package_config->>updateOnlyCompanion=true') ? 'companion-attempts'
      : table === 'auto_update_history' ? (inFilterChars ? 'count' : 'cooldown') : projection;
    if (state.failQuery === table + ':' + operation) return { data: null, error: state.failure };
    if (inFilterChars > MAX_IN_FILTER_CHARS) {
      return { data: null, error: { message: 'URI too long' } };
    }
    if (table === 'upload_history' && mode === 'select' && state.failDeployedFetch && inFilterChars > 0) {
      return { data: null, error: { message: 'temporary failure' } };
    }
    if (table === 'update_check_results' && mode === 'select' && state.failPriorFetch) {
      return { data: null, error: { message: 'temporary failure' } };
    }
    if (table === 'upload_history' && single && projection !== 'removed_at') state.uploadLookup(eqPairs);
    const matched = rows().filter((row) => filters.every((filter) => filter(row)));
    if (changes) matched.forEach(row => Object.assign(row, changes));
    if (table === 'packaging_jobs' && (inserting || changes?.status === 'cancelled')) matched.forEach(trackJob);
    if (mode === 'delete') {
      state.tables[table] = rows().filter((row) => !matched.includes(row));
      return { data: null, error: null };
    }
    if (orderBy) {
      const column = orderBy;
      matched.sort((a, b) => {
        const left = String(a[column]);
        const right = String(b[column]);
        return (ascending ? 1 : -1) * (left < right ? -1 : left > right ? 1 : 0);
      });
    }
    const limited = matched.slice(offset, offset + Math.min(limit ?? state.maxRows, state.maxRows));
    if (single && limited.length > 1) return { data: null, error: { code: 'PGRST116' } };
    const copies = limited.map(row => ({
      ...row,
      ...(projection?.includes('pendingPackagerPolicy:package_config->>pendingPackagerPolicy') ? {
        pendingPackagerPolicy: (row.package_config as Row)?.pendingPackagerPolicy ?? null,
      } : {}),
      ...(projection?.includes('directPolicy:direct_packager_policies(job_id)') ? {
        directPolicy: state.tables.direct_packager_policies?.find(item => item.job_id === row.id) ?? null,
      } : {}),
      ...(projection?.includes('upload_history(') ? {
        upload_history: state.tables.upload_history.filter(upload => upload.packaging_job_id === row.id &&
          (historyUser === undefined || upload.user_id === historyUser)),
      } : {}),
      ...(projection?.includes('companion_version:') ? {
        companion_version: ((row.deployment_config as Row)?.updateOnlyCompanion as Row)?.deployedVersion,
      } : {}),
      ...(table === 'upload_history' && projection?.includes('packaging_jobs(updateOnlyCompanion:package_config->updateOnlyCompanion)')
        ? { packaging_jobs: projectJob(row.packaging_job_id) }
        : {}),
    }));
    state.afterSelect?.(table, projection);
    return { count: exactCount ? matched.length : null, data: single ? copies[0] ?? null : copies, error: null };
  };

  const builder = {
    select: (columns: string, options?: { count?: string }) => {
      projection = columns;
      exactCount = options?.count === 'exact';
      return builder;
    },
    insert: (value: Row) => {
      inserting = true;
      if (state.failQuery === table + ':insert') return builder;
      if (value.id && rows().some(row => row.id === value.id)) {
        conflict = true;
        return builder;
      }
      const id = value.id ?? table + '-' + rows().length;
      rows().push({ id, ...value });
      return builder.eq('id', id);
    },
    update: (value: Row) => { changes = value; return builder; },
    single: () => builder.maybeSingle(),
    or: (expression: string) => {
      if (table === 'auto_update_history') {
        const values = expression.match(/^status\.neq\.cancelled,error_message\.is\.null,error_message\.not\.in\.\((.*)\)$/)?.[1];
        expect(values).toBeTruthy();
        const excluded = JSON.parse(`[${values}]`) as string[];
        filters.push(row => row.status !== 'cancelled' || !excluded.includes(String(row.error_message)));
        return builder;
      }
      expect(expression).toContain('archived_at.is.null,cancelled_at.is.null,status.in.');
      filters.push(row => row.archived_at == null && row.cancelled_at == null &&
        ['awaiting_qa', 'blocked_upstream', 'queued', 'packaging', 'uploading'].includes(String(row.status)));
      return builder;
    },
    gte: (column: string, value: string) => {
      filters.push(row => String(row[column]) >= value);
      return builder;
    },
    match: (values: Row) => {
      filters.push(row => Object.entries(values).every(([key, value]) => row[key] === value));
      return builder;
    },
    throwOnError: async () => run(),
    delete: () => {
      mode = 'delete';
      return builder;
    },
    contains: (column: string, value: Row) => {
      filters.push(row => Object.entries(value).every(([key, expected]) => (row[column] as Row)?.[key] === expected));
      return builder;
    },
    eq: (column: string, value: unknown) => {
      if (column === 'upload_history.user_id') { historyUser = value; return builder; }
      eqPairs.push(`${column}=${String(value)}`);
      if (column === 'package_config->>updateOnlyCompanion') {
        filters.push(row => String((row.package_config as Row)?.updateOnlyCompanion) === value);
      } else if (column !== 'companion_job.package_config->>updateOnlyCompanion' &&
          column !== 'content_job.package_config->>updateMode') {
        filters.push((row) => row[column] === value);
      }
      return builder;
    },
    is: (column: string, value: null) => {
      if (table === 'auto_update_history' && column === 'packaging_job_id') {
        filters.push(row => row.packaging_job_id == null);
        return builder;
      }
      if (column === 'removed_at' || table === 'packaging_jobs' || table === 'app_update_policies') { filters.push(row => row[column] == null); return builder; }
      if (column === 'content_job') {
        expect(value).toBeNull();
        expect(projection).toContain('content_job:packaging_jobs()');
        expect(eqPairs).toContain('content_job.package_config->>updateMode=sameApp');
        filters.push(row => {
          const job = state.tables.packaging_jobs?.find(job => job.id === row.packaging_job_id);
          return (job?.package_config as Row)?.updateMode !== 'sameApp';
        });
        return builder;
      }
      expect(column).toBe('companion_job');
      expect(value).toBeNull();
      expect(projection).toContain('companion_job:packaging_jobs()');
      expect(eqPairs).toContain('companion_job.package_config->>updateOnlyCompanion=true');
      filters.push(row => {
        const job = state.tables.packaging_jobs?.find(job => job.id === row.packaging_job_id);
        return (job?.package_config as Row)?.updateOnlyCompanion !== true;
      });
      return builder;
    },
    filter: (column: string, operator: string, value: unknown) => {
      if (column === 'named_job') {
        expect(operator).toBe('is');
        expect(value).toBeNull();
        filters.push((row) => !matchesNamedJob(row));
      } else {
        expect(column).toBe('named_job.package_config->>intuneDisplayName');
        expect(operator).toBe('eq');
        matchesNamedJob = (row) => row.intuneDisplayName === value;
      }
      return builder;
    },
    not: (column: string, operator: string, value: null) => {
      // Embedded filters constrain the joined job until the top-level
      // named_job null check applies the join to upload_history.
      expect(operator).toBe('is');
      expect(value).toBeNull();
      if (column === 'removed_at') filters.push(row => row.removed_at != null);
      else if (column === 'packaging_job_id') filters.push(row => row.packaging_job_id != null);
      else if (column === 'named_job') filters.push((row) => matchesNamedJob(row));
      else expect(column).toBe('named_job.package_config->>intuneDisplayName');
      return builder;
    },
    in: (column: string, values: unknown[]) => {
      if (table === 'upload_history' && column === 'user_id') scanUsers = values.map(String);
      inFilterChars += values.map(String).join(',').length;
      filters.push((row) => values.includes(row[column]));
      return builder;
    },
    gt: (column: string, value: string) => {
      scanUsers = undefined; // Only intercept the first page.
      filters.push((row) => String(row[column]) > value);
      return builder;
    },
    lt: (column: string, value: string) => {
      filters.push((row) => String(row[column]) < value);
      return builder;
    },
    order: (column: string, options?: { ascending?: boolean }) => {
      ascending = options?.ascending ?? true;
      orderBy = column;
      return builder;
    },
    limit: (count: number) => {
      limit = count;
      return builder;
    },
    range: (from: number, to: number) => {
      offset = from;
      limit = to - from + 1;
      return builder;
    },
    maybeSingle: () => {
      single = true;
      return builder;
    },
    upsert: (values: Row[], options: { onConflict: string }) => {
      if (state.failQuery === 'upsert') return Promise.resolve({ error: state.failure });
      if (state.failUpsert) {
        return Promise.resolve({ error: { message: 'temporary failure' } });
      }
      const keys = options.onConflict.split(',');
      for (const value of values) {
        const existing = rows().find((row) => keys.every((key) => row[key] === value[key]));
        if (existing) {
          Object.assign(existing, value);
        } else {
          rows().push({ id: `generated-${rows().length + 1}`, dismissed_at: null, ...value });
        }
      }
      return Promise.resolve({ error: null });
    },
    then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      (state.scan && scanUsers
        ? state.scan(scanUsers, projection!).then(message => message ? { data: null, error: { message } } : run())
        : Promise.resolve(run())).then(resolve, reject),
  };
  return builder;
}

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({ from: (table: string) => query(table) }),
}));
vi.mock('@/lib/db', () => ({
  isSqliteMode: () => false,
  getDatabase: () => ({
    dependencyRewires: { list: async () => [] },
    jobs: {
      getById: async (id: string) => state.tables.packaging_jobs.find(job => job.id === id),
      getApprovalFailures: async () => [],
      create: async (job: Row) => { state.tables.packaging_jobs.push(job); return job; },
      update: async (id: string, patch: Row, where: Row = {}) => {
        const job = state.tables.packaging_jobs.find(row => row.id === id);
        if (!job || !Object.entries(where).every(([key, value]) => (job[key] ?? null) === value)) return null;
        return Object.assign(job, patch);
      },
    },
  }),
}));
vi.mock('@/lib/msp/consent-cache', () => ({ checkStoredConsent: async () => true }));
vi.mock('@/lib/package-eligibility', () => ({ getPackageEligibilityBlocks: async () => [] }));
vi.mock('@/lib/catalog-installer-reconciliation', () => ({
  reconcileCatalogInstaller: async (item: Row) => ({ item, trustedInstallers: [] }),
}));
vi.mock('@/lib/installer-preflight', () => ({ enforceInstallerPreflight: async () => ({ status: 'healthy' }) }));
vi.mock('@/lib/auto-update/sqlite', () => ({ runSqliteUpdateCheck: vi.fn() }));
vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: () => ({ userId: 'user-1', tenantId: 'tenant-1', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] }) }));
vi.mock('@/lib/msp/tenant-resolution', () => ({ resolveTargetTenantId: () => ({ tenantId: 'tenant-1' }) }));
vi.mock('@/lib/supabase', () => ({ createServerClient: () => ({ from: query }), isSupabaseServerConfigured: () => true }));
vi.mock('@/lib/github-actions', () => ({ isGitHubActionsConfigured: () => true, triggerPackagingWorkflow: state.dispatch }));
vi.mock('@/lib/qa/demand', () => ({
  ensureQaDemand: state.demand,
}));
vi.mock('@/lib/db/supabase-adapter', () => ({
  supabaseDb: { jobs: { getApprovalFailures: async () => [], hasX64OnlyDeployment: async () => false } },
}));
vi.mock('@/lib/auto-update/trigger', () => ({
  AutoUpdateTrigger: class {
    isRateLimited = state.isRateLimited;
    triggerAutoUpdate = state.triggerAutoUpdate;
  },
  getLatestInstallerInfo: state.getLatestInstallerInfo,
}));
vi.mock('@/lib/catalog', () => ({
  getCatalogSource: vi.fn(() => ({
    getAllLatestVersions: async () => state.catalog,
    getAppDescription: state.getAppDescription,
  })),
}));

import { getCatalogSource, type CatalogSource } from '@/lib/catalog';
import { withCuratedUpdates } from '@/lib/curated-catalog/catalog-source';
import { GET } from './route';
import { CATALOG_DESCRIPTION_BATCH_DEADLINE_MS } from '@/lib/catalog-description';

const NOTIFIED_AT = '2026-10-01T04:00:00.000Z';
const recent = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

function deployment(
  id: string,
  wingetId: string,
  intuneAppId: string,
  version: string,
  deployedAt = '2026-09-01T00:00:00.000Z'
): Row {
  return {
    deployed_at: deployedAt,
    id,
    user_id: 'user-1',
    winget_id: wingetId,
    version,
    display_name: wingetId,
    intune_app_id: intuneAppId,
    intune_tenant_id: 'tenant-1',
  };
}

function updateRow(id: string, wingetId: string, intuneAppId: string, overrides: Row = {}): Row {
  return {
    id,
    user_id: 'user-1',
    tenant_id: 'tenant-1',
    winget_id: wingetId,
    intune_app_id: intuneAppId,
    display_name: wingetId,
    current_version: '1.0.0',
    latest_version: '2.0.0',
    is_critical: true,
    is_managed: true,
    notified_at: NOTIFIED_AT,
    dismissed_at: null,
    detected_at: recent(),
    updated_at: recent(),
    ...overrides,
  };
}

async function runCron() {
  const response = await GET(
    new Request('http://localhost/api/cron/check-updates', {
      headers: { authorization: 'Bearer secret' },
    })
  );
  expect(response.status).toBe(200);
  return response.json();
}

const rowIds = () => (state.tables.update_check_results ?? []).map((row) => row.id).sort();
const rowById = (id: string) => state.tables.update_check_results.find((row) => row.id === id);

describe('check-updates cron stale cleanup (hosted)', () => {
  function captureLogs() {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => { errors.mockRestore(); warnings.mockRestore(); });
    return (body: unknown) => {
      expect(JSON.stringify(body)).not.toMatch(/42501|logError|logReason/);
      const logs = JSON.stringify([errors.mock.calls, warnings.mock.calls]);
      expect(logs).not.toMatch(/private@example\.test|tenant-secret|private hint/);
      expect(logs).toContain('42501');
    };
  }

  beforeEach(() => {
    process.env.CRON_SECRET = 'secret';
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role';
    state.scan = null;
    state.failQuery = null;
    state.failDeployedFetch = false;
    state.failPriorFetch = false;
    state.maxRows = 1000;
    state.failUpsert = false;
    state.afterSelect = null;
    state.isRateLimited.mockReset().mockReturnValue(false);
    state.uploadLookup.mockReset();
    state.triggerAutoUpdate.mockReset();
    state.getAppDescription.mockReset();
    state.getAppDescription.mockResolvedValue(undefined);
    state.getLatestInstallerInfo.mockReset();
    state.catalog = [
      { winget_id: 'Own.Outdated', latest_version: '2.0.0' },
      { winget_id: 'Own.Current', latest_version: '3.0.0' },
      { winget_id: 'Teammate.App', latest_version: '5.0.0' },
      { winget_id: 'Claimed.App', latest_version: '8.0.0' },
      { winget_id: 'Own.Ignored', latest_version: '4.0.0' },
    ];
    state.tables = {
      notification_preferences: [{ user_id: 'user-1', notify_critical_only: false, email_enabled: true }],
      webhook_configurations: [],
      app_update_policies: [],
      upload_history: [
        deployment('h1', 'Own.Outdated', 'intune-outdated', '1.0.0'),
        deployment('h2', 'Own.Current', 'intune-current-old', '2.0.0'),
        deployment('h3', 'Own.Current', 'intune-current', '3.0.0'),
      ],
      update_check_results: [],
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.CRON_SECRET;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  });

  it('16 drops leftover results and never queues a removed deployment', async () => {
    state.tables.upload_history = [{ ...state.tables.upload_history[0], removed_at: recent() }];
    state.tables.update_check_results = [updateRow('stale', 'Own.Outdated', 'intune-outdated')];
    await runCron();
    expect(rowIds()).toEqual([]);
    expect(state.tables.packaging_jobs ?? []).toHaveLength(0);
  });

  it('28 compares a new lower version after removal', async () => {
    state.tables.upload_history.push({ ...deployment('older', 'Own.Outdated', 'old', '99'), removed_at: recent() });
    await runCron();
    expect(state.tables.update_check_results).toContainEqual(expect.objectContaining({
      intune_app_id: 'intune-outdated', current_version: '1.0.0',
    }));
  });

  it('reports a WinGet outage while recording curated updates and keeping WinGet results', async () => {
    const curatedId = 'IntuneGet.Curated.Chrome';
    vi.mocked(getCatalogSource).mockReturnValueOnce(withCuratedUpdates({
      getAllLatestVersions: async () => { throw new Error('private upstream detail'); },
    } as unknown as CatalogSource, async () => [{ winget_id: curatedId, latest_version: '2.0.0' }]));
    state.tables.upload_history.push(deployment('h4', curatedId, 'curated', '1.0.0'));
    const prior = [
      updateRow('recent', 'Own.Current', 'intune-current'),
      updateRow('older', 'Own.Outdated', 'intune-outdated', { detected_at: '2020-01-01T00:00:00Z' }),
    ];
    state.tables.update_check_results = [...prior];

    const result = await runCron();

    expect.soft(state.tables.update_check_results).toEqual([
      ...prior, expect.objectContaining({ winget_id: curatedId, latest_version: '2.0.0' }),
    ]);
    expect(result).toMatchObject({
      success: false, updatesFound: 1, errors: ['The WinGet catalog was unavailable.'],
    });
  });

  it('keeps refresh rows for apps the cron never scans, with their notified and dismissed state', async () => {
    const dismissedAt = '2026-10-02T09:00:00.000Z';
    state.tables.update_check_results = [
      // Written by the on-demand refresh: a teammate deployment and a claimed
      // app in the same tenant. Neither is in this user's upload_history.
      updateRow('teammate', 'Teammate.App', 'intune-teammate', { latest_version: '5.0.0', is_managed: true }),
      updateRow('claimed', 'Claimed.App', 'intune-claimed', {
        latest_version: '8.0.0',
        is_managed: true,
        dismissed_at: dismissedAt,
      }),
    ];

    await runCron();

    expect(rowIds()).toEqual(['claimed', 'generated-3', 'teammate']);
    expect(rowById('teammate')).toMatchObject({ notified_at: NOTIFIED_AT, latest_version: '5.0.0' });
    expect(rowById('claimed')).toMatchObject({ notified_at: NOTIFIED_AT, dismissed_at: dismissedAt });
    // The cron still records the update it found itself.
    expect(rowById('generated-3')).toMatchObject({
      winget_id: 'Own.Outdated',
      intune_app_id: 'intune-outdated',
      notified_at: null,
    });
  });

  it('still removes rows for evaluated apps that are up to date, including older Intune objects', async () => {
    state.tables.update_check_results = [
      updateRow('resolved', 'Own.Current', 'intune-current', { current_version: '2.0.0', latest_version: '3.0.0' }),
      updateRow('older-object', 'Own.Current', 'intune-current-old', { current_version: '2.0.0', latest_version: '3.0.0' }),
      updateRow('outdated', 'Own.Outdated', 'intune-outdated'),
      updateRow('teammate', 'Teammate.App', 'intune-teammate', { latest_version: '5.0.0' }),
    ];

    await runCron();

    expect(rowIds()).toEqual(['outdated', 'teammate']);
    // An unchanged pending update keeps its notified state.
    expect(rowById('outdated')).toMatchObject({ notified_at: NOTIFIED_AT, latest_version: '2.0.0' });
  });

  it('removes an older Intune object row while the newest deployment is still outdated', async () => {
    state.tables.upload_history.push(deployment('h5', 'Own.Outdated', 'intune-outdated-old', '0.9.0'));
    state.tables.update_check_results = [
      updateRow('older-object', 'Own.Outdated', 'intune-outdated-old', { current_version: '0.9.0' }),
    ];

    await runCron();

    expect(state.tables.update_check_results.map((row) => row.intune_app_id)).toEqual(['intune-outdated']);
  });

  it('keeps rows for apps it skipped because of an ignore policy', async () => {
    state.tables.upload_history.push(deployment('h4', 'Own.Ignored', 'intune-ignored', '1.0.0'));
    state.tables.app_update_policies = [
      { id: 'policy-ignore', user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Own.Ignored', policy_type: 'ignore', pinned_version: null },
    ];
    state.tables.update_check_results = [
      updateRow('ignored', 'Own.Ignored', 'intune-ignored', { latest_version: '4.0.0' }),
    ];

    await runCron();

    expect(rowIds()).toEqual(['generated-2', 'ignored']);
    expect(rowById('ignored')).toMatchObject({ notified_at: NOTIFIED_AT });
  });

  it.each([
    'upload_history:id,user_id,winget_id,version,display_name,intune_app_id,intune_tenant_id,deployed_at,removed_at,packaging_jobs(updateOnlyCompanion:package_config->updateOnlyCompanion)',
    'update_check_results:id, user_id, tenant_id, winget_id, intune_app_id, current_version, display_name, latest_version, is_managed, notified_at',
    'upsert', 'update_check_results:stale', 'update_check_results:cleanup', 'app_update_policies:*',
    'notification_preferences:user_id, notify_critical_only',
  ])('logs only the code for %s', async queryName => {
    const expectSafeLogs = captureLogs();
    state.tables.update_check_results = [updateRow('resolved', 'Own.Current', 'intune-current', { current_version: '2.0.0', latest_version: '3.0.0' })];
    state.failQuery = queryName;
    const response = await GET(new Request('http://localhost/api/cron/check-updates', { headers: { authorization: 'Bearer secret' } }));
    const body = await response.json();
    expect(body.error ?? body.errors?.[0]).toContain(state.failure.message);
    expectSafeLogs(body);
  });

  it('distinguishes a stuck page from an unknown database error', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      state.tables.upload_history = [{ ...state.tables.upload_history[0], id: null }];
      const response = await GET(new Request('http://localhost/api/cron/check-updates', { headers: { authorization: 'Bearer secret' } }));
      expect((await response.json()).error).toContain('Paged read did not return an advancing id');
      expect(JSON.stringify(log.mock.calls)).toContain('PAGE_STUCK');
    } finally {
      log.mockRestore();
    }
  });

  it('does not delete any rows when the deployment fetch fails', async () => {
    state.failDeployedFetch = true;
    state.tables.update_check_results = [
      updateRow('outdated', 'Own.Outdated', 'intune-outdated'),
      updateRow('teammate', 'Teammate.App', 'intune-teammate', { latest_version: '5.0.0' }),
    ];

    const body = await runCron();

    expect(body.success).toBe(false);
    expect(rowIds()).toEqual(['outdated', 'teammate']);
  });

  it('still drops rows nobody has re-detected for 30 days', async () => {
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    state.tables.update_check_results = [
      updateRow('abandoned', 'Teammate.App', 'intune-removed', { latest_version: '5.0.0', detected_at: old }),
      updateRow('teammate', 'Teammate.App', 'intune-teammate', { latest_version: '5.0.0' }),
    ];

    await runCron();

    expect(rowIds()).toContain('teammate');
    expect(rowIds()).not.toContain('abandoned');
  });

  it('skips the batch when existing update rows cannot be loaded', async () => {
    state.failPriorFetch = true;
    state.tables.update_check_results = [
      updateRow('outdated', 'Own.Outdated', 'intune-outdated'),
      updateRow('resolved', 'Own.Current', 'intune-current', { current_version: '2.0.0', latest_version: '3.0.0' }),
    ];

    const body = await runCron();

    expect(body.success).toBe(false);
    expect(body.updatesFound).toBe(0);
    // Nothing is rewritten with notified_at reset and nothing is deleted.
    expect(rowIds()).toEqual(['outdated', 'resolved']);
    expect(rowById('outdated')).toMatchObject({ notified_at: NOTIFIED_AT });
  });

  it('logs every collected error once the run finishes', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    state.failQuery = 'app_update_policies:*';

    try {
      const body = await runCron();

      expect(body.errors).toEqual([expect.stringContaining('Failed to fetch policies')]);
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringMatching(/^\[check-updates\] Finished with 1 error\(s\): Failed to fetch policies/)
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it('redacts and bounds the collected errors it logs', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    state.tables.app_update_policies = [
      {
        id: 'policy-auto',
        user_id: 'user-1',
        tenant_id: 'tenant-1',
        winget_id: 'Own.Outdated',
        policy_type: 'auto_update',
        is_enabled: true,
        deployment_config: {},
      },
    ];
    state.getLatestInstallerInfo.mockResolvedValue({ ok: true, info: { version: '2.0.0' } });
    state.triggerAutoUpdate.mockResolvedValue({
      success: false,
      error: 'Upload failed for https://blob.example.test/app.intunewin?sig=SIGNED123 with Bearer TOKEN456',
    });

    try {
      await runCron();

      const summary = consoleError.mock.calls
        .map((call) => String(call[0]))
        .find((line) => line.startsWith('[check-updates] Finished with'));
      expect(summary).toContain('Failed to trigger auto-update for Own.Outdated');
      expect(summary).toContain('[redacted URL]');
      expect(summary).toContain('Bearer [redacted]');
      expect(summary).not.toContain('SIGNED123');
      expect(summary).not.toContain('TOKEN456');
    } finally {
      consoleError.mockRestore();
    }
  });

  describe('hosted split updates', () => {
    const companion = {
      currentIntuneAppId: 'second', uploadHistoryId: 'second-upload', deployedVersion: '1.0.0',
      intuneDisplayName: 'App (Update Only)', assignments: [{ type: 'allDevices', intent: 'updateOnly' }],
      allowAvailableUninstall: true,
    };
    beforeEach(async () => {
      state.demand.mockReset().mockResolvedValue({ state: 'passed', candidateId: 'candidate', identity: {} });
      vi.stubEnv('HOSTED_ALLOW_AVAILABLE_UNINSTALL_ENABLED', 'false');
      vi.stubEnv('NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL', 'false');
      const { AutoUpdateTrigger } = await vi.importActual<typeof import('@/lib/auto-update/trigger')>('@/lib/auto-update/trigger');
      const trigger = new AutoUpdateTrigger('https://example.test', 'fixture');
      state.triggerAutoUpdate.mockImplementation(trigger.triggerAutoUpdate.bind(trigger));
      state.tables.tenant_consent = [{ tenant_id: 'tenant-1', is_active: true }];
      state.tables.app_update_policies = [{
        id: 'policy-auto', user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Own.Outdated',
        policy_type: 'auto_update', is_enabled: true, original_upload_history_id: 'h1', consecutive_failures: 0, updated_at: recent(),
        deployment_config: { architecture: 'x64', installerType: 'exe', installScope: 'machine', psadtConfig: { ...(await import('@/types/psadt')).DEFAULT_PSADT_CONFIG },
          allowAvailableUninstall: false, updateOnlyCompanion: structuredClone(companion) },
      }];
      state.getLatestInstallerInfo.mockImplementation(async () => ({ ok: true, info: {
        wingetId: 'Own.Outdated', latestVersion: state.catalog[0].latest_version, displayName: 'App',
        installerType: 'exe', installerUrl: 'https://example.test/setup.exe', installerSha256: 'a'.repeat(64),
      } }));
    });
    afterEach(() => { vi.unstubAllEnvs(); });

    it.each([false, true])('24 and 25 cancel both hosted jobs after removal or unreadable history (failure %s)', async failure => {
      const config = state.tables.app_update_policies[0].deployment_config as { updateOnlyCompanion: typeof companion };
      config.updateOnlyCompanion.allowAvailableUninstall = false;
      // Use current defaults so the separate pre-QA legacy migration has nothing to repair.
      Object.assign(config, { detectionRules: [], uninstallCommand: '' });
      const before = structuredClone(state.tables.app_update_policies[0]);
      state.afterSelect = table => {
        if (table !== 'packaging_jobs' || !state.tables.packaging_jobs.length) return;
        if (failure) state.failQuery = 'upload_history:removed_at';
        else state.tables.upload_history[0].removed_at = recent();
      };
      await runCron();
      expect(state.tables.packaging_jobs.map(row => row.status)).toEqual(['cancelled', 'cancelled']);
      expect(state.tables.auto_update_history[0].status).toBe('cancelled');
      expect(state.dispatch).not.toHaveBeenCalled();
      if (failure) {
        expect(state.tables.app_update_policies[0]).toEqual({ ...before, last_auto_update_at: expect.any(String),
          last_auto_update_version: null, active_update_history_id: null });
        state.afterSelect = null;
        state.failQuery = null;
        expect((await runCron()).autoUpdates.triggered).toBe(1);
        // Admission via QA resume leaves the second attempt pending until QA clears.
        expect(state.tables.packaging_jobs[2].status).toBe('awaiting_qa');
        expect(state.tables.auto_update_history.map(row => row.status)).toEqual(['cancelled', 'pending']);
      } else {
        expect(state.tables.app_update_policies[0]).toMatchObject({ deployment_config: null, policy_type: 'notify' });
      }
    });

    function failedSplit(status = 'failed') {
      const policy = state.tables.app_update_policies[0];
      const config = policy.deployment_config as { updateOnlyCompanion: typeof companion };
      config.updateOnlyCompanion.allowAvailableUninstall = false;
      Object.assign(policy, { last_auto_update_version: '2.0.0', consecutive_failures: 1 });
      Object.assign(state.tables.upload_history[0], { version: '2.0.0', packaging_job_id: 'main' });
      state.tables.packaging_jobs = [{
        id: 'old', winget_id: policy.winget_id, auto_update_policy_id: policy.id, user_id: policy.user_id, tenant_id: policy.tenant_id,
        version: '2.0.0', status, package_config: { updateOnlyCompanion: true, updateOnlyCompanionOf: 'main' },
      }];
      return policy;
    }

    const lookup = 'packaging_jobs:id,version,display_name,publisher,intune_app_url,intune_app_id,completed_at,packager_id,upload_history(removed_at,id,user_id,intune_tenant_id,winget_id,intune_app_id)';

    function directDeployment() {
      const policy = failedSplit('deployed');
      policy.last_auto_update_version = null;
      state.tables.upload_history[0].version = '1.0.0';
      Object.assign(state.tables.packaging_jobs[0], { packager_id: 'local', intune_app_id: 'new', completed_at: recent() });
      state.tables.upload_history.push({ ...deployment('history', 'Own.Outdated', 'new', '2.0.0'), packaging_job_id: 'old' });
      return policy;
    }

    it.each(['pending', 'settled'])('defers a direct companion that completes after refresh (%s)', async phase => {
      const policy = directDeployment();
      const job = state.tables.packaging_jobs[0];
      job.status = 'uploading';
      const recover = () => {
        state.tables.direct_packager_policies = [];
        const config = policy.deployment_config as Row;
        policy.deployment_config = { ...config, updateOnlyCompanion: {
          ...config.updateOnlyCompanion as Row, currentIntuneAppId: 'new', uploadHistoryId: 'history', deployedVersion: '2.0.0',
        } };
        policy.updated_at = '2026-07-14T05:10:01.000Z';
      };
      state.afterSelect = (table, projection) => {
        if (table + ':' + projection !== lookup) return;
        state.afterSelect = null;
        job.status = 'deployed';
        state.tables.direct_packager_policies = [{ job_id: job.id }];
        if (phase === 'settled') recover();
      };
      expect((await runCron()).autoUpdates.triggered).toBe(0);
      expect(state.afterSelect).toBeNull();
      expect(state.tables.packaging_jobs).toHaveLength(1);
      expect(state.tables.auto_update_history).toHaveLength(0);
      if (phase === 'pending') recover();
      expect((await runCron()).autoUpdates.triggered).toBe(1);
      expect(state.tables.packaging_jobs.slice(1)).toMatchObject([{ package_config: { separateUpdateOnlyApp: true } }]);
    });

    it('reuses the direct deployment when only the standard app needs another job', async () => {
      const policy = directDeployment();
      expect((await runCron()).autoUpdates.triggered).toBe(1);
      expect(state.tables.packaging_jobs.slice(1).map(job => job.package_config)).toEqual([
        expect.objectContaining({ separateUpdateOnlyApp: true }),
      ]);
      expect(policy.deployment_config).toMatchObject({ updateOnlyCompanion: {
        ...companion, allowAvailableUninstall: false, deployedVersion: '2.0.0', currentIntuneAppId: 'new', uploadHistoryId: 'history',
      } });
    });

    it('uses the direct deployment as the source for the next version', async () => {
      directDeployment();
      state.catalog[0].latest_version = '3.0.0';
      await runCron();
      expect(state.tables.packaging_jobs[2].package_config).toMatchObject({ sourceIntuneAppId: 'new' });
    });

    it('refreshes the direct deployment before retrying a companion alone', async () => {
      const policy = directDeployment();
      state.tables.upload_history[0].version = '2.0.0';
      await runCron();
      expect(policy.deployment_config).toMatchObject({ updateOnlyCompanion: { currentIntuneAppId: 'new' } });
      expect(state.tables.packaging_jobs).toHaveLength(1);
    });

    function missingHistory() {
      const policy = directDeployment();
      state.tables.upload_history.pop();
      Object.assign(state.tables.packaging_jobs[0], { display_name: 'App', publisher: 'Vendor', intune_app_url: 'url' });
      return policy;
    }

    it('holds while the packager retries history and recovers after the window', async () => {
      missingHistory();
      state.tables.packaging_jobs[0].completed_at = new Date(Date.now() - 7 * 60_000).toISOString();
      expect((await runCron()).autoUpdates.failed).toBe(1);
      expect(state.tables.packaging_jobs).toHaveLength(1);
      expect(state.tables.upload_history.some(row => row.id === 'old')).toBe(false);
      state.tables.packaging_jobs[0].completed_at = recent();
      expect((await runCron()).autoUpdates.triggered).toBe(1);
    });

    it.each([recent(), null])('repairs missing history for completion %s and queues only the standard app', async completed => {
      const policy = missingHistory();
      state.tables.packaging_jobs[0].completed_at = completed;
      expect((await runCron()).autoUpdates.triggered).toBe(1);
      expect(state.tables.upload_history).toContainEqual(expect.objectContaining({
        id: 'old', packaging_job_id: 'old', user_id: 'user-1', intune_tenant_id: 'tenant-1', winget_id: 'Own.Outdated',
        version: '2.0.0', display_name: 'App', publisher: 'Vendor', intune_app_id: 'new', intune_app_url: 'url',
      }));
      const repaired = state.tables.upload_history.find(row => row.id === 'old');
      if (completed) expect(repaired).toHaveProperty('deployed_at', completed);
      else expect(repaired).not.toHaveProperty('deployed_at');
      expect(policy.deployment_config).toMatchObject({ updateOnlyCompanion: { uploadHistoryId: 'old', currentIntuneAppId: 'new' } });
      expect(state.tables.packaging_jobs).toHaveLength(2);
      expect(state.tables.packaging_jobs[1].package_config).toMatchObject({ separateUpdateOnlyApp: true });
    });

    it('supersedes the repaired deployment for 3.0', async () => {
      missingHistory();
      state.catalog[0].latest_version = '3.0.0';
      expect((await runCron()).autoUpdates.triggered).toBe(1);
      expect(state.tables.packaging_jobs[2].package_config).toMatchObject({ sourceIntuneAppId: 'new' });
    });

    it.each(['old', 'unrelated'])('checks the job after a history insert conflict with %s', async jobId => {
      missingHistory();
      state.afterSelect = table => {
        if (table !== 'packaging_jobs') return;
        state.afterSelect = null;
        state.tables.upload_history.push({ ...deployment('old', 'Own.Outdated', 'new', '2.0.0'), packaging_job_id: jobId });
      };
      expect((await runCron()).autoUpdates.triggered).toBe(jobId === 'old' ? 1 : 0);
      expect(state.tables.packaging_jobs).toHaveLength(jobId === 'old' ? 2 : 1);
      expect(state.tables.upload_history.filter(row => row.id === 'old')).toHaveLength(1);
    });

    it('retries a failed repair on the next run without dispatching from stale settings', async () => {
      missingHistory();
      state.failQuery = 'upload_history:insert';
      expect((await runCron()).autoUpdates.failed).toBe(1);
      expect(state.tables.packaging_jobs).toHaveLength(1);
      state.failQuery = null;
      expect((await runCron()).autoUpdates.triggered).toBe(1);
    });

    it.each(['user_id', 'intune_tenant_id', 'intune_app_id'])('preserves contradictory history with another %s', async field => {
      const policy = directDeployment();
      const wrong = state.tables.upload_history.at(-1)!;
      Object.assign(wrong, { id: 'old', [field]: 'other' });
      expect((await runCron()).autoUpdates.triggered).toBe(1);
      expect(wrong[field]).toBe('other');
      const repair = state.tables.upload_history.find(row => row.packaging_job_id === 'old' && row.id !== 'old');
      expect(repair).toMatchObject({ user_id: 'user-1', intune_tenant_id: 'tenant-1', intune_app_id: 'new' });
      expect(policy.deployment_config).toMatchObject({ updateOnlyCompanion: { uploadHistoryId: repair!.id } });
    });

    it.each(['user_id', 'tenant_id'])('ignores a newer job with a different %s', async field => {
      const policy = directDeployment();
      state.tables.packaging_jobs.push({ ...state.tables.packaging_jobs[0], id: 'foreign', [field]: 'other',
        completed_at: new Date().toISOString(), intune_app_id: 'foreign' });
      expect((await runCron()).autoUpdates.triggered).toBe(1);
      expect(policy.deployment_config).toMatchObject({ updateOnlyCompanion: { currentIntuneAppId: 'new' } });
    });

    it('refreshes a companion missing its stored version', async () => {
      const policy = directDeployment();
      delete ((policy.deployment_config as Row).updateOnlyCompanion as Row).deployedVersion;
      expect((await runCron()).autoUpdates.triggered).toBe(1);
      expect(state.tables.packaging_jobs).toHaveLength(2);
    });

    it('ignores a direct deployment preceding a newer hosted deployment', async () => {
      const policy = directDeployment();
      state.tables.packaging_jobs.push({ ...state.tables.packaging_jobs[0], id: 'later', version: '1.0.0',
        completed_at: new Date().toISOString(), packager_id: null, intune_app_id: 'second' });
      await runCron();
      expect(policy.deployment_config).toMatchObject({ updateOnlyCompanion: { currentIntuneAppId: 'second' } });
      expect(state.tables.packaging_jobs[3].package_config).toMatchObject({ sourceIntuneAppId: 'second' });
    });

    it('fails closed if the direct deployment lookup fails', async () => {
      directDeployment();
      state.failQuery = lookup;
      expect((await runCron()).autoUpdates.failed).toBe(1);
      expect(state.tables.packaging_jobs).toHaveLength(1);
    });

    it('leaves a concurrent settings save intact and defers the update', async () => {
      const policy = directDeployment();
      state.afterSelect = table => {
        if (table !== 'packaging_jobs') return;
        policy.updated_at = new Date().toISOString();
        policy.deployment_config = { ...policy.deployment_config as Row, categories: ['saved'] };
      };
      expect((await runCron()).autoUpdates).toMatchObject({ skipped: 1, failed: 0 });
      expect(policy.deployment_config).toMatchObject({ categories: ['saved'] });
      expect(state.tables.packaging_jobs).toHaveLength(1);
    });

    it('does not replace a newer companion version with a direct deployment', async () => {
      const policy = directDeployment();
      state.tables.packaging_jobs[0].version = '0.9.0';
      await runCron();
      expect(policy.deployment_config).toMatchObject({ updateOnlyCompanion: { currentIntuneAppId: 'second' } });
      expect(state.tables.packaging_jobs[2].package_config).toMatchObject({ sourceIntuneAppId: 'second' });
    });

    it('avoids the direct deployment lookup for unsplit updates', async () => {
      delete (state.tables.app_update_policies[0].deployment_config as Row).updateOnlyCompanion;
      state.failQuery = lookup;
      expect((await runCron()).autoUpdates.triggered).toBe(1);
    });

    describe('manual updates', () => {
      const first = '11111111-1111-1111-1111-111111111111';
      const second = '22222222-2222-2222-2222-222222222222';
      const target = { winget_id: 'Own.Outdated', tenant_id: 'tenant-1' };
      async function manual(body: Row = target) {
        const { POST } = await import('@/app/api/updates/trigger/route');
        return POST(new NextRequest('http://localhost/api/updates/trigger', {
          method: 'POST', headers: { Authorization: 'Bearer fixture' }, body: JSON.stringify(body),
        }));
      }

      beforeEach(() => {
        state.dispatch.mockResolvedValue({ success: true });
        delete (state.tables.app_update_policies[0].deployment_config as Row).updateOnlyCompanion;
        state.tables.update_check_results = [
          updateRow('b', target.winget_id, second, { current_version: '1.2' }),
          updateRow('a', target.winget_id, first),
        ];
        state.tables.upload_history[0].intune_app_id = second;
      });

      it('rejects a single-row lookup for two cards', async () => {
        expect(await query('update_check_results').select('*').single()).toMatchObject({
          data: null, error: { code: 'PGRST116' },
        });
      });

      it.each(['upload_history:*,companion_job:packaging_jobs()', 'packaging_jobs:*'])(
        'stops manual and policy saves when reading %s fails', async failed => {
          const policy = state.tables.app_update_policies[0];
          policy.deployment_config = null;
          state.tables.upload_history[0].packaging_job_id = 'prior';
          state.tables.update_check_results.pop();
          state.failQuery = failed;
          const before = structuredClone(policy);
          const result = await (await manual({ ...target, intune_app_id: second })).json();
          expect(result.results[0]).toMatchObject({ success: false, error: 'Could not load deployment settings. Try again.' });
          expect(state.triggerAutoUpdate).not.toHaveBeenCalled();
          expect(policy).toEqual(before);
          const { POST } = await import('@/app/api/update-policies/route');
          const response = await POST(new NextRequest('http://localhost/api/update-policies', {
            method: 'POST', headers: { Authorization: 'Bearer fixture' },
            body: JSON.stringify({ ...target, policy_type: 'auto_update' }),
          }));
          expect(response.status).toBe(503);
          expect(await response.json()).toEqual({ error: 'Could not load deployment settings. Try again.' });
          expect(policy).toEqual(before);
        });

      it.each(['deployment', 'catalog', 'conflict'])('repairs missing settings from %s safely', async source => {
        const policy = state.tables.app_update_policies[0];
        const settings = { policy_type: 'pin_version', pinned_version: '1', is_enabled: false, auto_update_scope: 'minor' };
        Object.assign(policy, settings, { deployment_config: null, original_upload_history_id: null });
        if (source === 'catalog') {
          state.tables.upload_history = [];
          const token = vi.spyOn(await import('@/lib/intune/graph-client'), 'getServicePrincipalTokenResult')
            .mockResolvedValue({ ok: true, token: 'fixture' });
          const read = vi.spyOn(await import('@/lib/intune-api'), 'readWin32AllowAvailableUninstall')
            .mockResolvedValue({ status: 'hit', value: false });
          onTestFinished(() => { token.mockRestore(); read.mockRestore(); });
          vi.mocked(getCatalogSource).mockReturnValueOnce({
            getAppNamePublisher: async () => ({ name: 'App', publisher: 'Vendor' }),
          } as unknown as CatalogSource).mockReturnValueOnce({
            getVersionInstallerInfo: async () => ({ installer_url: 'https://example.test/setup.exe', installer_type: 'exe' }),
          } as unknown as CatalogSource);
        } else {
          state.tables.upload_history[0].packaging_job_id = 'prior';
          state.tables.packaging_jobs = [{ id: 'prior', status: 'deployed', display_name: 'App', architecture: 'x64',
            installer_type: 'exe', install_scope: 'machine', package_config: { allowAvailableUninstall: false } }];
        }
        if (source === 'conflict') state.afterSelect = table => {
          if (table === 'app_update_policies') policy.updated_at = new Date().toISOString();
        };
        const result = await (await manual()).json();
        expect(policy).toMatchObject(settings);
        if (source === 'conflict') {
          expect(result.results[0].error).toMatch(/try again/i);
          expect(policy.deployment_config).toBeNull();
          expect(state.triggerAutoUpdate).not.toHaveBeenCalled();
          return;
        }
        expect(result, JSON.stringify(result)).toMatchObject({ triggered: 1 });
        expect(policy.original_upload_history_id).toBe(source === 'catalog' ? null : 'h1');
        expect(policy.deployment_config).toMatchObject({ displayName: 'App' });
        expect(state.tables.packaging_jobs.at(-1)).toMatchObject({ version: '2.0.0' });
      });

      it.each(['exact', 'latest', 'ordered'])('selects the %s check result', async mode => {
        if (mode !== 'latest') state.tables.upload_history = [];
        const response = await manual({ ...target, intune_app_id: mode === 'exact' ? second : undefined });
        expect(await response.json()).toMatchObject({ triggered: 1, results: [{ intune_app_id: mode === 'ordered' ? first : second }] });
        expect(state.triggerAutoUpdate.mock.calls[0][1]).toMatchObject({
          currentIntuneAppId: mode === 'ordered' ? first : second, currentVersion: mode === 'ordered' ? '1.0.0' : '1.2',
        });
      });

      it('starts one job for two cards of one package', async () => {
        const response = await manual({ updates: [first, second].map(intune_app_id => ({ ...target, intune_app_id })) });
        expect(await response.json()).toMatchObject({ triggered: 1, failed: 0, results: [{ success: true, intune_app_id: first }, { code: 'UPDATE_IN_PROGRESS', intune_app_id: second }] });
        expect(state.tables.packaging_jobs).toHaveLength(1);
      });

      it('admits one pair when two manual requests both pass the active-job check', async () => {
        const policy = state.tables.app_update_policies[0];
        Object.assign(policy.deployment_config as Row, { detectionRules: [], uninstallCommand: '',
          updateOnlyCompanion: { ...companion, allowAvailableUninstall: false } });
        let release!: () => void;
        const both = new Promise<void>(resolve => { release = resolve; });
        state.demand.mockImplementation(async () => {
          if (state.demand.mock.calls.length === 2) release();
          await both;
          return { state: 'passed', candidateId: 'candidate', identity: {} };
        });
        const results = await Promise.all([manual(), manual()].map(async request => (await request).json()));
        expect(results.map(r => r.triggered).sort()).toEqual([0, 1]);
        expect(results.find(r => !r.triggered)).toMatchObject({ failed: 0, results: [{ code: 'UPDATE_IN_PROGRESS' }] });
        const [standard, child] = state.tables.packaging_jobs;
        expect(state.tables.packaging_jobs).toHaveLength(2);
        expect(child.package_config).toMatchObject({ updateOnlyCompanionOf: standard.id });
        expect(state.dispatch).toHaveBeenCalledTimes(2);
        const history = state.tables.auto_update_history;
        expect(history).toHaveLength(2);
        expect(history.find(h => h.id === policy.active_update_history_id)?.packaging_job_id).toBe(standard.id);
        expect(history.find(h => h.id !== policy.active_update_history_id)).toMatchObject({ status: 'cancelled',
          error_message: 'Another request already started this update.' });
        expect(policy.consecutive_failures).toBe(0);
      });

      it('reports the version as already requested after a thrown dispatch is deferred for retry', async () => {
        state.dispatch.mockImplementationOnce(async (_inputs, _token, options) => {
          await options.beforeDispatch();
          await options.beforeRunCapture();
          throw new Error('Dispatch failed');
        });
        const response = await manual({ updates: [first, second].map(intune_app_id => ({ ...target, intune_app_id })) });
        expect(state.tables.packaging_jobs).toMatchObject([{ status: 'awaiting_qa', qa_resume_due_at: expect.any(String) }]);
        expect(await response.json()).toMatchObject({ triggered: 0, failed: 1, results: [
          { intune_app_id: first, success: false, error: 'Dispatch failed' },
          { intune_app_id: second, skipped: true, code: 'UPDATE_IN_PROGRESS', error: expect.stringMatching(/already requested/i) },
        ] });
      });

      it('does not repackage a failed dispatch for the second card', async () => {
        state.dispatch.mockRejectedValueOnce(new QaGateNotPassedError({
          wingetId: target.winget_id, version: '2.0.0', architecture: 'x64',
          installerSha256: 'a'.repeat(64), packageProfileSha256: 'b'.repeat(64), reason: 'missing',
        }));
        const response = await manual({ updates: [first, second].map(intune_app_id => ({ ...target, intune_app_id })) });
        expect(await response.json()).toMatchObject({ triggered: 0, failed: 2, results: [
          { intune_app_id: first, success: false },
          { intune_app_id: second, success: false, error: expect.stringMatching(/did not start/i) },
        ] });
        expect(state.tables.packaging_jobs.map(job => job.status)).toEqual(['cancelled']);
      });

      it('distinguishes a missing card from a private database failure', async () => {
        state.tables.update_check_results.shift();
        const missing = await manual({ ...target, intune_app_id: second });
        expect((await missing.json()).results[0].error).toMatch(/Update not found.*refresh/i);
        state.failQuery = 'update_check_results:*';
        const failed = await (await manual()).json();
        expect(failed.results[0].error).toMatch(/could not load/i);
        expect(JSON.stringify(failed)).not.toContain('tenant-secret');
      });

      it('rejects invalid IDs before processing any cards', async () => {
        const invalid = { ...target, intune_app_id: ['invalid'] };
        expect((await manual(invalid)).status).toBe(400);
        expect((await manual({ updates: [target, invalid] })).status).toBe(400);
        expect(state.triggerAutoUpdate).not.toHaveBeenCalled();
      });
    });

    it('creates both jobs on the next manual update after the QA gate cancels dispatch', async () => {
      const { POST } = await import('@/app/api/updates/trigger/route');
      const policy = state.tables.app_update_policies[0];
      ((policy.deployment_config as Row).updateOnlyCompanion as Row).allowAvailableUninstall = false;
      state.tables.update_check_results = [updateRow('update', 'Own.Outdated', 'intune-outdated')];
      const update = () => POST(new NextRequest('http://localhost/api/updates/trigger', {
        method: 'POST', headers: { Authorization: 'Bearer fixture' },
        body: JSON.stringify({ winget_id: policy.winget_id, tenant_id: policy.tenant_id }),
      })).then(response => response.json());
      state.dispatch.mockRejectedValueOnce(new QaGateNotPassedError({
        wingetId: 'Own.Outdated', version: '2.0.0', architecture: 'x64',
        installerSha256: 'a'.repeat(64), packageProfileSha256: 'b'.repeat(64), reason: 'missing',
      })).mockResolvedValue({ success: true });
      expect(await update()).toMatchObject({ failed: 1 });
      expect(state.tables.packaging_jobs.map(job => job.status)).toEqual(['cancelled', 'cancelled']);
      expect(await update()).toMatchObject({ triggered: 1 });
      expect(state.tables.packaging_jobs.slice(2).map(job => (job.package_config as Row).updateOnlyCompanion))
        .toEqual([undefined, true]);
    });

    it('creates both jobs after Retry safely skips a duplicate of the older companion', async () => {
      const features = await import('@/lib/features');
      const flags = vi.spyOn(features, 'getFeatureFlags').mockReturnValue({
        ...features.getFeatureFlags(), pipeline: true, localPackager: false,
      });
      onTestFinished(() => flags.mockRestore());
      const { POST } = await import('@/app/api/package/route');
      const policy = failedSplit();
      policy.last_auto_update_version = null;
      state.tables.upload_history[0].version = '1.0.0';
      const jobs = state.tables.packaging_jobs;
      Object.assign(jobs[0], {
        display_name: 'App', architecture: 'x64', installer_type: 'exe', install_scope: 'machine',
        installer_url: 'https://example.test/setup.exe', installer_sha256: 'a'.repeat(64),
        package_config: { ...jobs[0].package_config as Row, forceCreate: true, assignments: companion.assignments },
      });
      state.dispatch.mockResolvedValueOnce({ success: true });
      const response = await POST(new NextRequest('http://localhost/api/package', {
        method: 'POST', headers: { Authorization: 'Bearer fixture' },
        body: JSON.stringify({ items: [], retryCompanionJobId: 'old', forceCreate: false }),
      }));
      expect(await response.json()).toMatchObject({ success: true });
      expect(jobs[1].package_config).toMatchObject({ updateOnlyCompanion: true, forceCreate: false });
      jobs[1].status = 'duplicate_skipped';
      await runCron();
      expect(jobs.slice(2).map(job => (job.package_config as Row).updateOnlyCompanion)).toEqual([undefined, true]);
    });

    it.each(['archived_at', 'cancelled_at'])('creates both jobs after a queued companion gets %s', async field => {
      const policy = failedSplit('queued');
      policy.last_auto_update_version = null;
      state.tables.upload_history[0].version = '1.0.0';
      const jobs = state.tables.packaging_jobs;
      jobs[0][field] = recent();
      await runCron();
      expect(jobs.slice(1).map(job => (job.package_config as Row).updateOnlyCompanion)).toEqual([undefined, true]);
    });

    it.each([null, 'admin'])('respects cancelled_by %s on a queued companion with cancelled_at', async actor => {
      failedSplit('queued');
      Object.assign(state.tables.packaging_jobs[0], { cancelled_at: recent(), cancelled_by: actor });
      expect((await runCron()).autoUpdates.triggered).toBe(actor ? 0 : 1);
    });

    it.each([null, '123'])('only ignores pre-dispatch redundant companions with no run (%s)', async runId => {
      failedSplit();
      const jobs = state.tables.packaging_jobs;
      for (const id of ['sibling-a', 'sibling-b']) jobs.push({ ...jobs[0], id, archived_at: recent(),
        status: 'duplicate_skipped', error_code: 'QA_REDUNDANT_COMPANION', github_run_id: runId });
      expect((await runCron()).autoUpdates.triggered).toBe(runId ? 0 : 1);
    });

    it('retries the companion alone after a manual duplicate skip', async () => {
      failedSplit();
      const jobs = state.tables.packaging_jobs;
      jobs.push({ ...jobs[0], id: 'manual', auto_update_policy_id: null, status: 'duplicate_skipped' });
      await runCron();
      expect(jobs.slice(2).map(job => (job.package_config as Row).updateOnlyCompanion)).toEqual([true]);
    });

    it.each(['packaging', 'completed', 'deployed', 'uncertain', 'cancelled'])('respects manual companion status %s', async status => {
      const policy = failedSplit();
      const jobs = state.tables.packaging_jobs;
      jobs.push({ ...jobs[0], id: 'manual', auto_update_policy_id: null, status,
        ...(status === 'uncertain' && { status: 'failed', error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED' }),
        ...(status === 'cancelled' && { cancelled_by: 'admin', cancelled_at: recent() }) });
      await runCron();
      expect(jobs).toHaveLength(2);
      expect(policy.last_auto_update_at).toBeUndefined();
      expect(state.demand).not.toHaveBeenCalled();
      policy.last_auto_update_version = null;
      state.tables.upload_history[0].version = '1.0.0';
      await runCron();
      expect(jobs).toHaveLength(status === 'packaging' ? 2 : 4);
      if (status === 'packaging') expect(await state.triggerAutoUpdate.mock.results.at(-1)?.value).toMatchObject({
        skipped: true, code: 'UPDATE_IN_PROGRESS', skipReason: expect.stringContaining('Check Deployments'),
      });
    });

    it('retries system cancellations and counts only this policy toward the limit', async () => {
      failedSplit('cancelled');
      const jobs = state.tables.packaging_jobs;
      jobs[0].cancelled_at = recent();
      for (const id of ['manual', 'other']) jobs.push({ ...jobs[0], id, status: 'failed', auto_update_policy_id: null });
      expect((await runCron()).autoUpdates.triggered).toBe(1);
    });

    it('requires a prior attempt by this policy before asking for QA', async () => {
      const policy = failedSplit();
      state.tables.packaging_jobs[0].auto_update_policy_id = null;
      await runCron();
      expect(policy.last_auto_update_at).toBeUndefined();
      expect(state.demand).not.toHaveBeenCalled();
    });

    it('stops before QA and claim after three system cancellations', async () => {
      const policy = failedSplit('cancelled');
      const jobs = state.tables.packaging_jobs;
      jobs[0].cancelled_at = recent();
      for (const id of ['a', 'b']) jobs.push({ ...jobs[0], id });
      await runCron();
      expect(policy.last_auto_update_at).toBeUndefined();
      expect(state.demand).not.toHaveBeenCalled();
    });

    it('loses the claim to a concurrent policy edit', async () => {
      const policy = failedSplit();
      state.demand.mockImplementationOnce(async () => {
        policy.updated_at = '2030-01-01T00:00:00Z';
        return { state: 'passed', candidateId: 'candidate', identity: {} };
      });
      await runCron();
      expect(state.demand).toHaveBeenCalledOnce();
      expect(policy.last_auto_update_at).toBeUndefined();
      expect(state.tables.packaging_jobs).toHaveLength(1);
    });

    it.each(['failed', 'deployed'])('reads a second companion page before retrying after %s', async status => {
      const policy = failedSplit();
      state.maxRows = 1;
      const jobs = state.tables.packaging_jobs;
      jobs.push({ ...jobs[0], id: 'z-last', status });
      expect((await runCron()).autoUpdates).toMatchObject({ failed: 0, triggered: status === 'failed' ? 1 : 0 });
      if (status === 'deployed') expect(policy.last_auto_update_at).toBeUndefined();
    });

    it.each(['standard', 'split', 'companion'])('holds an unknown %s publication across checks but schedules a new release', async mode => {
      const policy = failedSplit();
      const jobs = state.tables.packaging_jobs;
      const unknown = jobs[0];
      if (mode !== 'companion') state.tables.upload_history[0].version = '1.0.0';
      if (mode === 'standard') {
        delete (policy.deployment_config as Row).updateOnlyCompanion;
        unknown.package_config = {};
      }
      Object.assign(unknown, { archived_at: recent(), error_code: 'WORKFLOW_RESULT_UNKNOWN',
        github_run_id: '123', callback_run_id: '123', auto_update_policy_id: mode === 'split' ? null : policy.id });
      state.maxRows = 1;
      jobs.unshift({ ...unknown, id: 'first', error_code: null, auto_update_policy_id: null });
      for (const marker of ['2.0.0', null]) {
        policy.last_auto_update_version = marker;
        expect((await runCron()).autoUpdates).toMatchObject({ triggered: 0, skipped: 1, failed: 0 });
        expect(jobs).toHaveLength(2);
        expect(state.tables.auto_update_history).toHaveLength(0);
        expect(policy.last_auto_update_at).toBeUndefined();
      }
      state.catalog[0].latest_version = '3.0.0';
      expect((await runCron()).autoUpdates.triggered).toBe(1);
      expect(jobs.slice(2).map(job => job.version)).toEqual(mode === 'standard' ? ['3.0.0'] : ['3.0.0', '3.0.0']);
    });

    it.each([
      ['WORKFLOW_START_UNCONFIRMED', {}, true],
      ['WORKFLOW_INITIAL_CALLBACK_TIMEOUT', { github_run_id: '123' }, true],
      ['WORKFLOW_PACKAGING_CALLBACK_TIMEOUT', { callback_run_id: '123', progress_percent: 50 }, true],
      ['WORKFLOW_UPLOAD_CALLBACK_TIMEOUT', {}, false],
      ['WORKFLOW_START_UNCONFIRMED', { progress_percent: 70 }, false],
      ['WORKFLOW_INITIAL_CALLBACK_TIMEOUT', { intune_app_id: 'app' }, false],
      ['WORKFLOW_PACKAGING_CALLBACK_TIMEOUT', { intune_app_url: 'https://intune.microsoft.com/app' }, false],
      ['WORKFLOW_PACKAGING_CALLBACK_TIMEOUT', { upload_started_at: recent() }, false],
      ['WORKFLOW_PACKAGING_CALLBACK_TIMEOUT', { error_details: { intuneResourceState: 'retained_committed_app' } }, false],
    ] as const)('checks standard retry admission after %s with %j', async (error_code, evidence, safe) => {
      const policy = failedSplit();
      delete (policy.deployment_config as Row).updateOnlyCompanion;
      state.tables.upload_history[0].version = '1.0.0';
      const jobs = state.tables.packaging_jobs;
      Object.assign(jobs[0], { package_config: {}, error_code, ...evidence });
      expect((await runCron()).autoUpdates.triggered).toBe(safe ? 1 : 0);
      expect(jobs).toHaveLength(safe ? 2 : 1);
    });

    it.each(['user_id', 'tenant_id', 'winget_id'])('ignores unknown publications for another %s', async field => {
      failedSplit();
      const jobs = state.tables.packaging_jobs;
      jobs.push({ ...jobs[0], id: 'other', [field]: 'other', error_code: 'WORKFLOW_RESULT_UNKNOWN', github_run_id: '123' });
      expect((await runCron()).autoUpdates.triggered).toBe(1);
    });

    it.each([
      ['retained_reconciliation_failed', false], ['retained_committed_app', false], ['not_applicable', false],
      ['create_refused', true], ['deleted_uncommitted_app', true], ['create_not_attempted', true],
    ] as const)('checks the prior companion upload before retrying %s', async (intuneResourceState, safe) => {
      failedSplit();
      const jobs = state.tables.packaging_jobs;
      Object.assign(jobs[0], { callback_run_id: '123', github_run_id: '123', upload_started_at: recent(),
        error_details: { intuneResourceState } });
      expect((await runCron()).autoUpdates.triggered).toBe(safe ? 1 : 0);
      expect(jobs).toHaveLength(safe ? 2 : 1);
      if (!safe) expect(state.demand).not.toHaveBeenCalled();
    });

    it.each([{ error_code: 'WORKFLOW_RESULT_UNKNOWN' }, { upload_started_at: recent() },
      { error_details: { intuneResourceState: 'retained_committed_app' } }, { progress_percent: 70 },
      { intune_app_id: 'app' }, { intune_app_url: 'https://intune.microsoft.com/app' },
    ])('rechecks publication evidence after claiming a companion retry %j', async evidence => {
      const policy = failedSplit();
      state.afterSelect = table => {
        if (table === 'app_update_policies' && policy.last_auto_update_at) {
          Object.assign(state.tables.packaging_jobs[0], evidence, { callback_run_id: '123' });
        }
      };
      expect((await runCron()).autoUpdates.triggered).toBe(0);
      expect(policy.last_auto_update_at).toBeTruthy();
      expect(state.tables.packaging_jobs).toHaveLength(1);
    });

    it('finds a split policy beyond a capped first page', async () => {
      const policy = failedSplit();
      state.maxRows = 1;
      state.tables.app_update_policies.unshift({ ...policy, id: 'a', winget_id: 'Other.App' });
      expect((await runCron()).autoUpdates.triggered).toBe(1);
    });

    it('holds a retry if the installer changed version', async () => {
      failedSplit();
      state.getLatestInstallerInfo.mockResolvedValue({ ok: true, info: { latestVersion: '3.0.0' } });
      await runCron();
      expect(state.getLatestInstallerInfo).toHaveBeenCalled();
      expect(state.triggerAutoUpdate).not.toHaveBeenCalled();
    });

    it('allows a failed dispatch with a linked run', async () => {
      failedSplit();
      Object.assign(state.tables.packaging_jobs[0], { error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED', github_run_id: '42' });
      expect((await runCron()).autoUpdates.triggered).toBe(1);
    });

    it('releases the companion claim and preserves the last retry after an unreadable source', async () => {
      const policy = failedSplit();
      policy.last_auto_update_at = null;
      Object.assign(policy.deployment_config as Row, { detectionRules: [], uninstallCommand: '' });
      const before = structuredClone(policy);
      const jobs = state.tables.packaging_jobs;
      jobs.push({ ...jobs[0], id: 'also-failed' });
      state.afterSelect = table => {
        if (table === 'packaging_jobs' && jobs.length === 3) state.failQuery = 'upload_history:removed_at';
      };
      expect((await runCron()).autoUpdates.triggered).toBe(0);
      expect(jobs[2].status).toBe('cancelled');
      expect(policy).toEqual(before);
      state.failQuery = null;
      state.afterSelect = null;
      expect((await runCron()).autoUpdates.triggered).toBe(1);
    });

    it('claims a failed companion once across overlapping checks', async () => {
      const policy = failedSplit();
      await Promise.all([runCron(), runCron()]);
      expect(state.tables.packaging_jobs).toHaveLength(2);
      expect(state.tables.packaging_jobs[1]).toMatchObject({ status: 'awaiting_qa', package_config: {
        updateOnlyCompanion: true, updateOnlyCompanionOf: 'main', assignments: companion.assignments, sourceIntuneAppId: 'second',
      } });
      expect(state.tables.packaging_jobs[1].package_config).not.toHaveProperty('autoUpdateHistoryId');
      expect(state.tables.auto_update_history).toHaveLength(0);
      expect(policy).toMatchObject({ consecutive_failures: 1, is_enabled: true, last_auto_update_version: '2.0.0' });
      state.tables.packaging_jobs[1].status = 'failed';
      expect((await runCron()).autoUpdates.triggered).toBe(0);
    });

    it('holds a standard update while the deployed companion still has a pending policy write', async () => {
      const policy = failedSplit('deployed');
      policy.last_auto_update_version = null;
      state.tables.upload_history[0].version = '1.0.0';
      const config = state.tables.packaging_jobs[0].package_config as Row;
      config.pendingPackagerPolicy = 'saving:1:absent';
      expect((await runCron()).autoUpdates.triggered).toBe(0);
      expect(state.tables.packaging_jobs).toHaveLength(1);
      expect(policy.last_auto_update_at).toBeUndefined();
      delete config.pendingPackagerPolicy;
      expect((await runCron()).autoUpdates.triggered).toBe(1);
    });

    it('fails closed on a companion read error without charging the policy', async () => {
      const policy = failedSplit();
      state.failQuery = 'packaging_jobs:companion-attempts';
      expect((await runCron()).autoUpdates.failed).toBe(1);
      expect(state.tables.packaging_jobs).toHaveLength(1);
      expect(policy.consecutive_failures).toBe(1);
      expect(policy.last_auto_update_at).toBeUndefined();
    });

    it('does not read companion jobs for an unsplit update', async () => {
      delete (state.tables.app_update_policies[0].deployment_config as Row).updateOnlyCompanion;
      state.failQuery = 'packaging_jobs:companion-attempts';
      expect((await runCron()).autoUpdates.triggered).toBe(1);
      expect(state.tables.packaging_jobs).toHaveLength(1);
    });

    it('does not charge a failed companion insert to the standard app', async () => {
      const policy = failedSplit();
      state.failQuery = 'packaging_jobs:insert';
      expect((await runCron()).autoUpdates.failed).toBe(1);
      expect(policy).toMatchObject({ consecutive_failures: 1, is_enabled: true, last_auto_update_version: '2.0.0' });
      expect(policy.last_auto_update_at).toBeTruthy();
      state.failQuery = null;
      expect((await runCron()).autoUpdates.triggered).toBe(0);
      policy.last_auto_update_at = '2020-01-01T00:00:00Z';
      expect((await runCron()).autoUpdates.triggered).toBe(1);
    });

    it('rechecks companion jobs after claiming the policy', async () => {
      const policy = failedSplit();
      state.afterSelect = table => {
        if (table === 'app_update_policies' && policy.last_auto_update_at) state.tables.packaging_jobs[0].status = 'deployed';
      };
      expect((await runCron()).autoUpdates.triggered).toBe(0);
      expect(policy.last_auto_update_at).toBeTruthy();
      expect(state.tables.packaging_jobs).toHaveLength(1);
    });

    it.each(['awaiting_qa', 'blocked_upstream', 'queued', 'packaging', 'uploading', 'completed', 'deployed', 'duplicate_skipped', 'cancelled', 'uncertain', 'unsupported'])(
      'holds a failed companion with %s', async status => {
        const policy = failedSplit();
        const job = state.tables.packaging_jobs[0];
        if (status === 'unsupported') ((policy.deployment_config as Row).updateOnlyCompanion as Row).allowAvailableUninstall = true;
        else if (status === 'uncertain') job.error_details = { workflow_dispatch_unconfirmed_at: recent() };
        else state.tables.packaging_jobs.push({ ...job, id: 'other', status });
        const count = state.tables.packaging_jobs.length;
        await runCron();
        expect(state.tables.packaging_jobs).toHaveLength(count);
      });

    it('counts archived companion failures only for the target version', async () => {
      failedSplit();
      const jobs = state.tables.packaging_jobs;
      for (const id of ['a', 'b']) jobs.push({ ...jobs[0], id, archived_at: recent() });
      await runCron();
      expect(jobs).toHaveLength(3);
      state.catalog[0].latest_version = '3.0.0';
      await runCron();
      expect(jobs.slice(3).map(job => job.version)).toEqual(['3.0.0', '3.0.0']);
    });

    it.each(['queued', 'deployed'])('handles a %s companion during standard retry', async status => {
      const policy = failedSplit(status);
      policy.last_auto_update_version = null;
      state.tables.upload_history[0].version = '1.0.0';
      await runCron();
      expect(state.tables.packaging_jobs).toHaveLength(status === 'queued' ? 1 : 3);
    });

    it.each([
      ['msp_user_memberships:user_id, msp_organization_id, user_tenant_id, msp_organizations!inner(primary_tenant_id)', 'Could not check MSP memberships'],
      ['msp_managed_tenants:msp_organization_id, tenant_id', 'Could not check MSP tenant links'],
      ['app_update_policies:id', 'policy read failed'],
      ['auto_update_history:count', 'update count failed'],
      ['auto_update_history:cooldown', 'cooldown read failed'],
      ['auto_update_history:insert', 'Failed to create history record'],
      ['packaging_jobs:insert', 'Failed to create packaging job'],
    ])('preserves %s failure in the response only', async (queryName, prefix) => {
      const expectSafeLogs = captureLogs();
      if (queryName.startsWith('msp_managed_tenants')) {
        state.tables.msp_user_memberships = [{ user_id: 'user-1', msp_organization_id: 'org', user_tenant_id: 'home' }];
      }
      state.failQuery = queryName;
      const body = await runCron();
      expect(body.errors).toContainEqual(expect.stringContaining(prefix + ': ' + state.failure.message));
      expectSafeLogs(body);
    });

    it('keeps a thrown database error out of the per-update summary', async () => {
      const expectSafeLogs = captureLogs();
      state.triggerAutoUpdate.mockRejectedValueOnce(Object.assign(new Error(state.failure.message), state.failure));
      const body = await runCron();
      expect(body.errors).toContainEqual(expect.stringContaining(state.failure.message));
      expectSafeLogs(body);
    });

    it('queues only the standard app and explains the remedy in update history', async () => {
      const config = state.tables.app_update_policies[0].deployment_config as Row;
      delete config.allowAvailableUninstall;
      const psadtConfig = config.psadtConfig;
      delete config.psadtConfig;
      state.tables.upload_history[0].packaging_job_id = 'standard';
      state.tables.upload_history.push({
        ...deployment('second-upload', 'Own.Outdated', 'second', '1.0.0', '2026-10-01T00:00:00Z'),
        packaging_job_id: 'companion', intuneDisplayName: companion.intuneDisplayName,
      });
      state.tables.packaging_jobs = [
        { id: 'standard', package_config: { psadtConfig } },
        { id: 'companion', package_config: { updateOnlyCompanion: true, intuneDisplayName: companion.intuneDisplayName,
          allowAvailableUninstall: true,
          psadtConfig: { ...(psadtConfig as Row), deployMode: 'Interactive' } } },
      ];
      const result = await runCron();
      await expect(state.triggerAutoUpdate.mock.results[0].value).resolves.toMatchObject({ success: true });
      expect(result.autoUpdates).toMatchObject({ triggered: 1, failed: 0 });
      expect(state.tables.packaging_jobs.slice(2)).toMatchObject([{ status: 'awaiting_qa',
        package_config: { sourceIntuneAppId: 'intune-outdated' } }]);
      expect(state.tables.auto_update_history).toMatchObject([{ packaging_job_id: state.tables.packaging_jobs[2].id,
        error_message: expect.stringMatching(/turn off "Allow available uninstall" on the Update Only app/i) }]);
      expect(state.tables.app_update_policies[0]).toMatchObject({ consecutive_failures: 0,
        last_auto_update_version: '2.0.0', deployment_config: { psadtConfig, updateOnlyCompanion: companion } });
    });

    it('does not repeat the standard update or warning on the next scheduled run', async () => {
      expect((await runCron()).autoUpdates.triggered).toBe(1);
      state.tables.packaging_jobs[0].status = 'deployed';
      state.tables.upload_history[0].version = '2.0.0';
      expect((await runCron()).autoUpdates.triggered).toBe(0);
      expect(state.tables.packaging_jobs).toHaveLength(1);
      expect(state.tables.auto_update_history).toHaveLength(1);
    });

    it('uses the preserved companion source on the next release after uninstall is turned off', async () => {
      expect((await runCron()).autoUpdates.triggered).toBe(1);
      state.tables.packaging_jobs[0].status = 'deployed';
      state.tables.upload_history[0].version = '2.0.0';
      state.tables.auto_update_history[0].triggered_at = '2026-01-01T00:00:00Z';
      const config = state.tables.app_update_policies[0].deployment_config as { updateOnlyCompanion: typeof companion };
      config.updateOnlyCompanion.allowAvailableUninstall = false;
      state.catalog[0].latest_version = '3.0.0';
      expect((await runCron()).autoUpdates.triggered).toBe(1);
      expect(state.tables.packaging_jobs).toHaveLength(3);
      expect(state.tables.packaging_jobs[2]).toMatchObject({ version: '3.0.0', package_config: {
        updateOnlyCompanion: true, sourceIntuneAppId: 'second', assignments: companion.assignments,
      } });
    });
  });

  it.each(['POLICY_CHANGED', 'SAVED_SETTINGS_UNVERIFIED', 'UNINSTALL_DETECTION_INVALID'])('logs %s without tenant details', async code => {
    state.tables.app_update_policies = [{
      id: 'policy-auto', user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Own.Outdated',
      policy_type: 'auto_update', is_enabled: true, deployment_config: {},
    }];
    state.getLatestInstallerInfo.mockResolvedValue({ ok: true, info: { version: '2.0.0' } });
    state.triggerAutoUpdate.mockResolvedValue({ success: false, skipped: true,
      code, skipReason: 'Private detail.' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await runCron()).autoUpdates.skipped).toBe(1);
      expect(warn).toHaveBeenCalledWith(code !== 'UNINSTALL_DETECTION_INVALID'
        ? `[auto-update] Skipped update (${code})` : '[auto-update] Own.Outdated skipped (UNINSTALL_DETECTION_INVALID)');
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ['RATE_LIMIT_UNVERIFIED', 'Rate limit could not be verified (update count failed: timeout)', 'Rate limit could not be verified'],
    ['CURATED_RELEASE_UNAVAILABLE', 'Package configuration differs from the approved release.', 'CURATED_RELEASE_UNAVAILABLE'],
    ['CURATED_CATALOG_EXPIRED', 'Catalog expired.', 'CURATED_CATALOG_EXPIRED'],
  ])('reports a %s skip as an error', async (code, skipReason, prefix) => {
    state.tables.app_update_policies = [
      {
        id: 'policy-auto',
        user_id: 'user-1',
        tenant_id: 'tenant-1',
        winget_id: 'Own.Outdated',
        policy_type: 'auto_update',
        is_enabled: true,
        deployment_config: {},
      },
    ];
    state.getLatestInstallerInfo.mockResolvedValue({ ok: true, info: { version: '2.0.0' } });
    state.triggerAutoUpdate.mockResolvedValue({
      success: false,
      skipped: true,
      code,
      skipReason,
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const body = await runCron();

      expect(body.autoUpdates).toMatchObject({ skipped: 1, failed: 0 });
      expect(body.errors).toEqual([
        `${prefix} for Own.Outdated: ${skipReason}`,
      ]);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('updates the Intune app named by the policy once even when a sibling was deployed later', async () => {
    const intuneDisplayName = 'Update Only - Outdated';
    const namedUpload = {
      ...deployment('h-named', 'Own.Outdated', 'intune-named', '1.0.0'),
      intuneDisplayName,
      deployed_at: '2026-02-01T00:00:00.000Z',
    };
    const catalogUpload = deployment('h-default', 'Own.Outdated', 'intune-default', '1.1.0', '2026-03-01T00:00:00.000Z');
    state.tables.upload_history = [catalogUpload, namedUpload];
    state.tables.app_update_policies = [{
      id: 'policy-auto', user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Own.Outdated',
      policy_type: 'auto_update', is_enabled: true, deployment_config: { intuneDisplayName },
    }];
    state.getLatestInstallerInfo.mockResolvedValue({ ok: true, info: { latestVersion: '2.0.0' } });
    state.triggerAutoUpdate.mockResolvedValue({ success: true });

    await runCron();

    expect(state.triggerAutoUpdate).toHaveBeenCalledOnce();
    expect(state.triggerAutoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ deployment_config: { intuneDisplayName } }),
      expect.objectContaining({ currentIntuneAppId: 'intune-named', currentVersion: '1.0.0' }),
      expect.anything(),
    );
  });

  it('reads every existing row past the PostgREST row cap', async () => {
    state.catalog.push({ winget_id: 'Bulk.App', latest_version: '9.0.0' });
    for (let index = 0; index < 1100; index += 1) {
      const suffix = String(index).padStart(4, '0');
      state.tables.update_check_results.push(
        updateRow(`bulk-${suffix}`, 'Bulk.App', `intune-bulk-${suffix}`, { latest_version: '9.0.0' })
      );
    }
    // Sorts after the 1100 rows above, so a single capped read would miss it.
    state.tables.update_check_results.push(updateRow('zz-outdated', 'Own.Outdated', 'intune-outdated'));

    await runCron();

    expect(rowById('zz-outdated')).toMatchObject({ notified_at: NOTIFIED_AT, latest_version: '2.0.0' });
    expect(state.tables.update_check_results.filter((row) => row.winget_id === 'Own.Outdated')).toHaveLength(1);
  });

  it('reads every existing row when the project lowers the row cap below the page size', async () => {
    state.maxRows = 300;
    state.catalog.push({ winget_id: 'Bulk.App', latest_version: '9.0.0' });
    for (let index = 0; index < 700; index += 1) {
      const suffix = String(index).padStart(4, '0');
      state.tables.update_check_results.push(
        updateRow(`bulk-${suffix}`, 'Bulk.App', `intune-bulk-${suffix}`, { latest_version: '9.0.0' })
      );
    }
    state.tables.update_check_results.push(updateRow('zz-outdated', 'Own.Outdated', 'intune-outdated'));

    await runCron();

    expect(rowById('zz-outdated')).toMatchObject({ notified_at: NOTIFIED_AT, latest_version: '2.0.0' });
    expect(state.tables.update_check_results.filter((row) => row.winget_id === 'Own.Outdated')).toHaveLength(1);
  });

  it('reads every deployment past the PostgREST row cap', async () => {
    for (let index = 0; index < 1100; index += 1) {
      const suffix = String(index).padStart(4, '0');
      state.tables.upload_history.push(
        deployment(`g-${suffix}`, `Unlisted.App${suffix}`, `intune-unlisted-${suffix}`, '1.0.0')
      );
    }
    state.tables.upload_history.push(deployment('zz-current', 'Late.Current', 'intune-late', '6.0.0'));
    state.catalog.push({ winget_id: 'Late.Current', latest_version: '6.0.0' });
    state.tables.update_check_results = [
      updateRow('late-resolved', 'Late.Current', 'intune-late', { current_version: '5.0.0', latest_version: '6.0.0' }),
    ];

    await runCron();

    expect(rowIds()).not.toContain('late-resolved');
  });

  it('updates the refresh row for a newer teammate copy instead of adding a second row', async () => {
    // The user deployed Own.Outdated 1.0.0; a teammate deployed a newer 1.5.0
    // copy of the same app, and the refresh stored that object as its row.
    state.tables.update_check_results = [
      updateRow('teammate-copy', 'Own.Outdated', 'intune-teammate-copy', {
        current_version: '1.5.0',
        display_name: 'Own Outdated (teammate)',
      }),
    ];

    await runCron();

    expect(rowIds()).toEqual(['teammate-copy']);
    expect(rowById('teammate-copy')).toMatchObject({
      current_version: '1.5.0',
      display_name: 'Own Outdated (teammate)',
      latest_version: '2.0.0',
      notified_at: NOTIFIED_AT,
    });
  });

  it('moves the teammate copy row to a new catalog version and notifies it once', async () => {
    state.tables.update_check_results = [
      updateRow('teammate-copy', 'Own.Outdated', 'intune-teammate-copy', {
        current_version: '1.5.0',
        latest_version: '1.8.0',
        is_critical: false,
      }),
      // A row the cron wrote earlier for the user's own object.
      updateRow('own', 'Own.Outdated', 'intune-outdated', { latest_version: '1.8.0' }),
    ];

    await runCron();

    expect(rowIds()).toEqual(['teammate-copy']);
    expect(rowById('teammate-copy')).toMatchObject({
      current_version: '1.5.0',
      latest_version: '2.0.0',
      is_critical: true,
      notified_at: null,
    });
  });

  it('keeps its own row when the teammate copy is already current', async () => {
    state.tables.update_check_results = [
      updateRow('teammate-copy', 'Own.Outdated', 'intune-teammate-copy', {
        current_version: '2.0.0',
        latest_version: '2.0.0',
      }),
      updateRow('own', 'Own.Outdated', 'intune-outdated'),
    ];

    await runCron();

    expect(rowIds()).toEqual(['own', 'teammate-copy']);
    expect(rowById('own')).toMatchObject({ notified_at: NOTIFIED_AT });
  });

  it('keeps rows for apps pinned to another version and evaluates apps pinned to the latest', async () => {
    state.tables.upload_history.push(deployment('h6', 'Own.Pinned', 'intune-pinned', '1.0.0'));
    state.catalog.push({ winget_id: 'Own.Pinned', latest_version: '3.0.0' });
    state.tables.app_update_policies = [
      { id: 'policy-pin-a', user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Own.Pinned', policy_type: 'pin_version', pinned_version: '2.0.0' },
      { id: 'policy-pin-b', user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Own.Current', policy_type: 'pin_version', pinned_version: '3.0.0' },
    ];
    state.tables.update_check_results = [
      updateRow('pinned', 'Own.Pinned', 'intune-pinned', { latest_version: '3.0.0' }),
      updateRow('pinned-latest', 'Own.Current', 'intune-current', { current_version: '2.0.0', latest_version: '3.0.0' }),
    ];

    await runCron();

    // Skipped by the pin: kept as is. Pinned to the latest version: evaluated,
    // up to date, so removed.
    expect(rowById('pinned')).toMatchObject({ notified_at: NOTIFIED_AT, latest_version: '3.0.0' });
    expect(rowIds()).not.toContain('pinned-latest');
  });

  it('excludes a newer Update Only companion from update discovery', async () => {
    state.tables.upload_history = [
      { ...deployment('h-standard', 'Own.Outdated', 'intune-standard', '1.0.0'), packaging_job_id: 'standard-job' },
      { ...deployment('h-companion', 'Own.Outdated', 'intune-companion', '1.1.0'), packaging_job_id: 'companion-job' },
    ];
    state.tables.packaging_jobs = [
      { id: 'standard-job', package_config: {} },
      { id: 'companion-job', package_config: { updateOnlyCompanion: true } },
    ];

    await runCron();

    const detected = state.tables.update_check_results.filter(row => row.winget_id === 'Own.Outdated');
    expect(detected.map(row => row.intune_app_id)).toEqual(['intune-standard']);
  });

  it('breaks a version tie by the most recent deployment', async () => {
    state.tables.upload_history = [
      deployment('t1', 'Own.Outdated', 'intune-earlier', '1.0.0', '2026-08-01T00:00:00.000Z'),
      deployment('t2', 'Own.Outdated', 'intune-later', '1.0.0', '2026-09-15T00:00:00.000Z'),
      deployment('t3', 'Own.Outdated', 'intune-middle', '1.0.0', '2026-09-01T00:00:00.000Z'),
    ];
    state.tables.update_check_results = [updateRow('later', 'Own.Outdated', 'intune-later')];

    await runCron();

    expect(rowIds()).toEqual(['later']);
    expect(rowById('later')).toMatchObject({ notified_at: NOTIFIED_AT });
  });

  it('does not skip rows when another request deletes rows between pages', async () => {
    state.catalog.push({ winget_id: 'Bulk.App', latest_version: '9.0.0' });
    for (let index = 0; index < 1000; index += 1) {
      const suffix = String(index).padStart(4, '0');
      state.tables.update_check_results.push(
        updateRow(`bulk-${suffix}`, 'Bulk.App', `intune-bulk-${suffix}`, { latest_version: '9.0.0' })
      );
    }
    // The 1001st row by id: an offset read would skip it once a row on the
    // first page is deleted before the second page is read.
    state.tables.update_check_results.push(updateRow('zz-outdated', 'Own.Outdated', 'intune-outdated'));
    let deleted = false;
    state.afterSelect = (table) => {
      if (table === 'update_check_results' && !deleted) {
        deleted = true;
        state.tables.update_check_results = state.tables.update_check_results.filter(
          (row) => row.id !== 'bulk-0000'
        );
      }
    };

    await runCron();

    expect(rowById('zz-outdated')).toMatchObject({ notified_at: NOTIFIED_AT, latest_version: '2.0.0' });
  });

  it('runs auto-updates when more than 500 users have outdated apps', async () => {
    const userIds = Array.from(
      { length: 600 },
      (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
    );
    state.tables.notification_preferences = [];
    state.tables.upload_history = userIds.map((userId, index) => ({
      ...deployment(`h-${String(index).padStart(4, '0')}`, 'Own.Outdated', `intune-${index}`, '1.0.0'),
      user_id: userId,
    }));
    state.tables.app_update_policies = [
      {
        id: 'policy-1',
        user_id: userIds[599],
        tenant_id: 'tenant-1',
        winget_id: 'Own.Outdated',
        policy_type: 'auto_update',
        is_enabled: true,
        deployment_config: {},
      },
    ];
    state.getLatestInstallerInfo.mockResolvedValue({ ok: true, info: { version: '2.0.0' } });
    state.triggerAutoUpdate.mockResolvedValue({ success: true });

    const body = await runCron();

    expect(body.errors).toBeUndefined();
    expect(body.updatesFound).toBe(600);
    expect(body.autoUpdates).toMatchObject({ triggered: 1, failed: 0 });
    expect(state.triggerAutoUpdate).toHaveBeenCalledOnce();
    expect(state.triggerAutoUpdate.mock.calls[0][2]).toEqual({
      admitViaQaResume: true,
      catalogDescriptions: expect.any(Map),
    });
    expect(state.triggerAutoUpdate.mock.calls[0][1]).toMatchObject({
      currentVersion: '1.0.0',
      currentIntuneAppId: 'intune-599',
    });
  });

  describe('automatic update scheduling', () => {
    function seedAccounts(accounts: [number, number][]) {
      state.catalog = accounts.map((_, i) => ({ winget_id: 'App.' + i, latest_version: '2.0.0' }));
      state.tables.upload_history = accounts.map(([user, tenant], i) => ({
        ...deployment('h-' + i, 'App.' + i, 'intune-' + i, '1.0.0'),
        user_id: 'user-' + user,
        intune_tenant_id: 'tenant-' + tenant,
      }));
      state.tables.app_update_policies = accounts.map(([user, tenant], i) => ({
        id: 'policy-' + i,
        user_id: 'user-' + user,
        tenant_id: 'tenant-' + tenant,
        winget_id: 'App.' + i,
        policy_type: 'auto_update',
        is_enabled: true,
        deployment_config: {},
        last_auto_update_at: new Date(2026, 0, i + 1).toISOString(),
      }));
      state.getLatestInstallerInfo.mockImplementation(async () => ({ ok: true, info: { version: '2.0.0' } }));
      state.triggerAutoUpdate.mockResolvedValue({ success: true });
    }

    describe('version scan', () => {
      const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

      function seedBatches(count: number) {
        vi.useFakeTimers();
        vi.setSystemTime(86_400_000); // UTC day one starts with the second batch.
        state.tables.notification_preferences = Array.from({ length: count }, (_, user) => ({
          user_id: 'user-' + user, email_enabled: true,
        }));
        seedAccounts(Array.from({ length: Math.ceil(count / 50) }, (_, i) => [50 * i, 1]));
        for (const policy of state.tables.app_update_policies) policy.last_auto_update_at = null;
      }

      it('reads just the scan columns and excludes only a JSON true marker', async () => {
        const markers = [true, 'true', false, undefined];
        state.tables.packaging_jobs = markers.map((marker, id) => ({
          id, package_config: marker === undefined ? {} : { updateOnlyCompanion: marker },
        }));
        state.tables.upload_history = Array.from({ length: 5 }, (_, id) => ({
          ...deployment('h-' + id, 'Own.Outdated', 'app-' + id, '1.0.0'),
          user_id: 'user-' + id, packaging_job_id: id,
        }));
        const projections: string[] = [];
        state.scan = async (_, projection) => { projections.push(projection); };
        await runCron();
        expect(projections).toEqual([
          'id,user_id,winget_id,version,display_name,intune_app_id,intune_tenant_id,deployed_at,removed_at,packaging_jobs(updateOnlyCompanion:package_config->updateOnlyCompanion)',
        ]);
        expect(state.tables.update_check_results.map(row => row.intune_app_id).sort())
          .toEqual(['app-1', 'app-2', 'app-3', 'app-4']);
      });

      it('overlaps three batches and dispatches tied policies in rotated order', async () => {
        seedBatches(201);
        let active = 0;
        let peak = 0;
        const finished: string[] = [];
        state.scan = async ([first]) => {
          peak = Math.max(peak, ++active);
          await wait(first === 'user-50' ? 2000 : 500);
          finished.push(first);
          active--;
        };
        const run = runCron();
        await vi.runAllTimersAsync();
        expect((await run).updatesFound).toBe(5);
        expect(peak).toBe(3);
        expect(finished.at(-1)).toBe('user-50');
        expect(state.triggerAutoUpdate.mock.calls.map(([policy]) => policy.user_id))
          .toEqual(['user-50', 'user-100', 'user-150', 'user-200', 'user-0']);
      });

      it('counts only unstarted users when the deadline passes with three active batches', async () => {
        seedBatches(217);
        state.scan = async () => { await wait(240_000); };
        const run = runCron();
        await vi.runAllTimersAsync();
        expect(await run).toMatchObject({ usersDeferred: 67, updatesFound: 3, autoUpdates: { deferred: 3 } });
      });

      it('reports a failed read while its peers and later batches finish', async () => {
        seedBatches(151);
        const finished: string[] = [];
        state.scan = async ([first]) => {
          await wait(first === 'user-50' ? 600 : 300);
          finished.push(first);
          if (first === 'user-100') return 'read failed';
        };
        const run = runCron();
        await vi.runAllTimersAsync();
        expect(await run).toMatchObject({ usersDeferred: 0, updatesFound: 3,
          errors: ['Skipped a batch, could not load deployed apps: read failed'] });
        expect(finished[0]).toBe('user-100');
        expect(state.triggerAutoUpdate).toHaveBeenCalledTimes(3);
      });

      it('stops starting batches and drains even a second rejection before returning 500', async () => {
        seedBatches(201);
        const finished: string[] = [];
        state.scan = async ([first]) => {
          await wait(500);
          finished.push(first);
          if (first !== 'user-150') throw new Error(first);
        };
        const run = GET(new Request('http://localhost/api/cron/check-updates', {
          headers: { authorization: 'Bearer secret' },
        })).then(response => ({ response, atReturn: [...finished] }));
        await vi.runAllTimersAsync();
        const { response, atReturn } = await run;
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: 'user-50' });
        expect(atReturn).toEqual(['user-50', 'user-100', 'user-150']);
        expect(finished).toEqual(atReturn);
        expect(state.triggerAutoUpdate).not.toHaveBeenCalled();
      });
    });

    function holdStarts() {
      vi.useFakeTimers();
      const releases = new Map<string, () => void>();
      state.triggerAutoUpdate.mockImplementation(async (policy) => {
        await new Promise<void>(resolve => releases.set(policy.id, resolve));
        return { success: true };
      });
      return {
        started: () => [...releases.keys()],
        release: (index: number) => releases.get('policy-' + index)?.(),
        flush: () => vi.advanceTimersByTimeAsync(0),
      };
    }

    it('starts four unrelated policies in priority order and fills each free slot', async () => {
      seedAccounts([[1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6]]);
      state.tables.app_update_policies[5].last_auto_update_at = null;
      const gates = holdStarts();
      const run = runCron();
      await gates.flush();
      expect(gates.started()).toEqual(['policy-5', 'policy-0', 'policy-1', 'policy-2']);
      gates.release(1);
      await gates.flush();
      expect(gates.started().slice(4)).toEqual(['policy-3']);
      gates.release(0);
      await gates.flush();
      expect(gates.started().slice(5)).toEqual(['policy-4']);
      [2, 3, 4, 5].forEach(gates.release);
      expect((await run).autoUpdates.triggered).toBe(6);
    });

    it('serializes each user and tenant without overtaking waiting policies', async () => {
      seedAccounts([[1, 1], [1, 2], [2, 1], [3, 2], [4, 4]]);
      const gates = holdStarts();
      const run = runCron();
      await gates.flush();
      expect(gates.started()).toEqual(['policy-0', 'policy-4']);
      expect(state.uploadLookup).toHaveBeenCalledTimes(2);
      gates.release(0);
      await gates.flush();
      expect(gates.started().slice(2)).toEqual(['policy-1', 'policy-2']);
      gates.release(1);
      await gates.flush();
      expect(gates.started().slice(4)).toEqual(['policy-3']);
      [2, 3, 4].forEach(gates.release);
      expect((await run).autoUpdates.triggered).toBe(5);
    });

    it('skips known limits before either upload or installer lookup', async () => {
      seedAccounts([[1, 1], [1, 2], [2, 1]]);
      state.triggerAutoUpdate.mockImplementationOnce(async () => {
        state.isRateLimited.mockImplementation((user, tenant) => user === 'user-1' || tenant === 'tenant-1');
        return { success: false, skipped: true };
      });
      expect((await runCron()).autoUpdates.skipped).toBe(3);
      expect(state.uploadLookup).toHaveBeenCalledOnce();
      expect(state.getLatestInstallerInfo).toHaveBeenCalledOnce();
    });

    it('waits for all started work and defers the remaining policies once at the deadline', async () => {
      seedAccounts([[1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [1, 2]]);
      const gates = holdStarts();
      const finished = vi.fn();
      const run = runCron().then(finished);
      await gates.flush();
      expect(gates.started()).toHaveLength(4);
      vi.setSystemTime(Date.now() + 240_000);
      [0, 1, 2].forEach(gates.release);
      await gates.flush();
      expect(finished).not.toHaveBeenCalled();
      gates.release(3);
      await run;
      expect(finished.mock.calls[0][0].autoUpdates).toMatchObject({ triggered: 4, deferred: 2 });
      expect(state.uploadLookup).toHaveBeenCalledTimes(4);
    });

    it('continues with waiting policies after a trigger throws', async () => {
      seedAccounts([[1, 1], [1, 2], [2, 1]]);
      state.triggerAutoUpdate.mockRejectedValueOnce(new Error('trigger failed'));
      const body = await runCron();
      expect(body.autoUpdates).toMatchObject({ failed: 1, triggered: 2 });
      expect(body.errors).toEqual(['Error processing auto-update for App.0: trigger failed']);
    });
  });

  describe('auto-update run budget and tenant consent', () => {
    function seedUpdates() {
      const apps = [
        { wingetId: 'Vendor.First', tenant: 'tenant-1' },
        { wingetId: 'Vendor.Second', tenant: 'tenant-1' },
        { wingetId: 'Vendor.OtherTenant', tenant: 'tenant-2' },
      ];
      state.catalog = apps.map(({ wingetId }) => ({ winget_id: wingetId, latest_version: '2.0.0' }));
      state.tables.upload_history = apps.map(({ wingetId, tenant }, index) => ({
        ...deployment(`h-${index}`, wingetId, `intune-${index}`, '1.0.0'),
        intune_tenant_id: tenant,
      }));
      state.tables.app_update_policies = apps.map(({ wingetId, tenant }, index) => ({
        id: `policy-${index}`,
        user_id: 'user-1',
        tenant_id: tenant,
        winget_id: wingetId,
        policy_type: 'auto_update',
        is_enabled: true,
        deployment_config: {},
        last_auto_update_at: null,
      }));
      state.getLatestInstallerInfo.mockResolvedValue({ ok: true, info: { latestVersion: '2.0.0' } });
      state.triggerAutoUpdate.mockResolvedValue({ success: true });
    }

    it('finishes the active user batch, defers remaining work, and runs cleanup and summary', async () => {
      seedUpdates();
      state.tables.notification_preferences.push(...Array.from({ length: 50 }, (_, index) => ({
        user_id: `extra-${index}`, email_enabled: true,
      })));
      state.tables.update_check_results = [
        updateRow('expired', 'Vendor.Expired', 'intune-expired', { detected_at: '2000-01-01T00:00:00.000Z' }),
      ];
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const deadline = Date.now() + 240_000;
      state.afterSelect = (table) => {
        if (table === 'update_check_results') vi.setSystemTime(deadline);
      };
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        const body = await runCron();

        expect(body).toMatchObject({ usersChecked: 2, usersDeferred: 1, updatesFound: 3,
          autoUpdates: { triggered: 0, deferred: 3 } });
        expect(body.errors).toEqual(['Time budget reached: 1 users and 3 auto-updates deferred to the next run']);
        expect(consoleError).toHaveBeenCalledWith(expect.stringContaining(body.errors[0]));
        expect(state.triggerAutoUpdate).not.toHaveBeenCalled();
        expect(rowIds()).toHaveLength(3);
        expect(rowIds()).not.toContain('expired');
      } finally {
        consoleError.mockRestore();
      }
    });

    it('rotates the first user batch across UTC days when the budget expires', async () => {
      const userIds = Array.from({ length: 51 }, (_, index) => `user-${String(index).padStart(2, '0')}`);
      state.tables.notification_preferences = [];
      state.tables.upload_history = userIds.map((userId) => ({
        ...deployment(userId, 'Own.Outdated', userId, '1.0.0'),
        user_id: userId,
      }));
      vi.useFakeTimers({ toFake: ['Date'] });
      const checkedBatches: unknown[][] = [];

      for (const date of ['2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z']) {
        vi.setSystemTime(new Date(date));
        const deadline = Date.now() + 240_000;
        state.tables.update_check_results = [];
        state.afterSelect = (table) => {
          if (table === 'update_check_results') vi.setSystemTime(deadline);
        };

        const body = await runCron();
        const checkedUsers = state.tables.update_check_results.map((row) => row.user_id).sort();
        expect(body).toMatchObject({
          usersChecked: checkedUsers.length,
          usersDeferred: userIds.length - checkedUsers.length,
        });
        checkedBatches.push(checkedUsers);
      }

      expect(checkedBatches).toEqual([userIds.slice(0, 50), userIds.slice(50)]);
    });

    it('runs the least recently triggered policies first and lets the active trigger finish', async () => {
      seedUpdates();
      state.tables.app_update_policies[0].last_auto_update_at = '2026-10-02T00:00:00Z';
      state.tables.app_update_policies[2].last_auto_update_at = '2026-10-01T00:00:00Z';
      vi.useFakeTimers({ toFake: ['Date'] });
      state.triggerAutoUpdate
        .mockResolvedValueOnce({ success: true })
        .mockImplementationOnce(async () => {
          vi.setSystemTime(Date.now() + 240_000);
          return { success: true };
        });

      const body = await runCron();

      expect(body).toMatchObject({ usersDeferred: 0, autoUpdates: { triggered: 2, deferred: 1 } });
      expect(state.triggerAutoUpdate.mock.calls.map(([policy]) => policy.winget_id))
        .toEqual(['Vendor.Second', 'Vendor.OtherTenant']);
    });

    it.each([
      [{ success: false, error: 'Tenant consent is no longer active' }, 1, 1],
      [{ success: false, skipped: true, tokenError: 'consent_not_granted' }, 0, 2],
    ])('skips the rest of a tenant after a consent failure (%j)', async (failure, failed, skipped) => {
      seedUpdates();
      state.triggerAutoUpdate.mockResolvedValueOnce(failure);

      const body = await runCron();

      expect(state.triggerAutoUpdate.mock.calls.map(([policy]) => policy.winget_id))
        .toEqual(['Vendor.First', 'Vendor.OtherTenant']);
      expect(body.autoUpdates).toMatchObject({ triggered: 1, failed, skipped, deferred: 0 });
      expect(body.errors).toEqual(['Auto-updates blocked for tenant tenant-1: Tenant consent is no longer active']);
    });
  });

  describe('catalog descriptions for auto-updates (#2163)', () => {
    function seedPolicies(wingetIds: string[], configFor: (id: string) => Record<string, unknown> = () => ({})) {
      state.catalog = wingetIds.map((id) => ({ winget_id: id, latest_version: '2.0.0' }));
      state.tables.notification_preferences = [];
      state.tables.upload_history = wingetIds.map((id, index) => deployment(`h-${index}`, id, `intune-${index}`, '1.0.0'));
      state.tables.app_update_policies = wingetIds.map((id, index) => ({
        id: `policy-${index}`,
        user_id: 'user-1',
        tenant_id: 'tenant-1',
        winget_id: id,
        policy_type: 'auto_update',
        is_enabled: true,
        deployment_config: configFor(id),
      }));
      state.getLatestInstallerInfo.mockResolvedValue({ ok: true, info: { version: '2.0.0' } });
      state.triggerAutoUpdate.mockResolvedValue({ success: true });
    }

    it('looks each distinct eligible id up once for the whole pass and hands the result to every job', async () => {
      seedPolicies(['Vendor.One', 'Vendor.Two', 'Vendor.Custom']);
      // Declared custom by config, so it must not be looked up.
      (state.tables.app_update_policies[2].deployment_config as Record<string, unknown>).sourceType = 'custom';
      (state.tables.app_update_policies[1].deployment_config as Record<string, unknown>).description = 'Our own';
      state.getAppDescription.mockImplementation(async (id: string) => `Description of ${id}`);

      await runCron();

      expect(state.getAppDescription.mock.calls.map(([id]) => id)).toEqual(['Vendor.One']);
      expect(state.triggerAutoUpdate).toHaveBeenCalledTimes(3);
      for (const call of state.triggerAutoUpdate.mock.calls) {
        expect((call[2].catalogDescriptions as Map<string, string>).get('Vendor.One'))
          .toBe('Description of Vendor.One\nWinget: Vendor.One');
      }
    });

    it('lets several stalled lookups cost the pass one deadline, and still triggers every job', async () => {
      const ids = ['Stall.One', 'Stall.Two', 'Stall.Three', 'Stall.Four'];
      seedPolicies(ids);
      state.getAppDescription.mockImplementation(() => new Promise(() => {}));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const started = Date.now();

      const body = await runCron();

      const elapsed = Date.now() - started;
      warn.mockRestore();
      expect(body.autoUpdates).toMatchObject({ triggered: 4, failed: 0 });
      expect(state.triggerAutoUpdate).toHaveBeenCalledTimes(4);
      // Four serial deadlines would be four times the batch deadline.
      expect(elapsed).toBeLessThan(CATALOG_DESCRIPTION_BATCH_DEADLINE_MS * 2);
      expect(state.getAppDescription).toHaveBeenCalledTimes(4);
      for (const call of state.triggerAutoUpdate.mock.calls) {
        expect((call[2].catalogDescriptions as Map<string, string>).size).toBe(0);
      }
    }, 15_000);
  });

  describe('access is checked again before an auto-update runs', () => {
    const policy = {
      id: 'policy-1',
      user_id: 'user-1',
      tenant_id: 'tenant-1',
      winget_id: 'Own.Outdated',
      policy_type: 'auto_update',
      is_enabled: true,
      deployment_config: {},
    };
    const membership = {
      user_id: 'user-1',
      msp_organization_id: 'org-1',
      user_tenant_id: 'msp-home-tenant',
      msp_organizations: { primary_tenant_id: 'msp-home-tenant' },
    };
    const link = (isActive: boolean, status = 'granted') => ({
      msp_organization_id: 'org-1',
      tenant_id: 'tenant-1',
      consent_status: status,
      is_active: isActive,
    });

    beforeEach(() => {
      state.tables.app_update_policies = [policy];
      state.getLatestInstallerInfo.mockResolvedValue({ ok: true, info: { version: '2.0.0' } });
      state.triggerAutoUpdate.mockResolvedValue({ success: true });
    });

    it('runs for a user who is not an MSP member', async () => {
      const body = await runCron();
      expect(body.autoUpdates).toMatchObject({ triggered: 1 });
    });

    it('runs for an MSP member while the link to the customer tenant is active and granted', async () => {
      state.tables.msp_user_memberships = [membership];
      state.tables.msp_managed_tenants = [link(true)];
      const body = await runCron();
      expect(body.autoUpdates).toMatchObject({ triggered: 1 });
    });

    it.each([
      ['was deactivated', [link(false)]],
      ['is no longer granted', [link(true, 'revoked')]],
      ['does not exist', []],
      ['belongs to another organization', [{ ...link(true), msp_organization_id: 'org-2' }]],
    ])('skips the policy of an MSP member when the link %s', async (_name, links) => {
      state.tables.msp_user_memberships = [membership];
      state.tables.msp_managed_tenants = links;

      const body = await runCron();

      expect(state.triggerAutoUpdate).not.toHaveBeenCalled();
      expect(body.autoUpdates).toMatchObject({ triggered: 0, failed: 0 });
      // The policy itself is left alone: it resumes if access comes back.
      expect(state.tables.app_update_policies[0].is_enabled).toBe(true);
    });

    it("runs for an MSP member in the organization's own tenant without any link", async () => {
      state.tables.msp_user_memberships = [{ ...membership, user_tenant_id: 'tenant-1' }];
      const body = await runCron();
      expect(body.autoUpdates).toMatchObject({ triggered: 1 });
    });
  });

  it('keeps its own row when the teammate copy is older than its deployment', async () => {
    state.tables.update_check_results = [
      updateRow('teammate-copy', 'Own.Outdated', 'intune-teammate-copy', { current_version: '0.5.0' }),
    ];

    await runCron();

    expect(rowIds()).toEqual(['generated-2', 'teammate-copy']);
    expect(rowById('generated-2')).toMatchObject({ intune_app_id: 'intune-outdated', current_version: '1.0.0' });
    expect(rowById('teammate-copy')).toMatchObject({ current_version: '0.5.0', notified_at: NOTIFIED_AT });
  });

  it('keeps the provenance of a teammate copy row it updates', async () => {
    state.tables.update_check_results = [
      updateRow('teammate-copy', 'Own.Outdated', 'intune-teammate-copy', {
        current_version: '1.5.0',
        latest_version: '1.8.0',
        is_managed: false,
      }),
    ];

    await runCron();

    expect(rowById('teammate-copy')).toMatchObject({ latest_version: '2.0.0', is_managed: false });
  });

  it('removes nothing from a batch whose upsert failed', async () => {
    state.failUpsert = true;
    state.tables.update_check_results = [
      updateRow('resolved', 'Own.Current', 'intune-current', { current_version: '2.0.0', latest_version: '3.0.0' }),
      updateRow('outdated', 'Own.Outdated', 'intune-outdated', { latest_version: '1.5.0' }),
    ];

    const body = await runCron();

    expect(body.success).toBe(false);
    expect(rowIds()).toEqual(['outdated', 'resolved']);
  });
});
