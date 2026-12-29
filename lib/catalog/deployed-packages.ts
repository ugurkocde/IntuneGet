import type { DeployedPackage, PopularCuratedAppRow } from './types';

export const packageColumns = 'winget_id,name,publisher,latest_version,description,homepage,license,tags,icon_path,category,popularity_rank,app_source,store_package_id,is_verified,is_locale_variant,parent_winget_id,locale_code,created_at';

export type PackageRow = Omit<PopularCuratedAppRow, 'id' | 'latest_version'> & {
  latest_version: string | null;
  license: string | null;
  is_verified: boolean;
  is_locale_variant: boolean | null;
  parent_winget_id: string | null;
  locale_code: string | null;
  created_at: string | null;
};

export async function resolveDeployedPackages(
  ids: string[],
  lookup: (batch: string[]) => Promise<PackageRow[]>
): Promise<DeployedPackage[]> {
  async function read(keys: string[]) {
    const rows: PackageRow[] = [];
    for (let i = 0; i < keys.length; i += 100) {
      rows.push(...await lookup(keys.slice(i, i + 100)));
    }
    return rows;
  }

  const rows = await read([...new Set(ids)]);
  const parentIds = new Set<string>();
  for (const row of rows) {
    if (row.is_locale_variant && row.parent_winget_id) parentIds.add(row.parent_winget_id);
  }
  const parents = new Map((await read([...parentIds])).map(row => [row.winget_id, row]));
  const packages: DeployedPackage[] = [];
  for (const row of rows) {
    // Match catalog-package?resolveVariant=1. The variant owns the deployment identity.
    const variant = !!row.is_locale_variant;
    const app = variant ? parents.get(row.parent_winget_id ?? '') : row;
    if (!row.latest_version || !app?.is_verified || app.is_locale_variant || (variant && app.app_source === 'store')) continue;
    packages.push({
      id: row.winget_id, version: row.latest_version, created_at: row.created_at,
      name: app.name, publisher: app.publisher, description: app.description ?? undefined,
      homepage: app.homepage ?? undefined, license: app.license ?? undefined, tags: app.tags ?? [],
      iconPath: app.icon_path ?? undefined, category: app.category ?? undefined,
      popularityRank: app.popularity_rank ?? undefined,
      appSource: app.app_source === 'store' ? 'store' : 'win32',
      packageIdentifier: app.store_package_id ?? undefined,
      isLocaleVariant: variant, parentWingetId: row.parent_winget_id ?? undefined,
      localeCode: row.locale_code ?? undefined,
    });
  }
  return packages;
}
