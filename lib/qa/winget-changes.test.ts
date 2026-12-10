import { describe, expect, it, vi } from 'vitest';
import { detectWingetChanges, wingetIdFromManifestPath } from './winget-changes';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

describe('wingetIdFromManifestPath', () => {
  it('extracts installer and singleton manifest package ids', () => {
    expect(
      wingetIdFromManifestPath('manifests/g/Google/Chrome/152.0/Google.Chrome.installer.yaml')
    ).toBe('Google.Chrome');
    expect(wingetIdFromManifestPath('manifests/v/VideoLAN/VLC/4.0/VideoLAN.VLC.yaml')).toBe(
      'VideoLAN.VLC'
    );
  });

  it('ignores locale and non-manifest paths', () => {
    expect(
      wingetIdFromManifestPath('manifests/g/Google/Chrome/152.0/Google.Chrome.locale.en-US.yaml')
    ).toBeNull();
    expect(wingetIdFromManifestPath('README.md')).toBeNull();
  });
});

describe('detectWingetChanges', () => {
  it('compares a durable cursor and returns unique changed package ids', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify([{ sha: HEAD }]), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 'ahead',
            total_commits: 2,
            files: [
              { status: 'added', filename: 'manifests/g/Google/Chrome/2/Google.Chrome.installer.yaml' },
              { status: 'modified', filename: 'manifests/g/Google/Chrome/2/Google.Chrome.yaml' },
              { status: 'removed', filename: 'manifests/o/Old/App/1/Old.App.installer.yaml' },
            ],
          }),
          { status: 200 }
        )
      );

    await expect(detectWingetChanges({ baseSha: BASE, fetchImpl })).resolves.toMatchObject({
      baseSha: BASE,
      headSha: HEAD,
      changedFiles: 3,
      changedPackageIds: ['Google.Chrome'],
      initialized: false,
    });
  });

  it('uses a bounded lookback when no cursor exists', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify([{ sha: HEAD }]), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify([{ sha: HEAD, parents: [{ sha: BASE }] }]), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 'ahead',
            total_commits: 1,
            files: [
              { status: 'added', filename: 'manifests/m/Mozilla/Firefox/2/Mozilla.Firefox.yaml' },
            ],
          }),
          { status: 200 }
        )
      );

    const changes = await detectWingetChanges({ since: '2026-08-08T00:00:00Z', fetchImpl });
    expect(changes.initialized).toBe(true);
    expect(changes.changedPackageIds).toEqual(['Mozilla.Firefox']);
  });

  it('re-anchors a truncated comparison and returns the bounded package sample', async () => {
    const files = Array.from({ length: 300 }, (_, index) => ({
      status: 'modified',
      filename: `manifests/e/Example/App/${index}/Example.App.yaml`,
    }));
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify([{ sha: HEAD }]), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'ahead', total_commits: 10, files }), { status: 200 })
      );

    await expect(detectWingetChanges({ baseSha: BASE, fetchImpl })).resolves.toMatchObject({
      baseSha: BASE,
      headSha: HEAD,
      changedFiles: 300,
      changedPackageIds: ['Example.App'],
      comparisonTruncated: true,
    });
  });

  it('persists the authenticated reset time without falling back to a shared public IP quota', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
          status: 403,
          headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1786220000' },
        })
      );
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(
      detectWingetChanges({ token: 'configured-token', baseSha: BASE, fetchImpl })
    ).resolves.toMatchObject({
      headSha: BASE,
      changedPackageIds: [],
      rateLimitedUntil: new Date(1786220000 * 1000).toISOString(),
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(new Headers(fetchImpl.mock.calls[0][1]?.headers).get('Authorization')).toBe(
      'Bearer configured-token'
    );
  });

  it('uses a persistent ETag and returns immediately on 304', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(null, { status: 304, headers: { etag: '"current"' } })
    );

    await expect(
      detectWingetChanges({ token: 'configured-token', baseSha: BASE, etag: '"current"', fetchImpl })
    ).resolves.toMatchObject({
      headSha: BASE,
      changedPackageIds: [],
      etag: '"current"',
      rateLimitedUntil: null,
    });
    expect(new Headers(fetchImpl.mock.calls[0][1]?.headers).get('If-None-Match')).toBe('"current"');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('keeps the cursor and stored ETag when the head request hits a transient GitHub 503', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('No server is currently available', { status: 503 }));

    await expect(
      detectWingetChanges({ baseSha: BASE, etag: '"stored"', fetchImpl })
    ).resolves.toMatchObject({
      baseSha: BASE,
      headSha: BASE,
      changedFiles: 0,
      changedPackageIds: [],
      initialized: false,
      etag: '"stored"',
      rateLimitedUntil: null,
      upstreamUnavailable: 'WinGet GitHub change feed unavailable (503); cursor kept for the next poll',
    });
  });

  it('keeps the stored ETag when the comparison hits a transient GitHub 502', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify([{ sha: HEAD }]), { status: 200, headers: { etag: '"new"' } })
      )
      .mockResolvedValueOnce(new Response('Bad gateway', { status: 502 }));

    await expect(
      detectWingetChanges({ baseSha: BASE, etag: '"stored"', fetchImpl })
    ).resolves.toMatchObject({
      baseSha: BASE,
      headSha: BASE,
      changedPackageIds: [],
      etag: '"stored"',
      upstreamUnavailable: 'WinGet GitHub change feed unavailable (502); cursor kept for the next poll',
    });
  });

  it('still fails a transient 503 when no cursor exists to fall back to', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    await expect(detectWingetChanges({ fetchImpl })).rejects.toThrow('WinGet change feed failed (503');
  });

  it('does not call GitHub before a stored rate-limit reset', async () => {
    const fetchImpl = vi.fn();
    const future = new Date(Date.now() + 60_000).toISOString();
    await expect(
      detectWingetChanges({ baseSha: BASE, rateLimitedUntil: future, fetchImpl })
    ).resolves.toMatchObject({ headSha: BASE, rateLimitedUntil: future });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
