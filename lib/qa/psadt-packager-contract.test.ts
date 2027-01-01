import { verifyMsixProvisioning } from './psadt-msix.fixture';
import { verifyChromiumRetry } from './psadt-chromium.fixture';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { APPLICATION_PACKAGING_ADAPTERS, VISUAL_STUDIO_MANAGED_INSTALL_PATHS, applyApplicationPackagingAdapter, resolveApplicationUninstallCommand } from '@/lib/packaging-adapters';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import { generateUninstallCommand } from '@/lib/detection-rules';
import { CURATED_APPS } from '@/lib/curated-catalog/definitions';
import { buildCuratedCartItem, curatedWorkflowInput } from '@/lib/curated-catalog/package';
import { releaseFixture } from '@/lib/curated-catalog/test-fixtures';
import { JobProcessor, legacySharedInstallations } from '@/packager/src/job-processor';
import type { PackagingJob } from '@/packager/src/job-poller';
import { buildQaPackageIdentity } from './package-profile';
import { buildQaCatalogTestConfig } from './test-config';

describe('bounded registration evidence', () => {
  it.runIf(process.platform === 'win32')('selects the literal Cursor manifest key among three changed registrations', () => {
    const key = '{D7D7D7D7-7D7D-7D7D-7D7D-7D7D7D7D7D7D}}_is1';
    const app = { wingetId: 'Anysphere.Cursor', name: 'Cursor', publisher: 'Anysphere', version: '3.33.34' };
    const config = buildQaCatalogTestConfig({
      app, manifest: { InstallerType: 'inno' },
      installer: { Architecture: 'x64', Scope: 'machine', ProductCode: key,
        InstallerUrl: 'https://example.com/CursorSetup-x64-3.33.34.exe',
        InstallerSha256: '6BEB3976F6E20C29D11AF5D8EED514EDDF4A3D5ACF940993D3D580D570464628' },
    });
    const generated = generateRegistryUninstallPackage('inno', app.name, [], config.psadtConfig, [],
      app.wingetId, app.name, app.version, config.uninstallCommand, config.silentArgs,
      'machine', '', '', undefined, false, app.publisher).replace(/\r\n/g, '\n');
    const identity = generated.split('\n').filter(line =>
      /^\s*\$configuredUninstall(?:ProductCode|DisplayName|LocaleHint) =/.test(line)).join('\n');
    const start = generated.indexOf('    # Capture the registry uninstall entry');
    const end = generated.indexOf('\n    if ($selectedApplications.Count -eq 1) {\n', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const selector = generated.slice(start, end);
    const script = `
$ErrorActionPreference = 'Stop'
${identity}
$adtSession = [pscustomobject]@{ AppVersion = '3.33.34'; AppVendor = 'Anysphere' }
$preInstallApplications = @()
$multiProductInstallationVerified = $false
function Get-ADTApplication { $entries }
function Start-Sleep { param($Seconds) }
$cursor = [pscustomobject]@{ PSChildName = '${key}'; PSPath = 'fixture1'; DisplayName = 'Grok Build'; Publisher = 'Anysphere'; DisplayVersion = '3.33.34'; SystemComponent = $false }
$edge = [pscustomobject]@{ PSChildName = 'Microsoft Edge'; PSPath = 'fixture2'; DisplayName = 'Microsoft Edge'; Publisher = 'Microsoft Corporation'; DisplayVersion = '158.0.4370.61'; SystemComponent = $false }
$webView = [pscustomobject]@{ PSChildName = 'Microsoft EdgeWebView'; PSPath = 'fixture3'; DisplayName = 'Microsoft Edge WebView2 Runtime'; Publisher = 'Microsoft Corporation'; DisplayVersion = '158.0.4370.61'; SystemComponent = $true }
$entries = @($edge, $cursor, $webView)
${selector}
if ($selectedApplications.Count -ne 1 -or $selectedApplications[0].PSChildName -ne '${key}') { throw "Cursor registry key not selected among three entries (matches=$($selectedApplications.Count))" }
$cursor.PSChildName = $cursor.PSChildName.Replace('}}', '}')
${selector}
if ($selectedApplications.Count -ne 0) { throw 'Different registry key selected' }
`;
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
      '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'], { input: script, encoding: 'utf8', timeout: 30_000 });
    expect(result.status, result.stderr || result.error?.message).toBe(0);
    expect(config.uninstallCommand).toBe(`REGISTRY_UNINSTALL_KEY:${key}:Cursor`);
    expect(generated).toContain(`$configuredProductCode = '${key}'`);
  }, 60_000);
  it.runIf(process.platform === 'win32')('selects SSMS from deployment profile metadata without selecting bundled products', () => {
    const identity = buildQaPackageIdentity({
      profileKind: 'deployment-config', wingetId: 'Microsoft.SQLServerManagementStudio.22',
      displayName: 'Microsoft SQL Server Management Studio 22', publisher: 'Microsoft',
      version: '22.12.0', architecture: 'x64', installerSha256: 'A'.repeat(64),
      sourceInstallerType: 'exe', silentArgs: '--quiet --wait --campaign "winget"',
      uninstallCommand: 'REGISTRY_UNINSTALL:Microsoft SQL Server Management Studio 22',
      installScope: 'machine', nestedInstallerType: '', nestedInstallerFiles: [],
      psadtConfig: DEFAULT_PSADT_CONFIG, detectionRules: [],
    });
    const profile = JSON.parse(identity.canonicalJson);
    const generated = generateRegistryUninstallPackage('exe', profile.app.displayName, [], {}, [],
      profile.app.wingetId, profile.app.displayName, profile.app.version,
      profile.installer.uninstallCommand, profile.installer.silentArgs, 'machine', '', '',
      undefined, false, profile.app.publisher).replace(/\r\n/g, '\n');
    const identityLines = generated.split('\n').filter(line =>
      /^\s*\$configuredUninstall(?:ProductCode|DisplayName|LocaleHint) =/.test(line)).join('\n');
    const start = generated.indexOf('    # Capture the registry uninstall entry');
    const end = generated.indexOf('\n    if ($selectedApplications.Count -eq 1) {\n', start) + 1;
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const selector = generated.slice(start, end);
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
      '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'], { encoding: 'utf8', timeout: 30_000, input: `
$ErrorActionPreference = 'Stop'
${identityLines}
$adtSession = [pscustomobject]@{ AppVersion = '22.12.0' }
$preInstallApplications = @()
$multiProductInstallationVerified = $false
function Get-ADTApplication { $fixtureApplications }
function Start-Sleep { param($Seconds) }
$ssms = [pscustomobject]@{ PSChildName = 'ssms'; PSPath = 'ssms'; DisplayName = 'SQL Server Management Studio 22'; DisplayVersion = '22.12.0'; Publisher = 'Microsoft Corporation'; WindowsInstaller = $false; SystemComponent = $false }
$helpers = @(
  [pscustomobject]@{ PSChildName = 'installer'; PSPath = 'installer'; DisplayName = 'Microsoft Visual Studio Installer'; DisplayVersion = '4.12'; Publisher = 'Microsoft Corporation'; WindowsInstaller = $false; SystemComponent = $false },
  [pscustomobject]@{ PSChildName = 'vc'; PSPath = 'vc'; DisplayName = 'Microsoft Visual C++ 2022 X86 Runtime'; DisplayVersion = '14.52'; Publisher = 'Microsoft Corporation'; WindowsInstaller = $false; SystemComponent = $false },
  [pscustomobject]@{ PSChildName = 'msi'; PSPath = 'msi'; DisplayName = 'vs_minshellx64msi'; DisplayVersion = '18.12'; Publisher = 'Microsoft Corporation'; WindowsInstaller = $true; SystemComponent = $true }
)
$fixtureApplications = @($ssms) + $helpers
${selector}
if ($selectedApplications.Count -ne 1 -or $selectedApplications[0].PSChildName -ne 'ssms') { throw 'SSMS identity not selected' }
$fixtureApplications = $helpers
${selector}
if ($selectedApplications.Count -ne 0) { throw 'Bundled product selected' }
$fixtureApplications = @($ssms, $ssms) + $helpers
${selector}
if ($selectedApplications.Count -ne 0) { throw 'Ambiguous SSMS identities selected' }
` });
    expect(result.status, result.stderr || result.error?.message).toBe(0);
  }, 60_000);
  for (const shell of ['pwsh', 'powershell']) {
    it.runIf(process.platform === 'win32')(`captures only the exact Breitbandmessung key through the complete selector in ${shell}`, () => {
      const key = '14607473-30db-509f-94f0-bb7c085c619e';
      const command = resolveApplicationUninstallCommand('zafaco.Breitbandmessung',
        'REGISTRY_UNINSTALL_PRODUCT:{14607473-30DB-509F-94F0-BB7C085C619E}:Breitbandmessung');
      const generated = generateRegistryUninstallPackage('nullsoft', 'Breitbandmessung', [], {}, [],
        'zafaco.Breitbandmessung', 'Breitbandmessung', '3.13.0', command, '/S').replace(/\r\n/g, '\n');
      const identity = generated.split('\n').filter(line =>
        /^\s*\$configuredUninstall(?:ProductCode|DisplayName|LocaleHint) =/.test(line)).join('\n');
      const start = generated.indexOf('    # Capture the registry uninstall entry');
      const end = generated.indexOf('\n    if ($selectedApplications.Count -eq 1) {\n', start) + 1;
      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start);
      const selector = generated.slice(start, end);
      const script = `
$ErrorActionPreference = 'Stop'
${identity}
$adtSession = [pscustomobject]@{ AppVersion = '3.13.0' }
$preInstallApplications = @()
$multiProductInstallationVerified = $false
function Get-ADTApplication { $fixtureApplications }
function Start-Sleep { param($Seconds) }
$application = [pscustomobject]@{ PSChildName = '${key}'; PSPath = 'application'; DisplayName = 'Festnetz-Check 3.13.0'; DisplayVersion = '3.13.0'; Publisher = 'Fixture Vendor'; WindowsInstaller = $false; SystemComponent = $false }
$edge = [pscustomobject]@{ PSChildName = 'Microsoft EdgeWebView'; PSPath = 'edge'; DisplayName = 'Microsoft Edge WebView2 Runtime'; DisplayVersion = '156.0.4314.58'; Publisher = 'Microsoft Corporation'; WindowsInstaller = $false; SystemComponent = $true }
$fixtureApplications = @($application, $edge)
${selector}
if (@($selectedApplications).Count -ne 1 -or $selectedApplications[0].PSChildName -ne '${key}') { throw 'Exact Tuta key not selected' }
$fixtureApplications = @($edge)
${selector}
if (@($selectedApplications).Count -ne 0) { throw 'WebView2 selected' }
$fixtureApplications = @($application, $application)
${selector}
if (@($selectedApplications).Count -ne 2) { throw 'Duplicate key was collapsed' }
$fixtureApplications = @([pscustomobject]@{ PSChildName = 'different-key'; PSPath = 'other'; DisplayName = 'Festnetz-Check 999.0.0'; DisplayVersion = '999.0.0'; Publisher = 'Fixture Vendor'; WindowsInstaller = $false; SystemComponent = $false })
${selector}
if (@($selectedApplications).Count -ne 0) { throw 'Different-key renamed product was selected by fallback' }
`;
      const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
        '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'],
      { input: script, encoding: 'utf8', timeout: 30_000 });
      expect(result.status, result.stderr || result.error?.message).toBe(0);
      expect(generated).toContain("$configuredProductCode = '" + key + "'");
      expect(generated).toContain("$registeredInstallerType = 'nullsoft'");
    }, 30_000);
  }

  for (const shell of ['pwsh', 'powershell']) {
    it.runIf(process.platform === 'win32')(`captures only the exact Niko Home Control key through the complete selector in ${shell}`, () => {
      const key = 'e0658ce6-6ecb-5ec8-ae2f-5a81c75fbcd6';
      const command = resolveApplicationUninstallCommand('Niko.HomeControlProgrammingSoftware',
        'REGISTRY_UNINSTALL_PRODUCT:{E0658CE6-6ECB-5EC8-AE2F-5A81C75FBCD6}:Niko Home Control programming software');
      const generated = generateRegistryUninstallPackage('nullsoft', 'Niko Home Control programming software', [], {}, [],
        'Niko.HomeControlProgrammingSoftware', 'Niko Home Control programming software', '2.28.16662', command, '/S').replace(/\r\n/g, '\n');
      const identity = generated.split('\n').filter(line =>
        /^\s*\$configuredUninstall(?:ProductCode|DisplayName|LocaleHint) =/.test(line)).join('\n');
      const start = generated.indexOf('    # Capture the registry uninstall entry');
      const end = generated.indexOf('\n    if ($selectedApplications.Count -eq 1) {\n', start) + 1;
      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start);
      const selector = generated.slice(start, end);
      const script = `
$ErrorActionPreference = 'Stop'
${identity}
$adtSession = [pscustomobject]@{ AppVersion = '2.28.16662' }
$preInstallApplications = @()
$multiProductInstallationVerified = $false
function Get-ADTApplication { $fixtureApplications }
function Start-Sleep { param($Seconds) }
$application = [pscustomobject]@{ PSChildName = '${key}'; PSPath = 'application'; DisplayName = 'MOTIV Building Control programming software 2.28.16662'; DisplayVersion = '2.28.16662'; Publisher = 'Fixture Vendor'; WindowsInstaller = $false; SystemComponent = $false }
$edge = [pscustomobject]@{ PSChildName = 'Microsoft EdgeWebView'; PSPath = 'edge'; DisplayName = 'Microsoft Edge WebView2 Runtime'; DisplayVersion = '156.0.4314.58'; Publisher = 'Microsoft Corporation'; WindowsInstaller = $false; SystemComponent = $true }
$fixtureApplications = @($application, $edge)
${selector}
if (@($selectedApplications).Count -ne 1 -or $selectedApplications[0].PSChildName -ne '${key}') { throw 'Exact Tuta key not selected' }
$fixtureApplications = @($edge)
${selector}
if (@($selectedApplications).Count -ne 0) { throw 'WebView2 selected' }
$fixtureApplications = @($application, $application)
${selector}
if (@($selectedApplications).Count -ne 2) { throw 'Duplicate key was collapsed' }
$fixtureApplications = @([pscustomobject]@{ PSChildName = 'different-key'; PSPath = 'other'; DisplayName = 'MOTIV Building Control programming software 999.0.0'; DisplayVersion = '999.0.0'; Publisher = 'Fixture Vendor'; WindowsInstaller = $false; SystemComponent = $false })
${selector}
if (@($selectedApplications).Count -ne 0) { throw 'Different-key renamed product was selected by fallback' }
`;
      const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
        '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'],
      { input: script, encoding: 'utf8', timeout: 30_000 });
      expect(result.status, result.stderr || result.error?.message).toBe(0);
      expect(generated).toContain("$configuredProductCode = '" + key + "'");
      expect(generated).toContain("$registeredInstallerType = 'nullsoft'");
    }, 30_000);
  }

  for (const shell of ['pwsh', 'powershell']) {
    it.runIf(process.platform === 'win32')(`captures only the exact Tuta key through the complete selector in ${shell}`, () => {
      const key = '450699d2-1c81-5ee5-aec6-08dddb7af9d7';
      const command = resolveApplicationUninstallCommand('Tutanota.Tutanota',
        'REGISTRY_UNINSTALL_PRODUCT:{450699D2-1C81-5EE5-AEC6-08DDDB7AF9D7}:Tuta Mail');
      const generated = generateRegistryUninstallPackage('nullsoft', 'Tuta Mail', [], {}, [],
        'Tutanota.Tutanota', 'Tuta Mail', '365.261030.0', command, '/S').replace(/\r\n/g, '\n');
      const identity = generated.split('\n').filter(line =>
        /^\s*\$configuredUninstall(?:ProductCode|DisplayName|LocaleHint) =/.test(line)).join('\n');
      const start = generated.indexOf('    # Capture the registry uninstall entry');
      const end = generated.indexOf('\n    if ($selectedApplications.Count -eq 1) {\n', start) + 1;
      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start);
      const selector = generated.slice(start, end);
      const script = `
$ErrorActionPreference = 'Stop'
${identity}
$adtSession = [pscustomobject]@{ AppVersion = '365.261030.0' }
$preInstallApplications = @()
$multiProductInstallationVerified = $false
function Get-ADTApplication { $fixtureApplications }
function Start-Sleep { param($Seconds) }
$tuta = [pscustomobject]@{ PSChildName = '${key}'; PSPath = 'tuta'; DisplayName = 'Tuta 365.261030.0'; DisplayVersion = '365.261030.0'; Publisher = 'Tutao GmbH'; WindowsInstaller = $false; SystemComponent = $false }
$edge = [pscustomobject]@{ PSChildName = 'Microsoft EdgeWebView'; PSPath = 'edge'; DisplayName = 'Microsoft Edge WebView2 Runtime'; DisplayVersion = '156.0.4314.58'; Publisher = 'Microsoft Corporation'; WindowsInstaller = $false; SystemComponent = $true }
$fixtureApplications = @($tuta, $edge)
${selector}
if (@($selectedApplications).Count -ne 1 -or $selectedApplications[0].PSChildName -ne '${key}') { throw 'Exact Tuta key not selected' }
$fixtureApplications = @($edge)
${selector}
if (@($selectedApplications).Count -ne 0) { throw 'WebView2 selected' }
$fixtureApplications = @($tuta, $tuta)
${selector}
if (@($selectedApplications).Count -ne 2) { throw 'Duplicate key was collapsed' }
$fixtureApplications = @([pscustomobject]@{ PSChildName = 'different-key'; PSPath = 'other'; DisplayName = 'Tuta 999.0.0'; DisplayVersion = '999.0.0'; Publisher = 'Tutao GmbH'; WindowsInstaller = $false; SystemComponent = $false })
${selector}
if (@($selectedApplications).Count -ne 0) { throw 'Different-key Tuta was selected by fallback' }
`;
      const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
        '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'],
      { input: script, encoding: 'utf8', timeout: 30_000 });
      expect(result.status, result.stderr || result.error?.message).toBe(0);
      expect(generated).toContain("$configuredProductCode = '" + key + "'");
      expect(generated).toContain("$registeredInstallerType = 'nullsoft'");
    }, 30_000);
  }

  for (const shell of ['pwsh', 'powershell']) {
    it.runIf(process.platform === 'win32')(`selects the ZDisk exact key and rejects WebView2 or duplicate keys in ${shell}`, () => {
      const command = resolveApplicationUninstallCommand('YushengBeep.ZDiskCleanerPro', 'REGISTRY_UNINSTALL:ZDiskCleaner Pro');
      const generated = generateRegistryUninstallPackage('nullsoft', 'ZDiskCleaner Pro', [], {}, [], 'YushengBeep.ZDiskCleanerPro', 'ZDiskCleaner Pro', '3.0.0', command, '/S');
      const identity = generated.split('\n').find(line => line.includes('$configuredUninstallProductCode ='));
      const selection = generated.split('\n').find(line => line.includes('$selectedApplications = @($changedApplications | Where-Object { [string]$_.PSChildName -eq'));
      expect(identity).toContain("'ZDiskCleanerPro'");
      expect(selection).toBeDefined();
      const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', `
${identity}
$zdisk = [pscustomobject]@{ PSChildName = 'ZDiskCleanerPro'; DisplayName = 'ZDiskCleanerPro'; Publisher = 'zdiskcleaner'; DisplayVersion = '3.0.0'; WindowsInstaller = $false }
$edge = [pscustomobject]@{ PSChildName = 'Microsoft EdgeWebView'; DisplayName = 'Microsoft Edge WebView2 Runtime'; Publisher = 'Microsoft Corporation'; DisplayVersion = '154.0.4258.62'; WindowsInstaller = $false }
$changedApplications = @($zdisk, $edge)
${selection}
if (@($selectedApplications).Count -ne 1 -or $selectedApplications[0].PSChildName -ne 'ZDiskCleanerPro') { throw 'Wrong product selected' }
$changedApplications = @($edge)
${selection}
if (@($selectedApplications).Count -ne 0) { throw 'WebView2 was selected' }
$changedApplications = @($zdisk, $zdisk)
${selection}
if (@($selectedApplications).Count -ne 2) { throw 'Duplicate identity was collapsed' }
`], { encoding: 'utf8', timeout: 30_000 });
      expect(result.status, result.stderr).toBe(0);
      expect(generated).toContain("$configuredProductCode = 'ZDiskCleanerPro'");
      expect(generated).toContain('$_.PSChildName -eq $capturedUninstallKey');
      const control = resolveApplicationUninstallCommand('YushengBeep.Other', 'REGISTRY_UNINSTALL:ZDiskCleaner Pro');
      expect(control).toBe('REGISTRY_UNINSTALL:ZDiskCleaner Pro');
    }, 30_000);
  }
  for (const shell of ['pwsh', 'powershell']) {
    it.runIf(process.platform === 'win32')(`selects the exact UDS Client registration among bundled runtimes in ${shell}`, () => {
      const config = applyApplicationPackagingAdapter('VirtualCable.UDSClient', DEFAULT_PSADT_CONFIG);
      const generated = generateRegistryUninstallPackage(
        'nullsoft', 'UDS Enterprise Client', [], config, [],
        'VirtualCable.UDSClient', 'UDS Enterprise Client', '3.6.0.18670',
        'REGISTRY_UNINSTALL:UDS Enterprise Client', '/S'
      );
      const identity = generated.split('\n').find(line => line.trimStart().startsWith('$configuredUninstallDisplayName ='));
      const selection = generated.split('\n').find(line => line.includes('$selectedApplications = @($changedApplications | Where-Object { [string]$_.DisplayName -eq $configuredUninstallDisplayName })'));
      expect(identity).toBeDefined();
      expect(selection).toBeDefined();
      const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', `
${identity}
$uds = [pscustomobject]@{ PSChildName = 'UDS Client'; DisplayName = 'UDS Client'; Publisher = 'Virtual Cable S.L.U.'; DisplayVersion = '3.6.0.18670'; WindowsInstaller = $false; SystemComponent = $false }
$edge = [pscustomobject]@{ PSChildName = 'Microsoft EdgeWebView'; DisplayName = 'Microsoft Edge WebView2 Runtime'; Publisher = 'Microsoft Corporation'; WindowsInstaller = $false; SystemComponent = $true }
$vcAdditional = [pscustomobject]@{ PSChildName = 'vc-additional'; DisplayName = 'Microsoft Visual C++ 2019 X86 Additional Runtime - 14.28.29325'; Publisher = 'Microsoft Corporation'; WindowsInstaller = $true; SystemComponent = $true }
$vcBundle = [pscustomobject]@{ PSChildName = 'vc-bundle'; DisplayName = 'Microsoft Visual C++ 2015-2019 Redistributable (x86) - 14.28.29325'; Publisher = 'Microsoft Corporation'; WindowsInstaller = $false; SystemComponent = $false }
$vcMinimum = [pscustomobject]@{ PSChildName = 'vc-minimum'; DisplayName = 'Microsoft Visual C++ 2019 X86 Minimum Runtime - 14.28.29325'; Publisher = 'Microsoft Corporation'; WindowsInstaller = $true; SystemComponent = $true }
$changedApplications = @($edge, $vcAdditional, $uds, $vcBundle, $vcMinimum)
${selection}
$selected = @($selectedApplications | ForEach-Object { $_.PSChildName })
$changedApplications = @($edge, $vcAdditional, $vcBundle, $vcMinimum)
${selection}
$withoutProduct = @($selectedApplications).Count
$changedApplications = @($uds, $edge, $uds)
${selection}
[pscustomobject]@{ selected = $selected; withoutProduct = $withoutProduct; duplicateCount = @($selectedApplications).Count } | ConvertTo-Json -Compress
`], { encoding: 'utf8', timeout: 30_000 });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ selected: ['UDS Client'], withoutProduct: 0, duplicateCount: 2 });
      expect(generated).toContain("$configuredUninstallDisplayName = 'UDS Client'");
      expect(generated).toContain('$_.PSChildName -eq $capturedUninstallKey');
    }, 30_000);
  }

  it('keeps the diagnostic calls and fail-closed guard on the shared generated route', () => {
    expect(packager).toContain('Write-IntuneGetRegistrationEvidence -Application $selectedApplications[0] -Stage install');
    expect(packager.match(/Write-IntuneGetRegistrationEvidence -Application \$registeredApplication -Stage uninstall/g)).toHaveLength(2);
    expect(packager).toContain('The registered vendor uninstaller was not found: $registeredUninstallFile');
  });
  for (const shell of ['pwsh', 'powershell']) {
  it.runIf(process.platform === 'win32')(`distinguishes missing registered paths without disclosing or probing other paths in ${shell}`, () => {
    const generated = generateRegistryUninstallPackage('nullsoft');
    const start = generated.indexOf('function Write-IntuneGetRegistrationEvidence');
    expect(start).toBeGreaterThanOrEqual(0);
    const helper = generated.slice(start, generated.indexOf('function Install-ADTDeployment', start));
    const result = spawnSync(shell, ['-NoProfile', '-Command', `${helper}
$script:messages = @(); $script:probes = @()
function Write-ADTLogEntry { param($Message, $Source) $script:messages += $Message }
function Test-Path { param($LiteralPath, $PathType, $ErrorAction) $script:probes += $LiteralPath; return $LiteralPath.EndsWith('present.exe') }
function Get-Item { param($LiteralPath, [switch]$Force, $ErrorAction) return [pscustomobject]@{ Attributes = [System.IO.FileAttributes]::Normal } }
$entry = [pscustomobject]@{
 PSPath = 'Microsoft.PowerShell.Core\\Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\PRIVATE_SENTINEL'
 Is64BitApplication = $false
 UninstallStringFilePath = 'C:\\Windows\\system32\\config\\systemprofile\\AppData\\Local\\PRIVATE_SENTINEL\\missing.exe'
 QuietUninstallStringFilePath = 'C:\\PRIVATE_SENTINEL\\present.exe'
 InstallLocation = '\\\\PRIVATE_SENTINEL\\share'
 DisplayIcon = 'PRIVATE_SENTINEL'
 UninstallString = 'PRIVATE_SENTINEL'
}
Write-IntuneGetRegistrationEvidence -Application $entry -Stage install
$entry.QuietUninstallStringFilePath = '\\\\PRIVATE_SENTINEL\\remote.exe'
Write-IntuneGetRegistrationEvidence -Application $entry -Stage uninstall
function Test-Path { throw 'PRIVATE_SENTINEL' }
Write-IntuneGetRegistrationEvidence -Application $entry -Stage uninstall
function Get-Item { param($LiteralPath, [switch]$Force, $ErrorAction) return [pscustomobject]@{ Attributes = [System.IO.FileAttributes]::ReparsePoint } }
Write-IntuneGetRegistrationEvidence -Application $entry -Stage uninstall
[pscustomobject]@{messages=$script:messages;probes=$script:probes} | ConvertTo-Json -Compress
`], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout.trim());
    expect(output.messages).toHaveLength(4);
    expect(output.messages[0]).toContain('stage=install registry=machine32 view=x86');
    expect(output.messages[0]).toContain('uninstall=sysprof:missing quiet=local:exists');
    expect(output.messages[1]).toContain('stage=uninstall');
    expect(output.messages[1]).toContain('quiet=unsupported');
    expect(output.messages[2]).toContain('uninstall=sysprof:unknown');
    expect(output.messages[3]).toContain('uninstall=unsupported');
    expect(output.probes).toHaveLength(3);
    expect(output.probes.every((path: string) => /^[A-Z]:\\/i.test(path))).toBe(true);
    for (const message of output.messages) {
      expect(message).not.toMatch(/PRIVATE_SENTINEL|[A-Z]:\\|\\\\/i);
      expect(message.length).toBeLessThanOrEqual(160);
    }
    expect(generated).toContain('Write-IntuneGetRegistrationEvidence -Application $selectedApplications[0] -Stage install');
    expect(generated).toContain('Write-IntuneGetRegistrationEvidence -Application $registeredApplication -Stage uninstall');
    expect(generated).toContain('The registered vendor uninstaller was not found: $registeredUninstallFile');
  });
  }
});

const packager = readFileSync(
  resolve(process.cwd(), '.github/scripts/Create-PSADTPackage.ps1'),
  'utf8'
);

const hostedPackager = readFileSync(
  resolve(process.cwd(), 'packager/src/job-processor.ts'),
  'utf8'
);

const reviewedWindowAutomationHelper = readFileSync(
  resolve(
    process.cwd(),
    '.github/scripts/Invoke-IntuneGetReviewedUninstallWindowAutomation.ps1'
  ),
  'utf8'
);

const reviewedArchiveUninstallHelper = readFileSync(
  resolve(
    process.cwd(),
    '.github/scripts/Invoke-IntuneGetReviewedArchiveUninstall.ps1'
  ),
  'utf8'
);

const packagerPath = resolve(
  process.cwd(),
  '.github/scripts/Create-PSADTPackage.ps1'
);

const canRunWindowsPowerShellPackager =
  process.platform === 'win32' &&
  spawnSync('pwsh', [
    '-NoProfile',
    '-Command',
    '$PSVersionTable.PSVersion.ToString()',
  ]).status === 0;

type ManagedWaitScenario = 'normal' | 'delayed' | 'hung' | 'exited' | 'fault';

async function executeManagedWait(scenario: ManagedWaitScenario) {
  const generated = generateRegistryUninstallPackage('exe', 'Google Updater', [], {
    reviewedManagedInstallDirectory: '%ProgramFiles(x86)%\\Google\\GoogleUpdater',
    reviewedManagedUninstall: {
      executablePath: '%ProgramFiles(x86)%\\Google\\GoogleUpdater\\<VERSION>\\updater.exe',
      arguments: ['--uninstall', '--system'], completionTimeoutMinutes: 1,
    },
  }, [], 'Google.GoogleUpdater');
  const uninstall = generated.slice(generated.indexOf('function Uninstall-ADTDeployment'));
  const start = uninstall.indexOf('    $managedInstallDirectory =');
  const absent = uninstall.indexOf('Managed installation was already absent:', start);
  const end = uninstall.indexOf('\n    }', absent) + '\n    }'.length;
  if (start < 0 || absent < 0 || end <= start) throw new Error('Managed wait block missing');
  const fixture = mkdtempSync(join(tmpdir(), 'managed-wait-PRIVATE_SENTINEL-'));
  const target = join(fixture, 'Google', 'GoogleUpdater');
  mkdirSync(join(target, '1.0.0'), { recursive: true });
  writeFileSync(join(target, '1.0.0', 'updater.exe'), 'fixture');
  writeFileSync(join(target, 'PRIVATE_SENTINEL.txt'), 'fixture');
  const script = join(fixture, 'runtime.ps1');
  const log = join(fixture, 'log.json');
  const quote = (value: string) => value.replace(/'/g, "''");
  writeFileSync(script, `$ErrorActionPreference = 'Stop'
[Environment]::SetEnvironmentVariable('ProgramFiles(x86)', $env:WAIT_FIXTURE_ROOT, 'Process')
$script:ManagedWaitCapturedLogs = [Collections.Generic.List[object]]::new()
$script:launched = $null
function Write-ADTLogEntry { param($Message, $Severity, $Source)
  $script:ManagedWaitCapturedLogs.Add([pscustomobject]@{message=[string]$Message; severity=[string]$Severity; at=[DateTime]::UtcNow.ToString('o')})
}
function Get-CimInstance { param($ClassName, $OperationTimeoutSec, $ErrorAction)
  if ($env:WAIT_SCENARIO -eq 'fault') { throw 'fixture CIM fault' }
  [pscustomobject]@{ExecutablePath='${quote(join(target, '1.0.0', 'updater.exe'))}'}
  [pscustomobject]@{ExecutablePath='C:\\unrelated\\PRIVATE_SENTINEL.exe'}
}
function Start-ADTProcess { param($FilePath, $ArgumentList, $WindowStyle, [switch]$NoWait, [switch]$PassThru)
  $script:launched = [pscustomobject]@{at=[DateTime]::UtcNow.ToString('o'); file=$FilePath; args=$ArgumentList; window=$WindowStyle; noWait=[bool]$NoWait; passThru=[bool]$PassThru}
  if ($env:WAIT_SCENARIO -eq 'normal') { Remove-Item -LiteralPath '${quote(target)}' -Recurse -Force }
  if ($env:WAIT_SCENARIO -eq 'delayed') {
    $null = Start-Job -ArgumentList '${quote(target)}' -ScriptBlock { param($path) Start-Sleep 35; Remove-Item -LiteralPath $path -Recurse -Force }
  }
  if ($env:WAIT_SCENARIO -eq 'hung') { return @{Task=[Threading.Tasks.TaskCompletionSource[object]]::new().Task} }
  if ($env:WAIT_SCENARIO -eq 'fault') {
    $task=[Threading.Tasks.TaskCompletionSource[object]]::new(); $task.SetException([Exception]::new('fixture task fault')); return @{Task=$task.Task}
  }
  return @{Task=[Threading.Tasks.Task]::FromResult([pscustomobject]@{ExitCode=0})}
}
$failure=$null
try {
${uninstall.slice(start, end)}
} catch { $failure=$_.Exception.Message }
[pscustomobject]@{entries=$script:ManagedWaitCapturedLogs.ToArray(); launched=$script:launched; failure=$failure; finished=[DateTime]::UtcNow.ToString('o')} | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath '${quote(log)}'
if ($failure) { exit 1 }
`);
  try {
    let stderr = '';
    const status = await new Promise<number | null>((done, reject) => {
      const child = spawn('pwsh', ['-NoProfile', '-File', script], {
        env: { ...process.env, WAIT_FIXTURE_ROOT: fixture, WAIT_SCENARIO: scenario },
        stdio: ['ignore', 'ignore', 'pipe'], timeout: 100_000,
      });
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      child.on('error', reject); child.on('exit', done);
    });
    if (!existsSync(log)) throw new Error(`Runtime fixture exited ${status} without evidence: ${stderr}`);
    const result = JSON.parse(readFileSync(log, 'utf8')) as {
      entries: Array<{message: string; severity: string; at: string}>;
      launched: {at: string; args: string[]; window: string; noWait: boolean; passThru: boolean};
      failure: string | null; finished: string;
    };
    return { status, result, target };
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

describe('managed uninstall bounded diagnostics', () => {
  for (const scenario of ['normal', 'delayed', 'hung', 'exited', 'fault'] as const) {
    it.runIf(canRunWindowsPowerShellPackager).concurrent(scenario, async () => {
      const {status, result, target} = await executeManagedWait(scenario);
      expect(result.launched, result.failure ?? 'launch missing').not.toBeNull();
      const heartbeat = result.entries.filter(x => x.message.startsWith('Reviewed managed uninstall still waiting:'));
      const diagnostics = result.entries.filter(x => x.message.startsWith('Reviewed managed uninstall deadline:'));
      const elapsed = (Date.parse(result.finished) - Date.parse(result.launched.at)) / 1000;
      expect(result.launched).toMatchObject({args: ['--uninstall', '--system'], window: 'Hidden', noWait: true, passThru: true});
      if (scenario === 'normal' || scenario === 'delayed') {
        expect(status).toBe(0); expect(result.failure).toBeNull(); expect(diagnostics).toHaveLength(0);
        expect(result.entries.some(x => x.message === `Reviewed managed uninstall completed for [${target}].`)).toBe(true);
        expect(heartbeat).toHaveLength(scenario === 'normal' ? 0 : 1);
        if (scenario === 'normal') expect(elapsed).toBeLessThan(10);
      } else {
        expect(status).toBe(1);
        expect(result.failure).toBe(`The reviewed managed uninstaller did not remove [${target}] before the completion deadline.`);
        expect(elapsed).toBeGreaterThanOrEqual(60); expect(elapsed).toBeLessThan(80);
        expect(heartbeat.length).toBeGreaterThanOrEqual(1); expect(heartbeat.length).toBeLessThanOrEqual(2);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0].message).toContain('exe=True entries=2');
        expect(diagnostics[0].message).toContain(scenario === 'fault' ? 'procs=unavailable' : 'procs=1');
        expect(diagnostics[0].message).toContain(scenario === 'hung' ? 'launchedExited=False launchedExitCode=none' : scenario === 'fault' ? 'launchedExited=True launchedExitCode=unknown' : 'launchedExited=True launchedExitCode=0');
      }
      for (const line of heartbeat) {
        const offset = (Date.parse(line.at) - Date.parse(result.launched.at)) / 1000;
        expect(offset).toBeGreaterThanOrEqual(30); expect(offset).toBeLessThan(60);
      }
      for (const line of [...heartbeat, ...diagnostics]) {
        expect(line.message).not.toMatch(/PRIVATE_SENTINEL|[A-Z]:\\/i);
        expect(line.message.length).toBeLessThanOrEqual(160);
      }
      if (scenario === 'hung') {
        const tail = [...heartbeat, ...diagnostics].slice(-8).map(x => `[Post-Uninstallation] :: ${x.message}`.slice(0, 180));
        expect(tail.at(-1)).toContain('Reviewed managed uninstall deadline:');
        console.log('managed-wait-hung-public-tail', JSON.stringify(tail));
      }
    }, 120_000);
  }
  it('keeps diagnostics intact in the public tail width', () => {
    const messages = [...packager.matchAll(/Reviewed managed uninstall (?:still waiting|deadline):[^"'\r\n]+/g)].map(x => x[0]);
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      const values: Record<string, string> = {elapsedSec: '99999', remainingSec: '99999', launchedExited: 'False', launchedExitCode: '-2147483648', exe: 'unknown', entries: 'unknown', procs: 'unavailable'};
      const worst = message.replace(/\$(\w+)/g, (_, key: string) => values[key]);
      // Runtime interpolation uses bounded integers/booleans, never paths or names.
      expect(worst.length).toBeLessThanOrEqual(160);
      expect(`[Post-Uninstallation] :: ${worst}`.length).toBeLessThanOrEqual(179);
    }
  });
  it('leaves five minutes below the applicable QA limit for every managed uninstall', () => {
    const dispatch = readFileSync(resolve('lib/qa/dispatch.ts'), 'utf8');
    const floor = Number(dispatch.match(/DEFAULT_QA_COMMAND_TIMEOUT_MINUTES = (\d+)/)?.[1]);
    expect(floor).toBe(20);
    // uninstallHardCapMinutes in IntuneGet-Workflows qa/host/Invoke-IntuneQATest.ps1.
    const guestUninstallHardCapMinutes = 45;
    for (const adapter of APPLICATION_PACKAGING_ADAPTERS) {
      if (!adapter.reviewedManagedUninstall) continue;
      const limit = Object.hasOwn(VISUAL_STUDIO_MANAGED_INSTALL_PATHS, adapter.wingetId)
        ? guestUninstallHardCapMinutes
        : floor;
      expect(adapter.reviewedManagedUninstall.completionTimeoutMinutes).toBeLessThanOrEqual(limit - 5);
    }
  });
});

function generateRegistryUninstallPackage(
  installerType: 'exe' | 'inno' | 'burn' | 'nullsoft' | 'msi' | 'wix' | 'zip' | 'msix' | 'portable',
  displayName = 'Contract Test App',
  installerSuccessCodes: number[] = [],
  psadtConfig: unknown = {},
  packageDependencies: Array<Record<string, unknown>> = [],
  wingetId = 'IntuneGet.ContractTest',
  uninstallDisplayName = displayName,
  version = '1.0.0',
  uninstallCommand = `REGISTRY_UNINSTALL:${uninstallDisplayName}`,
  silentSwitches = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-',
  installScope: 'machine' | 'user' = 'machine',
  nestedInstallerType = '',
  nestedInstallerPath = '',
  verifyPackage?: (packageDirectory: string) => void,
  divergeProcessDirectory = false,
  publisher = 'IntuneGet',
  installerFileName = installerType === 'zip' && nestedInstallerPath ? 'setup.zip' : installerType === 'msix' ? 'setup.msix' : 'setup.exe'
): string {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'intuneget-psadt-packager-'));

  try {
    for (const directory of [
      'psadt/PSAppDeployToolkit',
      'psadt/Config',
      'psadt/Strings',
      'psadt/Assets',
    ]) {
      mkdirSync(join(fixtureRoot, directory), { recursive: true });
    }

    const installerPath = join(fixtureRoot, installerFileName);
    writeFileSync(installerPath, 'fixture');
    writeFileSync(join(fixtureRoot, 'psadt/Invoke-AppDeployToolkit.exe'), 'fixture');
    writeFileSync(
      join(fixtureRoot, 'Send-Callback.ps1'),
      'function Send-Callback { param($Body, $CallbackUrl, $CallbackSecret) return $null }'
    );
    const dependencyPath = join(fixtureRoot, 'dependencies');
    if (packageDependencies.length > 0) {
      mkdirSync(dependencyPath, { recursive: true });
      for (const dependency of packageDependencies) {
        writeFileSync(
          join(dependencyPath, String(dependency.fileName)),
          'dependency-fixture'
        );
      }
    }

    const packagerArguments = divergeProcessDirectory
      ? [
          '-NoProfile',
          '-Command',
          '[Environment]::CurrentDirectory = $env:PACKAGER_PROCESS_DIRECTORY; Set-Location -LiteralPath $env:GITHUB_WORKSPACE; & $env:PACKAGER_SCRIPT_PATH',
        ]
      : ['-NoProfile', '-File', packagerPath];
    const result = spawnSync('pwsh', packagerArguments, {
      cwd: divergeProcessDirectory ? process.cwd() : fixtureRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_WORKSPACE: fixtureRoot,
        INPUT_JOB_ID: 'contract-test',
        INPUT_CALLBACK_URL: 'https://example.invalid/callback',
        INPUT_DISPLAY_NAME: displayName,
        INPUT_PUBLISHER: publisher,
        INPUT_VERSION: version,
        INPUT_WINGET_ID: wingetId,
        INPUT_INSTALLER_TYPE: installerType,
        INPUT_INSTALL_SCOPE: installScope,
        INPUT_NESTED_INSTALLER_TYPE: nestedInstallerType,
        INPUT_NESTED_INSTALLER_PATH: nestedInstallerPath,
        INPUT_SILENT_SWITCHES: silentSwitches,
        INPUT_INSTALLER_SUCCESS_CODES: JSON.stringify(installerSuccessCodes),
        INPUT_PACKAGE_DEPENDENCIES: JSON.stringify(packageDependencies),
        INPUT_UNINSTALL_COMMAND: uninstallCommand,
        INSTALLER_PATH: installerPath,
        INSTALLER_FILENAME: installerFileName,
        ...(divergeProcessDirectory
          ? {
              PACKAGER_PROCESS_DIRECTORY: process.cwd(),
              PACKAGER_SCRIPT_PATH: packagerPath,
            }
          : {}),
        ...(packageDependencies.length > 0
          ? { DEPENDENCIES_PATH: dependencyPath }
          : {}),
        PSADT_CONFIG: JSON.stringify(psadtConfig),
      },
    });

    if (result.status !== 0) {
      throw new Error(
        `Packager fixture failed (${result.status}):\n${result.stdout}\n${result.stderr}`
      );
    }

    const generatedPath = join(
      fixtureRoot,
      'package',
      'Invoke-AppDeployToolkit.ps1'
    );
    const parseResult = spawnSync(
      'pwsh',
      [
        '-NoProfile',
        '-Command',
        '$tokens=$null; $errors=$null; [System.Management.Automation.Language.Parser]::ParseFile($env:TARGET_SCRIPT,[ref]$tokens,[ref]$errors) | Out-Null; if ($errors.Count) { $errors | ForEach-Object { $_.ToString() }; exit 1 }',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, TARGET_SCRIPT: generatedPath },
      }
    );

    if (parseResult.status !== 0) {
      throw new Error(
        `Generated deployment script did not parse:\n${parseResult.stdout}\n${parseResult.stderr}`
      );
    }

    verifyPackage?.(join(fixtureRoot, 'package'));

    return readFileSync(generatedPath, 'utf8');
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

// Run the complete generated deployment, including strict mode and the final close.
// NoWait returns a handle without changing the session, just like PSADT 4.1.8.
function runRestartCases(generated: string, cases: string[], expectedMsiProperties?: string) {
  const root = mkdtempSync(join(tmpdir(), 'intuneget-restart-'));
  try {
    writeFileSync(join(root, 'deployment.ps1'), generated);
    writeFileSync(join(root, 'run.ps1'), String.raw`
$ErrorActionPreference = 'Stop'
function Import-Module {}
function Get-Module { $true }
function Get-ADTBoundParametersAndDefaultValues { @{} }
function Remove-ADTHashtableNullOrEmptyValues { param($Hashtable) $Hashtable }
function Open-ADTSession {
    param([int[]]$AppSuccessExitCodes, [int[]]$AppRebootExitCodes)
    $session = [pscustomobject]@{
        DeploymentType = $DeploymentType; DirFiles = $PSScriptRoot; LogPath = $PSScriptRoot
        AppVersion = '1.0.0'; Code = 0
        AppSuccessExitCodes = $AppSuccessExitCodes; AppRebootExitCodes = $AppRebootExitCodes
    }
    $session | Add-Member ScriptMethod GetExitCode { $this.Code }
    $session | Add-Member ScriptMethod SetExitCode { param($code) $this.Code = $code }
    $session
}
function Test-Path { param($LiteralPath) $LiteralPath -notlike '*.psd1' }
function New-Item {}
function Copy-Item { if ($case -like '*Portable*') { $global:started = $true } }
function Get-Item { Microsoft.PowerShell.Management\Get-Item -LiteralPath $PSScriptRoot }
function Get-ItemProperty { @{ UninstallRegistryKey = 'fixture' } }
function Remove-Item {}
function Expand-Archive {}
function Start-Sleep {}
function Close-ADTInstallationProgress {}
function Show-ADTInstallationPrompt { throw 'prompt failed' }
# Model MSI removal. Only that path stores the removal code in PSADT 4.1.8.
function Uninstall-ADTApplication {
    $global:removed = $true
    if ($case -match '^remove(1603|1605)') {
        $adtSession.Code = [int]$Matches[1]
        throw 'removal failed'
    }
    $adtSession.Code = if ($case -like 'removeSoft*') { 3010 } else { 1641 }
}
function Invoke-ADTAllUsersRegistryAction { param($ScriptBlock) [pscustomobject]@{ SID='fixture' } | ForEach-Object $ScriptBlock }
function Set-ADTRegistryKey {
    param($Name)
    if ($Name -eq 'UninstallRegistryKey' -or (($case -like '*Portable*' -or $case -like 'remove*Skip') -and $Name -eq 'Version')) {
        $global:marked = $true
    }
}
# Provide a minimal administrative image so the generated COM identity check runs.
function Get-ChildItem {
    $path = Join-Path $PSScriptRoot 'payload.msi'
    if (-not [IO.File]::Exists($path)) {
        $installer = New-Object -ComObject WindowsInstaller.Installer
        $db = $installer.OpenDatabase($path, 3)
        [void]$db.OpenView('CREATE TABLE Property (Property CHAR(72) NOT NULL, Value CHAR(0) NOT NULL PRIMARY KEY Property)').Execute()
        [void]$db.OpenView("INSERT INTO Property (Property, Value) VALUES ('ProductCode', '$productCode')").Execute()
        [void]$db.Commit()
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($db)
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer)
        [GC]::Collect()
        [GC]::WaitForPendingFinalizers()
    }
    Microsoft.PowerShell.Management\Get-Item -LiteralPath $path
}
function Remove-ADTRegistryKey {}
function Write-ADTLogEntry { param($Message,$Severity) if ($Severity -eq 'Error') { [Console]::Error.WriteLine($Message) } }
function Resolve-ADTErrorRecord { param($ErrorRecord) $ErrorRecord.ToString() }
function Get-AppxProvisionedPackage { [pscustomobject]@{ DisplayName='Contoso.App'; Version='1.0.0' } }
function Start-Job { throw 'Unexpected provisioning' }
function Add-AppxPackage { $global:started = $true }
function Get-AppxPackage {
    if ($case -ne 'depHardAppx' -or $global:started) {
        [pscustomobject]@{ Name='Contoso.App'; Version='1.0.0' }
    }
}
function Get-ADTApplication {
    # Fail only the removal lookup, not the independent registration snapshot.
    if ($case -eq 'lookupFail' -and (Get-Variable matchesPreInstallIdentity -ErrorAction Ignore)) {
        $global:lookupFailed = $true
        throw 'lookup failed'
    }
    if ($case -like 'msiUninstall*') {
        return [pscustomobject]@{ PSChildName='fixture'; DisplayName='Contract Test App'; Publisher='IntuneGet'
            WindowsInstaller=$true; ProductCode=$productCode; UninstallStringFilePath='C:\Windows\System32\msiexec.exe' }
    }
    if ($case -like 'vendorUninstall*') {
        if ($global:started -and $case -like 'vendorUninstallPending*') {
            # Expire the caller's polling deadline, leaving the registration in place.
            Set-Variable -Scope 1 -Name uninstallDeadline -Value ([DateTime]::UtcNow)
        }
        if (-not $global:started -or $case -like 'vendorUninstallPending*') {
            [pscustomobject]@{ PSChildName='fixture'; DisplayName='Contract Test App'; Publisher='IntuneGet'
                QuietUninstallStringFilePath='C:\fixture\remove.exe'; QuietUninstallStringArgumentList=@('/quiet') }
        }
        return
    }
    if ($case -like 'remove*' -and -not $global:started -and -not $global:removed) {
        return [pscustomobject]@{ PSChildName='fixture'; PSPath='HKEY_LOCAL_MACHINE\old'
            DisplayVersion='0.9.0'; DisplayName='Contract Test App'; Publisher='IntuneGet' }
    }
    if ($case -like '*Skip' -or ($global:started -and $case -notlike 'verify*')) {
        [pscustomobject]@{ PSChildName=$productCode; PSPath='HKEY_LOCAL_MACHINE\fixture'
            DisplayVersion='1.0.0'; DisplayName='Contract Test App'; Publisher='IntuneGet' }
    }
}
function Start-ADTMsiProcess {
    param($Action, $FilePath, $AdditionalArgumentList, [switch]$PassThru)
    if ($env:EXPECTED_MSI_PROPERTIES -and $AdditionalArgumentList -cne $env:EXPECTED_MSI_PROPERTIES) {
        throw "Unexpected MSI properties: <$AdditionalArgumentList>"
    }
    $global:msiCalled = $true
    if ($Action -eq 'Uninstall' -and $case -match '^msiUninstall(\d+)$') {
        $global:started = $true
        $adtSession.Code = [int]$Matches[1]
        if ($adtSession.Code -in 1603, 1618) { throw 'MSI uninstall failed' }
        if ($PassThru) { return @{ ExitCode = $adtSession.Code } }
        return
    }
    if ($Action -ne 'Install' -or -not $FilePath) { throw 'Unexpected MSI invocation' }
    if ($case -like '*Skip') {
        if ($PassThru) { return @{ ExitCode = 1638 } }
        return
    }
    $global:started = $true
    if ($case -eq '1638') { throw 'msiexec failed with 1638' }
    $adtSession.Code = [int]$case
    if ($PassThru) { return @{ ExitCode = $adtSession.Code } }
}
function Start-ADTProcess {
    param($FilePath, $ArgumentList, [switch]$NoWait)
    if ($ArgumentList -like '/a"*') { return }
    if ($FilePath -like '*dependency.exe') {
        $global:dependencyStarted = $true
        if ($case -eq 'depFail') { throw 'dependency failed' }
        $adtSession.Code = if ($case -like 'depCustom*') { 42 } elseif ($case -like 'depHard*') { 1641 }
            elseif ($case -in 'dependency', '1641', 'postHard', 'remove1603Dep', 'remove1603PortableDep', 'removeDepSkip') { 3010 } else { 0 }
        return @{ ExitCode = $adtSession.Code }
    }
    if ($FilePath -eq 'hook.exe') {
        $adtSession.SetExitCode(1603)
        throw 'hook process failed'
    }
    if ($FilePath -like '*cmd.exe') {
        $global:postRan = $true
        if ($case -eq 'post') { throw 'post failed' }
        $adtSession.Code = if ($case -in 'postHard', 'vendorUninstall') { 1641 } else { 0 }
        return
    }
    if ($case -eq 'install') { throw 'install failed' }
    $global:started = $true
    $code = if ($case -eq 'uiFail' -or $case -like '*Vendor1641') { 1641 }
        elseif ($case -match '^(?:verify|vendorUninstallPending)(\d+)$') { [int]$Matches[1] }
        elseif ($case -eq 'remove1605Success') { 42 }
        elseif ($case -in 'depHardSoft', 'vendorUninstall', 'uiFailSoft') { 3010 } elseif ($case -match '^\d+$') { [int]$case } else { 0 }
    if ($NoWait) {
        return @{ Task = [System.Threading.Tasks.Task]::FromResult(@{ ExitCode = $code }) }
    }
    $adtSession.Code = $code
}
function Close-ADTSession {
    param([int]$ExitCode)
    if ($env:EXPECTED_MSI_PROPERTIES -and (-not $global:msiCalled -or -not $global:marked)) {
        throw 'Missing MSI invocation or marker'
    }
    if ($case -eq 'msiSkip' -and (-not $global:marked -or -not $global:postRan)) { throw 'Missing MSI marker or post-install command' }
    # PSADT 4.1.8 only ignores an explicit 60001 when a nonzero code is stored.
    if ($PSBoundParameters.ContainsKey('ExitCode') -and (!$adtSession.Code -or $ExitCode -ne 60001)) {
        $adtSession.SetExitCode($ExitCode)
    }
    $ExitCode = $adtSession.GetExitCode()
    if ($ExitCode -notin $adtSession.AppRebootExitCodes -and $ExitCode -in $adtSession.AppSuccessExitCodes) {
        $ExitCode = 0
    }
    if ($case -like 'remove*' -and -not $global:removed) { throw 'Missing removal' }
    if ($case -eq 'lookupFail' -and -not $global:lookupFailed) { throw 'Missing lookup failure' }
    if (($case -like 'remove*' -or $case -eq 'lookupFail') -and -not $global:marked) { throw 'Missing install marker' }
    "$case/$ExitCode/$global:started$(if ($global:dependencyStarted) { '/dep' })"
}
$productCode = '{6FB7DAEC-5DAD-491E-9951-4684423F291C}'
foreach ($case in $args) {
    $global:lookupFailed = $global:removed = $global:msiCalled = $global:marked = $global:postRan = $false
    $global:started = $false
    $global:dependencyStarted = $false
    $action = if ($case -like 'vendorUninstall*' -or $case -like 'msiUninstall*') { 'Uninstall' } elseif ($case -in 'Uninstall','Repair') { $case } else { 'Install' }
    & "$PSScriptRoot/deployment.ps1" -DeploymentType $action -DeployMode Silent
}
`);
    const result = spawnSync('pwsh', ['-NoProfile', '-File', join(root, 'run.ps1'), ...cases], {
      env: { ...process.env, EXPECTED_MSI_PROPERTIES: expectedMsiProperties, MSI_FIXTURE: 'expanded' },
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    return { codes: result.stdout.trim().split(/\r?\n/), errors: result.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe.runIf(canRunWindowsPowerShellPackager)('hosted restart reporting', () => {
  const dependency = {
    packageIdentifier: 'Microsoft.VCRedist.2015+.x64', version: '14.51.36210.0', fileName: 'dependency.exe',
    installerSha256: createHash('sha256').update('dependency-fixture').digest('hex').toUpperCase(),
    installerType: 'exe', silentArgs: '/quiet', successCodes: [0], rebootCodes: [1641, 3010], order: 1,
  };

  it.each([
    ['msi', 'machine'], ['zip', 'machine'], ['exe', 'user'], ['exe', 'machine'],
  ] as const)('reports reviewed %s %s behavior without the option', (type, scope) => {
    const generated = generateRegistryUninstallPackage(
      type, undefined, [], { reviewedInstallCompletionTimeoutMinutes: 15 },
      [], undefined, undefined, undefined, undefined, '/quiet', scope,
      type === 'zip' ? 'exe' : '', type === 'zip' ? 'nested.exe' : ''
    );
    const { codes, errors } = runRestartCases(generated, ['0', '3010', '1641']);
    expect(codes, errors).toEqual(['0/0/True', '3010/3010/True', '1641/1641/True']);
  }, 30000);

  it('keeps a dependency-specific reboot separate from a reviewed installer result', () => {
    const generated = generateRegistryUninstallPackage('exe', undefined, [], {
      reviewedInstallCompletionTimeoutMinutes: 15,
    }, [{ ...dependency, rebootCodes: [42] }]);
    const { codes, errors } = runRestartCases(generated, ['depCustom', 'depCustomVendor1641']);
    expect(codes, errors).toEqual(['depCustom/3010/True/dep', 'depCustomVendor1641/1641/True/dep']);
  }, 30000);

  it.each(['burn', 'exe'] as const)('requires an uninstaller reboot for retained %s registration', type => {
    const generated = generateRegistryUninstallPackage(type);
    const { codes, errors } = runRestartCases(generated, [
      'vendorUninstallPending3010', 'vendorUninstallPending1641', 'vendorUninstallPending0',
    ]);
    expect(codes, errors).toEqual([
      'vendorUninstallPending3010/3010/True', 'vendorUninstallPending1641/3010/True',
      'vendorUninstallPending0/60001/True',
    ]);
  }, 30000);

  describe.each([false, true])('restartRequired enabled = %s', (enabled) => {
    const config = enabled ? { restartRequired: true } : {};

    it('keeps dependency 1641 soft for both installed and skipped MSIX', () => {
      const generated = generateRegistryUninstallPackage(
        'msix', 'Contoso App', [], config, [dependency], 'Contoso.App', 'Contoso App',
        '1.0.0', 'MSIX_UNINSTALL:Contoso.App', '', 'user'
      );
      const { codes, errors } = runRestartCases(generated, ['depHardAppx', 'depHardSkip']);
      expect(codes, errors).toEqual(['depHardAppx/3010/True/dep', 'depHardSkip/3010/False/dep']);
    }, 30000);

    it('keeps dependency 1641 soft for reviewed installs and aborts on dependency failure', () => {
      const generated = generateRegistryUninstallPackage('exe', undefined, [], {
        ...config, reviewedInstallCompletionTimeoutMinutes: 15,
      }, [dependency]);
      const { codes, errors } = runRestartCases(generated, ['depHardZero', 'depHardSoft', 'depFail']);
      expect(errors).toContain('dependency failed');
      expect(codes, errors).toEqual([
        'depHardZero/3010/True/dep', 'depHardSoft/3010/True/dep', 'depFail/60001/False/dep',
      ]);
    }, 30000);

    it('keeps dependency 1641 soft for a portable install', () => {
      const generated = generateRegistryUninstallPackage(
        'portable', undefined, [], config, [dependency], undefined, undefined, undefined,
        undefined, '', 'user'
      );
      const { codes, errors } = runRestartCases(generated, ['depHardPortable']);
      expect(codes, errors).toEqual(['depHardPortable/3010/True/dep']);
    }, 30000);

    it('prioritizes installer 1641 over dependency 3010 only when enabled', () => {
      const generated = generateRegistryUninstallPackage('exe', undefined, [], config, [dependency]);
      const { codes, errors } = runRestartCases(generated, ['1641']);
      expect(codes, errors).toEqual([`1641/${enabled ? 1641 : 3010}/True/dep`]);
    }, 30000);

    it('keeps a post-install 1641 soft with a dependency reboot', () => {
      const generated = generateRegistryUninstallPackage('exe', undefined, [], {
        ...config, postInstallCommands: ['echo done'],
      }, [dependency]);
      const { codes, errors } = runRestartCases(generated, ['postHard']);
      expect(codes, errors).toEqual(['postHard/3010/True/dep']);
    }, 30000);

    it('keeps a vendor uninstall reboot soft after post-uninstall 1641', () => {
      const generated = generateRegistryUninstallPackage('burn', undefined, [], {
        ...config, postUninstallCommands: ['echo done'],
      });
      const { codes, errors } = runRestartCases(generated, ['vendorUninstall']);
      expect(codes, errors).toEqual(['vendorUninstall/3010/True']);
    }, 30000);
  });

  describe.each(['msi', 'zip'] as const)('multi-line MSI properties via %s', (type) => {
    it.each([
      ['LF', 'A=1\nB=2'],
      ['CRLF and trailing newline', 'A=1\r\nB=2\r\n'],
      ['CR', 'A=1\rB=2'],
      ['environment variable', 'A=%MSI_FIXTURE%\nB=2'],
      ['literal expression', 'A=$([Console]::Out.WriteLine("INJECTED"))\nB=2'],
    ])('preserves %s on install and skip', (_, properties) => {
      const generated = generateRegistryUninstallPackage(
        type, undefined, [], { restartRequired: true, postInstallCommands: ['echo done'] },
        [], undefined, undefined, undefined,
        'REGISTRY_UNINSTALL_PRODUCT:{6FB7DAEC-5DAD-491E-9951-4684423F291C}:Contract Test App',
        `/quiet ${properties}`, 'machine', type === 'zip' ? 'msi' : '', type === 'zip' ? 'payload.msi' : ''
      );
      // Only top-level MSI packages expand environment variables.
      const expected = type === 'msi' ? properties.replace('%MSI_FIXTURE%', 'expanded') : properties;
      const { codes, errors } = runRestartCases(generated, ['0', 'msiSkip'], expected.trim());
      expect(codes, errors).toEqual(['0/3010/True', 'msiSkip/0/False']);
    }, 30000);
  });

  it.each(['msi', 'zip', 'exe'] as const)('handles installed and skipped MSI via %s', (type) => {
    const generated = generateRegistryUninstallPackage(
      type, undefined, [], {
        restartRequired: true, postInstallCommands: ['echo done'],
        ...(type === 'exe' && { reviewedInstallShieldAdministrativeImage: { expectedMsiFileName: 'payload.msi' } }),
      }, [dependency], undefined, undefined, undefined,
      'REGISTRY_UNINSTALL_PRODUCT:{6FB7DAEC-5DAD-491E-9951-4684423F291C}:Contract Test App',
      '/quiet', 'machine', type === 'zip' ? 'msi' : '', type === 'zip' ? 'payload.msi' : ''
    );
    const { codes, errors } = runRestartCases(generated, ['msiSkip', 'depHardSkip', '0', '1641', '1638']);
    expect(errors).toContain('msiexec failed with 1638');
    expect(codes, errors).toEqual([
      'msiSkip/0/False/dep', 'depHardSkip/3010/False/dep', '0/3010/True/dep',
      '1641/1641/True/dep', '1638/60001/True/dep',
    ]);
  }, 30000);

  describe.each([false, true])('with post-install command = %s', (withPost) => {
    it.each([
      ['msi', 'machine'], ['zip', 'machine'], ['exe', 'user'], ['exe', 'machine'],
    ] as const)('pins reviewed reboot precedence for %s %s', (type, scope) => {
      const generated = generateRegistryUninstallPackage(
        type, undefined, [], {
          restartRequired: true, reviewedInstallCompletionTimeoutMinutes: 15,
          ...(withPost && { postInstallCommands: ['echo done'] }),
        },
        [], undefined, undefined, undefined, undefined, '/quiet', scope,
        type === 'zip' ? 'exe' : '', type === 'zip' ? 'nested.exe' : ''
      );
      const { codes, errors } = runRestartCases(generated, ['0', '3010', '1641', '1638']);
      expect(codes, errors).toEqual(['0/3010/True', '3010/3010/True', '1641/1641/True', '1638/60001/True']);
    }, 30000);
  });

  it.each([{}, { restartRequired: false }, { restartRequired: true }])(
    'reports verification failures without hiding installer errors for %j', config => {
      const generated = generateRegistryUninstallPackage('exe', undefined, [42], { ...config, verifyInstall: true });
      const { codes, errors } = runRestartCases(generated, [
        'verify3010', 'verify1641', 'verify42', 'verify1603', 'verify1618', '3010',
      ]);
      expect(codes, errors).toEqual([
        'verify3010/60001/True', 'verify1641/60001/True', 'verify42/60001/True',
        'verify1603/1603/True', 'verify1618/1618/True', '3010/3010/True',
      ]);
    }, 30000
  );

  it('preserves a hook retry after a reviewed installer requests a restart', () => {
    const generated = generateRegistryUninstallPackage('exe', undefined, [], {
      reviewedInstallCompletionTimeoutMinutes: 15, postInstallPowerShell: '$adtSession.SetExitCode(1618)',
    });
    const { codes, errors } = runRestartCases(generated, ['3010', '1641']);
    expect(codes, errors).toEqual(['3010/1618/True', '1641/1618/True']);
  }, 30000);

  it('retains a direct MSI restart after a successful post-uninstall command', () => {
    const generated = generateRegistryUninstallPackage(
      'exe', undefined, [], { postUninstallCommands: ['echo done'] }, [], undefined, undefined,
      undefined, 'msiexec /x "{6FB7DAEC-5DAD-491E-9951-4684423F291C}" /qn /norestart'
    );
    expect(generated).toContain('Detected MSI product code');
    const { codes, errors } = runRestartCases(generated, ['msiUninstall3010', 'msiUninstall1641', 'msiUninstall0']);
    expect(codes, errors).toEqual(['msiUninstall3010/3010/True', 'msiUninstall1641/1641/True', 'msiUninstall0/0/True']);
  }, 30000);

  it('reports a post-install UI error after a vendor 1641 and successful command', () => {
    const generated = generateRegistryUninstallPackage('exe', undefined, [], {
      restartRequired: true, postInstallCommands: ['echo done'],
      customPrompts: [{ enabled: true, timing: 'post-install', title: 'Done', message: 'Installed' }],
    });
    const { codes, errors } = runRestartCases(generated, ['uiFail']);
    expect(errors).toContain('prompt failed');
    expect(codes, errors).toEqual(['uiFail/60001/True']);
  }, 30000);

  it('reports a post-install UI error after a vendor 3010', () => {
    const generated = generateRegistryUninstallPackage('exe', undefined, [], {
      restartRequired: true,
      customPrompts: [{ enabled: true, timing: 'post-install', title: 'Done', message: 'Installed' }],
    });
    const { codes, errors } = runRestartCases(generated, ['uiFailSoft']);
    expect(errors).toContain('prompt failed');
    expect(codes, errors).toEqual(['uiFailSoft/60001/True']);
  }, 30000);

  it.each([false, true])('continues after pre-install failures with reviewed = %s', (reviewed) => {
    const generated = generateRegistryUninstallPackage('exe', undefined, [42], {
      restartRequired: true, removeExistingInstall: true,
      ...(reviewed && { reviewedInstallCompletionTimeoutMinutes: 15 }),
    });
    expect(generated).toContain('AppSuccessExitCodes = @(0, 42)');
    const expected: Record<string, number> = {
      removeHard: 3010,
      remove1605: reviewed ? 1605 : 3010,
      remove1603: reviewed ? 1603 : 3010,
      lookupFail: 3010,
      remove1605Vendor1641: reviewed ? 1605 : 1641,
      remove1603Vendor1641: reviewed ? 1603 : 1641,
    };
    if (!reviewed) expected.remove1605Success = 3010;
    const { codes, errors } = runRestartCases(generated, Object.keys(expected));
    expect(codes, errors).toEqual(Object.entries(expected).map(([name, code]) => `${name}/${code}/True`));
  }, 30000);

  it.each([false, true])('preserves hook failures with reviewed = %s', (reviewed) => {
    const generated = generateRegistryUninstallPackage('exe', undefined, [], {
      restartRequired: true,
      ...(reviewed && { reviewedInstallCompletionTimeoutMinutes: 15 }),
      postInstallPowerShell: [
        "if ($case -like 'caught*') {",
        "    try { Start-ADTProcess -FilePath 'hook.exe' -ErrorAction Stop } catch {}",
        '} else { $adtSession.SetExitCode(1618) }',
      ].join('\n'),
    });
    const { codes, errors } = runRestartCases(generated, ['caught', 'caughtVendor1641', 'explicit', 'explicitVendor1641']);
    expect(codes, errors).toEqual([
      'caught/1603/True', 'caughtVendor1641/1603/True', 'explicit/1618/True', 'explicitVendor1641/1618/True',
    ]);
  }, 30000);

  it.each([
    ['msix', 'user'], ['msix', 'machine'], ['zip', 'user'], ['zip', 'machine'], ['msi', 'machine'],
  ] as const)('preserves hook failures after removal and skipped %s %s', (type, scope) => {
    const generated = generateRegistryUninstallPackage(
      type, undefined, [], {
        restartRequired: true, removeExistingInstall: true,
        postInstallPowerShell: [
          "if ($case -like '*Caught*') {",
          "    try { Start-ADTProcess -FilePath 'hook.exe' -ErrorAction Stop } catch {}",
          "} elseif ($case -ne 'removeOkSkip') { $adtSession.SetExitCode(1618) }",
        ].join('\n'),
      }, [dependency], 'Contoso.App', undefined, '1.0.0',
      type === 'msi' ? 'REGISTRY_UNINSTALL_PRODUCT:{6FB7DAEC-5DAD-491E-9951-4684423F291C}:Contract Test App'
        : 'MSIX_UNINSTALL:Contoso.App',
      '', scope, type === 'zip' ? 'msix' : '', type === 'zip' ? 'setup.msix' : ''
    );
    const { codes, errors } = runRestartCases(generated, [
      'removeExplicitSkip', 'removeCaughtSkip', 'removeSoftCaughtSkip', 'removeDepSkip', 'removeOkSkip',
    ]);
    expect(codes, errors).toEqual([
      'removeExplicitSkip/1618/False/dep', 'removeCaughtSkip/1603/False/dep',
      'removeSoftCaughtSkip/1603/False/dep', 'removeDepSkip/1618/False/dep', 'removeOkSkip/3010/False/dep',
    ]);
  }, 30000);

  it('reports a thrown hook error even after a stored success or reboot', () => {
    const generated = generateRegistryUninstallPackage('exe', undefined, [42], {
      restartRequired: true,
      postInstallPowerShell: [
        "if ($case -eq '0') { Start-ADTProcess -FilePath 'hook.exe' -ErrorAction Stop }",
        "throw 'hook failed'",
      ].join('\n'),
    });
    const { codes, errors } = runRestartCases(generated, ['1641', '3010', '42', '0']);
    expect(errors).toContain('hook failed');
    expect(errors).toContain('hook process failed');
    expect(codes, errors).toEqual(['1641/60001/True', '3010/60001/True', '42/60001/True', '0/1603/True']);
  }, 30000);

  it.each([false, true])('preserves hook failures after a vendor uninstall reboot (restartRequired=%s)', restartRequired => {
    const generated = generateRegistryUninstallPackage('burn', undefined, [], {
      restartRequired, postUninstallPowerShell: '$adtSession.SetExitCode(1618)',
    });
    const { codes, errors } = runRestartCases(generated, ['vendorUninstall']);
    expect(codes, errors).toEqual(['vendorUninstall/1618/True']);
  }, 30000);

  it.each([
    ['Write-Verbose "done"', 3010],
    ['$adtSession.SetExitCode(1618)', 1618],
    ["try { Start-ADTProcess -FilePath 'hook.exe' -ErrorAction Stop } catch {}", 1603],
  ] as const)('distinguishes removal warnings from hook failures with %s', (postInstallPowerShell, expected) => {
    const generated = generateRegistryUninstallPackage('exe', undefined, [], {
      restartRequired: true, removeExistingInstall: true, reviewedInstallCompletionTimeoutMinutes: 15,
      postInstallPowerShell,
    }, [dependency]);
    const { codes, errors } = runRestartCases(generated, ['remove1603Dep']);
    expect(codes, errors).toEqual([`remove1603Dep/${expected}/True/dep`]);
  }, 30000);

  it.each([
    ['burn', true], ['msi', true], ['burn', false], ['msi', false],
  ] as const)('requires an MSI reboot for retained %s registration (restartRequired=%s)', (type, restartRequired) => {
    const generated = generateRegistryUninstallPackage(type, undefined, [], { restartRequired });
    const { codes, errors } = runRestartCases(generated, [
      'msiUninstall3010', 'msiUninstall1641', 'msiUninstall0', 'msiUninstall1603', 'msiUninstall1618',
    ]);
    expect(codes, errors).toEqual([
      'msiUninstall3010/3010/True', 'msiUninstall1641/3010/True', 'msiUninstall0/60001/True',
      'msiUninstall1603/1603/True', 'msiUninstall1618/1618/True',
    ]);
  }, 30000);

  it('preserves the dependency reboot after failed removal on a reviewed EXE', () => {
    const generated = generateRegistryUninstallPackage('exe', undefined, [], {
      restartRequired: true, removeExistingInstall: true, reviewedInstallCompletionTimeoutMinutes: 15,
    }, [dependency]);
    const { codes, errors } = runRestartCases(generated, ['remove1603Dep']);
    expect(codes, errors).toEqual(['remove1603Dep/3010/True/dep']);
  }, 30000);

  it('preserves failed removal outcomes on user portable installs with and without a dependency reboot', () => {
    const generated = generateRegistryUninstallPackage(
      'portable', undefined, [], { restartRequired: true, removeExistingInstall: true },
      [dependency], undefined, undefined, undefined, undefined, '', 'user'
    );
    const { codes, errors } = runRestartCases(generated, ['remove1603Portable', 'remove1603PortableDep']);
    expect(codes, errors).toEqual(['remove1603Portable/1603/True/dep', 'remove1603PortableDep/3010/True/dep']);
  }, 30000);

  it('reports only completed installs without enabling a prompt', () => {
    const generated = generateRegistryUninstallPackage('exe', undefined, [], {
      restartRequired: true, skipInstallIfCurrentVersionPresent: true, uninstallCommand: 'echo uninstall',
    });
    expect(generated).not.toContain('Show-ADTInstallationRestartPrompt');
    const { codes, errors } = runRestartCases(generated, [
      '0', '3010', '1641', 'skip', 'install', 'verify', 'Uninstall', 'Repair',
    ]);
    expect(errors).toContain('install failed');
    expect(errors).toContain('Could not select one vendor uninstall entry');
    expect(codes, errors).toEqual([
      '0/3010/True', '3010/3010/True', '1641/1641/True', 'skip/0/False',
      'install/60001/False', 'verify/60001/True', 'Uninstall/0/False', 'Repair/0/False',
    ]);
  }, 30000);

  it('waits for post-install success and preserves a hard reboot across commands', () => {
    const generated = generateRegistryUninstallPackage('exe', undefined, [], {
      restartRequired: true, postInstallCommands: ['echo done'],
    }, [dependency]);
    const { codes, errors } = runRestartCases(generated, ['0', '1641', 'post']);
    expect(errors).toContain('post failed');
    expect(codes, errors).toEqual(['0/3010/True/dep', '1641/1641/True/dep', 'post/60001/True/dep']);
  }, 30000);

  it('does not request a reboot when the Appx package is already current', () => {
    const generated = generateRegistryUninstallPackage(
      'msix', 'Contoso App', [], { restartRequired: true }, [dependency], 'Contoso.App', 'Contoso App', '1.0.0', 'MSIX_UNINSTALL:Contoso.App', '', 'user'
    );
    const { codes, errors } = runRestartCases(generated, ['skip', 'dependency']);
    expect(codes, errors).toEqual(['skip/0/False/dep', 'dependency/3010/False/dep']);
  }, 30000);

  it.each(['true', 1, null])('rejects non-boolean %j', (restartRequired) => {
    expect(() => generateRegistryUninstallPackage('exe', undefined, [], { restartRequired }))
      .toThrow(/restartRequired must be a boolean/);
  }, 30000);
});

function executeReviewedMsiInstallBlock(generated: string): void {
  const startMarker = '    # IntuneGet reviewed asynchronous MSI start';
  const endMarker = '    # IntuneGet reviewed asynchronous MSI end';
  const start = generated.indexOf(startMarker);
  const end = generated.indexOf(endMarker, start);
  if (start < 0 || end < 0) {
    throw new Error('Generated reviewed MSI block markers are missing.');
  }

  const fixtureRoot = mkdtempSync(join(tmpdir(), 'intuneget-reviewed-msi-runtime-'));
  const runtimeScriptPath = join(fixtureRoot, 'contract.ps1');
  const reviewedMsiBlock = generated.slice(start, end + endMarker.length);
  const runtimeScript = `$ErrorActionPreference = 'Stop'
$adtSession = [pscustomobject]@{
    DirFiles = '${fixtureRoot.replace(/'/g, "''")}'
    LogPath = '${fixtureRoot.replace(/'/g, "''")}'
}
function Write-ADTLogEntry { param($Message, $Source, $Severity) }
function Start-ADTProcess {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][ValidateNotNullOrEmpty()][string]$FilePath,
        [Parameter(Mandatory = $true)][ValidateNotNullOrEmpty()][string[]]$ArgumentList,
        [Parameter(Mandatory = $false)][string]$WorkingDirectory,
        [Parameter(Mandatory = $false)][string]$WindowStyle,
        [Parameter(Mandatory = $false)][switch]$WaitForMsiExec,
        [Parameter(Mandatory = $true)][switch]$NoWait,
        [Parameter(Mandatory = $true)][switch]$PassThru
    )
    if (-not $WaitForMsiExec -or -not $NoWait -or -not $PassThru) {
        throw 'The reviewed MSI process contract is missing a required switch.'
    }
    $script:CapturedFilePath = $FilePath
    $script:CapturedArgumentList = [string]::Join(' ', [string[]]$ArgumentList)
    $completedTask = [System.Threading.Tasks.Task]::FromResult([pscustomobject]@{ ExitCode = 0 })
    [pscustomobject]@{ Task = $completedTask }
}
${reviewedMsiBlock}
$expectedInstallerPath = Join-Path $adtSession.DirFiles 'setup.exe'
if ($script:CapturedFilePath -ne "$env:SystemRoot\\System32\\msiexec.exe") {
    throw "Unexpected reviewed MSI executable [$script:CapturedFilePath]."
}
if (-not $script:CapturedArgumentList.Contains(('/i "{0}"' -f $expectedInstallerPath))) {
    throw "The reviewed MSI argument list omitted the exact installer path: $script:CapturedArgumentList"
}
if ($script:CapturedArgumentList -notlike '*REBOOT=ReallySuppress /QN /norestart ALLUSERS=1 CMDLINE=SME,quiet /L*V*') {
    throw "The reviewed MSI argument list did not retain PSADT defaults, vendor properties, and verbose logging: $script:CapturedArgumentList"
}
`;

  try {
    writeFileSync(runtimeScriptPath, runtimeScript);
    const result = spawnSync('pwsh', ['-NoProfile', '-File', runtimeScriptPath], {
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      throw new Error(
        `Reviewed MSI runtime contract failed (${result.status}):\n${result.stdout}\n${result.stderr}`
      );
    }
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

describe('EXE bootstrapper AppX lifecycle', () => {
  const marker = 'MSIX_UNINSTALL:Contoso.Example';
  const displayName = 'Contoso Example';
  const processor = Object.create(JobProcessor.prototype) as {
    generateDeployScript(job: PackagingJob, fileName: string): string;
  };
  const generate = {
    hosted: () => generateRegistryUninstallPackage('exe', displayName, [], { verifyInstall: true }, [],
      'Contoso.Example', displayName, '1.2.3', marker, '/quiet'),
    'self-hosted': () => processor.generateDeployScript({
      winget_id: 'Contoso.Example',
      display_name: displayName,
      publisher: 'Contoso',
      version: '1.2.3',
      installer_type: 'exe',
      install_scope: 'machine',
      install_command: 'setup.exe /quiet',
      uninstall_command: marker,
      package_config: { psadtConfig: { verifyInstall: true } },
    } as PackagingJob, 'setup.exe'),
  };

  it.each(['2', '2.0'].flatMap(version => (canRunWindowsPowerShellPackager
    ? ['hosted', 'self-hosted'] : ['self-hosted']).map(packager => ({ packager, version }))))(
    '$packager verifies Windows App Runtime $version and removes only its management marker',
    ({ packager, version }) => {
      const app = {
        wingetId: `Microsoft.WindowsAppRuntime.${version}`, name: `Windows App Runtime ${version}`,
        publisher: 'Microsoft Corporation', version: '2.7.0',
      };
      const config = buildQaCatalogTestConfig({
        app,
        manifest: {
          InstallerType: 'exe',
          InstallerSwitches: { Silent: '--quiet' },
          ElevationRequirement: 'elevationRequired',
          PackageFamilyName: `${app.wingetId}_8wekyb3d8bbwe`,
          AppsAndFeaturesEntries: [
            { DisplayName: `WindowsAppRuntime.${version}`, DisplayVersion: '2.7.0.0', InstallerType: 'msix' },
          ],
        },
        installer: { Architecture: 'x64', InstallerUrl: 'https://example.com/setup.exe' },
      });
      expect(config.uninstallCommand).toBe(`MSIX_UNINSTALL:${app.wingetId}`);
      expect(config.silentArgs).toBe('--quiet');
      const script = packager === 'hosted'
        ? generateRegistryUninstallPackage('exe', app.name, [], config.psadtConfig, [],
          app.wingetId, app.name, app.version, config.uninstallCommand, config.silentArgs)
        : processor.generateDeployScript({
          winget_id: app.wingetId, display_name: app.name, publisher: app.publisher,
          version: app.version, installer_type: config.sourceInstallerType, install_scope: config.scope,
          install_command: `setup.exe ${config.silentArgs}`, uninstall_command: config.uninstallCommand,
          package_config: { psadtConfig: config.psadtConfig },
        } as PackagingJob, 'setup.exe');
      const check = script.indexOf(`$expectedAppxPackageName = '${app.wingetId}'`);
      expect(script.slice(0, check)).toMatch(/Start-ADTProcess[^\n]*setup\.exe/);
      expect(check).toBeGreaterThan(0);
      const verified = script.indexOf('AppX bootstrapper verification failed', check);
      expect(verified).toBeGreaterThan(check);
      expect(script.slice(check, verified)).toContain('Get-AppxPackage -Name $expectedAppxPackageName -AllUsers');
      expect(script.indexOf("-Name 'Version'", verified)).toBeGreaterThan(verified);
      const uninstall = script.slice(script.indexOf('function Uninstall-ADTDeployment'));
      expect(uninstall).toContain('Retaining the shared vendor installation');
      expect(uninstall).toContain('Remove-ADTRegistryKey -LiteralPath $regPath');
      expect(uninstall).not.toMatch(/Remove-Appx(?:Provisioned)?Package/);
    }
  );

  function selfHostedUninstall(wingetId: string, psadtConfig?: object, sourceType = 'winget') {
    const script = processor.generateDeployScript({
      winget_id: wingetId, display_name: displayName, publisher: 'Contoso', version: '1.2.3',
      installer_type: 'exe', install_scope: 'machine', install_command: 'setup.exe /quiet',
      uninstall_command: wingetId.startsWith('Microsoft.WindowsAppRuntime.')
        ? `MSIX_UNINSTALL:${wingetId}` : 'remove.exe /silent',
      package_config: { sourceType, psadtConfig },
    } as PackagingJob, 'setup.exe');
    return script.slice(script.indexOf('function Uninstall-ADTDeployment'), script.indexOf('function Repair-ADTDeployment'));
  }

  it.each(['1.3', '1.8', '2', '2.0'])('self-hosted retains Windows App Runtime %s even for queued jobs', version => {
    const id = `Microsoft.WindowsAppRuntime.${version}`;
    for (const config of [applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG), undefined]) {
      const uninstall = selfHostedUninstall(id, config);
      expect(uninstall).not.toMatch(/Remove-Appx(?:Provisioned)?Package/);
      expect(uninstall).toContain('Retaining the shared vendor installation');
      expect(uninstall).toContain('Remove-ADTRegistryKey -LiteralPath $regPath');
    }
  });

  const framework11 = 'Microsoft.DotNet.Framework.Redistributable.1_1';

  it('keeps self-hosted retained IDs and runtime evidence aligned with the adapters', () => {
    const retained = APPLICATION_PACKAGING_ADAPTERS.filter(adapter => adapter.preserveVendorInstallationOnUninstall);
    expect(legacySharedInstallations).toEqual(new Set(retained.map(adapter => adapter.wingetId.toLowerCase())));
    const evidence = (wingetId: string) => {
      const job = { winget_id: wingetId, installer_type: 'exe', install_scope: 'machine' } as PackagingJob;
      const block = JobProcessor.prototype['getPostInstallVerificationBlock'](job, displayName);
      return { block, adapter: retained.find(adapter => adapter.wingetId === wingetId)! };
    };
    const runtime = evidence('Microsoft.DotNet.Framework.Runtime');
    expect(Number(runtime.block.match(/GetValue\('Release', \$null\) -ge (\d+)/)?.[1]))
      .toBe(runtime.adapter.reviewedRegistryInstallEvidence?.minimumDword);
    const vc = evidence('abbodi1406.vcredist');
    expect(Array.from(vc.block.matchAll(/StartsWith\('([^']+)'/g), match => match[1]))
      .toEqual(vc.adapter.reviewedMultiProductInstallDisplayNamePrefixes);
    expect(Number(vc.block.match(/\$runtimeMatches\.Count -ge (\d+)/)?.[1]))
      .toBe(vc.adapter.reviewedMultiProductInstallMinimumCount);
    const legacy = evidence(framework11);
    expect(legacy.block.match(/DisplayName -eq '([^']+)'/)?.[1]).toBe(legacy.adapter.reviewedRegistryUninstallDisplayName);
  });

  it('refuses user scope for self-hosted .NET 1.1 and excludes custom uploads', () => {
    const job = { winget_id: framework11, installer_type: 'exe', install_scope: 'user' } as PackagingJob;
    const verify = () => JobProcessor.prototype['getPostInstallVerificationBlock'](job, displayName);
    expect(verify).toThrow('machine-scope verification');
    Object.assign(job, { package_config: { sourceType: 'custom' } });
    expect(verify()).not.toContain('$runtimeVerified');
    expect(selfHostedUninstall(framework11, undefined, 'custom')).toContain('remove.exe');
  });

  it.each([
    'Microsoft.EdgeWebView2Runtime', 'Microsoft.DotNet.Framework.Runtime', 'abbodi1406.vcredist',
    framework11, 'Microsoft.DotNet.Framework.DeveloperPack_4',
  ])(
    'self-hosted retains %s ahead of a custom uninstall command', id => {
      const config = applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG);
      for (const saved of [config, undefined, { preserveVendorInstallationOnUninstall: false }]) {
        const uninstall = selfHostedUninstall(id, { ...saved, uninstallCommand: 'override.exe' });
        expect(uninstall).not.toMatch(/Start-ADTProcess|override\.exe|remove\.exe/);
        expect(uninstall).toContain('Retaining the shared vendor installation');
        expect(uninstall).toContain('Remove-ADTRegistryKey -LiteralPath $regPath');
      }
    }
  );

  it('keeps custom WebView2 uploads on ordinary verification and uninstall paths', () => {
    const id = 'Microsoft.EdgeWebView2Runtime';
    const job = {
      winget_id: id, display_name: displayName, installer_type: 'exe', install_scope: 'machine',
      package_config: { sourceType: 'custom' },
    } as PackagingJob;
    expect(JobProcessor.prototype['getRegistryUninstallIdentity'](job)).toBeNull();
    expect(JobProcessor.prototype['getPostInstallVerificationBlock'](job, displayName)).not.toContain('$runtimeVerified');
    expect(selfHostedUninstall(id, { preserveVendorInstallationOnUninstall: true }, 'custom')).toContain('remove.exe');
  });

  const displayMarker = `REGISTRY_UNINSTALL:${displayName}`;
  it.runIf(canRunWindowsPowerShellPackager).each([
    ['Microsoft.EdgeWebView2Runtime', 'machine', displayMarker, `
