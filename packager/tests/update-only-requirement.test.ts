import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildCartItemRequirementRules } from '@/lib/requirement-rules';
import { hasUpdateOnlyRequirement } from '../src/update-only-requirement';

const code = '{12345678-1234-1234-1234-123456789012}';
const displayName = 'Contoso App';
const msixName = 'Vendor.App';
const generate = (type: string, version?: string, installScope?: string, name = displayName) =>
  buildCartItemRequirementRules(name, type, type === 'msi' ? code : undefined,
    [{ type: 'allDevices', intent: 'updateOnly' }], version,
    type === 'msix' ? { wingetId: 'Custom.App', uninstallCommand: 'MSIX_UNINSTALL:Vendor.App', installScope } : undefined)![0];

describe('Update Only installation checks', () => {
  // Hashes of the decoded scripts from the original web generator, including CRLF.
  it.each([
    ['exe', undefined, undefined, '583012e5ffc582c91185a28de28ccb7d8668f644c45929329331b209c9a89b39'],
    ['exe', '2.1', undefined, '8f923c7dad44814955b7fda46843ad2501d0e8562390ab11d8a59c1925c2e663'],
    ['msix', '2.1', 'user', '46a7f9ef45d8299feed634003d82b2d454fb1fb3baa6965798e67b7b288e12a1'],
    ['msix', '2.1', 'machine', '220b2f02376e26ad1effd05b3f02b0281d33438f9197e6cde071a8e818df4942'],
  ] as const)('accepts unchanged %s %s %s scripts', (type, version, scope, hash) => {
    const rule = generate(type, version, scope);
    if (!('scriptContent' in rule)) throw new Error('Expected generated script');
    expect(createHash('sha256').update(Buffer.from(rule.scriptContent, 'base64')).digest('hex')).toBe(hash);
    expect(hasUpdateOnlyRequirement([rule], type === 'msix' ? { msixName } : { displayName })).toBe(true);
    expect(hasUpdateOnlyRequirement([rule], { displayName: 'Another', msixName: 'Another' })).toBe(false);
  });

  it('matches encoded names and an Intune name override', () => {
    const intuneDisplayName = "Éditeur's App";
    const rule = generate('exe', '2.1', undefined, intuneDisplayName);
    expect(hasUpdateOnlyRequirement([rule], { displayName, intuneDisplayName })).toBe(true);
    expect(hasUpdateOnlyRequirement([rule], { displayName })).toBe(false);
  });

  it('checks MSI identities in registry and version rules', () => {
    for (const rule of [generate('msi'), generate('msi', '2.1')]) {
      expect(hasUpdateOnlyRequirement([rule], { displayName, productCode: code })).toBe(true);
      expect(hasUpdateOnlyRequirement([rule], { displayName, productCode: code.replace('1', '2') })).toBe(false);
    }
  });

  it('rejects altered conditions and scripts even with the original header', () => {
    const rule = generate('exe', '2.1');
    if (!('scriptContent' in rule)) throw new Error('Expected generated script');
    const script = Buffer.from(rule.scriptContent, 'base64').toString();
    for (const change of [{ comparisonValue: 'False' }, { operator: 'notEqual' }, { ruleType: 'detection' },
      { scriptContent: rule.scriptContent + '!' }, { scriptContent: Buffer.from(script.replace('"False"', '"True"')).toString('base64') },
      { runAsAccount: 'user' }, { scriptContent: '' }]) {
      expect(hasUpdateOnlyRequirement([{ ...rule, ...change }])).toBe(false);
    }
  });
});
