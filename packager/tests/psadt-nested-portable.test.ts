import { verifyMsixProvisioning } from '../../lib/qa/psadt-msix.fixture';
import { verifyChromiumRetry } from '../../lib/qa/psadt-chromium.fixture';
import { createHash } from 'node:crypto';
import { installCases, productCode, verifyGuidLookup, verifyMissingPublisher, verifyUninstallScope } from '../../lib/qa/psadt-uninstall-scope.fixture';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { JobProcessor } from '../src/job-processor';
import type { PackagingJob } from '../src/job-poller';

type ScriptGenerator = {
  generateDeployScript(job: PackagingJob, fileName: string): string;
  getInstallCommand(job: PackagingJob, fileName: string, silentSwitches: string): string;
  getUninstallCommand(job: PackagingJob, fileName: string): string;
  getPostInstallVerificationBlock(job: PackagingJob, escapedAppName: string): string;
  extractMsiProperties(silentSwitches: string): string;
  extractSilentSwitches(
    installCommand: string,
    installerType: string,
    nestedInstallerType?: string
  ): string;
};

const generator = JobProcessor.prototype as unknown as ScriptGenerator;

function packagingJob(overrides: Partial<PackagingJob> = {}): PackagingJob {
  return {
    id: 'candidate-1',
    user_id: 'user-1',
    user_email: 'qa@example.com',
    tenant_id: 'tenant-1',
    winget_id: 'EligianLabs.PIICrawlerCLI',
    version: '26.0807.2256',
    display_name: 'PIICrawler CLI',
    publisher: 'EligianLabs',
    architecture: 'x64',
    installer_type: 'zip',
    installer_url: 'https://example.com/piicrawler.zip',
    installer_sha256: 'A'.repeat(64),
    install_command: '',
    uninstall_command: 'REGISTRY_UNINSTALL:PIICrawler CLI',
    install_scope: 'machine',
    detection_rules: [],
    package_config: {
      nestedInstallerType: 'portable',
      nestedInstallerPath: 'piicrawler.exe',
      psadtConfig: {},
    },
    status: 'queued',
    progress_percent: 0,
    created_at: '2026-08-08T11:10:00.000Z',
    ...overrides,
  };
}

it.runIf(process.platform === 'win32')('retries Chromium setup contention within the original deadline', () => {
  verifyChromiumRetry(uninstallScript(packagingJob({
    installer_type: 'exe', install_command: 'setup.exe /silent', package_config: {},
    uninstall_command: 'REGISTRY_UNINSTALL:Brave',
  })));
}, 30_000);

function installScript(job: PackagingJob): string {
  return generator.getInstallCommand.call(generator, job, 'piicrawler.zip', '');
}

function uninstallScript(job: PackagingJob): string {
  return generator.getUninstallCommand.call(generator, job, 'piicrawler.zip');
}

describe('self-hosted current-version check', () => {
  it.runIf(process.platform === 'win32')('omits name lookup without a publisher', () => {
    const psadtConfig = { skipInstallIfCurrentVersionPresent: true };
    verifyMissingPublisher(uninstall_command => generator.generateDeployScript(packagingJob({
      installer_type: 'exe', uninstall_command, publisher: ' ', package_config: { psadtConfig },
    }), 'setup.exe'));
  }, 60_000);

  it.runIf(process.platform === 'win32').each(['exe', 'msi'])('GUID lookup for %s', (installerType) => {
    const uninstallCommand = `REGISTRY_UNINSTALL_PRODUCT:${productCode}:Contoso App`;
    const psadtConfig = { skipInstallIfCurrentVersionPresent: true };
    const script = generator.generateDeployScript(packagingJob({
      installer_type: installerType, uninstall_command: uninstallCommand, display_name: 'Contoso App',
      publisher: 'Contoso', architecture: 'x86', version: '2.0', install_command: 'setup.exe /S',
      package_config: { psadtConfig },
    }), 'setup.exe');
    verifyGuidLookup(script, installerType);
  }, 60_000);

  it.runIf(process.platform === 'win32')('scopes generated uninstall lookups and completion to the observed hive', () => {
    const generate = (installer_type: string, uninstall_command = 'REGISTRY_UNINSTALL:Contoso App', enabled = true) =>
      generator.generateDeployScript(packagingJob({
        installer_type, uninstall_command, display_name: 'Contoso App', publisher: 'Contoso',
        architecture: 'x86', version: '2.0', install_command: 'setup.exe /S',
        package_config: { psadtConfig: { skipInstallIfCurrentVersionPresent: enabled } },
      }), 'setup.exe');
    verifyUninstallScope(generate('exe'), generate('burn'),
      generate('exe', `REGISTRY_UNINSTALL_PRODUCT:${productCode}:Contoso App`), generate('exe', undefined, false), false);
  }, 60_000);

  it('only emits the scoped check for true and reuses the normal marker', () => {
    const generate = (flag?: unknown, overrides: Partial<PackagingJob> = {}) =>
      generator.generateDeployScript(packagingJob({
        installer_type: 'exe', install_command: 'setup.exe /S', install_scope: 'user',
        uninstall_command: "REGISTRY_UNINSTALL:O'Brien", publisher: "O'Corp",
        package_config: { psadtConfig: { skipInstallIfCurrentVersionPresent: flag } },
        ...overrides,
      }), 'setup.exe');
    expect(createHash('sha256').update(generate()).digest('hex'))
      .toBe('f6663eeb3c77d69261793c7bce8673f75a2624e9a6c1e2469e361fcc67560e9e');
    expect(generate(false)).toBe(generate());
    expect(generate('true')).toBe(generate());
    expect(generate(1)).toBe(generate());
    const script = generate(true);
    expect(script).not.toContain('Is64BitApplication');
    expect(generate(true, { architecture: 'x86', install_scope: 'machine' })).toContain('Is64BitApplication -eq $false');
    expect(generate(true, { architecture: 'neutral', install_scope: 'machine' })).not.toContain('Is64BitApplication');
    for (const evidence of [{ reviewedMultiProductInstallMinimumCount: 2 }, { reviewedRegistryInstallEvidence: {} }]) {
      expect(generate(true, { package_config: { psadtConfig: { skipInstallIfCurrentVersionPresent: true, ...evidence } } }))
        .not.toMatch(/skipInstall|UninstallRegistryPath/);
    }
    expect(script).toContain("Get-ADTApplication -Name 'O''Brien' -NameMatch 'Exact' -ApplicationType 'EXE'");
    expect(script).toContain("Publisher -eq 'O''Corp'");
    expect(script).toContain('HKEY_CURRENT_USER');
    expect(script.indexOf('Get-ADTApplication')).toBeLessThan(script.indexOf('$preInstallApplications'));
    expect(script).toContain('$capturedUninstallKey = [string]$currentApps[0].PSChildName');
    expect(script.match(/-Name 'UninstallRegistryKey' -Value/g)).toHaveLength(1);
    const code = '{12345678-1234-1234-1234-123456789ABC}';
    const msi = generate(true, { installer_type: 'msi', uninstall_command: 'msiexec /x ' + code });
    expect(msi).not.toContain('Is64BitApplication');
    expect(msi).toContain("Get-ADTApplication -FilterScript { $_.PSChildName -eq '" + code + "' }");
  });

  it.runIf(process.platform === 'win32')('checks current-version before UI and keeps the packaged marker and uninstall identity', () => {
    const input = installCases(({ architecture = 'x86', installScope = 'machine', installerType = 'exe',
      uninstallCommand = "REGISTRY_UNINSTALL:O'Brien" } = {}) => {
      const script = generator.generateDeployScript(packagingJob({
        installer_type: installerType, install_command: 'setup.exe /S', install_scope: installScope,
        uninstall_command: uninstallCommand, publisher: "O'Corp", display_name: "O'Brien", version: '2.0', architecture,
        package_config: { psadtConfig: { skipInstallIfCurrentVersionPresent: true } },
      }), 'setup.exe');
      return script.slice(script.indexOf('function Install-ADTDeployment'), script.indexOf('function Uninstall-ADTDeployment'));
    }, false);
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
      '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'], { input, encoding: 'utf8', timeout: 30_000 });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('VERSION_CHECK_OK');
  });
});

