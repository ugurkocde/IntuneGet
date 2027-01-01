import { beforeEach, expect, it, vi } from 'vitest';
import { createServerClient } from '@/lib/supabase';
import { createAuditLog } from '@/lib/audit-logger';
import { postWebhook } from '@/lib/webhooks/destination';
import { NextRequest } from 'next/server';
import { DELETE, GET } from '@/app/api/msp/batch-deployments/[id]/route';
import { advanceInProgressBatches, onJobCompleted } from './batch-orchestrator';

vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: async () => ({ userId: 'owner', userEmail: 'owner@example.test' }) }));
vi.mock('@/lib/supabase', () => ({ createServerClient: vi.fn() }));
vi.mock('@/lib/db', () => ({ getDatabase: vi.fn() }));
vi.mock('@/lib/audit-logger', () => ({ createAuditLog: vi.fn() }));
vi.mock('@/lib/webhooks/destination', () => ({
  postWebhook: vi.fn(async () => ({ status: 204, bodyExcerpt: '' })),
}));

type Row = Record<string, unknown>;

function fixture(statuses: string[], status = 'in_progress') {
  const batch = { id: 'b', status, organization_id: 'org', concurrency_limit: 0,
    total_tenants: statuses.length, completed_tenants: 0, failed_tenants: 0 };
  const items = statuses.map((_, i) => ({
    id: String(i), batch_id: 'b', packaging_job_id: String(i), status: 'in_progress', started_at: '2000',
  }));
  const deliveries: Row[] = [];
  const beforeWrite = vi.fn<(table: string, patch: Row) => void>();
  const tables: Record<string, Row[]> = {
    msp_user_memberships: [{ user_id: 'owner', msp_organization_id: 'org', role: 'owner' }],
    msp_batch_deployments: [batch],
    msp_batch_deployment_items: items,
    packaging_jobs: statuses.map((status, i) => ({
      id: String(i), status, error_message: status === 'failed' ? 'original failure' : null,
    })).filter(job => job.status !== 'missing'),
    msp_webhook_configurations: [{ id: 'wh', organization_id: 'org', event_types: ['batch.completed'],
      is_enabled: true, url: 'https://fixture.invalid', headers: {} }],
    msp_webhook_deliveries: deliveries,
  };

  vi.mocked(createServerClient).mockReturnValue({ from(table: string) {
    const filters: ((row: Row) => boolean)[] = [];
    let limit: number | undefined;
    let order: string | undefined;
    let joinBatch = false;
    let patch: Row | undefined;
    let inserted: Row[] | undefined;
    function run() {
      if (inserted) {
        deliveries.push(...inserted);
        return inserted;
      }
      if (patch) beforeWrite(table, patch);
      const rows = tables[table].filter(row => filters.every(filter => filter(row)));
      if (patch) rows.forEach(row => Object.assign(row, patch));
      if (order) rows.sort((a, b) => String(a[order!]).localeCompare(String(b[order!])));
      return rows.slice(0, limit).map(row => ({ ...row }));
    }
    const query = {
      select(columns: string) { joinBatch = columns.includes('msp_batch_deployments!inner'); return query; },
      order(key: string) { order = key; return query; },
      limit(size: number) { limit = size; return query; },
      gt(k: string, value: string) { filters.push(r => String(r[k]) > value); return query; },
      is(k: string, value: null) { filters.push(r => r[k] === value); return query; },
      eq(k: string, value: unknown) {
        if (joinBatch && k === 'msp_batch_deployments.status') {
          filters.push(r => tables.msp_batch_deployments.some(b => b.id === r.batch_id && b.status === value));
        } else filters.push(r => r[k] === value);
        return query;
      },
      in(k: string, values: unknown[]) { filters.push(r => values.includes(r[k])); return query; },
      contains(k: string, values: string[]) {
        filters.push(r => values.every(v => (r[k] as string[]).includes(v))); return query;
      },
      lt(k: string, value: string) { filters.push(r => String(r[k]) < value); return query; },
      lte(k: string, value: string | number) {
        filters.push(r => typeof value === 'number' ? Number(r[k]) <= value : String(r[k]) <= value);
        return query;
      },
      update(values: Row) { patch = values; return query; },
      insert(rows: Row[]) {
        inserted = rows.map(r => ({ ...r, id: 'delivery', attempts: 0, max_attempts: 3 }));
        return query;
      },
      single: async () => ({ data: run()[0] }),
      maybeSingle: async () => ({ data: run()[0] }),
      then(resolve: (value: unknown) => void) {
        const data = run();
        resolve({ data, count: data.length });
      },
    };
    return query;
  } } as unknown as ReturnType<typeof createServerClient>);
  return { batch, items, deliveries, beforeWrite, tables };
}

