import { NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';
import { GET } from './route';

vi.mock('@/lib/winget-api', () => ({ getManifest: async () => null }));

afterEach(() => vi.unstubAllGlobals());

it('2174 reads the exact installer from anonymous raw after a version listing 429', async () => {
  const listing = 'https://api.github.com/repos/microsoft/winget-pkgs/contents/manifests/e/Example/App';
  const raw = 'https://raw.githubusercontent.com/microsoft/winget-pkgs/master/manifests/e/Example/App/2.0/Example.App.installer.yaml';
  const url = 'https://example.test/arm64.msi';
  const sha256 = 'A'.repeat(64);
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    if (input !== raw) return new Response(null, { status: 429 });
    expect(new Headers(init?.headers).has('Authorization')).toBe(false);
    return Response.json({
      PackageIdentifier: 'Example.App',
      PackageVersion: '2.0',
      Installers: [
        { Architecture: 'x64', InstallerUrl: 'https://example.test/x64.msi', InstallerSha256: 'B'.repeat(64) },
        { Architecture: 'arm64', InstallerUrl: url, InstallerSha256: sha256 },
      ],
    });
  });
  vi.stubGlobal('fetch', fetchMock);

  const response = await GET(new NextRequest('https://example.test/api/winget/manifest?id=Example.App&version=2.0&arch=arm64'));

  expect(fetchMock.mock.calls.map(([input]) => input)).toEqual([listing, raw]);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    manifest: { id: 'Example.App', version: '2.0' },
    recommendedInstaller: { architecture: 'arm64', url, sha256 },
  });
});

it('reports a retryable outage and logs the raw status when the fallback also fails', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 })));
    const response = await GET(new NextRequest('https://example.test/api/winget/manifest?id=Example.App&version=2.0'));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'UPSTREAM_UNAVAILABLE', retryable: true });
    expect(warn).toHaveBeenCalledWith('Raw installer manifest request failed', {
      wingetId: 'Example.App', version: '2.0', status: 404,
    });
  } finally {
    warn.mockRestore();
  }
});
