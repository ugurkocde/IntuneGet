import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { removeUpdateOnlyRequirementRules, buildCartItemRequirementRules, refreshUpdateOnlyRequirementRules } from '@/lib/requirement-rules';
import { pwshAvailable } from './powershell-ast-helper';
import type { PackageAssignment } from '@/types/upload';

const updateOnlyAssignments: PackageAssignment[] = [
  { type: 'allDevices', intent: 'updateOnly' },
];

describe('buildCartItemRequirementRules', () => {
  it('builds an MSI registry requirement from the product code', () => {
    const rules = buildCartItemRequirementRules(
      'Contoso App',
      'msi',
      '{PRODUCT-CODE}',
      updateOnlyAssignments
    );

    expect(rules).toEqual([
      expect.objectContaining({
        '@odata.type': '#microsoft.graph.win32LobAppRegistryRule',
        ruleType: 'requirement',
        keyPath: expect.stringContaining('{PRODUCT-CODE}'),
        operationType: 'exists',
      }),
    ]);
  });

  it('builds an uninstall-registry script requirement for an EXE', () => {
    const rules = buildCartItemRequirementRules(
      'Contoso App',
      'exe',
      undefined,
      updateOnlyAssignments
    );
    const scriptRule = rules?.[0];

    expect(scriptRule?.['@odata.type']).toBe(
      '#microsoft.graph.win32LobAppPowerShellScriptRule'
    );
    if (scriptRule?.['@odata.type'] !== '#microsoft.graph.win32LobAppPowerShellScriptRule') {
      throw new Error('Expected a PowerShell script requirement rule');
    }
    expect(Buffer.from(scriptRule.scriptContent, 'base64').toString('utf8')).toContain(
      "DisplayName -like '*Contoso App*'"
    );
  });

  it('returns undefined when no assignment is updateOnly', () => {
    expect(
      buildCartItemRequirementRules('Contoso App', 'exe', undefined, [
        { type: 'allDevices', intent: 'required' },
      ])
    ).toBeUndefined();
  });
});

function versionScript(version: string, productCode?: string) {
  const rule = buildCartItemRequirementRules(
    'Contoso App', productCode ? 'msi' : 'exe', productCode, updateOnlyAssignments, version
  )?.[0];
  expect(rule).toMatchObject({
    '@odata.type': '#microsoft.graph.win32LobAppPowerShellScriptRule',
    operationType: 'boolean', operator: 'equal', comparisonValue: 'True',
  });
  if (rule?.['@odata.type'] !== '#microsoft.graph.win32LobAppPowerShellScriptRule') {
    throw new Error('Expected a PowerShell script requirement rule');
  }
  return Buffer.from(rule.scriptContent, 'base64').toString('utf8');
}

