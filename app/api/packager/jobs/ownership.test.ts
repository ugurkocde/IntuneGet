import { NextRequest } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { rewireParentsAfterDeployment } from '@/lib/auto-update/parent-dependency-rewire';
import { ensureUpdatePolicy } from '@/lib/update-policies/ensure-policy';
import { supabaseDb } from '@/lib/db/supabase-adapter';
import { waitingForRecovery } from '@/packager/src/job-claim';
import { DELETE, GET, PATCH, POST } from './route';

vi.mock('@/lib/db', () => ({
  getDatabase: () => supabaseDb, isSqliteMode: () => false, verifyPackagerApiKey: () => true,
}));
vi.mock('@/lib/features', () => ({ getFeatureFlags: () => ({ localPackager: true }) }));
vi.mock('@/lib/supabase', () => ({
  createServerClient: () => ({ from }), isSupabaseServerConfigured: () => true,
}));
vi.mock('@/lib/qa/gate', () => ({ enforceQaGate: vi.fn() }));
vi.mock('@/lib/curated-catalog/server', () => ({ validateCuratedPackagingJob: vi.fn() }));
vi.mock('@/lib/curated-catalog/licence', () => ({ assertCuratedLicenceAccepted: vi.fn() }));
vi.mock('@/lib/auto-update/parent-dependency-rewire', () => ({ rewireParentsAfterDeployment: vi.fn() }));
vi.mock('@/lib/update-policies/ensure-policy', () => ({
  parseCartUpdatePolicy: () => 'auto_update', ensureUpdatePolicy: vi.fn(async () => ({ status: 'saved' })),
}));

const unclaimed = {
  status: 'queued', packager_id: null, packager_heartbeat_at: null, claimed_at: null, packaging_started_at: null,
};
const queued = {
  ...unclaimed, app_source: 'win32', github_run_id: null, callback_run_id: null, archived_at: null, cancelled_at: null, id: 'job', user_id: 'user', winget_id: 'Fixture.App', version: '1', display_name: 'Fixture',
  package_config: null, updated_at: '2024-01-01', error_message: null, error_details: null, error_code: null, error_category: null, error_stage: null,
  packaging_completed_at: null, upload_started_at: null, status_message: null, progress_percent: 0, completed_at: null, intune_app_id: null, intune_app_url: null,
};
let row: Record<string, unknown>;
const history = vi.fn();
const cleanup = vi.fn();
const conflict = vi.fn(() => ({ data: null, error: { code: '23505' } }));
const records = new Map<string, Record<string, unknown>>();
let beforeWrite: (() => void) | undefined;

