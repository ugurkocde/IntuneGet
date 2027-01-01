import { extractSilentSwitches } from '@/lib/msp/silent-switches';
import { applyApplicationPackagingAdapter } from '@/lib/packaging-adapters';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import {
  canonicalQaJson, QA_PSADT_TOOLCHAIN, validateCurrentQaPackageProfile,
  validateRecordedQaPackageProfile,
} from './package-profile';

type ProfileWitness = Parameters<typeof validateRecordedQaPackageProfile>[0];
export const REVIEWED_INSTALL_TIMEOUT_CORRECTION = 'reviewed-install-timeout@2362';
export const REVIEWED_UNINSTALL_TIMEOUT_CORRECTION = 'reviewed-uninstall-timeout@2770';
export interface RepairProfileCorrectionInput {
  contract: string;
  expectedOldProfile: string;
  expectedNewProfile: string;
  requiredPackagerCommit: string;
  old: ProfileWitness;
  current: ProfileWitness;
}
type LineageProof = {valid: true; oldProfile: string; newProfile: string} | {valid: false; reason: string};
const denied = (reason: string): LineageProof => ({valid: false, reason});
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

/**
 * Frozen comparison witness for the four unconditional MSI replacements fixed
 * by IntuneGet PR #1779 (2f924d49ed79530a376980efa9874a218b9677b7).
 * Never use this value as an install command or write it to a new candidate.
 */
function legacyStrip1779(args: string): string {
  return args
    .replace(/\/[ixp]\s+"[^"]+"\s*/gi, '')
    .replace(/\/[ixp]\s+\{[^}]+\}\s*/gi, '')
    .replace(/\/[ixp]\s+\S+\.(msi|msp)\s*/gi, '')
    .replace(/\/[ixp]\s+/gi, '')
    .trim();
}

function reviewedTimeoutCorrectionDenial(
  uninstall: boolean,
  wingetId: unknown,
  old: Record<string, unknown>,
  current: Record<string, unknown>,
  oldConfig: Record<string, unknown>,
  currentConfig: Record<string, unknown>,
): string | null {
  const app = uninstall ? 'microsoft.powertoys' : 'microsoft.office';
  if (typeof wingetId !== 'string' || wingetId.toLowerCase() !== app) {
    return 'correction_lineage_unproven';
  }
  const key = uninstall ? 'uninstallCompletionTimeoutMinutes' : 'reviewedInstallCompletionTimeoutMinutes';
  const reviewed = applyApplicationPackagingAdapter(wingetId, DEFAULT_PSADT_CONFIG)[key];
  const oldCanonicalPsadt = record(old.psadtConfig);
  const currentCanonicalPsadt = record(current.psadtConfig);
  const oldPsadt = record(oldConfig.psadtConfig);
  const currentPsadt = record(currentConfig.psadtConfig);
  if (!oldCanonicalPsadt || !currentCanonicalPsadt || !oldPsadt || !currentPsadt ||
    typeof reviewed !== 'number' || !Number.isInteger(reviewed) || (uninstall ? reviewed !== 15 : reviewed < 1 || reviewed > 60) ||
    (oldPsadt[key] !== undefined && oldPsadt[key] !== (uninstall ? 5 : 0)) || oldCanonicalPsadt[key] !== oldPsadt[key] ||
    currentPsadt[key] !== reviewed || currentCanonicalPsadt[key] !== reviewed) {
    return 'correction_lineage_unproven';
  }

  // Compare both the hashed profile and the actual workflow inputs, including
  // dependency download URLs and presentation fields absent from the profile.
  const withoutTimeout = (psadt: Record<string, unknown>) => {
    const { [key]: _timeout, ...rest } = psadt;
    return rest;
  };
  const canonicalWitness = (profile: Record<string, unknown>, psadt: Record<string, unknown>) => {
    const { psadtConfigSha256: _psadtSha, ...rest } = profile;
    if (uninstall) {
      const { packagerCommit: _pin, ...toolchain } = record(profile.toolchain)!;
      rest.toolchain = toolchain;
    }
    return canonicalQaJson({ ...rest, psadtConfig: withoutTimeout(psadt) });
  };
  const workflowWitness = (config: Record<string, unknown>, psadt: Record<string, unknown>) => {
    const { packageProfileCanonicalJson: _profile, packageProfileSha256: _profileSha,
      executionProfileSha256: _executionSha, psadtConfigSha256: _psadtSha, ...rest } = config;
    return canonicalQaJson({ ...rest, psadtConfig: withoutTimeout(psadt) });
  };
  if (canonicalWitness(old, oldCanonicalPsadt) !== canonicalWitness(current, currentCanonicalPsadt) ||
    workflowWitness(oldConfig, oldPsadt) !== workflowWitness(currentConfig, currentPsadt)) {
    return 'unrelated_execution_change';
  }
  return null;
}

