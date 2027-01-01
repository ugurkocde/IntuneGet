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

it.each(['create_refused', 'deleted_uncommitted_app', 'create_not_attempted', 'retained_committed_app'])(
  'preserves signed %s evidence across generic fallback receipts', intuneResourceState => {
    vi.stubEnv('CALLBACK_SECRET', 'fixture');
    const failed = { status: 'failed', intuneAppId: undefined };
    const specific = signed({ ...failed, errorDetails: { intuneResourceState } });
    const fallback = signed(failed);
    for (const pair of [[specific, fallback], [fallback, specific]]) {
      expect(workflowResult(pair, jobId, 43)?.errorDetails).toEqual({ intuneResourceState });
    }
    const unknown = signed({ ...failed, errorCode: 'WORKFLOW_RESULT_UNKNOWN' });
    for (const pair of [[specific, unknown], [unknown, specific]]) {
      expect(workflowResult(pair, jobId, 43)?.errorCode).toBe('WORKFLOW_RESULT_UNKNOWN');
    }
    expect(() => workflowResult([specific, signed({ ...failed, errorDetails: { intuneResourceState: 'activation_unconfirmed' } })],
      jobId, 43)).toThrow('Conflicting');
  });
