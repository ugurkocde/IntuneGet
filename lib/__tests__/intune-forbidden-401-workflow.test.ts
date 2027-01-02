import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const workflow = readFileSync('.github/workflows-reference/package-intunewin.yml', 'utf8');
function section(first: string, last: string) {
  const start = workflow.indexOf(first);
  const end = workflow.indexOf(last, start);
  if (start < 0 || end <= start) throw new Error('Missing workflow section ' + first);
  return workflow.slice(start, end);
}
const request = section('function Invoke-GraphRequest {', "\n          '@");
const upload = section('      - name: Upload to Intune', '      - name: Apply assignments');
const classificationEnd = upload.lastIndexOf('Write-Host "::error::Upload step failed"');
// Cleanup can report a later approval error. Exercise the original upload classification.
const classificationStart = upload.lastIndexOf('$errorMsg = $_.Exception.Message', classificationEnd);
if (classificationStart < 0 || classificationEnd <= classificationStart) throw new Error('Missing upload error classification');
const classify = upload.slice(classificationStart, classificationEnd);
const callbacks = upload.slice(upload.lastIndexOf('# Only send error callback'), upload.lastIndexOf('throw'));

const escaped = String.raw`{"error":{"code":"UnknownError","message":"{\u0022ErrorCode\u0022:\u0022Forbidden\u0022,\u0022Message\u0022:\u0022{\\r\\n  \\\u0022_version\\\u0022: 3, ...}\u0022}"}}`;
const english = 'Response status code does not indicate success: 401 (Unauthorized).';
const german = 'Der Antwortstatuscode gibt keinen Erfolg an: 401 (Unauthorized).';
const transient = 'INTUNE_SERVICE_TRANSIENT';
const unauthorized = 'INTUNE_UNAUTHORIZED';
const cases: [string, string, string, number, string][] = [
  ['Unicode escapes, English', escaped, english, 401, transient],
  ['Unicode escapes, German', escaped, german, 401, transient],
  ['plain quotes', '{"ErrorCode": "Forbidden"}', english, 401, transient],
  ['backslash quotes', String.raw`{"message":"{\"ErrorCode\":\"Forbidden\"}"}`, english, 401, transient],
  ['expired token', '{"error":{"code":"InvalidAuthenticationToken"}}', english, 401, unauthorized],
  ['empty body', '', english, 401, unauthorized],
  ['unrelated Forbidden', '{"Message":"Forbidden"}', english, 401, unauthorized],
  ['permission denied', escaped, '403 (Forbidden)', 403, 'INTUNE_FORBIDDEN'],
];

function run(body: string, message: string, status: number, mode = '') {
  const script = `
$ErrorActionPreference = 'Stop'
$script:requests = $script:sleeps = 0
$script:refreshes = @()
$script:token = 'cached'
$script:callback = $null
function Get-GraphToken {
  param([switch]$Force)
  if ($Force) {
    $script:refreshes += $script:requests
    if ($env:MODE -eq 'fail') { throw 'refresh failed' }
    $script:token = 'fresh'
  }
  $script:token
}
function Start-Sleep { param($Seconds) $script:sleeps++ }
function Write-Host {}
function Write-Warning {}
function Invoke-RestMethod {
  param($Headers)
  $script:requests++
  if ($env:MODE -eq 'recover' -and $script:requests -eq 4 -and $Headers.Authorization -eq 'Bearer fresh') { return 'ok' }
  $e = [Exception]::new($env:EXCEPTION_MESSAGE)
  $e | Add-Member Response ([pscustomobject]@{ StatusCode = [int]$env:STATUS_CODE })
  $record = [Management.Automation.ErrorRecord]::new($e, 'Graph', 'InvalidOperation', $null)
  $record.ErrorDetails = [Management.Automation.ErrorDetails]::new($env:GRAPH_BODY)
  throw $record
}
function Send-ErrorCallback { param($Stage, $Category, $Code, $Message, $Details) $script:callback = $Code }
${request}
try {
  $response = Invoke-GraphRequest -Uri 'https://example.invalid/app'
} catch {
  if ($env:MODE -eq 'fail' -and $_.ErrorDetails.Message -ne $env:GRAPH_BODY) { throw }
  ${classify}
  ${callbacks}
}
@{ response = $response; requests = $requests; refreshes = $refreshes; sleeps = $sleeps; callback = $callback } | ConvertTo-Json -Compress
`;
  return runPowerShell(script, { MODE: mode, GRAPH_BODY: body, EXCEPTION_MESSAGE: message, STATUS_CODE: String(status) });
}

