'use client';

import { StatusBadge } from '@/components/ui/status-badge';
import { hasDeploymentEditLink, splitAppRole, splitResultUncertain } from '@/lib/split-app';
import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from 'react';
import { installerSecurityReason } from '@/lib/qa/installer-security-holds';
import { canResumeLocalJob, hasLocalCheckpoint } from '@/app/api/package/local-resume';
import { isIntuneApprovalFailure } from '@/lib/intune-approval';
import { isStoreDeployErrorCode, storeFailureAllowsRetry } from '@/lib/store-deploy-recovery';
import { T, Var } from "gt-next";
import Link from 'next/link';
import { useSearchParams, useRouter } from 'next/navigation';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import {
  Upload,
  Package,
  Clock,
  CheckCircle2,
  AlertCircle,
  XCircle,
  ExternalLink,
  RefreshCw,
  Loader2,
  ChevronRight,
  Play,
  Ban,
  Users,
  Monitor,
  UserCircle,
  Trash2,
  AlertTriangle,
  ShieldCheck,
  ShieldAlert,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { cn } from '@/lib/utils';
import { useMicrosoftAuth } from '@/hooks/useMicrosoftAuth';
import { useMspOptional } from '@/hooks/useMspOptional';
import { ProgressStepper } from '@/components/ProgressStepper';
import { ErrorDisplay } from '@/components/ErrorDisplay';
import { EspProfileSelector } from '@/components/EspProfileSelector';
import { PageHeader, AnimatedStatCard, StatCardGrid, AnimatedEmptyState, SkeletonCard, SkeletonGrid } from '@/components/dashboard';
import type { PackageAssignment } from '@/types/upload';
import type { CustomerQaStatus, CustomerSecurityHoldSkip } from '@/types/customer-qa';
import { SkipSecurityCheckDialog } from '@/components/qa/SkipSecurityCheckDialog';
import { SkipSecurityHoldPrompt } from '@/components/qa/SkipSecurityHoldPrompt';
import {
  fetchSkipSecurityCheckAvailability,
  submitSkipSecurityCheck,
} from '@/lib/qa/skip-security-check-client';
import { CustomerWaitOptions } from '@/components/CustomerWaitOptions';
import { customerJobSnapshotKey, type CustomerJobSnapshot } from '@/lib/customer-wait-options';
import {
  ACTIVE_DEPLOYMENT_STATUSES,
  SUCCEEDED_DEPLOYMENT_STATUSES,
  FAILED_DEPLOYMENT_STATUSES,
  TERMINAL_DEPLOYMENT_STATUSES,
} from '@/lib/deployment-status-groups';

const recordedScannerMessages = new Map([
  [installerSecurityReason(0), 'This job recorded a pending VirusTotal scan for the installer.'],
  [installerSecurityReason(1), 'This job recorded one VirusTotal engine flag for the installer.'],
]);

interface PackagingJob {
  qa_status?: CustomerQaStatus;
  newer_passed_version?: string;
  security_hold_skip?: CustomerSecurityHoldSkip;
  installer_sha256?: string | null;
  id: string;
  user_id: string;
  tenant_id?: string;
  user_email?: string | null;
  winget_id: string;
  version: string;
  display_name: string;
  publisher: string;
  architecture: string;
  installer_type: string;
  app_source?: 'win32' | 'store';
  status: 'awaiting_qa' | 'blocked_upstream' | 'qa_failed' | 'queued' | 'packaging' | 'completed' | 'failed' | 'uploading' | 'deployed' | 'cancelled' | 'duplicate_skipped';
  status_message?: string;
  progress_percent: number;
  error_message?: string;
  error_stage?: string;
  error_category?: string;
  error_code?: string;
  error_details?: Record<string, unknown>;
  warnings?: string[];
  packager_id?: string;
  callback_run_id?: string;
  is_auto_update?: boolean;
  auto_update_policy_id?: string;
  github_run_id?: number;
  github_run_url?: string;
  intunewin_url?: string;
  intune_app_id?: string;
  intune_app_url?: string;
  created_at: string;
  updated_at: string;
  packaging_started_at?: string;
  packaging_completed_at?: string;
  upload_started_at?: string | null;
  qa_candidate_id?: string | null;
  qa_requested_at?: string | null;
  qa_completed_at?: string | null;
  completed_at?: string;
  cancelled_at?: string;
  cancelled_by?: string;
  package_config?: {
    assignments?: PackageAssignment[];
    appSource?: string;
    sourceType?: string;
    updateOnlyCompanion?: true;
    separateUpdateOnlyApp?: true;
    psadtConfig?: { restartRequired?: boolean };
  };
}

function formatRelativeTime(dateStr: string): string {
  const now = Date.now();
  const then = new Date(dateStr).getTime();
  const diffMs = now - then;
  const diffSec = Math.floor(diffMs / 1000);
  const diffMin = Math.floor(diffSec / 60);
  const diffHour = Math.floor(diffMin / 60);
  const diffDay = Math.floor(diffHour / 24);

  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffMin < 60) return `${diffMin} min ago`;
  if (diffHour < 24) return `${diffHour}h ago`;
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(dateStr).toLocaleDateString();
}

const PROGRESS_JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIVE_JOB_STATUSES = ACTIVE_DEPLOYMENT_STATUSES;