$entry.DisplayName = 'Microsoft Edge WebView2-Laufzeit'
Test-Evidence $true
$entry.DisplayVersion = '1.2.4'
Test-Evidence $true
$entries = @($entry, $entry)
Test-Evidence $false
$entries = @($entry)
$entry.PSChildName = 'wrong'
$entry.DisplayName = $configuredUninstallDisplayName
Test-Evidence $false
$entry.PSChildName = 'Microsoft EdgeWebView'
$entry.DisplayVersion = '1.2.2'
Test-Evidence $false
$entry.DisplayVersion = 'unknown'
Test-Evidence $false`],
    ['Microsoft.EdgeWebView2Runtime', 'machine', '', `
$entries = @($user, $machine)
Test-Evidence $true
$machine.DisplayVersion = '1.2.2'
Test-Evidence $false
$entries = @($user)
Test-Evidence $false`],
    ['Microsoft.EdgeWebView2Runtime', 'user', '', `
$entries = @($machine)
Test-Evidence $false
$entries = @($machine, $user)
Test-Evidence $true
$user.DisplayName = 'Microsoft Edge WebView2-Laufzeit'
$entries = @($user)
Test-Evidence $true`],
    [framework11, 'machine', displayMarker, `
$machine.DisplayName = 'Microsoft .NET Framework 1.1'
$entries = @($machine)
Test-Evidence $true
$user.DisplayName = $machine.DisplayName
$machine.DisplayName = 'Microsoft .NET Framework 1.1 Hotfix (KB123)'
$entries = @($user, $machine)
Test-Evidence $false
$entries = @()
Test-Evidence $false`],
    ['Microsoft.DotNet.Framework.DeveloperPack_4', 'machine',
      'REGISTRY_UNINSTALL_PRODUCT:{81EF376F-C9A1-42A3-8997-22A1DE4687F0}:Microsoft .NET Framework Developer Pack', `
