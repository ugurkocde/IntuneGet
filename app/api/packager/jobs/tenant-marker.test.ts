import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({ claim: vi.fn(), update: vi.fn(), getByStatus: vi.fn(), getById: vi.fn(), release: vi.fn() }));
vi.mock('@/lib/db', () => ({ getDatabase: () => ({ jobs: { claim: state.claim, update: state.update, getByStatus: state.getByStatus, getById: state.getById, release: state.release } }), verifyPackagerApiKey: () => true }));
vi.mock('@/lib/features', () => ({ getFeatureFlags: () => ({ localPackager: true }) }));
vi.mock('@/lib/supabase', () => ({ isSupabaseServerConfigured: () => false, getServerClientOrNull: () => null, createServerClient: () => ({}) }));
import { DELETE, GET, PATCH, POST } from './route';

const request = () => new NextRequest('http://localhost/api/packager/jobs', {
  method: 'POST', headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' },
  body: JSON.stringify({ jobId: 'job', packagerId: 'worker' }),
});

describe('self-hosted worker handoff', () => {
  beforeEach(() => { Object.values(state).forEach(mock => mock.mockReset()); });
  it('does not hand the editor-only tenant marker to the worker', async () => {
    const stored = { sourceType: 'winget', psadtConfig: { brandingCompanyName: 'Contoso Ltd', brandingCompanyNameFromTenant: 'Contoso Ltd', deployMode: 'Silent' } };
    state.claim.mockResolvedValue({ id: 'job', winget_id: 'Contoso.App', version: '1.0.0', package_config: stored });
    const body = await (await POST(request())).json();
    expect(body.claimed).toBe(true);
    expect(body.job.package_config.psadtConfig).toEqual({ brandingCompanyName: 'Contoso Ltd', deployMode: 'Silent' });
    expect(stored.psadtConfig).toHaveProperty('brandingCompanyNameFromTenant');
  });

  const storedJob = () => ({
    id: 'job', winget_id: 'Contoso.App', version: '1.0.0',
    package_config: { sourceType: 'winget', psadtConfig: { brandingCompanyName: 'Contoso Ltd', brandingCompanyNameFromTenant: 'Contoso Ltd', deployMode: 'Silent' } },
  });
  const cleanConfig = { brandingCompanyName: 'Contoso Ltd', deployMode: 'Silent' };
  const authed = (method: string, url: string, body?: unknown) => new NextRequest(url, {
    method, headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  it('does not list the tenant marker to the worker', async () => {
    state.getByStatus.mockResolvedValue([storedJob()]);
    const body = await (await GET(authed('GET', 'http://localhost/api/packager/jobs'))).json();
    expect(body.jobs[0].package_config.psadtConfig).toEqual(cleanConfig);
  });

  it('does not return the tenant marker from a heartbeat or progress update', async () => {
    state.getById.mockResolvedValue({ id: 'job', status: 'packaging' });
    state.update.mockResolvedValue(storedJob());
    const body = await (await PATCH(authed('PATCH', 'http://localhost/api/packager/jobs', { jobId: 'job', packagerId: 'worker', progressPercent: 10 }))).json();
    expect(body.updated).toBe(true);
    expect(body.job.package_config.psadtConfig).toEqual(cleanConfig);
  });

  it('does not return the tenant marker when a job is released', async () => {
    state.release.mockResolvedValue(storedJob());
    const body = await (await DELETE(authed('DELETE', 'http://localhost/api/packager/jobs?jobId=job&packagerId=worker'))).json();
    expect(body.released).toBe(true);
    expect(body.job.package_config.psadtConfig).toEqual(cleanConfig);
  });
});
