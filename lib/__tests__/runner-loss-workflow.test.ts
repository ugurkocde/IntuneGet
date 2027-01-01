import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { expect, it } from 'vitest';
import { packagingSteps } from '../runner-loss';

it('keeps the retry contract aligned with the upload fence in the reference workflow', () => {
  const workflow = parse(readFileSync('.github/workflows-reference/package-intunewin.yml', 'utf8'));
  const steps: { name: string; run?: string }[] = workflow.jobs['package-and-deploy'].steps;
  expect(steps.map(step => step.name)).toEqual(packagingSteps);
  const index = steps.findIndex(step => step.name === 'Upload to Intune');
  const upload = steps[index].run!;
  // Defining cleanup does not contact Graph. Calling it must still be behind the upload fence.
  const executableUpload = upload.replace(/^function Remove-UncommittedJobApp\([^\n]*\) \{\n[\s\S]*?^}$/m, '');
  const firstRequest = executableUpload.search(/\b(?:Invoke-(?:GraphRequest|RestMethod|WebRequest)|Remove-UncommittedJobApp)\s/i);
  expect(firstRequest).toBeGreaterThan(0);
  expect(executableUpload.slice(0, firstRequest)).toMatch(/\$jobResponse = Send-Callback[^}]*status = "uploading"[^}]*progress = 70[^}]*\}[^\n]*\n\s*Assert-ActivePackagingJob -Response \$jobResponse -ExpectedJobId \$env:JOB_ID/);
  const earlier = steps.slice(0, index).map(step => step.run).join('\n');
  expect(earlier).toContain('-not $Response.success');
  // The setup step writes a helper to disk. Its POST must remain inside that definition.
  const executable = earlier.replace(/@'\r?\n[\s\S]*?\r?\n\s*'@/g, '');
  const requests = executable.split('\n').filter(line => !line.trimStart().startsWith('#')
    && /Invoke-(?:GraphRequest|RestMethod|WebRequest)\s/i.test(line));
  expect(requests).toEqual([expect.stringMatching(/Invoke-RestMethod .*graph\.microsoft\.com.* -Method GET /)]);
  expect(executable).not.toMatch(/-Method\s+['"]?(?:POST|PATCH|PUT|DELETE)/i);
  expect(executable).not.toMatch(/New-ContentFileWithReconciliation|(?:New|Update|Remove|Set)-Mg/i);
});

it('bounds the pinned scripts checkout and only reads scripts and the selected icon', () => {
  const source = readFileSync('.github/workflows-reference/package-intunewin.yml', 'utf8');
  const steps = parse(source).jobs['package-and-deploy'].steps;
  const checkout = steps[packagingSteps.indexOf('Checkout public repository for scripts')];
  expect(steps[packagingSteps.indexOf('Checkout private repository')]['timeout-minutes']).toBe(10);
  expect(checkout).toMatchObject({
    id: 'public_checkout', 'timeout-minutes': 10,
    env: { GIT_HTTP_LOW_SPEED_LIMIT: '1024', GIT_HTTP_LOW_SPEED_TIME: '45' },
    with: {
      repository: 'ugurkocde/IntuneGet', path: 'intuneget', 'persist-credentials': false,
      ref: '921077e6621e18106790698220833c360299c631', filter: 'blob:none',
      'sparse-checkout': '/.github/scripts/', 'sparse-checkout-cone-mode': false,
    },
  });
  const paths = [...source.matchAll(/\bintuneget[\\/]([^\s"']+)/g)].map(match => match[1].replaceAll('\\', '/'));
  expect(paths.sort()).toEqual([
    '.github/scripts/Check-DuplicateApp.ps1', '.github/scripts/Create-PSADTPackage.ps1', 'public/icons/$env:WINGET_ID',
  ]);
  expect(steps[packagingSteps.indexOf('Capture IntuneGet ref')].env.GCM_INTERACTIVE).toBe('never');
  expect(steps[packagingSteps.indexOf('Capture IntuneGet ref')].run).toContain('"/public/icons/$env:WINGET_ID/"');
});
