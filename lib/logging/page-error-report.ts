export type PageErrorArea = 'root' | 'dashboard';

const PAGE_ERROR_KINDS = [
  'chunk_load', 'type_error', 'reference_error', 'syntax_error',
  'range_error', 'hydration', 'network',
  'non_error', 'react', 'dom_mutation', 'storage', 'aborted', 'auth',
  'missing_provider', 'generic_error', 'other',
] as const;
export type PageErrorKind = typeof PAGE_ERROR_KINDS[number];

const CHUNK_RELOAD_STATES = ['first', 'pending', 'repeat', 'unavailable'] as const;
export type ChunkReloadState = typeof CHUNK_RELOAD_STATES[number];
const chunkReloadStates = new Set<string>(CHUNK_RELOAD_STATES);

const pageErrorKinds = new Set<string>(PAGE_ERROR_KINDS);
const chunkLoadMessage = /Loading (CSS )?chunk [\w-]+ failed|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i;
const hydrationMessage = /Hydration failed|hydrat(ing|ion)|did not match|Minified React error #(418|419|423|425)/i;
const networkMessage = /Failed to fetch|NetworkError|Load failed/i;

export interface PageErrorReport {
  event: 'page_error';
  area: PageErrorArea;
  digest?: string;
  kind?: PageErrorKind;
  reload?: ChunkReloadState;
}

export function isPageErrorKind(value: unknown): value is PageErrorKind {
  return typeof value === 'string' && pageErrorKinds.has(value);
}

function isChunkReloadState(value: unknown): value is ChunkReloadState {
  return typeof value === 'string' && chunkReloadStates.has(value);
}

export function classifyPageError(error: unknown): PageErrorKind {
  if (!(error instanceof Error)) return 'non_error';

  const { name, message } = error;
  const text = typeof message === 'string' ? message : '';
  if (name === 'ChunkLoadError' || chunkLoadMessage.test(text)) return 'chunk_load';
  if (hydrationMessage.test(text)) return 'hydration';

  switch (name) {
    case 'TypeError': return networkMessage.test(text) ? 'network' : 'type_error';
    case 'ReferenceError': return 'reference_error';
    case 'SyntaxError': return 'syntax_error';
    case 'RangeError': return 'range_error';
  }

  if (/Minified React error #\d+/i.test(text)) return 'react';

  switch (name) {
    case 'NotFoundError': return 'dom_mutation';
    case 'NetworkError': return 'network';
    case 'CacheError':
    case 'QuotaExceededError':
    case 'SecurityError': return 'storage';
    case 'AbortError':
    case 'TimeoutError': return 'aborted';
    case 'AuthError':
    case 'ClientConfigurationError':
    case 'ReactAuthError':
    case 'NativeAuthError':
    case 'NestedAppAuthError':
    case 'PlatformBrokerError':
    case 'JoseHeaderError':
    case 'BrowserAuthError':
    case 'InteractionRequiredAuthError':
    case 'ClientAuthError':
    case 'ServerError':
    case 'BrowserConfigurationAuthError': return 'auth';
    case 'Error': return text.includes('must be used within') ? 'missing_provider' : 'generic_error';
    default: return 'other';
  }
}

export function safeDigest(value: unknown): string | undefined {
  return typeof value === 'string' && /^\d{1,20}$/.test(value) ? value : undefined;
}
export function validatePageErrorReport(value: unknown): PageErrorReport | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const { event, area, kind, reload } = row;
  const digest = safeDigest(row.digest);
  const validKind = isPageErrorKind(kind) ? kind : undefined;
  const validReload = kind === 'chunk_load' && isChunkReloadState(reload) ? reload : undefined;
  if (Object.keys(row).some(key => !['event', 'area', 'digest', 'kind', 'reload'].includes(key))
    || event !== 'page_error' || (area !== 'root' && area !== 'dashboard')
    || ('digest' in row && !digest) || ('kind' in row && !validKind)
    || ('reload' in row && !validReload)) return null;

  return {
    event, area,
    ...(digest ? { digest } : {}),
    ...(validKind ? { kind: validKind } : {}),
    ...(validReload ? { reload: validReload } : {}),
  };
}
