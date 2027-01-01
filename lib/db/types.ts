/**
 * Database Types for IntuneGet
 * Shared interfaces between SQLite and Supabase implementations
 */

import type { Database, Json } from '@/types/database';
import type { CustomAppDefinition, SavedCustomAppDefinition } from '@/lib/custom-app-definitions';
import type {
  AppUpdatePolicy,
  AutoUpdateHistory,
  AutoUpdateHistoryWithPolicy,
  AutoUpdateStatus,
} from '@/types/update-policies';

/**
 * Query options for auto-update history reads.
 */
export interface AutoUpdateHistoryQuery {
  tenantId?: string;
  wingetId?: string;
  status?: AutoUpdateStatus;
  limit: number;
  offset: number;
}

export interface UploadHistoryFilter {
  /** null selects catalog-name deployments. Omit to include all names. */
  intuneDisplayName?: string | null;
  packagingJobId?: string;
  /** Resolve an exact policy link, including Update Only uploads. */
  uploadId?: string;
}

/**
 * A detected available update for a deployed app.
 */
export interface UpdateCheckResult {
  id: string;
  user_id: string;
  tenant_id: string;
  winget_id: string;
  intune_app_id: string;
  display_name: string;
  current_version: string;
  latest_version: string;
  is_critical: boolean;
  is_managed: boolean;
  large_icon_type: string | null;
  large_icon_value: string | null;
  notified_at: string | null;
  dismissed_at: string | null;
  detected_at: string;
  updated_at: string;
}

export interface UpdateCheckQuery {
  tenantId?: string;
  includeDismissed?: boolean;
  criticalOnly?: boolean;
}

/**
 * Packaging job record
 */
