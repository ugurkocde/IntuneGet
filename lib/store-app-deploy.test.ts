import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/intune-icon', () => ({
  fetchIconAsBase64: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/esp-api', () => ({
  addAppToEspProfile: vi.fn(),
}));

import { deployStoreApp, isNotPublishedError, StoreDeployError, storeDeployErrorCode } from './store-app-deploy';
import { addAppToEspProfile } from '@/lib/esp-api';
import type { StoreCartItem, PackageAssignment } from '@/types/upload';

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
  it('rejects a missing exclusion filter before creating the Store app', async () => {
    const item = makeItem();
    item.assignments = [{ type: 'allDevices', intent: 'required', filterType: 'exclude' }];
    await expect(deployStoreApp(item, 'test')).rejects.toThrow('Invalid assignment filter');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  let assignCalls: number;
  let callTimes: number[];

  function setup(opts: { publishedAfterMs: number; assign: () => Response }) {
    const start = Date.now();
    assignCalls = 0;
    callTimes = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      callTimes.push(Date.now());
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
    // The thrown message carries the status only, never the Graph response body.
    const assertion = expect(promise).rejects.toSatisfy((e: Error) =>
      e.message === 'Failed to assign Store app (400)' && !e.message.includes('Bad group id'));
    await vi.advanceTimersByTimeAsync(1_000);

    await assertion;
    expect(assignCalls).toBe(1);
  });

  it('gives up with the assign error when the PublishingState 400 persists, within budget', async () => {
    setup({ publishedAfterMs: 0, assign: () => new Response(PUBLISHING_STATE_400, { status: 400 }) });

    const start = Date.now();
    let rejectedAt = 0;
    const promise = deployStoreApp(makeItem(), 'token').catch((e) => {
      rejectedAt = Date.now();
      throw e;
    });
    const assertion = expect(promise).rejects.toThrow('Failed to assign Store app (400)');
    await vi.advanceTimersByTimeAsync(260_000);

    await assertion;
    expect(assignCalls).toBeGreaterThan(2);
    expect(rejectedAt - start).toBeLessThanOrEqual(200_000);
  });

  it('hands off from a publish wait that never completes to assign retries, then succeeds', async () => {
    // Stays 'processing' through the whole 150 s poll window; assign works from 170 s.
    setup({ publishedAfterMs: 170_000, assign: () => jsonResponse({}) });
    const gets = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'GET').length;

    const promise = deployStoreApp(makeItem(), 'token');
    await vi.advanceTimersByTimeAsync(155_000);
    const pollsAtHandoff = gets();
    await vi.advanceTimersByTimeAsync(40_000);

    await expect(promise).resolves.toMatchObject({ intuneAppId: 'app-1' });
    expect(pollsAtHandoff).toBeGreaterThan(40);
    expect(gets()).toBe(pollsAtHandoff);
    expect(assignCalls).toBeGreaterThan(1);
  });

  it('stops the publish wait and retries at the caller request deadline', async () => {
    setup({ publishedAfterMs: 10_000_000, assign: () => jsonResponse({}) });

    const start = Date.now();
    let rejectedAt = 0;
    const promise = deployStoreApp(makeItem(), 'token', { deadline: start + 60_000 }).catch((e) => {
      rejectedAt = Date.now();
      throw e;
    });
    const assertion = expect(promise).rejects.toThrow('Failed to assign Store app (400)');
    await vi.advanceTimersByTimeAsync(120_000);

    await assertion;
    expect(rejectedAt - start).toBeLessThanOrEqual(60_000);
    const lastCallAt = Math.max(...callTimes) - start;
    expect(lastCallAt).toBeLessThan(60_000);
  });

  it('does not retry a different 400 that mentions PublishingState and Published', async () => {
    const otherError = '{"error":{"code":"BadRequest","message":"PublishingState cannot be set to \'Published\' by the client."}}';
    setup({ publishedAfterMs: 0, assign: () => new Response(otherError, { status: 400 }) });

    const promise = deployStoreApp(makeItem(), 'token');
    const assertion = expect(promise).rejects.toThrow('Failed to assign Store app (400)');
    await vi.advanceTimersByTimeAsync(1_000);

    await assertion;
    expect(assignCalls).toBe(1);
  });
});