describe('nested portable PSADT generation', () => {
  it.runIf(process.platform === 'win32')('keeps Eclipse JEE paths short and refuses legacy or unmanaged folders', () => {
    const job = packagingJob({
      winget_id: 'EclipseFoundation.Eclipse.JEE',
      display_name: 'Eclipse IDE for Enterprise Java and Web Developers',
      package_config: {},
    });
    const install = installScript(job);
    const guard = install.slice(0, install.indexOf('$installParent =')).trim();
    expect(guard).toContain("Join-Path $env:ProgramFiles 'IntuneGet.Eclipse.JEE'");
    expect(261 - job.display_name.length + 'IntuneGet.Eclipse.JEE'.length).toBeLessThan(260);
    expect(uninstallScript(job)).toContain(guard);
    expect(generator.getPostInstallVerificationBlock(job, job.display_name)).toContain(guard);
    expect(install).toMatch(/Missing Eclipse JEE launcher[\s\S]+New-Item[^\n]+\.intuneget-eclipse-jee[\s\S]+\$replacementStarted = \$true/);
    for (const other of [{ winget_id: 'EclipseFoundation.Eclipse.Java' }, { display_name: 'Other' }, { install_scope: 'user' as const }]) {
      expect(installScript({ ...job, ...other })).not.toContain('IntuneGet.Eclipse.JEE');
    }

    // Execute the QA and GitHub Actions generator's actual selector, then exercise
    // its emitted guard against simulated directory states without touching disk.
    const source = readFileSync(new URL('../../.github/scripts/Create-PSADTPackage.ps1', import.meta.url), 'utf8');
    const selector = source.slice(source.indexOf('$isNestedPortable ='), source.indexOf('# Check if uninstall command uses special handling'));
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      function ConvertTo-PSSingleQuotedContent($Value) { return $Value }
      $WingetId = '${job.winget_id}'
      $DisplayName = '${job.display_name}'
      $installerTypeLower = 'zip'
      ${selector}
      $guard = [scriptblock]::Create($portableInstallPathLine)
      function Test-Path($LiteralPath, $PathType, $ErrorAction) {
        if ($LiteralPath.EndsWith($DisplayName)) { return $state -eq 'legacy' }
        if ($LiteralPath.EndsWith('.intuneget-eclipse-jee')) { return $state -eq 'owned' }
        return $state -ne 'absent'
      }
      function Get-Item($LiteralPath, [switch]$Force, $ErrorAction) { return @{Attributes=16} }
      $states = foreach ($state in 'absent','legacy','unmanaged','owned') {
        try { & $guard; 'allowed' } catch { 'refused' }
      }
      @{guard=$portableInstallPathLine; states=$states} | ConvertTo-Json -Compress
    `], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.guard.trim().replace(/\r/g, '')).toEqual(guard);
    expect(output.states).toEqual(['allowed', 'refused', 'refused', 'allowed']);
  });

  it.runIf(process.platform === 'win32')('executes the same exact Wacom silent-removal adapter in standalone packages', () => {
    const script = uninstallScript(packagingJob({
      winget_id: 'Wacom.WacomTabletDriver', display_name: 'Wacom Tablet',
      installer_type: 'exe', uninstall_command: 'REGISTRY_UNINSTALL_KEY:Wacom Tablet Driver:Wacom Tablet',
      package_config: { psadtConfig: {} },
    }));
    const start = script.indexOf('            $wacomRemover =');
    const end = script.indexOf('            $isCutePdfWriterUninstall =', start);
    expect(start).toBeGreaterThan(0);
    const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
function Test-Adapter($key, $path, $argsText) {
  $registeredUninstallRegistryKey = $key
  $registeredUninstallFile = $path
  $registeredArgumentText = $argsText
  $additionalUninstallArguments = @()
  ${script.slice(start, end)}
  return @($additionalUninstallArguments)
}
$path = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Tablet\\Wacom\\32\\Remove.exe'
[ordered]@{
 Exact = @(Test-Adapter 'Wacom Tablet Driver' $path '/u')
 AlreadySilent = @(Test-Adapter 'Wacom Tablet Driver' $path '/u /s')
 WrongKey = @(Test-Adapter 'Other' $path '/u')
 WrongPath = @(Test-Adapter 'Wacom Tablet Driver' 'C:\\Other\\Remove.exe' '/u')
 Install = @(Test-Adapter 'Wacom Tablet Driver' $path '/update')
} | ConvertTo-Json -Compress
`], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({ Exact: ['/s'], AlreadySilent: [], WrongKey: [], WrongPath: [], Install: [] });
    expect(script).toContain('The vendor uninstall command did not remove registration');
  });

  it('strips complete MSI UI tokens without leaking quiet suffix fragments', () => {
    expect(
      generator.extractMsiProperties.call(
        generator,
        '/quiet /norestart IACCEPTMSODBCSQLLICENSETERMS=YES ALLUSERS=1'
      )
    ).toBe('IACCEPTMSODBCSQLLICENSETERMS=YES ALLUSERS=1');
  });

  it('safely stages a top-level portable zip payload', () => {
    const script = installScript(packagingJob({
      installer_type: 'portable',
      package_config: {},
    }));

    expect(script).toContain('[System.IO.Compression.ZipFile]::OpenRead($archivePath)');
    expect(script).toContain('Move-Item -LiteralPath $portableStageDir -Destination $installPath');
    expect(script).not.toContain('Zip package does not declare');
  });

  it('treats a zip without nested metadata as a portable archive', () => {
    const job = packagingJob({ package_config: {} });
    const script = installScript(job);

    expect(script).toContain('[System.IO.Compression.ZipFile]::OpenRead($archivePath)');
    expect(script).toContain('Move-Item -LiteralPath $portableStageDir -Destination $installPath');
    expect(script).not.toContain('$declaredNestedPath');
    expect(uninstallScript(job)).toContain('Remove-Item -LiteralPath $installPath -Recurse -Force');
  });

  it.each(['bootstrap_x64.exe', 'bootstrap_x86.exe'])(
    'preserves the nested Windows Installer command in %s',
    (launcher) => {
      const tail = '/Q /C:"msiexec /i ""vcredist.msi"" /quiet /norestart"';
      expect(generator.extractSilentSwitches.call(generator, `"${launcher}" ${tail}`, 'exe')).toBe(tail);
    }
  );

  it.each(['exe', 'inno', 'nullsoft', 'burn'])(
    'preserves vendor action arguments for %s',
    (type) => {
      const tail = '/i "payload.msi" /x {PRODUCT-CODE} /p "settings.ini" /quiet';
      expect(generator.extractSilentSwitches.call(generator, `"setup.exe" ${tail}`, type)).toBe(tail);
    }
  );

  it.each([
    ['msiexec /i "payload.msi" /qn ALLUSERS=1', 'exe', undefined, '/qn ALLUSERS=1'],
    ['"C:\\Windows\\System32\\msiexec.exe" /i "payload.msi" /qn', 'exe', undefined, '/qn'],
    ['msiexec /i "payload.msi" /qn ALLUSERS=1', 'zip', 'msi', '/qn ALLUSERS=1'],
    ['"setup.exe" /Q /C:"msiexec /i ""inner.msi"" /quiet"', 'zip', 'exe', '/Q /C:"msiexec /i ""inner.msi"" /quiet"'],
    ['"setup.exe"', 'exe', undefined, '/S'],
    ['"setup.exe"', 'inno', undefined, '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-'],
    ['/x {PRODUCT-CODE} /qn', 'wix', undefined, '/qn'],
  ])('keeps the local extraction contract for %s', (command, type, nestedType, expected) => {
    expect(generator.extractSilentSwitches.call(generator, command, type, nestedType)).toBe(expected);
  });

  it.each([
    ['Expand-Archive -Path "app.zip" -DestinationPath app -Force', 'zip', 'inno', '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-'],
    ['powershell.exe -Command Expand-Archive -Path app.zip -DestinationPath app', 'zip', 'inno', '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-'],
    ['"setup.exe" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-', 'zip', 'inno', '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-'],
    ['"setup.exe" /configure https://aka.ms/fhlwingetconfig', 'exe', undefined, '/configure https://aka.ms/fhlwingetconfig'],
    ['msiexec.exe /i "agent.msi" /qn REBOOT=ReallySuppress ALLUSERS=1', 'msi', undefined, '/qn REBOOT=ReallySuppress ALLUSERS=1'],
    ['Expand-Archive -Path "app.zip" -DestinationPath app -Force', 'zip', undefined, ''],
    ['Expand-Archive -Path "app.zip" -DestinationPath app -Force', 'portable', undefined, ''],
  ])('extracts local silent switches without archive arguments', (command, type, nestedType, expected) => {
    expect(generator.extractSilentSwitches.call(generator, command, type, nestedType)).toBe(expected);
  });

  it('does not emit PowerShell archive tokens into a generated argument list', () => {
    const script = generator.generateDeployScript.call(generator, packagingJob({
      install_command: 'powershell.exe -Command Expand-Archive -Path app.zip -DestinationPath app',
    }), 'piicrawler.zip');

    expect(script).not.toMatch(/-ArgumentList '[^']*(?:-Command|-Archive)/);
  });
  it('preserves manifest-declared installer success exit codes', () => {
    const script = generator.generateDeployScript.call(generator, packagingJob({
      package_config: {
        nestedInstallerType: 'portable',
        nestedInstallerPath: 'piicrawler.exe',
        installerSuccessCodes: [1168],
        psadtConfig: {},
      },
    }), 'piicrawler.zip');
    expect(script).toContain('AppSuccessExitCodes = @(0, 1168)');
  });

  it('applies configured PSADT v4.1 processes before install and uninstall', () => {
    const script = generator.generateDeployScript.call(generator, packagingJob({
      package_config: {
        nestedInstallerType: 'portable',
        nestedInstallerPath: 'piicrawler.exe',
        psadtConfig: {
          processesToClose: [
            { name: 'StreamDeck.exe', description: "Elgato's Stream Deck" },
          ],
          showClosePrompt: false,
        },
      },
    }), 'piicrawler.zip');

    expect(script).toContain(
      "AppProcessesToClose = @(@{ Name = 'StreamDeck'; Description = 'Elgato''s Stream Deck' })"
    );
    expect(
      script.match(
        /Show-ADTInstallationWelcome -CloseProcesses \$adtSession\.AppProcessesToClose -Silent/g
      )
    ).toHaveLength(2);
  });

  it('uses a valid interactive deferral parameter set without duplicate countdowns', () => {
    const script = generator.generateDeployScript.call(generator, packagingJob({
      package_config: {
        nestedInstallerType: 'portable',
        nestedInstallerPath: 'piicrawler.exe',
        psadtConfig: {
          processesToClose: [{ name: 'Example', description: 'Example' }],
          showClosePrompt: false,
          allowDefer: true,
          deferTimes: 2,
          forceCloseProcessesCountdown: 45,
        },
      },
    }), 'piicrawler.zip');

    expect(script).toContain(
      'Show-ADTInstallationWelcome -CloseProcesses $adtSession.AppProcessesToClose -AllowDeferCloseProcesses -ForceCloseProcessesCountdown 45 -DeferTimes 2'
    );
    expect(script).not.toContain(
      '-ForceCloseProcessesCountdown 45 -ForceCloseProcessesCountdown'
    );
    expect(script).not.toContain('-Silent -ForceCloseProcessesCountdown');
  });

  it('fails closed instead of dropping malformed process lifecycle entries', () => {
    const job = packagingJob({
      package_config: {
        nestedInstallerType: 'portable',
        nestedInstallerPath: 'piicrawler.exe',
        psadtConfig: {
          processesToClose: [{ name: '..\\unsafe.exe', description: 'Unsafe' }],
        },
      },
    });

    expect(() => generator.generateDeployScript.call(generator, job, 'piicrawler.zip'))
      .toThrow('Invalid PSADT process name');
  });

  it('treats zero defer days as no day-based limit for PSADT v4.1', () => {
    const script = generator.generateDeployScript.call(generator, packagingJob({
      package_config: {
        nestedInstallerType: 'portable',
        nestedInstallerPath: 'piicrawler.exe',
        psadtConfig: {
          processesToClose: [{ name: 'Example', description: 'Example' }],
          allowDefer: true,
          deferTimes: 3,
          deferDays: 0,
        },
      },
    }), 'piicrawler.zip');

    expect(script).toContain('-AllowDeferCloseProcesses');
    expect(script).not.toContain('-DeferDays 0');

    const positiveScript = generator.generateDeployScript.call(generator, packagingJob({
      package_config: {
        nestedInstallerType: 'portable',
        nestedInstallerPath: 'piicrawler.exe',
        psadtConfig: { allowDefer: true, deferDays: 1.5 },
      },
    }), 'piicrawler.zip');
    expect(positiveScript).toContain('-DeferDays 1.5');

    const negativeJob = packagingJob({
      package_config: {
        nestedInstallerType: 'portable',
        nestedInstallerPath: 'piicrawler.exe',
        psadtConfig: { allowDefer: true, deferDays: -1 },
      },
    });
    expect(() => generator.generateDeployScript.call(generator, negativeJob, 'piicrawler.zip'))
      .toThrow('deferDays must be a number from 0 through 3650');
  });

  it('rejects string booleans and malformed deferral deadlines', () => {
    const stringBooleanJob = packagingJob({
      package_config: {
        nestedInstallerType: 'portable',
        nestedInstallerPath: 'piicrawler.exe',
        psadtConfig: { showClosePrompt: 'false' },
      },
    });
    expect(() => generator.generateDeployScript.call(
      generator,
      stringBooleanJob,
      'piicrawler.zip'
    )).toThrow('showClosePrompt must be a boolean');

    const invalidDeadlineJob = packagingJob({
      package_config: {
        nestedInstallerType: 'portable',
        nestedInstallerPath: 'piicrawler.exe',
        psadtConfig: { allowDefer: true, deferDeadline: 'next Tuesday' },
      },
    });
    expect(() => generator.generateDeployScript.call(
      generator,
      invalidDeadlineJob,
      'piicrawler.zip'
    )).toThrow('deferDeadline must be a valid ISO date');
  });

  it('safely stages the full archive and never executes the nested portable file', () => {
    const script = installScript(packagingJob());

    expect(script).toContain("$installPath = Join-Path $env:ProgramFiles 'PIICrawler CLI'");
    expect(script).toContain('[System.IO.Compression.ZipFile]::OpenRead($archivePath)');
    expect(script).toContain('Archive entry escapes the portable staging directory');
    expect(script).toContain("Join-Path $stageRoot 'piicrawler.exe'");
    expect(script).toContain('Move-Item -LiteralPath $portableStageDir -Destination $installPath');
    expect(script).not.toContain('Portable nested installers are not supported yet');
    expect(script).not.toContain('Running nested installer');
    expect(script).not.toContain('Expand-Archive');
  });

  it('removes the portable folder instead of using a registry uninstall sentinel', () => {
    const script = uninstallScript(packagingJob());

    expect(script).toContain("$installPath = Join-Path $env:ProgramFiles 'PIICrawler CLI'");
    expect(script).toContain('Remove-Item -LiteralPath $installPath -Recurse -Force');
    expect(script).not.toContain('REGISTRY_UNINSTALL');
    expect(script).not.toContain('cmd.exe');
  });

  it('keeps a custom uninstall command ahead of synthesized portable cleanup', () => {
    const job = packagingJob({
      package_config: {
        nestedInstallerType: 'portable',
        nestedInstallerPath: 'piicrawler.exe',
        psadtConfig: { uninstallCommand: 'cleanup.cmd /quiet' },
      },
    });

    const script = uninstallScript(job);

    expect(script).toContain('/c cleanup.cmd /quiet');
    expect(script).not.toContain('Remove-Item -LiteralPath $installPath');
  });

  it('uses the user programs directory for a user-scope portable package', () => {
    const job = packagingJob({ install_scope: 'user' });

    expect(installScript(job)).toContain(
      "$installPath = Join-Path $env:LOCALAPPDATA 'Programs\\PIICrawler CLI'",
    );
    expect(uninstallScript(job)).toContain(
      "$installPath = Join-Path $env:LOCALAPPDATA 'Programs\\PIICrawler CLI'",
    );
  });

  it.each([
    '..\\evil.exe',
    'folder\\..\\evil.exe',
    'C:\\evil.exe',
    '\\\\server\\share\\evil.exe',
    'folder\\tool.exe:payload',
  ])('rejects an unsafe declared nested path: %s', (nestedInstallerPath) => {
    const job = packagingJob({
      package_config: { nestedInstallerType: 'portable', nestedInstallerPath },
    });

    expect(() => installScript(job)).toThrow('Unsafe nested installer path');
  });

  it('normalizes a valid forward-slash nested path', () => {
    const job = packagingJob({
      package_config: {
        nestedInstallerType: 'portable',
        nestedInstallerPath: 'bin/piicrawler.exe',
      },
    });

    expect(installScript(job)).toContain("Join-Path $stageRoot 'bin\\piicrawler.exe'");
  });
});

