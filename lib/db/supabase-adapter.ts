/**
 * Supabase Database Adapter
 * Wraps the existing Supabase client to conform to the DatabaseAdapter interface
 */

import { STALE_JOB_BATCH_SIZE } from './recover-stale-jobs';
import { availableJobs, claimJob, localUpload, ordinaryQueue, recoveryOwner, waitingForRecovery } from '@/packager/src/job-claim';
import { removalCutoff, isRemoved } from './stop-tracking';
import { PACKAGER_TIMEOUT_MS } from '@/lib/config';
import { createServerClient } from '@/lib/supabase';
import { isCuratedPackageId } from '@/lib/curated-catalog/core.mjs';
import { INTUNE_APPROVAL_CHECKPOINT_STATUSES } from '@/lib/intune-approval';
import { STORE_ID_PATTERN, STORE_JOB_IN_PROGRESS_STATUS, STORE_POST_CREATE_FAILURE_CODES, storeRepeatBlockCutoff } from '@/lib/store-deploy-recovery';
import type { DatabaseAdapter, PackagingJob, UploadHistoryRecord, JobStats, AnalyticsJob, AnalyticsJobScope } from './types';
import { databaseErrorCode } from './error-log';
import { getLatestSupabaseUpload } from './supabase-upload-history';
import { collectAnalyticsJobs } from '@/lib/analytics/complete-job-pages';
import type {
  AppUpdatePolicy,
  AutoUpdateHistory,
  AutoUpdateHistoryWithPolicy,
  AutoUpdateStatus,
} from '@/types/update-policies';
import type {
  ClaimedAppInput,
  ClaimedAppRecord,
  CuratedLicenceAttestationInput,
  CuratedLicenceAttestationRecord,
  UpdateCheckQuery,
  UpdateCheckResult,
} from './types';
import type { PostgrestError } from '@supabase/supabase-js';
import type { Json } from '@/types/database';
import type { SavedCustomAppDefinition } from '@/lib/custom-app-definitions';

/**
 * Type guard to check if a response is an error
 */
function isError(error: PostgrestError | null): error is PostgrestError {
  return error !== null;
}

function logDatabaseError(message: string, error: PostgrestError | null): void {
  const code = databaseErrorCode(error?.code);
  console.error(`${message} (code: ${code})`);
}

function isMissingArchiveColumn(error: PostgrestError | null): boolean {
  return Boolean(error?.message?.includes('archived_at'));
}

/**
 * Helper type for query results
 */
interface QueryResult<T> {
  data: T | null;
  error: PostgrestError | null;
}

/**
 * Helper type for count query results
 */
interface CountResult {
  count: number | null;
  error: PostgrestError | null;
}

/**
 * Query builder interface for packaging_jobs table
 */
interface PackagingJobsSelectQuery {
  not(column: string, operator: 'is', value: null): PackagingJobsSelectQuery;
  or(filters: string): PackagingJobsSelectQuery;
  eq(column: string, value: string): PackagingJobsSelectQuery;
  lt(column: string, value: string): PackagingJobsSelectQuery;
  is(column: string, value: null): PackagingJobsSelectQuery;
  order(column: string, options: { ascending: boolean }): PackagingJobsSelectQuery;
  limit(count: number): PackagingJobsSelectQuery;
  single(): Promise<QueryResult<PackagingJob>>;
  then<T>(resolve: (result: QueryResult<PackagingJob[]> & CountResult) => T): Promise<T>;
}

interface PackagingJobsUpdateQuery {
  lt(column: string, value: string): PackagingJobsUpdateQuery;
  eq(column: string, value: string): PackagingJobsUpdateQuery;
  is(column: string, value: null): PackagingJobsUpdateQuery;
  select(): {
    single(): Promise<QueryResult<PackagingJob>>;
  };
}

interface PackagingJobsQueryBuilder {
  select(columns: string, options?: { count?: 'exact' | 'planned' | 'estimated'; head?: boolean }): PackagingJobsSelectQuery;
  insert(data: Partial<PackagingJob>): {
    select(): {
      single(): Promise<QueryResult<PackagingJob>>;
    };
  };
  update(data: Partial<PackagingJob>): PackagingJobsUpdateQuery;
}

/**
 * Query builder interface for upload_history table
 */
interface UploadHistorySelectQuery {
  is(column: string, value: null): UploadHistorySelectQuery;
  eq(column: string, value: string): UploadHistorySelectQuery;
  order(column: string, options: { ascending: boolean }): UploadHistorySelectQuery;
  limit(count: number): UploadHistorySelectQuery;
  single(): Promise<QueryResult<UploadHistoryRecord>>;
  then<T>(resolve: (result: QueryResult<UploadHistoryRecord[]>) => T): Promise<T>;
}

interface UploadHistoryQueryBuilder {
  select(columns: string): UploadHistorySelectQuery;
  insert(data: Partial<UploadHistoryRecord>): {
    select(): {
      single(): Promise<QueryResult<UploadHistoryRecord>>;
    };
  };
}

/**
 * Get a typed query builder for packaging_jobs table
 */
function getPackagingJobsQuery(supabase: ReturnType<typeof createServerClient>): PackagingJobsQueryBuilder {
  // Type assertion is needed here due to Supabase client typing limitations
  // The Database type structure doesn't fully match what supabase-js expects
  return supabase.from('packaging_jobs') as unknown as PackagingJobsQueryBuilder;
}

/**
 * Get a typed query builder for upload_history table
 */
function getUploadHistoryQuery(supabase: ReturnType<typeof createServerClient>): UploadHistoryQueryBuilder {
  // Type assertion is needed here due to Supabase client typing limitations
  return supabase.from('upload_history') as unknown as UploadHistoryQueryBuilder;
}

