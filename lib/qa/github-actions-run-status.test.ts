import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getGitHubActionsConfigMock } = vi.hoisted(() => ({
  getGitHubActionsConfigMock: vi.fn(),
}));

vi.mock('@/lib/github-actions', () => ({
  getGitHubActionsConfig: getGitHubActionsConfigMock,
}));

import { isQaWorkflowRunCompleted } from './github-actions-run-status';

beforeEach(() => {
  vi.clearAllMocks();
  getGitHubActionsConfigMock.mockReturnValue({
    token: 'secret-token',
    owner: 'example',
    workflowsRepo: 'workflows',
    ref: 'main',
  });
});

function workflowRun(overrides: Record<string, unknown> = {}) {
  return {
    id: 34748233863,
    status: 'completed',
    event: 'workflow_dispatch',
    head_branch: 'main',
    path: '.github/workflows/intune-qa.yml',
    ...overrides,
  };
}

describe('isQaWorkflowRunCompleted', () => {
  it('recognizes the completed protected QA workflow', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(workflowRun()), { status: 200 })
    );

    await expect(isQaWorkflowRunCompleted('34748233863', fetchMock)).resolves.toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.github.com/repos/example/workflows/actions/runs/34748233863'
    );
  });

  it('leaves a workflow that is still executing active', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(workflowRun({ status: 'in_progress' })), { status: 200 })
    );

    await expect(isQaWorkflowRunCompleted('34748233863', fetchMock)).resolves.toBe(false);
  });

  it.each([
    ['wrong workflow', { path: '.github/workflows/package-intunewin.yml' }],
    ['wrong branch', { head_branch: 'feature' }],
    ['wrong event', { event: 'push' }],
    ['wrong ID', { id: 34748233864 }],
  ])('fails closed for a %s response', async (_label, overrides) => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(workflowRun(overrides)), { status: 200 })
    );

    await expect(isQaWorkflowRunCompleted('34748233863', fetchMock))
      .rejects.toThrow('GitHub returned an invalid QA workflow response');
  });

  it.each([
    [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1893456120', 'x-ratelimit-resource': 'core' }, '0', 'private', 'core'],
    [429, { 'retry-after': '120', 'x-ratelimit-resource': 'private/path' }, 'unknown', 'private', 'unknown'],
    [403, { 'x-ratelimit-remaining': 'private' }, 'unknown', 'private rate limit detail', 'unknown'],
  ] as const)('reports HTTP %i rate limits without logging response details', async (status, headers, remaining, body, resource) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    try {
      const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status, headers }));
      const retryAt = status === 403 && remaining === 'unknown'
        ? '2030-01-01T00:01:00.000Z' : '2030-01-01T00:02:00.000Z';
      await expect(isQaWorkflowRunCompleted('34748233863', fetchMock))
        .rejects.toMatchObject({ name: 'QaRunRateLimitError', retryAt });
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        `GitHub QA run check rate limited: HTTP ${status}, resource ${resource}, remaining ${remaining}, retry at ${retryAt}`
      );
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it.each(['0', '1'])('preserves HTTP 403 with remaining %s when reading the body fails', async remaining => {
    const response = new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': remaining } });
    vi.spyOn(response, 'text').mockRejectedValue(new Error('Body unavailable'));
    const check = isQaWorkflowRunCompleted('34748233863', vi.fn().mockResolvedValue(response));
    if (remaining === '0') {
      await expect(check).rejects.toMatchObject({ name: 'QaRunRateLimitError' });
    } else {
      await expect(check).rejects.toThrow('Could not inspect QA workflow 34748233863 (403)');
    }
  });

  it('fails closed on a plain 403', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('Forbidden', { status: 403 }));
    await expect(isQaWorkflowRunCompleted('34748233863', fetchMock))
      .rejects.toThrow('Could not inspect QA workflow 34748233863 (403)');
  });

  it('fails closed when GitHub cannot provide the run', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('unavailable', { status: 503 }));

    await expect(isQaWorkflowRunCompleted('34748233863', fetchMock))
      .rejects.toThrow('Could not inspect QA workflow 34748233863 (503)');
  });

  it.each(['', 'abc', '0', '-1', '9007199254740992'])('rejects an invalid run ID: %s', async (runId) => {
    await expect(isQaWorkflowRunCompleted(runId, vi.fn()))
      .rejects.toThrow(/invalid GitHub workflow run ID|safe integer range/);
  });
});
