/**
 * Optional per-deployment Intune app name (#2162).
 *
 * The catalog display name stays the package identity used for packaging,
 * QA, detection and uninstall matching, job records and upload history. This
 * override only names the app created in Intune. It is plain data sent as a
 * JSON property and is never interpolated into a script or expression.
 */
export const INTUNE_DISPLAY_NAME_MAX_LENGTH = 256;
export const INTUNE_DISPLAY_NAME_RULE_MESSAGE =
  `Use up to ${INTUNE_DISPLAY_NAME_MAX_LENGTH} characters without line breaks, control or invisible formatting characters.`;

// Mirrors isValidDefaultCompanyName: no control, bidi, invisible or
// line-separator characters and no lone surrogates. Any Unicode format
// character (Cf, for example U+180E) is rejected too, so a name cannot be
// visually empty or hide text.
const FORBIDDEN_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u00AD\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/u;

function hasForbiddenCharacters(value: string): boolean {
  return /\p{Bidi_Control}/u.test(value)
    || /\p{Cf}/u.test(value)
    || FORBIDDEN_CHARACTERS.test(value)
    || /[\ud800-\udfff]/u.test(value);
}

/** A stored custom name: already trimmed, 1 to 256 characters, data only. */
export function isValidIntuneDisplayName(value: unknown): value is string {
  return typeof value === 'string'
    && value.length >= 1
    && value.length <= INTUNE_DISPLAY_NAME_MAX_LENGTH
    && value === value.trim()
    && !hasForbiddenCharacters(value);
}

export type IntuneDisplayNameResult = { ok: true; value: string | undefined } | { ok: false };

/**
 * Normalizes user input. Absent, null and blank values mean "use the catalog
 * name". Forbidden characters are rejected before trimming, so a leading line
 * break cannot be silently removed.
 */
export function normalizeIntuneDisplayName(value: unknown): IntuneDisplayNameResult {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== 'string' || hasForbiddenCharacters(value)) return { ok: false };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: undefined };
  return isValidIntuneDisplayName(trimmed) ? { ok: true, value: trimmed } : { ok: false };
}

/** The name to create in Intune: a valid override, otherwise the catalog name. */
export function resolveIntuneDisplayName(item: { displayName: string; intuneDisplayName?: unknown }): string {
  const custom = normalizeIntuneDisplayName(item.intuneDisplayName);
  return custom.ok && custom.value !== undefined ? custom.value : item.displayName;
}
