import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const { createClientMock } = vi.hoisted(() => ({
  createClientMock: vi.fn<() => object>(() => ({ client: true })),
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: createClientMock,
}));

async function loadSupabase(url?: string, serviceKey?: string) {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', url || '');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', serviceKey || '');
  return import('@/lib/supabase');
}

describe('Supabase server configuration', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    createClientMock.mockClear();
  });

  it.each([
    [undefined, undefined],
    ['https://example.supabase.co', undefined],
    [undefined, 'service-key'],
  ])('is not configured without both URL and service key', async (url, serviceKey) => {
    const { getServerClientOrNull, isSupabaseServerConfigured } = await loadSupabase(
      url,
      serviceKey
    );

    expect(isSupabaseServerConfigured()).toBe(false);
    expect(getServerClientOrNull()).toBeNull();
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it('returns a server client when both values are configured', async () => {
    const { getServerClientOrNull, isSupabaseServerConfigured } = await loadSupabase(
      'https://example.supabase.co',
      'service-key'
    );

    expect(isSupabaseServerConfigured()).toBe(true);
    expect(getServerClientOrNull()).toEqual({ client: true });
    expect(createClientMock).toHaveBeenCalledWith(
      'https://example.supabase.co',
      'service-key',
      expect.any(Object)
    );
  });
});

it.each([
  'creating staged package', 'creating upload job', 'updating upload job', 'getting upload jobs', 'getting app metadata',
] as const)('logs only the database code when %s fails', async operation => {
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
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'fixture-key');
  const { createClient } = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js');
  const client = createClient('https://example.invalid', 'fixture-key', { auth: { persistSession: false } });
  createClientMock.mockReturnValueOnce(client);
  const db = await loadSupabase('https://example.invalid');
  const request = {
    'creating staged package': () => db.createStagedPackage('user', {
      wingetId: 'Example.App', displayName: 'Example', publisher: 'Example', version: '1',
      architecture: 'x64', installScope: 'machine', installerType: 'exe', installerUrl: 'https://example.invalid/app',
      installerSha256: 'a'.repeat(64), installCommand: 'install', uninstallCommand: 'remove', detectionRules: null,
    }),
    'creating upload job': () => db.createUploadJob('user', 'package'),
    'updating upload job': () => db.updateUploadJobStatus('job', 'failed'),
    'getting upload jobs': () => db.getUserUploadJobs('user'),
    'getting app metadata': () => db.getAppMetadata('Example.App'),
  }[operation]();
  if (operation === 'getting app metadata') await expect(request).resolves.toBeNull();
  else await expect(request).rejects.toMatchObject(failure);
  expect(errors.mock.calls).toEqual([[`Error ${operation}:`, '42501']]);
  expect(warnings).not.toHaveBeenCalled();
});
