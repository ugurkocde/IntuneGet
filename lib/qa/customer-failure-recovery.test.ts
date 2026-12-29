import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@/types/database';
import { QA_DEPLOYMENT_TEST_PSADT_CONFIG } from '@/lib/qa/deployment-test-config';
import {
  buildQaPackageIdentity, canonicalQaJson, compatiblePriorExecutionProfileReason, qaSha256,
} from '@/lib/qa/package-profile';
import { buildQaCatalogTestConfig } from '@/lib/qa/test-config';
import { reopenSupersededQaFailures } from './customer-failure-recovery';

const mocks = vi.hoisted(() => ({
  buildIdentity: vi.fn(),
  resolveDependencies: vi.fn(),
  verifyConsent: vi.fn(),
}));

vi.mock('@/lib/config', () => ({ getAppConfig: () => ({ app: { url: 'https://example.test' } }) }));
vi.mock('@/lib/qa/package-profile', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/qa/package-profile')>(),
  buildQaPackageIdentityFromWorkflowInput: mocks.buildIdentity,
}));
vi.mock('@/lib/winget-dependencies', () => ({
  resolveWingetPackageDependencies: mocks.resolveDependencies,
}));
vi.mock('@/lib/msp/consent-verification', () => ({
  verifyTenantConsent: mocks.verifyConsent,
}));

const oldProfile = 'A'.repeat(64);
const repairedProfile = 'B'.repeat(64);
const presentationProfile = 'C'.repeat(64);
const installerHash = 'D'.repeat(64);

function query(data: unknown, single = data) {
  const result = { data, error: null };
  const builder = {
    select: vi.fn(() => builder),
    eq: vi.fn(() => builder),
    gt: vi.fn((_field: string, _value: string) => builder),
    ilike: vi.fn(() => builder),
    is: vi.fn(() => builder),
    neq: vi.fn(() => builder),
    order: vi.fn(() => builder),
    limit: vi.fn(() => builder),
    update: vi.fn<(patch: Record<string, unknown>) => unknown>(() => builder),
    upsert: vi.fn(async (_patch: Record<string, unknown>) => ({ error: null })),
    maybeSingle: vi.fn(async () => ({ ...result, data: single })),
    then: (resolve: (value: typeof result) => unknown) => Promise.resolve(result).then(resolve),
  };
  return builder;
}

type Candidate = Database['public']['Tables']['qa_candidates']['Row'];

function fixture(
  candidateProfile = repairedProfile.toLowerCase(),
  outcome = 'Passed',
  jobOverrides: Partial<Database['public']['Tables']['packaging_jobs']['Row']> = {},
  candidateOverrides: Partial<Candidate> = {},
  linkedStatus = 'passed',
) {
  const job = {
    id: 'job', tenant_id: 'tenant', winget_id: 'Example.App', version: '1.0',
    architecture: 'x64', installer_sha256: installerHash, execution_profile_sha256: oldProfile,
    qa_candidate_id: 'candidate', status: 'qa_failed', error_code: 'QA_FAILED_EXECUTION_PROFILE',
    archived_at: null, cancelled_at: null, intune_app_id: null, is_auto_update: false,
    completed_at: '2026-12-19T03:00:00Z', qa_completed_at: '2026-12-19T03:00:00Z',
    created_at: '2026-12-19T02:00:00Z', updated_at: '2026-12-19T03:00:00Z',
    package_config: { sourceType: 'winget', architecture: 'x64', installerType: 'exe', installerSha256: installerHash },
    ...jobOverrides,
  };
  const candidate = {
    id: job.qa_candidate_id, status: 'passed', winget_id: job.winget_id, version: job.version,
    architecture: job.architecture, installer_sha256: job.installer_sha256,
    package_profile_sha256: candidateProfile, finished_at: '2026-12-19T04:42:00Z',
    ...candidateOverrides,
  };
  const resultRow = {
    outcome, winget_id: job.winget_id, tested_version: job.version,
    architecture: job.architecture, installer_sha256: job.installer_sha256,
  };
  const result = query(resultRow);
  const duplicateRows: { status: string }[] = [];
  const historyRows: { id: string }[] = [];
  const update = query(duplicateRows, { id: job.id });
  const scanRows = [job];
  const scan = query(scanRows);
  const checkpoint = query(null);
  const jobs = vi.fn().mockReturnValueOnce(scan).mockReturnValue(update);
  const candidateRows = [candidate];
  const candidates = query(candidateRows, job.qa_candidate_id
    ? { ...candidate, id: job.qa_candidate_id, status: linkedStatus }
    : null);
  const queries = {
    packaging_jobs: jobs,
    qa_automation_state: () => checkpoint,
    qa_candidates: () => candidates,
    qa_package_results: () => result,
    upload_history: () => query(historyRows),
  };
  const client = {
    from: vi.fn((table: keyof typeof queries) => queries[table]()),
  } as unknown as SupabaseClient<Database>;
  return { client, job, candidate, candidates, candidateRows, duplicateRows, historyRows, result, resultRow, scan, scanRows, jobs, checkpoint, update };
}

