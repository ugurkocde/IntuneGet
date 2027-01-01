import { expect, it } from 'vitest';
import type { PackagingJob } from './db/types';
import { refusedCreateRetryPatch } from './checkout-retry';

const job = { status: 'uploading', github_run_id: null, callback_run_id: '43', upload_started_at: 'then',
  infrastructure_retry_count: 0, qa_candidate_id: 'candidate', execution_profile_sha256: 'A'.repeat(64) } as PackagingJob;
const failure = { jobId: 'job', status: 'failed', errorCode: 'INTUNE_SERVICE_TRANSIENT', errorCategory: 'intune_api',
  errorStage: 'upload', errorDetails: { statusCode: 401, intuneResourceState: 'create_refused' } } as const;
const now = '2027-01-01T10:00:00.000Z';

it('clears the refused upload and delays the same job for five minutes', () => {
  expect(refusedCreateRetryPatch(job, failure, '43', now)).toMatchObject({
    infrastructure_retry_run_id: '43', upload_started_at: null, qa_resume_due_at: '2027-01-01T10:05:00.000Z',
  });
});

it.each([{ callback_run_id: null }, { callback_run_id: '44' }, { github_run_id: '44' }, { packager_id: 'local' },
  { archived_at: 'then' }, { cancelled_at: 'then' }, { infrastructure_retry_count: undefined },
  { execution_profile_sha256: 'g'.repeat(64) }])('rejects %j', change => {
  expect(refusedCreateRetryPatch({ ...job, ...change }, failure, '43', now)).toBeNull();
});
