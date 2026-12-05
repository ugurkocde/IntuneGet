import { NextRequest, NextResponse } from 'next/server';

const mocks = vi.hoisted(() => ({
  parseAccessToken: vi.fn(),
  isSupabaseServerConfigured: vi.fn(),
  resolveTargetTenantId: vi.fn(),
  loadInstallerSecurityHolds: vi.fn(),
  getPackageCompatibilityBlock: vi.fn(),
  getById: vi.fn(),
  from: vi.fn(),
}));

vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: mocks.parseAccessToken }));
vi.mock('@/lib/supabase', () => ({
  isSupabaseServerConfigured: mocks.isSupabaseServerConfigured,
  createServerClient: () => ({ from: mocks.from }),
}));
vi.mock('@/lib/db', () => ({ getDatabase: () => ({ jobs: { getById: mocks.getById } }) }));
vi.mock('@/lib/msp/tenant-resolution', () => ({ resolveTargetTenantId: mocks.resolveTargetTenantId }));
vi.mock('@/lib/qa/installer-security-holds', () => ({
  loadInstallerSecurityHolds: mocks.loadInstallerSecurityHolds,
  installerSecurityReason: (n: number) =>
    n === 0 ? 'VirusTotal: awaiting engine coverage, rechecking daily'
      : n === 1 ? 'VirusTotal: 1 engine flagged, rechecking daily'
        : 'VirusTotal refused execution for this installer hash.',
}));
vi.mock('@/lib/package-eligibility', () => ({
  getPackageCompatibilityBlock: mocks.getPackageCompatibilityBlock,
}));

import { POST } from './route';

const JOB_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ID = 'tenant-a';
const HASH = 'bf7e929294f116077806470c0b0cfb2be0c689db653d56b3d19c14ef878b485c';
const OTHER_HASH = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function makeJob(overrides: Record<string, unknown> = {}) {
  return {
    id: JOB_ID,
    user_id: 'user-owner',
    user_email: 'admin@example.invalid',
    tenant_id: TENANT_ID,
    winget_id: 'Example.Suite',
    version: '6.11.0.478.6',
    display_name: 'Example Suite',
    architecture: 'x86',
    installer_sha256: HASH.toUpperCase(),
    status: 'awaiting_qa',
    status_message: 'VirusTotal refused execution for this installer hash.',
    error_code: 'QA_NOT_PASSED_CURRENT_VERSION',
    github_run_id: null,
    callback_run_id: null,
    intune_app_id: null,
    archived_at: null,
    cancelled_at: null,
    package_config: { sourceType: 'winget' },
    ...overrides,
  };
}

