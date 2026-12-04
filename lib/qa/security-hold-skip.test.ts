const state = vi.hoisted(() => ({
  skips: [] as Record<string, unknown>[],
  holds: new Map<string, { nextCheckAt: string; reason: string; malicious: number }>(),
  maliciousRow: null as Record<string, unknown> | null,
  reputationRow: null as Record<string, unknown> | null,
  passedRow: null as Record<string, unknown> | null,
  compatibilityBlock: null as { code: string; detail?: string } | null,
  from: vi.fn(),
}));

vi.mock('@/lib/supabase', () => ({
  isSupabaseServerConfigured: () => true,
  createServerClient: () => ({ from: state.from }),
}));
vi.mock('@/lib/qa/installer-security-holds', () => ({
  loadInstallerSecurityHolds: vi.fn(async () => state.holds),
  installerSecurityReason: (n: number) =>
    n === 0 ? 'VirusTotal: awaiting engine coverage, rechecking daily'
      : n === 1 ? 'VirusTotal: 1 engine flagged, rechecking daily'
        : 'VirusTotal refused execution for this installer hash.',
}));
vi.mock('@/lib/package-eligibility', () => ({
  COMPATIBILITY_BATCH_LIMIT: 50,
  PACKAGE_VERSION_UNAVAILABLE_MESSAGE: 'Unavailable',
  packageCompatibilityKey: () => 'key',
  getPackageCompatibilityBlock: vi.fn(async () => state.compatibilityBlock),
}));
vi.mock('@/lib/winget-dependencies', () => ({
  resolveWingetPackageDependencies: vi.fn(async () => []),
}));
vi.mock('@/lib/qa/dependency-reputation', () => ({
  arePackageDependenciesCovered: vi.fn(async () => true),
}));
vi.mock('@/lib/catalog', () => ({
  getCatalogSource: () => ({ getQaResult: vi.fn(async () => null) }),
}));

import {
  enforceQaGate,
  QaCompatibilityGateError,
  QaGateNotPassedError,
  QaSecurityGateError,
} from './gate';
import { enrichCustomerQaStatus } from '@/lib/customer-qa-status';
import type { PackagingJob } from '@/lib/db/types';

const JOB_A = '11111111-1111-4111-8111-111111111111';
const JOB_B = '22222222-2222-4222-8222-222222222222';
const HASH_HELD = 'bf7e929294f116077806470c0b0cfb2be0c689db653d56b3d19c14ef878b485c';
const HASH_CHANGED = 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

