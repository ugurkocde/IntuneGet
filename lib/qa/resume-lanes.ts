import type { createServerClient } from '@/lib/supabase';

export const RESUME_BATCH_SIZE = 25;
// Up to this many slots go to jobs whose QA candidate passed. They are
// interleaved with the due-order rotation so both lanes share the approval
// probe and time budgets. Other decided states keep the due-order path until
// their retry and relink paths are isolated per job.
export const DECIDED_LANE_SIZE = 10;
export const RELINK_LANE_SIZE = 2;
export const DECIDED_CANDIDATE_STATUSES = ['passed'];
export const RESUME_PROBE_LIMIT = 20;
// Each lane keeps a reserved minimum of the shared approval probes while it
// still has unvisited jobs. A lane may borrow whatever the other lane has not
// reserved or has finished with, so the share is a floor and never a cap.
export const DECIDED_PROBE_SHARE = 10;
const PROBE_PRIORITY_SLOT_MS = 300_000;

export type ResumeLane = 'priority' | 'due';

/**
 * Probe floors per lane for the tick that starts at startedAt, plus the lane
 * whose first job to reach the guard gets the whole limit this tick. The turn
 * alternates every cron slot, so the oldest deferred job of each lane meets an
 * untouched budget every other tick. The slot parity is the only state.
 */
export function resumeProbeShares(startedAt: number): { priority: number; due: number; turn: ResumeLane } {
  return {
    priority: DECIDED_PROBE_SHARE,
    due: RESUME_PROBE_LIMIT - DECIDED_PROBE_SHARE,
    turn: Math.floor(startedAt / PROBE_PRIORITY_SLOT_MS) % 2 === 1 ? 'priority' : 'due',
  };
}
export const DECIDED_READ_TIMEOUT_MS = 5_000;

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
  timeoutMs = DECIDED_READ_TIMEOUT_MS,
): Promise<{ rows: Array<Row & Record<string, unknown>>; deferred: boolean }> {
  return loadResumeJobs(supabase, dueBefore, timeoutMs, 'passed');
}

export async function loadRelinkResumeJobs(
  supabase: ReturnType<typeof createServerClient>,
  dueBefore: string,
  timeoutMs = DECIDED_READ_TIMEOUT_MS,
) {
  return loadResumeJobs(supabase, dueBefore, timeoutMs, 'relink');
}

async function loadResumeJobs(
  supabase: ReturnType<typeof createServerClient>,
  dueBefore: string,
  timeoutMs: number,
  lane: 'passed' | 'relink',
): Promise<{ rows: Array<Row & Record<string, unknown>>; deferred: boolean }> {
  try {
    const query = supabase
      .from('packaging_jobs')
      .select(lane === 'passed' ? '*, qa_candidates!inner(status)' : '*, qa_candidates(status)')
      .eq('status', 'awaiting_qa')
      .lte('qa_resume_due_at', dueBefore);
    // A left embed preserves unlinked jobs. Only superseded candidates survive
    // the embedded filter, so both cases share one ordered, limited read.
    const filtered = lane === 'passed'
      ? query.in('qa_candidates.status', DECIDED_CANDIDATE_STATUSES)
      : query.eq('qa_candidates.status', 'superseded').or('qa_candidate_id.is.null,qa_candidates.not.is.null');
    const { data, error } = await filtered
      .order('qa_resume_due_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(lane === 'passed' ? DECIDED_LANE_SIZE : RELINK_LANE_SIZE)
      .abortSignal(AbortSignal.timeout(timeoutMs));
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

/**
 * Interleaves due order and the passed lane (due first), deduplicated, capped at
 * the batch size. A job found by both reads is one job in the batch but still a
 * passed job: lane membership never depends on which read placed it first.
 */
export function mergeResumeLanes<T extends Row>(decided: T[], due: T[], relink: T[] = []) {
  const links = relink.slice(0, RELINK_LANE_SIZE);
  const relinkIds = new Set(links.map(row => row.id));
  const jobs: T[] = [];
  const seen = new Set<string>();
  const priorityIds = new Set<string>();
  const priority = decided.slice(0, DECIDED_LANE_SIZE);
  const add = (row: T, fromPriority: boolean) => {
    if (seen.has(row.id)) {
      if (fromPriority) priorityIds.add(row.id);
      return;
    }
    if (jobs.length >= RESUME_BATCH_SIZE) return;
    seen.add(row.id);
    jobs.push(row);
    if (fromPriority) priorityIds.add(row.id);
  };
  for (let index = 0; index < Math.max(priority.length, due.length, links.length); index++) {
    if (due[index]) add(due[index], false);
    if (priority[index]) add(priority[index], true);
    // Preserve the first turn for each existing lane, even on a short tick.
    if (index === 0) for (const row of links) add(row, false);
  }
  // Concurrent reads can disagree. Passed membership wins for probe accounting.
  for (const id of priorityIds) relinkIds.delete(id);
  return { jobs, decidedSelected: priorityIds.size, priorityIds, relinkIds };
}
