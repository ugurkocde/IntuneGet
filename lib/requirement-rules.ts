/**
 * Update Only assigns the app as required, with an uninstall registry rule
 * that checks whether an existing installation is eligible for the update.
 * This also covers installations without the IntuneGet detection marker.
 */

import type {
  RequirementRule,
  RegistryRequirementRule,
  ScriptRequirementRule,
} from '@/types/intune';
import type { PackageAssignment } from '@/types/upload';
import { psAsciiStringExpression, psCommentContent } from '@/lib/powershell-encoding';

export function buildCartItemRequirementRules(
  displayName: string,
  installerType: string,
  productCode: string | undefined,
  assignments: PackageAssignment[] | undefined,
  version?: string
): RequirementRule[] | undefined {
  if (!assignments?.some((assignment) => assignment.intent === 'updateOnly')) {
    return undefined;
  }

  return generateRequirementRules(displayName, installerType, productCode, version);
}

const MSI_UNINSTALL_KEY = 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\';
const EXISTENCE_HEADER = '# Requirement rule: Check if app is already installed on this device';
const VERSION_HEADER = '# IntuneGet requirement rule: Update an older app installation';

function generateRequirementRules(
  displayName: string,
  installerType: string,
  productCode: string | undefined,
  version: string | undefined
): RequirementRule[] {
  const msiProductCode = installerType === 'msi' || installerType === 'wix' ? productCode : undefined;
  const normalizedVersion = typeof version === 'string' ? version.replace(/[^0-9.]/g, '') : '';
  // System.Version requires 2 to 4 non-negative Int32 components.
  if (normalizedVersion && /^[0-9]+(?:\.[0-9]+){1,3}$/.test(normalizedVersion) &&
      normalizedVersion.split('.').every((part) => Number(part) <= 2_147_483_647)) {
    return [generateUninstallRegistryScriptRule(displayName, normalizedVersion, msiProductCode)];
  }
  return msiProductCode
    ? [generateMsiRegistryRequirementRule(msiProductCode)]
    : [generateUninstallRegistryScriptRule(displayName)];
}

/**
 * Regenerate the managed rule for a new deployment version while retaining
 * other requirement rules. Some older jobs stored an MSI registry rule.
 * Return the original rules when there is no managed requirement to refresh.
 */
export function refreshUpdateOnlyRequirementRules(
  displayName: string,
  installerType: string,
  version: string,
  updateOnly: boolean,
  previousRules: RequirementRule[] | undefined,
  productCode?: string
): RequirementRule[] | undefined {
  const managedScripts = previousRules?.filter((rule) => {
    if (rule['@odata.type'] !== '#microsoft.graph.win32LobAppPowerShellScriptRule' ||
        typeof rule.scriptContent !== 'string') return false;
    const script = Buffer.from(rule.scriptContent, 'base64').toString('utf8');
    return script.startsWith(VERSION_HEADER) || (updateOnly && script.startsWith(EXISTENCE_HEADER));
  });
  const managedMsiRule = updateOnly && !managedScripts?.length
    ? previousRules?.find((rule): rule is RegistryRequirementRule =>
        rule['@odata.type'] === '#microsoft.graph.win32LobAppRegistryRule' &&
        rule.operationType === 'exists' && !rule.valueName && rule.keyPath?.startsWith(MSI_UNINSTALL_KEY) &&
        (previousRules.length === 1 || rule.keyPath === MSI_UNINSTALL_KEY + productCode)
      )
    : undefined;
  if (!updateOnly && !managedScripts?.length) return previousRules;

  const otherRules = previousRules?.filter((rule) => rule !== managedMsiRule && !managedScripts?.includes(rule));
  const rules = generateRequirementRules(
    displayName, installerType, productCode ?? managedMsiRule?.keyPath.slice(MSI_UNINSTALL_KEY.length), version
  );
  return [...(otherRules ?? []), ...rules];
}

/**
 * Generate a registry requirement rule for MSI apps.
 * Checks if the MSI product code exists in the uninstall registry.
 */
function generateMsiRegistryRequirementRule(
  productCode: string
): RegistryRequirementRule {
  return {
    '@odata.type': '#microsoft.graph.win32LobAppRegistryRule',
    ruleType: 'requirement',
    keyPath: `${MSI_UNINSTALL_KEY}${productCode}`,
    check32BitOn64System: false,
    operationType: 'exists',
  };
}

/**
 * Generate a PowerShell script requirement rule that searches the Windows
 * uninstall registry for the app by display name.
 *
 * Searches:
 * - HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*
 * - HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*
 * - HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*
 *
 * Returns True for any matching older or unparseable installation. Without a
 * target version, any match returns True.
 */
function generateUninstallRegistryScriptRule(
  displayName: string,
  targetVersion?: string,
  productCode?: string
): ScriptRequirementRule {
  // Encode the display name for PowerShell. The pattern source text is ASCII
  // only, so it reads the same whether the script is decoded as UTF-8 or ANSI.
  const namePattern = psAsciiStringExpression(`*${displayName}*`);

  // Major MSI upgrades may use a different product code. Match the old
  // installation by display name in that case.
  const match = `$_.DisplayName -like ${namePattern}` +
    (productCode ? ` -or $_.PSChildName -eq ${psAsciiStringExpression(productCode)}` : '');
  const scriptLines = [
    targetVersion ? VERSION_HEADER : EXISTENCE_HEADER,
    // The whole script stays ASCII; other characters in the comment become '?'.
    `# App: ${psCommentContent(displayName).replace(/[^\x20-\x7E]/g, '?')}`,
    '$ErrorActionPreference = "SilentlyContinue"',
    ...(targetVersion ? [`$targetVersion = [version]'${targetVersion}'`] : []),
    '',
    '$uninstallPaths = @(',
    '    "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*",',
    '    "HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*",',
    '    "HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*"',
    ')',
    '',
    'foreach ($path in $uninstallPaths) {',
    '    $apps = Get-ItemProperty $path -ErrorAction SilentlyContinue |',
    `        Where-Object { ${match} }`,
    ...(targetVersion ? [
      '    foreach ($app in $apps) {',
      "        $versionText = [string]$app.DisplayVersion -replace '[^0-9.]', ''",
      '        $installedVersion = $null',
      '        if (-not [version]::TryParse($versionText, [ref]$installedVersion) -or $installedVersion -lt $targetVersion) {',
      '            Write-Output "True"',
      '            exit 0',
      '        }',
      '    }',
    ] : [
      '    if ($apps) {',
      '        Write-Output "True"',
      '        exit 0',
      '    }',
    ]),
    '}',
    '',
    'Write-Output "False"',
    'exit 0',
  ];

  const scriptContent = scriptLines.join('\r\n');
  const base64Script = Buffer.from(scriptContent, 'utf-8').toString('base64');

  return {
    '@odata.type': '#microsoft.graph.win32LobAppPowerShellScriptRule',
    ruleType: 'requirement',
    displayName: `Check if ${displayName} is installed`,
    scriptContent: base64Script,
    enforceSignatureCheck: false,
    runAs32Bit: false,
    runAsAccount: 'system',
    operationType: 'boolean',
    operator: 'equal',
    comparisonValue: 'True',
  };
}