function from(table: string) {
  if (table === 'app_update_policies') {
    const query = { select: () => query, eq: () => query, maybeSingle: async () => ({ data: null, error: null }) };
    return query;
  }
  if (table === 'update_check_results') {
    const query = { eq: () => query, lt: async () => ({ error: null }) };
    return { delete: () => { cleanup(); return query; } };
  }
  if (table === 'upload_history') {
    return {
      select: () => ({
        eq: (key: string, value: string) => ({
          limit: async () => ({ data: [...records.values()].filter(r => r[key] === value), error: null }),
        }),
      }),
      insert: (data: Record<string, unknown>) => ({
        select: () => ({ single: async () => {
          const id = String(data.id);
          if (records.has(id)) return conflict();
          records.set(id, data);
          return { data, error: history(data) ?? null };
        } }),
      }),
    };
  }
  if (table !== 'packaging_jobs') throw new Error('Unexpected table ' + table);
  const filters: Array<() => boolean> = [];
  let deployedOnly = false;
  const ordering: string[] = [];
  let staleOnly = false;
  let patch: Record<string, unknown> = {};
  function execute() {
    if (!filters.every(matches => matches())) return [];
    return [{ ...Object.assign(row, patch) }];
  }
  const query = {
    update(data: Record<string, unknown>) {
      for (const column of Object.keys(data)) {
        if (!Object.hasOwn(queued, column)) throw new Error('Unknown packaging_jobs column ' + column);
      }
      beforeWrite?.();
      beforeWrite = undefined;
      patch = data;
      return query;
    },
    select: () => query,
    is(key: string, value: null) {
      filters.push(() => row[key] === value);
      return query;
    },
    not(key: string, operator: string, value: null) {
      expect([operator, value]).toEqual(['is', null]);
      filters.push(() => key === 'package_config->>pendingPackagerPolicy'
        ? (row.package_config as Record<string, unknown>)?.pendingPackagerPolicy != null : row[key] != null);
      return query;
    },
    order(key: string, { ascending }: { ascending: boolean }) {
      ordering.push(key + (ascending ? '.asc' : '.desc'));
      return query;
    },
    or(expression: string) {
      expect(expression).toBe('and(status.eq.packaging,or(intune_app_id.is.null,intune_app_id.neq."")),and(status.eq.uploading,intune_app_id.neq."",packager_id.neq."")');
      staleOnly = true;
      filters.push(() => (row.status === 'packaging' && row.intune_app_id !== '') ||
        (row.status === 'uploading' && !!row.intune_app_id && !!row.packager_id));
      return query;
    },
    async limit(count: number) {
      if (staleOnly) {
        expect(ordering).toEqual(['packager_heartbeat_at.asc', 'id.asc']);
        expect(count).toBe(5);
        return { data: execute().slice(0, count), error: null };
      }
      if (deployedOnly) return { data: execute().slice(0, count), error: null };
      return { data: [...execute(), { ...queued, id: 'next' }].slice(0, count), error: null };
    },
    eq(key: string, value: string) {
      if (key === 'status' && value === 'deployed') deployedOnly = true;
      filters.push(() => key === 'package_config->>pendingPackagerPolicy'
        ? (row.package_config as Record<string, unknown>)?.pendingPackagerPolicy === value : row[key] === value);
      return query;
    },
    lt(key: string, value: string) {
      filters.push(() => typeof row[key] === 'string' && row[key] < value);
      return query;
    },
    async single() {
      const [data] = execute();
      return data ? { data, error: null } : { data: null, error: { code: 'PGRST116' } };
    },
    then(resolve: (result: object) => void) {
      resolve({ data: execute(), error: null });
    },
  };
  return query;
}

function request(method: 'POST' | 'PATCH' | 'DELETE', packagerId: string, fields = {}) {
  const params = { jobId: queued.id, packagerId };
  const url = new URL('http://localhost/api/packager/jobs');
  url.search = new URLSearchParams(params).toString();
  return { POST, PATCH, DELETE }[method](new NextRequest(url, {
    method, headers: { Authorization: 'Bearer test' },
    body: method === 'DELETE' ? undefined : JSON.stringify({ ...params, ...fields }),
  }));
}

const old = new Date(Date.now() - 600_000).toISOString();
const cutoff = new Date(Date.now() - 300_000);
const stale = { status: 'packaging', packager_id: 'A', packaging_started_at: old, claimed_at: old, packager_heartbeat_at: old };

beforeEach(() => {
  row = { ...queued };
  vi.clearAllMocks();
  records.clear();
  beforeWrite = undefined;
});

it('lets only the claiming packager report progress and deployment through HTTP', async () => {
  expect((await request('POST', 'A')).status).toBe(200);
  expect((await request('POST', 'B')).status).toBe(409);
  expect((await request('PATCH', 'B', { progressPercent: 99 })).status).toBe(400);
  expect((await request('PATCH', 'A', { progressPercent: 45, progressMessage: 'Packaging' })).status).toBe(200);
  expect(row).toMatchObject({ status_message: 'Packaging', progress_percent: 45, packager_id: 'A' });
  expect((await request('PATCH', 'A', {
    status: 'deployed', progressPercent: 100, progressMessage: 'Done', intuneAppId: 'app',
  })).status).toBe(200);
  expect(row).toMatchObject({ status: 'deployed', progress_percent: 100, status_message: 'Done', intune_app_id: 'app' });
  expect(history).toHaveBeenCalledTimes(1);
});

it.each(['archived_at', 'cancelled_at'])('filters %s before limiting and rechecks on Supabase claim', async field => {
  row[field] = old;
  expect.soft(await supabaseDb.jobs.getByStatus('queued', 1)).toMatchObject([{ id: 'next' }]);
  row[field] = null;
  beforeWrite = () => { row[field] = old; };
  expect((await request('POST', 'A')).status).toBe(409);
  expect(row).toEqual({ ...queued, [field]: old });
});

