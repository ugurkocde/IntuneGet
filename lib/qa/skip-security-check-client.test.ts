import {
  fetchSkipSecurityCheckAvailability,
  submitSkipSecurityCheck,
} from './skip-security-check-client';

const HEADERS = { Authorization: 'Bearer test-token' };
const JOB_ID = '11111111-1111-4111-8111-111111111111';

function jsonResponse(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('submitSkipSecurityCheck', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('posts the confirmed skip with auth headers and reports ok', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ success: true }, 200));
    const outcome = await submitSkipSecurityCheck(HEADERS, { jobId: JOB_ID, installerSha256: 'abc' });
    expect(outcome).toEqual({ kind: 'ok' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/package/skip-security-check');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject(HEADERS);
    expect(JSON.parse(init.body)).toEqual({ jobId: JOB_ID, confirmed: true, installerSha256: 'abc' });
  });

  it('maps the coded 503 to unavailable instead of a generic failure', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: 'Skipping a security check is not available yet.', code: 'SKIP_SECURITY_CHECK_UNAVAILABLE' }, 503)
    );
    expect(await submitSkipSecurityCheck(HEADERS, { jobId: JOB_ID })).toEqual({ kind: 'unavailable' });
  });

  it('keeps other 503 and 500 responses as plain errors with the server message', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Security verdict data is temporarily unavailable. Please try again.' }, 503));
    expect(await submitSkipSecurityCheck(HEADERS, { jobId: JOB_ID })).toEqual({
      kind: 'error',
      message: 'Security verdict data is temporarily unavailable. Please try again.',
    });
    fetchMock.mockResolvedValueOnce(new Response('oops', { status: 500 }));
    expect(await submitSkipSecurityCheck(HEADERS, { jobId: JOB_ID })).toEqual({
      kind: 'error',
      message: 'Could not skip the security check (500).',
    });
  });

  it('reports an expired session on 401', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'Authentication required' }, 401));
    expect(await submitSkipSecurityCheck(HEADERS, { jobId: JOB_ID })).toEqual({ kind: 'unauthorized' });
  });
});

describe('fetchSkipSecurityCheckAvailability', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the server answer and never uses a cached response', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ available: false }, 200));
    expect(await fetchSkipSecurityCheckAvailability(HEADERS)).toBe(false);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'GET', cache: 'no-store' });

    fetchMock.mockResolvedValueOnce(jsonResponse({ available: true }, 200));
    expect(await fetchSkipSecurityCheckAvailability(HEADERS)).toBe(true);
  });

  it('returns null (unknown) on server errors, bad bodies and network failures', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, 503));
    expect(await fetchSkipSecurityCheckAvailability(HEADERS)).toBeNull();
    fetchMock.mockResolvedValueOnce(jsonResponse({ available: 'yes' }, 200));
    expect(await fetchSkipSecurityCheckAvailability(HEADERS)).toBeNull();
    fetchMock.mockRejectedValueOnce(new Error('network'));
    expect(await fetchSkipSecurityCheckAvailability(HEADERS)).toBeNull();
  });
});
