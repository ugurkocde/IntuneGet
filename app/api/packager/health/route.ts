/**
 * Packager Health Check API
 * Returns the health status of the local packager system
 * Shares stale job recovery with checkpoint-capable workers
 */

import { NextResponse } from 'next/server';
import { recoverStaleJobs } from '@/lib/db/recover-stale-jobs';
import { getDatabase, getDatabaseMode } from '@/lib/db';
import { getFeatureFlags } from '@/lib/features';

interface PackagerStats {
  activePackagers: number;
  queuedJobs: number;
  processingJobs: number;
  recentCompletedJobs: number;
  recentFailedJobs: number;
  staleJobsRecovered?: number;
}

/** Recover stale local jobs and report queue health and recently observed workers. */
export async function GET() {
  try {
    const features = getFeatureFlags();

    if (!features.localPackager) {
      return NextResponse.json({
        status: 'disabled',
        message: 'Local packager mode is not enabled. Set PACKAGER_MODE=local to enable.',
      });
    }

    const db = getDatabase();
    const now = new Date();
    const { recovered: staleJobsRecovered, failed } = await recoverStaleJobs(db, now);

    // Get job statistics
    const jobStats = await db.jobs.getStats();

    const stats: PackagerStats = {
      activePackagers: jobStats.activePackagers ?? 0,
      queuedJobs: jobStats.queued,
      processingJobs: jobStats.packaging + jobStats.uploading,
      recentCompletedJobs: jobStats.deployed,
      recentFailedJobs: jobStats.failed,
    };

    if (staleJobsRecovered > 0) {
      stats.staleJobsRecovered = staleJobsRecovered;
    }

    // Determine overall health status
    let status: 'healthy' | 'degraded' | 'unhealthy' = 'healthy';
    const issues: string[] = [];

    if (failed) {
      status = 'degraded';
      issues.push('Stale job recovery was incomplete');
    }
    if (jobStats.waitingForRecovery) {
      status = 'degraded';
      issues.push('Interrupted uploads are waiting for a compatible packager. Start a packager that supports upload recovery.');
    }
    if (stats.queuedJobs > (jobStats.waitingForRecovery ?? 0) && stats.processingJobs === 0) {
      status = 'unhealthy';
      issues.push('Jobs are queued but no jobs are being processed');
    } else if (stats.queuedJobs > 10) {
      status = 'degraded';
      issues.push('Large job queue - consider adding more packagers');
    }

    if (stats.recentFailedJobs > stats.recentCompletedJobs && stats.recentFailedJobs > 0) {
      status = status === 'healthy' ? 'degraded' : status;
      issues.push('More failures than successes');
    }

    return NextResponse.json({
      status,
      mode: 'local',
      databaseMode: getDatabaseMode(),
      timestamp: now.toISOString(),
      stats,
      issues: issues.length > 0 ? issues : undefined,
    });
  } catch (error) {
    return NextResponse.json(
      {
        status: 'error',
        message: 'Failed to check packager health',
        error: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}
