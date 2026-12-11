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
    expect(url.searchParams.get('winget_id')).toBe('eq.9NZVDKPMR9RD');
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

  it('returns null when no earlier job matches', async () => {
    fetchMock.mockResolvedValue(new Response('null', { status: 200, headers: { 'content-type': 'application/json' } }));
    expect(await supabaseDb.jobs.getUnresolvedStoreJob('tenant-fixture', '9NZVDKPMR9RD')).toBeNull();
  });
});
