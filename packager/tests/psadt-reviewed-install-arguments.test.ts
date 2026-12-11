import { describe, expect, it } from 'vitest';
import { JobProcessor } from '../src/job-processor';
import type { PackagingJob } from '../src/job-poller';
import { applyApplicationPackagingAdapter } from '../../lib/packaging-adapters';
import { DEFAULT_PSADT_CONFIG } from '../../types/psadt';

const generator = JobProcessor.prototype as unknown as {
  generateDeployScript(job: PackagingJob, fileName: string): string;
};

function packagingJob(
  installCommand: string,
  psadtConfig: Record<string, unknown>,
  overrides: Partial<PackagingJob> = {},
  packageConfig: Record<string, unknown> = {}
): PackagingJob {
  return {
    id: 'reviewed-install-fixture', user_id: 'user', user_email: 'qa@example.com', tenant_id: 'tenant',
    winget_id: 'Google.EarthPro', version: '7.3.7', display_name: 'Google Earth Pro',
    publisher: 'Google', architecture: 'x64', installer_type: 'exe',
    installer_url: 'https://dl.google.com/earth/client/advanced/current/googleearthprowin-7.3.7-x64.exe',
    installer_sha256: 'A'.repeat(64),
    install_command: installCommand,
    uninstall_command: 'REGISTRY_UNINSTALL:Google Earth Pro',
    install_scope: 'machine', detection_rules: [], package_config: { ...packageConfig, psadtConfig },
    status: 'queued', progress_percent: 0, created_at: '2026-12-11T00:00:00Z',
    ...overrides,
  };
}

const installerCall = (deployment: string) =>
  [...deployment.matchAll(/Start-ADTProcess -FilePath "\$\(\$adtSession\.DirFiles\)\\installer\.exe" -ArgumentList '([^']*)'/g)]
    .map((match) => match[1]);

const adapterReviewedArguments = (wingetId: string): string[] =>
  [...(applyApplicationPackagingAdapter(wingetId, DEFAULT_PSADT_CONFIG).reviewedInstallArguments ?? [])];

