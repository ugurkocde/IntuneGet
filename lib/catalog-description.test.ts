import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as catalogDescription from '@/lib/catalog-description';
import { buildIntuneAppDescription, withWingetMarker } from '@/lib/intune-description';
import { findDuplicateIntuneApp } from '../packager/src/duplicate-app';

const { getAppDescriptionMock } = vi.hoisted(() => ({ getAppDescriptionMock: vi.fn() }));
vi.mock('@/lib/catalog', () => ({
  getCatalogSource: () => ({ getAppDescription: getAppDescriptionMock }),
}));

const { lookupCatalogDescription, resolveDescription } = catalogDescription;

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  getAppDescriptionMock.mockReset();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => warn.mockRestore());

function warned(): string {
  return JSON.stringify(warn.mock.calls);
}

describe('lookupCatalogDescription logging (#2163)', () => {
  it('logs only a fixed failure category, never the package id or the upstream error text', async () => {
    getAppDescriptionMock.mockRejectedValue(new Error('connect ECONNREFUSED db.internal.example:5432 for Secret.Package'));
    expect(await lookupCatalogDescription('Secret.Package')).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warned()).toContain('catalog_description_lookup_failed');
    expect(warned()).not.toContain('Secret.Package');
    expect(warned()).not.toContain('ECONNREFUSED');
    expect(warned()).not.toContain('db.internal.example');
  });

  it.each([undefined, '', '   '])('keeps a genuine miss (%j) quiet', async (answer) => {
    getAppDescriptionMock.mockResolvedValue(answer);
    expect(await lookupCatalogDescription('Test.App')).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('asks the catalog to report query errors instead of folding them into a miss', async () => {
    getAppDescriptionMock.mockResolvedValue('Real text.');
    await lookupCatalogDescription('Test.App', new AbortController().signal);
    expect(getAppDescriptionMock).toHaveBeenCalledWith('Test.App', expect.objectContaining({
      strict: true,
      signal: expect.any(AbortSignal),
    }));
  });
});

describe('resolveCatalogDescriptions batch deadline (#2163)', () => {
  it('names a short batch deadline', () => {
    expect(catalogDescription.CATALOG_DESCRIPTION_BATCH_DEADLINE_MS).toBeGreaterThanOrEqual(1000);
    expect(catalogDescription.CATALOG_DESCRIPTION_BATCH_DEADLINE_MS).toBeLessThanOrEqual(3000);
  });

  it('resolves every id in parallel, once per distinct id', async () => {
    let inFlight = 0;
    let peak = 0;
    getAppDescriptionMock.mockImplementation(async (id: string) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight--;
      return `Description of ${id}`;
    });
    const result = await catalogDescription.resolveCatalogDescriptions(['A.One', 'B.Two', 'A.One', 'C.Three']);
    expect(getAppDescriptionMock).toHaveBeenCalledTimes(3);
    expect(peak).toBe(3);
    expect(Object.fromEntries(result)).toEqual({
      'A.One': 'Description of A.One\nWinget: A.One',
      'B.Two': 'Description of B.Two\nWinget: B.Two',
      'C.Three': 'Description of C.Three\nWinget: C.Three',
    });
  });

  it('lets several stalled lookups share one deadline, and a prefetched map starts no further lookup', async () => {
    getAppDescriptionMock.mockImplementation(() => new Promise(() => {}));
    const warn2 = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const started = Date.now();
    const prefetched = await catalogDescription.resolveCatalogDescriptions(['S.One', 'S.Two', 'S.Three'], 150);
    // One shared deadline, not one per id.
    expect(Date.now() - started).toBeLessThan(150 * 2);
    expect(prefetched.size).toBe(0);
    expect(getAppDescriptionMock).toHaveBeenCalledTimes(3);

    // Jobs that receive the (empty) map fall back at once, without a deadline each.
    const jobsStarted = Date.now();
    const results = await Promise.all(['S.One', 'S.Two', 'S.Three'].map(
      (id) => resolveDescription(id, undefined, { sourceType: 'winget' }, prefetched)
    ));
    expect(results).toEqual([undefined, undefined, undefined]);
    expect(Date.now() - jobsStarted).toBeLessThan(100);
    expect(getAppDescriptionMock).toHaveBeenCalledTimes(3);
    warn2.mockRestore();
  });

  it('gives up on a stalled lookup at the deadline, aborts it and keeps the others', async () => {
    let stalledSignal: AbortSignal | undefined;
    getAppDescriptionMock.mockImplementation((id: string, options?: { signal?: AbortSignal }) => {
      if (id === 'Stalled.App') {
        stalledSignal = options?.signal;
        return new Promise(() => {});
      }
      return Promise.resolve(`Description of ${id}`);
    });
    const started = Date.now();
    const result = await catalogDescription.resolveCatalogDescriptions(['Fast.App', 'Stalled.App'], 50);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(Object.fromEntries(result)).toEqual({ 'Fast.App': 'Description of Fast.App\nWinget: Fast.App' });
    expect(stalledSignal?.aborted).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warned()).toContain('catalog_description_lookup_timeout');
    expect(warned()).not.toContain('Stalled.App');
  });

  it('does not add a lookup that finishes after the deadline to the result', async () => {
    getAppDescriptionMock.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve('Too late.'), 120))
    );
    const result = await catalogDescription.resolveCatalogDescriptions(['Slow.App'], 20);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(result.size).toBe(0);
  });
});

