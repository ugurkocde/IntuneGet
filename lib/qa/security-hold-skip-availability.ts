// Client-safe helpers shared by the skip-security-check route and the uploads UI.
// Nothing here may grant a skip: the audit write in the POST route stays the only gate.

export const SKIP_SECURITY_CHECK_UNAVAILABLE = 'SKIP_SECURITY_CHECK_UNAVAILABLE';

export const SKIP_SECURITY_CHECK_UNAVAILABLE_MESSAGE =
  'Skipping a security check is not available yet. The security check result stands and the job stays on hold.';

/**
 * True when a Supabase/PostgREST error means the skip audit table does not exist.
 * PostgREST reports PGRST205 (table missing from the schema cache); Postgres
 * itself reports 42P01 (undefined table). Both arrive on `error.code` of the
 * PostgrestError that supabase-js returns.
 * Any other error (permissions, constraints, missing column, transport) is NOT
 * treated as a missing table and must keep failing closed as a plain server error.
 */
export function isMissingSkipAuditTableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code } = error as { code?: unknown };
  return code === 'PGRST205' || code === '42P01';
}

/** True when a skip POST response is the coded "skip is not available" refusal. */
export function isSkipUnavailableResponse(status: number, body: unknown): boolean {
  return (
    status === 503 &&
    typeof body === 'object' &&
    body !== null &&
    (body as { code?: unknown }).code === SKIP_SECURITY_CHECK_UNAVAILABLE
  );
}
