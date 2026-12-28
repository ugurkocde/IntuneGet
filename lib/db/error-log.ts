export function databaseErrorCode(code: unknown): string {
  return typeof code === 'string' && code ? code.slice(0, 16) : 'unknown';
}

export function databaseErrorText(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error && 'details' in error && 'hint' in error) {
    return `database error (code: ${databaseErrorCode(error.code)})`;
  }
  return undefined;
}

export function errorForLog(error: unknown): unknown {
  return databaseErrorText(error) ?? error;
}
