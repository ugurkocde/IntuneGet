import { describe, expect, it } from 'vitest';
import {
  INTUNE_DISPLAY_NAME_MAX_LENGTH,
  isValidIntuneDisplayName,
  normalizeIntuneDisplayName,
  resolveIntuneDisplayName,
} from './intune-display-name';

describe('custom Intune app name (#2162)', () => {
  it('treats an absent, null, empty or blank value as no override', () => {
    for (const value of [undefined, null, '', '   ']) {
      expect(normalizeIntuneDisplayName(value)).toEqual({ ok: true, value: undefined });
      expect(resolveIntuneDisplayName({ displayName: 'Mozilla Firefox', intuneDisplayName: value as string })).toBe('Mozilla Firefox');
    }
  });

  it('trims and accepts bounded Unicode names, keeping script-like text as data', () => {
    for (const name of [
      'Team \u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F} Firefox',
      'Firefox \u2764\uFE0F',
      'Update Only - Mozilla Firefox',
      'München 株式会社 🏢',
      "Firefox ' $env:USER ` $(whoami) \"x\"",
      'a'.repeat(INTUNE_DISPLAY_NAME_MAX_LENGTH),
    ]) {
      expect(isValidIntuneDisplayName(name)).toBe(true);
      expect(normalizeIntuneDisplayName(`  ${name}  `)).toEqual({ ok: true, value: name });
    }
    expect(resolveIntuneDisplayName({ displayName: 'Mozilla Firefox', intuneDisplayName: '  Update Only - Mozilla Firefox ' }))
      .toBe('Update Only - Mozilla Firefox');
  });

  it.each([
    'a'.repeat(INTUNE_DISPLAY_NAME_MAX_LENGTH + 1),
    '\nFirefox',
    'Fire\rfox',
    'Fire\tfox',
    'Fire\u0000fox',
    'Fire\u0085fox',
    '\u202EFirefox',
    '\u061CFirefox',
    'Fire\u200Bfox',
    'Fire\u2028fox',
    '\uFEFFFirefox',
    'Fire\u00ADfox',
    '\u180E',
    'Fire\u180Efox',
    '\u{E0001}Firefox',
    '\u034F',
    '\u3164',
    '\uFE0F',
    '\u2800',
    ' \u3164 \u034F ',
    '\u{1F3F4}\u{E0067}Firefox',
    '\ud800',
    '\udfff',
  ])('rejects control, bidi, invisible and malformed text: %j', (value) => {
    expect(isValidIntuneDisplayName(value)).toBe(false);
    expect(normalizeIntuneDisplayName(value)).toEqual({ ok: false });
    expect(resolveIntuneDisplayName({ displayName: 'Mozilla Firefox', intuneDisplayName: value })).toBe('Mozilla Firefox');
  });

  it.each([42, true, {}, ['Firefox']])('rejects non-string values: %j', (value) => {
    expect(normalizeIntuneDisplayName(value)).toEqual({ ok: false });
  });
});
