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
const upload = section('$errorMsg = $_.Exception.Message', '      - name: Apply assignments');
const classify = upload.slice(upload.lastIndexOf('$errorMsg = $_.Exception.Message'), upload.lastIndexOf('# Log full error details'));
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

function run(body: string, message: string, status: number) {
  const script = `
$ErrorActionPreference = 'Stop'
$script:requests = $script:refreshes = $script:sleeps = 0
function Get-GraphToken { param([switch]$Force) if ($Force) { $script:refreshes++ } }
function Start-Sleep { param($Seconds) $script:sleeps++ }
function Write-Host {}
function Invoke-RestMethod {
  $script:requests++
  $e = [Exception]::new($env:EXCEPTION_MESSAGE)
  $e | Add-Member Response ([pscustomobject]@{ StatusCode = [int]$env:STATUS_CODE })
  $record = [Management.Automation.ErrorRecord]::new($e, 'Graph', 'InvalidOperation', $null)
  $record.ErrorDetails = [Management.Automation.ErrorDetails]::new($env:GRAPH_BODY)
  throw $record
}
function Send-ErrorCallback { param($Stage, $Category, $Code, $Message, $Details) $script:callback = $Code }
${request}
try {
  Invoke-GraphRequest -Uri 'https://example.invalid/app'
} catch {
  ${classify}
  ${callbacks}
}
@{ requests = $requests; refreshes = $refreshes; sleeps = $sleeps; callback = $callback } | ConvertTo-Json -Compress
`;
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 120000,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      GRAPH_BODY: body, EXCEPTION_MESSAGE: message, STATUS_CODE: String(status),
    },
  });
  if (result.error) throw result.error;
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

it.each(cases)('%s', (_name, body, message, status, callback) => {
  expect(run(body, message, status)).toEqual({
    requests: status === 401 ? 4 : 1,
    refreshes: callback === unauthorized ? 3 : 0,
    sleeps: callback === transient ? 3 : 0,
    callback,
  });
});
