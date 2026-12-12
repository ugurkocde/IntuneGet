import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reloadOnceForChunkLoad } from './report-page-error';

const storageKey = 'intuneget:chunk-reload-at';
const now = 1_800_000_000_000;
const reload = vi.fn();
const getItem = vi.fn();
const setItem = vi.fn();

beforeEach(() => {
  const storage = new Map<string, string>();
  reload.mockReset();
  getItem.mockReset().mockImplementation((key: string) => storage.get(key) ?? null);
  setItem.mockReset().mockImplementation((key: string, value: string) => storage.set(key, value));
  vi.spyOn(Date, 'now').mockReturnValue(now);
  vi.stubGlobal('window', {
    sessionStorage: { getItem, setItem },
    location: { reload },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('reloadOnceForChunkLoad', () => {
  it('stores the timestamp before reloading on a chunk load error', () => {
    expect(reloadOnceForChunkLoad('chunk_load')).toBe(true);

    expect(setItem).toHaveBeenCalledWith(storageKey, String(now));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(setItem).toHaveBeenCalledBefore(reload);
  });

  it('does not access storage or reload for another kind', () => {
    expect(reloadOnceForChunkLoad('type_error')).toBe(false);

    expect(getItem).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('does not reload again within 60 seconds', () => {
    reloadOnceForChunkLoad('chunk_load');
    vi.mocked(Date.now).mockReturnValue(now + 59_999);

    expect(reloadOnceForChunkLoad('chunk_load')).toBe(false);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('can reload again after 60 seconds', () => {
    reloadOnceForChunkLoad('chunk_load');
    vi.mocked(Date.now).mockReturnValue(now + 60_000);

    expect(reloadOnceForChunkLoad('chunk_load')).toBe(true);
    expect(setItem).toHaveBeenLastCalledWith(storageKey, String(now + 60_000));
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['reading', getItem],
    ['writing', setItem],
  ] as const)('does not reload if %s session storage throws', (_, storageMethod) => {
    storageMethod.mockImplementation(() => { throw new Error('Storage unavailable'); });

    expect(reloadOnceForChunkLoad('chunk_load')).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});