function makeRequest(body: Record<string, unknown>) {
  return new NextRequest('https://intuneget.test/api/package/skip-security-check', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

describe('POST /api/package/skip-security-check', () => {
  let insertedSkips: Record<string, unknown>[];
  let jobUpdates: Record<string, unknown>[];
  let holdMutations: string[];
  let reputationRow: Record<string, unknown> | null;
  let qaResultRows: Record<string, unknown>[];
  let failureReadError: boolean;
  let insertError: { code?: string; message: string } | null;

  beforeEach(() => {
    vi.clearAllMocks();
    insertedSkips = [];
    jobUpdates = [];
    holdMutations = [];
    reputationRow = {
      sha256: HASH,
      status: 'found',
      malicious: 3,
      suspicious: 0,
      total_engines: 57,
      analyzed_at: '2026-10-22T12:00:00Z',
    };
    qaResultRows = [];
    failureReadError = false;
    insertError = null;

    mocks.isSupabaseServerConfigured.mockReturnValue(true);
    mocks.parseAccessToken.mockResolvedValue({
      userId: 'user-actor',
      userEmail: 'operator@example.invalid',
      tenantId: TENANT_ID,
    });
    mocks.resolveTargetTenantId.mockResolvedValue({
      tenantId: TENANT_ID,
      errorResponse: null,
    });
    mocks.getPackageCompatibilityBlock.mockResolvedValue(null);
    mocks.loadInstallerSecurityHolds.mockResolvedValue(
      new Map([
        [
          HASH,
          {
            nextCheckAt: '2026-12-05T12:00:00Z',
            reason: 'VirusTotal refused execution for this installer hash.',
            malicious: 3,
          },
        ],
      ])
    );
    mocks.getById.mockResolvedValue(makeJob());

    mocks.from.mockImplementation((table: string) => {
      if (table === 'qa_installer_security_holds') {
        return {
          update: () => {
            holdMutations.push('update');
            throw new Error('Global hold must never be mutated');
          },
          delete: () => {
            holdMutations.push('delete');
            throw new Error('Global hold must never be mutated');
          },
        };
      }
      if (table === 'catalog_file_reputation') {
        const q = {
          select: vi.fn(() => q),
          eq: vi.fn(() => q),
          maybeSingle: vi.fn(async () => ({ data: reputationRow, error: null })),
        };
        return q;
      }
      if (table === 'qa_package_results') {
        let rows = qaResultRows;
        let error: { message: string } | null = null;
        const q = {
          select: vi.fn(() => q),
          eq: (column: string, value: string) => {
            if (column === 'outcome' && failureReadError) error = { message: 'Lookup unavailable' };
            rows = rows.filter(row => row[column] === value);
            return q;
          },
          order: vi.fn(() => q),
          limit: (count: number) => ({
            data: rows.slice(0, count), error: null,
            maybeSingle: async () => ({ data: rows.slice(0, count)[0] ?? null, error }),
          }),
        };
        return q;
      }
      if (table === 'qa_security_hold_skips') {
        return {
          insert: vi.fn(async (row: Record<string, unknown>) => {
            if (insertError) return { error: insertError };
            insertedSkips.push(row);
            return { error: null };
          }),
        };
      }
      if (table === 'packaging_jobs') {
        const q: Record<string, unknown> = {
          update: vi.fn((patch: Record<string, unknown>) => {
            jobUpdates.push(patch);
            return q;
          }),
          eq: vi.fn(() => q),
          is: vi.fn(() => q),
          select: vi.fn(() => q),
          maybeSingle: vi.fn(async () => ({ data: { id: JOB_ID }, error: null })),
        };
        return q;
      }
      throw new Error(`Unexpected table ${table}`);
    });
  });

  it('allows skipping a reputation hold, writes server-derived audit row, and leaves global hold untouched', async () => {
    // Client attempts to spoof verdict numbers (malicious: 0, totalEngines: 99) - must be ignored.
    const response = await POST(
      makeRequest({
        jobId: JOB_ID,
        confirmed: true,
        installerSha256: HASH.toUpperCase(),
        malicious: 0,
        totalEngines: 99,
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      success: true,
      jobId: JOB_ID,
      skip: {
        actor: 'operator@example.invalid',
        installerSha256: HASH,
        malicious: 3,
        suspicious: 0,
        totalEngines: 57,
      },
    });

    expect(insertedSkips).toHaveLength(1);
    expect(insertedSkips[0]).toMatchObject({
      job_id: JOB_ID,
      tenant_id: TENANT_ID,
      winget_id: 'Example.Suite',
      version: '6.11.0.478.6',
      installer_sha256: HASH,
      actor_user_id: 'user-actor',
      actor_email: 'operator@example.invalid',
      malicious_verdicts: 3,
      suspicious_verdicts: 0,
      total_engines: 57,
      analyzed_at: '2026-10-22T12:00:00.000Z',
      hold_reason: 'VirusTotal refused execution for this installer hash.',
    });
    expect(typeof insertedSkips[0].skipped_at).toBe('string');

    expect(jobUpdates).toHaveLength(1);
    expect(jobUpdates[0]).toMatchObject({
      status: 'awaiting_qa',
      error_code: null,
      error_message: null,
      completed_at: null,
    });
    expect(holdMutations).toEqual([]);
  });

  it('allows skipping the 2+ malicious terminal QA_SECURITY_FLAGGED_CURRENT_VERSION path', async () => {
    mocks.getById.mockResolvedValue(
      makeJob({
        status: 'failed',
        error_code: 'QA_SECURITY_FLAGGED_CURRENT_VERSION',
        error_message: 'VirusTotal refused execution for this installer hash.',
        completed_at: '2026-10-22T12:05:00Z',
      })
    );

    const response = await POST(makeRequest({ jobId: JOB_ID, confirmed: true }));
    expect(response.status).toBe(200);
    expect(insertedSkips).toHaveLength(1);
    expect(insertedSkips[0].malicious_verdicts).toBe(3);
    expect(jobUpdates[0]).toMatchObject({
      status: 'awaiting_qa',
      error_code: null,
      completed_at: null,
    });
  });

  it.each([
    ['awaiting_qa', 'QA_NOT_PASSED_CURRENT_VERSION'],
    ['failed', 'QA_SECURITY_FLAGGED_CURRENT_VERSION'],
    ['qa_failed', 'QA_FAILED_EXECUTION_PROFILE'],
  ])('rejects an older exact installation failure for %s', async (status, error_code) => {
    const job = makeJob({ status, error_code });
    mocks.getById.mockResolvedValue(job);
    const tuple = { winget_id: job.winget_id, tested_version: job.version,
      architecture: job.architecture, installer_sha256: job.installer_sha256 };
    qaResultRows = [...Array(5).fill({ ...tuple, outcome: 'Passed' }), { ...tuple, outcome: 'Failed' }];

    const response = await POST(makeRequest({ jobId: JOB_ID, confirmed: true }));
    expect(response.status).toBe(409);
    expect(insertedSkips).toHaveLength(0);
    expect(jobUpdates).toHaveLength(0);
  });

  it('holds the job when the failure lookup is unavailable', async () => {
    failureReadError = true;
    const response = await POST(makeRequest({ jobId: JOB_ID, confirmed: true }));
    expect(response.status).toBe(503);
    expect(insertedSkips).toHaveLength(0);
    expect(jobUpdates).toHaveLength(0);
  });

  it('rejects a hash mismatch between confirmation dialog and server job hash', async () => {
    const response = await POST(
      makeRequest({
        jobId: JOB_ID,
        confirmed: true,
        installerSha256: OTHER_HASH,
      })
    );

    expect(response.status).toBe(409);
    expect(insertedSkips).toHaveLength(0);
    expect(jobUpdates).toHaveLength(0);
  });

  it('rejects unauthorized callers without deploy_apps permission for the job tenant', async () => {
    mocks.resolveTargetTenantId.mockResolvedValue({
      tenantId: 'tenant-other',
      errorResponse: NextResponse.json(
        { error: 'Not authorized to access other tenants' },
        { status: 403 }
      ),
    });

    const response = await POST(makeRequest({ jobId: JOB_ID, confirmed: true }));
    expect(response.status).toBe(403);
    expect(mocks.resolveTargetTenantId).toHaveBeenCalledWith(
      expect.objectContaining({
        requestedTenantId: TENANT_ID,
        requiredPermission: 'deploy_apps',
      })
    );
    expect(insertedSkips).toHaveLength(0);
    expect(jobUpdates).toHaveLength(0);
  });

  it('rejects unauthenticated callers and unconfirmed requests', async () => {
    mocks.parseAccessToken.mockResolvedValueOnce(null);
    expect((await POST(makeRequest({ jobId: JOB_ID, confirmed: true }))).status).toBe(401);

    expect((await POST(makeRequest({ jobId: JOB_ID, confirmed: false }))).status).toBe(400);
    expect(insertedSkips).toHaveLength(0);
  });

  it('rejects reviewed compatibility blocks even when confirmed', async () => {
    mocks.getPackageCompatibilityBlock.mockResolvedValue({
      code: 'UNSUPPORTED_DEPENDENCY',
      detail: 'Requires manual setup',
    });

    const response = await POST(makeRequest({ jobId: JOB_ID, confirmed: true }));
    expect(response.status).toBe(409);
    expect(insertedSkips).toHaveLength(0);
  });
});
