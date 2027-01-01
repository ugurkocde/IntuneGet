/**
 * Package Cleanup API Route
 * Marks stale jobs as failed (jobs stuck in intermediate states)
 * Can be called by a cron job or manually for maintenance
 */

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@/lib/supabase';
import { isBearerSecret } from '@/lib/cron-auth';
import { INTERMEDIATE_STATES, STALE_JOB_TIMEOUT_MINUTES } from '@/lib/stale-jobs';
import { runStaleCleanup } from '@/lib/run-stale-cleanup';

export async function POST(request: NextRequest) {
  try {
    // Verify cleanup secret for security. Without a configured secret every
    // request is rejected.
    const authHeader = request.headers.get('Authorization');
    const cleanupSecret = process.env.CLEANUP_SECRET || process.env.CALLBACK_SECRET;

    if (!isBearerSecret(authHeader, cleanupSecret)) {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }

    return await runStaleCleanup(createServerClient());
  } catch {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * GET handler for checking cleanup status / stats
 */
export async function GET(request: NextRequest) {
  try {
    // Same secret gate as POST: these are system-wide job stats, not per-user.
    const authHeader = request.headers.get('Authorization');
    const cleanupSecret = process.env.CLEANUP_SECRET || process.env.CALLBACK_SECRET;

    if (!isBearerSecret(authHeader, cleanupSecret)) {
      return NextResponse.json(
        { error: 'Unauthorized' },
        { status: 401 }
      );
    }

    const supabase = createServerClient();

    // Get count of jobs by status
    const { data: jobs, error } = await supabase
      .from('packaging_jobs')
      .select('status, updated_at')
      .order('updated_at', { ascending: false })
      .limit(100);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to fetch job stats' },
        { status: 500 }
      );
    }

    // Count by status
    const statusCounts: Record<string, number> = {};
    const staleCount: Record<string, number> = {};
    const cutoffTime = new Date(
      Date.now() - STALE_JOB_TIMEOUT_MINUTES * 60 * 1000
    );

    for (const job of jobs || []) {
      statusCounts[job.status] = (statusCounts[job.status] || 0) + 1;

      // Check if job is stale
      if (
        INTERMEDIATE_STATES.includes(job.status) &&
        new Date(job.updated_at) < cutoffTime
      ) {
        staleCount[job.status] = (staleCount[job.status] || 0) + 1;
      }
    }

    return NextResponse.json({
      status: 'ok',
      timeoutMinutes: STALE_JOB_TIMEOUT_MINUTES,
      statusCounts,
      staleJobs: staleCount,
      totalStale: Object.values(staleCount).reduce((a, b) => a + b, 0),
      timestamp: new Date().toISOString(),
    });
  } catch {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