describe('hosted PSADT portable generator', () => {
  it('contains the same safe nested-portable and uninstall decisions', () => {
    const scriptPath = fileURLToPath(
      new URL('../../.github/scripts/Create-PSADTPackage.ps1', import.meta.url),
    );
    const script = readFileSync(scriptPath, 'utf8');

    expect(script).toContain("$isNestedPortable = $installerTypeLower -eq 'zip'");
    expect(script).toContain("if ($installerTypeLower -eq 'portable' -or $isNestedPortable -or $isPlainPortableArchive)");
    expect(script).toContain('[System.IO.Compression.ZipFile]::OpenRead($installerPath)');
    expect(script).toContain('Archive entry escapes the portable staging directory');
    expect(script).not.toContain('Portable nested installers are not supported yet');
    expect(script).not.toContain('Zip package does not declare a nested installer');
    expect(script).toContain('if ($isNestedPortable -or $isPlainPortableArchive)');
    expect(script).toContain('Move-Item -LiteralPath $portableStageDir -Destination $installPath');
  });

  it('uses the non-admin PSADT log setting for user-scope packages', () => {
    const scriptPath = fileURLToPath(
      new URL('../../.github/scripts/Create-PSADTPackage.ps1', import.meta.url),
    );
    const script = readFileSync(scriptPath, 'utf8');

    expect(script).toContain("-Setting 'LogPathNoAdminRights'");
    expect(script).toContain('IntuneGet-PSADT-Bootstrap.log');
    expect(script).toContain('$env:LOCALAPPDATA\\IntuneGet\\Logs');
    expect(script).toContain('$env:WINDIR\\Logs\\Software');
    expect(script).toContain("`$envLocalAppData\\IntuneGet\\Logs");
    expect(script).not.toContain("-Setting 'LogPath' -ValueLiteral \"'C:\\ProgramData\\IntuneGet\\Logs'\"");
  });

  it('emits the PSADT progress dialog only when the package configuration enables it', () => {
    const scriptPath = fileURLToPath(
      new URL('../../.github/scripts/Create-PSADTPackage.ps1', import.meta.url),
    );
    const script = readFileSync(scriptPath, 'utf8');

    expect(script).toContain('if ($progressConfig -and $progressConfig.enabled)');
    expect(script).toContain('"    Show-ADTInstallationProgress$progressParamsStr"');
    expect(script.match(/Show-ADTInstallationProgress/g)).toHaveLength(1);
  });

  it('captures the vendor registry entry instead of invoking Winget as SYSTEM for uninstall', () => {
    const scriptPath = fileURLToPath(
      new URL('../../.github/scripts/Create-PSADTPackage.ps1', import.meta.url),
    );
    const script = readFileSync(scriptPath, 'utf8');

    expect(script).toContain('$preInstallApplications = @(Get-ADTApplication');
    expect(script).toContain("-Name ''UninstallRegistryKey''");
    expect(script).toContain('Get-ADTApplication -FilterScript { $_.PSChildName -eq $capturedUninstallKey }');
    expect(script).toContain(
      '$uninstallHandle = Start-ADTProcess @uninstallProcessParameters',
    );
    expect(script).toContain('$uninstallHandle.Task.IsCompleted');
    expect(script).toContain('$uninstallHandle.Task.GetAwaiter().GetResult().ExitCode');
    expect(script).toContain("$psadtConfig.Contains('reviewedUninstallArguments')");
    expect(script).toContain('$registeredUninstallArguments += $reviewedArgument');
    expect(script).toContain("$psadtConfig.Contains('uninstallCompletionTimeoutMinutes')");
    expect(script).toContain(
      '$uninstallDeadline = [DateTime]::UtcNow.AddMinutes($uninstallCompletionTimeoutMinutes)'
    );
    expect(script).not.toContain('Start-ADTProcess -FilePath $wingetExe');
    expect(script).not.toContain('uninstall --id $wingetId');
  });
});