describe('deployStoreApp request deadline with a stalled Graph call (#2231)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Native AbortSignal.timeout ignores fake timers; back it with the fake clock.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      const c = new AbortController();
      setTimeout(() => c.abort(new DOMException('timed out', 'TimeoutError')), ms);
      return c.signal;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('aborts a stalled assign call at the caller deadline and never starts another', async () => {
    const assignStarts: number[] = [];
    const start = Date.now();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/assign')) {
        assignStarts.push(Date.now() - start);
        // Graph never answers; only the abort signal ends the call.
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
      }
      if (init?.method === 'GET') return jsonResponse({ id: 'app-1', publishingState: 'published' });
      return jsonResponse({ id: 'app-1' });
    }));

    let rejectedAt = 0;
    const promise = deployStoreApp(makeItem(), 'token', { deadline: start + 30_000 }).catch((e) => {
      rejectedAt = Date.now() - start;
      throw e;
    });
    const assertion = expect(promise).rejects.toThrow('the deadline passed during the assign call');
    await vi.advanceTimersByTimeAsync(120_000);

    await assertion;
    expect(assignStarts).toEqual([0]);
    expect(rejectedAt).toBeLessThanOrEqual(30_000);
  });

  it('does not start an assign call when app creation returns after the deadline', async () => {
    let assignCalls = 0;
    const start = Date.now();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/assign')) {
        assignCalls++;
        return jsonResponse({});
      }
      if (init?.method === 'GET') return jsonResponse({ id: 'app-1', publishingState: 'published' });
      // Slow app creation that finishes past the caller deadline.
      await new Promise((resolve) => setTimeout(resolve, 20_000));
      return jsonResponse({ id: 'app-1' });
    }));

    const promise = deployStoreApp(makeItem(), 'token', { deadline: start + 15_000 });
    const assertion = expect(promise).rejects.toThrow('publish deadline passed');
    await vi.advanceTimersByTimeAsync(30_000);

    await assertion;
    expect(assignCalls).toBe(0);
  });
});

describe('isNotPublishedError', () => {
  it('matches only the Graph not-published message on a 400', () => {
    expect(isNotPublishedError(400, PUBLISHING_STATE_400)).toBe(true);
    expect(isNotPublishedError(400, '{"error":{"message":"The app PublishingState is not Published"}}')).toBe(true);
    expect(isNotPublishedError(409, PUBLISHING_STATE_400)).toBe(false);
    expect(isNotPublishedError(400, '{"error":{"message":"PublishingState cannot be set to Published"}}')).toBe(false);
    expect(isNotPublishedError(400, 'PublishingState is not Published')).toBe(false);
    expect(isNotPublishedError(400, '{"error":{"message":"ok","details":"PublishingState is not Published"}}')).toBe(false);
  });
});

