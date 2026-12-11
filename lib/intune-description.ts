/**
 * Utilities for building Intune app descriptions.
 */

export const INTUNE_APP_SOURCE_MARKER = 'Source: IntuneGet.com';

export interface IntuneDescriptionParams {
  description?: string;
  fallback: string;
  sourceMarker?: string;
}

/**
 * The duplicate checks (hosted Check-DuplicateApp.ps1 and the self-hosted
 * packager) read the first "Winget: <id>" in an app's description to tell apps
 * with the same name apart; without one, any IntuneGet app of that name counts
 * as the same app. The generic fallback text carries the marker, so text taken
 * from the catalog must too. Any "Winget:" the catalog text happens to contain
 * is neutralised so the appended marker is the only one a guard can read.
 */
export function withWingetMarker(description: string, wingetId: string): string {
  return `${description.trim().replace(/Winget:/gi, 'Winget -')}\nWinget: ${wingetId}`;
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