describe('Burn bundle PSADT generation', () => {
  it('prefers an exact registered Burn helper and retains the packaged fallback', () => {
    const job = packagingJob({
      winget_id: 'Python.Python.3.14',
      display_name: 'Python 3.14',
      installer_type: 'burn',
      installer_url: 'https://www.python.org/ftp/python/3.14.7/python-3.14.7-amd64.exe',
      uninstall_command:
        'REGISTRY_UNINSTALL_PRODUCT:{97b6de30-6082-48d1-9bb4-9f43296531a4}:Python 3.14',
    });

    const script = generator.getUninstallCommand.call(
      generator,
      job,
      'python-3.14.7-amd64.exe'
    );

    expect(script).toContain(
      "$configuredProductCode = '{97b6de30-6082-48d1-9bb4-9f43296531a4}'"
    );
    expect(script).toContain(
      '$_.PSChildName -eq $registeredUninstallRegistryKey'
    );
    expect(script).toContain(
      '[string[]]$registeredUninstallArguments = @($registeredApplication."$($registeredUninstallProperty)ArgumentList" | Where-Object'
    );
    expect(script).toContain("Join-Path $adtSession.DirFiles 'python-3.14.7-amd64.exe'");
    expect(script).toContain(
      '$registeredUninstallFile = if ($registeredUninstallProperty) { [string]$registeredApplication."$($registeredUninstallProperty)FilePath" } else {'
    );
    expect(script).toContain('$burnUninstaller = $registeredUninstallFile');
    expect(script).toContain('$burnUninstaller = $bundledUninstaller');
    expect(script).toContain('FilePath = $burnUninstaller');
    expect(script).toContain('WorkingDirectory = $burnUninstallWorkingDirectory');
    expect(script).toContain("WindowStyle = 'Hidden'");
    expect(script).toContain(
      'The Burn uninstall command did not remove registration [$registeredUninstallRegistryKey]'
    );
    expect(script).toContain('$uninstallDeadline = [DateTime]::UtcNow.AddMinutes(5)');
    expect(script).toContain('NoWait = $true');
    expect(script).toContain('WaitForMsiExec = $true');
    expect(script).toContain('$uninstallHandle = Start-ADTProcess @uninstallProcessParameters');
    expect(script).toContain('The Burn uninstall parent process exited with code');
    expect(script).toContain('foreach ($verificationAttempt in 1..5)');
    expect(script).toContain("$registeredUninstallLeaf -in @('msiexec', 'msiexec.exe')");
    expect(script).toContain(
      "Start-ADTMsiProcess -Action 'Uninstall' -ProductCode $capturedMsiProductCode"
    );
    expect(script.indexOf('$registeredUninstallLeaf =')).toBeLessThan(
      script.indexOf('$capturedMsiProductCode =')
    );
  });

  it('narrows duplicate bundle and chained-MSI display names to the bundle entry', () => {
    const job = packagingJob({
      winget_id: 'Formlabs.PreForm',
      display_name: 'PreForm',
      installer_type: 'burn',
      uninstall_command: 'REGISTRY_UNINSTALL:PreForm',
    });

    const verification = generator.getPostInstallVerificationBlock.call(
      generator,
      job,
      'PreForm'
    );

    expect(verification).toContain(
      "if ($selectedApplications.Count -gt 1 -and 'burn' -in @('burn', 'exe'))"
    );
    expect(verification).toContain(
      '$bundleCandidates = @($selectedApplications | Where-Object {'
    );
    expect(verification).toContain('$isVisibleApplication -and -not $_.WindowsInstaller');
    expect(verification.indexOf('$selectedApplications.Count -gt 1')).toBeLessThan(
      verification.indexOf('$selectedApplications.Count -eq 1) { break }')
    );
  });

  it('uses nested EXE behavior for archived wrapper packages', () => {
    const job = packagingJob({
      installer_type: 'zip',
      uninstall_command: 'REGISTRY_UNINSTALL:Microsoft FSLogix Apps',
      package_config: {
        nestedInstallerType: 'exe',
        nestedInstallerPath: 'x64/Release/FSLogixAppsSetup.exe',
        psadtConfig: {},
      },
    });

    const verification = generator.getPostInstallVerificationBlock.call(
      generator,
      job,
      'FSLogix'
    );
    const uninstall = generator.getUninstallCommand.call(
      generator,
      job,
      'FSLogix.zip'
    );

    expect(verification).toContain(
      "$selectedApplications.Count -gt 1 -and 'exe' -in @('burn', 'exe')"
    );
    expect(uninstall).toContain(
      "$installedApps.Count -gt 1 -and 'exe' -in @('burn', 'exe')"
    );
  });

  it('keeps a reviewed nested EXE installer observable within its bounded wait', () => {
    const script = generator.getInstallCommand.call(
      generator,
      packagingJob({
        winget_id: 'Flashforge.FlashPrint',
        installer_type: 'zip',
        install_command:
          'FlashPrint.exe /exenoui /qb! REBOOT=ReallySuppress',
        package_config: {
          nestedInstallerType: 'exe',
          nestedInstallerPath: 'FlashPrint 5_5.8.3_x64.exe',
          psadtConfig: {
            reviewedInstallCompletionTimeoutMinutes: 15,
          },
        },
      }),
      'FlashPrint.zip',
      '/exenoui /qb! REBOOT=ReallySuppress'
    );

    expect(script).toContain(
      '$installDeadline = [DateTime]::UtcNow.AddMinutes(15)'
    );
    expect(script).toContain(
      'Start-ADTProcess -FilePath $nestedInstallerPath -ArgumentList \'/exenoui /qb! REBOOT=ReallySuppress\' -WindowStyle Hidden -WaitForMsiExec -NoWait -PassThru'
    );
    expect(script).toContain(
      'The reviewed nested vendor installer is still working.'
    );
    expect(script).toContain(
      '$installProcessExitCode = $installHandle.Task.GetAwaiter().GetResult().ExitCode'
    );
  });

  it('keeps executable-wrapper duplicate-entry narrowing disabled for native framework packages', () => {
    const job = packagingJob({
      installer_type: 'inno',
      uninstall_command: 'REGISTRY_UNINSTALL:Example App',
    });

    const verification = generator.getPostInstallVerificationBlock.call(
      generator,
      job,
      'Example App'
    );

    expect(verification).toContain(
      "$selectedApplications.Count -gt 1 -and 'inno' -in @('burn', 'exe')"
    );
    expect(verification).not.toContain(
      "$selectedApplications.Count -gt 1 -and 'inno' -in @('inno')"
    );
  });
});

