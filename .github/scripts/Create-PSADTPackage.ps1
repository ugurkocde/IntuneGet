<#
.SYNOPSIS
    Creates a PSADT (PSAppDeployToolkit) package for Intune deployment.
.DESCRIPTION
    This script is called by the GitHub Actions workflow to generate the
    Invoke-AppDeployToolkit.ps1 deployment script based on installer type
    and configuration. All inputs are read from environment variables to
    avoid PowerShell parsing issues with special characters.
.NOTES
    Required environment variables:
    - INPUT_JOB_ID: Unique job identifier for callback tracking
    - INPUT_CALLBACK_URL: URL to send progress callbacks
    - INPUT_SILENT_SWITCHES: Silent installation switches for the installer
    - INPUT_UNINSTALL_COMMAND: Command to uninstall the application
    - INPUT_DISPLAY_NAME: Application display name
    - INPUT_PUBLISHER: Application publisher
    - INPUT_VERSION: Application version
    - INPUT_WINGET_ID: Winget package identifier
    - INPUT_INSTALLER_TYPE: Type of installer (exe, msi, msix, etc.)
#>

# Leave five minutes for the rest of the deployment within the 60-minute run limit.
$MainInstallerTimeoutMinutes = 55

# Every value embedded in the generated deployment script goes through one of
# these encoders. PowerShell ends a single-quoted string at U+0027 and at the
# typographic quotes U+2018 to U+201B, and a double-quoted string at U+0022 and
# U+201C to U+201E. It also expands $ and backtick escapes in double-quoted
# strings. Keep packager/src/powershell-encoding.ts in sync.
function ConvertTo-PSSingleQuotedContent {
    param([AllowNull()][AllowEmptyString()][string]$Value)
    return [System.Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent($Value)
}

function Get-InstallTitle {
    param($Config, [string]$Vendor, [string]$Name, [string]$AppVersion, [string]$Architecture)
    $pattern = $Config.installTitlePattern
    if ($pattern -isnot [string] -or !$pattern -or $pattern.Length -gt 256) { return '' }

    if ($Config.omitVendorWhenNamePrefixed -is [bool] -and $Config.omitVendorWhenNamePrefixed -and
        $Name.StartsWith($Vendor, [StringComparison]::OrdinalIgnoreCase) -and
        ($Name.Length -eq $Vendor.Length -or $Name[$Vendor.Length] -match '[\s\uFEFF]')) {
        $Vendor = ''
    }
    $tokens = @{
        AppVendor = $Vendor
        AppName = $Name
        AppVersion = $AppVersion
        AppArch = if ($Architecture) { $Architecture } else { 'x64' }
        AppLang = 'EN'
    }
    $title = $pattern -creplace '\{(AppVendor|AppName|AppVersion|AppArch|AppLang)\}', { $tokens[$_.Groups[1].Value] }
    $title = ($title -replace '\u0085', ' ' -replace '\p{Cc}', '' -replace '[\s\uFEFF]+', ' ').Trim()
    if ($title.Length -gt 128) {
        $limit = if ([char]::IsHighSurrogate($title[127])) { 127 } else { 128 }
        $title = $title.Substring(0, $limit).TrimEnd()
    }
    return $title
}

# Author hooks run only in the generated deployment, never on the generator host.
# These syntax/control-flow checks prevent mistakes; they are NOT a sandbox.
function Get-PostPowerShellHook {
    param([AllowNull()]$Value, [string]$Name)
    if ($Value -isnot [string]) { throw "PSADT $Name must be a string." }
    if ($Value.Length -gt 8192) { throw "PSADT $Name exceeds 8192 characters." }
    for ($i = 0; $i -lt $Value.Length; $i++) {
        $c = $Value[$i]
        if ([char]::IsHighSurrogate($c)) {
            if ($i + 1 -ge $Value.Length -or -not [char]::IsLowSurrogate($Value[$i + 1])) { throw "PSADT $Name contains an invalid Unicode sequence." }
            $i++
        } elseif ([char]::IsLowSurrogate($c)) {
            throw "PSADT $Name contains an invalid Unicode sequence."
        } elseif (([int]$c -lt 32 -and [int]$c -notin @(9, 10, 13)) -or [int]$c -eq 127) {
            throw "PSADT $Name contains an unsupported control character."
        }
    }
    if ([string]::IsNullOrWhiteSpace($Value)) { return '' }
    # Reject directives anywhere before parsing, including after comments or bare CR.
    # This deliberately refuses the word in strings/comments to avoid parser resolution.
    if ($Value -match '(?i)(?<![\w$-])using(?![\w-])|#requires\b') { throw "PSADT $Name cannot contain using or requires directives." }
    $hookTokens = $null; $hookErrors = $null
    $hookAst = [System.Management.Automation.Language.Parser]::ParseInput($Value, [ref]$hookTokens, [ref]$hookErrors)
    if ($hookErrors.Count -gt 0) {
        # ParseError.Message and Extent may disclose author text or secrets.
        $position = $hookErrors[0].Extent.StartScriptPosition
        throw "PSADT $Name has $($hookErrors.Count) syntax error(s); first at $($position.LineNumber):$($position.ColumnNumber)."
    }
    $invalidControl = @($hookAst.FindAll({ param($node)
        if ($node -is [System.Management.Automation.Language.ExitStatementAst]) { return $true }
        if ($node -is [System.Management.Automation.Language.BreakStatementAst] -or
            $node -is [System.Management.Automation.Language.ContinueStatementAst]) {
            # Labelled/dynamic jumps may reach a deployment scope outside the hook.
            if ($null -ne $node.Label) { return $true }
            $parent = $node.Parent
            while ($null -ne $parent -and $parent -isnot [System.Management.Automation.Language.ScriptBlockAst]) {
                if ($parent -is [System.Management.Automation.Language.LoopStatementAst] -or
                    $parent -is [System.Management.Automation.Language.SwitchStatementAst]) { return $false }
                $parent = $parent.Parent
            }
            return $true
        }
        return $false
    }, $true))
    if ($invalidControl.Count -gt 0) { throw "PSADT $Name contains exit or non-local loop control." }
    return $Value
}

function Get-PostPowerShellHookLines {
    param([string]$Text, [string]$Phase)
    if ([string]::IsNullOrWhiteSpace($Text)) { return }
    $escaped = ConvertTo-PSSingleQuotedContent $Text
    $hash = [System.Security.Cryptography.SHA256]::Create()
    try { $digest = ([BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($Text)))).Replace('-', '').Substring(0, 12) }
    finally { $hash.Dispose() }
    $variable = 'intuneGetPost' + $Phase + 'Script'
    # Interpolate the encoder result as literal string data, never as generator code.
    @(
        ''
        "    Write-ADTLogEntry -Message 'Executing custom post-$($Phase.ToLowerInvariant()) PowerShell ($($Text.Length) chars, sha256 $digest)' -Source '$($Phase)-ADTDeployment'"
        ('    $' + $variable + " = '$escaped'")
        ('    & ([System.Management.Automation.ScriptBlock]::Create($' + $variable + '))')
    )
}

function ConvertTo-PSDoubleQuotedContent {
    param([AllowNull()][AllowEmptyString()][string]$Value)
    return $Value -replace '[`$"\u201C-\u201E]', '`$0'
}

# Comment text stays on one line and can never close a block comment.
function ConvertTo-PSCommentContent {
    param([AllowNull()][AllowEmptyString()][string]$Value)
    return [System.Management.Automation.Language.CodeGeneration]::EscapeBlockCommentContent(
        ($Value -replace '[\x00-\x1F\x7F\u0085\u2028\u2029]+', ' '))
}

# Text written to the GitHub Actions log stays on one line and can never form
# a workflow command, whatever a manifest or configuration value contains. The
# runner reads ::command:: only at the start of a line, but the legacy
# ##[command] form anywhere in a line, so every ##[ is broken up.
function ConvertTo-LogSafeText {
    param([AllowNull()][AllowEmptyString()][string]$Value)
    $text = ([string]$Value -replace '\p{Cf}', '') -replace '[\p{Cc}\p{Zl}\p{Zp}]+', ' '
    return ($text -replace '^(\s*)::', '$1: :') -replace '##\[', '# #['
}

# True when an uninstall value carries an internal REGISTRY_UNINSTALL or
# MSIX_UNINSTALL marker that is not one of the exact marker forms, including a
# marker hidden behind invisible or lookalike characters such as a zero-width
# space, U+0085 or full-width letters. Mirrors isMalformedUninstallMarker in
# packager/src/job-processor.ts.
function Test-IntuneGetMalformedUninstallMarker {
    param([AllowNull()][AllowEmptyString()][string]$Value)
    if ([string]$Value -cmatch '^MSIX_UNINSTALL:') {
        return $false
    }
    $probe = [string]$Value
    try {
        $probe = $probe.Normalize([System.Text.NormalizationForm]::FormKC)
    } catch {
        # An invalid surrogate cannot be normalized; inspect the raw text.
        $probe = [string]$Value
    }
    # .NET matches UTF-16 code units, so \p{Cf} misses astral format characters
    # such as U+E0020. NFKC has already folded astral lookalike letters to
    # ASCII, so every remaining surrogate (\p{Cs}) is removed as well.
    $probe = $probe -replace '[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]', ''
    # A following letter or digit is a different word (registry_uninstaller.exe).
    return $probe -match '(?:REGISTRY|MSIX)_UNINSTALL(?![A-Za-z0-9])'
}

# Numbers from the customer configuration are embedded as bare tokens.
function ConvertTo-PSUnsignedIntegerLiteral {
    param($Value, [string]$Name)
    $parsedValue = [uint32]0
    if (-not [uint32]::TryParse(
            [string]$Value,
            [System.Globalization.NumberStyles]::None,
            [System.Globalization.CultureInfo]::InvariantCulture,
            [ref]$parsedValue)) {
        throw "PSADT $Name must be a whole number from 0 through $([uint32]::MaxValue)."
    }
    return $parsedValue.ToString([System.Globalization.CultureInfo]::InvariantCulture)
}

# Read inputs from environment variables (avoids PowerShell parsing issues with special chars)
$JobId = $env:INPUT_JOB_ID
$CallbackUrl = $env:INPUT_CALLBACK_URL
$SilentSwitches = $env:INPUT_SILENT_SWITCHES
$InstallerSuccessCodes = @()
if (-not [string]::IsNullOrWhiteSpace($env:INPUT_INSTALLER_SUCCESS_CODES)) {
    try {
        $InstallerSuccessCodes = @($env:INPUT_INSTALLER_SUCCESS_CODES | ConvertFrom-Json -ErrorAction Stop)
    }
    catch {
        throw 'INPUT_INSTALLER_SUCCESS_CODES must be a JSON array of integer exit codes.'
    }
}
$InstallerSuccessCodes = @($InstallerSuccessCodes | ForEach-Object {
    $parsedCode = 0
    if (-not [int]::TryParse([string]$_, [ref]$parsedCode)) {
        throw "Invalid installer success exit code: $(ConvertTo-LogSafeText $_)"
    }
    $parsedCode
} | Sort-Object -Unique)
$appSuccessExitCodesLiteral = (@(0) + $InstallerSuccessCodes | Sort-Object -Unique) -join ', '
$UninstallCommand = $env:INPUT_UNINSTALL_COMMAND
$DisplayName = $env:INPUT_DISPLAY_NAME
$Publisher = $env:INPUT_PUBLISHER
$Version = $env:INPUT_VERSION
$WingetId = $env:INPUT_WINGET_ID
$InstallerType = $env:INPUT_INSTALLER_TYPE
$NestedInstallerType = $env:INPUT_NESTED_INSTALLER_TYPE
$NestedInstallerPath = $env:INPUT_NESTED_INSTALLER_PATH
$InstallScope = if ($env:INPUT_INSTALL_SCOPE) { $env:INPUT_INSTALL_SCOPE } else { 'machine' }
$IsUserScope = $InstallScope -eq 'user'
$PackageDependencies = @()
if (-not [string]::IsNullOrWhiteSpace($env:INPUT_PACKAGE_DEPENDENCIES)) {
    try {
        $PackageDependencies = @($env:INPUT_PACKAGE_DEPENDENCIES | ConvertFrom-Json -ErrorAction Stop)
    }
    catch {
        throw 'INPUT_PACKAGE_DEPENDENCIES must be a JSON array.'
    }
}
if ($PackageDependencies.Count -gt 8) {
    throw 'INPUT_PACKAGE_DEPENDENCIES cannot contain more than 8 packages.'
}

foreach ($dependency in $PackageDependencies) {
    if ([string]::IsNullOrWhiteSpace([string]$dependency.packageIdentifier) -or
        [string]::IsNullOrWhiteSpace([string]$dependency.version) -or
        [string]::IsNullOrWhiteSpace([string]$dependency.fileName) -or
        [string]::IsNullOrWhiteSpace([string]$dependency.installerSha256)) {
        throw 'Every package dependency must include an identifier, version, filename, and SHA-256.'
    }
    $dependencyIdentifier = [string]$dependency.packageIdentifier
    $dependencyInstallerType = ([string]$dependency.installerType).ToLowerInvariant()
    $isVCRedistributable = $dependencyIdentifier -match '^Microsoft\.VCRedist\.[A-Za-z0-9+.-]+\.(x86|x64|arm64)$'
    $isDotNetDesktopRuntime = $dependencyIdentifier -match '^Microsoft\.DotNet\.DesktopRuntime\.\d+$'
    $isDotNetAspNetCoreRuntime = $dependencyIdentifier -match '^Microsoft\.DotNet\.AspNetCore\.\d+$'
    $isRProject = [string]::Equals($dependencyIdentifier, 'RProject.R', [StringComparison]::Ordinal)
    $isWindowsAppRuntime = [string]::Equals($dependencyIdentifier, 'Microsoft.WindowsAppRuntime.2', [StringComparison]::OrdinalIgnoreCase)
    $isEdgeWebView2Runtime = $dependencyIdentifier -eq 'Microsoft.EdgeWebView2Runtime'
    $isPowerShell = $dependencyIdentifier -eq 'Microsoft.PowerShell'
    $isVCLibsDesktop = $dependencyIdentifier -eq 'Microsoft.VCLibs.Desktop.14'
    $isVCLibs = $isVCLibsDesktop -or ($dependencyIdentifier -eq 'Microsoft.VCLibs.14')
    if (-not ($isVCRedistributable -or $isDotNetDesktopRuntime -or $isDotNetAspNetCoreRuntime -or $isRProject -or $isWindowsAppRuntime -or $isEdgeWebView2Runtime -or $isPowerShell -or $isVCLibs)) {
        throw "Package dependency is not in the reviewed redistribution allowlist: $(ConvertTo-LogSafeText $dependency.packageIdentifier)"
    }
    $reviewedInstallerTypes = if ($isPowerShell) {
        @('msi', 'wix')
    }
    elseif ($isVCLibs) {
        @('zip')
    }
    elseif ($isRProject) {
        @('inno')
    }
    elseif ($isWindowsAppRuntime) {
        @('portable')
    }
    elseif ($isEdgeWebView2Runtime) {
        @('exe')
    }
    else {
        @('exe', 'burn')
    }
    if ($dependencyInstallerType -notin $reviewedInstallerTypes) {
        throw "Package dependency uses an unreviewed installer type: $(ConvertTo-LogSafeText $dependency.installerType)"
    }
    if ($isRProject) {
        $rVersion = [string]$dependency.version
        $rMinimum = [string]$dependency.minimumVersion
        $rSha = [string]$dependency.installerSha256
        $rBase = 'https://cloud.r-project.org/bin/windows/base'
        $rFile = "R-$rVersion-win.exe"
        if ($IsUserScope -or [string]$dependency.fileName -notmatch '\.exe\z' -or
            $rVersion -notmatch '\A(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}\z' -or
            $null -eq ($rVersion -as [version]) -or
            ($rMinimum -and ($rMinimum -notmatch '\A[0-9]+(?:\.[0-9]+){1,3}\z' -or
                $null -eq ($rMinimum -as [version]) -or [version]"$rVersion.0" -lt [version]$rMinimum)) -or
            ([string]$dependency.architecture) -cne 'x64' -or
            $rSha -notmatch '\A[a-f0-9]{64}\z' -or
            [string]$dependency.silentArgs -cne '/ALLUSERS /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /MERGETASKS="recordversion"' -or
            $dependency.nestedInstallerType -or $dependency.nestedInstallerPath -or $dependency.nestedInstallerFiles -or
            (-not [string]::Equals([string]$dependency.installerUrl, "$rBase/$rFile", [StringComparison]::Ordinal) -and
             -not [string]::Equals([string]$dependency.installerUrl, "$rBase/old/$rVersion/$rFile", [StringComparison]::Ordinal))) {
            throw "Package dependency RProject.R metadata is invalid."
        }
    }
    elseif ($isWindowsAppRuntime) {
        $runtimeVersion = [string]$dependency.version
        $runtimeMinimum = [string]$dependency.minimumVersion
        $runtimeSha = [string]$dependency.installerSha256
        $runtimeArgs = [string]$dependency.silentArgs
        $runtimeArch = [string]$dependency.architecture
        if ($IsUserScope -or [string]$dependency.fileName -notmatch '\.exe\z' -or
            $runtimeVersion -notmatch '\A2\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\z' -or
            ($runtimeMinimum -and ($runtimeMinimum -notmatch '\A[0-9]+(?:\.[0-9]+){1,3}\z' -or
                $null -eq ($runtimeMinimum -as [version]) -or [version]"$runtimeVersion.0" -lt [version]$runtimeMinimum)) -or
            $runtimeArch -cnotin @('x86', 'x64', 'arm64') -or
            $runtimeSha -notmatch '\A[a-f0-9]{64}\z' -or $runtimeArgs -cne '--quiet' -or
            $dependency.nestedInstallerType -or $dependency.nestedInstallerPath -or $dependency.nestedInstallerFiles -or
            [string]$dependency.packageFamilyName -cne 'Microsoft.WindowsAppRuntime.2_8wekyb3d8bbwe') {
            throw "Package dependency Windows App Runtime metadata is invalid: $dependencyIdentifier"
        }
        # Compare the original string, including any explicit port, escapes or dot segments.
        $expectedUrl = "https://aka.ms/windowsappsdk/$($runtimeVersion.Substring(0, $runtimeVersion.LastIndexOf('.')))/$runtimeVersion/windowsappruntimeinstall-$runtimeArch.exe"
        if (-not [string]::Equals([string]$dependency.installerUrl, $expectedUrl, [StringComparison]::Ordinal)) {
            throw "Package dependency Windows App Runtime URL is outside the reviewed release path: $dependencyIdentifier"
        }
    }
    elseif ($isVCLibs) {
        $vcArchitecture = [string]$dependency.architecture
        $vcVersion = [string]$dependency.version
        $vcInstallerUrl = [string]$dependency.installerUrl
        $vcInstallerSha256 = [string]$dependency.installerSha256
        $vcNestedInstallerType = [string]$dependency.nestedInstallerType
        $vcNestedInstallerPath = [string]$dependency.nestedInstallerPath
        $vcPackageFamilyName = [string]$dependency.packageFamilyName
        $vcName = if ($isVCLibsDesktop) { 'Microsoft.VCLibs.140.00.UWPDesktop' } else { 'Microsoft.VCLibs.140.00' }
        $reviewedRelease = if ($isVCLibsDesktop) {
            $vcInstallerUrl -cmatch '\Ahttps://github\.com/microsoft/winget-cli/releases/download/v[0-9]+\.[0-9]+\.[0-9]+/DesktopAppInstaller_Dependencies\.zip\z' -and
            $vcInstallerSha256 -match '\A[a-f0-9]{64}\z'
        }
        else {
            $vcVersion -ceq '14.0.33519.0' -and
            $vcInstallerUrl -ceq 'https://github.com/microsoft/winget-cli/releases/download/v1.12.350/DesktopAppInstaller_Dependencies.zip' -and
            $vcInstallerSha256 -eq '906CAD3B2BE067D816B20EA4EB1DF541F8A23AC4A4AA9FED70CE675CD918E6A6'
        }
        if (-not $reviewedRelease -or $vcArchitecture -cnotin @('x64', 'x86', 'arm64') -or
            $vcVersion -notmatch '\A[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+\z' -or
            $vcNestedInstallerType -ne 'appx' -or
            $vcNestedInstallerPath -cne "$vcArchitecture/$($vcName)_$($vcVersion)_$vcArchitecture.appx" -or
            $vcPackageFamilyName -cne "$($vcName)_8wekyb3d8bbwe") {
            throw "Package dependency VCLibs metadata is outside the reviewed nested APPX contract: $dependencyIdentifier"
        }
    }
    if ([string]$dependency.fileName -match '[\\/:*?"<>|]' -or
        [System.IO.Path]::GetFileName([string]$dependency.fileName) -ne [string]$dependency.fileName) {
        throw "Package dependency filename is unsafe: $(ConvertTo-LogSafeText $dependency.fileName)"
    }
    if ([string]$dependency.installerSha256 -notmatch '^[A-Fa-f0-9]{64}$') {
        throw "Package dependency SHA-256 is invalid: $(ConvertTo-LogSafeText $dependency.packageIdentifier)"
    }
    foreach ($exitCode in @($dependency.successCodes) + @($dependency.rebootCodes)) {
        $parsedDependencyExitCode = 0
        if (-not [int]::TryParse([string]$exitCode, [ref]$parsedDependencyExitCode)) {
            throw "Package dependency exit code is invalid: $(ConvertTo-LogSafeText $exitCode)"
        }
    }
}

# Validate required inputs
$requiredVars = @('INPUT_JOB_ID', 'INPUT_CALLBACK_URL', 'INPUT_DISPLAY_NAME', 'INPUT_PUBLISHER', 'INPUT_VERSION', 'INPUT_WINGET_ID', 'INPUT_INSTALLER_TYPE')
foreach ($var in $requiredVars) {
    if (-not (Get-Item "env:$var" -ErrorAction SilentlyContinue)) {
        throw "Required environment variable $var is not set"
    }
}

# Load callback helper
. "$env:GITHUB_WORKSPACE\Send-Callback.ps1"

# Send progress callback
Send-Callback -Body @{
    jobId = $JobId
    status = "packaging"
    message = "Creating PSADT package..."
    progress = 40
} -CallbackUrl $CallbackUrl -CallbackSecret $env:CALLBACK_SECRET | Out-Null

$packageDir = ".\package"
New-Item -ItemType Directory -Path $packageDir -Force

# PSADT v4 native structure
Copy-Item -Path ".\psadt\PSAppDeployToolkit" -Destination "$packageDir\PSAppDeployToolkit" -Recurse -Force
Copy-Item -Path ".\psadt\Config" -Destination "$packageDir\Config" -Recurse -Force
Copy-Item -Path ".\psadt\Strings" -Destination "$packageDir\Strings" -Recurse -Force
Copy-Item -Path ".\psadt\Assets" -Destination "$packageDir\Assets" -Recurse -Force
Copy-Item -Path ".\psadt\Invoke-AppDeployToolkit.exe" -Destination $packageDir -Force

$filesDir = "$packageDir\Files"
New-Item -ItemType Directory -Path $filesDir -Force

# Validate installer file exists
if (-not $env:INSTALLER_PATH) {
    throw "INSTALLER_PATH environment variable is not set"
}
if (-not (Test-Path -LiteralPath $env:INSTALLER_PATH)) {
    throw "Installer file not found: $env:INSTALLER_PATH"
}
if (-not $env:INSTALLER_FILENAME) {
    throw "INSTALLER_FILENAME environment variable is not set"
}
# Use -LiteralPath to handle filenames with special characters like brackets
Copy-Item -LiteralPath $env:INSTALLER_PATH -Destination $filesDir

if ($PackageDependencies.Count -gt 0) {
    if ([string]::IsNullOrWhiteSpace($env:DEPENDENCIES_PATH) -or
        -not (Test-Path -LiteralPath $env:DEPENDENCIES_PATH -PathType Container)) {
        throw 'DEPENDENCIES_PATH must point to the verified dependency download directory.'
    }
    $dependencyFilesDir = Join-Path $filesDir 'Dependencies'
    $null = New-Item -ItemType Directory -Path $dependencyFilesDir -Force
    foreach ($dependency in $PackageDependencies) {
        $dependencySource = Join-Path $env:DEPENDENCIES_PATH ([string]$dependency.fileName)
        if (-not (Test-Path -LiteralPath $dependencySource -PathType Leaf)) {
            throw "Verified package dependency file was not found: $(ConvertTo-LogSafeText $dependency.packageIdentifier)"
        }
        $dependencyHash = (Get-FileHash -LiteralPath $dependencySource -Algorithm SHA256).Hash
        if ($dependencyHash -ne ([string]$dependency.installerSha256).ToUpperInvariant()) {
            throw "Package dependency hash changed before packaging: $(ConvertTo-LogSafeText $dependency.packageIdentifier)"
        }
        Copy-Item -LiteralPath $dependencySource -Destination (Join-Path $dependencyFilesDir ([string]$dependency.fileName)) -Force
    }
}

# Parse PSADT configuration
$psadtConfig = @{}
if ($env:PSADT_CONFIG -and $env:PSADT_CONFIG -ne '{}') {
    try {
        $psadtConfig = $env:PSADT_CONFIG | ConvertFrom-Json -AsHashtable -NoEnumerate
        if ($psadtConfig -isnot [System.Collections.IDictionary]) {
            throw 'The top-level PSADT_CONFIG value must be a JSON object.'
        }
    } catch {
        throw "PSADT_CONFIG must be valid JSON; refusing to package with different defaults. $(ConvertTo-LogSafeText $_.Exception.Message)"
    }
}

# Parse the bounded values supplied only by reviewed application adapters.
# These are not a customer-facing free-form command surface.
$reviewedInstallArguments = @()
if ($psadtConfig.Contains('reviewedInstallArguments') -and
    $null -ne $psadtConfig['reviewedInstallArguments']) {
    $rawReviewedInstallArguments = $psadtConfig['reviewedInstallArguments']
    if ($rawReviewedInstallArguments -is [string] -or
        $rawReviewedInstallArguments -isnot [System.Collections.IEnumerable]) {
        throw 'PSADT reviewedInstallArguments must be an array.'
    }

    $seenReviewedInstallArguments = [System.Collections.Generic.HashSet[string]]::new(
        [System.StringComparer]::OrdinalIgnoreCase
    )
    foreach ($rawReviewedInstallArgument in @($rawReviewedInstallArguments)) {
        if ($rawReviewedInstallArgument -isnot [string]) {
            throw 'Every PSADT reviewed install argument must be a string.'
        }
        $reviewedInstallArgument = $rawReviewedInstallArgument.Trim()
        if ([string]::IsNullOrWhiteSpace($reviewedInstallArgument) -or
            $reviewedInstallArgument.Length -gt 256 -or
            [regex]::IsMatch($reviewedInstallArgument, '[\x00-\x1F\x7F]')) {
            throw 'Every PSADT reviewed install argument must be a non-empty, bounded, single-line string.'
        }
        if ($seenReviewedInstallArguments.Add($reviewedInstallArgument)) {
            $reviewedInstallArguments += $reviewedInstallArgument
        }
    }
    if ($reviewedInstallArguments.Count -gt 20) {
        throw 'PSADT reviewedInstallArguments must contain at most 20 entries.'
    }
}

$reviewedInstallArgumentsOverride = ''
if ($psadtConfig.Contains('reviewedInstallArgumentsOverride') -and
    $null -ne $psadtConfig['reviewedInstallArgumentsOverride']) {
    if ($psadtConfig['reviewedInstallArgumentsOverride'] -isnot [string]) {
        throw 'PSADT reviewedInstallArgumentsOverride must be a string.'
    }
    $reviewedInstallArgumentsOverride = $psadtConfig['reviewedInstallArgumentsOverride'].Trim()
    if ([string]::IsNullOrWhiteSpace($reviewedInstallArgumentsOverride) -or
        $reviewedInstallArgumentsOverride.Length -gt 256 -or
        [regex]::IsMatch($reviewedInstallArgumentsOverride, '[\x00-\x1F\x7F]')) {
        throw 'PSADT reviewedInstallArgumentsOverride must be a non-empty, bounded, single-line string.'
    }
}

$restartRequired = $false
if ($psadtConfig.Contains('restartRequired')) {
    if ($psadtConfig['restartRequired'] -isnot [bool]) {
        throw 'PSADT restartRequired must be a boolean.'
    }
    $restartRequired = $psadtConfig['restartRequired']
}

$reviewedArgumentlessInstall = $false
if ($psadtConfig.Contains('reviewedArgumentlessInstall') -and
    $null -ne $psadtConfig['reviewedArgumentlessInstall']) {
    if ($psadtConfig['reviewedArgumentlessInstall'] -isnot [bool]) {
        throw 'PSADT reviewedArgumentlessInstall must be a boolean.'
    }
    $reviewedArgumentlessInstall = $psadtConfig['reviewedArgumentlessInstall']
}

$reviewedInstallCompletionTimeoutMinutes = 0
if ($psadtConfig.Contains('reviewedInstallCompletionTimeoutMinutes') -and
    $null -ne $psadtConfig['reviewedInstallCompletionTimeoutMinutes']) {
    $rawReviewedInstallCompletionTimeoutMinutes = $psadtConfig['reviewedInstallCompletionTimeoutMinutes']
    if ($rawReviewedInstallCompletionTimeoutMinutes -isnot [int] -and
        $rawReviewedInstallCompletionTimeoutMinutes -isnot [long]) {
        throw 'PSADT reviewedInstallCompletionTimeoutMinutes must be an integer from 1 to 60.'
    }
    $reviewedInstallCompletionTimeoutMinutes = [int]$rawReviewedInstallCompletionTimeoutMinutes
    if ($reviewedInstallCompletionTimeoutMinutes -lt 1 -or
        $reviewedInstallCompletionTimeoutMinutes -gt 60) {
        throw 'PSADT reviewedInstallCompletionTimeoutMinutes must be an integer from 1 to 60.'
    }
}

$reviewedInstallShieldAdministrativeImageConfigured = $false
$reviewedInstallShieldMsiExpectedFileName = ''
if ($psadtConfig.Contains('reviewedInstallShieldAdministrativeImage') -and
    $null -ne $psadtConfig['reviewedInstallShieldAdministrativeImage']) {
    $rawInstallShieldAdministrativeImage = $psadtConfig['reviewedInstallShieldAdministrativeImage']
    if ($rawInstallShieldAdministrativeImage -isnot [System.Collections.IDictionary]) {
        throw 'PSADT reviewedInstallShieldAdministrativeImage must be a JSON object.'
    }
    foreach ($installShieldAdministrativeImageKey in $rawInstallShieldAdministrativeImage.Keys) {
        if ([string]$installShieldAdministrativeImageKey -notin @('expectedMsiFileName')) {
            throw "PSADT reviewedInstallShieldAdministrativeImage contains an unsupported property: $(ConvertTo-LogSafeText $installShieldAdministrativeImageKey)"
        }
    }
    if (-not $rawInstallShieldAdministrativeImage.Contains('expectedMsiFileName') -or
        $rawInstallShieldAdministrativeImage['expectedMsiFileName'] -isnot [string]) {
        throw 'PSADT reviewedInstallShieldAdministrativeImage must include expectedMsiFileName as a string.'
    }
    $reviewedInstallShieldMsiExpectedFileName =
        ([string]$rawInstallShieldAdministrativeImage['expectedMsiFileName']).Trim()
    if ([string]::IsNullOrWhiteSpace($reviewedInstallShieldMsiExpectedFileName) -or
        $reviewedInstallShieldMsiExpectedFileName.Length -gt 128 -or
        [System.IO.Path]::GetFileName($reviewedInstallShieldMsiExpectedFileName) -ne $reviewedInstallShieldMsiExpectedFileName -or
        $reviewedInstallShieldMsiExpectedFileName -notmatch '^[A-Za-z0-9][A-Za-z0-9 ._()-]*\.msi$' -or
        $reviewedInstallShieldMsiExpectedFileName.Contains('..')) {
        throw 'PSADT reviewedInstallShieldAdministrativeImage expectedMsiFileName must be a safe literal MSI filename.'
    }
    $reviewedInstallShieldAdministrativeImageConfigured = $true
}

$reviewedBurnUninstallArgumentsLiteral = $null
if ($psadtConfig.Contains('reviewedBurnUninstallArguments') -and
    $null -ne $psadtConfig['reviewedBurnUninstallArguments']) {
    $burnArguments = $psadtConfig['reviewedBurnUninstallArguments']
    if ($burnArguments -isnot [array] -or $burnArguments.Count -lt 1 -or $burnArguments.Count -gt 20) {
        throw 'PSADT reviewedBurnUninstallArguments must be an array of 1 to 20 entries.'
    }
    $reviewedBurnUninstallArgumentsLiteral = @(
        foreach ($argument in $burnArguments) {
            if ($argument -isnot [string] -or [string]::IsNullOrWhiteSpace($argument) -or
                $argument.Trim().Length -gt 256 -or [regex]::IsMatch($argument.Trim(), '[\x00-\x1F\x7F]')) {
                throw 'Every PSADT reviewed Burn uninstall argument must be a non-empty, bounded, single-line string.'
            }
            "'" + (ConvertTo-PSSingleQuotedContent $argument.Trim()) + "'"
        }
    ) -join ', '
}

$reviewedUninstallArguments = @()
if ($psadtConfig.Contains('reviewedUninstallArguments') -and
    $null -ne $psadtConfig['reviewedUninstallArguments']) {
    $rawReviewedArguments = $psadtConfig['reviewedUninstallArguments']
    if ($rawReviewedArguments -is [string] -or
        $rawReviewedArguments -isnot [System.Collections.IEnumerable]) {
        throw 'PSADT reviewedUninstallArguments must be an array.'
    }

    $seenReviewedArguments = [System.Collections.Generic.HashSet[string]]::new(
        [System.StringComparer]::OrdinalIgnoreCase
    )
    foreach ($rawReviewedArgument in @($rawReviewedArguments)) {
        if ($rawReviewedArgument -isnot [string]) {
            throw 'Every PSADT reviewed uninstall argument must be a string.'
        }
        $reviewedArgument = $rawReviewedArgument.Trim()
        if ([string]::IsNullOrWhiteSpace($reviewedArgument) -or
            $reviewedArgument.Length -gt 256 -or
            [regex]::IsMatch($reviewedArgument, '[\x00-\x1F\x7F]')) {
            throw 'Every PSADT reviewed uninstall argument must be a non-empty, bounded, single-line string.'
        }
        if ($seenReviewedArguments.Add($reviewedArgument)) {
            $reviewedUninstallArguments += $reviewedArgument
        }
    }
    if ($reviewedUninstallArguments.Count -gt 20) {
        throw 'PSADT reviewedUninstallArguments must contain at most 20 entries.'
    }
}
$reviewedUninstallArgumentsLiteral = @(
    $reviewedUninstallArguments | ForEach-Object { "'" + (ConvertTo-PSSingleQuotedContent $_) + "'" }
) -join ', '

$reviewedUninstallWindowAutomationConfigured = $false
$reviewedUninstallWindowAutomation = $null
if ($psadtConfig.Contains('reviewedUninstallWindowAutomation') -and
    $null -ne $psadtConfig['reviewedUninstallWindowAutomation']) {
    $rawWindowAutomation = $psadtConfig['reviewedUninstallWindowAutomation']
    if ($rawWindowAutomation -isnot [System.Collections.IDictionary]) {
        throw 'PSADT reviewedUninstallWindowAutomation must be an object.'
    }
    foreach ($windowAutomationKey in $rawWindowAutomation.Keys) {
        if ([string]$windowAutomationKey -notin @('processName', 'steps')) {
            throw "PSADT reviewedUninstallWindowAutomation contains an unsupported property: $(ConvertTo-LogSafeText $windowAutomationKey)"
        }
    }
    $windowAutomationProcessName = ([string]$rawWindowAutomation['processName']).Trim()
    if ($windowAutomationProcessName -notmatch '^[A-Za-z0-9 _().-]+\.exe$' -or
        $windowAutomationProcessName.Length -gt 128 -or
        [System.IO.Path]::GetFileName($windowAutomationProcessName) -ne $windowAutomationProcessName) {
        throw 'PSADT reviewedUninstallWindowAutomation.processName must be a bounded executable leaf name.'
    }
    $rawWindowAutomationSteps = $rawWindowAutomation['steps']
    if ($rawWindowAutomationSteps -is [string] -or
        $rawWindowAutomationSteps -isnot [System.Collections.IEnumerable]) {
        throw 'PSADT reviewedUninstallWindowAutomation.steps must be an array.'
    }
    $windowAutomationSteps = @()
    foreach ($rawWindowAutomationStep in @($rawWindowAutomationSteps)) {
        if ($rawWindowAutomationStep -isnot [System.Collections.IDictionary]) {
            throw 'Every PSADT reviewed uninstall window-automation step must be an object.'
        }
        foreach ($windowAutomationStepKey in $rawWindowAutomationStep.Keys) {
            if ([string]$windowAutomationStepKey -notin @('windowText', 'buttonIndex', 'timeoutSeconds')) {
                throw "PSADT reviewed uninstall window-automation step contains an unsupported property: $(ConvertTo-LogSafeText $windowAutomationStepKey)"
            }
        }
        $windowText = if ($rawWindowAutomationStep.Contains('windowText')) {
            [string]$rawWindowAutomationStep['windowText']
        } else {
            ''
        }
        if ($windowText.Length -gt 128 -or [regex]::IsMatch($windowText, '[\x00-\x1F\x7F]')) {
            throw 'Every PSADT reviewed uninstall windowText must be a bounded, single-line string.'
        }
        $rawButtonIndex = $rawWindowAutomationStep['buttonIndex']
        if (($rawButtonIndex -isnot [byte] -and
             $rawButtonIndex -isnot [int16] -and
             $rawButtonIndex -isnot [int32] -and
             $rawButtonIndex -isnot [int64]) -or
            [int]$rawButtonIndex -lt 1 -or [int]$rawButtonIndex -gt 20) {
            throw 'Every PSADT reviewed uninstall buttonIndex must be an integer from 1 to 20.'
        }
        $rawTimeoutSeconds = $rawWindowAutomationStep['timeoutSeconds']
        if (($rawTimeoutSeconds -isnot [byte] -and
             $rawTimeoutSeconds -isnot [int16] -and
             $rawTimeoutSeconds -isnot [int32] -and
             $rawTimeoutSeconds -isnot [int64]) -or
            [int]$rawTimeoutSeconds -lt 1 -or [int]$rawTimeoutSeconds -gt 120) {
            throw 'Every PSADT reviewed uninstall timeoutSeconds must be an integer from 1 to 120.'
        }
        $windowAutomationSteps += [ordered]@{
            windowText = $windowText
            buttonIndex = [int]$rawButtonIndex
            timeoutSeconds = [int]$rawTimeoutSeconds
        }
    }
    if ($windowAutomationSteps.Count -lt 1 -or $windowAutomationSteps.Count -gt 10) {
        throw 'PSADT reviewedUninstallWindowAutomation.steps must contain from 1 to 10 entries.'
    }
    $reviewedUninstallWindowAutomation = [ordered]@{
        processName = $windowAutomationProcessName
        steps = $windowAutomationSteps
    }
    $reviewedUninstallWindowAutomationConfigured = $true
}

$reviewedUninstallServiceNames = @()
if ($psadtConfig.Contains('reviewedUninstallServiceNames') -and
    $null -ne $psadtConfig['reviewedUninstallServiceNames']) {
    $rawReviewedServiceNames = $psadtConfig['reviewedUninstallServiceNames']
    if ($rawReviewedServiceNames -is [string] -or
        $rawReviewedServiceNames -isnot [System.Collections.IEnumerable]) {
        throw 'PSADT reviewedUninstallServiceNames must be an array.'
    }

    $seenReviewedServiceNames = [System.Collections.Generic.HashSet[string]]::new(
        [System.StringComparer]::OrdinalIgnoreCase
    )
    foreach ($rawReviewedServiceName in @($rawReviewedServiceNames)) {
        if ($rawReviewedServiceName -isnot [string]) {
            throw 'Every PSADT reviewed uninstall service name must be a string.'
        }
        $reviewedServiceName = $rawReviewedServiceName.Trim()
        if ($reviewedServiceName -notmatch '^[A-Za-z0-9_.-]{1,128}$') {
            throw 'Every PSADT reviewed uninstall service name must be a safe service-name literal.'
        }
        if ($seenReviewedServiceNames.Add($reviewedServiceName)) {
            $reviewedUninstallServiceNames += $reviewedServiceName
        }
    }
    if ($reviewedUninstallServiceNames.Count -gt 10) {
        throw 'PSADT reviewedUninstallServiceNames must contain at most 10 entries.'
    }
}
$reviewedUninstallServiceNamesLiteral = @(
    $reviewedUninstallServiceNames | ForEach-Object { "'" + (ConvertTo-PSSingleQuotedContent $_) + "'" }
) -join ', '

$reviewedUninstallProcessGuardConfigured = $false
$reviewedUninstallProcessGuardName = ''
$reviewedUninstallProcessGuardPattern = ''
$reviewedUninstallProcessGuardGraceSeconds = 0
$reviewedUninstallProcessGuardCreationLookbackSeconds = 2
if ($psadtConfig.Contains('reviewedUninstallProcessGuard') -and
    $null -ne $psadtConfig['reviewedUninstallProcessGuard']) {
    $rawProcessGuard = $psadtConfig['reviewedUninstallProcessGuard']
    if ($rawProcessGuard -isnot [System.Collections.IDictionary]) {
        throw 'PSADT reviewedUninstallProcessGuard must be an object.'
    }

    $reviewedUninstallProcessGuardName = ([string]$rawProcessGuard['processName']).Trim()
    $reviewedUninstallProcessGuardPattern = ([string]$rawProcessGuard['argumentsPattern']).Trim()
    $rawProcessGuardGraceSeconds = $rawProcessGuard['graceSeconds']
    $rawProcessGuardCreationLookbackSeconds = if ($rawProcessGuard.Contains('creationLookbackSeconds')) {
        $rawProcessGuard['creationLookbackSeconds']
    } else {
        2
    }
    if ($reviewedUninstallProcessGuardName -notmatch '^[A-Za-z0-9 _().-]+\.exe$' -or
        $reviewedUninstallProcessGuardName.Length -gt 128) {
        throw 'PSADT reviewedUninstallProcessGuard.processName must be a bounded executable leaf name.'
    }
    if ([string]::IsNullOrWhiteSpace($reviewedUninstallProcessGuardPattern) -or
        $reviewedUninstallProcessGuardPattern.Length -gt 256 -or
        [regex]::IsMatch($reviewedUninstallProcessGuardPattern, '[\x00-\x1F\x7F]')) {
        throw 'PSADT reviewedUninstallProcessGuard.argumentsPattern must be a bounded, single-line regular expression.'
    }
    try {
        [void][regex]::new($reviewedUninstallProcessGuardPattern)
    }
    catch {
        throw 'PSADT reviewedUninstallProcessGuard.argumentsPattern must be a valid regular expression.'
    }
    if (($rawProcessGuardGraceSeconds -isnot [byte] -and
         $rawProcessGuardGraceSeconds -isnot [int16] -and
         $rawProcessGuardGraceSeconds -isnot [int32] -and
         $rawProcessGuardGraceSeconds -isnot [int64]) -or
        [int]$rawProcessGuardGraceSeconds -lt 5 -or
        [int]$rawProcessGuardGraceSeconds -gt 120) {
        throw 'PSADT reviewedUninstallProcessGuard.graceSeconds must be an integer from 5 to 120.'
    }
    $reviewedUninstallProcessGuardGraceSeconds = [int]$rawProcessGuardGraceSeconds
    if (($rawProcessGuardCreationLookbackSeconds -isnot [byte] -and
         $rawProcessGuardCreationLookbackSeconds -isnot [int16] -and
         $rawProcessGuardCreationLookbackSeconds -isnot [int32] -and
         $rawProcessGuardCreationLookbackSeconds -isnot [int64]) -or
        [int]$rawProcessGuardCreationLookbackSeconds -lt 2 -or
        [int]$rawProcessGuardCreationLookbackSeconds -gt 600) {
        throw 'PSADT reviewedUninstallProcessGuard.creationLookbackSeconds must be an integer from 2 to 600.'
    }
    $reviewedUninstallProcessGuardCreationLookbackSeconds = [int]$rawProcessGuardCreationLookbackSeconds
    $reviewedUninstallProcessGuardConfigured = $true
}

function Get-MsiUninstallLines([string]$Indent) {
    $command = 'Start-ADTMsiProcess -Action ''Uninstall'' -ProductCode $capturedMsiProductCode -SuccessExitCodes @(0, 1605, 1614) -RebootExitCodes @(1641, 3010)'

    # Only this uninstall's result can excuse a registration that remains after verification.
    "${Indent}`$msiUninstallResult = $command -PassThru"
    "${Indent}`$uninstallProcessExitCode = `$msiUninstallResult.ExitCode"
    $rebootCode = if ($restartRequired) { '3010' } else { '$uninstallProcessExitCode' }
    "${Indent}if (`$uninstallProcessExitCode -in @(1641, 3010)) { `$script:UninstallRebootExitCode = $rebootCode }"
}

$reviewedUninstallProcessGuardMsiLines = @(Get-MsiUninstallLines '        ')
if ($reviewedUninstallProcessGuardConfigured) {
    $reviewedUninstallProcessGuardNameLiteral = ConvertTo-PSSingleQuotedContent $reviewedUninstallProcessGuardName
    $reviewedUninstallProcessGuardPatternLiteral = ConvertTo-PSSingleQuotedContent $reviewedUninstallProcessGuardPattern
    $reviewedUninstallProcessGuardMsiLines = @(
        "        `$reviewedGuardProcessName = '$reviewedUninstallProcessGuardNameLiteral'"
        "        `$reviewedGuardArgumentsPattern = '$reviewedUninstallProcessGuardPatternLiteral'"
        "        `$reviewedGuardGraceSeconds = $reviewedUninstallProcessGuardGraceSeconds"
        "        `$reviewedGuardCreationLookbackSeconds = $reviewedUninstallProcessGuardCreationLookbackSeconds"
        '        $reviewedGuardStartedAt = [DateTime]::UtcNow.AddSeconds(-$reviewedGuardCreationLookbackSeconds)'
        '        $reviewedGuardJob = Start-Job -ScriptBlock {'
        '            param($ProcessName, $ArgumentsPattern, $StartedAt, $GraceSeconds)'
        '            $deadline = [DateTime]::UtcNow.AddMinutes(3)'
        '            do {'
        '                $candidate = Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue | Where-Object {'
        '                    $_.Name -ieq $ProcessName -and'
        '                    $null -ne $_.CreationDate -and'
        '                    $_.CreationDate.ToUniversalTime() -ge $StartedAt -and'
        '                    [regex]::IsMatch([string]$_.CommandLine, $ArgumentsPattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)'
        '                } | Select-Object -First 1'
        '                if ($null -ne $candidate) {'
        '                    Start-Sleep -Seconds $GraceSeconds'
        '                    $current = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $($candidate.ProcessId)" -ErrorAction SilentlyContinue'
        '                    if ($null -ne $current -and'
        '                        $current.Name -ieq $ProcessName -and'
        '                        [regex]::IsMatch([string]$current.CommandLine, $ArgumentsPattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)) {'
        '                        Stop-Process -Id $current.ProcessId -Force -ErrorAction Stop'
        '                        return "Ended the reviewed vendor uninstall helper after its grace period."'
        '                    }'
        '                    return'
        '                }'
        '                Start-Sleep -Seconds 1'
        '            } while ([DateTime]::UtcNow -lt $deadline)'
        '        } -ArgumentList $reviewedGuardProcessName, $reviewedGuardArgumentsPattern, $reviewedGuardStartedAt, $reviewedGuardGraceSeconds'
        '        try {'
        Get-MsiUninstallLines '            '
        '        } finally {'
        '            if ($null -ne $reviewedGuardJob) {'
        '                if ($reviewedGuardJob.State -in @(''NotStarted'', ''Running'')) {'
        '                    Stop-Job -Job $reviewedGuardJob -ErrorAction SilentlyContinue'
        '                }'
        '                foreach ($guardMessage in @(Receive-Job -Job $reviewedGuardJob -ErrorAction SilentlyContinue)) {'
        '                    if (-not [string]::IsNullOrWhiteSpace([string]$guardMessage)) {'
        '                        Write-ADTLogEntry -Message ([string]$guardMessage) -Source ''Uninstall-ADTDeployment'''
        '                    }'
        '                }'
        '                Remove-Job -Job $reviewedGuardJob -Force -ErrorAction SilentlyContinue'
        '            }'
        '        }'
    )
}

$reviewedMultiProductInstallDisplayNamePrefixes = @()
if ($psadtConfig.Contains('reviewedMultiProductInstallDisplayNamePrefixes') -and
    $null -ne $psadtConfig['reviewedMultiProductInstallDisplayNamePrefixes']) {
    $rawMultiProductPrefixes = $psadtConfig['reviewedMultiProductInstallDisplayNamePrefixes']
    if ($rawMultiProductPrefixes -is [string] -or
        $rawMultiProductPrefixes -isnot [System.Collections.IEnumerable]) {
        throw 'PSADT reviewedMultiProductInstallDisplayNamePrefixes must be an array.'
    }

    $seenMultiProductPrefixes = [System.Collections.Generic.HashSet[string]]::new(
        [System.StringComparer]::OrdinalIgnoreCase
    )
    foreach ($rawMultiProductPrefix in @($rawMultiProductPrefixes)) {
        if ($rawMultiProductPrefix -isnot [string]) {
            throw 'Every reviewed multi-product display-name prefix must be a string.'
        }
        $multiProductPrefix = $rawMultiProductPrefix.Trim()
        if ([string]::IsNullOrWhiteSpace($multiProductPrefix) -or
            $multiProductPrefix.Length -gt 128 -or
            [regex]::IsMatch($multiProductPrefix, '[\x00-\x1F\x7F]')) {
            throw 'Every reviewed multi-product display-name prefix must be non-empty, bounded, and single-line.'
        }
        if ($seenMultiProductPrefixes.Add($multiProductPrefix)) {
            $reviewedMultiProductInstallDisplayNamePrefixes += $multiProductPrefix
        }
    }
    if ($reviewedMultiProductInstallDisplayNamePrefixes.Count -gt 20) {
        throw 'PSADT reviewedMultiProductInstallDisplayNamePrefixes must contain at most 20 entries.'
    }
}
$reviewedMultiProductInstallDisplayNamePrefixesLiteral = @(
    $reviewedMultiProductInstallDisplayNamePrefixes | ForEach-Object { "'" + (ConvertTo-PSSingleQuotedContent $_) + "'" }
) -join ', '
$reviewedMultiProductInstallMinimumCount = 0
if ($reviewedMultiProductInstallDisplayNamePrefixes.Count -gt 0) {
    $rawMultiProductMinimumCount = $psadtConfig['reviewedMultiProductInstallMinimumCount']
    if (-not $psadtConfig.Contains('reviewedMultiProductInstallMinimumCount') -or
        ($rawMultiProductMinimumCount -isnot [byte] -and
         $rawMultiProductMinimumCount -isnot [int16] -and
         $rawMultiProductMinimumCount -isnot [int32] -and
         $rawMultiProductMinimumCount -isnot [int64]) -or
        [int]$rawMultiProductMinimumCount -lt 2 -or
        [int]$rawMultiProductMinimumCount -gt 100) {
        throw 'PSADT reviewedMultiProductInstallMinimumCount must be an integer from 2 to 100 when multi-product evidence is configured.'
    }
    $reviewedMultiProductInstallMinimumCount = [int]$rawMultiProductMinimumCount
}

$reviewedRegistryInstallEvidenceConfigured = $false
$reviewedRegistryInstallEvidenceKeyPath = ''
$reviewedRegistryInstallEvidenceProviderPath = ''
$reviewedRegistryInstallEvidenceValueName = ''
$reviewedRegistryInstallEvidenceMinimumDword = [uint64]0
if ($psadtConfig.Contains('reviewedRegistryInstallEvidence') -and
    $null -ne $psadtConfig['reviewedRegistryInstallEvidence']) {
    $rawRegistryEvidence = $psadtConfig['reviewedRegistryInstallEvidence']
    if ($rawRegistryEvidence -isnot [System.Collections.IDictionary]) {
        throw 'PSADT reviewedRegistryInstallEvidence must be a JSON object.'
    }

    $allowedRegistryEvidenceKeys = @('keyPath', 'valueName', 'minimumDword')
    foreach ($registryEvidenceKey in @($rawRegistryEvidence.Keys)) {
        if ([string]$registryEvidenceKey -notin $allowedRegistryEvidenceKeys) {
            throw "PSADT reviewedRegistryInstallEvidence contains an unsupported property: $(ConvertTo-LogSafeText $registryEvidenceKey)"
        }
    }
    foreach ($requiredRegistryEvidenceKey in $allowedRegistryEvidenceKeys) {
        if (-not $rawRegistryEvidence.Contains($requiredRegistryEvidenceKey)) {
            throw "PSADT reviewedRegistryInstallEvidence must include $requiredRegistryEvidenceKey."
        }
    }
    if ($rawRegistryEvidence['keyPath'] -isnot [string] -or
        $rawRegistryEvidence['valueName'] -isnot [string]) {
        throw 'PSADT reviewedRegistryInstallEvidence keyPath and valueName must be strings.'
    }

    $reviewedRegistryInstallEvidenceKeyPath = ([string]$rawRegistryEvidence['keyPath']).Trim()
    if ($reviewedRegistryInstallEvidenceKeyPath.Length -gt 260 -or
        $reviewedRegistryInstallEvidenceKeyPath -notmatch '^HKLM:\\SOFTWARE\\[^\\/*?"<>|\x00-\x1F\x7F]+(?:\\[^\\/*?"<>|\x00-\x1F\x7F]+)*$' -or
        @($reviewedRegistryInstallEvidenceKeyPath -split '\\') -contains '..') {
        throw 'PSADT reviewedRegistryInstallEvidence keyPath must be a safe literal path below HKLM:\SOFTWARE.'
    }
    $reviewedRegistryInstallEvidenceValueName = ([string]$rawRegistryEvidence['valueName']).Trim()
    if ([string]::IsNullOrWhiteSpace($reviewedRegistryInstallEvidenceValueName) -or
        $reviewedRegistryInstallEvidenceValueName.Length -gt 128 -or
        [regex]::IsMatch($reviewedRegistryInstallEvidenceValueName, '[\\/*?"<>|\x00-\x1F\x7F]')) {
        throw 'PSADT reviewedRegistryInstallEvidence valueName must be a safe bounded literal name.'
    }

    $rawRegistryMinimumDword = $rawRegistryEvidence['minimumDword']
    if (($rawRegistryMinimumDword -isnot [byte] -and
         $rawRegistryMinimumDword -isnot [uint16] -and
         $rawRegistryMinimumDword -isnot [int16] -and
         $rawRegistryMinimumDword -isnot [uint32] -and
         $rawRegistryMinimumDword -isnot [int32] -and
         $rawRegistryMinimumDword -isnot [uint64] -and
         $rawRegistryMinimumDword -isnot [int64]) -or
        [int64]$rawRegistryMinimumDword -lt 1 -or
        [uint64]$rawRegistryMinimumDword -gt [uint32]::MaxValue) {
        throw 'PSADT reviewedRegistryInstallEvidence minimumDword must be an integer from 1 to 4294967295.'
    }
    $reviewedRegistryInstallEvidenceMinimumDword = [uint64]$rawRegistryMinimumDword
    $reviewedRegistryInstallEvidenceProviderPath =
        'Registry::HKEY_LOCAL_MACHINE\' + $reviewedRegistryInstallEvidenceKeyPath.Substring('HKLM:\'.Length)
    $reviewedRegistryInstallEvidenceConfigured = $true
}

$reviewedAppxInstallEvidenceConfigured = $false
$reviewedAppxInstallEvidencePackageName = ''
$reviewedAppxInstallEvidencePublisherId = ''
$reviewedAppxInstallEvidenceMinimumVersion = [version]'0.0.0.0'
if ($psadtConfig.Contains('reviewedAppxInstallEvidence') -and
    $null -ne $psadtConfig['reviewedAppxInstallEvidence']) {
    $rawAppxEvidence = $psadtConfig['reviewedAppxInstallEvidence']
    if ($rawAppxEvidence -isnot [System.Collections.IDictionary]) {
        throw 'PSADT reviewedAppxInstallEvidence must be a JSON object.'
    }

    $allowedAppxEvidenceKeys = @('packageName', 'publisherId', 'minimumVersion')
    foreach ($appxEvidenceKey in @($rawAppxEvidence.Keys)) {
        if ([string]$appxEvidenceKey -notin $allowedAppxEvidenceKeys) {
            throw "PSADT reviewedAppxInstallEvidence contains an unsupported property: $(ConvertTo-LogSafeText $appxEvidenceKey)"
        }
    }
    foreach ($requiredAppxEvidenceKey in $allowedAppxEvidenceKeys) {
        if (-not $rawAppxEvidence.Contains($requiredAppxEvidenceKey) -or
            $rawAppxEvidence[$requiredAppxEvidenceKey] -isnot [string]) {
            throw "PSADT reviewedAppxInstallEvidence must include string property $requiredAppxEvidenceKey."
        }
    }

    $reviewedAppxInstallEvidencePackageName = ([string]$rawAppxEvidence['packageName']).Trim()
    $reviewedAppxInstallEvidencePublisherId = ([string]$rawAppxEvidence['publisherId']).Trim()
    $reviewedAppxInstallEvidenceMinimumVersionText = ([string]$rawAppxEvidence['minimumVersion']).Trim()
    if ($reviewedAppxInstallEvidencePackageName -notmatch '^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$') {
        throw 'PSADT reviewedAppxInstallEvidence packageName must be a safe exact Appx package name.'
    }
    if ($reviewedAppxInstallEvidencePublisherId -notmatch '^[a-z0-9]{13}$') {
        throw 'PSADT reviewedAppxInstallEvidence publisherId must be a 13-character package publisher ID.'
    }
    if ($reviewedAppxInstallEvidenceMinimumVersionText -notmatch '^\d{1,5}\.\d{1,5}\.\d{1,5}\.\d{1,5}$') {
        throw 'PSADT reviewedAppxInstallEvidence minimumVersion must contain four numeric components.'
    }
    try {
        $reviewedAppxInstallEvidenceMinimumVersion = [version]$reviewedAppxInstallEvidenceMinimumVersionText
    } catch {
        throw 'PSADT reviewedAppxInstallEvidence minimumVersion is invalid.'
    }
    $reviewedAppxInstallEvidenceConfigured = $true
}

if ($reviewedRegistryInstallEvidenceConfigured -and
    $reviewedMultiProductInstallDisplayNamePrefixes.Count -gt 0) {
    throw 'PSADT reviewed registry and multi-product install evidence cannot be combined.'
}
if ($reviewedAppxInstallEvidenceConfigured -and
    ($reviewedRegistryInstallEvidenceConfigured -or
     $reviewedMultiProductInstallDisplayNamePrefixes.Count -gt 0)) {
    throw 'PSADT reviewed Appx install evidence cannot be combined with registry or multi-product evidence.'
}

$uninstallCompletionTimeoutMinutes = 5
if ($psadtConfig.Contains('uninstallCompletionTimeoutMinutes') -and
    $null -ne $psadtConfig['uninstallCompletionTimeoutMinutes']) {
    $rawUninstallTimeout = $psadtConfig['uninstallCompletionTimeoutMinutes']
    if ($rawUninstallTimeout -isnot [byte] -and
        $rawUninstallTimeout -isnot [int16] -and
        $rawUninstallTimeout -isnot [int32] -and
        $rawUninstallTimeout -isnot [int64]) {
        throw 'PSADT uninstallCompletionTimeoutMinutes must be an integer from 1 to 30.'
    }
    $uninstallCompletionTimeoutMinutes = [int]$rawUninstallTimeout
    if ($uninstallCompletionTimeoutMinutes -lt 1 -or
        $uninstallCompletionTimeoutMinutes -gt 30) {
        throw 'PSADT uninstallCompletionTimeoutMinutes must be an integer from 1 to 30.'
    }
}

function Get-StrictPSADTBoolean {
    param(
        [Parameter(Mandatory = $true)]
        [System.Collections.IDictionary]$Config,
        [Parameter(Mandatory = $true)]
        [string]$Name,
        [bool]$Default = $false
    )

    if (-not $Config.Contains($Name) -or $null -eq $Config[$Name]) {
        return $Default
    }
    if ($Config[$Name] -isnot [bool]) {
        throw "PSADT $Name must be a JSON boolean."
    }
    return [bool]$Config[$Name]
}

$preserveVendorInstallationOnUninstall = Get-StrictPSADTBoolean `
    -Config $psadtConfig `
    -Name 'preserveVendorInstallationOnUninstall'
$reviewedPreferVisiblePrimaryUninstallRegistration = Get-StrictPSADTBoolean `
    -Config $psadtConfig `
    -Name 'reviewedPreferVisiblePrimaryUninstallRegistration'
$reviewedRecoverCapturedUninstallByExactIdentity = Get-StrictPSADTBoolean `
    -Config $psadtConfig `
    -Name 'reviewedRecoverCapturedUninstallByExactIdentity'
$reviewedRegistryUninstallDisplayName = ''
if ($psadtConfig.Contains('reviewedRegistryUninstallDisplayName') -and
    $null -ne $psadtConfig['reviewedRegistryUninstallDisplayName']) {
    if ($psadtConfig['reviewedRegistryUninstallDisplayName'] -isnot [string]) {
        throw 'PSADT reviewedRegistryUninstallDisplayName must be a string.'
    }
    $reviewedRegistryUninstallDisplayName = [string]$psadtConfig['reviewedRegistryUninstallDisplayName']
    if ([string]::IsNullOrWhiteSpace($reviewedRegistryUninstallDisplayName) -or
        $reviewedRegistryUninstallDisplayName.Length -gt 128 -or
        $reviewedRegistryUninstallDisplayName -match '[\x00-\x1f\x7f]') {
        throw 'PSADT reviewedRegistryUninstallDisplayName must be a non-empty display name of at most 128 characters.'
    }
    $reviewedRegistryUninstallDisplayName = $reviewedRegistryUninstallDisplayName.Trim()
}
if ($reviewedRegistryInstallEvidenceConfigured -and
    -not $preserveVendorInstallationOnUninstall) {
    throw 'PSADT reviewedRegistryInstallEvidence requires preserveVendorInstallationOnUninstall.'
}
if ($reviewedAppxInstallEvidenceConfigured -and
    -not $preserveVendorInstallationOnUninstall) {
    throw 'PSADT reviewedAppxInstallEvidence requires preserveVendorInstallationOnUninstall.'
}

function Expand-ReviewedVersionPlaceholder {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Value,
        [Parameter(Mandatory = $true)]
        [string]$FieldName
    )

    if (-not $Value.Contains('<VERSION>')) {
        return $Value
    }
    if ([regex]::Matches($Value, '<VERSION>').Count -ne 1 -or
        $Version -notmatch '^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$') {
        throw "PSADT $FieldName contains an invalid version placeholder or package version."
    }
    return $Value.Replace('<VERSION>', $Version)
}

$reviewedManagedInstallDirectory = ''
if ($psadtConfig.Contains('reviewedManagedInstallDirectory') -and
    $null -ne $psadtConfig['reviewedManagedInstallDirectory']) {
    if ($psadtConfig['reviewedManagedInstallDirectory'] -isnot [string]) {
        throw 'PSADT reviewedManagedInstallDirectory must be a string.'
    }
    $reviewedManagedInstallDirectory = Expand-ReviewedVersionPlaceholder `
        -Value ([string]$psadtConfig['reviewedManagedInstallDirectory']).Trim() `
        -FieldName 'reviewedManagedInstallDirectory'
    $isReviewedMachineManagedDirectory =
        $reviewedManagedInstallDirectory -match '^(?:%(?:ProgramW6432|ProgramFiles|ProgramFiles\(x86\))%\\|%SystemDrive%\\SWSetup\\)[^*?"<>|\x00-\x1f]+$'
    $isReviewedUserDesktopManagedDirectory =
        $IsUserScope -and
        $reviewedManagedInstallDirectory -match '^%USERPROFILE%\\Desktop\\[^*?"<>|\x00-\x1f]+$'
    if ($reviewedManagedInstallDirectory.Length -gt 260 -or
        -not ($isReviewedMachineManagedDirectory -or $isReviewedUserDesktopManagedDirectory) -or
        @($reviewedManagedInstallDirectory -split '\\') -contains '..') {
        throw 'PSADT reviewedManagedInstallDirectory must be a safe machine path or a reviewed user Desktop path for a user-scope package.'
    }
}

$reviewedManagedInstallEvidenceFile = ''
$reviewedManagedInstallCompletionProcess = ''
$reviewedManagedInstallCompletionTimeoutMinutes = 0
$hasManagedInstallCompletionContract =
    ($psadtConfig.Contains('reviewedManagedInstallEvidenceFile') -and
     $null -ne $psadtConfig['reviewedManagedInstallEvidenceFile']) -or
    ($psadtConfig.Contains('reviewedManagedInstallCompletionProcess') -and
     $null -ne $psadtConfig['reviewedManagedInstallCompletionProcess']) -or
    ($psadtConfig.Contains('reviewedManagedInstallCompletionTimeoutMinutes') -and
     $null -ne $psadtConfig['reviewedManagedInstallCompletionTimeoutMinutes'])
if ($hasManagedInstallCompletionContract) {
    if ([string]::IsNullOrWhiteSpace($reviewedManagedInstallDirectory)) {
        throw 'PSADT reviewed managed install completion requires reviewedManagedInstallDirectory.'
    }
    if ($psadtConfig['reviewedManagedInstallEvidenceFile'] -isnot [string]) {
        throw 'PSADT reviewedManagedInstallEvidenceFile must be a string.'
    }
    $reviewedManagedInstallEvidenceFile = Expand-ReviewedVersionPlaceholder `
        -Value ([string]$psadtConfig['reviewedManagedInstallEvidenceFile']).Trim() `
        -FieldName 'reviewedManagedInstallEvidenceFile'
    if ($reviewedManagedInstallEvidenceFile.Length -gt 260 -or
        $reviewedManagedInstallEvidenceFile -notmatch '^(?:%(?:ProgramW6432|ProgramFiles|ProgramFiles\(x86\))%\\|%SystemDrive%\\SWSetup\\)[^*?"<>|\x00-\x1f]+$' -or
        @($reviewedManagedInstallEvidenceFile -split '\\') -contains '..' -or
        -not $reviewedManagedInstallEvidenceFile.StartsWith(
            $reviewedManagedInstallDirectory.TrimEnd('\') + '\',
            [System.StringComparison]::OrdinalIgnoreCase
        )) {
        throw 'PSADT reviewedManagedInstallEvidenceFile must be a safe file below reviewedManagedInstallDirectory.'
    }
    if ($psadtConfig.Contains('reviewedManagedInstallCompletionProcess') -and
        $null -ne $psadtConfig['reviewedManagedInstallCompletionProcess']) {
        if ($psadtConfig['reviewedManagedInstallCompletionProcess'] -isnot [string]) {
            throw 'PSADT reviewedManagedInstallCompletionProcess must be a string.'
        }
        $reviewedManagedInstallCompletionProcess = ([string]$psadtConfig['reviewedManagedInstallCompletionProcess']).Trim()
        if ($reviewedManagedInstallCompletionProcess.Length -gt 260 -or
            $reviewedManagedInstallCompletionProcess -notmatch '^%(?:ProgramW6432|ProgramFiles|ProgramFiles\(x86\))%\\[^*?"<>|\x00-\x1f]+\.exe$' -or
            @($reviewedManagedInstallCompletionProcess -split '\\') -contains '..') {
            throw 'PSADT reviewedManagedInstallCompletionProcess must be a safe executable below a Program Files environment variable.'
        }
    }
    $rawManagedInstallCompletionTimeoutMinutes = $psadtConfig['reviewedManagedInstallCompletionTimeoutMinutes']
    if (($rawManagedInstallCompletionTimeoutMinutes -isnot [byte] -and
         $rawManagedInstallCompletionTimeoutMinutes -isnot [int16] -and
         $rawManagedInstallCompletionTimeoutMinutes -isnot [int32] -and
         $rawManagedInstallCompletionTimeoutMinutes -isnot [int64]) -or
        [int]$rawManagedInstallCompletionTimeoutMinutes -lt 1 -or
        [int]$rawManagedInstallCompletionTimeoutMinutes -gt 60) {
        throw 'PSADT reviewedManagedInstallCompletionTimeoutMinutes must be an integer from 1 to 60.'
    }
    $reviewedManagedInstallCompletionTimeoutMinutes = [int]$rawManagedInstallCompletionTimeoutMinutes
}

$reviewedManagedUninstallConfigured = $false
$reviewedManagedUninstallExecutable = ''
$reviewedManagedUninstallArguments = @()
$reviewedManagedUninstallTimeoutMinutes = 0
if ($psadtConfig.Contains('reviewedManagedUninstall') -and
    $null -ne $psadtConfig['reviewedManagedUninstall']) {
    $rawManagedUninstall = $psadtConfig['reviewedManagedUninstall']
    if ($rawManagedUninstall -isnot [System.Collections.IDictionary]) {
        throw 'PSADT reviewedManagedUninstall must be an object.'
    }
    if ([string]::IsNullOrWhiteSpace($reviewedManagedInstallDirectory)) {
        throw 'PSADT reviewedManagedUninstall requires reviewedManagedInstallDirectory.'
    }
    $reviewedManagedUninstallExecutable = ([string]$rawManagedUninstall['executablePath']).Trim()
    if ($reviewedManagedUninstallExecutable.Contains('<VERSION>')) {
        if ([regex]::Matches($reviewedManagedUninstallExecutable, '<VERSION>').Count -ne 1 -or
            $Version -notmatch '^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$') {
            throw 'PSADT reviewedManagedUninstall.executablePath contains an invalid version placeholder or package version.'
        }
        $reviewedManagedUninstallExecutable = $reviewedManagedUninstallExecutable.Replace('<VERSION>', $Version)
    }
    if ($reviewedManagedUninstallExecutable.Length -gt 260 -or
        $reviewedManagedUninstallExecutable -notmatch '^%(?:ProgramW6432|ProgramFiles|ProgramFiles\(x86\))%\\[^*?"<>|\x00-\x1f]+\.exe$' -or
        @($reviewedManagedUninstallExecutable -split '\\') -contains '..') {
        throw 'PSADT reviewedManagedUninstall.executablePath must be a safe executable below a Program Files environment variable.'
    }
    $rawManagedUninstallArguments = $rawManagedUninstall['arguments']
    if ($rawManagedUninstallArguments -is [string] -or
        $rawManagedUninstallArguments -isnot [System.Collections.IEnumerable]) {
        throw 'PSADT reviewedManagedUninstall.arguments must be an array.'
    }
    foreach ($rawManagedUninstallArgument in @($rawManagedUninstallArguments)) {
        if ($rawManagedUninstallArgument -isnot [string]) {
            throw 'Every PSADT reviewed managed uninstall argument must be a string.'
        }
        $managedUninstallArgument = $rawManagedUninstallArgument.Trim()
        if ([string]::IsNullOrWhiteSpace($managedUninstallArgument) -or
            $managedUninstallArgument.Length -gt 260 -or
            [regex]::IsMatch($managedUninstallArgument, '[\x00-\x1F\x7F]')) {
            throw 'Every PSADT reviewed managed uninstall argument must be non-empty, bounded, and single-line.'
        }
        $reviewedManagedUninstallArguments += $managedUninstallArgument
    }
    if ($reviewedManagedUninstallArguments.Count -gt 20) {
        throw 'PSADT reviewedManagedUninstall.arguments must contain at most 20 entries.'
    }
    $rawManagedUninstallTimeoutMinutes = $rawManagedUninstall['completionTimeoutMinutes']
    if (($rawManagedUninstallTimeoutMinutes -isnot [byte] -and
         $rawManagedUninstallTimeoutMinutes -isnot [int16] -and
         $rawManagedUninstallTimeoutMinutes -isnot [int32] -and
         $rawManagedUninstallTimeoutMinutes -isnot [int64]) -or
        [int]$rawManagedUninstallTimeoutMinutes -lt 1 -or
        [int]$rawManagedUninstallTimeoutMinutes -gt 60) {
        throw 'PSADT reviewedManagedUninstall.completionTimeoutMinutes must be an integer from 1 to 60.'
    }
    $reviewedManagedUninstallTimeoutMinutes = [int]$rawManagedUninstallTimeoutMinutes
    $reviewedManagedUninstallConfigured = $true
}

$reviewedExactUninstallConfigured = $false
$reviewedExactUninstallExecutable = ''
$reviewedExactUninstallArguments = @()
$reviewedExactUninstallTimeoutMinutes = 0
if ($psadtConfig.Contains('reviewedExactUninstall') -and
    $null -ne $psadtConfig['reviewedExactUninstall']) {
    $rawExactUninstall = $psadtConfig['reviewedExactUninstall']
    if ($rawExactUninstall -isnot [System.Collections.IDictionary]) {
        throw 'PSADT reviewedExactUninstall must be an object.'
    }
    $reviewedExactUninstallExecutable = ([string]$rawExactUninstall['executablePath']).Trim()
    $usesPackagedInstaller = $reviewedExactUninstallExecutable -eq '%PackageInstaller%'
    if (-not $usesPackagedInstaller -and
        ($reviewedExactUninstallExecutable.Length -gt 260 -or
         $reviewedExactUninstallExecutable -notmatch '^%(?:ProgramW6432|ProgramFiles|ProgramFiles\(x86\))%\\[^*?"<>|\x00-\x1f]+\.exe$' -or
         @($reviewedExactUninstallExecutable -split '\\') -contains '..')) {
        throw 'PSADT reviewedExactUninstall.executablePath must be %PackageInstaller% or a safe executable below a Program Files environment variable.'
    }
    $rawExactUninstallArguments = $rawExactUninstall['arguments']
    if ($rawExactUninstallArguments -is [string] -or
        $rawExactUninstallArguments -isnot [System.Collections.IEnumerable]) {
        throw 'PSADT reviewedExactUninstall.arguments must be an array.'
    }
    foreach ($rawExactUninstallArgument in @($rawExactUninstallArguments)) {
        if ($rawExactUninstallArgument -isnot [string]) {
            throw 'Every PSADT reviewed exact uninstall argument must be a string.'
        }
        $exactUninstallArgument = $rawExactUninstallArgument.Trim()
        if ([string]::IsNullOrWhiteSpace($exactUninstallArgument) -or
            $exactUninstallArgument.Length -gt 260 -or
            [regex]::IsMatch($exactUninstallArgument, '[\x00-\x1F\x7F]')) {
            throw 'Every PSADT reviewed exact uninstall argument must be non-empty, bounded, and single-line.'
        }
        $reviewedExactUninstallArguments += $exactUninstallArgument
    }
    if ($reviewedExactUninstallArguments.Count -gt 20) {
        throw 'PSADT reviewedExactUninstall.arguments must contain at most 20 entries.'
    }
    $rawExactUninstallTimeoutMinutes = $rawExactUninstall['completionTimeoutMinutes']
    if (($rawExactUninstallTimeoutMinutes -isnot [byte] -and
         $rawExactUninstallTimeoutMinutes -isnot [int16] -and
         $rawExactUninstallTimeoutMinutes -isnot [int32] -and
         $rawExactUninstallTimeoutMinutes -isnot [int64]) -or
        [int]$rawExactUninstallTimeoutMinutes -lt 1 -or
        [int]$rawExactUninstallTimeoutMinutes -gt 60) {
        throw 'PSADT reviewedExactUninstall.completionTimeoutMinutes must be an integer from 1 to 60.'
    }
    $reviewedExactUninstallTimeoutMinutes = [int]$rawExactUninstallTimeoutMinutes
    $reviewedExactUninstallConfigured = $true
}

$reviewedArchiveUninstallConfigured = $false
$reviewedArchiveUninstallRelativePath = ''
$reviewedArchiveUninstallArguments = @()
$reviewedArchiveUninstallTimeoutMinutes = 0
if ($psadtConfig.Contains('reviewedArchiveUninstall') -and
    $null -ne $psadtConfig['reviewedArchiveUninstall']) {
    $rawArchiveUninstall = $psadtConfig['reviewedArchiveUninstall']
    if ($rawArchiveUninstall -isnot [System.Collections.IDictionary]) {
        throw 'PSADT reviewedArchiveUninstall must be an object.'
    }
    $reviewedArchiveUninstallRelativePath = ([string]$rawArchiveUninstall['relativePath']).Trim() -replace '/', '\'
    $archiveUninstallPathSegments = @($reviewedArchiveUninstallRelativePath -split '\\')
    if ([string]::IsNullOrWhiteSpace($reviewedArchiveUninstallRelativePath) -or
        $reviewedArchiveUninstallRelativePath.Length -gt 260 -or
        [System.IO.Path]::IsPathRooted($reviewedArchiveUninstallRelativePath) -or
        $reviewedArchiveUninstallRelativePath.StartsWith('\') -or
        $archiveUninstallPathSegments -contains '..' -or
        $reviewedArchiveUninstallRelativePath.Contains(':') -or
        $reviewedArchiveUninstallRelativePath -notmatch '(?i)\.bat$' -or
        $reviewedArchiveUninstallRelativePath -match '[*?"<>|\x00-\x1f]') {
        throw 'PSADT reviewedArchiveUninstall.relativePath must be a safe relative batch-file path.'
    }
    $rawArchiveUninstallArguments = $rawArchiveUninstall['arguments']
    if ($rawArchiveUninstallArguments -is [string] -or
        $rawArchiveUninstallArguments -isnot [System.Collections.IEnumerable]) {
        throw 'PSADT reviewedArchiveUninstall.arguments must be an array.'
    }
    foreach ($rawArchiveUninstallArgument in @($rawArchiveUninstallArguments)) {
        if ($rawArchiveUninstallArgument -isnot [string]) {
            throw 'Every PSADT reviewed archive uninstall argument must be a string.'
        }
        $archiveUninstallArgument = $rawArchiveUninstallArgument.Trim()
        if ([string]::IsNullOrWhiteSpace($archiveUninstallArgument) -or
            $archiveUninstallArgument.Length -gt 128 -or
            $archiveUninstallArgument -notmatch '^[A-Za-z0-9._:=,+{}-]+$') {
            throw 'Every PSADT reviewed archive uninstall argument must be a bounded safe token.'
        }
        $reviewedArchiveUninstallArguments += $archiveUninstallArgument
    }
    if ($reviewedArchiveUninstallArguments.Count -gt 20) {
        throw 'PSADT reviewedArchiveUninstall.arguments must contain at most 20 entries.'
    }
    $rawArchiveUninstallTimeoutMinutes = $rawArchiveUninstall['completionTimeoutMinutes']
    if (($rawArchiveUninstallTimeoutMinutes -isnot [byte] -and
         $rawArchiveUninstallTimeoutMinutes -isnot [int16] -and
         $rawArchiveUninstallTimeoutMinutes -isnot [int32] -and
         $rawArchiveUninstallTimeoutMinutes -isnot [int64]) -or
        [int]$rawArchiveUninstallTimeoutMinutes -lt 1 -or
        [int]$rawArchiveUninstallTimeoutMinutes -gt 60) {
        throw 'PSADT reviewedArchiveUninstall.completionTimeoutMinutes must be an integer from 1 to 60.'
    }
    $reviewedArchiveUninstallTimeoutMinutes = [int]$rawArchiveUninstallTimeoutMinutes
    $reviewedArchiveUninstallConfigured = $true
}
if ($reviewedExactUninstallConfigured -and $reviewedArchiveUninstallConfigured) {
    throw 'PSADT reviewed exact and archive uninstall contracts are mutually exclusive.'
}
if ($reviewedArchiveUninstallConfigured) {
    # Both trusted override types share the generated registry-removal wait.
    $reviewedExactUninstallTimeoutMinutes = $reviewedArchiveUninstallTimeoutMinutes
}

function ConvertTo-PSADTConfigValue {
    param(
        [AllowNull()][string]$Value,
        [switch]$AllowNumericLike
    )

    if ([string]::IsNullOrWhiteSpace($Value)) {
        return '$null'
    }

    if ($AllowNumericLike -and $Value -match '^(?i)0x[0-9A-F]{8}$') {
        return $Value.ToUpper()
    }
    return "'" + (ConvertTo-PSSingleQuotedContent $Value) + "'"
}

function ConvertTo-PSADTAccentValue {
    param([string]$Value)
    if ([string]::IsNullOrWhiteSpace($Value)) {
        return '$null'
    }

    $trimmed = $Value.Trim()
    if ($trimmed -match '^(?i)0x[0-9A-F]{8}$') {
        return $trimmed.ToUpper()
    }

    if ($trimmed -match '^#[0-9A-F]{6}$') {
        return "0xFF$($trimmed.TrimStart('#').ToUpper())"
    }

    if ($trimmed -match '^#[0-9A-F]{8}$') {
        return "0x$($trimmed.TrimStart('#').ToUpper())"
    }

    return "'" + (ConvertTo-PSSingleQuotedContent $trimmed) + "'"
}

function Get-MsiPropertyValue {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Property
    )

    $installer = $null
    $database = $null
    $view = $null
    $record = $null

    try {
        $installer = New-Object -ComObject WindowsInstaller.Installer
        $database = $installer.GetType().InvokeMember(
            'OpenDatabase',
            [System.Reflection.BindingFlags]::InvokeMethod,
            $null,
            $installer,
            @($Path, 0)
        )
        $escapedProperty = $Property -replace "'", "''"
        $view = $database.OpenView("SELECT ``Value`` FROM ``Property`` WHERE ``Property`` = '$escapedProperty'")
        # Windows Installer COM methods can emit incidental pipeline output.
        # Suppress it so this helper always returns exactly one scalar property
        # value instead of an Object[] that later breaks string normalization.
        [void]$view.Execute()
        $record = $view.Fetch()

        if ($record) {
            $value = [string]$record.StringData(1)
            if (-not [string]::IsNullOrWhiteSpace($value)) {
                return $value
            }
        }
    } catch {
        Write-Warning "Could not read MSI property [$Property] from [$(ConvertTo-LogSafeText $Path)]: $(ConvertTo-LogSafeText $_.Exception.Message)"
    } finally {
        if ($view) {
            try { [void]$view.Close() } catch { }
        }
        foreach ($comObject in @($record, $view, $database, $installer)) {
            if ($comObject -and [System.Runtime.InteropServices.Marshal]::IsComObject($comObject)) {
                [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($comObject)
            }
        }
    }

    return $null
}

function Update-PowerShellDataSetting {
    param(
        [string]$Path,
        [string]$Section,
        [string]$Setting,
        [string]$ValueLiteral
    )

    if (-not (Test-Path -LiteralPath $Path)) {
        return
    }

    $lines = Get-Content -Path $Path
    $sectionStart = -1
    $sectionEnd = $lines.Count - 1
    $inSection = $false
    $sectionIndent = ''
    $settingIndent = ''
    $sectionDepth = 0
    $updated = $false

    for ($index = 0; $index -lt $lines.Count; $index++) {
        $line = $lines[$index]

        if (-not $inSection -and $line -match "^\s*$([regex]::Escape($Section))\s*=\s*@\{") {
            $inSection = $true
            $sectionStart = $index
            $sectionIndent = $line -replace '(^\s*).+', '$1'
            $settingIndent = "$sectionIndent    "
            $sectionDepth = 1
            continue
        }

        if (-not $inSection) {
            continue
        }

        $sectionDepth += (([regex]::Matches($line, '\{')).Count)
        $sectionDepth -= (([regex]::Matches($line, '\}')).Count)

        if ($line -match "^\s*$([regex]::Escape($Setting))\s*=") {
            $lines[$index] = "$settingIndent$Setting = $ValueLiteral"
            $updated = $true
            break
        }

        if ($sectionDepth -le 0) {
            $sectionEnd = $index
            break
        }
    }

    if (-not $inSection) {
        return
    }

    if (-not $updated -and -not [string]::IsNullOrWhiteSpace($ValueLiteral)) {
        if (-not $sectionEnd -or $sectionEnd -lt 0) {
            $sectionEnd = $lines.Count - 1
        }

        $lines = @(
            $lines[0..($sectionEnd - 1)]
            "$settingIndent$Setting = $ValueLiteral"
            $lines[$sectionEnd..($lines.Count - 1)]
        )
    }

    # Invoke-AppDeployToolkit.exe can host Windows PowerShell 5.1, which reads a
    # data file without a byte order mark in the ANSI code page and would garble
    # non-ASCII branding text. pwsh Set-Content -Encoding UTF8 writes no BOM.
    $resolvedPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
    [System.IO.File]::WriteAllLines($resolvedPath, [string[]]$lines, [System.Text.UTF8Encoding]::new($true))
}

function Use-PSADTBrandAsset {
    param(
        [string]$Source,
        [string]$TargetName,
        [string]$PackageAssetsPath
    )

    if ([string]::IsNullOrWhiteSpace($Source)) {
        return $false
    }

    $targetFile = Join-Path $PackageAssetsPath $TargetName

    if ($Source -match '^https?://') {
        try {
            Invoke-WebRequest -Uri $Source -OutFile $targetFile -UseBasicParsing
            return $true
        } catch {
            Write-Host "Warning: Could not download branding asset '$(ConvertTo-LogSafeText $Source)': $(ConvertTo-LogSafeText $_.Exception.Message)"
            return $false
        }
    }

    if (Test-Path -LiteralPath $Source) {
        Copy-Item -LiteralPath $Source -Destination $targetFile -Force
        return $true
    }

    $workspacePath = Join-Path $env:GITHUB_WORKSPACE $Source
    if ($workspacePath -and (Test-Path -LiteralPath $workspacePath)) {
        Copy-Item -LiteralPath $workspacePath -Destination $targetFile -Force
        return $true
    }

    Write-Host "Warning: Branding asset not found: $(ConvertTo-LogSafeText $Source)"
    return $false
}

function Get-PSADTAssetFileName {
    param(
        [string]$Source,
        [string]$Fallback
    )

    if ([string]::IsNullOrWhiteSpace($Source)) {
        return $Fallback
    }

    $trimmed = $Source.Trim()
    if ($trimmed -match '^https?://') {
        try {
            $uri = [uri]$trimmed
            $fileName = [System.IO.Path]::GetFileName($uri.AbsolutePath)
            if ($fileName) {
                return $fileName
            }
        } catch {
            Write-Host "Warning: Could not parse branding URL: $(ConvertTo-LogSafeText $trimmed)"
        }
    }

    $fileName = [System.IO.Path]::GetFileName($trimmed)
    if ($fileName) {
        return $fileName
    }

    return $Fallback
}

# Extract config values with defaults
# Reviewed application adapters may append bounded vendor properties to the
# manifest-derived command. Do this before quote encoding so MSI properties are
# passed identically by QA and customer packages.
$effectiveSilentSwitches = if ($reviewedInstallArgumentsOverride) {
    $reviewedInstallArgumentsOverride
} else {
    $SilentSwitches.Trim()
}
foreach ($reviewedInstallArgument in $reviewedInstallArguments) {
    $argumentPattern = '(?i)(^|\s)' + [regex]::Escape($reviewedInstallArgument) + '(\s|$)'
    if ($effectiveSilentSwitches -notmatch $argumentPattern) {
        $effectiveSilentSwitches = "$effectiveSilentSwitches $reviewedInstallArgument".Trim()
    }
}

# This value is embedded in a single-quoted string in the generated script.
# Only quote characters need escaping; changing backticks or dollar signs would
# silently change valid vendor arguments.
$silentSwitchesEscaped = ConvertTo-PSSingleQuotedContent $effectiveSilentSwitches
$versionSingleQuoteEscaped = ConvertTo-PSSingleQuotedContent $Version
$uninstallCmd = [string]$UninstallCommand
$uninstallCmdSingleQuoteEscaped = ConvertTo-PSSingleQuotedContent $uninstallCmd
$reviewedManagedInstallDirectoryEscaped = ConvertTo-PSSingleQuotedContent $reviewedManagedInstallDirectory
$reviewedManagedInstallEvidenceFileEscaped = ConvertTo-PSSingleQuotedContent $reviewedManagedInstallEvidenceFile
$reviewedManagedInstallCompletionProcessEscaped = ConvertTo-PSSingleQuotedContent $reviewedManagedInstallCompletionProcess
$reviewedManagedUninstallExecutableEscaped = ConvertTo-PSSingleQuotedContent $reviewedManagedUninstallExecutable
$reviewedManagedUninstallArgumentsLiteral = @(
    $reviewedManagedUninstallArguments | ForEach-Object { "'" + (ConvertTo-PSSingleQuotedContent $_) + "'" }
) -join ', '
$reviewedExactUninstallExecutableEscaped = ConvertTo-PSSingleQuotedContent $reviewedExactUninstallExecutable
$reviewedExactUninstallArgumentsLiteral = @(
    $reviewedExactUninstallArguments | ForEach-Object { "'" + (ConvertTo-PSSingleQuotedContent $_) + "'" }
) -join ', '
$reviewedRegistryInstallEvidenceProviderPathEscaped = ConvertTo-PSSingleQuotedContent $reviewedRegistryInstallEvidenceProviderPath
$reviewedRegistryInstallEvidenceValueNameEscaped = ConvertTo-PSSingleQuotedContent $reviewedRegistryInstallEvidenceValueName
$reviewedAppxInstallEvidencePackageNameEscaped = ConvertTo-PSSingleQuotedContent $reviewedAppxInstallEvidencePackageName
$reviewedAppxInstallEvidencePublisherIdEscaped = ConvertTo-PSSingleQuotedContent $reviewedAppxInstallEvidencePublisherId
$reviewedInstallShieldMsiExpectedFileNameEscaped = ConvertTo-PSSingleQuotedContent $reviewedInstallShieldMsiExpectedFileName
$displayNameEscaped = ConvertTo-PSSingleQuotedContent $DisplayName
$publisherEscaped = ConvertTo-PSSingleQuotedContent $Publisher
$installTitle = Get-InstallTitle $psadtConfig $Publisher $DisplayName $Version $env:INPUT_ARCHITECTURE
$installTitleEscaped = ConvertTo-PSSingleQuotedContent $installTitle
$publisherSingleQuoteEscaped = ConvertTo-PSSingleQuotedContent $Publisher
$wingetIdSingleQuoteEscaped = ConvertTo-PSSingleQuotedContent $WingetId
$sanitizedWingetId = $WingetId -replace '[\.\-]', '_'
$sanitizedWingetIdEscaped = ConvertTo-PSSingleQuotedContent $sanitizedWingetId
$registryUninstallLocaleHint = ''
if ($WingetId -cmatch '\.([a-z]{2,3}(?:-[A-Z]{2})?)$') {
    $registryUninstallLocaleHint = $Matches[1]
}
$registryUninstallLocaleHintEscaped = ConvertTo-PSSingleQuotedContent $registryUninstallLocaleHint
$installerFileName = $env:INSTALLER_FILENAME
# Escaped variants for embedding in single-quoted and double-quoted strings in the generated script
$installerFileNameSingleQuoteEscaped = ConvertTo-PSSingleQuotedContent $installerFileName
$installerFileNameDoubleQuoteEscaped = ConvertTo-PSDoubleQuotedContent $installerFileName
$installerTypeLower = $InstallerType.ToLower()
$psadtVersion = '4.1.8'

# Custom install/uninstall command overrides from PSADT config
# Non-empty values replace the synthesized install/uninstall commands entirely
$customInstallCommand = if ($psadtConfig.installCommand) { ([string]$psadtConfig.installCommand).Trim() } else { '' }
$customUninstallCommand = if ($psadtConfig.uninstallCommand) { ([string]$psadtConfig.uninstallCommand).Trim() } else { '' }
# Overrides are embedded in single-quoted strings in the generated script.
# PowerShell also ends a single-quoted string at the typographic quotes
# U+2018 to U+201B, so the install override is escaped with the PowerShell
# encoder. A cmd.exe command line is a single line.
$customInstallCommandEscaped = [System.Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent(
    ($customInstallCommand -replace '[\r\n]+', ' '))
$customUninstallCommandEscaped = ConvertTo-PSSingleQuotedContent $customUninstallCommand

# An install override that starts with the packaged installer file is the
# generated install command with edited arguments, for example
#   "setup.exe" /s REBOOT=0 EXTRA=1
# Run it through the same native Start-ADTProcess path as the generated command,
# with the override arguments verbatim and authoritative, instead of cmd.exe.
# Every other override, including one that uses the cmd.exe operators & | < > ^,
# still runs verbatim through cmd.exe. So does an override that uses a cmd.exe
# dynamic variable such as %CD% or the %NAME:~0,3% syntax, which only cmd.exe
# resolves; plain %NAME% references are expanded on the native path. The file
# extension is checked as well because the installer type is corrected from it
# only further below.
$customInstallUsesPackagedInstaller = $false
$customInstallInvocation = [regex]::Match(
    $customInstallCommand,
    '^(?:"(?<file>[^"]+)"|(?<file>[^\s"]+))\s+(?<arguments>\S.*)$')
if ($customInstallInvocation.Success -and
    $installerTypeLower -in @('exe', 'inno', 'nullsoft', 'burn') -and
    [System.IO.Path]::GetExtension($installerFileName).ToLowerInvariant() -notin @('.msi', '.msix', '.msixbundle', '.appx', '.appxbundle', '.zip') -and
    $customInstallCommand -notmatch '[\x00-\x1F\x7F\u2018-\u201B\u2028\u2029\uFEFF&|<>^]' -and
    $customInstallCommand -inotmatch '%(?:CD|__CD__|__APPDIR__|DATE|TIME|RANDOM|ERRORLEVEL|CMDEXTVERSION|CMDCMDLINE|HIGHESTNUMANODENUMBER)%|%[^%]*:[^%]*%' -and
    [string]::Equals(
        ($customInstallInvocation.Groups['file'].Value -replace '^\.[\\/]', ''),
        $installerFileName,
        [System.StringComparison]::OrdinalIgnoreCase)) {
    $customInstallUsesPackagedInstaller = $true
    $effectiveSilentSwitches = $customInstallInvocation.Groups['arguments'].Value.Trim()
    $silentSwitchesEscaped = ConvertTo-PSSingleQuotedContent $effectiveSilentSwitches
    Write-Host "Install command override runs the packaged installer natively with the override arguments"
}

# Additional post-install / post-uninstall commands (issue #118). Each runs as its
# own Start-ADTProcess (cmd.exe /c) step after the main install/uninstall, in order.
# Collapse embedded newlines to spaces so a command can never break out of the
# single-quoted string it is embedded in within the generated script.
$postInstallCommands = @()
if ($psadtConfig.postInstallCommands) {
    $postInstallCommands = @($psadtConfig.postInstallCommands | ForEach-Object { (([string]$_) -replace '[\r\n]+', ' ').Trim() } | Where-Object { $_ })
}
$postUninstallCommands = @()
if ($psadtConfig.postUninstallCommands) {
    $postUninstallCommands = @($psadtConfig.postUninstallCommands | ForEach-Object { (([string]$_) -replace '[\r\n]+', ' ').Trim() } | Where-Object { $_ })
}
# ConvertFrom-Json replaces a lone JSON surrogate with U+FFFD. Check the raw
# hook strings too, so malformed input is refused instead of silently changed.
if ($psadtConfig.Contains('postInstallPowerShell') -or $psadtConfig.Contains('postUninstallPowerShell')) {
    $hookJson = $null
    try {
        $hookJson = [System.Text.Json.JsonDocument]::Parse([string]$env:PSADT_CONFIG)
        foreach ($hookName in @('postInstallPowerShell', 'postUninstallPowerShell')) {
            if ($psadtConfig.Contains($hookName)) {
                $hookValue = $hookJson.RootElement.GetProperty($hookName)
                if ($hookValue.ValueKind -eq [System.Text.Json.JsonValueKind]::String) { [void]$hookValue.GetString() }
            }
        }
    } catch { throw 'PSADT PowerShell hooks must contain valid Unicode string values.' }
    finally { if ($null -ne $hookJson) { $hookJson.Dispose() } }
}
$postInstallPowerShell = if ($psadtConfig.Contains('postInstallPowerShell')) {
    Get-PostPowerShellHook -Value $psadtConfig['postInstallPowerShell'] -Name 'postInstallPowerShell'
} else { '' }
$postUninstallPowerShell = if ($psadtConfig.Contains('postUninstallPowerShell')) {
    Get-PostPowerShellHook -Value $psadtConfig['postUninstallPowerShell'] -Name 'postUninstallPowerShell'
} else { '' }
# Custom detection marker root from PSADT config (issue #106)
# Subpath under the hive (no hive prefix), e.g. SOFTWARE\Contoso\Apps
# Normalization mirrors normalizeMarkerPath in lib/registry-marker.ts - keep in sync
$registryMarkerPath = if ($psadtConfig.registryMarkerPath) { ([string]$psadtConfig.registryMarkerPath).Trim() } else { '' }
$registryMarkerPath = $registryMarkerPath -replace '/', '\'
$registryMarkerPath = $registryMarkerPath -replace '\\+', '\'
$registryMarkerPath = $registryMarkerPath.Trim('\')
$registryMarkerPath = $registryMarkerPath -replace '^(HKLM|HKCU|HKEY_LOCAL_MACHINE|HKEY_CURRENT_USER):?(\\|$)', ''
$registryMarkerPath = $registryMarkerPath -replace '[*?"''<>|\x00-\x1f]', ''
$markerSegments = @($registryMarkerPath -split '\\' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$registryMarkerPath = $markerSegments -join '\'
if ([string]::IsNullOrWhiteSpace($registryMarkerPath)) { $registryMarkerPath = 'SOFTWARE\IntuneGet\Apps' }
# Escape for single-quoted embedding in the generated script (quotes are already
# stripped by normalization, this is defense in depth)
$registryMarkerPathEscaped = ConvertTo-PSSingleQuotedContent $registryMarkerPath
# Optional pre-install removal of any existing installation (opt-in via PSADT config)
$removeExistingInstall = if ($psadtConfig.removeExistingInstall) { $true } else { $false }
# Optional post-install verification against Add/Remove Programs (opt-in via PSADT config)
$verifyInstall = if ($psadtConfig.verifyInstall) { $true } else { $false }
# Only escape single quotes - the app name is embedded in a single-quoted string in the generated script
$displayNameSingleQuoteEscaped = ConvertTo-PSSingleQuotedContent $DisplayName
$brandingCompanyName = $psadtConfig.brandingCompanyName
$brandingWelcomeTitle = $psadtConfig.brandingWelcomeTitle
$brandingWelcomeMessage = $psadtConfig.brandingWelcomeMessage
$brandingAccentColor = $psadtConfig.brandingAccentColor
$brandingLogoPath = $psadtConfig.brandingLogoPath
$brandingLogoDarkPath = $psadtConfig.brandingLogoDarkPath
$brandingBannerPath = $psadtConfig.brandingBannerPath
$configPath = "$packageDir\Config\Config.psd1"
$stringsPath = "$packageDir\Strings\strings.psd1"

# Apply optional branding and asset customizations
if (-not [string]::IsNullOrWhiteSpace($brandingCompanyName)) {
    Update-PowerShellDataSetting -Path $configPath -Section 'Toolkit' -Setting 'CompanyName' -ValueLiteral (ConvertTo-PSADTConfigValue $brandingCompanyName)
}

if (-not [string]::IsNullOrWhiteSpace($brandingAccentColor)) {
    Update-PowerShellDataSetting -Path $configPath -Section 'UI' -Setting 'FluentAccentColor' -ValueLiteral (ConvertTo-PSADTAccentValue $brandingAccentColor)
}

if (-not [string]::IsNullOrWhiteSpace($brandingWelcomeMessage)) {
    Update-PowerShellDataSetting -Path $stringsPath -Section 'CloseAppsPrompt' -Setting 'CustomMessage' -ValueLiteral (ConvertTo-PSADTConfigValue $brandingWelcomeMessage)
}

$logoTarget = Get-PSADTAssetFileName -Source $brandingLogoPath -Fallback 'AppIcon.png'
if (Use-PSADTBrandAsset -Source $brandingLogoPath -TargetName $logoTarget -PackageAssetsPath "$packageDir\Assets") {
    Update-PowerShellDataSetting -Path $configPath -Section 'Assets' -Setting 'Logo' -ValueLiteral (ConvertTo-PSADTConfigValue $logoTarget)
}

$logoDarkTarget = Get-PSADTAssetFileName -Source $brandingLogoDarkPath -Fallback 'AppIconDark.png'
if (Use-PSADTBrandAsset -Source $brandingLogoDarkPath -TargetName $logoDarkTarget -PackageAssetsPath "$packageDir\Assets") {
    Update-PowerShellDataSetting -Path $configPath -Section 'Assets' -Setting 'LogoDark' -ValueLiteral (ConvertTo-PSADTConfigValue $logoDarkTarget)
}

$bannerTarget = Get-PSADTAssetFileName -Source $brandingBannerPath -Fallback 'Banner.png'
if (Use-PSADTBrandAsset -Source $brandingBannerPath -TargetName $bannerTarget -PackageAssetsPath "$packageDir\Assets") {
    Update-PowerShellDataSetting -Path $configPath -Section 'Assets' -Setting 'Banner' -ValueLiteral (ConvertTo-PSADTConfigValue $bannerTarget)
}

# PSADT 4.1 selects LogPathNoAdminRights when RequireAdmin is false. Its default
# ProgramData location is not writable by a standard user when the parent folder
# does not already exist, so session initialization can fail with exit code 60008.
if ($IsUserScope) {
    # Keep the PSADT variable as a literal for expansion when the toolkit opens
    # the user session; the resulting path is owned and writable by that user.
    $userLogPathLiteral = "'`$envLocalAppData\IntuneGet\Logs'"
    Update-PowerShellDataSetting -Path $configPath -Section 'Toolkit' -Setting 'LogPathNoAdminRights' -ValueLiteral $userLogPathLiteral
    Write-Host 'User-scope: non-admin log directory set below the current user LocalAppData path'
}

# Auto-detect installer type from file extension (override incorrect manifest data)
$fileExtension = [System.IO.Path]::GetExtension($installerFileName).ToLower()
$originalInstallerType = $installerTypeLower

# Map file extensions to correct installer types
$extensionTypeMap = @{
    '.exe' = 'exe'
    '.msi' = 'msi'
    '.msix' = 'msix'
    '.msixbundle' = 'msix'
    '.appx' = 'appx'
    '.appxbundle' = 'appx'
    '.zip' = 'zip'
}

# Only a full nested contract identifies a self-extracting ZIP.
$isSelfExtractingZip = $installerTypeLower -eq 'zip' -and $fileExtension -eq '.exe' -and
    -not [string]::IsNullOrWhiteSpace($NestedInstallerType) -and
    -not [string]::IsNullOrWhiteSpace($NestedInstallerPath)

# Override if extension doesn't match declared type
if ($extensionTypeMap.ContainsKey($fileExtension)) {
    $detectedType = $extensionTypeMap[$fileExtension]
    $shouldOverride = $false

    switch ($fileExtension) {
        '.exe' {
            if ($installerTypeLower -eq 'zip' -and -not $isSelfExtractingZip) {
                $shouldOverride = $true
            }
        }
        '.msi' {
            if ($installerTypeLower -notin 'msi', 'wix') {
                $shouldOverride = $true
            }
        }
        '.msix' {
            if ($installerTypeLower -ne 'msix') {
                $shouldOverride = $true
            }
        }
        '.msixbundle' {
            if ($installerTypeLower -ne 'msix') {
                $shouldOverride = $true
            }
        }
        '.appx' {
            if ($installerTypeLower -ne 'appx') {
                $shouldOverride = $true
            }
        }
        '.appxbundle' {
            if ($installerTypeLower -ne 'appx') {
                $shouldOverride = $true
            }
        }
    }

    if ($shouldOverride) {
        $installerTypeLower = $detectedType
        Write-Host "WARNING: Installer type overridden from '$(ConvertTo-LogSafeText $originalInstallerType)' to '$(ConvertTo-LogSafeText $installerTypeLower)' based on file extension"
    }
}

if ($installerTypeLower -eq 'zip' -and -not [string]::IsNullOrWhiteSpace($NestedInstallerPath)) {
    if ([string]::IsNullOrWhiteSpace($NestedInstallerType)) {
        throw "Zip package declares a nested installer path but no nested installer type; refusing unsafe default execution."
    }
    $NestedInstallerPath = $NestedInstallerPath.Trim() -replace '/', '\'
    $nestedPathSegments = @($NestedInstallerPath -split '\\')
    $nestedPathIsUnsafe = [System.IO.Path]::IsPathRooted($NestedInstallerPath) -or
        $NestedInstallerPath.StartsWith('\\') -or
        $nestedPathSegments -contains '..' -or
        $NestedInstallerPath.Contains(':') -or
        $NestedInstallerPath -match '[\x00-\x1f]'
    if ($nestedPathIsUnsafe) {
        throw "Unsafe nested installer path: $(ConvertTo-LogSafeText $NestedInstallerPath)"
    }
}

$executesArgumentlessPlainExe = [string]::IsNullOrWhiteSpace($effectiveSilentSwitches) -and (
    $installerTypeLower -eq 'exe' -or
    ($installerTypeLower -eq 'zip' -and $NestedInstallerType.ToLowerInvariant() -eq 'exe')
)
if ($executesArgumentlessPlainExe -and -not $reviewedArgumentlessInstall) {
    throw 'A plain EXE package without installer arguments requires a reviewed argumentless install contract.'
}

# Registry uninstall behavior belongs to the executable inside an archive, not
# to the ZIP transport. Preserve the outer type for extraction while carrying
# the effective nested engine into quiet-uninstall normalization.
$registeredInstallerTypeLower = if ($installerTypeLower -eq 'zip' -and
    -not [string]::IsNullOrWhiteSpace($NestedInstallerType)) {
    $NestedInstallerType.Trim().ToLowerInvariant()
} else {
    $installerTypeLower
}

# Reviewed executable switches must not replace MSI properties after extension
# or archive normalization selects Windows Installer. Keep supported MSI-form
# overrides (including BlueJ and PDFsam), and never silently drop properties.
$msiReviewedOverridePattern = '^(?:\s*(?:/(?:quiet|passive|norestart|promptrestart|forcerestart|q[nbrfu]?[+!-]?)|[A-Za-z_][A-Za-z0-9_.]*=(?:"[^"]*"|[^\s"]*)))+\s*$'
if ($reviewedInstallArgumentsOverride -and
    $registeredInstallerTypeLower -in @('msi', 'wix') -and
    $reviewedInstallArgumentsOverride -notmatch $msiReviewedOverridePattern) {
    if ($reviewedInstallArgumentsOverride -match '[A-Za-z_][A-Za-z0-9_.]*=') {
        throw 'The reviewed Windows Installer argument override contains unsupported syntax; correct it rather than dropping its MSI properties.'
    }
    Write-Host 'WARNING: The reviewed install argument override is not a Windows Installer command line; using the manifest MSI switches.'
    $effectiveSilentSwitches = $SilentSwitches.Trim()
    foreach ($reviewedInstallArgument in $reviewedInstallArguments) {
        if (-not [string]::IsNullOrWhiteSpace($effectiveSilentSwitches)) {
            $effectiveSilentSwitches += ' '
        }
        $effectiveSilentSwitches += $reviewedInstallArgument
    }
    $silentSwitchesEscaped = ConvertTo-PSSingleQuotedContent $effectiveSilentSwitches
}

$isNestedPortable = $installerTypeLower -eq 'zip' -and
    -not [string]::IsNullOrWhiteSpace($NestedInstallerType) -and
    $NestedInstallerType.Trim().ToLowerInvariant() -eq 'portable' -and
    -not [string]::IsNullOrWhiteSpace($NestedInstallerPath)
$isPlainPortableArchive = $installerTypeLower -eq 'zip' -and
    ([string]::IsNullOrWhiteSpace($NestedInstallerType) -or
        $NestedInstallerType.Trim().ToLowerInvariant() -eq 'portable') -and
    [string]::IsNullOrWhiteSpace($NestedInstallerPath)

$portableFolderName = ($DisplayName -replace '[<>:"/\\|?*\x00-\x1f]', '_').Trim().TrimEnd('.')
if ([string]::IsNullOrWhiteSpace($portableFolderName) -or
    $portableFolderName -match '^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$') {
    $portableFolderName = $sanitizedWingetId
}
# The catalog title pushes deeply nested Eclipse plug-ins past MAX_PATH.
$shortEclipseRoot = ($isNestedPortable -or $isPlainPortableArchive) -and -not $IsUserScope -and
    $WingetId -eq 'EclipseFoundation.Eclipse.JEE' -and
    $DisplayName -ceq 'Eclipse IDE for Enterprise Java and Web Developers'
$portableFolderNameSingleQuoteEscaped = ConvertTo-PSSingleQuotedContent $portableFolderName
$portableInstallPathLine = if ($IsUserScope) {
    "    `$installPath = Join-Path `$env:LOCALAPPDATA 'Programs\$portableFolderNameSingleQuoteEscaped'"
} elseif ($shortEclipseRoot) {
    @'
    $installPath = Join-Path $env:ProgramFiles 'IntuneGet.Eclipse.JEE'
    if (Test-Path -LiteralPath (Join-Path $env:ProgramFiles 'Eclipse IDE for Enterprise Java and Web Developers') -ErrorAction Stop) {
        throw 'Remove the legacy Eclipse JEE installation before changing folders.'
    }
    if (Test-Path -LiteralPath $installPath -ErrorAction Stop) {
        $root = Get-Item -LiteralPath $installPath -Force -ErrorAction Stop
        if (($root.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            -not (Test-Path -LiteralPath (Join-Path $installPath '.intuneget-eclipse-jee') -PathType Leaf -ErrorAction Stop)) {
            throw 'Refusing to replace or remove an unmanaged Eclipse JEE folder.'
        }
    }
'@
} else {
    "    `$installPath = Join-Path `$env:ProgramFiles '$portableFolderNameSingleQuoteEscaped'"
}

# Check if uninstall command uses special handling
$useRegistryUninstall = $false
$useMsixUninstall = $false
$usePortableUninstall = $false
$registryUninstallDisplayName = ''
$registryUninstallProductCode = ''
$msixPackageName = ''

if ($installerTypeLower -eq 'portable' -or $isNestedPortable -or $isPlainPortableArchive) {
    $usePortableUninstall = $true
    Write-Host "Using portable uninstall (folder removal)"
} elseif ($uninstallCmd -match '^REGISTRY_UNINSTALL_PRODUCT:(\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\}):([\s\S]+)\z') {
    # A display name can contain line terminators, which '.' and '$' treat
    # specially. [\s\S]+\z keeps such a name on this exact identity path.
    $useRegistryUninstall = $true
    $registryUninstallProductCode = $Matches[1]
    $registryUninstallDisplayName = $Matches[2]
} elseif ($uninstallCmd -match '^REGISTRY_UNINSTALL_KEY:((?:[A-Za-z0-9][A-Za-z0-9 ._{}()+-]{0,255}|\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\}(?:_[A-Za-z0-9._+-]{1,32}|\}_is1))):([\s\S]+)\z') {
    # Non-MSI WinGet manifests can expose a stable, edition-specific ARP key,
    # including keys with spaces or a version suffix. Reuse the existing exact
    # PSChildName lifecycle rather than broadening name matching.
    $useRegistryUninstall = $true
    $registryUninstallProductCode = $Matches[1]
    $registryUninstallDisplayName = $Matches[2]
} elseif ($uninstallCmd -match '^REGISTRY_UNINSTALL:([\s\S]+)\z') {
    $useRegistryUninstall = $true
    $registryUninstallDisplayName = $Matches[1]
} elseif ($uninstallCmd -match '^REGISTRY_UNINSTALL_(PRODUCT|KEY):') {
    # A custom uninstall command replaces the marker, as in the local packager.
    if ([string]::IsNullOrWhiteSpace($customUninstallCommand)) {
        throw 'The exact vendor uninstall identity is malformed; refusing to interpret any embedded GUID as an MSI product code.'
    }
    Write-Host 'Ignoring a malformed vendor uninstall identity because a custom uninstall command is configured.'
} elseif (Test-IntuneGetMalformedUninstallMarker $uninstallCmd) {
    # Any other uninstall marker, including one hidden behind invisible or
    # lookalike characters, is malformed. It names an application and is never
    # a command line, so it must not reach the uninstall fallback.
    if ([string]::IsNullOrWhiteSpace($customUninstallCommand)) {
        throw 'The registry uninstall identity is malformed; refusing to run it as a command.'
    }
    Write-Host 'Ignoring a malformed uninstall identity because a custom uninstall command is configured.'
} elseif ($installerTypeLower -in @('msi', 'wix') -and $uninstallCmd -match '(\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\})') {
    # Deployment profiles commonly carry the concrete msiexec uninstall command
    # instead of the internal REGISTRY_UNINSTALL_PRODUCT marker. Treat its product
    # code as the same immutable registry identity so install verification and
    # removal never fall back to a human/Winget display name.
    $useRegistryUninstall = $true
    $registryUninstallProductCode = $Matches[1]
    $registryUninstallDisplayName = $DisplayName
}

# WinGet metadata can omit, decorate, stale-cache, or leave a literal
# {PRODUCT_CODE} placeholder in an MSI uninstall command. Always read the
# authoritative identity from the downloaded MSI so neither customer packages
# nor QA can execute an unresolved template such as `msiexec /x {PRODUCT_CODE}`.
if ($fileExtension -eq '.msi') {
    $msiProductCode = [string](Get-MsiPropertyValue -Path $env:INSTALLER_PATH -Property 'ProductCode')
    if ($msiProductCode -match '^\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\}$') {
        $useRegistryUninstall = $true
        $registryUninstallProductCode = $msiProductCode.ToUpperInvariant()
        if (-not $registryUninstallDisplayName) {
            $registryUninstallDisplayName = $DisplayName
        }
        Write-Host "Using MSI database product code for registry identity: $registryUninstallProductCode"
    } else {
        throw 'The MSI database did not expose a valid ProductCode; refusing ambiguous detection or removal.'
    }
}

# A reviewed rename adapter may deliberately replace a stale transitional MSI
# ProductCode with the exact ARP display identity created by the vendor's
# chained install. Ordinary MSI packages keep the database ProductCode above.
if (-not [string]::IsNullOrWhiteSpace($reviewedRegistryUninstallDisplayName)) {
    $useRegistryUninstall = $true
    $registryUninstallProductCode = ''
    $registryUninstallDisplayName = $reviewedRegistryUninstallDisplayName
    Write-Host "Using reviewed registry display identity: $(ConvertTo-LogSafeText $registryUninstallDisplayName)"
}

$useManagedDirectoryLifecycle = -not [string]::IsNullOrWhiteSpace($reviewedManagedInstallDirectory)
if ($useManagedDirectoryLifecycle) {
    # A reviewed extractor lifecycle is deliberately not an ARP lifecycle.
    # Never let unrelated background servicing become the captured identity.
    $useRegistryUninstall = $false
    Write-Host "Using reviewed managed-directory lifecycle: $(ConvertTo-LogSafeText $reviewedManagedInstallDirectory)"
}

if ($reviewedAppxInstallEvidenceConfigured) {
    # A reviewed Appx framework lifecycle is deliberately not an ARP lifecycle.
    # Never capture unrelated background servicing such as WebView2.
    $useRegistryUninstall = $false
    if ($IsUserScope) {
        throw 'PSADT reviewedAppxInstallEvidence requires a machine-scope package.'
    }
    Write-Host "Using reviewed Appx framework evidence: $(ConvertTo-LogSafeText $reviewedAppxInstallEvidencePackageName)"
}

if ($reviewedRegistryInstallEvidenceConfigured) {
    if (-not $useRegistryUninstall -or $IsUserScope) {
        throw 'PSADT reviewedRegistryInstallEvidence requires a machine-scope registry uninstall package.'
    }
    Write-Host "Using reviewed registry installation evidence: $(ConvertTo-LogSafeText $reviewedRegistryInstallEvidenceKeyPath)"
}

if ($reviewedInstallShieldAdministrativeImageConfigured) {
    if ($IsUserScope -or $installerTypeLower -ne 'exe' -or $fileExtension -ne '.exe') {
        throw 'PSADT reviewedInstallShieldAdministrativeImage requires a machine-scope EXE package.'
    }
    if (-not $useRegistryUninstall -or
        $registryUninstallProductCode -notmatch '^\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\}$') {
        throw 'PSADT reviewedInstallShieldAdministrativeImage requires an exact manifest MSI product code.'
    }
    if (-not [string]::IsNullOrWhiteSpace($customInstallCommand)) {
        throw 'PSADT reviewedInstallShieldAdministrativeImage cannot be combined with a custom install command.'
    }
    Write-Host "Using reviewed InstallShield administrative-image lifecycle: $(ConvertTo-LogSafeText $reviewedInstallShieldMsiExpectedFileName)"
}

if ($reviewedUninstallWindowAutomationConfigured) {
    if ($IsUserScope -or
        -not $useRegistryUninstall -or
        $registeredInstallerTypeLower -in @('msi', 'wix', 'burn') -or
        -not [string]::IsNullOrWhiteSpace($customUninstallCommand) -or
        $preserveVendorInstallationOnUninstall) {
        throw 'PSADT reviewedUninstallWindowAutomation requires a machine-scope registry EXE uninstall lifecycle.'
    }

    $supportFilesDir = Join-Path $packageDir 'SupportFiles'
    $null = New-Item -ItemType Directory -Path $supportFilesDir -Force
    $windowAutomationConfigPath = Join-Path $supportFilesDir 'ReviewedUninstallWindowAutomation.json'
    $reviewedUninstallWindowAutomation |
        ConvertTo-Json -Depth 5 |
        Set-Content -LiteralPath $windowAutomationConfigPath -Encoding UTF8

    $windowAutomationHelperSource = Join-Path $PSScriptRoot 'Invoke-IntuneGetReviewedUninstallWindowAutomation.ps1'
    if (-not (Test-Path -LiteralPath $windowAutomationHelperSource -PathType Leaf)) {
        throw 'The reviewed uninstall window-automation helper source is missing.'
    }
    Copy-Item -LiteralPath $windowAutomationHelperSource -Destination (Join-Path $supportFilesDir 'Invoke-IntuneGetReviewedUninstallWindowAutomation.ps1') -Force
    Write-Host "Embedded reviewed uninstall window automation for: $(ConvertTo-LogSafeText $windowAutomationProcessName)"
}

if ($reviewedArchiveUninstallConfigured) {
    if ($IsUserScope -or
        $installerTypeLower -ne 'zip' -or
        $fileExtension -ne '.zip' -or
        -not $useRegistryUninstall -or
        $registeredInstallerTypeLower -in @('msi', 'wix', 'burn') -or
        -not [string]::IsNullOrWhiteSpace($customUninstallCommand) -or
        $preserveVendorInstallationOnUninstall) {
        throw 'PSADT reviewedArchiveUninstall requires a machine-scope registry EXE lifecycle sourced from a ZIP archive.'
    }

    $supportFilesDir = Join-Path $packageDir 'SupportFiles'
    $null = New-Item -ItemType Directory -Path $supportFilesDir -Force
    $archiveUninstallConfigPath = Join-Path $supportFilesDir 'ReviewedArchiveUninstall.json'
    [ordered]@{
        relativePath = $reviewedArchiveUninstallRelativePath
        arguments = @($reviewedArchiveUninstallArguments)
    } |
        ConvertTo-Json -Depth 3 |
        Set-Content -LiteralPath $archiveUninstallConfigPath -Encoding UTF8

    $archiveUninstallHelperSource = Join-Path $PSScriptRoot 'Invoke-IntuneGetReviewedArchiveUninstall.ps1'
    if (-not (Test-Path -LiteralPath $archiveUninstallHelperSource -PathType Leaf)) {
        throw 'The reviewed archive uninstall helper source is missing.'
    }
    Copy-Item -LiteralPath $archiveUninstallHelperSource -Destination (Join-Path $supportFilesDir 'Invoke-IntuneGetReviewedArchiveUninstall.ps1') -Force
    Write-Host "Embedded reviewed archive uninstall contract for: $(ConvertTo-LogSafeText $reviewedArchiveUninstallRelativePath)"
}

if ($useRegistryUninstall) {

    # Strip common winget package suffixes that don't appear in registry
    $suffixesToRemove = @(
        '\s*\(Install\)$',
        '\s*\(Machine-Wide Install\)$',
        '\s*\(Machine Wide Install\)$',
        '\s*\(User\)$',
        '\s*\(x64\)$',
        '\s*\(x86\)$',
        '\s*\(64-bit\)$',
        '\s*\(32-bit\)$'
    )
    foreach ($suffix in $suffixesToRemove) {
        $registryUninstallDisplayName = $registryUninstallDisplayName -replace $suffix, ''
    }
    $registryUninstallDisplayName = $registryUninstallDisplayName.Trim()
    $registryUninstallDisplayNameEscaped = ConvertTo-PSSingleQuotedContent $registryUninstallDisplayName

    $registryIdentity = if ($registryUninstallProductCode) { "product $registryUninstallProductCode" } else { 'display name fallback' }
    Write-Host "Using registry-based uninstall for: $(ConvertTo-LogSafeText $registryUninstallDisplayName) ($registryIdentity)"
} elseif (-not $usePortableUninstall -and $uninstallCmd -cmatch '^MSIX_UNINSTALL:([\s\S]*)\z') {
    $useMsixUninstall = $true
    $msixPackageName = $Matches[1]
    if ($msixPackageName -cnotmatch '^[A-Za-z0-9.-]+\z') {
        throw "The MSIX/APPX package identity is missing or unsafe; refusing an ambiguous deployment."
    }
    Write-Host "Using MSIX uninstall for package: $msixPackageName"
} elseif (-not $usePortableUninstall -and $uninstallCmd -eq 'MSI_UNINSTALL_IDENTITY_REQUIRED') {
    if ([string]::IsNullOrWhiteSpace($customUninstallCommand)) {
        throw "The MSI/WiX package has neither a product code nor a display name for safe uninstall discovery."
    }
} elseif ($installerTypeLower -eq 'zip') {
    $usePortableUninstall = $true
    Write-Host "Using portable uninstall (folder removal)"
}

$usesAppxBootstrapper = $useMsixUninstall -and $installerTypeLower -in @('exe', 'inno', 'nullsoft', 'burn')
$usesAppxLifecycle = $installerTypeLower -in @('msix', 'appx') -or
    ($installerTypeLower -eq 'zip' -and
     -not [string]::IsNullOrWhiteSpace($NestedInstallerType) -and
     $NestedInstallerType.Trim().ToLowerInvariant() -in @('msix', 'appx'))
if ($usesAppxLifecycle -and
    [string]::IsNullOrWhiteSpace($msixPackageName) -and
    ([string]::IsNullOrWhiteSpace($customInstallCommand) -or [string]::IsNullOrWhiteSpace($customUninstallCommand))) {
    throw "The MSIX/APPX package identity is missing; refusing to generate install or uninstall commands from a display-name guess."
}

# Validate and normalize app close configuration before embedding it in the
# generated deployment script. Invalid entries must fail packaging rather than
# silently omitting a required lifecycle action.
$processesToClose = @()
if ($psadtConfig.ContainsKey('processesToClose') -and $null -ne $psadtConfig.processesToClose) {
    if ($psadtConfig.processesToClose -isnot [System.Array]) {
        throw 'PSADT processesToClose must be a JSON array.'
    }
    $rawProcessesToClose = @($psadtConfig.processesToClose)
    if ($rawProcessesToClose.Count -gt 50) {
        throw 'PSADT processesToClose cannot contain more than 50 entries.'
    }

    $configuredProcessNames = [System.Collections.Generic.HashSet[string]]::new(
        [System.StringComparer]::OrdinalIgnoreCase
    )
    foreach ($process in $rawProcessesToClose) {
        if ($process -isnot [System.Collections.IDictionary] -or
            -not $process.Contains('name') -or
            $process.name -isnot [string]) {
            throw 'Each PSADT process entry must contain a string name.'
        }
        $procName = ([string]$process.name).Trim() -replace '(?i)\.exe$', ''
        if ([string]::IsNullOrWhiteSpace($procName) -or
            $procName.Length -gt 260 -or
            $procName -match '[\x00-\x1F\x7F\\/:*?"<>|]') {
            throw "Invalid PSADT process name [$(ConvertTo-LogSafeText $process.name)]. Use an executable name without a path or .exe suffix."
        }

        $procDesc = $procName
        if ($process.Contains('description') -and $null -ne $process.description) {
            if ($process.description -isnot [string]) {
                throw "The PSADT process description for [$(ConvertTo-LogSafeText $procName)] must be a string."
            }
            if (-not [string]::IsNullOrWhiteSpace([string]$process.description)) {
                $procDesc = ([string]$process.description).Trim() -replace '[\x00-\x1F\x7F]+', ' '
            }
        }
        if ($procDesc.Length -gt 260) {
            throw "The PSADT process description for [$(ConvertTo-LogSafeText $procName)] cannot exceed 260 characters."
        }

        if ($configuredProcessNames.Add($procName)) {
            $processesToClose += [pscustomobject]@{
                name = $procName
                description = $procDesc
            }
        }
    }
}
$showClosePrompt = Get-StrictPSADTBoolean -Config $psadtConfig -Name 'showClosePrompt'
$closeCountdown = 60
if ($psadtConfig.ContainsKey('closeCountdown') -and $null -ne $psadtConfig.closeCountdown) {
    $parsedCloseCountdown = 0L
    if (-not [long]::TryParse([string]$psadtConfig.closeCountdown, [ref]$parsedCloseCountdown) -or
        $parsedCloseCountdown -lt 0 -or $parsedCloseCountdown -gt 86400) {
        throw 'PSADT closeCountdown must be an integer from 0 through 86400.'
    }
    $closeCountdown = [int]$parsedCloseCountdown
}
$allowDefer = Get-StrictPSADTBoolean -Config $psadtConfig -Name 'allowDefer'
$deferTimes = 3
if ($psadtConfig.ContainsKey('deferTimes') -and $null -ne $psadtConfig.deferTimes) {
    $parsedDeferTimes = 0L
    if (-not [long]::TryParse([string]$psadtConfig.deferTimes, [ref]$parsedDeferTimes) -or
        $parsedDeferTimes -lt 0 -or $parsedDeferTimes -gt 1000) {
        throw 'PSADT deferTimes must be an integer from 0 through 1000.'
    }
    $deferTimes = [int]$parsedDeferTimes
}

# Extended welcome parameters
$blockExecution = Get-StrictPSADTBoolean -Config $psadtConfig -Name 'blockExecution'
$promptToSave = Get-StrictPSADTBoolean -Config $psadtConfig -Name 'promptToSave'
$deferDeadline = $null
if ($psadtConfig.ContainsKey('deferDeadline') -and $null -ne $psadtConfig.deferDeadline) {
    if ($psadtConfig.deferDeadline -isnot [string]) {
        throw 'PSADT deferDeadline must be an ISO date string.'
    }
    $candidateDeferDeadline = ([string]$psadtConfig.deferDeadline).Trim()
    if (-not [string]::IsNullOrWhiteSpace($candidateDeferDeadline)) {
        $parsedDeferDeadline = [DateTimeOffset]::MinValue
        if ($candidateDeferDeadline.Length -gt 64 -or
            $candidateDeferDeadline -notmatch '^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,7})?)?(?:Z|[+-]\d{2}:\d{2})?)?$' -or
            -not [DateTimeOffset]::TryParse(
                $candidateDeferDeadline,
                [System.Globalization.CultureInfo]::InvariantCulture,
                [System.Globalization.DateTimeStyles]::AllowWhiteSpaces,
                [ref]$parsedDeferDeadline
            )) {
            throw 'PSADT deferDeadline must be a valid ISO date or date-time string.'
        }
        $deferDeadline = $candidateDeferDeadline
    }
}
$deferDays = $null
if ($psadtConfig.ContainsKey('deferDays') -and $null -ne $psadtConfig.deferDays) {
    $parsedDeferDays = 0.0
    if (-not [double]::TryParse(
            [string]$psadtConfig.deferDays,
            [System.Globalization.NumberStyles]::Float,
            [System.Globalization.CultureInfo]::InvariantCulture,
            [ref]$parsedDeferDays
        ) -or $parsedDeferDays -lt 0 -or $parsedDeferDays -gt 3650) {
        throw 'PSADT deferDays must be a number from 0 through 3650.'
    }
    # IntuneGet uses zero as the UI/API sentinel for no day-based limit. PSADT
    # v4.1 rejects an explicitly supplied DeferDays value of zero, so omit the
    # parameter unless the configured duration is positive.
    if ($parsedDeferDays -gt 0) {
        $deferDays = [Convert]::ToString($parsedDeferDays, [System.Globalization.CultureInfo]::InvariantCulture)
    }
}
$forceCloseCountdown = $null
if ($psadtConfig.ContainsKey('forceCloseProcessesCountdown') -and
    $null -ne $psadtConfig.forceCloseProcessesCountdown) {
    $parsedForceCloseCountdown = 0L
    if (-not [long]::TryParse([string]$psadtConfig.forceCloseProcessesCountdown, [ref]$parsedForceCloseCountdown) -or
        $parsedForceCloseCountdown -lt 0 -or $parsedForceCloseCountdown -gt 86400) {
        throw 'PSADT forceCloseProcessesCountdown must be an integer from 0 through 86400.'
    }
    $forceCloseCountdown = [int]$parsedForceCloseCountdown
}
$persistPrompt = Get-StrictPSADTBoolean -Config $psadtConfig -Name 'persistPrompt'
$minimizeWindows = Get-StrictPSADTBoolean -Config $psadtConfig -Name 'minimizeWindows'
$windowLocation = if ($psadtConfig.windowLocation) { [string]$psadtConfig.windowLocation } else { 'Default' }
if ($windowLocation -notin @('Default', 'Center', 'Top', 'Bottom', 'TopLeft', 'TopRight', 'BottomLeft', 'BottomRight')) {
    throw "Unsupported PSADT windowLocation [$(ConvertTo-LogSafeText $windowLocation)]."
}
$checkDiskSpace = Get-StrictPSADTBoolean -Config $psadtConfig -Name 'checkDiskSpace'
$requiredDiskSpace = $null
if ($psadtConfig.ContainsKey('requiredDiskSpace') -and $null -ne $psadtConfig.requiredDiskSpace) {
    $parsedRequiredDiskSpace = 0L
    if (-not [long]::TryParse([string]$psadtConfig.requiredDiskSpace, [ref]$parsedRequiredDiskSpace) -or
        $parsedRequiredDiskSpace -lt 0 -or $parsedRequiredDiskSpace -gt [uint32]::MaxValue) {
        throw 'PSADT requiredDiskSpace must be an unsigned 32-bit integer.'
    }
    $requiredDiskSpace = [long]$parsedRequiredDiskSpace
}
$welcomeTitle = if ([string]::IsNullOrWhiteSpace($brandingWelcomeTitle)) { "$displayNameEscaped Installation" } else { $brandingWelcomeTitle -replace "'", "''" -replace '`', '``' -replace '\$', '`$' }
$welcomeMessageEscaped = if ($brandingWelcomeMessage) { $brandingWelcomeMessage -replace "'", "''" -replace '`', '``' -replace '\$', '`$' } else { '' }
$welcomeMessageEscaped = $welcomeMessageEscaped -replace "`r`n", "`r`n"

# UI elements
$progressConfig = $psadtConfig.progressDialog
$customPrompts = $psadtConfig.customPrompts
$restartPromptConfig = $psadtConfig.restartPrompt
$balloonTips = $psadtConfig.balloonTips

Write-Host "Install scope: $(ConvertTo-LogSafeText $InstallScope) (IsUserScope: $IsUserScope)"
Write-Host "Close prompt enabled: $showClosePrompt"
Write-Host "Processes to close: $($processesToClose.Count)"
if ($processesToClose.Count -gt 0) {
    Write-Host "  - $(ConvertTo-LogSafeText ($processesToClose | ForEach-Object { $_.name } | Join-String -Separator ', '))"
}

# Build the PSADT v4.1 AppProcessesToClose session value.
$processesArrayStr = '@()'
if ($processesToClose.Count -gt 0) {
    $processEntries = $processesToClose | ForEach-Object {
        $procName = ConvertTo-PSSingleQuotedContent $_.name
        $procDesc = if ($_.description) { ConvertTo-PSSingleQuotedContent $_.description } else { $procName }
        "@{ Name = '$procName'; Description = '$procDesc' }"
    }
    $processesArrayStr = "@(`n    $($processEntries -join ",`n    ")`n)"
}

# Build Show-ADTInstallationWelcome call if enabled
$welcomeCall = ''
if ($allowDefer -or $processesToClose.Count -gt 0 -or $checkDiskSpace) {
    $welcomeParams = @()
    $interactiveWelcome = $allowDefer -or ($processesToClose.Count -gt 0 -and $showClosePrompt)

    # Handle parameter sets correctly for PSADT v4
    # Deferral is interactive even when showClosePrompt is false because the
    # user must be able to choose whether to defer.
    if ($processesToClose.Count -gt 0 -and $allowDefer) {
        $welcomeParams += '-CloseProcesses $adtSession.AppProcessesToClose'
        $welcomeParams += '-AllowDeferCloseProcesses'
        if ($null -ne $forceCloseCountdown) {
            $welcomeParams += "-ForceCloseProcessesCountdown $forceCloseCountdown"
        } else {
            $welcomeParams += "-CloseProcessesCountdown $closeCountdown"
        }
        $welcomeParams += "-DeferTimes $deferTimes"
        if ($deferDeadline) { $welcomeParams += "-DeferDeadline '$(ConvertTo-PSSingleQuotedContent $deferDeadline)'" }
        if ($null -ne $deferDays) { $welcomeParams += "-DeferDays $deferDays" }
        if ($blockExecution) { $welcomeParams += '-BlockExecution' }
    } elseif ($processesToClose.Count -gt 0) {
        $welcomeParams += '-CloseProcesses $adtSession.AppProcessesToClose'
        if ($showClosePrompt) {
            if ($null -ne $forceCloseCountdown) {
                $welcomeParams += "-ForceCloseProcessesCountdown $forceCloseCountdown"
            } else {
                $welcomeParams += "-CloseProcessesCountdown $closeCountdown"
            }
        } else {
            $welcomeParams += '-Silent'
        }
        if ($blockExecution) { $welcomeParams += '-BlockExecution' }
    } elseif ($allowDefer) {
        # Only deferrals, no close prompts
        $welcomeParams += '-AllowDefer'
        $welcomeParams += "-DeferTimes $deferTimes"
        if ($deferDeadline) { $welcomeParams += "-DeferDeadline '$(ConvertTo-PSSingleQuotedContent $deferDeadline)'" }
        if ($null -ne $deferDays) { $welcomeParams += "-DeferDays $deferDays" }
    }
    if ($interactiveWelcome) {
        if (-not [string]::IsNullOrWhiteSpace($welcomeMessageEscaped)) { $welcomeParams += '-CustomText' }
        if ($promptToSave -and $processesToClose.Count -gt 0) { $welcomeParams += '-PromptToSave' }
        if ($persistPrompt) { $welcomeParams += '-PersistPrompt' }
        if ($minimizeWindows) { $welcomeParams += '-MinimizeWindows' }
        if ($windowLocation -ne 'Default') { $welcomeParams += "-WindowLocation '$(ConvertTo-PSSingleQuotedContent $windowLocation)'" }
    }
    if ($checkDiskSpace) {
        $welcomeParams += '-CheckDiskSpace'
        if ($null -ne $requiredDiskSpace) { $welcomeParams += "-RequiredDiskSpace $requiredDiskSpace" }
    }

    $welcomeCall = @(
        ''
        '    # Show installation welcome dialog (for deferrals and/or close prompts)'
        "    Show-ADTInstallationWelcome $($welcomeParams -join ' ')"
        ''
    ) -join "`r`n"
}

$uninstallWelcomeCall = ''
if ($processesToClose.Count -gt 0) {
    $uninstallWelcomeParameters = @('-CloseProcesses $adtSession.AppProcessesToClose')
    if ($showClosePrompt) {
        if ($null -ne $forceCloseCountdown) {
            $uninstallWelcomeParameters += "-ForceCloseProcessesCountdown $forceCloseCountdown"
        } else {
            $uninstallWelcomeParameters += "-CloseProcessesCountdown $closeCountdown"
        }
        if ($promptToSave) { $uninstallWelcomeParameters += '-PromptToSave' }
        if ($persistPrompt) { $uninstallWelcomeParameters += '-PersistPrompt' }
        if ($minimizeWindows) { $uninstallWelcomeParameters += '-MinimizeWindows' }
        if ($windowLocation -ne 'Default') { $uninstallWelcomeParameters += "-WindowLocation '$(ConvertTo-PSSingleQuotedContent $windowLocation)'" }
    } else {
        $uninstallWelcomeParameters += '-Silent'
    }
    if ($blockExecution) { $uninstallWelcomeParameters += '-BlockExecution' }
    $uninstallWelcomeCall = @(
        ''
        '    # Apply the PSADT v4.1 application process lifecycle before removal.'
        "    Show-ADTInstallationWelcome $($uninstallWelcomeParameters -join ' ')"
        ''
    ) -join "`r`n"
}

# Build progress dialog call if enabled
$progressCall = ''
if ($progressConfig -and $progressConfig.enabled) {
    $progressParams = @()
    if ($progressConfig.statusMessage) {
        $statusMsgEscaped = ConvertTo-PSSingleQuotedContent $progressConfig.statusMessage
        $progressParams += "-StatusMessage '$statusMsgEscaped'"
    }
    if ($progressConfig.windowLocation -and $progressConfig.windowLocation -ne 'Default') {
        $progressWindowLocationEscaped = ConvertTo-PSSingleQuotedContent ([string]$progressConfig.windowLocation)
        $progressParams += "-WindowLocation '$progressWindowLocationEscaped'"
    }
    $progressParamsStr = if ($progressParams.Count -gt 0) { " $($progressParams -join ' ')" } else { "" }
    $progressCall = @(
        ''
        '    # Show progress dialog during installation'
        "    Show-ADTInstallationProgress$progressParamsStr"
        ''
    ) -join "`r`n"
}

# Build custom prompt calls for pre-install
$preInstallPromptCalls = ''
if ($customPrompts -and $customPrompts.Count -gt 0) {
    $preInstallPrompts = $customPrompts | Where-Object { $_.enabled -and $_.timing -eq 'pre-install' }
    foreach ($prompt in $preInstallPrompts) {
        $promptParams = @()
        $titleEscaped = ConvertTo-PSSingleQuotedContent $prompt.title
        $messageEscaped = ConvertTo-PSSingleQuotedContent $prompt.message
        $promptParams += "-Title '$titleEscaped'"
        $promptParams += "-Message '$messageEscaped'"
        if ($prompt.icon -and $prompt.icon -ne 'None') { $promptParams += "-Icon '$(ConvertTo-PSSingleQuotedContent $prompt.icon)'" }
        if ($prompt.buttonLeftText) {
            $btnLeft = ConvertTo-PSSingleQuotedContent $prompt.buttonLeftText
            $promptParams += "-ButtonLeftText '$btnLeft'"
        }
        if ($prompt.buttonMiddleText) {
            $btnMiddle = ConvertTo-PSSingleQuotedContent $prompt.buttonMiddleText
            $promptParams += "-ButtonMiddleText '$btnMiddle'"
        }
        if ($prompt.buttonRightText) {
            $btnRight = ConvertTo-PSSingleQuotedContent $prompt.buttonRightText
            $promptParams += "-ButtonRightText '$btnRight'"
        }
        if ($prompt.timeout -and $prompt.timeout -gt 0) { $promptParams += "-Timeout $(ConvertTo-PSUnsignedIntegerLiteral $prompt.timeout 'customPrompts.timeout')" }
        if ($prompt.persistPrompt) { $promptParams += '-PersistPrompt' }

        $preInstallPromptCalls += @(
            ''
            '    # Show custom pre-installation prompt'
            "    Show-ADTInstallationPrompt $($promptParams -join ' ')"
        ) -join "`r`n"
    }
}

# Build custom prompt calls for post-install
$postInstallPromptCalls = ''
if ($customPrompts -and $customPrompts.Count -gt 0) {
    $postInstallPrompts = $customPrompts | Where-Object { $_.enabled -and $_.timing -eq 'post-install' }
    foreach ($prompt in $postInstallPrompts) {
        $promptParams = @()
        $titleEscaped = ConvertTo-PSSingleQuotedContent $prompt.title
        $messageEscaped = ConvertTo-PSSingleQuotedContent $prompt.message
        $promptParams += "-Title '$titleEscaped'"
        $promptParams += "-Message '$messageEscaped'"
        if ($prompt.icon -and $prompt.icon -ne 'None') { $promptParams += "-Icon '$(ConvertTo-PSSingleQuotedContent $prompt.icon)'" }
        if ($prompt.buttonLeftText) {
            $btnLeft = ConvertTo-PSSingleQuotedContent $prompt.buttonLeftText
            $promptParams += "-ButtonLeftText '$btnLeft'"
        }
        if ($prompt.buttonMiddleText) {
            $btnMiddle = ConvertTo-PSSingleQuotedContent $prompt.buttonMiddleText
            $promptParams += "-ButtonMiddleText '$btnMiddle'"
        }
        if ($prompt.buttonRightText) {
            $btnRight = ConvertTo-PSSingleQuotedContent $prompt.buttonRightText
            $promptParams += "-ButtonRightText '$btnRight'"
        }
        if ($prompt.timeout -and $prompt.timeout -gt 0) { $promptParams += "-Timeout $(ConvertTo-PSUnsignedIntegerLiteral $prompt.timeout 'customPrompts.timeout')" }
        if ($prompt.persistPrompt) { $promptParams += '-PersistPrompt' }

        $postInstallPromptCalls += @(
            ''
            '    # Show custom post-installation prompt'
            "    Show-ADTInstallationPrompt $($promptParams -join ' ')"
        ) -join "`r`n"
    }
}

# Build balloon tip calls for start
$startBalloonCalls = ''
if ($balloonTips -and $balloonTips.Count -gt 0) {
    $startTips = $balloonTips | Where-Object { $_.enabled -and $_.timing -eq 'start' }
    foreach ($tip in $startTips) {
        $tipParams = @()
        $titleEscaped = ConvertTo-PSSingleQuotedContent $tip.title
        $textEscaped = ConvertTo-PSSingleQuotedContent $tip.text
        $tipParams += "-BalloonTipTitle '$titleEscaped'"
        $tipParams += "-BalloonTipText '$textEscaped'"
        if ($tip.icon -and $tip.icon -ne 'None') { $tipParams += "-BalloonTipIcon '$(ConvertTo-PSSingleQuotedContent $tip.icon)'" }
        if ($tip.displayTime) { $tipParams += "-BalloonTipTime $(ConvertTo-PSUnsignedIntegerLiteral $tip.displayTime 'balloonTips.displayTime')" }

        $startBalloonCalls += @(
            ''
            '    # Show balloon notification at start'
            "    Show-ADTBalloonTip $($tipParams -join ' ')"
        ) -join "`r`n"
    }
}

# Build balloon tip calls for end
$endBalloonCalls = ''
if ($balloonTips -and $balloonTips.Count -gt 0) {
    $endTips = $balloonTips | Where-Object { $_.enabled -and $_.timing -eq 'end' }
    foreach ($tip in $endTips) {
        $tipParams = @()
        $titleEscaped = ConvertTo-PSSingleQuotedContent $tip.title
        $textEscaped = ConvertTo-PSSingleQuotedContent $tip.text
        $tipParams += "-BalloonTipTitle '$titleEscaped'"
        $tipParams += "-BalloonTipText '$textEscaped'"
        if ($tip.icon -and $tip.icon -ne 'None') { $tipParams += "-BalloonTipIcon '$(ConvertTo-PSSingleQuotedContent $tip.icon)'" }
        if ($tip.displayTime) { $tipParams += "-BalloonTipTime $(ConvertTo-PSUnsignedIntegerLiteral $tip.displayTime 'balloonTips.displayTime')" }

        $endBalloonCalls += @(
            ''
            '    # Show balloon notification at end'
            "    Show-ADTBalloonTip $($tipParams -join ' ')"
        ) -join "`r`n"
    }
}

# Build custom prompt calls for pre-uninstall
$preUninstallPromptCalls = ''
if ($customPrompts -and $customPrompts.Count -gt 0) {
    $preUninstallPrompts = $customPrompts | Where-Object { $_.enabled -and $_.timing -eq 'pre-uninstall' }
    foreach ($prompt in $preUninstallPrompts) {
        $promptParams = @()
        $titleEscaped = ConvertTo-PSSingleQuotedContent $prompt.title
        $messageEscaped = ConvertTo-PSSingleQuotedContent $prompt.message
        $promptParams += "-Title '$titleEscaped'"
        $promptParams += "-Message '$messageEscaped'"
        if ($prompt.icon -and $prompt.icon -ne 'None') { $promptParams += "-Icon '$(ConvertTo-PSSingleQuotedContent $prompt.icon)'" }
        if ($prompt.buttonLeftText) {
            $btnLeft = ConvertTo-PSSingleQuotedContent $prompt.buttonLeftText
            $promptParams += "-ButtonLeftText '$btnLeft'"
        }
        if ($prompt.buttonMiddleText) {
            $btnMiddle = ConvertTo-PSSingleQuotedContent $prompt.buttonMiddleText
            $promptParams += "-ButtonMiddleText '$btnMiddle'"
        }
        if ($prompt.buttonRightText) {
            $btnRight = ConvertTo-PSSingleQuotedContent $prompt.buttonRightText
            $promptParams += "-ButtonRightText '$btnRight'"
        }
        if ($prompt.timeout -and $prompt.timeout -gt 0) { $promptParams += "-Timeout $(ConvertTo-PSUnsignedIntegerLiteral $prompt.timeout 'customPrompts.timeout')" }
        if ($prompt.persistPrompt) { $promptParams += '-PersistPrompt' }

        $preUninstallPromptCalls += @(
            ''
            '    # Show custom pre-uninstall prompt'
            "    Show-ADTInstallationPrompt $($promptParams -join ' ')"
        ) -join "`r`n"
    }
}

# Build custom prompt calls for post-uninstall
$postUninstallPromptCalls = ''
if ($customPrompts -and $customPrompts.Count -gt 0) {
    $postUninstallPrompts = $customPrompts | Where-Object { $_.enabled -and $_.timing -eq 'post-uninstall' }
    foreach ($prompt in $postUninstallPrompts) {
        $promptParams = @()
        $titleEscaped = ConvertTo-PSSingleQuotedContent $prompt.title
        $messageEscaped = ConvertTo-PSSingleQuotedContent $prompt.message
        $promptParams += "-Title '$titleEscaped'"
        $promptParams += "-Message '$messageEscaped'"
        if ($prompt.icon -and $prompt.icon -ne 'None') { $promptParams += "-Icon '$(ConvertTo-PSSingleQuotedContent $prompt.icon)'" }
        if ($prompt.buttonLeftText) {
            $btnLeft = ConvertTo-PSSingleQuotedContent $prompt.buttonLeftText
            $promptParams += "-ButtonLeftText '$btnLeft'"
        }
        if ($prompt.buttonMiddleText) {
            $btnMiddle = ConvertTo-PSSingleQuotedContent $prompt.buttonMiddleText
            $promptParams += "-ButtonMiddleText '$btnMiddle'"
        }
        if ($prompt.buttonRightText) {
            $btnRight = ConvertTo-PSSingleQuotedContent $prompt.buttonRightText
            $promptParams += "-ButtonRightText '$btnRight'"
        }
        if ($prompt.timeout -and $prompt.timeout -gt 0) { $promptParams += "-Timeout $(ConvertTo-PSUnsignedIntegerLiteral $prompt.timeout 'customPrompts.timeout')" }
        if ($prompt.persistPrompt) { $promptParams += '-PersistPrompt' }

        $postUninstallPromptCalls += @(
            ''
            '    # Show custom post-uninstall prompt'
            "    Show-ADTInstallationPrompt $($promptParams -join ' ')"
        ) -join "`r`n"
    }
}

# Build restart prompt call if enabled
$restartPromptCall = ''
if ($restartPromptConfig -and $restartPromptConfig.enabled) {
    $restartParams = @()
    $countdownSeconds = if ($restartPromptConfig.countdownSeconds) { $restartPromptConfig.countdownSeconds } else { 600 }
    $countdownNoHideSeconds = if ($restartPromptConfig.countdownNoHideSeconds) { $restartPromptConfig.countdownNoHideSeconds } else { 60 }
    $restartParams += "-CountdownSeconds $(ConvertTo-PSUnsignedIntegerLiteral $countdownSeconds 'restartPrompt.countdownSeconds')"
    $restartParams += "-CountdownNoHideSeconds $(ConvertTo-PSUnsignedIntegerLiteral $countdownNoHideSeconds 'restartPrompt.countdownNoHideSeconds')"

    $restartPromptCall = @(
        ''
        '    # Show restart prompt with countdown'
        "    Show-ADTInstallationRestartPrompt $($restartParams -join ' ')"
    ) -join "`r`n"
}

# Build a deterministic, offline prerequisite sequence. Dependency files were
# hash-verified before being copied into Files\Dependencies above. They are
# installed before the primary-app uninstall snapshot so their registry entries
# cannot be mistaken for the application's vendor identity.
$dependencyInstallLines = @()
foreach ($dependency in @($PackageDependencies | Sort-Object order)) {
    $dependencyIdEscaped = ConvertTo-PSSingleQuotedContent ([string]$dependency.packageIdentifier)
    $dependencyVersionEscaped = ConvertTo-PSSingleQuotedContent ([string]$dependency.version)
    $dependencyFileEscaped = ConvertTo-PSSingleQuotedContent ([string]$dependency.fileName)
    $dependencyArgumentsEscaped = ConvertTo-PSSingleQuotedContent ([string]$dependency.silentArgs)
    $dependencyInstallerType = ([string]$dependency.installerType).ToLowerInvariant()
    $dependencyNestedPathEscaped = ConvertTo-PSSingleQuotedContent ([string]$dependency.nestedInstallerPath)
    $dependencyPackageNameEscaped = ConvertTo-PSSingleQuotedContent (([string]$dependency.packageFamilyName -split '_')[0])
    $dependencySuccessCodes = @(
        0
        @($dependency.successCodes) | ForEach-Object { [int]$_ }
    ) | Sort-Object -Unique
    $dependencyRebootCodes = @(
        @($dependency.rebootCodes) | ForEach-Object { [int]$_ }
    ) | Sort-Object -Unique
    if ($dependencyRebootCodes.Count -eq 0) {
        $dependencyRebootCodes = @(1641, 3010)
    }
    $dependencySuccessLiteral = $dependencySuccessCodes -join ', '
    $dependencyRebootLiteral = $dependencyRebootCodes -join ', '
    $dependencyInstallLines += @(
        ''
        "    # Install offline WinGet dependency: $(ConvertTo-PSCommentContent ([string]$dependency.packageIdentifier)) $(ConvertTo-PSCommentContent ([string]$dependency.version))"
        "    `$dependencyPath = Join-Path `$adtSession.DirFiles 'Dependencies\$dependencyFileEscaped'"
        '    if (-not (Test-Path -LiteralPath $dependencyPath -PathType Leaf)) {'
        "        throw 'Bundled dependency file is missing: $dependencyIdEscaped'"
        '    }'
    )
    $isWebView2Dependency = $dependency.packageIdentifier -eq 'Microsoft.EdgeWebView2Runtime'
    $isRuntimeDependency = $dependency.packageIdentifier -eq 'Microsoft.WindowsAppRuntime.2'
    $installIndent = '    '
    if ($isWebView2Dependency -and -not $IsUserScope) {
        $dependencyInstallLines += @(
            '    $webView2Satisfied = $false'
            '    $webView2Client = ''Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'''
            '    foreach ($key in @("HKLM:\SOFTWARE\WOW6432Node\$webView2Client", "HKLM:\SOFTWARE\$webView2Client")) {'
            '        try { $pv = Get-ItemPropertyValue -LiteralPath $key -Name pv -ErrorAction Stop }'
            '        catch { continue }'
            '        $installedVersion = $requiredVersion = $null'
            '        if ([version]::TryParse([string]$pv, [ref]$installedVersion) -and'
            "            [version]::TryParse('$dependencyVersionEscaped', [ref]`$requiredVersion) -and"
            '            $installedVersion -gt [version]''0.0.0.0'' -and $installedVersion -ge $requiredVersion) {'
            '            $webView2Satisfied = $true'
            '            break'
            '        }'
            '    }'
            '    if ($webView2Satisfied) {'
            "        Write-ADTLogEntry -Message 'Bundled dependency [$dependencyIdEscaped] version [$dependencyVersionEscaped] is already satisfied.' -Severity 'Success' -Source 'Install-ADTDeployment'"
            '    } else {'
        )
        $installIndent = '        '
    }
    $isRDependency = $dependency.packageIdentifier -ceq 'RProject.R'
    if ($isRDependency) {
        # https://cran.r-project.org/bin/windows/base/rw-FAQ.html (unattended installation and registry)
        # https://jrsoftware.org/ishelp/topic_setupcmdline.htm (ALLUSERS, SP-, VERYSILENT, SUPPRESSMSGBOXES, NORESTART)
        $minimumR = if ($dependency.minimumVersion) { [string]$dependency.minimumVersion } else { '0.0' }
        $rCheck = @'
    function Test-MachineR {
        $minimum = [version]'__MINIMUM__'
        # RStudio Desktop also ships an x86 session for pre-4.2 R. Other
        # consumers of the x64 dependency must have the native executable.
        $profiles = @()
        try {
            $profiles = @(Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\*' -ErrorAction Stop |
                ForEach-Object { if ($_.ProfileImagePath) { [Environment]::ExpandEnvironmentVariables($_.ProfileImagePath).TrimEnd('\') + '\' } })
        } catch { return $false }
        foreach ($view in 'HKLM:\SOFTWARE', 'HKLM:\SOFTWARE\WOW6432Node') {
            foreach ($key in 'R-core\R64', 'R-core\R64\*', 'R-core\R', 'R-core\R\*', 'Microsoft\Windows\CurrentVersion\Uninstall\R for Windows *_is1') {
                try { $entries = @(Get-ItemProperty -Path "$view\$key" -ErrorAction Stop) }
                catch { continue }
                foreach ($entry in $entries) {
                    try {
                        if ($key -like '*Uninstall*') {
                            $number = [string]$entry.DisplayVersion
                            if ($entry.PSChildName -ne "R for Windows $($number)_is1") { continue }
                            $location = [string]$entry.InstallLocation
                        } else {
                            $number = if ($entry.PSChildName -in 'R','R64') { $entry.'Current Version' } else { $entry.PSChildName }
                            $location = [string]$entry.InstallPath
                        }
                        if ($number -notmatch '\A[0-9]+\.[0-9]+\.[0-9]+\z' -or [version]"$number.0" -lt $minimum -or
                            $location -notmatch '\A[A-Za-z]:\\') { continue }
                        $root = [IO.Path]::GetFullPath($location).TrimEnd('\') + '\'
                        if ($root -match '\\Users\\|\\AppData\\' -or
                            ($profiles | Where-Object { $root.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) })) { continue }
                        foreach ($exe in 'bin\x64\R.exe','bin\x64\Rterm.exe') {
                            if (Test-Path -LiteralPath ($root + $exe) -PathType Leaf -ErrorAction Stop) { return $true }
                        }
                        if (__RSTUDIO__ -and [version]$number -lt [version]'4.2.0' -and
                            (Test-Path -LiteralPath ($root + 'bin\i386\Rterm.exe') -PathType Leaf -ErrorAction Stop)) { return $true }
                    } catch { continue }
                }
            }
        }
        return $false
    }
    if (-not (Test-MachineR)) {
        if ((Get-FileHash -LiteralPath $dependencyPath -Algorithm SHA256 -ErrorAction Stop).Hash -ne '__SHA__') {
            throw 'RProject.R SHA-256 mismatch.'
        }
'@
        $rStudio = if ($WingetId -eq 'Posit.RStudio') { '$true' } else { '$false' }
        $dependencyInstallLines += $rCheck.Replace('__MINIMUM__', $minimumR).Replace('__SHA__', $dependency.installerSha256).Replace('__RSTUDIO__', $rStudio)
        $installIndent = '        '
    }
    if ($isRuntimeDependency) {
        $runtimeCheck = @'
    # WindowsAppSDK v2.7.2 installer/dev/{install.cpp,windowsappruntime_definitions.h,
    # MachineTypeAttributes.h}. Main and Singleton are native. DDLM follows framework
    # applicability but, unlike frameworks, must be provisioned. Identities below are
    # from windowsappruntimeinstall-x64.exe .rsrc/PACKAGE/* AppxManifest.xml.
    function Get-RuntimeGaps {
        try {
            if (-not ('RuntimePlatform' -as [type])) {
                Add-Type -ErrorAction Stop -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class RuntimePlatform {
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr GetModuleHandle(string name);
    [DllImport("kernel32.dll", ExactSpelling=true)]
    static extern IntPtr GetProcAddress(IntPtr module, string name);
    [DllImport("kernelbase.dll")]
    static extern int GetMachineTypeAttributes(ushort machine, out uint attributes);
    static bool Has(string name) {
        return GetProcAddress(GetModuleHandle("kernelbase.dll"), name) != IntPtr.Zero;
    }
    public static bool NativeBootstrap() { return Has("TryCreatePackageDependency2"); }
    public static bool SupportsX64() {
        if (!Has("GetMachineTypeAttributes")) return false;
        uint flags;
        Marshal.ThrowExceptionForHR(GetMachineTypeAttributes(0x8664, out flags));
        return (flags & 1) != 0;
    }
}
"@
            }
            # v2.7.2 MddBootstrap.cpp:418, MddWin11.h:45 and IsWindowsVersion.h:60.
            $requiresDDLM = -not [RuntimePlatform]::NativeBootstrap()
            $cpu = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
            $native = @{ AMD64='x64'; ARM64='arm64'; x86='x86' }[$cpu]
            if (!$native) { throw "Unknown native architecture $cpu" }
            $arches = @($native, 'x86', '__TARGET__')
            if ($native -eq 'arm64') {
                $supportsX64 = [RuntimePlatform]::SupportsX64()
                if ($supportsX64) { $arches += 'x64' }
            }
            $minimum = [version]'__VERSION__.0'
            $singletonMinimum = [version]'800__VERSION__.0'
            $frameworks = @(Get-AppxPackage -AllUsers -PackageTypeFilter Framework -Name Microsoft.WindowsAppRuntime.2 -ErrorAction Stop)
            $apps = @(Get-AppxPackage -AllUsers -PackageTypeFilter Main -Name 'Microsoft*WinAppRuntime.*' -ErrorAction Stop)
            $provisioned = @(Get-AppxProvisionedPackage -Online -ErrorAction Stop | Select-Object -ExpandProperty PackageName)
            $healthy = @{}
            foreach ($pkg in ($frameworks + $apps)) {
                $arch = [string]$pkg.Architecture
                $version = [version]$pkg.Version
                $suffix = @{ x86='x8'; x64='x6'; arm64='a6' }[$arch]
                $family = [string]$pkg.PackageFamilyName
                $kind = switch ($family) {
                    'Microsoft.WindowsAppRuntime.2_8wekyb3d8bbwe' { 'Framework' }
                    'MicrosoftCorporationII.WinAppRuntime.Main.2_8wekyb3d8bbwe' { 'Main' }
                    'MicrosoftCorporationII.WinAppRuntime.Singleton_8wekyb3d8bbwe' { 'Singleton' }
                    "Microsoft.WinAppRuntime.DDLM.$version-$($suffix)_8wekyb3d8bbwe" { 'DDLM' }
                }
                if (!$kind) { continue }
                # Windows can replace SYSTEM staging with user registrations after sign-in.
                $states = @(foreach ($reg in $pkg.PackageUserInformation) { [string]$reg.InstallState })
                $available = $provisioned -contains $pkg.PackageFullName
                $location = [string]$pkg.InstallLocation
                $exists = $location -and (Test-Path -LiteralPath $location -PathType Container -ErrorAction Stop)
                Write-ADTLogEntry -Message "Runtime $($pkg.PackageFullName) status=$($pkg.Status) states=$($states -join ',') provisioned=$available location=[$location] exists=$exists"
                if (!$exists -or $pkg.Status -ne 'Ok' -or $states -contains 'Paused') { continue }
                if ($states -notcontains 'Installed' -and $states -notcontains 'Staged') { continue }
                if ($kind -ne 'Framework' -and !$available) { continue }
                if ($kind -eq 'Singleton') {
                    if ($version -lt $singletonMinimum) { continue }
                } elseif ($version.Major -ne 2 -or $version -lt $minimum) { continue }
                $healthy["$kind $arch"] = $true
            }
            foreach ($kind in 'Main','Singleton') {
                if (!$healthy["$kind $native"]) { "$kind $native" }
            }
            foreach ($arch in ($arches | Select-Object -Unique)) {
                if (!$healthy["Framework $arch"]) { "Framework $arch" }
                if (!$healthy["DDLM $arch"]) {
                    if ($requiresDDLM) { "DDLM $arch" }
                    else { Write-ADTLogEntry -Message "DDLM $arch unavailable, native bootstrap supported." }
                }
            }
        } catch { "unreadable runtime inventory: $($_.Exception.Message)" }
    }
    $runtimeGaps = @(Get-RuntimeGaps)
    if ($runtimeGaps.Count) {
        Write-ADTLogEntry -Message "Windows App Runtime missing or unhealthy before install: $($runtimeGaps -join ', ')"
'@
        $dependencyInstallLines += $runtimeCheck.Replace('__VERSION__', $dependencyVersionEscaped).Replace('__TARGET__', $dependency.architecture)
        $dependencyInstallLines += @(
            "        if ((Get-FileHash -LiteralPath `$dependencyPath -Algorithm SHA256 -ErrorAction Stop).Hash -ne '$($dependency.installerSha256)') {"
            "            throw 'Windows App Runtime SHA-256 mismatch.'"
            '        }'
        )
        $installIndent = '        '
    }
    $dependencyInstallLines += "${installIndent}Write-ADTLogEntry -Message 'Installing bundled dependency [$dependencyIdEscaped] version [$dependencyVersionEscaped].' -Severity 'Info' -Source 'Install-ADTDeployment'"
    if ($dependencyInstallerType -in @('msi', 'wix')) {
        $dependencyInstallLines += @(
            "    `$dependencyArgumentList = '/i `"{0}`" {1}' -f `$dependencyPath, '$dependencyArgumentsEscaped'"
            "    `$dependencyResult = Start-ADTProcess -FilePath `"`$env:SystemRoot\System32\msiexec.exe`" -ArgumentList `$dependencyArgumentList -WindowStyle Hidden -WaitForMsiExec -Timeout (New-TimeSpan -Minutes 10) -TimeoutAction Stop -SuccessExitCodes @($dependencySuccessLiteral) -RebootExitCodes @($dependencyRebootLiteral) -PassThru"
        )
    }
    elseif ($dependencyInstallerType -eq 'zip') {
        $dependencyInstallLines += @(
            "    `$dependencyExtractRoot = Join-Path `$env:TEMP 'IntuneGet-Dependency-$([int]$dependency.order)'"
            '    if (Test-Path -LiteralPath $dependencyExtractRoot) {'
            '        Remove-Item -LiteralPath $dependencyExtractRoot -Recurse -Force'
            '    }'
            '    $null = New-Item -ItemType Directory -Path $dependencyExtractRoot -Force'
            '    try {'
            '        Expand-Archive -LiteralPath $dependencyPath -DestinationPath $dependencyExtractRoot -Force'
            "        `$dependencyNestedPath = [System.IO.Path]::GetFullPath((Join-Path `$dependencyExtractRoot '$dependencyNestedPathEscaped'))"
            '        $dependencyRootPrefix = [System.IO.Path]::GetFullPath($dependencyExtractRoot).TrimEnd(''\'') + ''\'''
            '        if (-not $dependencyNestedPath.StartsWith($dependencyRootPrefix, [System.StringComparison]::OrdinalIgnoreCase) -or'
            '            -not (Test-Path -LiteralPath $dependencyNestedPath -PathType Leaf)) {'
            "            throw 'Reviewed dependency APPX payload is missing or escaped its extraction root: $dependencyIdEscaped'"
            '        }'
            "        `$existingDependency = Get-AppxProvisionedPackage -Online | Where-Object { `$_.DisplayName -eq '$dependencyPackageNameEscaped' } | Sort-Object Version -Descending | Select-Object -First 1"
            '        $dependencyNeedsInstall = $true'
            '        if ($existingDependency) {'
            "            try { `$dependencyNeedsInstall = [version]`$existingDependency.Version -lt [version]'$dependencyVersionEscaped' } catch { `$dependencyNeedsInstall = `$true }"
            '        }'
            '        if ($dependencyNeedsInstall) {'
            '            $dependencyProvisioningJob = Start-Job -ScriptBlock {'
            '                param([string]$packagePath)'
            '                $ErrorActionPreference = ''Stop'''
            '                Add-AppxProvisionedPackage -Online -PackagePath $packagePath -SkipLicense -ErrorAction Stop | Out-Null'
            '            } -ArgumentList $dependencyNestedPath'
            '            try {'
            '                while ($dependencyProvisioningJob.State -eq ''Running'') {'
            '                    $null = Wait-Job -Job $dependencyProvisioningJob -Timeout 30'
            '                    if ($dependencyProvisioningJob.State -eq ''Running'') {'
            "                        Write-ADTLogEntry -Message 'Bundled APPX dependency [$dependencyIdEscaped] provisioning is still in progress.' -Severity 'Info' -Source 'Install-ADTDeployment'"
            '                    }'
            '                }'
            '                if ($dependencyProvisioningJob.State -ne ''Completed'') {'
            '                    $dependencyProvisioningFailure = $dependencyProvisioningJob.ChildJobs | Select-Object -First 1 -ExpandProperty JobStateInfo | Select-Object -ExpandProperty Reason'
            '                    if ($dependencyProvisioningFailure) { throw $dependencyProvisioningFailure }'
            '                    throw "Bundled APPX dependency provisioning failed with job state [$($dependencyProvisioningJob.State)]."'
            '                }'
            '                Receive-Job -Job $dependencyProvisioningJob -ErrorAction Stop | Out-Null'
            '            }'
            '            finally {'
            '                if ($dependencyProvisioningJob.State -eq ''Running'') { Stop-Job -Job $dependencyProvisioningJob -ErrorAction SilentlyContinue }'
            '                Remove-Job -Job $dependencyProvisioningJob -Force -ErrorAction SilentlyContinue'
            '            }'
            "            Write-ADTLogEntry -Message 'Provisioned bundled APPX dependency [$dependencyIdEscaped].' -Severity 'Success' -Source 'Install-ADTDeployment'"
            '        }'
            '        else {'
            "            Write-ADTLogEntry -Message 'Bundled APPX dependency [$dependencyIdEscaped] is already satisfied.' -Severity 'Success' -Source 'Install-ADTDeployment'"
            '        }'
            '        $dependencyResult = [pscustomobject]@{ ExitCode = 0 }'
            '    }'
            '    finally {'
            '        if (Test-Path -LiteralPath $dependencyExtractRoot) {'
            '            Remove-Item -LiteralPath $dependencyExtractRoot -Recurse -Force -ErrorAction SilentlyContinue'
            '        }'
            '    }'
        )
    }
    else {
        $dependencyArgumentListFragment = if ([string]::IsNullOrWhiteSpace($dependencyArgumentsEscaped)) {
            ''
        } else {
            " -ArgumentList '$dependencyArgumentsEscaped'"
        }
        $dependencyTimeout = if ($isWebView2Dependency) { $MainInstallerTimeoutMinutes } else { 10 }
        $dependencyInstallLines += "${installIndent}`$dependencyResult = Start-ADTProcess -FilePath `$dependencyPath$dependencyArgumentListFragment -WindowStyle Hidden -WaitForMsiExec -Timeout (New-TimeSpan -Minutes $dependencyTimeout) -TimeoutAction Stop -SuccessExitCodes @($dependencySuccessLiteral) -RebootExitCodes @($dependencyRebootLiteral) -PassThru"
    }
    $dependencyInstallLines += @(
        "${installIndent}if (`$dependencyResult.ExitCode -in @($dependencyRebootLiteral)) {"
        "${installIndent}    `$script:DependencyRebootExitCode = 3010"
        "${installIndent}}"
    )
    if (-not $restartRequired) {
        # A dependency may accept codes outside the main app's success list.
        # Don't mistake one for a failure when a dependency reboot is pending.
        $dependencyInstallLines += @(
            "${installIndent}if (`$script:DependencyRebootExitCode -and `$dependencyResult.ExitCode -notin @(0, 1641, 3010)) {"
            "${installIndent}    `$adtSession.SetExitCode(0)"
            "${installIndent}}"
        )
    }
    if ($isRuntimeDependency) {
        $dependencyInstallLines += @'
        $pendingRestart = $dependencyResult.ExitCode -in 1641,3010
        for ($attempt = 1; $attempt -le 3; $attempt++) {
            $runtimeGaps = @(Get-RuntimeGaps)
            Write-ADTLogEntry -Message "Windows App Runtime exit=$($dependencyResult.ExitCode) attempt=$attempt missing or unhealthy=[$($runtimeGaps -join ', ')]"
            if (!$runtimeGaps.Count -or $pendingRestart) { break }
            if ($attempt -lt 3) { Start-Sleep -Seconds 2 }
        }
        if ($runtimeGaps.Count -and !$pendingRestart) {
            throw "Windows App Runtime missing or unhealthy after install: $($runtimeGaps -join ', ')"
        }
'@
    }
    if ($isRDependency) {
        $dependencyInstallLines += @(
            "        if (-not (Test-MachineR)) { throw 'RProject.R missing or unusable after installation. Expected machine-wide R $minimumR or newer.' }"
            '    }'
        )
    }
    if ($isRuntimeDependency -or ($isWebView2Dependency -and -not $IsUserScope)) {
        $dependencyInstallLines += '    }'
    }
}

# Only ARP-backed installers can establish a current installation this way.
$checkCurrentVersion = $psadtConfig.skipInstallIfCurrentVersionPresent -is [bool] -and
    $psadtConfig.skipInstallIfCurrentVersionPresent -and
    $null -eq $psadtConfig.reviewedMultiProductInstallMinimumCount -and -not $reviewedRegistryInstallEvidenceConfigured -and
    -not ($usePortableUninstall -or $useMsixUninstall -or $usesAppxLifecycle -or $useManagedDirectoryLifecycle -or $reviewedAppxInstallEvidenceConfigured)
if ($checkCurrentVersion) {
    $currentHive = if ($IsUserScope) { 'HKEY_CURRENT_USER' } else { 'HKEY_LOCAL_MACHINE' }
    $currentScope = "[string]`$_.PSPath -match '^(?:Microsoft\.PowerShell\.Core\\Registry::|Registry::)?$currentHive\\'"
    $currentType = if ($registeredInstallerTypeLower -in @('msi', 'wix')) { 'MSI' } else { 'EXE' }
    $currentName = if ($useRegistryUninstall) { $registryUninstallDisplayNameEscaped } else { $displayNameEscaped }
    $productGuid = [guid]::Empty
    $hasCurrentGuid = [guid]::TryParseExact($registryUninstallProductCode, 'B', [ref]$productGuid) -and $productGuid -ne [guid]::Empty
    $hasCurrentName = -not [string]::IsNullOrWhiteSpace($Publisher) -and -not [string]::IsNullOrWhiteSpace($currentName)
    $checkCurrentVersion = $hasCurrentGuid -or $hasCurrentName
    if ($hasCurrentName) {
        $currentQuery = "Get-ADTApplication -Name '$currentName' -NameMatch 'Exact'"
        if (-not $hasCurrentGuid) { $currentQuery += " -ApplicationType '$currentType'" }
        $currentFilter = " -and [string]`$_.Publisher -eq '$publisherEscaped'"
        if (-not $IsUserScope) {
            switch (([string]$env:INPUT_ARCHITECTURE).Trim()) {
                'x64' { $currentFilter += ' -and $_.Is64BitApplication -eq $true' }
                'x86' { $currentFilter += ' -and $_.Is64BitApplication -eq $false' }
            }
        }
    }
}

# Legacy markers have only a key. Resolve that key across hives once, then
# constrain completion to the selected registration.
$uninstallScopeFilter = ''
if ($checkCurrentVersion) {
    $hivePattern = '^(?:Microsoft\.PowerShell\.Core\\Registry::|Registry::)?(HKEY_LOCAL_MACHINE|HKEY_CURRENT_USER)\\'
    $uninstallScopeFilter = ' -and [string]$_.PSPath -match $uninstallScope'
}

# Build Invoke-AppDeployToolkit.ps1 script content using PSADT v4 native syntax
$lines = @(
    '<#'
    '.SYNOPSIS'
    "    $(ConvertTo-PSCommentContent $DisplayName) Deployment Script"
    '.DESCRIPTION'
    '    Deploys the application using PSAppDeployToolkit v4'
    '#>'
    ''
    '[CmdletBinding()]'
    'param'
    '('
    '    [Parameter(Mandatory = $false)]'
    '    [ValidateSet(''Install'', ''Uninstall'', ''Repair'')]'
    '    [System.String]$DeploymentType,'
    ''
    '    [Parameter(Mandatory = $false)]'
    '    [ValidateSet(''Auto'', ''Interactive'', ''NonInteractive'', ''Silent'')]'
    '    [System.String]$DeployMode,'
    ''
    '    [Parameter(Mandatory = $false)]'
    '    [System.Management.Automation.SwitchParameter]$SuppressRebootPassThru,'
    ''
    '    [Parameter(Mandatory = $false)]'
    '    [System.Management.Automation.SwitchParameter]$TerminalServerMode,'
    ''
    '    [Parameter(Mandatory = $false)]'
    '    [System.Management.Automation.SwitchParameter]$DisableLogging'
    ')'
    ''
    '##================================================'
    '## MARK: Variables'
    '##================================================'
    ''
    '$adtSession = @{'
    "    AppVendor = '$publisherEscaped'"
    "    AppName = '$displayNameEscaped'"
    "    AppVersion = '$versionSingleQuoteEscaped'"
    '    AppArch = '''''
    '    AppLang = ''EN'''
    '    AppRevision = ''01'''
    "    AppSuccessExitCodes = @($appSuccessExitCodesLiteral)"
    '    AppRebootExitCodes = @(1641, 3010)'
    "    AppProcessesToClose = $processesArrayStr"
    '    AppScriptVersion = ''1.0.0'''
    '    AppScriptDate = (Get-Date -Format ''yyyy-MM-dd'')'
    '    AppScriptAuthor = ''IntuneGet'''
    "    RequireAdmin = `$$(-not $IsUserScope)"
    '    InstallName = '''''
    "    InstallTitle = '$installTitleEscaped'"
    '    DeployAppScriptFriendlyName = $MyInvocation.MyCommand.Name'
    '    DeployAppScriptParameters = $PSBoundParameters'
    "    DeployAppScriptVersion = '$psadtVersion'"
    '}'
    ''
    'function Write-IntuneGetRegistrationEvidence'
    '{'
    '    param($Application, [ValidateSet(''install'', ''uninstall'')] [string]$Stage)'
    '    # Advisory enums and booleans only. Never emit registry values, names, arguments or paths.'
    '    try {'
    '        $registry = ''unknown'''
    '        $registryPath = [string]$Application.PSPath'
    '        if ($registryPath -match ''(?i)HKEY_LOCAL_MACHINE\\'') {'
    '            $registry = if ($registryPath -match ''(?i)\\WOW6432Node\\'') { ''machine32'' } else { ''machine64'' }'
    '        } elseif ($registryPath -match ''(?i)HKEY_USERS\\S-1-5-18\\'') { $registry = ''system-user'' }'
    '        elseif ($registryPath -match ''(?i)HKEY_(?:CURRENT_USER|USERS)\\'') { $registry = ''user'' }'
    '        $view = if ($null -eq $Application.Is64BitApplication) { ''unknown'' } elseif ($Application.Is64BitApplication) { ''x64'' } else { ''x86'' }'
    '        function Get-RegisteredPathEvidence($Value, $Type) {'
    '            $path = [string]$Value'
    '            if ([string]::IsNullOrWhiteSpace($path)) { return ''absent'' }'
    '            # Refuse UNC, provider, device and relative paths; do not expand or derive alternatives.'
    '            if ($path -notmatch ''^[A-Za-z]:\\'' -or $path -match ''[\x00-\x1f]'') { return ''unsupported'' }'
    '            if ($path.Length -gt 1024 -or ([System.IO.DriveInfo]::new($path.Substring(0, 3))).DriveType -ne [System.IO.DriveType]::Fixed) { return ''unsupported'' }'
    '            $placement = if ($path -match ''(?i)\\config\\systemprofile\\'') { ''sysprof'' } else { ''local'' }'
    '            $parts = $path.Substring(3).Split([char]''\'', [System.StringSplitOptions]::RemoveEmptyEntries)'
    '            if ($parts.Count -gt 32 -or @($parts | Where-Object { $_ -in @(''.'', ''..'') -or $_.Contains('':'') }).Count) { return ''unsupported'' }'
    '            $parent = $path.Substring(0, 3)'
    '            foreach ($part in $parts) {'
    '                $parent = Join-Path $parent $part'
    '                try { $item = Get-Item -LiteralPath $parent -Force -ErrorAction Stop } catch [System.Management.Automation.ItemNotFoundException] { return "$($placement):missing" } catch { return ''unknown'' }'
    '                if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { return ''unsupported'' }'
    '            }'
    '            $exists = ''unknown'''
    '            try { $exists = if (Test-Path -LiteralPath $path -PathType $Type -ErrorAction Stop) { ''exists'' } else { ''missing'' } } catch { }'
    '            return "$($placement):$exists"'
    '        }'
    '        $uninstall = Get-RegisteredPathEvidence $Application.UninstallStringFilePath ''Leaf'''
    '        $quiet = Get-RegisteredPathEvidence $Application.QuietUninstallStringFilePath ''Leaf'''
    '        $location = Get-RegisteredPathEvidence $Application.InstallLocation ''Container'''
    '        Write-ADTLogEntry -Message "Registration evidence: stage=$Stage registry=$registry view=$view uninstall=$uninstall quiet=$quiet location=$location" -Source ''RegistrationEvidence'''
    '    } catch {'
    '        # Diagnostic access or logging failures must never change the lifecycle result.'
    '        try { Write-ADTLogEntry -Message "Registration evidence: stage=$Stage unavailable" -Source ''RegistrationEvidence'' } catch { }'
    '    }'
    '}'
    ''
    'function Install-ADTDeployment'
    '{'
    '    [CmdletBinding()]'
    '    param ()'
    if ($checkCurrentVersion) {
        '    $skipInstall = $false'
        '    try {'
        if ($hasCurrentGuid) {
            "        `$currentApps = @(Get-ADTApplication -FilterScript { `$_.PSChildName -eq '$registryUninstallProductCode' } -ErrorAction Stop | Where-Object { $currentScope })"
        } else {
            '        $currentApps = @()'
        }
        if ($hasCurrentName) {
            '        if ($currentApps.Count -eq 0) {'
            "            `$currentApps = @($currentQuery -ErrorAction Stop | Where-Object {"
            "                $currentScope$currentFilter"
            '            })'
            '        }'
        }
        '        $installedVersion = $null'
        '        $requestedVersion = $null'
        '        $skipInstall = $currentApps.Count -eq 1 -and'
        '            -not [string]::IsNullOrWhiteSpace($currentApps[0].PSChildName) -and'
        '            [version]::TryParse([string]$currentApps[0].DisplayVersion, [ref]$installedVersion) -and'
        '            [version]::TryParse([string]$adtSession.AppVersion, [ref]$requestedVersion) -and'
        '            $installedVersion -ge $requestedVersion'
        '    } catch { $skipInstall = $false }'
        '    if ($skipInstall) {'
        '        $capturedUninstallKey = [string]$currentApps[0].PSChildName'
        '        $capturedUninstallName = [string]$currentApps[0].DisplayName'
        '        $capturedUninstallPublisher = [string]$currentApps[0].Publisher'
        '        Write-ADTLogEntry -Message "Skipping installation of [$capturedUninstallName]: installed version [$installedVersion] satisfies [$requestedVersion]." -Source ''Install-ADTDeployment'''
        '    } else {'
    }
    $startBalloonCalls
    $welcomeCall
    $preInstallPromptCalls
    $progressCall
)

# Add installer file existence check before install commands. The progress dialog
# is emitted above only when progressDialog.enabled is true so package behavior
# continues to match the effective PSADT configuration.
$lines += @(
    ''
    '    # Verify installer file exists before proceeding'
    "    `$installerPath = Join-Path `$adtSession.DirFiles '$installerFileNameSingleQuoteEscaped'"
    '    if (-not (Test-Path -LiteralPath $installerPath)) {'
    '        Write-ADTLogEntry -Message "Installer file not found: $installerPath" -Severity ''Error'' -Source ''Install-ADTDeployment'''
    '        throw "Installer file not found: $installerPath"'
    '    }'
    ''
)
$lines += $dependencyInstallLines
if ($restartRequired) {
    # Waited dependencies also set the session code. Keep their reboot request
    # in the dependency flag so it cannot be mistaken for a main installer 1641.
    if ($PackageDependencies.Count -gt 0) {
        $lines += '    $adtSession.SetExitCode(0)'
    }
    # Direct and nested Appx installs can skip the main package after dependencies.
    $lines += '    $shouldInstallPackage = $true'
    $lines += '    $installerInitiatedRestart = $false'
}

if ($reviewedAppxInstallEvidenceConfigured) {
    $lines += @(
        '    # Verify the exact adapter-reviewed shared Appx framework identity.'
        '    function Test-IntuneGetReviewedAppxInstallEvidence {'
        "        `$minimumAppxVersion = [version]'$reviewedAppxInstallEvidenceMinimumVersion'"
        "        `$matchingPackages = @(Get-AppxPackage -AllUsers -Name '$reviewedAppxInstallEvidencePackageNameEscaped' -ErrorAction SilentlyContinue | Where-Object {"
        "            [string]`$_.Name -eq '$reviewedAppxInstallEvidencePackageNameEscaped' -and"
        "            [string]`$_.PublisherId -eq '$reviewedAppxInstallEvidencePublisherIdEscaped' -and"
        '            [bool]$_.IsFramework -and'
        '            [version]$_.Version -ge $minimumAppxVersion'
        '        })'
        '        return $matchingPackages.Count -gt 0'
        '    }'
        ''
    )
} elseif ($useRegistryUninstall -and $reviewedRegistryInstallEvidenceConfigured) {
    $lines += @(
        '    # Verify the adapter-reviewed Windows runtime signal instead of guessing an ARP identity.'
        '    $capturedUninstallKey = $null'
        '    $capturedUninstallName = $null'
        '    $capturedUninstallPublisher = $null'
        '    $reviewedRegistryInstallationVerified = $false'
        '    function Test-IntuneGetReviewedRegistryInstallEvidence {'
        '        try {'
        "            `$evidenceKey = Get-Item -LiteralPath '$reviewedRegistryInstallEvidenceProviderPathEscaped' -ErrorAction Stop"
        "            if (`$evidenceKey.GetValueKind('$reviewedRegistryInstallEvidenceValueNameEscaped') -ne [Microsoft.Win32.RegistryValueKind]::DWord) { return `$false }"
        "            `$evidenceValue = `$evidenceKey.GetValue('$reviewedRegistryInstallEvidenceValueNameEscaped', `$null)"
        "            return `$null -ne `$evidenceValue -and [uint64]`$evidenceValue -ge [uint64]$reviewedRegistryInstallEvidenceMinimumDword"
        '        } catch {'
        '            return $false'
        '        }'
        '    }'
        ''
    )
} elseif ($useRegistryUninstall) {
    # A reviewed long-running bootstrapper can hand work to a detached child
    # before its own process handle completes. Reuse the reviewed completion
    # ceiling for exact ARP registration instead of reverting to the generic
    # one-minute capture window after the parent exits.
    $registryUninstallVerificationAttempts = if ($reviewedInstallCompletionTimeoutMinutes -gt 0) {
        [Math]::Max(30, $reviewedInstallCompletionTimeoutMinutes * 30)
    } else {
        30
    }
    $lines += @(
        '    # Snapshot uninstall entries so the exact vendor entry created or updated by this installer can be reused later.'
        '    $preInstallApplications = @(Get-ADTApplication -ErrorAction SilentlyContinue)'
        "    `$configuredUninstallProductCode = '$(ConvertTo-PSSingleQuotedContent $registryUninstallProductCode)'"
        "    `$configuredUninstallDisplayName = '$registryUninstallDisplayNameEscaped'"
        "    `$configuredUninstallLocaleHint = '$registryUninstallLocaleHintEscaped'"
        '    $capturedUninstallKey = $null'
        '    $capturedUninstallName = $null'
        '    $capturedUninstallPublisher = $null'
        '    $multiProductInstallationVerified = $false'
        ''
    )
}

# Share the identity tiers with default uninstall. Pre-install removal requires
# one constrained candidate and keeps ambiguity from falling through to a weaker tier.
function Get-RegisteredApplicationMatcherLines {
    param([string]$registeredInstallerTypeLower, [switch]$PreInstall)

    $capturedScopeFilter = if (-not $PreInstall -and $checkCurrentVersion) {
        ' -and (-not $recordedHive -or [string]$_.PSPath -match $uninstallScope)'
    } else { '' }
    $querySuffix = if ($PreInstall) { ' -ErrorAction Stop | Where-Object -FilterScript $matchesPreInstallIdentity' } else { '' }
    $capturedQuerySuffix = $querySuffix
    if (-not $PreInstall -and $checkCurrentVersion) {
        $querySuffix = ' | Where-Object { [string]$_.PSPath -match $uninstallScope }'
    }
    $arrayStart = if ($PreInstall) { '@(' } else { '' }
    $arrayEnd = if ($PreInstall) { ')' } else { '' }
    @(
        ('    $installedApps = ' + $arrayStart + 'if ($capturedUninstallKey) {')
        if ($PreInstall) {
            '        $matcherTier = ''captured uninstall key'''
        } else {
            '        Write-ADTLogEntry -Message "Searching for captured vendor uninstall entry: $capturedUninstallKey" -Source ''Uninstall-ADTDeployment'''
        }
        ('        @(Get-ADTApplication -FilterScript { $_.PSChildName -eq $capturedUninstallKey' + $capturedScopeFilter + ' }' + $capturedQuerySuffix + ')')
        '    } elseif ($configuredProductCode) {'
        if ($PreInstall) {
            '        $matcherTier = ''manifest registry key'''
        } else {
            '        Write-ADTLogEntry -Message "No captured entry; searching for manifest registry key: $configuredProductCode" -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
        }
        ('        @(Get-ADTApplication -FilterScript { $_.PSChildName -eq $configuredProductCode }' + $querySuffix + ')')
        '    } else {'
        if ($PreInstall) {
            '        $matcherTier = ''exact display name'''
        } else {
            '        Write-ADTLogEntry -Message "No captured uninstall entry; searching by exact configured application name: $appName" -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
        }
        ('        @(Get-ADTApplication -Name $appName -NameMatch ''Exact''' + $querySuffix + ')')
        ('    }' + $arrayEnd)
        ''
        '    if ($installedApps.Count -eq 0 -and -not $capturedUninstallKey -and -not $configuredProductCode -and $configuredVersionedAppName) {'
        ('        $versionedMatches = @(Get-ADTApplication -Name $configuredVersionedAppName -NameMatch ''Exact''' + $querySuffix + ' | Where-Object {')
        '            [string]$_.DisplayVersion -eq $configuredVersion'
        '        })'
        if ($PreInstall) {
            '        $installedApps = $versionedMatches'
            '        $matcherTier = ''exact versioned name'''
        } else {
            '        if ($versionedMatches.Count -eq 1) { $installedApps = $versionedMatches }'
        }
        '    }'
        ''
        "    `$allowContainsFallback = '$(ConvertTo-PSSingleQuotedContent $registeredInstallerTypeLower)' -notin @('msi', 'wix')"
        '    if ($installedApps.Count -eq 0 -and -not $capturedUninstallKey -and -not $configuredProductCode -and $allowContainsFallback) {'
        ('        $containsMatches = @(Get-ADTApplication -Name $appName -NameMatch ''Contains''' + $querySuffix + ')')
        '        $bundleMatches = @($containsMatches | Where-Object {'
        '            $systemComponentProperty = $_.PSObject.Properties[''SystemComponent'']'
        '            $isVisibleApplication = -not $systemComponentProperty -or -not [bool]$systemComponentProperty.Value'
        '            $isVisibleApplication -and -not $_.WindowsInstaller'
        '        })'
        if ($PreInstall) {
            '        $installedApps = $bundleMatches'
            '        $matcherTier = ''visible non-MSI contains'''
        } else {
            '        if ($bundleMatches.Count -eq 1) {'
            '            $installedApps = $bundleMatches'
            '        } elseif ($containsMatches.Count -eq 1) {'
            '            $installedApps = $containsMatches'
            '        }'
        }
        '    }'
    )
}

if ($removeExistingInstall -or $useRegistryUninstall) {
    $markerProviderPath = if ($IsUserScope) {
        "Registry::HKEY_CURRENT_USER\$registryMarkerPathEscaped\$sanitizedWingetIdEscaped"
    } else {
        "Registry::HKEY_LOCAL_MACHINE\$registryMarkerPathEscaped\$sanitizedWingetIdEscaped"
    }
}

# Optional pre-install removal of existing installations (opt-in via PSADT config)
if ($removeExistingInstall) {
    Write-Host "Pre-install removal of existing installations enabled"
    $preInstallName = if ($useRegistryUninstall) { $registryUninstallDisplayNameEscaped } else { $displayNameSingleQuoteEscaped }
    $expectedArchitecture = ConvertTo-PSSingleQuotedContent ([string]$env:INPUT_ARCHITECTURE).Trim().ToLowerInvariant()
    $preInstallMatcherLines = Get-RegisteredApplicationMatcherLines -registeredInstallerTypeLower $registeredInstallerTypeLower -PreInstall
    $lines += @(
        '    ## Remove any existing installation before installing'
        '    try {'
        '        & {'
        "            `$appName = '$preInstallName'"
        "            `$configuredProductCode = '$(ConvertTo-PSSingleQuotedContent $registryUninstallProductCode)'"
        '            $configuredVersion = [string]$adtSession.AppVersion'
        '            $configuredVersionedAppName = if (-not [string]::IsNullOrWhiteSpace($configuredVersion)) { "$appName $configuredVersion" } else { $null }'
        "            `$markerValues = Get-ItemProperty -LiteralPath '$markerProviderPath' -ErrorAction SilentlyContinue"
        '            $capturedUninstallKey = [string]$markerValues.UninstallRegistryKey'
        "            `$expectedPublisher = '$publisherSingleQuoteEscaped'"
        "            `$expectedArchitecture = '$expectedArchitecture'"
        '            $matchesPreInstallIdentity = {'
        '                if (-not [string]::IsNullOrWhiteSpace($expectedPublisher) -and -not [string]::Equals([string]$_.Publisher, $expectedPublisher, [System.StringComparison]::OrdinalIgnoreCase)) { return $false }'
        '                # PSADT exposes registry bitness. A 64-bit entry on ARM64 cannot establish x64 vs ARM64 identity.'
        '                $is64BitApplication = $_.Is64BitApplication'
        '                switch ($expectedArchitecture) {'
        '                    ''x86'' { return $is64BitApplication -eq $false }'
        '                    ''x64'' { return $is64BitApplication -eq $true -and [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq ''X64'' }'
        '                    ''arm'' { return $false }'
        '                    ''arm64'' { return $false }'
        '                    default { return $true }'
        '                }'
        '            }'
        ($preInstallMatcherLines | ForEach-Object { if ($_ -ne '') { '        ' + $_ } else { '' } })
        '            if ($installedApps.Count -eq 1) {'
        '                $matchedApplication = $installedApps[0]'
        '                Write-ADTLogEntry -Message "Pre-install removal matched [$($matchedApplication.DisplayName)] version [$($matchedApplication.DisplayVersion)] by $matcherTier." -Source ''Install-ADTDeployment'''
        '                Uninstall-ADTApplication -InstalledApplication $matchedApplication -ErrorAction Stop'
        if ($restartRequired) {
            '                if ($adtSession.GetExitCode() -in @(1641, 3010)) {'
            '                    $script:InstallRebootExitCode = 3010'
            '                    $adtSession.SetExitCode(0)'
            '                }'
        }
        '            } else {'
        '                Write-ADTLogEntry -Message "Found $($installedApps.Count) matching installed applications; pre-install removal was skipped." -Severity ''Warning'' -Source ''Install-ADTDeployment'''
        '            }'
        '        }'
        '    }'
        '    catch {'
        if ($PackageDependencies.Count -gt 0 -and ($postInstallPowerShell -or -not $restartRequired)) {
            # A dependency reboot already takes precedence over this warning. Clear it
            # here so even a hook that later reports the same failure code wins.
            '        if ($script:DependencyRebootExitCode) { $adtSession.SetExitCode(0) }'
        }
        '        Write-ADTLogEntry -Message "Pre-install removal failed: $($_.Exception.Message)" -Severity ''Warning'' -Source ''Install-ADTDeployment'''
        '    }'
        ''
    )
}

# Generate install command. Reviewed administrative-image adapters take
# precedence over generic launcher synthesis; application adapters remove
# customer overrides.
function Get-MsiInstallLines([string]$Command) {
    if (-not $restartRequired) { return $Command }

    # PSADT 4.1.8 returns 1638 without launching msiexec for an installed product.
    # Keep verification, hooks and marker writes even when no install ran.
    $indent = [regex]::Match($Command, '^\s*').Value
    "${indent}`$msiResult = $($Command.TrimStart()) -PassThru"
    "${indent}`$shouldInstallPackage = `$null -ne `$msiResult -and `$msiResult.ExitCode -ne 1638"
}

if ($reviewedInstallShieldAdministrativeImageConfigured) {
    $lines += @(
        '    # Create the reviewed administrative image in the target context; never run the vendor launcher as the installer.'
        '    $embeddedMsiAdminDir = [System.IO.Path]::Combine($env:TEMP, "IntuneGet_AdminImage_" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))'
        '    $null = New-Item -Path $embeddedMsiAdminDir -ItemType Directory -Force'
        '    try {'
        '        # InstallShield /a creates an administrative image. /s and /qn keep both launcher and MSI UI headless under LocalSystem.'
        '        $embeddedMsiAdminArguments = ''/a"'' + $embeddedMsiAdminDir + ''" /s /v"/qn TARGETDIR='' + $embeddedMsiAdminDir + '' REBOOT=ReallySuppress"'''
        '        Write-ADTLogEntry -Message "Creating reviewed InstallShield administrative image in a bounded temporary directory." -Severity ''Info'' -Source ''Install-ADTDeployment'''
        '        Start-ADTProcess -FilePath $installerPath -ArgumentList $embeddedMsiAdminArguments -WindowStyle Hidden -WaitForMsiExec -Timeout (New-TimeSpan -Minutes 5) -TimeoutAction Stop'
        '        $embeddedMsiFiles = @(Get-ChildItem -LiteralPath $embeddedMsiAdminDir -Filter ''*.msi'' -File -Recurse -ErrorAction Stop)'
        "        if (`$embeddedMsiFiles.Count -ne 1 -or `$embeddedMsiFiles[0].Name -ine '$reviewedInstallShieldMsiExpectedFileNameEscaped') {"
        "            throw 'Reviewed InstallShield administrative image did not produce exactly one $reviewedInstallShieldMsiExpectedFileNameEscaped file.'"
        '        }'
        '        $embeddedMsiPath = $embeddedMsiFiles[0].FullName'
        "        `$expectedEmbeddedMsiProductCode = '$(ConvertTo-PSSingleQuotedContent $registryUninstallProductCode)'"
        '        $embeddedMsiInstaller = $null'
        '        $embeddedMsiDatabase = $null'
        '        $embeddedMsiView = $null'
        '        $embeddedMsiRecord = $null'
        '        try {'
        '            $embeddedMsiInstaller = New-Object -ComObject WindowsInstaller.Installer'
        '            $embeddedMsiDatabase = $embeddedMsiInstaller.GetType().InvokeMember(''OpenDatabase'', [System.Reflection.BindingFlags]::InvokeMethod, $null, $embeddedMsiInstaller, @($embeddedMsiPath, 0))'
        '            $embeddedMsiView = $embeddedMsiDatabase.OpenView("SELECT ``Value`` FROM ``Property`` WHERE ``Property`` = ''ProductCode''")'
        '            [void]$embeddedMsiView.Execute()'
        '            $embeddedMsiRecord = $embeddedMsiView.Fetch()'
        '            $embeddedMsiProductCode = if ($embeddedMsiRecord) { [string]$embeddedMsiRecord.StringData(1) } else { $null }'
        '        }'
        '        finally {'
        '            if ($embeddedMsiView) { try { [void]$embeddedMsiView.Close() } catch { } }'
        '            foreach ($embeddedMsiComObject in @($embeddedMsiRecord, $embeddedMsiView, $embeddedMsiDatabase, $embeddedMsiInstaller)) {'
        '                if ($embeddedMsiComObject -and [System.Runtime.InteropServices.Marshal]::IsComObject($embeddedMsiComObject)) {'
        '                    [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($embeddedMsiComObject)'
        '                }'
        '            }'
        '        }'
        '        if (-not [string]::Equals($embeddedMsiProductCode, $expectedEmbeddedMsiProductCode, [System.StringComparison]::OrdinalIgnoreCase)) {'
        '            throw "Administrative-image MSI product code [$embeddedMsiProductCode] does not match the manifest identity [$expectedEmbeddedMsiProductCode]."'
        '        }'
        '        Write-ADTLogEntry -Message "Validated the reviewed administrative-image MSI product identity; installing through PSADT." -Severity ''Info'' -Source ''Install-ADTDeployment'''
        Get-MsiInstallLines '        Start-ADTMsiProcess -Action ''Install'' -FilePath $embeddedMsiPath -AdditionalArgumentList ''REBOOT=ReallySuppress'''
        '    }'
        '    finally {'
        '        if (Test-Path -LiteralPath $embeddedMsiAdminDir) {'
        '            Remove-Item -LiteralPath $embeddedMsiAdminDir -Recurse -Force -ErrorAction SilentlyContinue'
        '        }'
        '    }'
    )
} elseif (-not [string]::IsNullOrWhiteSpace($customInstallCommand) -and -not $customInstallUsesPackagedInstaller) {
    Write-Host "Using custom install command override from PSADT config"
    # /s with one outer quote pair makes cmd.exe run the override exactly as
    # written; without it cmd.exe strips the first and last quote whenever the
    # command starts with a quoted path and contains further quotes.
    $lines += @(
        '    # Custom install command override (user-specified)'
        "    Write-ADTLogEntry -Message 'Executing custom install command' -Severity 'Info' -Source 'Install-ADTDeployment'"
        "    Start-ADTProcess -FilePath `"`$env:SystemRoot\System32\cmd.exe`" -ArgumentList '/s /c `"$customInstallCommandEscaped`"' -WorkingDirectory `$adtSession.DirFiles -WindowStyle Hidden"
    )
} else {
    $effectiveInstallerArgumentsEscaped = $silentSwitchesEscaped
    if ($installerTypeLower -eq 'inno') {
        $innoSwitches = $effectiveSilentSwitches.Trim()
        if ($innoSwitches -notmatch '(?i)(^|\s)/SP-(\s|$)') { $innoSwitches = "$innoSwitches /SP-".Trim() }
        # Keep automatic observability out of the vendor command line. Some Inno
        # packages fail during initialization when an injected /LOG target cannot
        # be created or when vendor code rejects an otherwise valid extra switch.
        # User-provided switches remain byte-for-byte authoritative apart from the
        # idempotent /SP- safety switch and PowerShell single-quote encoding.
        $innoSwitchesEscaped = ConvertTo-PSSingleQuotedContent $innoSwitches
        $effectiveInstallerArgumentsEscaped = $innoSwitchesEscaped
    }
    $installerArgumentList = "'$effectiveInstallerArgumentsEscaped'"
    if ($effectiveInstallerArgumentsEscaped -match '%[A-Za-z][A-Za-z0-9()_]*%') {
        $lines += "    `$effectiveInstallerArguments = [Environment]::ExpandEnvironmentVariables('$effectiveInstallerArgumentsEscaped')"
        $installerArgumentList = '$effectiveInstallerArguments'
    }
    $installerArgumentListFragment = if ([string]::IsNullOrWhiteSpace($effectiveInstallerArgumentsEscaped)) {
        ''
    } else {
        " -ArgumentList $installerArgumentList"
    }
    switch ($installerTypeLower) {
        { $_ -in 'msi', 'wix' } {
            # Strip only complete MSI UI tokens. Matching /q before /quiet used to
            # leave the trailing token "iet", producing a malformed hidden MSI
            # command that could stall indefinitely under LocalSystem.
            # Strip from the raw switches so the properties are encoded exactly once.
            $msiProperties = ($effectiveSilentSwitches -replace '(?i)(?<!\S)/(?:quiet|q[nbrfu]?)(?=\s|$)\s*', '').Trim()
            $msiPreparationLines = @()
            $reviewedMsiAdditionalArgumentLine = '    $msiAdditionalArgumentList = $null'
            if ($msiProperties) {
                $msiPropertiesEscaped = ConvertTo-PSSingleQuotedContent $msiProperties
                if ($msiPropertiesEscaped -match '%[A-Za-z][A-Za-z0-9()_]*%') {
                    $msiPreparationLines = @(
                        "    `$effectiveMsiProperties = [Environment]::ExpandEnvironmentVariables('$msiPropertiesEscaped')"
                    )
                    $msiInstallLine = "    Start-ADTMsiProcess -Action 'Install' -FilePath '$installerFileNameSingleQuoteEscaped' -AdditionalArgumentList `$effectiveMsiProperties"
                    $reviewedMsiAdditionalArgumentLine = '    $msiAdditionalArgumentList = $effectiveMsiProperties'
                } else {
                    $msiInstallLine = "    Start-ADTMsiProcess -Action 'Install' -FilePath '$installerFileNameSingleQuoteEscaped' -AdditionalArgumentList '$msiPropertiesEscaped'"
                    $reviewedMsiAdditionalArgumentLine = "    `$msiAdditionalArgumentList = '$msiPropertiesEscaped'"
                }
            } else {
                $msiInstallLine = "    Start-ADTMsiProcess -Action 'Install' -FilePath '$installerFileNameSingleQuoteEscaped'"
            }
            $lines += $msiPreparationLines
            if ($reviewedInstallCompletionTimeoutMinutes -gt 0) {
                # PSADT 4.1.8's Start-ADTMsiProcess FilePath_NoWait branch does not
                # resolve the FilePath parameter and passes a null MSI path into
                # Start-ADTProcess. Use the supported process handle directly while
                # retaining PSADT's MSI defaults and verbose logging contract.
                $lines += @(
                    '    # IntuneGet reviewed asynchronous MSI start'
                    "    `$msiInstallerPath = Join-Path `$adtSession.DirFiles '$installerFileNameSingleQuoteEscaped'"
                    '    $msiLogFileName = ''{0}_Install_{1:yyyyMMddHHmmssfff}.log'' -f [IO.Path]::GetFileNameWithoutExtension($msiInstallerPath), [DateTime]::UtcNow'
                    '    $msiLogPath = Join-Path $adtSession.LogPath $msiLogFileName'
                    $reviewedMsiAdditionalArgumentLine
                    '    $msiArgumentList = ''/i "{0}" REBOOT=ReallySuppress /QN'' -f $msiInstallerPath'
                    '    if (-not [string]::IsNullOrWhiteSpace($msiAdditionalArgumentList)) {'
                    '        $msiArgumentList = "$msiArgumentList $msiAdditionalArgumentList"'
                    '    }'
                    '    $msiArgumentList = "$msiArgumentList /L*V `"$msiLogPath`""'
                    "    `$installDeadline = [DateTime]::UtcNow.AddMinutes($reviewedInstallCompletionTimeoutMinutes)"
                    '    $installHandle = Start-ADTProcess -FilePath "$env:SystemRoot\System32\msiexec.exe" -ArgumentList $msiArgumentList -WorkingDirectory $adtSession.DirFiles -WindowStyle Hidden -WaitForMsiExec -NoWait -PassThru'
                    '    $nextInstallProgressLog = [DateTime]::UtcNow'
                    '    while (-not $installHandle.Task.IsCompleted) {'
                    '        if ([DateTime]::UtcNow -ge $installDeadline) {'
                    "            throw 'The reviewed MSI installer did not complete within $reviewedInstallCompletionTimeoutMinutes minutes.'"
                    '        }'
                    '        if ([DateTime]::UtcNow -ge $nextInstallProgressLog) {'
                    '            Write-ADTLogEntry -Message "The reviewed MSI installer is still working." -Source ''Install-ADTDeployment'''
                    '            $nextInstallProgressLog = [DateTime]::UtcNow.AddSeconds(15)'
                    '        }'
                    '        Start-Sleep -Seconds 5'
                    '    }'
                    '    $installProcessExitCode = $installHandle.Task.GetAwaiter().GetResult().ExitCode'
                    '    if ($installProcessExitCode -in @(1641, 3010)) {'
                    if ($restartRequired) { '        $installerInitiatedRestart = $installProcessExitCode -eq 1641' }
                    '        $script:InstallRebootExitCode = $installProcessExitCode'
                    '        Write-ADTLogEntry -Message "The reviewed MSI installer requested a reboot with exit code [$installProcessExitCode]." -Severity ''Warning'' -Source ''Install-ADTDeployment'''
                    '    } elseif ($installProcessExitCode -ne 0) {'
                    '        throw "The reviewed MSI installer exited with code [$installProcessExitCode]."'
                    '    }'
                    '    # IntuneGet reviewed asynchronous MSI end'
                )
            } else {
                $lines += Get-MsiInstallLines $msiInstallLine
            }
        }
        { $_ -in 'msix', 'appx' } {
            if ($IsUserScope) {
                $lines += @(
                    "    `$msixPath = `"`$(`$adtSession.DirFiles)\$installerFileNameDoubleQuoteEscaped`""
                    "    `$packageName = '$(ConvertTo-PSSingleQuotedContent $msixPackageName)'"
                    "    `$targetVersion = '$versionSingleQuoteEscaped'"
                    '    Write-ADTLogEntry -Message "Registering user-scoped MSIX/APPX package: $msixPath" -Severity ''Info'' -Source ''Install-ADTDeployment'''
                    '    try {'
                    '        $existingPackage = Get-AppxPackage -Name $packageName -ErrorAction SilentlyContinue | Sort-Object Version -Descending | Select-Object -First 1'
                    '        $shouldInstallPackage = $true'
                    '        if ($existingPackage) {'
                    '            try {'
                    '                $shouldInstallPackage = [version]$existingPackage.Version -lt [version]$targetVersion'
                    '            } catch {'
                    '                $shouldInstallPackage = [string]$existingPackage.Version -ne $targetVersion'
                    '            }'
                    '            if (-not $shouldInstallPackage) {'
                    '                Write-ADTLogEntry -Message "MSIX/APPX package [$packageName] version [$($existingPackage.Version)] already satisfies target [$targetVersion]; no registration change is required." -Severity ''Success'' -Source ''Install-ADTDeployment'''
                    '            }'
                    '        }'
                    '        if ($shouldInstallPackage) {'
                    '            Add-AppxPackage -Path $msixPath -ForceApplicationShutdown -ErrorAction Stop'
                    '            Write-ADTLogEntry -Message "User-scoped MSIX/APPX package registered successfully" -Severity ''Success'' -Source ''Install-ADTDeployment'''
                    '        }'
                    '    } catch {'
                    '        Write-ADTLogEntry -Message "Failed to register user-scoped MSIX/APPX package: $_" -Severity ''Error'' -Source ''Install-ADTDeployment'''
                    '        throw'
                    '    }'
                )
            } else {
                $lines += @(
                    "    `$msixPath = `"`$(`$adtSession.DirFiles)\$installerFileNameDoubleQuoteEscaped`""
                    "    `$packageName = '$(ConvertTo-PSSingleQuotedContent $msixPackageName)'"
                    "    `$targetVersion = '$versionSingleQuoteEscaped'"
                    '    Write-ADTLogEntry -Message "Provisioning machine-scoped MSIX/APPX package for all users: $msixPath" -Severity ''Info'' -Source ''Install-ADTDeployment'''
                    '    try {'
                    '        $existingPackage = Get-AppxProvisionedPackage -Online | Where-Object { $_.DisplayName -eq $packageName } | Sort-Object Version -Descending | Select-Object -First 1'
                    '        $shouldInstallPackage = $true'
                    '        if ($existingPackage) {'
                    '            try {'
                    '                $shouldInstallPackage = [version]$existingPackage.Version -lt [version]$targetVersion'
                    '            } catch {'
                    '                $shouldInstallPackage = [string]$existingPackage.Version -ne $targetVersion'
                    '            }'
                    '            if (-not $shouldInstallPackage) {'
                    '                Write-ADTLogEntry -Message "Provisioned MSIX/APPX package [$packageName] version [$($existingPackage.Version)] already satisfies target [$targetVersion]." -Severity ''Success'' -Source ''Install-ADTDeployment'''
                    '            }'
                    '        }'
                    '        if ($shouldInstallPackage) {'
                    '            $provisioningJob = Start-Job -ScriptBlock {'
                    '                param([string]$packagePath)'
                    '                $ErrorActionPreference = ''Stop'''
                    '                $regionParams = @{}'
                    '                try {'
                    '                    if ((Get-Command Add-AppxProvisionedPackage).Parameters.ContainsKey(''Regions'') -and'
                    '                        (Get-ItemPropertyValue -LiteralPath ''HKLM:\SYSTEM\CurrentControlSet\Control\ProductOptions'' -Name ProductType) -eq ''WinNT'') {'
                    '                        $regionParams.Regions = ''all'''
                    '                    }'
                    '                } catch { $regionParams = @{} }'
                    '                Add-AppxProvisionedPackage -Online -PackagePath $packagePath -SkipLicense @regionParams -ErrorAction Stop | Out-Null'
                    '            } -ArgumentList $msixPath'
                    '            try {'
                    '                while ($provisioningJob.State -eq ''Running'') {'
                    '                    $null = Wait-Job -Job $provisioningJob -Timeout 30'
                    '                    if ($provisioningJob.State -eq ''Running'') {'
                    '                        Write-ADTLogEntry -Message "Machine-scoped MSIX/APPX provisioning is still in progress for [$packageName]." -Severity ''Info'' -Source ''Install-ADTDeployment'''
                    '                    }'
                    '                }'
                    '                if ($provisioningJob.State -ne ''Completed'') {'
                    '                    $provisioningFailure = $provisioningJob.ChildJobs | Select-Object -First 1 -ExpandProperty JobStateInfo | Select-Object -ExpandProperty Reason'
                    '                    if ($provisioningFailure) { throw $provisioningFailure }'
                    '                    throw "Machine-scoped MSIX/APPX provisioning failed with job state [$($provisioningJob.State)]."'
                    '                }'
                    '                Receive-Job -Job $provisioningJob -ErrorAction Stop | Out-Null'
                    '            }'
                    '            finally {'
                    '                if ($provisioningJob.State -eq ''Running'') { Stop-Job -Job $provisioningJob -ErrorAction SilentlyContinue }'
                    '                Remove-Job -Job $provisioningJob -Force -ErrorAction SilentlyContinue'
                    '            }'
                    '            Write-ADTLogEntry -Message "Machine-scoped MSIX/APPX package provisioned successfully" -Severity ''Success'' -Source ''Install-ADTDeployment'''
                    '        }'
                    '    } catch {'
                    '        Write-ADTLogEntry -Message "Failed to provision machine-scoped MSIX/APPX package: $_" -Severity ''Error'' -Source ''Install-ADTDeployment'''
                    '        throw'
                    '    }'
                )
            }
        }
        'zip' {
            # Archives without a nested contract and nested portable archives are
            # safely staged as complete portable application folders.
            $nestedInstallerPathEscaped = ConvertTo-PSSingleQuotedContent $NestedInstallerPath
            $nestedInstallerTypeLower = if ($NestedInstallerType) { $NestedInstallerType.ToLower() } else { '' }
            $stageDirectory = if ($isNestedPortable -or $isPlainPortableArchive) { '$portableStageDir' } else { '$zipExtractDir' }
            # PowerShell 5.1 can silently return null when a property getter throws on invalid offsets.
            $archiveEntries = if ($isSelfExtractingZip) { '$archive.get_Entries()' } else { '$archive.Entries' }
            $extractArchiveLines = @(
                '        Add-Type -AssemblyName System.IO.Compression.FileSystem'
                "        `$stageRoot = [System.IO.Path]::GetFullPath($stageDirectory)"
                '        $stageRootPrefix = $stageRoot.TrimEnd([char[]]@(''\'', ''/'')) + [System.IO.Path]::DirectorySeparatorChar'
                '        $archive = [System.IO.Compression.ZipFile]::OpenRead($installerPath)'
                '        try {'
                "            foreach (`$entry in $archiveEntries) {"
                '                $entryRelativePath = $entry.FullName.Replace(''/'', [System.IO.Path]::DirectorySeparatorChar)'
                '                if ([string]::IsNullOrWhiteSpace($entryRelativePath)) { continue }'
                '                if ($entryRelativePath.Contains('':'')) { throw "Archive entry contains an unsupported path: $($entry.FullName)" }'
                '                $targetPath = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($stageRoot, $entryRelativePath))'
                '                if ($targetPath -ne $stageRoot -and -not $targetPath.StartsWith($stageRootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {'
                '                    throw "Archive entry escapes the portable staging directory: $($entry.FullName)"'
                '                }'
                '                if ([string]::IsNullOrEmpty($entry.Name)) {'
                '                    $null = New-Item -Path $targetPath -ItemType Directory -Force'
                '                    continue'
                '                }'
                '                $targetDirectory = [System.IO.Path]::GetDirectoryName($targetPath)'
                '                if ($targetDirectory) { $null = New-Item -Path $targetDirectory -ItemType Directory -Force }'
                '                [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $targetPath, $true)'
                '            }'
                '        }'
                '        finally {'
                '            if ($archive) { $archive.Dispose() }'
                '        }'
            )
            if ($isSelfExtractingZip) {
                $extractArchiveLines = @(
                    '        try {'
                    $extractArchiveLines | ForEach-Object { "    $_" }
                    '        } catch {'
                    '            throw "Cannot extract self-extracting ZIP (invalid archive or unsupported offsets): $_"'
                    '        }'
                )
            }
            if ($isNestedPortable -or $isPlainPortableArchive) {
                    Write-Host "Staging zip as portable archive"
                    $lines += @(
                        ''
                        '    # Safely stage every portable archive entry before replacing the installed app'
                        $portableInstallPathLine
                        '    $installParent = [System.IO.Path]::GetDirectoryName($installPath)'
                        '    $null = New-Item -Path $installParent -ItemType Directory -Force'
                        '    if ((Get-Item -LiteralPath $installParent).Attributes -band [System.IO.FileAttributes]::ReparsePoint) {'
                        '        throw "Portable install parent must not be a reparse point."'
                        '    }'
                        '    $portableStageDir = [System.IO.Path]::Combine($installParent, "IntuneGet_Portable_" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))'
                        '    $replacementStarted = $false'
                        '    try {'
                        '        $null = New-Item -Path $portableStageDir -ItemType Directory -Force'
                        $extractArchiveLines
                    )
                    if ($isNestedPortable) {
                        $lines += @(
                            "        `$declaredNestedPath = [System.IO.Path]::GetFullPath((Join-Path `$stageRoot '$nestedInstallerPathEscaped'))"
                            '        if (-not $declaredNestedPath.StartsWith($stageRootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {'
                            '            throw "Nested installer path escapes the portable staging directory"'
                            '        }'
                            '        if (-not (Test-Path -LiteralPath $declaredNestedPath -PathType Leaf)) {'
                            "            throw `"Nested installer not found in archive: $(ConvertTo-PSDoubleQuotedContent $NestedInstallerPath)`""
                            '        }'
                        )
                    }
                    $lines += @(
                        '        if ((Test-Path -LiteralPath $installPath) -and ((Get-Item -LiteralPath $installPath).Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {'
                        '            throw "Portable install destination must not be a reparse point."'
                        '        }'
                        $(if ($shortEclipseRoot) {
                            '        if (-not (Test-Path -LiteralPath (Join-Path $portableStageDir ''eclipse\eclipse.exe'') -PathType Leaf -ErrorAction Stop)) { throw ''Missing Eclipse JEE launcher.'' }'
                            '        $null = New-Item -Path (Join-Path $portableStageDir ''.intuneget-eclipse-jee'') -ItemType File -ErrorAction Stop'
                        })
                        '        $replacementStarted = $true'
                        '        if (Test-Path -LiteralPath $installPath) { Remove-Item -LiteralPath $installPath -Recurse -Force -ErrorAction Stop }'
                        '        Move-Item -LiteralPath $portableStageDir -Destination $installPath -Force'
                        '        Write-ADTLogEntry -Message "Portable archive installed to: $installPath" -Severity ''Success'' -Source ''Install-ADTDeployment'''
                        '    }'
                        '    catch {'
                        '        if ($replacementStarted -and (Test-Path -LiteralPath $installPath)) {'
                        '            Remove-Item -LiteralPath $installPath -Recurse -Force -ErrorAction SilentlyContinue'
                        '        }'
                        '        Write-ADTLogEntry -Message "Failed to install portable archive: $_" -Severity ''Error'' -Source ''Install-ADTDeployment'''
                        '        throw'
                        '    }'
                        '    finally {'
                        '        if (Test-Path -LiteralPath $portableStageDir) {'
                        '            Remove-Item -LiteralPath $portableStageDir -Recurse -Force -ErrorAction SilentlyContinue'
                        '        }'
                        '    }'
                    )
                } else {
                    # Build the execution line for a non-portable nested installer.
                    switch ($nestedInstallerTypeLower) {
                        { $_ -in 'msi', 'wix' } {
                            # Strip from the raw switches, then encode once, as for a top-level MSI.
                            $msiProperties = ConvertTo-PSSingleQuotedContent (($effectiveSilentSwitches -replace '(?i)(?<!\S)/(?:quiet|q[nbrfu]?)(?=\s|$)\s*', '').Trim())
                            if ($msiProperties) {
                                $nestedExecuteLine = "        Start-ADTMsiProcess -Action 'Install' -FilePath `$nestedInstallerPath -AdditionalArgumentList '$msiProperties'"
                            } else {
                                $nestedExecuteLine = "        Start-ADTMsiProcess -Action 'Install' -FilePath `$nestedInstallerPath"
                            }
                            $nestedExecuteLine = Get-MsiInstallLines $nestedExecuteLine
                        }
                        { $_ -in 'msix', 'appx' } {
                            if ($IsUserScope) {
                                $nestedExecuteLine = @(
                                    '        $msixPath = $nestedInstallerPath'
                                    "        `$packageName = '$(ConvertTo-PSSingleQuotedContent $msixPackageName)'"
                                    "        `$targetVersion = '$versionSingleQuoteEscaped'"
                                    '        Write-ADTLogEntry -Message "Registering nested user-scoped MSIX/APPX package: $msixPath" -Severity ''Info'' -Source ''Install-ADTDeployment'''
                                    '        $existingPackage = Get-AppxPackage -Name $packageName -ErrorAction SilentlyContinue | Sort-Object Version -Descending | Select-Object -First 1'
                                    '        $shouldInstallPackage = $true'
                                    '        if ($existingPackage) {'
                                    '            try { $shouldInstallPackage = [version]$existingPackage.Version -lt [version]$targetVersion }'
                                    '            catch { $shouldInstallPackage = [string]$existingPackage.Version -ne $targetVersion }'
                                    '        }'
                                    '        if ($shouldInstallPackage) {'
                                    '            Add-AppxPackage -Path $msixPath -ForceApplicationShutdown -ErrorAction Stop'
                                    '        } else {'
                                    '            Write-ADTLogEntry -Message "Nested MSIX/APPX package [$packageName] version [$($existingPackage.Version)] already satisfies target [$targetVersion]." -Severity ''Success'' -Source ''Install-ADTDeployment'''
                                    '        }'
                                )
                            } else {
                                $nestedExecuteLine = @(
                                    '        $msixPath = $nestedInstallerPath'
                                    "        `$packageName = '$(ConvertTo-PSSingleQuotedContent $msixPackageName)'"
                                    "        `$targetVersion = '$versionSingleQuoteEscaped'"
                                    '        Write-ADTLogEntry -Message "Provisioning nested machine-scoped MSIX/APPX package for all users: $msixPath" -Severity ''Info'' -Source ''Install-ADTDeployment'''
                                    '        $existingPackage = Get-AppxProvisionedPackage -Online | Where-Object { $_.DisplayName -eq $packageName } | Sort-Object Version -Descending | Select-Object -First 1'
                                    '        $shouldInstallPackage = $true'
                                    '        if ($existingPackage) {'
                                    '            try { $shouldInstallPackage = [version]$existingPackage.Version -lt [version]$targetVersion }'
                                    '            catch { $shouldInstallPackage = [string]$existingPackage.Version -ne $targetVersion }'
                                    '        }'
                                    '        if ($shouldInstallPackage) {'
                                    '            $provisioningJob = Start-Job -ScriptBlock {'
                                    '                param([string]$packagePath)'
                                    '                $ErrorActionPreference = ''Stop'''
                                    '                $regionParams = @{}'
                                    '                try {'
                                    '                    if ((Get-Command Add-AppxProvisionedPackage).Parameters.ContainsKey(''Regions'') -and'
                                    '                        (Get-ItemPropertyValue -LiteralPath ''HKLM:\SYSTEM\CurrentControlSet\Control\ProductOptions'' -Name ProductType) -eq ''WinNT'') {'
                                    '                        $regionParams.Regions = ''all'''
                                    '                    }'
                                    '                } catch { $regionParams = @{} }'
                                    '                Add-AppxProvisionedPackage -Online -PackagePath $packagePath -SkipLicense @regionParams -ErrorAction Stop | Out-Null'
                                    '            } -ArgumentList $msixPath'
                                    '            try {'
                                    '                while ($provisioningJob.State -eq ''Running'') {'
                                    '                    $null = Wait-Job -Job $provisioningJob -Timeout 30'
                                    '                    if ($provisioningJob.State -eq ''Running'') {'
                                    '                        Write-ADTLogEntry -Message "Nested machine-scoped MSIX/APPX provisioning is still in progress for [$packageName]." -Severity ''Info'' -Source ''Install-ADTDeployment'''
                                    '                    }'
                                    '                }'
                                    '                if ($provisioningJob.State -ne ''Completed'') {'
                                    '                    $provisioningFailure = $provisioningJob.ChildJobs | Select-Object -First 1 -ExpandProperty JobStateInfo | Select-Object -ExpandProperty Reason'
                                    '                    if ($provisioningFailure) { throw $provisioningFailure }'
                                    '                    throw "Nested machine-scoped MSIX/APPX provisioning failed with job state [$($provisioningJob.State)]."'
                                    '                }'
                                    '                Receive-Job -Job $provisioningJob -ErrorAction Stop | Out-Null'
                                    '            }'
                                    '            finally {'
                                    '                if ($provisioningJob.State -eq ''Running'') { Stop-Job -Job $provisioningJob -ErrorAction SilentlyContinue }'
                                    '                Remove-Job -Job $provisioningJob -Force -ErrorAction SilentlyContinue'
                                    '            }'
                                    '        } else {'
                                    '            Write-ADTLogEntry -Message "Nested provisioned MSIX/APPX package [$packageName] version [$($existingPackage.Version)] already satisfies target [$targetVersion]." -Severity ''Success'' -Source ''Install-ADTDeployment'''
                                    '        }'
                                )
                            }
                        }
                        default {
                            $nestedInstallerArgumentListFragment = if ([string]::IsNullOrWhiteSpace($silentSwitchesEscaped)) {
                                ''
                            } else {
                                " -ArgumentList '$silentSwitchesEscaped'"
                            }
                            if ($IsUserScope) {
                                $nestedExecuteLine = "        Start-ADTProcess -FilePath `$nestedInstallerPath$nestedInstallerArgumentListFragment -UseShellExecute -WaitForMsiExec -Timeout (New-TimeSpan -Minutes $MainInstallerTimeoutMinutes) -TimeoutAction Stop"
                            } elseif ($reviewedInstallCompletionTimeoutMinutes -gt 0) {
                                $nestedExecuteLine = @(
                                    "        `$installDeadline = [DateTime]::UtcNow.AddMinutes($reviewedInstallCompletionTimeoutMinutes)"
                                    "        `$installHandle = Start-ADTProcess -FilePath `$nestedInstallerPath$nestedInstallerArgumentListFragment -WindowStyle Hidden -WaitForMsiExec -NoWait -PassThru"
                                    '        $nextInstallProgressLog = [DateTime]::UtcNow'
                                    '        while (-not $installHandle.Task.IsCompleted) {'
                                    '            if ([DateTime]::UtcNow -ge $installDeadline) {'
                                    "                throw 'The reviewed nested vendor installer did not complete within $reviewedInstallCompletionTimeoutMinutes minutes.'"
                                    '            }'
                                    '            if ([DateTime]::UtcNow -ge $nextInstallProgressLog) {'
                                    '                Write-ADTLogEntry -Message "The reviewed nested vendor installer is still working." -Source ''Install-ADTDeployment'''
                                    '                $nextInstallProgressLog = [DateTime]::UtcNow.AddSeconds(15)'
                                    '            }'
                                    '            Start-Sleep -Seconds 5'
                                    '        }'
                                    '        $installProcessExitCode = $installHandle.Task.GetAwaiter().GetResult().ExitCode'
                                    '        if ($installProcessExitCode -in @(1641, 3010)) {'
                                    if ($restartRequired) { '            $installerInitiatedRestart = $installProcessExitCode -eq 1641' }
                                    '            $script:InstallRebootExitCode = $installProcessExitCode'
                                    '            Write-ADTLogEntry -Message "The reviewed nested vendor installer requested a reboot with exit code [$installProcessExitCode]." -Severity ''Warning'' -Source ''Install-ADTDeployment'''
                                    '        } elseif ($installProcessExitCode -ne 0) {'
                                    '            throw "The reviewed nested vendor installer exited with code [$installProcessExitCode]."'
                                    '        }'
                                )
                            } else {
                                $nestedExecuteLine = "        Start-ADTProcess -FilePath `$nestedInstallerPath$nestedInstallerArgumentListFragment -WindowStyle Hidden -WaitForMsiExec -Timeout (New-TimeSpan -Minutes $MainInstallerTimeoutMinutes) -TimeoutAction Stop"
                            }
                        }
                    }

                    $lines += @(
                        ''
                        '    # Extract the zip archive to a unique temp directory and run the nested installer'
                        '    $zipExtractDir = [System.IO.Path]::Combine($env:TEMP, "IntuneGet_Zip_" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))'
                        '    $null = New-Item -Path $zipExtractDir -ItemType Directory -Force'
                        '    try {'
                        '        Write-ADTLogEntry -Message "Extracting zip archive to: $zipExtractDir" -Severity ''Info'' -Source ''Install-ADTDeployment'''
                    )
                    if ($isSelfExtractingZip) {
                        $lines += $extractArchiveLines
                    } elseif ($IsUserScope) {
                        # Per-user installs: copy the zip to user temp first (consistent with the
                        # exe branch - some installers fail when run from the IMECache directory)
                        $lines += @(
                            "        Copy-Item -LiteralPath `"`$(`$adtSession.DirFiles)\$installerFileNameDoubleQuoteEscaped`" -Destination `$zipExtractDir -Force"
                            "        Expand-Archive -Path (Join-Path `$zipExtractDir '$installerFileNameSingleQuoteEscaped') -DestinationPath `$zipExtractDir -Force"
                        )
                    } else {
                        $lines += @(
                            "        Expand-Archive -Path `"`$(`$adtSession.DirFiles)\$installerFileNameDoubleQuoteEscaped`" -DestinationPath `$zipExtractDir -Force"
                        )
                    }
                    $lines += @(
                        "        `$nestedInstallerPath = Join-Path `$zipExtractDir '$nestedInstallerPathEscaped'"
                        '        if (-not (Test-Path -LiteralPath $nestedInstallerPath)) {'
                        "            throw `"Nested installer not found in archive: $(ConvertTo-PSDoubleQuotedContent $NestedInstallerPath)`""
                        '        }'
                        '        Write-ADTLogEntry -Message "Running nested installer: $nestedInstallerPath" -Severity ''Info'' -Source ''Install-ADTDeployment'''
                        $nestedExecuteLine
                        '    }'
                        '    finally {'
                        '        if (Test-Path -LiteralPath $zipExtractDir) {'
                        '            Remove-Item -Path $zipExtractDir -Recurse -Force -ErrorAction SilentlyContinue'
                        '        }'
                        '    }'
                    )
                }
        }
        'portable' {
            $lines += @(
                "    `$sourcePath = `"`$(`$adtSession.DirFiles)\$installerFileNameDoubleQuoteEscaped`""
                $portableInstallPathLine
                '    Write-ADTLogEntry -Message "Installing portable app to: $installPath" -Severity ''Info'' -Source ''Install-ADTDeployment'''
                '    try {'
                '        if (-not (Test-Path $installPath)) {'
                '            New-Item -Path $installPath -ItemType Directory -Force | Out-Null'
                '        }'
            )
            if ($fileExtension -eq '.zip') {
                $lines += '        Expand-Archive -LiteralPath $sourcePath -DestinationPath $installPath -Force'
            } else {
                $lines += @(
                    "        `$targetPath = Join-Path `$installPath '$installerFileNameSingleQuoteEscaped'"
                    '        Copy-Item -LiteralPath $sourcePath -Destination $targetPath -Force'
                )
            }
            $lines += @(
                '        Write-ADTLogEntry -Message "Portable app installed successfully" -Severity ''Success'' -Source ''Install-ADTDeployment'''
                '    } catch {'
                '        Write-ADTLogEntry -Message "Failed to install portable app: $_" -Severity ''Error'' -Source ''Install-ADTDeployment'''
                '        throw'
                '    }'
            )
        }
        default {
            # EXE installers: Use -WaitForMsiExec for bootstrappers that spawn MSI, and -Timeout to prevent indefinite hangs
            # Many installers (NSIS, Inno Setup, etc.) can spawn child processes that wait for user input in SYSTEM context
            if ($IsUserScope) {
                # Per-user installers: When Intune runs with runAsAccount=user, we're already in user context
                # Some installers (like Spotify) fail when run from C:\Windows\IMECache because:
                # 1. They need to download/extract components to the same directory
                # 2. They check their launch path and fail if it's a system directory
                # Solution: Copy installer to user's temp directory and run from there
                $lines += @(
                    ''
                    '    # Per-user installer - copy to user temp directory first'
                    '    # Some installers (Spotify, etc.) fail from IMECache system directory'
                    "    `$installerSource = `"`$(`$adtSession.DirFiles)\$installerFileNameDoubleQuoteEscaped`""
                    '    $userTempDir = [System.IO.Path]::Combine($env:TEMP, "IntuneGet_" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))'
                    '    $null = New-Item -Path $userTempDir -ItemType Directory -Force'
                    "    `$installerDest = Join-Path `$userTempDir '$installerFileNameSingleQuoteEscaped'"
                    '    Write-ADTLogEntry -Message "Copying installer to user temp: $installerDest" -Severity ''Info'' -Source ''Install-ADTDeployment'''
                    '    Copy-Item -Path $installerSource -Destination $installerDest -Force'
                    ''
                    '    try {'
                    '        Write-ADTLogEntry -Message "Running per-user installer from user temp directory" -Severity ''Info'' -Source ''Install-ADTDeployment'''
                )
                if ($reviewedInstallCompletionTimeoutMinutes -gt 0) {
                    $lines += @(
                        '        # Keep the reviewed per-user installer observable while preserving its shell environment.'
                        "        `$installDeadline = [DateTime]::UtcNow.AddMinutes($reviewedInstallCompletionTimeoutMinutes)"
                        "        `$installHandle = Start-ADTProcess -FilePath `$installerDest$installerArgumentListFragment -UseShellExecute -WaitForMsiExec -NoWait -PassThru"
                        '        $nextInstallProgressLog = [DateTime]::UtcNow'
                        '        while (-not $installHandle.Task.IsCompleted) {'
                        '            if ([DateTime]::UtcNow -ge $installDeadline) {'
                        '                try {'
                        '                    if (-not $installHandle.Process.HasExited) {'
                        '                        $installHandle.Process.Kill($true)'
                        '                        $installHandle.Process.WaitForExit()'
                        '                    }'
                        '                } catch {'
                        '                    Write-ADTLogEntry -Message "Could not stop the reviewed per-user vendor installer after its bounded timeout: $_" -Severity ''Warning'' -Source ''Install-ADTDeployment'''
                        '                }'
                        "                throw 'The reviewed per-user vendor installer did not complete within $reviewedInstallCompletionTimeoutMinutes minutes.'"
                        '            }'
                        '            if ([DateTime]::UtcNow -ge $nextInstallProgressLog) {'
                        '                Write-ADTLogEntry -Message "The reviewed per-user vendor installer is still working." -Source ''Install-ADTDeployment'''
                        '                $nextInstallProgressLog = [DateTime]::UtcNow.AddSeconds(15)'
                        '            }'
                        '            Start-Sleep -Seconds 5'
                        '        }'
                        '        $installProcessExitCode = $installHandle.Task.GetAwaiter().GetResult().ExitCode'
                        '        if ($installProcessExitCode -in @(1641, 3010)) {'
                        if ($restartRequired) { '            $installerInitiatedRestart = $installProcessExitCode -eq 1641' }
                        '            $script:InstallRebootExitCode = $installProcessExitCode'
                        '            Write-ADTLogEntry -Message "The reviewed per-user vendor installer requested a reboot with exit code [$installProcessExitCode]." -Severity ''Warning'' -Source ''Install-ADTDeployment'''
                        '        } elseif ($installProcessExitCode -ne 0) {'
                        '            throw "The reviewed per-user vendor installer exited with code [$installProcessExitCode]."'
                        '        }'
                    )
                } else {
                    $lines += @(
                        '        # Use -UseShellExecute for shell context which inherits environment variables'
                        "        Start-ADTProcess -FilePath `$installerDest$installerArgumentListFragment -UseShellExecute -WaitForMsiExec -Timeout (New-TimeSpan -Minutes $MainInstallerTimeoutMinutes) -TimeoutAction Stop"
                    )
                }
                $lines += @(
                    '    }'
                    '    finally {'
                    '        # Cleanup temp directory'
                    '        if (Test-Path $userTempDir) {'
                    '            Remove-Item -Path $userTempDir -Recurse -Force -ErrorAction SilentlyContinue'
                    '        }'
                    '    }'
                )
            } else {
                if ($reviewedInstallCompletionTimeoutMinutes -gt 0) {
                    $lines += @(
                        "    `$installerPath = Join-Path `$adtSession.DirFiles '$installerFileNameSingleQuoteEscaped'"
                        "    `$installDeadline = [DateTime]::UtcNow.AddMinutes($reviewedInstallCompletionTimeoutMinutes)"
                        "    `$installHandle = Start-ADTProcess -FilePath `$installerPath$installerArgumentListFragment -WindowStyle Hidden -WaitForMsiExec -NoWait -PassThru"
                        '    $nextInstallProgressLog = [DateTime]::UtcNow'
                        '    while (-not $installHandle.Task.IsCompleted) {'
                        '        if ([DateTime]::UtcNow -ge $installDeadline) {'
                        "            throw 'The reviewed vendor installer did not complete within $reviewedInstallCompletionTimeoutMinutes minutes.'"
                        '        }'
                        '        if ([DateTime]::UtcNow -ge $nextInstallProgressLog) {'
                        '            Write-ADTLogEntry -Message "The reviewed vendor installer is still working." -Source ''Install-ADTDeployment'''
                        '            $nextInstallProgressLog = [DateTime]::UtcNow.AddSeconds(15)'
                        '        }'
                        '        Start-Sleep -Seconds 5'
                        '    }'
                        '    $installProcessExitCode = $installHandle.Task.GetAwaiter().GetResult().ExitCode'
                        '    if ($installProcessExitCode -in @(1641, 3010)) {'
                        if ($restartRequired) { '        $installerInitiatedRestart = $installProcessExitCode -eq 1641' }
                        '        $script:InstallRebootExitCode = $installProcessExitCode'
                        '        Write-ADTLogEntry -Message "The reviewed vendor installer requested a reboot with exit code [$installProcessExitCode]." -Severity ''Warning'' -Source ''Install-ADTDeployment'''
                        '    } elseif ($installProcessExitCode -ne 0) {'
                        '        throw "The reviewed vendor installer exited with code [$installProcessExitCode]."'
                        '    }'
                    )
                } else {
                    $lines += @(
                        "    Start-ADTProcess -FilePath `"`$(`$adtSession.DirFiles)\$installerFileNameDoubleQuoteEscaped`"$installerArgumentListFragment -WindowStyle Hidden -WaitForMsiExec -Timeout (New-TimeSpan -Minutes $MainInstallerTimeoutMinutes) -TimeoutAction Stop"
                    )
                }
            }
        }
    }
}

# Close progress dialog after install operations complete
$lines += @(
    ''
    '    # Close installation progress dialog'
    '    Close-ADTInstallationProgress'
)

if ($useManagedDirectoryLifecycle) {
    $lines += @('', "    `$managedInstallDirectory = [Environment]::ExpandEnvironmentVariables('$reviewedManagedInstallDirectoryEscaped')")
    if ($hasManagedInstallCompletionContract) {
        $lines += @(
            "    `$managedInstallEvidenceFile = [Environment]::ExpandEnvironmentVariables('$reviewedManagedInstallEvidenceFileEscaped')"
            "    `$managedInstallCompletionProcess = [Environment]::ExpandEnvironmentVariables('$reviewedManagedInstallCompletionProcessEscaped')"
            "    `$managedInstallDeadline = [DateTime]::UtcNow.AddMinutes($reviewedManagedInstallCompletionTimeoutMinutes)"
            '    $managedInstallReadyObservations = 0'
            '    do {'
            '        $managedInstallEvidenceReady = Test-Path -LiteralPath $managedInstallEvidenceFile -PathType Leaf'
            '        $managedInstallProcessActive = $false'
            '        if (-not [string]::IsNullOrWhiteSpace($managedInstallCompletionProcess)) {'
            '            $managedInstallProcessActive = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {'
            '                [string]::Equals([string]$_.ExecutablePath, $managedInstallCompletionProcess, [System.StringComparison]::OrdinalIgnoreCase)'
            '            }).Count -gt 0'
            '        }'
            '        if ($managedInstallEvidenceReady -and -not $managedInstallProcessActive) {'
            '            $managedInstallReadyObservations++'
            '        } else {'
            '            $managedInstallReadyObservations = 0'
            '        }'
            '        if ($managedInstallReadyObservations -ge 2) { break }'
            '        Start-Sleep -Seconds 5'
            '    } while ([DateTime]::UtcNow -lt $managedInstallDeadline)'
            '    if ($managedInstallReadyObservations -lt 2) {'
            '        throw "The reviewed managed installation did not reach stable completion before the deadline: $managedInstallEvidenceFile"'
            '    }'
            '    Write-ADTLogEntry -Message "Verified stable managed installation evidence at [$managedInstallEvidenceFile]." -Severity ''Success'' -Source ''Install-ADTDeployment'''
        )
    } else {
        $lines += @(
            '    if (-not (Test-Path -LiteralPath $managedInstallDirectory -PathType Container)) {'
            '        throw "The reviewed managed install directory was not created: $managedInstallDirectory"'
            '    }'
            '    $managedPayloadFile = Get-ChildItem -LiteralPath $managedInstallDirectory -File -Recurse -ErrorAction Stop | Select-Object -First 1'
            '    if (-not $managedPayloadFile) {'
            '        throw "The reviewed managed install directory contains no payload files: $managedInstallDirectory"'
            '    }'
            '    Write-ADTLogEntry -Message "Verified managed extracted payload at [$managedInstallDirectory]." -Severity ''Success'' -Source ''Install-ADTDeployment'''
        )
    }
}

# Optional post-install verification (opt-in via PSADT config)
# Throwing here routes through the standard catch -> Close-ADTSession error exit,
# and the detection marker write below is skipped because it never runs
if ($reviewedAppxInstallEvidenceConfigured) {
    $lines += @(
        '    # Wait briefly for the exact shared Appx framework to become visible.'
        '    $reviewedAppxInstallationVerified = $false'
        '    foreach ($verificationAttempt in 1..30) {'
        '        if (Test-IntuneGetReviewedAppxInstallEvidence) {'
        '            $reviewedAppxInstallationVerified = $true'
        '            break'
        '        }'
        '        if ($verificationAttempt -lt 30) { Start-Sleep -Seconds 2 }'
        '    }'
        '    if (-not $reviewedAppxInstallationVerified) {'
        "        throw 'Reviewed Appx install verification failed: expected framework $reviewedAppxInstallEvidencePackageNameEscaped from publisher $reviewedAppxInstallEvidencePublisherIdEscaped at version $reviewedAppxInstallEvidenceMinimumVersion or newer.'"
        '    }'
        "    Write-ADTLogEntry -Message 'Verified reviewed shared Appx framework evidence.' -Severity 'Success' -Source 'Install-ADTDeployment'"
        ''
    )
} elseif ($useRegistryUninstall -and $reviewedRegistryInstallEvidenceConfigured) {
    $lines += @(
        '    # Wait briefly for the documented Windows runtime registry signal to become visible.'
        '    foreach ($verificationAttempt in 1..30) {'
        '        if (Test-IntuneGetReviewedRegistryInstallEvidence) {'
        '            $reviewedRegistryInstallationVerified = $true'
        '            break'
        '        }'
        '        if ($verificationAttempt -lt 30) { Start-Sleep -Seconds 2 }'
        '    }'
        '    if (-not $reviewedRegistryInstallationVerified) {'
        "        throw 'Reviewed registry install verification failed: expected a DWORD value of at least $reviewedRegistryInstallEvidenceMinimumDword.'"
        '    }'
        "    Write-ADTLogEntry -Message 'Verified reviewed Windows runtime registry evidence.' -Severity 'Success' -Source 'Install-ADTDeployment'"
        ''
    )
} elseif ($usesAppxBootstrapper) {
    $appxLookup = if ($IsUserScope) {
        '        $appxInstalled = Get-AppxPackage -Name $expectedAppxPackageName -ErrorAction Stop'
    } else {
        @(
            '        $appxInstalled = Get-AppxPackage -Name $expectedAppxPackageName -AllUsers -ErrorAction Stop'
            '        if (-not $appxInstalled) {'
            '            $appxInstalled = Get-AppxProvisionedPackage -Online -ErrorAction Stop | Where-Object { $_.DisplayName -eq $expectedAppxPackageName }'
            '        }'
        )
    }
    $lines += @(
        "    `$expectedAppxPackageName = '$(ConvertTo-PSSingleQuotedContent $msixPackageName)'"
        '    foreach ($verificationAttempt in 1..30) {'
        $appxLookup
        '        if ($appxInstalled) { break }'
        '        if ($verificationAttempt -lt 30) { Start-Sleep -Seconds 2 }'
        '    }'
        '    if (-not $appxInstalled) {'
        '        throw "AppX bootstrapper verification failed: exact package [$expectedAppxPackageName] was not found after installation."'
        '    }'
        '    Write-ADTLogEntry -Message "Verified AppX bootstrapper package [$expectedAppxPackageName]." -Source ''Install-ADTDeployment'''
        ''
    )
} elseif ($useRegistryUninstall) {
    $lines += @(
        '    # Capture the registry uninstall entry created or version-updated by this installer.'
        '    # Manifest identity is a preference; the observed ARP delta is authoritative when metadata is stale.'
        '    $selectedApplications = @()'
        '    $changedApplications = @()'
        '    $configuredUninstallComparableName = (($configuredUninstallDisplayName -replace ''(?i)(?<![A-Za-z0-9])(x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)(?![A-Za-z0-9])'', '''' -replace ''\(\s*\)'', '''' -replace ''\(\s+'', ''('' -replace ''\s+\)'', '')'' -replace ''\s{2,}'', '' '')).Trim()'
        "    `$configuredUninstallPublisherName = '$publisherSingleQuoteEscaped'"
        '    $configuredUninstallPublisherAgnosticName = if ($configuredUninstallPublisherName) {'
        '        ($configuredUninstallComparableName -replace (''(?i)^'' + [regex]::Escape($configuredUninstallPublisherName) + ''(?:\s+|[._-]+)''), '''').Trim()'
        '    } else { $configuredUninstallComparableName }'
        '    $configuredUninstallVersion = [string]$adtSession.AppVersion'
        '    $configuredUninstallVersionedName = if (-not [string]::IsNullOrWhiteSpace($configuredUninstallVersion)) {'
        '        "$configuredUninstallComparableName $configuredUninstallVersion"'
        '    } else { $null }'
        '    # Some language-specific WinGet manifests carry a default-locale ARP name even though'
        '    # the selected installer registers its requested locale (for example en-US versus de).'
        '    # Only enable locale-agnostic comparison when the package ID has a locale suffix and the'
        '    # configured name has a strict locale qualifier. The observed install delta and one-match'
        '    # requirement remain authoritative, so helper products and parallel editions stay excluded.'
        '    $configuredLocaleSuffixPattern = ''\(\s*(?:(?:x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)\s+)?[a-z]{2,3}(?:-[A-Z]{2})?\s*\)$'''
        '    $configuredUninstallLocaleAgnosticName = if ($configuredUninstallLocaleHint -and $configuredUninstallDisplayName -cmatch $configuredLocaleSuffixPattern) {'
        '        ($configuredUninstallDisplayName -creplace $configuredLocaleSuffixPattern, '''').Trim()'
        '    } else { $null }'
        '    $candidateLocaleSuffixPattern = if ($configuredUninstallLocaleAgnosticName) {'
        '        ''\(\s*(?:(?:x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)\s+)?'' + [regex]::Escape($configuredUninstallLocaleHint) + ''\s*\)$'''
        '    } else { $null }'
        "    foreach (`$verificationAttempt in 1..$registryUninstallVerificationAttempts) {"
        '        $postInstallApplications = @(Get-ADTApplication -ErrorAction SilentlyContinue)'
        '        $changedApplications = @($postInstallApplications | Where-Object {'
        '            $candidateApplication = $_'
        '            $previousApplication = $preInstallApplications | Where-Object { $_.PSPath -eq $candidateApplication.PSPath } | Select-Object -First 1'
        '            (-not $previousApplication) -or ($previousApplication.DisplayVersion -ne $candidateApplication.DisplayVersion)'
        '        })'
        '        $selectedApplications = @()'
        '        if ($configuredUninstallProductCode) {'
        '            $selectedApplications = @($changedApplications | Where-Object { [string]$_.PSChildName -eq $configuredUninstallProductCode })'
        '        }'
        '        if ($selectedApplications.Count -eq 0) {'
        '            $selectedApplications = @($changedApplications | Where-Object { [string]$_.DisplayName -eq $configuredUninstallDisplayName })'
        '        }'
        '        if ($selectedApplications.Count -eq 0 -and $configuredUninstallComparableName) {'
        '            $architectureAgnosticMatches = @($changedApplications | Where-Object {'
        '                $candidateDisplayName = [string]$_.DisplayName'
        '                $candidateComparableName = (($candidateDisplayName -replace ''(?i)(?<![A-Za-z0-9])(x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)(?![A-Za-z0-9])'', '''' -replace ''\(\s*\)'', '''' -replace ''\(\s+'', ''('' -replace ''\s+\)'', '')'' -replace ''\s{2,}'', '' '')).Trim()'
        '                $candidateComparableName -eq $configuredUninstallComparableName'
        '            })'
        '            if ($architectureAgnosticMatches.Count -eq 1) { $selectedApplications = $architectureAgnosticMatches }'
        '        }'
        '        if ($selectedApplications.Count -eq 0 -and $configuredUninstallPublisherAgnosticName) {'
        '            $publisherAgnosticMatches = @($changedApplications | Where-Object {'
        '                $candidateComparableName = (([string]$_.DisplayName -replace ''(?i)(?<![A-Za-z0-9])(x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)(?![A-Za-z0-9])'', '''' -replace ''\(\s*\)'', '''' -replace ''\(\s+'', ''('' -replace ''\s+\)'', '')'' -replace ''\s{2,}'', '' '')).Trim()'
        '                $candidatePublisherAgnosticName = if ($configuredUninstallPublisherName) {'
        '                    ($candidateComparableName -replace (''(?i)^'' + [regex]::Escape($configuredUninstallPublisherName) + ''(?:\s+|[._-]+)''), '''').Trim()'
        '                } else { $candidateComparableName }'
        '                $candidatePublisherAgnosticName -eq $configuredUninstallPublisherAgnosticName'
        '            })'
        '            if ($publisherAgnosticMatches.Count -eq 1) { $selectedApplications = $publisherAgnosticMatches }'
        '        }'
        '        if ($selectedApplications.Count -eq 0 -and $configuredUninstallVersionedName) {'
        '            # Some MSI packages append their exact package version to the ARP display name.'
        '            # Accept only one observed delta whose normalized name and DisplayVersion both'
        '            # equal the requested package identity; a different version remains rejected.'
        '            $versionSuffixedMatches = @($changedApplications | Where-Object {'
        '                $candidateDisplayName = [string]$_.DisplayName'
        '                $candidateComparableName = (($candidateDisplayName -replace ''(?i)(?<![A-Za-z0-9])(x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)(?![A-Za-z0-9])'', '''' -replace ''\(\s*\)'', '''' -replace ''\(\s+'', ''('' -replace ''\s+\)'', '')'' -replace ''\s{2,}'', '' '')).Trim()'
        '                $candidateComparableName -eq $configuredUninstallVersionedName -and'
        '                    [string]$_.DisplayVersion -eq $configuredUninstallVersion'
        '            })'
        '            if ($versionSuffixedMatches.Count -eq 1) { $selectedApplications = $versionSuffixedMatches }'
        '        }'
        '        if ($selectedApplications.Count -eq 0 -and $configuredUninstallComparableName -and $configuredUninstallVersion) {'
        '            # Some bootstrapper manifests use a catalog name while the installed MSI appends a'
        '            # marketing version to its ARP display name. Accept only one visible observed delta'
        '            # whose normalized name begins on a strict boundary and whose registered version'
        '            # exactly equals the requested package version. This excludes bundled prerequisites.'
        '            $versionAlignedPrefixMatches = @($changedApplications | Where-Object {'
        '                $systemComponentProperty = $_.PSObject.Properties[''SystemComponent'']'
        '                $isVisibleApplication = -not $systemComponentProperty -or -not [bool]$systemComponentProperty.Value'
        '                $candidateDisplayName = [string]$_.DisplayName'
        '                $candidateComparableName = (($candidateDisplayName -replace ''(?i)(?<![A-Za-z0-9])(x86_64|aarch64|amd64|arm64|x64|x86|win64|win32|64-bit|32-bit)(?![A-Za-z0-9])'', '''' -replace ''\(\s*\)'', '''' -replace ''\(\s+'', ''('' -replace ''\s+\)'', '')'' -replace ''\s{2,}'', '' '')).Trim()'
        '                $hasConfiguredNameBoundary = ('
        '                    $candidateComparableName.StartsWith($configuredUninstallComparableName + '' '', [System.StringComparison]::OrdinalIgnoreCase) -or'
        '                    $candidateComparableName.StartsWith($configuredUninstallComparableName + ''('', [System.StringComparison]::OrdinalIgnoreCase)'
        '                )'
        '                $isVisibleApplication -and $hasConfiguredNameBoundary -and'
        '                    [string]$_.DisplayVersion -eq $configuredUninstallVersion'
        '            })'
        '            if ($versionAlignedPrefixMatches.Count -eq 1) { $selectedApplications = $versionAlignedPrefixMatches }'
        '        }'
        '        if ($selectedApplications.Count -eq 0 -and $candidateLocaleSuffixPattern) {'
        '            $localeAgnosticMatches = @($changedApplications | Where-Object {'
        '                $candidateDisplayName = [string]$_.DisplayName'
        '                if ($candidateDisplayName -cnotmatch $candidateLocaleSuffixPattern) { return $false }'
        '                $candidateLocaleAgnosticName = ($candidateDisplayName -creplace $candidateLocaleSuffixPattern, '''').Trim()'
        '                $candidateLocaleAgnosticName -eq $configuredUninstallLocaleAgnosticName'
        '            })'
        '            if ($localeAgnosticMatches.Count -eq 1) { $selectedApplications = $localeAgnosticMatches }'
        '        }'
        '        if ($selectedApplications.Count -eq 0) {'
        '            $bundleCandidates = @($changedApplications | Where-Object {'
        '                $systemComponentProperty = $_.PSObject.Properties[''SystemComponent'']'
        '                $isVisibleApplication = -not $systemComponentProperty -or -not [bool]$systemComponentProperty.Value'
        '                $isVisibleApplication -and -not $_.WindowsInstaller -and [string]$_.DisplayName -like "$configuredUninstallDisplayName*"'
        '            })'
        '            if ($bundleCandidates.Count -eq 1) { $selectedApplications = $bundleCandidates }'
        '        }'
    )

    # This is a packager-time decision. Do not emit $originalInstallerType into the
    # generated deployment script: that variable exists only in this generator and
    # StrictMode would turn the fallback check into a post-install 60001 failure.
    if ($registeredInstallerTypeLower -in @('burn', 'exe')) {
        $lines += @(
            '        if ($selectedApplications.Count -gt 1) {'
            '            # A top-level executable wrapper and its chained MSI can intentionally share the same ARP display name.'
            '            # Prefer the single visible non-MSI entry from the already identity-matched set; never widen'
            '            # an ambiguous match to an unrelated uninstall entry or guess between multiple wrappers.'
            '            $bundleCandidates = @($selectedApplications | Where-Object {'
            '                $systemComponentProperty = $_.PSObject.Properties[''SystemComponent'']'
            '                $isVisibleApplication = -not $systemComponentProperty -or -not [bool]$systemComponentProperty.Value'
            '                $isVisibleApplication -and -not $_.WindowsInstaller'
            '            })'
            '            if ($bundleCandidates.Count -eq 1) { $selectedApplications = $bundleCandidates }'
            '        }'
        '        if ($selectedApplications.Count -eq 0 -and -not $configuredUninstallProductCode -and $configuredUninstallPublisherName) {'
        '            # A wrapper fallback must remain vendor-bound. Background updaters can be the only'
        '            # non-MSI ARP delta while the real installer is still working; accepting one by count'
        '            # alone can capture and later remove an unrelated shared application.'
        '            $bundleCandidates = @($changedApplications | Where-Object {'
        '                -not $_.WindowsInstaller -and'
        '                    [string]$_.Publisher -eq $configuredUninstallPublisherName'
        '            })'
        '            if ($bundleCandidates.Count -eq 1) { $selectedApplications = $bundleCandidates }'
        '        }'
        )
    }

    if ($reviewedPreferVisiblePrimaryUninstallRegistration) {
        $lines += @(
            '        if ($selectedApplications.Count -gt 1) {'
            '            # This reviewed package registers one visible primary application plus a hidden system'
            '            # component under the same exact identity. Narrow only the already identity-matched set'
            '            # and accept it only when exactly one visible registration remains.'
            '            $visiblePrimaryMatches = @($selectedApplications | Where-Object {'
            '                $systemComponentProperty = $_.PSObject.Properties[''SystemComponent'']'
            '                -not $systemComponentProperty -or -not [bool]$systemComponentProperty.Value'
            '            })'
            '            if ($visiblePrimaryMatches.Count -eq 1) { $selectedApplications = $visiblePrimaryMatches }'
            '        }'
        )
    }

    $lines += @(
        '        if ($selectedApplications.Count -eq 0 -and $configuredUninstallProductCode) {'
        '            $configuredMatches = @($postInstallApplications | Where-Object { [string]$_.PSChildName -eq $configuredUninstallProductCode })'
        '            if ($configuredMatches.Count -eq 1) { $selectedApplications = $configuredMatches }'
        '        }'
    )

    if ($reviewedMultiProductInstallDisplayNamePrefixes.Count -gt 0) {
        $lines += @(
            "        `$reviewedMultiProductPrefixes = @($reviewedMultiProductInstallDisplayNamePrefixesLiteral)"
            '        $reviewedMultiProductMatches = @($postInstallApplications | Where-Object {'
            '            $candidateDisplayName = [string]$_.DisplayName'
            '            @($reviewedMultiProductPrefixes | Where-Object { $candidateDisplayName.StartsWith($_, [System.StringComparison]::OrdinalIgnoreCase) }).Count -gt 0'
            '        })'
            "        if (`$reviewedMultiProductMatches.Count -ge $reviewedMultiProductInstallMinimumCount) {"
            '            $multiProductInstallationVerified = $true'
            '        }'
        )
    }

    # Shared Windows runtimes can already be installed at the requested (or a
    # newer) version. Their vendor installer then succeeds without changing ARP.
    # Accept that no-op only for a reviewed retention adapter, and only when one
    # unchanged pre-install identity exactly matches and satisfies the requested
    # version. Ordinary applications must still prove an observed install delta.
    if ($preserveVendorInstallationOnUninstall) {
        $lines += @(
            '        if ($selectedApplications.Count -eq 0) {'
            '            $sharedRuntimeMatches = @($postInstallApplications | Where-Object {'
            '                $candidateApplication = $_'
            '                $previousApplication = $preInstallApplications | Where-Object { $_.PSPath -eq $candidateApplication.PSPath } | Select-Object -First 1'
            '                if (-not $previousApplication -or $previousApplication.DisplayVersion -ne $candidateApplication.DisplayVersion) { return $false }'
            '                $identityMatches = if ($configuredUninstallProductCode) {'
            '                    [string]$candidateApplication.PSChildName -eq $configuredUninstallProductCode'
            '                } else {'
            '                    [string]$candidateApplication.DisplayName -eq $configuredUninstallDisplayName'
            '                }'
            '                if (-not $identityMatches) { return $false }'
            '                $installedVersionText = [string]$candidateApplication.DisplayVersion'
            '                $requestedVersionText = [string]$adtSession.AppVersion'
            '                if ($installedVersionText -eq $requestedVersionText) { return $true }'
            '                $installedVersion = $null'
            '                $requestedVersion = $null'
            '                [version]::TryParse($installedVersionText, [ref]$installedVersion) -and'
            '                    [version]::TryParse($requestedVersionText, [ref]$requestedVersion) -and'
            '                    $installedVersion -ge $requestedVersion'
            '            })'
            '            if ($sharedRuntimeMatches.Count -eq 1) {'
            '                $selectedApplications = $sharedRuntimeMatches'
            '                Write-ADTLogEntry -Message "Reusing already-installed shared runtime identity [$($selectedApplications[0].DisplayName)] version [$($selectedApplications[0].DisplayVersion)]." -Source ''Install-ADTDeployment'''
            '            }'
            '        }'
        )
    }

    $lines += @(
        '        if ($selectedApplications.Count -eq 1) { break }'
        '        if ($multiProductInstallationVerified) { break }'
        "        if (`$verificationAttempt -lt $registryUninstallVerificationAttempts) { Start-Sleep -Seconds 2 }"
        '    }'
        '    if ($selectedApplications.Count -eq 1) {'
        '        $capturedUninstallKey = [string]$selectedApplications[0].PSChildName'
        '        $capturedUninstallName = [string]$selectedApplications[0].DisplayName'
        '        $capturedUninstallPublisher = [string]$selectedApplications[0].Publisher'
        '        Write-IntuneGetRegistrationEvidence -Application $selectedApplications[0] -Stage install'
        '        Write-ADTLogEntry -Message "Captured vendor uninstall entry [$capturedUninstallName] ($capturedUninstallKey)." -Source ''Install-ADTDeployment'''
        '    } elseif ($multiProductInstallationVerified) {'
        '        Write-ADTLogEntry -Message "Verified reviewed multi-product installation from $($reviewedMultiProductMatches.Count) matching vendor registrations." -Source ''Install-ADTDeployment'''
        '    } else {'
        '        $diagnosticApplications = if ($selectedApplications.Count -gt 0) {'
        '            @($selectedApplications | Select-Object -First 20)'
        '        } else {'
        '            @($changedApplications | Select-Object -First 20)'
        '        }'
        '        foreach ($ambiguousApplication in $diagnosticApplications) {'
        '            $ambiguousSystemComponent = if ($ambiguousApplication.PSObject.Properties[''SystemComponent'']) { [bool]$ambiguousApplication.SystemComponent } else { $false }'
        '            $ambiguousUninstallLeaf = if (-not [string]::IsNullOrWhiteSpace([string]$ambiguousApplication.QuietUninstallStringFilePath)) {'
        '                Split-Path -Leaf ([string]$ambiguousApplication.QuietUninstallStringFilePath)'
        '            } else { Split-Path -Leaf ([string]$ambiguousApplication.UninstallStringFilePath) }'
        '            Write-ADTLogEntry -Message "Ambiguous vendor uninstall candidate: name=[$($ambiguousApplication.DisplayName)]; publisher=[$($ambiguousApplication.Publisher)]; version=[$($ambiguousApplication.DisplayVersion)]; key=[$($ambiguousApplication.PSChildName)]; windowsInstaller=[$([bool]$ambiguousApplication.WindowsInstaller)]; systemComponent=[$ambiguousSystemComponent]; uninstallLeaf=[$ambiguousUninstallLeaf]." -Severity ''Warning'' -Source ''Install-ADTDeployment'''
        '        }'
        '        if ($changedApplications.Count -gt $diagnosticApplications.Count) {'
        '            Write-ADTLogEntry -Message "ARP delta diagnostics truncated after $($diagnosticApplications.Count) of $($changedApplications.Count) changed entries." -Severity ''Warning'' -Source ''Install-ADTDeployment'''
        '        }'
        '        throw "Could not select one vendor uninstall entry. The installer changed $($changedApplications.Count) entries and $($selectedApplications.Count) matched the configured identity."'
        '    }'
        ''
    )
}

if (($installerTypeLower -eq 'portable' -or $isNestedPortable -or $isPlainPortableArchive) -and
    -not ($customInstallCommand -and -not $customInstallUsesPackagedInstaller)) {
    $portableDeclaredPath = if ($isNestedPortable) { $NestedInstallerPath } elseif ($installerTypeLower -eq 'portable' -and $fileExtension -ne '.zip') { $installerFileName } else { '' }
    $portableDeclaredPathEscaped = ConvertTo-PSSingleQuotedContent $portableDeclaredPath
    $portableVerifyMachineLiteral = if ($IsUserScope) { '$false' } else { '$true' }
    $lines += @($portableInstallPathLine,
        "    `$portableDeclaredRelativePath = '$portableDeclaredPathEscaped'",
        "    `$portableVerifyMachinePermissions = $portableVerifyMachineLiteral")
    $lines += @'
    $portableRoot = Get-Item -LiteralPath $installPath -ErrorAction Stop
    if (-not $portableRoot.PSIsContainer -or ($portableRoot.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
        throw 'Portable install directory must be a real directory.'
    }
    $portableItems = [System.Collections.Generic.List[System.IO.FileSystemInfo]]::new()
    $portableItems.Add($portableRoot)
    $portableDirectories = [System.Collections.Generic.Queue[string]]::new()
    $portableDirectories.Enqueue($portableRoot.FullName)
    while ($portableDirectories.Count -gt 0) {
        foreach ($portableItem in @(Get-ChildItem -LiteralPath $portableDirectories.Dequeue() -Force -ErrorAction Stop)) {
            if ($portableItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
                throw 'Portable installed content must not contain reparse points.'
            }
            $portableItems.Add($portableItem)
            if ($portableItem.PSIsContainer) { $portableDirectories.Enqueue($portableItem.FullName) }
        }
    }
    if ($portableDeclaredRelativePath) {
        $portableRootPrefix = $portableRoot.FullName.TrimEnd([char[]]@('\', '/')) + [System.IO.Path]::DirectorySeparatorChar
        $portableDeclaredFile = [System.IO.Path]::GetFullPath((Join-Path $portableRoot.FullName $portableDeclaredRelativePath))
        if (-not $portableDeclaredFile.StartsWith($portableRootPrefix, [System.StringComparison]::OrdinalIgnoreCase) -or
            -not (Test-Path -LiteralPath $portableDeclaredFile -PathType Leaf)) {
            throw 'The declared portable executable was not installed inside its application directory.'
        }
    } elseif (@($portableItems | Where-Object { -not $_.PSIsContainer }).Count -eq 0) {
        throw 'The portable archive did not install any files.'
    }
    if ($portableVerifyMachinePermissions) {
        $portableUsersSid = 'S-1-5-32-545'
        $portableBroadSids = @($portableUsersSid, 'S-1-5-11', 'S-1-1-0')
        $portableRequiredRights = [System.Security.AccessControl.FileSystemRights]::ReadAndExecute
        $portableWriteRights = [System.Security.AccessControl.FileSystemRights]'Write,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership'
        foreach ($portableItem in $portableItems) {
            $portableAcl = Get-Acl -LiteralPath $portableItem.FullName -ErrorAction Stop
            $portableUserRights = [System.Security.AccessControl.FileSystemRights]0
            foreach ($portableRule in $portableAcl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
                if (-not $portableRule.IsInherited) { throw 'Portable content must inherit destination permissions.' }
                $portableRuleSid = $portableRule.IdentityReference.Value
                if ($portableRuleSid -in $portableBroadSids) {
                    if ($portableRule.AccessControlType -eq 'Allow' -and ($portableRule.FileSystemRights -band $portableWriteRights)) {
                        throw 'Portable destination must not grant standard users write access.'
                    }
                    if ($portableRule.AccessControlType -eq 'Deny' -and ($portableRule.FileSystemRights -band $portableRequiredRights)) {
                        throw 'Portable destination denies standard user read or execute access.'
                    }
                    if ($portableRuleSid -eq $portableUsersSid -and $portableRule.AccessControlType -eq 'Allow') {
                        $portableUserRights = $portableUserRights -bor $portableRule.FileSystemRights
                    }
                }
            }
            if (($portableUserRights -band $portableRequiredRights) -ne $portableRequiredRights) {
                throw 'Portable destination must allow standard users read and execute access.'
            }
        }
    }
    Write-ADTLogEntry -Message 'Verified portable installed files and destination permissions.' -Source 'Install-ADTDeployment'

'@ -split "\r?\n"
}

if ($verifyInstall -and -not ($usesAppxBootstrapper -or $installerTypeLower -eq 'portable' -or $isNestedPortable -or $isPlainPortableArchive)) {
    Write-Host "Post-install verification enabled"
    if ($reviewedAppxInstallEvidenceConfigured) {
        $lines += @(
            ''
            '    ## Recheck the exact adapter-reviewed shared Appx framework evidence.'
            '    if (-not (Test-IntuneGetReviewedAppxInstallEvidence)) {'
            '        throw "Post-install verification failed: the reviewed shared Appx framework was not found."'
            '    }'
            "    Write-ADTLogEntry -Message 'Post-install verification passed for reviewed shared Appx framework evidence' -Source 'Install-ADTDeployment'"
        )
    } elseif ($useRegistryUninstall) {
        if ($reviewedRegistryInstallEvidenceConfigured) {
            $lines += @(
                ''
                '    ## Recheck the exact adapter-reviewed Windows runtime evidence.'
                '    if (-not (Test-IntuneGetReviewedRegistryInstallEvidence)) {'
                '        throw "Post-install verification failed: the reviewed Windows runtime registry evidence was not found."'
                '    }'
                "    Write-ADTLogEntry -Message 'Post-install verification passed for reviewed Windows runtime registry evidence' -Source 'Install-ADTDeployment'"
            )
        } elseif ($reviewedMultiProductInstallDisplayNamePrefixes.Count -gt 0) {
            $lines += @(
                ''
                '    ## Verify the reviewed multi-product bundle evidence established above.'
                '    if (-not $multiProductInstallationVerified) {'
                '        throw "Post-install verification failed: the reviewed multi-product registrations were not found."'
                '    }'
                "    Write-ADTLogEntry -Message `"Post-install verification passed for reviewed multi-product bundle`" -Source 'Install-ADTDeployment'"
            )
        } else {
            $lines += @(
            ''
            '    ## Verify the exact uninstall identity captured from this installation.'
            '    $verifyApps = if ($capturedUninstallKey) {'
            '        @(Get-ADTApplication -FilterScript { $_.PSChildName -eq $capturedUninstallKey } -ErrorAction SilentlyContinue)'
            '    } else { @() }'
            '    if ($verifyApps.Count -ne 1) {'
            '        throw "Post-install verification failed: the captured vendor uninstall entry was not found."'
            '    }'
            "    Write-ADTLogEntry -Message `"Post-install verification passed for captured vendor identity`" -Source 'Install-ADTDeployment'"
            )
        }
    } else {
        $lines += @(
            ''
            '    ## Verify the application actually installed before writing the detection marker'
            "    `$verifyApps = Get-ADTApplication -Name '$displayNameSingleQuoteEscaped' -NameMatch 'Contains' -ErrorAction SilentlyContinue"
            '    if (-not $verifyApps) {'
            "        throw `"Post-install verification failed: '$(ConvertTo-PSDoubleQuotedContent $DisplayName)' was not found in the installed applications list. The installer exited without error but the application does not appear to be installed.`""
            '    }'
            "    Write-ADTLogEntry -Message `"Post-install verification passed`" -Source 'Install-ADTDeployment'"
        )
    }
}

if ($restartRequired) {
    # A successful post-install process can overwrite the installer's session code.
    $lines += '    $installerInitiatedRestart = $installerInitiatedRestart -or $adtSession.GetExitCode() -eq 1641'
}

# Additional post-install commands (issue #118) - run after the app installs and is
# verified, before the detection marker is written. A failure throws and routes to the
# error exit so the marker is skipped and the deployment is retried.
if ($postInstallCommands.Count -gt 0) {
    Write-Host "Adding $($postInstallCommands.Count) custom post-install command(s) from PSADT config"
    $lines += @(
        ''
        '    ## Custom post-install commands (user-specified)'
    )
    foreach ($postCmd in $postInstallCommands) {
        $postCmdEscaped = ConvertTo-PSSingleQuotedContent $postCmd
        $lines += @(
            "    Write-ADTLogEntry -Message 'Executing post-install command: $postCmdEscaped' -Severity 'Info' -Source 'Install-ADTDeployment'"
            "    Start-ADTProcess -FilePath `"`$env:SystemRoot\System32\cmd.exe`" -ArgumentList '/c $postCmdEscaped' -WorkingDirectory `$adtSession.DirFiles -WindowStyle Hidden"
        )
    }
}

if ($postInstallPowerShell) {
    $lines += @(Get-PostPowerShellHookLines -Text $postInstallPowerShell -Phase 'Install')
}

# Both paths write the packaged version and the same captured identity.
if ($checkCurrentVersion) { $lines += '    }' }

# Write registry marker - scope-aware
$userUninstallMarkerLines = @()
$machineUninstallMarkerLines = @()
if ($useRegistryUninstall) {
    if ($checkCurrentVersion) {
        $lines += @(
            '    $capturedUninstallPath = $null'
            '    if ($capturedUninstallKey) {'
            '        $capturedRegistration = if ($skipInstall) { $currentApps[0] } else { $selectedApplications[0] }'
            ("        if ([string]`$capturedRegistration.PSPath -match '$hivePattern') {")
            '            $capturedUninstallPath = $Matches[1] + ''\'' + $capturedUninstallKey'
            '        } else {'
            '            Write-ADTLogEntry -Message ''Unknown uninstall registration hive. Saving the key only.'' -Severity ''Warning'' -Source ''Install-ADTDeployment'''
            '        }'
            '    }'
        )
    }
    $userUninstallMarkerLines = @(
        if ($checkCurrentVersion) {
            '            if ($capturedUninstallPath) { Set-ADTRegistryKey -LiteralPath ''HKCU\' + $registryMarkerPathEscaped + '\' + $sanitizedWingetIdEscaped + ''' -Name ''UninstallRegistryPath'' -Value $capturedUninstallPath -Type String -SID $_.SID }'
        }
        '            if ($capturedUninstallKey) { Set-ADTRegistryKey -LiteralPath ''HKCU\' + $registryMarkerPathEscaped + '\' + $sanitizedWingetIdEscaped + ''' -Name ''UninstallRegistryKey'' -Value $capturedUninstallKey -Type String -SID $_.SID }',
        '            if ($capturedUninstallName) { Set-ADTRegistryKey -LiteralPath ''HKCU\' + $registryMarkerPathEscaped + '\' + $sanitizedWingetIdEscaped + ''' -Name ''UninstallDisplayName'' -Value $capturedUninstallName -Type String -SID $_.SID }',
        '            if ($capturedUninstallPublisher) { Set-ADTRegistryKey -LiteralPath ''HKCU\' + $registryMarkerPathEscaped + '\' + $sanitizedWingetIdEscaped + ''' -Name ''UninstallPublisher'' -Value $capturedUninstallPublisher -Type String -SID $_.SID }'
    )
    $machineUninstallMarkerLines = @(
        if ($checkCurrentVersion) {
            '        if ($capturedUninstallPath) { Set-ADTRegistryKey -LiteralPath $regPath -Name ''UninstallRegistryPath'' -Value $capturedUninstallPath -Type String }'
        }
        '        if ($capturedUninstallKey) { Set-ADTRegistryKey -LiteralPath $regPath -Name ''UninstallRegistryKey'' -Value $capturedUninstallKey -Type String }',
        '        if ($capturedUninstallName) { Set-ADTRegistryKey -LiteralPath $regPath -Name ''UninstallDisplayName'' -Value $capturedUninstallName -Type String }',
        '        if ($capturedUninstallPublisher) { Set-ADTRegistryKey -LiteralPath $regPath -Name ''UninstallPublisher'' -Value $capturedUninstallPublisher -Type String }'
    )
}
if ($IsUserScope) {
    # User-scope: Write to all user hives via Invoke-ADTAllUsersRegistryAction (handles SYSTEM context)
    $lines += @(
        ''
        '    # Write IntuneGet detection marker to all user registry hives'
        '    try {'
        '        Invoke-ADTAllUsersRegistryAction -ScriptBlock {'
        "            Set-ADTRegistryKey -LiteralPath 'HKCU\$registryMarkerPathEscaped\$sanitizedWingetIdEscaped' -Name 'DisplayName' -Value '$displayNameEscaped' -Type String -SID `$_.SID"
        "            Set-ADTRegistryKey -LiteralPath 'HKCU\$registryMarkerPathEscaped\$sanitizedWingetIdEscaped' -Name 'Version' -Value '$versionSingleQuoteEscaped' -Type String -SID `$_.SID"
        "            Set-ADTRegistryKey -LiteralPath 'HKCU\$registryMarkerPathEscaped\$sanitizedWingetIdEscaped' -Name 'Publisher' -Value '$publisherEscaped' -Type String -SID `$_.SID"
        "            Set-ADTRegistryKey -LiteralPath 'HKCU\$registryMarkerPathEscaped\$sanitizedWingetIdEscaped' -Name 'WingetId' -Value '$wingetIdSingleQuoteEscaped' -Type String -SID `$_.SID"
        $userUninstallMarkerLines
        '            Set-ADTRegistryKey -LiteralPath ''HKCU\' + $registryMarkerPathEscaped + '\' + $sanitizedWingetIdEscaped + ''' -Name ''InstalledDate'' -Value (Get-Date -Format ''o'') -Type String -SID $_.SID'
        '        }'
        '        Write-ADTLogEntry -Message "IntuneGet detection marker written to all user hives" -Severity ''Success'' -Source ''Install-ADTDeployment'''
        '    } catch {'
        '        Write-ADTLogEntry -Message "Warning: Could not write detection marker to user hives: $_" -Severity ''Warning'' -Source ''Install-ADTDeployment'''
        '    }'
    )
} else {
    # Machine-scope: Write to HKLM
    $lines += @(
        ''
        '    # Write IntuneGet detection marker to HKLM (machine-scope app)'
        '    try {'
        "        `$regPath = 'HKLM\$registryMarkerPathEscaped\$sanitizedWingetIdEscaped'"
        "        Set-ADTRegistryKey -LiteralPath `$regPath -Name 'DisplayName' -Value '$displayNameEscaped' -Type String"
        "        Set-ADTRegistryKey -LiteralPath `$regPath -Name 'Version' -Value '$versionSingleQuoteEscaped' -Type String"
        "        Set-ADTRegistryKey -LiteralPath `$regPath -Name 'Publisher' -Value '$publisherEscaped' -Type String"
        "        Set-ADTRegistryKey -LiteralPath `$regPath -Name 'WingetId' -Value '$wingetIdSingleQuoteEscaped' -Type String"
        $machineUninstallMarkerLines
        '        Set-ADTRegistryKey -LiteralPath $regPath -Name ''InstalledDate'' -Value (Get-Date -Format ''o'') -Type String'
        '        Write-ADTLogEntry -Message "IntuneGet detection marker written to HKLM registry" -Severity ''Success'' -Source ''Install-ADTDeployment'''
        '    } catch {'
        '        Write-ADTLogEntry -Message "Warning: Could not write detection marker: $_" -Severity ''Warning'' -Source ''Install-ADTDeployment'''
        '    }'
    )
}

if ($checkCurrentVersion) { $lines += '    if ($skipInstall) { return }' }

$sessionFailed = '$sessionExitCode -ne 0 -and $sessionExitCode -notin $adtSession.AppRebootExitCodes -and $sessionExitCode -notin $adtSession.AppSuccessExitCodes'
if ($restartRequired) {
    $lines += @(
        # Removal may have requested a reboot even when the main package was skipped.
        '    $sessionExitCode = $adtSession.GetExitCode()'
        "    if ($sessionFailed) {"
        '        $script:InstallRebootExitCode = $null'
        # A hook failure must also win over a pending dependency reboot. Without
        # a hook, retain the existing treatment of best-effort removal warnings.
        if ($postInstallPowerShell) { '        $script:DependencyRebootExitCode = $null' }
        '    } elseif ($shouldInstallPackage) {'
        # A stored nonzero code would mask a post-install UI failure at close.
        '        $adtSession.SetExitCode(0)'
        '        $script:InstallRebootExitCode = if ($installerInitiatedRestart) { 1641 } else { 3010 }'
        '    }'
    )
}

# Add post-install UI calls
if ($postInstallPromptCalls) {
    $lines += $postInstallPromptCalls
}
if ($endBalloonCalls) {
    $lines += $endBalloonCalls
}
if ($restartPromptCall) {
    $lines += $restartPromptCall
}

$lines += @(
    '}'
)

$lines += @(
    ''
    'function Uninstall-ADTDeployment'
    '{'
    '    [CmdletBinding()]'
    '    param ()'
)

if ($uninstallWelcomeCall) {
    $lines += $uninstallWelcomeCall
}

# Add pre-uninstall prompts
if ($preUninstallPromptCalls) {
    $lines += $preUninstallPromptCalls
}

if ($reviewedUninstallServiceNames.Count -gt 0) {
    $lines += @(
        ''
        '    ## Stop vendor services required by the reviewed uninstall contract'
        "    foreach (`$reviewedServiceName in @($reviewedUninstallServiceNamesLiteral)) {"
        '        $reviewedService = Get-Service -Name $reviewedServiceName -ErrorAction SilentlyContinue'
        '        if ($null -ne $reviewedService -and $reviewedService.Status -ne ''Stopped'') {'
        '            Write-ADTLogEntry -Message "Stopping reviewed vendor service [$reviewedServiceName] before uninstall." -Source ''Uninstall-ADTDeployment'''
        '            Stop-Service -Name $reviewedServiceName -Force -ErrorAction Stop'
        '            $reviewedService.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Stopped, [TimeSpan]::FromSeconds(30))'
        '        }'
        '    }'
    )
}

# Generate uninstall command. A reviewed shared-runtime adapter takes
# precedence because executing the vendor command could remove a prerequisite
# used by Windows or unrelated applications. The ordinary marker cleanup below
# still makes Intune's exact package detection transition to not installed.
$reviewedExactUninstallOverrideLines = @(
    '    $useReviewedExactUninstall = $false'
)
if ($reviewedExactUninstallConfigured) {
    $reviewedExactUninstallOverrideLines += @(
        '    $useReviewedExactUninstall = $true'
        $(if ($reviewedExactUninstallExecutable -eq '%PackageInstaller%') {
            "    `$registeredUninstallFile = Join-Path `$adtSession.DirFiles '$installerFileNameSingleQuoteEscaped'"
        } else {
            "    `$registeredUninstallFile = [Environment]::ExpandEnvironmentVariables('$reviewedExactUninstallExecutableEscaped')"
        })
        "    [string[]]`$registeredUninstallArguments = @($reviewedExactUninstallArgumentsLiteral) | ForEach-Object { [Environment]::ExpandEnvironmentVariables(`$_) }"
        '    $hasQuietUninstall = $true'
        '    $isVivaldiUninstall = $false'
        '    $isAdobeCreativeCloudUninstall = $false'
        '    Write-ADTLogEntry -Message "Using the reviewed exact vendor uninstall command [$registeredUninstallFile]." -Source ''Uninstall-ADTDeployment'''
    )
} elseif ($reviewedArchiveUninstallConfigured) {
    $reviewedExactUninstallOverrideLines += @(
        '    $useReviewedExactUninstall = $true'
        '    $reviewedArchiveUninstallScript = Join-Path $adtSession.DirSupportFiles ''Invoke-IntuneGetReviewedArchiveUninstall.ps1'''
        "    `$reviewedArchivePath = Join-Path `$adtSession.DirFiles '$installerFileNameSingleQuoteEscaped'"
        '    if (-not (Test-Path -LiteralPath $reviewedArchiveUninstallScript -PathType Leaf)) {'
        '        throw "The reviewed archive uninstall helper was not found: $reviewedArchiveUninstallScript"'
        '    }'
        '    if (-not (Test-Path -LiteralPath $reviewedArchivePath -PathType Leaf)) {'
        '        throw "The retained vendor archive was not found: $reviewedArchivePath"'
        '    }'
        '    $registeredUninstallFile = Join-Path $env:SystemRoot ''System32\WindowsPowerShell\v1.0\powershell.exe'''
        '    [string[]]$registeredUninstallArguments = @(''-NoLogo'', ''-NoProfile'', ''-NonInteractive'', ''-ExecutionPolicy'', ''Bypass'', ''-File'', $reviewedArchiveUninstallScript, ''-ArchivePath'', $reviewedArchivePath)'
        '    $hasQuietUninstall = $true'
        '    $isVivaldiUninstall = $false'
        '    $isAdobeCreativeCloudUninstall = $false'
        '    Write-ADTLogEntry -Message "Using the reviewed packaged archive uninstall command [$reviewedArchiveUninstallScript]." -Source ''Uninstall-ADTDeployment'''
    )
}
$reviewedUninstallWindowAutomationLines = @(
    '        $uninstallHandle = Start-ADTProcess @uninstallProcessParameters'
)
if ($reviewedUninstallWindowAutomationConfigured) {
    $reviewedUninstallWindowAutomationLines = @(
        '        $uninstallInvocationStartedAt = [DateTime]::UtcNow.AddSeconds(-2)'
        '        $uninstallHandle = Start-ADTProcess @uninstallProcessParameters'
        '        $windowAutomationScript = Join-Path $adtSession.DirSupportFiles ''Invoke-IntuneGetReviewedUninstallWindowAutomation.ps1'''
        '        if (-not (Test-Path -LiteralPath $windowAutomationScript -PathType Leaf)) {'
        '            throw "The reviewed uninstall window-automation helper was not found: $windowAutomationScript"'
        '        }'
        '        Write-ADTLogEntry -Message "Starting reviewed window automation for the exact vendor uninstaller." -Source ''Uninstall-ADTDeployment'''
        '        $windowAutomationEvents = @(& $windowAutomationScript -ExpectedProcessPath $registeredUninstallFile -MinimumStartTimeUtc $uninstallInvocationStartedAt)'
        '        foreach ($windowAutomationEvent in $windowAutomationEvents) {'
        '            Write-ADTLogEntry -Message $windowAutomationEvent -Severity ''Success'' -Source ''Uninstall-ADTDeployment'''
        '        }'
    )
}
if ($useManagedDirectoryLifecycle) {
    Write-Host 'Using reviewed managed-directory removal'
    $lines += @('', "    `$managedInstallDirectory = [Environment]::ExpandEnvironmentVariables('$reviewedManagedInstallDirectoryEscaped')")
    if ($hasManagedInstallCompletionContract) {
        $lines += @(
            "    `$managedInstallEvidenceFile = [Environment]::ExpandEnvironmentVariables('$reviewedManagedInstallEvidenceFileEscaped')"
            '    $managedUninstallCompletionTarget = $managedInstallEvidenceFile'
        )
    } else {
        $lines += '    $managedUninstallCompletionTarget = $managedInstallDirectory'
    }
    if ($reviewedManagedUninstallConfigured) {
        $lines += @(
            "    `$managedUninstallExecutable = [Environment]::ExpandEnvironmentVariables('$reviewedManagedUninstallExecutableEscaped')"
            "    `$managedUninstallArguments = @($reviewedManagedUninstallArgumentsLiteral) | ForEach-Object { [Environment]::ExpandEnvironmentVariables(`$_) }"
            '    if (-not (Test-Path -LiteralPath $managedUninstallExecutable -PathType Leaf)) {'
            '        throw "The reviewed managed uninstaller was not found: $managedUninstallExecutable"'
            '    }'
            '    if (Test-Path -LiteralPath $managedInstallDirectory) {'
            '        Write-ADTLogEntry -Message "Starting reviewed managed uninstaller [$managedUninstallExecutable]." -Source ''Uninstall-ADTDeployment'''
            '        $managedUninstallHandle = Start-ADTProcess -FilePath $managedUninstallExecutable -ArgumentList $managedUninstallArguments -WindowStyle Hidden -NoWait -PassThru'
            '        $managedUninstallLaunchUtc = [DateTime]::UtcNow'
            '        $managedUninstallNextHeartbeat = $managedUninstallLaunchUtc.AddSeconds(30)'
            "        `$managedUninstallDeadline = [DateTime]::UtcNow.AddMinutes($reviewedManagedUninstallTimeoutMinutes)"
            '        $managedUninstallReadExit = {'
            '            $exited = $false'
            '            $exitCode = ''none'''
            '            try {'
            '                $exited = [bool]$managedUninstallHandle.Task.IsCompleted'
            '                if ($exited) { $exitCode = [string]$managedUninstallHandle.Task.GetAwaiter().GetResult().ExitCode }'
            '            } catch { $exitCode = ''unknown'' }'
            '            @{ Exited = $exited; ExitCode = $exitCode }'
            '        }'
            '        while ((Test-Path -LiteralPath $managedUninstallCompletionTarget) -and [DateTime]::UtcNow -lt $managedUninstallDeadline) {'
            '            $managedUninstallNow = [DateTime]::UtcNow'
            '            if ($managedUninstallNow -ge $managedUninstallNextHeartbeat) {'
            '                $elapsedSec = [int][Math]::Floor(($managedUninstallNow - $managedUninstallLaunchUtc).TotalSeconds)'
            '                $remainingSec = [int][Math]::Max(0, [Math]::Ceiling(($managedUninstallDeadline - $managedUninstallNow).TotalSeconds))'
            '                $state = & $managedUninstallReadExit'
            '                $launchedExited = $state.Exited'
            '                $launchedExitCode = $state.ExitCode'
            '                try { Write-ADTLogEntry -Message "Reviewed managed uninstall still waiting: elapsedSec=$elapsedSec remainingSec=$remainingSec launchedExited=$launchedExited launchedExitCode=$launchedExitCode" -Source ''Uninstall-ADTDeployment'' } catch {}'
            '                $managedUninstallNextHeartbeat = [DateTime]::UtcNow.AddSeconds(30)'
            '            }'
            '            Start-Sleep -Seconds 5'
            '        }'
            '        if (Test-Path -LiteralPath $managedUninstallCompletionTarget) {'
            '            $elapsedSec = [int][Math]::Floor(([DateTime]::UtcNow - $managedUninstallLaunchUtc).TotalSeconds)'
            '            $state = & $managedUninstallReadExit'
            '            $launchedExited = $state.Exited'
            '            $launchedExitCode = $state.ExitCode'
            '            $exe = ''unknown'''
            '            $entries = ''n/a'''
            '            $procs = ''unavailable'''
            '            try { $exe = Test-Path -LiteralPath $managedUninstallExecutable -PathType Leaf -ErrorAction Stop } catch {}'
            '            try {'
            '                if (Test-Path -LiteralPath $managedUninstallCompletionTarget -PathType Container) {'
            '                    $count = @(Get-ChildItem -LiteralPath $managedUninstallCompletionTarget -Force -ErrorAction Stop | Select-Object -First 101).Count'
            '                    $entries = if ($count -gt 100) { ''100+'' } else { [string]$count }'
            '                }'
            '            } catch { $entries = ''unknown'' }'
            '            try {'
            '                $prefix = $managedInstallDirectory.TrimEnd(''\'') + ''\'''
            '                $procs = [string]@(Get-CimInstance Win32_Process -OperationTimeoutSec 15 -ErrorAction Stop | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) }).Count'
            '            } catch {}'
            '            try { Write-ADTLogEntry -Message "Reviewed managed uninstall deadline: elapsedSec=$elapsedSec launchedExited=$launchedExited launchedExitCode=$launchedExitCode exe=$exe entries=$entries procs=$procs" -Severity 3 -Source ''Uninstall-ADTDeployment'' } catch {}'
            '            throw "The reviewed managed uninstaller did not remove [$managedUninstallCompletionTarget] before the completion deadline."'
            '        }'
            '        Write-ADTLogEntry -Message "Reviewed managed uninstall completed for [$managedUninstallCompletionTarget]." -Severity ''Success'' -Source ''Uninstall-ADTDeployment'''
            '    } else {'
            '        Write-ADTLogEntry -Message "Managed installation was already absent: $managedInstallDirectory" -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
            '    }'
        )
    } else {
        $lines += @(
            '    if (Test-Path -LiteralPath $managedInstallDirectory) {'
            '        Remove-Item -LiteralPath $managedInstallDirectory -Recurse -Force -ErrorAction Stop'
            '        Write-ADTLogEntry -Message "Removed managed extracted payload from [$managedInstallDirectory]." -Severity ''Success'' -Source ''Uninstall-ADTDeployment'''
            '    } else {'
            '        Write-ADTLogEntry -Message "Managed extracted payload was already absent: $managedInstallDirectory" -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
            '    }'
        )
    }
} elseif ($preserveVendorInstallationOnUninstall) {
    Write-Host 'Preserving the shared vendor installation during package removal'
    $lines += @(
        ''
        '    # This reviewed package represents ownership of a shared Windows runtime.'
        '    # Relinquish IntuneGet management without removing the shared vendor payload.'
        '    Write-ADTLogEntry -Message "Retaining the shared vendor installation and removing only the IntuneGet management marker." -Severity ''Info'' -Source ''Uninstall-ADTDeployment'''
    )
} elseif (-not [string]::IsNullOrWhiteSpace($customUninstallCommand)) {
    Write-Host "Using custom uninstall command override from PSADT config"
    $lines += @(
        ''
        '    # Custom uninstall command override (user-specified)'
        "    Write-ADTLogEntry -Message 'Executing custom uninstall command' -Severity 'Info' -Source 'Uninstall-ADTDeployment'"
        "    Start-ADTProcess -FilePath `"`$env:SystemRoot\System32\cmd.exe`" -ArgumentList '/c $customUninstallCommandEscaped' -WorkingDirectory `$adtSession.DirFiles -WindowStyle Hidden"
    )
} elseif ($useRegistryUninstall) {
    $lines += @(
        ''
        '    # Use PSADT v4 Uninstall-ADTApplication to find and uninstall'
        '    # This handles the registry lookup, MSI vs EXE detection, and silent'
        '    # switches automatically using the app''s registered QuietUninstallString'
        "    `$appName = '$registryUninstallDisplayNameEscaped'"
        "    `$configuredProductCode = '$(ConvertTo-PSSingleQuotedContent $registryUninstallProductCode)'"
        "    `$markerProviderPath = '$markerProviderPath'"
        '    $configuredVersion = [string]$adtSession.AppVersion'
        '    $configuredVersionedAppName = if (-not [string]::IsNullOrWhiteSpace($configuredVersion)) { "$appName $configuredVersion" } else { $null }'
        ''
        '    $markerValues = Get-ItemProperty -LiteralPath $markerProviderPath -ErrorAction SilentlyContinue'
        '    $capturedUninstallKey = [string]$markerValues.UninstallRegistryKey'
        '    $capturedUninstallName = [string]$markerValues.UninstallDisplayName'
        '    $capturedUninstallPublisher = [string]$markerValues.UninstallPublisher'
        "    `$expectedUninstallPublisher = '$publisherSingleQuoteEscaped'"
    )
    if ($checkCurrentVersion) {
        $lines += @(
            '    $recordedPath = [string]$markerValues.UninstallRegistryPath'
            '    $recordedHive = if ($capturedUninstallKey) {'
            '        if ($recordedPath -ieq "HKEY_LOCAL_MACHINE\$capturedUninstallKey") { ''HKEY_LOCAL_MACHINE'' }'
            '        elseif ($recordedPath -ieq "HKEY_CURRENT_USER\$capturedUninstallKey") { ''HKEY_CURRENT_USER'' }'
            '    }'
            "    `$uninstallHive = if (`$recordedHive) { `$recordedHive } else { '$currentHive' }"
            '    $uninstallScope = ''^(?:Microsoft\.PowerShell\.Core\\Registry::|Registry::)?'' + $uninstallHive + ''\\'''
        )
    }
    $lines += Get-RegisteredApplicationMatcherLines -registeredInstallerTypeLower $registeredInstallerTypeLower
    if ($reviewedRecoverCapturedUninstallByExactIdentity) {
        $lines += @(
            '    $recoveryUninstallPublisher = if (-not [string]::IsNullOrWhiteSpace($capturedUninstallPublisher)) { $capturedUninstallPublisher } else { $expectedUninstallPublisher }'
            '    if ($installedApps.Count -eq 0 -and $capturedUninstallKey -and $capturedUninstallName -and $recoveryUninstallPublisher) {'
            '        # This reviewed vendor replaces its ARP key after install. Recover only the exact observed'
            '        # name and observed publisher, require one visible non-MSI entry, and otherwise fail closed.'
            '        $capturedIdentityMatches = @(Get-ADTApplication -Name $capturedUninstallName -NameMatch ''Exact'' | Where-Object {'
            '            $systemComponentProperty = $_.PSObject.Properties[''SystemComponent'']'
            '            $isVisibleApplication = -not $systemComponentProperty -or -not [bool]$systemComponentProperty.Value'
            if ($checkCurrentVersion) { '            [string]$_.PSPath -match $uninstallScope -and' }
            '            $isVisibleApplication -and'
            '                -not $_.WindowsInstaller -and'
            '                [string]::Equals([string]$_.DisplayName, $capturedUninstallName, [System.StringComparison]::OrdinalIgnoreCase) -and'
            '                [string]::Equals([string]$_.Publisher, $recoveryUninstallPublisher, [System.StringComparison]::OrdinalIgnoreCase)'
            '        })'
            '        if ($capturedIdentityMatches.Count -eq 1) {'
            '            $installedApps = $capturedIdentityMatches'
            '            Write-ADTLogEntry -Message "Recovered replaced vendor uninstall entry [$($installedApps[0].PSChildName)] from captured key [$capturedUninstallKey] using exact observed name and publisher identity." -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
            '        } elseif ($capturedIdentityMatches.Count -gt 0) {'
            '            Write-ADTLogEntry -Message "Found $($capturedIdentityMatches.Count) exact captured-name and publisher matches; refusing ambiguous recovery." -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
            '        }'
            '    }'
            ''
        )
    }
    if ($registeredInstallerTypeLower -in @('burn', 'exe')) {
        $lines += @(
            '    if ($installedApps.Count -gt 1) {'
            '        # Recover a missing marker only when one exact, visible top-level wrapper is distinguishable'
            '        # from chained MSI registrations with the same display name. Multiple wrappers remain fail-closed.'
            '        $topLevelWrapperMatches = @($installedApps | Where-Object {'
            '            $systemComponentProperty = $_.PSObject.Properties[''SystemComponent'']'
            '            $isVisibleApplication = -not $systemComponentProperty -or -not [bool]$systemComponentProperty.Value'
            '            $isVisibleApplication -and -not $_.WindowsInstaller'
            '        })'
            '        if ($topLevelWrapperMatches.Count -eq 1) { $installedApps = $topLevelWrapperMatches }'
            '    }'
        )
    }
    if ($reviewedPreferVisiblePrimaryUninstallRegistration) {
        $lines += @(
            '    if ($installedApps.Count -gt 1) {'
            '        # Apply the reviewed primary-registration rule only to the exact/captured identity set.'
            '        # Never widen the search, and retain fail-closed behavior unless one visible entry remains.'
            '        $visiblePrimaryMatches = @($installedApps | Where-Object {'
            '            $systemComponentProperty = $_.PSObject.Properties[''SystemComponent'']'
            '            -not $systemComponentProperty -or -not [bool]$systemComponentProperty.Value'
            '        })'
            '        if ($visiblePrimaryMatches.Count -eq 1) { $installedApps = $visiblePrimaryMatches }'
            '    }'
        )
    }
    $lines += @(
        '    if ($installedApps.Count -ne 1) {'
        '        foreach ($ambiguousApplication in @($installedApps)) {'
        '            $ambiguousSystemComponent = if ($ambiguousApplication.PSObject.Properties[''SystemComponent'']) { [bool]$ambiguousApplication.SystemComponent } else { $false }'
        '            $ambiguousUninstallLeaf = if (-not [string]::IsNullOrWhiteSpace([string]$ambiguousApplication.QuietUninstallStringFilePath)) {'
        '                Split-Path -Leaf ([string]$ambiguousApplication.QuietUninstallStringFilePath)'
        '            } else { Split-Path -Leaf ([string]$ambiguousApplication.UninstallStringFilePath) }'
        '            Write-ADTLogEntry -Message "Ambiguous vendor uninstall candidate: name=[$($ambiguousApplication.DisplayName)]; publisher=[$($ambiguousApplication.Publisher)]; version=[$($ambiguousApplication.DisplayVersion)]; key=[$($ambiguousApplication.PSChildName)]; windowsInstaller=[$([bool]$ambiguousApplication.WindowsInstaller)]; systemComponent=[$ambiguousSystemComponent]; uninstallLeaf=[$ambiguousUninstallLeaf]." -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
        '        }'
        '        throw "Could not find one unambiguous vendor uninstall registry entry for [$appName]. Found $($installedApps.Count); refusing broad removal."'
        '    }'
        '    Write-ADTLogEntry -Message "Found exact vendor registry entry [$($installedApps[0].DisplayName)], uninstalling..." -Source ''Uninstall-ADTDeployment'''
    )
    if ($checkCurrentVersion) {
        $lines += @(
            '    if ($capturedUninstallKey -and -not $recordedHive) {'
            "        if ([string]`$installedApps[0].PSPath -notmatch '$hivePattern') { throw 'Unknown uninstall registration hive.' }"
            '        $uninstallScope = ''^(?:Microsoft\.PowerShell\.Core\\Registry::|Registry::)?'' + $Matches[1] + ''\\'''
            '    }'
        )
    }
    if ($registeredInstallerTypeLower -eq 'burn') {
        $lines += @(
            '    # Prefer an exact registered vendor removal helper while it exists. Retain the hash-verified'
            '    # packaged bundle as a durable fallback for disposable per-account Package Cache entries.'
            '    $registeredApplication = $installedApps[0]'
            '    Write-IntuneGetRegistrationEvidence -Application $registeredApplication -Stage uninstall'
            '    $registeredUninstallRegistryKey = [string]$registeredApplication.PSChildName'
            '    $registeredUninstallProperty = if (-not [string]::IsNullOrWhiteSpace($registeredApplication.QuietUninstallStringFilePath)) {'
            '        ''QuietUninstallString'''
            '    } elseif (-not [string]::IsNullOrWhiteSpace($registeredApplication.UninstallStringFilePath)) {'
            '        ''UninstallString'''
            '    } else {'
            '        $null'
            '    }'
            '    $registeredUninstallFile = if ($registeredUninstallProperty) { [string]$registeredApplication."$($registeredUninstallProperty)FilePath" } else { '''' }'
            '    $registeredUninstallLeaf = Split-Path -Leaf $registeredUninstallFile'
            '    $capturedMsiProductCode = if ($registeredApplication.WindowsInstaller -and $registeredApplication.ProductCode) {'
            '        $registeredApplication.ProductCode'
            '    } elseif ($registeredApplication.WindowsInstaller -and [string]$registeredApplication.PSChildName -match ''^\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\}$'') {'
            '        [string]$registeredApplication.PSChildName'
            '    } elseif ($registeredUninstallLeaf -in @(''msiexec'', ''msiexec.exe'') -and [string]$registeredApplication.PSChildName -match ''^\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\}$'') {'
            '        # Older chained MSI registrations can omit the WindowsInstaller value.'
            '        # The exact GUID key plus an MsiExec command is still an authoritative MSI identity.'
            '        [string]$registeredApplication.PSChildName'
            '    } else {'
            '        $null'
            '    }'
            '    if ($capturedMsiProductCode) {'
            '        # Some manifests label an EXE bootstrapper as Burn even though the captured vendor'
            '        # registration is an exact Windows Installer product. Prefer that MSI identity instead'
            '        # of appending Burn switches to MsiExec, which would produce invalid arguments.'
            '        Write-ADTLogEntry -Message "The Burn-labeled package registered Windows Installer product [$capturedMsiProductCode]; executing its exact MSI uninstall." -Source ''Uninstall-ADTDeployment'''
            $reviewedUninstallProcessGuardMsiLines
            '    } else {'
            '    if (-not $registeredUninstallProperty) {'
            '        throw "The captured Burn bundle does not provide an uninstall command."'
            '    }'
            if ($null -ne $reviewedBurnUninstallArgumentsLiteral) {
                "    [string[]]`$registeredUninstallArguments = @($reviewedBurnUninstallArgumentsLiteral)"
            } else {
                '    [string[]]$registeredUninstallArguments = @($registeredApplication."$($registeredUninstallProperty)ArgumentList" | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) })'
                '    # Registered Burn commands are not consistently complete. Always normalize the standard'
                '    # unattended removal contract so a vendor helper cannot prompt or restart an Intune device.'
                '    foreach ($requiredBurnArgument in @(''/uninstall'', ''/quiet'', ''/norestart'')) {'
                '        $normalizedRequiredBurnArgument = $requiredBurnArgument -replace ''^[/-]+'', '''''
                '        if (@($registeredUninstallArguments | Where-Object {'
                '            (([string]$_) -replace ''^[/-]+'', '''') -ieq $normalizedRequiredBurnArgument'
                '        }).Count -eq 0) {'
                '            $registeredUninstallArguments += $requiredBurnArgument'
                '        }'
                '    }'
                "    `$reviewedUninstallArguments = @($reviewedUninstallArgumentsLiteral)"
                '    foreach ($reviewedArgument in $reviewedUninstallArguments) {'
                '        if (@($registeredUninstallArguments | Where-Object { [string]$_ -ieq $reviewedArgument }).Count -eq 0) {'
                '            $registeredUninstallArguments += $reviewedArgument'
                '        }'
                '    }'
            }
            "    `$bundledUninstaller = Join-Path `$adtSession.DirFiles '$installerFileNameSingleQuoteEscaped'"
            '    if (-not (Test-Path -LiteralPath $bundledUninstaller -PathType Leaf)) {'
            '        throw "The packaged Burn uninstaller was not found: $bundledUninstaller"'
            '    }'
            '    if (-not [string]::IsNullOrWhiteSpace($registeredUninstallFile) -and (Test-Path -LiteralPath $registeredUninstallFile -PathType Leaf)) {'
            '        $burnUninstaller = $registeredUninstallFile'
            '        $burnUninstallWorkingDirectory = Split-Path -Parent $registeredUninstallFile'
            '        if ([string]::IsNullOrWhiteSpace($burnUninstallWorkingDirectory) -or -not (Test-Path -LiteralPath $burnUninstallWorkingDirectory -PathType Container)) {'
            '            $burnUninstallWorkingDirectory = $adtSession.DirFiles'
            '        }'
            '        Write-ADTLogEntry -Message "Using the exact registered Burn uninstaller [$registeredUninstallFile]." -Source ''Uninstall-ADTDeployment'''
            '    } else {'
            '        $burnUninstaller = $bundledUninstaller'
            '        $burnUninstallWorkingDirectory = $adtSession.DirFiles'
            '        Write-ADTLogEntry -Message "The registered Burn uninstaller is unavailable; using the hash-verified packaged bundle." -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
            '    }'
            "    `$uninstallDeadline = [DateTime]::UtcNow.AddMinutes($uninstallCompletionTimeoutMinutes)"
            '    $uninstallHandle = Start-ADTProcess -FilePath $burnUninstaller -ArgumentList $registeredUninstallArguments -WorkingDirectory $burnUninstallWorkingDirectory -WindowStyle Hidden -WaitForMsiExec -NoWait -PassThru'
            '    $uninstallProcessExitLogged = $false'
            '    $nextUninstallProgressLog = [DateTime]::UtcNow'
            '    do {'
            ('        $remainingApplications = @(Get-ADTApplication -FilterScript { $_.PSChildName -eq $registeredUninstallRegistryKey' + $uninstallScopeFilter + ' })')
            '        if ($remainingApplications.Count -eq 0) { break }'
            '        $uninstallProcessExited = $false'
            '        try { $uninstallProcessExited = $uninstallHandle.Task.IsCompleted } catch { }'
            '        if ($uninstallProcessExited -and -not $uninstallProcessExitLogged) {'
            '            $uninstallProcessExitLogged = $true'
            '            Write-ADTLogEntry -Message "The Burn uninstall parent process exited; continuing to wait for exact registration [$registeredUninstallRegistryKey] because a child process may still be working." -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
            '        }'
            '        if ([DateTime]::UtcNow -ge $uninstallDeadline) { break }'
            '        if ([DateTime]::UtcNow -ge $nextUninstallProgressLog) {'
            '            Write-ADTLogEntry -Message "Waiting for Burn uninstall registration [$registeredUninstallRegistryKey] to be removed." -Source ''Uninstall-ADTDeployment'''
            '            $nextUninstallProgressLog = [DateTime]::UtcNow.AddSeconds(15)'
            '        }'
            '        Start-Sleep -Seconds 5'
            '    } while ($true)'
            '    $uninstallProcessExitCode = $null'
            '    try {'
            '        if ($uninstallHandle.Task.IsCompleted) {'
            '            $uninstallProcessExitCode = $uninstallHandle.Task.GetAwaiter().GetResult().ExitCode'
            '        }'
            '    } catch {'
            '        Write-ADTLogEntry -Message "The Burn uninstall task completed without a readable exit code: $_" -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
            '    }'
            '    if ($uninstallProcessExitCode -in @(1641, 3010)) {'
            '        $script:UninstallRebootExitCode = 3010'
            '        Write-ADTLogEntry -Message "The Burn uninstaller requested a reboot with exit code [$uninstallProcessExitCode]." -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
            '    } elseif ($null -ne $uninstallProcessExitCode -and $uninstallProcessExitCode -notin @(0, 1605, 1614)) {'
            '        Write-ADTLogEntry -Message "The Burn uninstall parent process exited with code [$uninstallProcessExitCode]; exact removal verification remains authoritative." -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
            '    }'
            '    }'
            '    $remainingApplications = @()'
            '    foreach ($verificationAttempt in 1..5) {'
            ('        $remainingApplications = @(Get-ADTApplication -FilterScript { $_.PSChildName -eq $registeredUninstallRegistryKey' + $uninstallScopeFilter + ' })')
            '        if ($remainingApplications.Count -eq 0) { break }'
            '        if ($verificationAttempt -lt 5) { Start-Sleep -Seconds 2 }'
            '    }'
            '    if ($remainingApplications.Count -gt 0 -and $uninstallProcessExitCode -in @(1641, 3010)) {'
            '        $script:UninstallRebootExitCode = 3010'
            '        Write-ADTLogEntry -Message "The Burn uninstaller returned reboot-required exit code [$uninstallProcessExitCode]; the exact registration remains pending reboot." -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
            '    } elseif ($remainingApplications.Count -gt 0) {'
            '        throw "The captured Burn/MSI uninstall command did not remove registration [$registeredUninstallRegistryKey] before the completion deadline."'
            '    }'
        )
    } else {
        $lines += @(
            '    $registeredApplication = $installedApps[0]'
            '    Write-IntuneGetRegistrationEvidence -Application $registeredApplication -Stage uninstall'
            "    `$registeredInstallerType = '$(ConvertTo-PSSingleQuotedContent $registeredInstallerTypeLower)'"
            '    $registeredUninstallRegistryKey = [string]$registeredApplication.PSChildName'
            '    $capturedMsiProductCode = if ($registeredApplication.WindowsInstaller -and $registeredApplication.ProductCode) {'
            '        $registeredApplication.ProductCode'
            '    } elseif ($registeredApplication.WindowsInstaller -and [string]$registeredApplication.PSChildName -match ''^\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\}$'') {'
            '        [string]$registeredApplication.PSChildName'
            '    } else {'
            '        $null'
            '    }'
            '    if ($capturedMsiProductCode) {'
            '        # An exact MSI identity is sufficient for Start-ADTMsiProcess. Do not inspect the'
            '        # registered EXE command: Windows Installer entries can legitimately expose an empty'
            '        # parsed UninstallStringFilePath even though their ProductCode is authoritative.'
            '        Write-ADTLogEntry -Message "Executing MSI uninstall with captured product code [$capturedMsiProductCode]." -Source ''Uninstall-ADTDeployment'''
            $reviewedUninstallProcessGuardMsiLines
            '    } else {'
            '        $prepareVendorUninstall = {'
            '    [string[]]$additionalUninstallArguments = @()'
            '    $isVivaldiUninstall = $false'
            '    $isInstall4jUninstall = $false'
            '    $isCutePdfWriterUninstall = $false'
            '    $isAutodeskOdisUninstall = $false'
            '    $hasQuietUninstall = -not [string]::IsNullOrWhiteSpace($registeredApplication.QuietUninstallStringFilePath)'
            '    $registeredUninstallProperty = if ($hasQuietUninstall) { ''QuietUninstallString'' } else { ''UninstallString'' }'
            '    $registeredUninstallFile = [string]$registeredApplication."$($registeredUninstallProperty)FilePath"'
            '    $isAdobeCreativeCloudUninstall = (Split-Path -Leaf $registeredUninstallFile) -ieq ''Creative Cloud Uninstaller.exe'''
            '    [string[]]$registeredUninstallArguments = @($registeredApplication."$($registeredUninstallProperty)ArgumentList" | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) })'
            $reviewedExactUninstallOverrideLines
            '    $registeredArgumentText = ($registeredUninstallArguments -join '' '').Trim()'
            '    if (-not $hasQuietUninstall) {'
            ''
            '        # PSADT correctly prefers QuietUninstallString. Some vendors only publish an interactive'
            '        # UninstallString, so add narrowly verified unattended arguments for known signatures.'
            '        $registeredUninstallLeaf = Split-Path -Leaf $registeredUninstallFile'
            '        $registeredUninstallParentPath = Split-Path -Parent $registeredUninstallFile'
            '        $registeredUninstallParentLeaf = if ([string]::IsNullOrWhiteSpace($registeredUninstallParentPath)) {'
            "            ''"
            '        } else {'
            '            Split-Path -Leaf $registeredUninstallParentPath'
            '        }'
            '        # Wacom documents /u /s for silent driver removal. Require the exact'
            '        # captured registration and canonical installed remover.'
            '        $wacomRemover = Join-Path ([Environment]::GetFolderPath(''ProgramFiles'')) ''Tablet\Wacom\32\Remove.exe'''
            '        if ($registeredUninstallRegistryKey -ieq ''Wacom Tablet Driver'' -and'
            '            $registeredUninstallFile -ieq $wacomRemover -and'
            '            $registeredArgumentText -match ''(?i)(^|\s)/u(\s|$)'' -and'
            '            $registeredArgumentText -notmatch ''(?i)(^|\s)/s(\s|$)'') {'
            '            $additionalUninstallArguments += ''/s'''
            '        }'
            '        $autodeskOdisInstaller = [Environment]::ExpandEnvironmentVariables(''%ProgramW6432%\Autodesk\AdODIS\V1\Installer.exe'')'
            '        $isAutodeskOdisUninstall = ('
            '            $registeredUninstallFile -ieq $autodeskOdisInstaller -and'
            '            $registeredArgumentText -match ''(?i)(^|\s)-i\s+uninstall(\s|$)'' -and'
            '            $registeredArgumentText -match ''(?i)(^|\s)--trigger_point\s+system(\s|$)'' -and'
            '            $registeredArgumentText -match ''(?i)(^|\s)-m(\s|$)'' -and'
            '            $registeredArgumentText -match ''(?i)(^|\s)-x(\s|$)'''
            '        )'
            '        $isCutePdfWriterUninstall = ('
            '            $registeredUninstallRegistryKey -ieq ''CutePDF Writer Installation'' -and'
            '            $registeredUninstallLeaf -in @(''unInstcpw.exe'', ''unInstcpw64.exe'') -and'
            '            $registeredArgumentText -match ''(?i)(^|\s)/uninstall(\s|$)'''
            '        )'
            "        `$installerUsesInstall4j = '$silentSwitchesEscaped' -match '(?i)(^|\s)-Dinstall4j\.'"
            '        $isInstall4jUninstall = ('
            '            $registeredUninstallLeaf -in @(''uninstaller.exe'', ''uninstall.exe'') -and'
            '            ($registeredUninstallParentLeaf -ieq ''.install4j'' -or $installerUsesInstall4j)'
            '        )'
            '        if ($isCutePdfWriterUninstall) {'
            '            # CutePDF uses a vendor-specific uninstaller even though its installer is Inno-based.'
            '            # Its documented silent removal contract is /uninstall /s; Inno flags cause a prompt.'
            '            $registeredUninstallArguments = @(''/uninstall'', ''/s'')'
            '            $registeredArgumentText = ($registeredUninstallArguments -join '' '').Trim()'
            '            Write-ADTLogEntry -Message "Using the verified CutePDF Writer silent uninstall command." -Source ''Uninstall-ADTDeployment'''
            '        } elseif ($isAutodeskOdisUninstall) {'
            '            # Autodesk documents -q for unattended ODIS removal. Access and other ODIS'
            '            # packages register the exact manifest command without that quiet switch.'
            '            if ($registeredArgumentText -notmatch ''(?i)(^|\s)(-q|--silent)(\s|$)'') {'
            '                $additionalUninstallArguments += ''-q'''
            '            }'
            '            Write-ADTLogEntry -Message "Using the verified Autodesk ODIS silent uninstall switch." -Source ''Uninstall-ADTDeployment'''
            '        } elseif ($isInstall4jUninstall) {'
            '            # install4j uses -q for unattended installers and uninstallers. Require a canonical'
            '            # uninstall executable plus either its .install4j parent or a manifest install4j'
            '            # property, so this does not broaden silent arguments to arbitrary vendor executables.'
            '            foreach ($argument in @(''-q'', ''-Dinstall4j.suppressUnattendedReboot=true'')) {'
            '                if ($registeredArgumentText -notmatch "(?i)(^|\s)$([regex]::Escape($argument))(\s|$)") {'
            '                    $additionalUninstallArguments += $argument'
            '                }'
            '            }'
            '        } elseif ($registeredUninstallLeaf -ieq ''setup.exe'' -and'
            '            $registeredArgumentText -match ''(?i)(^|\s)--vivaldi(\s|$)'') {'
            '            $isVivaldiUninstall = $true'
            '        } elseif ((Split-Path -Leaf $registeredUninstallFile) -ine ''msiexec.exe'' -and'
            '                  $registeredInstallerType -eq ''nullsoft'' -and'
            '                  $registeredArgumentText -notmatch ''(?i)(^|\s)/S(\s|$)'') {'
            '            $additionalUninstallArguments += ''/S'''
            '        }'
            ''
            '        # For an explicit vendor uninstall command, only reuse manifest switches that are'
            '        # independently safe for removal. Never forward install-only values such as Adobe''s'
            '        # --mode=stub to an uninstaller.'
            '        if (-not $isCutePdfWriterUninstall -and (Split-Path -Leaf $registeredUninstallFile) -ine ''msiexec.exe'' -and'
            '            $registeredArgumentText -match ''(?i)(^|\s)(/uninstall|-uninstall|--uninstall|/x)(\s|$|\{)'') {'
            "            `$safeManifestUninstallArguments = @('$silentSwitchesEscaped' -split '\s+' | Where-Object { `$_ -match '^(?i:/q[nbrfu]?|/quiet|/silent|/verysilent|/norestart|/s|--quiet|--silent)$' })"
            '            foreach ($argument in $safeManifestUninstallArguments) {'
            '                if ($registeredArgumentText -notmatch "(?i)(^|\s)$([regex]::Escape($argument))(\s|$)") {'
            '                    $additionalUninstallArguments += $argument'
            '                }'
            '            }'
            '        }'
            '    }'
            '    if (-not $useReviewedExactUninstall -and -not $isVivaldiUninstall -and -not $isCutePdfWriterUninstall -and (Split-Path -Leaf $registeredUninstallFile) -ine ''msiexec.exe'' -and $registeredInstallerType -eq ''inno'') {'
            '        # Inno''s registered QuietUninstallString is not consistently fully unattended.'
            '        # Normalize weak /SILENT registrations to the vendor-documented, message-box-free'
            '        # switches so SYSTEM deployments cannot wait behind an invisible prompt.'
            '        $registeredUninstallArguments = @($registeredUninstallArguments | Where-Object { [string]$_ -notmatch ''^(?i:/SILENT)$'' })'
            '        $registeredArgumentText = ($registeredUninstallArguments -join '' '').Trim()'
            '        foreach ($argument in @(''/VERYSILENT'', ''/SUPPRESSMSGBOXES'', ''/NORESTART'', ''/SP-'')) {'
            '            if ($registeredArgumentText -notmatch "(?i)(^|\s)$([regex]::Escape($argument))(\s|$)") {'
            '                $additionalUninstallArguments += $argument'
            '            }'
            '        }'
            '    }'
            ''
            '        # Vendor uninstallers can keep their bootstrapper open after removal or return before a'
            '        # child finishes. Launch the exact quiet/fallback command asynchronously and use the'
            '        # captured registry identity as the authoritative completion signal for every EXE path.'
            '        if ($isVivaldiUninstall) {'
            '            # Preserve the vendor-documented Vivaldi command while using the same registry-aware'
            '            # completion logic as every other executable uninstaller.'
            '            $registeredUninstallFile = [string]$registeredApplication.UninstallStringFilePath'
            '            $registeredUninstallArguments = @(''--uninstall'', ''--vivaldi'', ''--force-uninstall'')'
            '            Write-ADTLogEntry -Message "Executing the vendor-documented Vivaldi silent uninstall command." -Source ''Uninstall-ADTDeployment'''
            '        } elseif ($isAdobeCreativeCloudUninstall) {'
            '            # Adobe''s desktop client registers an interactive uninstaller. Use its unattended'
            '            # desktop-client command and never forward the install-only --mode=stub value.'
            '            $registeredUninstallArguments = @(''-u'', ''--silent'')'
            '            Write-ADTLogEntry -Message "Executing the Adobe Creative Cloud desktop client silent uninstall command." -Source ''Uninstall-ADTDeployment'''
            '        }'
            "        `$reviewedUninstallArguments = @($reviewedUninstallArgumentsLiteral)"
            '        if (-not $useReviewedExactUninstall) {'
            '            foreach ($reviewedArgument in $reviewedUninstallArguments) {'
            '                if (@($registeredUninstallArguments | Where-Object { [string]$_ -ieq $reviewedArgument }).Count -eq 0) {'
            '                    $registeredUninstallArguments += $reviewedArgument'
            '                }'
            '            }'
            '        }'
            '        $registeredUninstallLeaf = Split-Path -Leaf $registeredUninstallFile'
            '        $isRegisteredMsiExec = $registeredUninstallLeaf -in @(''msiexec'', ''msiexec.exe'')'
            '        $isRegisteredPowerShellHost = $registeredUninstallLeaf -in @(''powershell'', ''powershell.exe'')'
            '        if ($isRegisteredMsiExec) {'
            '            $registeredMsiProductCode = if ($registeredUninstallRegistryKey -match ''(?i)^\{[A-F0-9]{8}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{12}\}$'') {'
            '                $registeredUninstallRegistryKey'
            '            } elseif (($registeredUninstallArguments -join '' '') -match ''(?i)(?:^|\s)[/-](?:x|i)\s*(\{[A-F0-9]{8}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{12}\})(?=\s|$)'') {'
            '                $Matches[1]'
            '            } else {'
            '                throw "The registered msiexec uninstall command does not expose an exact product code; refusing to reuse install or repair arguments."'
            '            }'
            '            $registeredUninstallFile = Join-Path $env:SystemRoot ''System32\msiexec.exe'''
            '            $registeredUninstallArguments = @(''/x'', $registeredMsiProductCode, ''/qn'', ''/norestart'')'
            '        } elseif ($isRegisteredPowerShellHost -and -not $useReviewedExactUninstall) {'
            '            # Some vendors register an inbox PowerShell launcher instead of a literal EXE path.'
            '            # Resolve only a single -File command whose script is an existing .ps1 below the'
            '            # exact captured InstallLocation. Host-side switches are allowlisted so an ARP entry'
            '            # cannot turn this compatibility path into arbitrary -Command execution.'
            '            $powerShellFileSwitchIndexes = @('
            '                for ($argumentIndex = 0; $argumentIndex -lt $registeredUninstallArguments.Count; $argumentIndex++) {'
            '                    if ([string]$registeredUninstallArguments[$argumentIndex] -ieq ''-File'') { $argumentIndex }'
            '                }'
            '            )'
            '            if ($powerShellFileSwitchIndexes.Count -ne 1 -or'
            '                $powerShellFileSwitchIndexes[0] + 1 -ge $registeredUninstallArguments.Count) {'
            '                throw "The registered PowerShell uninstall command must contain one exact -File script path."'
            '            }'
            '            $powerShellFileSwitchIndex = [int]$powerShellFileSwitchIndexes[0]'
            '            for ($argumentIndex = 0; $argumentIndex -lt $powerShellFileSwitchIndex; $argumentIndex++) {'
            '                $hostArgument = [string]$registeredUninstallArguments[$argumentIndex]'
            '                if ($hostArgument -in @(''-NoProfile'', ''-NonInteractive'', ''-NoLogo'')) { continue }'
            '                if ($hostArgument -ieq ''-ExecutionPolicy'') {'
            '                    $argumentIndex++'
            '                    if ($argumentIndex -ge $powerShellFileSwitchIndex -or'
            '                        [string]$registeredUninstallArguments[$argumentIndex] -ine ''Bypass'') {'
            '                        throw "The registered PowerShell uninstall command contains an unsupported execution policy."'
            '                    }'
            '                    continue'
            '                }'
            '                if ($hostArgument -ieq ''-WindowStyle'') {'
            '                    $argumentIndex++'
            '                    if ($argumentIndex -ge $powerShellFileSwitchIndex -or'
            '                        [string]$registeredUninstallArguments[$argumentIndex] -ine ''Hidden'') {'
            '                        throw "The registered PowerShell uninstall command contains an unsupported window style."'
            '                    }'
            '                    continue'
            '                }'
            '                throw "The registered PowerShell uninstall command contains an unsupported host switch: $hostArgument"'
            '            }'
            '            $registeredPowerShellScript = [Environment]::ExpandEnvironmentVariables('
            '                [string]$registeredUninstallArguments[$powerShellFileSwitchIndex + 1]'
            '            )'
            '            $registeredInstallLocation = [Environment]::ExpandEnvironmentVariables('
            '                [string]$registeredApplication.InstallLocation'
            '            )'
            '            $registeredInstallLocationUri = $null'
            '            if ([string]::IsNullOrWhiteSpace($registeredInstallLocation) -or'
            '                -not [Uri]::TryCreate($registeredInstallLocation, [UriKind]::Absolute, [ref]$registeredInstallLocationUri) -or'
            '                -not $registeredInstallLocationUri.IsFile -or'
            '                -not (Test-Path -LiteralPath $registeredInstallLocation -PathType Container)) {'
            '                throw "The registered PowerShell uninstall command does not expose an exact install location."'
            '            }'
            '            $registeredPowerShellScriptUri = $null'
            '            if ([string]::IsNullOrWhiteSpace($registeredPowerShellScript) -or'
            '                -not [Uri]::TryCreate($registeredPowerShellScript, [UriKind]::Absolute, [ref]$registeredPowerShellScriptUri) -or'
            '                -not $registeredPowerShellScriptUri.IsFile -or'
            '                [IO.Path]::GetExtension($registeredPowerShellScript) -ine ''.ps1'' -or'
            '                -not (Test-Path -LiteralPath $registeredPowerShellScript -PathType Leaf)) {'
            '                throw "The registered PowerShell uninstall script is missing or invalid."'
            '            }'
            '            $registeredInstallRoot = [IO.Path]::GetFullPath($registeredInstallLocation).TrimEnd([char[]]''\/'')'
            '            $registeredVolumeRoot = [IO.Path]::GetPathRoot($registeredInstallRoot).TrimEnd([char[]]''\/'')'
            '            if ($registeredInstallRoot -ieq $registeredVolumeRoot) {'
            '                throw "The registered PowerShell uninstall command exposes an unsafe volume-root install location."'
            '            }'
            '            $registeredPowerShellScript = [IO.Path]::GetFullPath($registeredPowerShellScript)'
            '            if (-not $registeredPowerShellScript.StartsWith('
            '                $registeredInstallRoot + [IO.Path]::DirectorySeparatorChar,'
            '                [StringComparison]::OrdinalIgnoreCase'
            '            )) {'
            '                throw "The registered PowerShell uninstall script is outside the captured install location."'
            '            }'
            '            $registeredUninstallArguments[$powerShellFileSwitchIndex + 1] = $registeredPowerShellScript'
            '            $registeredUninstallFile = Join-Path $env:SystemRoot ''System32\WindowsPowerShell\v1.0\powershell.exe'''
            '            if (-not (Test-Path -LiteralPath $registeredUninstallFile -PathType Leaf)) {'
            '                throw "The inbox Windows PowerShell host was not found."'
            '            }'
            '            Write-ADTLogEntry -Message "Resolved the registered PowerShell -File uninstaller below captured install location [$registeredInstallRoot]." -Source ''Uninstall-ADTDeployment'''
            '        } else {'
            '            if (-not (Test-Path -LiteralPath $registeredUninstallFile -PathType Leaf)) {'
            '                throw "The registered vendor uninstaller was not found: $registeredUninstallFile"'
            '            }'
            '            if (-not $isVivaldiUninstall -and -not $isAdobeCreativeCloudUninstall) {'
            '                $registeredUninstallArguments += $additionalUninstallArguments'
            '            }'
            '        }'
            '        if (-not $hasQuietUninstall -and -not $isVivaldiUninstall -and -not $isAdobeCreativeCloudUninstall -and $additionalUninstallArguments.Count -gt 0) {'
            '            Write-ADTLogEntry -Message "The vendor registered no quiet uninstall; applying verified unattended arguments [$($additionalUninstallArguments -join '' '')]." -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
            '        }'
            '        # Run vendor removal from the package support directory, outside the application tree.'
            '        # Some uninstallers cannot remove their own installation directory when it is also the'
            '        # process working directory. This safe directory is present for both QA and customer packages.'
            '        $registeredUninstallWorkingDirectory = $adtSession.DirSupportFiles'
            '        if ([string]::IsNullOrWhiteSpace($registeredUninstallWorkingDirectory) -or -not (Test-Path -LiteralPath $registeredUninstallWorkingDirectory -PathType Container)) {'
            '            $registeredUninstallWorkingDirectory = $adtSession.DirFiles'
            '        }'
            '        $uninstallProcessParameters = @{'
            '            FilePath = $registeredUninstallFile'
            '            WorkingDirectory = $registeredUninstallWorkingDirectory'
            '            WindowStyle = ''Hidden'''
            '            NoWait = $true'
            '            PassThru = $true'
            '        }'
            '        if ($registeredUninstallArguments.Count -gt 0) {'
            '            $uninstallProcessParameters.ArgumentList = $registeredUninstallArguments'
            '        }'
            '        }'
            '        . $prepareVendorUninstall'
            '        # Chromium setup exits 60 when an updater owns the setup singleton.'
            '        $setupPattern = ''\A([A-Z]:\\.+)\\[0-9]+(?:\.[0-9]+){3}\\Installer\\setup\.exe\z'''
            '        $setupRoot = $null'
            '        $setupRetries = 0'
            '        $setupRetryAt = $null'
            '        if (-not $useReviewedExactUninstall -and -not $isVivaldiUninstall -and'
            '            $registeredUninstallArguments -contains ''--uninstall'' -and'
            '            $registeredUninstallArguments -notcontains ''--vivaldi'' -and'
            '            $registeredUninstallFile -match $setupPattern) {'
            '            $setupRoot = $Matches[1]'
            '        }'
            "        `$effectiveUninstallCompletionTimeoutMinutes = if (`$useReviewedExactUninstall) { $reviewedExactUninstallTimeoutMinutes } else { $uninstallCompletionTimeoutMinutes }"
            '        $uninstallDeadline = [DateTime]::UtcNow.AddMinutes($effectiveUninstallCompletionTimeoutMinutes)'
            $reviewedUninstallWindowAutomationLines
            '        $uninstallProcessExitLogged = $false'
            '        $nextUninstallProgressLog = [DateTime]::UtcNow'
            '        do {'
            ('            $remainingApplications = @(Get-ADTApplication -FilterScript { $_.PSChildName -eq $registeredUninstallRegistryKey' + $uninstallScopeFilter + ' })')
            '            if ($remainingApplications.Count -eq 0) { break }'
            '            $uninstallProcessExited = $false'
            '            try { $uninstallProcessExited = $uninstallHandle.Task.IsCompleted } catch { }'
            '            if ($uninstallProcessExited -and -not $uninstallProcessExitLogged) {'
            '                $uninstallProcessExitLogged = $true'
            '                Write-ADTLogEntry -Message "The vendor uninstall parent process exited; continuing to wait for exact registration [$registeredUninstallRegistryKey] because a child process may still be working." -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
            '                if ($setupRoot -and $setupRetries -lt 6) {'
            '                    try {'
            '                        if ($uninstallHandle.Task.GetAwaiter().GetResult().ExitCode -eq 60) {'
            '                            $setupRetryAt = [DateTime]::UtcNow.AddSeconds(15)'
            '                        }'
            '                    } catch { }'
            '                }'
            '            }'
            '            if ([DateTime]::UtcNow -ge $uninstallDeadline) { break }'
            '            if ($setupRetryAt -and [DateTime]::UtcNow -ge $setupRetryAt -and $remainingApplications.Count -eq 1) {'
            '                # Use this poll''s exact, scope-filtered registration. Only the version may change.'
            '                $retryApplication = $remainingApplications[0]'
            '                $retryProperty = if ([string]::IsNullOrWhiteSpace($retryApplication.QuietUninstallStringFilePath)) { ''UninstallString'' } else { ''QuietUninstallString'' }'
            '                $retryFile = [string]$retryApplication."$($retryProperty)FilePath"'
            '                $retryArguments = @($retryApplication."$($retryProperty)ArgumentList")'
            '                if ($retryFile -match $setupPattern -and $setupRoot.Equals($Matches[1], [StringComparison]::OrdinalIgnoreCase) -and'
            '                    $retryArguments -contains ''--uninstall'' -and $retryArguments -notcontains ''--vivaldi'') {'
            '                    # Keep last-launch evidence intact if setup disappears during the update.'
            '                    $retry = @{}'
            '                    try {'
            '                        & {'
            '                            $registeredApplication = $retryApplication'
            '                            . $prepareVendorUninstall'
            '                            if (-not $isVivaldiUninstall) { $retry.Parameters = $uninstallProcessParameters }'
            '                        }'
            '                    } catch { }'
            '                    if ($retry.Parameters) {'
            '                        if ([DateTime]::UtcNow -ge $uninstallDeadline) { break }'
            '                        $setupRetries++'
            '                        Write-ADTLogEntry -Message "Retrying Chromium uninstall after setup contention (attempt $setupRetries of 6)." -Source ''Uninstall-ADTDeployment'''
            '                        $uninstallProcessParameters = $retry.Parameters'
            '                        $uninstallHandle = Start-ADTProcess @uninstallProcessParameters'
            '                        $registeredApplication = $retryApplication'
            '                        $registeredUninstallFile = $retryFile'
            '                        $uninstallProcessExitLogged = $false'
            '                        $setupRetryAt = $null'
            '                    }'
            '                }'
            '            }'
            '            if ([DateTime]::UtcNow -ge $nextUninstallProgressLog) {'
            '                Write-ADTLogEntry -Message "Waiting for vendor uninstall registration [$registeredUninstallRegistryKey] to be removed." -Source ''Uninstall-ADTDeployment'''
            '                $nextUninstallProgressLog = [DateTime]::UtcNow.AddSeconds(15)'
            '            }'
            '            Start-Sleep -Seconds 5'
            '        } while ($true)'
            '        $uninstallProcessExitCode = $null'
            '        try {'
            '            if ($uninstallHandle.Task.IsCompleted) {'
            '                $uninstallProcessExitCode = $uninstallHandle.Task.GetAwaiter().GetResult().ExitCode'
            '            }'
            '        } catch {'
            '            Write-ADTLogEntry -Message "The vendor uninstall task completed without a readable exit code: $_" -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
            '        }'
            '        if ($uninstallProcessExitCode -in @(1641, 3010)) {'
            '            $script:UninstallRebootExitCode = 3010'
            '            Write-ADTLogEntry -Message "The vendor uninstaller requested a reboot with exit code [$uninstallProcessExitCode]." -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
            '        } elseif ($null -ne $uninstallProcessExitCode -and $uninstallProcessExitCode -notin @(0, 1605, 1614)) {'
            '            Write-ADTLogEntry -Message "The vendor uninstall parent process exited with code [$uninstallProcessExitCode]; exact removal verification remains authoritative." -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
            '        }'
            '    }'
            '    $remainingApplications = @()'
            '    foreach ($verificationAttempt in 1..5) {'
            ('        $remainingApplications = @(Get-ADTApplication -FilterScript { $_.PSChildName -eq $registeredUninstallRegistryKey' + $uninstallScopeFilter + ' })')
            '        if ($remainingApplications.Count -eq 0) { break }'
            '        if ($verificationAttempt -lt 5) { Start-Sleep -Seconds 2 }'
            '    }'
            '    if ($remainingApplications.Count -gt 0 -and $uninstallProcessExitCode -in @(1641, 3010)) {'
            '        $script:UninstallRebootExitCode = 3010'
            '        Write-ADTLogEntry -Message "The vendor uninstaller returned reboot-required exit code [$uninstallProcessExitCode]; the exact registration remains pending reboot." -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
            '    } elseif ($remainingApplications.Count -gt 0) {'
            '        # Fixed-field advisory evidence only; exact removal verification still fails below.'
            '        $registeredTask = ''unknown'''
            '        $registeredExit = ''none'''
            '        $registeredExe = ''unknown'''
            '        $registeredProcs = ''unknown'''
            '        $registeredTemp = ''unknown'''
            '        try {'
            '            $registeredTask = [bool]$uninstallHandle.Task.IsCompleted'
            '            if ($registeredTask) {'
            '                $registeredExit = ''unknown'''
            '                $registeredExitNumber = 0'
            '                if ([int]::TryParse([string]$uninstallHandle.Task.GetAwaiter().GetResult().ExitCode, [ref]$registeredExitNumber)) {'
            '                    $registeredExit = $registeredExitNumber.ToString([Globalization.CultureInfo]::InvariantCulture)'
            '                }'
            '            }'
            '        } catch {}'
            '        try { $registeredExe = Test-Path -LiteralPath $registeredUninstallFile -PathType Leaf -ErrorAction Stop } catch {}'
            '        try {'
            '            $registeredRoot = [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables([string]$registeredApplication.InstallLocation)).TrimEnd([char[]]''\/'')'
            '            if ($registeredRoot -and $registeredRoot -ine [IO.Path]::GetPathRoot($registeredRoot).TrimEnd([char[]]''\/'')) {'
            '                $registeredPrefix = $registeredRoot + [IO.Path]::DirectorySeparatorChar'
            '                $registeredTempPrefix = [IO.Path]::GetTempPath().TrimEnd([char[]]''\/'') + [IO.Path]::DirectorySeparatorChar'
            '                $registeredProcesses = @(Get-CimInstance Win32_Process -OperationTimeoutSec 15 -ErrorAction Stop)'
            '                $registeredCount = @($registeredProcesses | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($registeredPrefix, [StringComparison]::OrdinalIgnoreCase) } | Select-Object -First 101).Count'
            '                $registeredProcs = if ($registeredCount -gt 100) { ''100+'' } else { [string]$registeredCount }'
            '                # Generic temp-copy presence is advisory, not attribution to this uninstaller.'
            '                $registeredTemp = [bool]@($registeredProcesses | Where-Object {'
            '                    $_.ExecutablePath -and $_.ExecutablePath.StartsWith($registeredTempPrefix, [StringComparison]::OrdinalIgnoreCase) -and'
            '                    ([IO.Path]::GetFileName($_.ExecutablePath) -like ''_iu*.tmp'' -or [IO.Path]::GetFileName($_.ExecutablePath) -like ''unins*.exe'')'
            '                }).Count'
            '            }'
            '        } catch {}'
            '        try { Write-ADTLogEntry -Message "Registered uninstall deadline: task=$registeredTask exit=$registeredExit exe=$registeredExe procs=$registeredProcs tmp=$registeredTemp" -Severity 3 -Source ''Uninstall-ADTDeployment'' } catch {}'
            '        throw "The vendor uninstall command did not remove registration [$registeredUninstallRegistryKey] before the completion deadline."'
            '    }'
        )
    }
} elseif ($useMsixUninstall) {
    if ($IsUserScope) {
        $lines += @(
            ''
            '    # Remove the MSIX/APPX registration for the current user only.'
            "    `$packageName = '$(ConvertTo-PSSingleQuotedContent $msixPackageName)'"
            '    Write-ADTLogEntry -Message "Removing user-scoped MSIX package: $packageName" -Severity ''Info'' -Source ''Uninstall-ADTDeployment'''
            '    try {'
            '        $packages = Get-AppxPackage -Name $packageName -ErrorAction SilentlyContinue'
            '        foreach ($pkg in @($packages)) {'
            '            Write-ADTLogEntry -Message "Removing current-user package: $($pkg.PackageFullName)" -Severity ''Info'' -Source ''Uninstall-ADTDeployment'''
            '            Remove-AppxPackage -Package $pkg.PackageFullName -ErrorAction Stop'
            '        }'
            '        $remainingPackages = @(Get-AppxPackage -Name $packageName -ErrorAction SilentlyContinue)'
            '        if ($remainingPackages.Count -gt 0) {'
            '            throw "User-scoped MSIX/APPX removal verification failed for exact package identity [$packageName]."'
            '        }'
            '        Write-ADTLogEntry -Message "User-scoped MSIX package removal completed" -Severity ''Success'' -Source ''Uninstall-ADTDeployment'''
            '    } catch {'
            '        Write-ADTLogEntry -Message "Failed to remove user-scoped MSIX package: $_" -Severity ''Error'' -Source ''Uninstall-ADTDeployment'''
            '        throw'
            '    }'
        )
    } else {
        $lines += @(
            ''
            '    # Remove the machine provision and all registered package instances.'
            "    `$packageName = '$(ConvertTo-PSSingleQuotedContent $msixPackageName)'"
            '    Write-ADTLogEntry -Message "Removing machine-scoped MSIX package: $packageName" -Severity ''Info'' -Source ''Uninstall-ADTDeployment'''
            '    try {'
            '        $provPackages = Get-AppxProvisionedPackage -Online | Where-Object { $_.DisplayName -eq $packageName }'
            '        foreach ($provPackage in @($provPackages)) {'
            '            Write-ADTLogEntry -Message "Removing provisioned package: $($provPackage.DisplayName)" -Severity ''Info'' -Source ''Uninstall-ADTDeployment'''
            '            Remove-AppxProvisionedPackage -Online -PackageName $provPackage.PackageName -ErrorAction Stop | Out-Null'
            '        }'
            '        $packages = Get-AppxPackage -Name $packageName -AllUsers -ErrorAction SilentlyContinue'
            '        foreach ($pkg in @($packages)) {'
            '            Write-ADTLogEntry -Message "Removing installed package: $($pkg.PackageFullName)" -Severity ''Info'' -Source ''Uninstall-ADTDeployment'''
            '            Remove-AppxPackage -Package $pkg.PackageFullName -AllUsers -ErrorAction Stop'
            '        }'
            '        $remainingProvPackages = @(Get-AppxProvisionedPackage -Online | Where-Object { $_.DisplayName -eq $packageName })'
            '        $remainingPackages = @(Get-AppxPackage -Name $packageName -AllUsers -ErrorAction SilentlyContinue)'
            '        if ($remainingProvPackages.Count -gt 0 -or $remainingPackages.Count -gt 0) {'
            '            throw "Machine-scoped MSIX/APPX removal verification failed for exact package identity [$packageName]."'
            '        }'
            '        Write-ADTLogEntry -Message "Machine-scoped MSIX package removal completed" -Severity ''Success'' -Source ''Uninstall-ADTDeployment'''
            '    } catch {'
            '        Write-ADTLogEntry -Message "Failed to remove machine-scoped MSIX package: $_" -Severity ''Error'' -Source ''Uninstall-ADTDeployment'''
            '        throw'
            '    }'
        )
    }
} elseif ($usePortableUninstall) {
    $lines += @(
        ''
        '    # Remove portable app folder'
        $portableInstallPathLine
        '    Write-ADTLogEntry -Message "Removing portable app folder: $installPath" -Severity ''Info'' -Source ''Uninstall-ADTDeployment'''
        '    try {'
        '        if (Test-Path $installPath) {'
        '            Remove-Item -Path $installPath -Recurse -Force -ErrorAction Stop'
        '            Write-ADTLogEntry -Message "Portable app folder removed successfully" -Severity ''Success'' -Source ''Uninstall-ADTDeployment'''
        '        } else {'
        '            Write-ADTLogEntry -Message "Portable app folder not found: $installPath" -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
        '        }'
        '    } catch {'
        '        Write-ADTLogEntry -Message "Failed to remove portable app folder: $_" -Severity ''Error'' -Source ''Uninstall-ADTDeployment'''
        '        throw'
        '    }'
    )
} else {
    $lines += @(
        ''
        '    # Execute uninstall command'
        "    `$uninstallCmd = '$uninstallCmdSingleQuoteEscaped'"
        ''
        '    # Check if this is an MSI uninstall (contains product code GUID)'
        '    if ($uninstallCmd -match ''\{[A-Fa-f0-9]{8}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{4}-[A-Fa-f0-9]{12}\}'') {'
        '        $productCode = $Matches[0]'
        '        Write-ADTLogEntry -Message "Detected MSI product code: $productCode - using Start-ADTMsiProcess" -Severity ''Info'' -Source ''Uninstall-ADTDeployment'''
        '        $msiUninstallResult = Start-ADTMsiProcess -Action ''Uninstall'' -ProductCode $productCode -SuccessExitCodes @(0, 1605, 1614) -RebootExitCodes @(1641, 3010) -PassThru'
        '        if ($msiUninstallResult.ExitCode -in @(1641, 3010)) { $script:UninstallRebootExitCode = $msiUninstallResult.ExitCode }'
        '    } else {'
        '        # EXE-based uninstaller - parse and execute with timeout'
        '        if ($uninstallCmd -match ''^"([^"]+)"(.*)$'') {'
        '            $uninstallExe = $Matches[1]'
        '            $uninstallArgs = $Matches[2].Trim()'
        '        } elseif ($uninstallCmd -match ''^([^\s]+)(.*)$'') {'
        '            $uninstallExe = $Matches[1]'
        '            $uninstallArgs = $Matches[2].Trim()'
        '        } else {'
        '            $uninstallExe = $uninstallCmd'
        '            $uninstallArgs = ""'
        '        }'
        ''
        '        # PSADT v4 requires fully qualified paths - resolve common executables'
        '        if (-not [System.IO.Path]::IsPathRooted($uninstallExe)) {'
        '            $resolved = Get-Command $uninstallExe -ErrorAction SilentlyContinue | Select-Object -First 1'
        '            if ($resolved) { $uninstallExe = $resolved.Source }'
        '        }'
        ''
        '        Write-ADTLogEntry -Message "Executing EXE uninstall: $uninstallExe $uninstallArgs" -Severity ''Info'' -Source ''Uninstall-ADTDeployment'''
        '        Start-ADTProcess -FilePath $uninstallExe -ArgumentList $uninstallArgs -WindowStyle Hidden -WaitForMsiExec -Timeout (New-TimeSpan -Minutes 15) -TimeoutAction Stop -SuccessExitCodes @(0, 1605, 1614, 3010, 1641)'
        '    }'
    )
}

# Additional post-uninstall commands (issue #118) - run after the app is uninstalled,
# before the detection marker is removed.
if ($postUninstallCommands.Count -gt 0) {
    Write-Host "Adding $($postUninstallCommands.Count) custom post-uninstall command(s) from PSADT config"
    $lines += @(
        ''
        '    ## Custom post-uninstall commands (user-specified)'
    )
    foreach ($postCmd in $postUninstallCommands) {
        $postCmdEscaped = ConvertTo-PSSingleQuotedContent $postCmd
        $lines += @(
            "    Write-ADTLogEntry -Message 'Executing post-uninstall command: $postCmdEscaped' -Severity 'Info' -Source 'Uninstall-ADTDeployment'"
            "    Start-ADTProcess -FilePath `"`$env:SystemRoot\System32\cmd.exe`" -ArgumentList '/c $postCmdEscaped' -WorkingDirectory `$adtSession.DirFiles -WindowStyle Hidden"
        )
    }
}

if ($postUninstallPowerShell) {
    $lines += @(Get-PostPowerShellHookLines -Text $postUninstallPowerShell -Phase 'Uninstall')
    if ($restartRequired) {
        $lines += @(
            '    $sessionExitCode = $adtSession.GetExitCode()'
            "    if ($sessionFailed) {"
            '        $script:UninstallRebootExitCode = $null'
            '    }'
        )
    }
}

# Add registry marker removal - scope-aware cleanup
if ($IsUserScope) {
    # User-scope: enumerate all user hives to remove marker (handles SYSTEM context)
    $lines += @(
        ''
        '    # Remove IntuneGet detection marker from all user registry hives'
        '    try {'
        '        Invoke-ADTAllUsersRegistryAction -ScriptBlock {'
        "            Remove-ADTRegistryKey -LiteralPath 'HKCU\$registryMarkerPathEscaped\$sanitizedWingetIdEscaped' -SID `$_.SID -Recurse -ErrorAction SilentlyContinue"
        '        }'
        '        Write-ADTLogEntry -Message "IntuneGet detection marker cleanup completed across all user hives" -Severity ''Success'' -Source ''Uninstall-ADTDeployment'''
        '    } catch {'
        '        Write-ADTLogEntry -Message "Warning: Could not enumerate user hives for marker cleanup: $_" -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
        '    }'
        ''
        '    # Also remove from current HKCU context (fallback for user-context uninstall)'
        '    try {'
        "        `$regPathHKCU = 'HKCU\$registryMarkerPathEscaped\$sanitizedWingetIdEscaped'"
        '        if (Test-Path -LiteralPath ''Registry::HKEY_CURRENT_USER\' + $registryMarkerPathEscaped + '\' + $sanitizedWingetIdEscaped + ''' -PathType Container) {'
        '            Remove-ADTRegistryKey -LiteralPath $regPathHKCU -Recurse'
        '        }'
        '    } catch { }'
    )
} else {
    # Machine-scope: marker is only in HKLM
    $lines += @(
        ''
        '    # Remove IntuneGet detection marker from HKLM'
        '    try {'
        "        `$regPathHKLM = 'HKLM\$registryMarkerPathEscaped\$sanitizedWingetIdEscaped'"
        '        if (Test-Path -LiteralPath ''Registry::HKEY_LOCAL_MACHINE\' + $registryMarkerPathEscaped + '\' + $sanitizedWingetIdEscaped + ''' -PathType Container) {'
        '            Remove-ADTRegistryKey -LiteralPath $regPathHKLM -Recurse'
        '            Write-ADTLogEntry -Message "IntuneGet detection marker removed from HKLM" -Severity ''Success'' -Source ''Uninstall-ADTDeployment'''
        '        }'
        '    } catch {'
        '        Write-ADTLogEntry -Message "Warning: Could not remove detection marker: $_" -Severity ''Warning'' -Source ''Uninstall-ADTDeployment'''
        '    }'
    )
}

# Add post-uninstall prompts
if ($postUninstallPromptCalls) {
    $lines += $postUninstallPromptCalls
}

$lines += @(
    '}'
)

$lines += @(
    ''
    'function Repair-ADTDeployment'
    '{'
    '    [CmdletBinding()]'
    '    param ()'
    ''
    '    Write-ADTLogEntry -Message "Repair operation is not implemented for this package" -Severity ''Warning'' -Source ''Repair-ADTDeployment'''
    '    Write-ADTLogEntry -Message "To repair, please uninstall and reinstall the application" -Severity ''Info'' -Source ''Repair-ADTDeployment'''
    '}'
    ''
    '##================================================'
    '## MARK: Initialization'
    '##================================================'
    ''
    '$ErrorActionPreference = [System.Management.Automation.ActionPreference]::Stop'
    '$ProgressPreference = [System.Management.Automation.ActionPreference]::SilentlyContinue'
    '$script:InstallRebootExitCode = $null'
    '$script:UninstallRebootExitCode = $null'
    '$script:DependencyRebootExitCode = $null'
    'Set-StrictMode -Version 1'
    ''
    'try'
    '{'
    '    if (Test-Path -LiteralPath "$PSScriptRoot\PSAppDeployToolkit\PSAppDeployToolkit.psd1" -PathType Leaf)'
    '    {'
    '        Get-ChildItem -LiteralPath "$PSScriptRoot\PSAppDeployToolkit" -Recurse -File | Unblock-File -ErrorAction Ignore'
    "        Import-Module -FullyQualifiedName @{ ModuleName = `"`$PSScriptRoot\PSAppDeployToolkit\PSAppDeployToolkit.psd1`"; Guid = '8c3c366b-8606-4576-9f2d-4051144f7ca2'; ModuleVersion = '$psadtVersion' } -Force"
    '    }'
    '    else'
    '    {'
    "        Import-Module -FullyQualifiedName @{ ModuleName = 'PSAppDeployToolkit'; Guid = '8c3c366b-8606-4576-9f2d-4051144f7ca2'; ModuleVersion = '$psadtVersion' } -Force"
    '    }'
    ''
    '    # Verify module loaded successfully'
    '    if (-not (Get-Module -Name PSAppDeployToolkit)) {'
    '        throw "Failed to import PSAppDeployToolkit module"'
    '    }'
    ''
    '    $iadtParams = Get-ADTBoundParametersAndDefaultValues -Invocation $MyInvocation'
    '    $adtSession = Remove-ADTHashtableNullOrEmptyValues -Hashtable $adtSession'
    '    $adtSession = Open-ADTSession @adtSession @iadtParams -PassThru'
    '}'
    'catch'
    '{'
    '    $initializationError = Out-String -InputObject $_ -Width ([System.Int32]::MaxValue)'
    "    `$bootstrapLogRoot = `"$(if ($IsUserScope) { '$env:LOCALAPPDATA\IntuneGet\Logs' } else { '$env:WINDIR\Logs\Software' })`""
    '    try'
    '    {'
    '        $null = New-Item -Path $bootstrapLogRoot -ItemType Directory -Force -ErrorAction Stop'
    '        Set-Content -LiteralPath (Join-Path $bootstrapLogRoot ''IntuneGet-PSADT-Bootstrap.log'') -Value $initializationError -Encoding UTF8 -Force -ErrorAction Stop'
    '    }'
    '    catch { }'
    '    $Host.UI.WriteErrorLine($initializationError)'
    '    exit 60008'
    '}'
    ''
    '##================================================'
    '## MARK: Invocation'
    '##================================================'
    ''
    'try'
    '{'
    '    & "$($adtSession.DeploymentType)-ADTDeployment"'
    if (-not $restartRequired) {
        # An explicit reboot overrides even a stored failure in PSADT 4.1.8.
        '    $sessionExitCode = $adtSession.GetExitCode()'
        "    if ($sessionFailed) {"
        '        Close-ADTSession'
        '    } elseif ($script:InstallRebootExitCode) {'
    } else {
        '    if ($script:InstallRebootExitCode) {'
    }
    '        Close-ADTSession -ExitCode $script:InstallRebootExitCode'
    '    } elseif ($script:UninstallRebootExitCode) {'
    '        Close-ADTSession -ExitCode $script:UninstallRebootExitCode'
    '    } elseif ($script:DependencyRebootExitCode) {'
    '        Close-ADTSession -ExitCode 3010'
    '    } else {'
    '        Close-ADTSession'
    '    }'
    '}'
    'catch'
    '{'
    '    Write-ADTLogEntry -Message "An error occurred: $(Resolve-ADTErrorRecord -ErrorRecord $_)" -Severity ''Error'' -Source ''Main'''
    # PSADT 4.1.8 ignores an explicit 60001 when any nonzero code is stored.
    # Replace only success/reboot codes, preserving installer errors and retries.
    '    $sessionExitCode = $adtSession.GetExitCode()'
    "    if (-not ($sessionFailed)) {"
    '        $adtSession.SetExitCode(60001)'
    '    }'
    '    Close-ADTSession -ExitCode 60001'
    '}'
)

$scriptContent = $lines -join "`r`n"
# Invoke-AppDeployToolkit.exe can host Windows PowerShell, which treats a UTF-8
# script without a BOM as the active ANSI code page. Preserve non-ASCII catalog
# identities so registry capture, detection, and uninstall compare the exact
# vendor display name that was embedded at package creation time.
$deploymentScriptPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath(
    (Join-Path $packageDir 'Invoke-AppDeployToolkit.ps1')
)
[System.IO.File]::WriteAllText(
    $deploymentScriptPath,
    $scriptContent,
    [System.Text.UTF8Encoding]::new($true)
)
Write-Host "Generated PSADT v4 deployment script"