/**
 * Proves only the narrow old-to-new execution lineage. This does not authorize
 * insertion, adoption, a grant, dispatch or customer admission. The caller must
 * derive `current` from the exact trusted manifest and server defaults, and the
 * locked database transaction must independently enforce every admission gate.
 */
export function proveRepairProfileCorrection(input: RepairProfileCorrectionInput): LineageProof {
  const uninstall = input.contract === REVIEWED_UNINSTALL_TIMEOUT_CORRECTION;
  if (input.contract !== 'exe-embedded-msi-target@1779' && input.contract !== REVIEWED_INSTALL_TIMEOUT_CORRECTION && !uninstall) {
    return denied('correction_contract_unknown');
  }
  if (!/^[A-F0-9]{64}$/.test(input.expectedOldProfile) || !/^[A-F0-9]{64}$/.test(input.expectedNewProfile) ||
    input.expectedOldProfile !== input.old.candidatePackageProfileSha256 ||
    input.expectedNewProfile !== input.current.candidatePackageProfileSha256) return denied('profile_cas_mismatch');
  if (input.requiredPackagerCommit !== QA_PSADT_TOOLCHAIN.packagerCommit) return denied('required_pin_mismatch');
  const before = validateRecordedQaPackageProfile(input.old);
  const after = validateCurrentQaPackageProfile(input.current);
  if (!before.valid || !after.valid) return denied('profile_invalid');
  const old = record(JSON.parse(before.canonicalJson));
  const current = record(JSON.parse(after.canonicalJson));
  const oldInstaller = record(old?.installer), currentInstaller = record(current?.installer);
  const oldConfig = record(input.old.testConfig), currentConfig = record(input.current.testConfig);
  const toolchain = record(current?.toolchain);
  if (!old || !current || !oldInstaller || !currentInstaller || !oldConfig || !currentConfig ||
    old.profileKind !== 'deployment-config' || current.profileKind !== 'deployment-config' ||
    toolchain?.packagerCommit !== input.requiredPackagerCommit) return denied('profile_kind_or_pin_invalid');
  if (uninstall || input.contract === REVIEWED_INSTALL_TIMEOUT_CORRECTION) {
    const reason = reviewedTimeoutCorrectionDenial(uninstall, input.current.candidateWingetId, old, current, oldConfig, currentConfig);
    return reason ? denied(reason) : {valid: true, oldProfile: before.packageProfileSha256, newProfile: after.packageProfileSha256};
  }
  const args = currentInstaller.silentArgs, oldArgs = oldInstaller.silentArgs;
  // The fixed extractor must preserve an EXE argument tail, not strip an outer
  // launcher. Limit the legacy JS/Postgres comparison to printable ASCII.
  if (currentInstaller.sourceType !== 'exe' || oldInstaller.sourceType !== 'exe' ||
    typeof args !== 'string' || typeof oldArgs !== 'string' || !/^[\x20-\x7e]+$/.test(args) ||
    args === oldArgs || extractSilentSwitches(args, 'exe') !== args || legacyStrip1779(args) !== oldArgs) {
    return denied('correction_lineage_unproven');
  }
  const withoutCorrection = (profile: Record<string, unknown>): string => {
    const copy = structuredClone(profile);
    delete (copy.installer as Record<string, unknown>).silentArgs;
    delete (copy.toolchain as Record<string, unknown>).packagerCommit;
    return canonicalQaJson(copy);
  };
  if (withoutCorrection(old) !== withoutCorrection(current) ||
    canonicalQaJson(oldConfig.psadtConfig) !== canonicalQaJson(currentConfig.psadtConfig) ||
    canonicalQaJson(oldConfig.detectionRules) !== canonicalQaJson(currentConfig.detectionRules)) {
    return denied('unrelated_execution_change');
  }
  return {valid: true, oldProfile: before.packageProfileSha256, newProfile: after.packageProfileSha256};
}