it.each([{ archived_at: old }, { cancelled_at: old }, { status: 'cancelled' }, { status: 'uploading' },
  { status: 'deployed' }])('rejects Supabase release after %o', async change => {
  Object.assign(row, stale);
  beforeWrite = () => { Object.assign(row, change); };
  expect((await request('DELETE', 'A')).status).toBe(400);
  expect(row).toEqual({ ...queued, ...stale, ...change });
});

it('initializes the claim and lets only the owner release it for another worker', async () => {
  expect((await request('POST', 'A')).status).toBe(200);
  expect((await request('DELETE', 'B')).status).toBe(400);
  expect(row).toMatchObject({
    status: 'packaging', packager_id: 'A', claimed_at: expect.any(String),
    packager_heartbeat_at: row.claimed_at, packaging_started_at: row.claimed_at,
  });
  Object.assign(row, { status_message: 'Working', progress_percent: 60 });
  expect((await request('DELETE', 'A')).status).toBe(200);
  expect(row).toMatchObject({ ...unclaimed, status_message: null, progress_percent: 0 });
  expect((await request('POST', 'B')).status).toBe(200);
  expect(row.packager_id).toBe('B');
});

it.each([new Date().toISOString(), null])('skips long-running jobs with heartbeat %s', async heartbeat => {
  Object.assign(row, stale, { packager_heartbeat_at: heartbeat });
  expect(await supabaseDb.jobs.getStaleJobs(cutoff)).toEqual([]);
});

it.each([{ app_source: 'store' }, { github_run_id: 'hosted' }, { callback_run_id: 'hosted' }])(
  'filters non-local jobs before limiting and rechecks the source on release %o', async change => {
    Object.assign(row, stale);
    const [job] = await supabaseDb.jobs.getStaleJobs(cutoff);
    Object.assign(row, change);
    expect(await supabaseDb.jobs.getStaleJobs(cutoff)).toEqual([]);
    expect(await supabaseDb.jobs.forceRelease(job.id, job)).toBeNull();
  },
);

it('clears the claim when recovering a stale job', async () => {
  Object.assign(row, stale, { status_message: 'Working', progress_percent: 60 });
  const [job] = await supabaseDb.jobs.getStaleJobs(cutoff);
  expect(await supabaseDb.jobs.forceRelease(job.id, job)).toMatchObject({ ...unclaimed, status_message: null, progress_percent: 0 });
});

it('reclaims only the same local upload checkpoint after a stale heartbeat', async () => {
  Object.assign(row, stale, { status: 'uploading', app_source: 'win32', github_run_id: null, callback_run_id: null });
  expect(await supabaseDb.jobs.getStaleJobs(cutoff)).toEqual([]);
  row.intune_app_id = 'original';
  const [job] = await supabaseDb.jobs.getStaleJobs(cutoff);
  row.intune_app_id = 'changed';
  expect(await supabaseDb.jobs.forceRelease(job.id, job)).toBeNull();
  row.intune_app_id = 'original';
  expect(await supabaseDb.jobs.forceRelease(job.id, job)).toMatchObject({ ...waitingForRecovery, intune_app_id: 'original' });
  expect((await request('POST', 'legacy')).status).toBe(409);
  expect((await request('POST', 'worker', { recoveryAppId: 'wrong' })).status).toBe(409);
  expect((await request('POST', 'worker', { recoveryAppId: 'original' })).status).toBe(200);
  expect(row).toMatchObject({ status: 'uploading', intune_app_id: 'original', packager_id: 'worker' });
  expect((await request('DELETE', 'worker')).status).toBe(400);
});

it.each([{ archived_at: old }, { cancelled_at: old }, { status: 'deployed' }, { packager_id: 'B' }, { packager_heartbeat_at: new Date().toISOString() }])(
  'preserves a concurrent change after stale detection %o', async change => {
    Object.assign(row, stale);
    const [job] = await supabaseDb.jobs.getStaleJobs(cutoff);
    Object.assign(row, change);
    expect(await supabaseDb.jobs.forceRelease(job.id, job)).toBeNull();
    expect(row).toMatchObject({ ...stale, ...change });
  },
);

