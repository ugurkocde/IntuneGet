import { psAsciiStringExpression, psCommentContent } from './powershell-encoding';

const EXISTENCE_HEADER = '# Requirement rule: Check if app is already installed on this device';
const VERSION_HEADER = '# IntuneGet requirement rule: Update an older app installation';

export function uninstallRequirementScript(
  displayName: string,
  targetVersion?: string,
  productCode?: string
): string {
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

  return scriptLines.join('\r\n');
}

export function msixRequirementScript(name: string, user: boolean, target: string): string {
  const lookup = user
    ? `Get-AppxPackage -Name '${name}' -ErrorAction Stop`
    : `Get-AppxProvisionedPackage -Online -ErrorAction Stop | Where-Object { $_.DisplayName -eq '${name}' }`;
  return [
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
}
