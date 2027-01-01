import { isIntuneApprovalFailure } from '@/lib/intune-approval';
import { repairStepsFromWarnings, storedRepairSteps } from '@/packager/src/configuration-repair';
import { publicationVersion } from '@/packager/src/activation-checkpoint';

interface RetryJob {
  status: string;
  updated_at: string;
  intune_app_id?: string | null;
  packager_id?: string | null;
  github_run_id?: number | string | null;
  github_run_url?: string | null;
  callback_run_id?: string | null;
  cancelled_at?: string | null;
  archived_at?: string | null;
  is_auto_update?: boolean | null;
  auto_update_policy_id?: string | null;
  app_source?: string | null;
  error_category?: string | null;
  error_code?: string | null;
  error_details?: unknown;
  warnings?: unknown;
  package_config?: unknown;
}

export function hasLocalCheckpoint(job: RetryJob) {
  return !!job.packager_id && !!job.intune_app_id;
}

export function canResumeLocalJob(job: RetryJob) {
  const config = job.package_config;
  const details = job.error_details;
  if (!hasLocalCheckpoint(job) || !job.updated_at || job.github_run_id || job.github_run_url ||
      job.callback_run_id || job.archived_at || job.cancelled_at || job.is_auto_update ||
      job.auto_update_policy_id || (job.error_code && !(job.status === 'failed' && publicationVersion(job))) || isIntuneApprovalFailure(job) ||
      (details && typeof details === 'object' && 'workflow_dispatch_unconfirmed_at' in details) ||
      (job.app_source && job.app_source !== 'win32') ||
      !config || typeof config !== 'object' || Array.isArray(config) ||
      ('appSource' in config && config.appSource !== 'win32') ||
      ('updateMode' in config && config.updateMode !== 'create') ||
      'pendingPackagerPolicy' in config) return false;

  const stored = config as Record<string, unknown>;
  if (job.status === 'failed') return stored.localConfigurationRepair !== true || !!storedRepairSteps(stored);
  return job.status === 'deployed' && !!repairStepsFromWarnings(stored, job.warnings);
}
