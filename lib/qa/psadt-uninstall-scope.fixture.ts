import { spawnSync } from 'node:child_process';
import { expect } from 'vitest';

export const productCode = '{12345678-1234-1234-1234-123456789ABC}';

const applicationLookup = String.raw`
function New-Entry($Version = '2.0', $Hive = 'LOCAL_MACHINE', $Name = "O'Brien", $Publisher = "O'Corp", $Key = 'vendor', $Kind = 'EXE', $View = 'Wow6432Node') {
    $viewPath = if ($Hive -eq 'LOCAL_MACHINE' -and $View -eq 'Wow6432Node') { 'Wow6432Node\' }
    $path = "Microsoft.PowerShell.Core\Registry::HKEY_$Hive\SOFTWARE\$($viewPath)Microsoft\Windows\CurrentVersion\Uninstall\$Key"
    [pscustomobject]@{ PSChildName = $Key; DisplayName = $Name; DisplayVersion = $Version; Publisher = $Publisher
        PSPath = $path; WindowsInstaller = $Kind -eq 'MSI'; ProductCode = $null; Is64BitApplication = $false
        QuietUninstallStringFilePath = "C:\fixture\HKEY_$Hive.exe"; QuietUninstallStringArgumentList = @('/S')
        UninstallStringFilePath = "C:\fixture\HKEY_$Hive.exe" }
}

function Get-ADTApplication {
    [CmdletBinding()] param(
        [ValidateNotNullOrEmpty()][string[]]$Name,
        [ValidateSet('Contains','Exact','Wildcard','Regex')][string]$NameMatch = 'Contains',
        [ValidateNotNullOrEmpty()][guid[]]$ProductCode,
        [ValidateSet('All','MSI','EXE')][string]$ApplicationType = 'All',
        [Parameter(Position=0)][ValidateNotNullOrEmpty()][scriptblock]$FilterScript
    )
    if ($state.fail) { Write-Error 'lookup failed' }
    foreach ($entry in $state.entries) {
        if ([string]::IsNullOrWhiteSpace($entry.PSChildName) -or [string]::IsNullOrWhiteSpace($entry.DisplayName) -or
            $entry.DisplayName -match 'kb\d+|(Cumulative|Security) Update|Hotfix') { continue }
        if ($Name) {
            $matched = foreach ($pattern in $Name) {
                switch ($NameMatch) {
                    Contains { $entry.DisplayName -like "*$pattern*" }
                    Exact { $entry.DisplayName -eq $pattern }
                    Wildcard { $entry.DisplayName -like $pattern }
                    Regex { $entry.DisplayName -match $pattern }
                }
            }
            if ($matched -notcontains $true) { continue }
        }
        $entry.WindowsInstaller = $entry.WindowsInstaller -or $entry.UninstallString -match 'msiexec' -or
            $entry.QuietUninstallString -match 'msiexec'
        if ($ApplicationType -ne 'All' -and ($ApplicationType -eq 'MSI') -ne $entry.WindowsInstaller) { continue }
        $guid = [guid]::Empty
        $entry.ProductCode = if ($entry.WindowsInstaller -and [guid]::TryParse($entry.PSChildName, [ref]$guid)) { $guid }
        if ($ProductCode -and (!$entry.ProductCode -or $ProductCode -notcontains $entry.ProductCode)) { continue }
        foreach ($field in 'DisplayVersion','Publisher') {
            if ([string]::IsNullOrWhiteSpace($entry.$field)) { $entry.$field = $null }
        }
        $entry.Is64BitApplication = [Environment]::Is64BitProcess -and
            $entry.PSPath -notmatch '^Microsoft\.PowerShell\.Core\\Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\Wow6432Node'
        if (!$FilterScript -or (ForEach-Object -InputObject $entry -Process $FilterScript -ErrorAction Ignore)) { $entry }
    }
}
`;

