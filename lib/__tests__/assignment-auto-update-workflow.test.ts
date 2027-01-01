import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
function workflowStep(name: string) {
  const workflow = parse(readFileSync('.github/workflows-reference/package-intunewin.yml','utf8'));
  const steps = Object.values(workflow.jobs).flatMap((job: unknown) => (job as {steps?: {name?:string;run?:string}[]}).steps ?? []);
  return steps.find(step => step.name === name)!.run!;
}

function project(assignments: unknown[]) {
  const source = workflowStep('Apply assignments');
  const begin = source.indexOf('if ($hasExplicitAssignments) {');
  const end = source.indexOf('} elseif ($carryOver -and $hasSourceApp)', begin);
  expect(begin).toBeGreaterThan(-1); expect(end).toBeGreaterThan(begin);
  const input = Buffer.from(JSON.stringify(assignments)).toString('base64');
  const script = '$assignmentsJson = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("' + input + '"))\n$hasExplicitAssignments=$true\n$graphAssignments=@()\n' + source.slice(begin,end) + '}\nConvertTo-Json -Depth 12 -InputObject @($graphAssignments)';
  const result = spawnSync('pwsh',['-NoProfile','-NonInteractive','-Command',script],{encoding:'utf8',env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP,REQUIREMENT_RULES:'[]'}});
  expect(result.status,result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}
describe('hosted assignment conversion',()=>{
  it('emits opt in only for an actual boolean on an Available include assignment',()=>{
    const rows=project([
      {type:'allUsers',intent:'available',autoUpdateSupersededApps:true},
      {type:'allUsers',intent:'available',autoUpdateSupersededApps:'true'},
      {type:'allUsers',intent:'available'},
      {type:'allDevices',intent:'required',autoUpdateSupersededApps:true},
      {type:'exclusionGroup',groupId:'fake-group',intent:'available',autoUpdateSupersededApps:true},
    ]);
    expect(rows[0].settings.autoUpdateSettings).toEqual({'@odata.type':'#microsoft.graph.win32LobAppAutoUpdateSettings',autoUpdateSupersededAppsState:'enabled'});
    expect(rows[1].settings).not.toHaveProperty('autoUpdateSettings');
    expect(rows[2].settings).not.toHaveProperty('autoUpdateSettings');
    expect(rows[3].settings).not.toHaveProperty('autoUpdateSettings');
    expect(rows[4]).not.toHaveProperty('settings');
  });
});

// The web repo's CI runs without the hosted workflows checkout. Exercise the
// same source-edit and uncertain-write cases on the self-hosted template.
function checkTemplateStep(name: string, start: string, setup: string, verify: string) {
  const source = workflowStep(name);
  const begin = source.indexOf(start);
  expect(begin).toBeGreaterThan(-1);
  const script = `
    $ErrorActionPreference = 'Stop'
    $env:GITHUB_ENV = [IO.Path]::GetTempFileName()
    $env:INTUNE_APP_ID = 'new'
    function Send-Callback { return @{success=$true} }
    function Assert-ActivePackagingJob {}
    function Start-Sleep {}
    try {
      ${setup}
      & { ${source.slice(begin).replaceAll('exit 0', 'return')} }
      $warnings = [IO.File]::ReadAllText($env:GITHUB_ENV)
      ${verify}
    } finally { Remove-Item -LiteralPath $env:GITHUB_ENV }
  `;
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP },
  });
  expect(result.status, result.stderr || result.error?.message).toBe(0);
}

it.each(['[]', '[{"type":"allDevices","intent":"required"}]'])('preserves new source settings for assignments %s', assignments => {
  const template = readFileSync('.github/workflows-reference/package-intunewin.yml', 'utf8');
  const begin = template.indexOf('function Test-ActivatedJobApp {');
  const end = template.indexOf("\n          '@", begin);
  expect(begin).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(begin);
  checkTemplateStep('Apply assignments', '$assignmentsJson =', `
    ${template.slice(begin, end)}
    $env:JOB_ID = 'fixture'
    $env:INTUNE_ACTIVATED_VERSION = '1'
    $env:ASSIGNMENTS = '${assignments}'
    $env:CARRY_OVER_ASSIGNMENTS = $env:REMOVE_ASSIGNMENTS_FROM_PREVIOUS_APP = 'true'
    $env:SOURCE_INTUNE_APP_ID = 'old'
    $script:events = @()
    function Invoke-GraphRequest($Uri, $Method, $Body) {
      if ($Uri.EndsWith('/new')) {
        $script:events += 'verify-publication'
        return @{id='new';notes='IntuneGet deployment job: fixture';committedContentVersion='1'}
      }
      $app = $Uri.Split('/')[-2]
      $script:events += "$Method-$app"
      if ($Method -eq 'POST') { return }
      $settings = if ($app -eq 'new' -and $env:ASSIGNMENTS -ne '[]') {
        @{notifications='showAll';deliveryOptimizationPriority='notConfigured'}
      } else { @{notifications='hideAll'} }
      if ($app -eq 'old' -and 'POST-new' -in $script:events) {
        $settings.restartSettings = @{gracePeriodInMinutes=60}
      }
      return @{value=@(@{intent='required';target=@{'@odata.type'='#microsoft.graph.allDevicesAssignmentTarget'};settings=$settings})}
    }
  `, `
    if (($script:events -join ' ') -ne 'GET-old POST-new GET-new verify-publication GET-old' -or $warnings -notmatch 'ASSIGN_WARNING') {
      throw "Unexpected source recheck: $script:events"
    }
  `);
});

it.each(['', 'wrong-app'])('skips all ESP calls without assignment evidence for this app (%s)', verified => {
  checkTemplateStep('Apply ESP profiles', 'function Assert-EspProfile', `
    $env:VERIFIED_REQUIRED_APP = '${verified}'
    $espJson = '[{"id":"profile","displayName":"Test"}]'
    $script:calls = 0
    function Set-EspLease { $script:calls++ }
    function Invoke-GraphRequest { $script:calls++ }
  `, `
    if ($script:calls -or $warnings -notmatch 'ESP_WARNING') { throw 'Expected no ESP calls and a warning' }
  `);
});

it('keeps the ESP lease when verification returns a scalar instead of the membership list', () => {
  checkTemplateStep('Apply ESP profiles', 'function Assert-EspProfile', `
    $env:VERIFIED_REQUIRED_APP = 'new'
    $espJson = '[{"id":"profile","displayName":"Test"}]'
    $script:events = @()
    function Set-EspLease($ProfileId, $Holder, $Release) {
      $script:events += $(if ($Release) { 'release' } else { 'acquire' })
      return $true
    }
    function Invoke-GraphRequest($Uri, $Method) {
      if ($Uri -like '*/mobileApps/new/assignments' -and $Method -eq 'GET') {
        $script:events += 'assignments'
        return @{value=@(@{intent='required';target=@{'@odata.type'='#microsoft.graph.allDevicesAssignmentTarget'}})}
      }
      $script:events += $Method
      if ($Method -eq 'PATCH') { return }
      if ('PATCH' -in $script:events) { return [pscustomobject]@{id='profile';selectedMobileAppIds='new'} }
      return [pscustomobject]@{id='profile';selectedMobileAppIds=@()}
    }
  `, `
    if (($script:events -join ' ') -ne 'assignments acquire GET PATCH GET' -or $warnings -notmatch 'ESP_WARNING') {
      throw "Unexpected ESP verification: $script:events"
    }
  `);
});
