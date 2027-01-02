/** The explanation a failed API response carries for the user, or the fallback. */
export async function responseMessage(response: Response, fallback: string): Promise<string> {
  const body = (await response.json().catch(() => null)) as { message?: unknown; error?: unknown } | null;
  if (typeof body?.message === 'string' && body.message) return body.message;
  return typeof body?.error === 'string' && body.error ? body.error : fallback;
}
