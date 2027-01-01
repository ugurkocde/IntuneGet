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

it('recovers the protected approval target after a lost callback and checks for removal', async () => {
  // Produced by the PowerShell callback helper with a synthetic app and fixture secret.
  vi.stubEnv('CALLBACK_SECRET', 'fixture-secret');
  const message = 'intuneget-result-v1:eyJlcnJvckNvZGUiOiJJTlRVTkVfQVBQUk9WQUxfUkVRVUlSRUQiLCJzdGF0dXMiOiJmYWlsZWQiLCJtZXNzYWdlIjoiUGFja2FnaW5nIGZhaWxlZC4gUmV2aWV3IHRoZSB3b3JrZmxvdyBmb3IgZGV0YWlscy4iLCJlcnJvclN0YWdlIjoidXBsb2FkIiwiam9iSWQiOiIyYjJmM2MxNC1lZTYwLTRmZTktOThlZS00MmJjOWMyYTE1MTIiLCJlcnJvckNhdGVnb3J5IjoiYXBwcm92YWwiLCJlcnJvckRldGFpbHMiOnsiaW50dW5lUmVzb3VyY2VTdGF0ZSI6InJldGFpbmVkX3BlbmRpbmdfYXBwcm92YWwiLCJhcHByb3ZhbFRhcmdldCI6ImFESkNsbzBmbVZyaHF2eFRhVmR2bEtvSEN1NlU2b0w3bHM0eXdGVHZuSldFQ0NVODRJWVVJcjBmMEZqbXFBWCtqYVA4RW9MWkJzdjVTaGlMYmxHRmVnPT0ifSwiYXR0ZW1wdElkIjoiMTIzLTEifQ==:tIaj5rVarTlDy4TcHzrGrmX2OugpUC5b9uHW/qET89U=';
  const id = '2b2f3c14-ee60-4fe9-98ee-42bc9c2a1512';
  const app = 'c0d0e173-64a8-46fa-a043-410cbe8c10be';
  const approval = workflowResult([{ message }], id, 123)!;
  expect(approval.errorDetails).toEqual({ intuneResourceState: 'retained_pending_approval', intuneAppId: app });
  const { findPendingApprovalBlocks } = await import('./intune-approval-guard');
  const checkRetainedApp = vi.fn().mockResolvedValueOnce('present').mockResolvedValueOnce('absent');
  const check = () => findPendingApprovalBlocks({ tenantId: 'tenant', wingetIds: ['Vendor.App'] }, {
    db: { jobs: { getApprovalFailures: async () => [{ status: 'failed', tenant_id: 'tenant', winget_id: 'Vendor.App',
      error_category: approval.errorCategory, error_code: approval.errorCode, error_details: approval.errorDetails }] } } as never,
    checkRetainedApp,
  });
  expect(await check()).toMatchObject([{ reason: 'retained_app_present' }]);
  expect(checkRetainedApp).toHaveBeenCalledWith('tenant', app);
  expect(await check()).toEqual([]);
  const details = JSON.parse(Buffer.from(message.split(':')[1], 'base64').toString()).errorDetails;
  for (const approvalTarget of [undefined, 'broken', details.approvalTarget]) {
    // Even an authentic wrapper from a different job cannot reuse the envelope.
    const other = signed({ ...approval, jobId, attemptId: '43-1', intuneAppId: undefined,
      errorDetails: { ...details, approvalTarget } }, 'fixture-secret');
    approval.errorDetails = workflowResult([other], jobId, 43)!.errorDetails;
    expect(await check()).toMatchObject([{ reason: 'retained_app_unverified' }]);
  }
  expect(checkRetainedApp).toHaveBeenCalledTimes(2);
});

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
