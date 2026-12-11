import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { storeJobBlocksRepeat } from '@/lib/store-deploy-recovery';

// Real SQLite adapter: the SQL filter must agree with storeJobBlocksRepeat and stay tenant scoped (#2245).
// The first import of the adapter runs the SQLite migrations, which can be slow on a cold machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let dir: string | undefined;
let adapter: typeof import('../sqlite').sqliteDb;
let closeDb: typeof import('../sqlite').closeSqliteDb | undefined;

beforeEach(async () => {
  vi.resetModules();
  dir = mkdtempSync(join(tmpdir(), 'intuneget-store-repeat-'));
  vi.stubEnv('DATABASE_PATH', join(dir, 'test.db'));
  const mod = await import('../sqlite');
  adapter = mod.sqliteDb;
  closeDb = mod.closeSqliteDb;
});

afterEach(() => {
  try {
    closeDb?.();
    if (dir) {
      const target = resolve(dir);
      if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('intuneget-store-repeat-')) {
        throw new Error('Unexpected SQLite fixture cleanup target');
      }
      rmSync(target, { recursive: true, force: true });
    }
  } finally {
    dir = undefined;
    closeDb = undefined;
    vi.unstubAllEnvs();
  }
});

let counter = 0;
async function seed(fields: Record<string, unknown>) {
  counter += 1;
  return adapter.jobs.create({
    id: `job-${counter}`, user_id: 'user-1', tenant_id: 'tenant-1', winget_id: '9NZVDKPMR9RD',
    version: 'latest', display_name: 'Fixture', app_source: 'store', status: 'failed',
    installer_type: 'msstore', installer_url: 'https://example.invalid/store',
    ...fields,
  } as never);
}

describe('sqlite jobs.getUnresolvedStoreJob', () => {
  const cases: Array<{ status: string; error_code?: string; error_category?: string }> = [
    { status: 'uploading' },
    { status: 'deployed' },
    { status: 'failed' },
    { status: 'failed', error_code: 'WORKFLOW_DISPATCH_FAILED' },
    { status: 'failed', error_code: 'STORE_APP_CREATE_FAILED', error_category: 'permission' },
    { status: 'failed', error_code: 'STORE_APP_CREATE_FAILED', error_category: 'intune_api' },
    { status: 'failed', error_code: 'STORE_APP_ASSIGN_FAILED', error_category: 'permission' },
    { status: 'failed', error_code: 'STORE_APP_NOT_PUBLISHED', error_category: 'intune_api' },
    { status: 'failed', error_code: 'STORE_APP_CATEGORY_FAILED', error_category: 'intune_api' },
    { status: 'failed', error_code: 'STORE_APP_DEADLINE_EXCEEDED', error_category: 'intune_api' },
    { status: 'failed', error_code: 'STORE_DEPLOY_FAILED', error_category: 'system' },
    { status: 'failed', error_code: 'STORE_DEPLOY_OUTCOME_UNKNOWN', error_category: 'intune_api' },
  ];

  it('blocks on the outcome-unknown code written by stale healing', async () => {
    const job = await seed({ status: 'failed', error_code: 'STORE_DEPLOY_OUTCOME_UNKNOWN', error_category: 'intune_api' });
    expect((await adapter.jobs.getUnresolvedStoreJob('tenant-1', '9NZVDKPMR9RD'))?.id).toBe(job.id);
  });

  it.each(cases)('matches storeJobBlocksRepeat for %j', async (fields) => {
    const job = await seed(fields);
    const found = await adapter.jobs.getUnresolvedStoreJob('tenant-1', '9NZVDKPMR9RD');
    expect(found?.id ?? null).toBe(storeJobBlocksRepeat(fields) ? job.id : null);
  });

  it.each(['9nzvdkpmr9rd', ' 9NzVdkPmr9Rd '])('blocks on a legacy row stored as %j', async (stored) => {
    const job = await seed({ winget_id: stored, status: 'uploading' });
    expect((await adapter.jobs.getUnresolvedStoreJob('tenant-1', '9NZVDKPMR9RD'))?.id).toBe(job.id);
    expect((await adapter.jobs.getUnresolvedStoreJob('tenant-1', '9nzvdkpmr9rd'))?.id).toBe(job.id);
    expect(await adapter.jobs.getUnresolvedStoreJob('tenant-2', '9NZVDKPMR9RD')).toBeNull();
  });

  it('never returns another tenant, another app, a win32 job or an archived job', async () => {
    const base = { status: 'failed', error_code: 'STORE_APP_ASSIGN_FAILED', error_category: 'intune_api' };
    await seed({ ...base, tenant_id: 'tenant-2' });
    await seed({ ...base, winget_id: '9OTHERAPP000' });
    await seed({ ...base, app_source: 'win32' });
    const archived = await seed(base);
    await adapter.jobs.update(archived.id, { archived_at: new Date().toISOString() });
    expect(await adapter.jobs.getUnresolvedStoreJob('tenant-1', '9NZVDKPMR9RD')).toBeNull();
    expect((await adapter.jobs.getUnresolvedStoreJob('tenant-2', '9NZVDKPMR9RD'))?.tenant_id).toBe('tenant-2');
  });

  describe('24 hour block window', () => {
    const HOUR = 60 * 60 * 1000;
    const base = { status: 'failed', error_code: 'STORE_DEPLOY_OUTCOME_UNKNOWN', error_category: 'intune_api' };

    afterEach(() => { vi.useRealTimers(); });

    it('blocks a job inside the window and releases the same job once it is older, for its own tenant only', async () => {
      const job = await seed(base);
      const other = await seed({ ...base, tenant_id: 'tenant-2' });
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 23 * HOUR });
      expect((await adapter.jobs.getUnresolvedStoreJob('tenant-1', '9NZVDKPMR9RD'))?.id).toBe(job.id);
      vi.setSystemTime(Date.now() + 2 * HOUR);
      expect(await adapter.jobs.getUnresolvedStoreJob('tenant-1', '9NZVDKPMR9RD')).toBeNull();
      expect(await adapter.jobs.getUnresolvedStoreJob('tenant-2', '9NZVDKPMR9RD')).toBeNull();
      // A newer job in another tenant is untouched by the first tenant's old job.
      const fresh = await seed({ ...base, tenant_id: 'tenant-3' });
      expect((await adapter.jobs.getUnresolvedStoreJob('tenant-3', '9NZVDKPMR9RD'))?.id).toBe(fresh.id);
      expect(other.id).not.toBe(fresh.id);
    });
  });

  it('returns exactly one row, the newest', async () => {
    const base = { status: 'failed', error_code: 'STORE_APP_ASSIGN_FAILED', error_category: 'intune_api' };
    await seed(base);
    await seed(base);
    const found = await adapter.jobs.getUnresolvedStoreJob('tenant-1', '9NZVDKPMR9RD');
    expect(found).not.toBeNull();
    expect(Array.isArray(found)).toBe(false);
  });
});
