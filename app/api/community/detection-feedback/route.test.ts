import { parseAccessToken } from '@/lib/auth-utils';
import { NextRequest } from 'next/server';
import { expect, it, onTestFinished, vi } from 'vitest';

vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: vi.fn(async () => ({ userId: 'user', userEmail: 'user@example.test' })) }));
vi.mock('@/lib/catalog', () => ({ getCatalogSource: () => ({ appExists: async () => true }) }));
vi.mock('@/lib/rate-limit', () => ({ applyRateLimit: async () => null, getUserKey: () => 'user', COMMUNITY_RATE_LIMIT: {} }));

it.each(['GET', 'POST'] as const)('logs only the database code for %s', async method => {
  const action = method === 'POST' ? 'submit' : 'fetch';
  const failure = {
    code: '42501', message: 'private@example.test tenant-secret',
    details: 'tenant-secret private@example.test', hint: 'private hint',
  };
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => {
    errors.mockRestore();
    warnings.mockRestore();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(failure, { status: 403 })));
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.invalid');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fixture-key');
  const route = await import('./route');
  const response = await route[method](new NextRequest('https://example.invalid/api/community/detection-feedback?app_id=Example.App', {
    method,
    body: method === 'GET' ? undefined : JSON.stringify({ app_id: 'Example.App', feedback_type: 'fails', description: 'Missing file' }),
  }));
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: `Failed to ${action} feedback` });
  expect(errors.mock.calls).toEqual([[`[detection-feedback] Failed to ${action} feedback:`, '42501']]);
  expect(warnings).not.toHaveBeenCalled();
});

it.each(['GET', 'POST'] as const)('protects thrown database errors in %s', async method => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => { errors.mockRestore(); });
  vi.mocked(parseAccessToken).mockRejectedValueOnce({
    code: '42501', message: 'private@example.test tenant-secret', details: 'tenant-secret private@example.test', hint: 'private',
  });
  const route = await import('./route');
  const response = await route[method](new NextRequest('https://example.invalid/api/community/detection-feedback', { method }));
  expect(response.status).toBe(500);
  expect(errors.mock.calls).toEqual([[`[detection-feedback] ${method} error:`, 'database error (code: 42501)']]);
});