$machine.PSChildName = '{81EF376F-C9A1-42A3-8997-22A1DE4687F0}'
Test-Evidence $true
$entries = @()
Test-Evidence $false`],
    ['Microsoft.DotNet.Framework.Runtime', 'machine', displayMarker, `
$key = [pscustomobject]@{ Kind = 'DWord'; Release = 533320 }
$key | Add-Member ScriptMethod GetValueKind { param($name) if ($name -eq 'Release') { $this.Kind } }
$key | Add-Member ScriptMethod GetValue { $this.Release }
function Get-Item { param($LiteralPath) if ($LiteralPath -eq 'Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\NET Framework Setup\\NDP\\v4\\Full') { $key } }
Test-Evidence $true
$key.Kind = 'String'
Test-Evidence $false
$key.Kind = 'DWord'
$key.Release--
Test-Evidence $false`],
    ['abbodi1406.vcredist', 'machine', displayMarker, `
$entries = @(1..10 | ForEach-Object { [pscustomobject]@{ PSPath = "$_"; DisplayName = "Microsoft Visual C++ $_" } })
Test-Evidence $true
$entries[0].DisplayName = 'Visual C++ 1'
Test-Evidence $true
$entries[0].DisplayName = 'Unrelated Visual C++'
Test-Evidence $false`],
  ])('self-hosted runtime %s (%s, marker=%s) requires positive evidence even on reinstall', (id, scope, marker, scenarios) => {
    const job = {
      winget_id: id, display_name: displayName, publisher: 'Contoso', version: '1.2.3',
      installer_type: 'exe', install_scope: scope, uninstall_command: marker,
      package_config: { psadtConfig: applyApplicationPackagingAdapter(id, DEFAULT_PSADT_CONFIG) },
    } as PackagingJob;
    const block = JobProcessor.prototype['getPostInstallVerificationBlock'](job, displayName);
    const snapshot = JobProcessor.prototype['getRegistryInstallSnapshotBlock'](job, displayName);
    const script = `
$ErrorActionPreference = 'Stop'
$adtSession = @{ AppVersion = '1.2.3' }
$machine = [pscustomobject]@{ PSPath = 'Registry::HKEY_LOCAL_MACHINE\\Software'; PSChildName = 'Microsoft EdgeWebView'; DisplayName = '${displayName}'; DisplayVersion = '1.2.3' }
$user = $machine.PSObject.Copy()
$user.PSPath = 'Microsoft.PowerShell.Core\\Registry::HKEY_CURRENT_USER\\Software'
$entry = $machine
$entries = @($entry)
function Get-ADTApplication { $entries }
${snapshot}
function Start-Sleep {}
function Write-ADTLogEntry {}
function Test-Evidence($expected) {
    $preInstallApplications = $entries
    try {
${block}
        $verified = $true
    } catch { $verified = $false }
    if ($verified -ne $expected) { throw "Expected verification: $expected" }
}
${scenarios}
`;
    for (const shell of ['pwsh', 'powershell']) {
      const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
      expect(result.status, `${shell}: ${result.stderr}`).toBe(0);
    }
  });

  it('self-hosted retains a newly reviewed installation without a legacy ID match', () => {
    const uninstall = selfHostedUninstall('Contoso.Shared', { preserveVendorInstallationOnUninstall: true });
    expect(uninstall).toContain('Retaining the shared vendor installation');
    expect(uninstall).not.toContain('remove.exe');
  });

  it('self-hosted keeps ordinary uninstall commands unchanged for unreviewed flags', () => {
    const normal = selfHostedUninstall('Contoso.Example');
    expect(normal).toContain('remove.exe /silent');
    expect(selfHostedUninstall('Contoso.Example', { preserveVendorInstallationOnUninstall: 'true' })).toBe(normal);
    expect(selfHostedUninstall('Contoso.Example', { preserveVendorInstallationOnUninstall: true }, 'custom')).toBe(normal);
  });

  it.runIf(canRunWindowsPowerShellPackager).each(['hosted', 'self-hosted'] as const)(
    '%s runs the EXE, waits for exact AppX evidence, then writes the version marker',
    (packager) => {
      const script = generate[packager]().replace(/\r\n/g, '\n');
      expect(script).toMatch(/Start-ADTProcess[^\n]*setup\.exe/);
      expect(script).not.toContain('Add-AppxPackage');
      expect(script).not.toContain('$capturedUninstallKey');
      expect(script).not.toContain('$verifyApps = Get-ADTApplication');
      expect(script).toContain('Remove-AppxPackage -Package $pkg.PackageFullName -AllUsers');
      expect(script).toContain('Remove-AppxProvisionedPackage -Online -PackageName $provPackage.PackageName');

      const start = script.indexOf("    $expectedAppxPackageName = 'Contoso.Example'");
      expect(start).toBeGreaterThan(script.indexOf('setup.exe'));
      const successLog = '    Write-ADTLogEntry -Message "Verified AppX bootstrapper package';
      const end = script.indexOf(successLog, start);
      expect(end).toBeGreaterThan(start);
      const verification = script.slice(start, end).trimEnd();
      // The version marker must follow the package evidence check in both generators.
      expect(script.indexOf("-Name 'Version'", start)).toBeGreaterThan(end);

      const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
        '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'], {
        encoding: 'utf8',
        timeout: 30_000,
        input: `
$ErrorActionPreference = 'Stop'
function Test-Verification {
    param([string]$Scenario)
    $script:attempts = 0
    function Start-Sleep { param([int]$Seconds) $script:attempts++ }
    function Write-ADTLogEntry { param($Message, $Source, $Severity) }
    function Get-AppxPackage {
        param($Name, [switch]$AllUsers, $ErrorAction)
        if ($Name -cne 'Contoso.Example' -or -not $AllUsers) { throw 'Unexpected AppX query.' }
        if ($Scenario -eq 'registered' -and $script:attempts -eq 1) { [pscustomobject]@{ Name = $Name } }
    }
    function Get-AppxProvisionedPackage {
        param([switch]$Online, $ErrorAction)
        [pscustomobject]@{ DisplayName = 'Contoso.Example.Unrelated' }
        if ($Scenario -eq 'provisioned') { [pscustomobject]@{ DisplayName = 'Contoso.Example' } }
    }
    try {
${verification}
        if ($Scenario -eq 'missing') { throw 'Accepted an unrelated package.' }
        if ($Scenario -eq 'registered' -and $script:attempts -ne 1) { throw 'Did not wait for registration.' }
    } catch {
        if ($Scenario -ne 'missing' -or $_.Exception.Message -notlike '*AppX*Contoso.Example*' -or $script:attempts -ne 29) { throw }
    }
}
Test-Verification registered
Test-Verification provisioned
Test-Verification missing
`,
      });
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
    },
    30_000
  );
});

describe('PSADT Inno packaging contract', () => {
  it.runIf(canRunWindowsPowerShellPackager)('captures the LegendCTL registration through the existing marker grammar', () => {
    const command = resolveApplicationUninstallCommand('EvilHumphrey.LegendCTL', 'REGISTRY_UNINSTALL:LegendCTL');
    const generated = generateRegistryUninstallPackage('inno', 'LegendCTL', [], {}, [],
      'EvilHumphrey.LegendCTL', 'LegendCTL', '2.6.6', command);
    expect(generated).toContain("$configuredUninstallDisplayName = 'ZD Ultimate Legend Wrapper'");
    expect(generated).toContain('$capturedUninstallKey');
    expect(generated).toContain('UninstallRegistryKey');
    const processor = Object.create(JobProcessor.prototype) as {
      getRegistryInstallSnapshotBlock(job: PackagingJob, name: string): string;
    };
    const snapshot = processor.getRegistryInstallSnapshotBlock({
      winget_id: 'EvilHumphrey.LegendCTL', display_name: 'LegendCTL',
      installer_type: 'inno', uninstall_command: command, install_scope: 'machine',
    } as PackagingJob, 'LegendCTL');
    expect(snapshot).toContain("$configuredUninstallDisplayName = 'ZD Ultimate Legend Wrapper'");
    expect(snapshot).toContain("$configuredUninstallProductCode = ''");
    const normalized = generated.replace(/\r\n/g, '\n');
    const identity = normalized.split('\n').filter(line =>
      /^\s*\$configuredUninstall(?:ProductCode|DisplayName|LocaleHint) =/.test(line)).join('\n');
    const start = normalized.indexOf('    # Capture the registry uninstall entry');
    const end = normalized.indexOf('\n    if ($selectedApplications.Count -eq 1) {\n', start) + 1;
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const selector = normalized.slice(start, end);
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
      '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'], { encoding: 'utf8', timeout: 30_000,
      input: `
$ErrorActionPreference = 'Stop'
${identity}
$adtSession = [pscustomobject]@{ AppVersion = '2.6.6' }
$preInstallApplications = @()
$multiProductInstallationVerified = $false
function Get-ADTApplication { $fixtureApplications }
function Start-Sleep { param($Seconds) }
$legend = [pscustomobject]@{ PSChildName = '{ZDUltimateLegend}_is1'; PSPath = 'legend'; DisplayName = 'ZD Ultimate Legend Wrapper version 2.6.6'; DisplayVersion = '2.6.6'; WindowsInstaller = $false; SystemComponent = $false }
$edge = [pscustomobject]@{ PSChildName = 'Microsoft EdgeWebView'; PSPath = 'edge'; DisplayName = 'Microsoft Edge WebView2 Runtime'; DisplayVersion = '156.0.0'; WindowsInstaller = $false; SystemComponent = $true }
$fixtureApplications = @($legend, $edge)
${selector}
if (@($selectedApplications).Count -ne 1 -or $selectedApplications[0].PSChildName -ne '{ZDUltimateLegend}_is1') { throw 'Suffixed Legend registration not selected' }
$fixtureApplications = @($edge)
${selector}
if (@($selectedApplications).Count -ne 0) { throw 'Bundled runtime selected' }
$fixtureApplications = @($legend, $legend, $edge)
${selector}
if (@($selectedApplications).Count -eq 1) { throw 'Ambiguous Legend registrations selected' }
` });
    expect(result.status, result.stderr || result.error?.message).toBe(0);
  }, 30_000);

  it('does not inject diagnostic switches into the vendor command line', () => {
    const innoBlock = packager.slice(
      packager.indexOf("if ($installerTypeLower -eq 'inno')"),
      packager.indexOf('switch ($installerTypeLower)')
    );

    expect(innoBlock).not.toContain('/LOG=');
    expect(innoBlock).not.toContain('IntuneGet-Inno-Install.log');
    expect(innoBlock).toContain('$effectiveInstallerArgumentsEscaped = $innoSwitchesEscaped');
  });

  it('expands target-machine environment variables in vendor install arguments', () => {
    expect(packager).toContain(
      "`$effectiveInstallerArguments = [Environment]::ExpandEnvironmentVariables('$effectiveInstallerArgumentsEscaped')"
    );
    expect(packager).toContain("$effectiveInstallerArgumentsEscaped -match '%[A-Za-z][A-Za-z0-9()_]*%'");
  });

  it('keeps the startup-prompt suppression idempotent without format-string expansion', () => {
    const innoBlock = packager.slice(
      packager.indexOf("if ($installerTypeLower -eq 'inno')"),
      packager.indexOf('switch ($installerTypeLower)')
    );

    expect(innoBlock).toContain("$innoSwitches -notmatch '(?i)(^|\\s)/SP-(\\s|$)'");
    expect(innoBlock).not.toMatch(/\s-f\s/);
    expect(innoBlock).not.toContain("-replace '`', '``'");
    expect(innoBlock).not.toContain("-replace '\\$', '`$'");
  });
});

describe('PSADT vendor argument contract', () => {
  it.runIf(canRunWindowsPowerShellPackager).each([false, true])(
    'does not verify an unused portable extraction path for custom commands, verifyInstall=%s',
    (verifyInstall) => {
      const psadtConfig = { verifyInstall, installCommand: 'cmd.exe /c echo synthetic-command' };
      const generated = generateRegistryUninstallPackage(
        'zip', 'Custom Portable Fixture', [], psadtConfig, [],
        'Example.CustomPortable', 'Custom Portable Fixture', '1.0.0',
        '', '', 'machine', 'portable', 'portable.exe'
      );
      const portableStart = generated.indexOf('    $portableRoot = Get-Item');
      const portableEnd = generated.indexOf("    Write-ADTLogEntry -Message 'Verified portable installed files", portableStart);
      const standaloneBlock = portableStart >= 0
        ? generated.slice(portableStart, generated.indexOf('\n', portableEnd))
        : generated.match(/    ## Verify the application actually installed[\s\S]*?Write-ADTLogEntry[^\r\n]+/)?.[0] ?? '';
      const job = {
        installer_type: 'zip', install_scope: 'machine', display_name: 'Custom Portable Fixture',
        uninstall_command: '',
        package_config: { nestedInstallerType: 'portable', nestedInstallerPath: 'portable.exe', psadtConfig },
      } as PackagingJob;
      const processor = JobProcessor.prototype as unknown as {
        getPostInstallVerificationBlock(job: PackagingJob, name: string): string;
      };
      const results = [];
      for (const block of [standaloneBlock, processor.getPostInstallVerificationBlock.call(processor, job, job.display_name)]) {
        const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
$ErrorActionPreference = 'Stop'
$installPath = Join-Path $env:TEMP ('unused-custom-portable-' + [guid]::NewGuid().ToString())
function Get-ADTApplication { throw 'Custom portable command must not invent ARP evidence' }
function Write-ADTLogEntry { param($Message,$Source,$Severity) }
${block}
Write-Output 'CUSTOM_PORTABLE_PRESERVED'
`], { encoding: 'utf8', timeout: 20_000 });
        results.push(result);
        expect(block).not.toContain('Get-ADTApplication');
      }
      expect(results.map(result => result.status), results.map(result => result.stderr).join('\n')).toEqual([0, 0]);
      for (const result of results) expect(result.stdout).toContain('CUSTOM_PORTABLE_PRESERVED');
    },
  );

  it.runIf(canRunWindowsPowerShellPackager).each(['hosted', 'self-hosted'])(
    'extracts self-extracting ZIPs safely with Windows PowerShell in %s packages',
    (source) => {
      const generate = (type: string, path: string, args = '/NODISP') => {
        if (source === 'hosted') {
          return generateRegistryUninstallPackage('zip', 'Fixture', [], {}, [], 'Example.Fixture',
            'Fixture', '1.0', '', args, 'user', type, path, undefined, false, 'Fixture', 'setup.exe');
        }
        const processor = JobProcessor.prototype as unknown as {
          getInstallCommand(job: PackagingJob, file: string, switches: string): string;
        };
        return processor.getInstallCommand({
          installer_type: 'zip', install_scope: 'user',
          package_config: { nestedInstallerType: type, nestedInstallerPath: path },
        } as PackagingJob, 'setup.exe', args);
      };
      const script = generate('exe', 'inner/Setup.exe').replace(/\r\n/g, '\n');
      expect(script).toContain("Start-ADTProcess -FilePath $nestedInstallerPath -ArgumentList '/NODISP'");
      expect(generate('msi', 'inner/Setup.msi', '/qn TEST=1')).toContain(
        "Start-ADTMsiProcess -Action 'Install' -FilePath $nestedInstallerPath -AdditionalArgumentList 'TEST=1'");
      expect(() => generate('exe', '../bad.exe')).toThrow(/Unsafe nested installer path/);
      for (const [type, path] of [['', ''], ['exe', ''], ['', 'inner.exe']]) {
        expect(generate(type, path)).not.toContain('$zipExtractDir');
      }
      const start = script.indexOf('$zipExtractDir =');
      const end = script.indexOf('\n    }', script.indexOf('\n    finally {', start));
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      const root = mkdtempSync(join(tmpdir(), 'intuneget-sfx-'));
      try {
        const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'], {
          encoding: 'utf8', cwd: root, timeout: 20_000, input: `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
$env:TEMP = $PWD.Path
$adtSession = @{ DirFiles = $PWD.Path }
$installerPath = Join-Path $PWD 'setup.exe'
function Write-ADTLogEntry {}
function Start-ADTProcess {
    param($FilePath, $ArgumentList)
    if ((Get-Content -LiteralPath $FilePath -Raw) -ne 'inner' -or $ArgumentList -ne '/NODISP') { throw 'Wrong payload' }
    $script:called = $true
}
foreach ($case in 'adjusted', 'unadjusted', 'escape') {
    $stream = New-Object IO.MemoryStream
    $prefix = [Text.Encoding]::ASCII.GetBytes('MZ fixture')
    if ($case -ne 'unadjusted') { $stream.Write($prefix, 0, $prefix.Length) }
    $zip = [IO.Compression.ZipArchive]::new($stream, 'Create', $true)
    $name = if ($case -eq 'escape') { '../outside' } else { 'inner/Setup.exe' }
    $writer = [IO.StreamWriter]::new($zip.CreateEntry($name).Open())
    $writer.Write('inner')
    $writer.Dispose()
    $zip.Dispose()
    $bytes = $stream.ToArray()
    if ($case -eq 'unadjusted') { $bytes = $prefix + $bytes }
    [IO.File]::WriteAllBytes($installerPath, $bytes)
    $script:called = $false
    $failure = ''
    try {
        ${script.slice(start, end + 6)}
    } catch { $failure = $_.Exception.Message }
    if ($case -eq 'adjusted' -and (!$script:called -or $failure)) { throw "Adjusted ZIP failed $failure" }
    if ($case -ne 'adjusted' -and $script:called) { throw 'Unexpected launch' }
    if ($case -eq 'unadjusted' -and $failure -notmatch 'self-extracting ZIP') { throw "Unexpected error $failure" }
    if ($case -eq 'escape' -and ($failure -notmatch 'escapes' -or (Test-Path outside))) { throw "Traversal $failure" }
}
`,
        });
        expect(result.status, result.stderr).toBe(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 60_000);

  it.runIf(canRunWindowsPowerShellPackager).each([false, true])(
    'keeps nested EXE ZIP verification aligned across generators, verifyInstall=%s',
    (verifyInstall) => {
      const generated = generateRegistryUninstallPackage(
        'zip', 'Nested Installer Fixture', [], { verifyInstall }, [],
        'Example.NestedInstaller', 'Nested Installer Fixture', '1.0.0',
        '', '/quiet', 'machine', 'exe', 'setup.exe'
      );
      expect(generated).toContain(
        "Start-ADTProcess -FilePath $nestedInstallerPath -ArgumentList '/quiet' -WindowStyle Hidden -WaitForMsiExec -Timeout (New-TimeSpan -Minutes 55) -TimeoutAction Stop"
      );
      const portableStart = generated.indexOf('    $portableRoot = Get-Item');
      const portableEnd = generated.indexOf("    Write-ADTLogEntry -Message 'Verified portable installed files", portableStart);
      const standaloneBlock = portableStart >= 0
        ? generated.slice(portableStart, generated.indexOf('\n', portableEnd))
        : generated.match(/    ## Verify the application actually installed[\s\S]*?Write-ADTLogEntry[^\r\n]+/)?.[0] ?? '';
      const job = {
        winget_id: 'Example.NestedInstaller',
        installer_type: 'zip', install_scope: 'machine', display_name: 'Nested Installer Fixture',
        uninstall_command: '',
        package_config: { nestedInstallerType: 'exe', nestedInstallerPath: 'setup.exe', psadtConfig: { verifyInstall } },
      } as PackagingJob;
      const processor = JobProcessor.prototype as unknown as {
        getPostInstallVerificationBlock(job: PackagingJob, name: string): string;
      };
      const blocks = [standaloneBlock, processor.getPostInstallVerificationBlock.call(processor, job, job.display_name)];
      for (const block of blocks) {
        const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
$ErrorActionPreference = 'Stop'
$installPath = Join-Path $env:TEMP ('absent-portable-' + [guid]::NewGuid().ToString())
function Get-ADTApplication { param($Name,$NameMatch,$ErrorAction) return @([pscustomobject]@{DisplayName='Nested Installer Fixture'}) }
function Write-ADTLogEntry { param($Message,$Source,$Severity) }
${block}
Write-Output 'NESTED_INSTALLER_VERIFIED'
`], { encoding: 'utf8', timeout: 20_000 });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('NESTED_INSTALLER_VERIFIED');
        expect(block.includes('Get-ADTApplication')).toBe(verifyInstall);
      }
    },
  );

  it.runIf(canRunWindowsPowerShellPackager)('adds Wacom silent removal only to its exact registered driver command', () => {
    const generated = generateRegistryUninstallPackage(
      'exe', 'Wacom Tablet', [1, 2], {}, [], 'Wacom.WacomTabletDriver',
      'Wacom Tablet', '6.4.14-1',
      'REGISTRY_UNINSTALL_KEY:Wacom Tablet Driver:Wacom Tablet', '/s'
    );
    const start = generated.indexOf('        $wacomRemover =');
    const end = generated.indexOf('        $autodeskOdisInstaller =', start);
    expect(start).toBeGreaterThan(0);
    const adapter = generated.slice(start, end);
    const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
function Test-Adapter($key, $path, $arguments) {
  $registeredUninstallRegistryKey = $key
  $registeredUninstallFile = $path
  $registeredArgumentText = $arguments
  $additionalUninstallArguments = @()
  ${adapter}
  return @($additionalUninstallArguments)
}
$path = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Tablet\\Wacom\\32\\Remove.exe'
[ordered]@{
  Exact = @(Test-Adapter 'Wacom Tablet Driver' $path '/u')
  AlreadySilent = @(Test-Adapter 'Wacom Tablet Driver' $path '/u /s')
  OtherKey = @(Test-Adapter 'Other Driver' $path '/u')
  OtherPath = @(Test-Adapter 'Wacom Tablet Driver' 'C:\\Other\\Remove.exe' '/u')
  Install = @(Test-Adapter 'Wacom Tablet Driver' $path '/s')
  PartialSwitch = @(Test-Adapter 'Wacom Tablet Driver' $path '/update')
} | ConvertTo-Json -Compress
`], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({
      Exact: ['/s'], AlreadySilent: [], OtherKey: [], OtherPath: [], Install: [], PartialSwitch: [],
    });
    expect(generated).toContain('The vendor uninstall command did not remove registration');
  });

  it.runIf(canRunWindowsPowerShellPackager)('retries Chromium setup contention within the original deadline', () => {
    verifyChromiumRetry(generateRegistryUninstallPackage(
      'exe', 'Brave', [], {}, [], 'Brave.Brave', 'Brave', '159.1.101.66',
      'REGISTRY_UNINSTALL:Brave', '/silent'
    ));
  }, 30_000);

  it.runIf(canRunWindowsPowerShellPackager)('generates Product Portal unattended removal with exact registration verification', () => {
    const generated = generateRegistryUninstallPackage(
      'exe', 'Product Portal', [],
      applyApplicationPackagingAdapter('iZotope.ProductPortal', DEFAULT_PSADT_CONFIG),
      [], 'iZotope.ProductPortal', 'Product Portal', '1.4.9',
      'REGISTRY_UNINSTALL_KEY:Product Portal:Product Portal', '--mode unattended'
    );
    expect(generated).toContain("'--mode', 'unattended'");
    expect(generated).toContain('$registeredUninstallArguments += $additionalUninstallArguments');
    expect(generated).toContain('throw "The vendor uninstall command did not remove registration [$registeredUninstallRegistryKey] before the completion deadline."');
  });
  it.runIf(canRunWindowsPowerShellPackager)(
    'generates PostgreSQL 16 bounded removal without relaxing exact registration verification',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe', 'PostgreSQL 16', [],
        applyApplicationPackagingAdapter('PostgreSQL.PostgreSQL.16', DEFAULT_PSADT_CONFIG),
        [], 'PostgreSQL.PostgreSQL.16', 'PostgreSQL 16', '16.15-3',
        'REGISTRY_UNINSTALL:PostgreSQL 16', '--mode unattended --unattendedmodeui none'
      );
      expect(generated).toContain('else { 15 }');
      expect(generated).toContain('$uninstallDeadline = [DateTime]::UtcNow.AddMinutes($effectiveUninstallCompletionTimeoutMinutes)');
      expect(generated).toContain('throw "The vendor uninstall command did not remove registration [$registeredUninstallRegistryKey] before the completion deadline."');
      expect(generated).toContain("'--mode', 'unattended', '--unattendedmodeui', 'none'");
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'executes a reviewed archive batch from a confined temporary extraction',
    () => {
      const fixtureRoot = mkdtempSync(
        join(tmpdir(), 'intuneget-archive-uninstall-helper-')
      );
      try {
        const archiveContent = join(fixtureRoot, 'archive', 'TeradataODBC');
        mkdirSync(archiveContent, { recursive: true });
        writeFileSync(
          join(archiveContent, 'silent_uninstall.bat'),
          '@echo off\r\necho reviewed-archive-uninstall-ok\r\nexit /b 0\r\n'
        );
        const archivePath = join(fixtureRoot, 'setup.zip');
        const compression = spawnSync(
          'pwsh',
          [
            '-NoProfile',
            '-Command',
            "Compress-Archive -Path (Join-Path $env:ARCHIVE_SOURCE '*') -DestinationPath $env:ARCHIVE_DESTINATION -Force",
          ],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              ARCHIVE_SOURCE: join(fixtureRoot, 'archive'),
              ARCHIVE_DESTINATION: archivePath,
            },
          }
        );
        expect(compression.status).toBe(0);

        const helperPath = join(
          fixtureRoot,
          'Invoke-IntuneGetReviewedArchiveUninstall.ps1'
        );
        writeFileSync(helperPath, reviewedArchiveUninstallHelper);
        writeFileSync(
          join(fixtureRoot, 'ReviewedArchiveUninstall.json'),
          JSON.stringify({
            relativePath: 'TeradataODBC\\silent_uninstall.bat',
            arguments: ['ALL'],
          })
        );
        const result = spawnSync(
          'pwsh',
          ['-NoProfile', '-File', helperPath, '-ArchivePath', archivePath],
          { encoding: 'utf8' }
        );

        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toContain(
          'reviewed-archive-uninstall-ok'
        );
      } finally {
        rmSync(fixtureRoot, { recursive: true, force: true });
      }
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'loads the reviewed window-control native helper and fails closed without a matching button',
    () => {
      const fixtureRoot = mkdtempSync(
        join(tmpdir(), 'intuneget-window-automation-helper-')
      );
      try {
        const helperPath = join(
          fixtureRoot,
          'Invoke-IntuneGetReviewedUninstallWindowAutomation.ps1'
        );
        writeFileSync(helperPath, reviewedWindowAutomationHelper);
        writeFileSync(
          join(fixtureRoot, 'ReviewedUninstallWindowAutomation.json'),
          JSON.stringify({
            processName: 'pwsh.exe',
            steps: [{ windowText: '', buttonIndex: 1, timeoutSeconds: 1 }],
          })
        );
        const pwshPath = spawnSync(
          'pwsh',
          ['-NoProfile', '-Command', '(Get-Process -Id $PID).Path'],
          { encoding: 'utf8' }
        ).stdout.trim();
        const result = spawnSync(
          'pwsh',
          [
            '-NoProfile',
            '-File',
            helperPath,
            '-ExpectedProcessPath',
            pwshPath,
            '-MinimumStartTimeUtc',
            '1970-01-01T00:00:00Z',
          ],
          { encoding: 'utf8' }
        );

        expect(result.status).toBe(1);
        expect(`${result.stdout}\n${result.stderr}`).toContain(
          'Reviewed uninstall window-automation step [1] did not find its exact process window'
        );
      } finally {
        rmSync(fixtureRoot, { recursive: true, force: true });
      }
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'rejects unsafe reviewed uninstall window automation',
    () => {
      expect(() =>
        generateRegistryUninstallPackage(
          'exe',
          'Unsafe Window Automation',
          [],
          {
            reviewedUninstallWindowAutomation: {
              processName: '..\\Uninstall.exe',
              steps: [{ buttonIndex: 0, timeoutSeconds: 500 }],
            },
          }
        )
      ).toThrow(
        'reviewedUninstallWindowAutomation.processName must be a bounded executable leaf name'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'embeds and invokes bounded IDM window automation while retaining exact ARP verification',
    () => {
      let embeddedConfig: unknown;
      let embeddedHelper = '';
      const automation = {
        processName: 'Uninstall.exe',
        steps: [
          {
            windowText: 'Internet Download Manager',
            buttonIndex: 2,
            timeoutSeconds: 60,
          },
          { buttonIndex: 3, timeoutSeconds: 15 },
          {
            windowText: 'Internet protocol options',
            buttonIndex: 2,
            timeoutSeconds: 15,
          },
        ],
      };
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Internet Download Manager',
        [],
        {
          reviewedUninstallWindowAutomation: automation,
          uninstallCompletionTimeoutMinutes: 3,
        },
        [],
        'Tonec.InternetDownloadManager',
        'Internet Download Manager',
        '6.43.10',
        'REGISTRY_UNINSTALL:Internet Download Manager',
        '/skipdlgs',
        'machine',
        '',
        '',
        (packageDirectory) => {
          const supportDirectory = join(packageDirectory, 'SupportFiles');
          const configPath = join(
            supportDirectory,
            'ReviewedUninstallWindowAutomation.json'
          );
          const helperPath = join(
            supportDirectory,
            'Invoke-IntuneGetReviewedUninstallWindowAutomation.ps1'
          );
          expect(existsSync(configPath)).toBe(true);
          expect(existsSync(helperPath)).toBe(true);
          embeddedConfig = JSON.parse(readFileSync(configPath, 'utf8'));
          embeddedHelper = readFileSync(helperPath, 'utf8');
        }
      );

      expect(embeddedConfig).toEqual({
        processName: automation.processName,
        steps: [
          automation.steps[0],
          { windowText: '', ...automation.steps[1] },
          automation.steps[2],
        ],
      });
      expect(embeddedHelper).toContain(
        '[System.IO.Path]::GetFullPath($_.Path) -ieq $expectedFullPath'
      );
      expect(embeddedHelper).toContain(
        '$_.StartTime.ToUniversalTime() -ge $minimumStartUtc'
      );
      expect(embeddedHelper).toContain('private const uint BM_CLICK = 0x00F5;');
      expect(embeddedHelper).toContain('private const uint SMTO_ABORTIFHUNG = 0x0002;');
      expect(generated).toContain(
        '$uninstallInvocationStartedAt = [DateTime]::UtcNow.AddSeconds(-2)'
      );
      expect(generated).toContain(
        '& $windowAutomationScript -ExpectedProcessPath $registeredUninstallFile -MinimumStartTimeUtc $uninstallInvocationStartedAt'
      );
      expect(generated).toContain(
        'Get-ADTApplication -FilterScript { $_.PSChildName -eq $registeredUninstallRegistryKey }'
      );
      expect(generated).toContain(
        'The vendor uninstall command did not remove registration [$registeredUninstallRegistryKey] before the completion deadline.'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'appends NeoLoad unattended removal to the exact captured install4j command',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'NeoLoad',
        [],
        { reviewedUninstallArguments: ['-q'] },
        [],
        'Tricentis.NeoLoad',
        'NeoLoad',
        '8.2.1',
        'REGISTRY_UNINSTALL_KEY:0878-6793-3006-4848:NeoLoad',
        '-q'
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(uninstallFunction).toContain(
        "$configuredProductCode = '0878-6793-3006-4848'"
      );
      expect(uninstallFunction).toContain("$reviewedUninstallArguments = @('-q')");
      expect(uninstallFunction).toContain(
        '$registeredUninstallArguments += $reviewedArgument'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'appends Total Commander unattended removal to the exact captured product command',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Total Commander',
        [],
        { reviewedUninstallArguments: ['/7'] },
        [],
        'Ghisler.TotalCommander',
        'Total Commander 64-bit (Remove or Repair)',
        '11.58',
        'REGISTRY_UNINSTALL_KEY:Totalcmd64:Total Commander 64-bit (Remove or Repair)',
        '/AHN*'
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(uninstallFunction).toContain("$configuredProductCode = 'Totalcmd64'");
      expect(uninstallFunction).toContain("$reviewedUninstallArguments = @('/7')");
      expect(uninstallFunction).toContain(
        '$registeredUninstallArguments += $reviewedArgument'
      );
      expect(uninstallFunction).toContain(
        'Get-ADTApplication -FilterScript { $_.PSChildName -eq $registeredUninstallRegistryKey }'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'appends FSLogix restart suppression to the exact captured Burn command',
    () => {
      const generated = generateRegistryUninstallPackage(
        'zip',
        'FSLogix',
        [],
        { reviewedUninstallArguments: ['/norestart'] },
        [],
        'Microsoft.FSLogix',
        'FSLogix',
        '3.26.126.19110',
        'REGISTRY_UNINSTALL:Microsoft FSLogix Apps',
        '/install /quiet /norestart'
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(uninstallFunction).toContain(
        "$reviewedUninstallArguments = @('/norestart')"
      );
      expect(uninstallFunction).toContain(
        '$registeredUninstallArguments += $reviewedArgument'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'appends SketchUp silent removal to the exact captured InstallShield command',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'SketchUp Pro 2022',
        [],
        { reviewedUninstallArguments: ['-silent'] },
        [],
        'Trimble.SketchUp.2022',
        'SketchUp Pro 2022',
        '22.0.354',
        'REGISTRY_UNINSTALL_PRODUCT:{C631706C-1735-11EC-9621-0242AC130015}:SketchUp Pro 2022',
        '/silent'
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(uninstallFunction).toContain(
        "$configuredProductCode = '{C631706C-1735-11EC-9621-0242AC130015}'"
      );
      expect(uninstallFunction).toContain("$reviewedUninstallArguments = @('-silent')");
      expect(uninstallFunction).toContain(
        '$registeredUninstallArguments += $reviewedArgument'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'executes curated WinRAR silent removal arguments on the exact registered route',
    () => {
      // Official regional support: https://winrar.es/soporte/instalar/19/como-se-desinstala-winrar
      // The install-only -s1 switch is not the documented uninstall.exe /s contract.
      const app = CURATED_APPS.find(app => app.id === 'winrar')!;
      const input = curatedWorkflowInput(buildCuratedCartItem(app, releaseFixture(app, '7.23')));
      const generated = generateRegistryUninstallPackage(
        'exe', input.displayName, [], JSON.parse(input.psadtConfig), [], input.wingetId,
        app.registeredUninstall!.displayName, input.version, input.uninstallCommand, input.silentSwitches
      );
      const uninstall = generated.slice(generated.indexOf('function Uninstall-ADTDeployment'));
      const configLine = uninstall.split('\n').find(line => line.includes('$reviewedUninstallArguments ='));
      const merge = uninstall.match(/foreach \(\$reviewedArgument in \$reviewedUninstallArguments\) \{[\s\S]*?\$registeredUninstallArguments \+= \$reviewedArgument\s*\}\s*\}/)?.[0];
      expect(configLine).toBeTruthy();
      expect(merge).toBeTruthy();
      for (const captured of ['@()', "@('/S')"]) {
        const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
${configLine}
$registeredUninstallArguments = ${captured}
${merge}
${merge}
ConvertTo-Json -InputObject @($registeredUninstallArguments) -Compress
`], { encoding: 'utf8' });
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout.trim())).toEqual(captured === '@()' ? ['/s'] : ['/S']);
      }
      expect(uninstall).toContain("'WinRAR archiver'");
      expect(uninstall).toContain('Get-ADTApplication -FilterScript { $_.PSChildName -eq $registeredUninstallRegistryKey }');
      expect(uninstall).toContain('The vendor uninstall command did not remove registration');
      expect(configLine).not.toContain('-s1');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'executes WithSecure captured uninstall argument merging without install-only switches',
    () => {
      const generated = generateRegistryUninstallPackage(
        'msi', 'WithSecure Elements Agent', [],
        applyApplicationPackagingAdapter('WithSecure.ElementsAgent', DEFAULT_PSADT_CONFIG),
        [], 'WithSecure.ElementsAgent', 'WithSecure Elements Agent', '26.3.298.0',
        'REGISTRY_UNINSTALL_PRODUCT:{C9EF1C7D-16FA-4C43-B764-1A127CDBAECB}:WithSecure Elements Agent',
        '/quiet ALLUSERS=1'
      );
      const uninstall = generated.slice(generated.indexOf('function Uninstall-ADTDeployment'));
      const configLine = uninstall.split('\n').find(line => line.includes('$reviewedUninstallArguments ='));
      const merge = uninstall.match(/foreach \(\$reviewedArgument in \$reviewedUninstallArguments\) \{[\s\S]*?\$registeredUninstallArguments \+= \$reviewedArgument\s*\}\s*\}/)?.[0];
      expect(configLine).toBeTruthy();
      expect(merge).toBeTruthy();
      const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
