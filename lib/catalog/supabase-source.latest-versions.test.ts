import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { SupabaseCatalogSource } from './supabase-source';

vi.mock('@/lib/supabase', () => ({
  createServerClient: () => createClient('https://fixture.invalid', 'fixture-key'),
}));

const rows = Array.from({ length: 2105 }, (_, i) => ({
  winget_id: 'Vendor.App' + String(i).padStart(4, '0'),
  latest_version: '1.0',
}));

describe('getAllLatestVersions', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([1000, 400])('reads every row once with a server cap of %i', async cap => {
    const requests: URLSearchParams[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const params = new URL(String(input)).searchParams;
      requests.push(params);
      const cursor = params.get('winget_id');
      const start = cursor ? rows.findIndex(row => 'gt.' + row.winget_id === cursor) + 1 : 0;
      const limit = Math.min(cap, Number(params.get('limit') ?? cap));
      return Response.json(rows.slice(start, start + limit));
    });

    const result = await new SupabaseCatalogSource().getAllLatestVersions();
    expect(result).toHaveLength(rows.length);
    expect(result).toEqual(rows);
    expect(requests).toHaveLength(Math.ceil(rows.length / cap) + 1);
    for (const params of requests) {
      expect(params.get('order')).toBe('winget_id.asc');
      expect(params.get('limit')).toBe('1000');
      expect(params.get('latest_version')).toBe('not.is.null');
    }
  });

  it('propagates a second-page error', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json(rows.slice(0, 1000)))
      .mockResolvedValueOnce(Response.json({ message: 'page failed' }, { status: 400 })));

    await expect(new SupabaseCatalogSource().getAllLatestVersions())
      .rejects.toMatchObject({ message: 'page failed' });
  });

  it('rejects a repeated last key', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json(rows.slice(0, 1000)))
      .mockResolvedValueOnce(Response.json([rows[999]]))
      .mockResolvedValueOnce(Response.json([])));

    await expect(new SupabaseCatalogSource().getAllLatestVersions())
      .rejects.toThrow(/advancing winget_id/);
  });
});
