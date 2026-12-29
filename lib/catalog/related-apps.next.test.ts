import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const getPopularApps = vi.hoisted(() => vi.fn());
vi.mock('@/lib/catalog', () => ({ getCatalogSource: () => ({ getPopularApps }) }));

// Use Next's real unstable_cache with a cold backing store for every render.
Object.assign(globalThis, { AsyncLocalStorage });
const { getRelatedApps } = await import('./related-apps');
const { workAsyncStorage } = await import('next/dist/server/app-render/work-async-storage.external');
const render = () => workAsyncStorage.run({
  route: '/apps/[wingetId]', nextFetchId: 1, pendingRevalidates: {}, isStaticGeneration: false,
} as never, () => getRelatedApps('Utilities'));

const result = { data: [], total: 0 };
const write = vi.fn(async () => {});
let now = 0;
beforeEach(() => {
  now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('__incrementalCache', {
    generateSimpleCacheKey: async (key: string) => key,
    get: async () => null,
    set: write,
  });
  write.mockClear();
  getPopularApps.mockReset().mockResolvedValue(result);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('lets a later page finish while an old category read is stalled', async () => {
  const blocked = Promise.withResolvers<typeof result>();
  getPopularApps.mockReturnValueOnce(blocked.promise);
  const first = render();
  await setImmediate();
  now = 1001;
  const completed = vi.fn();
  const later = render().then(completed);
  try {
    await setImmediate();
    expect(completed).toHaveBeenCalledWith(result);
  } finally {
    blocked.resolve(result);
    await Promise.all([first, later]);
  }
});

it('keeps the replacement read shared after the old read finishes late', async () => {
  const old = Promise.withResolvers<typeof result>();
  const current = Promise.withResolvers<typeof result>();
  getPopularApps.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  const first = render();
  await setImmediate();
  now = 1001;
  const second = render();
  await setImmediate();
  old.resolve(result);
  await first;
  const third = render();
  try {
    await setImmediate();
    expect(getPopularApps).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(1);
  } finally {
    current.resolve(result);
    await Promise.all([second, third]);
  }
});

it('does not write a failed read to the Next data cache', async () => {
  getPopularApps.mockResolvedValueOnce(null);
  await expect(render()).rejects.toThrow('Related apps unavailable');
  expect(write).not.toHaveBeenCalled();
  await expect(render()).resolves.toEqual(result);
  expect(write).toHaveBeenCalledTimes(1);
});
