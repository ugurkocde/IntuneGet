/** Public display evidence only. It never authorizes deployment or a QA retry. */
export interface CustomerInstallerFindings {
  malicious: number | null;
  suspicious: number | null;
  totalEngines: number | null;
  analyzedAt: string | null;
  reportUrl: string;
}

export interface CustomerSecurityHoldSkip {
  actor: string;
  skippedAt: string;
  installerSha256: string;
  malicious: number | null;
  suspicious: number | null;
  totalEngines: number | null;
}

export type CustomerUpstreamReason = 'UPSTREAM_SOURCE_BACKOFF' | 'UPSTREAM_METADATA_MISMATCH' | 'UPSTREAM_VERSION_REMOVED' | 'UPSTREAM_INSTALLER_REPLACED';

export interface CustomerQaStatus {
  category: 'blocked_upstream' | 'installer_security_hold' | 'source_retry' | 'automatic_retry' | 'reputation_unknown' | 'publication' | 'queued' | 'testing' | 'unavailable';
  reasonCode?: CustomerUpstreamReason | 'VERSION_UNAVAILABLE' | 'PACKAGE_UNAVAILABLE' | 'ARCHITECTURE_UNAVAILABLE' | 'QA_SUPERSEDED_BY_NEWER_VERSION' | 'QA_RESULT_UNAVAILABLE' | 'PUBLICATION_BLOCKED';
  message: string;
  nextEventAt: string | null;
  installerFindings?: CustomerInstallerFindings;
}