export default function UploadsPage() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { user, getAccessToken, signIn } = useMicrosoftAuth();
  const { isMspUser, selectedTenantId, managedTenants } = useMspOptional();
  const prefersReducedMotion = useReducedMotion();

  const [jobs, setJobs] = useState<PackagingJob[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cancellingJobId, setCancellingJobId] = useState<string | null>(null);
  const cancellingJob = useRef<string | null>(null);
  const [redeployingJobId, setRedeployingJobId] = useState<string | null>(null);
  const [isClearingHistory, setIsClearingHistory] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);

  // Get job IDs and status filter from URL params
  const highlightedJobsParam = useMemo(() => searchParams.get('jobs') || '', [searchParams]);
  const highlightedJobIds = highlightedJobsParam.split(',').filter(Boolean);
  const urlStatus = searchParams.get('status');
  const initialFilter = (['all', 'active', 'completed', 'failed', 'pending'] as const).includes(
    urlStatus as 'all' | 'active' | 'completed' | 'failed' | 'pending'
  )
    ? (urlStatus === 'pending' ? 'active' : urlStatus as 'all' | 'active' | 'completed' | 'failed')
    : 'all';
  const [filter, setFilter] = useState<'all' | 'active' | 'completed' | 'failed'>(initialFilter);
  // 'mine' shows the signed-in user's deployments; 'tenant' shows everyone's in
  // the tenant so a team can avoid deploying the same app twice.
  const [viewScope, setViewScope] = useState<'mine' | 'tenant'>('mine');
  const [jobsSnapshotKey, setJobsSnapshotKey] = useState<string | null>(null);
  const selectedStatus = useRef<HTMLButtonElement>(null);
  const updateOnlyButton = useRef<HTMLButtonElement>(null);
  const [updateOnly, setUpdateOnly] = useState(false);
  const [skipDialogJob, setSkipDialogJob] = useState<PackagingJob | null>(null);
  const [isSkippingSecurity, setIsSkippingSecurity] = useState(false);
  const [skipError, setSkipError] = useState<string | null>(null);
  // True once the server says skipping cannot be audited (table not deployed yet).
  // Display only: the audit write in the POST route is still the gate.
  const [skipUnavailable, setSkipUnavailable] = useState(false);
  const hasSkippableHold = jobs.some(
    (job) =>
      job.qa_status?.category === 'installer_security_hold' &&
      !job.security_hold_skip &&
      !job.github_run_id &&
      !job.intune_app_id
  );
  useEffect(() => {
    if (!hasSkippableHold || !user?.id) return;
    let cancelled = false;
    void (async () => {
      const accessToken = await getAccessToken();
      if (!accessToken || cancelled) return;
      const available = await fetchSkipSecurityCheckAvailability({ Authorization: `Bearer ${accessToken}` });
      if (!cancelled && available === false) setSkipUnavailable(true);
    })();
    return () => { cancelled = true; };
  }, [hasSkippableHold, user?.id, getAccessToken]);
  const jobScope = { viewScope, isMspUser, selectedTenantId, userId: user?.id, userTenantId: user?.tenantId };
  const redeployScope = useRef(jobScope);
  useLayoutEffect(() => { redeployScope.current = jobScope; });
  const waitOptionsContext: CustomerJobSnapshot = { scope: jobScope, snapshotKey: jobsSnapshotKey, isLoading, error, sessionExpired };

  const jobsRequest = useRef<AbortController | null>(null);
  const progressJobs = useRef(new Map<string, { job: PackagingJob | null; fetchedAt: number; retryable?: boolean }>());
  useEffect(() => () => { jobsRequest.current?.abort(); jobsRequest.current = null; progressJobs.current.clear(); }, [viewScope, isMspUser, selectedTenantId, user?.id, user?.tenantId, highlightedJobsParam]);

  const fetchJobs = useCallback(async (showRefreshing = false) => {
    const requestUserId = user?.id;
    if (!requestUserId || jobsRequest.current) return;
    const controller = new AbortController();
    jobsRequest.current = controller;
    const requestSnapshotKey = customerJobSnapshotKey({ viewScope, isMspUser, selectedTenantId, userId: user?.id, userTenantId: user?.tenantId });

    if (showRefreshing) {
      setIsRefreshing(true);
    }

    try {
      const accessToken = await getAccessToken();
      if (controller.signal.aborted) return;
      if (!accessToken) {
        // Silent refresh failed and interactive auth is required; stop polling
        // and prompt for re-auth instead of sending an unauthenticated request.
        setSessionExpired(true);
        return;
      }
      const url = viewScope === 'tenant' ? '/api/package?scope=tenant' : '/api/package';
      const response = await fetch(url, {
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          // Scope to the MSP-selected customer tenant when one is active, so the
          // tenant view matches the rest of the app (and customer-only members
          // are not resolved to the primary tenant and rejected).
          ...(isMspUser && selectedTenantId ? { 'X-MSP-Tenant-Id': selectedTenantId } : {}),
        },
      });

      if (response.status === 401) {
        setSessionExpired(true);
        return;
      }

      if (!response.ok) {
        const contentType = response.headers.get('content-type');
        if (contentType?.includes('application/json')) {
          const errorData = await response.json();
          throw new Error(errorData.error || 'Failed to fetch jobs');
        }
        throw new Error(`Failed to fetch jobs (${response.status})`);
      }

      const data = await response.json();
      if (controller.signal.aborted) return;
      const listedJobs: PackagingJob[] = Array.isArray(data.jobs) ? data.jobs : [];
      const merged = new Map(listedJobs.map(job => [job.id, job]));
      if (viewScope === 'mine') {
        const requested = [...new Set(highlightedJobsParam.split(',').filter(id => PROGRESS_JOB_ID.test(id)))];
        const cache = progressJobs.current;
        const pending = requested.filter(id => !merged.has(id) && (!cache.has(id) || cache.get(id)?.retryable || (cache.get(id)?.job && ACTIVE_JOB_STATUSES.includes(cache.get(id)!.job!.status))))
          .sort((a, b) => Number(cache.has(a)) - Number(cache.has(b)) || (cache.get(a)?.fetchedAt ?? 0) - (cache.get(b)?.fetchedAt ?? 0)).slice(0, 4);
        await Promise.all(pending.map(async id => {
          try {
            const extra = await fetch(`/api/package?jobId=${encodeURIComponent(id)}`, { signal: controller.signal, headers: { Authorization: `Bearer ${accessToken}` } });
            if (!extra.ok) {
              if (!controller.signal.aborted) cache.set(id, { job: cache.get(id)?.job ?? null, fetchedAt: Date.now(), retryable: extra.status !== 404 });
              return;
            }
            const detail = await extra.json();
            if (controller.signal.aborted) return;
            const job = detail?.job as (PackagingJob & { archived_at?: string | null }) | undefined;
            cache.set(id, { job: job && job.id === id && job.user_id === requestUserId && !job.archived_at ? job : null, fetchedAt: Date.now() });
          } catch {
            if (!controller.signal.aborted) cache.set(id, { job: cache.get(id)?.job ?? null, fetchedAt: Date.now(), retryable: true });
          }
        }));
        if (controller.signal.aborted) return;
        for (const id of requested) {
          const job = cache.get(id)?.job;
          if (job && !merged.has(id)) merged.set(id, job);
        }
      }
      setJobs([...merged.values()]);
      setJobsSnapshotKey(requestSnapshotKey);
      setError(null);
      setSessionExpired(false);
    } catch (err) {
      if (controller.signal.aborted) return;
      console.error('Failed to fetch jobs:', err);
      setError(err instanceof Error ? err.message : 'Failed to fetch jobs');
    } finally {
      if (jobsRequest.current === controller) {
        jobsRequest.current = null;
        setIsLoading(false);
        setIsRefreshing(false);
      }
    }
  }, [user?.id, user?.tenantId, getAccessToken, viewScope, isMspUser, selectedTenantId, highlightedJobsParam]);

  // Initial load
  useEffect(() => {
    fetchJobs();
  }, [fetchJobs]);

  // Auto-refresh active jobs without hammering the API. Browsers in the
  // background poll less often and a manual refresh remains available.
  useEffect(() => {
    const hasActiveJobs = jobs.some((job) =>
      ACTIVE_JOB_STATUSES.includes(job.status)
    );

    const unresolvedProgress = viewScope === 'mine' && highlightedJobsParam.split(',').some(id => PROGRESS_JOB_ID.test(id) && !jobs.some(job => job.id === id) && (!progressJobs.current.has(id) || progressJobs.current.get(id)?.retryable));
    if ((!hasActiveJobs && !unresolvedProgress) || sessionExpired) return;

    let interval: ReturnType<typeof setInterval>;
    const schedule = () => {
      clearInterval(interval);
      interval = setInterval(() => { void fetchJobs(); }, document.hidden ? 15000 : 5000);
    };
    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => { clearInterval(interval); document.removeEventListener('visibilitychange', schedule); };
  }, [jobs, fetchJobs, sessionExpired, viewScope, highlightedJobsParam]);

  const handleSignInAgain = async () => {
    try {
      await signIn();
      setSessionExpired(false);
      fetchJobs(true);
    } catch (err) {
      console.error('Re-authentication failed:', err);
    }
  };

  const handleRefresh = () => {
    fetchJobs(true);
  };

  const handleCancelJob = async (jobId: string, dismiss?: boolean) => {
    const job = jobs.find((candidate) => candidate.id === jobId);
    if (!user?.id || job?.user_id !== user.id) {
      setError('Only the deployment owner can cancel or dismiss this job.');
      return;
    }
    if (cancellingJob.current) {
      setError('Wait for the current deployment action to finish before starting another.');
      return;
    }
    const requestScopeKey = customerJobSnapshotKey(redeployScope.current);
    if (!requestScopeKey || jobsSnapshotKey !== requestScopeKey) {
      setError('Refresh deployments before cancelling or dismissing a job in this view.');
      return;
    }
    const isCurrentScope = () => customerJobSnapshotKey(redeployScope.current) === requestScopeKey;
    cancellingJob.current = jobId;
    setCancellingJobId(jobId);
    try {
      const accessToken = await getAccessToken();
      if (!isCurrentScope()) {
        setError('The deployment view changed. Refresh deployments before trying again.');
        return;
      }
      if (!accessToken) {
        setSessionExpired(true);
        return;
      }
      // Keep server rows intact while the action is pending. Polling can update
      // them in the meantime, and failures must never restore an older list.
      const response = await fetch('/api/package/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ jobId, dismiss }),
      });
      if (!isCurrentScope()) return;
      if (!response.ok) {
        const contentType = response.headers.get('content-type');
        if (contentType?.includes('application/json')) {
          const errorData = await response.json();
          throw new Error(errorData.error || 'Failed to cancel job');
        }
        throw new Error(`Failed to cancel job (${response.status})`);
      }
      if (dismiss) {
        progressJobs.current.delete(jobId);
        setJobs((currentJobs) => currentJobs.filter((candidate) => candidate.id !== jobId));
      }
      fetchJobs();
    } catch (err) {
      if (!isCurrentScope()) return;
      console.error('Failed to cancel job:', err);
      setError(err instanceof Error ? err.message : `Failed to ${dismiss ? 'dismiss' : 'cancel'} job`);
    } finally {
      cancellingJob.current = null;
      setCancellingJobId(null);
    }
  };

  const handleSkipSecurityCheck = async () => {
    if (!skipDialogJob || isSkippingSecurity) return;
    setIsSkippingSecurity(true);
    setSkipError(null);
    try {
      const accessToken = await getAccessToken();
      if (!accessToken) {
        setSessionExpired(true);
        setSkipDialogJob(null);
        return;
      }
      const outcome = await submitSkipSecurityCheck(
        {
          Authorization: `Bearer ${accessToken}`,
          ...(isMspUser && selectedTenantId ? { 'X-MSP-Tenant-Id': selectedTenantId } : {}),
        },
        { jobId: skipDialogJob.id, installerSha256: skipDialogJob.installer_sha256 }
      );
      if (outcome.kind === 'unauthorized') {
        setSessionExpired(true);
        setSkipDialogJob(null);
        return;
      }
      if (outcome.kind === 'unavailable') {
        // Stop offering the action everywhere; the dialog shows the note instead.
        setSkipUnavailable(true);
        return;
      }
      if (outcome.kind === 'error') {
        throw new Error(outcome.message);
      }
      setSkipDialogJob(null);
      setSkipError(null);
      await fetchJobs();
    } catch (err) {
      setSkipError(err instanceof Error ? err.message : 'Could not skip the security check.');
    } finally {
      setIsSkippingSecurity(false);
    }
  };

  const handleClearHistory = async () => {
    const accessToken = await getAccessToken();
    if (!accessToken) return;

    setIsClearingHistory(true);
    try {
      const response = await fetch('/api/package/clear-history', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({}),
      });

      if (!response.ok) {
        const contentType = response.headers.get('content-type');
        if (contentType?.includes('application/json')) {
          const errorData = await response.json();
          throw new Error(errorData.error || 'Failed to clear history');
        }
        throw new Error(`Failed to clear history (${response.status})`);
      }

      progressJobs.current.clear();
      await fetchJobs();
    } catch (err) {
      console.error('Failed to clear history:', err);
      setError(err instanceof Error ? err.message : 'Failed to clear history');
    } finally {
      setIsClearingHistory(false);
    }
  };

  const handleRedeploy = async (job: PackagingJob, forceCreate = false) => {
    const requestScopeKey = customerJobSnapshotKey(redeployScope.current);
    const matchesOriginalTenant = () => {
      const scope = redeployScope.current;
      const targetTenant = scope.isMspUser && scope.selectedTenantId ? scope.selectedTenantId : scope.userTenantId;
      return Boolean(job.tenant_id && job.user_id === scope.userId && job.tenant_id === targetTenant
        && requestScopeKey && requestScopeKey === customerJobSnapshotKey(scope));
    };
    if (!matchesOriginalTenant()) {
      setError('Select the original tenant and account before retrying this deployment.');
      return;
    }
    const accessToken = await getAccessToken();
    if (!accessToken) return;
    // Authentication can outlive an account or tenant selection change.
    if (!matchesOriginalTenant()) {
      setError('Select the original tenant and account before retrying this deployment.');
      return;
    }
    if (!job.package_config) {
      setError('The original package configuration is unavailable. Create a new deployment from the catalog.');
      return;
    }

    setRedeployingJobId(job.id);
    try {
      const response = await fetch('/api/package', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
          ...(isMspUser ? { 'X-MSP-Tenant-Id': job.tenant_id! } : {}),
        },
        body: JSON.stringify(!forceCreate && hasLocalCheckpoint(job) ? {
          resumeLocal: { jobId: job.id, status: job.status, updatedAt: job.updated_at },
        } : {
          items: [job.package_config],
          forceCreate,
          ...(job.package_config.updateOnlyCompanion === true
            ? { retryCompanionJobId: job.id }
            : job.package_config.separateUpdateOnlyApp === true ? { retrySplitStandardJobId: job.id }
              : !forceCreate && job.app_source !== 'store' && job.package_config.appSource !== 'store'
                ? { retryJobId: job.id } : {}),
        }),
      });

      if (!response.ok) {
        const contentType = response.headers.get('content-type');
        if (contentType?.includes('application/json')) {
          const errorData = await response.json();
          throw new Error(errorData.message || errorData.error || 'Failed to redeploy');
        }
        throw new Error(`Failed to redeploy (${response.status})`);
      }

      // A highlighted older job may be cached as terminal. Fetch its new status.
      progressJobs.current.delete(job.id);
      await fetchJobs();
      setFilter('active');
    } catch (err) {
      console.error('Failed to redeploy:', err);
      setError(err instanceof Error ? err.message : 'Failed to redeploy');
    } finally {
      setRedeployingJobId(null);
    }
  };

  const companions = jobs.filter(job => splitAppRole(job.package_config) === 'companion');
  const appJobs = updateOnly ? companions : jobs;
  const filteredJobs = appJobs.filter((job) => {
    switch (filter) {
      case 'active':
        return ACTIVE_DEPLOYMENT_STATUSES.includes(job.status);
      case 'completed':
        return SUCCEEDED_DEPLOYMENT_STATUSES.includes(job.status);
      case 'failed':
        return FAILED_DEPLOYMENT_STATUSES.includes(job.status);
      default:
        return true;
    }
  });

  const stats = {
    total: appJobs.length,
    active: appJobs.filter((j) =>
      ACTIVE_DEPLOYMENT_STATUSES.includes(j.status)
    ).length,
    completed: appJobs.filter((j) => SUCCEEDED_DEPLOYMENT_STATUSES.includes(j.status)).length,
    failed: appJobs.filter((j) => FAILED_DEPLOYMENT_STATUSES.includes(j.status)).length,
  };

  const filterButtons = ['all', 'active', 'completed', 'failed'] as const;

  if (isLoading) {
    return (
      <div className="space-y-6">
        <PageHeader
          title={<T>Uploads</T>}
          description={<T>Monitor your package deployments to Intune</T>}
        />
        <SkeletonGrid count={4} columns={4} variant="stat" />
        <div className="space-y-4">
          {[1, 2, 3].map((i) => (
            <SkeletonCard key={i} variant="list-item" showIcon className="h-32" />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <PageHeader
        title="Uploads"
        description="Monitor your package deployments to Intune"
        gradient
        gradientColors="mixed"
        badge={jobs.some(job => ACTIVE_JOB_STATUSES.includes(job.status)) ? { text: <T>Live</T>, variant: 'success' as const } : undefined}
        actions={
          <div className="flex items-center gap-2">
            {jobs.some(job => TERMINAL_DEPLOYMENT_STATUSES.includes(job.status)) && (
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button
                    variant="outline"
                    disabled={isClearingHistory}
                    className="border-status-error/20 text-status-error hover:bg-status-error/10 hover:border-status-error/40"
                  >
                    {isClearingHistory ? (
                      <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                    ) : (
                      <Trash2 className="w-4 h-4 mr-2" />
                    )}
                    <T>Clear History</T>
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle><T>Clear Upload History?</T></AlertDialogTitle>
                    <AlertDialogDescription>
                      <T>This hides completed, stopped, failed, cancelled, and deployed jobs from this page. Deployment audit and update records are preserved. Active jobs are not affected.</T>
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel><T>Keep History</T></AlertDialogCancel>
                    <AlertDialogAction onClick={handleClearHistory}>
                      <T>Clear All</T>
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
            <Button
              onClick={handleRefresh}
              disabled={isRefreshing}
              variant="outline"
              className="border-overlay/10 text-text-secondary hover:bg-overlay/5 hover:border-black/20"
            >
              {isRefreshing ? (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              ) : (
                <RefreshCw className="w-4 h-4 mr-2" />
              )}
              <T>Refresh</T>
            </Button>
          </div>
        }
      />

      {/* Session expired banner */}
      <AnimatePresence>
        {sessionExpired && (
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            className="flex items-start gap-3 p-4 bg-status-warning/10 border border-status-warning/20 rounded-lg"
          >
            <AlertTriangle className="w-5 h-5 text-status-warning flex-shrink-0 mt-0.5" />
            <div className="flex-1">
              <p className="text-status-warning font-medium"><T>Your session has expired</T></p>
              <p className="text-text-secondary text-sm mt-1">
                <T>Job statuses are no longer updating. Sign in again to resume live updates.</T>
              </p>
            </div>
            <Button
              onClick={handleSignInAgain}
              variant="outline"
              className="border-status-warning/30 text-status-warning hover:bg-status-warning/10 flex-shrink-0"
            >
              <T>Sign In Again</T>
            </Button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Error message */}
      <AnimatePresence>
        {error && (
          <motion.div
            role="alert"
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            className="flex items-start gap-3 p-4 bg-status-error/10 border border-status-error/20 rounded-lg"
          >
            <AlertCircle className="w-5 h-5 text-status-error flex-shrink-0 mt-0.5" />
            <div>
              <p className="text-status-error font-medium"><T>Error loading jobs</T></p>
              <p className="text-status-error/70 text-sm mt-1">{error}</p>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Stats */}
      <StatCardGrid columns={4}>
        <AnimatedStatCard
          title={<T>Total</T>}
          value={stats.total}
          icon={Package}
          color="cyan"
          delay={0}
          onClick={() => setFilter('all')}
          isActive={filter === 'all'}
        />
        <AnimatedStatCard
          title={<T>Active</T>}
          value={stats.active}
          icon={Clock}
          color="violet"
          delay={0.1}
          onClick={() => setFilter('active')}
          isActive={filter === 'active'}
        />
        <AnimatedStatCard
          title={<T>Completed</T>}
          value={stats.completed}
          icon={CheckCircle2}
          color="success"
          delay={0.2}
          onClick={() => setFilter('completed')}
          isActive={filter === 'completed'}
        />
        <AnimatedStatCard
          title={<T>Failed</T>}
          value={stats.failed}
          icon={XCircle}
          color="error"
          delay={0.3}
          onClick={() => setFilter('failed')}
          isActive={filter === 'failed'}
        />
      </StatCardGrid>

      {/* Scope toggle: my deployments vs everyone in the tenant */}
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ delay: 0.15 }}
        className="flex items-center gap-2"
        role="tablist"
        aria-label="Choose whose deployments to show"
      >
        {(['mine', 'tenant'] as const).map((scope) => (
          <button
            key={scope}
            role="tab"
            aria-selected={viewScope === scope}
            onClick={() => setViewScope(scope)}
            className={cn(
              'px-4 py-2 rounded-lg text-sm font-medium transition-[background-color,color,border-color] duration-200 focus-visible:ring-2 focus-visible:ring-accent-cyan focus-visible:outline-none',
              viewScope === scope
                ? 'bg-overlay/10 text-text-primary border border-accent-cyan/30'
                : 'bg-overlay/5 text-text-secondary hover:text-text-primary hover:bg-overlay/10 border border-overlay/5'
            )}
          >
            {scope === 'mine' ? <T>My deployments</T> : <T>All in tenant</T>}
          </button>
        ))}
      </motion.div>

      {/* Filters */}
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ delay: 0.2 }}
        className="flex flex-wrap gap-2"
      >
        <div className="flex flex-wrap gap-2" role="tablist" aria-label="Filter uploads by status">
          {filterButtons.map((f) => (
            <button
              key={f}
              ref={filter === f ? selectedStatus : null}
              role="tab"
              aria-selected={filter === f}
              tabIndex={filter === f ? 0 : -1}
              onClick={() => setFilter(f)}
              className={cn(
                'px-4 py-2 rounded-lg text-sm font-medium transition-[background-color,color,border-color] duration-200 focus-visible:ring-2 focus-visible:ring-accent-cyan focus-visible:outline-none',
                filter === f
                  ? 'bg-gradient-to-r from-accent-cyan to-accent-violet text-bg-elevated'
                  : 'bg-overlay/5 text-text-secondary hover:text-text-primary hover:bg-overlay/10 border border-overlay/5'
              )}
            >
              <T>{f.charAt(0).toUpperCase() + f.slice(1)}</T>
            </button>
          ))}
        </div>
        {(updateOnly || companions.length > 0) && (
          <button
            type="button"
            ref={updateOnlyButton}
            aria-pressed={updateOnly}
            onClick={() => setUpdateOnly(current => !current)}
            className={cn(
              'px-4 py-2 rounded-lg text-sm font-medium border focus-visible:ring-2 focus-visible:ring-accent-cyan focus-visible:outline-none',
              updateOnly
                ? 'bg-accent-cyan/10 border-accent-cyan text-text-primary'
                : 'bg-overlay/5 border-overlay/5 text-text-secondary hover:text-text-primary hover:bg-overlay/10'
            )}
          >
            <T>Update Only apps</T>
          </button>
        )}
      </motion.div>

      {/* Jobs list */}
      {filteredJobs.length === 0 && updateOnly ? (
        <AnimatedEmptyState
          icon={Upload}
          title={companions.length === 0
            ? <T>No Update Only apps in the loaded deployments</T>
            : <T>No Update Only apps match this status</T>}
          action={companions.length === 0
            ? { label: <T>Show all app types</T>, onClick: () => {
                setUpdateOnly(false);
                selectedStatus.current?.focus();
              } }
            : { label: <T>Show all statuses</T>, onClick: () => {
                setFilter('all');
                updateOnlyButton.current?.focus();
              } }}
          showOrbs={false}
        />
      ) : filteredJobs.length === 0 ? (
        <AnimatedEmptyState
          icon={Upload}
          title={filter === 'all' ? <T>No uploads yet</T> : <T>No {filter} uploads</T>}
          description={
            filter === 'all'
              ? <T>Add packages from the App Catalog to get started</T>
              : <T>You have no {filter} uploads to display</T>
          }
          color="cyan"
          showOrbs={filter === 'all'}
          action={
            filter === 'all'
              ? {
                  label: <T>Browse App Catalog</T>,
                  onClick: () => router.push('/dashboard/apps'),
                }
              : undefined
          }
        />
      ) : (
        <motion.div
          initial="hidden"
          animate="visible"
          variants={{
            hidden: { opacity: 0 },
            visible: {
              opacity: 1,
              transition: {
                staggerChildren: prefersReducedMotion ? 0 : 0.05
              }
            }
          }}
          className="space-y-4"
        >
          <AnimatePresence mode="popLayout">
            {filteredJobs.map((job, index) => (
              <UploadJobCard
                key={job.id}
                job={job}
                currentUserId={user?.id}
                activeTenantId={isMspUser && selectedTenantId ? selectedTenantId : user?.tenantId}
                index={index}
                isHighlighted={highlightedJobIds.includes(job.id)}
                onCancel={handleCancelJob}
                isCancelling={cancellingJobId === job.id}
                onRedeploy={handleRedeploy}
                isRedeploying={redeployingJobId === job.id}
                onRequestSkipSecurity={(target) => {
                  setSkipError(null);
                  setSkipDialogJob(target);
                }}
                skipUnavailable={skipUnavailable}
                showOwner={viewScope === 'tenant'}
                tenantLabel={managedTenants?.find(tenant => tenant.tenant_id === job.tenant_id)?.display_name || job.tenant_id || null}
                waitOptionsContext={waitOptionsContext}
              />
            ))}
          </AnimatePresence>
        </motion.div>
      )}

      <SkipSecurityCheckDialog
        open={Boolean(skipDialogJob)}
        onOpenChange={(open) => {
          if (!open) {
            setSkipDialogJob(null);
            setSkipError(null);
          }
        }}
        displayName={skipDialogJob?.display_name ?? ''}
        version={skipDialogJob?.version ?? ''}
        architecture={skipDialogJob?.architecture}
        findings={skipDialogJob?.qa_status?.installerFindings}
        isSubmitting={isSkippingSecurity}
        error={skipError}
        unavailable={skipUnavailable}
        onConfirm={handleSkipSecurityCheck}
      />
    </div>
  );
}

function UploadJobCard({
  job,
  currentUserId,
  activeTenantId,
  index,
  isHighlighted,
  onCancel,
  isCancelling,
  onRedeploy,
  isRedeploying,
  onRequestSkipSecurity,
  skipUnavailable,
  showOwner,
  waitOptionsContext,
  tenantLabel,
}: {
  job: PackagingJob;
  currentUserId?: string;
  activeTenantId?: string;
  index: number;
  isHighlighted?: boolean;
  onCancel: (jobId: string, dismiss?: boolean) => void;
  isCancelling?: boolean;
  onRedeploy: (job: PackagingJob, forceCreate?: boolean) => void;
  isRedeploying?: boolean;
  onRequestSkipSecurity?: (job: PackagingJob) => void;
  skipUnavailable?: boolean;
  showOwner?: boolean;
  waitOptionsContext: CustomerJobSnapshot;
  tenantLabel: string | null;
}) {
  const prefersReducedMotion = useReducedMotion();

  const newerVersion = job.status === 'qa_failed' && job.newer_passed_version;
  const superseded = job.status === 'failed' && (job.error_code === 'QA_SUPERSEDED_BY_NEWER_VERSION' || job.error_code === 'QA_RESULT_UNAVAILABLE');
  const securityBlocked = job.status === 'qa_failed' && job.qa_status?.category === 'installer_security_hold';
  const recordedScanMessage = job.status === 'qa_failed' && !job.qa_status
    && job.error_code === 'QA_FAILED_EXECUTION_PROFILE'
    ? recordedScannerMessages.get(job.error_message ?? '') : undefined;
  const installerFindings = job.qa_status?.installerFindings;
  const canSkipSecurityHold =
    !job.security_hold_skip &&
    !job.github_run_id &&
    !job.intune_app_id &&
    job.qa_status?.category === 'installer_security_hold' &&
    (job.status === 'awaiting_qa' ||
      (job.status === 'failed' && job.error_code === 'QA_SECURITY_FLAGGED_CURRENT_VERSION') ||
      job.status === 'qa_failed');
  const progressStatusMessage = ['blocked_upstream', 'awaiting_qa'].includes(job.status)
    ? job.qa_status?.message || 'Validation status is temporarily unavailable. Next event: updated validation information.'
    : (securityBlocked ? job.qa_status?.message : recordedScanMessage) ?? job.status_message;
  const availabilityCode = job.status === 'qa_failed' && job.qa_status?.category === 'unavailable'
    && (job.qa_status.reasonCode === 'VERSION_UNAVAILABLE' || job.qa_status.reasonCode === 'PACKAGE_UNAVAILABLE' || job.qa_status.reasonCode === 'ARCHITECTURE_UNAVAILABLE')
    ? job.qa_status.reasonCode : null;
  const statusConfig = {
    blocked_upstream: { icon: Clock, label: 'Blocked upstream', color: 'text-status-warning', bg: 'bg-status-warning/10', border: 'border-l-status-warning' },
    awaiting_qa: {
      icon: ShieldCheck,
      label: job.qa_status?.category === 'testing' ? 'Testing app'
        : job.qa_status?.category === 'automatic_retry' ? <T>Retry scheduled</T>
        : job.qa_status?.reasonCode === 'PUBLICATION_BLOCKED' ? 'Version not available'
        : job.qa_status?.category === 'unavailable' ? 'Validation status unavailable'
          : ['installer_security_hold', 'source_retry', 'reputation_unknown'].includes(job.qa_status?.category || '') ? 'Validation on hold'
            : 'Waiting for validation',
      color: 'text-accent-violet',
      bg: 'bg-accent-violet/10',
      border: 'border-l-accent-violet',
    },
    qa_failed: {
      icon: XCircle,
      label: securityBlocked ? 'Security check blocked deployment'
        : availabilityCode === 'PACKAGE_UNAVAILABLE' ? 'App not available'
          : availabilityCode === 'VERSION_UNAVAILABLE' ? 'App version not available'
            : availabilityCode === 'ARCHITECTURE_UNAVAILABLE' ? <T>App architecture not available</T> : <T>Deployment stopped</T>,
      color: 'text-status-error',
      bg: 'bg-status-error/10',
      border: 'border-l-status-error',
    },
    queued: {
      icon: Clock,
      label: 'Queued',
      color: 'text-text-secondary',
      bg: 'bg-overlay/5',
      border: 'border-l-overlay/20',
    },
    packaging: {
      icon: Package,
      label: 'Packaging',
      color: 'text-accent-cyan',
      bg: 'bg-accent-cyan/10',
      border: 'border-l-accent-cyan',
    },
    uploading: {
      icon: Upload,
      label: 'Uploading',
      color: 'text-accent-violet',
      bg: 'bg-accent-violet/10',
      border: 'border-l-accent-violet',
    },
    completed: {
      icon: CheckCircle2,
      label: 'Packaged',
      color: 'text-status-success',
      bg: 'bg-status-success/10',
      border: 'border-l-status-success',
    },
    deployed: {
      icon: CheckCircle2,
      label: 'Deployed',
      color: 'text-status-success',
      bg: 'bg-status-success/10',
      border: 'border-l-status-success',
    },
    failed: {
      icon: XCircle,
      label: 'Failed',
      color: 'text-status-error',
      bg: 'bg-status-error/10',
      border: 'border-l-status-error',
    },
    cancelled: {
      icon: Ban,
      label: 'Cancelled',
      color: 'text-status-warning',
      bg: 'bg-status-warning/10',
      border: 'border-l-status-warning',
    },
    duplicate_skipped: {
      icon: AlertCircle,
      label: 'Duplicate Found',
      color: 'text-status-warning',
      bg: 'bg-status-warning/10',
      border: 'border-l-status-warning',
    },
  };

  const config = statusConfig[job.status] || statusConfig.queued;
  const StatusIcon = config.icon;
  const isActive = ACTIVE_DEPLOYMENT_STATUSES.includes(job.status);
  const isStale = !['blocked_upstream', 'awaiting_qa'].includes(job.status) && isActive && (Date.now() - new Date(job.updated_at).getTime()) > 75 * 60 * 1000;
  // Allow cancelling active jobs or dismissing completed/failed jobs
  const isCancellable = ACTIVE_DEPLOYMENT_STATUSES.includes(job.status);
  const isDismissable = ['qa_failed', 'completed', 'failed', 'duplicate_skipped', 'deployed'].includes(job.status);
  const editHref = currentUserId && job.user_id === currentUserId && activeTenantId && job.tenant_id === activeTenantId &&
    job.status === 'deployed' && job.intune_app_id && job.winget_id && job.app_source !== 'store' &&
    hasDeploymentEditLink(job.winget_id, job.package_config?.appSource, job.package_config?.sourceType)
    ? `/dashboard/apps?deploy=${encodeURIComponent(job.winget_id)}&intuneAppId=${encodeURIComponent(job.intune_app_id)}`
    : null;
  const canRemove = !!currentUserId && job.user_id === currentUserId && (isCancellable || isDismissable);
  // Automatic jobs store policy settings, not a resubmittable cart item.
  // Companions have a separate retry path that rebuilds their item from the job.
  const policyRetry = !!(job.is_auto_update || job.auto_update_policy_id) &&
    splitAppRole(job.package_config) !== 'companion';
  const heldUpload = job.app_source !== 'store' && job.package_config?.appSource !== 'store' &&
    !hasLocalCheckpoint(job) && splitResultUncertain(job);

  const itemVariants = {
    hidden: { opacity: 0, y: prefersReducedMotion ? 0 : 20 },
    visible: {
      opacity: 1,
      y: 0,
      transition: prefersReducedMotion ? { duration: 0.15 } : {
        duration: 0.4,
        ease: [0.25, 0.46, 0.45, 0.94] as const
      }
    },
    exit: {
      opacity: 0,
      scale: prefersReducedMotion ? 1 : 0.95,
      transition: { duration: prefersReducedMotion ? 0.1 : 0.2 }
    }
  };

  return (
    <motion.div
      layout
      variants={itemVariants}
      className={cn(
        'glass-light border border-l-[3px] rounded-xl p-6 transition-[border-color,box-shadow,background-color] contain-layout',
        config.border,
        isHighlighted
          ? 'border-accent-cyan/50 border-l-accent-cyan ring-1 ring-accent-cyan/20 shadow-glow-cyan'
          : 'border-overlay/5 hover:border-overlay/10'
      )}
    >
      <div className="flex items-start gap-4">
        {/* Icon */}
        <div
          className={cn(
            'w-12 h-12 rounded-xl flex items-center justify-center flex-shrink-0 shadow-sm relative',
            config.bg,
            (installerFindings || securityBlocked) && 'hidden sm:flex'
          )}
        >
          <StatusIcon className={cn('w-6 h-6', config.color)} />
          {isActive && job.status !== 'queued' && !prefersReducedMotion && (
            <motion.span
              className="absolute inset-0 rounded-xl"
              animate={{
                boxShadow: [
                  `0 0 0 0px ${job.status === 'uploading' ? 'rgba(124, 58, 237, 0.3)' : 'rgba(8, 145, 178, 0.3)'}`,
                  `0 0 0 6px ${job.status === 'uploading' ? 'rgba(124, 58, 237, 0)' : 'rgba(8, 145, 178, 0)'}`,
                  `0 0 0 0px ${job.status === 'uploading' ? 'rgba(124, 58, 237, 0.3)' : 'rgba(8, 145, 178, 0.3)'}`,
                ],
              }}
              transition={{ duration: 2, repeat: Infinity, ease: 'easeInOut' }}
            />
          )}
        </div>

        {/* Content */}
        <div className="flex-1 min-w-0">
          <div className="flex flex-col sm:flex-row sm:flex-wrap items-start justify-between gap-4">
            <div className="min-w-0 max-w-full sm:flex-1 sm:basis-40 [overflow-wrap:anywhere]">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-text-primary text-[15px] font-semibold [overflow-wrap:anywhere]">{job.display_name}</h3>
                {splitAppRole(job.package_config) === 'companion' && (
                  <StatusBadge tone="neutral" className="text-text-secondary"><T>Update Only</T></StatusBadge>
                )}
                {job.app_source !== 'store' && job.package_config?.psadtConfig?.restartRequired === true && (
                  <StatusBadge tone="neutral" className="text-text-secondary"><T>Restart required</T></StatusBadge>
                )}
              </div>
              <p className="text-text-secondary text-sm mt-0.5">
                {job.publisher}
                {job.app_source !== 'store' && job.installer_type && (
                  <><span className="text-overlay/20"> | </span>v{job.version}</>
                )}
                <span className="text-overlay/20"> | </span>{job.architecture}
              </p>
              <p className="text-text-muted text-xs mt-0.5">
                {tenantLabel ? <T>Tenant: <Var>{tenantLabel}</Var></T> : <T>Destination tenant unavailable</T>}
              </p>
              {showOwner && job.user_email && (
                <p className="text-text-muted text-xs mt-0.5">
                  <T>Deployed by <Var>{job.user_email}</Var></T>
                </p>
              )}
              {/* Assignments */}
              {job.package_config?.assignments && job.package_config.assignments.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 mt-2">
                  {job.package_config.assignments.map((assignment, idx) => (
                    <span
                      key={idx}
                      className={cn(
                        'inline-flex max-w-full items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium border',
                        assignment.intent === 'required'
                          ? 'bg-accent-cyan/10 text-accent-cyan border-accent-cyan/20'
                          : assignment.intent === 'available'
                            ? 'bg-status-success/10 text-status-success border-status-success/20'
                            : 'bg-status-error/10 text-status-error border-status-error/20'
                      )}
                    >
                      {assignment.type === 'allUsers' && <Users className="w-3 h-3" />}
                      {assignment.type === 'allDevices' && <Monitor className="w-3 h-3" />}
                      {assignment.type === 'group' && <UserCircle className="w-3 h-3" />}
                      {assignment.type === 'allUsers' && <T>All Users</T>}
                      {assignment.type === 'allDevices' && <T>All Devices</T>}
                      {assignment.type === 'group' && (assignment.groupName || <T>Group</T>)}
                      <span className="text-text-muted">({assignment.intent})</span>
                    </span>
                  ))}
                </div>
              )}
            </div>
            <div className="flex max-w-full flex-wrap items-center gap-2 sm:shrink-0">
              {canRemove && (
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button
                      size="sm"
                      variant="outline"
                      className={cn(
                        isDismissable
                          ? "border-overlay/10 text-text-secondary hover:bg-overlay/10 hover:border-black/20"
                          : "border-status-error/30 text-status-error hover:bg-status-error/10 hover:border-status-error/50"
                      )}
                      disabled={isCancelling}
                    >
                      {isCancelling ? (
                        <Loader2 className="w-4 h-4 animate-spin mr-2" />
                      ) : isDismissable ? (
                        <XCircle className="w-4 h-4 mr-2" />
                      ) : (
                        <Ban className="w-4 h-4 mr-2" />
                      )}
                      {isDismissable ? <T>Dismiss</T> : <T>Cancel</T>}
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>
                        {isDismissable ? <T>Dismiss Job?</T> : <T>Cancel Upload?</T>}
                      </AlertDialogTitle>
                      <AlertDialogDescription>
                        {isDismissable
                          ? <T>Dismiss <Var>{job.display_name}</Var> from this list? Its deployment audit and update records will be preserved.</T>
                          : <T>Are you sure you want to cancel the upload for <Var>{job.display_name}</Var>? This action cannot be undone.</T>
                        }
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>
                        {isDismissable ? <T>Keep</T> : <T>Keep Running</T>}
                      </AlertDialogCancel>
                      <AlertDialogAction onClick={() => onCancel(job.id, isDismissable)}>
                        {isDismissable ? <T>Dismiss</T> : <T>Cancel Upload</T>}
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              )}
              <span
                className={cn(
                  'max-w-full sm:whitespace-nowrap px-3 py-1.5 rounded-full text-xs font-semibold flex items-center gap-1.5 relative overflow-hidden',
                  config.bg,
                  config.color
                )}
              >
                {isActive && job.status !== 'queued' ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : job.status === 'queued' ? (
                  <Clock className="w-3 h-3" />
                ) : (
                  <StatusIcon className="w-3 h-3" />
                )}
                {config.label}
                {isActive && !prefersReducedMotion && (
                  <motion.span
                    className="absolute inset-0 bg-gradient-to-r from-transparent via-white/10 to-transparent"
                    animate={{ x: ['-100%', '100%'] }}
                    transition={{ duration: 2, repeat: Infinity, ease: 'linear', repeatDelay: 1 }}
                  />
                )}
              </span>
              {isStale && (
                <span
                  className="px-2 py-1 rounded-full text-xs font-medium bg-status-warning/10 text-status-warning cursor-help"
                  title="This job has been inactive for over 75 minutes. The workflow may have stalled. Refresh before cancelling or retrying."
                >
                  <T>Stale</T>
                </span>
              )}
            </div>
          </div>

          {/* Progress Stepper for active and failed jobs */}
          {(isActive || job.status === 'failed' || job.status === 'qa_failed') && (
            <div className={installerFindings ? 'hidden sm:block' : 'contents'}>
              <ProgressStepper
                progress={job.progress_percent}
                status={job.status}
                statusMessage={progressStatusMessage}
                startTime={['blocked_upstream', 'awaiting_qa'].includes(job.status)
                  ? job.qa_requested_at || job.created_at
                  : job.packaging_started_at || job.qa_requested_at || job.created_at}
                endTime={['failed', 'qa_failed'].includes(job.status) ? job.completed_at : null}
                errorStage={job.error_stage}
                qaRequired={Boolean(
                  job.qa_requested_at ||
                  job.qa_completed_at ||
                  job.qa_candidate_id ||
                  ['blocked_upstream', 'awaiting_qa', 'qa_failed'].includes(job.status)
                )}
                qaHref={job.qa_candidate_id ? '/qa' : undefined}
              />
            </div>
          )}
          {installerFindings && (
            <>
              <div className="mt-3 space-y-1 text-sm sm:hidden">
                <p aria-live="polite">{job.qa_status?.message}</p>
                {job.qa_candidate_id && (
                  <Link href="/qa" className="inline-flex min-h-8 items-center gap-1 text-xs font-medium text-text-primary underline underline-offset-2">
                    <T>View installation test</T><ExternalLink className="h-3 w-3" aria-hidden="true" />
                  </Link>
                )}
              </div>
              <section aria-label="VirusTotal findings" className="mt-3 rounded-lg border border-overlay/10 bg-overlay/5 p-3 text-sm">
                <h4 className="font-medium text-text-primary"><T>VirusTotal findings</T></h4>
                <dl className="mt-2 grid grid-cols-3 gap-2">
                  <div>
                    <dt className="text-xs text-text-muted"><T>Malicious</T></dt>
                    <dd className="font-semibold tabular-nums text-text-primary">{installerFindings.malicious ?? <T>Unavailable</T>}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-text-muted"><T>Suspicious</T></dt>
                    <dd className="font-semibold tabular-nums text-text-primary">{installerFindings.suspicious ?? <T>Unavailable</T>}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-text-muted"><T>Total engines</T></dt>
                    <dd className="font-semibold tabular-nums text-text-primary">{installerFindings.totalEngines ?? <T>Unavailable</T>}</dd>
                  </div>
                </dl>
                <div className="mt-1 flex flex-wrap items-center gap-x-4 text-xs">
                  <span className="text-text-muted">
                    {installerFindings.analyzedAt ? (
                      <>
                        <T>Analyzed on</T>{' '}
                        <time dateTime={installerFindings.analyzedAt} translate="no">
                          {new Date(installerFindings.analyzedAt).toLocaleDateString(undefined, { timeZone: 'UTC' })}
                        </time>
                      </>
                    ) : <T>Analysis date unavailable</T>}
                  </span>
                  <a className="inline-flex min-h-8 items-center gap-1 font-medium text-text-primary underline underline-offset-2"
                    href={installerFindings.reportUrl} target="_blank" rel="noopener noreferrer">
                    <T>View VirusTotal report</T><ExternalLink className="h-3 w-3" aria-hidden="true" />
                  </a>
                </div>
                {canSkipSecurityHold && onRequestSkipSecurity && (
                  <SkipSecurityHoldPrompt
                    variant="findings"
                    unavailable={Boolean(skipUnavailable)}
                    onRequest={() => onRequestSkipSecurity(job)}
                  />
                )}
              </section>
            </>
          )}
          {!installerFindings && canSkipSecurityHold && onRequestSkipSecurity && (
            <SkipSecurityHoldPrompt
              variant="standalone"
              unavailable={Boolean(skipUnavailable)}
              onRequest={() => onRequestSkipSecurity(job)}
            />
          )}
          {job.security_hold_skip && (
            <div className="mt-3 rounded-lg border border-status-warning/25 bg-status-warning/10 px-3 py-2 text-xs text-status-warning flex items-center gap-2">
              <ShieldAlert className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
              <span>
                <T>Security check skipped by</T>{' '}
                <span className="font-semibold" translate="no">{job.security_hold_skip.actor}</span>{' '}
                <T>on</T>{' '}
                <time dateTime={job.security_hold_skip.skippedAt} translate="no">
                  {new Date(job.security_hold_skip.skippedAt).toLocaleDateString(undefined, { timeZone: 'UTC' })}
                </time>
              </span>
            </div>
          )}
          {['blocked_upstream', 'awaiting_qa'].includes(job.status) && job.qa_status?.nextEventAt && Number.isFinite(Date.parse(job.qa_status.nextEventAt)) && (
            <p className="mt-2 text-xs text-text-muted">
              {Date.parse(job.qa_status.nextEventAt) <= Date.now()
                ? <T>Next check due since</T>
                : <T>Next check scheduled for</T>}{' '}
              <time dateTime={job.qa_status.nextEventAt} translate="no">
                {new Date(job.qa_status.nextEventAt).toLocaleString()}
              </time>
            </p>
          )}

          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-text-muted">
            <span title={job.id} translate="no">Support ID: {job.id.slice(0, 8)}</span>
          </div>

          <CustomerWaitOptions job={job} context={waitOptionsContext} />

          {/* Error message */}
          {['failed', 'qa_failed'].includes(job.status) && (job.error_message || job.error_code || job.status_message) && (
            <ErrorDisplay
              errorMessage={availabilityCode || superseded
                ? (job.qa_status?.message || job.error_message || job.status_message)
                : (recordedScanMessage || job.error_message || job.status_message)}
              errorStage={job.error_stage}
              errorCategory={job.error_category}
              errorCode={availabilityCode || job.error_code}
              errorDetails={job.error_details}
              securityBlocked={securityBlocked}
              recordedScannerWait={Boolean(recordedScanMessage)}
            />
          )}

          {['failed', 'qa_failed'].includes(job.status) && job.package_config?.appSource === 'store' && !isStoreDeployErrorCode(job.error_code) && (
            <p className="mt-3 text-xs text-text-muted">
              <T>This Microsoft Store app may already exist in Intune. Check Intune for it before deploying it again.</T>
            </p>
          )}

          {heldUpload && ['failed', 'qa_failed', 'cancelled'].includes(job.status) && (
            <p className="mt-3 text-xs text-text-muted">
              <T>This deployment may already exist in Intune. Check Intune before deploying it again.</T>
            </p>
          )}

          {newerVersion && (
            <p className="mt-3 text-sm text-text-primary">
              <T>Version <Var>{newerVersion}</Var> passed validation and can be deployed.</T>
            </p>
          )}
          {superseded || newerVersion ? (
            <div className="mt-3">
              <Button asChild size="sm" variant="outline" className="border-accent-cyan/30 text-accent-cyan bg-accent-cyan/5 hover:bg-accent-cyan/10">
                <Link href={`/dashboard/apps?search=${encodeURIComponent(job.winget_id)}`}>
                  <T>Choose a newer version</T>
                </Link>
              </Button>
            </div>
          ) : ['failed', 'qa_failed'].includes(job.status) && !heldUpload && policyRetry ? (
            <div className="mt-3">
              <Link className="text-sm text-accent-cyan hover:underline" href="/dashboard/updates">
                <T>Review in App Updates</T>
              </Link>
            </div>
          ) : ['failed', 'qa_failed'].includes(job.status) && !heldUpload &&
              (hasLocalCheckpoint(job) ? canResumeLocalJob(job) : job.error_code !== 'WORKFLOW_RESULT_UNKNOWN') &&
              !isIntuneApprovalFailure(job) && storeFailureAllowsRetry(job.error_code, job.package_config?.appSource) && (
            <div className="mt-3">
              <Button
                size="sm"
                variant="outline"
                className="border-accent-cyan/30 text-accent-cyan bg-accent-cyan/5 hover:bg-accent-cyan/10"
                onClick={() => onRedeploy(job, false)}
                disabled={isRedeploying}
              >
                {isRedeploying ? <Loader2 className="w-3 h-3 animate-spin mr-1.5" /> : <RefreshCw className="w-3 h-3 mr-1.5" />}
                <T>Retry safely</T>
              </Button>
            </div>
          )}

          {/* Cancelled info */}
          {job.status === 'cancelled' && (
            <div className="mt-4 p-3 bg-status-warning/10 border border-status-warning/20 rounded-lg">
              <div className="flex items-start gap-2">
                <Ban className="w-4 h-4 text-status-warning flex-shrink-0 mt-0.5" />
                <div className="text-sm">
                  <p className="text-status-warning">
                    <T>This job was cancelled</T>
                    {job.cancelled_by && <> <T>by <Var>{job.cancelled_by}</Var></T></>}
                  </p>
                  {job.cancelled_at && (
                    <p className="text-status-warning/70 text-xs mt-1">
                      <T>Cancelled at:</T> {new Date(job.cancelled_at).toLocaleString()}
                    </p>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Duplicate found - show existing app link and force deploy option */}
          {job.status === 'duplicate_skipped' && (() => {
            const details = job.error_details as Record<string, unknown> | undefined;
            const existingVersion = details?.existingVersion ? String(details.existingVersion) : null;
            return (
            <div className="mt-4 p-3 bg-status-warning/10 border border-status-warning/20 rounded-lg">
              <div className="flex items-start gap-2">
                <AlertCircle className="w-4 h-4 text-status-warning flex-shrink-0 mt-0.5" />
                <div className="flex-1">
                  <p className="text-status-warning font-medium text-sm">
                    <T>Duplicate app already exists in Intune</T>
                  </p>
                  <p className="text-status-warning/70 text-xs mt-1">
                    <T>An app with the same name and Winget ID was found in your tenant.</T>
                    {existingVersion && (
                      <span> <T>Existing version: <Var>{existingVersion}</Var></T></span>
                    )}
                  </p>
                  <div className="flex items-center gap-3 mt-3">
                    {job.intune_app_url && (
                      <a
                        href={job.intune_app_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-status-warning/20 text-status-warning hover:bg-status-warning/30 transition-colors"
                      >
                        <ExternalLink className="w-3 h-3" />
                        <T>View existing app</T>
                      </a>
                    )}
                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                    <Button
                      size="sm"
                      variant="outline"
                      className="border-accent-cyan/30 text-accent-cyan hover:bg-accent-cyan/10 hover:border-accent-cyan/50 text-xs"
                      disabled={isRedeploying}
                    >
                      {isRedeploying ? (
                        <Loader2 className="w-3 h-3 animate-spin mr-1.5" />
                      ) : (
                        <Play className="w-3 h-3 mr-1.5" />
                      )}
                      <T>Deploy as new app anyway</T>
                    </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle><T>Create a second Intune app?</T></AlertDialogTitle>
                          <AlertDialogDescription>
                            <T><Var>{job.display_name}</Var> already exists in this tenant. Deploying it again creates a separate app with its own assignments.</T>
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel><T>Keep existing app</T></AlertDialogCancel>
                          <AlertDialogAction onClick={() => onRedeploy(job, true)}><T>Deploy as new app</T></AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  </div>
                </div>
              </div>
            </div>
            );
          })()}

          {/* Warnings - partial success (e.g., assignments could not be applied) */}
          {(() => {
            const warnings = Array.isArray(job.warnings) ? job.warnings.filter((w): w is string => typeof w === 'string') : [];
            return warnings.length > 0 && job.status === 'deployed' ? (
            <div className="mt-4 p-3 bg-status-warning/[0.08] border border-status-warning/20 rounded-lg">
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-status-warning shrink-0 mt-0.5" />
                <div className="text-sm text-text-secondary">
                  {warnings.map((warning, i) => (
                    <p key={i} className={i > 0 ? 'mt-1' : ''}>{warning}</p>
                  ))}
                  {canResumeLocalJob(job) && (
                    <Button className="mt-2" size="sm" variant="outline" disabled={isRedeploying}
                      onClick={() => onRedeploy(job, false)}>
                      <T>Retry configuration on this app</T>
                    </Button>
                  )}
                </div>
              </div>
            </div>
            ) : null;
          })()}

          {/* Success - deployed to Intune */}
          {(job.intune_app_url || editHref) && job.status !== 'duplicate_skipped' && (
            <div className="mt-4 p-3 bg-status-success/[0.05] border border-status-success/10 rounded-lg">
              {job.intune_app_url && <a
                href={job.intune_app_url}
                target="_blank"
                rel="noopener noreferrer"
                className="me-4 inline-flex items-center gap-2 text-accent-cyan hover:text-accent-cyan-bright text-sm font-medium transition-colors"
              >
                <ExternalLink className="w-4 h-4" />
                <T>View in Intune Portal</T>
                <ChevronRight className="w-4 h-4" />
              </a>}
              {editHref && (
                <Link href={editHref} className="inline-flex items-center gap-2 text-accent-cyan hover:text-accent-cyan-bright text-sm font-medium">
                  <T>Edit app in IntuneGet</T>
                  <ChevronRight className="w-4 h-4" />
                </Link>
              )}
              {job.intune_app_id && job.status === 'deployed' && (
                <EspProfileSelector mode="post-deploy" intuneAppId={job.intune_app_id} />
              )}
            </div>
          )}

          {/* Timestamps */}
          <div className="mt-5 pt-4 border-t border-overlay/[0.05] flex items-center gap-4 text-xs text-text-muted">
            <span title={new Date(job.created_at).toLocaleString()}>
              <T>Created:</T> {formatRelativeTime(job.created_at)}
            </span>
            {job.completed_at && (
              <span title={new Date(job.completed_at).toLocaleString()}>
                <T>Completed:</T> {formatRelativeTime(job.completed_at)}
              </span>
            )}
          </div>
        </div>
      </div>
    </motion.div>
  );
}
