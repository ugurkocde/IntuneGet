import type { SupabaseClient } from '@supabase/supabase-js';
import { isValidUuid } from '@/lib/allow-available-uninstall';
import type { UploadHistoryFilter, UploadHistoryRecord } from './types';

// Model this projection explicitly to avoid inferring the recursive types of
// the empty PostgREST embed used to filter upload history.
interface UploadHistoryQuery {
  eq(column: string, value: string): UploadHistoryQuery;
  is(column: string, value: null): UploadHistoryQuery;
  filter(column: string, operator: string, value: unknown): UploadHistoryQuery;
  not(column: string, operator: string, value: unknown): UploadHistoryQuery;
  order(column: string, options: { ascending: boolean }): UploadHistoryQuery;
  limit(count: number): UploadHistoryQuery;
  maybeSingle(): Promise<{ data: UploadHistoryRecord | null; error: unknown }>;
}

/**
 * An update policy is scoped to a Winget package, which can have several
 * Intune apps. Resolve the latest upload with the name saved on that policy
 * before using its Intune app ID for assignments and supersedence.
 */
export async function getLatestSupabaseUpload(
  supabase: SupabaseClient,
  userId: string,
  tenantId: string,
  wingetId: string,
  filter?: UploadHistoryFilter & { excludeContentUpdates?: boolean },
): Promise<UploadHistoryRecord | null> {
  const name = filter?.intuneDisplayName;
  if (filter?.uploadId !== undefined && !isValidUuid(filter.uploadId)) return null;
  const standardOnly = filter?.packagingJobId === undefined && filter?.uploadId === undefined;
  const projection = '*' + (name === undefined ? '' : ',named_job:packaging_jobs()') +
    (standardOnly ? ',companion_job:packaging_jobs()' : '') +
    (standardOnly && filter?.excludeContentUpdates ? ',content_job:packaging_jobs()' : '');
  const query = supabase.from('upload_history').select(projection) as unknown as UploadHistoryQuery;
  if (standardOnly && filter?.excludeContentUpdates) {
    query.eq('content_job.package_config->>updateMode', 'sameApp').is('content_job', null);
  }
  if (standardOnly) {
    query.eq('companion_job.package_config->>updateOnlyCompanion', 'true').is('companion_job', null);
  }
  query.is('removed_at', null)
    .eq('user_id', userId)
    .eq('intune_tenant_id', tenantId)
    .eq('winget_id', wingetId);
  const nameColumn = 'named_job.package_config->>intuneDisplayName';
  if (filter?.packagingJobId !== undefined) query.eq('packaging_job_id', filter.packagingJobId);
  if (filter?.uploadId !== undefined) query.eq('id', filter.uploadId);
  if (name === null) {
    // Keep older uploads without a retained packaging job eligible.
    query.not(nameColumn, 'is', null);
    query.filter('named_job', 'is', null);
  } else if (name !== undefined) {
    query.filter(nameColumn, 'eq', name);
    query.not('named_job', 'is', null);
  }
  const { data, error } = await query.order('deployed_at', { ascending: false }).limit(1)
    .maybeSingle();
  if (error) throw new Error('Could not verify the source Intune deployment');
  return data;
}