export function installCases(install: (options?: {
  architecture?: string; installScope?: 'machine' | 'user'; installerType?: string; uninstallCommand?: string;
}) => string, hosted: boolean) {
  return String.raw`
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 1
${applicationLookup}
function Write-ADTLogEntry { param($Message, $Source, $Severity) $logs.Add($Message) }
function Invoke-ADTAllUsersRegistryAction { param($ScriptBlock) @{ SID = 'fixture' } | ForEach-Object $ScriptBlock }
function Set-ADTRegistryKey {
    param($LiteralPath, $Name, $Value, $Type, $SID)
    $marker[$Name] = $Value
    $marker.Path = $LiteralPath
    $marker.SID = $SID
}
function Show-ADTInstallationWelcome { throw 'normal install' }
function Start-ADTProcess { throw 'normal install' }
function Start-ADTMsiProcess { throw 'normal install' }
function Join-Path { throw 'normal install' }

function Test-Install($Entries, $Expected = $null, $Fail = $false, $User = $false, $Target = '2.0') {
    $state = @{ entries = $Entries; fail = $Fail }
    $adtSession = @{ AppVersion = $Target; DirFiles = 'fixture'; AppVendor = "O'Corp" }
    $marker = @{}
    $logs = [System.Collections.Generic.List[string]]::new()
    if ($Fail) { $ErrorActionPreference = 'Continue' }
    try { Install-ADTDeployment } catch {
        if (!$Expected -and $_.Exception.Message -eq 'normal install' -and !$marker.Count) { return }
        throw
    }
    $hive = if ($User) { 'HKCU' } else { 'HKLM' }
    if (!$Expected -or $marker.Version -ne $Target -or $marker.Path -notlike "$hive\*" -or
        $marker.UninstallRegistryPath -ne "$(if ($User) { 'HKEY_CURRENT_USER' } else { 'HKEY_LOCAL_MACHINE' })\$($Expected.PSChildName)" -or
        ($User -and $${hosted} -and $marker.SID -ne 'fixture') -or $marker.UninstallRegistryKey -ne $Expected.PSChildName -or
        $marker.UninstallDisplayName -ne $Expected.DisplayName -or ($${hosted} -and $marker.UninstallPublisher -ne $Expected.Publisher) -or
        !($logs -match 'skipp')) { throw "Unexpected skip result: $($marker | ConvertTo-Json) $logs" }
}
${install()}
$app = New-Entry
$userApp = New-Entry -Hive CURRENT_USER -View Native
Test-Install @($app, $userApp) $app
$x64 = New-Entry -View Native
Test-Install @($x64)

Test-Install @((New-Entry '3.0')) $app
Test-Install @((New-Entry '1.9'))
Test-Install @()
Test-Install @($app, $app)
Test-Install @((New-Entry -Key ' '))
Test-Install @((New-Entry 'unknown'))
Test-Install @($app) -Target 'unknown'
Test-Install @($app) -Fail $true
Test-Install @($userApp)
Test-Install @((New-Entry -Publisher 'Other'), (New-Entry -Kind MSI), (New-Entry -Name "O'Brien Pro"))
${install({ architecture: 'x64' })}
Test-Install @($app)
Test-Install @($userApp)
Test-Install @($x64) $x64
${install({ architecture: 'neutral' })}
Test-Install @($x64) $x64
Test-Install @($app) $app
${install({ installScope: 'user', architecture: 'x86' })}
Test-Install @($app)
Test-Install @($userApp) $userApp -User $true
${install({ installScope: 'user', architecture: 'x64' })}
Test-Install @($userApp) $userApp -User $true
${install({ installerType: 'msi', uninstallCommand: 'REGISTRY_UNINSTALL_PRODUCT:' + productCode + ':Contoso' })}
$product = New-Entry -Name Renamed -Key '${productCode}' -Kind MSI -View Native
Test-Install @($product) $product
Test-Install @((New-Entry -Name Contoso -Publisher Other -Kind MSI))
'VERSION_CHECK_OK'
`;
}

