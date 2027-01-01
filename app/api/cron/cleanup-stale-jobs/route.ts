/**
 * Cleanup Stale Jobs Cron Job
 * Runs every 5 minutes via Vercel Cron to mark stuck packaging jobs as failed.
 * Check for active workflows and legitimate queue waits before failing
 * jobs without progress for longer than STALE_JOB_TIMEOUT_MINUTES.
 */

import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';
import { sendDeploymentWaitingNotices } from '@/lib/deployment-waiting-notices';
import { repairDirectPackagerPolicies } from '@/lib/auto-update/direct-packager-policy';
import { getDatabase } from '@/lib/db';
import { reconcileDeployments } from '@/lib/auto-update/finish-deployment';
import { runStaleCleanup } from '@/lib/run-stale-cleanup';

export async function GET(request: Request) {
  // Verify cron secret
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !supabaseServiceKey) {
    return NextResponse.json(
      { error: 'Missing Supabase configuration' },
      { status: 500 }
    );
  }

  const supabase = createClient(supabaseUrl, supabaseServiceKey);

  const cleanup = await runStaleCleanup(supabase);
  await reconcileDeployments(getDatabase(), true);
  const directPolicies = await repairDirectPackagerPolicies(supabase).catch(() => ({
    error: 'Direct packager policy scan unavailable',
  }));
  const deploymentWaiting = await sendDeploymentWaitingNotices(supabase, Date.now()).catch(() => ({
    error: 'Waiting notification scan unavailable',
  }));
  return NextResponse.json({ ...await cleanup.json(), deploymentWaiting, directPolicies }, { status: cleanup.status });
}

export const maxDuration = 60;