${configLine}
$registeredUninstallArguments = @()
${merge}
${merge}
ConvertTo-Json -InputObject @($registeredUninstallArguments) -Compress
`], { encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual(['--silent']);
      expect(uninstall).toContain("$configuredProductCode = '{C9EF1C7D-16FA-4C43-B764-1A127CDBAECB}'");
      expect(uninstall).toContain('The vendor uninstall command did not remove registration');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'executes LPub3D registered argument merging without a desktop-shell restart',
    () => {
      const generated = generateRegistryUninstallPackage(
        'nullsoft', 'LPub3D', [],
        applyApplicationPackagingAdapter('trevorsandy.lpub3d', DEFAULT_PSADT_CONFIG),
        [], 'trevorsandy.lpub3d', 'LPub3D', '2.4.9.86.4133',
        'REGISTRY_UNINSTALL_KEY:LPub3D:LPub3D', '/S /allusers'
      );
      const uninstall = generated.slice(generated.indexOf('function Uninstall-ADTDeployment'));
      const configLine = uninstall.split('\n').find(line => line.includes('$reviewedUninstallArguments ='));
      const merge = uninstall.match(/foreach \(\$reviewedArgument in \$reviewedUninstallArguments\) \{[\s\S]*?\$registeredUninstallArguments \+= \$reviewedArgument\s*\}\s*\}/)?.[0];
      expect(configLine).toBeTruthy();
      expect(merge).toBeTruthy();
      const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
${configLine}
$registeredUninstallArguments = @('/allusers', '/S')
${merge}
${merge}
ConvertTo-Json -InputObject @($registeredUninstallArguments) -Compress
`], { encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual(['/allusers', '/S', '/shelluser']);
      expect(uninstall).toContain('The vendor uninstall command did not remove registration');
      expect(uninstall).toContain("'LPub3D'");
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'executes SketchUp 2025 reviewed argument merging without duplicating silent mode',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe', 'SketchUp 2025', [],
        applyApplicationPackagingAdapter('Trimble.SketchUp.2025', DEFAULT_PSADT_CONFIG),
        [], 'Trimble.SketchUp.2025', 'SketchUp 2025', '25.0.660',
        'REGISTRY_UNINSTALL_PRODUCT:{BF6A8902-D556-5B2D-9FD7-83F19CE65B5C}:SketchUp 2025',
        '/silent'
      );
      const uninstall = generated.slice(generated.indexOf('function Uninstall-ADTDeployment'));
      expect(uninstall).toContain("$configuredProductCode = '{BF6A8902-D556-5B2D-9FD7-83F19CE65B5C}'");
      const configLine = uninstall.split('\n').find(line => line.includes('$reviewedUninstallArguments ='));
      const merge = uninstall.match(/foreach \(\$reviewedArgument in \$reviewedUninstallArguments\) \{[\s\S]*?\$registeredUninstallArguments \+= \$reviewedArgument\s*\}\s*\}/)?.[0];
      expect(configLine).toBeTruthy();
      expect(merge).toBeTruthy();
      const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
