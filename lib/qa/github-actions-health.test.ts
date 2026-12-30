import { describe, expect, it, vi } from 'vitest';
import { getGitHubActionsHealth } from './github-actions-health';

describe('getGitHubActionsHealth', () => {
  it.each(['operational', 'degraded_performance'])('allows dispatch when Actions reports %s', async (status) => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      components: [
        { name: 'Git Operations', status: 'operational' },
        { name: 'Actions', status },
      ],
    }), { status: 200 }));

    await expect(getGitHubActionsHealth(fetchMock)).resolves.toEqual({
      operational: true,
      status,
    });
  });

  it.each(['major_outage', 'partial_outage', 'under_maintenance', 'unrecognised'])(
    'blocks dispatch when Actions reports %s', async (status) => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({
        components: [{ name: 'Actions', status }],
      }), { status: 200 }));

      await expect(getGitHubActionsHealth(fetchMock)).resolves.toEqual({
        operational: false,
        status,
      });
    }
  );

  it('fails closed when the status response cannot be trusted', async () => {
    const fetchMock = vi.fn(async () => new Response('unavailable', { status: 503 }));

    await expect(getGitHubActionsHealth(fetchMock)).resolves.toEqual({
      operational: false,
      status: 'unknown',
    });
  });
});
