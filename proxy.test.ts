import { prepareFlightRouterStateForRequest } from 'next/dist/client/flight-data-helpers';
import { parseRequestHeaders } from 'next/dist/server/route-modules/app-page/parse-request-headers';
import { adapter } from 'next/dist/server/web/adapter';
import { NextRequest, NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { localeMiddleware } = vi.hoisted(() => ({ localeMiddleware: vi.fn() }));

vi.mock('gt-next/middleware', () => ({
  createNextMiddleware: () => localeMiddleware,
}));

import nextConfig from './next.config';
import { proxy } from './proxy';

const ROUTER_STATE_HEADER = 'Next-Router-State-Tree';
const validTree = encodeURIComponent(JSON.stringify(['', { children: ['__PAGE__', {}] }]));

describe('proxy', () => {
  beforeEach(() => {
    localeMiddleware.mockReset();
    localeMiddleware.mockImplementation(() => NextResponse.next());
  });

  it.each([
    ['malformed URI encoding', '%'],
    ['non-JSON content', 'invalid'],
    ['a JSON object', encodeURIComponent('{}')],
    ['an empty JSON array', encodeURIComponent('[]')],
    ['a router state with numeric parallel routes', encodeURIComponent('["",1]')],
    ['a numeric child state', encodeURIComponent('["",{"children":1}]')],
    ['an empty child state tuple', encodeURIComponent('["",{"children":[]}]')],
    ['an incomplete dynamic segment tuple', encodeURIComponent('[["x"],{}]')],
    ['a numeric URL entry', encodeURIComponent('["",{},5]')],
    ['an invalid refresh marker', encodeURIComponent('["",{},null,"bogus"]')],
    ['a string in the numeric slot', encodeURIComponent('["",{},null,null,"x"]')],
    [
      'an invalid segment three levels deep',
      encodeURIComponent('["",{"children":["apps",{"children":["details",{"children":[1,{}]}]}]}]'),
    ],
    ['an empty value', ''],
    ['oversized decoded JSON', encodeURIComponent(JSON.stringify(['a'.repeat(16 * 1024), {}]))],
    ['an oversized encoded value', '%20'.repeat(14_000) + validTree],
  ])('returns 400 for %s before invoking locale middleware', async (_description, value) => {
    const request = new NextRequest('https://example.com/apps', {
      headers: { [ROUTER_STATE_HEADER]: value },
    });

    const response = proxy(request);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('Invalid router state header');
    expect(localeMiddleware).not.toHaveBeenCalled();
  });

  it.each(['/api', '/api/auth', '/api/trpc'])(
    'returns 400 through the Next.js adapter for a malformed router state on POST %s',
    async (pathname) => {
      const headers = { rsc: '1', 'next-router-state-tree': 'invalid' };
      expect(() =>
        parseRequestHeaders(headers, { isRoutePPREnabled: false, previewModeId: undefined }),
      ).toThrow(
        'The router state header was sent but could not be parsed.',
      );

      const { response } = await adapter({
        page: '/',
        skipProxyUrlNormalize: Boolean(nextConfig.skipProxyUrlNormalize),
        handler: async (request) => proxy(request),
        request: {
          headers,
          method: 'POST',
          signal: new AbortController().signal,
          url: `https://example.com${pathname}`,
        },
      });

      expect(response.status).toBe(400);
      expect(await response.text()).toBe('Invalid router state header');
    },
  );

  it('passes a page request without the header through normal middleware', () => {
    const request = new NextRequest('https://example.com/apps');
    const response = proxy(request);

    expect(localeMiddleware).toHaveBeenCalledWith(request);
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('passes a client refetch tree with nested children through unchanged', () => {
    const refetchTree = prepareFlightRouterStateForRequest([
      '',
      { children: ['apps', { children: ['__PAGE__', {}] }] },
      ['/apps', ''],
      'refetch',
    ]);
    const request = new NextRequest('https://example.com/apps', {
      headers: { RSC: '1', [ROUTER_STATE_HEADER]: refetchTree },
    });

    expect(proxy(request).headers.get('x-middleware-next')).toBe('1');
    expect(localeMiddleware).toHaveBeenCalledWith(request);
    expect(request.headers.get(ROUTER_STATE_HEADER)).toBe(refetchTree);
  });

  it.each([
    ['parallel routes', ['', { children: ['apps', {}], modal: ['__DEFAULT__', {}] }]],
    ['a dynamic segment', [['id', '123', 'd', null], {}]],
    ['a full six-entry tree', ['', {}, ['/apps', ''], 'refetch', 0, 'search=query']],
  ])('passes %s through unchanged', (_description, tree) => {
    const header = encodeURIComponent(JSON.stringify(tree));
    const request = new NextRequest('https://example.com/apps', {
      headers: { RSC: '1', [ROUTER_STATE_HEADER]: header },
    });

    expect(proxy(request).headers.get('x-middleware-next')).toBe('1');
    expect(localeMiddleware).toHaveBeenCalledWith(request);
    expect(request.headers.get(ROUTER_STATE_HEADER)).toBe(header);
  });

  it('still redirects an unauthenticated dashboard page to sign-in', () => {
    const response = proxy(new NextRequest('https://example.com/dashboard/apps'));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      'https://example.com/auth/signin?callbackUrl=%2Fdashboard%2Fapps',
    );
    expect(localeMiddleware).not.toHaveBeenCalled();
  });
});
