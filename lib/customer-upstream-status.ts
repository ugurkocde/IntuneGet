import type { CustomerQaStatus, CustomerUpstreamReason } from '@/types/customer-qa';

export type { CustomerUpstreamReason };

export function isCustomerUpstreamReason(code: string | null): code is CustomerUpstreamReason {
  return code === 'UPSTREAM_SOURCE_BACKOFF' || code === 'UPSTREAM_METADATA_MISMATCH' || code === 'UPSTREAM_VERSION_REMOVED' ||
    code === 'UPSTREAM_INSTALLER_REPLACED';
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
        : reasonCode === 'UPSTREAM_INSTALLER_REPLACED'
          ? 'The publisher replaced the installer for this version, so it can no longer be validated. You can choose another version in the catalog. We will keep checking for updated installer information.'
          : 'Validation status is temporarily unavailable. Next event: updated validation information.',
    nextEventAt: null,
  };
}
