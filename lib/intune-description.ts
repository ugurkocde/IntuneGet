/**
 * Utilities for building Intune app descriptions.
 */

export const INTUNE_APP_SOURCE_MARKER = 'Source: IntuneGet.com';

export interface IntuneDescriptionParams {
  description?: string;
  fallback: string;
  sourceMarker?: string;
}

const MARKER_WORD = 'winget';
/** ":" and the characters NFKC folds to it (vertical, small and fullwidth colon). */
const MARKER_COLON = /[:\uFE13\uFE55\uFF1A]/gu;
/** How far back from a colon to look for the word; longer gaps are not a marker. */
const LOOKBACK_CHARS = 64;

function foldMarkerLetters(text: string): string {
  // U+0130 and U+0131 are the letters a Unicode or Turkish-culture case fold
  // pairs with "i"; NFKC leaves them alone, so map them first.
  return text.normalize('NFKC').replace(/[\u0130\u0131]/g, 'i').toLowerCase();
}

function endsWithMarkerWord(before: string): boolean {
  // Compatibility characters can expand (U+2161 folds to "ii"), so try every
  // run of up to six code points rather than assuming one letter each.
  const points = Array.from(before);
  for (let length = 1; length <= MARKER_WORD.length && length <= points.length; length += 1) {
    if (foldMarkerLetters(points.slice(-length).join('')) === MARKER_WORD) return true;
  }
  return false;
}

/**
 * Replace every colon that follows the word "winget" (any case or Unicode
 * compatibility form, optional spaces between) so no line of the text can be
 * read as a "Winget: <id>" marker. Only the colon changes.
 */
export function neutraliseWingetMarkers(text: string): string {
  return text.replace(MARKER_COLON, (colon, offset: number) => {
    const window = text.slice(Math.max(0, offset - LOOKBACK_CHARS), offset);
    const before = window.trimEnd();
    if (!endsWithMarkerWord(before)) return colon;
    return before.length === window.length ? ' -' : '-';
  });
}

/**
 * The duplicate checks (hosted Check-DuplicateApp.ps1 and the self-hosted
 * packager) read the first "Winget: <id>" in an app's description to tell apps
 * with the same name apart; without one, any IntuneGet app of that name counts
 * as the same app. The generic fallback text carries the marker, so text taken
 * from the catalog must too. Any marker the catalog text happens to contain is
 * neutralised so the appended one is the only one a guard can read.
 *
 * The guards match case-insensitively (PowerShell -match folds with Unicode
 * rules, so U+0130 counts as "i"), so a plain /Winget:/i is not enough; see
 * neutraliseWingetMarkers. The sanitiser accepts a superset of what either
 * guard reads.
 */
export function withWingetMarker(description: string, wingetId: string): string {
  return `${neutraliseWingetMarkers(description.trim())}\nWinget: ${wingetId}`;
}

export function buildIntuneAppDescription({
  description,
  fallback,
  sourceMarker = INTUNE_APP_SOURCE_MARKER,
}: IntuneDescriptionParams): string {
  const trimmedDescription = description?.trim();
  const baseDescription = trimmedDescription || fallback.trim();
  const hasSourceMarker = baseDescription
    .toLowerCase()
    .includes(sourceMarker.toLowerCase());

  if (hasSourceMarker) {
    return baseDescription;
  }

  return `${baseDescription}\n${sourceMarker}`;
}
