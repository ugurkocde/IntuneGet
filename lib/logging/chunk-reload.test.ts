import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
let reportPageError: typeof import('./report-page-error').reportPageError;
const send = vi.fn().mockResolvedValue(undefined);

function markers() {
  return send.mock.calls.map(([, options]) => JSON.parse(options.body).reload);
}

const storageKey = 'intuneget:chunk-reload-at';
const now = 1_800_000_000_000;
const reload = vi.fn();
const getItem = vi.fn();
const setItem = vi.fn();

beforeEach(async () => {
  vi.resetModules();
  reportPageError = (await import('./report-page-error')).reportPageError;
  vi.stubGlobal('fetch', send.mockClear());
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

describe('chunk load recovery', () => {
  it('stores the timestamp before reloading on a chunk load error', () => {
    reportPageError('root', undefined, 'chunk_load');

    expect(setItem).toHaveBeenCalledWith(storageKey, String(now));
    expect(markers()).toEqual(['first']);
    expect(setItem).toHaveBeenCalledBefore(send);
    expect(send).toHaveBeenCalledBefore(reload);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not access storage or reload for another kind', () => {
    reportPageError('root', undefined, 'type_error');

    expect(getItem).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('marks another boundary on the same page as pending', () => {
    reportPageError('root', undefined, 'chunk_load');
    reportPageError('dashboard', undefined, 'chunk_load');
    getItem.mockReturnValue(null); // The stored timestamp was cleared before navigation.
    reportPageError('dashboard', undefined, 'chunk_load');

    expect(markers()).toEqual(['first', 'pending', 'pending']);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it.each([
    [59_999, 'repeat', 1],
    [60_000, 'first', 2],
  ] as const)('checks the cooldown on a new page after %i ms', async (elapsed, marker, count) => {
    reportPageError('root', undefined, 'chunk_load');
    vi.mocked(Date.now).mockReturnValue(now + elapsed);
    vi.resetModules();
    const nextPage = await import('./report-page-error');
    nextPage.reportPageError('root', undefined, 'chunk_load');

    expect(markers()).toEqual(['first', marker]);
    expect(setItem).toHaveBeenCalledTimes(count);
    expect(reload).toHaveBeenCalledTimes(count);
  });

  it('still reloads when the page has reached its report limit', () => {
    for (let i = 0; i < 3; i++) reportPageError('root');
    reportPageError('root', undefined, 'chunk_load');
    expect(send).toHaveBeenCalledTimes(3);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['reading', getItem],
    ['writing', setItem],
  ] as const)('does not reload if %s session storage throws', (_, storageMethod) => {
    storageMethod.mockImplementation(() => { throw new Error('Storage unavailable'); });

    reportPageError('root', undefined, 'chunk_load');
    expect(markers()).toEqual(['unavailable']);
    expect(reload).not.toHaveBeenCalled();
  });
});
