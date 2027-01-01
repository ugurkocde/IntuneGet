import type { createServerClient } from '@/lib/supabase';

type Client = ReturnType<typeof createServerClient>;

export async function readBatchProgress(supabase: Client, batchId: string) {
  const { data: items, error } = await supabase.from('msp_batch_deployment_items')
    .select('status').eq('batch_id', batchId);
  if (error) throw error;
  return summarizeBatchItems(items);
}

export function summarizeBatchItems(items: { status: string }[]) {
  const completed = items.filter(item => item.status === 'completed').length;
  const failed = items.filter(item => item.status === 'failed').length;
  const skipped = items.filter(item => item.status === 'skipped').length;
  return {
    total: items.length,
    skipped,
    unfinished: completed + failed + skipped < items.length,
    counters: { completed_tenants: completed, failed_tenants: failed + skipped },
  };
}

// A late callback may count work after cancellation, but cannot change the
// batch status or roll a newer snapshot back. Terminal items never restart.
export async function saveBatchCounters(
  supabase: Client,
  batchId: string,
  counters: { completed_tenants: number; failed_tenants: number },
  statuses: ('in_progress' | 'cancelled')[],
) {
  const { error } = await supabase.from('msp_batch_deployments').update(counters)
    .eq('id', batchId).in('status', statuses)
    .lte('completed_tenants', counters.completed_tenants)
    .lte('failed_tenants', counters.failed_tenants);
  if (error) throw error;
}
