/**
 * Update Only assigns the app as required, with a requirement rule
 * that checks whether an existing installation is eligible for the update.
 * This also covers installations without the IntuneGet detection marker.
 */

import { isCustomPackage } from '@/lib/custom-package';
import { isMsixPackageName, isMsixVersion, msixPackageFromMarker } from '@/lib/custom-msix';
import type {
  RequirementRule,
  RegistryRequirementRule,
  ScriptRequirementRule,
  ScriptDetectionRule,
} from '@/types/intune';
import type { PackageAssignment } from '@/types/upload';
import { psAsciiStringExpression, psCommentContent } from '@/lib/powershell-encoding';

interface PackageIdentity {
  wingetId?: string;
  sourceType?: string;
  uninstallCommand?: unknown;
  installScope?: unknown;
}

function customMsixTarget(installerType: string, item?: PackageIdentity) {
  if (installerType !== 'msix' || !item || !isCustomPackage(item)) return;
  const name = msixPackageFromMarker(item.uninstallCommand);
  if (!isMsixPackageName(name)) throw new Error('Invalid MSIX package name');
  return { name, user: item.installScope === 'user' };
}

export function buildCartItemRequirementRules(
  displayName: string,
  installerType: string,
  productCode: string | undefined,
  assignments: PackageAssignment[] | undefined,
  version?: string,
  item?: PackageIdentity
): RequirementRule[] | undefined {
  if (!assignments?.some((assignment) => assignment.intent === 'updateOnly')) {
    return undefined;
  }

  return generateRequirementRules(displayName, installerType, productCode, version, false, item);
}

const MSI_UNINSTALL_KEY = 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\';
const EXISTENCE_HEADER = '# Requirement rule: Check if app is already installed on this device';
const VERSION_HEADER = '# IntuneGet requirement rule: Update an older app installation';

function generateRequirementRules(
  displayName: string,
  installerType: string,
  productCode: string | undefined,
  version: string | undefined,
  refreshing = false,
  item?: PackageIdentity
): RequirementRule[] {
  const msix = customMsixTarget(installerType, item);
  if (msix) return [generateMsixRule(msix.name, msix.user, version)];
  const msiProductCode = installerType === 'msi' || installerType === 'wix' ? productCode : undefined;
  // Read the whole first numeric run so a version with more than four parts stays invalid.
  const parts = (typeof version === 'string' ? version : '').match(/\d+(?:\.\d+)*/)?.[0].split('.') ?? [];
  if (parts.length >= 2 && parts.length <= 4 && parts.every((part) => Number(part) <= 2_147_483_647)) {
    const targetVersion = [...parts, '0', '0'].slice(0, 4).join('.');
    return [generateUninstallRegistryScriptRule(displayName, targetVersion, msiProductCode)];
  }
  return msiProductCode && !refreshing
    ? [generateMsiRegistryRequirementRule(msiProductCode)]
    : [generateUninstallRegistryScriptRule(displayName, undefined, msiProductCode)];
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
  productCode?: string,
  item?: PackageIdentity
): RequirementRule[] | undefined {
  const customMsix = installerType === 'msix' && item && isCustomPackage(item);
  const otherRules = removeUpdateOnlyRequirementRules(previousRules, productCode, updateOnly, !customMsix);
  if (!updateOnly && otherRules === previousRules) return previousRules;

  const rules = generateRequirementRules(
    displayName, installerType, productCode ?? findManagedMsiRule(previousRules, productCode)?.keyPath.slice(MSI_UNINSTALL_KEY.length),
    version, true, item
  );
  return [...(otherRules ?? []), ...rules];
}

function findManagedMsiRule(previousRules: RequirementRule[] | undefined, productCode?: string) {
  return previousRules?.find((rule): rule is RegistryRequirementRule =>
    rule['@odata.type'] === '#microsoft.graph.win32LobAppRegistryRule' &&
    rule.operationType === 'exists' && !rule.valueName && rule.keyPath?.startsWith(MSI_UNINSTALL_KEY) &&
    (previousRules.length === 1 || rule.keyPath === MSI_UNINSTALL_KEY + productCode)
  );
}