describe('deployStoreApp error codes (#2237)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function stubGraph(handlers: { create?: () => Response | Promise<Response>; assign?: () => Response; category?: () => Response }) {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/assign')) return (handlers.assign ?? (() => jsonResponse({})))();
      if (url.includes('/categories/$ref')) return (handlers.category ?? (() => jsonResponse({})))();
      if (init?.method === 'GET') return jsonResponse({ id: 'app-1', publishingState: 'published' });
      return (handlers.create ?? (() => jsonResponse({ id: 'app-1' })))();
    }));
  }

  async function codeOf(promise: Promise<unknown>, advanceMs = 260_000): Promise<string> {
    const settled = promise.then(() => 'resolved', (e) => storeDeployErrorCode(e));
    await vi.advanceTimersByTimeAsync(advanceMs);
    return settled;
  }

  it('records STORE_APP_CREATE_FAILED when Graph rejects app creation', async () => {
    stubGraph({ create: () => new Response('{"error":{"message":"nope"}}', { status: 403 }) });
    const err = await deployStoreApp(makeItem(), 'token').catch((e) => e);
    expect(err).toBeInstanceOf(StoreDeployError);
    expect(err.code).toBe('STORE_APP_CREATE_FAILED');
  });

  it('records STORE_APP_CREATE_FAILED when the create call throws', async () => {
    stubGraph({ create: () => Promise.reject(new TypeError('fetch failed')) });
    expect(await codeOf(deployStoreApp(makeItem(), 'token'))).toBe('STORE_APP_CREATE_FAILED');
  });

  it('records STORE_APP_NOT_PUBLISHED when the PublishingState 400 persists', async () => {
    stubGraph({ assign: () => new Response(PUBLISHING_STATE_400, { status: 400 }) });
    expect(await codeOf(deployStoreApp(makeItem(), 'token'))).toBe('STORE_APP_NOT_PUBLISHED');
  });

  it('records STORE_APP_ASSIGN_FAILED for any other assign rejection', async () => {
    stubGraph({ assign: () => new Response('{"error":{"message":"Bad group id"}}', { status: 400 }) });
    expect(await codeOf(deployStoreApp(makeItem(), 'token'))).toBe('STORE_APP_ASSIGN_FAILED');
  });

  it('records STORE_APP_CATEGORY_FAILED when a category is rejected', async () => {
    stubGraph({ category: () => new Response('{}', { status: 404 }) });
    const item = { ...makeItem(), assignments: [], categories: [{ id: 'cat-1', displayName: 'Cat' }] } as unknown as StoreCartItem;
    expect(await codeOf(deployStoreApp(item, 'token'))).toBe('STORE_APP_CATEGORY_FAILED');
  });

  it('records STORE_APP_CATEGORY_FAILED when a category request throws', async () => {
    stubGraph({ category: () => { throw new TypeError('fetch failed'); } });
    const item = { ...makeItem(), assignments: [], categories: [{ id: 'cat-1', displayName: 'Cat' }] } as unknown as StoreCartItem;
    expect(await codeOf(deployStoreApp(item, 'token'))).toBe('STORE_APP_CATEGORY_FAILED');
  });

  it('records STORE_APP_CREATE_FAILED when the created app cannot be read', async () => {
    stubGraph({ create: () => new Response('not json', { status: 201 }) });
    expect(await codeOf(deployStoreApp(makeItem(), 'token'))).toBe('STORE_APP_CREATE_FAILED');
  });

  it('records STORE_APP_DEADLINE_EXCEEDED, not NOT_PUBLISHED, when the deadline passes before any assign call', async () => {
    const start = Date.now();
    stubGraph({ create: async () => { await new Promise((r) => setTimeout(r, 20_000)); return jsonResponse({ id: 'app-1' }); } });
    expect(await codeOf(deployStoreApp(makeItem(), 'token', { deadline: start + 15_000 }), 30_000)).toBe('STORE_APP_DEADLINE_EXCEEDED');
  });

  it('records STORE_APP_CREATE_FAILED, not success, when the create response has no app id', async () => {
    for (const body of [{}, { id: '' }, { id: '   ' }, { id: 42 }]) {
      stubGraph({ create: () => jsonResponse(body, 201) });
      const err = await deployStoreApp({ ...makeItem(), assignments: [] } as unknown as StoreCartItem, 'token').catch((e) => e);
      expect(err).toBeInstanceOf(StoreDeployError);
      expect(err.code).toBe('STORE_APP_CREATE_FAILED');
    }
  });

  it('records STORE_APP_DEADLINE_EXCEEDED when the deadline aborts an in-flight assign call', async () => {
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      const c = new AbortController();
      setTimeout(() => c.abort(new DOMException('timed out', 'TimeoutError')), ms);
      return c.signal;
    });
    const start = Date.now();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/assign')) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
      }
      if (init?.method === 'GET') return jsonResponse({ id: 'app-1', publishingState: 'published' });
      return jsonResponse({ id: 'app-1' });
    }));
    const settled = deployStoreApp(makeItem(), 'token', { deadline: start + 30_000 }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(60_000);
    const err = await settled;
    expect(err.code).toBe('STORE_APP_DEADLINE_EXCEEDED');
    expect(err.message).toContain('could not be confirmed');
  });

  it('keeps STORE_APP_ASSIGN_FAILED for a network failure before the deadline', async () => {
    stubGraph({ assign: () => { throw new TypeError('fetch failed'); } });
    expect(await codeOf(deployStoreApp(makeItem(), 'token'))).toBe('STORE_APP_ASSIGN_FAILED');
  });

  it('falls back to STORE_DEPLOY_FAILED for an unexpected error', () => {
    expect(storeDeployErrorCode(new Error('boom'))).toBe('STORE_DEPLOY_FAILED');
    expect(storeDeployErrorCode('boom')).toBe('STORE_DEPLOY_FAILED');
  });
});

