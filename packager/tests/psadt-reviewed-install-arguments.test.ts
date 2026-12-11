import { describe, expect, it } from 'vitest';
import { JobProcessor } from '../src/job-processor';
import type { PackagingJob } from '../src/job-poller';

const generator = JobProcessor.prototype as unknown as {
  generateDeployScript(job: PackagingJob, fileName: string): string;
};

function packagingJob(
  installCommand: string,
  psadtConfig: Record<string, unknown>,
  overrides: Partial<PackagingJob> = {}
): PackagingJob {
  return {
    id: 'reviewed-install-fixture', user_id: 'user', user_email: 'qa@example.com', tenant_id: 'tenant',
    winget_id: 'Google.EarthPro', version: '7.3.7', display_name: 'Google Earth Pro',
    publisher: 'Google', architecture: 'x64', installer_type: 'exe',
    installer_url: 'https://dl.google.com/earth/client/advanced/current/googleearthprowin-7.3.7-x64.exe',
    installer_sha256: 'A'.repeat(64),
    install_command: installCommand,
    uninstall_command: 'REGISTRY_UNINSTALL:Google Earth Pro',
    install_scope: 'machine', detection_rules: [], package_config: { psadtConfig },
    status: 'queued', progress_percent: 0, created_at: '2026-12-11T00:00:00Z',
    ...overrides,
  };
}

const installerCall = (deployment: string) =>
  [...deployment.matchAll(/Start-ADTProcess -FilePath "\$\(\$adtSession\.DirFiles\)\\installer\.exe" -ArgumentList '([^']*)'/g)]
    .map((match) => match[1]);

describe('self-hosted reviewed install arguments', () => {
  it('runs a plain EXE catalog default with only the reviewed property, not the generic /S', () => {
    const deployment = generator.generateDeployScript(
      packagingJob('"googleearthprowin-7.3.7-x64.exe"', { reviewedInstallArguments: ['OMAHA=1'] }),
      'installer.exe'
    );

    expect(installerCall(deployment)).toEqual(['OMAHA=1']);
    expect(deployment).not.toContain("-ArgumentList '/S");
  });

  it('keeps the stored vendor argument and contains exactly one OMAHA=1 when the tail already has it', () => {
    const deployment = generator.generateDeployScript(
      packagingJob('"googleearthprowin-7.3.7-x64.exe" /vendorflag OMAHA=1', { reviewedInstallArguments: ['OMAHA=1'] }),
      'installer.exe'
    );

    expect(installerCall(deployment)).toEqual(['/vendorflag OMAHA=1']);
  });

  it('appends a reviewed argument after the stored tail, as the hosted packager does', () => {
    const deployment = generator.generateDeployScript(
      packagingJob('"setup.exe" /silent', { reviewedInstallArguments: ['OMAHA=1'] }),
      'installer.exe'
    );

    expect(installerCall(deployment)).toEqual(['/silent OMAHA=1']);
  });

  it('keeps the action verb of a stored verb-and-switch tail before the reviewed argument', () => {
    const deployment = generator.generateDeployScript(
      packagingJob('"setup.exe" install --quiet', { reviewedInstallArguments: ['OMAHA=1'] }),
      'installer.exe'
    );

    expect(installerCall(deployment)).toEqual(['install --quiet OMAHA=1']);
  });

  it('matches an already stored reviewed argument case-insensitively as a whole token', () => {
    const deployment = generator.generateDeployScript(
      packagingJob('"setup.exe" /vendorflag omaha=1', { reviewedInstallArguments: ['OMAHA=1'] }),
      'installer.exe'
    );

    expect(installerCall(deployment)).toEqual(['/vendorflag omaha=1']);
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
