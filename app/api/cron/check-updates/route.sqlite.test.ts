import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let tempDir: string;
let route: typeof import('@/app/api/cron/check-updates/route');

beforeEach(async () => {
  vi.resetModules();
  tempDir = mkdtempSync(join(tmpdir(), 'intuneget-cron-'));
  process.env.DATABASE_MODE = 'sqlite';
  process.env.DATABASE_PATH = join(tempDir, 'app.db');
  process.env.PACKAGER_API_KEY = 'test';
  delete process.env.CRON_SECRET;
  vi.doMock('@/lib/db', async () => {
    const sqlite = await import('@/lib/db/sqlite');
    return {
      getDatabase: () => sqlite.sqliteDb,
      isSqliteMode: () => true,
      resetDatabaseInstance: () => {},
    };
  });
  // Load the lazy reconciliation path in setup so a cold import does not
  // consume the first authenticated request's test timeout.
  [route] = await Promise.all([
    import('@/app/api/cron/check-updates/route'),
    import('@/lib/auto-update/finish-deployment'),
  ]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  const { closeSqliteDb } = await import('@/lib/db/sqlite');
  closeSqliteDb();
  rmSync(tempDir, { recursive: true, force: true });
  delete process.env.DATABASE_MODE;
  delete process.env.DATABASE_PATH;
  delete process.env.PACKAGER_API_KEY;
  delete process.env.CRON_SECRET;
});

function request(secret?: string): Request {
  return new Request('http://localhost/api/cron/check-updates', {
    headers: secret ? { authorization: `Bearer ${secret}` } : {},
  });
}

describe('check-updates cron in SQLite mode', () => {
  it('rejects every request when CRON_SECRET is not configured', async () => {
    expect((await route.GET(request())).status).toBe(401);
    expect((await route.GET(request('undefined'))).status).toBe(401);
  });

  it('runs the SQLite check when the secret matches', async () => {
    process.env.CRON_SECRET = 'secret';
    const response = await route.GET(request('secret'));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ mode: 'sqlite', available: 0, triggered: 0 });
  });

  it.each([
    { failed: ['WinGet', 'curated'], kept: ['IntuneGet.Curated.Chrome', 'Vendor.App'] },
    { failed: ['WinGet'], kept: ['Vendor.App'] },
    { failed: ['curated'], kept: ['IntuneGet.Curated.Chrome'] },
    { failed: [], kept: [] },
  ])('cleans only successfully checked catalogs when $failed are unavailable', async ({ failed, kept }) => {
    process.env.CRON_SECRET = 'secret';
    const { sqliteDb: db } = await import('@/lib/db/sqlite');
    const catalog = await import('@/lib/catalog');
    const { withCuratedUpdates } = await import('@/lib/curated-catalog/catalog-source');
    const { SnapshotCatalogSource } = await import('@/lib/catalog/snapshot-source');
    const snapshot = new SnapshotCatalogSource();
    // A missing snapshot normally degrades to an empty result. A successful
    // empty lookup means the package is unknown and should be cleaned.
    vi.stubEnv('CATALOG_SNAPSHOT_FILE', join(tempDir, 'missing.sqlite'));
    if (!failed.includes('WinGet')) vi.spyOn(snapshot, 'getAppsByWingetIds').mockResolvedValue([]);
    vi.spyOn(catalog, 'getCatalogSource').mockReturnValue(withCuratedUpdates(snapshot, async () => {
      if (failed.includes('curated')) throw new Error('private upstream details');
      return [{ winget_id: 'IntuneGet.Curated.Chrome', latest_version: '1.0' }];
    }));

    for (const id of ['Vendor.App', 'IntuneGet.Curated.Chrome']) {
      await db.uploadHistory.create({
        id, user_id: 'u1', winget_id: id, version: '1.0', display_name: id,
        intune_app_id: id, intune_tenant_id: 't1',
      });
      await db.updateCheckResults.upsert({
        user_id: 'u1', tenant_id: 't1', winget_id: id, intune_app_id: id,
        display_name: id, current_version: '1.0', latest_version: '2.0',
      });
    }

    const response = await route.GET(request('secret'));
    const body = await response.json();
    const rows = await db.updateCheckResults.list('u1', { includeDismissed: true });
    expect(rows.map(row => row.winget_id).sort()).toEqual(kept);
    expect(body.success).toBe(failed.length === 0);
    expect(body.catalogErrors ?? []).toEqual(failed.map(name => 'The ' + name + ' catalog was unavailable.'));
    expect(JSON.stringify(body)).not.toContain('private upstream details');
  });

  it('keeps stored rows and reports a WinGet outage when Supabase returns an error', async () => {
    process.env.CRON_SECRET = 'secret';
    const { sqliteDb: db } = await import('@/lib/db/sqlite');
    const supabase = await import('@/lib/supabase');
    const { createClient } = await import('@supabase/supabase-js');
    const fetch = vi.fn().mockResolvedValue(Response.json({ message: 'catalog error' }, { status: 400 }));
    vi.spyOn(supabase, 'isSupabaseConfigured').mockReturnValue(true);
    vi.spyOn(supabase, 'createServerClient').mockReturnValue(
      createClient('https://fixture.invalid', 'fixture-key', { global: { fetch } })
    );
    await db.uploadHistory.create({
      id: 'history', user_id: 'u1', winget_id: 'Vendor.App', version: '1.0',
      display_name: 'App', intune_app_id: 'app', intune_tenant_id: 't1',
    });
    await db.updateCheckResults.upsert({
      user_id: 'u1', tenant_id: 't1', winget_id: 'Vendor.App', intune_app_id: 'app',
      display_name: 'App', current_version: '1.0', latest_version: '2.0',
    });

    const response = await route.GET(request('secret'));
    expect(fetch).toHaveBeenCalledOnce();
    expect(await db.updateCheckResults.list('u1', {})).toMatchObject([{ winget_id: 'Vendor.App', latest_version: '2.0' }]);
    expect(await response.json()).toMatchObject({ success: false, catalogErrors: ['The WinGet catalog was unavailable.'] });
  });

  it('rejects a wrong secret', async () => {
    process.env.CRON_SECRET = 'secret';
    expect((await route.GET(request('other'))).status).toBe(401);
  });
});
