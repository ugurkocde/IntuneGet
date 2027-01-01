import { expect, it, vi } from 'vitest';
import { supabaseDb } from '../supabase-adapter';

const from = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase', () => ({ createServerClient: () => ({ from }) }));

it.each(['user', 'tenant'] as const)('filters archives before limiting visible %s jobs and supports old schemas', async scope => {
  const identity = scope + '_id';
  const fetchJobs = () => scope === 'user' ? supabaseDb.jobs.getByUserId('mine') : supabaseDb.jobs.getByTenantId('mine');
  let oldSchema = false;
  const rows = Array.from({ length: 60 }, (_, i) => ({ [identity]: 'mine', id: i,
    archived_at: i < 50 ? 'yesterday' : null, status: i === 59 ? 'uploading' : 'deployed' }));
  from.mockImplementation(() => {
    let visible = rows;
    let filtered = false;
    const query = {
      select: () => query,
      eq: (key: string, value: string) => {
        expect([key, value]).toEqual([identity, 'mine']);
        return query;
      },
      is: (key: string, value: null) => {
        expect([key, value]).toEqual(['archived_at', null]);
        visible = rows.filter(row => !row.archived_at);
        filtered = true;
        return query;
      },
      order: () => query,
      limit: (limit: number) => filtered && oldSchema
        ? { data: null, error: { code: '42703', message: 'column archived_at does not exist' } }
        : { data: visible.slice(0, limit), error: null },
    };
    return query;
  });
  const result = await fetchJobs();
  expect(result).toHaveLength(10);
  expect(result.at(-1)?.status).toBe('uploading');
  oldSchema = true;
  rows.splice(0, 50);
  expect(await fetchJobs()).toEqual(result);
});
