import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { getQaStatusesMock, getQaCandidateStatusesMock, applyRateLimitMock } = vi.hoisted(() => ({
  getQaStatusesMock: vi.fn(),
  getQaCandidateStatusesMock: vi.fn(),
  applyRateLimitMock: vi.fn(),
}));
vi.mock('@/lib/catalog', () => ({
  getCatalogSource: () => ({
    getQaStatuses: getQaStatusesMock,
    getQaCandidateStatuses: getQaCandidateStatusesMock,
  }),
}));
vi.mock('@/lib/rate-limit', () => ({
  applyRateLimit: applyRateLimitMock,
  getIpKey: () => 'ip:test',
  PUBLIC_RATE_LIMIT: { limit: 30, windowMs: 60_000 },
}));

import { GET } from './route';

describe('GET /api/qa/status', () => {
  beforeEach(() => {
    getQaStatusesMock.mockReset();
    getQaCandidateStatusesMock.mockReset().mockResolvedValue([]);
    applyRateLimitMock.mockReset().mockResolvedValue(null);
  });

  it('returns one compact status map with nulls for untested IDs', async () => {
    getQaStatusesMock.mockResolvedValue([
      {
        winget_id: 'OpenJS.NodeJS',
        outcome: 'Passed',
        tested_version: '26.7.0',
        architecture: 'x64',
        tested_at_utc: '2026-08-07T12:00:00Z',
      },
    ]);
    const response = await GET(
      new NextRequest('http://localhost/api/qa/status?ids=OpenJS.NodeJS,Mozilla.Firefox')
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('s-maxage=60');
    expect(body.statuses['OpenJS.NodeJS']).toMatchObject({ outcome: 'Passed', testedVersion: '26.7.0' });
    expect(body.statuses['Mozilla.Firefox']).toBeNull();
  });

  it('returns null for unsupported Store IDs without poisoning valid IDs', async () => {
    getQaStatusesMock.mockResolvedValue([]);
    const invalid = await GET(new NextRequest('http://localhost/api/qa/status?ids=not-an-id'));
    const mixed = await GET(
      new NextRequest('http://localhost/api/qa/status?ids=OpenJS.NodeJS,9NBLGGH4NNS1')
    );
    expect(invalid.status).toBe(200);
    expect((await invalid.json()).statuses['not-an-id']).toBeNull();
    expect(mixed.status).toBe(200);
    expect((await mixed.json()).statuses['9NBLGGH4NNS1']).toBeNull();
    expect(getQaStatusesMock).toHaveBeenCalledWith(['OpenJS.NodeJS']);
  });

  it('overlays an active candidate on the last completed result', async () => {
    getQaStatusesMock.mockResolvedValue([]);
    getQaCandidateStatusesMock.mockResolvedValue([
      {
        winget_id: 'OpenJS.NodeJS',
        version: '27.0.0',
        architecture: 'x64',
        installer_sha256: 'A'.repeat(64),
        status: 'running',
        enqueued_at: '2026-08-07T12:00:00Z',
        started_at: '2026-08-07T12:01:00Z',
      },
    ]);
    const response = await GET(
      new NextRequest('http://localhost/api/qa/status?ids=OpenJS.NodeJS')
    );
    expect((await response.json()).statuses['OpenJS.NodeJS']).toMatchObject({
      outcome: 'Running',
      testedVersion: '27.0.0',
    });
  });

  it('keeps a flagged verdict visible during another test of the same installer', async () => {
    const tuple = { winget_id: 'Example.App', architecture: 'x64', installer_sha256: 'A'.repeat(64) };
    getQaStatusesMock.mockResolvedValue([{ ...tuple, outcome: 'Failed', tested_version: '1', virustotal_malicious: 1 }]);
    getQaCandidateStatusesMock.mockResolvedValue([{ ...tuple, version: '1', status: 'running', installer_sha256: 'a'.repeat(64) }]);
    const response = await GET(new NextRequest('http://localhost/api/qa/status?ids=Example.App'));
    expect((await response.json()).statuses['Example.App']).toMatchObject({ outcome: 'Failed', virusTotalFlagged: true });
  });

  it('rejects oversized ID sets before querying the catalog', async () => {
    const tooMany = Array.from({ length: 101 }, (_, index) => `Vendor.App${index}`).join(',');
    const oversized = await GET(new NextRequest(`http://localhost/api/qa/status?ids=${tooMany}`));
    expect(oversized.status).toBe(400);
    expect(getQaStatusesMock).not.toHaveBeenCalled();
  });
});
