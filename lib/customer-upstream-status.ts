import type { CustomerQaStatus, CustomerUpstreamReason } from '@/types/customer-qa';

export type { CustomerUpstreamReason };

export function isCustomerUpstreamReason(code: string | null): code is CustomerUpstreamReason {
  return code === 'UPSTREAM_SOURCE_BACKOFF' || code === 'UPSTREAM_METADATA_MISMATCH' || code === 'UPSTREAM_VERSION_REMOVED';
}

/** Public copy is fixed. Producer messages and installer identities stay private. */
export function customerUpstreamStatus(code: string | null): CustomerQaStatus {
  const reasonCode = isCustomerUpstreamReason(code) ? code : undefined;
  return {
    category: 'blocked_upstream',
    ...(reasonCode ? { reasonCode } : {}),
    message: reasonCode === 'UPSTREAM_SOURCE_BACKOFF'
      ? 'Installer source checks are deferred. Next event: a scheduled source check.'
      : reasonCode === 'UPSTREAM_VERSION_REMOVED'
        ? "The publisher's download for this version is not available. You can choose another version in the catalog. We will keep checking this one."
        : 'Validation status is temporarily unavailable. Next event: updated validation information.',
    nextEventAt: null,
  };
}
