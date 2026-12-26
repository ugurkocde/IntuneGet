import { beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ token: null as string | null, query: null as ((context?: { pageParam: number }) => Promise<unknown>) | null }));
vi.mock('./useMicrosoftAuth', () => ({ useMicrosoftAuth: () => ({ isAuthenticated: true, getAccessToken: async () => state.token }) }));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: { queryFn: typeof state.query }) => { state.query = options.queryFn; return {}; },
  useInfiniteQuery: (options: { queryFn: typeof state.query }) => { state.query = options.queryFn; return {}; },
  useMutation: vi.fn(), useQueryClient: vi.fn(),
}));
import { useAvailableUpdates, useAutoUpdateHistory, useUpdatePolicies, useRefreshAvailableUpdates } from './use-updates';

beforeEach(() => { state.token = null; state.query = null; vi.unstubAllGlobals(); });
it.each([useAvailableUpdates, useAutoUpdateHistory, useUpdatePolicies])('rejects an unchecked query without a session: %s', async hook => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
  hook();
  await expect(state.query!({ pageParam: 0 })).rejects.toThrow(/auth|session|sign in/i);
  expect(fetch).not.toHaveBeenCalled();
});
it('still returns a genuinely successful empty update response with the existing token header', async () => {
  state.token = 'fixture-only';
  const fetch = vi.fn().mockResolvedValue(Response.json({ updates: [], count: 0, criticalCount: 0 }));
  vi.stubGlobal('fetch', fetch); useAvailableUpdates();
  expect(await state.query!()).toEqual({ updates: [], count: 0, criticalCount: 0 });
  expect(fetch).toHaveBeenCalledWith('/api/updates/available', { headers: { Authorization: 'Bearer fixture-only' } });
});
it('invalidates available updates after a failed scan so partial results can load', async () => {
  const { QueryClient, MutationObserver } = await vi.importActual<typeof import('@tanstack/react-query')>('@tanstack/react-query');
  const { useQueryClient, useMutation } = await import('@tanstack/react-query');
  const client = new QueryClient();
  const key = ['availableUpdates', 'tenant'];
  client.setQueryData(key, []);
  vi.mocked(useQueryClient).mockReturnValueOnce(client);
  vi.mocked(useMutation).mockImplementationOnce(options => {
    const observer = new MutationObserver(client, options);
    return { ...observer.getCurrentResult(), mutateAsync: observer.mutate };
  });
  state.token = 'fixture-only';
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'Catalog unavailable' }, { status: 503 })));
  const { refreshUpdates } = useRefreshAvailableUpdates();
  await expect(refreshUpdates()).rejects.toThrow('Catalog unavailable');
  expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  client.clear();
  vi.unstubAllGlobals();
});
