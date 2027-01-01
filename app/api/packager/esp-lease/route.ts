import { verifyPackagerApiKey } from '@/lib/db';
import { changeEspLease } from '@/lib/esp-profile-lease';
import { getFeatureFlags } from '@/lib/features';
import { z } from 'zod';

const leaseRequest = z.object({
  tenantId: z.string().max(255).regex(/^[a-zA-Z0-9.-]+$/),
  profileId: z.string().max(512).regex(/^[a-zA-Z0-9_-]+$/),
  holder: z.string().uuid(),
  release: z.boolean(),
});

export async function POST(request: Request) {
  const auth = request.headers.get('authorization');
  if (!auth?.startsWith('Bearer ') || !verifyPackagerApiKey(auth.slice(7))) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!getFeatureFlags().localPackager) {
    return Response.json({ error: 'Local packager disabled' }, { status: 403 });
  }
  const parsed = leaseRequest.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'Invalid lease request' }, { status: 400 });
  const { tenantId, profileId, holder, release } = parsed.data;
  const key = JSON.stringify([tenantId.toLowerCase(), profileId.toLowerCase()]);
  try {
    return Response.json({ changed: await changeEspLease(key, holder, release) });
  } catch {
    return Response.json({ error: 'ESP coordination unavailable' }, { status: 503 });
  }
}
