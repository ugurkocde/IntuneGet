import { afterEach, describe, expect, it, vi } from 'vitest';
const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/lib/supabase', async () => {
  const { createClient } = await import('@supabase/supabase-js');
  return { createServerClient: () => createClient('https://database.example.test', 'unit-test-only', {
    auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: fetchMock },
  }) };
});
import { supabaseDb } from '@/lib/db/supabase-adapter';
afterEach(() => vi.clearAllMocks());

describe('Supabase unresolved Store job wire query (#2245)', () => {
  it('is scoped to the tenant and Store app id, skips archived rows and asks for one row', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: 'earlier-job', status: 'failed' }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    const job = await supabaseDb.jobs.getUnresolvedStoreJob('tenant-fixture', '9NZVDKPMR9RD');
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.pathname).toBe('/rest/v1/packaging_jobs');
    expect(url.searchParams.get('tenant_id')).toBe('eq.tenant-fixture');
    expect(url.searchParams.get('winget_id')).toBe('ilike.9NZVDKPMR9RD');
    expect(url.searchParams.get('app_source')).toBe('eq.store');
    expect(url.searchParams.get('archived_at')).toBe('is.null');
    expect(url.searchParams.get('limit')).toBe('1');
    const filter = url.searchParams.get('or')!;
    expect(filter).toContain('status.eq.uploading');
    expect(filter).toContain('STORE_APP_ASSIGN_FAILED');
    expect(filter).toContain('STORE_DEPLOY_FAILED');
    expect(filter).toContain('STORE_DEPLOY_OUTCOME_UNKNOWN');
    // A create call rejected as a permission failure wrote nothing and is released.
    expect(filter).toContain('and(status.eq.failed,error_code.eq.STORE_APP_CREATE_FAILED,or(error_category.is.null,error_category.neq.permission))');
    expect(job).toMatchObject({ id: 'earlier-job' });
  });

  it('matches a legacy row stored in lowercase by asking for a case-insensitive id match', async () => {
    fetchMock.mockResolvedValue(new Response('null', { status: 200, headers: { 'content-type': 'application/json' } }));
    await supabaseDb.jobs.getUnresolvedStoreJob('tenant-fixture', ' 9nzvdkpmr9rd ');
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.searchParams.get('winget_id')).toBe('ilike.9NZVDKPMR9RD');
  });

  it.each(['9NZ%', '9NZ_DKPMR9RD', '', '9NZ,DKPMR9RD'])('refuses the id %j without sending a query', async (id) => {
    await expect(supabaseDb.jobs.getUnresolvedStoreJob('tenant-fixture', id)).rejects.toThrow('Invalid Store app id');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('logs only the error code when a job insert fails', async () => {
    const tenant = '11111111-2222-3333-4444-555555555555';
    const email = 'admin@contoso-fixture.example';
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      code: '23505', message: `duplicate key for tenant ${tenant}`, details: `Key (user_email)=(${email}) already exists.`, hint: null,
    }), { status: 409, headers: { 'content-type': 'application/json' } }));
    const spies = (['error', 'warn', 'info', 'log', 'debug'] as const).map(level => vi.spyOn(console, level).mockImplementation(() => {}));
    try {
      await expect(supabaseDb.jobs.create({ tenant_id: tenant, user_email: email, winget_id: '9NZVDKPMR9RD' })).rejects.toBeDefined();
      const output = spies.flatMap(spy => spy.mock.calls.map(call => call.map(String).join(' '))).join('\n');
      expect(output).toContain('23505');
      expect(output).not.toContain(tenant);
      expect(output).not.toContain('contoso-fixture');
      expect(output).not.toContain('duplicate key');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('only looks at jobs created inside the 24 hour block window', async () => {
    fetchMock.mockResolvedValue(new Response('null', { status: 200, headers: { 'content-type': 'application/json' } }));
    const before = Date.now();
    await supabaseDb.jobs.getUnresolvedStoreJob('tenant-fixture', '9NZVDKPMR9RD');
    const cutoff = new URL(String(fetchMock.mock.calls[0][0])).searchParams.get('created_at')!;
    expect(cutoff.startsWith('gte.')).toBe(true);
    const cutoffMs = new Date(cutoff.slice(4)).getTime();
    expect(cutoffMs).toBeGreaterThanOrEqual(before - 24 * 60 * 60 * 1000);
    expect(cutoffMs).toBeLessThanOrEqual(Date.now() - 24 * 60 * 60 * 1000);
  });

  async function loggedOutputFor(run: () => Promise<unknown>, status: number, error: Record<string, unknown>) {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(error), { status, headers: { 'content-type': 'application/json' } }));
    const spies = (['error', 'warn', 'info', 'log', 'debug'] as const).map(level => vi.spyOn(console, level).mockImplementation(() => {}));
    try {
      await expect(run()).rejects.toBeDefined();
      return spies.flatMap(spy => spy.mock.calls.map(call => call.map(String).join(' '))).join('\n');
    } finally {
      vi.restoreAllMocks();
    }
  }

  it.each([
    ['job update', () => supabaseDb.jobs.update('job-1', { status: 'failed' })],
    ['upload history insert', () => supabaseDb.uploadHistory.create({ user_id: 'user-1', winget_id: '9NZVDKPMR9RD', intune_tenant_id: 'tenant-fixture' })],
  ])('logs only the error code and a fixed message when the %s fails', async (_name, run) => {
    const tenant = '11111111-2222-3333-4444-555555555555';
    const email = 'admin@contoso-fixture.example';
    const output = await loggedOutputFor(run, 400, {
      code: '23514', message: `check violation for tenant ${tenant}`, details: `Failing row contains (${email}, ${tenant}).`, hint: null,
    });
    expect(output).toContain('23514');
    expect(output).not.toContain(tenant);
    expect(output).not.toContain('contoso-fixture');
    expect(output).not.toContain('check violation');
  });

  it('throws a fixed error without the PostgREST message or details when the lookup fails', async () => {
    const tenant = '11111111-2222-3333-4444-555555555555';
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      code: '57014', message: `canceling statement for tenant ${tenant}`, details: 'Failing row contains (admin@contoso-fixture.example).', hint: null,
    }), { status: 500, headers: { 'content-type': 'application/json' } }));
    const error = await supabaseDb.jobs.getUnresolvedStoreJob('tenant-fixture', '9NZVDKPMR9RD').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const text = JSON.stringify(error, Object.getOwnPropertyNames(error));
    expect((error as Error).message).toBe('Store repeat lookup failed');
    expect(text).not.toContain(tenant);
    expect(text).not.toContain('contoso-fixture');
  });

  it('returns null when no earlier job matches', async () => {
    fetchMock.mockResolvedValue(new Response('null', { status: 200, headers: { 'content-type': 'application/json' } }));
    expect(await supabaseDb.jobs.getUnresolvedStoreJob('tenant-fixture', '9NZVDKPMR9RD')).toBeNull();
  });
});
