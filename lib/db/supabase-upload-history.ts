import type { SupabaseClient } from '@supabase/supabase-js';
import type { UploadHistoryFilter, UploadHistoryRecord } from './types';

// Model this projection explicitly to avoid inferring the recursive types of
// the empty PostgREST embed used to filter upload history.
interface UploadHistoryQuery {
  eq(column: string, value: string): UploadHistoryQuery;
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
  filter?: UploadHistoryFilter,
): Promise<UploadHistoryRecord | null> {
  const name = filter?.intuneDisplayName;
  const query = supabase.from('upload_history')
    .select(name === undefined ? '*' : '*,named_job:packaging_jobs()') as unknown as UploadHistoryQuery;
  query
    .eq('user_id', userId)
    .eq('intune_tenant_id', tenantId)
    .eq('winget_id', wingetId);
  const nameColumn = 'named_job.package_config->>intuneDisplayName';
  if (filter?.packagingJobId !== undefined) query.eq('packaging_job_id', filter.packagingJobId);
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