describe('deployStoreApp Enrollment Status Page eligibility', () => {
  const espProfiles = [{ id: 'esp-1', displayName: 'Autopilot ESP' }];
  const required = { intent: 'required', target: { '@odata.type': '#microsoft.graph.allLicensedUsersAssignmentTarget' } };
  const excluded = { intent: 'required', target: { '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget', groupId: 'private-group' } };
  const options = { tenantId: 'tenant' };

  function setup(readback = vi.fn(() => jsonResponse({ value: [required] }))) {
    const assign = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/assign')) {
        assign(JSON.parse(String(init?.body)).mobileAppAssignments);
        return new Response(null, { status: 204 });
      }
      if (url.includes('/app-1/assignments?')) return readback();
      return jsonResponse({ id: 'app-1', publishingState: 'published' });
    }));
    return { assign, readback };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(addAppToEspProfile).mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each<[string, PackageAssignment[], number]>([
    ['available only', [{ type: 'allUsers', intent: 'available' }], 1],
    ['required exclusion only', [{ type: 'exclusionGroup', intent: 'required', groupId: 'private-group' }], 1],
    ['no assignments', [], 0],
    ['required group dropped from payload', [{ type: 'group', intent: 'required' }, { type: 'allUsers', intent: 'available' }], 1],
  ])('skips profiles for %s', async (_label, assignments, count) => {
    const { assign, readback } = setup();
    const result = await deployStoreApp({ ...makeItem(), assignments, espProfiles }, 'token', options);
    expect(assign).toHaveBeenCalledTimes(count);
    expect(readback).not.toHaveBeenCalled();
    expect(addAppToEspProfile).not.toHaveBeenCalled();
    expect(result.intuneAppId).toBe('app-1');
    expect(result.warnings).toEqual([expect.stringContaining('required assignment')]);
    expect(JSON.stringify(result.warnings)).not.toContain('private-group');
  });

  it.each(['required', 'updateOnly'] as const)('uses the accepted %s payload and confirms it before updating', async (intent) => {
    const { assign, readback } = setup();
    const result = await deployStoreApp({ ...makeItem(), assignments: [{ type: 'allUsers', intent }], espProfiles }, 'token', options);
    expect(assign).toHaveBeenCalledWith([expect.objectContaining(required)]);
    expect(readback).toHaveBeenCalledTimes(1);
    expect(addAppToEspProfile).toHaveBeenCalledWith('token', 'esp-1', 'app-1', 'tenant');
    expect(result.warnings).toBeUndefined();
  });

  it('waits for stale reads to converge without replaying writes', async () => {
    const { assign, readback } = setup();
    readback.mockReturnValueOnce(jsonResponse({ value: [] })).mockReturnValueOnce(jsonResponse({ value: [excluded] }));
    const deployment = deployStoreApp({ ...makeItem(), espProfiles }, 'token', options);
    await vi.advanceTimersByTimeAsync(999);
    expect(readback).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(readback).toHaveBeenCalledTimes(2);
    expect(addAppToEspProfile).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await deployment).warnings).toBeUndefined();
    expect(readback).toHaveBeenCalledTimes(3);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(addAppToEspProfile).toHaveBeenCalledTimes(1);
  });

  it('stops if only an exclusion remains before the next profile', async () => {
    const { assign, readback } = setup(vi.fn(() => jsonResponse({ value: [excluded] })));
    readback.mockReturnValueOnce(jsonResponse({ value: [required] }));
    const deployment = deployStoreApp({ ...makeItem(), espProfiles: [...espProfiles, { id: 'esp-2', displayName: 'Second' }] }, 'token', options);
    await vi.advanceTimersByTimeAsync(3_000);
    const result = await deployment;
    expect(readback).toHaveBeenCalledTimes(4);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(addAppToEspProfile).toHaveBeenCalledTimes(1);
    expect(addAppToEspProfile).toHaveBeenCalledWith('token', 'esp-1', 'app-1', 'tenant');
    expect(result.warnings).toEqual([expect.stringContaining('required assignment')]);
  });

  it.each([
    ['failed request', jsonResponse({}, 503)],
    ['invalid JSON', new Response('{')],
    ['missing collection', jsonResponse({})],
    ['malformed row', jsonResponse({ value: [required, {}] })],
    ['partial page', jsonResponse({ value: [required], '@odata.nextLink': 'more' })],
  ] as const)('does not retry or write after a %s', async (_label, response) => {
    const { readback } = setup();
    readback.mockReturnValueOnce(response);
    const deployment = deployStoreApp({ ...makeItem(), espProfiles }, 'token', options);
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await deployment).warnings).toHaveLength(1);
    expect(readback).toHaveBeenCalledTimes(1);
    expect(addAppToEspProfile).not.toHaveBeenCalled();
  });

  it('skips the retry when its wait would reach the caller deadline', async () => {
    const { readback } = setup();
    readback.mockReturnValueOnce(jsonResponse({ value: [] }));
    const result = await deployStoreApp({ ...makeItem(), espProfiles }, 'token', { ...options, deadline: Date.now() + 1_000 });
    expect(readback).toHaveBeenCalledTimes(1);
    expect(addAppToEspProfile).not.toHaveBeenCalled();
    expect(result.warnings).toEqual([expect.stringContaining('required assignment')]);
  });

  it('skips the write when assignment readback consumes the remaining budget', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    setup(vi.fn(() => {
      clock.mockReturnValue(now + 20_000);
      return jsonResponse({ value: [required] });
    }));
    const result = await deployStoreApp({ ...makeItem(), espProfiles }, 'token', { ...options, deadline: now + 20_000 });
    expect(addAppToEspProfile).not.toHaveBeenCalled();
    expect(result.warnings).toEqual([expect.stringContaining('required assignment')]);
  });

  it('keeps the deployed app but returns a sanitized warning when an ESP profile update fails', async () => {
    setup();
    vi.mocked(addAppToEspProfile).mockRejectedValueOnce(new Error('private-detail'));
    const result = await deployStoreApp({ ...makeItem(), espProfiles }, 'token', options);
    expect(addAppToEspProfile).toHaveBeenCalledTimes(1);
    expect(result.intuneAppId).toBe('app-1');
    expect(result.warnings).toEqual([expect.stringContaining('Enrollment Status Page')]);
    expect(JSON.stringify(result.warnings)).not.toContain('private-detail');
  });
});
