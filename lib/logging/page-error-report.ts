export type PageErrorArea = 'root' | 'dashboard';

const PAGE_ERROR_KINDS = [
  'chunk_load', 'type_error', 'reference_error', 'syntax_error',
  'range_error', 'hydration', 'network', 'other',
] as const;
export type PageErrorKind = typeof PAGE_ERROR_KINDS[number];

const pageErrorKinds = new Set<string>(PAGE_ERROR_KINDS);
const chunkLoadMessage = /Loading (CSS )?chunk [\w-]+ failed|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i;
const hydrationMessage = /Hydration failed|hydrat(ing|ion)|did not match|Minified React error #(418|419|423|425)/i;
const networkMessage = /Failed to fetch|NetworkError|Load failed/i;

export interface PageErrorReport {
  event: 'page_error';
  area: PageErrorArea;
  digest?: string;
  kind?: PageErrorKind;
}

export function isPageErrorKind(value: unknown): value is PageErrorKind {
  return typeof value === 'string' && pageErrorKinds.has(value);
}

export function classifyPageError(error: unknown): PageErrorKind {
  if (!(error instanceof Error)) return 'other';

  const { name, message } = error;
  const text = typeof message === 'string' ? message : '';
  if (name === 'ChunkLoadError' || chunkLoadMessage.test(text)) return 'chunk_load';
  if (hydrationMessage.test(text)) return 'hydration';

  switch (name) {
    case 'TypeError': return networkMessage.test(text) ? 'network' : 'type_error';
    case 'ReferenceError': return 'reference_error';
    case 'SyntaxError': return 'syntax_error';
    case 'RangeError': return 'range_error';
    default: return 'other';
  }
}

export function safeDigest(value: unknown): string | undefined {
  return typeof value === 'string' && /^\d{1,20}$/.test(value) ? value : undefined;
}
export function validatePageErrorReport(value: unknown): PageErrorReport | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const { event, area, kind } = row;
  const digest = safeDigest(row.digest);
  const validKind = isPageErrorKind(kind) ? kind : undefined;
  if (Object.keys(row).some(key => !['event', 'area', 'digest', 'kind'].includes(key))
    || event !== 'page_error' || (area !== 'root' && area !== 'dashboard')
    || ('digest' in row && !digest) || ('kind' in row && !validKind)) return null;

  return { event, area, ...(digest ? { digest } : {}), ...(validKind ? { kind: validKind } : {}) };
}
