import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflow = parse(readFileSync('.github/workflows-reference/package-intunewin.yml', 'utf8'));
const job = workflow.jobs['package-and-deploy'];
const duplicateCheck = job.steps.find((step: { name?: string }) => step.name === 'Check for duplicate app');
const upload = job.steps.find((step: { name?: string }) => step.name === 'Upload to Intune').run as string;

describe('Win32 custom display names in the workflow reference', () => {
  it('passes the name as data for Graph duplicate matching and keeps catalog identity for detection', () => {
    expect(job.env.INTUNE_DISPLAY_NAME).toBe('${{ github.event.client_payload.app.intuneDisplayName }}');
    expect(duplicateCheck.env.INPUT_DISPLAY_NAME).toBe(
      '${{ github.event.client_payload.app.intuneDisplayName || github.event.client_payload.app.displayName }}',
    );
    expect(upload).toContain('$displayName = $env:DISPLAY_NAME');
    expect(upload).toContain(`$escapedDisplayName = $intuneDisplayName.Replace("'", "''")`);
  });

  it.each([undefined, "Update Only - O'Brien $(throw 'literal')"])(
    'uses the effective Intune name in the Graph create body (%j)', (customName) => {
      const nameLine = upload.match(/^\$intuneDisplayName = .*$/m)?.[0];
      const bodyLine = upload.match(/^ +displayName = \$intuneDisplayName$/m)?.[0];
      expect(nameLine).toBeDefined();
      expect(bodyLine).toBeDefined();
      const env: NodeJS.ProcessEnv = { ...process.env, DISPLAY_NAME: 'Catalog App' };
      delete env.INTUNE_DISPLAY_NAME;
      if (customName) env.INTUNE_DISPLAY_NAME = customName;
      const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
        `$ErrorActionPreference = 'Stop'; ${nameLine}; @{ ${bodyLine} } | ConvertTo-Json -Compress`,
      ], { encoding: 'utf8', env });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ displayName: customName ?? 'Catalog App' });
    },
  );
});
