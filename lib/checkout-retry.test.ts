import { expect, it } from 'vitest';
import type { PackagingJob } from './db/types';
import { checkoutRetryPatch } from './checkout-retry';

const job = { status: 'packaging', progress_percent: 5, github_run_id: '43', callback_run_id: '43',
  infrastructure_retry_count: 0, qa_candidate_id: 'candidate', execution_profile_sha256: 'A'.repeat(64) } as PackagingJob;
const failure = { jobId: 'job', status: 'failed', errorCode: 'CHECKOUT_FAILED', errorCategory: 'system', errorStage: 'package' } as const;

it('retires the failed run and schedules one retry', () => {
  const now = '2027-01-01T10:00:00.000Z';
  expect(checkoutRetryPatch(job, failure, '43', now)).toMatchObject({
    infrastructure_retry_run_id: '43', updated_at: now, qa_resume_due_at: '2027-01-01T10:01:00.000Z',
  });
});

it.each([{ progress_percent: 6 }, { github_run_id: '44' }, { callback_run_id: '44' },
  { intune_app_id: 'app' }, { packager_id: 'local' }, { archived_at: 'then' }, { cancelled_at: 'then' },
  { infrastructure_retry_count: undefined }, { execution_profile_sha256: 'g'.repeat(64) }])('rejects %j', change => {
  expect(checkoutRetryPatch({ ...job, ...change }, failure, '43', new Date().toISOString())).toBeNull();
});