async function visibleJobs(key: 'user_id' | 'tenant_id', identity: string, limit: number): Promise<PackagingJob[]> {
  const client = createServerClient();
  const read = (withArchive: boolean) => {
    let query = client.from('packaging_jobs').select('*').eq(key, identity);
    if (withArchive) query = query.is('archived_at', null);
    return query.order('created_at', { ascending: false }).order('id', { ascending: false }).limit(limit);
  };
  let result = await read(true);
  if (isMissingArchiveColumn(result.error)) result = await read(false);
  if (result.error) {
    logDatabaseError('Error fetching visible jobs', result.error);
    throw result.error;
  }
  return (result.data ?? []) as unknown as PackagingJob[];
}

export const supabaseDb: DatabaseAdapter = {
  dependencyRewires: {
    async list(now, limit, replacementJobId) {
      let query = createServerClient().from('app_dependency_rewires').select('*').lte('available_at', now);
      if (replacementJobId) query = query.eq('replacement_job_id', replacementJobId);
      const { data, error } = await query.order('available_at').order('replacement_job_id').order('parent_app_id').limit(limit);
      if (error) throw error;
      return data;
    },
    async claim(item, parentKey, now, expiresAt) {
      const supabase = createServerClient();
      const { error: unlockError } = await supabase.from('app_dependency_rewires')
        .update({ locked_parent: null }).eq('locked_parent', parentKey).lte('available_at', now);
      if (unlockError) throw unlockError;
      const { data, error } = await supabase.from('app_dependency_rewires')
        .update({ locked_parent: parentKey, available_at: expiresAt, attempts: item.attempts + 1 })
        .eq('replacement_job_id', item.replacement_job_id).eq('parent_app_id', item.parent_app_id)
        .eq('attempts', item.attempts).lte('available_at', now).select('parent_app_id').maybeSingle();
      if (error?.code === '23505') return false;
      if (error) throw error;
      return Boolean(data);
    },
    async finish(item, retryAt) {
      const table = createServerClient().from('app_dependency_rewires');
      const query = retryAt ? table.update({ locked_parent: null, available_at: retryAt }) : table.delete();
      const { error } = await query.eq('replacement_job_id', item.replacement_job_id)
        .eq('parent_app_id', item.parent_app_id).eq('attempts', item.attempts);
      if (error) throw error;
    },
  },
  customAppDefinitions: {
    async list(userId, tenantId, limit, offset) {
      const { data, error } = await createServerClient().from('custom_app_definitions').select('*').eq('user_id', userId).eq('tenant_id', tenantId).order('updated_at', { ascending: false }).order('id', { ascending: false }).range(offset, offset + limit - 1);
      if (error) throw new Error('CUSTOM_DEFINITIONS_READ_FAILED');
      return (data ?? []) as SavedCustomAppDefinition[];
    },
    async save(userId, tenantId, definition, id) {
      const client = createServerClient();
      const json = definition as unknown as import('@/types/database').Json;
      const result = id
        ? await client.from('custom_app_definitions').update({ definition: json, updated_at: new Date().toISOString() }).eq('id', id).eq('user_id', userId).eq('tenant_id', tenantId).select('*').maybeSingle()
        : await client.from('custom_app_definitions').insert({ user_id: userId, tenant_id: tenantId, definition: json }).select('*').single();
      if (result.error) throw new Error('CUSTOM_DEFINITIONS_SAVE_FAILED');
      return result.data as SavedCustomAppDefinition | null;
    },
    async delete(userId, tenantId, id) {
      const { data, error } = await createServerClient().from('custom_app_definitions').delete().eq('id', id).eq('user_id', userId).eq('tenant_id', tenantId).select('id');
      if (error) throw new Error('CUSTOM_DEFINITIONS_DELETE_FAILED');
      return Boolean(data?.length);
    },
  },
  jobs: {
    async getPendingPackagerPolicies(limit, hosted = false) {
      const { data, error } = await getPackagingJobsQuery(createServerClient()).select('*')
        .eq('status', 'deployed')
        .not(hosted ? 'callback_run_id' : 'packager_id', 'is', null)
        .not('tenant_id', 'is', null)
        .not('intune_app_id', 'is', null)
        .not('package_config->>pendingPackagerPolicy', 'is', null)
        .order('updated_at', { ascending: true })
        .order('id', { ascending: true })
        .limit(limit);
      if (error) throw error;
      return data || [];
    },

    /**
     * Get jobs by status
     */
    async getByStatus(status: string, limit = 10, ascending = true, recoverUploads = false): Promise<PackagingJob[]> {
      const supabase = createServerClient();
      const query = getPackagingJobsQuery(supabase).select('*');
      if (status !== 'queued') query.eq('status', status);
      else if (recoverUploads) query.or(availableJobs);
      else query.eq('status', 'queued').is('intune_app_id', null);

      const { data, error } = await query
        .is('archived_at', null)
        .is('cancelled_at', null)
        .order('created_at', { ascending })
        .limit(limit);

      if (isError(error)) {
        logDatabaseError('Error fetching jobs by status', error);
        throw error;
      }

      return data || [];
    },

    /**
     * Get a job by ID
     */
    async getById(id: string): Promise<PackagingJob | null> {
      const supabase = createServerClient();
      const query = getPackagingJobsQuery(supabase);

      const { data, error } = await query
        .select('*')
        .eq('id', id)
        .single();

      if (isError(error)) {
        if (error.code === 'PGRST116') {
          // Not found
          return null;
        }
        logDatabaseError('Error fetching job by ID', error);
        throw error;
      }

      return data;
    },

    /**
     * Get jobs by user ID
     * Auto-excludes terminal-state jobs older than 7 days
     */
    async getLatestDeployed(userId, tenantId, wingetId, intuneAppId) {
      const client = createServerClient();
      const cutoff = await removalCutoff(client, userId, tenantId, wingetId);
      let query = client.from('packaging_jobs').select('*')
        .eq('user_id', userId).eq('tenant_id', tenantId).eq('winget_id', wingetId)
        .eq('status', 'deployed');
      if (cutoff) query = query.gt('completed_at', cutoff);
      query = intuneAppId === undefined ? query.is('archived_at', null) : query.eq('intune_app_id', intuneAppId);
      const { data, error } = await query
        .order('completed_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false }).order('id', { ascending: false })
        .limit(1).maybeSingle();
      if (error) throw error;
      return data as PackagingJob | null;
    },

    async getLatestDeployedByApp(tenantId, intuneAppId) {
      const client = createServerClient();
      const { data, error } = await client.from('packaging_jobs').select('id, user_id, package_config, updated_at')
        .eq('tenant_id', tenantId).eq('status', 'deployed').eq('intune_app_id', intuneAppId)
        .or('package_config->>updateMode.is.null,package_config->>updateMode.neq.sameApp,package_config->>relationships.not.is.null')
        .order('completed_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false }).order('id', { ascending: false })
        .limit(1).maybeSingle();
      if (error) throw error;
      if (data && await isRemoved(client, data.user_id, tenantId, intuneAppId)) return null;
      return data;
    },

    async findLatestReplacement(tenantId, sourceAppId) {
      // App IDs are tenant-scoped, so other users' uploads count. Archived jobs count because archiving leaves the upload in Intune.
      const { data, error } = await createServerClient().from('packaging_jobs').select('intune_app_id')
        .eq('tenant_id', tenantId).eq('status', 'deployed')
        .eq('package_config->>sourceIntuneAppId', sourceAppId).neq('intune_app_id', sourceAppId)
        .order('completed_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false }).order('id', { ascending: false })
        .limit(1).maybeSingle();
      if (error) throw error;
      return data?.intune_app_id ?? null;
    },

    async hasX64OnlyDeployment(tenantId, intuneAppId) {
      const { data, error } = await createServerClient().from('packaging_jobs').select('id')
        .eq('tenant_id', tenantId).eq('intune_app_id', intuneAppId).eq('status', 'deployed')
        .eq('package_config->>x64Only', 'true').limit(1);
      if (error) throw error;
      return (data || []).length > 0;
    },

    async getByUserId(userId: string, limit: number = 50): Promise<PackagingJob[]> {
      return visibleJobs('user_id', userId, limit);
    },

    async getAnalyticsJobs(scope: AnalyticsJobScope): Promise<AnalyticsJob[]> {
      const key = scope.tenantId === undefined ? 'user_id' : 'tenant_id';
      const identity = scope.tenantId ?? scope.userId;
      if (!identity) throw new Error('Statistics identity required');
      const supabase = createServerClient();
      let archiveSupported = true;
      const deadline = AbortSignal.timeout(15000);
      return collectAnalyticsJobs(async offset => {
        const readPage = () => {
          let query = supabase.from('packaging_jobs')
            .select('id, user_id, user_email, status, completed_at, created_at, winget_id, display_name, intune_app_url, publisher, error_message, version, architecture, installer_type, intune_app_id', { count: 'exact' })
            .eq(key, identity);
          if (archiveSupported) query = query.is('archived_at', null);
          return query.order('created_at', { ascending: false }).order('id', { ascending: false })
            .range(offset, offset + 999).abortSignal(deadline);
        };
        let result = await readPage();
        if (isMissingArchiveColumn(result.error)) { archiveSupported = false; result = await readPage(); }
        if (result.error) throw new Error('Statistics read failed');
        return { data: (result.data ?? []) as AnalyticsJob[], count: result.count };
      });
    },

    async getByTenantId(tenantId: string, limit: number = 50): Promise<PackagingJob[]> {
      return visibleJobs('tenant_id', tenantId, limit);
    },

    async getUnresolvedStoreJob(tenantId, wingetId) {
      // Mirrors storeJobBlocksRepeat. Indexed tenant_id and winget_id, limit 1.
      const blocking = [
        `status.eq.${STORE_JOB_IN_PROGRESS_STATUS}`,
        `and(status.eq.failed,error_code.in.(${STORE_POST_CREATE_FAILURE_CODES.join(',')}))`,
        'and(status.eq.failed,error_code.eq.STORE_APP_CREATE_FAILED,or(error_category.is.null,error_category.neq.permission))',
      ].join(',');
      // Earlier rows may hold the id in lowercase. Store ids are alphanumeric, so ilike has no
      // wildcard characters to match; anything else is refused rather than sent as a pattern.
      const storeId = wingetId.trim().toUpperCase();
      if (!STORE_ID_PATTERN.test(storeId)) throw new Error('Invalid Store app id');
      const { data, error } = await createServerClient().from('packaging_jobs').select('*')
        .eq('tenant_id', tenantId).ilike('winget_id', storeId).eq('app_source', 'store')
        .is('archived_at', null)
        .gte('created_at', storeRepeatBlockCutoff())
        .or(blocking)
        .order('created_at', { ascending: false }).order('id', { ascending: false })
        .limit(1).maybeSingle();
      // Never rethrow the PostgREST error: its message and details can carry row values.
      if (error) throw new Error('Store repeat lookup failed');
      return data as PackagingJob | null;
    },

    async getApprovalFailures(tenantId, wingetId, cursor) {
      const curated = isCuratedPackageId(wingetId);
      if (curated && !/^[A-Za-z0-9.-]+$/.test(wingetId)) {
        throw new Error('Invalid curated approval checkpoint ID');
      }
      let query = createServerClient().from('packaging_jobs').select('*')
        .eq('tenant_id', tenantId);
      query = curated ? query.ilike('winget_id', wingetId) : query.eq('winget_id', wingetId);
      query = query.in('status', INTUNE_APPROVAL_CHECKPOINT_STATUSES)
        .or('error_category.eq.approval,error_code.eq.INTUNE_APPROVAL_REQUIRED')
        .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(100);
      if (cursor) {
        // Cursor values come from database rows, but validate before using filter syntax.
        if (!/^[0-9T:.+Z-]+$/.test(cursor.createdAt) ||
            !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(cursor.id)) {
          throw new Error('Invalid approval checkpoint cursor');
        }
        query = query.or(`created_at.lt.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},id.lt.${cursor.id})`);
      }
      const { data, error } = await query;
      if (error) throw new Error('Approval checkpoints unavailable');
      return (data || []) as unknown as PackagingJob[];
    },

    /**
     * Create a new job
     */
    async create(job: Partial<PackagingJob>): Promise<PackagingJob> {
      const supabase = createServerClient();
      const query = getPackagingJobsQuery(supabase);

      const insertData: Partial<PackagingJob> = {
        id: job.id || crypto.randomUUID(),
        user_id: job.user_id,
        user_email: job.user_email,
        tenant_id: job.tenant_id,
        winget_id: job.winget_id,
        version: job.version,
        display_name: job.display_name,
        publisher: job.publisher,
        architecture: job.architecture,
        installer_type: job.installer_type,
        installer_url: job.installer_url,
        installer_sha256: job.installer_sha256,
        install_command: job.install_command,
        uninstall_command: job.uninstall_command,
        install_scope: job.install_scope,
        detection_rules: job.detection_rules,
        package_config: job.package_config,
        app_source: job.app_source || 'win32',
        status: job.status || 'queued',
        status_message: job.status_message,
        error_message: job.error_message,
        progress_percent: job.progress_percent || 0,
        error_stage: job.error_stage,
        error_category: job.error_category,
        error_code: job.error_code,
        execution_profile_sha256: job.execution_profile_sha256,
        presentation_profile_sha256: job.presentation_profile_sha256,
        qa_candidate_id: job.qa_candidate_id,
        qa_requested_at: job.qa_requested_at,
        qa_completed_at: job.qa_completed_at,
      };

      const { data, error } = await query
        .insert(insertData)
        .select()
        .single();

      if (isError(error)) {
        // The insert error can carry the tenant id and user email, so log only its code.
        logDatabaseError('Error creating job', error);
        throw error;
      }

      if (!data) {
        throw new Error('No data returned from insert');
      }

      return data;
    },

    /**
     * Update a job
     */
    async update(id: string, updateData: Partial<PackagingJob>, conditions?: Record<string, unknown>): Promise<PackagingJob | null> {
      const supabase = createServerClient();
      const query = getPackagingJobsQuery(supabase);

      // Build the update query
      let updateQuery = query.update(updateData).eq('id', id);

      // Apply additional conditions
      if (conditions) {
        for (const [key, value] of Object.entries(conditions)) {
          if (value === null) {
            updateQuery = updateQuery.is(key, null);
          } else {
            updateQuery = updateQuery.eq(key, value as string);
          }
        }
      }

      const { data: result, error } = await updateQuery.select().single();

      if (isError(error)) {
        // If no rows were updated (e.g., condition not met), return null
        if (error.code === 'PGRST116') {
          return null;
        }
        logDatabaseError('Error updating job', error);
        throw error;
      }

      return result;
    },

    /**
     * A recovery claim must also match the app observed by the worker.
     */
    async claim(jobId: string, packagerId: string, recoveryAppId?: string): Promise<PackagingJob | null> {
      if (packagerId === recoveryOwner) return null;
      const { data, conditions } = claimJob(packagerId, recoveryAppId);
      return this.update(jobId, data, conditions);
    },

    /**
     * Release a job back to queued state
     */
    async release(jobId: string, packagerId: string): Promise<PackagingJob | null> {
      return this.update(jobId, ordinaryQueue, {
        packager_id: packagerId, status: 'packaging', intune_app_id: null, archived_at: null, cancelled_at: null,
      });
    },

    /**
     * Recheck staleness in the write in case the worker progressed after the health check's read.
     */
    async forceRelease(jobId: string, observed: PackagingJob): Promise<PackagingJob | null> {
      const supabase = createServerClient();
      const query = getPackagingJobsQuery(supabase);

      if (!observed.packager_heartbeat_at) return null;
      const uploading = observed.status === 'uploading';
      if (uploading ? !observed.packager_id || !observed.intune_app_id : observed.status !== 'packaging') return null;
      const claim = query.update(observed.intune_app_id ? waitingForRecovery : ordinaryQueue)
        .eq('packager_heartbeat_at', observed.packager_heartbeat_at);
      claim.eq('app_source', localUpload.app_source).is('github_run_id', null).is('callback_run_id', null);
      if (observed.intune_app_id) claim.eq('intune_app_id', observed.intune_app_id);
      else claim.is('intune_app_id', null);
      const owned = observed.packager_id === null
        ? claim.is('packager_id', null)
        : claim.eq('packager_id', observed.packager_id);
      const { data, error } = await owned
        .eq('id', jobId)
        .eq('status', observed.status)
        .is('archived_at', null)
        .is('cancelled_at', null)
        .lt('packager_heartbeat_at', new Date(Date.now() - PACKAGER_TIMEOUT_MS).toISOString())
        .select()
        .single();

      if (isError(error)) {
        if (error.code === 'PGRST116') {
          return null;
        }
        logDatabaseError('Error force releasing job', error);
        throw error;
      }

      return data;
    },

    /**
     * An interrupted upload can be reclaimed only with its original app checkpoint.
     */
    async getStaleJobs(staleThreshold: Date, limit = STALE_JOB_BATCH_SIZE): Promise<PackagingJob[]> {
      const supabase = createServerClient();
      const query = getPackagingJobsQuery(supabase);

      const { data, error } = await query
        .select('*')
        .eq('app_source', localUpload.app_source)
        .is('github_run_id', null)
        .is('callback_run_id', null)
        .or('and(status.eq.packaging,or(intune_app_id.is.null,intune_app_id.neq."")),and(status.eq.uploading,intune_app_id.neq."",packager_id.neq."")')
        .is('archived_at', null)
        .is('cancelled_at', null)
        .lt('packager_heartbeat_at', staleThreshold.toISOString())
        .order('packager_heartbeat_at', { ascending: true })
        .order('id', { ascending: true })
        .limit(limit);

      if (isError(error)) {
        logDatabaseError('Error fetching stale jobs', error);
        throw error;
      }

      return data || [];
    },

    /**
     * Get job statistics
     */
    async getStats(): Promise<JobStats> {
      const supabase = createServerClient();
      const stats: JobStats = {
        waitingForRecovery: 0,
        queued: 0,
        packaging: 0,
        uploading: 0,
        deployed: 0,
        failed: 0,
        cancelled: 0,
      };

      // Waiting for a compatible worker is queued work, not an active upload.
      const countStatus = (status: string) => {
        const query = getPackagingJobsQuery(supabase).select('*', { count: 'exact', head: true });
        if (status === 'waitingForRecovery') return query.eq('status', 'uploading').eq('packager_id', recoveryOwner);
        if (status === 'queued') return query.or(`status.eq.queued,and(status.eq.uploading,packager_id.eq.${recoveryOwner})`);
        if (status === 'uploading') return query.eq('status', status).or(`packager_id.is.null,packager_id.neq.${recoveryOwner}`);
        return query.eq('status', status);
      };
      for (const status of Object.keys(stats)) {
        let { count, error } = await countStatus(status).is('archived_at', null);

        // Deploys can briefly run before migration 033 is applied. Keep reads
        // available during that window; archiving activates once the column exists.
        if (isMissingArchiveColumn(error)) {
          ({ count, error } = await countStatus(status));
        }

        if (!isError(error) && count !== null) {
          stats[status as keyof JobStats] = count;
        }
      }

      return stats;
    },

    /**
     * Soft-archive a single job by ID so upload-history references remain valid.
     */
    async deleteById(id: string): Promise<boolean> {
      const supabase = createServerClient();

      const { error } = await supabase
        .from('packaging_jobs')
        .update({ archived_at: new Date().toISOString() })
        .eq('id', id);

      if (isError(error)) {
        logDatabaseError('Error archiving job', error);
        throw error;
      }

      return true;
    },

    /**
     * Bulk-archive jobs matching a user ID and a set of statuses.
     */
    async deleteByUserIdAndStatuses(userId: string, statuses: string[]): Promise<number> {
      const supabase = createServerClient();

      const { data, error } = await supabase
        .from('packaging_jobs')
        .update({ archived_at: new Date().toISOString() })
        .eq('user_id', userId)
        .in('status', statuses)
        .is('archived_at', null)
        .select('id');

      if (isError(error)) {
        logDatabaseError('Error bulk-archiving jobs', error);
        throw error;
      }

      return (data as unknown[])?.length ?? 0;
    },
  },

  uploadHistory: {
    async hasForJob(jobId: string) {
      const { data, error } = await getUploadHistoryQuery(createServerClient())
        .select('id').eq('packaging_job_id', jobId).limit(1);
      if (error) throw error;
      return !!data?.length;
    },

    /**
     * Create an upload history record
     */
    async create(record: Partial<UploadHistoryRecord>): Promise<UploadHistoryRecord> {
      const supabase = createServerClient();
      const query = getUploadHistoryQuery(supabase);

      const insertData: Partial<UploadHistoryRecord> = {
        id: record.id || crypto.randomUUID(),
        packaging_job_id: record.packaging_job_id,
        user_id: record.user_id,
        winget_id: record.winget_id,
        version: record.version,
        display_name: record.display_name,
        publisher: record.publisher,
        intune_app_id: record.intune_app_id,
        intune_app_url: record.intune_app_url,
        intune_tenant_id: record.intune_tenant_id,
        deployed_at: record.deployed_at || new Date().toISOString(),
      };

      const { data, error } = await query
        .insert(insertData)
        .select()
        .single();

      if (isError(error)) {
        logDatabaseError('Error creating upload history', error);
        throw error;
      }

      if (!data) {
        throw new Error('No data returned from insert');
      }

      return data;
    },

    /**
     * Get upload history by user ID
     */
    async getByUserId(userId: string, limit: number = 50): Promise<UploadHistoryRecord[]> {
      const supabase = createServerClient();
      const query = getUploadHistoryQuery(supabase);

      const { data, error } = await query
        .select('*')
        .eq('user_id', userId)
        .order('deployed_at', { ascending: false })
        .limit(limit);

      if (isError(error)) {
        logDatabaseError('Error fetching upload history', error);
        throw error;
      }

      return data || [];
    },

    async getLatest(userId, tenantId, wingetId, filter): Promise<UploadHistoryRecord | null> {
      return getLatestSupabaseUpload(createServerClient(), userId, tenantId, wingetId, filter);
    },

    async listAll(limit: number = 1000, excludeUpdateOnlyCompanions = false): Promise<UploadHistoryRecord[]> {
      const supabase = createServerClient();
      let query = getUploadHistoryQuery(supabase).select(excludeUpdateOnlyCompanions ? '*,companion_job:packaging_jobs()' : '*');
      query = query.is('removed_at', null);
      if (excludeUpdateOnlyCompanions) {
        query = query.eq('companion_job.package_config->>updateOnlyCompanion', 'true').is('companion_job', null);
      }
      const { data, error } = await query
        .order('deployed_at', { ascending: false })
        .limit(limit);
      if (isError(error)) {
        logDatabaseError('Error fetching upload history', error);
        throw error;
      }
      return data ?? [];
    },
  },

  updatePolicies: {
    async list(userId: string, tenantId?: string): Promise<AppUpdatePolicy[]> {
      const supabase = createServerClient();
      let query = supabase.from('app_update_policies').select('*').eq('user_id', userId);
      if (tenantId) {
        query = query.eq('tenant_id', tenantId);
      }
      const { data, error } = await query.order('updated_at', { ascending: false });
      if (isError(error)) {
        logDatabaseError('Error listing update policies', error);
        throw error;
      }
      return (data ?? []) as unknown as AppUpdatePolicy[];
    },

    async getById(id: string, userId: string): Promise<AppUpdatePolicy | null> {
      const supabase = createServerClient();
      const { data, error } = await supabase
        .from('app_update_policies')
        .select('*')
        .eq('id', id)
        .eq('user_id', userId)
        .maybeSingle();
      if (isError(error) && error.code !== 'PGRST116') {
        logDatabaseError('Error fetching update policy', error);
        throw error;
      }
      return (data as unknown as AppUpdatePolicy) ?? null;
    },

    async getByKey(userId: string, tenantId: string, wingetId: string): Promise<AppUpdatePolicy | null> {
      const supabase = createServerClient();
      const { data, error } = await supabase
        .from('app_update_policies')
        .select('*')
        .eq('user_id', userId)
        .eq('tenant_id', tenantId)
        .eq('winget_id', wingetId)
        .maybeSingle();
      if (isError(error) && error.code !== 'PGRST116') {
        logDatabaseError('Error fetching update policy', error);
        throw error;
      }
      return (data as unknown as AppUpdatePolicy) ?? null;
    },

    async listAll(): Promise<AppUpdatePolicy[]> {
      const supabase = createServerClient();
      const { data, error } = await supabase
        .from('app_update_policies')
        .select('*')
        .order('updated_at', { ascending: false });
      if (isError(error)) {
        logDatabaseError('Error listing update policies', error);
        throw error;
      }
      return (data ?? []) as unknown as AppUpdatePolicy[];
    },

    async upsert(
      policy: Partial<AppUpdatePolicy> & Pick<AppUpdatePolicy, 'user_id' | 'tenant_id' | 'winget_id' | 'policy_type'>
    ): Promise<AppUpdatePolicy> {
      const supabase = createServerClient();
      const { data, error } = await supabase
        .from('app_update_policies')
        .upsert(
          {
            user_id: policy.user_id,
            tenant_id: policy.tenant_id,
            winget_id: policy.winget_id,
            policy_type: policy.policy_type,
            ...(policy.auto_update_scope !== undefined ? { auto_update_scope: policy.auto_update_scope } : {}),
            pinned_version: policy.pinned_version ?? null,
            deployment_config: (policy.deployment_config ?? null) as never,
            original_upload_history_id: policy.original_upload_history_id ?? null,
            is_enabled: policy.is_enabled ?? true,
            updated_at: policy.updated_at || new Date().toISOString(),
          },
          { onConflict: 'user_id,tenant_id,winget_id' }
        )
        .select()
        .single();

      if (isError(error)) {
        logDatabaseError('Error upserting update policy', error);
        throw error;
      }
      if (!data) {
        throw new Error('No data returned from upsert');
      }
      return data as unknown as AppUpdatePolicy;
    },

    async insertIfAbsent(policy) {
      const { error } = await createServerClient().from('app_update_policies')
        .insert({ ...policy, deployment_config: policy.deployment_config as unknown as Json });
      if (error?.code === '23505') return false;
      if (error) throw error;
      return true;
    },

    async update(id: string, userId: string, data: Partial<AppUpdatePolicy>, expectedUpdatedAt?: string): Promise<AppUpdatePolicy | null> {
      const supabase = createServerClient();
      let query = supabase.from('app_update_policies')
        .update({ ...data, updated_at: data.updated_at || new Date().toISOString() } as never)
        .eq('id', id)
        .eq('user_id', userId);
      if (expectedUpdatedAt !== undefined) query = query.eq('updated_at', expectedUpdatedAt);
      const { data: updated, error } = await query.select().maybeSingle();
      if (isError(error) && error.code !== 'PGRST116') {
        logDatabaseError('Error updating update policy', error);
        throw error;
      }
      return (updated as unknown as AppUpdatePolicy) ?? null;
    },

    async delete(id: string, userId: string): Promise<boolean> {
      const supabase = createServerClient();
      const { count, error } = await supabase
        .from('app_update_policies')
        .delete({ count: 'exact' })
        .eq('id', id)
        .eq('user_id', userId);
      if (isError(error)) {
        logDatabaseError('Error deleting update policy', error);
        throw error;
      }
      return (count ?? 0) > 0;
    },
  },

  autoUpdateHistory: {
    async create(
      record: Partial<AutoUpdateHistory> &
        Pick<AutoUpdateHistory, 'policy_id' | 'from_version' | 'to_version' | 'update_type'>
    ): Promise<AutoUpdateHistory> {
      const supabase = createServerClient();
      const { data, error } = await supabase
        .from('auto_update_history')
        .insert({
          policy_id: record.policy_id,
          packaging_job_id: record.packaging_job_id ?? null,
          from_version: record.from_version,
          to_version: record.to_version,
          update_type: record.update_type,
          status: record.status ?? 'pending',
          error_message: record.error_message ?? null,
          triggered_at: record.triggered_at || new Date().toISOString(),
          completed_at: record.completed_at ?? null,
        })
        .select()
        .single();
      if (isError(error)) {
        logDatabaseError('Error creating auto-update history', error);
        throw error;
      }
      if (!data) {
        throw new Error('No data returned from insert');
      }
      return data as unknown as AutoUpdateHistory;
    },

    async update(id: string, data: Partial<AutoUpdateHistory>): Promise<AutoUpdateHistory | null> {
      const supabase = createServerClient();
      const { data: updated, error } = await supabase
        .from('auto_update_history')
        .update(data as never)
        .eq('id', id)
        .select()
        .maybeSingle();
      if (isError(error) && error.code !== 'PGRST116') {
        logDatabaseError('Error updating auto-update history', error);
        throw error;
      }
      return (updated as unknown as AutoUpdateHistory) ?? null;
    },

    async list(userId: string, query: Parameters<DatabaseAdapter['autoUpdateHistory']['list']>[1]): Promise<AutoUpdateHistoryWithPolicy[]> {
      const supabase = createServerClient();

      let policyQuery = supabase
        .from('app_update_policies')
        .select('id, winget_id, tenant_id')
        .eq('user_id', userId);
      if (query.tenantId) policyQuery = policyQuery.eq('tenant_id', query.tenantId);
      if (query.wingetId) policyQuery = policyQuery.eq('winget_id', query.wingetId);

      const { data: policies, error: policyError } = await policyQuery;
      if (isError(policyError)) {
        logDatabaseError('Error fetching update policy ids', policyError);
        throw policyError;
      }
      const policyIds = (policies ?? []).map((policy) => policy.id);
      if (policyIds.length === 0) {
        return [];
      }

      let historyQuery = supabase
        .from('auto_update_history')
        .select(
          `*, policy:app_update_policies!policy_id(winget_id, tenant_id), packaging_job:packaging_jobs!packaging_job_id(display_name)`
        )
        .in('policy_id', policyIds)
        .order('triggered_at', { ascending: false })
        .range(query.offset, query.offset + query.limit - 1);
      if (query.status) historyQuery = historyQuery.eq('status', query.status);

      const { data, error } = await historyQuery;
      if (isError(error)) {
        logDatabaseError('Error listing auto-update history', error);
        throw error;
      }

      interface JoinedHistory extends AutoUpdateHistory {
        policy: { winget_id: string; tenant_id: string } | null;
        packaging_job: { display_name: string } | null;
      }
      return ((data ?? []) as unknown as JoinedHistory[]).map((row) => ({
        id: row.id,
        policy_id: row.policy_id,
        packaging_job_id: row.packaging_job_id,
        from_version: row.from_version,
        to_version: row.to_version,
        update_type: row.update_type,
        status: row.status,
        error_message: row.error_message,
        triggered_at: row.triggered_at,
        completed_at: row.completed_at,
        policy: {
          winget_id: row.policy?.winget_id ?? '',
          tenant_id: row.policy?.tenant_id ?? '',
        },
        display_name: row.packaging_job?.display_name,
      }));
    },

    async countForPolicies(policyIds: string[], since: string, status?: AutoUpdateStatus): Promise<number> {
      if (policyIds.length === 0) return 0;
      const supabase = createServerClient();
      let query = supabase
        .from('auto_update_history')
        .select('id', { count: 'exact', head: true })
        .in('policy_id', policyIds)
        .gte('triggered_at', since);
      if (status) query = query.eq('status', status);
      const { count, error } = await query;
      if (isError(error)) {
        logDatabaseError('Error counting auto-update history', error);
        throw error;
      }
      return count ?? 0;
    },
  },

  updateCheckResults: {
    async deleteBeforeDeployment(userId, tenantId, wingetId, completedAt) {
      const { error } = await createServerClient().from('update_check_results').delete()
        .eq('user_id', userId).eq('tenant_id', tenantId).eq('winget_id', wingetId).lt('updated_at', completedAt);
      if (error) throw error;
    },

    async list(userId: string, query: UpdateCheckQuery): Promise<UpdateCheckResult[]> {
      const supabase = createServerClient();
      let builder = supabase.from('update_check_results').select('*').eq('user_id', userId);
      if (query.tenantId) builder = builder.eq('tenant_id', query.tenantId);
      if (!query.includeDismissed) builder = builder.is('dismissed_at', null);
      if (query.criticalOnly) builder = builder.eq('is_critical', true);

      const { data, error } = await builder.order('detected_at', { ascending: false });
      if (isError(error)) {
        logDatabaseError('Error listing update check results', error);
        throw error;
      }
      return (data ?? []) as unknown as UpdateCheckResult[];
    },

    async upsert(
      record: Partial<UpdateCheckResult> &
        Pick<
          UpdateCheckResult,
          'user_id' | 'tenant_id' | 'winget_id' | 'intune_app_id' | 'display_name' | 'current_version' | 'latest_version'
        >
    ): Promise<UpdateCheckResult> {
      const supabase = createServerClient();
      const now = new Date().toISOString();

      const { data: existing, error: selectError } = await supabase
        .from('update_check_results')
        .select('id')
        .eq('user_id', record.user_id)
        .eq('tenant_id', record.tenant_id)
        .eq('winget_id', record.winget_id)
        .eq('intune_app_id', record.intune_app_id)
        .maybeSingle();
      if (isError(selectError) && selectError.code !== 'PGRST116') {
        logDatabaseError('Error reading update check result', selectError);
        throw selectError;
      }

      // A PostgREST upsert overwrites every supplied column, so use an explicit
      // update that leaves dismissed_at, notified_at, and detected_at intact.
      if (existing) {
        const { data, error } = await supabase
          .from('update_check_results')
          .update({
            display_name: record.display_name,
            current_version: record.current_version,
            latest_version: record.latest_version,
            is_critical: record.is_critical ?? false,
            is_managed: record.is_managed ?? true,
            updated_at: now,
          })
          .eq('id', existing.id)
          .select()
          .single();
        if (isError(error)) {
          logDatabaseError('Error updating update check result', error);
          throw error;
        }
        if (!data) throw new Error('No data returned from update');
        return data as unknown as UpdateCheckResult;
      }

      const { data, error } = await supabase
        .from('update_check_results')
        .insert({
          user_id: record.user_id,
          tenant_id: record.tenant_id,
          winget_id: record.winget_id,
          intune_app_id: record.intune_app_id,
          display_name: record.display_name,
          current_version: record.current_version,
          latest_version: record.latest_version,
          is_critical: record.is_critical ?? false,
          is_managed: record.is_managed ?? true,
          large_icon_type: record.large_icon_type ?? null,
          large_icon_value: record.large_icon_value ?? null,
          notified_at: record.notified_at ?? null,
          dismissed_at: record.dismissed_at ?? null,
          detected_at: record.detected_at || now,
          updated_at: record.updated_at || now,
        })
        .select()
        .single();
      if (isError(error)) {
        logDatabaseError('Error inserting update check result', error);
        throw error;
      }
      if (!data) throw new Error('No data returned from insert');
      return data as unknown as UpdateCheckResult;
    },

    async setDismissed(ids: string[], userId: string, dismissedAt: string | null): Promise<number> {
      if (ids.length === 0) return 0;
      const supabase = createServerClient();
      const { count, error } = await supabase
        .from('update_check_results')
        .update({ dismissed_at: dismissedAt, updated_at: new Date().toISOString() }, { count: 'exact' })
        .eq('user_id', userId)
        .in('id', ids);
      if (isError(error)) {
        logDatabaseError('Error dismissing update check results', error);
        throw error;
      }
      return count ?? 0;
    },

    async deleteMissing(
      userId: string,
      tenantId: string,
      keep: Array<{ wingetId: string; intuneAppId: string }>
    ): Promise<number> {
      const supabase = createServerClient();
      const { data, error } = await supabase
        .from('update_check_results')
        .select('id, winget_id, intune_app_id')
        .eq('user_id', userId)
        .eq('tenant_id', tenantId);
      if (isError(error)) {
        logDatabaseError('Error reading update check results', error);
        throw error;
      }
      const keepSet = new Set(keep.map((entry) => `${entry.wingetId}:${entry.intuneAppId}`));
      const staleIds = (data ?? [])
        .filter((row) => !keepSet.has(`${row.winget_id}:${row.intune_app_id}`))
        .map((row) => row.id);
      if (staleIds.length === 0) return 0;

      const { error: deleteError } = await supabase
        .from('update_check_results')
        .delete()
        .in('id', staleIds);
      if (isError(deleteError)) {
        logDatabaseError('Error deleting stale update check results', deleteError);
        throw deleteError;
      }
      return staleIds.length;
    },
  },

  curatedLicenceAttestations: {
    async get(
      tenantId: string,
      attestationId: string,
      attestationVersion: string
    ): Promise<CuratedLicenceAttestationRecord | null> {
      const supabase = createServerClient();
      const { data, error } = await supabase
        .from('curated_licence_attestations')
        .select('*')
        .eq('tenant_id', tenantId)
        .eq('attestation_id', attestationId)
        .eq('attestation_version', attestationVersion)
        .maybeSingle();
      if (isError(error)) {
        logDatabaseError('Error reading licence acceptance', error);
        throw error;
      }
      return (data as CuratedLicenceAttestationRecord | null) ?? null;
    },

    async listByTenant(tenantId: string): Promise<CuratedLicenceAttestationRecord[]> {
      const supabase = createServerClient();
      const { data, error } = await supabase
        .from('curated_licence_attestations')
        .select('*')
        .eq('tenant_id', tenantId)
        .order('accepted_at', { ascending: false });
      if (isError(error)) {
        logDatabaseError('Error listing licence acceptances', error);
        throw error;
      }
      return (data ?? []) as CuratedLicenceAttestationRecord[];
    },

    async accept(record: CuratedLicenceAttestationInput): Promise<CuratedLicenceAttestationRecord> {
      const supabase = createServerClient();
      // The first acceptance of an agreement version is the audit record;
      // a repeated acceptance (unique violation) leaves it unchanged.
      const { error } = await supabase.from('curated_licence_attestations').insert(record);
      if (isError(error) && error.code !== '23505') {
        logDatabaseError('Error recording licence acceptance', error);
        throw error;
      }
      const stored = await supabaseDb.curatedLicenceAttestations.get(
        record.tenant_id,
        record.attestation_id,
        record.attestation_version
      );
      if (!stored) throw new Error('Failed to record licence acceptance');
      return stored;
    },
  },

  claimedApps: {
    async upsert(claim: ClaimedAppInput): Promise<ClaimedAppRecord> {
      const supabase = createServerClient();
      const { data: existing, error: readError } = await supabase
        .from('claimed_apps')
        .select('id')
        .eq('tenant_id', claim.tenant_id)
        .eq('discovered_app_id', claim.discovered_app_id)
        .maybeSingle();
      if (isError(readError)) {
        logDatabaseError('Error reading claim', readError);
        throw readError;
      }
      const result = existing
        ? await supabase
            .from('claimed_apps')
            .update({
              user_id: claim.user_id,
              winget_package_id: claim.winget_package_id,
              device_count_at_claim: claim.device_count_at_claim ?? 0,
              status: 'pending',
              claimed_at: new Date().toISOString(),
            })
            .eq('id', existing.id)
            .select()
            .single()
        : await supabase
            .from('claimed_apps')
            .insert({ ...claim, device_count_at_claim: claim.device_count_at_claim ?? 0, status: 'pending' })
            .select()
            .single();
      if (isError(result.error) || !result.data) {
        logDatabaseError('Error recording claim', result.error);
        throw result.error ?? new Error('Failed to record claim');
      }
      return result.data as ClaimedAppRecord;
    },

    async listByTenant(tenantId: string): Promise<ClaimedAppRecord[]> {
      const supabase = createServerClient();
      const { data, error } = await supabase
        .from('claimed_apps')
        .select('*')
        .eq('tenant_id', tenantId)
        .order('claimed_at', { ascending: false });
      if (isError(error)) {
        logDatabaseError('Error listing claims', error);
        throw error;
      }
      return (data ?? []) as ClaimedAppRecord[];
    },

    async update(
      id: string,
      tenantId: string,
      data: Partial<Pick<ClaimedAppRecord, 'status' | 'intune_app_id'>>
    ): Promise<ClaimedAppRecord | null> {
      const supabase = createServerClient();
      const { data: updated, error } = await supabase
        .from('claimed_apps')
        .update(data)
        .eq('id', id)
        .eq('tenant_id', tenantId)
        .select()
        .maybeSingle();
      if (isError(error)) {
        logDatabaseError('Error updating claim', error);
        throw error;
      }
      return (updated as ClaimedAppRecord | null) ?? null;
    },
  },
};
