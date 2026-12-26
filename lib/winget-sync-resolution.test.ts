import { describe, expect, it, vi } from 'vitest';
import {
  WingetSyncOperationalError,
  manifestReleaseDate,
  canSkipStoredManifest,
  classifyWingetSyncRun,
  createWingetManifestClient,
  resolveWingetManifest,
} from './winget-sync-resolution.mjs';

const installerManifest = {
  PackageIdentifier: 'Example.App',
  PackageVersion: '2.0.0',
  Installers: [{ InstallerUrl: 'https://example.test/app.exe' }],
};

describe('resolveWingetManifest', () => {
  it.each([
    [429, {}, true],
    [403, { 'x-ratelimit-remaining': '0' }, true],
    [403, { 'retry-after': '5' }, true],
    [403, {}, false],
    [503, { 'retry-after': '5' }, false],
  ] as const)('identifies limits from the final HTTP %i response with %j', async (status, headers, rateLimited) => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(new Response('', { status, headers }));
    const client = createWingetManifestClient({ fetchImpl, token: 'fixture-token', maxRetries: 0 });
    await expect(client.fetchVersions('Example.App')).rejects.toMatchObject({
      code: `HTTP_${status}`, message: expect.stringContaining(`GitHub request failed with HTTP ${status}`), rateLimited,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('resolves a live version with its original v prefix', async () => {
    const version = 'v0.2026.10.14.08.27.stable_01';
    const yaml = [
      'PackageIdentifier: Example.App',
      `PackageVersion: ${version}`,
      'Installers:',
      '- Architecture: x64',
      '  InstallerUrl: https://example.test/app.exe',
    ].join('\n');
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify([{ type: 'dir', name: version }])))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        encoding: 'base64', content: Buffer.from(yaml).toString('base64'),
      })));
    const client = createWingetManifestClient({ fetchImpl, token: 'fixture-token', maxRetries: 0 });

    await expect(resolveWingetManifest({ client, wingetId: 'Example.App', preferLive: true }))
      .resolves.toMatchObject({ status: 'resolved', version, source: 'live' });
    expect(fetchImpl.mock.calls[1][0]).toContain(`/${version}/Example.App.installer.yaml`);
  });

  it('orders mixed numeric and v-prefixed versions by their numeric version', async () => {
    const names = ['v1.9.0', '2.0.0', 'v1.10.0', 'V1.8.0', 'vnotes', 'V2', 'Preview', 'README.md'];
    const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(
      names.map((name) => ({ type: name === 'README.md' ? 'file' : 'dir', name }))
    )));
    const client = createWingetManifestClient({ fetchImpl, maxRetries: 0 });

    await expect(client.fetchVersions('Example.App'))
      .resolves.toEqual(['2.0.0', 'v1.10.0', 'v1.9.0', 'V1.8.0']);
  });

  it('uses a valid stored version without enumerating GitHub versions', async () => {
    const client = {
      fetchInstallerManifest: vi.fn().mockResolvedValue(installerManifest),
      fetchVersions: vi.fn(),
    };

    await expect(resolveWingetManifest({ client, wingetId: 'Example.App', storedVersion: '1.0.0' }))
      .resolves.toMatchObject({ status: 'resolved', version: '1.0.0', source: 'stored' });
    expect(client.fetchVersions).not.toHaveBeenCalled();
  });

  it('heals a pruned stored version to the current live version', async () => {
    const client = {
      fetchInstallerManifest: vi.fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(installerManifest),
      fetchVersions: vi.fn().mockResolvedValue(['2.0.0', '1.5.0']),
    };

    await expect(resolveWingetManifest({ client, wingetId: 'Example.App', storedVersion: '1.0.0' }))
      .resolves.toMatchObject({ status: 'resolved', version: '2.0.0', source: 'live' });
  });

  it('classifies a removed package as unavailable', async () => {
    const client = {
      fetchInstallerManifest: vi.fn().mockResolvedValue(null),
      fetchVersions: vi.fn().mockResolvedValue([]),
    };

    await expect(resolveWingetManifest({ client, wingetId: 'Removed.App', storedVersion: '1.0.0' }))
      .resolves.toEqual({ status: 'unavailable', reason: 'package_or_version_missing' });
  });

  it('uses a singleton version manifest when no installer file exists', async () => {
    const singletonYaml = [
      'PackageIdentifier: Example.App',
      'PackageVersion: 1.0.0',
      'ManifestType: singleton',
      'Installers:',
      '- Architecture: x64',
      '  InstallerUrl: https://example.test/app.exe',
      '  InstallerSha256: ABC123',
    ].join('\n');
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(new Response(singletonYaml, { status: 200 }));
    const client = createWingetManifestClient({ fetchImpl, maxRetries: 0 });

    await expect(resolveWingetManifest({ client, wingetId: 'Example.App', storedVersion: '1.0.0' }))
      .resolves.toMatchObject({ status: 'resolved', version: '1.0.0' });
  });

  it('verifies a raw 404 through the GitHub Contents API', async () => {
    const yaml = [
      'PackageIdentifier: Example.App',
      'PackageVersion: 1.0.0',
      'ManifestType: installer',
      'Installers:',
      '- Architecture: x64',
      '  InstallerUrl: https://example.test/app.exe',
    ].join('\n');
    const apiPayload = JSON.stringify({ encoding: 'base64', content: Buffer.from(yaml).toString('base64') });
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(new Response(apiPayload, { status: 200 }));
    const client = createWingetManifestClient({ fetchImpl, maxRetries: 0 });

    await expect(resolveWingetManifest({ client, wingetId: 'Example.App', storedVersion: '1.0.0' }))
      .resolves.toMatchObject({ status: 'resolved', version: '1.0.0' });
  });

  it('uses the authenticated Contents API before the anonymous raw endpoint', async () => {
    const yaml = [
      'PackageIdentifier: Example.App',
      'PackageVersion: 1.0.0',
      'ManifestType: installer',
      'Installers:',
      '- Architecture: x64',
      '  InstallerUrl: https://example.test/app.exe',
    ].join('\n');
    const apiPayload = JSON.stringify({
      encoding: 'base64',
      content: Buffer.from(yaml).toString('base64'),
    });
    const fetchImpl = vi.fn().mockResolvedValue(new Response(apiPayload, { status: 200 }));
    const client = createWingetManifestClient({ token: 'secret-token', fetchImpl, maxRetries: 0 });

    await expect(resolveWingetManifest({ client, wingetId: 'Example.App', storedVersion: '1.0.0' }))
      .resolves.toMatchObject({ status: 'resolved', version: '1.0.0' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toContain('https://api.github.com/');
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe('Bearer secret-token');
  });

  it('treats exhausted rate limits as operational errors', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('', { status: 429 }));
    const client = createWingetManifestClient({ fetchImpl, maxRetries: 0 });

    await expect(resolveWingetManifest({ client, wingetId: 'Example.App', storedVersion: '1.0.0' }))
      .rejects.toMatchObject({ name: 'WingetSyncOperationalError', code: 'HTTP_429' });
  });

  it('falls back to the anonymous GitHub quota when the application token is exhausted', async () => {
    const yaml = [
      'PackageIdentifier: Example.App',
      'PackageVersion: 1.0.0',
      'ManifestType: installer',
      'Installers:',
      '- Architecture: x64',
      '  InstallerUrl: https://example.test/app.exe',
    ].join('\n');
    const apiPayload = JSON.stringify({
      encoding: 'base64',
      content: Buffer.from(yaml).toString('base64'),
    });
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0' },
      }))
      .mockResolvedValueOnce(new Response(apiPayload, { status: 200 }));
    const client = createWingetManifestClient({ token: 'secret-token', fetchImpl, maxRetries: 0 });

    await expect(resolveWingetManifest({ client, wingetId: 'Example.App', storedVersion: '1.0.0' }))
      .resolves.toMatchObject({ status: 'resolved', version: '1.0.0' });
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe('Bearer secret-token');
    expect(fetchImpl.mock.calls[1][1].headers.Authorization).toBeUndefined();
  });

  it('treats invalid YAML as an operational error', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('[unclosed', { status: 200 }));
    const client = createWingetManifestClient({ fetchImpl, maxRetries: 0 });

    await expect(resolveWingetManifest({ client, wingetId: 'Example.App', storedVersion: '1.0.0' }))
      .rejects.toBeInstanceOf(WingetSyncOperationalError);
  });
});