describe('customer security hold skip enforcement at QA gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.skips = [];
    state.holds = new Map();
    state.maliciousRow = { virustotal_malicious: 3, virustotal_total_engines: 57 };
    state.reputationRow = {
      virustotal_status: 'flagged',
      virustotal_malicious: 3,
      virustotal_suspicious: 0,
      virustotal_total_engines: 57,
    };
    state.passedRow = null;
    state.compatibilityBlock = null;

    state.from.mockImplementation((table: string) => {
      if (table === 'qa_security_hold_skips') {
        const filters: Array<[string, unknown]> = [];
        let inIds: string[] | null = null;
        const q: Record<string, unknown> = {
          select: vi.fn(() => q),
          eq: vi.fn((col: string, val: unknown) => {
            filters.push([col, val]);
            return q;
          }),
          in: vi.fn((_col: string, vals: string[]) => {
            inIds = vals;
            return q;
          }),
          limit: vi.fn(async () => ({
            data: inIds ? state.skips.filter((row) => inIds!.includes(String(row.job_id))) : state.skips,
            error: null,
          })),
          maybeSingle: vi.fn(async () => {
            const match = state.skips.find((row) =>
              filters.every(([col, val]) => row[col] === val)
            );
            return { data: match ?? null, error: null };
          }),
        };
        return q;
      }
      if (table === 'qa_package_results') {
        let mode: 'malicious' | 'reputation' | 'passed' | 'failed' = 'reputation';
        const q: Record<string, unknown> = {
          select: vi.fn((cols: string) => {
            if (cols.includes('outcome')) mode = 'passed';
            else if (cols.includes('virustotal_status')) mode = 'reputation';
            else mode = 'malicious';
            return q;
          }),
          eq: vi.fn((column: string, value: string) => {
            if (column === 'outcome' && value === 'Failed') mode = 'failed';
            return q;
          }),
          gte: vi.fn(() => {
            mode = 'malicious';
            return q;
          }),
          order: vi.fn(() => q),
          limit: vi.fn(() => q),
          maybeSingle: vi.fn(async () => ({
            data: {
              malicious: state.maliciousRow,
              reputation: state.reputationRow,
              passed: state.passedRow,
              failed: null,
            }[mode],
            error: null,
          })),
        };
        return q;
      }
      throw new Error(`Unexpected table ${table}`);
    });
  });

  function addSkip(overrides: Record<string, unknown> = {}) {
    state.skips.push({
      job_id: JOB_A,
      tenant_id: 'tenant-a',
      winget_id: 'Example.Suite',
      version: '6.11.0.478.6',
      installer_sha256: HASH_HELD,
      actor_user_id: 'user-1',
      actor_email: 'operator@example.invalid',
      malicious_verdicts: 3,
      suspicious_verdicts: 0,
      total_engines: 57,
      skipped_at: '2026-12-04T20:00:00.000Z',
      ...overrides,
    });
  }

  it('allows packaging when an exact-match skip exists for the 2+ malicious installer', async () => {
    addSkip();

    await expect(
      enforceQaGate({
        wingetId: 'Example.Suite',
        version: '6.11.0.478.6',
        architecture: 'x86',
        installerSha256: HASH_HELD.toUpperCase(),
        jobId: JOB_A,
        tenantId: 'tenant-a',
      })
    ).resolves.toBeUndefined();
  });

  it('still blocks on a hash mismatch when the artifact sha256 differs from the skipped sha256', async () => {
    addSkip();

    await expect(
      enforceQaGate({
        wingetId: 'Example.Suite',
        version: '6.11.0.478.6',
        architecture: 'x86',
        installerSha256: HASH_CHANGED.toUpperCase(),
        jobId: JOB_A,
        tenantId: 'tenant-a',
      })
    ).rejects.toBeInstanceOf(QaSecurityGateError);
  });

  it('keeps other tenants and other jobs held for the same installer sha256', async () => {
    addSkip();

    // Same jobId but wrong tenant
    await expect(
      enforceQaGate({
        wingetId: 'Example.Suite',
        version: '6.11.0.478.6',
        architecture: 'x86',
        installerSha256: HASH_HELD.toUpperCase(),
        jobId: JOB_A,
        tenantId: 'tenant-b',
      })
    ).rejects.toBeInstanceOf(QaSecurityGateError);

    // Different job in another tenant
    await expect(
      enforceQaGate({
        wingetId: 'Example.Suite',
        version: '6.11.0.478.6',
        architecture: 'x86',
        installerSha256: HASH_HELD.toUpperCase(),
        jobId: JOB_B,
        tenantId: 'tenant-b',
      })
    ).rejects.toBeInstanceOf(QaSecurityGateError);

    // Different version on the same job
    await expect(
      enforceQaGate({
        wingetId: 'Example.Suite',
        version: '6.12.0.0',
        architecture: 'x86',
        installerSha256: HASH_HELD.toUpperCase(),
        jobId: JOB_A,
        tenantId: 'tenant-a',
      })
    ).rejects.toBeInstanceOf(QaSecurityGateError);
  });

  it('still blocks on reputation hold when no malicious row exists and hash does not match skip', async () => {
    state.maliciousRow = null;
    state.reputationRow = null;
    addSkip();

    await expect(
      enforceQaGate({
        wingetId: 'Example.Suite',
        version: '6.11.0.478.6',
        architecture: 'x86',
        installerSha256: HASH_CHANGED.toUpperCase(),
        jobId: JOB_A,
        tenantId: 'tenant-a',
      })
    ).rejects.toBeInstanceOf(QaGateNotPassedError);
  });

  it('never bypasses reviewed compatibility blocks even with a skip row', async () => {
    addSkip();
    state.compatibilityBlock = { code: 'UNSUPPORTED_DEPENDENCY' };

    await expect(
      enforceQaGate({
        wingetId: 'Example.Suite',
        version: '6.11.0.478.6',
        architecture: 'x86',
        installerSha256: HASH_HELD.toUpperCase(),
        jobId: JOB_A,
        tenantId: 'tenant-a',
      })
    ).rejects.toBeInstanceOf(QaCompatibilityGateError);
  });

  it('attaches security_hold_skip audit metadata onto deployed jobs in enrichCustomerQaStatus', async () => {
    addSkip();
    const deployedJob = {
      id: JOB_A,
      status: 'deployed',
      qa_candidate_id: null,
      winget_id: 'Example.Suite',
      version: '6.11.0.478.6',
      architecture: 'x86',
      installer_sha256: HASH_HELD.toUpperCase(),
    } as PackagingJob;

    const [enriched] = await enrichCustomerQaStatus([deployedJob]);
    expect(enriched.security_hold_skip).toEqual({
      actor: 'operator@example.invalid',
      skippedAt: '2026-12-04T20:00:00.000Z',
      installerSha256: HASH_HELD,
      malicious: 3,
      suspicious: 0,
      totalEngines: 57,
    });
  });
});
