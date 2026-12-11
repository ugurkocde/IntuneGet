import { isSkipUnavailableResponse } from '@/lib/qa/security-hold-skip-availability';

const SKIP_ENDPOINT = '/api/package/skip-security-check';
const GENERIC_SKIP_ERROR = 'Could not skip the security check.';

export type SkipSecurityCheckOutcome =
  | { kind: 'ok' }
  | { kind: 'unauthorized' }
  | { kind: 'unavailable' }
  | { kind: 'error'; message: string };

/**
 * Asks the server whether skipping is offered at all. The answer only decides
 * whether the UI shows the action; it never authorizes a skip. Returns null when
 * the answer is unknown (network or server error), so the UI keeps its state and
 * the POST audit write remains the real gate.
 */
export async function fetchSkipSecurityCheckAvailability(
  headers: Record<string, string>,
  signal?: AbortSignal
): Promise<boolean | null> {
  try {
    const response = await fetch(SKIP_ENDPOINT, { method: 'GET', headers, cache: 'no-store', signal });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const available = (body as { available?: unknown } | null)?.available;
    return typeof available === 'boolean' ? available : null;
  } catch {
    return null;
  }
}

/** Sends the skip request and classifies the response for the UI. */
export async function submitSkipSecurityCheck(
  headers: Record<string, string>,
  payload: { jobId: string; installerSha256?: string | null }
): Promise<SkipSecurityCheckOutcome> {
  const response = await fetch(SKIP_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({
      jobId: payload.jobId,
      confirmed: true,
      ...(payload.installerSha256 ? { installerSha256: payload.installerSha256 } : {}),
    }),
  });

  if (response.status === 401) return { kind: 'unauthorized' };
  if (response.ok) return { kind: 'ok' };

  let body: unknown = null;
  if (response.headers.get('content-type')?.includes('application/json')) {
    body = await response.json().catch(() => null);
  }
  if (isSkipUnavailableResponse(response.status, body)) return { kind: 'unavailable' };

  const message = (body as { error?: unknown } | null)?.error;
  if (typeof message === 'string' && message) return { kind: 'error', message };
  return {
    kind: 'error',
    message: body === null ? `Could not skip the security check (${response.status}).` : GENERIC_SKIP_ERROR,
  };
}
