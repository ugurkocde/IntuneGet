import {
  isMissingSkipAuditTableError,
  isSkipUnavailableResponse,
  SKIP_SECURITY_CHECK_UNAVAILABLE,
  SKIP_SECURITY_CHECK_UNAVAILABLE_MESSAGE,
} from './security-hold-skip-availability';

describe('isMissingSkipAuditTableError', () => {
  it.each([
    [{ code: 'PGRST205', message: "Could not find the table 'public.qa_security_hold_skips' in the schema cache" }],
    [{ code: '42P01', message: 'relation "public.qa_security_hold_skips" does not exist' }],
  ])('recognizes a missing table error %#', (error) => {
    expect(isMissingSkipAuditTableError(error)).toBe(true);
  });

  it.each([
    [null],
    [undefined],
    ['PGRST205'],
    [{ message: 'fetch failed' }],
    [{ code: '42501', message: 'permission denied for table qa_security_hold_skips' }],
    [{ code: '23505', message: 'duplicate key value' }],
    [{ code: 'PGRST204', message: "Could not find the 'x' column of 'qa_security_hold_skips' in the schema cache" }],
  ])('does not treat other errors as a missing table %#', (error) => {
    expect(isMissingSkipAuditTableError(error)).toBe(false);
  });
});

describe('isSkipUnavailableResponse', () => {
  it('matches only the coded 503', () => {
    expect(isSkipUnavailableResponse(503, { code: SKIP_SECURITY_CHECK_UNAVAILABLE })).toBe(true);
    expect(isSkipUnavailableResponse(503, { error: 'Security verdict data is temporarily unavailable.' })).toBe(false);
    expect(isSkipUnavailableResponse(500, { code: SKIP_SECURITY_CHECK_UNAVAILABLE })).toBe(false);
    expect(isSkipUnavailableResponse(503, null)).toBe(false);
  });
});

describe('unavailable message', () => {
  it('is plain text without em or en dashes', () => {
    expect(SKIP_SECURITY_CHECK_UNAVAILABLE_MESSAGE).not.toMatch(/[\u2013\u2014]/);
    expect(SKIP_SECURITY_CHECK_UNAVAILABLE_MESSAGE).toMatch(/not available/i);
  });
});