export function isManagedRequirementScript(rule: { ruleType: string; '@odata.type': string }, includeLegacy = true) {
  if (rule.ruleType !== 'requirement' || rule['@odata.type'] !== '#microsoft.graph.win32LobAppPowerShellScriptRule' ||
      !('scriptContent' in rule) || typeof rule.scriptContent !== 'string') return false;
  const script = Buffer.from(rule.scriptContent, 'base64').toString('utf8');
  return script.startsWith(VERSION_HEADER) || (includeLegacy && script.startsWith(EXISTENCE_HEADER));
}

export function removeUpdateOnlyRequirementRules(
  previousRules: RequirementRule[] | undefined,
  productCode?: string,
  includeLegacy = true,
  includeMsi = true
): RequirementRule[] | undefined {
  const managedScripts = previousRules?.filter(rule => isManagedRequirementScript(rule, includeLegacy));
  const managedMsiRule = includeMsi && includeLegacy && !managedScripts?.length ? findManagedMsiRule(previousRules, productCode) : undefined;
  if (!managedMsiRule && !managedScripts?.length) return previousRules;
  const rules = previousRules?.filter((rule) => rule !== managedMsiRule && !managedScripts?.includes(rule));
  return rules?.length ? rules : undefined;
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
 * - HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\* (SYSTEM account)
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
      "        if ([string]$app.DisplayVersion -match '(\\d+(?:\\.\\d+)*)') {",
      '            $versionText = $Matches[1]',
      '        } else {',
      "            $versionText = ''",
      '        }',
      '        $installedVersion = $null',
      '        if ([version]::TryParse($versionText, [ref]$installedVersion)) {',
      '            $installedVersion = [version]::new(',
      '                $installedVersion.Major, $installedVersion.Minor,',
      '                [math]::Max($installedVersion.Build, 0), [math]::Max($installedVersion.Revision, 0))',
      '            if ($installedVersion -ge $targetVersion) { continue }',
      '        }',
      '        Write-Output "True"',
      '        exit 0',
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
  return scriptRequirement(displayName, Buffer.from(scriptContent, 'utf-8').toString('base64'), 'system');
}

function scriptRequirement(displayName: string, base64Script: string, account: 'system' | 'user'): ScriptRequirementRule {
  return {
    '@odata.type': '#microsoft.graph.win32LobAppPowerShellScriptRule',
    ruleType: 'requirement',
    displayName: `Check if ${displayName} is installed`,
    scriptContent: base64Script,
    enforceSignatureCheck: false,
    runAs32Bit: false,
    runAsAccount: account,
    operationType: 'boolean',
    operator: 'equal',
    comparisonValue: 'True',
  };
}

function generateMsixRule(name: string, user: boolean, version?: string): ScriptRequirementRule {
  if (!isMsixVersion(version)) throw new Error('Invalid MSIX version');
  const target = [...version.split('.').map(Number), 0, 0].slice(0, 4).join('.');
  const lookup = user
    ? `Get-AppxPackage -Name '${name}' -ErrorAction Stop`
    : `Get-AppxProvisionedPackage -Online -ErrorAction Stop | Where-Object { $_.DisplayName -eq '${name}' }`;
  const script = [
    VERSION_HEADER,
    'try {',
    '    $target = $null',
    `    if (-not [version]::TryParse('${target}', [ref]$target)) { Write-Output "False"; exit 0 }`,
    `    $packages = @(${lookup})`,
    '    foreach ($package in $packages) {',
    '        $installed = $null',
    '        if (-not [version]::TryParse([string]$package.Version, [ref]$installed)) { continue }',
    '        $normalized = [version]::new($installed.Major, $installed.Minor, [Math]::Max(0, $installed.Build), [Math]::Max(0, $installed.Revision))',
    '        if ($normalized -ge $target) { Write-Output "False"; exit 0 }',
    '    }',
    '    Write-Output ($packages.Count -gt 0)',
    '} catch { Write-Output "False" }',
    'exit 0',
  ].join('\r\n');
  return scriptRequirement(name, Buffer.from(script, 'ascii').toString('base64'), user ? 'user' : 'system');
}

