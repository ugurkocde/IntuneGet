import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveWingetPackageDependencies, type PackagedWingetDependency } from '@/lib/winget-dependencies';
import { arePackageDependenciesCovered } from '@/lib/qa/dependency-reputation';
import { getCatalogSource } from '@/lib/catalog';
import { CuratedEvidenceMismatchError, isCuratedPackageId } from '@/lib/curated-catalog/core.mjs';
import { getApprovedCuratedRelease } from '@/lib/curated-catalog/server';
import { classifyQaFailure } from '@/lib/qa/classify';
import { createServerClient } from '@/lib/supabase';
import { loadInstallerSecurityHolds } from '@/lib/qa/installer-security-holds';
import { loadVerifiedSecurityHoldSkip } from '@/lib/qa/security-hold-skip';
import {
  getPackageCompatibilityBlock,
  type PackageCompatibilityBlockCode,
} from '@/lib/package-eligibility';
import type { QaClassification } from '@/types/qa';

export interface ExactQaPayloadKey {
  wingetId: string;
  version: string;
  architecture: string;
  installerSha256: string;
}

export function isCoveredCleanReputation(row: {
  virustotal_status?: unknown;
  virustotal_malicious?: unknown;
  virustotal_suspicious?: unknown;
  virustotal_total_engines?: unknown;
} | null | undefined): boolean {
  return row?.virustotal_status === 'clean' && row.virustotal_malicious === 0 &&
    row.virustotal_suspicious === 0 && typeof row.virustotal_total_engines === 'number' &&
    Number.isInteger(row.virustotal_total_engines) && row.virustotal_total_engines > 0;
}

export function exactPayloadReputationQuery(client: SupabaseClient, key: ExactQaPayloadKey) {
  return client.from('qa_package_results')
    .select('virustotal_status, virustotal_malicious, virustotal_suspicious, virustotal_total_engines')
    .eq('winget_id', key.wingetId).eq('tested_version', key.version)
    .eq('architecture', key.architecture).eq('installer_sha256', key.installerSha256)
    .order('tested_at_utc', { ascending: false })
    .order('virustotal_scanned_at_utc', { ascending: false, nullsFirst: false })
    .limit(1).maybeSingle();
}

export function exactPayloadMaliciousQuery(client: SupabaseClient, key: ExactQaPayloadKey) {
  return client.from('qa_package_results').select('virustotal_malicious, virustotal_total_engines')
    .eq('winget_id', key.wingetId).eq('tested_version', key.version)
    .eq('architecture', key.architecture).eq('installer_sha256', key.installerSha256)
    .gte('virustotal_malicious', 1).order('tested_at_utc', { ascending: false })
    .limit(1).maybeSingle();
}

export function exactPayloadFailureQuery(client: SupabaseClient, key: ExactQaPayloadKey) {
  return client.from('qa_package_results').select('tested_at_utc, phase_results, changes')
    .eq('winget_id', key.wingetId).eq('tested_version', key.version)
    .eq('architecture', key.architecture).eq('installer_sha256', key.installerSha256.toUpperCase())
    .eq('outcome', 'Failed').limit(1).maybeSingle();
}

export class QaGateError extends Error {
  readonly code = 'QA_FAILED_CURRENT_VERSION' as const;

  constructor(
    readonly details: {
      wingetId: string;
      testedVersion: string;
      testedAtUtc: string;
      architecture: string;
      classification: QaClassification;
    }
  ) {
    super(
      `Installation testing failed for ${details.wingetId} ${details.testedVersion} (${details.architecture})`
    );
    this.name = 'QaGateError';
  }
}

export class QaGateNotPassedError extends Error {
  readonly code = 'QA_NOT_PASSED_CURRENT_VERSION' as const;

  constructor(
    readonly details: {
      wingetId: string;
      version: string;
      architecture: string;
      installerSha256: string;
      packageProfileSha256: string;
      reason:
        | 'missing'
        | 'failed'
        | 'version'
        | 'architecture'
        | 'installer_sha256'
        | 'package_profile'
        | 'reputation';
    }
  ) {
    super(
      details.reason === 'reputation'
        ? `Installer reputation is not verified clean for ${details.wingetId} ${details.version} (${details.architecture})`
        : `Installation testing has not passed yet for ${details.wingetId} ${details.version} (${details.architecture})`
    );
    this.name = 'QaGateNotPassedError';
  }
}