describe('resolveDescription skip rules (#2163)', () => {
  it('keeps an explicit description and skips the lookup', async () => {
    expect(await resolveDescription('Test.App', 'Ours')).toBe('Ours');
    expect(getAppDescriptionMock).not.toHaveBeenCalled();
  });

  it.each(['custom', 'sameApp'])('skips the lookup for %s items', async (kind) => {
    const skip = kind === 'custom' ? { sourceType: 'custom' as const } : { updateMode: 'sameApp' as const };
    expect(await resolveDescription('Test.App', undefined, skip)).toBeUndefined();
    expect(getAppDescriptionMock).not.toHaveBeenCalled();
  });

  it('fills a missing description from the catalog', async () => {
    getAppDescriptionMock.mockResolvedValue('Real text.');
    expect(await resolveDescription('Test.App', '  ', { sourceType: 'curated' })).toBe('Real text.\nWinget: Test.App');
  });

  it('treats a Custom. id with no sourceType as custom, in every path that asks', async () => {
    getAppDescriptionMock.mockResolvedValue('Real text.');
    expect(catalogDescription.needsCatalogDescription(undefined, { wingetId: 'Custom.MyTool' })).toBe(false);
    expect(catalogDescription.needsCatalogDescription(undefined, { wingetId: 'Vendor.Custom.Tool' })).toBe(true);
    expect(await resolveDescription('Custom.MyTool', undefined)).toBeUndefined();
    expect(await resolveDescription('Custom.MyTool', undefined, { sourceType: 'winget' })).toBeUndefined();
    expect(getAppDescriptionMock).not.toHaveBeenCalled();
  });
});

describe('catalog text carries the Winget marker the duplicate checks read (#2163)', () => {
  async function sent(wingetId: string): Promise<string> {
    getAppDescriptionMock.mockResolvedValue('A real catalog description.');
    return buildIntuneAppDescription({
      description: await lookupCatalogDescription(wingetId),
      fallback: `Deployed via IntuneGet from Winget: ${wingetId}`,
    });
  }

  function graphWith(description: string) {
    const get = vi.fn()
      .mockResolvedValueOnce({ value: [{ id: 'existing', displayName: 'Same Name', description }] })
      .mockResolvedValue({ id: 'existing', publishingState: 'published', committedContentVersion: '1' });
    return { get: <T,>(path: string) => get(path) as Promise<T> };
  }

  it('is rejected by the packager duplicate guard for a different Winget id and matched for the same one', async () => {
    const existing = await sent('Vendor.Other');
    const job = (wingetId: string) => ({ display_name: 'Same Name', winget_id: wingetId });
    await expect(findDuplicateIntuneApp(graphWith(existing), job('Vendor.Wanted'))).resolves.toBeNull();
    await expect(findDuplicateIntuneApp(graphWith(existing), job('Vendor.Other')))
      .resolves.toMatchObject({ existingAppId: 'existing' });
  });

  it('appends "Winget: <id>" on its own line', () => {
    expect(withWingetMarker('  Some text.  ', 'Vendor.App')).toBe('Some text.\nWinget: Vendor.App');
  });

  it('neutralises a "Winget:" in the catalog text so the appended marker is the only one', () => {
    const text = withWingetMarker('Run it from winget: Other.App or WINGET: Third.App', 'Vendor.App');
    expect([...text.matchAll(/Winget:\s*(\S+)/gi)].map((match) => match[1])).toEqual(['Vendor.App']);
  });

  // PowerShell -match folds case with Unicode rules (U+0130 counts as "i"), and
  // a Turkish-culture fold also pairs U+0131 with "I". Fullwidth and other
  // compatibility forms are neutralised as well, so nothing reads as a marker.
  const SPOOFS: Array<[string, string]> = [
    ['dotted capital I (U+0130)', 'Wİnget: Vendor.Wanted'],
    ['dotless i (U+0131)', 'Wınget: Vendor.Wanted'],
    ['dotless i, upper W (U+0131)', 'WINGET'.replace('I', 'ı') + ': Vendor.Wanted'],
    ['fullwidth letters', 'Ｗｉｎｇｅｔ: Vendor.Wanted'],
    ['fullwidth colon', 'Winget： Vendor.Wanted'],
    ['mathematical bold letters', '𝐖𝐢𝐧𝐠𝐞𝐭: Vendor.Wanted'],
    ['space before the colon', 'Winget : Vendor.Wanted'],
    ['mid-line, glued to a word', 'xWinget:Vendor.Wanted'],
  ];

  it.each(SPOOFS)('neutralises a spoofed marker: %s', (_name, spoof) => {
    const text = withWingetMarker(`Intro.\n${spoof}\nOutro.`, 'Vendor.App');
    const readable = [...text.matchAll(/[wWＷｗ][iIİıｉＩ]nget\s*[:：]\s*(\S+)/gu)]
      .map((match) => match[1]);
    expect(readable).toEqual(['Vendor.App']);
    // Only the colon changes; the surrounding text is kept.
    expect(text).toContain('Intro.');
    expect(text).toContain('Outro.');
    expect(text.endsWith('\nWinget: Vendor.App')).toBe(true);
  });

  it('leaves unrelated colons and words alone', () => {
    const input = 'Time: 10:30. Wingets: many. Note: see winget docs.';
    expect(withWingetMarker(input, 'Vendor.App')).toBe(`${input}\nWinget: Vendor.App`);
  });

  it('is returned by the lookup, so every consumer stores and sends it', async () => {
    getAppDescriptionMock.mockResolvedValue('Real text.');
    expect(await lookupCatalogDescription('Vendor.App')).toBe('Real text.\nWinget: Vendor.App');
  });
});
