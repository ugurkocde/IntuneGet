import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { expect, it } from 'vitest';

it('bounds Azure Storage connection retries and reports the actual upload attempts', () => {
  const workflow = parse(readFileSync('.github/workflows-reference/package-intunewin.yml', 'utf8'));
  const steps: { name: string; run: string }[] = workflow.jobs['package-and-deploy'].steps;
  const upload = steps.find(step => step.name === 'Upload to Intune')!.run;

  expect(upload).toContain('$maxUploadRetries = 3');
  expect(upload).toContain('$uploadBudget = [TimeSpan]::FromMinutes(15)');
  const retry = upload.split('elseif ($sending -and (Test-StorageConnectionFailure $_.Exception)) {')[1];
  expect(retry).toBeDefined();
  const branch = retry.split('} else {')[0];
  expect(branch).toContain('$delay = 2 * $uploadRetry');
  expect(branch).toContain(
    'if ($uploadRetry -ge $maxUploadRetries -or ($uploadBudget - $uploadClock.Elapsed).TotalSeconds -le $delay) { break }',
  );
  expect(branch).toContain('Start-Sleep -Seconds $delay');
  expect(upload).toMatch(/-Code 'AZURE_UPLOAD_FAILED'[^}]+-Details @\{ retries = \$uploadRetry \}/);
});
