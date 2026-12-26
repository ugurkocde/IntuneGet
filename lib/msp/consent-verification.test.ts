import { afterEach, expect, it, vi } from 'vitest';
import { verifyTenantConsent } from './consent-verification';

vi.mock('@/lib/consent-token', () => ({
  acquireConsentToken: async () => ({ ok: true, accessToken: 'opaque' }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('returns network_error when both Graph checks hang for ten seconds', async () => {
  vi.useFakeTimers();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  }));
  vi.stubGlobal('fetch', fetchMock);
  const result = verifyTenantConsent('tenant');
  await vi.advanceTimersByTimeAsync(20_500);
  expect(timeout).toHaveBeenCalledTimes(2);
  expect(timeout).toHaveBeenCalledWith(10_000);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  await expect(result).resolves.toEqual({ verified: false, error: 'network_error' });
});
