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
    [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1893456120' }, '0', 'private'],
    [429, { 'retry-after': '120' }, 'unknown', 'private'],
    [403, { 'x-ratelimit-remaining': 'private' }, 'unknown', 'private rate limit detail'],
  ] as const)('reports HTTP %i rate limits without logging response details', async (status, headers, remaining, body) => {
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
        `GitHub QA run check rate limited: HTTP ${status}, remaining ${remaining}, retry at ${retryAt}`
      );
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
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