describe('version-aware Update Only requirements', () => {
  it('embeds a normalized target and compares every matching uninstall entry', () => {
    const script = versionScript('v2.10 (stable)');
    expect(script).toContain("[version]'2.10.0.0'");
    expect(script).toContain('[version]::TryParse');
    expect(script).toContain('foreach ($app in $apps)');
    expect(script).toContain('$installedVersion -ge $targetVersion');
  });

  it.each(['release', '2', '1.2.3.4.5', '2147483648.0'])(
    'keeps the existing EXE and MSI rules for unparseable target %s', (version) => {
      for (const [type, code] of [['exe', undefined], ['msi', '{PRODUCT-CODE}']] as const) {
        expect(buildCartItemRequirementRules('Contoso App', type, code, updateOnlyAssignments, version))
          .toEqual(buildCartItemRequirementRules('Contoso App', type, code, updateOnlyAssignments));
      }
    }
  );

  const cases = [
    { label: 'lower', entries: [{ DisplayName: 'Contoso App', DisplayVersion: 'v2.9' }], expected: 'True' },
    { label: 'equal', entries: [{ DisplayName: 'Contoso App', DisplayVersion: '2.10' }], expected: 'False' },
    { label: 'missing installed build and revision', target: '1.2.0', entries: [
      { DisplayName: 'Contoso App', DisplayVersion: '1.2' },
    ], expected: 'False' },
    { label: 'missing target build and revision', target: '2.10', entries: [
      { DisplayName: 'Contoso App', DisplayVersion: '2.10.0.0' },
    ], expected: 'False' },
    { label: 'installed version with a numeric suffix', target: '6.1.5.50000', entries: [
      { DisplayName: 'Contoso App', DisplayVersion: '6.1.1 (43316)' },
    ], expected: 'True' },
    { label: 'target version with a prerelease suffix', target: '1.2.3-beta4', entries: [
      { DisplayName: 'Contoso App', DisplayVersion: '1.2.4' },
    ], expected: 'False' },
    { label: 'newer', entries: [{ DisplayName: 'Contoso App', DisplayVersion: '2.11' }], expected: 'False' },
    { label: 'unparseable', entries: [{ DisplayName: 'Contoso App', DisplayVersion: 'unknown' }], expected: 'True' },
    { label: 'missing version', entries: [{ DisplayName: 'Contoso App' }], expected: 'True' },
    { label: 'unrelated', entries: [{ DisplayName: 'Other App', DisplayVersion: '1.0' }], expected: 'False' },
    { label: 'multiple hives', entries: [
      { DisplayName: 'Contoso App', DisplayVersion: '2.11' },
      { DisplayName: 'Contoso App', DisplayVersion: '2.9' },
    ], expected: 'True' },
    { label: 'MSI product code', code: '{PRODUCT-CODE}', entries: [
      { PSChildName: '{PRODUCT-CODE}', DisplayName: 'Vendor Renamed App', DisplayVersion: '2.9' },
    ], expected: 'True' },
    { label: 'older MSI with a different product code', code: '{PRODUCT-CODE}', entries: [
      { PSChildName: '{OLDER-PRODUCT-CODE}', DisplayName: 'Contoso App', DisplayVersion: '2.9' },
    ], expected: 'True' },
  ];

  // Cold-start PowerShell once. Each script file still runs in its own scope
  // and its exit code and output are checked separately.
  function evaluateCases() {
    const directory = mkdtempSync(join(tmpdir(), 'intuneget-update-only-'));
    const fixture = [
      'param($entries)',
      'function Get-ItemProperty($path) {',
      '    if ($path -like "*WOW6432Node*") { @($entries)[1] }',
      '    elseif ($path -like "HKLM:*") { @($entries)[0] }',
      '}',
    ].join('\n');
    const files: string[] = [];
    try {
      const inputs = cases.map(({ entries, code, target = '2.10' }, index) => {
        const path = join(directory, index + '.ps1');
        writeFileSync(path, fixture + '\n' + versionScript(target, code));
        files.push(path);
        return { path, entries };
      });
      const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
        $ErrorActionPreference = 'Stop'
        $cases = [Console]::In.ReadToEnd() | ConvertFrom-Json
        $rows = foreach ($case in $cases) {
          $output = & $case.path $case.entries
          [pscustomobject]@{ status = $LASTEXITCODE; output = $output }
        }
        ConvertTo-Json -InputObject @($rows) -Compress
      `], { encoding: 'utf8', input: JSON.stringify(inputs), timeout: 30_000 });
      if (result.error) throw result.error;
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      return JSON.parse(result.stdout) as Array<{ status: number; output: string }>;
    } finally {
      for (const file of files) unlinkSync(file);
      rmdirSync(directory);
    }
  }
  let results: ReturnType<typeof evaluateCases>;
  it.runIf(pwshAvailable).each(cases.map((row, index) => ({ ...row, index })))(
    'evaluates $label with PowerShell', ({ index, expected }) => {
      results ??= evaluateCases();
      expect(results).toHaveLength(cases.length);
      expect(results[index]).toEqual({ status: 0, output: expected });
    }, 35_000);
});

describe('refreshing managed requirements', () => {
  it('matches an existing MSI by display name when the new version is unparseable', () => {
    const previousRules = buildCartItemRequirementRules('Contoso App', 'msi', '{OLD}', updateOnlyAssignments);
    const rules = refreshUpdateOnlyRequirementRules('Contoso App', 'msi', '2408', true, previousRules, '{NEW}');

    expect(rules).toHaveLength(1);
    const rule = rules?.[0];
    expect(rule?.['@odata.type']).toBe('#microsoft.graph.win32LobAppPowerShellScriptRule');
    if (rule?.['@odata.type'] !== '#microsoft.graph.win32LobAppPowerShellScriptRule') {
      throw new Error('Expected a PowerShell script requirement rule');
    }
    const script = Buffer.from(rule.scriptContent, 'base64').toString('utf8');
    expect(script).toContain("DisplayName -like '*Contoso App*' -or $_.PSChildName -eq '{NEW}'");
    expect(script).not.toContain('$targetVersion');
  });

  it('updates the managed rule and keeps an unrelated MSI requirement', () => {
    const priorRule = buildCartItemRequirementRules('Contoso App', 'msi', '{APP}', updateOnlyAssignments, '1.0')![0];
    const prerequisite = buildCartItemRequirementRules('Prerequisite', 'msi', '{DEPENDENCY}', updateOnlyAssignments)![0];
    const newRule = buildCartItemRequirementRules('Contoso App', 'msi', '{APP}', updateOnlyAssignments, '2.0')![0];

    expect(refreshUpdateOnlyRequirementRules('Contoso App', 'msi', '2.0', true, [priorRule, prerequisite], '{APP}'))
      .toEqual([prerequisite, newRule]);
  });

  it('replaces the legacy MSI existence rule with the version-aware script', () => {
    const previousRules = buildCartItemRequirementRules('Contoso App', 'msi', '{APP}', updateOnlyAssignments);
    const newRules = buildCartItemRequirementRules('Contoso App', 'msi', '{APP}', updateOnlyAssignments, '2.0');

    expect(refreshUpdateOnlyRequirementRules('Contoso App', 'msi', '2.0', true, previousRules)).toEqual(newRules);
  });
});

describe('custom MSIX Update Only', () => {
  const identity = { wingetId: 'Custom.App', uninstallCommand: 'MSIX_UNINSTALL:Vendor.App', installScope: 'user' };
  const build = (type: string, item = identity, version = '2.1') =>
    buildCartItemRequirementRules('App', type, undefined, updateOnlyAssignments, version, item)!;
  it.each(['user', 'machine', 'system'])('uses package lookup for %s', installScope => {
    const rule = build('msix', { ...identity, installScope })[0];
    if (!('scriptContent' in rule)) throw new Error('Expected script');
    const script = Buffer.from(rule.scriptContent, 'base64').toString();
    expect(rule.runAsAccount).toBe(installScope === 'user' ? 'user' : 'system');
    expect(script).toContain(installScope === 'user' ? "Get-AppxPackage -Name 'Vendor.App'" :
      'Get-AppxProvisionedPackage -Online');
    if (installScope !== 'user') expect(script).toContain("DisplayName -eq 'Vendor.App'");
    expect(script).not.toMatch(/-AllUsers|HKLM|[^\x00-\x7f]/);
    expect(script).toContain('2.1.0.0');
  });
  it('refreshes only the managed rule and removes it when dropped', () => {
    const other = buildCartItemRequirementRules('Dependency', 'msi', '{OTHER}', updateOnlyAssignments)![0];
    const refreshed = refreshUpdateOnlyRequirementRules('App', 'msix', '3.0', true,
      [other, ...build('msix')], undefined, identity);
    expect(refreshed).toEqual([other, ...build('msix', identity, '3.0')]);
    expect(removeUpdateOnlyRequirementRules(refreshed)).toEqual([other]);
  });
  it('rejects invalid custom targets', () => {
    expect(() => build('msix', { ...identity, uninstallCommand: 'MSIX_UNINSTALL:bad name' })).toThrow();
    expect(() => build('msix', identity, '65536.0')).toThrow();
  });
  it.each(['msix', 'exe', 'msi'])('leaves catalog %s unchanged', type => {
    expect(build(type, { ...identity, wingetId: 'Vendor.App' })).toEqual(
      buildCartItemRequirementRules('App', type, undefined, updateOnlyAssignments, '2.1'));
  });
});
