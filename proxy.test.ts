import { prepareFlightRouterStateForRequest } from 'next/dist/client/flight-data-helpers';
import { NextRequest, NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { localeMiddleware } = vi.hoisted(() => ({ localeMiddleware: vi.fn() }));

vi.mock('gt-next/middleware', () => ({
  createNextMiddleware: () => localeMiddleware,
}));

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
    ['an empty value', ''],
    ['oversized decoded JSON', encodeURIComponent(JSON.stringify(['a'.repeat(16 * 1024), {}]))],
    ['an oversized encoded value', '%20'.repeat(14_000) + validTree],
  ])('returns 400 for %s before invoking locale middleware', (_description, value) => {
    const request = new NextRequest('https://example.com/apps', {
      headers: { [ROUTER_STATE_HEADER]: value },
    });

    expect(proxy(request).status).toBe(400);
    expect(localeMiddleware).not.toHaveBeenCalled();
  });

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

  it('still redirects an unauthenticated dashboard page to sign-in', () => {
    const response = proxy(new NextRequest('https://example.com/dashboard/apps'));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      'https://example.com/auth/signin?callbackUrl=%2Fdashboard%2Fapps',
    );
    expect(localeMiddleware).not.toHaveBeenCalled();
  });
});
