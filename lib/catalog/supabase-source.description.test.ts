import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SupabaseCatalogSource } from './supabase-source';

const { maybeSingle, abortSignal } = vi.hoisted(() => ({ maybeSingle: vi.fn(), abortSignal: vi.fn() }));
vi.mock('@/lib/supabase', () => ({
  createServerClient: () => ({
    from: () => {
      const query = {
        select: () => query,
        eq: () => query,
        limit: () => query,
        abortSignal: (signal: AbortSignal) => { abortSignal(signal); return query; },
        maybeSingle,
      };
      return query;
    },
  }),
}));

beforeEach(() => {
  maybeSingle.mockReset();
  abortSignal.mockReset();
});

describe('SupabaseCatalogSource.getAppDescription (#2163)', () => {
  it('returns the stored description', async () => {
    maybeSingle.mockResolvedValue({ data: { description: 'Real text.' }, error: null });
    expect(await new SupabaseCatalogSource().getAppDescription('Test.App')).toBe('Real text.');
  });

  it('treats a genuine miss as undefined, strict or not', async () => {
    maybeSingle.mockResolvedValue({ data: null, error: null });
    const source = new SupabaseCatalogSource();
    expect(await source.getAppDescription('Test.App')).toBeUndefined();
    expect(await source.getAppDescription('Test.App', { strict: true })).toBeUndefined();
  });

  it('keeps folding a query error into undefined for callers that did not opt in', async () => {
    maybeSingle.mockResolvedValue({ data: null, error: { message: 'boom' } });
    expect(await new SupabaseCatalogSource().getAppDescription('Test.App')).toBeUndefined();
  });

  it('reports a query error as a failure when strict, without upstream text or the id', async () => {
    maybeSingle.mockResolvedValue({ data: null, error: { message: 'relation "curated_apps" leaked detail' } });
    const failure = await new SupabaseCatalogSource()
      .getAppDescription('Secret.Package', { strict: true })
      .then(() => null, (error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure?.message).not.toContain('leaked detail');
    expect(failure?.message).not.toContain('Secret.Package');
  });

  it('passes the abort signal to the query', async () => {
    maybeSingle.mockResolvedValue({ data: { description: 'Real text.' }, error: null });
    const controller = new AbortController();
    await new SupabaseCatalogSource().getAppDescription('Test.App', { signal: controller.signal });
    expect(abortSignal).toHaveBeenCalledWith(controller.signal);
  });

  it('does not attach a signal when none is given', async () => {
    maybeSingle.mockResolvedValue({ data: null, error: null });
    await new SupabaseCatalogSource().getAppDescription('Test.App');
    expect(abortSignal).not.toHaveBeenCalled();
  });
});