export function validUninstallVersion(version: string): boolean {
  if (typeof version !== 'string') return false;
  const parts = version.split('.');
  return parts.length >= 2 && parts.length <= 4 &&
    parts.every(part => /^\d+$/.test(part) && Number(part) <= 2_147_483_647);
}

export function uninstallDetectionRule(
  displayName: string, _installerType: string, productCode: string | undefined,
  version: string, scope?: string | null, aliases: string[] = [], codes: string[] = []
): ScriptDetectionRule {
  if (!displayName.trim() || !validUninstallVersion(version)) throw new Error('Invalid uninstall registry target');
  const target = [...version.split('.'), '0', '0'].slice(0, 4).map(Number).join('.');
  const keys = productCode?.trim() ? [...codes, productCode.trim()] : codes;
  const literals = (values: string[]) => [...new Set(values)].map(value => psAsciiStringExpression(value)).join(', ');
  // Under SYSTEM an installation for any loaded user counts.
  const userPaths = scope?.toLowerCase() === 'user' ? String.raw`
if ([Security.Principal.WindowsIdentity]::GetCurrent().IsSystem) {
    $hives = Get-ChildItem 'Registry::HKEY_USERS' -ErrorAction SilentlyContinue
    foreach ($hive in $hives) {
        if ($hive.PSChildName -match '^S-1-(5-21|12-1)(-\d+){4}$') {
            $uninstallPaths += "Registry::HKEY_USERS\$($hive.PSChildName)\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"
        }
    }
} else {
    $uninstallPaths += "HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"
}` : '';
  const script = String.raw`# IntuneGet uninstall detection
$ErrorActionPreference = 'Stop'
$targetVersion = [version]'${target}'
$name = ${psAsciiStringExpression(displayName.trim())}
$aliases = [Collections.Generic.HashSet[string]]::new([string[]]@(${literals(aliases)}), [StringComparer]::OrdinalIgnoreCase)
$codes = [Collections.Generic.HashSet[string]]::new([string[]]@(${literals(keys)}), [StringComparer]::OrdinalIgnoreCase)
$languages = [Globalization.CultureInfo]::GetCultures('SpecificCultures').Name -match '^[a-z]{2}-[a-z]{2}$'
$token = '(?:(?:-\s+)?v?[0-9]+(?:\.[0-9]+){1,3}|(?:x86|x64|arm64|32-bit|64-bit)(?:\s+edition)?|' + ($languages -join '|') + ')'
$suffix = '^(?:\s+(?:' + $token + '|\(' + $token + '(?:\s+' + $token + ')*\)))+$'
$uninstallPaths = @(
    "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
    "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"
)${userPaths}
foreach ($path in $uninstallPaths) {
    $root = $null
    try {
        $root = Get-Item -LiteralPath $path
        foreach ($key in $root.GetSubKeyNames()) {
            $app = $null
            try {
                $app = $root.OpenSubKey($key)
                $display = ([string]$app.GetValue('DisplayName')).Trim()
                $comparison = [StringComparison]::OrdinalIgnoreCase
                if (!$display.Equals($name, $comparison) -and
                    !$aliases.Contains($display) -and
                    !$codes.Contains($key) -and
                    !($display.StartsWith($name, $comparison) -and $display.Substring($name.Length) -match $suffix)) { continue }
                $value = $app.GetValue('DisplayVersion')
                if ($value -isnot [string] -or $value -notmatch '^[0-9]+(?:\.[0-9]+){1,3}$') { continue }
                $v = [version]$value
                $installed = [version]::new($v.Major, $v.Minor, [math]::Max($v.Build, 0), [math]::Max($v.Revision, 0))
                if ($installed -ge $targetVersion) {
                    Write-Output "True"
                    exit 0
                }
            } catch { continue } finally { if ($app) { $app.Close() } }
        }
    } catch { continue } finally { if ($root) { $root.Close() } }
}
exit 1`;
  return {
    type: 'script', enforceSignatureCheck: false, runAs32Bit: false,
    scriptContent: script.replace(/\r?\n/g, '\r\n'),
  };
}
