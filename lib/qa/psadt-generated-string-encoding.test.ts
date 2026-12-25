import { productCode, verifyUninstallScope } from './psadt-uninstall-scope.fixture';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { char, summarizePowerShell, type PowerShellAstSummary } from '@/lib/__tests__/powershell-ast-helper';

// Security hardening of generated PowerShell: every value the hosted packager
// embeds into Invoke-AppDeployToolkit.ps1 must parse back to exactly the
// configured value, and must never add AST nodes compared with a plain value.

const packagerPath = resolve(process.cwd(), '.github/scripts/Create-PSADTPackage.ps1');

const canRunHostedPackager =
  process.platform === 'win32' &&
  spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], { timeout: 30_000 }).status === 0;

// Windows PowerShell 5.1 (powershell.exe) runs Invoke-AppDeployToolkit.exe on
// customer devices and reads files without a byte order mark as ANSI.
// A PSModulePath inherited from pwsh 7 hides the Windows PowerShell 5.1
// modules, so the 5.1 child process builds its own default path.
const windowsPowerShellEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath')
);
const powershell51Available =
  process.platform === 'win32' &&
  spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], {
    encoding: 'utf8',
    env: windowsPowerShellEnv,
    timeout: 30_000,
  }).stdout?.trim() === '5';