const functions = (script: string) => script.slice(
  script.indexOf('function Install-ADTDeployment'), script.indexOf('function Repair-ADTDeployment'),
);
const deploymentFixture = String.raw`
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 1
$adtSession = @{ AppVersion = '2.0'; AppVendor = 'Contoso'; DirFiles = 'C:\fixture' }
$machine = 'HKEY_LOCAL_MACHINE'
$user = 'HKEY_CURRENT_USER'
function Write-ADTLogEntry {
    param($Message, $Source, $Severity)
    if ($Severity -eq 'Warning' -and $Message -like '*registration hive*') { $state.warned = $true }
}
function Close-ADTInstallationProgress {}
function Write-IntuneGetRegistrationEvidence {}
function Get-ItemProperty { [CmdletBinding()] param($LiteralPath) $marker }
function Set-ADTRegistryKey { param($LiteralPath, $Name, $Value, $Type) $marker[$Name] = $Value }
function Remove-ADTRegistryKey {}
function Test-Path { $true }
function Start-Sleep { throw 'Unexpected wait for another registration' }
${applicationLookup}
function New-App($Hive, $Name = 'Contoso App', $Key = 'vendor', $View = 'Wow6432Node') {
    New-Entry -Hive ($Hive -replace '^HKEY_', '') -Name $Name -Publisher Contoso -Key $Key -View $View
}
function Start-ADTProcess {
    param($FilePath, $ArgumentList, $WorkingDirectory, $WindowStyle, $Timeout, $TimeoutAction,
          [switch]$WaitForMsiExec, [switch]$NoWait, [switch]$PassThru)
    if ($FilePath -like '*setup.exe') {
        $state.installs++
        $state.entries = @($state.after)
        return
    }
    $state.removed += $FilePath
    $state.entries = @($state.entries | Where-Object QuietUninstallStringFilePath -ne $FilePath)
    if ($state.appear) { $state.entries += $state.appear }
    @{ Task = @{ IsCompleted = $false } }
}
function Test-Uninstall($Marker, $Entries, $Expected, $Appear = $null) {
    $state = @{ entries = $Entries; removed = @(); appear = $Appear }
    try { Uninstall-ADTDeployment } catch {
        if (!$Expected -and !$state.removed.Count -and
            $_.Exception.Message -like '*Found 0; refusing broad removal*') { return }
        throw
    }
    if (!$Expected -or ($state.removed -join ',') -ne "C:\fixture\$Expected.exe") {
        throw "Expected $Expected, removed $($state.removed)"
    }
}
`;

export function verifyMissingPublisher(generate: (command: string) => string) {
  const check = (command: string) => functions(generate(command)).split('$installedVersion = $null')[0];
  const keyOnly = check(`REGISTRY_UNINSTALL_PRODUCT:${productCode}:Contoso App`);
  expect(keyOnly).toContain(`-FilterScript { $_.PSChildName -eq '${productCode}' } -ErrorAction Stop`);
  expect(keyOnly).not.toContain('Get-ADTApplication -Name');
  expect(check('REGISTRY_UNINSTALL:Contoso App')).not.toContain('$skipInstall');
}

export function verifyGuidLookup(script: string, type: string) {
  const input = String.raw`
${deploymentFixture}
${functions(script)}
function Start-ADTProcess { throw 'Unexpected installer' }
function Start-ADTMsiProcess {
    param($Action, [guid]$ProductCode, $SuccessExitCodes, $RebootExitCodes)
    if ($Action -ne 'Uninstall') { throw 'Unexpected installer' }
    $state.removed += $ProductCode
    $state.entries = @($state.entries | Where-Object ProductCode -ne $ProductCode)
}
function Test-Guid($Entries, $Expected = $null, [switch]$Uninstall) {
    $marker = @{}
    $state = @{ entries = $Entries; installs = 0; removed = @() }
    try { Install-ADTDeployment } catch {
        if (!$Expected -and $_.Exception.Message -eq 'Unexpected installer' -and !$marker.Count) { return }
        throw
    }
    if (!$Expected -or $marker.Version -ne '2.0' -or $marker.UninstallRegistryKey -ne $Expected.PSChildName -or
        $marker.UninstallDisplayName -ne $Expected.DisplayName -or $marker.UninstallRegistryPath -ne "$machine\$($Expected.PSChildName)") {
        throw "Unexpected GUID result: $($marker | ConvertTo-Json)"
    }
    if ($Uninstall) {
        Uninstall-ADTDeployment
        if ($state.entries.Count -or $state.removed.Count -ne 1 -or $state.removed[0] -ne [guid]$Expected.PSChildName) {
            throw 'Did not uninstall the matched MSI'
        }
    }
}
$key = '${productCode}'
$replacement = New-App $machine -Key '{AAAAAAAA-1234-1234-1234-123456789ABC}'
$replacement.WindowsInstaller = $true
$replacement.DisplayVersion = '3.0'
if ('${type}' -eq 'exe') {
    $exact = New-App $machine Renamed $key Native
    $exact.Publisher = 'Other'
    Test-Guid @($exact) $exact
    $exact.WindowsInstaller = $true
    Test-Guid @($exact) $exact
    Test-Guid @((New-App $user -Key $key), $replacement) $replacement
    Test-Guid @((New-App $user -Key $key))
    Test-Guid @($exact, (New-App $machine -Key $key))
    $exact.DisplayVersion = '1.0'
    Test-Guid @($exact, $replacement)
} else {
    Test-Guid @($replacement) $replacement -Uninstall
    $replacement.DisplayVersion = '1.0'
    Test-Guid @($replacement)
    Test-Guid @((New-App $machine -Key 'other' -View Native))
    Test-Guid @((New-App $machine 'Contoso App Pro'))
    Test-Guid @((New-Entry -Name 'Contoso App' -Publisher Other))
}
'GUID_OK'
`;
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
    '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'], { input, encoding: 'utf8', timeout: 30_000 });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('GUID_OK');
}

