import type { createServerClient } from '@/lib/supabase';
import { unsupportedDependencyIdentifier } from '@/lib/unsupported-dependency';
import { isReviewedWingetDependency } from '@/lib/winget-dependencies';
import { structuredQaPollLog } from './poll-observability';

const OFFSET_ID = 'qa-dependency-block-offset';
const PAGE_SIZE = 500;
const DELETE_LIMIT = 50;
const CONCURRENCY = 5;

export async function clearReviewedDependencyBlocks(
  supabase: ReturnType<typeof createServerClient>,
  requestId: string | null
): Promise<void> {
  let stage = 'read';
  try {
    const signal = AbortSignal.timeout(5_000);
    const { data: saved, error: stateError } = await supabase.from('qa_automation_state')
      .select('value').eq('id', OFFSET_ID).abortSignal(signal).maybeSingle();
    if (stateError) throw stateError;
    const offset = typeof saved?.value === 'number' ? saved.value : 0;
    const { data, error } = await supabase.from('qa_package_blocks')
      .select('winget_id,version,architecture,installer_sha256,block_code,detail')
      .eq('block_code', 'unreviewed_dependency')
      .order('winget_id').order('version').order('architecture').order('installer_sha256')
      .range(offset, offset + PAGE_SIZE - 1).abortSignal(signal);
    if (error) throw error;

    const stale = [];
    let scanned = 0;
    for (const row of data) {
      scanned++;
      const id = unsupportedDependencyIdentifier({ code: row.block_code, detail: row.detail });
      if (id && isReviewedWingetDependency(id)) stale.push(row);
      if (stale.length === DELETE_LIMIT) break;
    }

    let removed = 0;
    let failed = 0;
    for (let i = 0; i < stale.length; i += CONCURRENCY) {
      await Promise.all(stale.slice(i, i + CONCURRENCY).map(async row => {
        try {
          // Match the entire projection so a replacement block survives.
          const result = await supabase.from('qa_package_blocks')
            .delete({ count: 'exact' }).match(row).abortSignal(signal);
          if (result.error) failed++;
          else removed += result.count ?? 0;
        } catch {
          failed++;
        }
      }));
    }
    if (removed || failed) {
      structuredQaPollLog(failed ? 'error' : 'info', 'qa_dependency_block_cleanup', {
        requestId, scanned, removed, failed,
      });
    }

    // Deletes shift the next page left. Wrap after reaching the end of the table.
    const next = scanned === PAGE_SIZE || scanned < data.length ? offset + scanned - removed : 0;
    if (next !== offset) {
      stage = 'checkpoint';
      const { error } = await supabase.from('qa_automation_state').upsert({
        id: OFFSET_ID, value: next, updated_at: new Date().toISOString(),
      }).abortSignal(AbortSignal.timeout(2_500));
      if (error) throw error;
    }
  } catch {
    structuredQaPollLog('error', 'qa_dependency_block_cleanup_failed', { requestId, stage });
  }
}
