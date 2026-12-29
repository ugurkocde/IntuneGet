import { NextRequest } from 'next/server';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSqlite } from '@/scripts/build-catalog-snapshot.mjs';
import { _resetSnapshotStoreForTest } from '@/lib/catalog/snapshot-store';
import { closeSqliteDb, sqliteDb } from '@/lib/db/sqlite';
import { POST as clearHistory } from '@/app/api/package/clear-history/route';
import { GET as config } from './config/route';
import { GET } from './route';

vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: async () => ({ userId: 'me', tenantId: 'home' }) }));
vi.mock('@/lib/db', () => ({ getDatabase: () => sqliteDb, isSqliteMode: () => true }));
vi.mock('@/lib/supabase', () => ({ getServerClientOrNull: () => null, isSupabaseConfigured: () => false }));
vi.mock('@/lib/config', () => ({ getAppConfig: () => ({ packager: { mode: 'local' } }) }));

it('keeps older catalog cards and saved settings after Clear History on SQLite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deployed-catalog-'));
  const snapshot = join(dir, 'catalog.sqlite');
  vi.stubEnv('DATABASE_PATH', join(dir, 'jobs.sqlite'));
  vi.stubEnv('CATALOG_SNAPSHOT_FILE', snapshot);
  try {
    const app = { winget_id: 'Editor', name: 'Example Editor', publisher: 'Example',
      latest_version: '1', is_verified: true, category: 'Tools' };
    buildSqlite(snapshot, { curatedApps: [
      { ...app, id: 1 }, { ...app, id: 2, winget_id: 'Editor.de', is_locale_variant: true,
        parent_winget_id: 'Editor', locale_code: 'de', latest_version: '2' },
      { ...app, id: 3, winget_id: 'Browser', name: 'Example Browser', category: 'Browsers' },
    ], versionHistory: [], sccmMappings: [], qaResults: [] });
    const record = { user_id: 'me', version: '2', winget_id: 'Editor.de', display_name: 'Saved German Editor' };
    const job = await sqliteDb.jobs.create({ ...record, tenant_id: 'home', installer_type: 'exe',
      installer_url: 'https://example.invalid/editor.exe', package_config: { displayName: record.display_name },
      status: 'deployed' });
    await sqliteDb.jobs.update(job.id, { intune_app_id: 'saved', completed_at: '2021-01-01' });
    await sqliteDb.uploadHistory.create({ ...record, packaging_job_id: job.id, intune_tenant_id: 'home',
      intune_app_id: 'saved', deployed_at: '2021-01-01' });
    for (let i = 0; i < 55; i++) {
      await sqliteDb.uploadHistory.create({ ...record, winget_id: i ? 'Browser' : 'Custom.Local',
        intune_tenant_id: 'home', intune_app_id: String(i) });
    }
    const cleared = await clearHistory(new NextRequest('http://localhost/api/package/clear-history', { method: 'POST' }));
    expect(await cleared.json()).toEqual({ success: true, archivedCount: 1 });
    const url = 'http://localhost/api/intune/apps/deployed';
    const list = await (await GET(new NextRequest(url + '?include=packages'))).json();
    expect(list).toMatchObject({ count: 3, notInCatalog: 1 });
    expect(list.packages.map((pkg: { id: string }) => pkg.id).sort()).toEqual(['Browser', 'Editor.de']);
    const saved = await (await config(new NextRequest(url + '/config?wingetId=Editor.de'))).json();
    expect(saved).toMatchObject({ intuneAppId: 'saved', config: { displayName: record.display_name } });
  } finally {
    closeSqliteDb();
    _resetSnapshotStoreForTest();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
