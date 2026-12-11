import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as catalogDescription from '@/lib/catalog-description';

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
      'A.One': 'Description of A.One',
      'B.Two': 'Description of B.Two',
      'C.Three': 'Description of C.Three',
    });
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
    expect(Object.fromEntries(result)).toEqual({ 'Fast.App': 'Description of Fast.App' });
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
    expect(await resolveDescription('Test.App', '  ', { sourceType: 'curated' })).toBe('Real text.');
  });
});
