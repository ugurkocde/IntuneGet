import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';

test('legacy identity preflight contract', () => {
  const suite = fileURLToPath(new URL('./legacy-identity-preflight.test.mjs', import.meta.url));
  execFileSync(process.execPath, ['--test', suite], { stdio: 'inherit' });
});