describe('classifyWingetSyncRun', () => {
  it('keeps source unavailability non-fatal while recording partial status', () => {
    expect(classifyWingetSyncRun({ complete: true, unavailable: 3 })).toEqual({
      shouldFail: false,
      status: 'partial',
    });
  });

  it('fails for operational or database errors', () => {
    expect(classifyWingetSyncRun({ complete: true, failed: 1 })).toEqual({
      shouldFail: true,
      status: 'failed',
    });
  });

  it('fails when shard output is incomplete', () => {
    expect(classifyWingetSyncRun({ complete: false })).toEqual({
      shouldFail: true,
      status: 'failed',
    });
  });
});

describe('conditional version directory reads', () => {
  it('accepts an authenticated 304 without reading a body', async () => {
    const response = new Response(null, { status: 304 });
    const body = vi.spyOn(response, 'text');
    const fetchImpl = vi.fn().mockResolvedValue(response);
    const client = createWingetManifestClient({ token: 'test-token', fetchImpl, maxRetries: 0 });
    await expect(client.fetchVersionsWithValidator('Example.App', '"old"'))
      .resolves.toEqual({ notModified: true, versions: [], etag: '"old"' });
    expect(fetchImpl.mock.calls[0][1].headers['If-None-Match']).toBe('"old"');
    expect(body).not.toHaveBeenCalled();
  });

  it('returns changed versions and a new authenticated ETag', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify([{ type: 'dir', name: '2.0' }]), { headers: { etag: 'W/"new"' } }));
    const client = createWingetManifestClient({ token: 'test-token', fetchImpl, maxRetries: 0 });
    await expect(client.fetchVersionsWithValidator('Example.App', '"old"'))
      .resolves.toEqual({ notModified: false, versions: ['2.0'], etag: 'W/"new"' });
  });

  it('drops the validator and returned ETag when falling back to anonymous auth', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(new Response('[]', { headers: { etag: '"anonymous"' } }));
    const client = createWingetManifestClient({ token: 'test-token', fetchImpl, maxRetries: 0 });
    await expect(client.fetchVersionsWithValidator('Example.App', '"old"'))
      .resolves.toEqual({ notModified: false, versions: [], etag: null });
    expect(fetchImpl.mock.calls[0][1].headers['If-None-Match']).toBe('"old"');
    expect(fetchImpl.mock.calls[1][1].headers['If-None-Match']).toBeUndefined();
  });

  it.each([undefined, '*', '"bad\r\nheader"'])('rejects unsolicited 304 with validator %j', async etag => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 304 }));
    const client = createWingetManifestClient({ token: 'test-token', fetchImpl, maxRetries: 0 });
    await expect(client.fetchVersionsWithValidator('Example.App', etag)).rejects.toMatchObject({ code: 'HTTP_304' });
  });
});


