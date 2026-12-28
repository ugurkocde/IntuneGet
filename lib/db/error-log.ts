export function databaseErrorCode(code: unknown): string {
  return typeof code === 'string' && code ? code.slice(0, 16) : 'unknown';
}

// Keep the original Error and message for callers without serializing log metadata.
const wrappedErrors = new WeakMap<Error, string>();

export function registerDatabaseError<T extends Error>(wrapped: T, operation: string, code: unknown): T {
  wrappedErrors.set(wrapped, `${operation}: database error (code: ${databaseErrorCode(code)})`);
  return wrapped;
}

export function databaseOperationError(operation: string, error: { message: string; code?: string }): Error {
  return registerDatabaseError(new Error(`${operation}: ${error.message}`), operation, error.code);
}

export function databaseErrorText(error: unknown): string | undefined {
  if (error instanceof Error && wrappedErrors.has(error)) return wrappedErrors.get(error);
  if (error && typeof error === 'object' && 'code' in error && 'details' in error && 'hint' in error) {
    return `database error (code: ${databaseErrorCode(error.code)})`;
  }
  if (error && typeof error === 'object' && !(error instanceof Error) &&
      'message' in error && typeof error.message === 'string' && !('stack' in error) &&
      (Object.getPrototypeOf(error) === Object.prototype || Object.getPrototypeOf(error) === null)) {
    return 'database error (code: unknown)';
  }
  return undefined;
}

export function errorForLog(error: unknown): unknown {
  return databaseErrorText(error) ?? error;
}
