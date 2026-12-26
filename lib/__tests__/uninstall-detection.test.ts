import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { uninstallDetectionRule } from '@/lib/requirement-rules';
import { psAsciiStringExpression as literal } from '@/lib/powershell-encoding';

const name = "Caf\u00e9 ' \" ` $(throw 1) [abc]*?";
const code = "{' ` $(throw 2) [abc]*?}";
const generate = (scope = 'user', version = '2.0') =>
  uninstallDetectionRule(name, 'msi', code, version, scope);

it('generates ordinary 64 bit script rules and limits user lookups to user packages', () => {
  const machine = generate('machine');
  expect(machine).toMatchObject({ type: 'script', runAs32Bit: false, enforceSignatureCheck: false });
  expect(machine.scriptContent).toContain('WOW6432Node');
  expect(machine.scriptContent).not.toMatch(/HKCU|HKEY_USERS/);
  expect(generate().scriptContent).toContain('HKEY_USERS');
  expect(generate().scriptContent).not.toMatch(/[^\x00-\x7f]/);
  expect(generate('user', "2.0'; $(throw 3)").scriptContent).toMatch(/exit 1$/);
});

type Entry = [number, string, string?, string?];

describe.skipIf(process.platform !== 'win32')('Windows PowerShell uninstall detection', () => {
  function run(entries: Entry[], scope = 'user', system = false) {
    const root = 'HKCU:\\IntuneGetTest-' + randomUUID();
    let script = generate(scope).scriptContent;
    // Replace only the generator's fixed paths, never write through a production path.
    let index = 0;
    script = script.replace(/"(?:HKLM|HKCU):[^"]+?\\\*"/g, () => `"${root}\\${index++}\\*"`);
    expect(index).toBe(scope === 'user' ? 3 : 2);
    if (system) {
      script = script.replace('[Security.Principal.WindowsIdentity]::GetCurrent().IsSystem', '$true')
        .replace("Get-ChildItem 'Registry::HKEY_USERS'", "[pscustomobject]@{ PSChildName = 'S-1-5-21-1-2-3-1000' }")
        .replace(/"Registry::HKEY_USERS[^"]+"/, `"${root}\\2\\*"`);
    }
    const setup = entries.map(([view, display, version, key], i) => [
      `$k = (New-Item -Path '${root}\\${view}' -Force).CreateSubKey(${literal(key ?? String(i))})`,
      `$k.SetValue('DisplayName', ${literal(display)})`,
      version === undefined ? '' : `$k.SetValue('DisplayVersion', ${literal(version)})`,
      '$k.Close()',
    ].join('\n')).join('\n');
    const command = `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.ToString(2) -ne '5.1') { throw 'Expected Windows PowerShell 5.1' }
try {
${setup}
${script}
} finally {
    if (Test-Path -LiteralPath '${root}') { Remove-Item -LiteralPath '${root}' -Recurse -Force -ErrorAction Stop }
}`;
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(command, 'utf16le').toString('base64')], { encoding: 'utf8' });
    expect(result.stderr).toBe('');
    return [result.status, result.stdout.trim()];
  }

  it('never signals detection after a terminating registry error', () => {
    const script = `
$ProgressPreference = 'SilentlyContinue'
function Get-ItemProperty { throw 'Registry unavailable' }
${generate('machine').scriptContent}`;
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Registry unavailable');
  }, 30000);

  it('requires identity and version in the same entry in either order', () => {
    expect(run([[0, name, '1.9'], [2, name, '2.0.0']])).toEqual([0, 'True']);
    expect(run([[1, 'other', '2.10', code], [2, name, '1.9']])).toEqual([0, 'True']);
    expect(run([[0, name, '1.9'], [2, 'other', '3.0']])).toEqual([1, '']);
    expect(run([[2, name, '1.9'], [0, 'other', '3.0']])).toEqual([1, '']);
    expect(run([[2, name, '3.0']], 'user', true)).toEqual([0, 'True']);
  }, 60000);

  it('checks both machine views and fails silently for missing, invalid or unrelated versions', () => {
    expect(run([[0, name, '2.0']], 'machine')).toEqual([0, 'True']);
    expect(run([[1, name, '2.0.0.1']], 'machine')).toEqual([0, 'True']);
    expect(run([[2, name, '3.0'], [0, name], [1, name, 'bad3.0'], [0, name, '3.4.5.6.7'],
      [1, name.replace('[abc]*?', 'abc'), '3.0']], 'machine')).toEqual([1, '']);
  }, 60000);
});
