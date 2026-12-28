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
function Get-ItemPropertyValue { $script:productType }
function Add-AppxProvisionedPackage {
    [CmdletBinding()]
    param([switch]$Online, $PackagePath, [switch]$SkipLicense, $Regions)
    if (!$Online -or !$SkipLicense -or $PackagePath -ne 'app.msix') { throw 'Unexpected provisioning arguments' }
    $script:region = $Regions
}
$script:productType = 'WinNT'
& $job 'app.msix'
if ($script:region -ne 'all') { throw 'Client must provision for all regions' }
$script:productType = 'ServerNT'
& $job 'app.msix'
if ($script:region) { throw 'Server must omit Regions' }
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