export function verifyUninstallScope(exe: string, burn: string, product: string, disabled: string, hosted: boolean) {
  const input = String.raw`
${deploymentFixture}
$local = New-App $machine
$other = New-App $user
$both = @($local, $other)
$captured = @{ UninstallRegistryKey = 'vendor'; UninstallRegistryPath = "$machine\vendor".ToLowerInvariant() }
${functions(exe)}
Test-Uninstall $captured $both $machine
Test-Uninstall @{ UninstallRegistryKey = 'v*'; UninstallRegistryPath = "$machine\vendor" } @((New-App $user -Key 'v*')) $user
Test-Uninstall @{ UninstallRegistryKey = 'vendor'; UninstallRegistryPath = "$user\vendor".ToLowerInvariant() } $both $user
Test-Uninstall $captured @($other) $null
Test-Uninstall @{ UninstallRegistryKey = 'vendor'; UninstallRegistryPath = '.*' } @($other) $user
Test-Uninstall @{ UninstallRegistryKey = 'vendor'; UninstallRegistryPath = "$machine\old" } @($other) $user
Test-Uninstall @{ UninstallRegistryKey = 'vendor'; UninstallRegistryPath = "$user\old" } @($local) $machine
Test-Uninstall @{ UninstallRegistryKey = 'v*'; UninstallRegistryPath = "$user\vendor" } @((New-App $machine -Key 'v*')) $machine
Test-Uninstall @{ UninstallRegistryPath = "$user\" } $both $machine
Test-Uninstall @{} @($other) $null
Test-Uninstall @{} @((New-App $user 'Contoso App 2.0')) $null
Test-Uninstall @{ UninstallRegistryKey = 'vendor' } @($other) $user $local
${hosted ? String.raw`
Test-Uninstall @{} @((New-App $user 'Contoso App Suite')) $null
$missing = @{ UninstallRegistryKey = 'old'; UninstallDisplayName = 'Contoso App'; UninstallPublisher = 'Contoso' }
Test-Uninstall $missing $both $machine
$missing.UninstallRegistryPath = "$user\old"
Test-Uninstall $missing $both $user
Test-Uninstall $missing @($local) $null
` : ''}
$marker = @{ UninstallRegistryKey = 'old'; UninstallRegistryPath = "$machine\vendor".ToLowerInvariant() }
$wrongView = New-App $machine 'Contoso App' 'other-view' -View Native
$state = @{ entries = @($wrongView); installs = 0; after = $other }
Install-ADTDeployment
if ($state.installs -ne 1 -or $marker.UninstallRegistryPath -ne "$user\vendor" -or $marker.UninstallRegistryKey -ne 'vendor') {
    throw "Wrong install marker: $($marker | ConvertTo-Json)"
}
Test-Uninstall $marker $both $user
$state.entries = $both
Install-ADTDeployment
if ($state.installs -ne 1 -or $marker.UninstallRegistryPath -ne "$machine\vendor") { throw 'Expected skip and refreshed hive' }
Test-Uninstall $marker $both $machine
${functions(disabled)}
$moved = New-App $user -Key 'replacement'
$state = @{ entries = @(); installs = 0; after = $moved }
Install-ADTDeployment
if ($marker.UninstallRegistryKey -ne 'replacement' -or $marker.UninstallRegistryPath -ne "$machine\vendor") {
    throw 'Expected the disabled package to update only the key'
}
${functions(exe)}
Test-Uninstall $marker @($moved) $user
$marker = @{}
$state = @{ entries = @(); installs = 0; after = New-App 'UNKNOWN' }
Install-ADTDeployment
if ($state.installs -ne 1 -or !$state.warned -or $marker.ContainsKey('UninstallRegistryPath') -or
    $marker.Version -ne '2.0' -or $marker.UninstallRegistryKey -ne 'vendor' -or $marker.UninstallDisplayName -ne 'Contoso App') {
    throw "Incomplete unknown-hive marker: $($marker | ConvertTo-Json)"
}
${functions(burn)}
Test-Uninstall $captured $both $machine
${functions(product)}
Test-Uninstall @{} @((New-App $user 'Renamed' '${productCode}')) $null
'UNINSTALL_SCOPE_OK'
`;
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
    '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'], { input, encoding: 'utf8', timeout: 30_000 });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('UNINSTALL_SCOPE_OK');
}
