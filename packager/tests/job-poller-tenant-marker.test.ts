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
