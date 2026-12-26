import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import { resolveUninstallDetection, supportsUninstallDetection } from '@/lib/uninstall-detection';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { uninstallDetectionRule } from '@/lib/requirement-rules';
import { psAsciiStringExpression as literal } from '@/lib/powershell-encoding';

const name = "Caf\u00e9 ' \" ` $(throw 1) [abc]*?";
const code = "{' ` $(throw 2) [abc]*?}";
const generate = (scope = 'user', version = '2.0') =>
  uninstallDetectionRule(name, 'msi', code, version, scope);

it.each([
  ['Microsoft.EdgeWebView2Runtime', false],
  ['Microsoft.DotNet.Framework.Redistributable.1_1', false],
  ['Microsoft.DotNet.Framework.DeveloperPack_4', false],
  ['Example.App', true],
] as const)('checks uninstall registry detection against the adapter for %s', (wingetId, supported) => {
  const item = { wingetId, displayName: wingetId, installerType: 'exe', installScope: 'machine' };
  expect(supportsUninstallDetection(item, DEFAULT_PSADT_CONFIG)).toBe(supported);
});

it('explains retained installations and keeps the generic error for unsupported installers', () => {
  const item = { wingetId: 'Microsoft.DotNet.Framework.DeveloperPack_4', displayName: 'Pack', installerType: 'exe' };
  expect(resolveUninstallDetection(item, DEFAULT_PSADT_CONFIG, '1.0').error)
    .toBe('Uninstall registry detection is not available because this app stays installed when the Intune assignment is removed.');
  expect(resolveUninstallDetection({ ...item, wingetId: 'Example.App', installerType: 'portable' }, DEFAULT_PSADT_CONFIG, '1.0').error)
    .toBe('Uninstall registry detection requires a supported Win32 installer and cannot be combined with custom detection.');
});

it('generates ordinary 64 bit script rules and limits user lookups to user packages', () => {
  const machine = generate('machine');
  expect(machine).toMatchObject({ type: 'script', runAs32Bit: false, enforceSignatureCheck: false });
  expect(machine.scriptContent).toContain('WOW6432Node');
  expect(machine.scriptContent).not.toMatch(/HKCU|HKEY_USERS/);
  expect(generate().scriptContent).toContain('HKEY_USERS');
  expect(generate().scriptContent).not.toMatch(/[^\x00-\x7f]/);
  expect(() => generate('user', "2.0'; $(throw 3)")).toThrow();
});

it('ignores unversioned companions when the versioned entry has no identity', () => {
  const item = { wingetId: 'Example.App', displayName: 'Catalog', installerType: 'exe', installScope: 'machine' };
  const entries = [{ DisplayVersion: '2.0' }, { DisplayName: 'WebView2 Runtime', ProductCode: 'RuntimeCode' }];
  for (const productCode of ['InstallerCode', undefined]) {
    const result = resolveUninstallDetection(item, DEFAULT_PSADT_CONFIG, '1.0', { productCode, appsAndFeaturesEntries: entries });
    expect.soft(result.rules).toEqual([uninstallDetectionRule('Catalog', 'exe', productCode, '2.0', 'machine')]);
  }
  expect(resolveUninstallDetection(item, DEFAULT_PSADT_CONFIG, '1.0', {
    productCode: 'InstallerCode', appsAndFeaturesEntries: [...entries, { DisplayName: 'Helper' }],
  }).error).toBeUndefined();
});

type Entry = [number, string, string?, string?];

