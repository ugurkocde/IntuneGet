import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({ claim: vi.fn(), update: vi.fn() }));
vi.mock('@/lib/db', () => ({ getDatabase: () => ({ jobs: { claim: state.claim, update: state.update } }), verifyPackagerApiKey: () => true }));
vi.mock('@/lib/features', () => ({ getFeatureFlags: () => ({ localPackager: true }) }));
vi.mock('@/lib/supabase', () => ({ isSupabaseServerConfigured: () => false, getServerClientOrNull: () => null, createServerClient: () => ({}) }));
import { POST } from './route';

const request = () => new NextRequest('http://localhost/api/packager/jobs', {
  method: 'POST', headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' },
  body: JSON.stringify({ jobId: 'job', packagerId: 'worker' }),
});

describe('self-hosted worker handoff', () => {
  beforeEach(() => { state.claim.mockReset(); state.update.mockReset(); });
  it('does not hand the editor-only tenant marker to the worker', async () => {
    const stored = { sourceType: 'winget', psadtConfig: { brandingCompanyName: 'Contoso Ltd', brandingCompanyNameFromTenant: 'Contoso Ltd', deployMode: 'Silent' } };
    state.claim.mockResolvedValue({ id: 'job', winget_id: 'Contoso.App', version: '1.0.0', package_config: stored });
    const body = await (await POST(request())).json();
    expect(body.claimed).toBe(true);
    expect(body.job.package_config.psadtConfig).toEqual({ brandingCompanyName: 'Contoso Ltd', deployMode: 'Silent' });
    expect(stored.psadtConfig).toHaveProperty('brandingCompanyNameFromTenant');
  });
});
