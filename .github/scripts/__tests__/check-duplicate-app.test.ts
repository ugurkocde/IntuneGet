import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { lookupCatalogDescription } from '@/lib/catalog-description';
import { buildIntuneAppDescription } from '@/lib/intune-description';

const { getAppDescriptionMock } = vi.hoisted(() => ({ getAppDescriptionMock: vi.fn() }));
vi.mock('@/lib/catalog', () => ({
  getCatalogSource: () => ({ getAppDescription: getAppDescriptionMock }),
}));

const script = fileURLToPath(new URL('../Check-DuplicateApp.ps1', import.meta.url));
// The script dot-sources "$env:GITHUB_WORKSPACE\<helper>.ps1", a Windows runner path.
const runnable = process.platform === 'win32'
  && spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { timeout: 10000 }).status === 0;

const SYSTEM_ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|SystemRoot|WINDIR|TEMP|TMP|PATHEXT|ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|PSModulePath)$/i.test(key)));

const STUBS: Record<string, string> = {
  'Send-Callback.ps1': 'function Send-Callback { param($Body, $CallbackUrl, $CallbackSecret, $MaxRetries) $Body | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $env:GITHUB_WORKSPACE "callback.json"); $true }',
  'Get-GraphToken.ps1': '',
  'Invoke-GraphRequest.ps1': `function Invoke-GraphRequest {
  param([string]$Uri, [int]$MaxRetries)
  $fx = Get-Content (Join-Path $env:GITHUB_WORKSPACE 'fixtures.json') -Raw | ConvertFrom-Json
  if ($Uri -match '/mobileApps/([^?/]+)$') { return $fx.details.($Matches[1]) }
  return $fx.list
}`,
};

/** Runs the real hosted guard against one existing same-name app. */
function runGuard(existingDescription: string, wingetId: string) {
  const workspace = mkdtempSync(join(tmpdir(), 'check-duplicate-'));
  try {
    for (const [name, body] of Object.entries(STUBS)) writeFileSync(join(workspace, name), body);
    writeFileSync(join(workspace, 'fixtures.json'), JSON.stringify({
      list: { value: [{ id: 'existing-app', displayName: 'Same Name', description: existingDescription }] },
      details: {
        'existing-app': {
          id: 'existing-app',
          '@odata.type': '#microsoft.graph.win32LobApp',
          publishingState: 'published',
          committedContentVersion: '1',
          displayVersion: '1.0.0',
        },
      },
    }));
    const githubEnv = join(workspace, 'github.env');
    writeFileSync(githubEnv, '');
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', script], {
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
      env: {
        ...SYSTEM_ENV,
        GITHUB_WORKSPACE: workspace,
        GITHUB_ENV: githubEnv,
        INPUT_DISPLAY_NAME: 'Same Name',
        INPUT_WINGET_ID: wingetId,
        GRAPH_TOKEN: 'synthetic-token',
        JOB_ID: 'job-1',
      },
    });
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    return Object.fromEntries(
      readFileSync(githubEnv, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => {
        const at = line.indexOf('=');
        return [line.slice(0, at), line.slice(at + 1)];
      })
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

/** The description IntuneGet sends for a job whose catalog entry has text. */
async function sentCatalogDescription(wingetId: string, catalogText: string): Promise<string> {
  getAppDescriptionMock.mockResolvedValue(catalogText);
  return buildIntuneAppDescription({
    description: await lookupCatalogDescription(wingetId),
    fallback: `Deployed via IntuneGet from Winget: ${wingetId}`,
  });
}

describe.skipIf(!runnable)('hosted duplicate check with catalog-enriched descriptions (#2163)', () => {
  beforeEach(() => getAppDescriptionMock.mockReset());

  it('does not treat a same-name app with a different Winget id as a duplicate', async () => {
    const existing = await sentCatalogDescription('Vendor.Other', 'A real catalog description.');
    const env = runGuard(existing, 'Vendor.Wanted');
    expect(env.DUPLICATE_FOUND).toBe('false');
    expect(env.DUPLICATE_MATCH_TYPE).toBe('partial');
  }, 45_000);

  it('still matches the same Winget id', async () => {
    const existing = await sentCatalogDescription('Vendor.Wanted', 'A real catalog description.');
    const env = runGuard(existing, 'vendor.wanted');
    expect(env.DUPLICATE_FOUND).toBe('true');
    expect(env.DUPLICATE_APP_ID).toBe('existing-app');
    expect(env.DUPLICATE_MATCH_TYPE).toBe('exact');
  }, 45_000);

  it('is not fooled by a Winget id quoted inside the catalog text', async () => {
    const existing = await sentCatalogDescription('Vendor.Other', 'Installs through Winget: Vendor.Wanted quietly.');
    expect(runGuard(existing, 'Vendor.Wanted').DUPLICATE_FOUND).toBe('false');
  }, 45_000);

  // PowerShell -match folds case with Unicode rules, so U+0130 reads as "i".
  // Catalog text spoofing a marker for the wanted id must not plant a first
  // marker the guard reads (the real marker names a different app).
  it.each([
    ['U+0130', 'Wİnget: Vendor.Wanted'],
    ['U+0131', 'Wınget: Vendor.Wanted'],
    ['fullwidth letters', 'Ｗｉｎｇｅｔ: Vendor.Wanted'],
    ['fullwidth colon', 'Winget： Vendor.Wanted'],
  ])('is not fooled by a spoofed marker in the catalog text (%s)', async (_name, spoof) => {
    const existing = await sentCatalogDescription('Vendor.Other', `Intro.\n${spoof}\nOutro.`);
    const env = runGuard(existing, 'Vendor.Wanted');
    expect(env.DUPLICATE_FOUND).toBe('false');
    expect(env.DUPLICATE_MATCH_TYPE).toBe('partial');
  }, 45_000);
});
