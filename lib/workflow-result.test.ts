import { afterEach, expect, it, vi } from 'vitest';
import { generateSignature } from './callback-signature';
import { workflowResult } from './workflow-result';

const jobId = '4a4f09e2-cc56-4ad2-a264-38b8f91e79c7';
function signed(extra = {}, key = 'fixture') {
  const payload = { jobId, status: 'deployed', attemptId: '43-1', intuneAppId: 'app', ...extra };
  const encoded = 'intuneget-result-v1:' + Buffer.from(JSON.stringify(payload)).toString('base64');
  return { message: encoded + ':' + generateSignature(encoded, key) };
}

afterEach(() => vi.unstubAllEnvs());

it('accepts only authenticated results from this job and attempt', () => {
  vi.stubEnv('CALLBACK_SECRET', 'fixture');
  expect(workflowResult([signed({}, 'invalid'), signed({ attemptId: '43-2' }), signed({ attemptId: '42-1' }),
    signed({ jobId: '4a4f09e2-cc56-4ad2-a264-38b8f91e79c8' })], jobId, 43)).toBeUndefined();
  expect(() => workflowResult([signed(), signed({ intuneAppId: 'other' })], jobId, 43)).toThrow('Conflicting');
});

it('prefers final warnings over the earlier publication checkpoint regardless of annotation order', () => {
  vi.stubEnv('CALLBACK_SECRET', 'fixture');
  const records = [signed({ phase: 'checkpoint' }), signed({ warnings: ['Review assignments'] })];
  expect(workflowResult(records, jobId, 43)?.warnings).toEqual(['Review assignments']);
  expect(workflowResult(records.reverse(), jobId, 43)?.warnings).toEqual(['Review assignments']);
});
