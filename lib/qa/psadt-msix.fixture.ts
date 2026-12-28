import { spawnSync } from 'node:child_process';
import { expect } from 'vitest';

export function verifyMsixProvisioning(generated: string) {
  const block = generated.match(/\$provisioningJob = Start-Job -ScriptBlock \{([\s\S]*?)\} -ArgumentList \$msixPath/);
  expect(block).toBeTruthy();
  const result = spawnSync(process.platform === 'win32' ? 'powershell.exe' : 'pwsh', [
    '-NoProfile', '-NonInteractive', '-Command', `
$ErrorActionPreference = 'Stop'
[void][scriptblock]::Create([Console]::In.ReadToEnd())
$job = { ${block![1]} }
function Get-ItemPropertyValue {
    [CmdletBinding()]
    param($LiteralPath, $Name)
    if ($LiteralPath -cne 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\ProductOptions' -or $Name -cne 'ProductType') {
        throw "Unexpected registry lookup: $LiteralPath ($Name)"
    }
    if ($script:registryFailure) { throw 'Registry lookup failed' }
    $script:productType
}
function Add-AppxProvisionedPackage {
    [CmdletBinding()]
    param([switch]$Online, $PackagePath, [switch]$SkipLicense, $Regions)
    if (!$Online -or !$SkipLicense -or $PackagePath -cne 'app.msix' -or $PSBoundParameters['ErrorAction'] -ne 'Stop') { throw 'Unexpected provisioning arguments' }
    $script:calls++
    $script:hasRegions = $PSBoundParameters.ContainsKey('Regions')
    $script:region = $Regions
}
$script:productType = 'WinNT'
& $job 'app.msix'
if ($script:region -ne 'all') { throw 'Client must provision for all regions' }
$script:productType = 'ServerNT'
& $job 'app.msix'
if ($script:hasRegions) { throw 'Server must omit Regions' }

function Assert-Fallback {
    $script:calls = 0
    & $job 'app.msix'
    if ($script:calls -ne 1 -or $script:hasRegions) { throw 'Expected one provisioning call without Regions' }
}
$script:productType = 'WinNT'
$script:registryFailure = $true
Assert-Fallback
$script:registryFailure = $false
& {
    function Get-Command { throw 'Command lookup failed' }
    Assert-Fallback
}

function Add-AppxProvisionedPackage {
    [CmdletBinding()]
    param([switch]$Online, $PackagePath, [switch]$SkipLicense)
    $script:legacyPath = $PackagePath
}
$script:productType = 'WinNT'
& $job 'app.msix'
if ($script:legacyPath -ne 'app.msix') { throw 'Legacy client must still provision' }
`,
  ], { input: generated.replace(/^\uFEFF/, ''), encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
}
