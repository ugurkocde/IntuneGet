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
  const firstRequest = upload.search(/Invoke-(?:GraphRequest|RestMethod|WebRequest)\s/i);
  expect(firstRequest).toBeGreaterThan(0);
  expect(upload.slice(0, firstRequest)).toMatch(/\$jobResponse = Send-Callback[^}]*status = "uploading"[^}]*progress = 70[^}]*\}[^\n]*\n\s*Assert-ActivePackagingJob -Response \$jobResponse -ExpectedJobId \$env:JOB_ID/);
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
