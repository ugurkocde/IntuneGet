import { isPageErrorKind, safeDigest, type PageErrorArea, type PageErrorKind } from './page-error-report';

const chunkReloadKey = 'intuneget:chunk-reload-at';
const chunkReloadCooldownMs = 60_000;

export function reloadOnceForChunkLoad(kind: PageErrorKind): boolean {
  if (kind !== 'chunk_load') return false;

  const now = Date.now();
  try {
    const storage = window.sessionStorage;
    const lastReload = storage.getItem(chunkReloadKey);
    if (lastReload !== null && now - Number(lastReload) < chunkReloadCooldownMs) return false;
    storage.setItem(chunkReloadKey, String(now));
  } catch {
    return false;
  }

  window.location.reload();
  return true;
}

let reports = 0;
export function reportPageError(area: PageErrorArea, digest?: string, kind?: PageErrorKind): void {
  if (reports >= 3) return;
  reports++;
  const validDigest = safeDigest(digest);
  try {
    void fetch('/api/diagnostics/page-error', {
      method: 'POST', keepalive: true, credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'page_error',
        area,
        ...(validDigest ? { digest: validDigest } : {}),
        ...(isPageErrorKind(kind) ? { kind } : {}),
      }),
    }).catch(() => {});
  } catch { /* error recovery must remain usable when reporting fails */ }
}