describe('EXE product identity PSADT generation', () => {
  it('uses a reviewed exact non-MSI registry key for install capture and removal', () => {
    const job = packagingJob({
      winget_id: 'CodecGuide.K-LiteCodecPack.Full',
      display_name: 'K-Lite Codec Pack Full',
      installer_type: 'inno',
      uninstall_command:
        'REGISTRY_UNINSTALL_KEY:KLiteCodecPack_is1:K-Lite Codec Pack Full',
    });

    const snapshot = generator.getRegistryInstallSnapshotBlock.call(
      generator,
      job,
      'K-Lite Codec Pack Full'
    );
    const verification = generator.getPostInstallVerificationBlock.call(
      generator,
      job,
      'K-Lite Codec Pack Full'
    );
    const uninstall = generator.getUninstallCommand.call(
      generator,
      job,
      'klcp_full.exe'
    );

    expect(snapshot).toContain(
      "$configuredUninstallProductCode = 'KLiteCodecPack_is1'"
    );
    expect(verification).toContain(
      '[string]$_.PSChildName -eq $configuredUninstallProductCode'
    );
    expect(uninstall).toContain(
      "$configuredProductCode = 'KLiteCodecPack_is1'"
    );
    expect(uninstall).toContain(
      '$_.PSChildName -eq $configuredProductCode'
    );
    expect(uninstall).toContain("'inno' -eq 'inno'");
  });

  it('captures MSI identity when Winget leaves a PRODUCT_CODE placeholder', () => {
    const job = packagingJob({
      winget_id: 'Yealink.YealinkUSBConnect',
      display_name: 'Yealink USB Connect',
      installer_type: 'msi',
      uninstall_command: 'msiexec /x {PRODUCT_CODE} /qn /norestart',
    });

    const script = generator.generateDeployScript.call(generator, job, 'yealink.msi');
    const uninstall = generator.getUninstallCommand.call(generator, job, 'yealink.msi');

    expect(script).toContain('$preInstallApplications = @(Get-ADTApplication');
    expect(script).toContain('$capturedUninstallKey = [string]$selectedApplications[0].PSChildName');
    expect(uninstall).toContain('$capturedMsiProductCode');
    expect(uninstall).toContain("Start-ADTMsiProcess -Action 'Uninstall' -ProductCode $capturedMsiProductCode");
    expect(uninstall).not.toContain('{PRODUCT_CODE}');
    expect(uninstall).not.toContain("-ArgumentList '/c msiexec");
  });

  it('uses the same fail-closed architecture-label comparison as hosted packaging', () => {
    const verification = generator.getPostInstallVerificationBlock.call(
      generator,
      packagingJob({
        display_name: 'Mozilla Firefox',
        installer_type: 'nullsoft',
        uninstall_command: 'REGISTRY_UNINSTALL:Mozilla Firefox (en-US)',
      }),
      'Mozilla Firefox'
    );

    expect(verification).toContain('$configuredUninstallComparableName = ((');
    expect(verification).toContain('$architectureAgnosticMatches = @($changedApplications');
    expect(verification).toContain(
      'if ($architectureAgnosticMatches.Count -eq 1) { $selectedApplications = $architectureAgnosticMatches }'
    );
    expect(verification).toContain(
      '(x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)'
    );
    expect(verification.indexOf('$architectureAgnosticMatches')).toBeLessThan(
      verification.indexOf('$bundleCandidates')
    );
  });

  it('matches one publisher-decorated registry identity without widening the delta', () => {
    const verification = generator.getPostInstallVerificationBlock.call(
      generator,
      packagingJob({
        publisher: 'Microsoft',
        display_name: 'Microsoft SQL Server Management Studio 22',
        installer_type: 'exe',
        uninstall_command: 'REGISTRY_UNINSTALL:Microsoft SQL Server Management Studio 22',
      }),
      'Microsoft SQL Server Management Studio 22'
    );

    expect(verification).toContain("$configuredUninstallPublisherName = 'Microsoft'");
    expect(verification).toContain('$publisherAgnosticMatches = @($changedApplications');
    expect(verification).toContain(
      'if ($publisherAgnosticMatches.Count -eq 1) { $selectedApplications = $publisherAgnosticMatches }'
    );
    expect(verification.indexOf('$publisherAgnosticMatches')).toBeLessThan(
      verification.indexOf('$bundleCandidates')
    );
  });

  it('matches and removes one registry identity with the exact package-version suffix', () => {
    const job = packagingJob({
      winget_id: 'IPEVO.VisualizerLTSE',
      display_name: 'Visualizer LTSE',
      version: '1.2.73.0',
      installer_type: 'exe',
      uninstall_command: 'REGISTRY_UNINSTALL:Visualizer LTSE',
    });
    const verification = generator.getPostInstallVerificationBlock.call(
      generator,
      job,
      'Visualizer LTSE'
    );
    const uninstall = generator.getUninstallCommand.call(
      generator,
      job,
      'visualizer.exe'
    );

    expect(verification).toContain('$configuredUninstallVersionedName = if (');
    expect(verification).toContain('$versionSuffixedMatches = @($changedApplications');
    expect(verification).toContain(
      '[string]$_.DisplayVersion -eq $configuredUninstallVersion'
    );
    expect(uninstall).toContain('$configuredVersionedDisplayName = if (');
    expect(uninstall).toContain(
      "Get-ADTApplication -Name $configuredVersionedDisplayName -NameMatch 'Exact'"
    );
    expect(uninstall).toContain('[string]$_.DisplayVersion -eq $configuredVersion');
  });

  it('matches one localized registry identity without accepting helper entries', () => {
    const job = packagingJob({
      winget_id: 'Mozilla.Firefox.de',
      publisher: 'Mozilla',
      display_name: 'Mozilla Firefox (Deutsch)',
      installer_type: 'nullsoft',
      uninstall_command: 'REGISTRY_UNINSTALL:Mozilla Firefox (en-US)',
    });
    const script = generator.generateDeployScript.call(generator, job, 'firefox.exe');
    const verification = generator.getPostInstallVerificationBlock.call(
      generator,
      job,
      'Mozilla Firefox (Deutsch)'
    );

    expect(script).toContain("$configuredUninstallLocaleHint = 'de'");
    expect(verification).toContain('$configuredUninstallLocaleAgnosticName');
    expect(verification).toContain('$localeAgnosticMatches = @($changedApplications');
    expect(verification).toContain(
      'if ($localeAgnosticMatches.Count -eq 1) { $selectedApplications = $localeAgnosticMatches }'
    );
    expect(verification.indexOf('$localeAgnosticMatches')).toBeLessThan(
      verification.indexOf('$bundleCandidates')
    );
  });

  it('verifies and removes only the exact AppsAndFeatures product identity', () => {
    const job = packagingJob({
      winget_id: 'Adobe.Acrobat.Reader.64-bit',
      display_name: 'Adobe Acrobat Reader (64-bit)',
      installer_type: 'exe',
      uninstall_command:
        'REGISTRY_UNINSTALL_PRODUCT:{AC76BA86-1033-FF00-7760-BC15014EA700}:Adobe Acrobat Reader (64-bit)',
    });

    const verification = generator.getPostInstallVerificationBlock.call(
      generator,
      job,
      'Adobe Acrobat Reader (64-bit)'
    );
    const snapshot = generator.getRegistryInstallSnapshotBlock.call(
      generator,
      job,
      'Adobe Acrobat Reader (64-bit)'
    );
    const marker = generator.getRegistryMarkerCreation.call(generator, job);
    const uninstall = generator.getUninstallCommand.call(
      generator,
      job,
      'reader.exe'
    );

    expect(verification).toContain(
      '$_.PSChildName -eq $configuredUninstallProductCode'
    );
    expect(verification).toContain('$capturedUninstallKey = [string]$selectedApplications[0].PSChildName');
    expect(verification).toContain('foreach ($verificationAttempt in 1..30)');
    expect(verification).not.toContain('$existingNameMatches');
    expect(snapshot).toContain('$preInstallApplications = @(Get-ADTApplication');
    expect(marker).toContain("-Name 'UninstallRegistryKey' -Value $capturedUninstallKey");
    expect(uninstall).toContain(
      "$configuredProductCode = '{AC76BA86-1033-FF00-7760-BC15014EA700}'"
    );
    expect(uninstall).toContain('$registeredApplication.WindowsInstaller');
    expect(uninstall).toContain('$capturedMsiProductCode');
    expect(uninstall).toContain('[string]$registeredApplication.PSChildName');
    expect(uninstall).toContain('$uninstallHandle = Start-ADTProcess @uninstallProcessParameters');
    expect(uninstall).toContain('NoWait = $true');
    expect(uninstall).toContain("$isRegisteredMsiExec = $registeredUninstallLeaf -in @('msiexec', 'msiexec.exe')");
    expect(uninstall).toContain("$registeredUninstallFile = Join-Path $env:SystemRoot 'System32\\msiexec.exe'");
    expect(uninstall.indexOf('if ($isRegisteredMsiExec)')).toBeLessThan(
      uninstall.indexOf('if (-not (Test-Path -LiteralPath $registeredUninstallFile -PathType Leaf))')
    );
    expect(uninstall).toContain(
      'The vendor uninstall command did not remove registration [$registeredUninstallRegistryKey]'
    );
    expect(uninstall).toContain('$uninstallDeadline = [DateTime]::UtcNow.AddMinutes(5)');
    expect(uninstall).toContain('foreach ($verificationAttempt in 1..5)');
    expect(uninstall).toContain('refusing broad removal');
    expect(uninstall).not.toContain(
      "Start-ADTMsiProcess -Action 'Uninstall' -ProductCode '{AC76BA86-1033-FF00-7760-BC15014EA700}'"
    );

    const deployScript = generator.generateDeployScript.call(generator, job, 'reader.exe');
    expect(deployScript).toContain('$script:UninstallRebootExitCode = $null');
    expect(deployScript).toContain('Close-ADTSession -ExitCode $script:UninstallRebootExitCode');
  });

  it('resolves only bounded inbox PowerShell -File uninstall registrations', () => {
    const uninstall = generator.getUninstallCommand.call(
      generator,
      packagingJob({
        display_name: 'Namma Agent',
        installer_type: 'exe',
        uninstall_command: 'REGISTRY_UNINSTALL:Namma Agent',
      }),
      'namma-agent.exe'
    );

    expect(uninstall).toContain(
      "$isRegisteredPowerShellHost = $registeredUninstallLeaf -in @('powershell', 'powershell.exe')"
    );
    expect(uninstall).toContain('$powerShellFileSwitchIndexes.Count -ne 1');
    expect(uninstall).toContain('[string]$registeredApplication.InstallLocation');
    expect(uninstall).toContain('[Uri]::TryCreate($registeredPowerShellScript');
    expect(uninstall).toContain('$registeredPowerShellScriptUri.IsFile');
    expect(uninstall).toContain('[StringComparison]::OrdinalIgnoreCase');
    expect(uninstall).toContain(
      "$registeredUninstallFile = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'"
    );
    expect(uninstall).toContain(
      'The registered PowerShell uninstall command contains an unsupported host switch'
    );
    expect(uninstall).not.toContain('Get-Command powershell');
    expect(uninstall).not.toContain('[IO.Path]::IsPathFullyQualified');
  });

  it('emits apostrophe-safe registry identity strings', () => {
    const job = packagingJob({
      display_name: "Contoso O'Brien Agent",
      installer_type: 'exe',
      uninstall_command: "REGISTRY_UNINSTALL:Contoso O'Brien Agent",
    });

    const deployScript = generator.generateDeployScript.call(generator, job, 'setup.exe');
    expect(deployScript).toContain("$configuredUninstallDisplayName = 'Contoso O''Brien Agent'");
    expect(deployScript).toContain("$configuredDisplayName = 'Contoso O''Brien Agent'");
  });

  it('always verifies an exact product identity even when generic verification is disabled', () => {
    const job = packagingJob({
      installer_type: 'exe',
      uninstall_command:
        'REGISTRY_UNINSTALL_PRODUCT:{AC76BA86-1033-FF00-7760-BC15014EA700}:Adobe Acrobat Reader (64-bit)',
      package_config: { psadtConfig: { verifyInstall: false } },
    });

    expect(
      generator.getPostInstallVerificationBlock.call(generator, job, 'Adobe Acrobat Reader (64-bit)')
    ).toContain('$_.PSChildName -eq $configuredUninstallProductCode');
  });

  it('adds verified unattended switches when an EXE publishes only an interactive uninstall command', () => {
    const inno = generator.getUninstallCommand.call(
      generator,
      packagingJob({
        installer_type: 'inno',
        install_command: 'vendor.exe /VERYSILENT /NORESTART',
        uninstall_command:
          'REGISTRY_UNINSTALL_PRODUCT:{AC76BA86-1033-FF00-7760-BC15014EA700}:Vendor app',
      }),
      'vendor.exe'
    );
    const nullsoft = generator.getUninstallCommand.call(
      generator,
      packagingJob({
        installer_type: 'nullsoft',
        uninstall_command:
          'REGISTRY_UNINSTALL_PRODUCT:{AC76BA86-1033-FF00-7760-BC15014EA700}:Vendor app',
      }),
      'vendor.exe'
    );

    expect(inno).toContain("@('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-')");
    expect(nullsoft).toContain("$additionalUninstallArguments += '/S'");
    expect(inno).toContain("$safeManifestUninstallArguments = @('/VERYSILENT /NORESTART' -split '\\s+'");
  });

  it('uses the nested engine for ZIP-wrapped Inno uninstall normalization', () => {
    const uninstall = generator.getUninstallCommand.call(
      generator,
      packagingJob({
        installer_type: 'zip',
        install_command: 'MPC-BE.zip /VERYSILENT /NORESTART',
        uninstall_command: 'REGISTRY_UNINSTALL:MPC-BE x64 1.9.1',
        package_config: {
          nestedInstallerType: 'inno',
          nestedInstallerPath: 'MPC-BE.1.9.1.x64.exe',
          psadtConfig: {},
        },
      }),
      'MPC-BE.zip'
    );

    expect(uninstall).toContain("'inno' -eq 'inno'");
    expect(uninstall).not.toContain("'zip' -eq 'inno'");
  });

  it('uses the vendor-specific CutePDF silent uninstaller instead of Inno switches', () => {
    const uninstall = generator.getUninstallCommand.call(
      generator,
      packagingJob({
        installer_type: 'zip',
        install_command: 'CuteWriter.zip /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-',
        uninstall_command: 'REGISTRY_UNINSTALL:CutePDF Writer',
        package_config: {
          nestedInstallerType: 'inno',
          nestedInstallerPath: 'CuteWriter.exe',
          psadtConfig: {},
        },
      }),
      'CuteWriter.zip'
    );

    expect(uninstall).toContain("$registeredUninstallRegistryKey -ieq 'CutePDF Writer Installation'");
    expect(uninstall).toContain("$registeredUninstallLeaf -in @('unInstcpw.exe', 'unInstcpw64.exe')");
    expect(uninstall).toContain("$registeredUninstallArguments = @('/uninstall', '/s')");
    expect(uninstall).toContain(
      "if (-not $isCutePdfWriterUninstall -and (Split-Path -Leaf $registeredUninstallFile) -ine 'msiexec.exe'"
    );
    expect(uninstall).toContain('-not $isCutePdfWriterUninstall');
  });

  it('appends only bounded reviewed arguments to the exact registered vendor uninstaller', () => {
    const uninstall = generator.getUninstallCommand.call(
      generator,
      packagingJob({
        installer_type: 'exe',
        uninstall_command: 'REGISTRY_UNINSTALL:WinRAR',
        package_config: {
          psadtConfig: {
            reviewedUninstallArguments: ['/S', "vendor's-argument", '/S'],
          },
        },
      }),
      'winrar.exe'
    );

    expect(uninstall).toContain("$reviewedUninstallArguments = @('/S', 'vendor''s-argument')");
    expect(uninstall).toContain(
      "@($registeredUninstallArguments | Where-Object { [string]$_ -ieq $reviewedArgument }).Count -eq 0"
    );
    expect(uninstall.indexOf('$reviewedUninstallArguments = @(')).toBeLessThan(
      uninstall.indexOf('$uninstallHandle = Start-ADTProcess @uninstallProcessParameters')
    );
  });

  it('rejects unsafe reviewed uninstall argument collections', () => {
    expect(() => generator.getUninstallCommand.call(
      generator,
      packagingJob({
        installer_type: 'exe',
        uninstall_command: 'REGISTRY_UNINSTALL:Example',
        package_config: {
          psadtConfig: { reviewedUninstallArguments: ['--quiet\nRemove-Item C:\\'] },
        },
      }),
      'example.exe'
    )).toThrow('single-line');
  });

  it('guards only the reviewed recently created MSI uninstall helper', () => {
    const uninstall = generator.getUninstallCommand.call(
      generator,
      packagingJob({
        winget_id: 'Elgato.CameraHub',
        installer_type: 'msi',
        uninstall_command: 'REGISTRY_UNINSTALL:Elgato Camera Hub',
        package_config: {
          psadtConfig: {
            reviewedUninstallProcessGuard: {
              processName: 'Camera Hub.exe',
              argumentsPattern: '(?:^|\\s)--pre-uninstall(?:\\s|$).*--quit(?:\\s|$)',
              graceSeconds: 20,
              creationLookbackSeconds: 300,
            },
          },
        },
      }),
      'CameraHub.msi'
    );

    expect(uninstall).toContain("$reviewedGuardProcessName = 'Camera Hub.exe'");
    expect(uninstall).toContain(
      "$reviewedGuardArgumentsPattern = '(?:^|\\s)--pre-uninstall(?:\\s|$).*--quit(?:\\s|$)'"
    );
    expect(uninstall).toContain('$reviewedGuardGraceSeconds = 20');
    expect(uninstall).toContain('$reviewedGuardCreationLookbackSeconds = 300');
    expect(uninstall).toContain(
      '[DateTime]::UtcNow.AddSeconds(-$reviewedGuardCreationLookbackSeconds)'
    );
    expect(uninstall).toContain('$_.CreationDate.ToUniversalTime() -ge $StartedAt');
    expect(uninstall).toContain('$current.Name -ieq $ProcessName');
    expect(uninstall).toContain('Stop-Process -Id $current.ProcessId -Force');
    expect(uninstall).toContain(
      "Start-ADTMsiProcess -Action 'Uninstall' -ProductCode $capturedMsiProductCode"
    );
  });

  it('rejects an unsafe reviewed MSI uninstall process guard', () => {
    expect(() => generator.getUninstallCommand.call(
      generator,
      packagingJob({
        installer_type: 'msi',
        uninstall_command: 'REGISTRY_UNINSTALL:Example',
        package_config: {
          psadtConfig: {
            reviewedUninstallProcessGuard: {
              processName: '..\\helper.exe',
              argumentsPattern: '--quit',
              graceSeconds: 20,
            },
          },
        },
      }),
      'example.msi'
    )).toThrow('executable leaf name');

    expect(() => generator.getUninstallCommand.call(
      generator,
      packagingJob({
        installer_type: 'msi',
        uninstall_command: 'REGISTRY_UNINSTALL:Example',
        package_config: {
          psadtConfig: {
            reviewedUninstallProcessGuard: {
              processName: 'helper.exe',
              argumentsPattern: '--quit',
              graceSeconds: 20,
              creationLookbackSeconds: 601,
            },
          },
        },
      }),
      'example.msi'
    )).toThrow('creationLookbackSeconds');
  });

  it('extends registry-aware completion only for a reviewed vendor profile', () => {
    const uninstall = generator.getUninstallCommand.call(
      generator,
      packagingJob({
        winget_id: 'Microsoft.VisualStudio.Professional',
        installer_type: 'exe',
        uninstall_command: 'REGISTRY_UNINSTALL:Visual Studio Professional',
        package_config: {
          psadtConfig: {
            reviewedUninstallArguments: ['--quiet', '--norestart'],
            uninstallCompletionTimeoutMinutes: 15,
          },
        },
      }),
      'vs_Professional.exe'
    );

    expect(uninstall).toContain(
      "$reviewedUninstallArguments = @('--quiet', '--norestart')"
    );
    expect(uninstall).toContain(
      '$uninstallDeadline = [DateTime]::UtcNow.AddMinutes(15)'
    );
  });

  it('rejects unbounded vendor uninstall completion windows', () => {
    expect(() => generator.getUninstallCommand.call(
      generator,
      packagingJob({
        installer_type: 'exe',
        uninstall_command: 'REGISTRY_UNINSTALL:Example',
        package_config: {
          psadtConfig: { uninstallCompletionTimeoutMinutes: 31 },
        },
      }),
      'example.exe'
    )).toThrow('integer from 1 to 30');
  });

  it('uses the Adobe Creative Cloud desktop client unattended removal contract', () => {
    const uninstall = generator.getUninstallCommand.call(
      generator,
      packagingJob({
        installer_type: 'exe',
        install_command: 'Creative_Cloud_Set-Up.exe --mode=stub',
        uninstall_command: 'REGISTRY_UNINSTALL:Adobe Creative Cloud',
      }),
      'Creative_Cloud_Set-Up.exe'
    );

    expect(uninstall).toContain(
      "$isAdobeCreativeCloudUninstall = (Split-Path -Leaf $registeredUninstallFile) -ieq 'Creative Cloud Uninstaller.exe'"
    );
    expect(uninstall).toContain("$registeredUninstallArguments = @('-u', '--silent')");
    expect(uninstall).not.toContain("$registeredUninstallArguments = @('--mode=stub')");
  });

  it('fails closed when an exact product marker is malformed', () => {
    const uninstall = generator.getUninstallCommand.call(
      generator,
      packagingJob({
        installer_type: 'exe',
        uninstall_command:
          'REGISTRY_UNINSTALL_PRODUCT:not-a-guid:Vendor app {AC76BA86-1033-FF00-7760-BC15014EA700}',
      }),
      'vendor.exe'
    );

    expect(uninstall).toContain('exact vendor uninstall identity is malformed');
    expect(uninstall).not.toContain("Start-ADTMsiProcess -Action 'Uninstall'");
  });
});

