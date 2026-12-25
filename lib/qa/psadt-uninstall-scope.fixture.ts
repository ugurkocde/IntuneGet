import { spawnSync } from 'node:child_process';
import { expect } from 'vitest';

export const productCode = '{12345678-1234-1234-1234-123456789ABC}';

export function verifyUninstallScope(exe: string, burn: string, product: string, hosted: boolean) {
  const functions = (script: string) => script.slice(
    script.indexOf('function Install-ADTDeployment'), script.indexOf('function Repair-ADTDeployment'),
  );
  const input = String.raw`
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 1
$adtSession = @{ AppVersion = '2.0'; AppVendor = 'Contoso'; DirFiles = 'C:\fixture' }
$machine = 'HKEY_LOCAL_MACHINE'
$user = 'HKEY_CURRENT_USER'
function Write-ADTLogEntry {}
function Close-ADTInstallationProgress {}
function Write-IntuneGetRegistrationEvidence {}
function Get-ItemProperty { [CmdletBinding()] param($LiteralPath) $marker }
function Set-ADTRegistryKey { param($LiteralPath, $Name, $Value, $Type) $marker[$Name] = $Value }
function Remove-ADTRegistryKey {}
function Test-Path { $true }
function Start-Sleep { throw 'Unexpected wait for another registration' }
function Get-ADTApplication {
    [CmdletBinding()] param($Name, $NameMatch, $ApplicationType, $ProductCode, [scriptblock]$FilterScript)
    if ($FilterScript) { $state.entries | Where-Object -FilterScript $FilterScript }
    elseif ($NameMatch -eq 'Exact') { $state.entries | Where-Object DisplayName -eq $Name }
    elseif ($NameMatch -eq 'Contains') { $state.entries | Where-Object { $_.DisplayName.Contains($Name) } }
    else { $state.entries }
}
function New-App($Hive, $Name = 'Contoso App', $Key = 'vendor') {
    [pscustomobject]@{
        DisplayName = $Name; Publisher = 'Contoso'; DisplayVersion = '2.0'; PSChildName = $Key
        PSPath = "Microsoft.PowerShell.Core\Registry::$Hive\Software\$Key"; Is64BitApplication = $false
        WindowsInstaller = $false; QuietUninstallStringFilePath = "C:\fixture\$Hive.exe"
        QuietUninstallStringArgumentList = @('/S'); UninstallStringFilePath = "C:\fixture\$Hive.exe"
    }
}
function Start-ADTProcess {
    param($FilePath, $ArgumentList, $WorkingDirectory, $WindowStyle, $Timeout, $TimeoutAction,
          [switch]$WaitForMsiExec, [switch]$NoWait, [switch]$PassThru)
    if ($FilePath -like '*setup.exe') {
        $state.installs++
        $state.entries = @($other)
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
            ($_.Exception.Message -like '*Found 0; refusing broad removal*' -or $_.Exception.Message -eq 'Invalid uninstall registry hive.')) { return }
        throw
    }
    if (!$Expected -or ($state.removed -join ',') -ne "C:\fixture\$Expected.exe") {
        throw "Expected $Expected, removed $($state.removed)"
    }
}
$local = New-App $machine
$other = New-App $user
$both = @($local, $other)
$captured = @{ UninstallRegistryKey = 'vendor'; UninstallRegistryHive = $machine }
${functions(exe)}
Test-Uninstall $captured $both $machine
Test-Uninstall $captured @($other) $null
Test-Uninstall @{ UninstallRegistryKey = 'vendor'; UninstallRegistryHive = '.*' } @($other) $null
Test-Uninstall @{ UninstallRegistryHive = $user } $both $machine
Test-Uninstall @{} @($other) $null
Test-Uninstall @{} @((New-App $user 'Contoso App 2.0')) $null
Test-Uninstall @{ UninstallRegistryKey = 'vendor' } @($other) $user $local
${hosted ? `
Test-Uninstall @{} @((New-App $user 'Contoso App Suite')) $null
$missing = @{ UninstallRegistryKey = 'old'; UninstallDisplayName = 'Contoso App'; UninstallPublisher = 'Contoso' }
Test-Uninstall $missing $both $machine
$missing.UninstallRegistryHive = $user
Test-Uninstall $missing $both $user
Test-Uninstall $missing @($local) $null
` : ''}
$marker = @{ UninstallRegistryKey = 'old'; UninstallRegistryHive = $machine }
$wrongView = New-App $machine 'Contoso App' 'other-view'
$wrongView.Is64BitApplication = $true
$state = @{ entries = @($wrongView); installs = 0 }
Install-ADTDeployment
if ($state.installs -ne 1 -or $marker.UninstallRegistryHive -ne $user -or $marker.UninstallRegistryKey -ne 'vendor') {
    throw "Wrong install marker: $($marker | ConvertTo-Json)"
}
Test-Uninstall $marker $both $user
$state.entries = $both
Install-ADTDeployment
if ($state.installs -ne 1 -or $marker.UninstallRegistryHive -ne $machine) { throw 'Expected skip and refreshed hive' }
Test-Uninstall $marker $both $machine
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