beforeEach(() => vi.clearAllMocks());

it('recovers all terminal jobs, leaves active jobs running and times out only missing jobs', async () => {
  const { batch, items } = fixture(['completed', 'deployed', 'duplicate_skipped', 'failed',
    'qa_failed', 'cancelled', 'missing', 'uploading']);
  expect(await advanceInProgressBatches()).toMatchObject({ errors: [], staleItemsRecovered: 7, batchesCompleted: 0 });
  expect(items.map(i => i.status)).toEqual(['completed', 'completed', 'completed', 'failed',
    'failed', 'failed', 'failed', 'in_progress']);
  expect(items[3]).toMatchObject({ error_message: 'original failure' });
  expect(items[4]).toMatchObject({ error_message: 'QA failed' });
  expect(items[5]).toMatchObject({ error_message: 'Packaging was cancelled' });
  expect(items[6]).toMatchObject({ error_message: 'Timed out waiting for packaging' });
  expect(batch).toMatchObject({ completed_tenants: 3, failed_tenants: 4, status: 'in_progress' });
  expect(postWebhook).not.toHaveBeenCalled();
});

it('counts late results and skipped tenants without publishing completion for a cancelled batch', async () => {
  const { batch, items, deliveries } = fixture(['deployed', 'failed', 'missing'], 'cancelled');
  items[2].status = 'skipped';
  await onJobCompleted('0', 'completed');
  expect(batch).toMatchObject({ status: 'cancelled', completed_tenants: 1, failed_tenants: 1 });
  await onJobCompleted('1', 'failed');
  await onJobCompleted('0', 'failed');
  expect(batch).toMatchObject({ status: 'cancelled', completed_tenants: 1, failed_tenants: 2 });
  expect(items.map(i => i.status)).toEqual(['completed', 'failed', 'skipped']);
  expect(deliveries).toEqual([]);
  expect(postWebhook).not.toHaveBeenCalled();
  expect(createAuditLog).not.toHaveBeenCalled();
});

it('does not overwrite a newer cancelled batch count with an older partial result', async () => {
  const { batch, items, beforeWrite } = fixture(['deployed', 'failed'], 'cancelled');
  beforeWrite.mockImplementation(table => {
    if (table !== 'msp_batch_deployments') return;
    items[1].status = 'failed';
    Object.assign(batch, { completed_tenants: 1, failed_tenants: 1 });
  });
  await onJobCompleted('0', 'completed');
  expect(batch).toMatchObject({ status: 'cancelled', completed_tenants: 1, failed_tenants: 1 });
});

function cancel() {
  return DELETE(new NextRequest('https://fixture.invalid/api/msp/batch-deployments/b', { method: 'DELETE' }),
    { params: Promise.resolve({ id: 'b' }) });
}

it('counts tenants skipped during cancellation even if no more callbacks arrive', async () => {
  const { batch, items } = fixture(['missing', 'missing'], 'pending');
  items.forEach(item => { item.status = 'pending'; });
  expect((await cancel()).status).toBe(200);
  expect((await cancel()).status).toBe(200);
  expect(items.map(i => i.status)).toEqual(['skipped', 'skipped']);
  expect(batch).toMatchObject({ status: 'cancelled', completed_tenants: 0, failed_tenants: 2 });
  expect(createAuditLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'batch.deployment_cancelled' }));
  expect(postWebhook).not.toHaveBeenCalled();
});

it('returns matching item and header counts on the last poll before counters are persisted', async () => {
  const { items } = fixture(['deployed', 'missing'], 'cancelled');
  items[0].status = 'completed';
  items[1].status = 'skipped';
  const response = await GET(new NextRequest('https://fixture.invalid/api/msp/batch-deployments/b'),
    { params: Promise.resolve({ id: 'b' }) });
  expect(await response.json()).toMatchObject({
    batch: { status: 'cancelled', completed_tenants: 1, failed_tenants: 1 },
  });
});

