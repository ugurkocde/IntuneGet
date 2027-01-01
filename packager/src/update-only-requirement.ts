import { msixRequirementScript, uninstallRequirementScript } from './update-only-scripts';

interface AppIdentity {
  displayName?: string;
  intuneDisplayName?: string;
  productCode?: string;
  msixName?: string;
}

const uninstallKey = 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\';

function matchesProduct(code: string, expected?: string): boolean {
  return /^\{[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\}$/i.test(code) &&
    (!expected || expected.toLowerCase() === code.toLowerCase());
}

function validVersion(value: string, maximum: number): boolean {
  return /^\d+(?:\.\d+){3}$/.test(value) && value.split('.').every(part => Number(part) <= maximum);
}

// Rebuild the complete managed script. A header or a matching rule label alone
// cannot distinguish an installation check from an unconditional True.
function matchesScript(rule: Record<string, unknown>, identity: AppIdentity): boolean {
  if (rule.operationType !== 'boolean' || rule.operator !== 'equal' || rule.comparisonValue !== 'True' ||
      rule.enforceSignatureCheck !== false || rule.runAs32Bit !== false ||
      (rule.runAsAccount !== 'system' && rule.runAsAccount !== 'user') ||
      typeof rule.displayName !== 'string' || typeof rule.scriptContent !== 'string') return false;
  const name = /^Check if ([\s\S]+) is installed$/.exec(rule.displayName)?.[1];
  if (!name?.trim() || !/[^\s*?]/.test(name)) return false;
  const script = Buffer.from(rule.scriptContent, 'base64').toString('utf8');
  if (Buffer.from(script).toString('base64') !== rule.scriptContent) return false;
  const target = /\[version\]::TryParse\('([^']+)', \[ref\]\$target\)/.exec(script)?.[1];
  if (target) {
    return /^[A-Za-z0-9.-]{3,50}$/.test(name) && validVersion(target, 65535) &&
      (identity.msixName ? name === identity.msixName : !identity.displayName) &&
      script === msixRequirementScript(name, rule.runAsAccount === 'user', target);
  }
  if (identity.msixName || rule.runAsAccount !== 'system') return false;
  if (identity.displayName && name !== identity.displayName && name !== identity.intuneDisplayName) return false;
  const version = /^\$targetVersion = \[version\]'([^']+)'/m.exec(script)?.[1];
  const code = / -or \$_\.PSChildName -eq '([^']+)' \}$/m.exec(script)?.[1];
  return (!version || validVersion(version, 2147483647)) && (!code || matchesProduct(code, identity.productCode)) &&
    script === uninstallRequirementScript(name, version, code);
}

export function hasUpdateOnlyRequirement(rules: unknown, identity: AppIdentity = {}): boolean {
  if (!Array.isArray(rules)) return false;
  return rules.some((rule: unknown) => {
    if (!rule || typeof rule !== 'object' || !('ruleType' in rule) || rule.ruleType !== 'requirement') return false;
    const item = rule as Record<string, unknown>;
    if (item['@odata.type'] === '#microsoft.graph.win32LobAppPowerShellScriptRule') return matchesScript(item, identity);
    return !identity.msixName && item['@odata.type'] === '#microsoft.graph.win32LobAppRegistryRule' &&
      item.operationType === 'exists' && item.check32BitOn64System === false &&
      item.valueName == null && item.comparisonValue == null && (item.operator ?? 'notConfigured') === 'notConfigured' &&
      typeof item.keyPath === 'string' && item.keyPath.startsWith(uninstallKey) &&
      matchesProduct(item.keyPath.slice(uninstallKey.length), identity.productCode);
  });
}
