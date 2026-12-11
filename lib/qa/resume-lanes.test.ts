import { describe, expect, it, vi } from 'vitest';
import { DECIDED_CANDIDATE_STATUSES, DECIDED_LANE_SIZE, RESUME_BATCH_SIZE, loadDecidedResumeJobs, mergeResumeLanes } from './resume-lanes';

const rows = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => ({ id: `${prefix}-${index}` }));

describe('mergeResumeLanes', () => {
  it('puts decided jobs first, deduplicates and caps the batch', () => {
    const due = rows('due', 30);
    const { jobs, decidedSelected } = mergeResumeLanes([{ id: 'due-3' }, { id: 'late' }], due);
    expect(jobs.map(job => job.id).slice(0, 3)).toEqual(['due-3', 'late', 'due-0']);
    expect(jobs).toHaveLength(RESUME_BATCH_SIZE);
    expect(new Set(jobs.map(job => job.id)).size).toBe(RESUME_BATCH_SIZE);
    expect(decidedSelected).toBe(2);
  });

  it('always leaves due-order slots for the rest of the waiting set', () => {
    const { jobs, decidedSelected } = mergeResumeLanes(rows('decided', 40), rows('due', 40));
    expect(decidedSelected).toBe(DECIDED_LANE_SIZE);
    expect(jobs.filter(job => job.id.startsWith('due-'))).toHaveLength(RESUME_BATCH_SIZE - DECIDED_LANE_SIZE);
  });
});

describe('loadDecidedResumeJobs', () => {
  function client(result: unknown) {
    const calls: Array<[string, unknown[]]> = [];
    const builder: Record<string, unknown> = {};
    for (const name of ['select', 'eq', 'lte', 'in', 'order']) builder[name] = (...args: unknown[]) => { calls.push([name, args]); return builder; };
    builder.limit = (...args: unknown[]) => { calls.push(['limit', args]); return Promise.resolve(result); };
    return { supabase: { from: vi.fn(() => builder) } as never, calls };
  }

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
});
