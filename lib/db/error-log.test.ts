import { describe, expect, it } from 'vitest';
import { errorForLog } from './error-log';

describe('errorForLog', () => {
  it('logs only the first 16 characters of a database code', () => {
    const error = { code: '0123456789abcdef-extra', message: 'private', details: 'private', hint: 'private' };
    expect(errorForLog(error)).toBe('database error (code: 0123456789abcdef)');
  });

  it('recognizes Postgrest errors that extend Error', () => {
    class DatabaseError extends Error {
      code = '23505';
      details = 'private';
      hint = null;
    }
    expect(errorForLog(new DatabaseError('private'))).toBe('database error (code: 23505)');
  });

  it.each(['', undefined, 42])('uses unknown for code %j', code => {
    expect(errorForLog({ code, details: null, hint: null })).toBe('database error (code: unknown)');
  });

  it('hides gateway messages without Postgrest metadata', () => {
    expect(errorForLog({ message: 'private' })).toBe('database error (code: unknown)');
  });

  it.each([{ message: 'ordinary', stack: 'trace' }, { message: 42 }])('preserves other objects', error => {
    expect(errorForLog(error)).toBe(error);
  });

  it('preserves ordinary errors', () => {
    const error = new Error('ordinary');
    expect(errorForLog(error)).toBe(error);
  });

  it('preserves Node errors with a code', () => {
    const error = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
    expect(errorForLog(error)).toBe(error);
  });
});