export interface PackagingJob {
  id: string;
  user_id: string;
  user_email: string | null;
  tenant_id: string | null;
  winget_id: string;
  version: string;
  display_name: string;
  publisher: string | null;
  architecture: string | null;
  installer_type: string | null;
  installer_url: string | null;
  installer_sha256: string | null;
  install_command: string | null;
  uninstall_command: string | null;
  install_scope: string | null;
  silent_switches: string | null;
  detection_rules: Json | null;
  package_config: Json | null;
  github_run_id: string | null;
  github_run_url: string | null;
  intunewin_url: string | null;
  intunewin_size_bytes: number | null;
  unencrypted_content_size: number | null;
  encryption_info: Json | null;
  intune_app_id: string | null;
  intune_app_url: string | null;
  app_source: string | null;
  status: string;
  status_message: string | null;
  progress_percent: number;
  progress_message?: string | null; // Legacy SQLite column. Supabase only stores status_message.
  error_message: string | null;
  error_stage: string | null;
  error_category: string | null;
  error_code: string | null;
  error_details: Json | null;
  warnings: Json | null;
  execution_profile_sha256: string | null;
  presentation_profile_sha256: string | null;
  qa_candidate_id: string | null;
  qa_requested_at: string | null;
  qa_completed_at: string | null;
  qa_resume_due_at?: string;
  infrastructure_retry_count?: number;
  infrastructure_retry_run_id?: string | null;
  callback_run_id?: string | null;
  is_auto_update?: boolean | null;
  auto_update_policy_id?: string | null;
  packager_policy_order?: number | null;
  packager_id: string | null;
  packager_heartbeat_at: string | null;
  claimed_at: string | null;
  packaging_started_at: string | null;
  packaging_completed_at: string | null;
  upload_started_at: string | null;
  completed_at: string | null;
  cancelled_at: string | null;
  cancelled_by: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * A tenant's acceptance of a publisher licence agreement required by a
 * curated application. Unique per tenant, agreement, and agreement version.
 */
export interface CuratedLicenceAttestationRecord {
  id: string;
  tenant_id: string;
  app_id: string;
  attestation_id: string;
  attestation_version: string;
  accepted_by_user_id: string;
  accepted_by_email: string | null;
  accepted_at: string;
}

export type CuratedLicenceAttestationInput = Omit<CuratedLicenceAttestationRecord, 'id' | 'accepted_at'>;

export type ClaimedAppStatus = 'pending' | 'deploying' | 'deployed' | 'failed';

/**
 * A discovered app a user claimed for deployment, one per tenant and app
 */
export interface ClaimedAppRecord {
  id: string;
  user_id: string;
  tenant_id: string;
  discovered_app_id: string;
  discovered_app_name: string;
  winget_package_id: string;
  intune_app_id: string | null;
  device_count_at_claim: number | null;
  claimed_at: string;
  status: ClaimedAppStatus;
}

export type ClaimedAppInput = Pick<
  ClaimedAppRecord,
  'user_id' | 'tenant_id' | 'discovered_app_id' | 'discovered_app_name' | 'winget_package_id' | 'device_count_at_claim'
>;

/**
 * Upload history record
 */
export interface UploadHistoryRecord {
  id: string;
  packaging_job_id: string | null;
  user_id: string;
  winget_id: string;
  version: string;
  display_name: string;
  publisher: string | null;
  intune_app_id: string;
  intune_app_url: string | null;
  intune_tenant_id: string | null;
  app_source: string | null;
  deployed_at: string;
  removed_at?: string | null;
}

/**
 * Job statistics
 */
export type AnalyticsJob = Pick<PackagingJob, 'id' | 'user_id' | 'user_email' | 'status' | 'completed_at' | 'created_at' | 'winget_id' | 'display_name' | 'intune_app_url'> & Partial<Pick<PackagingJob, 'publisher' | 'error_message' | 'version' | 'architecture' | 'installer_type' | 'intune_app_id'>>;
export type AnalyticsJobScope = { userId: string; tenantId?: never } | { tenantId: string; userId?: never };
export type AppDependencyRewire = Database['public']['Tables']['app_dependency_rewires']['Row'];

export interface JobStats {
  /** Distinct workers observed through recent job heartbeats, when supported. */
  activePackagers?: number;
  /** Subset of queued jobs requiring a checkpoint-capable worker. */
  waitingForRecovery?: number;
  queued: number;
  packaging: number;
  uploading: number;
  deployed: number;
  failed: number;
  cancelled: number;
}

/**
 * Database adapter interface
 * Both SQLite and Supabase implementations must conform to this interface
 */
export interface DatabaseAdapter {
  dependencyRewires: {
    list(now: string, limit: number, replacementJobId?: string): Promise<AppDependencyRewire[]>;
    claim(item: AppDependencyRewire, parentKey: string, now: string, expiresAt: string): Promise<boolean>;
    finish(item: AppDependencyRewire, retryAt?: string): Promise<void>;
  };
  customAppDefinitions: {
    list(userId: string, tenantId: string, limit: number, offset: number): Promise<SavedCustomAppDefinition[]>;
    save(userId: string, tenantId: string, definition: CustomAppDefinition, id?: string): Promise<SavedCustomAppDefinition | null>;
    delete(userId: string, tenantId: string, id: string): Promise<boolean>;
  };
  jobs: {
    /** Oldest outstanding local HTTP or signed workflow completions, ordered by last attempt. */
    getPendingPackagerPolicies(limit: number, hosted?: boolean): Promise<PackagingJob[]>;

    /**
     * Get jobs by status
     */
    getByStatus(status: string, limit?: number, ascending?: boolean, recoverUploads?: boolean): Promise<PackagingJob[]>;

    /**
     * Get a job by ID
     */
    getById(id: string): Promise<PackagingJob | null>;

    /** Most recent visible deployment, including dismissed history when an exact app ID is supplied. */
    getLatestDeployed(userId: string, tenantId: string, wingetId: string, intuneAppId?: string): Promise<PackagingJob | null>;

    /** Latest relationship settings snapshot, skipping content-only updates that did not save relationships. */
    getLatestDeployedByApp(tenantId: string, intuneAppId: string): Promise<Pick<PackagingJob, 'id' | 'package_config' | 'updated_at'> | null>;

    /** True when any successful job, archived or not, set x64Only for this Intune app in this tenant. */
    hasX64OnlyDeployment(tenantId: string, intuneAppId: string): Promise<boolean>;

    /** Latest successful deployment of a different Intune app that used this app as its source. */
    findLatestReplacement(tenantId: string, sourceAppId: string): Promise<string | null>;

    /**
     * Get jobs by user ID
     */
    getByUserId(userId: string, limit?: number): Promise<PackagingJob[]>;

    /**
     * Get jobs for every user in a tenant (tenant-wide deployments view)
     */
    getByTenantId(tenantId: string, limit?: number): Promise<PackagingJob[]>;

    /**
     * One earlier Store job in this exact tenant for this Store app id that may have left the
     * Intune app behind (in progress, or failed after the create step). Bounded: limit 1.
     */
    getUnresolvedStoreJob(tenantId: string, wingetId: string): Promise<PackagingJob | null>;

    /** Failed and cancelled approval checkpoints include dismissed jobs and every user/version in the tenant. */
    getApprovalFailures(tenantId: string, wingetId: string,
      cursor?: { createdAt: string; id: string }): Promise<PackagingJob[]>;

    /** Complete summary input, independent of the uploads page limit. */
    getAnalyticsJobs(scope: AnalyticsJobScope): Promise<AnalyticsJob[]>;

    /**
     * Create a new job
     */
    create(job: Partial<PackagingJob>): Promise<PackagingJob>;

    /**
     * Update a job
     * @param id Job ID
     * @param data Fields to update
     * @param conditions Optional conditions for the update (e.g., { status: 'queued' })
     */
    update(id: string, data: Partial<PackagingJob>, conditions?: Record<string, unknown>): Promise<PackagingJob | null>;

    /**
     * Atomically claim ordinary work or an upload matching the supplied checkpoint.
     */
    claim(jobId: string, packagerId: string, recoveryAppId?: string): Promise<PackagingJob | null>;

    /**
     * Release a job back to queued state
     */
    release(jobId: string, packagerId: string): Promise<PackagingJob | null>;

    /**
     * Release only if the stale claim is unchanged.
     */
    forceRelease(jobId: string, observed: PackagingJob): Promise<PackagingJob | null>;

    /**
     * Get stale packaging jobs and recoverable local uploads with an app checkpoint.
     */
    getStaleJobs(staleThreshold: Date, limit?: number): Promise<PackagingJob[]>;

    /**
     * Get job statistics
     */
    getStats(): Promise<JobStats>;

    /**
     * Soft-archive a single job by ID
     */
    deleteById(id: string): Promise<boolean>;

    /**
     * Bulk-archive jobs matching a user ID and a set of statuses
     * Returns the number of archived rows
     */
    deleteByUserIdAndStatuses(userId: string, statuses: string[]): Promise<number>;
  };