it('creates history once for overlapping deployed reports and a later retry', async () => {
  Object.assign(row, stale, { status: 'uploading' });
  const deploy = () => request('PATCH', 'A', { status: 'deployed', intuneAppId: 'app' });
  const reports = await Promise.all([deploy(), deploy()]);
  expect(reports.map(response => response.status)).toEqual([200, 200]);
  expect((await deploy()).status).toBe(200);
  expect(history).toHaveBeenCalledTimes(1);
});

it('accepts a deployment if stale cleanup fails the owned job during PATCH', async () => {
  Object.assign(row, stale);
  beforeWrite = () => { row.status = 'failed'; };
  expect((await request('PATCH', 'A', { status: 'deployed', intuneAppId: 'app' })).status).toBe(200);
  expect(row.status).toBe('deployed');
  expect(history).toHaveBeenCalledTimes(1);
});

it.each(['failed', 'duplicate_skipped', 'skipped', 'duplicate'])('protects cancellation during %s', async status => {
  Object.assign(row, stale);
  beforeWrite = () => { row.status = 'cancelled'; };
  expect((await request('PATCH', 'A', { status })).status).toBeGreaterThanOrEqual(400);
  expect(row.status).toBe('cancelled');
});

it('finishes deployment once when the history insert response is lost', async () => {
  Object.assign(row, stale, { tenant_id: 'tenant' });
  history.mockReturnValueOnce({ code: '', message: 'Connection lost' });
  const deploy = () => request('PATCH', 'A', { status: 'deployed', intuneAppId: 'app' });
  expect((await deploy()).status).toBe(200);
  expect((await deploy()).status).toBe(200);
  expect(records.size).toBe(1);
  expect(history).toHaveBeenCalledTimes(1);
  expect(ensureUpdatePolicy).toHaveBeenCalledTimes(1);
  expect(rewireParentsAfterDeployment).toHaveBeenCalledTimes(2);
  expect(cleanup).toHaveBeenCalledTimes(2);
});

it('repairs missing history once for simultaneous retries of a stored deployment', async () => {
  Object.assign(row, stale, { tenant_id: 'tenant', status: 'deployed', intune_app_id: 'app',
    package_config: { pendingPackagerPolicy: 'absent' } });
  const deploy = () => request('PATCH', 'A', { status: 'deployed', intuneAppId: 'app' });
  expect((await Promise.all([deploy(), deploy()])).map(r => r.status)).toEqual([200, 200]);
  expect(history).toHaveBeenCalledTimes(1);
  expect(conflict).toHaveBeenCalledTimes(1);
  expect(ensureUpdatePolicy).toHaveBeenCalledTimes(1);
  expect(records.get('job')).toMatchObject({ packaging_job_id: 'job' });
});

it('finishes interrupted work when the insert response and recheck both fail', async () => {
  Object.assign(row, stale, { tenant_id: 'tenant', package_config: { updatePolicy: 'auto_update' } });
  history.mockImplementationOnce(() => {
    vi.spyOn(supabaseDb.uploadHistory, 'hasForJob').mockRejectedValueOnce({ code: '08006' });
    return { code: '08006' };
  });
  const deploy = () => request('PATCH', 'A', { status: 'deployed', intuneAppId: 'app' });
  try {
    expect((await deploy()).status).toBe(500);
    expect(ensureUpdatePolicy).not.toHaveBeenCalled();
    const completion = row.completed_at;
    expect((await Promise.all([deploy(), deploy()])).map(r => r.status)).toEqual([200, 200]);
    expect(ensureUpdatePolicy).toHaveBeenCalledTimes(1);
    expect(rewireParentsAfterDeployment).toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalled();
    expect(history).toHaveBeenCalledTimes(1);
    expect(row.completed_at).toBe(completion);
    expect((await request('PATCH', 'A', { status: 'deployed', intuneAppId: 'other' })).status).toBe(409);
    expect((await request('PATCH', 'B', { status: 'deployed', intuneAppId: 'app' })).status).toBe(409);
  } finally {
    vi.restoreAllMocks();
  }
});