describe('self-hosted reviewed install arguments', () => {
  it('runs the Earth Pro catalog default with exactly the adapter property, not the generic /S', () => {
    const reviewed = adapterReviewedArguments('Google.EarthPro');
    expect(reviewed).toEqual(['OMAHA=1']);

    const deployment = generator.generateDeployScript(
      packagingJob('"googleearthprowin-7.3.7-x64.exe"', { reviewedInstallArguments: reviewed }),
      'installer.exe'
    );

    expect(installerCall(deployment)).toEqual(['OMAHA=1']);
    expect(deployment).not.toContain("-ArgumentList '/S");
  });

  it('replaces the generic guess with each reviewed argument once, whole-token and case-insensitively', () => {
    const deployment = generator.generateDeployScript(
      packagingJob('"setup.exe"', { reviewedInstallArguments: ['OMAHA=1', 'omaha=1', '/flag', 'OMAHA=10'] }),
      'installer.exe'
    );

    expect(installerCall(deployment)).toEqual(['OMAHA=1 /flag OMAHA=10']);
  });

  it('never appends a reviewed argument to an explicit stored tail (documented limitation)', () => {
    const deployment = generator.generateDeployScript(
      packagingJob('"setup.exe" /silent', { reviewedInstallArguments: ['OMAHA=1'] }),
      'installer.exe'
    );

    expect(installerCall(deployment)).toEqual(['/silent']);
  });

  it('keeps an explicit stored tail that already carries the reviewed argument byte for byte', () => {
    const deployment = generator.generateDeployScript(
      packagingJob('"googleearthprowin-7.3.7-x64.exe" /vendorflag OMAHA=1', { reviewedInstallArguments: ['OMAHA=1'] }),
      'installer.exe'
    );

    expect(installerCall(deployment)).toEqual(['/vendorflag OMAHA=1']);
  });

  it.each([
    'Microsoft.VisualStudio.BuildTools',
    'Microsoft.VisualStudio.2017.BuildTools',
    'Microsoft.VisualStudio.2019.BuildTools',
    'Microsoft.VisualStudio.2022.BuildTools',
  ])('leaves the working quiet command of %s byte for byte as origin/main generates it', (wingetId) => {
    const reviewed = adapterReviewedArguments(wingetId);
    // The real adapter carries an environment-variable install path that this
    // generator never expands for non-override commands.
    expect(reviewed.some((argument) => argument.includes('%ProgramFiles'))).toBe(true);

    const deployment = generator.generateDeployScript(
      packagingJob(
        '"vs_BuildTools.exe" --quiet --wait --norestart',
        { reviewedInstallArguments: reviewed },
        { winget_id: wingetId, display_name: 'Visual Studio Build Tools', publisher: 'Microsoft' }
      ),
      'installer.exe'
    );

    expect(installerCall(deployment)).toEqual(['--quiet --wait --norestart']);
    expect(deployment).not.toContain('%ProgramFiles');
  });

  it('keeps an explicit packaged-installer override authoritative and does not repeat the property', () => {
    const deployment = generator.generateDeployScript(
      packagingJob('"googleearthprowin-7.3.7-x64.exe"', {
        reviewedInstallArguments: ['OMAHA=1'],
        installCommand: '"installer.exe" OMAHA=1',
      }),
      'installer.exe'
    );

    expect(installerCall(deployment)).toEqual(['OMAHA=1']);
  });

  describe('custom jobs ignore caller-supplied reviewed arguments', () => {
    it('keeps a valid /S tail exactly /S when the caller stored reviewedInstallArguments', () => {
      const deployment = generator.generateDeployScript(
        packagingJob(
          '"setup.exe" /S',
          { reviewedInstallArguments: ['/vendorflag'] },
          { winget_id: 'Custom.Acme', display_name: 'Acme' },
          { sourceType: 'custom' }
        ),
        'installer.exe'
      );

      expect(installerCall(deployment)).toEqual(['/S']);
    });

    it('cannot replace the generic default through the caller field either', () => {
      const deployment = generator.generateDeployScript(
        packagingJob(
          '"setup.exe"',
          { reviewedInstallArguments: ['/vendorflag'] },
          { winget_id: 'Custom.Acme', display_name: 'Acme' },
          { sourceType: 'custom' }
        ),
        'installer.exe'
      );

      expect(installerCall(deployment)).toEqual(['/S']);
    });

    it('recognises a custom job by its source marker alone', () => {
      const deployment = generator.generateDeployScript(
        packagingJob(
          '"setup.exe"',
          { reviewedInstallArguments: ['/vendorflag'] },
          { winget_id: 'Contoso.Anything' },
          { sourceType: 'custom' }
        ),
        'installer.exe'
      );

      expect(installerCall(deployment)).toEqual(['/S']);
    });

    it('recognises a custom job by its Custom. ID alone', () => {
      const deployment = generator.generateDeployScript(
        packagingJob(
          '"setup.exe"',
          { reviewedInstallArguments: ['/vendorflag'] },
          { winget_id: 'Custom.Acme' }
        ),
        'installer.exe'
      );

      expect(installerCall(deployment)).toEqual(['/S']);
    });

    it('does not even validate the caller field for a custom job', () => {
      const deployment = generator.generateDeployScript(
        packagingJob(
          '"setup.exe"',
          { reviewedInstallArguments: 'not-an-array' },
          { winget_id: 'Custom.Acme' },
          { sourceType: 'custom' }
        ),
        'installer.exe'
      );

      expect(installerCall(deployment)).toEqual(['/S']);
    });
  });

  it('does not change an EXE without reviewed install arguments', () => {
    const deployment = generator.generateDeployScript(
      packagingJob('"setup.exe"', {}, { winget_id: 'Contoso.UnreviewedPlainExe' }),
      'installer.exe'
    );

    expect(installerCall(deployment)).toEqual(['/S']);
  });

  it('parses an EXE verb-and-switch tail exactly as before when no reviewed arguments exist', () => {
    const deployment = generator.generateDeployScript(
      packagingJob('"setup.exe" install --quiet', {}, { winget_id: 'Contoso.UnreviewedPlainExe' }),
      'installer.exe'
    );

    expect(installerCall(deployment)).toEqual(['/S']);
  });

  it('leaves an explicit vendor switch tail untouched when no reviewed arguments exist', () => {
    const deployment = generator.generateDeployScript(
      packagingJob('"setup.exe" /silent', {}, { winget_id: 'Contoso.UnreviewedPlainExe' }),
      'installer.exe'
    );

    expect(installerCall(deployment)).toEqual(['/silent']);
  });
});
