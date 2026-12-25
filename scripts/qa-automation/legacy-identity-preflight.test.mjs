import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { matchesLegacyIdentityCorrection } from './legacy-identity-preflight.mjs';

const hash = input => createHash('sha256').update(input).digest('hex').toUpperCase();
function canonical(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonical);
  return Object.fromEntries(Object.keys(value).sort((a,b) => a.localeCompare(b)).map(k => [k, canonical(value[k])]));
}
const json = value => JSON.stringify(canonical(value));

function check(change = () => {}, changeExpected = () => {}, encodePrior = json) {
  const expected = {
    wingetId: 'Example.Editor', version: '1.0', architecture: 'x64',
    displayName: 'Editor', publisher: 'Example', packagerCommit: 'b'.repeat(40),
    installerUrl: 'https://example.org/editor.exe', installerSha256: hash('installer'),
    packageContentSha256: hash('content'), runId: '123', runAttempt: 2,
  };
  const prior = {
    schemaVersion: 4, profileKind: 'deployment-config', testLevel: 'psadt-package',
    app: { wingetId: expected.wingetId, displayName: expected.wingetId, publisher: 'IntuneGet QA',
      version: expected.version, architecture: expected.architecture },
    installer: { sha256: expected.installerSha256, installScope: 'user', silentArgs: '/quiet' },
    toolchain: { packagerCommit: 'a'.repeat(40) }, psadtConfig: { silent: true }, detectionRules: [],
  };
  const proposed = structuredClone(prior);
  Object.assign(proposed.app, { displayName: expected.displayName, publisher: expected.publisher });
  proposed.toolchain.packagerCommit = expected.packagerCommit;
  const row = {
    testId: 'github-123-2', github: { runId: '123', runAttempt: 2 }, outcome: 'Failed',
    profileKind: prior.profileKind, testLevel: prior.testLevel, testedVersion: expected.version,
    architecture: expected.architecture, installerSha256: expected.installerSha256,
    packageContentSha256: expected.packageContentSha256, packagerCommit: prior.toolchain.packagerCommit,
  };
  const receipt = {
    id: expected.wingetId, displayName: prior.app.displayName, publisher: prior.app.publisher,
    version: expected.version, architecture: expected.architecture, qaPackageResults: [row],
    installer: { url: expected.installerUrl, sha256: expected.installerSha256 },
  };
  change({ row, receipt, prior, proposed });
  for (const profile of [prior, proposed]) {
    profile.psadtConfigSha256 = hash(json(profile.psadtConfig));
    profile.detectionRulesSha256 = hash(json(profile.detectionRules));
  }
  const priorJson = encodePrior(prior, proposed);
  expected.priorProfileSha256 = hash(priorJson);
  expected.proposedProfileSha256 = hash(json(proposed));
  row.packageProfileSha256 = expected.priorProfileSha256;
  row.psadtConfigSha256 = prior.psadtConfigSha256;
  row.detectionRulesSha256 = prior.detectionRulesSha256;
  const bytes = Buffer.from(JSON.stringify(receipt));
  expected.receiptSha256 = hash(bytes);
  changeExpected(expected);
  return matchesLegacyIdentityCorrection(expected, bytes, priorJson, json(proposed));
}

test('verified placeholder replacement and approved pin only', () => assert.equal(check(), true));
for (const [name, change] of Object.entries({
  machine: ({ prior, proposed }) => prior.installer.installScope = proposed.installer.installScope = 'machine',
  version: ({ receipt }) => receipt.version = '2.0',
  architecture: ({ receipt }) => receipt.architecture = 'x86',
  scope: ({ proposed }) => proposed.installer.installScope = 'machine',
  arguments: ({ proposed }) => proposed.installer.silentArgs += ' /allusers',
  dependencies: ({ proposed }) => proposed.installer.packageDependencies = ['extra'],
  detection: ({ proposed }) => proposed.detectionRules.push({ value: 'extra' }),
  psadt: ({ proposed }) => proposed.psadtConfig.silent = false,
  unknown: ({ proposed }) => proposed.extra = true,
  catalog: ({ proposed }) => proposed.app.publisher = 'Other',
  pin: ({ proposed }) => proposed.toolchain.packagerCommit = 'c'.repeat(40),
  placeholder: ({ prior, receipt }) => prior.app.publisher = receipt.publisher = 'Other',
  url: ({ receipt }) => receipt.installer.url += '?changed',
  installer: ({ row }) => row.installerSha256 = hash('other'),
  content: ({ row }) => row.packageContentSha256 = hash('other'),
  verdict: ({ row }) => row.outcome = 'Passed',
  run: ({ row }) => row.github.runId = '124',
  attempt: ({ row }) => row.github.runAttempt = 1,
  testId: ({ row }) => row.testId = 'github-123-1',
  unbound: ({ row }) => delete row.github,
  ambiguous: ({ receipt, row }) => receipt.qaPackageResults.push(row),
})) test('rejects ' + name, () => assert.equal(check(change), false));

for (const key of ['priorProfileSha256', 'proposedProfileSha256', 'receiptSha256']) {
  test('requires independent ' + key, () => assert.equal(check(undefined, e => e[key] = hash('other')), false));
}

test('rejects noncanonical prior JSON even when its raw hash matches', () => {
  assert.equal(check(undefined, undefined, prior => JSON.stringify(prior, null, 2)), false);
});

test('rejects an incorrect embedded config digest even when both profiles and receipt agree', () => {
  assert.equal(check(undefined, undefined, (prior, proposed) => {
    prior.psadtConfigSha256 = proposed.psadtConfigSha256 = hash('wrong config');
    return json(prior);
  }), false);
});
