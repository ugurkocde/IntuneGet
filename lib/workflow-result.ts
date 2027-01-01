import { verifyCallbackSignature } from './callback-signature';
import { packageCallbackSchema, type PackageCallback } from './package-callback';
import type { WorkflowAttemptJobs } from './runner-loss';

export function workflowResult(
  annotations: Array<{ message: string }>, jobId: string, runId: number,
): PackageCallback | undefined {
  const secret = process.env.CALLBACK_SECRET;
  if (!secret) return;
  let result: PackageCallback | undefined;
  for (const { message } of annotations) {
    const match = /^intuneget-result-v1:([a-zA-Z0-9+/=]+):([a-zA-Z0-9+/=]+)$/.exec(message);
    if (!match || !verifyCallbackSignature('intuneget-result-v1:' + match[1], match[2], secret)) continue;
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
    } catch { continue; }
    const parsed = packageCallbackSchema.safeParse(payload);
    if (!parsed.success) continue;
    const data = parsed.data;
    if (data.jobId !== jobId || data.attemptId !== runId + '-1'
        || !['deployed', 'duplicate_skipped', 'failed'].includes(data.status)
        || (data.status !== 'failed' && !data.intuneAppId)) continue;
    // The final receipt supersedes the upload checkpoint only for the same app.
    if (result && (result.status !== data.status || result.intuneAppId !== data.intuneAppId)) {
      throw new Error('Conflicting workflow results');
    }
    if (result && data.status === 'failed') {
      // Check annotations can arrive out of order. A generic fallback cannot
      // establish or revoke the outcome of an earlier app cleanup.
      const previous = result.errorDetails?.intuneResourceState;
      const next = data.errorDetails?.intuneResourceState;
      if (previous && next && previous !== next) throw new Error('Conflicting workflow results');
      if (result.errorCode === 'WORKFLOW_RESULT_UNKNOWN' ||
          (previous && !next && data.errorCode !== 'WORKFLOW_RESULT_UNKNOWN')) continue;
    }
    if (!result || data.phase !== 'checkpoint') result = data;
  }
  return result;
}

/** A lost runner may have published the app before Checks records success. */
export function mayHaveDeploymentResult(attempt: WorkflowAttemptJobs): boolean {
  return attempt.jobs.some(job => job.steps?.some(raw => {
    const step = raw as { name?: string; status?: string; conclusion?: string | null; started_at?: string | null };
    // A queued or skipped step in a confirmed early failure never contacted Intune.
    return (step?.name === 'Upload to Intune' && step.conclusion !== 'skipped' &&
      (step.started_at != null || (step.status !== 'pending' && step.status !== 'queued')))
      || (step?.name === 'Check for duplicate app' && step.conclusion === 'failure');
  }));
}