function runPowerShell(script: string, env: Record<string, string>) {
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      ...env,
    },
  });
  if (result.error) throw result.error;
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

it.each(cases)('%s', { timeout: 60_000 }, (_name, body, message, status, callback) => {
  expect(run(body, message, status)).toEqual({
    requests: status === 401 ? 4 : 1,
    response: null,
    refreshes: callback === unauthorized ? [1, 2, 3] : callback === transient ? [3] : [],
    sleeps: callback === transient ? 3 : 0,
    callback,
  });
});

it('succeeds on the last retry with the refreshed token', { timeout: 60_000 }, () => {
  expect(run(escaped, english, 401, 'recover')).toEqual({
    requests: 4, refreshes: [3], sleeps: 3, response: 'ok', callback: null,
  });
});

it('preserves the Graph error and callback when refresh fails', { timeout: 60_000 }, () => {
  expect(run(escaped, english, 401, 'fail')).toEqual({
    requests: 4, refreshes: [3], sleeps: 3, response: null, callback: transient,
  });
});

const create = section('function New-IntuneAppForJob {', 'if (-not $sameApp) {');

function runCreate(firstStatus: number) {
  return runPowerShell(`
$ErrorActionPreference = 'Stop'
$script:createCalls = $script:posts = $script:reconciles = 0
function Write-Host {}
function Write-Warning {}
function Start-Sleep {}
function Get-GraphToken { 'stub' }
${request.replace('function Invoke-GraphRequest', 'function Invoke-RealRequest')}
function Invoke-GraphRequest {
  if ($args -contains 'POST') { $script:createCalls++ }
  Invoke-RealRequest @args
}
function Invoke-RestMethod {
  param($Method)
  if ($Method -ne 'POST') {
    if (!$script:posts) { return @{ value = @() } }
    $script:reconciles++
    return @{ value = @(@{ id = 'recovered'; notes = "IntuneGet deployment job: $env:JOB_ID" }) }
  }
  $script:posts++
  $status = if ($script:posts -eq 1) { [int]$env:FIRST_STATUS } else { 401 }
  $script:lastError = [Exception]::new("HTTP $status")
  $lastError | Add-Member Response ([pscustomobject]@{ StatusCode = $status })
  $record = [Management.Automation.ErrorRecord]::new($lastError, 'Graph', 'InvalidOperation', $null)
  $record.ErrorDetails = [Management.Automation.ErrorDetails]::new($env:GRAPH_BODY)
  throw $record
}
$intuneDisplayName = 'Test app'
$appBody = '{}'
${create}
try {
  $result = New-IntuneAppForJob
} catch {
  $original = [object]::ReferenceEquals($_.Exception, $lastError)
  $thrown = $_.Exception.Response.StatusCode
}
@{ createCalls = $createCalls; posts = $posts; reconciles = $reconciles; appId = $result.id
   original = $original; thrown = $thrown } | ConvertTo-Json -Compress
`, { FIRST_STATUS: String(firstStatus), GRAPH_BODY: escaped, JOB_ID: 'test-job' });
}

it('skips reconciliation after only 401 responses and rethrows the create error', { timeout: 60_000 }, () => {
  expect(runCreate(401)).toEqual({
    createCalls: 1, posts: 4, reconciles: 0, appId: null, original: true, thrown: 401,
  });
});

