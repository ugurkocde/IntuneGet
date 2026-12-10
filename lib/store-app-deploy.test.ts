import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/intune-icon', () => ({
  fetchIconAsBase64: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/esp-api', () => ({
  addAppToEspProfile: vi.fn(),
}));

import { deployStoreApp } from './store-app-deploy';
import type { StoreCartItem } from '@/types/upload';

const PUBLISHING_STATE_400 =
  "{\"error\":{\"code\":\"BadRequest\",\"message\":\"Invalid operation: app's PublishingState is not 'Published'.\"}}";

function makeItem(): StoreCartItem {
  return {
    displayName: 'Test App',
    publisher: 'Pub',
    packageIdentifier: '9NBLGGH4NNS1',
    installExperience: 'system',
    iconPath: '',
    assignments: [{ type: 'allUsers', intent: 'required' }],
  } as unknown as StoreCartItem;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe('deployStoreApp publishing wait (#2231)', () => {
  const fetchMock = vi.fn();
  let assignCalls: number;

  function setup(opts: { publishedAfterMs: number; assign: () => Response }) {
    const start = Date.now();
    assignCalls = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/assign')) {
        assignCalls++;
        // Like Graph: assigning before the app is published is a 400.
        if (Date.now() - start < opts.publishedAfterMs) {
          return new Response(PUBLISHING_STATE_400, { status: 400 });
        }
        return opts.assign();
      }
      if (init?.method === 'GET') {
        const published = Date.now() - start >= opts.publishedAfterMs;
        return jsonResponse({ id: 'app-1', publishingState: published ? 'published' : 'processing' });
      }
      return jsonResponse({ id: 'app-1' });
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('waits past the old 30 s limit until the app is published, then assigns', async () => {
    setup({ publishedAfterMs: 60_000, assign: () => jsonResponse({}) });

    const promise = deployStoreApp(makeItem(), 'token');
    await vi.advanceTimersByTimeAsync(120_000);

    await expect(promise).resolves.toMatchObject({ intuneAppId: 'app-1' });
    expect(assignCalls).toBe(1);
  });

  it('retries assign once after a PublishingState 400, then succeeds', async () => {
    let n = 0;
    setup({
      publishedAfterMs: 0,
      assign: () => (++n === 1 ? new Response(PUBLISHING_STATE_400, { status: 400 }) : jsonResponse({})),
    });

    const promise = deployStoreApp(makeItem(), 'token');
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(promise).resolves.toMatchObject({ intuneAppId: 'app-1' });
    expect(assignCalls).toBe(2);
  });

  it('throws immediately on a different 400 body', async () => {
    setup({
      publishedAfterMs: 0,
      assign: () => new Response('{"error":{"message":"Bad group id"}}', { status: 400 }),
    });

    const promise = deployStoreApp(makeItem(), 'token');
    const assertion = expect(promise).rejects.toThrow('Failed to assign Store app (400): {"error":{"message":"Bad group id"}}');
    await vi.advanceTimersByTimeAsync(1_000);

    await assertion;
    expect(assignCalls).toBe(1);
  });

  it('gives up with the assign error when the PublishingState 400 persists, within budget', async () => {
    setup({ publishedAfterMs: 0, assign: () => new Response(PUBLISHING_STATE_400, { status: 400 }) });

    const start = Date.now();
    const promise = deployStoreApp(makeItem(), 'token');
    const assertion = expect(promise).rejects.toThrow('Failed to assign Store app (400)');
    await vi.advanceTimersByTimeAsync(210_000);

    await assertion;
    expect(assignCalls).toBeGreaterThan(2);
    expect(Date.now() - start).toBeLessThanOrEqual(210_000);
  });
});