describe('bulk manifest sync', () => {
  it('uses raw files with a token without spending Contents API quota', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('PackageIdentifier: Example.App\nPackageVersion: 2.0\nInstallers: []'));
    const client = createWingetManifestClient({ fetchImpl, token: 'test-token', preferRaw: true });
    await client.fetchInstallerManifest('Example.App', '2.0');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toContain('raw.githubusercontent.com');
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBeUndefined();
  });

  it.each([
    { retryAfter: '0', waits: [1000, 2000] },
    { retryAfter: '10', waits: [10000] },
    { retryAfter: '120', waits: [30000] },
  ])('respects backoff and the 30-second cap for 503 with Retry-After $retryAfter', async ({ retryAfter, waits }) => {
    const fetchImpl = vi.fn(async () => new Response('', { status: 503, headers: { 'Retry-After': retryAfter } }));
    const delays: number[] = [];
    const sleepImpl = async (ms: number) => { delays.push(ms); };
    const client = createWingetManifestClient({ fetchImpl, sleepImpl, preferRaw: true, maxRetries: waits.length });

    await expect(client.fetchInstallerManifest('Example.App', '2.0.0')).rejects.toMatchObject({ code: 'HTTP_503' });
    expect(delays).toEqual(waits);
  });

  it.each([503, 403, 429, 'network'])('uses authenticated Contents after exhausting raw retries for %s', async (failure) => {
    const sleepImpl = vi.fn(async () => {});
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.startsWith('https://raw.githubusercontent.com/')) {
        if (failure === 'network') throw new TypeError('fetch failed');
        return new Response('', { status: Number(failure) });
      }
      return Response.json({
        encoding: 'base64', content: Buffer.from(JSON.stringify(installerManifest)).toString('base64'),
      });
    });
    const client = createWingetManifestClient({ fetchImpl, sleepImpl, token: 'test-token', preferRaw: true });

    await expect(client.fetchInstallerManifest('Example.App', '2.0.0')).resolves.toEqual(installerManifest);
    expect(sleepImpl).toHaveBeenCalledTimes(5);
    expect(fetchImpl).toHaveBeenCalledTimes(7);
    expect(fetchImpl).toHaveBeenLastCalledWith(
      'https://api.github.com/repos/microsoft/winget-pkgs/contents/manifests/e/Example/App/2.0.0/Example.App.installer.yaml',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer test-token' }) }),
    );
  });

  it('propagates the Contents error when both sources fail', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response('', { status: 502 }));
    const client = createWingetManifestClient({ fetchImpl, preferRaw: true, token: 'test-token', maxRetries: 0 });

    await expect(client.fetchInstallerManifest('Example.App', '2.0.0'))
      .rejects.toMatchObject({ name: 'WingetSyncOperationalError', code: 'HTTP_502' });
  });

  it.each([
    ['', 503, 'HTTP_503'],
    ['test-token', 200, 'RESPONSE_TOO_LARGE'],
  ] as const)('does not call Contents for raw %s %i with error %s', async (token, status, code) => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('too large', { status }));
    const client = createWingetManifestClient({ fetchImpl, preferRaw: true, token, maxRetries: 0, maxBytes: 4 });

    await expect(client.fetchInstallerManifest('Example.App', '2.0.0')).rejects.toMatchObject({ code });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toContain('raw.githubusercontent.com');
  });

  it('skips stored versions only for incremental syncs with complete descriptions', () => {
    const input = { mode: 'incremental', forceRefresh: false, version: '1', hasVersion: true, description: 'App' };
    expect(canSkipStoredManifest(input)).toBe(true);
    for (const override of [{ mode: 'all' }, { forceRefresh: true }, { hasVersion: false }, { description: null }]) {
      expect(canSkipStoredManifest({ ...input, ...override })).toBe(false);
    }
  });
  it('preserves publisher calendar dates and rejects invalid dates', () => {
    expect(manifestReleaseDate({ ReleaseDate: '2026-09-05' })).toBe('2026-09-05T00:00:00.000Z');
    expect(manifestReleaseDate({ Installers: [{ ReleaseDate: '2026-09-04' }] })).toBe('2026-09-04T00:00:00.000Z');
    expect(manifestReleaseDate({ ReleaseDate: '2026-02-30' })).toBeNull();
    expect(manifestReleaseDate({ ReleaseDate: 'yesterday' })).toBeNull();
    expect(manifestReleaseDate({})).toBeNull();
  });
});
