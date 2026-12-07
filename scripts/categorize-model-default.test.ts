import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'vitest';

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const RETIRED = 'gpt-5-nano';
const DEFAULT = 'gpt-6-luna';

test('categorize script defaults to a supported OpenAI model', () => {
  const script = read('.github/scripts/categorize-apps.js');
  assert.ok(!script.includes(RETIRED));
  assert.match(script, new RegExp(`process\.env\.OPENAI_MODEL \|\| '${DEFAULT}'`));
});

test('categorize workflow defaults to a supported OpenAI model', () => {
  const workflow = read('.github/workflows/categorize-apps.yml');
  assert.ok(!workflow.includes(RETIRED));
  assert.match(workflow, new RegExp(`default: '${DEFAULT}'`));
  assert.match(workflow, new RegExp(`inputs\.model \|\| '${DEFAULT}'`));
});
