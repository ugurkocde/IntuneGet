import { NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';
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
    uploadHistory: { create: state.history },
  });

  expect((await patch(fields)).status).toBe(200);
  expect(update).toHaveBeenCalledWith(job.id, {
    progress_percent: fields.progressPercent, status_message: fields.progressMessage,
    packager_heartbeat_at: expect.any(String),
    ...(fields.status === 'uploading'
      ? { status: 'uploading', upload_started_at: expect.any(String), packaging_completed_at: expect.any(String) }
      : {}),
    ...(fields.status === 'deployed'
      ? { status: 'deployed', completed_at: expect.any(String), intune_app_id: 'app', intune_app_url: fields.intuneAppUrl }
      : {}),
  }, { packager_id: 'worker', ...(fields.status === 'deployed' ? { status: 'packaging' } : {}) });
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
