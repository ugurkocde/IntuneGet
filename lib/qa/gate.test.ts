import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QaResultRow } from '@/types/qa';

const {
  getQaResultMock,
  getPackageCompatibilityBlockMock,
  getPackageResultMock,
  packageEqMock,
  dependencyCoverageMock,
  resolveDependenciesMock,
} = vi.hoisted(() => ({
  getQaResultMock: vi.fn(),
  getPackageCompatibilityBlockMock: vi.fn(),
  getPackageResultMock: vi.fn(),
  packageEqMock: vi.fn(),
  dependencyCoverageMock: vi.fn(),
  resolveDependenciesMock: vi.fn(),
}));
vi.mock('@/lib/qa/dependency-reputation', () => ({ arePackageDependenciesCovered: dependencyCoverageMock }));
vi.mock('@/lib/winget-dependencies', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/winget-dependencies')>(),
  resolveWingetPackageDependencies: resolveDependenciesMock,
}));
vi.mock('@/lib/catalog', () => ({
  getCatalogSource: () => ({ getQaResult: getQaResultMock }),
}));
vi.mock('@/lib/supabase', () => ({
  createServerClient: () => ({
    from: (table: string) => {
      const filters: Record<string, unknown> = {};
      const builder: Record<string, unknown> = {};
      builder.select = vi.fn(() => builder);
      builder.eq = vi.fn((...args: unknown[]) => {
        filters[String(args[0])] = args[1];
        packageEqMock(...args);
        return builder;
      });
      builder.gte = vi.fn(() => builder);
      builder.order = vi.fn(() => builder);
      builder.limit = vi.fn(() => builder);
      builder.maybeSingle = () => getPackageResultMock(table, filters);
      return builder;
    },
  }),
}));
vi.mock('@/lib/package-eligibility', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/package-eligibility')>();
  return {
    ...original,
    getPackageCompatibilityBlock: getPackageCompatibilityBlockMock,
  };
});

import {
  enforceQaGate,
  QaCompatibilityGateError,
  QaGateError,
  QaGateNotPassedError,
  QaSecurityGateError,
  describeQaGateError,
  isCoveredCleanReputation,
  exactPayloadReputationQuery,
  exactPayloadMaliciousQuery,
} from './gate';

const installerSha256 = 'A'.repeat(64);
const packageProfileSha256 = 'B'.repeat(64);

const failedRow = {
  winget_id: 'OpenJS.NodeJS',
  display_name: 'Node.js',
  publisher: 'OpenJS Foundation',
  tested_version: '26.7.0',
  architecture: 'x64',
  outcome: 'Failed',
  installer_sha256: installerSha256,
  tested_at_utc: '2026-08-07T12:00:00Z',
  overall_duration_seconds: 30,
  installer_type: 'msi',
  install_command: 'msiexec /i node.msi /qn',
  uninstall_command: 'msiexec /x {BAD-CODE} /qn',
  detection: { type: 'fileVersion', path: 'C:\\Program Files\\nodejs\\node.exe', minimumVersion: '26.7.0' },
  phase_results: {
    install: { exitCode: 0, durationSeconds: 1, timedOut: false },
    detectionAfterInstall: { exitCode: 0, durationSeconds: 1, timedOut: false },
    uninstall: { exitCode: 1605, durationSeconds: 1, timedOut: false },
    detectionAfterUninstall: null,
  },
  changes: null,
  relevant_event_count: 0,
  environment: null,
  effective_configuration: null,
  qa_schema_version: 1,
  synced_at: '2026-08-07T12:01:00Z',
  test_level: 'psadt-package',
  package_profile_sha256: packageProfileSha256,
  psadt_version: '4.1.8',
  psadt_template_sha256: 'C'.repeat(64),
  psadt_config_sha256: 'D'.repeat(64),
  detection_rules_sha256: 'E'.repeat(64),
  packager_commit: 'f'.repeat(40),
  package_content_sha256: 'F'.repeat(64),
  virustotal_status: 'clean',
  virustotal_malicious: 0,
  virustotal_suspicious: 0,
  virustotal_total_engines: 72,
} satisfies QaResultRow;