describe('self-hosted MSIX PSADT generation', () => {
  const msixJob = (scope: 'user' | 'machine'): PackagingJob => packagingJob({
    winget_id: 'Microsoft.WindowsTerminal',
    display_name: 'Windows Terminal',
    version: '1.24.11911.0',
    installer_type: 'msix',
    installer_url: 'https://example.com/terminal.msixbundle',
    uninstall_command: 'MSIX_UNINSTALL:Microsoft.WindowsTerminal',
    install_scope: scope,
  });

  it('uses current-user AppX commands for user-scoped packages', () => {
    const job = msixJob('user');
    const install = generator.getInstallCommand.call(
      generator,
      job,
      'terminal.msixbundle',
      ''
    );
    const uninstall = generator.getUninstallCommand.call(
      generator,
      job,
      'terminal.msixbundle'
    );

    expect(install).toContain('Add-AppxPackage -Path $msixPath');
    expect(install).not.toContain('Add-AppxProvisionedPackage');
    expect(uninstall).toContain("Get-AppxPackage -Name 'Microsoft.WindowsTerminal'");
    expect(uninstall).not.toContain('-AllUsers');
    expect(uninstall).not.toContain('Get-AppxProvisionedPackage');
  });

  it('uses online provisioning only for machine-scoped packages', () => {
    const job = msixJob('machine');
    const install = generator.getInstallCommand.call(
      generator,
      job,
      'terminal.msixbundle',
      ''
    );
    const uninstall = generator.getUninstallCommand.call(
      generator,
      job,
      'terminal.msixbundle'
    );

    verifyMsixProvisioning(generator.generateDeployScript(job, 'terminal.msixbundle'));
    expect(install).toContain('Add-AppxProvisionedPackage -Online');
    expect(install).toContain("Wait-Job -Job $provisioningJob -Timeout 30");
    expect(install).toContain('MSIX/APPX provisioning is still in progress');
    expect(install).toContain('Receive-Job -Job $provisioningJob -ErrorAction Stop');
    expect(uninstall).toContain('Get-AppxProvisionedPackage -Online');
    expect(uninstall).toContain('Remove-AppxPackage -Package $pkg.PackageFullName -AllUsers');
  });

  it('uses the MSIX lifecycle for a ZIP-wrapped AppX payload', () => {
    const job = packagingJob({
      winget_id: 'Microsoft.DotNet.Native.Runtime',
      display_name: 'Microsoft .NET Native Runtime',
      version: '2.2.28604.0',
      installer_type: 'zip',
      installer_url: 'https://example.com/Dependencies.zip',
      uninstall_command: 'MSIX_UNINSTALL:Microsoft.NET.Native.Runtime.2.2',
      install_scope: 'machine',
      package_config: {
        nestedInstallerType: 'msix',
        nestedInstallerPath:
          'Dependencies\\x64\\Microsoft.NET.Native.Runtime.2.2.appx',
        psadtConfig: {},
      },
    });
    const install = generator.getInstallCommand.call(
      generator,
      job,
      'Dependencies.zip',
      ''
    );
    const uninstall = generator.getUninstallCommand.call(
      generator,
      job,
      'Dependencies.zip'
    );

    expect(install).toContain('$msixPath = $nestedInstallerPath');
    expect(install).toContain('Add-AppxProvisionedPackage -Online');
    expect(install).not.toContain('Start-ADTProcess -FilePath $nestedInstallerPath');
    expect(uninstall).toContain(
      "Get-AppxPackage -Name 'Microsoft.NET.Native.Runtime.2.2' -AllUsers"
    );
    expect(uninstall).toContain(
      'Machine-scoped MSIX/APPX removal verification failed for exact package identity'
    );
  });

  it('refuses a display-name fallback that is not an exact package identity', () => {
    const job = msixJob('user');
    job.uninstall_command = 'MSIX_UNINSTALL:Windows Terminal';

    expect(
      generator.getInstallCommand.call(generator, job, 'terminal.msixbundle', '')
    ).toContain('identity is missing or unsafe');
    expect(
      generator.getUninstallCommand.call(generator, job, 'terminal.msixbundle')
    ).toContain('refusing an ambiguous removal');
  });
});