describe.skipIf(process.platform !== 'win32')('Windows PowerShell uninstall detection', () => {
  function run(entries: Entry[], scope = 'user', system: boolean | string = false, target = name, corrupt = false,
    installerType = 'msi', productCode = code, version = '2.0') {
    const rule = uninstallDetectionRule(target, installerType, productCode, version, scope, ['Alias'], ['ExactKey']);
    return runScript(entries, rule.scriptContent, scope, system, corrupt);
  }

  function runScript(entries: Entry[], script: string, scope = 'machine', system: boolean | string = false, corrupt = false) {
    const root = 'HKCU:\\IntuneGetTest-' + randomUUID();
    // Replace only the generator's fixed paths, never write through a production path.
    let index = 0;
    script = script.replace(/"(?:HKLM|HKCU):[^"]+"/g, () => `"${root}\\${index++}"`);
    expect(index).toBe(scope === 'user' ? 3 : 2);
    if (scope === 'user') {
      script = script.replace('[Security.Principal.WindowsIdentity]::GetCurrent().IsSystem', system ? '$true' : '$false')
        .replace("Get-ChildItem 'Registry::HKEY_USERS' -ErrorAction SilentlyContinue", `[pscustomobject]@{ PSChildName = '${system === true ? "S-1-5-21-1-2-3-1000" : system}' }`)
        .replace(/"Registry::HKEY_USERS[^"]+"/, `"${root}\\2"`);
    }
    expect(script).not.toMatch(/HKLM:|HKEY_USERS|CurrentVersion/);
    const setup = entries.map(([view, display, version, key], i) => [
      `$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${root.slice(6)}\\${view}').CreateSubKey(${literal(key ?? String(i))})`,
      `$k.SetValue('DisplayName', ${literal(display)})`,
      version === undefined ? '' : `$k.SetValue('DisplayVersion', ${literal(version)})`,
      // Write a REG_DWORD with an invalid size under the disposable key.
      corrupt && i === 0 ? `
Add-Type -Name Fixture -Namespace Test -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("advapi32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
public static extern int RegSetValueEx(Microsoft.Win32.SafeHandles.SafeRegistryHandle key, string name,
    int reserved, int type, byte[] bytes, int length);
'@
if ([Test.Fixture]::RegSetValueEx($k.Handle, 'NoModify', 0, 4, [byte[]]@(1,2,3,4,5,6,7,8), 8)) { throw 'Fixture failed' }
$threw = $false
try { Get-ItemProperty -LiteralPath ('Registry::' + $k.Name) -ErrorAction Stop | Out-Null } catch { $threw = $true }
if (!$threw) { throw 'Expected malformed DWORD to break property enumeration' }` : '',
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

  it.each([
    ['Microsoft.VSTOR', 'x86', 'Microsoft Visual Studio 2010 Tools for Office Runtime',
      'Microsoft Visual Studio 2010 Tools for Office Runtime (x64)', '10.0.60917', undefined, undefined],
    ['Microsoft.VCRedist.2015+.x64', 'x86', 'Microsoft Visual C++ Redistributable',
      'Microsoft Visual C++ v14 Redistributable (x64) - 14.52.37029', '14.52.37029', '{VC-RUNTIME}', undefined],
    ['Example.Foo', 'x64', 'Example Foo', 'Foo (32-bit)', '2.0', undefined, 'Foo (32-bit)'],
  ] as const)('accepts a different registered architecture for %s', (wingetId, architecture, displayName, display, version, key, alias) => {
    const result = resolveUninstallDetection({ wingetId, architecture, displayName, installerType: 'exe', installScope: 'machine' },
      DEFAULT_PSADT_CONFIG, version, { productCode: key, appsAndFeaturesEntries: [{ DisplayName: alias }] });
    expect(runScript([[0, display, version, key]], result.rules![0].scriptContent)).toEqual([0, 'True']);
  }, 30000);

  it('excludes unversioned helpers when the main entry supplies the version', () => {
    const result = resolveUninstallDetection({
      wingetId: 'Example.App', displayName: 'Example', installerType: 'exe', installScope: 'machine',
    }, DEFAULT_PSADT_CONFIG, '1.0', { productCode: 'Installer', appsAndFeaturesEntries: [
      { DisplayName: 'Main', DisplayVersion: '2.0', ProductCode: 'App' },
      { ProductCode: 'Helper' }, { DisplayName: 'Companion' },
    ] });
    const script = result.rules![0].scriptContent;
    expect(runScript([[0, 'Other', '2.0', 'Helper'], [1, 'Companion', '2.0']], script)).toEqual([1, '']);
    expect(runScript([[0, 'Main', '2.0']], script)).toEqual([0, 'True']);
    expect(runScript([[0, 'Other', '2.0', 'App']], script)).toEqual([0, 'True']);
    expect(runScript([[0, 'Other', '2.0', 'Installer']], script)).toEqual([0, 'True']);
  }, 60000);

  it.each([
    ['Python 3.12.10', 'Python 3.12.11 (64-bit)', false],
    ['Python 3.12', 'Python 3.13 (64-bit)', false], ['Python 3.12', 'Python 3.120', false],
    ['Git', 'GitHub CLI', false], ['Microsoft Edge', 'Microsoft Edge WebView2 Runtime', false],
    ['Git', 'Git Tools', false], ['Git', '  gIt  ', true], ['7-Zip', '7-Zip 24.09 (x64)', true],
    ['Mozilla Firefox', 'Mozilla Firefox (x64 en-US)', true], ['Git', 'Git (Pro)', false], ['Git', 'Git (zz-ZZ)', false],
  ] as const)('checks the entire name %s against %s', (target, display, detected) => {
    expect(run([[0, display, '2.103.0']], 'machine', false, target)).toEqual(detected ? [0, 'True'] : [1, '']);
  }, 30000);

  it.each([
    ['burn', 'Microsoft Visual C++ v14 Redistributable', 'Microsoft Visual C++ v14 Redistributable (x64) - 14.52.37029', '14.52.37029', '14.52.37029'],
    ['msi', '7-Zip', '7-Zip 26.07 (x64 edition)', '26.06', '26.07'],
  ])('recognizes a newer or current %s registration', (type, target, display, version, installed) => {
    expect(run([[0, display, installed]], 'machine', false, target, false, type, code, version)).toEqual([0, 'True']);
  }, 30000);

  it.each(['exe', 'burn', 'nullsoft', 'inno'])('uses exact %s uninstall keys', type => {
    expect(run([[0, 'Mozilla Firefox (x64 en-US)', '126.0', 'Mozilla Firefox']], 'machine', false,
      'Mozilla Firefox (en-US)', false, type, 'Mozilla Firefox', '126.0')).toEqual([0, 'True']);
  }, 30000);

  it.each(['S-1-12-1-1-2-3-4', 'S-1-5-21-1-2-3-1001', 'S-1-5-21-1-2-3-1001_Classes',
    '.DEFAULT', 'S-1-5-18', 'S-1-5-19', 'S-1-5-20'])('filters loaded hive %s', sid => {
    const user = sid.endsWith('-4') || sid.endsWith('-1001');
    expect(run([[2, name, '2.0']], 'user', sid)).toEqual(user ? [0, 'True'] : [1, '']);
  }, 30000);

  it('accepts only exact manifest aliases and product keys', () => {
    expect(run([[0, 'alias', '2.0']])).toEqual([0, 'True']);
    expect(run([[0, 'other', '2.0', 'exactkey']])).toEqual([0, 'True']);
    expect(run([[0, 'Alias Tools', '2.0', 'ExactKey2']])).toEqual([1, '']);
  }, 30000);

  it('reads only identity and version, ignoring unrelated values', () => {
    expect(generate().scriptContent).not.toContain('Get-ItemProperty');
    expect(run([[0, 'other', '2.0'], [0, name, '2.0']], 'machine', false, name, true)).toEqual([0, 'True']);
  }, 90000);

  it('fails silently when neither registry root exists', () => {
    expect(run([], 'machine')).toEqual([1, '']);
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
