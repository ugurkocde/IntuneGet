import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(value, 'utf8').digest('hex').toUpperCase();
const validText = value => typeof value === 'string' && value.trim() !== '' && value === value.trim();
const commit = value => validText(value) && /^[a-f0-9]{40}$/.test(value);

// Match canonicalQaJson in lib/qa/package-profile.ts for JSON-only inputs.
function canonical(value) {
  return JSON.stringify(value, (_, entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    return Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)));
  });
}

function parseProfile(raw, expected) {
  if (!validText(raw) || digest(raw) !== expected) return null;
  const profile = JSON.parse(raw);
  if (canonical(profile) !== raw || profile?.profileKind !== 'deployment-config' ||
      profile.testLevel !== 'psadt-package' || profile.installer?.installScope !== 'user' ||
      !profile.psadtConfig || typeof profile.psadtConfig !== 'object' || Array.isArray(profile.psadtConfig) ||
      !Array.isArray(profile.detectionRules) ||
      digest(canonical(profile.psadtConfig)) !== profile.psadtConfigSha256 ||
      digest(canonical(profile.detectionRules)) !== profile.detectionRulesSha256) return null;
  return profile;
}

/**
 * Offline consistency check only. The caller must independently verify the
 * protected Workflows blob digest, failed result, current catalog and pin.
 * A match neither authenticates those sources nor permits adoption or dispatch.
 */
export function matchesLegacyIdentityCorrection(expected, receiptBytes, priorJson, proposedJson) {
  try {
    if (!Buffer.isBuffer(receiptBytes) || digest(receiptBytes) !== expected.receiptSha256) return false;
    const receipt = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(receiptBytes));
    const prior = parseProfile(priorJson, expected.priorProfileSha256);
    const proposed = parseProfile(proposedJson, expected.proposedProfileSha256);
    if (!prior || !proposed) return false;
    const { wingetId, version, architecture, displayName, publisher, runId, runAttempt,
      installerUrl, installerSha256, packageContentSha256, packagerCommit } = expected;
    if (![wingetId, version, displayName, publisher, installerUrl, runId].every(validText) ||
        !['x64', 'x86'].includes(architecture) || !installerUrl.startsWith('https://') ||
        ![installerSha256, packageContentSha256].every(hash => validText(hash) && /^[A-F0-9]{64}$/.test(hash)) ||
        !/^[1-9]\d*$/.test(runId) || !Number.isSafeInteger(runAttempt) || runAttempt < 1 ||
        !commit(packagerCommit) || !commit(prior.toolchain.packagerCommit) ||
        displayName === wingetId || publisher === 'IntuneGet QA') return false;

    if (receipt.id !== wingetId || prior.app.wingetId !== wingetId ||
        receipt.version !== version || prior.app.version !== version ||
        receipt.architecture !== architecture || prior.app.architecture !== architecture ||
        prior.app.displayName !== wingetId || receipt.displayName !== wingetId ||
        prior.app.publisher !== 'IntuneGet QA' || receipt.publisher !== prior.app.publisher ||
        receipt.installer.url !== installerUrl || receipt.installer.sha256 !== installerSha256 ||
        prior.installer.sha256 !== installerSha256 || !Array.isArray(receipt.qaPackageResults)) return false;

    const testId = `github-${runId}-${runAttempt}`;
    const matches = receipt.qaPackageResults.filter(row => row.testId === testId ||
      (row.github?.runId === runId && row.github?.runAttempt === runAttempt));
    if (matches.length !== 1) return false;
    const [row] = matches;
    if (row.testId !== testId || row.github?.runId !== runId || row.github.runAttempt !== runAttempt ||
        row.outcome !== 'Failed' || row.testLevel !== prior.testLevel || row.profileKind !== prior.profileKind ||
        row.testedVersion !== version || row.architecture !== architecture || row.installerSha256 !== installerSha256 ||
        row.packageContentSha256 !== packageContentSha256 || row.packageProfileSha256 !== expected.priorProfileSha256 ||
        row.packagerCommit !== prior.toolchain.packagerCommit || row.psadtConfigSha256 !== prior.psadtConfigSha256 ||
        row.detectionRulesSha256 !== prior.detectionRulesSha256) return false;

    // Reconstruct from the failed profile so even unknown execution fields are bound.
    prior.app.displayName = displayName;
    prior.app.publisher = publisher;
    prior.toolchain.packagerCommit = packagerCommit;
    return canonical(prior) === proposedJson;
  } catch {
    return false;
  }
}
