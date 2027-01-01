/**
 * Job Poller - Polls for queued jobs and handles claiming
 * Supports both direct Supabase access and HTTP API communication
 */

import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { PackagerConfig } from './config.js';
import { createLogger, Logger } from './logger.js';
import { isTerminal, isTransient, resultRetryDelays, resultTimeout } from './result-retry.js';
import { ApiClient } from './api-client.js';
import {
  activationCheckpoint, type ConfigurationClaim, configurationCheckpoint, ownsConfiguration,
  pendingActivation, unknownResult, validConfigurationClaim,
} from './activation-checkpoint.js';
import { availableJobs, claimJob, ordinaryQueue, recoveryOwner, waitingForRecovery } from './job-claim.js';

export interface PackagingJob {
  id: string;
  user_id: string;
  user_email: string;
  tenant_id: string;
  winget_id: string;
  version: string;
  display_name: string;
  publisher: string;
  architecture: string;
  installer_type: string;
  installer_url: string;
  installer_sha256: string;
  install_command: string;
  uninstall_command: string;
  install_scope: string;
  detection_rules: unknown[];
  package_config: unknown;
  intune_app_id?: string | null;
  error_code?: string | null;
  error_category?: string | null;
  error_details?: unknown;
  is_auto_update?: boolean | number | null;
  status: string;
  progress_percent: number;
  progress_message?: string;
  error_message?: string;
  packager_id?: string;
  packager_heartbeat_at?: string;
  claimed_at?: string;
  created_at: string;
}

export interface JobClaimResult {
  claimed: boolean;
  job?: PackagingJob;
  error?: string;
}

export type JobHandler = (job: PackagingJob) => Promise<void>;

/**
 * Drops the editor-only "Use tenant name" marker from a claimed job's psadtConfig.
 * Packaging must never see it. Returns the same job when it is absent.
 */
export function withoutTenantCompanyMarker(job: PackagingJob): PackagingJob {
  const packageConfig = job.package_config;
  if (!packageConfig || typeof packageConfig !== 'object' || Array.isArray(packageConfig)) return job;
  const psadtConfig = (packageConfig as Record<string, unknown>).psadtConfig;
  if (!psadtConfig || typeof psadtConfig !== 'object' || !('brandingCompanyNameFromTenant' in psadtConfig)) return job;
  const { brandingCompanyNameFromTenant: _marker, ...rest } = psadtConfig as Record<string, unknown>;
  return { ...job, package_config: { ...packageConfig, psadtConfig: rest } };
}

export class JobPoller {
  private supabase: SupabaseClient | null = null;
  private apiClient: ApiClient | null = null;
  private config: PackagerConfig;
  private logger: Logger;
  private isRunning: boolean = false;
  private pollTimeout: NodeJS.Timeout | null = null;
  private currentClaim: Pick<PackagingJob, 'id' | 'intune_app_id'> | null = null;

  constructor(config: PackagerConfig) {
    if (config.packagerId === recoveryOwner) throw new Error('Reserved packager ID');
    this.config = config;
    this.logger = createLogger('JobPoller');

    // Initialize the appropriate client based on mode
    if (config.mode === 'api') {
      this.apiClient = new ApiClient(config);
      this.logger.info('Using HTTP API mode');
    } else {
      this.supabase = createClient(config.supabase.url, config.supabase.serviceRoleKey, {
        ...(config.proxy?.enabled ? { global: { fetch: config.proxy.webFetch } } : {}),
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      });
      this.logger.info('Using Supabase mode');
    }
  }

  /**
   * Start polling for jobs
   */
  async start(handler: JobHandler): Promise<void> {
    if (this.isRunning) {
      this.logger.warn('Poller already running');
      return;
    }

    this.isRunning = true;
    this.logger.info('Starting job poller', {
      packagerId: this.config.packagerId,
      pollInterval: this.config.polling.interval,
    });

    // Initial poll
    await this.poll(handler);

    // Schedule recurring polls
    this.schedulePoll(handler);
  }

  /**
   * Stop polling
   */
  stop(): void {
    this.isRunning = false;
    if (this.pollTimeout) {
      clearTimeout(this.pollTimeout);
      this.pollTimeout = null;
    }
    this.logger.info('Job poller stopped');
  }

