import { describe, expect, it, vi } from 'vitest';
import { DECIDED_CANDIDATE_STATUSES, DECIDED_LANE_SIZE, RESUME_BATCH_SIZE, loadDecidedResumeJobs, loadRelinkResumeJobs, mergeResumeLanes, resumeProbeShares } from './resume-lanes';

const rows = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => ({ id: `${prefix}-${index}` }));

describe('resumeProbeShares', () => {
  it('keeps a fixed floor per lane and alternates which lane has a full-limit turn', () => {
    const slots = [0, 1, 2, 3].map(slot => resumeProbeShares(slot * 300_000));
    expect(slots.map(share => [share.priority, share.due])).toEqual([[10, 10], [10, 10], [10, 10], [10, 10]]);
    expect(slots.map(share => share.priority + share.due)).toEqual([20, 20, 20, 20]);
    expect(slots.map(share => share.turn)).toEqual(['due', 'priority', 'due', 'priority']);
  });
});

describe('mergeResumeLanes', () => {
  it('reserves two early relink slots without double counting due or passed jobs', () => {
    const due = rows('due', 30);
    const result = mergeResumeLanes(rows('passed', 10), due, [due[4], ...rows('link', 3)]);
    expect(result.jobs.slice(0, 5).map(job => job.id)).toEqual(['due-0', 'passed-0', 'due-4', 'link-0', 'due-1']);
    expect([...result.relinkIds]).toEqual(['due-4', 'link-0']);
    expect(result.jobs).toHaveLength(25);
    expect(new Set(result.jobs.map(job => job.id)).size).toBe(25);
    expect(result.decidedSelected).toBe(10);
    expect(result.priorityIds.has('due-4')).toBe(false);
  });

  it('interleaves the passed lane with due order, deduplicates and caps the batch', () => {
    const due = rows('due', 30);
    const { jobs, decidedSelected, priorityIds } = mergeResumeLanes([{ id: 'due-3' }, { id: 'late' }], due);
    expect(jobs.map(job => job.id).slice(0, 4)).toEqual(['due-0', 'due-3', 'due-1', 'late']);
    expect([...priorityIds].sort()).toEqual(['due-3', 'late']);
    expect(jobs).toHaveLength(RESUME_BATCH_SIZE);
    expect(new Set(jobs.map(job => job.id)).size).toBe(RESUME_BATCH_SIZE);
    expect(decidedSelected).toBe(2);
  });

  it('counts a job found by both reads as passed whichever read placed it', () => {
    const { jobs, priorityIds, decidedSelected } = mergeResumeLanes([{ id: 'oldest' }, { id: 'b' }], [{ id: 'oldest' }, { id: 'x' }]);
    expect(jobs.map(job => job.id)).toEqual(['oldest', 'x', 'b']);
    expect([...priorityIds].sort()).toEqual(['b', 'oldest']);
    expect(decidedSelected).toBe(2);
  });

  it('always leaves due-order slots for the rest of the waiting set', () => {
    const { jobs, decidedSelected } = mergeResumeLanes(rows('decided', 40), rows('due', 40));
    expect(decidedSelected).toBe(DECIDED_LANE_SIZE);
    expect(jobs.filter(job => job.id.startsWith('due-'))).toHaveLength(RESUME_BATCH_SIZE - DECIDED_LANE_SIZE);
  });

  it('alternates due-order and passed jobs across the first 20 slots on every tick', () => {
    // Held passed jobs come back every tick; due order keeps every other slot.
    for (let tick = 0; tick < 3; tick++) {
      const { jobs } = mergeResumeLanes(rows('held-passed', DECIDED_LANE_SIZE), rows(`due-${tick}`, 40));
      const probed = jobs.slice(0, 20);
      expect(probed.filter(job => job.id.startsWith('due-'))).toHaveLength(10);
      expect(probed.map(job => job.id.startsWith('due-'))).toEqual(Array.from({ length: 20 }, (_, index) => index % 2 === 0));
    }
  });
});

describe('resume lane reads', () => {
  function client(result: unknown) {
    const calls: Array<[string, unknown[]]> = [];
    const builder: Record<string, unknown> = {};
    for (const name of ['select', 'eq', 'lte', 'in', 'or', 'order', 'limit']) builder[name] = (...args: unknown[]) => { calls.push([name, args]); return builder; };
    builder.abortSignal = () => Promise.resolve(result);
    return { supabase: { from: vi.fn(() => builder) } as never, calls };
  }

  it('keeps null links and superseded candidates in one due-ordered read', async () => {
    const { supabase, calls } = client({ data: [{ id: 'job', qa_candidates: null }], error: null });
    expect(await loadRelinkResumeJobs(supabase, 'now')).toEqual({ rows: [{ id: 'job' }], deferred: false });
    expect(calls).toEqual([
      ['select', ['*, qa_candidates(status)']],
      ['eq', ['status', 'awaiting_qa']],
      ['lte', ['qa_resume_due_at', 'now']],
      ['eq', ['qa_candidates.status', 'superseded']],
      ['or', ['qa_candidate_id.is.null,qa_candidates.not.is.null']],
      ['order', ['qa_resume_due_at', { ascending: true }]],
      ['order', ['id', { ascending: true }]],
      ['limit', [2]],
    ]);
  });

  it('selects due waiting jobs whose candidate is decided and strips the embedded status', async () => {
    const { supabase, calls } = client({ data: [{ id: 'job', qa_candidates: { status: 'passed' } }], error: null });
    const result = await loadDecidedResumeJobs(supabase, '2026-12-11T04:00:00.000Z');
    expect(result).toEqual({ rows: [{ id: 'job' }], deferred: false });
    expect(calls).toEqual([
      ['select', ['*, qa_candidates!inner(status)']],
      ['eq', ['status', 'awaiting_qa']],
      ['lte', ['qa_resume_due_at', '2026-12-11T04:00:00.000Z']],
      ['in', ['qa_candidates.status', DECIDED_CANDIDATE_STATUSES]],
      ['order', ['qa_resume_due_at', { ascending: true }]],
      ['order', ['id', { ascending: true }]],
      ['limit', [DECIDED_LANE_SIZE]],
    ]);
    expect(DECIDED_CANDIDATE_STATUSES).not.toContain('queued');
  });

  it('defers on a read error or a thrown client without failing the run', async () => {
    expect(await loadDecidedResumeJobs(client({ data: null, error: { message: 'x' } }).supabase, 'now')).toEqual({ rows: [], deferred: true });
    const throwing = { from: () => { throw new Error('boom'); } } as never;
    expect(await loadDecidedResumeJobs(throwing, 'now')).toEqual({ rows: [], deferred: true });
  });

  it('defers instead of hanging when the read stalls past its deadline', async () => {
    const builder: Record<string, unknown> = {};
    for (const name of ['select', 'eq', 'lte', 'in', 'order', 'limit']) builder[name] = () => builder;
    builder.abortSignal = (signal: AbortSignal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    const started = Date.now();
    expect(await loadDecidedResumeJobs({ from: () => builder } as never, 'now', 50)).toEqual({ rows: [], deferred: true });
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
