/**
 * Microsoft Graph client helpers (service-principal / app-only)
 *
 * Shared Graph plumbing for Intune API routes that authenticate with the
 * service principal (client-credentials flow) rather than a delegated user
 * token: a retrying fetch and a per-tenant token cache.
 *
 * The fetch helper also accepts callers' existing Graph tokens via headers.
 */

import { acquireAppOnlyToken, type AppTokenError } from '@/lib/azure-app-credential';

export const GRAPH_API_BASE = 'https://graph.microsoft.com/v1.0';

// Hard ceiling on a single Graph request. A heavily throttled tenant can hold
// the connection open instead of returning 429 promptly; without this an
// in-flight fetch would run toward the route's maxDuration and hang the client.
const PER_REQUEST_TIMEOUT_MS = 20_000;

// Module-scoped token cache keyed by tenantId
const tokenCache = new Map<string, { token: string; expiresAt: number }>();
type ServicePrincipalTokenResult = { ok: true; token: string } | { ok: false; error: AppTokenError };
const tokenInflight = new Map<string, Promise<ServicePrincipalTokenResult>>();

export function isRetryableGraphStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status < 600);
}

function retryAfterDelayMs(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  if (/^\d+$/.test(header)) return Number(header) * 1000;

  if (!/^[a-z]{3}/i.test(header)) return undefined;

  const retryAt = Date.parse(header);
  return Number.isNaN(retryAt) ? undefined : Math.max(0, retryAt - now);
}

/**
 * Fetch with retry logic for Graph API rate limiting (429) and transient errors (5xx).
 * Use only for idempotent GET requests.
 * Respects Retry-After and falls back to exponential backoff. Delays default
 * to a 30s cap, and callers can set a lower cap for latency-sensitive requests.
 *
 * Each request is bounded by a per-request timeout (and any caller-supplied
 * signal), so a stalled Graph connection is aborted and retried rather than
 * hanging the function until its maxDuration limit.
 *
 * When `deadlineAt` (epoch ms) is provided, retry sleeps never run past it:
 * instead the last retryable response is returned (or the last error thrown)
 * so the caller can degrade to partial results within its own scan budget.
 */
export async function fetchWithRetry(
  url: string,
  options: RequestInit,
  maxRetries = 3,
  deadlineAt?: number,
  {
    maxDelayMs = 30_000,
    retryFetchErrors = true,
    retryRequestTimeoutMs = PER_REQUEST_TIMEOUT_MS,
  } = {}
): Promise<Response> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const requestTimeoutMs = attempt === 0 ? PER_REQUEST_TIMEOUT_MS : retryRequestTimeoutMs;
    const signals = [AbortSignal.timeout(requestTimeoutMs)];
    if (options.signal) {
      signals.push(options.signal);
    }

    const backoffMs = 2 ** attempt * 1000;
    let response: Response;
    try {
      response = await fetch(url, { ...options, signal: AbortSignal.any(signals) });
    } catch (err) {
      // Per-request timeout / abort or a transient network error: retry within
      // the attempt budget, then surface the error on the final attempt.
      const delayMs = Math.min(backoffMs, maxDelayMs);
      if (
        !retryFetchErrors ||
        attempt === maxRetries ||
        (deadlineAt !== undefined && Date.now() + delayMs >= deadlineAt)
      ) {
        throw err;
      }
      console.warn(
        `Graph API request error on attempt ${attempt + 1}/${maxRetries + 1}, retrying in ${delayMs}ms`
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      continue;
    }

    const status = response.status;
    if (!isRetryableGraphStatus(status) || attempt === maxRetries) {
      return response;
    }

    const now = Date.now();
    const retryAfterMs = retryAfterDelayMs(response.headers.get('Retry-After'), now);
    const delayMs = Math.min(retryAfterMs ?? backoffMs, maxDelayMs);

    // Sleeping would overrun the caller's budget: hand the retryable response
    // back (body unconsumed) and let the caller decide.
    if (deadlineAt !== undefined && now + delayMs >= deadlineAt) {
      return response;
    }

    // Release the response without waiting for the upstream error body.
    void response.body?.cancel().catch(() => {});

    console.warn('Graph API response will be retried', { status });
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  // Unreachable: loop always returns on attempt === maxRetries
  throw new Error('Failed to fetch data from Intune');
}

/**
 * Get an access token for the service principal using the client-credentials
 * flow. Tokens are cached per tenant (with a 10-minute pre-expiry buffer) and
 * concurrent fetches for the same tenant are deduplicated.
 */
export async function getServicePrincipalToken(tenantId: string): Promise<string | null> {
  const result = await getServicePrincipalTokenResult(tenantId);
  return result.ok ? result.token : null;
}

export async function getServicePrincipalTokenResult(tenantId: string): Promise<ServicePrincipalTokenResult> {
  // Return cached token if still valid (with 10-min buffer)
  const cached = tokenCache.get(tenantId);
  if (cached && cached.expiresAt > Date.now() + 10 * 60 * 1000) {
    return { ok: true, token: cached.token };
  }

  // Deduplicate concurrent token fetches for the same tenant
  const inflight = tokenInflight.get(tenantId);
  if (inflight) return inflight;

  const promise = fetchServicePrincipalToken(tenantId).finally(() => {
    tokenInflight.delete(tenantId);
  });
  tokenInflight.set(tenantId, promise);
  return promise;
}

/**
 * Invalidate the cached service-principal token for a tenant. Call this when
 * Graph returns 401 (token revoked/expired) so the next request re-acquires.
 */
export function invalidateServicePrincipalToken(tenantId: string): void {
  tokenCache.delete(tenantId);
}

async function fetchServicePrincipalToken(tenantId: string): Promise<ServicePrincipalTokenResult> {
  const result = await acquireAppOnlyToken(tenantId);
  if (!result.ok) {
    console.error(
      `Service principal token failure for tenant ${tenantId}: ${result.error}` +
        (result.errorDescription ? ` - ${result.errorDescription}` : '')
    );
    tokenCache.delete(tenantId);
    return { ok: false, error: result.error };
  }

  const expiresIn = result.expiresIn || 3600;
  tokenCache.set(tenantId, {
    token: result.accessToken,
    expiresAt: Date.now() + expiresIn * 1000,
  });
  return { ok: true, token: result.accessToken };
}