export class QaSecurityGateError extends Error {
  readonly code = 'QA_SECURITY_FLAGGED_CURRENT_VERSION' as const;

  constructor(
    readonly details: {
      wingetId: string;
      version: string;
      architecture: string;
      malicious: number;
      totalEngines: number | null;
    }
  ) {
    super(
      `VirusTotal reported ${details.malicious} malicious verdict${details.malicious === 1 ? '' : 's'} for the ${details.wingetId} ${details.version} (${details.architecture}) installer`
    );
    this.name = 'QaSecurityGateError';
  }
}

export class QaCompatibilityGateError extends Error {
  readonly code = 'QA_PACKAGE_COMPATIBILITY_BLOCKED' as const;

  constructor(
    readonly details: {
      wingetId: string;
      version: string;
      architecture: string;
      installerSha256: string;
      blockCode: PackageCompatibilityBlockCode;
    }
  ) {
    super(
      `Automated deployment is unavailable for ${details.wingetId} ${details.version} (${details.architecture})`
    );
    this.name = 'QaCompatibilityGateError';
  }
}

export type AnyQaGateError =
  | QaGateError
  | QaGateNotPassedError
  | QaSecurityGateError
  | QaCompatibilityGateError;

export function isQaGateError(error: unknown): error is AnyQaGateError {
  return (
    error instanceof QaGateError ||
    error instanceof QaGateNotPassedError ||
    error instanceof QaSecurityGateError ||
    error instanceof QaCompatibilityGateError
  );
}

export function describeQaGateError(error: AnyQaGateError): string {
  if (error instanceof QaCompatibilityGateError) {
    return `${error.message}. This exact installer release has a reviewed compatibility block; a future corrected vendor release remains eligible for QA.`;
  }
  if (error instanceof QaSecurityGateError) {
    return `${error.message}. Packaging is blocked for this version until the finding is reviewed. Earlier versions with a clean verdict remain available.`;
  }
  if (error instanceof QaGateNotPassedError) {
    if (error.details.reason === 'reputation') {
      if (isCuratedPackageId(error.details.wingetId)) {
        return `${error.message}. Packaging remains paused until current installer security eligibility can be verified.`;
      }
      return `${error.message}. Packaging will resume after a clean VirusTotal verdict with engine coverage is available.`;
    }
    return `${error.message}. Automatic deployment will resume after the installation test passes.`;
  }
  const { classification, testedAtUtc } = error.details;
  return [
    error.message,
    `The failing result was recorded at ${testedAtUtc}.`,
    classification.evidence,
    classification.remediation,
  ].join(' ');
}