it('recovers the app by job marker after a 429 followed by 401 responses', { timeout: 60_000 }, () => {
  expect(runCreate(429)).toEqual({
    createCalls: 1, posts: 4, reconciles: 1, appId: 'recovered', original: null, thrown: null,
  });
});

it('keeps approval details out of stdout and stderr when the upload fails', { timeout: 60_000 }, () => {
  const start = upload.indexOf('          } catch {', upload.indexOf('SUCCESS: Package deployed to Intune'));
  expect(start).toBeGreaterThan(0);
  const approvalId = '49ab561b-2a63-4d08-990d-c16b66c73ec4';
  const script = `
$ErrorActionPreference = 'Stop'
function Send-ErrorCallback($Category, $Code, $Details, $Message) {
  if ($Category -ne 'approval' -or $Code -ne 'INTUNE_APPROVAL_REQUIRED' -or
      $Details.approvalRequestId -cne $env:APPROVAL_ID -or !$Message.Contains($env:APPROVAL_ID)) {
    throw 'Missing approval details'
  }
  Write-Host 'Private callback verified'
}
try {
  $errorRecord = [Management.Automation.ErrorRecord]::new(
    [Exception]::new("Approval Required $env:APPROVAL_ID"), 'Graph', 'InvalidOperation', $null)
  $errorRecord.ErrorDetails = [Management.Automation.ErrorDetails]::new("x-msft-approval-code: $env:APPROVAL_ID")
  throw $errorRecord
${upload.slice(start)}`;
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 60_000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, APPROVAL_ID: approvalId },
  });
  if (result.error) throw result.error;
  expect(result.status).toBe(1);
  expect(result.stdout).toContain('Private callback verified');
  expect(result.stdout + result.stderr).not.toContain(approvalId);
  expect(result.stderr).toContain('Intune approval required');
});

for (const mode of ['bad request', 'activation pending', 'cleanup failed']) {
  it(`keeps Graph diagnostics private on ${mode}`, { timeout: 60_000 }, () => {
    const start = upload.indexOf('          } catch {', upload.indexOf('SUCCESS: Package deployed to Intune'));
    expect(start).toBeGreaterThan(0);
    const marker = 'private-graph-body-42';
    const script = `
$ErrorActionPreference = 'Stop'
$activationPending = $env:MODE -eq 'activation pending'
$appId = if ($env:MODE -ne 'bad request') { 'new-app' }
function Remove-UncommittedJobApp { throw "cleanup: $env:MARKER" }
function Send-ErrorCallback($Code, $Details, $Message) {
  if ($activationPending) {
    if ($Code -ne 'WORKFLOW_RESULT_UNKNOWN' -or $Details.intuneResourceState -ne 'activation_unconfirmed') {
      throw 'Missing activation guard'
    }
  } elseif ($Code -ne 'INTUNE_BAD_REQUEST' -or $Details.statusCode -ne 400 -or
      !$Details.errorDetail.Contains($env:MARKER) -or !$Message.Contains($env:MARKER)) {
    throw 'Missing Graph details'
  }
  Write-Host 'Private callback verified'
}
try {
  $failure = [Exception]::new("Bad request: $env:MARKER")
  $failure | Add-Member Response ([pscustomobject]@{ StatusCode = 400 })
  $failure.Data['CreateRefused'] = $true
  $record = [Management.Automation.ErrorRecord]::new($failure, 'Graph', 'InvalidOperation', $null)
  $record.ErrorDetails = [Management.Automation.ErrorDetails]::new("body: $env:MARKER")
  throw $record
${upload.slice(start)}`;
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MARKER: marker, MODE: mode },
    });
    if (result.error) throw result.error;
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Private callback verified');
    expect(result.stdout + result.stderr).not.toContain(marker);
    expect(result.stderr).toContain('Intune upload failed');
  });
}
