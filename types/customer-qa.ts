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

export interface CustomerQaStatus {
  category: 'blocked_upstream' | 'installer_security_hold' | 'source_retry' | 'reputation_unknown' | 'publication' | 'queued' | 'testing' | 'unavailable';
  reasonCode?: 'UPSTREAM_SOURCE_BACKOFF' | 'UPSTREAM_METADATA_MISMATCH' | 'VERSION_UNAVAILABLE' | 'PACKAGE_UNAVAILABLE' | 'ARCHITECTURE_UNAVAILABLE';
  message: string;
  nextEventAt: string | null;
  installerFindings?: CustomerInstallerFindings;
}
