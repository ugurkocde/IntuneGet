import { describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ getQueuedJobs: vi.fn(), claimJob: vi.fn() }));
vi.mock('../src/api-client.js', () => ({ ApiClient: class { getQueuedJobs = api.getQueuedJobs; claimJob = api.claimJob; } }));
import { JobPoller } from '../src/job-poller';
import type { PackagerConfig } from '../src/config';

describe('JobPoller tenant marker', () => {
  it('strips the editor-only tenant marker from a job claimed through the API', async () => {
    const stored = { sourceType: 'winget', psadtConfig: { brandingCompanyName: 'Contoso Ltd', brandingCompanyNameFromTenant: 'Contoso Ltd', deployMode: 'Silent' } };
    const job = { id: 'job', winget_id: 'Contoso.App', package_config: stored };
    api.getQueuedJobs.mockResolvedValue([job]);
    api.claimJob.mockResolvedValue({ claimed: true, job });
    const poller = new JobPoller({ mode: 'api', packagerId: 'worker', polling: { interval: 1000 } } as unknown as PackagerConfig);
    const result = await (poller as unknown as { claimNextJob(): Promise<{ claimed: boolean; job?: { package_config: { psadtConfig: object } } }> }).claimNextJob();
    expect(result.claimed).toBe(true);
    expect(result.job?.package_config.psadtConfig).toEqual({ brandingCompanyName: 'Contoso Ltd', deployMode: 'Silent' });
  });
});

describe('JobPoller direct Supabase claim', () => {
  const stored = { sourceType: 'winget', psadtConfig: { brandingCompanyName: 'Contoso Ltd', brandingCompanyNameFromTenant: 'Contoso Ltd', deployMode: 'Silent' } };
  const claimDirect = async () => {
    const selects: string[] = [];
    const queued = { is: () => queued, or: () => queued, order: () => queued, limit: async () => ({ data: [{ id: 'job' }], error: null }) };
    const claim = { is: () => claim, eq: () => claim, select: () => ({ single: async () => ({ data: { id: 'job', winget_id: 'Contoso.App', package_config: stored }, error: null }) }) };
    const supabase = { from: () => ({ select: (columns: string) => { selects.push(columns); return queued; }, update: () => claim }) };
    const poller = new JobPoller({ mode: 'supabase', packagerId: 'worker', polling: { interval: 1000 }, supabase: { url: 'http://localhost:54321', serviceRoleKey: 'test-key' } } as unknown as PackagerConfig);
    (poller as unknown as { supabase: unknown }).supabase = supabase;
    const direct = poller as unknown as { claimNextJobViaSupabase(): Promise<{ claimed: boolean; job?: { package_config: { psadtConfig: object } } }> };
    return { selects, result: await direct.claimNextJobViaSupabase() };
  };

  it('reads only the job and app identifiers needed for the atomic claim', async () => {
    expect((await claimDirect()).selects).toEqual(['id,intune_app_id']);
  });

  it('never carries the marker into the claimed job projection', async () => {
    const { result } = await claimDirect();
    expect(result.claimed).toBe(true);
    expect(result.job?.package_config.psadtConfig).toEqual({ brandingCompanyName: 'Contoso Ltd', deployMode: 'Silent' });
  });
});