  /**
   * Schedule the next poll
   */
  private schedulePoll(handler: JobHandler): void {
    if (!this.isRunning) return;

    this.pollTimeout = setTimeout(async () => {
      await this.poll(handler);
      this.schedulePoll(handler);
    }, this.config.polling.interval);
  }

  /**
   * Poll for a job and process it
   */
  private async poll(handler: JobHandler): Promise<void> {
    // Skip if already processing a job
    if (this.currentClaim) {
      this.logger.debug('Skipping poll - already processing job', { jobId: this.currentClaim.id });
      return;
    }

    try {
      // First, recover any stale jobs (claimed but no recent heartbeat)
      await this.recoverStaleJobs();

      // Try to claim a queued job
      const result = await this.claimNextJob();

      if (result.claimed && result.job) {
        this.currentClaim = { id: result.job.id, intune_app_id: result.job.intune_app_id };
        this.logger.info('Claimed job', {
          jobId: result.job.id,
          wingetId: result.job.winget_id,
          displayName: result.job.display_name,
        });

        let heartbeatInterval: NodeJS.Timeout | undefined;
        try {
          heartbeatInterval = this.startHeartbeat(result.job.id);
          await handler(result.job);
        } catch (error) {
          this.logger.error('Job processing failed', {
            jobId: result.job.id,
            error: error instanceof Error ? error.message : String(error),
          });

          // Mark job as failed
          await this.updateJobStatus(result.job.id, 'failed', {
            error_message: error instanceof Error ? error.message : String(error),
          });
        } finally {
          clearInterval(heartbeatInterval);
          this.currentClaim = null;
        }
      }
    } catch (error) {
      this.logger.error('Poll error', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Claim the next available queued job
   */
  private async claimNextJob(): Promise<JobClaimResult> {
    // Use API client if in API mode, otherwise Supabase directly
    const result = this.apiClient ? await this.claimNextJobViaApi() : await this.claimNextJobViaSupabase();
    return result.job ? { ...result, job: withoutTenantCompanyMarker(result.job) } : result;
  }

  /**
   * Claim next job via HTTP API
   */
  private async claimNextJobViaApi(): Promise<JobClaimResult> {
    try {
      // Get queued jobs
      const jobs = await this.apiClient!.getQueuedJobs(1);

      if (jobs.length === 0) {
        this.logger.debug('No queued jobs available');
        return { claimed: false };
      }

      const job = jobs[0];

      // Try to claim the job
      const result = await this.apiClient!.claimJob(job.id, job.intune_app_id);

      if (!result.claimed) {
        this.logger.debug('Failed to claim job (likely claimed by another packager)', {
          jobId: job.id,
        });
        return { claimed: false };
      }

      return { claimed: true, job: result.job };
    } catch (error) {
      this.logger.error('Failed to claim job via API', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { claimed: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Claim next job via Supabase
   */
  private async claimNextJobViaSupabase(): Promise<JobClaimResult> {
    // Apply eligibility before the limit, including recoveries during a rolling upgrade.
    const { data: jobs, error: fetchError } = await this.supabase!
      .from('packaging_jobs')
      .select('id,intune_app_id')
      .or(availableJobs)
      .is('archived_at', null)
      .is('cancelled_at', null)
      .order('created_at', { ascending: true })
      .limit(1);

    if (fetchError) {
      this.logger.error('Failed to fetch queued jobs', { error: fetchError.message });
      return { claimed: false, error: fetchError.message };
    }

    if (!jobs || jobs.length === 0) {
      this.logger.debug('No queued jobs available');
      return { claimed: false };
    }

    const job = jobs[0];
    const { data, conditions } = claimJob(this.config.packagerId, job.intune_app_id);
    const write = this.supabase!
      .from('packaging_jobs')
      .update(data)
      .eq('id', job.id);
    for (const [field, value] of Object.entries(conditions)) {
      if (value === null) write.is(field, null);
      else write.eq(field, value);
    }
    const { data: claimedJob, error: claimError } = await write.select().single();

    if (claimError) {
      // Job was already claimed by another packager
      this.logger.debug('Failed to claim job (likely claimed by another packager)', {
        jobId: job.id,
      });
      return { claimed: false };
    }

    if (!claimedJob) return { claimed: false };
    const claimed = withoutTenantCompanyMarker(claimedJob as PackagingJob);
    if (!await this.curatedInstallerSecurityEligible(claimed)) {
      // This client can claim directly without the website route. Never hand
      // held bytes to the execution handler, even if persisting the wait fails.
      try {
        const message = 'Installer security verification is unavailable or on hold.';
        const { data: waiting, error } = await this.supabase!
          .from('packaging_jobs')
          .update(claimed.intune_app_id ? {
            status: 'failed', error_message: message, completed_at: new Date().toISOString(),
          } : { status: 'awaiting_qa', status_message: message,
            completed_at: null, packager_id: null, packager_heartbeat_at: null, claimed_at: null, packaging_started_at: null })
          .eq('id', claimed.id).eq('status', data.status)
          .eq('packager_id', this.config.packagerId).eq('claimed_at', data.claimed_at)
          .select('id').maybeSingle();
        if (error || !waiting) this.logger.error('Could not preserve the curated installer security wait');
      } catch {
        this.logger.error('Could not preserve the curated installer security wait');
      }
      return { claimed: false, error: 'Curated installer security verification is unavailable or on hold.' };
    }
    return { claimed: true, job: claimed };
  }

  private async curatedInstallerSecurityEligible(job: PackagingJob): Promise<boolean> {
    const config = job.package_config && typeof job.package_config === 'object' && !Array.isArray(job.package_config)
      ? job.package_config as Record<string, unknown> : {};
    if (!job.winget_id.toLowerCase().startsWith('intuneget.curated.') && config.sourceType !== 'curated') return true;
    const hash = typeof job.installer_sha256 === 'string' ? job.installer_sha256.toLowerCase() : '';
    if (hash.length !== 64 || !/^[a-f0-9]{64}$/.test(hash) || hash === '0'.repeat(64)) return false;
    try {
      const { data, error } = await this.supabase!.from('qa_installer_security_holds')
        .select('sha256').eq('sha256', hash).is('released_at', null);
      if (error || !Array.isArray(data) || data.some(row => !row || typeof row.sha256 !== 'string' ||
          row.sha256.length !== 64 || !/^[a-f0-9]{64}$/.test(row.sha256))) return false;
      return !data.some(row => row.sha256 === hash);
    } catch {
      return false;
    }
  }

  /**
   * Recover jobs that were claimed but haven't received a heartbeat
   * Note: In API mode, the web app handles stale job recovery
   */
  private async recoverStaleJobs(): Promise<void> {
    // In API mode, stale job recovery is handled by the web app
    if (this.apiClient) {
      this.logger.debug('Stale job recovery is handled by the web app in API mode');
      return;
    }

    const staleThreshold = new Date(Date.now() - this.config.polling.staleJobTimeout).toISOString();

    // Preserve app checkpoints when reclaiming an interrupted upload.
    const { data: staleJobs, error } = await this.supabase!
      .from('packaging_jobs')
      .select('id, status, packager_id, winget_id, packager_heartbeat_at, intune_app_id')
      .in('status', ['packaging', 'uploading'])
      .is('archived_at', null)
      .is('cancelled_at', null)
      .lt('packager_heartbeat_at', staleThreshold);

    if (error) {
      this.logger.error('Failed to check for stale jobs', { error: error.message });
      return;
    }

    if (staleJobs && staleJobs.length > 0) {
      this.logger.warn(`Found ${staleJobs.length} stale job(s), recovering...`);

      for (const job of staleJobs) {
        // With no checkpoint, a lost create response may have left an orphan.
        if (job.status === 'uploading' && (!job.intune_app_id || !job.packager_id)) continue;
        const reset = this.supabase!
          .from('packaging_jobs')
          .update(job.intune_app_id ? waitingForRecovery : ordinaryQueue)
          .eq('id', job.id)
          .eq('status', job.status)
          .is('archived_at', null)
          .is('cancelled_at', null)
          .eq('packager_heartbeat_at', job.packager_heartbeat_at);
        if (job.intune_app_id) {
          reset.eq('intune_app_id', job.intune_app_id).eq('app_source', 'win32')
            .is('github_run_id', null).is('callback_run_id', null);
        } else reset.is('intune_app_id', null);
        const owned = job.packager_id === null
          ? reset.is('packager_id', null)
          : reset.eq('packager_id', job.packager_id);
        const { data, error: resetError } = await owned.select('id');

        if (resetError) {
          this.logger.error('Failed to recover stale job', {
            jobId: job.id,
            error: resetError.message,
          });
        } else if (data?.length) {
          this.logger.info('Recovered stale job', {
            jobId: job.id,
            wingetId: job.winget_id,
            previousPackager: job.packager_id,
          });
        }
      }
    }
  }

  /**
   * Start sending heartbeats for a job
   */
  private startHeartbeat(jobId: string): NodeJS.Timeout {
    // The server recovers jobs after five minutes even if the local timeout is longer.
    const heartbeatInterval = Math.min(60_000, Math.floor(this.config.polling.staleJobTimeout / 3));

    return setInterval(async () => {
      await this.sendHeartbeat(jobId);
    }, heartbeatInterval);
  }

  /**
   * Send a heartbeat for the current job
   */
  async sendHeartbeat(jobId: string): Promise<void> {
    if (this.apiClient) {
      try {
        await this.apiClient.sendHeartbeat(jobId);
      } catch (error) {
        this.logger.warn('Failed to send heartbeat via API', {
          jobId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    const { error } = await this.supabase!
      .from('packaging_jobs')
      .update({
        packager_heartbeat_at: new Date().toISOString(),
      })
      .eq('id', jobId)
      .eq('packager_id', this.config.packagerId)
      .abortSignal(AbortSignal.timeout(resultTimeout));

    if (error) {
      this.logger.warn('Failed to send heartbeat', { jobId, error: error.message });
    }
  }

  /**
   * Update job status
   */
  async updateJobStatus(
    jobId: string,
    status: string,
    additionalData?: Record<string, unknown>
  ): Promise<void> {
    if (this.apiClient) {
      try {
        await this.apiClient.updateStatus(jobId, status, {
          error: additionalData?.error_message as string | undefined,
          intuneAppId: additionalData?.intune_app_id as string | undefined,
          intuneAppUrl: additionalData?.intune_app_url as string | undefined,
          errorCode: additionalData?.error_code as string | undefined,
          errorDetails: additionalData?.error_details as Record<string, unknown> | undefined,
          noAppCreated: additionalData?.noAppCreated === true || undefined,
          claimedAt: additionalData?.claimedAt as string | undefined,
          configurationClaim: additionalData?.configurationClaim as ConfigurationClaim | undefined,
          activationVersion: additionalData?.activationVersion as string | undefined,
          rejectedActivationVersion: additionalData?.rejectedActivationVersion as string | undefined,
          warnings: additionalData?.warnings as string[] | undefined,
          duplicateInfo: additionalData?.duplicate_info as
            | Record<string, unknown>
            | undefined,
          progressPercent: additionalData?.progress_percent as number | undefined,
          progressMessage: additionalData?.progress_message as string | undefined,
        });
        this.logger.info('Job status updated via API', { jobId, status });
      } catch (error) {
        if (!isTerminal(status)) throw error;
        // Propagating a lost report would make the poll loop mark a completed deployment failed.
        this.logger.error('Failed to update job status via API', {
          jobId,
          status,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    try {
      await this.updateSupabaseStatus(jobId, status, additionalData);
    } catch (error) {
      this.logger.error('Failed to update job status', {
        jobId, status, error: error instanceof Error ? error.message : String(error),
      });
      if (!isTerminal(status)) throw error;
    }
  }

  private async updateSupabaseStatus(
    jobId: string, status: string, additionalData?: Record<string, unknown>
  ): Promise<void> {
    const updateData: Record<string, unknown> = { status };
    const appId = additionalData?.intune_app_id;
    const activation = additionalData?.activationVersion;
    const rejected = additionalData?.rejectedActivationVersion;
    const configuration = additionalData?.configurationClaim;
    if (configuration !== undefined) {
      if (!validConfigurationClaim(configuration) || typeof appId !== 'string' || status !== 'uploading' ||
          !additionalData?.claimedAt || activation || rejected) throw new Error('Invalid configuration checkpoint');
      Object.assign(updateData, configurationCheckpoint(appId, configuration));
    }
    const protectedFailure = status === 'failed' &&
      (additionalData?.error_code === 'INTUNE_APPROVAL_REQUIRED' || additionalData?.error_code === unknownResult);
    let noAppClaim: string | undefined;

    if (status === 'uploading') {
      updateData.upload_started_at = new Date().toISOString();
      updateData.packaging_completed_at = new Date().toISOString();
    } else if (status === 'deployed' || status === 'failed' || status === 'duplicate_skipped') {
      updateData.completed_at = new Date().toISOString();
    }

    if (additionalData) {
      // duplicate_info is carried in the jobs table's error_details column
      // (same place the hosted callback stores it for the uploads UI)
      const { duplicate_info, progress_message, activationVersion, rejectedActivationVersion,
        noAppCreated, claimedAt, configurationClaim: _configurationClaim, ...rest } = additionalData;
      Object.assign(updateData, rest);
      if (!protectedFailure && status === 'failed' && noAppCreated === true && typeof claimedAt === 'string' && claimedAt &&
          !appId && !additionalData.intune_app_url && !activation && !rejected &&
          !(this.currentClaim?.id === jobId && this.currentClaim.intune_app_id)) {
        noAppClaim = claimedAt;
        updateData.upload_started_at = null;
      }
      if (typeof activationVersion === 'string' && typeof appId === 'string') {
        Object.assign(updateData, activationCheckpoint(appId, activationVersion));
      } else if (rejectedActivationVersion) {
        Object.assign(updateData, { error_code: null, error_details: null });
      }
      if (progress_message !== undefined) {
        updateData.status_message = progress_message;
      }
      if (duplicate_info !== undefined) {
        updateData.error_details = duplicate_info;
      }
    }

    if (status === 'deployed') {
      Object.assign(updateData, {
        error_message: null, error_code: null, error_category: null, error_stage: null,
        error_details: null, status_message: updateData.status_message ?? null,
      });
    }

    const checkpoint = status === 'uploading' && !!appId;
    const retryResult = isTerminal(status) || status === 'uploading';
    let updatedJob;
    for (let attempt = 0; ; attempt++) {
      const write = this.supabase!
        .from('packaging_jobs')
        .update({ ...updateData, packager_heartbeat_at: new Date().toISOString() })
        .eq('id', jobId)
        .eq('packager_id', this.config.packagerId)
        .neq('status', 'cancelled')
        .neq('status', 'queued');
      const claim = additionalData?.claimedAt;
      if (typeof claim === 'string' && claim) write.eq('claimed_at', claim);
      if (protectedFailure) {
        write.eq('status', 'uploading');
        if (!appId) write.is('error_code', null);
        else write.is('error_details->>localConfigurationToken', null);
      } else if (noAppClaim) {
        write.eq('status', 'uploading')
          .is('error_code', null).is('intune_app_url', null);
      } else if (checkpoint) write.eq('status', 'uploading');
      // Check the claim in the write before creating an Intune app. A worker
      // waking after cleanup must also leave the original timeout intact.
      else if (status === 'uploading' || status === 'failed') {
        write.in('status', ['packaging', 'uploading']);
      }
      if (configuration) {
        // Only a matching activation, a new repair or a retry of the same
        // checkpoint request can acquire permission to configure this app.
        write.eq('intune_app_id', appId).or([
          'error_code.is.null',
          `and(error_code.eq.${unknownResult},error_details->>localActivationVersion.eq.${configuration.version})`,
          `and(error_code.eq.${unknownResult},error_details->>localConfigurationToken.eq.${configuration.token})`,
        ].join(','));
      } else if (activation || rejected) {
        write.eq('intune_app_id', appId);
        if (rejected) write.eq('error_code', unknownResult).eq('error_details->>localActivationVersion', rejected);
        else write.or(`error_code.is.null,and(error_code.eq.${unknownResult},error_details->>localActivationVersion.eq.${activation})`);
      } else if (appId && (checkpoint || status === 'failed' || status === 'deployed')) {
        write.or(`intune_app_id.is.null,intune_app_id.eq.${JSON.stringify(String(appId))}`);
      } else if (status === 'uploading' || status === 'failed') {
        // A reclaimed, unpublished app already has an ID before packaging.
        // Proceed only if the checkpoint still matches the original claim.
        const claimedApp = this.currentClaim?.id === jobId && this.currentClaim.intune_app_id;
        if (claimedApp) write.eq('intune_app_id', claimedApp);
        else write.is('intune_app_id', null);
      }
      const resultQuery = write
        .select('id, user_id, winget_id, version, display_name, publisher, tenant_id, intune_app_id, intune_app_url, error_code, error_details')
        .abortSignal(AbortSignal.timeout(resultTimeout));
      let retryable = true;
      try {
        const result = await resultQuery.single();
        if (!result.error && result.data) {
          if (checkpoint && result.data.intune_app_id !== additionalData?.intune_app_id) {
            retryable = false;
            throw new Error('Supabase did not persist the app checkpoint');
          }
          if (configuration && !ownsConfiguration(result.data, configuration)) {
            retryable = false;
            throw new Error('Supabase did not persist the configuration checkpoint');
          }
          if (activation && pendingActivation(result.data) !== activation) {
            retryable = false;
            throw new Error('Supabase did not persist the activation checkpoint');
          }
          updatedJob = result.data;
          break;
        }
        const noMatch = !result.error || result.error.code === 'PGRST116';
        if (noMatch && !protectedFailure && status === 'failed' && appId) {
          // Cleanup can win during app creation. Preserve its diagnosis and
          // completion time while recording the app for a subsequent resume.
          const url = additionalData?.intune_app_url;
          const repair = await this.supabase!.from('packaging_jobs')
            .update({ intune_app_id: appId, ...(url ? { intune_app_url: url } : {}) })
            .eq('id', jobId)
            .eq('packager_id', this.config.packagerId)
            .eq('status', 'failed')
            .is('intune_app_id', null)
            .abortSignal(AbortSignal.timeout(resultTimeout));
          if (!repair.error) return;
          retryable = isTransient(repair.status);
          throw new Error(repair.error.message);
        }
        retryable = !noMatch && isTransient(result.status);
        throw new Error(result.error?.message || 'Job update refused');
      } catch (error) {
        if (!retryResult || !retryable || attempt >= resultRetryDelays.length) throw error;
        await new Promise(resolve => setTimeout(resolve, resultRetryDelays[attempt]));
      }
    }

    if (status === 'deployed' && updatedJob.intune_app_id) {
      const record = {
        id: updatedJob.id,
        packaging_job_id: updatedJob.id,
        user_id: updatedJob.user_id,
        winget_id: updatedJob.winget_id,
        version: updatedJob.version,
        display_name: updatedJob.display_name,
        publisher: updatedJob.publisher,
        intune_app_id: updatedJob.intune_app_id,
        intune_app_url: updatedJob.intune_app_url,
        intune_tenant_id: updatedJob.tenant_id,
      };
      // Check for legacy random IDs and use the job ID to arbitrate concurrent inserts.
      for (let attempt = 0; ; attempt++) {
        let retryable = true;
        try {
          const history = await this.supabase!.from('upload_history')
            .select('id').eq('packaging_job_id', jobId).limit(1)
            .abortSignal(AbortSignal.timeout(resultTimeout));
          if (history.error) {
            retryable = isTransient(history.status);
            throw new Error(history.error.message);
          }
          if (history.data?.length) break;

          const result = await this.supabase!.from('upload_history')
            .insert(record).abortSignal(AbortSignal.timeout(resultTimeout));
          if (!result.error) break;
          // Recheck the job reference after a primary key conflict.
          retryable = result.error.code === '23505' || isTransient(result.status);
          throw new Error(result.error.message);
        } catch (error) {
          if (!retryable || attempt >= resultRetryDelays.length) throw error;
          await new Promise(resolve => setTimeout(resolve, resultRetryDelays[attempt]));
        }
      }
    }

    this.logger.info('Job status updated', { jobId, status });
  }

  /**
   * Update job progress
   */
  async updateJobProgress(
    jobId: string,
    percent: number,
    message?: string
  ): Promise<void> {
    if (this.apiClient) {
      try {
        await this.apiClient.updateProgress(jobId, percent, message);
      } catch (error) {
        this.logger.warn('Failed to update job progress via API', {
          jobId,
          percent,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    const updateData: Record<string, unknown> = {
      progress_percent: percent,
      packager_heartbeat_at: new Date().toISOString(),
    };

    if (message) {
      updateData.status_message = message;
    }

    const { error } = await this.supabase!
      .from('packaging_jobs')
      .update(updateData)
      .eq('id', jobId)
      .eq('packager_id', this.config.packagerId)
      .abortSignal(AbortSignal.timeout(resultTimeout));

    if (error) {
      this.logger.warn('Failed to update job progress', {
        jobId,
        percent,
        error: error.message,
      });
    }
  }
}
