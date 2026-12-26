import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';

export function verifyChromiumRetry(generated: string) {
  const start = generated.lastIndexOf('} else {', generated.indexOf('$hasQuietUninstall ='));
  const failure = generated.indexOf('throw "The vendor uninstall command did not remove registration', start);
  expect(start).toBeGreaterThan(0);
  expect(failure).toBeGreaterThan(start);
  const block = generated.slice(start + '} else {'.length, generated.indexOf('}', failure) + 1)
    .replaceAll('[DateTime]::UtcNow', '$script:now');
  const dir = mkdtempSync(join(tmpdir(), 'chromium-uninstall-'));
  try {
    writeFileSync(join(dir, 'deployment.ps1'), generated);
    writeFileSync(join(dir, 'test.ps1'), String.raw`
$ErrorActionPreference = 'Stop'
[void][scriptblock]::Create((Get-Content -Raw -Encoding UTF8 "$PSScriptRoot\deployment.ps1"))
$adtSession = @{ DirSupportFiles = 'C:\Support'; DirFiles = 'C:\Files' }
$registeredUninstallRegistryKey = 'Brave'
$registeredInstallerType = 'exe'
$uninstallScope = '^HKEY_LOCAL_MACHINE'
function Write-ADTLogEntry { param($Message, $Source, $Severity)
    if ($Message -like 'Retrying Chromium*') {
        $script:logs++
        if ($Message -notlike "*attempt $script:logs of 6*" -or $Message.Contains('\')) { throw 'Invalid retry log' }
    }
    if ($Message -like 'Registered uninstall deadline:*') { $script:evidence = $Message }
}
function Get-CimInstance {}
function Test-Path { param($LiteralPath, $PathType, $ErrorAction)
    return ($case -ne 'missing' -or $LiteralPath -ne $new)
}
function Start-Sleep { param($Seconds)
    $script:now = $script:now.AddSeconds($Seconds)
    if ($script:now -gt $epoch.AddSeconds(310)) { throw 'Deadline extended' }
}
function Get-ADTApplication { param($FilterScript)
    if ($script:removed) { return }
    $entry = [pscustomobject]@{
        PSChildName = 'Brave'; PSPath = 'HKEY_LOCAL_MACHINE\Brave'
        UninstallStringFilePath = $old; UninstallStringArgumentList = @('--uninstall','--system-level')
    }
    if ($case -eq 'other') { $entry.UninstallStringArgumentList = @('--uninstall-extra') }
    if ($script:now -ge $epoch.AddSeconds(15)) {
        $entry.UninstallStringFilePath = $new
        $entry.UninstallStringArgumentList = @('--uninstall','--updated')
        if ($case -eq 'root') { $entry.UninstallStringFilePath = $new.Replace('Brave','Other') }
        if ($case -eq 'invalid') { $entry.UninstallStringArgumentList = @('--install') }
        if ($case -eq 'quiet') {
            $entry | Add-Member QuietUninstallStringFilePath $new
            $entry | Add-Member QuietUninstallStringArgumentList @('--uninstall','--quiet')
        }
    }
    $entry | Where-Object $FilterScript
}
function Start-ADTProcess { param($FilePath, $ArgumentList, $WorkingDirectory, $WindowStyle, $NoWait, $PassThru)
    $script:count++
    if ($case -eq 'late') { $script:now = $epoch.AddSeconds(290) }
    $code = if ($case -eq 'code') { 1 } else { 60 }
    if ($script:count -gt 1) {
        if ($FilePath -ne $new -or ($script:now - $script:last).TotalSeconds -lt 15) { throw "Unsafe retry $case $FilePath" }
        $expected = if ($case -eq 'quiet') { '--uninstall --quiet' } else { '--uninstall --updated /silent' }
        if (($ArgumentList -join ' ') -ne $expected) { throw "Wrong arguments $ArgumentList" }
        if ($case -in 'moved','quiet') { $script:removed = $true; $code = 0 }
        if ($case -eq 'last') { $code = 42 }
    }
    $script:last = $script:now
    @{ Task = [Threading.Tasks.Task]::FromResult([object]@{ ExitCode = $code }) }
}
$epoch = [datetime]'2026-01-01'
$old = 'C:\Brave\Application\159.1.101.66\Installer\setup.exe'
$new = $old.Replace('.66','.68')
foreach ($case in 'moved','quiet','busy','code','other','root','invalid','missing','late','last') {
    $script:now = $epoch
    $script:count = 0
    $script:logs = 0
    $script:removed = $false
    $script:evidence = ''
    $registeredApplication = Get-ADTApplication { $true }
    $failed = $false
    try {
        if ($true) {
${block}
    } catch {
        if ($_.Exception.Message -notlike 'The vendor uninstall command did not remove*') { throw }
        $failed = $true
    }
    $expectedCount = switch ($case) { 'busy' {7} 'moved' {2} 'quiet' {2} 'last' {2} default {1} }
    if ($script:count -ne $expectedCount -or $failed -ne ($case -notin 'moved','quiet')) {
        throw "$case expected $expectedCount launches, got $script:count, failed=$failed"
    }
    if ($script:logs -ne ($script:count - 1)) { throw 'Unexpected retry log count' }
    if ($case -eq 'last' -and ($uninstallProcessExitCode -ne 42 -or ($script:evidence -and $script:evidence -notmatch 'exit=42 '))) { throw 'Stale exit evidence' }
}
`);
    const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(dir, 'test.ps1')], { encoding: 'utf8', timeout: 15_000 });
    expect(result.status, result.stderr).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
