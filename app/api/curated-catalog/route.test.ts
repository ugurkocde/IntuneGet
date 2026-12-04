import { afterEach, expect, it, vi } from 'vitest';
import { CuratedCatalogError } from '@/lib/curated-catalog/core.mjs';
import { getCuratedCatalog } from '@/lib/curated-catalog/server';
import { GET } from './route';

vi.mock('@/lib/curated-catalog/server', () => ({ getCuratedCatalog: vi.fn() }));

afterEach(() => { vi.restoreAllMocks(); });

it.each<[string, Error, string[]]>([
  ['typed expiry', new CuratedCatalogError('private detail', 'CURATED_CATALOG_EXPIRED'), ['CURATED_CATALOG_EXPIRED']],
  ['other typed failure', new CuratedCatalogError('private detail'), []],
  ['untrusted expiry', Object.assign(new Error('private detail'), { name: 'private name', code: 'CURATED_CATALOG_EXPIRED' }), []],
])('handles %s safely', async (_label, error, details) => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(getCuratedCatalog).mockImplementationOnce(() => { throw error; });

  const response = await GET();

  expect(response.status).toBe(503);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual({ error: 'The curated catalog is temporarily unavailable. Please try again later.' });
  expect(log.mock.calls).toEqual([['Curated catalog verification failed', ...details]]);
});
