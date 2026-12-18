/**
 * Package Cleanup API Route
 * Marks stale jobs as failed (jobs stuck in intermediate states)
 * Can be called by a cron job or manually for maintenance
 */

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@/lib/supabase';
import { isBearerSecret } from '@/lib/cron-auth';
import { storeStaleJobFailureFields } from '@/lib/store-deploy-recovery';

// Jobs older than this (in minutes) in intermediate states will be marked as failed
const STALE_JOB_TIMEOUT_MINUTES = 30;

// Intermediate states that indicate a job might be stuck
const INTERMEDIATE_STATES = ['queued', 'packaging', 'uploading'];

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

    const supabase = createServerClient();

    // Calculate the cutoff time
    const cutoffTime = new Date(
      Date.now() - STALE_JOB_TIMEOUT_MINUTES * 60 * 1000
    ).toISOString();

    // Find stale jobs
    const { data: staleJobs, error: fetchError } = await supabase
      .from('packaging_jobs')
      .select('id, status, winget_id, updated_at, created_at, app_source, error_code')
      .in('status', INTERMEDIATE_STATES)
      .lt('updated_at', cutoffTime);

    if (fetchError) {
      return NextResponse.json(
        { error: 'Failed to fetch stale jobs' },
        { status: 500 }
      );
    }

    if (!staleJobs || staleJobs.length === 0) {
      return NextResponse.json({
        success: true,
        message: 'No stale jobs found',
        cleaned: 0,
      });
    }

    // Mark stale jobs as failed
    const patch = {
      status: 'failed',
      error_message: `Job timed out after ${STALE_JOB_TIMEOUT_MINUTES} minutes without progress. This may indicate a callback delivery failure or workflow crash.`,
      completed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    // A Store job without a terminal code may have reached Graph before the request ended, so it
    // gets the blocking outcome-unknown code (#2245), as in stale healing and the cron. Win32 jobs
    // keep the plain patch.
    const storeFields = storeStaleJobFailureFields({ app_source: 'store' });
    const needsStoreCode = (job: (typeof staleJobs)[number]) => 'error_code' in storeStaleJobFailureFields(job);
    const groups = [
      { ids: staleJobs.filter((job) => !needsStoreCode(job)).map((job) => job.id), patch },
      { ids: staleJobs.filter(needsStoreCode).map((job) => job.id), patch: { ...patch, ...storeFields } },
    ].filter((group) => group.ids.length > 0);

    const updates = await Promise.all(
      // Write-time predicates: a job that moved on or reported progress after the stale read keeps
      // its result, so a late finalization is never replaced by the outcome-unknown code.
      groups.map((group) => supabase.from('packaging_jobs').update(group.patch).in('id', group.ids)
        .in('status', INTERMEDIATE_STATES).lt('updated_at', cutoffTime).select('id'))
    );
    const updateError = updates.find((update) => update.error)?.error;

    if (updateError) {
      return NextResponse.json(
        { error: 'Failed to update stale jobs' },
        { status: 500 }
      );
    }

    // Report only the rows the guarded writes changed; a job that finished after the read is skipped.
    const writtenIds = new Set(updates.flatMap((update) => (update.data ?? []).map((row) => row.id)));
    const cleanedJobs = staleJobs.filter((job) => writtenIds.has(job.id));

    return NextResponse.json({
      success: true,
      message: `Marked ${cleanedJobs.length} stale job(s) as failed`,
      cleaned: cleanedJobs.length,
      jobs: cleanedJobs.map((job) => ({
        id: job.id,
        previousStatus: job.status,
        wingetId: job.winget_id,
      })),
    });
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
