import Database from 'better-sqlite3';
import { SnapshotCatalogSource } from './snapshot-source';
import { SupabaseCatalogSource } from './supabase-source';

const mocks = vi.hoisted(() => ({ snapshot: vi.fn(), client: vi.fn() }));
vi.mock('./snapshot-store', () => ({ getSnapshotDb: mocks.snapshot, SnapshotUnavailableError: Error }));
vi.mock('@/lib/supabase', () => ({ createServerClient: mocks.client }));

it.each(['snapshot', 'hosted'])('B6 resolves chunks and only supported variants (%s)', async mode => {
  const app = (winget_id: string, extra = {}) => ({
    winget_id, name: winget_id, publisher: 'Vendor', latest_version: '1', is_verified: true,
    is_locale_variant: false, parent_winget_id: null, locale_code: null, app_source: 'winget',
    description: null, homepage: null, category: 'Tools', tags: null, icon_path: null,
    popularity_rank: null, store_package_id: null, license: null, created_at: '2026-01-01', ...extra,
  });
  const variant = (parent: string) => app(parent + '.de', { is_locale_variant: true,
    parent_winget_id: parent, locale_code: 'de', latest_version: '2', is_verified: false });
  const requested = [
    ...Array.from({ length: 101 }, (_, i) => app('Valid.' + i)),
    variant('Parent'), variant('Hidden'), variant('Store'), variant('Missing'),
    app('Hidden', { is_verified: false }), app('NoVersion', { latest_version: null }),
  ];
  const rows = [...requested, app('Parent'), app('Store', { app_source: 'store' })];
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE curated_apps (' + Object.keys(rows[0]).join(',') + ')');
    const insert = db.prepare('INSERT INTO curated_apps VALUES (' + Object.keys(rows[0]).map(() => '?').join(',') + ')');
    for (const row of rows) insert.run(...Object.values(row).map(v => typeof v === 'boolean' ? Number(v) : v));
    mocks.snapshot.mockResolvedValue(db);
    const lookup = vi.fn((_key: string, ids: string[]) => {
      const data = rows.filter(r => ids.includes(r.winget_id));
      return { data, count: data.length, error: null };
    });
    mocks.client.mockReturnValue({ from: () => ({ select: () => ({ in: lookup }) }) });
    const source = mode === 'snapshot' ? new SnapshotCatalogSource() : new SupabaseCatalogSource();
    const result = await source.getPackagesByWingetIds(requested.map(r => r.winget_id));
    expect(result).toHaveLength(102);
    expect(result).toContainEqual(expect.objectContaining({
      name: 'Parent', id: 'Parent.de', version: '2', localeCode: 'de', isLocaleVariant: true,
      parentWingetId: 'Parent', created_at: '2026-01-01',
    }));
    expect(result.some(pkg => pkg.id === 'Valid.100')).toBe(true);
    if (mode === 'hosted') expect(lookup.mock.calls.map(([, ids]) => ids.length)).toEqual([100, 7, 4]);
  } finally {
    db.close();
  }
});

it('rejects a truncated hosted batch even if the request succeeded', async () => {
  mocks.client.mockReturnValue({
    from: () => ({ select: () => ({ in: () => ({ data: [], count: 1, error: null }) }) }),
  });
  await expect(new SupabaseCatalogSource().getPackagesByWingetIds(['Example'])).rejects.toThrow('Incomplete catalog read');
});

it('does not downgrade snapshot outages to empty results', async () => {
  mocks.snapshot.mockRejectedValue(new Error('Snapshot unavailable'));
  await expect(new SnapshotCatalogSource().getPackagesByWingetIds(['Example'])).rejects.toThrow('Snapshot unavailable');
});
