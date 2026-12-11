/**
 * Opt-in "x64 devices only" targeting for Win32 apps (#2164).
 *
 * Intune's legacy applicableArchitectures value "x64" also applies to ARM64
 * devices that run x64 emulation. The packaging workflow expresses a strict
 * x64 target as applicableArchitectures "none" plus allowedArchitectures "x64"
 * when config.x64Only is the string 'true' and the app architecture is x64.
 */

export const X64_ONLY_BOOLEAN_MESSAGE = 'x64Only must be a boolean';
export const X64_ONLY_ARCHITECTURE_MESSAGE = 'x64Only is only supported for x64 Win32 apps';
export const X64_ONLY_SAME_APP_REVERT_MESSAGE =
  'This app is already limited to x64 devices. Intune cannot lift that in place, so a content update keeps it. Create a new app to remove the restriction.';

export const X64_ONLY_ARCHITECTURE_MISMATCH_MESSAGE =
  'This app is already limited to x64 devices, so a content update must use the x64 installer. Choose the x64 installer or create a new app.';

/** Same comparison the workflow makes: the architecture lower-cased, then exactly "x64". */
export function isX64Architecture(architecture: unknown): boolean {
  return typeof architecture === 'string' && architecture.toLowerCase() === 'x64';
}

/** Returns an error message for an invalid x64Only value, or null when it is absent or acceptable. */
export function validateX64Only(value: unknown, architecture: unknown, isWin32 = true): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'boolean') return X64_ONLY_BOOLEAN_MESSAGE;
  if (value && (!isWin32 || !isX64Architecture(architecture))) return X64_ONLY_ARCHITECTURE_MESSAGE;
  return null;
}

/** Validates x64Only inside an update policy deployment_config; null when it is absent or acceptable. */
export function validateDeploymentConfigX64Only(config: unknown): string | null {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  const record = config as Record<string, unknown>;
  const error = validateX64Only(record.x64Only, record.architecture);
  return error ? `deployment_config.${error}` : null;
}

/** True when a stored config record carries the opt-in, whatever architecture a later request uses. */
export function hasStoredX64OnlyOptIn(record: unknown): boolean {
  return Boolean(record) && typeof record === 'object' && !Array.isArray(record)
    && (record as Record<string, unknown>).x64Only === true;
}

/** Reads x64Only from a stored config record. Only an explicit boolean true on an x64 app opts in. */
export function parseX64OnlyFromRecord(record: unknown, architecture?: unknown): true | undefined {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return undefined;
  const value = record as Record<string, unknown>;
  return value.x64Only === true && isX64Architecture(architecture ?? value.architecture)
    ? true
    : undefined;
}