describe('reopenSupersededQaFailures', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.verifyConsent.mockResolvedValue({ verified: true });
    mocks.resolveDependencies.mockResolvedValue([]);
    mocks.buildIdentity.mockReturnValue({
      executionProfileSha256: repairedProfile,
      presentationProfileSha256: presentationProfile,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(['consent', 'rebuild', 'result'] as const)('retries the job interrupted during %s after the last completed job', async stage => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const deadline = Date.now() + 8_000;
    const { client, job, scan, scanRows, jobs, checkpoint, result, resultRow, update } = fixture();
    const previous = { ...job, id: 'first', tenant_id: '' };
    scanRows.unshift(previous);
    if (stage === 'consent') {
      mocks.verifyConsent.mockImplementationOnce(async () => {
        vi.setSystemTime(deadline);
        return { verified: true };
      });
    } else if (stage === 'rebuild') {
      mocks.resolveDependencies.mockImplementationOnce(async () => {
        vi.setSystemTime(deadline);
        return [];
      });
    } else {
      result.maybeSingle.mockImplementationOnce(async () => {
        vi.setSystemTime(deadline);
        return { data: resultRow, error: null };
      });
    }

    await expect(reopenSupersededQaFailures(client, deadline)).resolves.toBe(0);
    expect(update.update).not.toHaveBeenCalled();
    expect(checkpoint.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ value: { afterId: previous.id } }), { ignoreDuplicates: true },
    );

    const saved = checkpoint.upsert.mock.calls[0][0];
    checkpoint.maybeSingle.mockResolvedValueOnce({ data: saved, error: null });
    jobs.mockReturnValueOnce(scan);
    scan.gt.mockImplementationOnce((_field, afterId) => {
      scanRows.splice(0, scanRows.length, ...scanRows.filter(row => row.id > afterId));
      return scan;
    });

    await expect(reopenSupersededQaFailures(client, deadline + 8_000)).resolves.toBe(1);
    expect(scan.gt).toHaveBeenCalledWith('id', previous.id);
    expect(update.eq).toHaveBeenCalledWith('id', job.id);
    expect(checkpoint.update).toHaveBeenCalledWith(expect.objectContaining({ value: { afterId: null } }));
    expect(checkpoint.eq).toHaveBeenCalledWith('updated_at', saved.updated_at);
  });

  it('advances past a definitive consent denial even when it uses the remaining budget', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const deadline = Date.now() + 8_000;
    const { client, job, scanRows, checkpoint } = fixture();
    scanRows.push({ ...job, id: 'later' });
    mocks.verifyConsent.mockImplementationOnce(async () => {
      vi.setSystemTime(deadline);
      return { verified: false };
    });

    await expect(reopenSupersededQaFailures(client, deadline)).resolves.toBe(0);
    expect(checkpoint.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ value: { afterId: job.id } }), { ignoreDuplicates: true },
    );
    expect(info).toHaveBeenCalledOnce();
    expect(JSON.parse(info.mock.calls[0][0])).toEqual({
      event: 'qa_failure_recovery',
      visited: 1, examined: 1, reopened: 0, interruptedByDeadline: true,
      reasons: expect.objectContaining({ consent: 1 }),
    });
  });

  it('reopens a job under the repaired profile and guards the old profile', async () => {
    const { client, job, candidate, result, update } = fixture();

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(1);

    expect(mocks.resolveDependencies).toHaveBeenCalledWith({
      wingetId: job.winget_id, version: job.version, architecture: job.architecture,
      installerSha256: installerHash, installScope: 'machine',
    });
    expect(mocks.buildIdentity).toHaveBeenCalledWith(expect.objectContaining({
      callbackUrl: 'https://example.test/api/package/callback',
      qaOverride: false,
      installScope: 'machine',
      psadtConfig: JSON.stringify(QA_DEPLOYMENT_TEST_PSADT_CONFIG),
      packageDependencies: [],
    }));
    expect(result.eq).toHaveBeenCalledWith('package_profile_sha256', candidate.package_profile_sha256);
    expect(update.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'awaiting_qa',
      execution_profile_sha256: repairedProfile,
      presentation_profile_sha256: presentationProfile,
    }));
    expect(update.eq).toHaveBeenCalledWith('execution_profile_sha256', oldProfile);
    expect(update.eq).toHaveBeenCalledWith('updated_at', job.updated_at);
  });

  it.each([
    { title: 'compatible prior release', expectedReason: null, reopened: 1 },
    { title: 'reviewed Office installer', expectedReason: 'compatible-reviewed-install-exit-code-changed', reopened: 0 },
    { title: 'different PSADT configuration', expectedReason: 'compatible-execution-profile-changed', reopened: 0 },
    { title: 'unknown prior release', expectedReason: 'compatible-packager-history-unknown', reopened: 0 },
    { title: 'null packager commit', expectedReason: null, reopened: 0 },
  ])('handles a later pass with $title', async ({ title, expectedReason, reopened }) => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const real = await vi.importActual<typeof import('@/lib/qa/package-profile')>('@/lib/qa/package-profile');
    const office = title === 'reviewed Office installer';
    const wingetId = office ? 'Microsoft.Office' : 'Example.App';
    const displayName = office ? 'Microsoft Office' : 'Example';
    const identity = real.buildQaPackageIdentityFromWorkflowInput({
      wingetId, displayName, publisher: office ? 'Microsoft' : 'Example Corp',
      version: '16.0.20527.20150', architecture: 'x86', installerSha256: installerHash,
      installerType: 'exe', silentSwitches: office ? '/configure configuration.xml' : '/S', installScope: 'machine',
      uninstallCommand: `REGISTRY_UNINSTALL:${displayName}`,
      psadtConfig: JSON.stringify(QA_DEPLOYMENT_TEST_PSADT_CONFIG), packageDependencies: [],
    });
    const priorPackagerCommit = title === 'unknown prior release'
      ? 'f'.repeat(40)
      : '49277e83f5cf0b1576213835a9b8ff22f8d26588';
    const prior = JSON.parse(identity.canonicalJson);
    prior.toolchain.packagerCommit = priorPackagerCommit;
    if (title === 'different PSADT configuration') {
      prior.psadtConfig.reviewedInstallCompletionTimeoutMinutes = 30;
      prior.psadtConfigSha256 = qaSha256(canonicalQaJson(prior.psadtConfig));
    }
    const priorProfile = qaSha256(canonicalQaJson(prior));
    expect(qaSha256(identity.canonicalJson)).toBe(identity.executionProfileSha256);
    expect(compatiblePriorExecutionProfileReason(identity.canonicalJson, priorPackagerCommit, priorProfile))
      .toBe(expectedReason);
    if (title === 'null packager commit') prior.toolchain.packagerCommit = null;
    const { client, candidate, result, update } = fixture(priorProfile, 'Passed', {
      winget_id: wingetId, version: '16.0.20527.20150', architecture: 'x86',
      package_config: { sourceType: 'winget', architecture: 'x86', installerType: 'exe', installerSha256: installerHash },
    }, { test_config: { packageProfileCanonicalJson: canonicalQaJson(prior) } });
    mocks.buildIdentity.mockReturnValue(identity);

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(reopened);

    expect(JSON.parse(info.mock.calls[0][0]).reasons.profileMismatch).toBe(reopened ? 0 : 1);
    if (reopened) {
      expect(result.eq).toHaveBeenCalledWith('package_profile_sha256', candidate.package_profile_sha256);
      expect(update.update).toHaveBeenCalledWith(expect.objectContaining({
        status: 'awaiting_qa',
        execution_profile_sha256: identity.executionProfileSha256,
        presentation_profile_sha256: identity.presentationProfileSha256,
      }));
    } else {
      expect(result.select).not.toHaveBeenCalled();
      expect(update.update).not.toHaveBeenCalled();
    }
  });

  it.each([
    { title: 'reopens a matching', displayName: 'Microsoft Edge', reopened: 1 },
    { title: 'does not reopen a changed', displayName: 'Different registry identity', reopened: 0 },
  ])('$title customer job linked to an exact catalog-default pass', async ({ displayName, reopened }) => {
    const version = '159.0.4402.70';
    const installerUrl = 'https://download.microsoft.com/download/95817642-04c6-4382-ac01-c00310522ce2/MicrosoftEdgeEnterpriseX64.msi';
    const installerSha256 = '6C6096D6B599BC4D1B7B4B7EADC6FF8B727C7B3F31F2C01FE153E4467B9DF261';
    const app = { wingetId: 'Microsoft.Edge', name: 'Microsoft Edge', publisher: 'Microsoft', version };
    const installer = { Architecture: 'x64', InstallerUrl: installerUrl, InstallerSha256: installerSha256 };
    const catalog = buildQaCatalogTestConfig({
      app, manifest: { InstallerType: 'msi', Scope: 'machine' }, installer,
    });
    const profileInputs = {
      ...catalog, wingetId: app.wingetId, version, architecture: 'x64', installerSha256, installScope: catalog.scope,
    };
    const catalogProfile = buildQaPackageIdentity(profileInputs).executionProfileSha256;
    const deploymentProfile = buildQaPackageIdentity({
      ...profileInputs, profileKind: 'deployment-config',
    }).executionProfileSha256;
    const detectionRules = [{
      type: 'registry', keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\Microsoft_Edge',
      operator: 'greaterThanOrEqual', valueName: 'Version', detectionType: 'version',
      detectionValue: version, check32BitOn64System: false,
    }];
    const installCommand = 'msiexec /i "MicrosoftEdgeEnterpriseX64.msi" /qn /norestart ALLUSERS=1';
    const uninstallCommand = 'REGISTRY_UNINSTALL:Microsoft Edge';
    const { client, result, update } = fixture(catalogProfile, 'Passed', {
      winget_id: 'Microsoft.Edge', version, display_name: displayName, publisher: 'Microsoft',
      architecture: 'x64', installer_url: installerUrl, installer_sha256: installerSha256,
      installer_type: 'msi', install_scope: 'machine', install_command: installCommand,
      uninstall_command: uninstallCommand, execution_profile_sha256: deploymentProfile, detection_rules: detectionRules,
      package_config: {
        wingetId: 'Microsoft.Edge', version, displayName, publisher: 'Microsoft', architecture: 'x64',
        installerUrl, installerSha256, installerType: 'msi', installScope: 'machine', installCommand,
        uninstallCommand, detectionRules,
        psadtConfig: { deployMode: 'Silent', processesToClose: [{ name: 'msedge', description: 'Microsoft Edge' }] },
      },
    });
    const real = await vi.importActual<typeof import('@/lib/qa/package-profile')>('@/lib/qa/package-profile');
    mocks.buildIdentity.mockImplementation(real.buildQaPackageIdentityFromWorkflowInput);

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(reopened);

    if (reopened) {
      expect(result.eq).toHaveBeenCalledWith('package_profile_sha256', catalogProfile);
      expect(update.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'awaiting_qa' }));
      expect(update.update.mock.calls[0][0]).not.toHaveProperty('execution_profile_sha256');
      expect(update.eq).toHaveBeenCalledWith('execution_profile_sha256', deploymentProfile);
    } else {
      expect(result.select).not.toHaveBeenCalled();
      expect(update.update).not.toHaveBeenCalled();
    }
  });

  it('keeps the failure if the rebuilt identity differs from the passed profile', async () => {
    const { client, update } = fixture();
    mocks.buildIdentity.mockReturnValue({ executionProfileSha256: oldProfile });

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(0);

    expect(mocks.buildIdentity).toHaveBeenCalledOnce();
    expect(update.update).not.toHaveBeenCalled();
  });

  it('reopens matching profiles without changing either hash', async () => {
    const { client, update } = fixture(oldProfile);

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(1);

    expect(mocks.resolveDependencies).not.toHaveBeenCalled();
    expect(mocks.buildIdentity).not.toHaveBeenCalled();
    expect(update.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'awaiting_qa' }));
    const [patch] = update.update.mock.calls[0];
    expect(patch).not.toHaveProperty('execution_profile_sha256');
    expect(patch).not.toHaveProperty('presentation_profile_sha256');
  });

  it('finds an exact-profile pass for an unlinked failure and binds the candidate', async () => {
    const { client, job, candidate, candidates, scan, update } = fixture(
      oldProfile, 'Passed', { qa_candidate_id: null }, {
        id: 'newer', installer_sha256: installerHash.toLowerCase(),
      },
    );

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(1);

    expect(scan.select).toHaveBeenCalledWith('*');
    expect(scan.eq).not.toHaveBeenCalledWith('qa_candidates.status', 'passed');
    expect(candidates.eq).toHaveBeenCalledWith('status', 'passed');
    expect(candidates.eq).toHaveBeenCalledWith('winget_id', job.winget_id);
    expect(candidates.eq).toHaveBeenCalledWith('version', job.version);
    expect(candidates.eq).toHaveBeenCalledWith('architecture', job.architecture);
    expect(candidates.ilike).toHaveBeenCalledWith('installer_sha256', installerHash);
    expect(candidates.order).toHaveBeenCalledWith('finished_at', { ascending: false });
    expect(candidates.limit).toHaveBeenCalledWith(25);
    expect(update.is).toHaveBeenCalledWith('qa_candidate_id', null);
    expect(update.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'awaiting_qa', qa_candidate_id: candidate.id,
    }));
  });

  it.each(['superseded', 'failed', 'error'])('reopens a job when the linked candidate status is %s and its rebuilt profile passes', async (status) => {
    const { client, job, candidate, update } = fixture(
      undefined, 'Passed', {}, { id: 'newer' }, status,
    );

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(1);

    expect(update.eq).toHaveBeenCalledWith('qa_candidate_id', job.qa_candidate_id);
    expect(update.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'awaiting_qa', qa_candidate_id: candidate.id, execution_profile_sha256: repairedProfile,
    }));
  });

  it('rejects a newer pass for a different installer hash', async () => {
    const { client, candidates, result, update } = fixture(
      oldProfile, 'Passed', {}, { id: 'newer', installer_sha256: 'E'.repeat(64) }, 'failed',
    );

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(0);

    expect(candidates.ilike).toHaveBeenCalledWith('installer_sha256', installerHash);
    expect(result.select).not.toHaveBeenCalled();
    expect(update.update).not.toHaveBeenCalled();
  });

  it('rejects a newer pass when neither the stored nor rebuilt profile matches', async () => {
    const { client, result, update } = fixture(
      'E'.repeat(64), 'Passed', {}, { id: 'newer' }, 'superseded',
    );

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(0);

    expect(result.select).not.toHaveBeenCalled();
    expect(mocks.buildIdentity).toHaveBeenCalledOnce();
    expect(update.update).not.toHaveBeenCalled();
  });

  it('tries the linked pass before a newer accepted candidate', async () => {
    const { client, candidate, candidateRows, result, update } = fixture();
    candidateRows.unshift({
      ...candidate, id: 'newer', package_profile_sha256: oldProfile, finished_at: '2026-12-19T05:00:00Z',
    });

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(1);

    expect(result.eq.mock.calls).toEqual([['package_profile_sha256', candidate.package_profile_sha256]]);
    expect(update.update).toHaveBeenCalledWith(expect.objectContaining({ qa_candidate_id: candidate.id }));
  });

  it.each(['wrong profile', 'failed result', 'wrong result hash'])('binds the next candidate after a %s', async reason => {
    const { client, candidate, candidateRows, result, resultRow, update } = fixture();
    const wrongProfile = reason === 'wrong profile';
    candidateRows[0] = {
      ...candidate, package_profile_sha256: wrongProfile ? 'E'.repeat(64) : oldProfile,
    };
    candidateRows.push({ ...candidate, id: 'next', finished_at: '2026-12-19T04:30:00Z' });
    if (!wrongProfile) {
      result.maybeSingle.mockResolvedValueOnce({
        data: {
          ...resultRow,
          outcome: reason === 'failed result' ? 'Failed' : 'Passed',
          installer_sha256: reason === 'wrong result hash' ? 'F'.repeat(64) : installerHash,
        },
        error: null,
      });
    }

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(1);

    expect(result.eq.mock.calls).toEqual([
      ...(wrongProfile ? [] : [['package_profile_sha256', oldProfile]]),
      ['package_profile_sha256', candidate.package_profile_sha256],
    ]);
    expect(update.update).toHaveBeenCalledWith(expect.objectContaining({ qa_candidate_id: 'next' }));
    expect(update.neq).toHaveBeenCalledOnce();
    expect(mocks.verifyConsent).toHaveBeenCalledOnce();
  });

  it.each(['duplicate', 'history', 'consent'])('stops after the candidate query when %s blocks recovery', async reason => {
    const { client, candidate, candidateRows, duplicateRows, historyRows, candidates, result, update } = fixture();
    candidateRows.push({ ...candidate, id: 'next', package_profile_sha256: oldProfile });
    if (reason === 'duplicate') duplicateRows.push({ status: 'packaging' });
    if (reason === 'history') historyRows.push({ id: 'upload' });
    if (reason === 'consent') mocks.verifyConsent.mockResolvedValue({ verified: false });

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(0);

    expect(candidates.select).toHaveBeenCalledOnce();
    expect(result.select).not.toHaveBeenCalled();
    expect(mocks.resolveDependencies).not.toHaveBeenCalled();
    expect(update.update).not.toHaveBeenCalled();
  });

  it('skips consent and dependency resolution when no candidate passed after the failure', async () => {
    const { client, candidateRows, candidates, update } = fixture();
    candidateRows.length = 0;

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(0);

    expect(candidates.select).toHaveBeenCalledOnce();
    expect(mocks.verifyConsent).not.toHaveBeenCalled();
    expect(mocks.resolveDependencies).not.toHaveBeenCalled();
    expect(update.neq).not.toHaveBeenCalled();
    expect(client.from).not.toHaveBeenCalledWith('upload_history');
  });

  it('resolves dependencies once across several candidates', async () => {
    const { client, candidate, candidateRows, update } = fixture();
    candidateRows.unshift(
      { ...candidate, id: 'newest', package_profile_sha256: 'E'.repeat(64), finished_at: '2026-12-19T06:00:00Z' },
      { ...candidate, id: 'newer', package_profile_sha256: 'F'.repeat(64), finished_at: '2026-12-19T05:00:00Z' },
    );
    candidateRows[2] = { ...candidate, id: 'next' };

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(1);

    expect(mocks.resolveDependencies).toHaveBeenCalledOnce();
    expect(mocks.buildIdentity).toHaveBeenCalledOnce();
    expect(update.neq).toHaveBeenCalledOnce();
    expect(update.update).toHaveBeenCalledWith(expect.objectContaining({ qa_candidate_id: 'next' }));
  });

  it('uses only the stored profile and resolves dependencies once when resolution throws', async () => {
    const { client, candidate, candidateRows, result, update } = fixture();
    candidateRows.push(
      { ...candidate, id: 'next' },
      { ...candidate, id: 'stored', package_profile_sha256: oldProfile },
    );
    mocks.resolveDependencies.mockRejectedValue(new Error('Dependency lookup failed'));

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(1);

    expect(mocks.resolveDependencies).toHaveBeenCalledOnce();
    expect(mocks.buildIdentity).not.toHaveBeenCalled();
    expect(result.eq.mock.calls).toEqual([['package_profile_sha256', oldProfile]]);
    expect(update.update).toHaveBeenCalledWith(expect.objectContaining({ qa_candidate_id: 'stored' }));
    expect(update.update.mock.calls[0][0]).not.toHaveProperty('execution_profile_sha256');
  });

  it('skips a linked candidate with a null finish time', async () => {
    const { client, candidate, candidateRows, result, update } = fixture(undefined, 'Passed', {}, { finished_at: null });
    candidateRows.push({ ...candidate, id: 'finished', package_profile_sha256: oldProfile, finished_at: '2026-12-19T04:30:00Z' });

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(1);

    expect(result.eq.mock.calls).toEqual([['package_profile_sha256', oldProfile]]);
    expect(update.update).toHaveBeenCalledWith(expect.objectContaining({ qa_candidate_id: 'finished' }));
  });

  it('skips the recovery scan when its deadline has elapsed', async () => {
    const { client } = fixture();

    await expect(reopenSupersededQaFailures(client, Date.now() - 1)).resolves.toBe(0);

    expect(client.from).not.toHaveBeenCalled();
  });

  it('rebuilds the reviewed Office x86 timeout from the existing adapter', async () => {
    const real = await vi.importActual<typeof import('@/lib/qa/package-profile')>('@/lib/qa/package-profile');
    const wingetId = 'Microsoft.Office';
    const displayName = 'Microsoft Office';
    const publisher = 'Microsoft';
    const version = '16.0.20527.20150';
    const architecture = 'x86';
    const installCommand = 'setup.exe /configure configuration.xml';
    const uninstallCommand = 'REGISTRY_UNINSTALL:Microsoft Office';
    const reviewed = real.buildQaPackageIdentityFromWorkflowInput({
      wingetId, displayName, publisher, version, architecture, installerSha256: installerHash,
      installerType: 'exe', silentSwitches: '/configure configuration.xml', installScope: 'machine',
      uninstallCommand, psadtConfig: JSON.stringify(QA_DEPLOYMENT_TEST_PSADT_CONFIG), packageDependencies: [],
    });
    const previous = JSON.parse(reviewed.canonicalJson);
    expect(previous.psadtConfig.reviewedInstallCompletionTimeoutMinutes).toBe(45);
    delete previous.psadtConfig.reviewedInstallCompletionTimeoutMinutes;
    previous.psadtConfigSha256 = qaSha256(canonicalQaJson(previous.psadtConfig));
    const previousProfile = qaSha256(canonicalQaJson(previous));

    const { client, candidate, update } = fixture(reviewed.executionProfileSha256, 'Passed', {
      winget_id: wingetId, display_name: displayName, publisher, version, architecture,
      qa_candidate_id: null, execution_profile_sha256: previousProfile,
      package_config: { sourceType: 'winget', architecture, installerType: 'exe', installCommand, uninstallCommand },
    }, { id: 'reviewed-office' });
    mocks.buildIdentity.mockImplementation(real.buildQaPackageIdentityFromWorkflowInput);

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(1);

    expect(update.eq).toHaveBeenCalledWith('execution_profile_sha256', previousProfile);
    expect(update.update).toHaveBeenCalledWith(expect.objectContaining({
      qa_candidate_id: candidate.id, execution_profile_sha256: reviewed.executionProfileSha256,
    }));
  });

  it('skips the job when dependency resolution throws', async () => {
    const { client, update } = fixture();
    mocks.resolveDependencies.mockRejectedValueOnce(new Error('Dependency lookup failed'));

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(0);

    expect(mocks.resolveDependencies).toHaveBeenCalledOnce();
    expect(mocks.buildIdentity).not.toHaveBeenCalled();
    expect(update.update).not.toHaveBeenCalled();
  });

  it('requires an exact Passed result for the repaired profile', async () => {
    const { client, candidate, result, update } = fixture(undefined, 'Failed');

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(0);

    expect(result.eq).toHaveBeenCalledWith('package_profile_sha256', candidate.package_profile_sha256);
    expect(update.update).not.toHaveBeenCalled();
  });
});