const quotes = [0x27, 0x2018, 0x2019, 0x201a, 0x201b, 0x22, 0x201c, 0x201d, 0x201e].map(char).join('');
// One line with every quote variant, backtick escapes, subexpressions,
// variables and block comment delimiters.
const LINE = `q${quotes} tick\`t\`$ $(Get-Date) \${env:TEMP} $HOME <# c #>`;
// The same with line breaks and here-string terminators at the start of a line.
const MULTILINE = `${LINE}\n'@\n"@\nend`;
// Values whose validators reject quotes, path separators or control characters.
const withoutFileNameCharacters = (value: string) => value.replace(/[\x00-\x1F\x7F\\/:*?"<>|]/g, '');

type Variant = 'benign' | 'adversarial';

interface HostedScenario {
  installerType: string;
  installerFileName: string;
  displayName: string;
  publisher: string;
  version: string;
  wingetId: string;
  silentSwitches: string;
  uninstallCommand: string;
  installScope?: 'machine' | 'user';
  architecture?: string;
  nestedInstallerType?: string;
  nestedInstallerPath?: string;
  psadtConfig?: Record<string, unknown>;
  packageDependencies?: Array<Record<string, unknown>>;
}

interface HostedOutput {
  script: string;
  config: string;
  strings: string;
  /** The PSADT data files exactly as written to disk. */
  dataFileBytes: { config: Buffer; strings: Buffer };
  /** Everything the packager wrote to the job log. */
  log: string;
}

type HostedSourceFile = 'script' | 'config' | 'strings';

const PSD1_FIXTURES = {
  config: "@{\r\n    Toolkit = @{\r\n        CompanyName = 'PSAppDeployToolkit'\r\n    }\r\n}\r\n",
  strings: "@{\r\n    CloseAppsPrompt = @{\r\n        CustomMessage = ''\r\n    }\r\n}\r\n",
};

function runHostedPackager(scenario: HostedScenario): HostedOutput {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'intuneget-psadt-encoding-'));
  try {
    for (const directory of ['psadt/PSAppDeployToolkit', 'psadt/Config', 'psadt/Strings', 'psadt/Assets']) {
      mkdirSync(join(fixtureRoot, directory), { recursive: true });
    }
    writeFileSync(join(fixtureRoot, 'psadt/Config/Config.psd1'), PSD1_FIXTURES.config);
    writeFileSync(join(fixtureRoot, 'psadt/Strings/strings.psd1'), PSD1_FIXTURES.strings);
    writeFileSync(join(fixtureRoot, 'psadt/Invoke-AppDeployToolkit.exe'), 'fixture');
    writeFileSync(
      join(fixtureRoot, 'Send-Callback.ps1'),
      'function Send-Callback { param($Body, $CallbackUrl, $CallbackSecret) return $null }'
    );
    // The installer copied into the package keeps a plain name; the name that
    // is embedded into the script comes from INSTALLER_FILENAME.
    const installerPath = join(fixtureRoot, 'fixture-installer.bin');
    writeFileSync(installerPath, 'fixture');
    const dependencies = scenario.packageDependencies ?? [];
    const dependencyPath = join(fixtureRoot, 'dependencies');
    if (dependencies.length > 0) {
      mkdirSync(dependencyPath, { recursive: true });
      for (const dependency of dependencies) {
        writeFileSync(join(dependencyPath, String(dependency.fileName)), 'dependency-fixture');
      }
    }

    const result = spawnSync('pwsh', ['-NoProfile', '-File', packagerPath], {
      cwd: fixtureRoot,
      encoding: 'utf8',
      // spawnSync blocks the event loop, so the test timeout cannot stop a hung pwsh.
      timeout: 90_000,
      env: {
        ...process.env,
        GITHUB_WORKSPACE: fixtureRoot,
        INPUT_JOB_ID: 'encoding-test',
        INPUT_CALLBACK_URL: 'https://example.invalid/callback',
        INPUT_DISPLAY_NAME: scenario.displayName,
        INPUT_PUBLISHER: scenario.publisher,
        INPUT_VERSION: scenario.version,
        INPUT_WINGET_ID: scenario.wingetId,
        INPUT_INSTALLER_TYPE: scenario.installerType,
        INPUT_INSTALL_SCOPE: scenario.installScope ?? 'machine',
        INPUT_ARCHITECTURE: scenario.architecture ?? '',
        INPUT_NESTED_INSTALLER_TYPE: scenario.nestedInstallerType ?? '',
        INPUT_NESTED_INSTALLER_PATH: scenario.nestedInstallerPath ?? '',
        INPUT_SILENT_SWITCHES: scenario.silentSwitches,
        INPUT_INSTALLER_SUCCESS_CODES: '[]',
        INPUT_PACKAGE_DEPENDENCIES: JSON.stringify(dependencies),
        INPUT_UNINSTALL_COMMAND: scenario.uninstallCommand,
        INSTALLER_PATH: installerPath,
        INSTALLER_FILENAME: scenario.installerFileName,
        PSADT_CONFIG: JSON.stringify(scenario.psadtConfig ?? {}),
        ...(dependencies.length > 0 ? { DEPENDENCIES_PATH: dependencyPath } : {}),
      },
    });
    if (result.status !== 0) {
      throw new Error(`Packager fixture failed (${result.status}):\n${result.stdout}\n${result.stderr}`);
    }
    const read = (path: string) => readFileSync(join(fixtureRoot, 'package', path), 'utf8');
    return {
      script: read('Invoke-AppDeployToolkit.ps1'),
      config: read('Config/Config.psd1'),
      strings: read('Strings/strings.psd1'),
      dataFileBytes: {
        config: readFileSync(join(fixtureRoot, 'package', 'Config/Config.psd1')),
        strings: readFileSync(join(fixtureRoot, 'package', 'Strings/strings.psd1')),
      },
      log: `${result.stdout}${result.stderr}`,
    };
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

/**
 * Runs a scenario with plain values and with adversarial values, then checks
 * that the adversarial script parses, has the same AST shape and comment
 * count, and contains every expected string value exactly.
 */
function expectExactEmbedding(
  build: (value: (field: string, adversarial: string) => string, variant: Variant) => HostedScenario,
  expectedStrings: (variant: Variant) => string[],
  files: HostedSourceFile[] = ['script']
): void {
  const outputs = (['benign', 'adversarial'] as const).map((variant) =>
    runHostedPackager(build(
      (field, adversarial) => (variant === 'benign' ? `${field} plain` : `${field} ${adversarial}`),
      variant
    ))
  );
  const sources = outputs.flatMap((output) => files.map((file) => output[file]));
  const summaries = summarizePowerShell(sources);
  const benign = summaries.slice(0, files.length);
  const adversarial = summaries.slice(files.length);

  const allStrings = (summary: PowerShellAstSummary[]) => summary.flatMap((entry) => entry.strings);
  files.forEach((file, index) => {
    expect(benign[index].errors, file).toEqual([]);
    expect(adversarial[index].errors, file).toEqual([]);
    expect(adversarial[index].shape, file).toEqual(benign[index].shape);
    expect(adversarial[index].comments.length, file).toBe(benign[index].comments.length);
  });
  for (const expected of expectedStrings('benign')) {
    expect(allStrings(benign), JSON.stringify(expected)).toContain(expected);
  }
  for (const expected of expectedStrings('adversarial')) {
    expect(allStrings(adversarial), JSON.stringify(expected)).toContain(expected);
  }
}

const value = (variant: Variant, field: string, adversarial: string) =>
  variant === 'benign' ? `${field} plain` : `${field} ${adversarial}`;
const collapse = (text: string) => text.replace(/[\r\n]+/g, ' ').trim();

describe.runIf(canRunHostedPackager)('hosted PSADT pre-install removal', () => {
  const scenario: HostedScenario = {
    installerType: 'exe', installerFileName: 'setup.exe', displayName: 'Contoso App',
    publisher: 'Contoso', version: '2.0', wingetId: 'Contoso.App', architecture: 'x86',
    silentSwitches: '/S', uninstallCommand: 'REGISTRY_UNINSTALL:Contoso App',
  };
  const hash = (script: string) => createHash('sha256').update(script, 'utf8').digest('hex');
  const uninstallSection = (script: string) => {
    const start = script.indexOf('function Uninstall-ADTDeployment');
    const end = script.indexOf('function Repair-ADTDeployment', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    return script.slice(start, end);
  };

  it('keeps current-version skipping byte-identical to main unless explicitly enabled', () => {
    for (const flag of [undefined, false, 'true', 1]) {
      const { script } = runHostedPackager({ ...scenario, psadtConfig: { skipInstallIfCurrentVersionPresent: flag } });
      expect(hash(script)).toBe('655f515bc583689193885cec1d7f8a9f5b5c7dec1a733f236c94f57f4ee7ed62');
    }
  }, 120_000);

  it('scopes generated uninstall lookups and completion to the observed hive', () => {
    const generate = (installerType: string, uninstallCommand = scenario.uninstallCommand) =>
      runHostedPackager({ ...scenario, installerType, uninstallCommand, psadtConfig: {
        skipInstallIfCurrentVersionPresent: true, reviewedRecoverCapturedUninstallByExactIdentity: true,
      } }).script;
    verifyUninstallScope(generate('exe'), generate('burn'),
      generate('exe', `REGISTRY_UNINSTALL_PRODUCT:${productCode}:Contoso App`), true);
  }, 120_000);

  it('requires the full reviewed evidence even when skipping is enabled', () => {
    for (const evidence of [
      { reviewedMultiProductInstallDisplayNamePrefixes: ['Contoso'], reviewedMultiProductInstallMinimumCount: 2 },
      { reviewedRegistryInstallEvidence: { keyPath: 'HKLM:\\SOFTWARE\\Contoso', valueName: 'Ready', minimumDword: 1 },
        preserveVendorInstallationOnUninstall: true },
    ]) {
      const { script } = runHostedPackager({ ...scenario, psadtConfig: { skipInstallIfCurrentVersionPresent: true, ...evidence } });
      expect(script).not.toMatch(/skipInstall|UninstallRegistryHive/);
    }
  }, 120_000);

  it('checks current-version before UI and keeps the packaged marker and uninstall identity', () => {
    const install = (overrides: Partial<HostedScenario> = {}) => {
      const { script } = runHostedPackager({
        ...scenario, displayName: "O'Brien", publisher: "O'Corp", uninstallCommand: "REGISTRY_UNINSTALL:O'Brien",
        psadtConfig: {
          skipInstallIfCurrentVersionPresent: true, removeExistingInstall: true,
          showClosePrompt: true, processesToClose: [{ name: 'fixture' }],
        },
        ...overrides,
      });
      return script.slice(script.indexOf('function Install-ADTDeployment'), script.indexOf('function Uninstall-ADTDeployment'));
    };
    const code = '{12345678-1234-1234-1234-123456789ABC}';
    const input = String.raw`
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 1
function Get-ADTApplication {
    [CmdletBinding()] param($Name, $NameMatch, $ApplicationType, $ProductCode)
    if ($fail) { Write-Error 'lookup failed' }
    foreach ($entry in $entries) {
        if ($ProductCode) {
            if ($entry.PSChildName -eq $ProductCode) { $entry }
        } elseif ($NameMatch -eq 'Exact' -and $Name -eq $entry.DisplayName -and $ApplicationType -eq $entry.Kind) { $entry }
    }
}
function Write-ADTLogEntry { param($Message, $Source, $Severity) $logs.Add($Message) }
function Invoke-ADTAllUsersRegistryAction { param($ScriptBlock) @{ SID = 'fixture' } | ForEach-Object $ScriptBlock }
function Set-ADTRegistryKey {
    param($LiteralPath, $Name, $Value, $Type, $SID)
    $marker[$Name] = $Value
    $marker.Path = $LiteralPath
    $marker.SID = $SID
}
function Show-ADTInstallationWelcome { throw 'normal install' }
function Join-Path { throw 'normal install' }
function New-Entry($Version = '2.0', $Hive = 'LOCAL_MACHINE', $Name = "O'Brien", $Publisher = "O'Corp", $Key = 'vendor', $Kind = 'EXE') {
    [pscustomobject]@{ PSChildName = $Key; DisplayName = $Name; DisplayVersion = $Version; Publisher = $Publisher
        PSPath = "Microsoft.PowerShell.Core\Registry::HKEY_$Hive\SOFTWARE\Test"; Kind = $Kind; Is64BitApplication = $false }
}
function Test-Install($Entries, $Expected = $null, $Fail = $false, $User = $false, $Target = '2.0') {
    $adtSession = @{ AppVersion = $Target; DirFiles = 'fixture'; AppVendor = "O'Corp" }
    $marker = @{}
    $logs = [System.Collections.Generic.List[string]]::new()
    try { Install-ADTDeployment } catch {
        if (!$Expected -and $_.Exception.Message -eq 'normal install' -and !$marker.Count) { return }
        throw
    }
    $hive = if ($User) { 'HKCU' } else { 'HKLM' }
    if (!$Expected -or $marker.Version -ne $Target -or $marker.Path -notlike "$hive\*" -or
        $marker.UninstallRegistryHive -ne $(if ($User) { 'HKEY_CURRENT_USER' } else { 'HKEY_LOCAL_MACHINE' }) -or
        ($User -and $marker.SID -ne 'fixture') -or $marker.UninstallRegistryKey -ne $Expected.PSChildName -or
        $marker.UninstallDisplayName -ne $Expected.DisplayName -or $marker.UninstallPublisher -ne $Expected.Publisher -or
        !($logs -match 'skipp')) { throw "Unexpected skip result: $($marker | ConvertTo-Json) $logs" }
}
${install()}
$app = New-Entry
$userApp = New-Entry -Hive CURRENT_USER
Test-Install @($app, $userApp) $app
$x64 = New-Entry
$x64.Is64BitApplication = $true
Test-Install @($x64)

Test-Install @((New-Entry '3.0')) $app
Test-Install @((New-Entry '1.9'))
Test-Install @()
Test-Install @($app, $app)
Test-Install @((New-Entry 'unknown'))
Test-Install @((New-Entry 'unknown')) -Target 'unknown'
Test-Install @($app) -Fail $true
Test-Install @($userApp)
Test-Install @((New-Entry -Publisher 'Other'), (New-Entry -Kind MSI), (New-Entry -Name "O'Brien Pro"))
${install({ architecture: 'x64' })}
Test-Install @($app)
Test-Install @($x64) $x64
${install({ architecture: 'neutral' })}
Test-Install @($x64) $x64
Test-Install @($app) $app
${install({ installScope: 'user' })}
Test-Install @($app)
Test-Install @($userApp) $userApp -User $true
${install({ installerType: 'msi', uninstallCommand: 'REGISTRY_UNINSTALL_PRODUCT:' + code + ':Contoso' })}
$product = New-Entry -Name Renamed -Key '${code}' -Kind MSI
$product.Is64BitApplication = $true
Test-Install @($product) $product
Test-Install @((New-Entry -Name Contoso -Kind MSI))
'VERSION_CHECK_OK'
`;
    for (const shell of powershell51Available ? ['pwsh', 'powershell.exe'] : ['pwsh']) {
      const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
        '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'], {
        encoding: 'utf8', timeout: 30_000, input, env: windowsPowerShellEnv,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('VERSION_CHECK_OK');
    }
  }, 120_000);

  it('preserves the complete opt-out script and the opt-in uninstall section', () => {
    const disabled = runHostedPackager({ ...scenario, psadtConfig: { removeExistingInstall: false } }).script;
    const absent = runHostedPackager(scenario).script;
    const enabled = runHostedPackager({ ...scenario, psadtConfig: { removeExistingInstall: true } }).script;
    expect(disabled).toBe(absent);
    // Baseline generated by origin/main (5c1791265), including BOM and CRLF in the complete script.
    expect([hash(disabled), hash(uninstallSection(enabled))]).toEqual([
      '655f515bc583689193885cec1d7f8a9f5b5c7dec1a733f236c94f57f4ee7ed62',
      'b11017b4eec60d0198454f7cbcaccf25d2a8a06724813af3d896008f07e79f82',
    ]);
  }, 120_000);

  it('removes only one constrained match and continues when removal is skipped or fails', () => {
    const removal = (uninstallCommand: string) => {
      const { script } = runHostedPackager({
        ...scenario, uninstallCommand, psadtConfig: { removeExistingInstall: true },
      });
      const start = script.indexOf('    ## Remove any existing installation before installing');
      const end = script.indexOf('\r\n    }\r\n\r\n', start);
      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start);
      return script.slice(start, end + '\r\n    }'.length);
    };
    const byName = removal(scenario.uninstallCommand);
    const byProductCode = removal('REGISTRY_UNINSTALL_PRODUCT:{12345678-1234-1234-1234-123456789ABC}:Contoso App');
    expect(byName).not.toMatch(/Get-ADTApplication -Name 'Contoso App' -NameMatch 'Contains'/);
    expect(byName).not.toMatch(/Uninstall-ADTApplication .*SilentlyContinue/);
    expect(byName).toContain("Get-ADTApplication -Name $appName -NameMatch 'Exact'");
    expect(byName).toContain("Get-ADTApplication -Name $configuredVersionedAppName -NameMatch 'Exact'");
    expect(byName).toContain('if ($installedApps.Count -eq 1)');

    const input = String.raw`
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 1
$adtSession = @{ AppVersion = '2.0' }
function Get-ItemProperty { [CmdletBinding()] param($LiteralPath) @{ UninstallRegistryKey = $markerKey } }
function Get-ADTApplication {
    [CmdletBinding()] param($Name, $NameMatch, [scriptblock]$FilterScript)
    if ($FilterScript) { $entries | Where-Object -FilterScript $FilterScript }
    elseif ($NameMatch -eq 'Exact') { $entries | Where-Object DisplayName -eq $Name }
    else { $entries | Where-Object { $_.DisplayName.Contains($Name) } }
}
function Uninstall-ADTApplication {
    [CmdletBinding()] param($InstalledApplication)
    foreach ($application in $InstalledApplication) { $removed.Add($application.PSChildName) }
    if ($fail) { Write-Error 'fixture uninstall failure' }
}
function Write-ADTLogEntry { param($Message, $Severity, $Source) $logs.Add("$Severity|$Message") }
function New-Entry($Key, $Name = 'Contoso App', $Version = '1.0', $Publisher = 'Contoso', $Is64Bit = $false, $Hidden = $false, $Msi = $false) {
    [pscustomobject]@{
        PSChildName = $Key; DisplayName = $Name; DisplayVersion = $Version; Publisher = $Publisher
        Is64BitApplication = $Is64Bit; SystemComponent = $Hidden; WindowsInstaller = $Msi
    }
}
$nameMatcher = {
${byName}
}
$productCodeMatcher = {
${byProductCode}
}
function Test-Removal($Matcher, $Entries, $ExpectedKey, $ExpectedLog, $MarkerKey = '', $Fail = $false) {
    $removed = [System.Collections.Generic.List[string]]::new()
    $logs = [System.Collections.Generic.List[string]]::new()
    & $Matcher
    if (($removed -join ',') -ne $ExpectedKey) { throw "Expected [$ExpectedKey], removed [$removed]. Logs: [$logs]" }
    if (-not (($logs -join [Environment]::NewLine) -match $ExpectedLog)) { throw "Expected log [$ExpectedLog], got [$logs]" }
}
$exact = New-Entry 'exact'
$otherVendor = New-Entry 'other-vendor' -Publisher 'Other Vendor'
$otherArch = New-Entry 'other-arch' -Is64Bit $true
$versioned = New-Entry 'versioned' -Name 'Contoso App 2.0' -Version '2.0'
$bundle = New-Entry 'bundle' -Name 'Contoso App Suite'
$hidden = New-Entry 'hidden' -Name 'Contoso App Dependency' -Hidden $true
$msi = New-Entry 'msi' -Name 'Contoso App Component' -Msi $true
$productCode = '{12345678-1234-1234-1234-123456789ABC}'
$product = New-Entry $productCode -Name 'Renamed Product'
Test-Removal $nameMatcher @($otherVendor, $otherArch, $exact, $versioned) 'exact' 'Contoso App.*1\.0.*exact display name'
Test-Removal $nameMatcher @($otherVendor, $otherArch, $hidden, $msi) '' 'Warning\|.*0.*skipped'
Test-Removal $nameMatcher @($exact, (New-Entry 'second'), $versioned) '' 'Warning\|.*2.*skipped'
Test-Removal $nameMatcher @($versioned, $bundle) 'versioned' 'exact versioned name'
Test-Removal $nameMatcher @($versioned, $versioned, $bundle) '' 'Warning\|.*2.*skipped'
Test-Removal $nameMatcher @($hidden, $msi, $bundle) 'bundle' 'visible non-MSI contains'
Test-Removal $nameMatcher @($hidden, $bundle, (New-Entry 'second-bundle' -Name 'Contoso App Bundle')) '' 'Warning\|.*2.*skipped'
Test-Removal $productCodeMatcher @($product, $exact) $productCode 'manifest registry key'
Test-Removal $productCodeMatcher @($product, $bundle) 'bundle' 'captured uninstall key' -MarkerKey 'bundle'
Test-Removal $productCodeMatcher @($exact) '' 'Warning\|.*0.*skipped'
Test-Removal $nameMatcher @($exact) 'exact' 'Warning\|.*fixture uninstall failure' -Fail $true
'PRE_INSTALL_REMOVAL_OK'
`;
    for (const shell of powershell51Available ? ['pwsh', 'powershell.exe'] : ['pwsh']) {
      const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
        '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'], {
        encoding: 'utf8', timeout: 30_000, input, env: windowsPowerShellEnv,
      });
      expect(result.status, `${shell}: ${result.stderr || result.error?.message}`).toBe(0);
      expect(result.stdout).toContain('PRE_INSTALL_REMOVAL_OK');
    }
  }, 120_000);
});

