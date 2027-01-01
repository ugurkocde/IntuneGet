export const OVERLAPPING_UPDATE = 'Another request already started this update.';
export const SOURCE_CHECK_ERROR = 'UPDATE_SOURCE_UNVERIFIED';
export const SOURCE_CHECK_CANCELLED = 'Update source could not be verified before dispatch.';

// Neither a cancelled verification nor a lost admission race reached dispatch.
export const COUNTABLE_HISTORY = `status.neq.cancelled,error_message.is.null,error_message.not.in.("${SOURCE_CHECK_CANCELLED}","${OVERLAPPING_UPDATE}")`;

export function isSkippedAttempt(status: string, message: string): boolean {
  return status === 'cancelled' && (message === SOURCE_CHECK_CANCELLED || message === OVERLAPPING_UPDATE);
}