it('cannot cancel a batch that finished between the read and the cancellation write', async () => {
  const { batch, beforeWrite } = fixture(['deployed']);
  beforeWrite.mockImplementationOnce(() => { batch.status = 'completed'; });
  expect((await cancel()).status).toBe(400);
  expect(batch.status).toBe('completed');
  expect(createAuditLog).not.toHaveBeenCalled();
});

it('racing final callbacks and a replay produce one delivery and one audit entry', async () => {
  const { batch, deliveries } = fixture(['deployed', 'failed']);
  await Promise.all([onJobCompleted('0', 'completed'), onJobCompleted('1', 'failed')]);
  await onJobCompleted('0', 'failed');
  expect(batch).toMatchObject({ status: 'completed', completed_tenants: 1, failed_tenants: 1 });
  expect(deliveries).toMatchObject([{ event_type: 'batch.completed', status: 'success', attempts: 1 }]);
  expect(postWebhook).toHaveBeenCalledTimes(1);
  expect(createAuditLog).toHaveBeenCalledTimes(1);
});

it('sweeps lost callbacks after DELETE without restarting work or emitting completion', async () => {
  const { batch, items, deliveries, tables } = fixture([
    'deployed', 'failed', 'missing', 'uploading', 'missing', 'missing', 'missing',
  ]);
  items[4].status = 'pending';
  items[5].started_at = new Date().toISOString();
  Object.assign(items[6], { packaging_job_id: null });
  expect((await cancel()).status).toBe(200);
  expect(await advanceInProgressBatches()).toEqual({
    errors: [], staleItemsRecovered: 4, batchesCompleted: 0, itemsStarted: 0,
  });
  expect(items.map(i => i.status)).toEqual([
    'completed', 'failed', 'failed', 'in_progress', 'skipped', 'in_progress', 'failed',
  ]);
  expect(batch).toMatchObject({ status: 'cancelled', completed_tenants: 1, failed_tenants: 4 });
  await onJobCompleted('0', 'failed');
  await onJobCompleted('1', 'completed');
  expect((await advanceInProgressBatches()).staleItemsRecovered).toBe(0);
  tables.packaging_jobs.find(j => j.id === '3')!.status = 'completed';
  items[5].started_at = '2000';
  const results = await Promise.all([advanceInProgressBatches(), advanceInProgressBatches()]);
  expect(results.map(r => r.staleItemsRecovered).reduce((a, b) => a + b)).toBe(2);
  expect(batch).toMatchObject({ status: 'cancelled', completed_tenants: 2, failed_tenants: 5 });
  expect(items[4].status).toBe('skipped');
  expect(deliveries).toEqual([]);
  expect(createAuditLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'batch.deployment_cancelled' }));
  expect(postWebhook).not.toHaveBeenCalled();
});

it('seeks past active items and scopes repairs to the cancelled parent', async () => {
  const { batch, items, tables } = fixture(['completed'], 'cancelled');
  items[0].id = 'z';
  for (let i = 1; i <= 100; i++) {
    const id = String(i);
    tables.msp_batch_deployments.push({ ...batch, id });
    tables.msp_batch_deployment_items.push({ ...items[0], id, batch_id: id, packaging_job_id: id });
    tables.packaging_jobs.push({ id, status: 'awaiting_qa' });
  }
  tables.msp_batch_deployments.push({ ...batch, id: 'other', status: 'failed' });
  tables.msp_batch_deployment_items.push({ ...items[0], id: 'other', batch_id: 'other' });
  expect(await advanceInProgressBatches()).toMatchObject({ errors: [], staleItemsRecovered: 1 });
  expect(batch.completed_tenants).toBe(1);
  expect(items.slice(1).every(i => i.status === 'in_progress')).toBe(true);
});

it('does not apply obsolete job evidence after relinking or refreshing a cancelled item', async () => {
  const { batch, items, beforeWrite } = fixture(['completed', 'missing'], 'cancelled');
  beforeWrite.mockImplementationOnce(() => {
    items[0].packaging_job_id = 'replacement';
    items[1].started_at = new Date().toISOString();
  });
  expect(await advanceInProgressBatches()).toMatchObject({ errors: [], staleItemsRecovered: 0 });
  await onJobCompleted('0', 'failed');
  expect(items.map(i => i.status)).toEqual(['in_progress', 'in_progress']);
  expect(batch).toMatchObject({ status: 'cancelled', completed_tenants: 0, failed_tenants: 0 });
});