${configLine}
$registeredUninstallArguments = @('-remove', '-runfromtemp')
${merge}
$first = @($registeredUninstallArguments)
${merge}
[pscustomobject]@{ First = $first; Repeated = @($registeredUninstallArguments) } | ConvertTo-Json -Compress
`], { encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual({
        First: ['-remove', '-runfromtemp', '-silent'],
        Repeated: ['-remove', '-runfromtemp', '-silent'],
      });
      expect(uninstall).toContain('The vendor uninstall command did not remove registration');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'expands required WinGet install locations on the target machine',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Battle.net Setup',
        [],
        {},
        [],
        'Blizzard.BattleNet',
        'Battle.net',
        '1.19.3.3219',
        'REGISTRY_UNINSTALL_KEY:Battle.net:Battle.net',
        '/S --lang=enUS --installpath="%PROGRAMFILES(X86)%\\Battle.net"'
      );
      const installFunction = generated.slice(
        generated.indexOf('function Install-ADTDeployment'),
        generated.indexOf('function Uninstall-ADTDeployment')
      );

      expect(installFunction).toContain(
        "$effectiveInstallerArguments = [Environment]::ExpandEnvironmentVariables('/S --lang=enUS --installpath=\"%PROGRAMFILES(X86)%\\Battle.net\"')"
      );
      expect(installFunction).toContain(
        'Start-ADTProcess -FilePath "$($adtSession.DirFiles)\\setup.exe" -ArgumentList $effectiveInstallerArguments'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'runs root-level install4j uninstallers unattended when the manifest identifies the framework',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Snapform Viewer',
        [],
        {},
        [],
        'Ringler.SnapformViewer',
        'Snapform Viewer',
        '1.8.7',
        'REGISTRY_UNINSTALL_KEY:2841-5017-1617-4151:Snapform Viewer',
        '-q -Dinstall4j.suppressUnattendedReboot=true'
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(uninstallFunction).toContain(
        "$installerUsesInstall4j = '-q -Dinstall4j.suppressUnattendedReboot=true' -match '(?i)(^|\\s)-Dinstall4j\\.'"
      );
      expect(uninstallFunction).toContain(
        "$registeredUninstallLeaf -in @('uninstaller.exe', 'uninstall.exe')"
      );
      expect(uninstallFunction).toContain(
        "($registeredUninstallParentLeaf -ieq '.install4j' -or $installerUsesInstall4j)"
      );
      expect(uninstallFunction).toContain(
        "foreach ($argument in @('-q', '-Dinstall4j.suppressUnattendedReboot=true'))"
      );
      expect(uninstallFunction).toContain(
        '$additionalUninstallArguments += $argument'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'retains the canonical .install4j uninstaller signature without manifest framework switches',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Example install4j application',
        [],
        {},
        [],
        'Example.Install4j',
        'Example install4j application',
        '1.0.0',
        'REGISTRY_UNINSTALL_KEY:example-install4j:Example install4j application',
        '/S'
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(uninstallFunction).toContain(
        "$installerUsesInstall4j = '/S' -match '(?i)(^|\\s)-Dinstall4j\\.'"
      );
      expect(uninstallFunction).toContain(
        "($registeredUninstallParentLeaf -ieq '.install4j' -or $installerUsesInstall4j)"
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'retains reviewed shared runtimes and removes only the IntuneGet marker',
    () => {
      const generated = generateRegistryUninstallPackage(
        'inno',
        'Microsoft Edge WebView2 Runtime',
        [],
        { preserveVendorInstallationOnUninstall: true },
        [],
        'Microsoft.EdgeWebView2Runtime'
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );
      const installFunction = generated.slice(
        generated.indexOf('function Install-ADTDeployment'),
        generated.indexOf('function Uninstall-ADTDeployment')
      );

      expect(installFunction).toContain(
        '$sharedRuntimeMatches = @($postInstallApplications | Where-Object {'
      );
      expect(installFunction).toContain(
        '$previousApplication.DisplayVersion -ne $candidateApplication.DisplayVersion'
      );
      expect(installFunction).toContain(
        '[string]$candidateApplication.DisplayName -eq $configuredUninstallDisplayName'
      );
      expect(installFunction).toContain(
        '[version]::TryParse($installedVersionText, [ref]$installedVersion)'
      );
      expect(installFunction).toContain('$installedVersion -ge $requestedVersion');
      expect(installFunction).toContain(
        'Reusing already-installed shared runtime identity'
      );
      expect(uninstallFunction).toContain(
        'Retaining the shared vendor installation and removing only the IntuneGet management marker.'
      );
      expect(uninstallFunction).toContain('IntuneGet detection marker removed from HKLM');
      expect(uninstallFunction).not.toContain('Waiting for vendor uninstall registration');
      expect(uninstallFunction).not.toContain('Start-ADTProcess @uninstallProcessParameters');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'does not reuse unchanged uninstall entries for ordinary applications',
    () => {
      const generated = generateRegistryUninstallPackage(
        'inno',
        'Ordinary Application'
      );

      expect(generated).not.toContain('$sharedRuntimeMatches');
      expect(generated).not.toContain('Reusing already-installed shared runtime identity');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'verifies a reviewed multi-product runtime without weakening ordinary identity selection',
    () => {
      const generated = generateRegistryUninstallPackage(
        'inno',
        'Visual C++ Redistributable AIO',
        [],
        {
          preserveVendorInstallationOnUninstall: true,
          reviewedMultiProductInstallDisplayNamePrefixes: [
            'Microsoft Visual C++',
            'Visual C++',
          ],
          reviewedMultiProductInstallMinimumCount: 10,
        },
        [],
        'abbodi1406.vcredist'
      );
      const installFunction = generated.slice(
        generated.indexOf('function Install-ADTDeployment'),
        generated.indexOf('function Uninstall-ADTDeployment')
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(installFunction).toContain(
        "$reviewedMultiProductPrefixes = @('Microsoft Visual C++', 'Visual C++')"
      );
      expect(installFunction).toContain('$reviewedMultiProductMatches.Count -ge 10');
      expect(installFunction).toContain(
        'if ($multiProductInstallationVerified) { break }'
      );
      expect(installFunction).toContain('Verified reviewed multi-product installation');
      expect(uninstallFunction).toContain(
        'Retaining the shared vendor installation and removing only the IntuneGet management marker.'
      );
      expect(uninstallFunction).not.toContain('Could not find one unambiguous vendor uninstall');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'verifies .NET Framework with the reviewed Microsoft registry signal',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Microsoft .NET Framework Runtime 4.8.1',
        [],
        {
          verifyInstall: true,
          preserveVendorInstallationOnUninstall: true,
          reviewedRegistryInstallEvidence: {
            keyPath:
              'HKLM:\\SOFTWARE\\Microsoft\\NET Framework Setup\\NDP\\v4\\Full',
            valueName: 'Release',
            minimumDword: 533320,
          },
        },
        [],
        'Microsoft.DotNet.Framework.Runtime'
      );
      const installFunction = generated.slice(
        generated.indexOf('function Install-ADTDeployment'),
        generated.indexOf('function Uninstall-ADTDeployment')
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(installFunction).toContain(
        "Get-Item -LiteralPath 'Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\NET Framework Setup\\NDP\\v4\\Full'"
      );
      expect(installFunction).toContain(
        "GetValueKind('Release') -ne [Microsoft.Win32.RegistryValueKind]::DWord"
      );
      expect(installFunction).toContain(
        '[uint64]$evidenceValue -ge [uint64]533320'
      );
      expect(installFunction).toContain(
        'Post-install verification passed for reviewed Windows runtime registry evidence'
      );
      expect(installFunction).not.toContain('$preInstallApplications');
      expect(installFunction).not.toContain(
        'Could not select one vendor uninstall entry'
      );
      expect(uninstallFunction).toContain(
        'Retaining the shared vendor installation and removing only the IntuneGet management marker.'
      );
      expect(uninstallFunction).not.toContain(
        'Could not find one unambiguous vendor uninstall'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'verifies Windows App Runtime with exact shared Appx framework evidence',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Windows App Runtime 1.8',
        [],
        {
          verifyInstall: true,
          preserveVendorInstallationOnUninstall: true,
          reviewedAppxInstallEvidence: {
            packageName: 'Microsoft.WindowsAppRuntime.1.8',
            publisherId: '8wekyb3d8bbwe',
            minimumVersion: '8000.879.2017.0',
          },
        },
        [],
        'Microsoft.WindowsAppRuntime.1.8'
      );
      const installFunction = generated.slice(
        generated.indexOf('function Install-ADTDeployment'),
        generated.indexOf('function Uninstall-ADTDeployment')
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(installFunction).toContain(
        "Get-AppxPackage -AllUsers -Name 'Microsoft.WindowsAppRuntime.1.8'"
      );
      expect(installFunction).toContain(
        "[string]$_.PublisherId -eq '8wekyb3d8bbwe'"
      );
      expect(installFunction).toContain('[bool]$_.IsFramework');
      expect(installFunction).toContain(
        "[version]$_.Version -ge $minimumAppxVersion"
      );
      expect(installFunction).toContain(
        'Post-install verification passed for reviewed shared Appx framework evidence'
      );
      expect(installFunction).not.toContain('$preInstallApplications');
      expect(installFunction).not.toContain(
        'Could not select one vendor uninstall entry'
      );
      expect(uninstallFunction).toContain(
        'Retaining the shared vendor installation and removing only the IntuneGet management marker.'
      );
      expect(uninstallFunction).not.toContain('Microsoft EdgeWebView');
      expect(uninstallFunction).not.toContain('Start-ADTProcess @uninstallProcessParameters');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'verifies Windows App Runtime 1.3 with its exact shared Appx framework evidence',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Windows App Runtime',
        [],
        {
          verifyInstall: true,
          preserveVendorInstallationOnUninstall: true,
          reviewedAppxInstallEvidence: {
            packageName: 'Microsoft.WindowsAppRuntime.1.3',
            publisherId: '8wekyb3d8bbwe',
            minimumVersion: '3000.934.1904.0',
          },
        },
        [],
        'Microsoft.WindowsAppRuntime.1.3'
      );
      const installFunction = generated.slice(
        generated.indexOf('function Install-ADTDeployment'),
        generated.indexOf('function Uninstall-ADTDeployment')
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(installFunction).toContain(
        "Get-AppxPackage -AllUsers -Name 'Microsoft.WindowsAppRuntime.1.3'"
      );
      expect(installFunction).toContain(
        "[string]$_.PublisherId -eq '8wekyb3d8bbwe'"
      );
      expect(installFunction).toContain('[bool]$_.IsFramework');
      expect(installFunction).toContain(
        "[version]'3000.934.1904.0'"
      );
      expect(installFunction).not.toContain('$preInstallApplications');
      expect(installFunction).not.toContain(
        'Could not select one vendor uninstall entry'
      );
      expect(uninstallFunction).toContain(
        'Retaining the shared vendor installation and removing only the IntuneGet management marker.'
      );
      expect(uninstallFunction).not.toContain('Start-ADTProcess @uninstallProcessParameters');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'rejects wildcard and unretained reviewed Appx evidence',
    () => {
      expect(() =>
        generateRegistryUninstallPackage(
          'exe',
          'Unsafe Appx Evidence',
          [],
          {
            preserveVendorInstallationOnUninstall: true,
            reviewedAppxInstallEvidence: {
              packageName: 'Microsoft.WindowsAppRuntime.*',
              publisherId: '8wekyb3d8bbwe',
              minimumVersion: '8000.879.2017.0',
            },
          }
        )
      ).toThrow('packageName must be a safe exact Appx package name');

      expect(() =>
        generateRegistryUninstallPackage(
          'exe',
          'Unretained Appx Evidence',
          [],
          {
            reviewedAppxInstallEvidence: {
              packageName: 'Microsoft.WindowsAppRuntime.1.8',
              publisherId: '8wekyb3d8bbwe',
              minimumVersion: '8000.879.2017.0',
            },
          }
        )
      ).toThrow(
        'reviewedAppxInstallEvidence requires preserveVendorInstallationOnUninstall'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'rejects unsafe reviewed registry install evidence',
    () => {
      expect(() =>
        generateRegistryUninstallPackage(
          'exe',
          'Unsafe Registry Evidence',
          [],
          {
            preserveVendorInstallationOnUninstall: true,
            reviewedRegistryInstallEvidence: {
              keyPath: 'HKLM:\\SOFTWARE\\..\\Secrets',
              valueName: 'Release',
              minimumDword: 1,
            },
          }
        )
      ).toThrow('keyPath must be a safe literal path below HKLM:\\SOFTWARE');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'requires shared-runtime retention for reviewed registry evidence',
    () => {
      expect(() =>
        generateRegistryUninstallPackage(
          'exe',
          'Unsafe Registry Lifecycle',
          [],
          {
            reviewedRegistryInstallEvidence: {
              keyPath: 'HKLM:\\SOFTWARE\\Microsoft\\Example',
              valueName: 'Release',
              minimumDword: 1,
            },
          }
        )
      ).toThrow(
        'reviewedRegistryInstallEvidence requires preserveVendorInstallationOnUninstall'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'rejects malformed reviewed multi-product evidence',
    () => {
      expect(() =>
        generateRegistryUninstallPackage(
          'inno',
          'Unsafe Multi Product',
          [],
          {
            reviewedMultiProductInstallDisplayNamePrefixes: [''],
            reviewedMultiProductInstallMinimumCount: 2,
          }
        )
      ).toThrow('reviewed multi-product display-name prefix must be non-empty');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'requires a bounded evidence threshold for reviewed multi-product installs',
    () => {
      expect(() =>
        generateRegistryUninstallPackage(
          'inno',
          'Unsafe Multi Product Threshold',
          [],
          {
            reviewedMultiProductInstallDisplayNamePrefixes: ['Visual C++'],
            reviewedMultiProductInstallMinimumCount: 1,
          }
        )
      ).toThrow('reviewedMultiProductInstallMinimumCount must be an integer from 2 to 100');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'rejects a non-boolean shared-runtime lifecycle flag',
    () => {
      expect(() =>
        generateRegistryUninstallPackage(
          'inno',
          'Invalid Shared Runtime',
          [],
          { preserveVendorInstallationOnUninstall: 'true' }
        )
      ).toThrow('preserveVendorInstallationOnUninstall must be a JSON boolean');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'uses a reviewed exact vendor command while retaining ARP completion verification',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Opera Stable',
        [],
        {
          reviewedExactUninstall: {
            executablePath: '%ProgramFiles%\\Opera\\opera.exe',
            arguments: ['--uninstall', '--runimmediately', '--deleteuserprofile=0'],
            completionTimeoutMinutes: 5,
          },
        },
        [],
        'Opera.Opera'
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(uninstallFunction).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramFiles%\\Opera\\opera.exe')"
      );
      expect(uninstallFunction).toContain(
        "$registeredUninstallArguments = @('--uninstall', '--runimmediately', '--deleteuserprofile=0')"
      );
      expect(uninstallFunction).toContain(
        '$effectiveUninstallCompletionTimeoutMinutes = if ($useReviewedExactUninstall) { 5 }'
      );
      expect(uninstallFunction).toContain(
        'Waiting for vendor uninstall registration [$registeredUninstallRegistryKey] to be removed.'
      );
      expect(uninstallFunction).not.toContain('Using reviewed managed-directory removal');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'keeps an exact vendor uninstall contract authoritative for Inno packages',
    () => {
      const generated = generateRegistryUninstallPackage(
        'inno',
        'AOMEI Partition Assistant',
        [],
        {
          reviewedExactUninstall: {
            executablePath:
              '%ProgramFiles(x86)%\\AOMEI Partition Assistant\\unins000.exe',
            arguments: [
              '/SILENT',
              '/SUPPRESSMSGBOXES',
              '/NORESTART',
              '/SP-',
            ],
            completionTimeoutMinutes: 5,
          },
        },
        [],
        'AOMEI.PartitionAssistant'
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(uninstallFunction).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramFiles(x86)%\\AOMEI Partition Assistant\\unins000.exe')"
      );
      expect(uninstallFunction).toContain(
        "$registeredUninstallArguments = @('/SILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-')"
      );
      expect(uninstallFunction).toContain(
        "if (-not $useReviewedExactUninstall -and -not $isVivaldiUninstall"
      );
      expect(uninstallFunction).not.toContain(
        "$registeredUninstallArguments = @('/SILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-', '/VERYSILENT'"
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'uses MiKTeX integrated setup instead of its interactive Console cleanup page',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'MiKTeX',
        [],
        {
          reviewedExactUninstall: {
            executablePath:
              '%ProgramFiles%\\MiKTeX\\miktex\\bin\\x64\\miktexsetup.exe',
            arguments: ['--quiet', '--shared=yes', 'uninstall'],
            completionTimeoutMinutes: 15,
          },
        },
        [],
        'MiKTeX.MiKTeX'
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(uninstallFunction).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramFiles%\\MiKTeX\\miktex\\bin\\x64\\miktexsetup.exe')"
      );
      expect(uninstallFunction).toContain(
        "$registeredUninstallArguments = @('--quiet', '--shared=yes', 'uninstall')"
      );
      expect(uninstallFunction).toContain(
        '$effectiveUninstallCompletionTimeoutMinutes = if ($useReviewedExactUninstall) { 15 }'
      );
      expect(uninstallFunction).toContain(
        'Waiting for vendor uninstall registration [$registeredUninstallRegistryKey] to be removed.'
      );
      expect(uninstallFunction).not.toContain('--start-page cleanup');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'uses the hash-verified packaged installer for a reviewed vendor removal lifecycle',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Dell Optimizer',
        [],
        {
          reviewedExactUninstall: {
            executablePath: '%PackageInstaller%',
            arguments: ['/passthrough', '/silent', '/remove'],
            completionTimeoutMinutes: 10,
          },
        },
        [],
        'Dell.Optimizer'
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(uninstallFunction).toContain(
        "$registeredUninstallFile = Join-Path $adtSession.DirFiles 'setup.exe'"
      );
      expect(uninstallFunction).toContain(
        "$registeredUninstallArguments = @('/passthrough', '/silent', '/remove')"
      );
      expect(uninstallFunction).toContain(
        '$effectiveUninstallCompletionTimeoutMinutes = if ($useReviewedExactUninstall) { 10 }'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'generates ZWCAD 2025 vendor removal while retaining exact registration completion',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe', 'ZWCAD 2025', [],
        applyApplicationPackagingAdapter('ZWSOFT.ZWCAD.2025', DEFAULT_PSADT_CONFIG),
        [], 'ZWSOFT.ZWCAD.2025', 'ZWCAD 2025', '25.21.10.19929',
        'REGISTRY_UNINSTALL_PRODUCT:{82434F95-A001-0000-A200-7E20F67BFF3C}:ZWCAD 2025',
        '/install /quiet'
      );
      const uninstall = generated.slice(generated.indexOf('function Uninstall-ADTDeployment'), generated.indexOf('function Repair-ADTDeployment'));
      expect(uninstall).toContain("$registeredUninstallFile = Join-Path $adtSession.DirFiles 'setup.exe'");
      expect(uninstall).toContain("$registeredUninstallArguments = @('/q', '/u')");
      expect(uninstall).toContain('{82434F95-A001-0000-A200-7E20F67BFF3C}');
      expect(uninstall).toContain('The vendor uninstall command did not remove registration');
      expect(uninstall).toContain('$effectiveUninstallCompletionTimeoutMinutes = if ($useReviewedExactUninstall) { 10 }');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'generates ZWCAD 2026 vendor removal while retaining exact registration completion',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe', 'ZWCAD 2026', [],
        applyApplicationPackagingAdapter('ZWSOFT.ZWCAD.2026', DEFAULT_PSADT_CONFIG),
        [], 'ZWSOFT.ZWCAD.2026', 'ZWCAD 2026', '26.10.0.20036',
        'REGISTRY_UNINSTALL_PRODUCT:{CBC94276-A001-0000-A200-255782FFDEE0}:ZWCAD 2026',
        '/install /quiet'
      );
      const uninstall = generated.slice(generated.indexOf('function Uninstall-ADTDeployment'), generated.indexOf('function Repair-ADTDeployment'));
      expect(uninstall).toContain("$registeredUninstallFile = Join-Path $adtSession.DirFiles 'setup.exe'");
      expect(uninstall).toContain("$registeredUninstallArguments = @('/q', '/u')");
      expect(uninstall).toContain('{CBC94276-A001-0000-A200-255782FFDEE0}');
      expect(uninstall).toContain('The vendor uninstall command did not remove registration');
      expect(uninstall).toContain('$effectiveUninstallCompletionTimeoutMinutes = if ($useReviewedExactUninstall) { 10 }');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'verifies and removes a reviewed self-extracted managed directory without ARP capture',
    () => {
      const generated = generateRegistryUninstallPackage(
        'inno',
        'Office Deployment Tool',
        [],
        { reviewedManagedInstallDirectory: '%ProgramW6432%\\OfficeDeploymentTool' },
        [],
        'Microsoft.OfficeDeploymentTool'
      );
      const installFunction = generated.slice(
        generated.indexOf('function Install-ADTDeployment'),
        generated.indexOf('function Uninstall-ADTDeployment')
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(installFunction).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramW6432%\\OfficeDeploymentTool')"
      );
      expect(installFunction).toContain('Verified managed extracted payload');
      expect(installFunction).not.toContain('Captured vendor uninstall entry');
      expect(uninstallFunction).toContain('Remove-Item -LiteralPath $managedInstallDirectory');
      expect(uninstallFunction).not.toContain('Waiting for vendor uninstall registration');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'verifies and removes the reviewed HP Image Assistant SWSetup payload',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'HP Image Assistant',
        [],
        { reviewedManagedInstallDirectory: '%SystemDrive%\\SWSetup\\HPImageAssistant' },
        [],
        'HP.ImageAssistant'
      );
      const installFunction = generated.slice(
        generated.indexOf('function Install-ADTDeployment'),
        generated.indexOf('function Uninstall-ADTDeployment')
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(installFunction).toContain(
        "[Environment]::ExpandEnvironmentVariables('%SystemDrive%\\SWSetup\\HPImageAssistant')"
      );
      expect(installFunction).toContain('Verified managed extracted payload');
      expect(installFunction).not.toContain('Captured vendor uninstall entry');
      expect(uninstallFunction).toContain('Remove-Item -LiteralPath $managedInstallDirectory');
      expect(uninstallFunction).not.toContain('Waiting for vendor uninstall registration');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'expands a reviewed versioned managed-directory lifecycle before validation',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Zee Drive',
        [],
        {
          reviewedManagedInstallDirectory:
            '%ProgramFiles%\\Thinkscape Zee Drive\\<VERSION>',
          reviewedManagedInstallEvidenceFile:
            '%ProgramFiles%\\Thinkscape Zee Drive\\<VERSION>\\ZeeDrive.exe',
          reviewedManagedInstallCompletionTimeoutMinutes: 5,
        },
        [],
        'Thinkscape.ZeeDrive',
        'Zee Drive',
        '68.15.0.0'
      );
      const installFunction = generated.slice(
        generated.indexOf('function Install-ADTDeployment'),
        generated.indexOf('function Uninstall-ADTDeployment')
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(installFunction).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramFiles%\\Thinkscape Zee Drive\\68.15.0.0')"
      );
      expect(installFunction).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramFiles%\\Thinkscape Zee Drive\\68.15.0.0\\ZeeDrive.exe')"
      );
      expect(uninstallFunction).toContain(
        'Remove-Item -LiteralPath $managedInstallDirectory'
      );
      expect(generated).not.toContain('<VERSION>');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'verifies and removes the reviewed Tor Browser user Desktop payload',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Tor Browser',
        [],
        { reviewedManagedInstallDirectory: '%USERPROFILE%\\Desktop\\Tor Browser' },
        [],
        'TorProject.TorBrowser',
        'Tor Browser',
        '15.0.19',
        'REGISTRY_UNINSTALL:Tor Browser',
        '/S',
        'user'
      );
      const installFunction = generated.slice(
        generated.indexOf('function Install-ADTDeployment'),
        generated.indexOf('function Uninstall-ADTDeployment')
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(installFunction).toContain(
        "[Environment]::ExpandEnvironmentVariables('%USERPROFILE%\\Desktop\\Tor Browser')"
      );
      expect(installFunction).toContain('Verified managed extracted payload');
      expect(installFunction).not.toContain('Captured vendor uninstall entry');
      expect(uninstallFunction).toContain('Remove-Item -LiteralPath $managedInstallDirectory');
      expect(uninstallFunction).not.toContain('Waiting for vendor uninstall registration');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'verifies and removes a reviewed non-ARP machine directory',
    () => {
      const generated = generateRegistryUninstallPackage(
        'nullsoft',
        'Managed Payload Example',
        [],
        {
          reviewedManagedInstallDirectory: '%ProgramFiles%\\ManagedPayloadExample',
          reviewedManagedInstallEvidenceFile:
            '%ProgramFiles%\\ManagedPayloadExample\\ManagedPayloadExample.exe',
          reviewedManagedInstallCompletionTimeoutMinutes: 2,
        },
        [],
        'Example.ManagedPayload',
        'Managed Payload Example',
        '1.0.0',
        'REGISTRY_UNINSTALL:Managed Payload Example',
        '/S',
        'machine'
      );
      const installFunction = generated.slice(
        generated.indexOf('function Install-ADTDeployment'),
        generated.indexOf('function Uninstall-ADTDeployment')
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(installFunction).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramFiles%\\ManagedPayloadExample')"
      );
      expect(installFunction).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramFiles%\\ManagedPayloadExample\\ManagedPayloadExample.exe')"
      );
      expect(installFunction).toContain(
        'Verified stable managed installation evidence'
      );
      expect(installFunction).not.toContain('Captured vendor uninstall entry');
      expect(uninstallFunction).toContain(
        'Remove-Item -LiteralPath $managedInstallDirectory'
      );
      expect(uninstallFunction).not.toContain(
        'Waiting for vendor uninstall registration'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'rejects a reviewed user Desktop directory for a machine-scope package',
    () => {
      expect(() =>
        generateRegistryUninstallPackage(
          'exe',
          'Unsafe User Extractor',
          [],
          { reviewedManagedInstallDirectory: '%USERPROFILE%\\Desktop\\Unsafe' }
        )
      ).toThrow('reviewed user Desktop path');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'rejects an unsafe reviewed managed install directory',
    () => {
      expect(() =>
        generateRegistryUninstallPackage(
          'inno',
          'Unsafe Extractor',
          [],
          { reviewedManagedInstallDirectory: '%ProgramFiles%\\..\\Windows' }
        )
      ).toThrow('must be a safe machine path');
      expect(() =>
        generateRegistryUninstallPackage(
          'exe',
          'Unsafe System Drive Extractor',
          [],
          { reviewedManagedInstallDirectory: '%SystemDrive%\\Windows' }
        )
      ).toThrow('must be a safe machine path');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'uses a reviewed vendor command for a managed installation instance',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Visual Studio BuildTools 2026',
        [],
        {
          reviewedInstallArguments: [
            '--installPath "%ProgramFiles%\\Microsoft Visual Studio\\18\\BuildTools"',
            '--add Microsoft.VisualStudio.Workload.MSBuildTools',
            '--norestart',
          ],
          reviewedManagedInstallDirectory:
            '%ProgramFiles%\\Microsoft Visual Studio\\18\\BuildTools',
          reviewedManagedUninstall: {
            executablePath:
              '%ProgramFiles(x86)%\\Microsoft Visual Studio\\Installer\\setup.exe',
            arguments: [
              'uninstall',
              '--installPath',
              '%ProgramFiles%\\Microsoft Visual Studio\\18\\BuildTools',
              '--quiet',
              '--norestart',
            ],
            completionTimeoutMinutes: 40,
          },
        },
        [],
        'Microsoft.VisualStudio.BuildTools',
        'Visual Studio BuildTools 2026',
        '18.9.1',
        'REGISTRY_UNINSTALL:Visual Studio BuildTools 2026',
        '--quiet --wait --campaign "winget"'
      );
      const installFunction = generated.slice(
        generated.indexOf('function Install-ADTDeployment'),
        generated.indexOf('function Uninstall-ADTDeployment')
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(installFunction).toContain(
        "$effectiveInstallerArguments = [Environment]::ExpandEnvironmentVariables('--quiet --wait --campaign \"winget\" --installPath \"%ProgramFiles%\\Microsoft Visual Studio\\18\\BuildTools\" --add Microsoft.VisualStudio.Workload.MSBuildTools --norestart')"
      );
      expect(installFunction).toContain('-ArgumentList $effectiveInstallerArguments');
      expect(uninstallFunction).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramFiles(x86)%\\Microsoft Visual Studio\\Installer\\setup.exe')"
      );
      expect(uninstallFunction).toContain(
        "$managedUninstallArguments = @('uninstall', '--installPath', '%ProgramFiles%\\Microsoft Visual Studio\\18\\BuildTools', '--quiet', '--norestart')"
      );
      expect(uninstallFunction).toContain(
        '$managedUninstallDeadline = [DateTime]::UtcNow.AddMinutes(40)'
      );
      expect(uninstallFunction).not.toContain(
        'Remove-Item -LiteralPath $managedInstallDirectory'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'uses Autodesk Licensing Service dedicated evidence and unattended removal',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Autodesk Licensing Service',
        [],
        {
          reviewedManagedInstallDirectory:
            '%ProgramFiles(x86)%\\Common Files\\Autodesk Shared\\AdskLicensing',
          reviewedManagedInstallEvidenceFile:
            '%ProgramFiles(x86)%\\Common Files\\Autodesk Shared\\AdskLicensing\\uninstall.exe',
          reviewedManagedInstallCompletionTimeoutMinutes: 5,
          reviewedManagedUninstall: {
            executablePath:
              '%ProgramFiles(x86)%\\Common Files\\Autodesk Shared\\AdskLicensing\\uninstall.exe',
            arguments: ['--mode', 'unattended'],
            completionTimeoutMinutes: 5,
          },
        },
        [],
        'Autodesk.LicensingService'
      );
      const installFunction = generated.slice(
        generated.indexOf('function Install-ADTDeployment'),
        generated.indexOf('function Uninstall-ADTDeployment')
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(installFunction).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramFiles(x86)%\\Common Files\\Autodesk Shared\\AdskLicensing\\uninstall.exe')"
      );
      expect(uninstallFunction).toContain(
        "$managedUninstallArguments = @('--mode', 'unattended')"
      );
      expect(uninstallFunction).toContain(
        '$managedUninstallCompletionTarget = $managedInstallEvidenceFile'
      );
      expect(uninstallFunction).toContain(
        'while ((Test-Path -LiteralPath $managedUninstallCompletionTarget)'
      );
      expect(uninstallFunction).not.toContain(
        'while ((Test-Path -LiteralPath $managedInstallDirectory)'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'uses the exact Autodesk ODIS manifest lifecycle for Navisworks Freedom',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Autodesk Create Installer',
        [],
        {
          reviewedManagedInstallDirectory:
            '%ProgramW6432%\\Autodesk\\Navisworks Freedom 2026',
          reviewedManagedInstallEvidenceFile:
            '%ProgramW6432%\\Autodesk\\Navisworks Freedom 2026\\Roamer.exe',
          reviewedManagedInstallCompletionProcess:
            '%ProgramW6432%\\Autodesk\\AdODIS\\V1\\Installer.exe',
          reviewedManagedInstallCompletionTimeoutMinutes: 15,
          reviewedManagedUninstall: {
            executablePath:
              '%ProgramW6432%\\Autodesk\\AdODIS\\V1\\Installer.exe',
            arguments: [
              '-i',
              'uninstall',
              '--silent',
              '--trigger_point',
              'system',
              '-m',
              '%ProgramData%\\Autodesk\\ODIS\\metadata\\{BE06C262-73A9-3C2F-8982-C105E1EE9A34}\\bundleManifest.xml',
              '-x',
              '%ProgramData%\\Autodesk\\ODIS\\metadata\\{BE06C262-73A9-3C2F-8982-C105E1EE9A34}\\SetupRes\\manifest.xsd',
            ],
            completionTimeoutMinutes: 15,
          },
        },
        [],
        'Autodesk.NavisworksFreedom.2026'
      );
      const installFunction = generated.slice(
        generated.indexOf('function Install-ADTDeployment'),
        generated.indexOf('function Uninstall-ADTDeployment')
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(installFunction).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramW6432%\\Autodesk\\Navisworks Freedom 2026')"
      );
      expect(installFunction).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramW6432%\\Autodesk\\Navisworks Freedom 2026\\Roamer.exe')"
      );
      expect(installFunction).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramW6432%\\Autodesk\\AdODIS\\V1\\Installer.exe')"
      );
      expect(installFunction).toContain(
        '$managedInstallReadyObservations -ge 2'
      );
      expect(installFunction).toContain(
        '$managedInstallDeadline = [DateTime]::UtcNow.AddMinutes(15)'
      );
      expect(installFunction).not.toContain('Captured vendor uninstall entry');
      expect(uninstallFunction).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramW6432%\\Autodesk\\AdODIS\\V1\\Installer.exe')"
      );
      expect(uninstallFunction).toContain(
        "$managedUninstallArguments = @('-i', 'uninstall', '--silent', '--trigger_point', 'system', '-m', '%ProgramData%\\Autodesk\\ODIS\\metadata\\{BE06C262-73A9-3C2F-8982-C105E1EE9A34}\\bundleManifest.xml', '-x', '%ProgramData%\\Autodesk\\ODIS\\metadata\\{BE06C262-73A9-3C2F-8982-C105E1EE9A34}\\SetupRes\\manifest.xsd')"
      );
      expect(uninstallFunction).toContain(
        '$managedUninstallDeadline = [DateTime]::UtcNow.AddMinutes(15)'
      );
      expect(uninstallFunction).not.toContain(
        'Remove-Item -LiteralPath $managedInstallDirectory'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'resolves one validated package-version segment in a reviewed managed uninstaller',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Google Updater',
        [],
        {
          reviewedManagedInstallDirectory:
            '%ProgramFiles(x86)%\\Google\\GoogleUpdater',
          reviewedManagedUninstall: {
            executablePath:
              '%ProgramFiles(x86)%\\Google\\GoogleUpdater\\<VERSION>\\updater.exe',
            arguments: ['--uninstall', '--system'],
            completionTimeoutMinutes: 5,
          },
        },
        [],
        'Google.GoogleUpdater'
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(uninstallFunction).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramFiles(x86)%\\Google\\GoogleUpdater\\1.0.0\\updater.exe')"
      );
      expect(uninstallFunction).toContain(
        "$managedUninstallArguments = @('--uninstall', '--system')"
      );
      expect(uninstallFunction).not.toContain('<VERSION>');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'rejects an unsafe package version used in a reviewed managed uninstaller path',
    () => {
      expect(() =>
        generateRegistryUninstallPackage(
          'exe',
          'Unsafe Version App',
          [],
          {
            reviewedManagedInstallDirectory: '%ProgramFiles%\\Example',
            reviewedManagedUninstall: {
              executablePath:
                '%ProgramFiles%\\Example\\<VERSION>\\uninstall.exe',
              arguments: ['/quiet'],
              completionTimeoutMinutes: 5,
            },
          },
          [],
          'IntuneGet.UnsafeVersion',
          'Unsafe Version App',
          '..\\Windows'
        )
      ).toThrow('invalid version placeholder or package version');
    }
  );

  it('honors additional success exit codes declared by the WinGet manifest', () => {
    if (!canRunWindowsPowerShellPackager) return;
    const generated = generateRegistryUninstallPackage(
      'inno',
      'Exit Code Contract App',
      [1168]
    );
    expect(generated).toContain('AppSuccessExitCodes = @(0, 1168)');
  });

  it('honors signed process equivalents of unsigned WinGet success codes', () => {
    if (!canRunWindowsPowerShellPackager) return;
    const generated = generateRegistryUninstallPackage(
      'nullsoft',
      'Recuva',
      [-1073741819, -1073740791],
      {},
      [],
      'Piriform.Recuva'
    );
    expect(generated).toContain(
      'AppSuccessExitCodes = @(-1073741819, -1073740791, 0)'
    );
  });

  it('does not rewrite dollar signs or backticks in generic silent switches', () => {
    expect(packager).toContain('$silentSwitchesEscaped = ConvertTo-PSSingleQuotedContent $effectiveSilentSwitches');
    const assignment = packager.match(/^\$silentSwitchesEscaped\s*=.*$/m)?.[0] ?? '';
    expect(assignment).not.toContain("-replace '`'");
    expect(assignment).not.toContain("-replace '\\$'");
  });

  it.runIf(canRunWindowsPowerShellPackager)(
    'omits ArgumentList when an EXE installer declares no arguments',
    () => {
      for (const installScope of ['machine', 'user'] as const) {
        const generated = generateRegistryUninstallPackage(
          'exe',
          'No Arguments Contract App',
          [],
          { reviewedArgumentlessInstall: true },
          [],
          'IntuneGet.NoArguments',
          'No Arguments Contract App',
          '1.0.0',
          'REGISTRY_UNINSTALL:No Arguments Contract App',
          '',
          installScope
        );

        expect(generated).not.toContain("-ArgumentList ''");
        expect(generated).toContain(
          installScope === 'user'
            ? 'Start-ADTProcess -FilePath $installerDest -UseShellExecute'
            : 'Start-ADTProcess -FilePath "$($adtSession.DirFiles)\\setup.exe" -WindowStyle Hidden'
        );
      }
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'rejects an argument-free EXE without the reviewed vendor contract',
    () => {
      expect(() => generateRegistryUninstallPackage(
        'exe',
        'Unreviewed No Arguments App',
        [],
        {},
        [],
        'IntuneGet.UnreviewedNoArguments',
        'Unreviewed No Arguments App',
        '1.0.0',
        'REGISTRY_UNINSTALL:Unreviewed No Arguments App',
        ''
      )).toThrow('requires a reviewed argumentless install contract');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'passes only the reviewed Google Earth Pro property to the installer, once',
    () => {
      const generate = (silentSwitches: string) => generateRegistryUninstallPackage(
        'exe',
        'Google Earth Pro',
        [],
        { reviewedInstallArguments: ['OMAHA=1'] },
        [],
        'Google.EarthPro',
        'Google Earth Pro',
        '7.3.7',
        'REGISTRY_UNINSTALL:Google Earth Pro',
        silentSwitches
      );
      const argumentLists = (generated: string) =>
        [...generated.matchAll(/-ArgumentList '([^']*)'/g)].map((match) => match[1]);

      // Catalog default: the dispatched argument tail is empty.
      const catalogScript = generate('');
      const catalogDefault = argumentLists(catalogScript);
      expect(catalogDefault).toContain('OMAHA=1');
      expect(catalogDefault.every((value) => value === 'OMAHA=1')).toBe(true);

      // Explicit customer override that already carries the property: the
      // reviewed argument is skipped, so the property is not duplicated.
      const overrideScript = generate('OMAHA=1');
      expect(argumentLists(overrideScript).every((value) => value === 'OMAHA=1')).toBe(true);
      expect(overrideScript.match(/OMAHA=1/g)?.length)
        .toBe(catalogScript.match(/OMAHA=1/g)?.length);
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'appends bounded reviewed install arguments to the synthesized vendor command',
    () => {
      const generated = generateRegistryUninstallPackage(
        'inno',
        'Reviewed Install Contract App',
        [],
        { reviewedInstallArguments: ['MY_SPECIAL_MODE=2'] }
      );

      expect(generated).toContain(
        "-ArgumentList '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- MY_SPECIAL_MODE=2'"
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'uses a reviewed vendor-specific unattended argument override',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Bitvise SSH Client',
        [],
        { reviewedInstallArgumentsOverride: '-unat -acceptEula' }
      );

      expect(generated).toContain("-ArgumentList '-unat -acceptEula'");
      expect(generated).not.toContain(
        "-ArgumentList '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-'"
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'uses manifest MSI switches when a reviewed override belongs to an EXE',
    () => {
      for (const installerType of ['msi', 'wix'] as const) {
        const generated = generateRegistryUninstallPackage(
          installerType, 'Dropbox', [],
          { reviewedInstallArgumentsOverride: '/NOLAUNCH', reviewedUninstallArguments: ['/S'] },
          [], 'Dropbox.Dropbox', 'Dropbox', '270.3.3200',
          'msiexec /x "{7E425BFB-1DEB-499F-8F3F-3522A6E98754}" /qn /norestart',
          '/qn /norestart ALLUSERS=1'
        );
        expect(generated).toContain("Start-ADTMsiProcess -Action 'Install' -FilePath 'setup.exe' -AdditionalArgumentList '/norestart ALLUSERS=1'");
        expect(generated).not.toMatch(/AdditionalArgumentList '[^']*NOLAUNCH/);
      }
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'preserves a reviewed EXE override when its installer family remains executable',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe', 'Dropbox', [], { reviewedInstallArgumentsOverride: '/NOLAUNCH' }
      );
      expect(generated).toContain("-ArgumentList '/NOLAUNCH'");
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'preserves reviewed MSI properties and supported quiet options',
    () => {
      const generated = generateRegistryUninstallPackage(
        'msi', 'MSI property contract', [],
        { reviewedInstallArgumentsOverride: '/qb /norestart ALLUSERS=1 DESKTOPSHORTCUT=0' }
      );
      expect(generated).toContain("-AdditionalArgumentList '/norestart ALLUSERS=1 DESKTOPSHORTCUT=0'");
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'refuses mixed MSI properties and unsupported reviewed arguments',
    () => {
      expect(() => generateRegistryUninstallPackage(
        'msi', 'MSI property contract', [],
        { reviewedInstallArgumentsOverride: 'ALLUSERS=2 /NOLAUNCH' }
      )).toThrow(/reviewed Windows Installer argument override/);
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'strips the complete MSI quiet token without leaking a trailing fragment',
    () => {
      const generated = generateRegistryUninstallPackage(
        'msi',
        'Microsoft ODBC Driver 13 for SQL Server',
        [],
        {},
        [],
        'Microsoft.msodbcsql.13',
        'Microsoft ODBC Driver 13 for SQL Server',
        '13.1.4414.46',
        'msiexec /x "{7E425BFB-1DEB-499F-8F3F-3522A6E98754}" /qn /norestart',
        '/quiet /norestart IACCEPTMSODBCSQLLICENSETERMS=YES ALLUSERS=1'
      );

      expect(generated).toContain(
        "Start-ADTMsiProcess -Action 'Install' -FilePath 'setup.exe' -AdditionalArgumentList '/norestart IACCEPTMSODBCSQLLICENSETERMS=YES ALLUSERS=1'"
      );
      expect(generated).not.toMatch(/AdditionalArgumentList '[^']*\biet\b/);
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'replaces BlueJ automatic context and expands its per-user MSI directory',
    () => {
      const productCode = '{BAF3564F-5DE4-48AC-8CC4-260BFFD56D30}';
      const generated = generateRegistryUninstallPackage(
        'msi',
        'BlueJ',
        [],
        {
          reviewedInstallArgumentsOverride:
            '/qn /norestart ALLUSERS=2 MSIINSTALLPERUSER=1 INSTALLDIR="%LOCALAPPDATA%\\Programs\\BlueJ"',
        },
        [],
        'BlueJTeam.BlueJ',
        'BlueJ',
        '6.0.0',
        `msiexec /x "${productCode}" /qn /norestart`,
        '/qn /norestart ALLUSERS=2',
        'user'
      );

      expect(generated).toContain(
        "$effectiveMsiProperties = [Environment]::ExpandEnvironmentVariables('/norestart ALLUSERS=2 MSIINSTALLPERUSER=1 INSTALLDIR=\"%LOCALAPPDATA%\\Programs\\BlueJ\"')"
      );
      expect(generated).toContain(
        "Start-ADTMsiProcess -Action 'Install' -FilePath 'setup.exe' -AdditionalArgumentList $effectiveMsiProperties"
      );
      expect(generated).not.toContain("AdditionalArgumentList '/norestart ALLUSERS=2'");
      expect(generated).not.toContain('ALLUSERS=0');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'expands environment variables in a reviewed Inno install directory override',
    () => {
      const generated = generateRegistryUninstallPackage(
        'inno',
        'NVM for Windows',
        [],
        {
          reviewedInstallArgumentsOverride:
            '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /DIR="%ProgramFiles%\\nvm"',
        }
      );

      expect(generated).toContain(
        "$effectiveInstallerArguments = [Environment]::ExpandEnvironmentVariables('/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /DIR=\"%ProgramFiles%\\nvm\"')"
      );
      expect(generated).toContain('-ArgumentList $effectiveInstallerArguments');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'creates and validates a reviewed InstallShield administrative image instead of installing the launcher',
    () => {
      const productCode = '{6FB7DAEC-5DAD-491E-9951-4684423F291C}';
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Sonos',
        [],
        {
          reviewedInstallShieldAdministrativeImage: {
            expectedMsiFileName: 'Sonos.msi',
          },
        },
        [],
        'Sonos.Controller',
        'Sonos',
        '90.0.77070',
        `REGISTRY_UNINSTALL_PRODUCT:${productCode}:Sonos`,
        '/S /V/quiet /V/norestart'
      );

      expect(generated).toContain(
        '$embeddedMsiAdminArguments = \'/a"\' + $embeddedMsiAdminDir + \'" /s /v"/qn TARGETDIR=\' + $embeddedMsiAdminDir + \' REBOOT=ReallySuppress"\''
      );
      expect(generated).not.toContain(' /x ');
      expect(generated).toContain(
        "if ($embeddedMsiFiles.Count -ne 1 -or $embeddedMsiFiles[0].Name -ine 'Sonos.msi')"
      );
      expect(generated).toContain(
        `$expectedEmbeddedMsiProductCode = '${productCode}'`
      );
      expect(generated).toContain(
        "Start-ADTMsiProcess -Action 'Install' -FilePath $embeddedMsiPath -AdditionalArgumentList 'REBOOT=ReallySuppress'"
      );
      expect(generated).toContain(
        'Remove-Item -LiteralPath $embeddedMsiAdminDir -Recurse -Force'
      );
      expect(generated).not.toContain(
        "-ArgumentList '/S /V/quiet /V/norestart' -WindowStyle Hidden"
      );
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'rejects unsafe or ambiguous reviewed InstallShield administrative-image contracts',
    () => {
      expect(() =>
        generateRegistryUninstallPackage('exe', 'Unsafe Embedded MSI App', [], {
          reviewedInstallShieldAdministrativeImage: {
            expectedMsiFileName: '..\\payload.msi',
          },
        })
      ).toThrow('expectedMsiFileName must be a safe literal MSI filename');

      expect(() =>
        generateRegistryUninstallPackage('exe', 'Ambiguous Embedded MSI App', [], {
          reviewedInstallShieldAdministrativeImage: {
            expectedMsiFileName: 'payload.msi',
          },
        })
      ).toThrow('requires an exact manifest MSI product code');
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'rejects an unbounded reviewed install argument surface',
    () => {
      expect(() => generateRegistryUninstallPackage(
        'inno',
        'Unsafe Install Contract App',
        [],
        { reviewedInstallArguments: ['x'.repeat(257)] }
      )).toThrow('reviewed install argument must be a non-empty, bounded');
    }
  );
});

describe('PSADT offline dependency contract', () => {
  it.runIf(canRunWindowsPowerShellPackager)(
    'bundles and installs reviewed hash-pinned dependencies before the primary app',
    () => {
      const dependencySha256 = createHash('sha256')
        .update('dependency-fixture')
        .digest('hex')
        .toUpperCase();
      const generated = generateRegistryUninstallPackage(
        'inno',
        'Dependency Contract App',
        [],
        {},
        [{
          packageIdentifier: 'Microsoft.VCRedist.2015+.x64',
          version: '14.51.36210.0',
          fileName: 'Microsoft.VCRedist.2015+.x64-vc_redist.x64.exe',
          installerSha256: dependencySha256,
          installerType: 'exe',
          silentArgs: '/install /quiet /norestart',
          successCodes: [-2147023258, 0, 1638],
          rebootCodes: [1641, 3010],
          order: 1,
        }]
      );

      expect(generated).toContain(
        'Install offline WinGet dependency: Microsoft.VCRedist.2015+.x64 14.51.36210.0'
      );
      expect(generated).not.toContain('F3017226-FE2A-4295-8BDF-00C3A9A7E4C5');
      expect(generated.split('\n').find(line => line.includes('Start-ADTProcess -FilePath $dependencyPath'))).toContain(
        "-Timeout (New-TimeSpan -Minutes 10) -TimeoutAction Stop -SuccessExitCodes @(-2147023258, 0, 1638) -RebootExitCodes @(1641, 3010)"
      );
      expect(generated.indexOf('Install offline WinGet dependency')).toBeLessThan(
        generated.indexOf('# Snapshot uninstall entries')
      );
      expect(generated).toContain('$script:DependencyRebootExitCode = 3010');
      expect(generated).toContain(
        'if ($script:DependencyRebootExitCode)'
      );
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'installs a reviewed Wix dependency through explicit silent msiexec',
    () => {
      const dependencySha256 = createHash('sha256')
        .update('dependency-fixture')
        .digest('hex')
        .toUpperCase();
      const generated = generateRegistryUninstallPackage(
        'inno',
        'PowerShell Dependency Contract App',
        [],
        {},
        [{
          packageIdentifier: 'Microsoft.PowerShell',
          version: '7.6.4.0',
          fileName: 'Microsoft.PowerShell-PowerShell-7.6.4-win-x64.msi',
          installerSha256: dependencySha256,
          installerType: 'wix',
          silentArgs: '/qn /norestart',
          successCodes: [0],
          rebootCodes: [1641, 3010],
          order: 1,
        }]
      );

      expect(generated).toContain(
        'Start-ADTProcess -FilePath "$env:SystemRoot\\System32\\msiexec.exe" -ArgumentList $dependencyArgumentList -WindowStyle Hidden -WaitForMsiExec -Timeout (New-TimeSpan -Minutes 10) -TimeoutAction Stop'
      );
      expect(generated).toContain(
        "$dependencyArgumentList = '/i \"{0}\" {1}' -f $dependencyPath, '/qn /norestart'"
      );
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)('checks machine RProject.R before and after installation in both shells', () => {
    const dependency = {
      packageIdentifier: 'RProject.R', version: '4.6.2', minimumVersion: '3.3.0', architecture: 'x64',
      fileName: 'RProject.R-R-4.6.2-win.exe', installerType: 'inno', order: 1,
      installerUrl: 'https://cloud.r-project.org/bin/windows/base/old/4.6.2/R-4.6.2-win.exe',
      installerSha256: createHash('sha256').update('dependency-fixture').digest('hex'),
      silentArgs: '/ALLUSERS /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /MERGETASKS="recordversion,!desktopicon"', successCodes: [0], rebootCodes: [1641, 3010],
    };
    const pack = (scope: 'user' | 'machine', overrides = {}) => generateRegistryUninstallPackage(
      'nullsoft', 'RStudio', [], {}, [{ ...dependency, ...overrides }], 'Posit.RStudio', 'RStudio',
      '2026.12.1+304', 'REGISTRY_UNINSTALL:RStudio', '/S /allusers', scope);
    const generated = pack('machine', { nestedInstallerFiles: [] });
    expect(generated).toContain('RequireAdmin = $True');
    expect(generated.slice(generated.indexOf('function Uninstall-ADTDeployment'))).not.toContain('RProject.R');
    expect(() => pack('user')).toThrow(/RProject.R metadata/);
    expect(() => pack('machine', { minimumVersion: '4.6.3' })).toThrow(/RProject.R metadata/);
    const block = generated.slice(generated.indexOf('# Install offline WinGet dependency: RProject.R'),
      generated.indexOf('# Snapshot uninstall entries'));
    const fixture = String.raw`
$ErrorActionPreference = 'Stop'
Import-Module Microsoft.PowerShell.Utility
$adtSession = @{ DirFiles = $PWD.Path }
function Write-ADTLogEntry {
    param($Message, $Severity, $Source)
    if ($Message -eq 'Bundled dependency [RProject.R] minimum version [3.3.0] is already satisfied.' -and
        $Severity -eq 'Success' -and $Source -eq 'Install-ADTDeployment') { $script:satisfied++ }
}
function Get-FileHash { [pscustomobject]@{ Hash = $hash } }
function Get-ItemProperty {
    param($Path)
    if ($Path -notlike 'HKLM:\*') { throw 'Unexpected registry hive' }
    if ($Path -like '*ProfileList*') { return [pscustomobject]@{ ProfileImagePath = 'D:\Profiles\person' } }
    $version = '3.3.0'
    $location = 'C:\Program Files\R\R-3.3.0'
    if ($script:starts -and $case -ne 'noResult') { $version = '4.6.2' }
    else {
        switch ($case) {
            'newer' { $version = '4.7.1' }
            'patched' { $version = '4.6.2 Patched' }
            'prerelease' { $version = '4.7.0 Pre-release' }
            'older' { $version = '3.2.9' }
            'profile' { $location = 'D:\Profiles\person\R' }
            'unreadable' { throw 'Access denied' }
            'user' { return }
            'tampered' { return }
            'reboot' { return }
            'noResult' { return }
            'malformed' { $version = 'bad' }
            'arp' {
                if ($Path -like '*WOW6432Node*Uninstall\*') {
                    [pscustomobject]@{ PSChildName = "R for Windows $($version)_is1"; DisplayName = "R for Windows $version"; DisplayVersion = $version; InstallLocation = $location }
                }
                return
            }
        }
    }
    if ($case -eq 'wow64' -and $Path -eq 'HKLM:\SOFTWARE\WOW6432Node\R-core\R\*') {
        [pscustomobject]@{ PSChildName = $version; InstallPath = $location }
    }
    if ($case -notin 'current','wow64' -and $Path -eq 'HKLM:\SOFTWARE\R-core\R64\*') {
        [pscustomobject]@{ PSChildName = $version; InstallPath = $location }
    }
    if ($case -eq 'current' -and $Path -eq 'HKLM:\SOFTWARE\R-core\R') {
        [pscustomobject]@{ PSChildName = 'R'; 'Current Version' = $version; InstallPath = $location }
    }
}
function Test-Path {
    param($LiteralPath, $PathType)
    if ($LiteralPath -like '*Dependencies\*.exe') { return $true }
    if ($case -eq 'broken' -and !$script:starts) { return $false }
    if (!$script:starts) {
        if ($case -eq 'exeOnly') { return $LiteralPath.EndsWith('\bin\x64\R.exe') }
        if ($case -eq 'noDll') { return $LiteralPath.EndsWith('\bin\x64\Rterm.exe') }
        if ($case -eq 'noTerm') { return $LiteralPath.EndsWith('\bin\x64\R.dll') }
    }
    return $LiteralPath.EndsWith('\bin\x64\Rterm.exe') -or $LiteralPath.EndsWith('\bin\x64\R.dll')
}
function Start-ADTProcess {
    param($FilePath, $ArgumentList, $Timeout, $TimeoutAction)
    if ($ArgumentList -ne '${dependency.silentArgs}' -or $Timeout.TotalMinutes -ne 30 -or
        $TimeoutAction -ne 'Stop' -or !$FilePath.EndsWith('${dependency.fileName}')) { throw 'Unexpected invocation' }
    $script:starts++
    [pscustomobject]@{ ExitCode = if ($case -eq 'reboot') { 3010 } else { 0 } }
}
function Invoke-Fixture {
${block}
}
$failures = @()
foreach ($case in 'minimum','newer','current','wow64','patched','prerelease','arp','exeOnly','noDll','noTerm','older','profile','unreadable','user','malformed','broken','noResult','tampered','reboot') {
    $script:starts = 0
    $script:satisfied = 0
    $script:DependencyRebootExitCode = 0
    $hash = if ($case -eq 'tampered') { 'bad' } else { '${dependency.installerSha256}' }
    try { Invoke-Fixture }
    catch {
        if ($case -eq 'noResult' -and $_.Exception.Message -match 'RProject.R.*missing' -and $script:starts -eq 1) { continue }
        if ($case -eq 'tampered' -and $_.Exception.Message -match 'SHA-256' -and !$script:starts) { continue }
        throw
    }
    if ($case -eq 'reboot' -and $script:DependencyRebootExitCode -ne 3010) { throw 'Lost reboot result' }
    $expected = [int]($case -notin 'minimum','newer','current','wow64','patched','prerelease')
    if ($script:satisfied -ne (1 - $expected)) { throw "Unexpected R satisfaction log for $case" }
    if ($script:starts -ne $expected -or $case -in 'noResult','tampered') { $failures += $case }
}
if ($failures) { throw "Unexpected install counts for $failures" }
'passed'
`;
    for (const shell of ['pwsh', 'powershell.exe']) {
      const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', fixture], { encoding: 'utf8' });
      expect(result.status, shell + result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe('passed');
    }
  }, 90000);

  it.runIf(canRunWindowsPowerShellPackager).each(['x86', 'x64', 'arm64'])(
    'checks Windows App Runtime %s before and after installation in both shells', architecture => {
      const dependency = {
        packageIdentifier: 'Microsoft.WindowsAppRuntime.2', version: '2.7.2', architecture,
        packageFamilyName: 'Microsoft.WindowsAppRuntime.2_8wekyb3d8bbwe',
        fileName: 'Microsoft.WindowsAppRuntime.2-windowsappruntimeinstall-' + architecture + '.exe',
        installerUrl: 'https://aka.ms/windowsappsdk/2.7/2.7.2/windowsappruntimeinstall-' + architecture + '.exe',
        installerSha256: createHash('sha256').update('dependency-fixture').digest('hex'),
        installerType: 'portable', silentArgs: '--quiet', successCodes: [0], rebootCodes: [1641, 3010], order: 1,
      };
      if (architecture === 'x64') {
        for (const minimumVersion of ['2.7', '2.7.2', '2.7.2.0', '2', '2.7.0-preview', '2.7.0.0.0', '2..0', ' 2.7', '1.2147483648', '2.7.3']) {
          const pack = () => generateRegistryUninstallPackage('inno', 'Runtime Contract App', [], {}, [{ ...dependency, minimumVersion }]);
          if (['2.7', '2.7.2', '2.7.2.0'].includes(minimumVersion)) expect(pack).not.toThrow();
          else expect(pack, minimumVersion).toThrow(/Windows App Runtime metadata/);
        }
      }
      const generated = generateRegistryUninstallPackage('inno', 'Runtime Contract App', [], {}, [dependency]);
      const block = generated.slice(generated.indexOf('# Install offline WinGet dependency: Microsoft.WindowsAppRuntime.2'),
        generated.indexOf('# Snapshot uninstall entries'));
      expect(generated).toContain('RequireAdmin = $True');
      expect(generated.slice(generated.indexOf('function Uninstall-ADTDeployment'))).not.toContain(dependency.packageIdentifier);
      const fixture = String.raw`
$ErrorActionPreference = 'Stop'
Import-Module Microsoft.PowerShell.Utility
$adtSession = @{ DirFiles = $PWD.Path }
$env:PROCESSOR_ARCHITEW6432 = ''
$env:PROCESSOR_ARCHITECTURE = @{ x86='x86'; x64='AMD64'; arm64='ARM64' }['${architecture}']
function Test-Path { param($LiteralPath, $PathType) $PathType -eq 'Leaf' -or $state -ne 'absent' }
function Write-ADTLogEntry { param($Message) $script:log += $Message }
function Get-FileHash { @{ Hash = $hash } }
function Start-Sleep { $script:sleeps++ }
function Get-AppxProvisionedPackage {
    if ($state -ne 'unprovisioned') {
        foreach ($pkg in Get-AppxPackage -AllUsers -PackageTypeFilter Main) {
            if ($state -eq 'noMain' -and $pkg.Name -like '*.Main.2') { continue }
            if ($state -eq 'noSingleton' -and $pkg.Name -like '*.Singleton') { continue }
            [pscustomobject]@{ PackageName = $pkg.PackageFullName }
        }
    }
}
function Get-AppxPackage {
    param([switch]$AllUsers, $PackageTypeFilter, $Name, $ErrorAction)
    if (!$AllUsers -or $state -eq 'unreadable') { throw 'Unavailable' }
    if ($state -eq 'missing' -or ($state -eq 'lag' -and !$script:sleeps)) { return }
    if ($state -eq 'afterInstall' -and !$script:calls) { return }
    $version = switch ($state) { higher {'2.8.1.0'} older {'2.7.1.0'} default {'2.7.2.0'} }
    foreach ($arch in 'x86','x64','arm64') {
        if ($state -eq 'partial' -and $arch -eq 'x86') { continue }
        $suffix = @{ x86='x8'; x64='x6'; arm64='a6' }[$arch]
        foreach ($kind in 'Framework','Main','Singleton','DDLM') {
            if ($state -eq $kind -or ($kind -eq 'Framework') -ne ($PackageTypeFilter -eq 'Framework')) { continue }
            if ($kind -in 'Main','Singleton' -and $arch -ne '${architecture}') { continue }
            $id = switch ($kind) {
                Framework { 'Microsoft.WindowsAppRuntime.2' }
                Main { 'MicrosoftCorporationII.WinAppRuntime.Main.2' }
                Singleton { 'MicrosoftCorporationII.WinAppRuntime.Singleton' }
                DDLM { "Microsoft.WinAppRuntime.DDLM.$version-$suffix" }
            }
            $v = if ($kind -eq 'Singleton') { "800$version" } else { $version }
            $framework = $kind -eq 'Framework'
            $user = $framework -and $state -in 'user','afterInstall','mixed','paused','noMain','noSingleton'
            $registrations = @(
                if ($framework -and $state -in 'mixed','paused','oddOnly') {
                    [pscustomobject]@{
                        UserSecurityId = [pscustomobject]@{ Sid = 'S-1-5-21-456' }
                        InstallState = if ($state -eq 'paused') { 'Paused' } else { 'PendingRemoval' }
                    }
                }
                if (!$framework -or $state -notin 'oddOnly','noRecords') {
                    [pscustomobject]@{
                        UserSecurityId = [pscustomobject]@{ Sid = if ($user) { 'S-1-5-21-123' } else { 'S-1-5-18' } }
                        InstallState = if ($user) { 'Installed' } else { 'Staged' }
                    }
                }
            )
            [pscustomobject]@{
                Name = $id
                PackageFullName = "$($id)_$($v)_$($arch)__8wekyb3d8bbwe"
                PackageFamilyName = if ($state -eq 'wrong') { 'other' } else { "$($id)_8wekyb3d8bbwe" }
                Architecture = if ($framework -and $state -eq 'wrongArch') { 'neutral' } else { $arch }
                Version = $v
                InstallLocation = if ($framework -and $state -eq 'empty') { '' } else { $PWD.Path }
                Status = if ($framework -and $state -eq 'bad') { 'Error' } else { 'Ok' }
                PackageUserInformation = $registrations
            }
        }
    }
}
function Start-ADTProcess {
    param($FilePath, $ArgumentList, $WindowStyle, [switch]$WaitForMsiExec, $Timeout, $TimeoutAction,
          $SuccessExitCodes, $RebootExitCodes, [switch]$PassThru)
    if ($ArgumentList -cne '--quiet' -or $Timeout.TotalMinutes -ne 30 -or $TimeoutAction -ne 'Stop' -or
        ($SuccessExitCodes -join ',') -ne '0' -or ($RebootExitCodes -join ',') -ne '1641,3010') { throw 'Invalid options' }
    $script:calls++
    return @{ ExitCode = $code }
}
function Test-Runtime($state, $code, $hash = '${dependency.installerSha256}') {
    $script:calls = $script:sleeps = 0
    $script:log = ''
    $script:DependencyRebootExitCode = $null
    try {
        ${block}
        "$state/$code/$script:calls/$script:DependencyRebootExitCode"
    } catch {
        if ($_.Exception.Message -match 'SHA-256' -and !$script:calls) { 'hash'; return }
        if ($_.Exception.Message -notmatch 'Windows App Runtime.*missing' -or !$script:log -or $script:sleeps -ne 2) { throw }
        if ($state -in 'Main','Singleton','DDLM' -and $_.Exception.Message -notmatch $state) { throw }
        if ($state -eq 'paused' -and $script:log -notmatch 'states=Paused') { throw }
        "$state/$code/$script:calls/failed"
    }
}
# A sign-in replaces the SYSTEM staging record with a user registration.
Test-Runtime 'equal' 0
Test-Runtime 'user' 0
foreach ($state in 'afterInstall','mixed','higher','partial','older','wrong','unreadable','wrongArch','oddOnly','noRecords','noMain','noSingleton','missing','bad','paused','empty','absent','Main','Singleton','DDLM','unprovisioned','lag') { Test-Runtime $state 0 }
Test-Runtime 'missing' 3010
Test-Runtime 'missing' 1641
Test-Runtime 'older' 0 'bad'
$script:nativeBootstrap = $true
Test-Runtime 'DDLM' 0
`;
      for (const shell of ['pwsh', 'powershell.exe']) {
        const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', fixture
          .replace('$requiresDDLM = -not [RuntimePlatform]::NativeBootstrap()', '$requiresDDLM = !$script:nativeBootstrap')
          .replace('$supportsX64 = [RuntimePlatform]::SupportsX64()', '$supportsX64 = $true')],
          { encoding: 'utf8' });
        expect(result.status, shell + result.stderr).toBe(0);
        expect.soft(result.stdout.trim().split(/\r?\n/), shell).toEqual([
          'equal/0/0/', 'user/0/0/', 'afterInstall/0/1/', 'mixed/0/0/', 'higher/0/0/',
          ...['partial', 'older', 'wrong', 'unreadable', 'wrongArch', 'oddOnly', 'noRecords',
            'noMain', 'noSingleton', 'missing', 'bad', 'paused', 'empty', 'absent',
            'Main', 'Singleton', 'DDLM', 'unprovisioned'].map(state => state + '/0/1/failed'),
          'lag/0/1/', 'missing/3010/1/3010', 'missing/1641/1/3010', 'hash', 'DDLM/0/0/',
        ]);
      }
    }, 60_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'installs the reviewed Microsoft Edge WebView2 Runtime exe dependency and rejects burn or msi',
    () => {
      const dependencySha256 = createHash('sha256')
        .update('dependency-fixture')
        .digest('hex')
        .toUpperCase();
      const generated = generateRegistryUninstallPackage(
        'inno',
        'WebView2 Dependency Contract App',
        [],
        {},
        [{
          packageIdentifier: 'Microsoft.EdgeWebView2Runtime',
          version: '159.0.4402.55',
          fileName: 'Microsoft.EdgeWebView2Runtime-MicrosoftEdgeWebView2RuntimeInstallerX64.exe',
          installerSha256: dependencySha256,
          installerType: 'exe',
          silentArgs: '/silent /install',
          successCodes: [-2147219416, -2147219187, 0],
          rebootCodes: [1641, 3010],
          order: 1,
        }]
      );

      expect(generated).toContain(
        'Install offline WinGet dependency: Microsoft.EdgeWebView2Runtime 159.0.4402.55'
      );
      expect(generated).toContain(
        '-SuccessExitCodes @(-2147219416, -2147219187, 0) -RebootExitCodes @(1641, 3010)'
      );
      expect(generated).toContain('/silent /install');
      const block = generated.slice(
        generated.indexOf('# Install offline WinGet dependency: Microsoft.EdgeWebView2Runtime'),
        generated.indexOf('# Snapshot uninstall entries')
      );
      const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', String.raw`
$ErrorActionPreference = 'Stop'
$adtSession = @{ DirFiles = $PWD.Path }
function Test-Path { return $true }
function Get-ItemPropertyValue {
    param($LiteralPath, $Name, $ErrorAction)
    if ($Name -ne 'pv') { throw 'Unexpected registry value' }
    if ($LiteralPath -eq $registration -and $null -ne $pv) { return $pv }
    throw 'Missing registry key or value'
}
function Write-ADTLogEntry { param($Message, $Source, $Severity) if ($Message -match 'already satisfied') { $script:satisfied = $true } }
function Start-ADTProcess {
    param($FilePath, $ArgumentList, $WindowStyle, [switch]$WaitForMsiExec, $Timeout, $TimeoutAction,
          $SuccessExitCodes, $RebootExitCodes, [switch]$PassThru)
    if ($ArgumentList -ne '/silent /install' -or $TimeoutAction -ne 'Stop') { throw 'Unexpected installer options' }
    $script:minutes += $Timeout.TotalMinutes
    return @{ ExitCode = 3010 }
}
$client = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
function Test-Dependency($registration, $pv) {
    $script:minutes = 0
    $script:satisfied = $false
    $script:DependencyRebootExitCode = $null
    ${block}
    "$minutes/$satisfied/$script:DependencyRebootExitCode"
}
Test-Dependency "HKLM:\SOFTWARE\WOW6432Node\$client" '159.0.4402.55'
Test-Dependency "HKLM:\SOFTWARE\$client" '159.0.4402.100'
foreach ($value in @('159.0.4402.9', $null, '', '0.0.0.0', 'invalid')) {
    Test-Dependency "HKLM:\SOFTWARE\WOW6432Node\$client" $value
}
Test-Dependency "HKCU:\SOFTWARE\$client" '160.0.0.0'
`], { encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim().split(/\r?\n/)).toEqual([
        '0/True/', '0/True/', ...Array(6).fill('55/False/3010'),
      ]);
      expect(generated.indexOf('Install offline WinGet dependency')).toBeLessThan(
        generated.indexOf('# Snapshot uninstall entries')
      );

      for (const disallowedType of ['burn', 'msi']) {
        expect(() =>
          generateRegistryUninstallPackage(
            'inno',
            'WebView2 Disallowed Type Contract App',
            [],
            {},
            [{
              packageIdentifier: 'microsoft.edgewebview2runtime',
              version: '159.0.4402.55',
              fileName: `Microsoft.EdgeWebView2Runtime-setup.${disallowedType === 'msi' ? 'msi' : 'exe'}`,
              installerSha256: dependencySha256,
              installerType: disallowedType,
              silentArgs: '/silent /install',
              successCodes: [-2147219416, -2147219187, 0],
              rebootCodes: [1641, 3010],
              order: 1,
            }]
          )
        ).toThrow(/unreviewed installer type/i);
      }
    },
    60_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'accepts only reviewed VCLibs.14 metadata before checking the downloaded bytes',
    () => {
      const runtime = {
        packageIdentifier: 'Microsoft.VCLibs.14', version: '14.0.33519.0',
        fileName: 'vclibs.zip', architecture: 'x64', installerType: 'zip',
        installerUrl: 'https://github.com/microsoft/winget-cli/releases/download/v1.12.350/DesktopAppInstaller_Dependencies.zip',
        installerSha256: '906CAD3B2BE067D816B20EA4EB1DF541F8A23AC4A4AA9FED70CE675CD918E6A6',
        nestedInstallerType: 'appx', nestedInstallerPath: 'x64/Microsoft.VCLibs.140.00_14.0.33519.0_x64.appx',
        packageFamilyName: 'Microsoft.VCLibs.140.00_8wekyb3d8bbwe',
        silentArgs: '', successCodes: [0], rebootCodes: [1641, 3010], order: 1,
      };
      const generate = (override: Partial<typeof runtime>) =>
        generateRegistryUninstallPackage('inno', 'VCLibs Contract App', [], {}, [{ ...runtime, ...override }]);
      // The fixture uses dummy bytes. Valid metadata must reach the independent file hash check.
      expect(() => generate({})).toThrow(/dependency hash changed before packaging/i);
      for (const change of [
        { installerUrl: runtime.installerUrl.replace('github.com', 'example.org') },
        { installerUrl: runtime.installerUrl.replace('v1.12.350', 'v1.12.351') },
        { installerSha256: 'A'.repeat(64) }, { nestedInstallerType: 'exe' },
        { nestedInstallerPath: '../' + runtime.nestedInstallerPath },
        { packageFamilyName: 'Microsoft.VCLibs.140.00.UWPDesktop_8wekyb3d8bbwe' },
        { packageIdentifier: 'Microsoft.VCLibs.Desktop.14' },
      ]) {
        expect(() => generate(change)).toThrow(/VCLibs metadata is outside/i);
      }
    },
    60_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'extracts and provisions the reviewed Microsoft VCLibs APPX dependency',
    () => {
      const dependencySha256 = createHash('sha256')
        .update('dependency-fixture')
        .digest('hex')
        .toUpperCase();
      const generated = generateRegistryUninstallPackage(
        'inno',
        'VCLibs Dependency Contract App',
        [],
        {},
        [{
          packageIdentifier: 'Microsoft.VCLibs.Desktop.14',
          version: '14.0.33728.0',
          architecture: 'x64',
          installerUrl: 'https://github.com/microsoft/winget-cli/releases/download/v1.9.25180/DesktopAppInstaller_Dependencies.zip',
          fileName: 'Microsoft.VCLibs.Desktop.14-DesktopAppInstaller_Dependencies.zip',
          installerSha256: dependencySha256,
          installerType: 'zip',
          nestedInstallerType: 'appx',
          nestedInstallerPath: 'x64/Microsoft.VCLibs.140.00.UWPDesktop_14.0.33728.0_x64.appx',
          packageFamilyName: 'Microsoft.VCLibs.140.00.UWPDesktop_8wekyb3d8bbwe',
          silentArgs: '',
          successCodes: [0],
          rebootCodes: [1641, 3010],
          order: 1,
        }]
      );

      expect(generated).toContain('Expand-Archive -LiteralPath $dependencyPath');
      expect(generated).toContain(
        'Add-AppxProvisionedPackage -Online -PackagePath $packagePath -SkipLicense -ErrorAction Stop | Out-Null'
      );
      expect(generated).toContain('} -ArgumentList $dependencyNestedPath');
      expect(generated).toContain(
        'Wait-Job -Job $dependencyProvisioningJob -Timeout 30'
      );
      expect(generated).toContain(
        'Bundled APPX dependency [Microsoft.VCLibs.Desktop.14] provisioning is still in progress.'
      );
      expect(generated).toContain(
        'Receive-Job -Job $dependencyProvisioningJob -ErrorAction Stop'
      );
      expect(generated).toContain(
        "Where-Object { $_.DisplayName -eq 'Microsoft.VCLibs.140.00.UWPDesktop' }"
      );
    },
    30_000
  );
});

describe.skipIf(!canRunWindowsPowerShellPackager)(
  'PSADT generated deployment contract',
  () => {
    it('emits parseable registry-aware scripts for EXE and Burn uninstallers', () => {
      for (const installerType of ['inno', 'burn'] as const) {
        const generated = generateRegistryUninstallPackage(installerType);

        expect(generated).toContain(
          'continuing to wait for exact registration [$registeredUninstallRegistryKey] because a child process may still be working'
        );
        expect(generated).toContain('before the completion deadline.');
        if (installerType === 'inno') {
          expect(generated).toContain(
            "$registeredUninstallProperty = if ($hasQuietUninstall) { 'QuietUninstallString' } else { 'UninstallString' }"
          );
        } else {
          expect(generated).toContain(
            'Start-ADTProcess -FilePath $burnUninstaller'
          );
        }
      }
    }, 30_000);
  }
);

describe('PSADT registry uninstall identity contract', () => {
  it.runIf(canRunWindowsPowerShellPackager)(
    'writes and removes the exact saved custom marker root used by customer detection',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        '8x8 Work',
        [],
        { registryMarkerPath: 'SOFTWARE\\HBX\\InstalledApps' },
        [],
        '8x8.Work',
        '8x8 Work',
        '8.36.2',
        'REGISTRY_UNINSTALL:8x8 Work',
        '/S'
      );

      expect(generated).toContain(
        "$regPath = 'HKLM\\SOFTWARE\\HBX\\InstalledApps\\8x8_Work'"
      );
      expect(generated).toContain(
        "$regPathHKLM = 'HKLM\\SOFTWARE\\HBX\\InstalledApps\\8x8_Work'"
      );
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'uses a reviewed bootstrapper completion window for exact ARP registration',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Autodesk Desktop Connector',
        [],
        { reviewedInstallCompletionTimeoutMinutes: 15 },
        [],
        'Autodesk.DesktopConnector',
        'Autodesk Desktop Connector',
        '2027.2.0.85',
        'REGISTRY_UNINSTALL_PRODUCT:{0D3EBA46-5179-3ECC-9E63-8A0221EBFA9F}:Autodesk Desktop Connector',
        '--quiet'
      );

      expect(generated).toContain(
        'foreach ($verificationAttempt in 1..450)'
      );
      expect(generated).toContain(
        'if ($verificationAttempt -lt 450) { Start-Sleep -Seconds 2 }'
      );
      expect(generated).toContain(
        '$configuredMatches = @($postInstallApplications'
      );
    },
    30_000
  );

  it('parses and persists a manifest product code for multi-entry installers', () => {
    expect(packager).toContain(
      "^REGISTRY_UNINSTALL_PRODUCT:(\\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\\}):([\\s\\S]+)\\z"
    );
    expect(packager).toContain(
      "throw 'The exact vendor uninstall identity is malformed; refusing to interpret any embedded GUID as an MSI product code.'"
    );
    expect(packager).toContain(
      "[string]$_.PSChildName -eq $configuredUninstallProductCode"
    );
    expect(packager).toContain(
      "Set-ADTRegistryKey -LiteralPath $regPath -Name ''UninstallRegistryKey''"
    );
    expect(packager).toContain('foreach ($verificationAttempt in 1..30)');
    expect(packager).toContain('$configuredMatches = @($postInstallApplications');
    expect(packager).not.toContain('$existingNameMatches');
  });

  it.runIf(canRunWindowsPowerShellPackager)(
    'captures the Acrobat ZIP bootstrapper MSI identity despite its different registered name',
    () => {
      const command = generateUninstallCommand({
        type: 'zip', nestedInstallerType: 'exe', architecture: 'x64',
        url: 'https://example.com/acrobat.zip', sha256: 'E'.repeat(64),
        productCode: '{AC76BA86-1033-FFFF-7760-BC15014EA700}',
        nestedInstallerPath: 'Adobe Acrobat\\setup.exe',
      }, 'Adobe Acrobat Pro');
      const generated = generateRegistryUninstallPackage(
        'zip', 'Adobe Acrobat Pro', [], {}, [], 'Adobe.Acrobat.Pro',
        'Adobe Acrobat Pro', '26.002.21901', command,
        '/sAll /rs /msi EULA_ACCEPT=YES', 'machine', 'exe', 'Adobe Acrobat\\setup.exe'
      );
      const identityLine = generated.split('\n').find(line => line.includes('$configuredUninstallProductCode ='));
      const selectionLine = generated.split('\n').find(line => line.includes('$selectedApplications = @($changedApplications | Where-Object { [string]$_.PSChildName -eq'));
      expect(identityLine).toBeDefined();
      expect(selectionLine).toBeDefined();
      const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
${identityLine}
$changedApplications = @(
  [pscustomobject]@{ PSChildName = '{AC76BA86-1033-FFFF-7760-BC15014EA700}'; DisplayName = 'Adobe Acrobat (64-bit)' },
  [pscustomobject]@{ PSChildName = '{AC76BA86-1033-FF00-7760-BC15014EA700}'; DisplayName = 'Adobe Acrobat Reader (64-bit)' }
)
${selectionLine}
if (@($selectedApplications).Count -ne 1 -or $selectedApplications[0].DisplayName -ne 'Adobe Acrobat (64-bit)') { throw 'Wrong product selected' }
$changedApplications = @($changedApplications[1])
${selectionLine}
if (@($selectedApplications).Count -ne 0) { throw 'Unrelated product selected' }
`], { encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(generated).toContain("$configuredProductCode = '{AC76BA86-1033-FFFF-7760-BC15014EA700}'");
    }, 30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'selects only the RackSight NSIS key despite the observed Edge registration change',
    () => {
      const key = '3961d0de-ceb1-54d7-a222-b94c8b534c40';
      const command = resolveApplicationUninstallCommand('AuthorityGate.RackSight', 'REGISTRY_UNINSTALL:RackSight Desktop');
      const generated = generateRegistryUninstallPackage('nullsoft', 'RackSight Desktop', [], {}, [],
        'AuthorityGate.RackSight', 'RackSight Desktop', '1.1.9', command, '/S');
      const identity = generated.split('\n').find(line => line.includes('$configuredUninstallProductCode ='));
      const selection = generated.split('\n').find(line => line.includes('$selectedApplications = @($changedApplications | Where-Object { [string]$_.PSChildName -eq'));
      expect(identity).toBeDefined();
      expect(selection).toBeDefined();
      const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
${identity}
$changedApplications = @(
  [pscustomobject]@{ PSChildName = '${key}'; DisplayName = 'RackSight 1.1.9'; Publisher = 'AuthorityGate' },
  [pscustomobject]@{ PSChildName = 'Microsoft EdgeWebView'; DisplayName = 'Microsoft EdgeWebView'; Publisher = 'Microsoft Corporation' }
)
${selection}
if (@($selectedApplications).Count -ne 1 -or $selectedApplications[0].DisplayName -ne 'RackSight 1.1.9') { throw 'Wrong product selected' }
$changedApplications = @($changedApplications[1])
${selection}
if (@($selectedApplications).Count -ne 0) { throw 'Unrelated product selected' }
`], { encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(generated).toContain("$configuredProductCode = '" + key + "'");
      expect(generated).toContain("$registeredInstallerType = 'nullsoft'");
    }, 30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'selects only the Kiwix NSIS key despite the observed Edge registration change',
    () => {
      const key = '149170a6-d630-5e6f-a054-8c34dd8a32a2';
      const command = resolveApplicationUninstallCommand('Kiwix.Wikivoyage.Electron', 'REGISTRY_UNINSTALL:Wikivoyage by Kiwix Electron Edition');
      const generated = generateRegistryUninstallPackage('nullsoft', 'Wikivoyage by Kiwix Electron Edition', [], {}, [],
        'Kiwix.Wikivoyage.Electron', 'Wikivoyage by Kiwix Electron Edition', '3.8.2-E', command);
      const identity = generated.split('\n').find(line => line.includes('$configuredUninstallProductCode ='));
      const selection = generated.split('\n').find(line => line.includes('$selectedApplications = @($changedApplications | Where-Object { [string]$_.PSChildName -eq'));
      expect(identity).toBeDefined();
      expect(selection).toBeDefined();
      const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
${identity}
$changedApplications = @(
  [pscustomobject]@{ PSChildName = '${key}'; DisplayName = 'Wikivoyage by Kiwix 3.8.2-E'; Publisher = 'Kiwix' },
  [pscustomobject]@{ PSChildName = 'Microsoft EdgeWebView'; DisplayName = 'Microsoft Edge WebView2 Runtime'; Publisher = 'Microsoft Corporation' },
  [pscustomobject]@{ PSChildName = 'Microsoft Edge'; DisplayName = 'Microsoft Edge'; Publisher = 'Microsoft Corporation' }
)
${selection}
if (@($selectedApplications).Count -ne 1 -or $selectedApplications[0].DisplayName -ne 'Wikivoyage by Kiwix 3.8.2-E') { throw 'Wrong product selected' }
$changedApplications = @($changedApplications[1])
${selection}
if (@($selectedApplications).Count -ne 0) { throw 'Unrelated product selected' }
`], { encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(generated).toContain("$configuredProductCode = '" + key + "'");
      expect(generated).toContain("$registeredInstallerType = 'nullsoft'");
    }, 30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'selects only the tl;dv NSIS key despite the observed Edge registration change',
    () => {
      const key = 'd4ef7abc-e624-5946-b915-b84166f8a4bf';
      const command = resolveApplicationUninstallCommand('tldx.tldv', 'REGISTRY_UNINSTALL_PRODUCT:{D4EF7ABC-E624-5946-B915-B84166F8A4BF}:tl;dv');
      const generated = generateRegistryUninstallPackage('nullsoft', 'tl;dv', [], {}, [],
        'tldx.tldv', 'tl;dv', '3.0.264', command);
      const identity = generated.split('\n').find(line => line.includes('$configuredUninstallProductCode ='));
      const selection = generated.split('\n').find(line => line.includes('$selectedApplications = @($changedApplications | Where-Object { [string]$_.PSChildName -eq'));
      expect(identity).toBeDefined();
      expect(selection).toBeDefined();
      const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
${identity}
$changedApplications = @(
  [pscustomobject]@{ PSChildName = '${key}'; DisplayName = 'tldv 3.0.264'; Publisher = 'tldx Solutions UG' },
  [pscustomobject]@{ PSChildName = 'Microsoft EdgeWebView'; DisplayName = 'Microsoft Edge WebView2 Runtime'; Publisher = 'Microsoft Corporation' },
  [pscustomobject]@{ PSChildName = 'Microsoft Edge'; DisplayName = 'Microsoft Edge'; Publisher = 'Microsoft Corporation' }
)
${selection}
if (@($selectedApplications).Count -ne 1 -or $selectedApplications[0].DisplayName -ne 'tldv 3.0.264') { throw 'Wrong product selected' }
$changedApplications = @($changedApplications[1])
${selection}
if (@($selectedApplications).Count -ne 0) { throw 'Unrelated product selected' }
`], { encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(generated).toContain("$configuredProductCode = '" + key + "'");
      expect(generated).toContain("$registeredInstallerType = 'nullsoft'");
    }, 30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'selects only the ZCode bare NSIS key despite the observed Edge registration change',
    () => {
      const key = '268ce9e6-a30b-5890-ad18-d4b3ebba5377';
      const command = resolveApplicationUninstallCommand('ZhipuAI.ZCode', 'REGISTRY_UNINSTALL_PRODUCT:{268CE9E6-A30B-5890-AD18-D4B3EBBA5377}:Z Code');
      const generated = generateRegistryUninstallPackage('nullsoft', 'Z Code', [], {}, [],
        'ZhipuAI.ZCode', 'Z Code', '3.14.0', command, '/S /allusers');
      const identity = generated.split('\n').find(line => line.includes('$configuredUninstallProductCode ='));
      const selection = generated.split('\n').find(line => line.includes('$selectedApplications = @($changedApplications | Where-Object { [string]$_.PSChildName -eq'));
      expect(identity).toBeDefined();
      expect(selection).toBeDefined();
      const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
${identity}
$changedApplications = @(
  [pscustomobject]@{ PSChildName = '${key}'; DisplayName = 'ZCode 3.14.0'; Publisher = 'ZCode' },
  [pscustomobject]@{ PSChildName = 'Microsoft Edge'; DisplayName = 'Microsoft Edge'; Publisher = 'Microsoft Corporation' }
)
${selection}
if (@($selectedApplications).Count -ne 1 -or $selectedApplications[0].PSChildName -ne '${key}') { throw 'Wrong product selected' }
$changedApplications = @($changedApplications[1])
${selection}
if (@($selectedApplications).Count -ne 0) { throw 'Unrelated product selected' }
`], { encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(generated).toContain("$configuredProductCode = '" + key + "'");
      expect(generated).toContain("$registeredInstallerType = 'nullsoft'");
    }, 30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'selects only the Zermelo NSIS key despite the observed Edge registration change',
    () => {
      const key = 'Zermelo';
      const command = resolveApplicationUninstallCommand('ZermeloSoftwareBV.ZermeloDesktop', 'REGISTRY_UNINSTALL:Zermelo Desktop');
      const generated = generateRegistryUninstallPackage('nullsoft', 'Zermelo Desktop', [], {}, [],
        'ZermeloSoftwareBV.ZermeloDesktop', 'Zermelo Desktop', '26.09.1', command);
      const identity = generated.split('\n').find(line => line.includes('$configuredUninstallProductCode ='));
      const selection = generated.split('\n').find(line => line.includes('$selectedApplications = @($changedApplications | Where-Object { [string]$_.PSChildName -eq'));
      expect(identity).toBeDefined();
      expect(selection).toBeDefined();
      const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
${identity}
$changedApplications = @(
  [pscustomobject]@{ PSChildName = '${key}'; DisplayName = 'Zermelo'; Publisher = 'Zermelo Software BV' },
  [pscustomobject]@{ PSChildName = 'Microsoft EdgeWebView'; DisplayName = 'Microsoft Edge WebView2 Runtime'; Publisher = 'Microsoft Corporation' },
  [pscustomobject]@{ PSChildName = 'Microsoft Edge'; DisplayName = 'Microsoft Edge'; Publisher = 'Microsoft Corporation' }
)
${selection}
if (@($selectedApplications).Count -ne 1 -or $selectedApplications[0].DisplayName -ne 'Zermelo') { throw 'Wrong product selected' }
$changedApplications = @($changedApplications[1])
${selection}
if (@($selectedApplications).Count -ne 0) { throw 'Unrelated product selected' }
`], { encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(generated).toContain("$configuredProductCode = '" + key + "'");
      expect(generated).toContain("$registeredInstallerType = 'nullsoft'");
    }, 30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'selects only the AirUSB Inno key despite the observed Edge registration change',
    () => {
      const key = '{B7A2E3F1-4D8C-4B2A-9E6F-1A3C5D7E9B0F}_is1';
      const command = resolveApplicationUninstallCommand('AirUSB.Client', 'REGISTRY_UNINSTALL:AirUSB Client');
      const generated = generateRegistryUninstallPackage('inno', 'AirUSB Client', [], {}, [],
        'AirUSB.Client', 'AirUSB Client', '1.1.2', command);
      const identity = generated.split('\n').find(line => line.includes('$configuredUninstallProductCode ='));
      const selection = generated.split('\n').find(line => line.includes('$selectedApplications = @($changedApplications | Where-Object { [string]$_.PSChildName -eq'));
      expect(identity).toBeDefined();
      expect(selection).toBeDefined();
      const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
${identity}
$changedApplications = @(
  [pscustomobject]@{ PSChildName = '${key}'; DisplayName = 'Air USB'; Publisher = 'Zed Axis' },
  [pscustomobject]@{ PSChildName = 'Microsoft Edge'; DisplayName = 'Microsoft Edge'; Publisher = 'Microsoft Corporation' }
)
${selection}
if (@($selectedApplications).Count -ne 1 -or $selectedApplications[0].DisplayName -ne 'Air USB') { throw 'Wrong product selected' }
$changedApplications = @($changedApplications[1])
${selection}
if (@($selectedApplications).Count -ne 0) { throw 'Unrelated product selected' }
`], { encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(generated).toContain("$configuredProductCode = '" + key + "'");
      expect(generated).toContain("$registeredInstallerType = 'inno'");
    }, 30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'selects only the Philips NSIS key despite Edge and OneDrive registry changes',
    () => {
      const key = 'eaf31a0e-c98a-5e6e-9883-2a487a3337a1';
      const command = resolveApplicationUninstallCommand('Philips.SmartControl',
        'REGISTRY_UNINSTALL_PRODUCT:{EAF31A0E-C98A-5E6E-9883-2A487A3337A1}:Smart Control');
      const generated = generateRegistryUninstallPackage('zip', 'Smart Control', [], {}, [],
        'Philips.SmartControl', 'Smart Control', '7.2.0', command, '/S', 'user',
        'nullsoft', 'SmartControl Setup 7.2.0.exe');
      const identity = generated.split('\n').find(line => line.includes('$configuredUninstallProductCode ='));
      const selection = generated.split('\n').find(line => line.includes('$selectedApplications = @($changedApplications | Where-Object { [string]$_.PSChildName -eq'));
      expect(identity).toBeDefined();
      expect(selection).toBeDefined();
      const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
${identity}
$changedApplications = @(
  [pscustomobject]@{ PSChildName = '${key}'; DisplayName = 'SmartControl' },
  [pscustomobject]@{ PSChildName = 'OneDriveSetup.exe'; DisplayName = 'Microsoft OneDrive' },
  [pscustomobject]@{ PSChildName = 'Microsoft Edge'; DisplayName = 'Microsoft Edge' }
)
${selection}
if (@($selectedApplications).Count -ne 1 -or $selectedApplications[0].DisplayName -ne 'SmartControl') { throw 'Wrong product selected' }
$changedApplications = @($changedApplications[1], $changedApplications[2])
${selection}
if (@($selectedApplications).Count -ne 0) { throw 'Unrelated product selected' }
`], { encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(generated).toContain("$configuredProductCode = '" + key + "'");
      expect(generated).toContain("$registeredInstallerType = 'nullsoft'");
    }, 30_000
  );

  it('supports a reviewed exact non-MSI uninstall registry key', () => {
    expect(packager).toContain(
      '^REGISTRY_UNINSTALL_KEY:((?:[A-Za-z0-9][A-Za-z0-9 ._{}()+-]{0,255}|'
    );
    expect(packager).toContain(
      "$uninstallCmd -match '^REGISTRY_UNINSTALL_(PRODUCT|KEY):'"
    );
    expect(packager).toContain(
      '[string]$_.PSChildName -eq $configuredUninstallProductCode'
    );
  });

  it.runIf(canRunWindowsPowerShellPackager)(
    'emits a valid exact lifecycle for a named non-MSI ARP key',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'IntelliJ IDEA Ultimate Edition',
        [],
        {},
        [],
        'JetBrains.IntelliJIDEA.Ultimate',
        'IntelliJ IDEA Ultimate Edition',
        '2025.2.5',
        'REGISTRY_UNINSTALL_KEY:IntelliJ IDEA 2025.2.5:IntelliJ IDEA Ultimate Edition'
      );

      expect(generated).toContain(
        "$configuredUninstallProductCode = 'IntelliJ IDEA 2025.2.5'"
      );
      expect(generated).toContain(
        'No captured entry; searching for manifest registry key: $configuredProductCode'
      );
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'emits Chrome Beta EXE capture and removal against its exact channel key',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Google Chrome Beta (EXE)',
        [],
        {},
        [],
        'Google.Chrome.Beta.EXE',
        'Google Chrome Beta (EXE)',
        '152.0.7977.54',
        'REGISTRY_UNINSTALL_KEY:Google Chrome Beta:Google Chrome Beta',
        '--do-not-launch-chrome --system-level --chrome-beta'
      );

      expect(generated).toContain(
        "$configuredUninstallProductCode = 'Google Chrome Beta'"
      );
      expect(generated).toContain(
        "$configuredUninstallDisplayName = 'Google Chrome Beta'"
      );
      expect(generated).toContain(
        'No captured entry; searching for manifest registry key: $configuredProductCode'
      );
    },
    30_000
  );

  it('selects one architecture-decorated ARP entry without accepting an ambiguous set', () => {
    expect(packager).toContain('$configuredUninstallComparableName = ((');
    expect(packager).toContain('$architectureAgnosticMatches = @($changedApplications');
    expect(packager).toContain(
      'if ($architectureAgnosticMatches.Count -eq 1) { $selectedApplications = $architectureAgnosticMatches }'
    );
    expect(packager).toContain(
      '(x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)'
    );
    expect(packager.indexOf('$architectureAgnosticMatches')).toBeLessThan(
      packager.indexOf('$bundleCandidates')
    );
  });

  it('accepts one ARP entry after removing only the configured publisher prefix', () => {
    expect(packager).toContain('$configuredUninstallPublisherAgnosticName = if (');
    expect(packager).toContain('$publisherAgnosticMatches = @($changedApplications');
    expect(packager).toContain(
      'if ($publisherAgnosticMatches.Count -eq 1) { $selectedApplications = $publisherAgnosticMatches }'
    );
    expect(packager.indexOf('$publisherAgnosticMatches')).toBeLessThan(
      packager.indexOf('$bundleCandidates')
    );
  });

  it('matches only one observed ARP entry with the exact requested version suffix', () => {
    expect(packager).toContain('$configuredUninstallVersionedName = if (');
    expect(packager).toContain('$versionSuffixedMatches = @($changedApplications');
    expect(packager).toContain(
      '$candidateComparableName -eq $configuredUninstallVersionedName -and'
    );
    expect(packager).toContain(
      '[string]$_.DisplayVersion -eq $configuredUninstallVersion'
    );
    expect(packager).toContain(
      'if ($versionSuffixedMatches.Count -eq 1) { $selectedApplications = $versionSuffixedMatches }'
    );
  });

  it.runIf(canRunWindowsPowerShellPackager)(
    'accepts the exact Visualizer LTSE version suffix and rejects other versions or ambiguity',
    () => {
      const result = spawnSync(
        'pwsh',
        [
          '-NoProfile',
          '-Command',
          `$configuredName = 'Visualizer LTSE'
$configuredVersion = '1.2.73.0'
$configuredVersionedName = "$configuredName $configuredVersion"
function Select-VersionSuffixed([object[]]$Applications) {
  return @($Applications | Where-Object {
    ([string]$_.DisplayName).Trim() -eq $configuredVersionedName -and
      [string]$_.DisplayVersion -eq $configuredVersion
  })
}
$oneMatch = Select-VersionSuffixed @(
  [pscustomobject]@{ DisplayName = 'Visualizer LTSE 1.2.73.0'; DisplayVersion = '1.2.73.0' },
  [pscustomobject]@{ DisplayName = 'Visualizer LTSE Helper'; DisplayVersion = '1.2.73.0' },
  [pscustomobject]@{ DisplayName = 'Visualizer LTSE 1.2.72.0'; DisplayVersion = '1.2.72.0' }
)
$wrongVersion = Select-VersionSuffixed @(
  [pscustomobject]@{ DisplayName = 'Visualizer LTSE 1.2.73.0'; DisplayVersion = '1.2.72.0' }
)
$ambiguous = Select-VersionSuffixed @(
  [pscustomobject]@{ DisplayName = 'Visualizer LTSE 1.2.73.0'; DisplayVersion = '1.2.73.0' },
  [pscustomobject]@{ DisplayName = 'Visualizer LTSE 1.2.73.0'; DisplayVersion = '1.2.73.0' }
)
[pscustomobject]@{ OneMatch = @($oneMatch).Count; WrongVersion = @($wrongVersion).Count; Ambiguous = @($ambiguous).Count } | ConvertTo-Json -Compress`,
        ],
        { encoding: 'utf8' }
      );

      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual({
        OneMatch: 1,
        WrongVersion: 0,
        Ambiguous: 2,
      });
    }
  );

  it('selects only one visible strict-name-prefix ARP entry with the exact requested version', () => {
    expect(packager).toContain('$versionAlignedPrefixMatches = @($changedApplications');
    expect(packager).toContain(
      "$candidateComparableName.StartsWith($configuredUninstallComparableName + '' '', [System.StringComparison]::OrdinalIgnoreCase)"
    );
    expect(packager).toContain(
      'if ($versionAlignedPrefixMatches.Count -eq 1) { $selectedApplications = $versionAlignedPrefixMatches }'
    );
    expect(packager.indexOf('$versionAlignedPrefixMatches')).toBeLessThan(
      packager.indexOf('$bundleCandidates')
    );
  });

  it.runIf(canRunWindowsPowerShellPackager)(
    'accepts the OpenOffice marketing-name suffix without accepting helpers, hidden entries, version drift, or ambiguity',
    () => {
      const result = spawnSync(
        'pwsh',
        [
          '-NoProfile',
          '-Command',
          `$configuredName = 'OpenOffice'
$configuredVersion = '4.116.9816'
function Select-VersionAlignedPrefix([object[]]$Applications) {
  return @($Applications | Where-Object {
    $systemComponentProperty = $_.PSObject.Properties['SystemComponent']
    $isVisibleApplication = -not $systemComponentProperty -or -not [bool]$systemComponentProperty.Value
    $candidateName = ([string]$_.DisplayName).Trim()
    $hasConfiguredNameBoundary = (
      $candidateName.StartsWith($configuredName + ' ', [System.StringComparison]::OrdinalIgnoreCase) -or
      $candidateName.StartsWith($configuredName + '(', [System.StringComparison]::OrdinalIgnoreCase)
    )
    $isVisibleApplication -and $hasConfiguredNameBoundary -and
      [string]$_.DisplayVersion -eq $configuredVersion
  })
}
$oneMatch = Select-VersionAlignedPrefix @(
  [pscustomobject]@{ DisplayName = 'OpenOffice 4.1.16'; DisplayVersion = '4.116.9816'; SystemComponent = 0 },
  [pscustomobject]@{ DisplayName = 'OpenOfficeConnector'; DisplayVersion = '4.116.9816'; SystemComponent = 0 },
  [pscustomobject]@{ DisplayName = 'Microsoft Visual C++ Runtime'; DisplayVersion = '4.116.9816'; SystemComponent = 0 },
  [pscustomobject]@{ DisplayName = 'OpenOffice Helper'; DisplayVersion = '4.116.9816'; SystemComponent = 1 },
  [pscustomobject]@{ DisplayName = 'OpenOffice 4.1.15'; DisplayVersion = '4.115.9815'; SystemComponent = 0 }
)
$wrongVersion = Select-VersionAlignedPrefix @(
  [pscustomobject]@{ DisplayName = 'OpenOffice 4.1.16'; DisplayVersion = '4.115.9815'; SystemComponent = 0 }
)
$ambiguous = Select-VersionAlignedPrefix @(
  [pscustomobject]@{ DisplayName = 'OpenOffice 4.1.16'; DisplayVersion = '4.116.9816'; SystemComponent = 0 },
  [pscustomobject]@{ DisplayName = 'OpenOffice (x86)'; DisplayVersion = '4.116.9816'; SystemComponent = 0 }
)
[pscustomobject]@{ OneMatch = @($oneMatch).Count; WrongVersion = @($wrongVersion).Count; Ambiguous = @($ambiguous).Count } | ConvertTo-Json -Compress`,
        ],
        { encoding: 'utf8' }
      );

      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual({
        OneMatch: 1,
        WrongVersion: 0,
        Ambiguous: 2,
      });
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'emits the version-aligned prefix capture for the OpenOffice Nullsoft-to-MSI lifecycle',
    () => {
      const generated = generateRegistryUninstallPackage(
        'nullsoft',
        'Apache OpenOffice',
        [],
        {},
        [],
        'Apache.OpenOffice',
        'OpenOffice',
        '4.116.9816',
        'REGISTRY_UNINSTALL:OpenOffice',
        '/S /GUILEVEL=qn /PARAM1="/norestart"'
      );

      expect(generated).toContain("$configuredUninstallDisplayName = 'OpenOffice'");
      expect(generated).toContain('$versionAlignedPrefixMatches = @($changedApplications');
      expect(generated).toContain(
        'if ($versionAlignedPrefixMatches.Count -eq 1) { $selectedApplications = $versionAlignedPrefixMatches }'
      );
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'emits version-suffixed capture and uninstall fallback for Visualizer LTSE',
    () => {
      const generated = generateRegistryUninstallPackage(
        'zip',
        'Visualizer LTSE',
        [],
        {},
        [],
        'IPEVO.VisualizerLTSE',
        'Visualizer LTSE',
        '1.2.73.0'
      );

      expect(generated).toContain('$configuredUninstallVersionedName = if (');
      expect(generated).toContain('$versionSuffixedMatches = @($changedApplications');
      expect(generated).toContain('$configuredVersionedAppName = if (');
      expect(generated).toContain(
        "Get-ADTApplication -Name $configuredVersionedAppName -NameMatch 'Exact'"
      );
    },
    30_000
  );

  it('limits locale-aware ARP matching to one observed localized product entry', () => {
    expect(packager).toContain('$configuredUninstallLocaleHint');
    expect(packager).toContain('$configuredUninstallLocaleAgnosticName');
    expect(packager).toContain('$localeAgnosticMatches = @($changedApplications');
    expect(packager).toContain(
      'if ($localeAgnosticMatches.Count -eq 1) { $selectedApplications = $localeAgnosticMatches }'
    );
    expect(packager.indexOf('$localeAgnosticMatches')).toBeLessThan(
      packager.indexOf('$bundleCandidates')
    );
  });

  it.runIf(canRunWindowsPowerShellPackager)(
    'emits the locale hint for a language-specific package and valid PowerShell',
    () => {
      const generated = generateRegistryUninstallPackage(
        'inno',
        'Mozilla Firefox (Deutsch)',
        [],
        {},
        [],
        'Mozilla.Firefox.de',
        'Mozilla Firefox (en-US)'
      );

      expect(generated).toContain("$configuredUninstallLocaleHint = 'de'");
      expect(generated).toContain('$localeAgnosticMatches = @($changedApplications');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'normalizes a manifest publisher prefix while preserving ambiguous matches',
    () => {
      const result = spawnSync(
        'pwsh',
        [
          '-NoProfile',
          '-Command',
          `function ConvertTo-ComparableName([string]$Name) {
  return (($Name -replace '(?i)(?<![A-Za-z0-9])(x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)(?![A-Za-z0-9])', '' -replace '\\(\\s*\\)', '' -replace '\\(\\s+', '(' -replace '\\s+\\)', ')' -replace '\\s{2,}', ' ')).Trim()
}
function Remove-PublisherPrefix([string]$Name, [string]$Publisher) {
  return ($Name -replace ('(?i)^' + [regex]::Escape($Publisher) + '(?:\\s+|[._-]+)'), '').Trim()
}
$configured = Remove-PublisherPrefix (ConvertTo-ComparableName 'Microsoft SQL Server Management Studio 22') 'Microsoft'
$oneMatch = @('SQL Server Management Studio 22', 'Microsoft Visual Studio Installer') | Where-Object {
  (Remove-PublisherPrefix (ConvertTo-ComparableName $_) 'Microsoft') -eq $configured
}
$ambiguous = @('SQL Server Management Studio 22', 'Microsoft SQL Server Management Studio 22') | Where-Object {
  (Remove-PublisherPrefix (ConvertTo-ComparableName $_) 'Microsoft') -eq $configured
}
[pscustomobject]@{ OneMatch = @($oneMatch).Count; Ambiguous = @($ambiguous).Count } | ConvertTo-Json -Compress`,
        ],
        { encoding: 'utf8' }
      );

      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual({ OneMatch: 1, Ambiguous: 2 });
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'normalizes Firefox architecture metadata while leaving helper entries distinct',
    () => {
      const result = spawnSync(
        'pwsh',
        [
          '-NoProfile',
          '-Command',
          `function ConvertTo-ComparableName([string]$Name) {
  return (($Name -replace '(?i)(?<![A-Za-z0-9])(x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)(?![A-Za-z0-9])', '' -replace '\\(\\s*\\)', '' -replace '\\(\\s+', '(' -replace '\\s+\\)', ')' -replace '\\s{2,}', ' ')).Trim()
}
[pscustomobject]@{
  Configured = ConvertTo-ComparableName 'Mozilla Firefox (en-US)'
  Product = ConvertTo-ComparableName 'Mozilla Firefox (x64 en-US)'
  Helper = ConvertTo-ComparableName 'Mozilla Maintenance Service'
} | ConvertTo-Json -Compress`,
        ],
        { encoding: 'utf8' }
      );

      expect(result.status).toBe(0);
      const names = JSON.parse(result.stdout.trim()) as {
        Configured: string;
        Product: string;
        Helper: string;
      };
      expect(names.Product).toBe(names.Configured);
      expect(names.Helper).not.toBe(names.Configured);
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'matches a single requested locale while preserving ambiguity',
    () => {
      const result = spawnSync(
        'pwsh',
        [
          '-NoProfile',
          '-Command',
          `$localeHint = 'de'
$configuredName = 'Mozilla Firefox (en-US)'
$configuredPattern = '\\(\\s*(?:(?:x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)\\s+)?[a-z]{2,3}(?:-[A-Z]{2})?\\s*\\)$'
$configuredBase = if ($configuredName -cmatch $configuredPattern) { ($configuredName -creplace $configuredPattern, '').Trim() } else { $null }
$candidatePattern = '\\(\\s*(?:(?:x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)\\s+)?' + [regex]::Escape($localeHint) + '\\s*\\)$'
function Select-Localized([string[]]$Names) {
  return @($Names | Where-Object {
    if ($_ -cnotmatch $candidatePattern) { return $false }
    (($_ -creplace $candidatePattern, '').Trim()) -eq $configuredBase
  })
}
$oneMatch = Select-Localized @('Mozilla Firefox (x64 de)', 'Mozilla Maintenance Service', 'Microsoft Edge')
$ambiguous = Select-Localized @('Mozilla Firefox (x64 de)', 'Mozilla Firefox (x86 de)', 'Mozilla Maintenance Service')
[pscustomobject]@{ OneMatch = @($oneMatch).Count; Ambiguous = @($ambiguous).Count } | ConvertTo-Json -Compress`,
        ],
        { encoding: 'utf8' }
      );

      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual({ OneMatch: 1, Ambiguous: 2 });
    }
  );

  it('promotes a concrete MSI/WiX uninstall command to exact registry identity handling', () => {
    expect(packager).toContain(
      "$installerTypeLower -in @('msi', 'wix') -and $uninstallCmd -match"
    );
    expect(packager).toContain('$registryUninstallProductCode = $Matches[1]');
    expect(packager).toContain('$registryUninstallDisplayName = $DisplayName');
    expect(packager).toContain('$registryUninstallDisplayNameEscaped = ConvertTo-PSSingleQuotedContent $registryUninstallDisplayName');
  });

  it.runIf(canRunWindowsPowerShellPackager)('emits apostrophe-safe registry identity strings', () => {
    const generated = generateRegistryUninstallPackage('inno', "Contoso O'Brien Agent");

    expect(generated).toContain("$configuredUninstallDisplayName = 'Contoso O''Brien Agent'");
    expect(generated).toContain("$appName = 'Contoso O''Brien Agent'");
    expect(generated).not.toContain("Contoso O''''Brien Agent");
  });

  it('never sends an ambiguous display-name result set to a vendor uninstaller', () => {
    expect(packager).toContain("Get-ADTApplication -Name $appName -NameMatch ''Exact''");
    expect(packager).toContain('if ($installedApps.Count -ne 1)');
    expect(packager).toContain('$registeredApplication = $installedApps[0]');
    expect(packager).toContain(
      '$registeredUninstallRegistryKey = [string]$registeredApplication.PSChildName'
    );
    expect(packager).not.toContain(
      'Uninstall-ADTApplication -InstalledApplication $installedApp -SuccessExitCodes'
    );
  });

  it('launches a registered vendor uninstaller outside the application directory', () => {
    expect(packager).toContain(
      '$registeredUninstallWorkingDirectory = $adtSession.DirSupportFiles'
    );
    expect(packager).toContain(
      '$registeredUninstallWorkingDirectory = $adtSession.DirFiles'
    );
    expect(packager).not.toContain(
      '$registeredUninstallWorkingDirectory = Split-Path -Parent $registeredUninstallFile'
    );
  });

  it('keeps registered PowerShell script uninstallers bounded in both customer packagers', () => {
    for (const source of [packager, hostedPackager]) {
      expect(source).toContain('$isRegisteredPowerShellHost');
      expect(source).toContain('$powerShellFileSwitchIndexes.Count -ne 1');
      expect(source).toContain('[string]$registeredApplication.InstallLocation');
      expect(source).toContain('[Uri]::TryCreate($registeredPowerShellScript');
      expect(source).toContain('$registeredPowerShellScriptUri.IsFile');
      expect(source).toContain('[StringComparison]::OrdinalIgnoreCase');
      expect(source.replaceAll('\\\\', '\\')).toContain(
        'System32\\WindowsPowerShell\\v1.0\\powershell.exe'
      );
      expect(source).toContain(
        'The registered PowerShell uninstall command contains an unsupported host switch'
      );
      expect(source).not.toContain('Get-Command powershell');
      expect(source).not.toContain('[IO.Path]::IsPathFullyQualified');
    }
  });

  it.runIf(canRunWindowsPowerShellPackager)(
    'emits a parseable exact PowerShell -File uninstall contract',
    () => {
      const generated = generateRegistryUninstallPackage('exe', 'Namma Agent');

      expect(generated).toContain(
        "$isRegisteredPowerShellHost = $registeredUninstallLeaf -in @('powershell', 'powershell.exe')"
      );
      expect(generated).toContain(
        "$registeredUninstallFile = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'"
      );
      expect(generated).toContain(
        '$registeredPowerShellScript.StartsWith('
      );
      expect(generated).toContain(
        'The registered PowerShell uninstall script is outside the captured install location.'
      );
    }
  );

  it('never captures an unrelated background ARP change as the installed product', () => {
    expect(packager).not.toContain(
      'if ($selectedApplications.Count -eq 0 -and $changedApplications.Count -eq 1)'
    );
    expect(packager).not.toContain(
      '$selectedApplications = @($changedApplications[0])'
    );
    expect(packager).toContain(
      'if ($selectedApplications.Count -eq 0 -and -not $configuredUninstallProductCode -and $configuredUninstallPublisherName)'
    );
    expect(packager).toContain(
      '[string]$_.Publisher -eq $configuredUninstallPublisherName'
    );
  });

  it.runIf(canRunWindowsPowerShellPackager)('selects the WireSock SDK wrapper from the actual failed registry delta', () => {
    const config = applyApplicationPackagingAdapter('NTKERNEL.WireSockVPNClientCLI', DEFAULT_PSADT_CONFIG);
    const generated = generateRegistryUninstallPackage('exe', 'WireSock Secure Connect CLI', [], config, [],
      'NTKERNEL.WireSockVPNClientCLI', 'WireSock Secure Connect CLI', '3.6.1',
      'REGISTRY_UNINSTALL:WireSock Secure Connect CLI', '/S /NCRC');
    const identity = generated.split('\n').find(line => line.includes('$configuredUninstallDisplayName ='));
    const selection = generated.split('\n').find(line => line.includes('$selectedApplications = @($changedApplications | Where-Object { [string]$_.DisplayName -eq'));
    const visible = generated.match(/\$visiblePrimaryMatches = @\(\$selectedApplications \| Where-Object \{[\s\S]*?if \(\$visiblePrimaryMatches.Count -eq 1\) \{ \$selectedApplications = \$visiblePrimaryMatches \}/)?.[0];
    expect(identity).toContain("'WireSock Secure Connect SDK'");
    expect(selection).toBeDefined();
    expect(visible).toBeDefined();
    const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
${identity}
$wrapper = [pscustomobject]@{ PSChildName = '{2D8B4476-9926-4D30-A5FC-C0F369BBDD9C}'; DisplayName = 'WireSock Secure Connect SDK'; SystemComponent = $false }
$hidden = [pscustomobject]@{ PSChildName = '{CE9DCD95-C063-448F-8C04-5558F212BCD2}'; DisplayName = 'WireSock Secure Connect SDK'; SystemComponent = $true }
$driver = [pscustomobject]@{ DisplayName = 'WireSock Kernel Drivers'; SystemComponent = $true }
$edge = [pscustomobject]@{ DisplayName = 'Microsoft Edge'; SystemComponent = $false }
$changedApplications = @($wrapper, $hidden, $driver, $edge)
${selection}
${visible}
if (@($selectedApplications).Count -ne 1 -or $selectedApplications[0].PSChildName -ne $wrapper.PSChildName) { throw 'Wrong identity captured' }
$changedApplications = @($edge, $driver)
${selection}
${visible}
if (@($selectedApplications).Count -ne 0) { throw 'Unrelated identity selected' }
$changedApplications = @($wrapper, $wrapper, $hidden)
${selection}
${visible}
if (@($selectedApplications).Count -le 1) { throw 'Ambiguity accepted' }
`], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(generated).toContain("$appName = 'WireSock Secure Connect SDK'");
    expect(generated).toContain('$_.PSChildName -eq $capturedUninstallKey');
  }, 30_000);

  it('keeps visible-primary ARP selection opt-in, identity-bounded, and fail-closed', () => {
    expect(packager).toContain(
      "-Name 'reviewedPreferVisiblePrimaryUninstallRegistration'"
    );
    expect(packager).toContain(
      '$visiblePrimaryMatches = @($selectedApplications | Where-Object {'
    );
    expect(packager).toContain(
      'if ($visiblePrimaryMatches.Count -eq 1) { $selectedApplications = $visiblePrimaryMatches }'
    );
    expect(packager).toContain(
      '$visiblePrimaryMatches = @($installedApps | Where-Object {'
    );
    expect(packager).toContain(
      'if ($visiblePrimaryMatches.Count -eq 1) { $installedApps = $visiblePrimaryMatches }'
    );
    expect(packager.indexOf('$visiblePrimaryMatches = @($selectedApplications')).toBeLessThan(
      packager.indexOf("'    if ($selectedApplications.Count -eq 1) {'")
    );
    expect(packager.indexOf('$visiblePrimaryMatches = @($installedApps')).toBeLessThan(
      packager.indexOf('if ($installedApps.Count -ne 1)')
    );
  });

  it('keeps replaced-key recovery opt-in, exact-name and publisher bound, and fail-closed', () => {
    expect(packager).toContain(
      "-Name 'reviewedRecoverCapturedUninstallByExactIdentity'"
    );
    expect(packager).toContain(
      "Get-ADTApplication -Name $capturedUninstallName -NameMatch ''Exact''"
    );
    expect(packager).toContain(
      '[string]::Equals([string]$_.Publisher, $recoveryUninstallPublisher, [System.StringComparison]::OrdinalIgnoreCase)'
    );
    expect(packager).toContain(
      'if ($capturedIdentityMatches.Count -eq 1) {'
    );
    expect(packager).toContain('refusing ambiguous recovery');
  });

  it.runIf(canRunWindowsPowerShellPackager)(
    'uses a reviewed renamed ARP identity instead of a stale transitional MSI ProductCode',
    () => {
      const generated = generateRegistryUninstallPackage(
        'msi',
        'Poly Lens',
        [],
        { reviewedRegistryUninstallDisplayName: 'Poly Studio' },
        [],
        'Poly.PolyLens'
      );

      expect(generated).toContain("$configuredUninstallProductCode = ''");
      expect(generated).toContain("$configuredUninstallDisplayName = 'Poly Studio'");
      expect(generated).toContain("$appName = 'Poly Studio'");
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'uses Jamovi current installer registered identity instead of its stale catalog name',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Jamovi Desktop',
        [],
        { reviewedRegistryUninstallDisplayName: 'jamovi' },
        [],
        'Jamovi.Desktop.Current'
      );

      expect(generated).toContain("$configuredUninstallDisplayName = 'jamovi'");
      expect(generated).toContain("$appName = 'jamovi'");
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'uses the observed QTTabBar nested-MSI ARP identity instead of its short catalog name',
    () => {
      const generated = generateRegistryUninstallPackage(
        'zip',
        'QTTabBar',
        [],
        { reviewedRegistryUninstallDisplayName: 'QTTabBar 1.5.6.1 Beta(2024)' },
        [],
        'indiff.QTTabBar'
      );

      expect(generated).toContain(
        "$configuredUninstallDisplayName = 'QTTabBar 1.5.6.1 Beta(2024)'"
      );
      expect(generated).toContain("$appName = 'QTTabBar 1.5.6.1 Beta(2024)'");
      expect(generated).toContain(
        'if ($selectedApplications.Count -eq 1) { break }'
      );
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'writes UTF-8 BOM scripts when process and PowerShell locations differ',
    () => {
      const displayName = '班级优化大师';
      const generated = generateRegistryUninstallPackage(
        'nullsoft',
        displayName,
        [],
        {},
        [],
        'Seewo.EasiCare',
        displayName,
        '2.1.0.1428',
        `REGISTRY_UNINSTALL:${displayName}`,
        '/S',
        'machine',
        '',
        '',
        (packageDirectory) => {
          const scriptBytes = readFileSync(
            join(packageDirectory, 'Invoke-AppDeployToolkit.ps1')
          );
          expect(Array.from(scriptBytes.subarray(0, 3))).toEqual([
            0xef,
            0xbb,
            0xbf,
          ]);
        },
        true
      );

      expect(generated).toContain(
        `$configuredUninstallDisplayName = '${displayName}'`
      );
      expect(generated).toContain(`$appName = '${displayName}'`);
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'appends IrfanView\'s documented silent switch to its captured ARP command',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'IrfanView',
        [],
        { reviewedUninstallArguments: ['/silent'] },
        [],
        'IrfanSkiljan.IrfanView'
      );

      expect(generated).toContain("$reviewedUninstallArguments = @('/silent')");
      expect(generated).toContain(
        '$registeredUninstallArguments += $reviewedArgument'
      );
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'emits the reviewed visible-primary selector only when enabled',
    () => {
      const enabled = generateRegistryUninstallPackage(
        'exe',
        'Surfshark',
        [],
        { reviewedPreferVisiblePrimaryUninstallRegistration: true },
        [],
        'Surfshark.Surfshark'
      );
      const disabled = generateRegistryUninstallPackage('exe');

      expect(enabled).toContain(
        '$visiblePrimaryMatches = @($selectedApplications | Where-Object {'
      );
      expect(enabled).toContain(
        '$visiblePrimaryMatches = @($installedApps | Where-Object {'
      );
      expect(disabled).not.toContain('$visiblePrimaryMatches');
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'emits exact captured-identity recovery only when the reviewed adapter enables it',
    () => {
      const enabled = generateRegistryUninstallPackage(
        'exe',
        'iFun Screenshot',
        [],
        { reviewedRecoverCapturedUninstallByExactIdentity: true },
        [],
        'IObit.iFunScreenshot',
        'iFun Screenshot',
        '1.2.0.526',
        'REGISTRY_UNINSTALL_KEY:iFun Screenshot_is1:iFun Screenshot'
      );
      const disabled = generateRegistryUninstallPackage('exe');

      expect(enabled).toContain(
        '$capturedUninstallName = [string]$markerValues.UninstallDisplayName'
      );
      expect(enabled).toContain(
        '$capturedUninstallPublisher = [string]$markerValues.UninstallPublisher'
      );
      expect(enabled).toContain(
        '$capturedUninstallPublisher = [string]$selectedApplications[0].Publisher'
      );
      expect(enabled).toContain(
        "-Name 'UninstallPublisher' -Value $capturedUninstallPublisher"
      );
      expect(enabled).toContain("$expectedUninstallPublisher = 'IntuneGet'");
      expect(enabled).toContain(
        '$recoveryUninstallPublisher = if (-not [string]::IsNullOrWhiteSpace($capturedUninstallPublisher))'
      );
      expect(enabled).toContain('$capturedIdentityMatches = @(');
      expect(enabled).toContain(
        '[string]::Equals([string]$_.Publisher, $recoveryUninstallPublisher, [System.StringComparison]::OrdinalIgnoreCase)'
      );
      expect(enabled).toContain(
        'if ($capturedIdentityMatches.Count -eq 1) {'
      );
      expect(disabled).not.toContain('$capturedIdentityMatches');
    },
    30_000
  );

  it('logs bounded ARP identity metadata before rejecting an ambiguous install delta', () => {
    expect(packager).toContain(
      '@($changedApplications | Select-Object -First 20)'
    );
    expect(packager).toContain('foreach ($ambiguousApplication in $diagnosticApplications)');
    expect(packager).toContain('ARP delta diagnostics truncated after');
    expect(packager).toContain(
      'Ambiguous vendor uninstall candidate: name=[$($ambiguousApplication.DisplayName)]; publisher=[$($ambiguousApplication.Publisher)]; version=[$($ambiguousApplication.DisplayVersion)]; key=[$($ambiguousApplication.PSChildName)]; windowsInstaller=[$([bool]$ambiguousApplication.WindowsInstaller)]; systemComponent=[$ambiguousSystemComponent]; uninstallLeaf=[$ambiguousUninstallLeaf].'
    );
    expect(packager).toContain(
      'throw "Could not select one vendor uninstall entry. The installer changed $($changedApplications.Count) entries and $($selectedApplications.Count) matched the configured identity."'
    );
    expect(packager).toContain(
      'throw "Could not find one unambiguous vendor uninstall registry entry for [$appName]. Found $($installedApps.Count); refusing broad removal."'
    );
    expect(packager).toContain(
      "-Severity ''Warning'' -Source ''Uninstall-ADTDeployment''"
    );
  });

  it('prefers a registered Burn helper and keeps the packaged fallback for disposable caches', () => {
    expect(packager).toContain("if ($registeredInstallerTypeLower -eq 'burn')");
    expect(packager).toContain(
      '$capturedMsiProductCode = if ($registeredApplication.WindowsInstaller -and $registeredApplication.ProductCode)'
    );
    expect(packager).toContain(
      "$registeredUninstallLeaf -in @(''msiexec'', ''msiexec.exe'') -and [string]$registeredApplication.PSChildName -match"
    );
    expect(packager).toContain(
      'The exact GUID key plus an MsiExec command is still an authoritative MSI identity.'
    );
    expect(packager).toContain(
      'The Burn-labeled package registered Windows Installer product [$capturedMsiProductCode]; executing its exact MSI uninstall.'
    );
    expect(packager).toContain(
      "Start-ADTMsiProcess -Action ''Uninstall'' -ProductCode $capturedMsiProductCode"
    );
    expect(packager).toContain(
      '[string[]]$registeredUninstallArguments = @($registeredApplication."$($registeredUninstallProperty)ArgumentList" | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) })'
    );
    expect(packager).toContain(
      "foreach ($requiredBurnArgument in @(''/uninstall'', ''/quiet'', ''/norestart''))"
    );
    expect(packager).toContain(
      "$normalizedRequiredBurnArgument = $requiredBurnArgument -replace ''^[/-]+'', ''''"
    );
    expect(packager).toContain(
      "$registeredUninstallArguments += $requiredBurnArgument"
    );
    expect(packager).not.toContain(
      "if ($registeredUninstallArguments.Count -eq 0) {"
    );
    expect(packager).toContain(
      "`$bundledUninstaller = Join-Path `$adtSession.DirFiles '$installerFileNameSingleQuoteEscaped'"
    );
    expect(packager).toContain(
      '$registeredUninstallFile = [string]$registeredApplication."$($registeredUninstallProperty)FilePath"'
    );
    expect(packager).toContain('$burnUninstaller = $registeredUninstallFile');
    expect(packager).toContain('$burnUninstaller = $bundledUninstaller');
    expect(packager).toContain(
      'Start-ADTProcess -FilePath $burnUninstaller -ArgumentList $registeredUninstallArguments -WorkingDirectory $burnUninstallWorkingDirectory'
    );
    expect(packager).toContain('-WindowStyle Hidden -WaitForMsiExec -NoWait -PassThru');
    expect(packager).toContain(
      '$bundleCandidates = @($changedApplications | Where-Object {'
    );
    expect(packager).toContain(
      '$bundleCandidates = @($selectedApplications | Where-Object {'
    );
    expect(packager).toContain(
      '$isVisibleApplication -and -not $_.WindowsInstaller'
    );
  });

  it.runIf(canRunWindowsPowerShellPackager)('generates Python with the existing packaged Burn fallback and exact registration completion', () => {
    const app = CURATED_APPS.find(app => app.id === 'python-314')!;
    const input = curatedWorkflowInput(buildCuratedCartItem(app, releaseFixture(app, '3.14.8')));
    const generated = generateRegistryUninstallPackage(
      input.installerType as 'burn', input.displayName, [], JSON.parse(input.psadtConfig!), [],
      input.wingetId, app.name, input.version, input.uninstallCommand, input.silentSwitches,
    );
    expect(generated).toContain('The registered Burn uninstaller is unavailable; using the hash-verified packaged bundle');
    expect(generated).toContain('$burnUninstaller = $bundledUninstaller');
    expect(generated).toContain('Start-ADTProcess -FilePath $burnUninstaller');
    expect(generated).toContain('Waiting for Burn uninstall registration [$registeredUninstallRegistryKey] to be removed.');
    expect(generated).not.toContain('The registered vendor uninstaller was not found:');
  }, 30_000);

  it.runIf(canRunWindowsPowerShellPackager)(
    'narrows an ambiguous executable-wrapper display-name match to the single top-level entry',
    () => {
      for (const installerType of ['burn', 'exe']) {
        const generated = generateRegistryUninstallPackage(installerType, 'Wrapped App');

        expect(generated).toContain('if ($selectedApplications.Count -gt 1)');
        expect(generated).toContain(
          '$bundleCandidates = @($selectedApplications | Where-Object {'
        );
        expect(generated).toContain('$isVisibleApplication -and -not $_.WindowsInstaller');
        expect(generated.indexOf('if ($selectedApplications.Count -gt 1)')).toBeLessThan(
          generated.indexOf('if ($selectedApplications.Count -eq 1) { break }')
        );
        expect(generated).toContain(
          '$topLevelWrapperMatches = @($installedApps | Where-Object {'
        );
        expect(generated).toContain(
          'if ($topLevelWrapperMatches.Count -eq 1) { $installedApps = $topLevelWrapperMatches }'
        );
      }
    }
  );

  it('uses the effective registered engine for archived executable-wrapper disambiguation', () => {
    expect(packager).toContain(
      "if ($registeredInstallerTypeLower -in @('burn', 'exe'))"
    );
    expect(packager).toContain(
      "if ($registeredInstallerTypeLower -eq 'burn')"
    );
    expect(packager).not.toContain(
      "if ($originalInstallerType -in @('burn', 'exe'))"
    );
    expect(hostedPackager).toContain(
      "if ($selectedApplications.Count -gt 1 -and '${psSingleQuotedContent(registeredInstallerType)}' -in @('burn', 'exe'))"
    );
    expect(hostedPackager).toContain(
      "if ($installedApps.Count -gt 1 -and '${psSingleQuotedContent(registeredInstallerType)}' -in @('burn', 'exe'))"
    );
    expect(hostedPackager).toContain(
      "if (registeredInstallerType === 'burn')"
    );
  });

  it.runIf(canRunWindowsPowerShellPackager)(
    'does not emit executable-wrapper duplicate-entry narrowing for native installer packages',
    () => {
      const generated = generateRegistryUninstallPackage('inno', 'Example App');

      expect(generated).not.toContain(
        'A top-level executable wrapper and its chained MSI can intentionally share the same ARP display name.'
      );
      expect(generated).not.toContain('$topLevelWrapperMatches');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'does not leak generator-only installer type state into generated scripts',
    () => {
      const innoGenerated = generateRegistryUninstallPackage('inno');
      const burnGenerated = generateRegistryUninstallPackage('burn');

      expect(innoGenerated).not.toContain('$originalInstallerType');
      expect(burnGenerated).not.toContain('$originalInstallerType');
      expect(burnGenerated).toContain(
        '[string]$_.Publisher -eq $configuredUninstallPublisherName'
      );
      expect(burnGenerated).toContain('$isVisibleApplication -and -not $_.WindowsInstaller');
      expect(burnGenerated).toContain(
        'A top-level executable wrapper and its chained MSI can intentionally share the same ARP display name.'
      );
    }
  );

  it('never emits the generator-only installer type variable as a quoted script line', () => {
    expect(packager).not.toMatch(/^\s*'.*\$originalInstallerType.*'\s*$/m);
  });

  it('verifies registry installers by their captured vendor identity', () => {
    expect(packager).toContain(
      '@(Get-ADTApplication -FilterScript { $_.PSChildName -eq $capturedUninstallKey } -ErrorAction SilentlyContinue)'
    );
    expect(packager).toContain(
      'Post-install verification passed for captured vendor identity'
    );
  });

  it('executes the exact vendor-documented command for Vivaldi silent removal', () => {
    expect(packager).toContain(
      "$registeredArgumentText -match ''(?i)(^|\\s)--vivaldi(\\s|$)''"
    );
    expect(packager).toContain('$isVivaldiUninstall = $true');
    expect(packager).toContain(
      "$registeredUninstallArguments = @(''--uninstall'', ''--vivaldi'', ''--force-uninstall'')"
    );
    expect(packager).toContain(
      'Preserve the vendor-documented Vivaldi command while using the same registry-aware'
    );
  });

  it('uses the Adobe Creative Cloud desktop client unattended removal contract', () => {
    const registeredPathAssignment = packager.indexOf(
      '$registeredUninstallFile = [string]$registeredApplication.'
    );
    const adobeSignatureCheck = packager.indexOf(
      "$isAdobeCreativeCloudUninstall = (Split-Path -Leaf $registeredUninstallFile) -ieq ''Creative Cloud Uninstaller.exe''"
    );
    expect(registeredPathAssignment).toBeGreaterThan(-1);
    expect(adobeSignatureCheck).toBeGreaterThan(registeredPathAssignment);
    expect(packager).toContain(
      "$isAdobeCreativeCloudUninstall = (Split-Path -Leaf $registeredUninstallFile) -ieq ''Creative Cloud Uninstaller.exe''"
    );
    expect(packager).toContain(
      "$registeredUninstallArguments = @(''-u'', ''--silent'')"
    );
    expect(packager).toContain(
      'never forward the install-only --mode=stub value'
    );
  });

  it('adds the vendor-documented quiet switch to exact Autodesk ODIS uninstall commands', () => {
    expect(packager).toContain(
      "$autodeskOdisInstaller = [Environment]::ExpandEnvironmentVariables(''%ProgramW6432%\\Autodesk\\AdODIS\\V1\\Installer.exe'')"
    );
    expect(packager).toContain(
      "$registeredArgumentText -match ''(?i)(^|\\s)-i\\s+uninstall(\\s|$)''"
    );
    expect(packager).toContain(
      "$registeredArgumentText -match ''(?i)(^|\\s)--trigger_point\\s+system(\\s|$)''"
    );
    expect(packager).toContain(
      "$registeredArgumentText -notmatch ''(?i)(^|\\s)(-q|--silent)(\\s|$)''"
    );
    expect(packager).toContain("$additionalUninstallArguments += ''-q''");
    expect(packager).toContain(
      'Using the verified Autodesk ODIS silent uninstall switch.'
    );
  });

  it('uses the PSADT v4.1 process lifecycle for install and uninstall', () => {
    expect(packager).toContain('AppProcessesToClose = $processesArrayStr');
    expect(packager).toContain(
      '-CloseProcesses $adtSession.AppProcessesToClose'
    );
    expect(packager).toContain(
      'Apply the PSADT v4.1 application process lifecycle before removal.'
    );
    expect(packager).not.toContain('$script:ProcessesToClose');

    const uninstallFunction = packager.indexOf("'function Uninstall-ADTDeployment'");
    const uninstallLifecycle = packager.indexOf(
      'if ($uninstallWelcomeCall)',
      uninstallFunction
    );
    expect(uninstallFunction).toBeGreaterThan(-1);
    expect(uninstallLifecycle).toBeGreaterThan(uninstallFunction);
  });

  it.runIf(canRunWindowsPowerShellPackager)(
    'emits the configured process lifecycle inside both generated functions',
    () => {
      const generated = generateRegistryUninstallPackage(
        'inno',
        'Lifecycle Contract App',
        [],
        {
          processesToClose: [
            { name: 'StreamDeck.exe', description: "Elgato's Stream Deck" },
          ],
          showClosePrompt: false,
        }
      );

      expect(generated).toContain(
        "AppProcessesToClose = @(\n    @{ Name = 'StreamDeck'; Description = 'Elgato''s Stream Deck' }\n)"
      );
      expect(
        generated.match(
          /Show-ADTInstallationWelcome -CloseProcesses \$adtSession\.AppProcessesToClose -Silent/g
        )
      ).toHaveLength(2);
      expect(generated.indexOf('Show-ADTInstallationWelcome')).toBeGreaterThan(
        generated.indexOf('function Install-ADTDeployment')
      );
      const uninstallFunction = generated.indexOf('function Uninstall-ADTDeployment');
      expect(generated.indexOf('Show-ADTInstallationWelcome', uninstallFunction)).toBeGreaterThan(
        uninstallFunction
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'keeps the reviewed MaxTo per-user installer observable and bounded',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'MaxTo',
        [],
        { reviewedInstallCompletionTimeoutMinutes: 15 },
        [],
        'Domino.MaxTo',
        'MaxTo',
        '3.0.1',
        'REGISTRY_UNINSTALL_KEY:MaxTo:MaxTo',
        '--silent',
        'user'
      );

      expect(generated).toContain(
        '$installDeadline = [DateTime]::UtcNow.AddMinutes(15)'
      );
      expect(generated).toContain(
        "Start-ADTProcess -FilePath $installerDest -ArgumentList '--silent' -UseShellExecute -WaitForMsiExec -NoWait -PassThru"
      );
      expect(generated).toContain(
        'Write-ADTLogEntry -Message "The reviewed per-user vendor installer is still working."'
      );
      expect(generated).toContain(
        '$installProcessExitCode = $installHandle.Task.GetAwaiter().GetResult().ExitCode'
      );
      expect(generated).toContain(
        "throw 'The reviewed per-user vendor installer did not complete within 15 minutes.'"
      );
      expect(generated).toContain('$installHandle.Process.Kill($true)');
      expect(generated).toContain('$installHandle.Process.WaitForExit()');
      expect(generated).toContain(
        'Remove-Item -Path $userTempDir -Recurse -Force -ErrorAction SilentlyContinue'
      );
      expect(generated).not.toContain(
        "Start-ADTProcess -FilePath $installerDest -ArgumentList '--silent' -UseShellExecute -WaitForMsiExec -Timeout"
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'keeps the reviewed Logitech G HUB bootstrapper observable and removes it silently',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Logitech G HUB',
        [],
        {
          processesToClose: [
            { name: 'lghub', description: 'Logitech G HUB' },
            { name: 'lghub_agent', description: 'Logitech G HUB Agent' },
            { name: 'lghub_updater', description: 'Logitech G HUB Updater' },
            {
              name: 'lghub_software_manager',
              description: 'Logitech G HUB Software Manager',
            },
          ],
          reviewedInstallCompletionTimeoutMinutes: 15,
          reviewedExactUninstall: {
            executablePath: '%ProgramFiles%\\LGHUB\\lghub_updater.exe',
            arguments: ['--uninstall', '--full'],
            completionTimeoutMinutes: 10,
          },
        },
        [],
        'Logitech.GHUB',
        'Logitech G HUB',
        '2026.4.919028',
        'REGISTRY_UNINSTALL:Logitech G HUB',
        '--silent'
      );

      expect(generated).toContain(
        "Start-ADTProcess -FilePath $installerPath -ArgumentList '--silent' -WindowStyle Hidden -WaitForMsiExec -NoWait -PassThru"
      );
      expect(generated).not.toContain('-ArgumentList $installerArgumentList');
      expect(generated).toContain(
        'Write-ADTLogEntry -Message "The reviewed vendor installer is still working."'
      );
      expect(generated).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramFiles%\\LGHUB\\lghub_updater.exe')"
      );
      expect(generated).toContain(
        "$registeredUninstallArguments = @('--uninstall', '--full')"
      );
      expect(generated).toContain('$effectiveUninstallCompletionTimeoutMinutes = if ($useReviewedExactUninstall) { 10 }');
      expect(generated).toContain("@{ Name = 'lghub'; Description = 'Logitech G HUB' }");
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'keeps a reviewed Webroot MSI custom action observable and bounded',
    () => {
      const generated = generateRegistryUninstallPackage(
        'msi',
        'Webroot SecureAnywhere',
        [],
        {
          reviewedInstallArguments: ['CMDLINE=SME,quiet'],
          reviewedInstallCompletionTimeoutMinutes: 30,
        },
        [],
        'Webroot.SecureAnywhere',
        'Webroot SecureAnywhere',
        '9.0.45.63',
        'REGISTRY_UNINSTALL:Webroot SecureAnywhere',
        '/qn /norestart ALLUSERS=1'
      );

      expect(generated).toContain(
        '$installDeadline = [DateTime]::UtcNow.AddMinutes(30)'
      );
      expect(generated).toContain(
        "$msiInstallerPath = Join-Path $adtSession.DirFiles 'setup.exe'"
      );
      expect(generated).toContain(
        '$msiArgumentList = \'/i "{0}" REBOOT=ReallySuppress /QN\' -f $msiInstallerPath'
      );
      expect(generated).toContain(
        "$msiAdditionalArgumentList = '/norestart ALLUSERS=1 CMDLINE=SME,quiet'"
      );
      expect(generated).toContain(
        '$msiArgumentList = "$msiArgumentList /L*V `"$msiLogPath`""'
      );
      expect(generated).toContain(
        '$installHandle = Start-ADTProcess -FilePath "$env:SystemRoot\\System32\\msiexec.exe" -ArgumentList $msiArgumentList -WorkingDirectory $adtSession.DirFiles -WindowStyle Hidden -WaitForMsiExec -NoWait -PassThru'
      );
      expect(generated).not.toMatch(/Start-ADTMsiProcess[^\r\n]*-NoWait/);
      expect(generated).toContain(
        'Write-ADTLogEntry -Message "The reviewed MSI installer is still working."'
      );
      expect(generated).toContain(
        '$installProcessExitCode = $installHandle.Task.GetAwaiter().GetResult().ExitCode'
      );
      expect(generated).toContain(
        "throw 'The reviewed MSI installer did not complete within 30 minutes.'"
      );
      executeReviewedMsiInstallBlock(generated);
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'combines Egnyte update-on-boot with the managed MSI reboot suppression',
    () => {
      const generated = generateRegistryUninstallPackage(
        'msi',
        'Egnyte Desktop App',
        [],
        { reviewedInstallArguments: ['ED_UPDATE_ON_BOOT=1'] },
        [],
        'Egnyte.EgnyteDesktopApp',
        'Egnyte Desktop App',
        '4.5.1.201',
        'msiexec /x "{D205BFAE-B251-4EDF-B4DF-5ABF19F96B59}" /qn /norestart',
        '/quiet ALLUSERS=1'
      );

      expect(generated).toContain(
        "Start-ADTMsiProcess -Action 'Install' -FilePath 'setup.exe' -AdditionalArgumentList 'ALLUSERS=1 ED_UPDATE_ON_BOOT=1'"
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'keeps a reviewed nested FlashPrint bootstrapper observable',
    () => {
      const generated = generateRegistryUninstallPackage(
        'zip',
        'FlashPrint',
        [],
        { reviewedInstallCompletionTimeoutMinutes: 15 },
        [],
        'Flashforge.FlashPrint',
        'FlashPrint',
        '5.8.3',
        'REGISTRY_UNINSTALL:FlashPrint',
        '/exenoui /qb! REBOOT=ReallySuppress',
        'machine',
        'exe',
        'FlashPrint 5_5.8.3_x64.exe'
      );

      expect(generated).toContain(
        '$installDeadline = [DateTime]::UtcNow.AddMinutes(15)'
      );
      expect(generated).toContain(
        "Start-ADTProcess -FilePath $nestedInstallerPath -ArgumentList '/exenoui /qb! REBOOT=ReallySuppress' -WindowStyle Hidden -WaitForMsiExec -NoWait -PassThru"
      );
      expect(generated).toContain(
        'Write-ADTLogEntry -Message "The reviewed nested vendor installer is still working."'
      );
      expect(generated).toContain(
        '$installProcessExitCode = $installHandle.Task.GetAwaiter().GetResult().ExitCode'
      );
      expect(generated).not.toContain(
        "Start-ADTProcess -FilePath $nestedInstallerPath -ArgumentList '/exenoui /qb! REBOOT=ReallySuppress' -WindowStyle Hidden -WaitForMsiExec -Timeout"
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'packages Teradata vendor-documented silent archive removal for QA and customers',
    () => {
      const reviewedArchiveUninstall = {
        relativePath: 'TeradataODBC\\silent_uninstall.bat',
        arguments: ['ALL'],
        completionTimeoutMinutes: 15,
      };
      const generated = generateRegistryUninstallPackage(
        'zip',
        'Teradata ODBC Driver',
        [],
        { reviewedArchiveUninstall },
        [],
        'Teradata.TTUOdbc',
        'Teradata ODBC Driver',
        '20.00.38.00',
        'REGISTRY_UNINSTALL_PRODUCT:{F075B63A-C629-41F8-BA56-33D9940F2000}:Teradata ODBC Driver',
        '/silent ALLARGS="{F075B63A-C629-41F8-BA56-33D9940F2000} 20.00 "ALL" ODBC"',
        'machine',
        'exe',
        'TeradataODBC\\TTUSuiteSilent.exe',
        (packageDirectory) => {
          const helperPath = join(
            packageDirectory,
            'SupportFiles',
            'Invoke-IntuneGetReviewedArchiveUninstall.ps1'
          );
          const configPath = join(
            packageDirectory,
            'SupportFiles',
            'ReviewedArchiveUninstall.json'
          );
          expect(existsSync(helperPath)).toBe(true);
          expect(readFileSync(helperPath, 'utf8')).toBe(reviewedArchiveUninstallHelper);
          expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
            relativePath: reviewedArchiveUninstall.relativePath,
            arguments: reviewedArchiveUninstall.arguments,
          });
          expect(existsSync(join(packageDirectory, 'Files', 'setup.zip'))).toBe(true);
        }
      );

      expect(generated).toContain(
        "$reviewedArchiveUninstallScript = Join-Path $adtSession.DirSupportFiles 'Invoke-IntuneGetReviewedArchiveUninstall.ps1'"
      );
      expect(generated).toContain(
        "$reviewedArchivePath = Join-Path $adtSession.DirFiles 'setup.zip'"
      );
      expect(generated).toContain(
        "$registeredUninstallFile = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'"
      );
      expect(generated).toContain(
        "'-File', $reviewedArchiveUninstallScript, '-ArchivePath', $reviewedArchivePath"
      );
      expect(generated).toContain(
        '$effectiveUninstallCompletionTimeoutMinutes = if ($useReviewedExactUninstall) { 15 }'
      );
      expect(generated).toContain(
        '} elseif ($isRegisteredPowerShellHost -and -not $useReviewedExactUninstall) {'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'uses Wiris MathType official silent removal instead of the generic Nullsoft fallback',
    () => {
      const generated = generateRegistryUninstallPackage(
        'nullsoft',
        'MathType 7',
        [],
        {
          reviewedExactUninstall: {
            executablePath: '%ProgramFiles(x86)%\\MathType\\Setup.exe',
            arguments: ['-Q', '-R'],
            completionTimeoutMinutes: 5,
          },
        },
        [],
        'Wiris.MathType.7',
        'MathType 7',
        '7.12.2',
        'REGISTRY_UNINSTALL_KEY:DSMT7:MathType 7',
        '-Q'
      );

      expect(generated).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramFiles(x86)%\\MathType\\Setup.exe')"
      );
      expect(generated).toContain("$registeredUninstallArguments = @('-Q', '-R')");
      expect(generated).not.toContain("$registeredUninstallArguments = @('-R', '/S')");
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'emits the Simple Hydraulic Calculator raw NSIS command and bounded confirmation automation',
    () => {
      let embeddedAutomation: unknown;
      const generated = generateRegistryUninstallPackage(
        'nullsoft',
        'Simple Hydraulic Calculator',
        [],
        {
          reviewedExactUninstall: {
            executablePath:
              '%ProgramFiles(x86)%\\Igneus\\SHC\\shc2uninstall.exe',
            arguments: ['/S _?=%ProgramFiles(x86)%\\Igneus\\SHC'],
            completionTimeoutMinutes: 5,
          },
          reviewedUninstallWindowAutomation: {
            processName: 'shc2uninstall.exe',
            steps: [
              {
                windowText: 'Simple Hydraulic Calculator',
                buttonIndex: 1,
                timeoutSeconds: 60,
              },
            ],
          },
        },
        [],
        'Igneus.SimpleHydraulicCalculator',
        'Simple Hydraulic Calculator',
        '2.3.9',
        'REGISTRY_UNINSTALL_KEY:Simple Hydraulic Calculator:Simple Hydraulic Calculator',
        '/S',
        'machine',
        '',
        '',
        (packageDirectory) => {
          embeddedAutomation = JSON.parse(readFileSync(
            join(
              packageDirectory,
              'SupportFiles',
              'ReviewedUninstallWindowAutomation.json'
            ),
            'utf8'
          ));
        }
      );

      expect(generated).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramFiles(x86)%\\Igneus\\SHC\\shc2uninstall.exe')"
      );
      expect(generated).toContain(
        "$registeredUninstallArguments = @('/S _?=%ProgramFiles(x86)%\\Igneus\\SHC')"
      );
      expect(generated).not.toContain(
        "$registeredUninstallArguments = @('/S', '_?=%ProgramFiles(x86)%\\Igneus\\SHC')"
      );
      expect(generated).toContain(
        'Starting reviewed window automation for the exact vendor uninstaller.'
      );
      expect(embeddedAutomation).toEqual({
        processName: 'shc2uninstall.exe',
        steps: [
          {
            windowText: 'Simple Hydraulic Calculator',
            buttonIndex: 1,
            timeoutSeconds: 60,
          },
        ],
      });
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'uses Logi Bolt /silent instead of the generic Nullsoft /S fallback',
    () => {
      const generated = generateRegistryUninstallPackage(
        'nullsoft',
        'Logi Bolt',
        [],
        {
          reviewedExactUninstall: {
            executablePath: '%ProgramFiles%\\Logi\\LogiBolt\\LogiBoltUninstaller.exe',
            arguments: ['/silent'],
            completionTimeoutMinutes: 5,
          },
        },
        [],
        'Logitech.LogiBolt',
        'Logi Bolt',
        '1.2.6024.0',
        'REGISTRY_UNINSTALL_KEY:LogiBolt:Logi Bolt',
        '/silent'
      );

      expect(generated).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramFiles%\\Logi\\LogiBolt\\LogiBoltUninstaller.exe')"
      );
      expect(generated).toContain("$registeredUninstallArguments = @('/silent')");
      expect(generated).not.toContain("$registeredUninstallArguments = @('/S')");
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'replaces Logitech LGS interactive mode with its reviewed silent helper contract',
    () => {
      const generated = generateRegistryUninstallPackage(
        'nullsoft',
        'Logitech Gaming Software',
        [],
        {
          reviewedExactUninstall: {
            executablePath:
              '%ProgramFiles%\\Logitech Gaming Software\\uninstallhlpr.exe',
            arguments: [
              '/bitness=x64',
              '/silentmode=on',
              '/langid=ENU',
              '/downgrade=no',
              '/firstRun=yes',
              '/S',
            ],
            completionTimeoutMinutes: 5,
          },
        },
        [],
        'Logitech.LGS',
        'Logitech Gaming Software',
        '9.04.49',
        'REGISTRY_UNINSTALL_KEY:Logitech Gaming Software:Logitech Gaming Software',
        '/S'
      );

      expect(generated).toContain(
        "[Environment]::ExpandEnvironmentVariables('%ProgramFiles%\\Logitech Gaming Software\\uninstallhlpr.exe')"
      );
      expect(generated).toContain(
        "$registeredUninstallArguments = @('/bitness=x64', '/silentmode=on', '/langid=ENU', '/downgrade=no', '/firstRun=yes', '/S')"
      );
      expect(generated).not.toContain('/silentmode=off');
      expect(generated).toContain(
        'Waiting for vendor uninstall registration [$registeredUninstallRegistryKey] to be removed.'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'stops the reviewed Azure Monitor Agent service before MSI removal',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'Azure Monitor Agent',
        [],
        { reviewedUninstallServiceNames: ['AzureMonitorAgent'] },
        [],
        'Microsoft.AzureMonitorAgent',
        'Azure Monitor Agent',
        '1.44.0.0',
        'REGISTRY_UNINSTALL:Azure Monitor Agent',
        '/qn /norestart ALLUSERS=1'
      );
      const uninstallFunction = generated.slice(
        generated.indexOf('function Uninstall-ADTDeployment'),
        generated.indexOf('function Repair-ADTDeployment')
      );

      expect(uninstallFunction).toContain(
        "foreach ($reviewedServiceName in @('AzureMonitorAgent'))"
      );
      expect(uninstallFunction).toContain(
        'Stop-Service -Name $reviewedServiceName -Force -ErrorAction Stop'
      );
      expect(uninstallFunction.indexOf('Stop-Service')).toBeLessThan(
        uninstallFunction.indexOf('Executing MSI uninstall')
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'emits one valid force-countdown parameter set and never combines it with Silent',
    () => {
      const generated = generateRegistryUninstallPackage(
        'inno',
        'Deferral Contract App',
        [],
        {
          processesToClose: [{ name: 'Example', description: 'Example' }],
          showClosePrompt: false,
          allowDefer: true,
          deferTimes: 2,
          forceCloseProcessesCountdown: 45,
        }
      );

      expect(generated).toContain(
        'Show-ADTInstallationWelcome -CloseProcesses $adtSession.AppProcessesToClose -AllowDeferCloseProcesses -ForceCloseProcessesCountdown 45 -DeferTimes 2'
      );
      expect(generated).not.toContain(
        '-ForceCloseProcessesCountdown 45 -ForceCloseProcessesCountdown'
      );
      expect(generated).not.toContain(
        '-Silent -ForceCloseProcessesCountdown'
      );
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'fails packaging instead of dropping an unsafe process entry',
    () => {
      expect(() => generateRegistryUninstallPackage(
        'inno',
        'Unsafe Process Contract App',
        [],
        {
          processesToClose: [{ name: '..\\unsafe.exe', description: 'Unsafe' }],
        }
      )).toThrow('Invalid PSADT process name');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'treats zero defer days as no day-based limit for PSADT v4.1',
    () => {
      const generated = generateRegistryUninstallPackage(
        'inno',
        'Zero Defer Days Contract App',
        [],
        {
          processesToClose: [{ name: 'Example', description: 'Example' }],
          allowDefer: true,
          deferTimes: 3,
          deferDays: 0,
        }
      );

      expect(generated).toContain('-AllowDeferCloseProcesses');
      expect(generated).not.toContain('-DeferDays 0');

      const positive = generateRegistryUninstallPackage(
        'inno',
        'Positive Defer Days Contract App',
        [],
        { allowDefer: true, deferDays: 1.5 }
      );
      expect(positive).toContain('-DeferDays 1.5');

      expect(() => generateRegistryUninstallPackage(
        'inno',
        'Negative Defer Days Contract App',
        [],
        { allowDefer: true, deferDays: -1 }
      )).toThrow('deferDays must be a number from 0 through 3650');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'rejects non-object configs and string booleans before generation',
    () => {
      expect(() => generateRegistryUninstallPackage(
        'inno',
        'Array Config Contract App',
        [],
        [{ processesToClose: [] }]
      )).toThrow(/top-level PSADT_CONFIG[\s|]+value/);

      expect(() => generateRegistryUninstallPackage(
        'inno',
        'Boolean Config Contract App',
        [],
        { showClosePrompt: 'false' }
      )).toThrow('showClosePrompt must be a JSON boolean');
    }
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'rejects a malformed deferral deadline during packaging',
    () => {
      expect(() => generateRegistryUninstallPackage(
        'inno',
        'Deadline Contract App',
        [],
        { allowDefer: true, deferDeadline: 'next Tuesday' }
      )).toThrow('deferDeadline must be a valid ISO date');
    }
  );

  it('adds verified silent arguments when other vendors only register an interactive uninstall', () => {
    expect(packager).toContain("$registeredInstallerType -eq ''inno''");
    expect(packager).toContain("$registeredInstallerType -eq ''nullsoft''");
    expect(packager).toContain(
      '$registeredUninstallArguments += $additionalUninstallArguments'
    );
  });

  it('strengthens weak Inno quiet uninstall registrations in both customer packagers', () => {
    for (const source of [packager, hostedPackager]) {
      const normalizedSource = source.replaceAll("''", "'");
      expect(normalizedSource).toContain(
        "Where-Object { [string]$_ -notmatch '^(?i:/SILENT)$' }"
      );
      expect(normalizedSource).toContain("'/VERYSILENT'");
      expect(normalizedSource).toContain("'/SUPPRESSMSGBOXES'");
      expect(normalizedSource).toContain("'/NORESTART'");
      expect(normalizedSource).toContain("'/SP-'");
      expect(normalizedSource).toContain(
        '$registeredUninstallArguments += $additionalUninstallArguments'
      );
    }
  });

  it('carries the effective nested installer engine into uninstall normalization', () => {
    expect(packager).toContain("$registeredInstallerTypeLower = if ($installerTypeLower -eq 'zip'");
    expect(packager).toContain("`$registeredInstallerType = '$(ConvertTo-PSSingleQuotedContent $registeredInstallerTypeLower)'");
    expect(hostedPackager).toContain("const registeredInstallerType = installerType === 'zip'");
    expect(hostedPackager).toContain("'${psSingleQuotedContent(registeredInstallerType)}' -eq 'inno'");
  });

  it('monitors exact registry removal for both quiet and fallback EXE uninstall commands', () => {
    expect(packager).toContain(
      "$registeredUninstallProperty = if ($hasQuietUninstall) { ''QuietUninstallString'' } else { ''UninstallString'' }"
    );
    expect(packager).toContain(
      '$uninstallHandle = Start-ADTProcess @uninstallProcessParameters'
    );
    expect(packager).toContain(
      'if ($registeredUninstallArguments.Count -gt 0) {'
    );
    expect(packager).toContain('$uninstallCompletionTimeoutMinutes = 5');
    expect(packager).toContain(
      '$uninstallDeadline = [DateTime]::UtcNow.AddMinutes($uninstallCompletionTimeoutMinutes)'
    );
    expect(packager).toContain('Waiting for vendor uninstall registration');
    expect(packager).toContain('$uninstallHandle.Task.IsCompleted');
    expect(packager).toContain('$uninstallHandle.Task.GetAwaiter().GetResult().ExitCode');
    expect(packager).toContain("$isRegisteredMsiExec = $registeredUninstallLeaf -in @(''msiexec'', ''msiexec.exe'')");
    expect(packager).toContain("$registeredUninstallFile = Join-Path $env:SystemRoot ''System32\\msiexec.exe''");
    expect(packager).toContain(
      'continuing to wait for exact registration [$registeredUninstallRegistryKey] because a child process may still be working'
    );
    for (const source of [packager, hostedPackager]) {
      expect(source).toContain(
        'The vendor uninstaller returned reboot-required exit code [$uninstallProcessExitCode]; the exact registration remains pending reboot.'
      );
    }
    expect(packager).not.toContain('TotalSeconds -ge 15');
  });

  it('keeps the reviewed MSI helper guard identical in both customer packagers', () => {
    for (const source of [packager, hostedPackager]) {
      expect(source).toContain('reviewedUninstallProcessGuard');
      expect(source).toContain('Get-CimInstance -ClassName Win32_Process');
      expect(source).toContain('CreationDate.ToUniversalTime()');
      expect(source).toContain('reviewedGuardCreationLookbackSeconds');
      expect(source).toContain(
        '[DateTime]::UtcNow.AddSeconds(-$reviewedGuardCreationLookbackSeconds)'
      );
      expect(source).toContain('Stop-Process -Id $current.ProcessId -Force');
      expect(source).toContain('Ended the reviewed vendor uninstall helper after its grace period.');
    }
  });

  it('uses the same registry-aware completion rule for selected Burn uninstallers', () => {
    expect(packager).toContain(
      'Start-ADTProcess -FilePath $burnUninstaller -ArgumentList $registeredUninstallArguments'
    );
    expect(packager).toContain(
      'Waiting for Burn uninstall registration [$registeredUninstallRegistryKey] to be removed.'
    );
    expect(packager).toContain(
      'The captured Burn/MSI uninstall command did not remove registration [$registeredUninstallRegistryKey] before the completion deadline.'
    );
    expect(packager).toContain(
      'The Burn uninstaller requested a reboot with exit code [$uninstallProcessExitCode].'
    );
    for (const source of [packager, hostedPackager]) {
      expect(source).toContain(
        'The Burn uninstaller returned reboot-required exit code [$uninstallProcessExitCode]; the exact registration remains pending reboot.'
      );
    }
  });

  it('reuses only independently safe manifest switches for uninstall', () => {
    expect(packager).toContain('Never forward install-only values');
    expect(packager).toContain('--mode=stub');
    expect(packager).toContain('$safeManifestUninstallArguments');
    expect(packager).toContain('/verysilent');
    expect(packager).toContain("-split '\\s+'");
    expect(packager).toContain("(Split-Path -Leaf $registeredUninstallFile) -ine ''msiexec.exe''");
    expect(packager).not.toContain('|--silent|-s)$');
  });

  it('rebuilds misregistered msiexec commands as exact quiet product-code removal', () => {
    expect(packager).toContain("$isRegisteredMsiExec = $registeredUninstallLeaf -in @(''msiexec'', ''msiexec.exe'')");
    expect(packager).toContain('$registeredMsiProductCode');
    expect(packager).toContain(
      "$registeredUninstallArguments = @(''/x'', $registeredMsiProductCode, ''/qn'', ''/norestart'')"
    );
    expect(packager).toContain(
      'refusing to reuse install or repair arguments'
    );
    expect(packager).toContain(
      "(?:^|\\s)[/-](?:x|i)\\s*(\\{[A-F0-9]{8}"
    );
    const registryIdentityCheck = packager.indexOf(
      "$registeredUninstallRegistryKey -match ''(?i)^\\{[A-F0-9]"
    );
    const actionBoundArgumentCheck = packager.indexOf(
      "(?:^|\\s)[/-](?:x|i)\\s*(\\{[A-F0-9]"
    );
    expect(registryIdentityCheck).toBeGreaterThan(-1);
    expect(actionBoundArgumentCheck).toBeGreaterThan(registryIdentityCheck);
  });

  it('accepts leaf-only registered uninstall executables before exact command parsing', () => {
    expect(packager).toContain(
      '$registeredUninstallParentPath = Split-Path -Parent $registeredUninstallFile'
    );
    expect(packager).toContain(
      '$registeredUninstallParentLeaf = if ([string]::IsNullOrWhiteSpace($registeredUninstallParentPath)) {'
    );
    expect(packager).toContain("Split-Path -Leaf $registeredUninstallParentPath");
    expect(packager).not.toContain(
      'Split-Path -Leaf (Split-Path -Parent $registeredUninstallFile)'
    );
  });

  it('preserves reboot requests observed from asynchronous uninstallers', () => {
    expect(packager).toContain(
      '$script:UninstallRebootExitCode = 3010'
    );
    expect(packager).toContain(
      'Close-ADTSession -ExitCode $script:UninstallRebootExitCode'
    );
    expect(packager).toContain('Close-ADTSession -ExitCode 3010');
  });

  it('still fails closed when asynchronous registry removal never completes', () => {
    expect(packager).toContain('foreach ($verificationAttempt in 1..5)');
    expect(packager).toContain(
      'throw "The vendor uninstall command did not remove registration [$registeredUninstallRegistryKey] before the completion deadline."'
    );
  });

  it('uses a captured MSI product code instead of an executable uninstall string', () => {
    expect(packager).toContain(
      "Get-MsiPropertyValue -Path $env:INSTALLER_PATH -Property 'ProductCode'"
    );
    expect(packager).toContain('[void]$view.Execute()');
    expect(packager).toContain('try { [void]$view.Close() } catch { }');
    expect(packager).toContain(
      "$msiProductCode = [string](Get-MsiPropertyValue -Path $env:INSTALLER_PATH -Property 'ProductCode')"
    );
    expect(packager).toContain("if ($fileExtension -eq '.msi') {");
    expect(packager).not.toContain(
      "$fileExtension -eq '.msi' -and ($useRegistryUninstall -or $uninstallCmd -eq 'MSI_UNINSTALL_IDENTITY_REQUIRED')"
    );
    expect(packager).toContain(
      'Using MSI database product code for registry identity'
    );
    expect(packager).toContain(
      '$capturedMsiProductCode = if ($registeredApplication.WindowsInstaller -and $registeredApplication.ProductCode)'
    );
    expect(packager).not.toContain("$capturedMsiProductCode = if ($registeredInstallerType -in @(''msi'', ''wix'')");
    expect(packager).toContain(
      "Start-ADTMsiProcess -Action ''Uninstall'' -ProductCode $capturedMsiProductCode"
    );
    expect(packager).toContain(
      'foreach ($verificationAttempt in 1..5)'
    );
    expect(packager).toContain(
      'if ($verificationAttempt -lt 5) { Start-Sleep -Seconds 2 }'
    );
  });

  it.runIf(canRunWindowsPowerShellPackager)(
    'bypasses empty registered EXE paths when an exact MSI product code is available',
    () => {
      const generated = generateRegistryUninstallPackage(
        'exe',
        'MSI Empty Path Contract',
        [],
        {},
        [],
        'IntuneGet.MsiEmptyPathContract',
        'MSI Empty Path Contract',
        '1.0.0',
        'REGISTRY_UNINSTALL_PRODUCT:{8D48EC0B-C512-43E6-BA0E-3876353DF7C2}:MSI Empty Path Contract'
      );
      const uninstallStart = generated.indexOf('function Uninstall-ADTDeployment');
      const uninstallEnd = generated.indexOf('function Repair-ADTDeployment', uninstallStart);
      const uninstall = generated.slice(uninstallStart, uninstallEnd);
      const exactMsiBranch = uninstall.indexOf('if ($capturedMsiProductCode) {');
      const registeredExeParsing = uninstall.indexOf(
        '$registeredUninstallProperty = if ($hasQuietUninstall)'
      );

      expect(exactMsiBranch).toBeGreaterThan(-1);
      expect(registeredExeParsing).toBeGreaterThan(exactMsiBranch);
      expect(uninstall.slice(exactMsiBranch, registeredExeParsing)).toContain(
        "Start-ADTMsiProcess -Action 'Uninstall' -ProductCode $capturedMsiProductCode"
      );
      expect(uninstall.slice(exactMsiBranch, registeredExeParsing)).not.toContain(
        'Split-Path'
      );

      const hostedExeParsing = hostedPackager.indexOf(
        "$registeredUninstallProperty = if ($hasQuietUninstall) { 'QuietUninstallString' } else { 'UninstallString' }"
      );
      const hostedMsiBranch = hostedPackager.lastIndexOf(
        'if ($capturedMsiProductCode) {',
        hostedExeParsing
      );
      expect(hostedMsiBranch).toBeGreaterThan(-1);
      expect(hostedExeParsing).toBeGreaterThan(hostedMsiBranch);
      expect(hostedPackager.slice(hostedMsiBranch, hostedExeParsing)).not.toContain(
        'Split-Path'
      );
    },
    30_000
  );

  it('keeps non-MSI fallback visible, non-WindowsInstaller, and fail-closed', () => {
    expect(packager).toContain(
      "$allowContainsFallback = '$(ConvertTo-PSSingleQuotedContent $registeredInstallerTypeLower)' -notin @('msi', 'wix')"
    );
    expect(packager).toContain(
      "$systemComponentProperty = $_.PSObject.Properties[''SystemComponent'']"
    );
    expect(packager).toContain(
      '$isVisibleApplication -and -not $_.WindowsInstaller'
    );
  });

  it('repairs missing MSI identities and rejects unresolved MSI or unsafe MSIX identities', () => {
    expect(packager).toContain("if ($fileExtension -eq '.msi') {");
    expect(packager).toContain("$uninstallCmd -eq 'MSI_UNINSTALL_IDENTITY_REQUIRED'");
    expect(packager).toContain(
      'The MSI database did not expose a valid ProductCode; refusing ambiguous detection or removal.'
    );
    const repairIndex = packager.indexOf(
      "if ($fileExtension -eq '.msi'"
    );
    const repairedRegistryBranchIndex = packager.indexOf(
      'if ($useRegistryUninstall) {',
      repairIndex
    );
    const unresolvedSentinelIndex = packager.indexOf(
      "elseif (-not $usePortableUninstall -and $uninstallCmd -eq 'MSI_UNINSTALL_IDENTITY_REQUIRED')",
      repairedRegistryBranchIndex
    );
    expect(repairIndex).toBeGreaterThan(-1);
    expect(repairedRegistryBranchIndex).toBeGreaterThan(repairIndex);
    expect(unresolvedSentinelIndex).toBeGreaterThan(repairedRegistryBranchIndex);
    expect(packager).toContain("$msixPackageName -cnotmatch '^[A-Za-z0-9.-]+\\z'");
    expect(packager).toContain("$usesAppxLifecycle = $installerTypeLower -in @('msix', 'appx') -or");
    expect(packager).toContain("$NestedInstallerType.Trim().ToLowerInvariant() -in @('msix', 'appx')");
    expect(packager).toContain('[string]::IsNullOrWhiteSpace($msixPackageName) -and');
    expect(packager).toContain('[string]::IsNullOrWhiteSpace($customUninstallCommand)');
  });
});

describe('PSADT nested archive contract', () => {
  it('rejects a nested path when its installer type was lost', () => {
    expect(packager).toContain(
      'Zip package declares a nested installer path but no nested installer type; refusing unsafe default execution.'
    );
  });

  it.runIf(canRunWindowsPowerShellPackager)(
    'provisions a nested AppX with its exact package identity',
    () => {
      const generated = generateRegistryUninstallPackage(
        'zip',
        'Microsoft .NET Native Runtime',
        [],
        {},
        [],
        'Microsoft.DotNet.Native.Runtime',
        'Microsoft .NET Native Runtime',
        '2.2.28604.0',
        'MSIX_UNINSTALL:Microsoft.NET.Native.Runtime.2.2',
        '',
        'machine',
        'msix',
        'Dependencies\\x64\\Microsoft.NET.Native.Runtime.2.2.appx'
      );

      verifyMsixProvisioning(generated);
      expect(generated).toContain('$msixPath = $nestedInstallerPath');
      expect(generated).toContain(
        "Add-AppxProvisionedPackage -Online -PackagePath $packagePath -SkipLicense"
      );
      expect(generated).toContain(
        "$packageName = 'Microsoft.NET.Native.Runtime.2.2'"
      );
      expect(generated).toContain(
        'Remove-AppxProvisionedPackage -Online -PackageName $provPackage.PackageName'
      );
      expect(generated).not.toContain(
        'Start-ADTProcess -FilePath $nestedInstallerPath'
      );
    },
    30_000
  );
});

describe('PSADT MSIX scope contract', () => {
  it.runIf(canRunWindowsPowerShellPackager)('provisions a direct MSIX for all supported client regions', () => {
    verifyMsixProvisioning(generateRegistryUninstallPackage(
      'msix', 'Contoso App', [], {}, [], 'Contoso.App', 'Contoso App', '1.0.0', 'MSIX_UNINSTALL:Contoso.App', ''
    ));
  }, 30_000);

  it('registers user-scoped packages in the current user context', () => {
    expect(packager).toContain('Add-AppxPackage -Path $msixPath -ForceApplicationShutdown');
    expect(packager).toContain('Get-AppxPackage -Name $packageName -ErrorAction SilentlyContinue');
    expect(packager).toContain('Remove-AppxPackage -Package $pkg.PackageFullName -ErrorAction Stop');
  });

  it('reserves online provisioning and all-user removal for machine scope', () => {
    expect(packager).toContain('Add-AppxProvisionedPackage -Online -PackagePath $packagePath');
    expect(packager).toContain('} -ArgumentList $msixPath');
    expect(packager).toContain('Wait-Job -Job $provisioningJob -Timeout 30');
    expect(packager).toContain('MSIX/APPX provisioning is still in progress');
    expect(packager).toContain('Receive-Job -Job $provisioningJob -ErrorAction Stop');
    expect(packager).toContain('Remove-AppxPackage -Package $pkg.PackageFullName -AllUsers');
    expect(packager).toContain(
      'Machine-scoped MSIX/APPX removal verification failed for exact package identity'
    );
    expect(packager).toContain('if ($IsUserScope)');
  });
});
// Reads every Start-ADTProcess call in Install-ADTDeployment through the
// PowerShell parser, so each asserted ArgumentList is the exact runtime value.
function installProcessCalls(generated: string): Array<{ FilePath: string; ArgumentList: string }> {
  // The packager writes a UTF-8 BOM; ParseInput expects text without it.
  const source = generated.charCodeAt(0) === 0xfeff ? generated.slice(1) : generated;
  const script = `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(source).toString('base64')}'))
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | ForEach-Object { $_.Message } | Out-String) }
$install = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Install-ADTDeployment' }, $true)
$calls = @($install.FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] -and $node.GetCommandName() -eq 'Start-ADTProcess' }, $true) | ForEach-Object {
  $elements = @($_.CommandElements)
  $values = @{}
  for ($index = 1; $index -lt $elements.Count - 1; $index++) {
    if ($elements[$index] -is [System.Management.Automation.Language.CommandParameterAst]) {
      $value = $elements[$index + 1]
      $values[$elements[$index].ParameterName] = if ($value -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $value.Value } else { $value.Extent.Text }
    }
  }
  [pscustomobject]@{ FilePath = [string]$values['FilePath']; ArgumentList = [string]$values['ArgumentList'] }
})
ConvertTo-Json -InputObject $calls -Compress`;
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
    '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'], { input: script, encoding: 'utf8', timeout: 30_000 });
  if (result.status !== 0) {
    throw new Error(`Could not read the generated install calls:\n${result.stdout}\n${result.stderr}`);
  }
  return JSON.parse(result.stdout.trim());
}

it.runIf(canRunWindowsPowerShellPackager)(
  'allows 55 minutes for per-user installs and keeps explicit EXE uninstalls at 15 minutes',
  () => {
    const generated = generateRegistryUninstallPackage(
      'exe', 'Timeout Contract App', [], {}, [],
      'Example.TimeoutContract', 'Timeout Contract App', '1.0.0',
      'uninstall.exe /quiet', '/quiet', 'user'
    );

    expect(generated).toContain(
      'Start-ADTProcess -FilePath $uninstallExe -ArgumentList $uninstallArgs -WindowStyle Hidden -WaitForMsiExec -Timeout (New-TimeSpan -Minutes 15) -TimeoutAction Stop'
    );
    expect(generated).toContain(
      "Start-ADTProcess -FilePath $installerDest -ArgumentList '/quiet' -UseShellExecute -WaitForMsiExec -Timeout (New-TimeSpan -Minutes 55) -TimeoutAction Stop"
    );
  },
  30_000
);

describe('PSADT install command override', () => {
  const generateWithInstallOverride = (
    installCommand: string,
    installerType: 'exe' | 'inno' = 'exe'
  ) => generateRegistryUninstallPackage(
    installerType, 'Java 8 Update 501', [], { installCommand }, [],
    'Oracle.JavaRuntimeEnvironment', 'Java 8 Update 501', '8.0.5010.8',
    'REGISTRY_UNINSTALL:Java 8 Update 501', '/s REBOOT=0 SPONSORS=0 AUTO_UPDATE=0'
  );

  it('encodes overrides for PowerShell and runs other commands through cmd.exe quote preservation', () => {
    expect(packager).toContain(
      '$customInstallCommandEscaped = [System.Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent('
    );
    expect(packager).toContain("-ArgumentList '/s /c `\"$customInstallCommandEscaped`\"'");
    expect(packager).toContain('-not $customInstallUsesPackagedInstaller');
    expect(packager).toContain(
      "[System.IO.Path]::GetExtension($installerFileName).ToLowerInvariant() -notin @('.msi', '.msix', '.msixbundle', '.appx', '.appxbundle', '.zip') -and"
    );
  });

  it.runIf(canRunWindowsPowerShellPackager)(
    'runs an override of the packaged installer natively with the edited arguments',
    () => {
      const generated = generateWithInstallOverride(
        '"setup.exe" /s REBOOT=0 SPONSORS=0 AUTO_UPDATE=0 REMOVEOUTOFDATEJRES=1'
      );

      expect(installProcessCalls(generated)).toEqual([{
        FilePath: '"$($adtSession.DirFiles)\\setup.exe"',
        ArgumentList: '/s REBOOT=0 SPONSORS=0 AUTO_UPDATE=0 REMOVEOUTOFDATEJRES=1',
      }]);
      expect(generated).toContain(
        "Start-ADTProcess -FilePath \"$($adtSession.DirFiles)\\setup.exe\" -ArgumentList '/s REBOOT=0 SPONSORS=0 AUTO_UPDATE=0 REMOVEOUTOFDATEJRES=1' -WindowStyle Hidden -WaitForMsiExec -Timeout (New-TimeSpan -Minutes 55) -TimeoutAction Stop"
      );
      expect(generated).not.toContain('Custom install command override');
      expect(generated).not.toContain('System32\\cmd.exe');
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'keeps quoted and apostrophe arguments exact for an unquoted, case-insensitive installer name',
    () => {
      const generated = generateWithInstallOverride(
        'SETUP.EXE /s INSTALLDIR="C:\\Program Files\\Contoso\'s Java"'
      );

      expect(installProcessCalls(generated)).toEqual([{
        FilePath: '"$($adtSession.DirFiles)\\setup.exe"',
        ArgumentList: '/s INSTALLDIR="C:\\Program Files\\Contoso\'s Java"',
      }]);
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'keeps Inno Setup handling for a native override',
    () => {
      const generated = generateWithInstallOverride('"setup.exe" /VERYSILENT /NORESTART', 'inno');

      expect(installProcessCalls(generated)).toEqual([{
        FilePath: '"$($adtSession.DirFiles)\\setup.exe"',
        ArgumentList: '/VERYSILENT /NORESTART /SP-',
      }]);
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'runs any other command verbatim through cmd.exe without stripping its quotes',
    () => {
      const generated = generateWithInstallOverride('"other.exe" /s "C:\\Data Files\\setup.cfg"');

      expect(installProcessCalls(generated)).toEqual([{
        FilePath: '"$env:SystemRoot\\System32\\cmd.exe"',
        ArgumentList: '/s /c ""other.exe" /s "C:\\Data Files\\setup.cfg""',
      }]);
      expect(installProcessCalls(generateWithInstallOverride('"setup.exe" /s && echo installed'))).toEqual([{
        FilePath: '"$env:SystemRoot\\System32\\cmd.exe"',
        ArgumentList: '/s /c ""setup.exe" /s && echo installed"',
      }]);
      expect(installProcessCalls(generateWithInstallOverride('"setup.exe" /s NAME=a^b'))).toEqual([{
        FilePath: '"$env:SystemRoot\\System32\\cmd.exe"',
        ArgumentList: '/s /c ""setup.exe" /s NAME=a^b"',
      }]);
      expect(installProcessCalls(generateWithInstallOverride('"setup.exe" /s /LOG="%CD%\\install.log"'))).toEqual([{
        FilePath: '"$env:SystemRoot\\System32\\cmd.exe"',
        ArgumentList: '/s /c ""setup.exe" /s /LOG="%CD%\\install.log""',
      }]);
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'encodes typographic single quotes so an override cannot leave its PowerShell string',
    () => {
      const leftQuote = String.fromCharCode(0x2018);
      const rightQuote = String.fromCharCode(0x2019);
      const override = `"setup.exe" /s NAME=${rightQuote}; Write-Host injected; ${leftQuote}`;
      const generated = generateWithInstallOverride(override);

      expect(installProcessCalls(generated)).toEqual([{
        FilePath: '"$env:SystemRoot\\System32\\cmd.exe"',
        ArgumentList: `/s /c "${override}"`,
      }]);
      expect(generated).not.toMatch(/^\s*Write-Host injected/m);
    },
    30_000
  );

  it.runIf(canRunWindowsPowerShellPackager)(
    'executes the cmd.exe override command line exactly as written',
    () => {
      const generated = generateWithInstallOverride('"probe one.cmd" "first value" second');
      const [call] = installProcessCalls(generated);
      const fixtureRoot = mkdtempSync(join(tmpdir(), 'intuneget-cmd-override-'));
      try {
        writeFileSync(join(fixtureRoot, 'probe one.cmd'), '@echo [%~1] [%~2]\r\n');
        // Model the Intune process environment, where cmd.exe resolves commands
        // from its working directory (the package Files directory).
        const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
          'Remove-Item Env:NoDefaultCurrentDirectoryInExePath -ErrorAction SilentlyContinue; $info = [Diagnostics.ProcessStartInfo]::new("$env:SystemRoot\\System32\\cmd.exe", $env:OVERRIDE_ARGUMENTS); $info.WorkingDirectory = $env:OVERRIDE_DIRECTORY; $info.UseShellExecute = $false; $info.RedirectStandardOutput = $true; $process = [Diagnostics.Process]::Start($info); $process.StandardOutput.ReadToEnd(); $process.WaitForExit(); exit $process.ExitCode',
        ], {
          encoding: 'utf8',
          env: {
            ...process.env,
            OVERRIDE_ARGUMENTS: call.ArgumentList,
            OVERRIDE_DIRECTORY: fixtureRoot,
          },
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.trim()).toBe('[first value] [second]');
      } finally {
        rmSync(fixtureRoot, { recursive: true, force: true });
      }
    },
    30_000
  );
});
describe('reviewed Burn arguments', () => {
  function generate(kind: 'hosted' | 'local', id: string, config: object) {
    if (kind === 'hosted') return generateRegistryUninstallPackage('burn', id, [], config, [], id);
    const processor = JobProcessor.prototype as unknown as {
      generateDeployScript(job: PackagingJob, name: string): string;
    };
    return processor.generateDeployScript({
      winget_id: id, display_name: id, publisher: 'Vendor', version: '1.0.0',
      architecture: 'x64', installer_type: 'burn', install_command: 'setup.exe /quiet',
      uninstall_command: `REGISTRY_UNINSTALL:${id}`, package_config: { psadtConfig: config },
    } as PackagingJob, 'setup.exe');
  }

  for (const kind of ['hosted', 'local'] as const) {
    const testGenerator = it.runIf(kind === 'local' || canRunWindowsPowerShellPackager);
    testGenerator('uses only the Okta switches for either bundle after MSI selection in ' + kind, () => {
      const id = 'Okta.OktaVerify';
      const config = applyApplicationPackagingAdapter(id, {
        ...DEFAULT_PSADT_CONFIG, reviewedUninstallArguments: ['/extra'],
      });
      const script = generate(kind, id, config);
      const bundle = script.slice(script.indexOf('if ($capturedMsiProductCode)'));
      expect(bundle).toMatch(/^if \(\$capturedMsiProductCode\)[\s\S]*?exact MSI uninstall\.[\s\S]*?} else \{[\s\S]*?The captured Burn bundle/);
      expect(bundle.match(/.*\$registeredUninstallArguments\s*\+?=.*/g)?.map(line => line.trim()))
        .toEqual(["[string[]]$registeredUninstallArguments = @('/uninstall', '/q')"]);
      expect(bundle).toMatch(/\$burnUninstaller = \$registeredUninstallFile[\s\S]*?} else \{\s*\$burnUninstaller = \$bundledUninstaller[\s\S]*?FilePath\s*(?:= )?\$burnUninstaller\s+-?ArgumentList\s*(?:= )?\$registeredUninstallArguments/);
      expect(bundle).toContain('UtcNow.AddMinutes(10)');
      expect(bundle).toContain('PSChildName -eq $registeredUninstallRegistryKey');
    });

    testGenerator('validates and quotes replacement arguments in ' + kind, () => {
      const render = (args: unknown) => generate(kind, 'Test.Bundle', { reviewedBurnUninstallArguments: args });
      expect(() => render([])).toThrow(/reviewedBurnUninstallArguments must be/);
      expect(() => render('/q')).toThrow(/reviewedBurnUninstallArguments must be/);
      expect(() => render(['bad\nargument'])).toThrow(/single-line/);
      expect(render(["vendor's", '/a', '/a'])).toContain("$registeredUninstallArguments = @('vendor''s', '/a', '/a')");
    }, 30000);
  }
});