// Execute only the emitted portable staging block, ending at its outer try AST.
// Registry registration and the rest of the deployment script never execute.
function executeHostedPortableArchive(script: string, shell: string) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'intuneget-portable-staging-'));
  const quote = (text: string) => text.replaceAll("'", "''");
  writeFileSync(join(root, 'generated.ps1'), script);
  try {
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', `
$ErrorActionPreference = 'Stop'
$fixtureRoot = '${quote(root)}'
$env:ProgramFiles = Join-Path $fixtureRoot 'program-files'
$source = Join-Path $fixtureRoot 'source'
$null = New-Item -ItemType Directory -Path $source,$env:ProgramFiles
$tools = New-Item -ItemType Directory -Path (Join-Path $source 'tools')
Set-Content -LiteralPath (Join-Path $tools.FullName 'tool.exe') -Value 'inert fixture, never executed'
$installerPath = Join-Path $fixtureRoot 'fixture.zip'
Compress-Archive -LiteralPath $tools.FullName -DestinationPath $installerPath
$text = Get-Content -LiteralPath (Join-Path $fixtureRoot 'generated.ps1') -Raw
$tokens = $null; $parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseInput($text,[ref]$tokens,[ref]$parseErrors)
if ($parseErrors.Count) { throw 'Generated portable script did not parse' }
$start = $text.IndexOf('# Safely stage every portable archive entry before replacing the installed app')
if ($start -lt 0) { throw 'Generated portable staging block missing' }
$outerTry = @($ast.FindAll({ param($node)
    $node -is [Management.Automation.Language.TryStatementAst] -and $node.Extent.StartOffset -gt $start
},$true) | Sort-Object { $_.Extent.StartOffset })[0]
if (-not $outerTry) { throw 'Generated portable staging try missing' }
$block = $text.Substring($start,$outerTry.Extent.EndOffset-$start)
function Write-ADTLogEntry { param($Message,$Severity,$Source) }
function Start-ADTProcess { throw 'Portable payload must never execute' }
& ([scriptblock]::Create($block))
$expected = Join-Path $env:ProgramFiles 'Portable Fixture\\tools\\tool.exe'
if (-not (Test-Path -LiteralPath $expected -PathType Leaf)) { throw 'Inert archive was not fully extracted' }
if ((Get-Content -LiteralPath $expected -Raw).Trim() -ne 'inert fixture, never executed') { throw 'Inert file changed' }
'SYNTHETIC_HOSTED_PORTABLE_OK'
`], { env: windowsPowerShellEnv, encoding: 'utf8', timeout: 30_000 });
    return result;
  } finally {
    const target = realpathSync(root);
    if (!target.startsWith(resolve(parent) + sep) || !target.split(sep).at(-1)?.startsWith('intuneget-portable-staging-')) {
      throw new Error('Unsafe portable staging fixture cleanup');
    }
    rmSync(target, { recursive: true, force: true });
  }
}

describe.runIf(canRunHostedPackager)('hosted nested portable metadata', () => {
  it.each([undefined, '', '   ', 'tools/tool.exe'])(
    'safely extracts an inert archive with nested path %s', (nestedInstallerPath) => {
      const generated = runHostedPackager({
        installerType: 'zip', installerFileName: 'fixture.zip', displayName: 'Portable Fixture',
        publisher: 'Synthetic', version: '1.0.0', wingetId: 'Example.Portable',
        silentSwitches: '', uninstallCommand: '', nestedInstallerType: 'portable', nestedInstallerPath,
      });
      // Execute first: the broken empty-path case must fail on the actual leaf check.
      for (const shell of powershell51Available ? ['pwsh', 'powershell.exe'] : ['pwsh']) {
        const result = executeHostedPortableArchive(generated.script, shell);
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('SYNTHETIC_HOSTED_PORTABLE_OK');
      }
      if (nestedInstallerPath?.trim()) {
        expect(generated.script).toContain('$declaredNestedPath');
        expect(generated.script).toContain('Nested installer path escapes the portable staging directory');
        expect(generated.script).toContain('Nested installer not found in archive');
      } else {
        expect(generated.script).not.toContain('$declaredNestedPath');
      }
    }, 90_000,
  );
});

describe.runIf(canRunHostedPackager)('hosted PSADT generator string encoding', () => {
  it('embeds application identity, uninstall command and UI text exactly', () => {
    expectExactEmbedding(
      (v) => ({
        installerType: 'exe',
        installerFileName: 'setup.exe',
        displayName: v('Name', MULTILINE),
        publisher: v('Vendor', MULTILINE),
        version: v('1.0', MULTILINE),
        wingetId: v('Contoso.App', LINE).replace(/ /g, ''),
        silentSwitches: '/S',
        uninstallCommand: v('"C:\\Program Files\\Contoso\\uninstall.exe" /S', MULTILINE),
        psadtConfig: {
          verifyInstall: true,
          removeExistingInstall: true,
          registryMarkerPath: v('SOFTWARE\\Contoso', LINE),
          processesToClose: [{ name: v('proc', withoutFileNameCharacters(LINE)), description: v('Proc', LINE) }],
          showClosePrompt: true,
          progressDialog: { enabled: true, statusMessage: v('Status', MULTILINE) },
          customPrompts: ['pre-install', 'post-install', 'pre-uninstall', 'post-uninstall'].map((timing) => ({
            enabled: true,
            timing,
            title: v(`Title ${timing}`, MULTILINE),
            message: v(`Message ${timing}`, MULTILINE),
            icon: v('Icon', LINE),
            buttonLeftText: v('Left', LINE),
            buttonMiddleText: v('Middle', LINE),
            buttonRightText: v('Right', LINE),
            timeout: 30,
          })),
          balloonTips: ['start', 'end'].map((timing) => ({
            enabled: true,
            timing,
            title: v(`Tip ${timing}`, MULTILINE),
            text: v(`Text ${timing}`, MULTILINE),
            icon: v('TipIcon', LINE),
            displayTime: 5000,
          })),
          restartPrompt: { enabled: true, countdownSeconds: 600, countdownNoHideSeconds: 60 },
          postInstallCommands: [v('echo post-install', MULTILINE)],
          postUninstallCommands: [v('echo post-uninstall', MULTILINE)],
        },
      }),
      (variant) => {
        const marker = value(variant, 'SOFTWARE\\Contoso', LINE).replace(/[*?"'<>|]/g, '');
        const sanitizedId = value(variant, 'Contoso.App', LINE).replace(/ /g, '').replace(/[.-]/g, '_');
        return [
          value(variant, 'Name', MULTILINE),
          value(variant, 'Vendor', MULTILINE),
          value(variant, '1.0', MULTILINE),
          value(variant, 'Contoso.App', LINE).replace(/ /g, ''),
          `HKLM\\${marker}\\${sanitizedId}`,
          value(variant, '"C:\\Program Files\\Contoso\\uninstall.exe" /S', MULTILINE),
          value(variant, 'proc', withoutFileNameCharacters(LINE)),
          value(variant, 'Proc', LINE),
          value(variant, 'Status', MULTILINE),
          ...['pre-install', 'post-install', 'pre-uninstall', 'post-uninstall'].flatMap((timing) => [
            value(variant, `Title ${timing}`, MULTILINE),
            value(variant, `Message ${timing}`, MULTILINE),
          ]),
          value(variant, 'Icon', LINE),
          value(variant, 'Left', LINE),
          value(variant, 'Middle', LINE),
          value(variant, 'Right', LINE),
          ...['start', 'end'].flatMap((timing) => [
            value(variant, `Tip ${timing}`, MULTILINE),
            value(variant, `Text ${timing}`, MULTILINE),
          ]),
          value(variant, 'TipIcon', LINE),
          `/c ${collapse(value(variant, 'echo post-install', MULTILINE))}`,
          `/c ${collapse(value(variant, 'echo post-uninstall', MULTILINE))}`,
          `Post-install verification failed: '${value(variant, 'Name', MULTILINE)}' was not found in the installed applications list. The installer exited without error but the application does not appear to be installed.`,
        ];
      }
    );
  }, 120_000);

  it('embeds silent switches, the uninstall identity and adapter arguments exactly', () => {
    expectExactEmbedding(
      (v) => ({
        installerType: 'exe',
        installerFileName: v('setup', LINE).replace(/[\\/:*?"<>|]/g, '') + '.exe',
        displayName: 'Contoso App',
        publisher: 'Contoso',
        version: '1.0.0',
        wingetId: 'Contoso.App',
        silentSwitches: v('/S', MULTILINE),
        uninstallCommand: `REGISTRY_UNINSTALL:${v('Contoso', LINE)}`,
        psadtConfig: {
          reviewedUninstallArguments: [v('/quiet', LINE)],
          reviewedMultiProductInstallDisplayNamePrefixes: [v('Prefix one', LINE), v('Prefix two', LINE)],
          reviewedMultiProductInstallMinimumCount: 2,
        },
      }),
      (variant) => [
        value(variant, '/S', MULTILINE).trim(),
        value(variant, 'Contoso', LINE),
        value(variant, '/quiet', LINE),
        value(variant, 'Prefix one', LINE),
        value(variant, 'setup', LINE).replace(/[\\/:*?"<>|]/g, '') + '.exe',
      ]
    );
  }, 120_000);

  it('embeds the installer file name exactly in double-quoted user-scope paths', () => {
    expectExactEmbedding(
      (v) => ({
        installerType: 'exe',
        installerFileName: v('setup', MULTILINE) + '.exe',
        displayName: 'Contoso App',
        publisher: 'Contoso',
        version: '1.0.0',
        wingetId: 'Contoso.App',
        silentSwitches: '/S',
        installScope: 'user',
        uninstallCommand: 'REGISTRY_UNINSTALL:Contoso App',
      }),
      (variant) => [`$($adtSession.DirFiles)\\${value(variant, 'setup', MULTILINE)}.exe`]
    );
  }, 120_000);

  it('embeds MSI properties, the MSI file name and the uninstall override exactly', () => {
    expectExactEmbedding(
      (v) => ({
        installerType: 'msi',
        installerFileName: v('setup', LINE).replace(/[\\/:*?"<>|]/g, '') + '.exe',
        displayName: 'Contoso App',
        publisher: 'Contoso',
        version: '1.0.0',
        wingetId: 'Contoso.App',
        silentSwitches: `/qn ${v('PROPERTY=1', MULTILINE)}`,
        uninstallCommand: `REGISTRY_UNINSTALL_PRODUCT:{12345678-1234-1234-1234-123456789ABC}:${v('Contoso', LINE)}`,
        psadtConfig: { uninstallCommand: v('msiexec /x', MULTILINE) },
      }),
      (variant) => [
        value(variant, 'PROPERTY=1', MULTILINE).trim(),
        value(variant, 'setup', LINE).replace(/[\\/:*?"<>|]/g, '') + '.exe',
        `/c ${value(variant, 'msiexec /x', MULTILINE)}`,
      ]
    );
  }, 120_000);

  it('embeds the nested installer path and switches of a ZIP package exactly', () => {
    const nestedPath = (v: (field: string, adversarial: string) => string) =>
      `Payload\\${v('setup', LINE).replace(/[:*?"<>|]/g, '')}.exe`;
    expectExactEmbedding(
      (v) => ({
        installerType: 'zip',
        installerFileName: v('archive', LINE).replace(/[\\/:*?"<>|]/g, '') + '.zip',
        displayName: 'Contoso App',
        publisher: 'Contoso',
        version: '1.0.0',
        wingetId: 'Contoso.App',
        silentSwitches: v('/S', LINE),
        installScope: 'user',
        nestedInstallerType: 'exe',
        nestedInstallerPath: nestedPath(v),
        uninstallCommand: 'REGISTRY_UNINSTALL:Contoso App',
      }),
      (variant) => {
        const v = (field: string, adversarial: string) => value(variant, field, adversarial);
        return [
          nestedPath(v),
          `Nested installer not found in archive: ${nestedPath(v)}`,
          v('/S', LINE),
          `$($adtSession.DirFiles)\\${v('archive', LINE).replace(/[\\/:*?"<>|]/g, '')}.zip`,
        ];
      }
    );
  }, 120_000);

  it('embeds the MSI properties of a nested ZIP installer exactly', () => {
    expectExactEmbedding(
      (v) => ({
        installerType: 'zip',
        installerFileName: 'archive.zip',
        displayName: 'Contoso App',
        publisher: 'Contoso',
        version: '1.0.0',
        wingetId: 'Contoso.App',
        silentSwitches: `/qn ${v('PROPERTY=1', MULTILINE)}`,
        nestedInstallerType: 'msi',
        nestedInstallerPath: 'setup.msi',
        uninstallCommand: 'REGISTRY_UNINSTALL:Contoso App',
      }),
      (variant) => [value(variant, 'PROPERTY=1', MULTILINE).trim()]
    );
  }, 120_000);

  it('embeds Inno Setup switches and portable names exactly', () => {
    expectExactEmbedding(
      (v) => ({
        installerType: 'inno',
        installerFileName: 'setup.exe',
        displayName: 'Contoso App',
        publisher: 'Contoso',
        version: '1.0.0',
        wingetId: 'Contoso.App',
        silentSwitches: v('/VERYSILENT', MULTILINE),
        uninstallCommand: 'REGISTRY_UNINSTALL:Contoso App',
      }),
      (variant) => [`${value(variant, '/VERYSILENT', MULTILINE).trim()} /SP-`]
    );
    expectExactEmbedding(
      (v) => ({
        installerType: 'portable',
        installerFileName: v('tool', MULTILINE) + '.exe',
        displayName: v('Portable', LINE),
        publisher: 'Contoso',
        version: '1.0.0',
        wingetId: 'Contoso.Portable',
        silentSwitches: '',
        uninstallCommand: '',
      }),
      (variant) => [
        `$($adtSession.DirFiles)\\${value(variant, 'tool', MULTILINE)}.exe`,
        `${value(variant, 'tool', MULTILINE)}.exe`,
        value(variant, 'Portable', LINE).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_'),
      ]
    );
  }, 120_000);

  it('embeds bundled dependency versions and arguments exactly', () => {
    expectExactEmbedding(
      (v) => ({
        installerType: 'exe',
        installerFileName: 'setup.exe',
        displayName: 'Contoso App',
        publisher: 'Contoso',
        version: '1.0.0',
        wingetId: 'Contoso.App',
        silentSwitches: '/S',
        uninstallCommand: 'REGISTRY_UNINSTALL:Contoso App',
        packageDependencies: [{
          packageIdentifier: 'Microsoft.PowerShell',
          version: v('7.4.0', MULTILINE),
          fileName: 'PowerShell.msi',
          installerSha256: createHashOfFixture(),
          installerType: 'msi',
          silentArgs: v('/qn', MULTILINE),
          successCodes: [0],
          rebootCodes: [3010],
          order: 1,
        }],
      }),
      (variant) => [
        `Installing bundled dependency [Microsoft.PowerShell] version [${value(variant, '7.4.0', MULTILINE)}].`,
        value(variant, '/qn', MULTILINE),
      ]
    );
  }, 120_000);

  it('writes branding values into the PSADT data files exactly', () => {
    expectExactEmbedding(
      (v) => ({
        installerType: 'exe',
        installerFileName: 'setup.exe',
        displayName: 'Contoso App',
        publisher: 'Contoso',
        version: '1.0.0',
        wingetId: 'Contoso.App',
        silentSwitches: '/S',
        uninstallCommand: 'REGISTRY_UNINSTALL:Contoso App',
        psadtConfig: {
          brandingCompanyName: v('Company', MULTILINE),
          brandingWelcomeMessage: v('Welcome', MULTILINE),
        },
      }),
      (variant) => [value(variant, 'Company', MULTILINE), value(variant, 'Welcome', MULTILINE)],
      ['script', 'config', 'strings']
    );
  }, 120_000);

  it('rejects a non-numeric prompt timeout instead of embedding it', () => {
    expect(() => runHostedPackager({
      installerType: 'exe',
      installerFileName: 'setup.exe',
      displayName: 'Contoso App',
      publisher: 'Contoso',
      version: '1.0.0',
      wingetId: 'Contoso.App',
      silentSwitches: '/S',
      uninstallCommand: 'REGISTRY_UNINSTALL:Contoso App',
      psadtConfig: {
        customPrompts: [{ enabled: true, timing: 'pre-install', title: 'T', message: 'M', icon: 'None', timeout: '30; Write-Host x' }],
      },
    })).toThrow(/customPrompts\.timeout must be a whole number/);
  }, 120_000);

  const markerScenario = (uninstallCommand: string, psadtConfig?: Record<string, unknown>): HostedScenario => ({
    installerType: 'exe',
    installerFileName: 'setup.exe',
    displayName: 'Contoso App',
    publisher: 'Contoso',
    version: '1.0.0',
    wingetId: 'Contoso.App',
    silentSwitches: '/S',
    uninstallCommand,
    psadtConfig,
  });

  it('keeps a registry uninstall display name with line terminators on the registry identity path', () => {
    const terminators: Record<string, string> = {
      LF: char(0x0a),
      CRLF: char(0x0d) + char(0x0a),
      NEL: char(0x85),
      'LINE SEPARATOR': char(0x2028),
      'PARAGRAPH SEPARATOR': char(0x2029),
    };
    const cases = [
      ...Object.entries(terminators).map(([name, terminator]) => ({
        name,
        displayName: `Contoso${terminator}& whoami`,
        marker: (displayName: string) => `REGISTRY_UNINSTALL:${displayName}`,
      })),
      {
        name: 'LF with an exact product code',
        displayName: `Contoso${char(0x0a)}& whoami`,
        marker: (displayName: string) => `REGISTRY_UNINSTALL_PRODUCT:{12345678-1234-1234-1234-123456789ABC}:${displayName}`,
      },
    ];
    const scripts = cases.map(({ displayName, marker }) => runHostedPackager(markerScenario(marker(displayName))).script);
    const summaries = summarizePowerShell(scripts);
    cases.forEach(({ name, displayName }, index) => {
      expect(scripts[index], name).not.toMatch(/REGISTRY_UNINSTALL/i);
      expect(scripts[index], name).not.toContain('# Execute uninstall command');
      expect(summaries[index].errors, name).toEqual([]);
      expect(summaries[index].strings, name).toContain(displayName);
    });
  }, 300_000);

  it('refuses a malformed registry uninstall marker instead of running it', () => {
    for (const marker of [
      'REGISTRY_UNINSTALL:',
      ' REGISTRY_UNINSTALL:Contoso & whoami',
      'REGISTRY_UNINSTALL Contoso & whoami',
    ]) {
      expect(() => runHostedPackager(markerScenario(marker)), JSON.stringify(marker))
        .toThrow(/registry uninstall identity is malformed/);
    }
  }, 300_000);

  it('refuses a marker hidden behind invisible or lookalike characters', () => {
    // Full-width forms are the ASCII letters shifted by 0xFEE0.
    const fullWidth = (text: string) => [...text].map((ch) => char(ch.charCodeAt(0) + 0xfee0)).join('');
    for (const marker of [
      `${char(0x200b)}REGISTRY_UNINSTALL:Contoso & whoami`,
      `${char(0x85)}REGISTRY_UNINSTALL:Contoso & whoami`,
      `${fullWidth('REGISTRY_UNINSTALL')}:Contoso & whoami`,
      // U+E0020 TAG SPACE is an astral format character (two UTF-16 units).
      `REGISTRY${String.fromCodePoint(0xe0020)}_UNINSTALL:Contoso & whoami`,
    ]) {
      expect(() => runHostedPackager(markerScenario(marker)), JSON.stringify(marker))
        .toThrow(/registry uninstall identity is malformed/);
    }
    // A line break inside an MSIX identity reaches the MSIX validation, not a fallback.
    expect(() => runHostedPackager({
      ...markerScenario(`MSIX_UNINSTALL:Contoso.App${char(0x0a)}whoami`),
      installerType: 'msix',
      installerFileName: 'app.msix',
    })).toThrow(/MSIX\/APPX package identity is missing or unsafe/);
    // A WiX package must not take a product code from a hidden marker either.
    expect(() => runHostedPackager({
      ...markerScenario(`REGISTRY${String.fromCodePoint(0xe0020)}_UNINSTALL:Contoso {12345678-1234-1234-1234-123456789ABC}`),
      installerType: 'wix',
      installerFileName: 'setup.msi',
    })).toThrow(/registry uninstall identity is malformed/);
  }, 300_000);

  it('lets a custom uninstall command replace a malformed marker', () => {
    // The local packager already lets the custom command win over any marker.
    for (const marker of [
      'REGISTRY_UNINSTALL_PRODUCT:not-a-guid:Contoso',
      ' REGISTRY_UNINSTALL:Contoso',
      `${char(0x200b)}REGISTRY_UNINSTALL:Contoso`,
    ]) {
      const { script } = runHostedPackager(markerScenario(marker, {
        uninstallCommand: '"C:\\Contoso\\remove.exe" /quiet',
      }));
      expect(script, JSON.stringify(marker)).toContain("-ArgumentList '/c \"C:\\Contoso\\remove.exe\" /quiet'");
      expect(script, JSON.stringify(marker)).not.toMatch(/REGISTRY_UNINSTALL/i);
    }
  }, 300_000);

  it('logs manifest values on one line without starting a workflow command', () => {
    const names = [
      `Contoso${char(0x0a)}::add-mask::x`,
      `Contoso${char(0x0d)}${char(0x0a)}::stop-commands::x`,
      `Contoso${char(0x2028)}::add-mask::x`,
      `Contoso${char(0x85)}##[group]x`,
      'Contoso ##[add-mask]x',
      'Contoso ##[stop-commands]tok',
    ];
    for (const displayName of names) {
      const { log } = runHostedPackager(markerScenario(`REGISTRY_UNINSTALL:${displayName}`));
      const lines = log.split(/\r\n|\n|\r/);
      expect(lines.filter((line) => /^\s*::/.test(line) || line.includes('##[')), JSON.stringify(displayName)).toEqual([]);
      expect(
        lines.filter((line) => line.startsWith('Using registry-based uninstall for: Contoso ')),
        JSON.stringify(displayName)
      ).toHaveLength(1);
    }
  }, 300_000);

  it('writes the PSADT data files with a UTF-8 byte order mark that Windows PowerShell 5.1 reads exactly', () => {
    const companyName = `Contoso ${char(0xfc)}ber ${char(0x451)} ${char(0x2019)}quoted${char(0x2019)}`;
    const welcomeMessage = `Willkommen ${char(0xe4)}${char(0xf6)}${char(0xfc)} ${char(0x451)}${char(0x452)}`;
    const output = runHostedPackager(markerScenario('REGISTRY_UNINSTALL:Contoso App', {
      brandingCompanyName: companyName,
      brandingWelcomeMessage: welcomeMessage,
    }));
    const bom = [0xef, 0xbb, 0xbf];
    expect([...output.dataFileBytes.config.subarray(0, 3)]).toEqual(bom);
    expect([...output.dataFileBytes.strings.subarray(0, 3)]).toEqual(bom);
    if (!powershell51Available) return;

    const directory = mkdtempSync(join(tmpdir(), 'intuneget-psd1-ps51-'));
    try {
      writeFileSync(join(directory, 'Config.psd1'), output.dataFileBytes.config);
      writeFileSync(join(directory, 'strings.psd1'), output.dataFileBytes.strings);
      const check = join(directory, 'Check.ps1');
      writeFileSync(check, [
        "$ErrorActionPreference = 'Stop'",
        `$config = Import-PowerShellDataFile -LiteralPath '${join(directory, 'Config.psd1')}'`,
        `$strings = Import-PowerShellDataFile -LiteralPath '${join(directory, 'strings.psd1')}'`,
        '$utf8 = [Text.UTF8Encoding]::new($false)',
        "[Convert]::ToBase64String($utf8.GetBytes([string]$config.Toolkit.CompanyName)) + ' ' + [Convert]::ToBase64String($utf8.GetBytes([string]$strings.CloseAppsPrompt.CustomMessage))",
      ].join('\r\n'), 'ascii');
      const result = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', check],
        { encoding: 'utf8', env: windowsPowerShellEnv, timeout: 60_000 }
      );
      expect(result.status, result.stderr).toBe(0);
      const [company, welcome] = result.stdout.trim().split(' ').map((encoded) => Buffer.from(encoded, 'base64').toString('utf8'));
      expect(company).toBe(companyName);
      expect(welcome).toBe(welcomeMessage);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 120_000);
});

function createHashOfFixture(): string {
  // Matches the dependency fixture content written by runHostedPackager.
  return createHash('sha256').update('dependency-fixture').digest('hex').toUpperCase();
}