describe('enforceQaGate', () => {
  beforeEach(() => {
    dependencyCoverageMock.mockReset();
    dependencyCoverageMock.mockResolvedValue(true);
    resolveDependenciesMock.mockReset();
    resolveDependenciesMock.mockResolvedValue([]);
    getQaResultMock.mockReset();
    getPackageCompatibilityBlockMock.mockReset();
    getPackageCompatibilityBlockMock.mockResolvedValue(null);
    getPackageResultMock.mockReset();
    packageEqMock.mockReset();
  });

  it.each([true, false])('blocks an exact installation failure after a verified skip, phase details present=%s', async hasDetails => {
    const jobId = '11111111-1111-4111-8111-111111111111';
    const tenantId = 'tenant';
    const { winget_id, tested_version, architecture } = failedRow;
    getPackageResultMock.mockImplementation((table, filters) => {
      if (table === 'qa_security_hold_skips') return { data: {
        job_id: jobId, tenant_id: tenantId, winget_id, version: tested_version,
        installer_sha256: installerSha256, actor_user_id: 'operator', skipped_at: '2026-10-22T12:00:00Z',
      }, error: null };
      if (filters.outcome === 'Failed') {
        expect(filters).toEqual({ winget_id, tested_version, architecture, installer_sha256: installerSha256, outcome: 'Failed' });
        return { data: { ...failedRow, phase_results: hasDetails ? failedRow.phase_results : null }, error: null };
      }
      return { data: null, error: null };
    });
    await expect(enforceQaGate({
      wingetId: winget_id, version: tested_version, architecture, installerSha256,
      requirePassed: true, jobId, tenantId,
    })).rejects.toBeInstanceOf(QaGateError);
  });

  describe('known clean reputation', () => {
    const request = {
      wingetId: 'OpenJS.NodeJS', version: '26.7.0', architecture: 'x64',
      installerSha256, packageProfileSha256,
    };
    const clean = {
      ...failedRow, outcome: 'Passed', virustotal_status: 'clean',
      virustotal_malicious: 0, virustotal_suspicious: 0, virustotal_total_engines: 72,
    };

    it.each([
      { virustotal_status: 'not_found', virustotal_total_engines: null },
      { virustotal_status: null },
      { virustotal_status: 'error' },
      { virustotal_status: 'skipped' },
      { virustotal_total_engines: 0 },
      { virustotal_total_engines: null },
      { virustotal_malicious: null },
      { virustotal_suspicious: null },
      { virustotal_status: 'suspicious', virustotal_suspicious: 1 },
      { virustotal_suspicious: 2 },
    ])('holds an exact Passed payload with unverified or unclean reputation: %j', async (verdict) => {
      for (const mode of [{ requirePassed: true }, {}, { qaOverride: true }]) {
        getPackageResultMock.mockResolvedValue({ data: { ...clean, ...verdict }, error: null });
        getQaResultMock.mockResolvedValue({ ...clean, ...verdict });
        await expect(enforceQaGate({ ...request, ...mode })).rejects.toMatchObject({
          code: 'QA_NOT_PASSED_CURRENT_VERSION', details: { reason: 'reputation' },
        });
      }
    });

    it('holds missing exact-hash evidence even if the catalog has a clean pass', async () => {
      getPackageResultMock.mockResolvedValue({ data: null, error: null });
      getQaResultMock.mockResolvedValue({ ...clean, installer_sha256: 'F'.repeat(64) });
      await expect(enforceQaGate({ ...request, qaOverride: true })).rejects.toMatchObject({
        details: { reason: 'reputation' },
      });
      expect(packageEqMock).toHaveBeenCalledWith('installer_sha256', installerSha256);
    });

    it('holds requests without a payload hash, including overrides', async () => {
      getQaResultMock.mockResolvedValue(clean);
      for (const qaOverride of [false, true]) {
        await expect(enforceQaGate({ ...request, installerSha256: undefined, qaOverride }))
          .rejects.toMatchObject({ details: { reason: 'reputation' } });
      }
    });

    it.each([{ qaOverride: false, requirePassed: true }, { qaOverride: true, requirePassed: false }])('holds an otherwise Passed payload when a dependency is uncovered: %j', async mode => {
      getPackageResultMock.mockResolvedValue({ data: clean, error: null });
      getQaResultMock.mockResolvedValue(clean);
      resolveDependenciesMock.mockResolvedValue([{ installerSha256: 'C'.repeat(64) }]);
      dependencyCoverageMock.mockResolvedValue(false);
      await expect(enforceQaGate({ ...request, ...mode }))
        .rejects.toMatchObject({ details: { reason: 'reputation' } });
      expect(resolveDependenciesMock).toHaveBeenCalledWith({
        wingetId: request.wingetId, version: request.version,
        architecture: request.architecture, installerSha256,
      });
    });

    it('checks the exact resolved bundle being sent rather than a second manifest resolution', async () => {
      getPackageResultMock.mockResolvedValue({ data: clean, error: null });
      getQaResultMock.mockResolvedValue(clean);
      const dispatched = [{ installerSha256: 'C'.repeat(64) }];
      resolveDependenciesMock.mockResolvedValue([{ installerSha256: 'D'.repeat(64) }]);
      dependencyCoverageMock.mockImplementation(async (_client, dependencies) => dependencies[0].installerSha256 !== 'C'.repeat(64));
      await expect(enforceQaGate({ ...request, qaOverride: true, requirePassed: false,
        resolvedPackageDependencies: dispatched })).rejects.toMatchObject({ details: { reason: 'reputation' } });
      expect(resolveDependenciesMock).not.toHaveBeenCalled();
      expect(dependencyCoverageMock).toHaveBeenCalledWith(expect.anything(), dispatched);
    });

    it('allows the exact payload only with a clean covered verdict', async () => {
      getPackageResultMock.mockResolvedValue({ data: clean, error: null });
      await expect(enforceQaGate({ ...request, requirePassed: true })).resolves.toBeUndefined();
      await expect(enforceQaGate({ ...request, qaOverride: true })).resolves.toBeUndefined();
    });

    it('does not apply public installer reputation checks to custom uploads', async () => {
      await expect(enforceQaGate({ ...request, sourceType: 'custom' })).resolves.toBeUndefined();
      expect(getPackageResultMock).not.toHaveBeenCalled();
      expect(getQaResultMock).not.toHaveBeenCalled();
    });

    it('fails closed when the reputation read fails', async () => {
      getPackageResultMock.mockResolvedValueOnce({ data: null, error: null });
      getPackageResultMock.mockResolvedValueOnce({ data: null, error: { message: 'unavailable' } });
      await expect(enforceQaGate({ ...request, qaOverride: true })).rejects.toMatchObject({ details: { reason: 'reputation' } });
    });

    it.each([0, 1].flatMap(read => [false, true].map(transport => ({ read, transport }))))(
      'keeps a failed verdict lookup as a resumable reputation hold: %j', async ({ read, transport }) => {
        if (read) getPackageResultMock.mockResolvedValueOnce({ data: null, error: null });
        if (transport) getPackageResultMock.mockRejectedValueOnce(new Error('synthetic transport failure'));
        else getPackageResultMock.mockResolvedValueOnce({ data: null, error: { message: 'synthetic unavailable' } });
        const error = await enforceQaGate({ ...request, qaOverride: true }).catch((error: unknown) => error);
        expect(error).toMatchObject({
          code: 'QA_NOT_PASSED_CURRENT_VERSION', details: { reason: 'reputation' },
          cause: expect.objectContaining({ message: expect.stringContaining('synthetic') }),
        });
        expect((error as Error).message).not.toContain(installerSha256);
      }
    );

    it('describes the reputation hold without claiming the installation test failed', async () => {
      getPackageResultMock.mockResolvedValue({ data: { ...clean, virustotal_status: 'not_found' }, error: null });
      const error = await enforceQaGate(request).catch((value: unknown) => value);
      expect(error).toBeInstanceOf(QaGateNotPassedError);
      expect(describeQaGateError(error as QaGateNotPassedError)).toContain('clean VirusTotal verdict');
    });
  });

  it.each([false, true])('blocks the failed SQL Server payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Microsoft.SQLServer.2025.Developer', version: '17.0.1000.7', architecture: 'x64',
      installerSha256: 'F2FDCEA621E29B2DD09E3802FD6FE7664A2037BED02349854CCAE96C4A03BBF1',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'SSEI install returned -1; exact registration absent.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the failed Zoom MSI payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Zoom.Zoom', version: '7.2.48358', architecture: 'x64',
      installerSha256: '132A59637FCFF4F0F01891F163A7726976D72A4DD7199EC4C0A224CB8E28D5D1',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'MSI uninstall returned 1601.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the failed TubeDigger payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'TubeDigger.TubeDigger', version: '8.2.5.0', architecture: 'x86',
      installerSha256: 'D34F1AFFD65BCF99F5762F5FC1A13C0B2585546BDC89D99AA045364DA6215BC8',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact Inno registration remained.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the MrCode failed-removal payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'zokugun.MrCode', version: '1.82.0.23253', architecture: 'x64',
      installerSha256: '9BB0835D2F8F1F0EF8FB489B3040471BC16676DCE1670BAA8C7876A71D73EF06',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact Inno registration remained after exit 1.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the ZoiteChat stalled-install payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'ZoiteChat.ZoiteChat', version: '2.19.0', architecture: 'x64',
      installerSha256: 'F3FABDAE2DC83A6AE2344DC1BCF1AD836C4FD4D5472D9B5E681C57CC8F972E08',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Install stalled; no exact uninstall identity.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks Yuanfudao failed-removal payload with override=%s', async (qaOverride) => {
    const tuple = { wingetId: 'Yuanfudao.Yuanfudao', version: '7.31.0', architecture: 'x64',
      installerSha256: '0AABCD7B3C471C4C27269874ABC88F338A55E170C3FCF7D132B577B3FB9BA6F2' };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact registration remained after silent uninstall.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks HeyboxChat missing-uninstaller payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Qingfeng.HeyboxChat', version: '1.58.0', architecture: 'x64',
      installerSha256: 'C32F3FB488EC5B1FBD046DCE3098719DF2F20C270020A8F692941D5DC686DC55',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Captured vendor uninstaller is missing.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks Wardian missing-uninstaller payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'WardianApp.Wardian', version: '0.6.1', architecture: 'x64',
      installerSha256: '5804571F3796E39ED8AC5FFC23F068E17199477531BD1007C9CDF71A8FE64AF6',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Captured vendor uninstaller is missing.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the ZWSOFT License Manager failed-removal payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'ZWSOFT.NetworkLicenseManager', version: '1.3.10', architecture: 'x64',
      installerSha256: '89D5794BF27134E3EBD985B36BCA951D7608C69383F6A420597CE794B2699D63',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact registration remained after vendor removal.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the DeviceShelf failed-launch payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'ChristofMueller.DeviceShelf', version: '1.9.30', architecture: 'x64',
      installerSha256: '4741C1AAD4F058939CAE5A3311E46D9C9F4E3BFAC7BC03F56F582F18C6B5029E',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Installer launch failed twice before product registration.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the Yandex Disk failed-removal payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Yandex.Disk', version: '3.2.51.5198', architecture: 'x64',
      installerSha256: '07B333208A5C14F18A8B48C99478D53DD39368D1E66D6EEB2DD44CB0F545FFAA',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact YandexDisk2 registration remained after vendor removal.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the Bitig missing-uninstaller payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Bitig.Bitig', version: '1.0.4', architecture: 'x64',
      installerSha256: '1D6FBF4139EDF32FA66FC2D72151801D8D622760FAE71985A6C1167F47EFFCFF',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Registered uninstaller absent; reputation unverified.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the IVT failed-removal payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'BearStarSoftware.IVTSecureAccessFreeEdition', version: '28.1', architecture: 'x64',
      installerSha256: '8159B07F65735968EB3D14D34A19640B7C1E0084A41BC6189C542D1DC9B76FA2',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact Inno registration remained; reputation unverified.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the Pebrel failed-removal payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Kuddev.Pebrel', version: '1.8.0', architecture: 'x64',
      installerSha256: '28FA2D4A0FFF3FA039CFFEF586875CB867020EB391DCD31BE3DB3477A8AE2159',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact Inno registration remained after silent removal.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the tl;dv missing-uninstaller payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'tldx.tldv', version: '3.0.264', architecture: 'x64',
      installerSha256: 'BB5007C2BF94F717428D5982CF739489CB0BD0CAFD1A193DA671304AD421B25C',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Registered uninstaller absent after exact-key repair.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the CuteCutPro missing-uninstaller payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'CuteCutPro.CuteCutPro', version: '2.4.2', architecture: 'x64',
      installerSha256: '9F1F3547B1119054623B145FAAE7EC1C83BB833FE3D8C71A66C0AA5067203058',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Registered uninstaller absent; reputation unverified.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the Meitu failed installer payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Meitu.ColorByte.Pro', version: '7.9.4', architecture: 'x64',
      installerSha256: '7EAA434D370737369D4E8FF6B6680B0C8BB0DE9D630E0D59C1DC5ADD7E3B3CDF',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Installer launch canceled; reputation unverified.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the FreSH interactive uninstall payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'S42yt.FreSH', version: '26.10.0', architecture: 'x64',
      installerSha256: '8EB1FE8DBDAF3B36F6E77A50D0E8726018CC740D4513D46CAF42BE575BFBCAE1',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Vendor removal requires interactive confirmation.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it('still blocks a failed package when detection timed out after installation', async () => {
    const failed = { ...failedRow, phase_results: {
      ...failedRow.phase_results,
      detectionAfterInstall: { exitCode: -1, durationSeconds: 1, timedOut: true },
      uninstall: { exitCode: 0, durationSeconds: 1, timedOut: false },
    } };
    getQaResultMock.mockResolvedValue(failed);
    getPackageResultMock.mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({ data: failed, error: null })
      .mockResolvedValueOnce({ data: null, error: null });
    await expect(enforceQaGate({
      wingetId: failed.winget_id, version: failed.tested_version, architecture: failed.architecture, installerSha256,
    })).rejects.toMatchObject({
      code: 'QA_FAILED_CURRENT_VERSION',
      details: { classification: { signal: 'detection_timed_out', bucket: 'environment' } },
    });
  });

  it('blocks a failed exact version and architecture', async () => {
    getQaResultMock.mockResolvedValue(failedRow);
    getPackageResultMock.mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({ data: failedRow, error: null })
      .mockResolvedValueOnce({ data: null, error: null });
    await expect(
      enforceQaGate({ wingetId: 'OpenJS.NodeJS', version: '26.7.0', architecture: 'x64', installerSha256 })
    ).rejects.toBeInstanceOf(QaGateError);
  });

  it.each([
    { version: '26.8.0', architecture: 'x64' },
    { version: '26.7.0', architecture: 'arm64' },
  ])('ignores stale installation failures when exact clean reputation exists', async (input) => {
    getQaResultMock.mockResolvedValue(failedRow);
    getPackageResultMock.mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({ data: failedRow, error: null })
      .mockResolvedValueOnce({ data: null, error: null });
    await expect(enforceQaGate({ wingetId: 'OpenJS.NodeJS', ...input, installerSha256 })).resolves.toBeUndefined();
  });

  it('allows an installability override only with exact clean reputation', async () => {
    getQaResultMock.mockResolvedValue(failedRow);
    getPackageResultMock.mockResolvedValue({ data: failedRow, error: null });
    await expect(
      enforceQaGate({ wingetId: 'OpenJS.NodeJS', version: '26.7.0', architecture: 'x64', installerSha256, qaOverride: true })
    ).resolves.toBeUndefined();
    getQaResultMock.mockResolvedValue(null);
    await expect(enforceQaGate({ wingetId: 'Unknown.App', version: '1.0' }))
      .rejects.toMatchObject({ details: { reason: 'reputation' } });
  });

  it('reuses a passed app version regardless of the requested PSADT profile', async () => {
    getPackageResultMock.mockResolvedValue({
      data: { ...failedRow, outcome: 'Passed' },
      error: null,
    });
    await expect(
      enforceQaGate({
        wingetId: 'OpenJS.NodeJS',
        version: '26.7.0',
        architecture: 'x64',
        installerSha256: installerSha256.toLowerCase(),
        packageProfileSha256: 'C'.repeat(64),
        requirePassed: true,
      })
    ).resolves.toBeUndefined();
    expect(packageEqMock).toHaveBeenCalledWith('winget_id', 'OpenJS.NodeJS');
    expect(packageEqMock).toHaveBeenCalledWith('tested_version', '26.7.0');
    expect(packageEqMock).toHaveBeenCalledWith('architecture', 'x64');
    expect(packageEqMock).toHaveBeenCalledWith('installer_sha256', installerSha256);
    expect(packageEqMock).toHaveBeenCalledWith('outcome', 'Passed');
  });

  it('blocks when the app payload has no successful QA result', async () => {
    getPackageResultMock.mockResolvedValue({ data: null, error: null });
    await expect(
      enforceQaGate({
        wingetId: 'OpenJS.NodeJS',
        version: '26.7.0',
        architecture: 'x64',
        installerSha256,
        packageProfileSha256,
        requirePassed: true,
      })
    ).rejects.toBeInstanceOf(QaGateNotPassedError);
  });

  it('blocks packaging when VirusTotal reported a malicious verdict for the exact installer', async () => {
    getPackageResultMock.mockResolvedValueOnce({
      data: { virustotal_malicious: 1, virustotal_total_engines: 72 },
      error: null,
    });
    await expect(
      enforceQaGate({
        wingetId: 'OpenJS.NodeJS',
        version: '26.7.0',
        architecture: 'x64',
        installerSha256,
        packageProfileSha256,
        requirePassed: true,
      })
    ).rejects.toBeInstanceOf(QaSecurityGateError);
  });

  it('does not allow a manual QA override to bypass the security gate', async () => {
    getPackageResultMock.mockResolvedValueOnce({
      data: { virustotal_malicious: 4, virustotal_total_engines: 70 },
      error: null,
    });
    await expect(
      enforceQaGate({
        wingetId: 'OpenJS.NodeJS',
        version: '26.7.0',
        architecture: 'x64',
        installerSha256,
        qaOverride: true,
      })
    ).rejects.toBeInstanceOf(QaSecurityGateError);
  });

  it.each(['expired_signing_certificate', 'failed_managed_lifecycle', 'unverified_file_reputation'])(
    'does not allow a QA override to bypass an exact %s block', async (code) => {
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      wingetId: 'r12f.DivoomGateway',
      version: '0.1.42.0',
      architecture: 'x64',
      installerSha256,
      code,
      detail: 'The signing certificate is expired.',
    });

    await expect(enforceQaGate({
      wingetId: 'r12f.DivoomGateway',
      version: '0.1.42.0',
      architecture: 'x64',
      installerSha256,
      qaOverride: true,
    })).rejects.toBeInstanceOf(QaCompatibilityGateError);

    expect(getPackageResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the stalled WebView2 payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Microsoft.EdgeWebView2Runtime', version: '153.0.4234.46', architecture: 'x64',
      installerSha256: '493AE586FF07EF3696DA3BDE3AEB73D6CACA8A1C00E779DA899FF16A159CF36E',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Install stalled and post-install detection failed.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the stalled WeType payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Tencent.WeType', version: '2.1.4.6', architecture: 'x64',
      installerSha256: 'D8D487B0C3F9319B7C0A4736851701503CC662B101016CC2B62F7D657A1A41EC',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Install stalled; no exact uninstall identity.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the missing T3Code uninstaller payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'T3Tools.T3Code', version: '0.0.42', architecture: 'x64',
      installerSha256: '9BD4A00AE9B4880F85E81376844E4FC1DBC9F719120958D7445B4C2B281E267F',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact registered uninstaller was absent; reputation unverified.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the failed Thunder payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Thunder.Thunder', version: '25.1.13.1637', architecture: 'x64',
      installerSha256: 'B2C7A5269B267E7390BED95975FF9BA56088B26A945B6A2BA4B35B3B15FE8EC6',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact thunder_is1 registration remained; reputation unverified.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the exact Twinkstar release with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Twinkstar.TwinkstarBrowser', version: '11.4.1000.2609',
      architecture: 'x64',
      installerSha256: '3671D4C0693240501854274692724B9A98C35B1E869066CF40985F43D4738668',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact registration remained.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the exact failed SSIS release with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Microsoft.DataTools.IntegrationServices', version: '17.0.1010.2',
      architecture: 'x86',
      installerSha256: '75D8444333303D5B449660A669AF07862289E5F2BBDEF0AE7520C5BA3E47D65B',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Install failed with exit 1626.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the exact Pithflow release with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Pithflow.Pithflow', version: '1.37.0', architecture: 'x64',
      installerSha256: '536AD9787092DFBD9F23C9F5FD4EA1ED81B1A363736AE68B3B3BFCED627028D4',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Registered uninstaller was absent.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the exact RadioMaximus release with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Raimersoft.RadioMaximus', version: '2.33.15', architecture: 'x86',
      installerSha256: '8D64DD8FCA0C7CD042CD3028496B7085BEDF22364908D056A9795BCCB821A4A8',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact RadioMaximus_is1 registration remained.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the exact Tencent ima release with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Tencent.ima-copilot', version: '2.6.10.5128', architecture: 'x64',
      installerSha256: '37E79B29536B79F0DB0F203CD9135A196F5A9791D446F7B16E2A3C1FE75F9EB9',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact ima.copilot registration remained.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('contains GreenTunnel despite a nonqualifying user pass with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'SadeghHayeri.GreenTunnel', version: '3.0.5', architecture: 'x86',
      installerSha256: '77CD4E08ABF2E7A0FC235821AE49BBFDD032616A9A0407902F907C96547D2659',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'LocalSystem removal failed; user-scope pass is not strict evidence.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks UniFi Network missing-uninstaller payload even with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Ubiquiti.UniFiNetworkServer', version: '10.6.106', architecture: 'x64',
      installerSha256: '984FEFAA18AA38D90928F9159D2F2C8286202F19B0E038E3C2A8F7192DFC1C91',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact registered uninstaller was absent.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks NateOn failed uninstall payload even with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'SKCommunications.NateOn', version: '7.0.41.0', architecture: 'x86',
      installerSha256: '1DCA7E3230CDB6BEC7374DEE2D226D62C73919B6119D870DD6BC29D19915AE2F',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact registration remained after silent uninstall.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the missing SJMCL uninstaller payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'SJMC.SJMCL', version: '1.3.1', architecture: 'x64',
      installerSha256: 'D736C896A039A9AFB8B7D4339A79293FAAAC6EF3F164DAF2DD44F8702997178A',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact registered uninstaller was absent.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks DockMapper with its missing registered uninstaller even with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'luqiangbo.DockMapper', version: '1.1.5', architecture: 'x64',
      installerSha256: '2C17B07EA68C59D38FCE1DACCD88F294FF6E018DC2A87355E95771CC0F141D50',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact registered uninstaller was absent.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks TimeScribe with its missing registered uninstaller even with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'WINBIGFOX.TimeScribe', version: '1.16.0', architecture: 'x64',
      installerSha256: '7F8A4729661150B7A1A9E4E3F3FE347BFA17507AED3096806DABD0A1F34A706B',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact registered uninstaller was absent.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks TimeScribe 1.17.1 with its missing registered uninstaller even with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'WINBIGFOX.TimeScribe', version: '1.17.1', architecture: 'x64',
      installerSha256: '6DBADEF47A4ED4ADA5BEFA798462A6571D2B5525AC9FA1E5E96F202469C645E1',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact registered uninstaller was absent.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks Opera 136.0.6008.52 after its reviewed removal timed out even with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Opera.Opera', version: '136.0.6008.52', architecture: 'x64',
      installerSha256: 'E628250756E8B7AD9CDE787DFAE806AA2929CA66B77F23D72020BEEDCFB8D1F9',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Exact Opera registration remained after the reviewed uninstall command.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks failed Power BI bytes even with customer override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Microsoft.PowerBI', version: '2.158.1177.0', architecture: 'x64',
      installerSha256: '4924187834D34605C3046F01B876FBA6A2CF36F864C36D16FD52C3F17A21009C',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Burn removal exceeded its deadline; detection remained positive.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks Edge 154.0.4258.37 after MSI installation failed even with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'Microsoft.Edge', version: '154.0.4258.37', architecture: 'x64',
      installerSha256: '4D8D922C8B2470084A380142CDFD51B2B28A83AF7982D8F023CB8FACBF258246',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'MSI install failed with 1603; no unambiguous uninstall identity.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the exact XplicitTrust release with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'XplicitTrust.Agent', version: '1.065', architecture: 'x64',
      installerSha256: '9015EEE906A0B84F2B5B0471E6F7C88C5BCF50DE6B6F32C5EB252D385D7FDBD2',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Captured MSI registration disappeared.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([
    ['1.4.203', 'DC347211CE31DC1D37BD6522B2BB96169747F626A19754C57F6868769E878A7C', false],
    ['1.4.203', 'DC347211CE31DC1D37BD6522B2BB96169747F626A19754C57F6868769E878A7C', true],
    ['1.4.204', '87B877EC7472F664E5264DC5367A5F18F4484AEA67A08B4ECA76F9A65729206C', false],
    ['1.4.204', '87B877EC7472F664E5264DC5367A5F18F4484AEA67A08B4ECA76F9A65729206C', true],
  ] as const)('blocks Orca %s (%s) with override=%s', async (version, installerSha256, qaOverride) => {
    const tuple = {
      wingetId: 'StablyAI.Orca', version, architecture: 'x64', installerSha256,
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Registered uninstaller was absent.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the mismatched MTGA Launcher release with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'WizardsoftheCoast.MTGALauncher', version: '1.0.124', architecture: 'x64',
      installerSha256: '96C64E5E0CD4D5758F3C9AE1AF7A2C6FFCF4782E273AEDE28FA92B8E63FFC368',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Manifest launcher identity was absent.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks the mismatched IntelliJ EAP payload with override=%s', async (qaOverride) => {
    const tuple = {
      wingetId: 'JetBrains.IntelliJIDEA.Ultimate.EAP', version: '252.26199.7', architecture: 'x64',
      installerSha256: 'F6DB9893CC39CF217788A24BBA5C375C332FA354F8BE57F6121BED1FC070F802',
    };
    getPackageCompatibilityBlockMock.mockResolvedValueOnce({
      ...tuple, code: 'failed_managed_lifecycle', detail: 'Manifest ARP key was absent; reputation unverified.',
    });
    await expect(enforceQaGate({ ...tuple, qaOverride })).rejects.toBeInstanceOf(QaCompatibilityGateError);
    expect(getPackageCompatibilityBlockMock).toHaveBeenCalledWith(expect.anything(), tuple);
    expect(getPackageResultMock).not.toHaveBeenCalled();
    expect(getQaResultMock).not.toHaveBeenCalled();
  });

  it('blocks a flagged current version even when its installation test passed', async () => {
    getPackageResultMock.mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({ data: failedRow, error: null })
      .mockResolvedValueOnce({ data: null, error: null });
    getQaResultMock.mockResolvedValue({
      ...failedRow,
      outcome: 'Passed',
      virustotal_status: 'flagged',
      virustotal_malicious: 2,
      virustotal_total_engines: 72,
    });
    await expect(
      enforceQaGate({ wingetId: 'OpenJS.NodeJS', version: '26.7.0', architecture: 'x64', installerSha256 })
    ).rejects.toBeInstanceOf(QaSecurityGateError);
  });

  it('holds suspicious-only verdicts under the known clean policy', async () => {
    getPackageResultMock.mockResolvedValue({ data: {
      ...failedRow,
      outcome: 'Passed',
      virustotal_status: 'suspicious',
      virustotal_malicious: 0,
      virustotal_suspicious: 3,
      virustotal_total_engines: 72,
    }, error: null });
    await expect(
      enforceQaGate({ wingetId: 'OpenJS.NodeJS', version: '26.7.0', architecture: 'x64', installerSha256 })
    ).rejects.toMatchObject({ details: { reason: 'reputation' } });
  });

  it('does not allow a manual override to bypass strict automatic QA', async () => {
    getPackageResultMock.mockResolvedValue({ data: null, error: null });
    await expect(
      enforceQaGate({
        wingetId: 'OpenJS.NodeJS',
        version: '26.7.0',
        architecture: 'x64',
        installerSha256,
        packageProfileSha256,
        requirePassed: true,
        qaOverride: true,
      })
    ).rejects.toBeInstanceOf(QaGateNotPassedError);
  });
  it.each([
    [null, false], [0, false], [1.5, false], [-1, false], [72, true],
  ])('shares covered-clean engine coverage with demand: %j', async (engines, covered) => {
    const row = { ...failedRow, outcome: 'Passed', virustotal_total_engines: engines };
    expect(isCoveredCleanReputation(row)).toBe(covered);
    getPackageResultMock.mockResolvedValue({ data: row, error: null });
    const result = enforceQaGate({ wingetId: row.winget_id, version: row.tested_version,
      architecture: row.architecture, installerSha256, requirePassed: true });
    if (covered) await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toMatchObject({ details: { reason: 'reputation' } });
  });
  it('uses the exact same newest-row ordering without an outcome filter', async () => {
    const builder: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'gte', 'order', 'limit']) builder[method] = vi.fn(() => builder);
    builder.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
    const client = { from: vi.fn(() => builder) };
    const key = { wingetId: 'Example.App', version: '1.2.3', architecture: 'x64', installerSha256 };
    await exactPayloadReputationQuery(client as never, key);
    expect(builder.order).toHaveBeenNthCalledWith(1, 'tested_at_utc', { ascending: false });
    expect(builder.order).toHaveBeenNthCalledWith(2, 'virustotal_scanned_at_utc', { ascending: false, nullsFirst: false });
    expect(builder.eq).not.toHaveBeenCalledWith('outcome', expect.anything());
    expect(builder.eq).toHaveBeenCalledWith('installer_sha256', installerSha256);
    await exactPayloadMaliciousQuery(client as never, key);
    expect(builder.gte).toHaveBeenCalledWith('virustotal_malicious', 1);
  });

});
