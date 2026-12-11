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
// line-separator characters and no lone surrogates. Any other Unicode format
// character (Cf, for example U+180E) is rejected too, except the tag
// characters inside a well-formed subdivision flag emoji.
const FORBIDDEN_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u00AD\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/u;
const SUBDIVISION_FLAG = /\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{2,6}\u{E007F}/gu;
// Characters that render as nothing: whitespace, default-ignorable code
// points (U+034F, U+3164, U+FE0F and similar), combining marks on their own,
// and blank glyphs that are not default-ignorable.
const NON_VISIBLE = /[\s\p{Default_Ignorable_Code_Point}\p{M}\u2800\u115F\u1160\uFFA0\u3164]/gu;

function hasForbiddenCharacters(value: string): boolean {
  const withoutFlags = value.replace(SUBDIVISION_FLAG, '\u{1F3F4}');
  return /\p{Bidi_Control}/u.test(value)
    || /\p{Cf}/u.test(withoutFlags)
    || FORBIDDEN_CHARACTERS.test(value)
    || /[\ud800-\udfff]/u.test(value);
}

function hasVisibleCharacter(value: string): boolean {
  return value.replace(NON_VISIBLE, '').length > 0;
}

/** A stored custom name: already trimmed, 1 to 256 characters, data only. */
export function isValidIntuneDisplayName(value: unknown): value is string {
  return typeof value === 'string'
    && value.length >= 1
    && value.length <= INTUNE_DISPLAY_NAME_MAX_LENGTH
    && value === value.trim()
    && !hasForbiddenCharacters(value)
    && hasVisibleCharacter(value);
}

export type IntuneDisplayNameResult = { ok: true; value: string | undefined } | { ok: false };

/**
 * Normalizes user input. Absent, null and blank values mean "use the catalog
 * name"; a value made only of invisible characters is rejected. Forbidden characters are rejected before trimming, so a leading line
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
