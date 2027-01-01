export const OVERLAPPING_UPDATE = 'Another request already started this update.';
export const POLICY_CHANGED_CANCELLED = 'The update policy changed before dispatch.';
export const SOURCE_CHECK_ERROR = 'UPDATE_SOURCE_UNVERIFIED';
export const SOURCE_CHECK_CANCELLED = 'Update source could not be verified before dispatch.';

// These requests stopped before dispatch. They do not consume a retry or explain a pause.
export const COUNTABLE_HISTORY = `status.neq.cancelled,error_message.is.null,error_message.not.in.("${SOURCE_CHECK_CANCELLED}","${OVERLAPPING_UPDATE}","${POLICY_CHANGED_CANCELLED}")`;

export function isSkippedAttempt(status: string, message: string): boolean {
  return status === 'cancelled' && [SOURCE_CHECK_CANCELLED, OVERLAPPING_UPDATE, POLICY_CHANGED_CANCELLED].includes(message);
}
