import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { rpcMock, createServerClientMock, applyRateLimitMock, applyStrictRateLimitMock } = vi.hoisted(() => {
  const rpc = vi.fn();
  return {
    rpcMock: rpc,
    createServerClientMock: vi.fn(() => ({ rpc })),
    applyRateLimitMock: vi.fn().mockResolvedValue(null),
    applyStrictRateLimitMock: vi.fn().mockResolvedValue(null),
  };
});

vi.mock('@/lib/supabase', () => ({ createServerClient: createServerClientMock }));
vi.mock('@/lib/rate-limit', () => ({
  applyRateLimit: applyRateLimitMock,
  applyStrictRateLimit: applyStrictRateLimitMock,
  getIpKey: () => 'ip:test',
  QA_LIVE_FRAME_RATE_LIMIT: { limit: 240, windowMs: 60_000 },
  QA_LIVE_INGEST_RATE_LIMIT: { limit: 90, windowMs: 60_000 },
}));

import { DELETE, GET, POST } from './route';

const candidateId = '11111111-1111-4111-8111-111111111111';

describe('/api/qa/live/frame ingest boundary', () => {
  beforeEach(() => {
    vi.stubEnv('QA_LIVE_PUBLIC_ENABLED', 'true');
    vi.clearAllMocks();
  });

  afterEach(() => vi.unstubAllEnvs());

  it('is unavailable unless the operator explicitly enables public QA', async () => {
    vi.stubEnv('QA_LIVE_PUBLIC_ENABLED', 'false');
    const response = await GET(new Request(
      `https://www.intuneget.com/api/qa/live/frame?candidate=${candidateId}&sequence=1`
    ));
    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(createServerClientMock).not.toHaveBeenCalled();
  });

  it('rejects ingest and cleanup while public QA is disabled', async () => {
    vi.stubEnv('QA_LIVE_PUBLIC_ENABLED', 'false');
    const [postResponse, deleteResponse] = await Promise.all([
      POST(new Request('https://www.intuneget.com/api/qa/live/frame', { method: 'POST' })),
      DELETE(new Request('https://www.intuneget.com/api/qa/live/frame', { method: 'DELETE' })),
    ]);
    expect(postResponse.status).toBe(404);
    expect(deleteResponse.status).toBe(404);
    expect(postResponse.headers.get('cache-control')).toContain('no-store');
    expect(deleteResponse.headers.get('cache-control')).toContain('no-store');
    expect(createServerClientMock).not.toHaveBeenCalled();
  });

  it('rejects malformed frame metadata before reading or storing the body', async () => {
    const response = await POST(new Request('https://intuneget.com/api/qa/live/frame', {
      method: 'POST',
      headers: {
        authorization: 'Bearer this-is-a-long-enough-test-secret',
        'x-qa-candidate-id': candidateId,
      },
      body: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid frame metadata' });
    expect(createServerClientMock).not.toHaveBeenCalled();
  });

  it('does not coerce a missing frame slot header to slot zero', async () => {
    const response = await POST(new Request('https://www.intuneget.com/api/qa/live/frame', {
      method: 'POST',
      headers: {
        authorization: 'Bearer this-is-a-long-enough-test-secret',
        'x-qa-candidate-id': candidateId,
        'x-qa-captured-at': new Date().toISOString(),
        'x-qa-frame-sequence': '1',
        'x-qa-frame-width': '1280',
        'x-qa-frame-height': '720',
      },
      body: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    }));

    expect(response.status).toBe(400);
    expect(createServerClientMock).not.toHaveBeenCalled();
  });

  it('suppresses existing frames during maintenance without querying storage', async () => {
    vi.stubEnv('QA_MAINTENANCE_MODE', 'true');
    const response = await GET(new Request(`https://intuneget.com/api/qa/live/frame?candidate=${candidateId}&sequence=1`));
    expect(response.status).toBe(204);
    expect(createServerClientMock).not.toHaveBeenCalled();
  });

  it('requires a candidate-bound public frame request', async () => {
    const response = await GET(new Request('https://intuneget.com/api/qa/live/frame'));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid candidate' });
    expect(createServerClientMock).not.toHaveBeenCalled();
  });

  it('requires a frame sequence cache-buster in the public URL', async () => {
    const response = await GET(new Request(`https://www.intuneget.com/api/qa/live/frame?candidate=${candidateId}`));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid sequence' });
    expect(createServerClientMock).not.toHaveBeenCalled();
  });

  it('serves the newest frame when capture advances after the status request', async () => {
    const chain = (result: unknown) => {
      const query = {
        select: vi.fn(),
        eq: vi.fn(),
        in: vi.fn(),
        order: vi.fn(),
        limit: vi.fn(),
        maybeSingle: vi.fn().mockResolvedValue(result),
      };
      query.select.mockReturnValue(query);
      query.eq.mockReturnValue(query);
      query.in.mockReturnValue(query);
      query.order.mockReturnValue(query);
      query.limit.mockReturnValue(query);
      return query;
    };
    const activeQuery = chain({ data: { id: candidateId, started_at: new Date(Date.now() - 5000).toISOString() }, error: null });
    const frameQuery = chain({
      data: {
        object_path: `${candidateId}/slot-0.jpg`,
        captured_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        sequence: 42,
      },
      error: null,
    });
    const from = vi.fn()
      .mockReturnValueOnce(activeQuery)
      .mockReturnValueOnce(frameQuery)
      .mockReturnValueOnce(activeQuery);
    const download = vi.fn().mockResolvedValue({
      data: new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' }),
      error: null,
    });
    createServerClientMock.mockReturnValueOnce({
      rpc: rpcMock,
      from,
      storage: { from: vi.fn(() => ({ download })) },
    } as never);

    const response = await GET(new Request(
      `https://www.intuneget.com/api/qa/live/frame?candidate=${candidateId}&sequence=41`
    ));

    expect(response.status).toBe(200);
    expect(response.headers.get('x-qa-frame-sequence')).toBe('42');
    expect(response.headers.get('cache-control')).toBe('private, no-store, max-age=0');
  });

  it.each(['finished', 'requeued'])('discards a downloaded frame when its attempt is %s during Storage I/O', async (transition) => {
    const now = new Date().toISOString();
    const query = { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(), order: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), maybeSingle: vi.fn() };
    query.maybeSingle.mockResolvedValueOnce({ data: { id: candidateId, started_at: now }, error: null })
      .mockResolvedValueOnce({ data: { object_path: `${candidateId}/slot-0.jpg`, captured_at: now, updated_at: now, sequence: 42 }, error: null })
      .mockResolvedValueOnce({ data: transition === 'finished' ? null : { started_at: new Date(Date.now() + 1000).toISOString() }, error: null });
    createServerClientMock.mockReturnValueOnce({ rpc: rpcMock, from: vi.fn(() => query), storage: { from: () => ({ download: vi.fn().mockResolvedValue({ data: new Blob([new Uint8Array([255,216,255,217])]), error: null }) }) } } as never);
    expect((await GET(new Request(`https://www.intuneget.com/api/qa/live/frame?candidate=${candidateId}&sequence=42`))).status).toBe(404);
  });

  it('returns a quiet 404 when cleanup removes the object after metadata is read', async () => {
    const chain = (result: unknown) => {
      const query = {
        select: vi.fn(),
        eq: vi.fn(),
        in: vi.fn(),
        order: vi.fn(),
        limit: vi.fn(),
        maybeSingle: vi.fn().mockResolvedValue(result),
      };
      query.select.mockReturnValue(query);
      query.eq.mockReturnValue(query);
      query.in.mockReturnValue(query);
      query.order.mockReturnValue(query);
      query.limit.mockReturnValue(query);
      return query;
    };
    const activeQuery = chain({ data: { id: candidateId, started_at: new Date(Date.now() - 5000).toISOString() }, error: null });
    const frameQuery = chain({
      data: {
        object_path: `${candidateId}/slot-1.jpg`,
        captured_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        sequence: 42,
      },
      error: null,
    });
    const from = vi.fn()
      .mockReturnValueOnce(activeQuery)
      .mockReturnValueOnce(frameQuery);
    const download = vi.fn().mockResolvedValue({ data: null, error: { message: 'Object not found' } });
    createServerClientMock.mockReturnValueOnce({
      rpc: rpcMock,
      from,
      storage: { from: vi.fn(() => ({ download })) },
    } as never);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const response = await GET(new Request(
      `https://www.intuneget.com/api/qa/live/frame?candidate=${candidateId}&sequence=42`
    ));

    expect(response.status).toBe(404);
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('requires the QA-only secret and an active exact-package candidate', async () => {
    rpcMock.mockResolvedValueOnce({ data: false, error: null });
    const response = await POST(new Request('https://intuneget.com/api/qa/live/frame', {
      method: 'POST',
      headers: {
        authorization: 'Bearer this-is-a-long-enough-test-secret',
        'x-qa-candidate-id': candidateId,
        'x-qa-captured-at': new Date().toISOString(),
        'x-qa-frame-sequence': '1',
        'x-qa-frame-width': '1280',
        'x-qa-frame-height': '720',
        'x-qa-frame-slot': '1',
      },
      body: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    }));

    expect(response.status).toBe(401);
    expect(rpcMock).toHaveBeenCalledOnce();
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
  });

  describe('frame uploads', () => {
    const upload = vi.fn();
    const publish = vi.fn();

    beforeEach(() => {
      vi.useFakeTimers();
      upload.mockReset();
      rpcMock.mockResolvedValueOnce({ data: true, error: null });
      publish.mockResolvedValue({ data: true, error: null });
      createServerClientMock
        .mockReturnValueOnce({ rpc: rpcMock })
        .mockReturnValueOnce({ rpc: publish, storage: { from: () => ({ upload }) } } as never);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function postFrame() {
      const response = POST(new Request('https://intuneget.com/api/qa/live/frame', {
        method: 'POST',
        headers: {
          authorization: 'Bearer this-is-a-long-enough-test-secret',
          'x-qa-candidate-id': candidateId,
          'x-qa-captured-at': new Date().toISOString(),
          'x-qa-frame-sequence': '1',
          'x-qa-frame-width': '1280',
          'x-qa-frame-height': '720',
          'x-qa-frame-slot': '1',
        },
        body: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      }));
      await vi.advanceTimersByTimeAsync(249);
      expect(upload).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      return response;
    }

    it.each([503, 403, 429, undefined])('retries an upload with status %s once', async (status) => {
      upload.mockResolvedValueOnce({ error: { status, message: 'Unavailable' } })
        .mockResolvedValueOnce({ error: null });

      const response = await postFrame();
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ accepted: true });
      expect(upload).toHaveBeenCalledTimes(2);
      expect(upload.mock.calls[1]).toEqual(upload.mock.calls[0]);
      expect(publish).toHaveBeenCalledExactlyOnceWith('publish_qa_live_frame_metadata', expect.any(Object));
    });

    it.each([[503, 2], [400, 1]])('returns 503 after storage status %i persists', async (status, attempts) => {
      upload.mockResolvedValue({ error: { status, message: 'Upload failed' } });

      const response = await postFrame();
      expect(response.status).toBe(503);
      expect(upload).toHaveBeenCalledTimes(attempts);
      expect(publish).not.toHaveBeenCalled();
    });
  });

  it('does not allow unauthenticated cleanup', async () => {
    const response = await DELETE(new Request('https://intuneget.com/api/qa/live/frame', {
      method: 'DELETE',
      headers: { 'x-qa-candidate-id': candidateId },
    }));

    expect(response.status).toBe(401);
    expect(createServerClientMock).not.toHaveBeenCalled();
  });
});