it('clears all failure fields when a timed out job deploys', async () => {
  Object.assign(row, stale, { status: 'failed', error_message: 'timeout', error_code: 'TIMEOUT',
    error_category: 'network', error_stage: 'upload', error_details: { reason: 'timeout' } });
  expect((await request('PATCH', 'A', { status: 'deployed', intuneAppId: 'app' })).status).toBe(200);
  expect(row).toMatchObject({ error_message: null, error_code: null, error_category: null, error_stage: null, error_details: null });
});

it('logs the job and history failure code without the response details', async () => {
  Object.assign(row, stale);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  history.mockImplementationOnce(() => {
    records.clear();
    return { code: '42501', message: 'private details' };
  });
  try {
    expect((await request('PATCH', 'A', { status: 'deployed', intuneAppId: 'app' })).status).toBe(500);
    expect(log).toHaveBeenCalledWith('[Packager Jobs API] History write failed for job job (code: 42501)');
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private details|object Object/);
  } finally {
    log.mockRestore();
  }
});

it('passes the stored start over companion binding', async () => {
  Object.assign(row, stale, { tenant_id: 'tenant', package_config: { startOver: true,
    separateUpdateOnlyApp: true, updateOnlyCompanion: true, updateOnlyCompanionOf: 'standard' } });
  expect((await request('PATCH', 'A', { status: 'deployed', intuneAppId: 'child' })).status).toBe(200);
  expect(ensureUpdatePolicy).toHaveBeenCalledWith(expect.objectContaining({ startOver: true, updateOnlyCompanionOf: 'standard' }));
});

it.each(['before', 'during'])('rejects upload if the claim times out %s the initial write', async when => {
  Object.assign(row, stale);
  const timeout = () => { row.status = 'failed'; };
  if (when === 'before') timeout();
  else beforeWrite = timeout;
  expect((await request('PATCH', 'A', { status: 'uploading' })).status).toBe(409);
  expect(row).toMatchObject({ status: 'failed', upload_started_at: null, intune_app_id: null });
  expect((await request('PATCH', 'A', { status: 'deployed', intuneAppId: 'app' })).status).toBe(200);
});

it('reclaims expired Supabase HTTP work on a queued poll using the original revision', async () => {
  Object.assign(row, stale, { tenant_id: 'tenant', status: 'deployed', intune_app_id: 'app',
    completed_at: old, package_config: { pendingPackagerPolicy: 'saving:1:policy:revision' } });
  const poll = () => GET(new NextRequest('http://localhost/api/packager/jobs?status=queued', {
    headers: { Authorization: 'Bearer test' },
  }));
  expect((await poll()).status).toBe(200);
  expect((await poll()).status).toBe(200);
  expect(history).toHaveBeenCalledTimes(1);
  expect(records.get('job')).toMatchObject({ packaging_job_id: 'job', deployed_at: old });
  expect(ensureUpdatePolicy).toHaveBeenCalledTimes(1);
  expect(ensureUpdatePolicy).toHaveBeenCalledWith(expect.objectContaining({ expectedPolicy: 'policy:revision' }));
  expect(row.package_config).not.toHaveProperty('pendingPackagerPolicy');
});

it.each(['before', 'during'])('only adds a missing checkpoint if cleanup wins %s the failure write', async when => {
  Object.assign(row, stale);
  const timeout = { status: 'failed', error_message: 'timeout', error_code: 'TIMEOUT', completed_at: old };
  if (when === 'before') Object.assign(row, timeout);
  else beforeWrite = () => { Object.assign(row, timeout); };
  const failed = (intuneAppId?: string) => request('PATCH', 'A', {
    status: 'failed', error: 'upload refused', progressPercent: 80, intuneAppId,
  });
  expect((await failed('checkpoint')).status).toBe(200);
  expect((await failed('replacement')).status).toBe(409);
  expect((await failed()).status).toBe(409);
  expect(row).toEqual({ ...queued, ...stale, ...timeout, intune_app_id: 'checkpoint' });
});

it('preserves a deployed result after a rejected upload and follow-up failure', async () => {
  Object.assign(row, stale, { status: 'deployed', intune_app_id: 'app', completed_at: old });
  const original = { ...row };
  expect((await request('PATCH', 'A', { status: 'uploading' })).status).toBe(409);
  expect((await request('PATCH', 'A', { status: 'failed', error: 'refused', intuneAppId: 'other' })).status).toBe(409);
  expect(row).toEqual(original);
});
