import { describe, it, expect } from 'vitest';
import { canonicalIconDirName } from '../icon-dir-name.mjs';

/**
 * Winget ids change casing over time (Lode.LEM10 vs lode.LEM10). The icon
 * fetcher must reuse the directory that already exists on disk instead of
 * creating a second directory that differs only by case, which breaks
 * checkouts on case-insensitive filesystems and fails the icon-directories
 * guard test.
 */
describe('canonicalIconDirName', () => {
  it('keeps the winget id when no directory exists yet', () => {
    expect(canonicalIconDirName('Contoso.NewApp', [])).toBe('Contoso.NewApp');
    expect(canonicalIconDirName('Contoso.NewApp', ['Other.App'])).toBe('Contoso.NewApp');
  });

  it('keeps an exact match unchanged', () => {
    expect(canonicalIconDirName('Lode.LEM10', ['Lode.LEM10', 'Other.App'])).toBe('Lode.LEM10');
  });

  it('reuses the existing directory when only the casing differs', () => {
    expect(canonicalIconDirName('lode.LEM10', ['Lode.LEM10'])).toBe('Lode.LEM10');
    expect(canonicalIconDirName('Lode.LEM10', ['lode.LEM10'])).toBe('lode.LEM10');
  });

  it('maps two casings in one batch onto the first directory created', () => {
    const created: string[] = [];
    const first = canonicalIconDirName('Lode.LEM10', created);
    created.push(first);
    const second = canonicalIconDirName('lode.LEM10', created);
    expect(second).toBe(first);
    expect(new Set(created.map(name => name.toLowerCase())).size).toBe(created.length);
  });
});
