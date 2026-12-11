import type { createServerClient } from '@/lib/supabase';

export const RESUME_BATCH_SIZE = 25;
// Up to this many slots go to jobs whose QA candidate has reached a decision;
// the rest keep the due-order rotation for everything else.
export const DECIDED_LANE_SIZE = 20;
export const DECIDED_CANDIDATE_STATUSES = ['passed', 'failed', 'error', 'superseded'];

type Row = { id: string };

/**
 * Issue 2239: waiting jobs whose candidate is still queued are rescheduled a
 * minute ahead and re-enter the due set, so a due-order batch alone walks the
 * whole set and a decided candidate can wait a full rotation. This reads due
 * jobs with a decided candidate first. A failed read returns deferred=true and
 * the caller keeps the due-order batch only.
 */
export async function loadDecidedResumeJobs(
  supabase: ReturnType<typeof createServerClient>,
  dueBefore: string,
): Promise<{ rows: Array<Row & Record<string, unknown>>; deferred: boolean }> {
  try {
    const { data, error } = await supabase
      .from('packaging_jobs')
      .select('*, qa_candidates!inner(status)')
      .eq('status', 'awaiting_qa')
      .lte('qa_resume_due_at', dueBefore)
      .in('qa_candidates.status', DECIDED_CANDIDATE_STATUSES)
      .order('qa_resume_due_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(DECIDED_LANE_SIZE);
    if (error || !Array.isArray(data)) return { rows: [], deferred: true };
    return {
      rows: (data as unknown as Array<Row & Record<string, unknown>>).map(row => {
        // The embedded candidate status is only a selection filter.
        const { qa_candidates: _candidate, ...job } = row;
        return job as Row & Record<string, unknown>;
      }),
      deferred: false,
    };
  } catch {
    return { rows: [], deferred: true };
  }
}

/** Decided lane first (capped), then due order, deduplicated, capped at the batch size. */
export function mergeResumeLanes<T extends Row>(decided: T[], due: T[]): { jobs: T[]; decidedSelected: number } {
  const jobs: T[] = [];
  const seen = new Set<string>();
  for (const row of decided) {
    if (jobs.length >= DECIDED_LANE_SIZE) break;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    jobs.push(row);
  }
  const decidedSelected = jobs.length;
  for (const row of due) {
    if (jobs.length >= RESUME_BATCH_SIZE) break;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    jobs.push(row);
  }
  return { jobs, decidedSelected };
}
