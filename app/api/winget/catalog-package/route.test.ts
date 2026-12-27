import { expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from './route';

vi.mock('@/lib/catalog', () => ({ getCatalogSource: () => ({
  getAppByWingetId: async (id: string) => ({
    app: id === 'Mozilla.Firefox.de'
      ? { winget_id: id, is_locale_variant: true, parent_winget_id: 'Mozilla.Firefox', locale_code: 'de', latest_version: '1' }
      : { winget_id: id, is_verified: true, name: 'Firefox', latest_version: '2' },
    versions: [],
  }),
}) }));

it('uses the verified parent for display but keeps the variant identity and release', async () => {
  const url = 'https://example.test/catalog-package?id=Mozilla.Firefox.de';
  expect((await GET(new NextRequest(url))).status).toBe(404);
  const response = await GET(new NextRequest(url + '&resolveVariant=1'));
  expect(await response.json()).toMatchObject({ package: {
    id: 'Mozilla.Firefox.de', name: 'Firefox', parentWingetId: 'Mozilla.Firefox', version: '1', localeCode: 'de',
  } });
});