  uploadHistory: {
    /**
     * Create an upload history record
     */
    create(record: Partial<UploadHistoryRecord>): Promise<UploadHistoryRecord>;

    hasForJob(jobId: string): Promise<boolean>;

    /**
     * Get upload history by user ID
     */
    getByUserId(userId: string, limit?: number): Promise<UploadHistoryRecord[]>;

    /**
     * Get the newest deployment of one app for a user in a tenant, filtered in
     * the query rather than a fixed window so old deployments are found.
     */
    getLatest(
      userId: string,
      tenantId: string,
      wingetId: string,
      filter?: UploadHistoryFilter,
    ): Promise<UploadHistoryRecord | null>;

    /** Complete scoped inventory for the SQLite scheduler. Newest upload per Intune object first. */
    listForUpdateCheck?(userId?: string): Promise<Array<UploadHistoryRecord & { deployment_name: string }>>;

    /** Recent deployment history, newest first. */
    listAll(limit?: number, excludeUpdateOnlyCompanions?: boolean): Promise<UploadHistoryRecord[]>;
  };

  updateCheckResults: {
    deleteBeforeDeployment(userId: string, tenantId: string, wingetId: string, completedAt: string): Promise<void>;

    /**
     * List detected updates for a user with the optional filters.
     */
    list(userId: string, query: UpdateCheckQuery): Promise<UpdateCheckResult[]>;

    /**
     * Insert or refresh a detected update on the
     * (user_id, tenant_id, winget_id, intune_app_id) key.
     */
    upsert(
      record: Partial<UpdateCheckResult> &
        Pick<
          UpdateCheckResult,
          'user_id' | 'tenant_id' | 'winget_id' | 'intune_app_id' | 'display_name' | 'current_version' | 'latest_version'
        >
    ): Promise<UpdateCheckResult>;

    /**
     * Dismiss or restore detected updates owned by the user. Returns the rows changed.
     */
    setDismissed(ids: string[], userId: string, dismissedAt: string | null): Promise<number>;

    /**
     * Delete detected updates for a user and tenant that are no longer current.
     */
    deleteMissing(
      userId: string,
      tenantId: string,
      keep: Array<{ wingetId: string; intuneAppId: string }>
    ): Promise<number>;
  };

