import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { parseAccessTokenMock, getServerClientOrNullMock } = vi.hoisted(() => ({
  parseAccessTokenMock: vi.fn(),
  getServerClientOrNullMock: vi.fn(),
}));

vi.mock('@/lib/auth-utils', () => ({
  parseAccessToken: parseAccessTokenMock,
}));

vi.mock('@/lib/supabase', () => ({
  getServerClientOrNull: getServerClientOrNullMock,
}));

import { GET } from '@/app/api/intune/esp-profiles/route';

vi.mock('@/lib/msp/tenant-resolution', () => ({ resolveTargetTenantId: vi.fn().mockResolvedValue({ tenantId: 'fixture-tenant' }) }));
vi.mock('@/lib/graph-token', () => ({ acquireGraphToken: vi.fn().mockResolvedValue({ accessToken: 'fixture-token' }) }));

const consent = vi.fn();
beforeEach(() => {
  parseAccessTokenMock.mockResolvedValue({ userId: 'fixture-user', tenantId: 'fixture-tenant' });
  const chain = { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), single: consent };
  getServerClientOrNullMock.mockReturnValue({ from: () => chain });
  consent.mockResolvedValue({ data: { is_active: true }, error: null });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('ESP access error responses', () => {
  const request = () => new NextRequest('http://localhost/api/intune/esp-profiles');
  it('reports upstream authentication rejection without exposing Graph details or retrying', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const json = vi.fn().mockResolvedValue({ error: { message: 'private-tenant fixture@example.invalid' } });
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 401, statusText: 'Unauthorized', json });
    vi.stubGlobal('fetch', fetch);
    const response = await GET(request());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      code: 'esp_graph_unauthorized',
      error: 'Intune could not authenticate the ESP profile request. Please try again.',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(json).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[ESP Profiles] list denied', { status: 401 });
    expect(JSON.stringify([...error.mock.calls, ...warn.mock.calls])).not.toMatch(/private-tenant|fixture@example/);
  });
  it('returns actionable 403 without exposing or logging Graph details', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const json = vi.fn().mockResolvedValue({ error: { message: 'private-tenant fixture@example.invalid' } });
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 403, statusText: 'Forbidden', json });
    vi.stubGlobal('fetch', fetch);
    const response = await GET(request());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: 'esp_graph_forbidden', error: expect.stringContaining('existing DeviceManagementServiceConfig.ReadWrite.All admin consent') });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(json).not.toHaveBeenCalled();
    expect(JSON.stringify([...error.mock.calls, ...warn.mock.calls])).not.toMatch(/private-tenant|fixture@example/);
    expect(error).not.toHaveBeenCalled();
  });
  it('returns 422 for Graph 400 without logging tenant or response body details', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetch = vi.fn().mockResolvedValue(new Response('private Graph error body', { status: 400 }));
    vi.stubGlobal('fetch', fetch);

    const response = await GET(request());

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: 'Intune rejected the ESP profile request for this tenant. Check that Intune is set up and licensed for this tenant.',
      code: 'esp_graph_bad_request',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith('[ESP Profiles] list rejected', { status: 400 });
    expect(JSON.stringify([...error.mock.calls, ...warn.mock.calls])).not.toMatch(/fixture-tenant|private Graph error body/);
  });
  it('keeps other failures at 500 with a fixed response and safe log', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetch = vi.fn().mockRejectedValue(new Error('private-tenant fixture@example.invalid'));
    vi.stubGlobal('fetch', fetch);
    const response = await GET(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to fetch ESP profiles' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith('[ESP Profiles] list failed', { status: 500 });
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/private-tenant|fixture@example/);
  });
  it('keeps an upstream 404 at 500 without retrying', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetch);

    const response = await GET(request());

    expect(response.status).toBe(500);
    expect(response.headers.has('Retry-After')).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith('[ESP Profiles] list failed', { status: 404 });
  });
  it('keeps missing consent distinct from Graph refusal', async () => {
    consent.mockResolvedValue({ data: null, error: { message: 'missing' } });
    const response = await GET(request());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Admin consent not found. Please complete the admin consent flow.' });
  });
  it('keeps missing authentication at 401', async () => {
    parseAccessTokenMock.mockResolvedValue(null);
    expect((await GET(request())).status).toBe(401);
  });
  it('returns successful profiles unchanged', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ value: [] }) }));
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ profiles: [], count: 0 });
  });
});

describe('ESP Graph listing retries', () => {
  const request = () => new NextRequest('http://localhost/api/intune/esp-profiles');

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('retries a 504 once and returns the successful profile list', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 504 }))
      .mockResolvedValueOnce(Response.json({
        value: [{
          '@odata.type': '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration',
          id: 'esp-1',
          displayName: 'Default ESP',
        }],
      }));
    vi.stubGlobal('fetch', fetch);

    const pending = GET(request());
    await vi.advanceTimersByTimeAsync(999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const response = await pending;

    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await response.json()).toEqual({
      profiles: [{ id: 'esp-1', displayName: 'Default ESP', selectedAppCount: 0 }],
      count: 1,
    });
  });

  it.each([504, 429])('returns a retryable 503 when Graph responds with %i twice', async (status) => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('private response body', { status }))
      .mockResolvedValueOnce(new Response('private response body', { status }));
    vi.stubGlobal('fetch', fetch);

    const pending = GET(request());
    await vi.runAllTimersAsync();
    const response = await pending;

    expect(response.status).toBe(503);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(response.headers.get('Retry-After')).toBe('3');
    expect(await response.json()).toEqual({ error: 'Intune is temporarily unavailable. Please try again shortly.' });
    expect(console.error).toHaveBeenCalledExactlyOnceWith('[ESP Profiles] list failed', { status });
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toMatch(/private response body|fixture-token|fixture-tenant/);
  });

  it('returns a retryable 503 when the first Graph request times out', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new DOMException('Request timed out', 'TimeoutError'));
    vi.stubGlobal('fetch', fetch);

    const response = await GET(request());

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('3');
  });

  it('returns a retryable 503 when the Graph retry after a 504 times out', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 504 }))
      .mockRejectedValueOnce(new DOMException('Request timed out', 'AbortError'));
    vi.stubGlobal('fetch', fetch);

    const pending = GET(request());
    await vi.runAllTimersAsync();
    const response = await pending;

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('3');
  });

  it.each([
    ['2', 2000],
    ['120', 3000],
    ['Fri, 11 Dec 2026 12:00:02 GMT', 2000],
    ['invalid', 1000],
  ])('uses bounded backoff for a 429 with Retry-After %s', async (retryAfter, delayMs) => {
    vi.setSystemTime(new Date('2026-12-11T12:00:00Z'));
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': retryAfter } }))
      .mockResolvedValueOnce(Response.json({ value: [] }));
    vi.stubGlobal('fetch', fetch);

    const pending = GET(request());
    await vi.advanceTimersByTimeAsync(delayMs - 1);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const response = await pending;

    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('GET /api/intune/esp-profiles', () => {
  it('returns an empty profile list when Supabase server access is not configured', async () => {
    parseAccessTokenMock.mockResolvedValue({
      userId: 'user-1',
      tenantId: 'tenant-1',
      userEmail: 'user@example.com',
    });
    getServerClientOrNullMock.mockReturnValue(null);

    const response = await GET(new NextRequest('http://localhost/api/intune/esp-profiles'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ profiles: [], count: 0 });
  });
});
