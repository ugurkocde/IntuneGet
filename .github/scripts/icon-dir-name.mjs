/**
 * icon-dir-name.mjs
 *
 * Winget ids change casing over time (for example Lode.LEM10 and lode.LEM10
 * are the same package). Icon directories live under public/icons/<winget id>,
 * so writing a second directory that differs only by case collides on
 * case-insensitive filesystems and fails the icon-directories guard test.
 * Always reuse the directory name that already exists on disk.
 */

export function canonicalIconDirName(wingetId, existingNames) {
  if (!wingetId) return wingetId;
  const names = Array.isArray(existingNames) ? existingNames : [];
  if (names.includes(wingetId)) return wingetId;
  const folded = wingetId.toLowerCase();
  for (const name of names) {
    if (typeof name === 'string' && name.toLowerCase() === folded) return name;
  }
  return wingetId;
}
