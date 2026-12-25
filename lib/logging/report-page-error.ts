import { isPageErrorKind, safeDigest, type ChunkReloadState, type PageErrorArea, type PageErrorKind } from './page-error-report';

const chunkReloadKey = 'intuneget:chunk-reload-at';
const chunkReloadCooldownMs = 60_000;

let reloadRequestedAt: number | undefined;

function prepareChunkReload(): ChunkReloadState {
  const now = Date.now();
  if (reloadRequestedAt !== undefined && now - reloadRequestedAt < chunkReloadCooldownMs) return 'pending';
  try {
    const storage = window.sessionStorage;
    const lastReload = storage.getItem(chunkReloadKey);
    if (lastReload !== null && now - Number(lastReload) < chunkReloadCooldownMs) return 'repeat';
    storage.setItem(chunkReloadKey, String(now));
  } catch {
    return 'unavailable';
  }

  reloadRequestedAt = now;
  return 'first';
}

export function reportPageError(area: PageErrorArea, digest?: string, kind?: PageErrorKind): void {
  const reload = kind === 'chunk_load' ? prepareChunkReload() : undefined;
  sendPageError(area, digest, kind, reload);
  if (reload === 'first') window.location.reload();
}

let reports = 0;
function sendPageError(area: PageErrorArea, digest?: string, kind?: PageErrorKind, reload?: ChunkReloadState): void {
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
        ...(reload ? { reload } : {}),
      }),
    }).catch(() => {});
  } catch { /* error recovery must remain usable when reporting fails */ }
}
