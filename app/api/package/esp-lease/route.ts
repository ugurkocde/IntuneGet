import { z } from 'zod';
import { verifyCallbackSignature } from '@/lib/callback-signature';
import { getDatabase } from '@/lib/db';
import { changeEspLease } from '@/lib/esp-profile-lease';
import { callbackRunIdentity, isRetiredRunCallback } from '@/lib/package-callback';

const leaseRequest = z.object({
  jobId: z.string().uuid(),
  attemptId: z.string().max(128),
  tenantId: z.string().regex(/^[a-f0-9-]{36}$/i),
  profileId: z.string().max(512).regex(/^[a-zA-Z0-9_-]+$/),
  holder: z.string().uuid(),
  release: z.boolean(),
}).strict();

const selection = z.object({
  updateMode: z.literal('create').optional(),
  espProfiles: z.array(z.object({ id: z.string() })),
});

export async function POST(request: Request) {
  const secret = process.env.CALLBACK_SECRET;
  if (!secret) return Response.json({ error: 'Coordination unavailable' }, { status: 503 });
  const body = await request.text();
  if (!verifyCallbackSignature(body, request.headers.get('X-Signature'), secret)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  let payload: unknown;
  try { payload = JSON.parse(body); } catch { payload = null; }
  const parsed = leaseRequest.safeParse(payload);
  if (!parsed.success) return Response.json({ error: 'Invalid lease request' }, { status: 400 });
  const { jobId, attemptId, tenantId, profileId, holder, release } = parsed.data;
  const run = callbackRunIdentity(undefined, attemptId);
  try {
    const job = await getDatabase().jobs.getById(jobId);
    const config = selection.safeParse(job?.package_config);
    if (!job || job.id !== jobId || job.status !== 'uploading' || job.packager_id ||
        job.archived_at || job.cancelled_at || !run || job.callback_run_id !== run ||
        job.github_run_id !== run || isRetiredRunCallback(job.infrastructure_retry_run_id, run) ||
        !job.tenant_id || job.tenant_id.toLowerCase() !== tenantId.toLowerCase() ||
        !config.success || !config.data.espProfiles.some(profile => profile.id === profileId)) {
      return Response.json({ error: 'Lease refused' }, { status: 403 });
    }
    const key = JSON.stringify([job.tenant_id.toLowerCase(), profileId.toLowerCase()]);
    return Response.json({ changed: await changeEspLease(key, holder, release) });
  } catch {
    return Response.json({ error: 'Coordination unavailable' }, { status: 503 });
  }
}