describe('self-hosted restart reporting', () => {
  function generate(type: string, config: Record<string, unknown>) {
    return generator.generateDeployScript(packagingJob({
      installer_type: type, version: '2.0', install_command: 'setup.exe /S',
      uninstall_command: type === 'msix' ? 'MSIX_UNINSTALL:Example.App' : 'remove.exe',
      install_scope: type === 'msix' || type === 'portable' ? 'user' : 'machine',
      package_config: {
        ...(type === 'zip' ? { nestedInstallerType: 'exe', nestedInstallerPath: 'setup.exe' } : {}),
        psadtConfig: config,
      },
    }), 'setup.' + type);
  }

  it('omits reporting when false and rejects invalid flags', () => {
    expect(generate('exe', { restartRequired: false })).toBe(generate('exe', {}));
    expect(() => generate('exe', { restartRequired: 'true' })).toThrow(/restartRequired/);
  });

  const removal = { removeExistingInstall: true, restartRequired: true };
  const reviewed = { ...removal, reviewedInstallCompletionTimeoutMinutes: 15 };
  const post = { postInstallCommands: ['echo test'] };

  it.runIf(process.platform === 'win32').each([
    // Optional trailing values are the old MSI removal and post-command codes.
    ['portable after removal', 'portable', 0, removal, 3010, 1641],
    ['MSIX after removal', 'msix', 0, removal, 3010, 1641],
    ['reviewed after removal', 'zip', 0, reviewed, 3010, 1641],
    ['soft removal', 'portable', 0, removal, 3010, 3010],
    ['installer after removal', 'zip', 1641, reviewed, 1641, 3010],
    ['failed installer after removal', 'zip', 1603, reviewed, 60001, 1641],
    ['failed check after removal', 'exe', 0, { ...removal, verifyInstall: true }, 60001, 1641],
    ['stored failure after removal', 'exe', 1603, removal, 1603, 1641],
    ['post restart', 'exe', 0, { ...post, restartRequired: true }, 3010, 0, 1641],
    ['off post restart', 'exe', 0, post, 1641, 0, 1641],
    ['off MSIX removal', 'msix', 0, { removeExistingInstall: true }, 1641, 1641],
    ['off reviewed removal', 'zip', 0, { ...reviewed, restartRequired: false }, 1641, 1641],
    ['off soft removal', 'portable', 0, { removeExistingInstall: true }, 3010, 3010],
    ['off removal', 'portable', 0, { removeExistingInstall: true }, 1641, 1641],
    ['off reviewed reboot after removal', 'zip', 3010, { ...reviewed, restartRequired: false }, 3010, 1641],
    ['off reviewed reboot before post', 'zip', 3010, { ...post, reviewedInstallCompletionTimeoutMinutes: 15 }, 3010, 0, 1641],
    ['plain', 'exe', 0, {}, 0],
    ['required', 'exe', 0, { restartRequired: true }, 3010],
    ['post command', 'exe', 0, { restartRequired: true, postInstallCommands: ['echo test'] }, 3010],
    ['hard reboot', 'exe', 1641, { restartRequired: true, postInstallCommands: ['echo test'] }, 1641],
    ['reviewed', 'zip', 3010, { reviewedInstallCompletionTimeoutMinutes: 15 }, 3010],
    ['reviewed hard reboot', 'zip', 1641, { restartRequired: true, reviewedInstallCompletionTimeoutMinutes: 15 }, 1641],
    ['current', 'exe', 0, { restartRequired: true, skipInstallIfCurrentVersionPresent: true }, 0],
    ['MSI installed', 'msi', 0, { restartRequired: true }, 3010],
    ['MSI skipped', 'msi', 1638, { restartRequired: true }, 0],
    ['MSIX current', 'msix', 0, { restartRequired: true }, 0],
    ['failed verification', 'exe', 0, { restartRequired: true, verifyInstall: true }, 60001],
    ['failed after reboot request', 'exe', 3010, { restartRequired: true, verifyInstall: true }, 60001],
    ['failed session', 'exe', 1603, { restartRequired: true }, 1603],
    ['uninstall', 'exe', 0, { restartRequired: true }, 0],
  ] as const)('%s returns the expected code under strict mode', (scenario, type, code, config, expected, removalCode = 0, postCode = 0) => {
    const script = generate(type, config);
    expect(script).not.toContain('Show-ADTInstallationRestartPrompt');
    const stubs = `
function Import-Module {}
function Get-ADTBoundParametersAndDefaultValues { @{} }
function Remove-ADTHashtableNullOrEmptyValues { param($Hashtable) $Hashtable }
function Open-ADTSession {
    $adtSession.DeploymentType = '${scenario === 'uninstall' ? 'Uninstall' : 'Install'}'
    $adtSession.DirFiles = $env:TEMP
    $adtSession.MsiRan = $false
    $adtSession.Code = 0
    Add-Member -InputObject $adtSession -MemberType ScriptMethod -Name GetExitCode -Value { $this.Code }
    Add-Member -InputObject $adtSession -MemberType ScriptMethod -Name SetExitCode -Value { param($code) $this.Code = $code }
    $adtSession
}
function Close-ADTSession {
    param($ExitCode)
    if ($PSBoundParameters.ContainsKey('ExitCode') -and (!$adtSession.Code -or $ExitCode -ne 60001)) {
        $adtSession.Code = $ExitCode
    }
    Write-Output "closed=$($adtSession.Code)"
}
function Write-ADTLogEntry {}
function Resolve-ADTErrorRecord { param($ErrorRecord) [Console]::Error.WriteLine($ErrorRecord) }
function Set-ADTRegistryKey {}
function Remove-ADTRegistryKey {}
function Test-Path { param($LiteralPath) $LiteralPath -like '*setup.exe' -or $LiteralPath -like '*setup.portable' }
function Expand-Archive {}
function New-Item {}
function Remove-Item {}
function Get-Item { Microsoft.PowerShell.Management\\Get-Item -LiteralPath $env:TEMP }
function Get-ChildItem {}
function Copy-Item { Write-Output "copy=$($adtSession.Code)" }
function Add-AppxPackage { Write-Output "add=$($adtSession.Code)" }
function Get-AppxPackage { if ('${scenario}' -eq 'MSIX current') { [pscustomobject]@{Version='2.0'} } }
function Uninstall-ADTApplication {
    param($InstalledApplication)
    $script:oldMsiPresent = $false
    $adtSession.Code = ${removalCode}
    Write-Output "removed=$($InstalledApplication.DisplayVersion)"
}
$script:oldMsiPresent = ${removalCode} -ne 0
function Get-ADTApplication {
    if ($script:oldMsiPresent) {
        return [pscustomobject]@{DisplayVersion='1.0';WindowsInstaller=$true}
    }
    if ('${scenario}' -eq 'current' -or $adtSession.MsiRan) {
        [pscustomobject]@{PSChildName='fixture';DisplayName='PIICrawler CLI';PSPath='HKEY_LOCAL_MACHINE\\Software';Publisher='EligianLabs';Is64BitApplication=$true;DisplayVersion='2.0'}
    }
}
function Start-ADTMsiProcess { param([switch]$PassThru) $adtSession.MsiRan = $true; if ($PassThru) { [pscustomobject]@{ExitCode=${code}} } }
function Start-ADTProcess {
    param($FilePath, [switch]$NoWait)
    if ($NoWait) {
        if (${removalCode}) { Write-Host "nested=$($adtSession.Code)" }
        return @{Task=[Threading.Tasks.Task]::FromResult([pscustomobject]@{ExitCode=${code}})}
    }
    $adtSession.Code = if ($FilePath -like '*cmd.exe') { ${postCode} } else { ${code} }
}
`;
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'], {
      input: script.replace('## MARK: Variables', () => stubs), encoding: 'utf8', timeout: 20000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const trace = removalCode ? ['removed=1.0'] : [];
    const steps: Record<string, string> = { portable: 'copy', msix: 'add', zip: 'nested' };
    const step = steps[type];
    if (removalCode && step) {
      trace.push(step + '=' + ('restartRequired' in config && config.restartRequired ? 0 : removalCode));
    }
    expect(result.stdout.trim().split(/\r?\n/), result.stderr).toEqual([...trace, 'closed=' + expected]);
  }, 30000);
});