  updatePolicies: {
    /**
     * List every policy for a user, newest first, optionally scoped to a tenant
     */
    list(userId: string, tenantId?: string): Promise<AppUpdatePolicy[]>;

    /**
     * Get one policy owned by the user
     */
    getById(id: string, userId: string): Promise<AppUpdatePolicy | null>;

    /**
     * Get the policy for a user, tenant, and app (the unique key)
     */
    getByKey(userId: string, tenantId: string, wingetId: string): Promise<AppUpdatePolicy | null>;

    /**
     * Every policy, newest first. Used by the update check across the local fleet.
     */
    listAll(): Promise<AppUpdatePolicy[]>;

    /**
     * Insert or replace a policy on the (user_id, tenant_id, winget_id) key
     */
    upsert(
      policy: Partial<AppUpdatePolicy> &
        Pick<AppUpdatePolicy, 'user_id' | 'tenant_id' | 'winget_id' | 'policy_type'>
    ): Promise<AppUpdatePolicy>;

    /**
     * Update a policy owned by the user. Returns null when no row matched.
     */
    update(id: string, userId: string, data: Partial<AppUpdatePolicy>, expectedUpdatedAt?: string): Promise<AppUpdatePolicy | null>;

    insertIfAbsent(policy: Pick<AppUpdatePolicy, 'user_id' | 'tenant_id' | 'winget_id' | 'policy_type' | 'deployment_config' | 'original_upload_history_id' | 'updated_at'> &
      Partial<Pick<AppUpdatePolicy, 'auto_update_scope' | 'pinned_version' | 'is_enabled'>>): Promise<boolean>;

    /**
     * Delete a policy owned by the user. Returns false when no row matched.
     */
    delete(id: string, userId: string): Promise<boolean>;
  };

  autoUpdateHistory: {
    /**
     * Create an auto-update history record
     */
    create(
      record: Partial<AutoUpdateHistory> &
        Pick<AutoUpdateHistory, 'policy_id' | 'from_version' | 'to_version' | 'update_type'>
    ): Promise<AutoUpdateHistory>;

    /**
     * Update a history record. Returns null when no row matched.
     */
    update(id: string, data: Partial<AutoUpdateHistory>): Promise<AutoUpdateHistory | null>;

    /**
     * List a user's history with the policy target and deployed app name,
     * newest first, honoring the optional filters and pagination.
     */
    list(userId: string, query: AutoUpdateHistoryQuery): Promise<AutoUpdateHistoryWithPolicy[]>;

    /**
     * Count history records for the given policies triggered at or after
     * `since`, optionally filtered by status. Backs the auto-update rate limits.
     */
    countForPolicies(policyIds: string[], since: string, status?: AutoUpdateStatus): Promise<number>;
  };

  curatedLicenceAttestations: {
    /**
     * Get a tenant's acceptance of one exact agreement version
     */
    get(tenantId: string, attestationId: string, attestationVersion: string): Promise<CuratedLicenceAttestationRecord | null>;

    /**
     * Every agreement acceptance recorded for a tenant, newest first
     */
    listByTenant(tenantId: string): Promise<CuratedLicenceAttestationRecord[]>;

    /**
     * Record an acceptance. Idempotent: an existing acceptance of the same
     * agreement version is returned unchanged.
     */
    accept(record: CuratedLicenceAttestationInput): Promise<CuratedLicenceAttestationRecord>;
  };

  claimedApps: {
    /**
     * Record a claim. Claiming an app again in the same tenant resets the
     * existing claim to pending for the new claimant.
     */
    upsert(claim: ClaimedAppInput): Promise<ClaimedAppRecord>;

    /**
     * Every claim recorded for a tenant, newest first
     */
    listByTenant(tenantId: string): Promise<ClaimedAppRecord[]>;

    /**
     * Update a claim in the tenant. Returns null when no row matched.
     */
    update(
      id: string,
      tenantId: string,
      data: Partial<Pick<ClaimedAppRecord, 'status' | 'intune_app_id'>>
    ): Promise<ClaimedAppRecord | null>;
  };
}