export async function enforceQaGate(input: {
  wingetId: string;
  version: string;
  architecture?: string;
  installerSha256?: string;
  packageProfileSha256?: string;
  /** The trusted resolver's bundle, when the caller already prepares dispatch. */
  resolvedPackageDependencies?: readonly Pick<PackagedWingetDependency, 'installerSha256'>[];
  requirePassed?: boolean;
  /** Resume relies on the skip even if reputation evidence has since changed. */
  securityHoldSkipped?: boolean;
  qaOverride?: boolean;
  sourceType?: 'winget' | 'custom' | 'curated';
  curatedReleaseId?: string;
  /** Optional job/tenant binding used strictly to verify an audited customer security hold skip. */
  jobId?: string;
  tenantId?: string;
}): Promise<void> {
  let verifiedSkipCache: Promise<boolean> | null = null;
  const hasVerifiedSecurityHoldSkip = (wingetId: string, version: string, architecture: string, sha256: string): Promise<boolean> => {
    if (!input.jobId || !input.tenantId) return Promise.resolve(false);
    if (!verifiedSkipCache) {
      verifiedSkipCache = loadVerifiedSecurityHoldSkip(createServerClient(), {
        jobId: input.jobId,
        tenantId: input.tenantId,
        wingetId,
        version,
        installerSha256: sha256,
      }).then(async (skip) => {
        if (!skip) return false;
        const { data, error } = await exactPayloadFailureQuery(createServerClient(), {
          wingetId, version, architecture, installerSha256: sha256,
        });
        if (error) throw new Error(`Could not read app-version QA result: ${error.message}`);
        if (data) throw new QaGateError({
          wingetId, testedVersion: version, architecture, testedAtUtc: data.tested_at_utc,
          classification: classifyQaFailure(data.phase_results, data.changes),
        });
        return true;
      });
    }
    return verifiedSkipCache;
  };
  if (isCuratedPackageId(input.wingetId) || input.sourceType === 'curated') {
    const { app, release } = getApprovedCuratedRelease(input.wingetId, input.version, input.curatedReleaseId);
    // The execution profile (default or a verified custom PSADT configuration)
    // is authorized by authorizeCuratedWorkflow on every dispatch. Comparing it
    // here against the tested hash would reject releases after any compatible
    // packager release and every MSP batch, which passes no profile.
    if (input.sourceType === 'custom' || input.qaOverride || (input.architecture || app.architecture) !== app.architecture ||
        (input.installerSha256 && input.installerSha256.toLowerCase() !== release.installerSha256.toLowerCase())) {
      throw new CuratedEvidenceMismatchError();
    }
    // Signed approval establishes the reviewed release, not its current
    // security eligibility. Explicitly released holds stay released; historic
    // QA verdict rows must not reinstate them or exclude Defender approvals.
    const hash = release.installerSha256.toLowerCase();
    const securityHold = (cause?: unknown) => Object.assign(new QaGateNotPassedError({
      wingetId: app.packageId, version: release.candidate.version,
      architecture: app.architecture, installerSha256: hash.toUpperCase(),
      packageProfileSha256: input.packageProfileSha256 || '', reason: 'reputation',
    }), cause === undefined ? {} : { cause });
    if (hash.length !== 64 || !/^[a-f0-9]{64}$/.test(hash) || hash === '0'.repeat(64)) throw securityHold();
    try {
      const holds = await loadInstallerSecurityHolds(createServerClient(), [hash]);
      if (holds.has(hash) || input.securityHoldSkipped) {
        const skipped = await hasVerifiedSecurityHoldSkip(app.packageId, release.candidate.version, app.architecture, hash);
        if (!skipped) throw securityHold();
      }
    } catch (error) {
      if (error instanceof QaGateNotPassedError || error instanceof QaGateError) throw error;
      throw securityHold(error);
    }
    return;
  }
  if (input.sourceType === 'custom') return;

  const architecture = (input.architecture || 'x64').toLowerCase();
  const installerSha256 = input.installerSha256?.trim().toUpperCase() || '';
  const packageProfileSha256 = input.packageProfileSha256?.trim().toUpperCase() || '';
  const reputationHold = (cause?: unknown) => Object.assign(new QaGateNotPassedError({
    wingetId: input.wingetId,
    version: input.version,
    architecture,
    installerSha256,
    packageProfileSha256,
    reason: 'reputation',
  }), cause === undefined ? {} : { cause });

  // Reviewed exact-payload compatibility blocks cannot be bypassed. These are
  // upstream or platform safety boundaries, not ordinary QA failures.
  if (installerSha256) {
    const compatibilityBlock = await getPackageCompatibilityBlock(createServerClient(), {
      wingetId: input.wingetId,
      version: input.version,
      architecture,
      installerSha256,
    });
    if (compatibilityBlock) {
      throw new QaCompatibilityGateError({
        wingetId: input.wingetId,
        version: input.version,
        architecture,
        installerSha256,
        blockCode: compatibilityBlock.code,
      });
    }
  }

  if (!installerSha256) throw reputationHold();
  if (input.securityHoldSkipped && !await hasVerifiedSecurityHoldSkip(input.wingetId, input.version, architecture, installerSha256)) {
    throw reputationHold();
  }

  // Security gate: a malicious VirusTotal verdict for this exact installer
  // blocks packaging even when the installability gate is overridden.
  if (installerSha256) {
    let securityResult;
    try {
      securityResult = await exactPayloadMaliciousQuery(createServerClient(), {
        wingetId: input.wingetId, version: input.version, architecture, installerSha256,
      });
    } catch (error) {
      throw reputationHold(error);
    }
    const { data: securityRow, error: securityError } = securityResult;
    if (securityError) throw reputationHold(securityError);
    const malicious = (securityRow?.virustotal_malicious as number | null) ?? 0;
    if (malicious >= 1) {
      const skipped = await hasVerifiedSecurityHoldSkip(input.wingetId, input.version, architecture, installerSha256);
      if (!skipped) {
        throw new QaSecurityGateError({
          wingetId: input.wingetId,
          version: input.version,
          architecture,
          malicious,
          totalEngines: (securityRow?.virustotal_total_engines as number | null) ?? null,
        });
      }
    }
  }

  // A successful lifecycle or an installability override does not establish
  // reputation. Only covered, clean evidence for these exact bytes can admit
  // packaging, unless the tenant admin recorded an exact-hash security skip.
  let reputationResult;
  try {
    reputationResult = await exactPayloadReputationQuery(createServerClient(), {
      wingetId: input.wingetId, version: input.version, architecture, installerSha256,
    });
  } catch (error) {
    throw reputationHold(error);
  }
  const { data: reputationRow, error: reputationError } = reputationResult;
  if (reputationError) throw reputationHold(reputationError);
  if (!isCoveredCleanReputation(reputationRow)) {
    const skipped = await hasVerifiedSecurityHoldSkip(input.wingetId, input.version, architecture, installerSha256);
    if (!skipped) throw reputationHold();
  }

  // Check the bundle being dispatched. Callers that only have a payload tuple
  // must resolve it first; a primary pass never covers stale prerequisites.
  let dependenciesCovered: boolean;
  try {
    const dependencies = input.resolvedPackageDependencies ?? await resolveWingetPackageDependencies({
      wingetId: input.wingetId, version: input.version, architecture, installerSha256,
    });
    dependenciesCovered = await arePackageDependenciesCovered(createServerClient(), dependencies);
  } catch (error) {
    throw reputationHold(error);
  }
  if (!dependenciesCovered) throw reputationHold();

  if (!input.requirePassed && input.qaOverride) return;

  const { data: passedRow, error: passedError } = installerSha256
    ? await createServerClient()
        .from('qa_package_results')
        .select('winget_id, tested_version, architecture, installer_sha256, outcome')
        .eq('winget_id', input.wingetId)
        .eq('tested_version', input.version)
        .eq('architecture', architecture)
        .eq('installer_sha256', installerSha256)
        .eq('outcome', 'Passed')
        .order('tested_at_utc', { ascending: false })
        .limit(1)
        .maybeSingle()
    : { data: null, error: null };
  if (passedError) throw new Error(`Could not read app-version QA result: ${passedError.message}`);
  if (passedRow) return;

  if (input.requirePassed) {
    const skipped = await hasVerifiedSecurityHoldSkip(input.wingetId, input.version, architecture, installerSha256);
    if (!skipped) {
      throw new QaGateNotPassedError({
        wingetId: input.wingetId,
        version: input.version,
        architecture,
        installerSha256,
        packageProfileSha256,
        reason: installerSha256 ? 'missing' : 'installer_sha256',
      });
    }
  }

  // The fallback checks version and architecture only. A display pass for
  // a different hash must never change this catalog decision.
  const row = await getCatalogSource().getQaResult(input.wingetId, undefined, { catalogOnly: true });

  if (
    !row ||
    row.tested_version !== input.version ||
    (input.architecture && row.architecture.toLowerCase() !== input.architecture.toLowerCase()) ||
    row.test_level !== 'psadt-package'
  ) {
    return;
  }

  if ((row.virustotal_malicious ?? 0) >= 1) {
    const skipped = await hasVerifiedSecurityHoldSkip(input.wingetId, input.version, architecture, installerSha256);
    if (!skipped) {
      throw new QaSecurityGateError({
        wingetId: row.winget_id,
        version: row.tested_version,
        architecture: row.architecture,
        malicious: row.virustotal_malicious ?? 0,
        totalEngines: row.virustotal_total_engines ?? null,
      });
    }
  }

  if (row.outcome !== 'Failed') return;

  throw new QaGateError({
    wingetId: row.winget_id,
    testedVersion: row.tested_version,
    testedAtUtc: row.tested_at_utc,
    architecture: row.architecture,
    classification: classifyQaFailure(row.phase_results, row.changes),
  });
}
