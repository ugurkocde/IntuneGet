import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@/types/database';
import { QA_DEPLOYMENT_TEST_PSADT_CONFIG } from '@/lib/qa/deployment-test-config';
import { reopenSupersededQaFailures } from './customer-failure-recovery';

const mocks = vi.hoisted(() => ({
  buildIdentity: vi.fn(),
  resolveDependencies: vi.fn(),
  verifyConsent: vi.fn(),
}));

vi.mock('@/lib/config', () => ({ getAppConfig: () => ({ app: { url: 'https://example.test' } }) }));
vi.mock('@/lib/qa/package-profile', () => ({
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

function query(data: unknown) {
  const result = { data, error: null };
  const builder = {
    select: vi.fn(() => builder),
    eq: vi.fn(() => builder),
    is: vi.fn(() => builder),
    neq: vi.fn(() => builder),
    order: vi.fn(() => builder),
    limit: vi.fn(() => builder),
    update: vi.fn<(patch: Record<string, unknown>) => unknown>(() => builder),
    maybeSingle: vi.fn(async () => result),
    then: (resolve: (value: typeof result) => unknown) => Promise.resolve(result).then(resolve),
  };
  return builder;
}

function fixture(candidateProfile = repairedProfile.toLowerCase(), outcome = 'Passed') {
  const job = {
    id: 'job', tenant_id: 'tenant', winget_id: 'Example.App', version: '1.0',
    architecture: 'x64', installer_sha256: installerHash, execution_profile_sha256: oldProfile,
    qa_candidate_id: 'candidate', status: 'qa_failed', error_code: 'QA_FAILED_EXECUTION_PROFILE',
    archived_at: null, cancelled_at: null, intune_app_id: null, is_auto_update: false,
    completed_at: '2026-12-19T03:00:00Z', qa_completed_at: '2026-12-19T03:00:00Z',
    created_at: '2026-12-19T02:00:00Z', updated_at: '2026-12-19T03:00:00Z',
    package_config: { sourceType: 'winget', architecture: 'x64', installerType: 'exe', installerSha256: installerHash },
  };
  const candidate = {
    id: job.qa_candidate_id, status: 'passed', winget_id: job.winget_id, version: job.version,
    architecture: job.architecture, installer_sha256: installerHash,
    package_profile_sha256: candidateProfile, finished_at: '2026-12-19T04:42:00Z',
  };
  const result = query({
    outcome, winget_id: job.winget_id, tested_version: job.version,
    architecture: job.architecture, installer_sha256: installerHash,
  });
  const update = query({ id: job.id });
  const jobs = vi.fn().mockReturnValueOnce(query([job])).mockReturnValueOnce(query([])).mockReturnValueOnce(update);
  const queries = {
    packaging_jobs: jobs,
    qa_candidates: () => query(candidate),
    qa_package_results: () => result,
    upload_history: () => query([]),
  };
  const client = {
    from: vi.fn((table: keyof typeof queries) => queries[table]()),
  } as unknown as SupabaseClient<Database>;
  return { client, job, candidate, result, update };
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

  it('keeps the failure if the rebuilt identity differs from the passed profile', async () => {
    const { client, update } = fixture();
    mocks.buildIdentity.mockReturnValue({ executionProfileSha256: oldProfile });

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(0);

    expect(mocks.buildIdentity).toHaveBeenCalledOnce();
    expect(update.update).not.toHaveBeenCalled();
  });

  it('reopens matching profiles without rebuilding or changing either hash', async () => {
    const { client, update } = fixture(oldProfile);

    await expect(reopenSupersededQaFailures(client)).resolves.toBe(1);

    expect(mocks.resolveDependencies).not.toHaveBeenCalled();
    expect(mocks.buildIdentity).not.toHaveBeenCalled();
    expect(update.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'awaiting_qa' }));
    const [patch] = update.update.mock.calls[0];
    expect(patch).not.toHaveProperty('execution_profile_sha256');
    expect(patch).not.toHaveProperty('presentation_profile_sha256');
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
