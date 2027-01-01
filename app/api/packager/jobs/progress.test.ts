import { NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';
import { rewireParentsAfterDeployment } from '@/lib/auto-update/parent-dependency-rewire';
import { closeSqliteDb, sqliteDb } from '@/lib/db/sqlite';
import { PATCH } from './route';

const state = vi.hoisted(() => ({ db: vi.fn(), history: vi.fn() }));
vi.mock('@/lib/db', () => ({
  getDatabase: state.db,
  isSqliteMode: () => state.db() === sqliteDb,
  verifyPackagerApiKey: () => true,
}));
vi.mock('@/lib/features', () => ({ getFeatureFlags: () => ({ localPackager: true }) }));
vi.mock('@/lib/auto-update/parent-dependency-rewire', () => ({ rewireParentsAfterDeployment: vi.fn() }));
vi.mock('@/lib/update-policies/ensure-policy', () => ({ parseCartUpdatePolicy: () => null }));

const job = {
  id: 'job', user_id: 'user', winget_id: 'Fixture.App', version: '1',
  display_name: 'Fixture', installer_type: 'exe', installer_url: 'https://example.invalid/app.exe',
};

function patch(fields: Record<string, unknown>) {
  return PATCH(new NextRequest('http://localhost/api/packager/jobs', {
    method: 'PATCH', headers: { Authorization: 'Bearer test' },
    body: JSON.stringify({ jobId: job.id, packagerId: 'worker', ...fields }),
  }));
}

afterEach(() => {
  closeSqliteDb();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it.each([
  { progressPercent: 45, progressMessage: 'Packaging' },
  { status: 'uploading', progressPercent: 75, progressMessage: 'Uploading' },
  { status: 'deployed', progressPercent: 100, progressMessage: 'Deployment complete',
    intuneAppId: 'app', intuneAppUrl: 'https://example.invalid/app' },
])('stores a Supabase $progressPercent% update with its message', async (fields) => {
  const columns = new Set([
    'error_message', 'error_stage', 'error_category', 'error_code', 'error_details',
    'status', 'packager_heartbeat_at', 'progress_percent', 'status_message',
    'upload_started_at', 'packaging_completed_at', 'completed_at', 'intune_app_id', 'intune_app_url',
  ]);
  const update = vi.fn(async (_id: string, data: Record<string, unknown>) => {
    for (const key of Object.keys(data)) {
      if (!columns.has(key)) throw new Error('Unknown packaging_jobs column ' + key);
    }
    return { ...job, ...data };
  });
  state.db.mockReturnValue({
    jobs: { getById: async () => ({ ...job, status: 'packaging' }), update },
    uploadHistory: { hasForJob: async () => false, create: state.history },
  });

  expect((await patch(fields)).status).toBe(200);
  expect(update).toHaveBeenCalledWith(job.id, {
    progress_percent: fields.progressPercent, status_message: fields.progressMessage,
    packager_heartbeat_at: expect.any(String),
    ...(fields.status === 'uploading'
      ? { status: 'uploading', upload_started_at: expect.any(String), packaging_completed_at: expect.any(String) }
      : {}),
    ...(fields.status === 'deployed'
      ? { status: 'deployed', error_message: null, error_stage: null, error_category: null, error_code: null,
        error_details: null, completed_at: expect.any(String), intune_app_id: 'app', intune_app_url: fields.intuneAppUrl }
      : {}),
  }, {
    packager_id: 'worker',
    ...(fields.status ? { status: 'packaging' } : {}),
    ...(fields.status === 'deployed' ? { intune_app_id: null } : {}),
  });
  expect(state.history).toHaveBeenCalledTimes(fields.status === 'deployed' ? 1 : 0);
});

it('persists the uploads message and the legacy SQLite progress field', async () => {
  vi.stubEnv('DATABASE_PATH', ':memory:');
  state.db.mockReturnValue(sqliteDb);
  await sqliteDb.jobs.create(job);
  await sqliteDb.jobs.claim(job.id, 'worker');
  expect((await patch({ progressPercent: 45, progressMessage: 'Packaging' })).status).toBe(200);
  expect(await sqliteDb.jobs.getById(job.id)).toMatchObject({
    progress_percent: 45, status_message: 'Packaging', progress_message: 'Packaging',
  });
});

it('skips follow-up work when another SQLite report wins the history insert', async () => {
  vi.stubEnv('DATABASE_PATH', ':memory:');
  state.db.mockReturnValue(sqliteDb);
  await sqliteDb.jobs.create(job);
  await sqliteDb.jobs.claim(job.id, 'worker');
  const deploy = () => patch({ status: 'deployed', intuneAppId: 'app' });
  expect((await deploy()).status).toBe(200);
  // Simulate a second report that read history before the first insert committed.
  const lookup = vi.spyOn(sqliteDb.uploadHistory, 'hasForJob').mockResolvedValueOnce(false);
  try {
    expect((await deploy()).status).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(rewireParentsAfterDeployment).toHaveBeenCalledTimes(1);
    expect(await sqliteDb.uploadHistory.listAll()).toMatchObject([{ id: job.id }]);
  } finally {
    lookup.mockRestore();
  }
});

it('retries a failed SQLite history write after the deployment is stored', async () => {
  vi.stubEnv('DATABASE_PATH', ':memory:');
  state.db.mockReturnValue(sqliteDb);
  await sqliteDb.jobs.create(job);
  await sqliteDb.jobs.claim(job.id, 'worker');
  const deploy = () => patch({ status: 'deployed', intuneAppId: 'app' });
  const create = vi.spyOn(sqliteDb.uploadHistory, 'create').mockRejectedValueOnce(new Error('busy'));
  try {
    expect((await deploy()).status).toBe(500);
    expect(await sqliteDb.uploadHistory.listAll()).toEqual([]);
    expect(rewireParentsAfterDeployment).not.toHaveBeenCalled();
    expect((await deploy()).status).toBe(200);
    expect(await sqliteDb.uploadHistory.listAll()).toMatchObject([{ id: job.id }]);
  } finally {
    create.mockRestore();
  }
});

it('rejects a result on a requeued SQLite job even if the worker ID remains', async () => {
  vi.stubEnv('DATABASE_PATH', ':memory:');
  state.db.mockReturnValue(sqliteDb);
  await sqliteDb.jobs.create(job);
  await sqliteDb.jobs.claim(job.id, 'worker');
  await sqliteDb.jobs.update(job.id, { status: 'queued' });
  expect((await patch({ status: 'deployed', intuneAppId: 'app' })).status).toBe(409);
  expect((await sqliteDb.jobs.getById(job.id))?.status).toBe('queued');
});
