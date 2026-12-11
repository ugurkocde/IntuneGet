import { describe, expect, it } from 'vitest';
import { classifyPageError, validatePageErrorReport } from './page-error-report';

const report = { event: 'page_error', area: 'root' };

describe('classifyPageError', () => {
  it.each([
    [Object.assign(new Error(), { name: 'ChunkLoadError' }), 'chunk_load'],
    [new Error('Loading CSS chunk styles-12 failed'), 'chunk_load'],
    [new TypeError('Failed to fetch dynamically imported module'), 'chunk_load'],
    [new Error('Importing a module script failed'), 'chunk_load'],
    [new Error('error loading dynamically imported module'), 'chunk_load'],
    [new TypeError('Cannot read properties of undefined'), 'type_error'],
    [new ReferenceError('Missing variable'), 'reference_error'],
    [new SyntaxError('Unexpected token'), 'syntax_error'],
    [new RangeError('Invalid length'), 'range_error'],
    [new Error('Hydration failed'), 'hydration'],
    [new Error('Error while hydrating'), 'hydration'],
    [new Error('Text content did not match'), 'hydration'],
    [new Error('Minified React error #418'), 'hydration'],
    [new TypeError('Failed to fetch'), 'network'],
    [new TypeError('NetworkError when attempting to fetch resource'), 'network'],
    [new TypeError('Load failed'), 'network'],
    [new Error('Failed to fetch'), 'other'],
    [{ name: 'TypeError', message: 'Failed to fetch' }, 'other'],
    ['Hydration failed', 'other'],
  ])('classifies %s as %s', (error, kind) => {
    expect(classifyPageError(error)).toBe(kind);
  });

  it('returns only the kind for messages containing an email or URL', () => {
    const error = new TypeError('Failed to fetch https://example.test/tenant?email=person@example.test');
    expect(classifyPageError(error)).toBe('network');
  });
});

describe('validatePageErrorReport', () => {
  it.each([
    'chunk_load', 'type_error', 'reference_error', 'syntax_error',
    'range_error', 'hydration', 'network', 'other',
  ])('accepts kind %s', kind => {
    expect(validatePageErrorReport({ ...report, kind })).toEqual({ ...report, kind });
  });

  it.each([
    { ...report, kind: 'private message' },
    { ...report, kind: null },
    { ...report, kind: 'network', message: 'private message' },
  ])('rejects invalid kinds and extra keys', value => {
    expect(validatePageErrorReport(value)).toBeNull();
  });
});
