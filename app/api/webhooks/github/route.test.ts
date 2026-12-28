import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';
import { POST } from './route';

const { single, updateById } = vi.hoisted(() => ({ single: vi.fn(), updateById: vi.fn() }));
vi.mock('@/lib/supabase', () => ({
  createServerClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ single }) }),
      update: () => ({ eq: updateById }),
    }),
  }),
}));
vi.mock('@/lib/github-issues', () => ({ addIssueComment: vi.fn(), closeIssueWithLabel: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  ['lookup', 404, 'Suggestion not found for issue #42'],
  ['update', 500, 'Failed to update suggestion:'],
] as const)('logs only the database code for suggestion %s failures', async (step, status, label) => {
  vi.stubEnv('GITHUB_WEBHOOK_SECRET', 'fixture');
  vi.stubEnv('GITHUB_OWNER', 'owner');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const error = { code: '42501', message: 'private@example.test', details: 'private tenant', hint: 'private hint' };
  single.mockResolvedValue(step === 'lookup' ? { data: null, error } : { data: { id: 'suggestion' }, error: null });
  updateById.mockResolvedValue({ error });
  const body = JSON.stringify({
    action: 'created', comment: { body: '/implemented', user: { login: 'owner' } },
    issue: { number: 42, labels: [{ name: 'app-request' }] },
  });
  const response = await POST(new NextRequest('https://example.test/api/webhooks/github', {
    method: 'POST', body,
    headers: {
      'x-github-event': 'issue_comment',
      'x-hub-signature-256': 'sha256=' + createHmac('sha256', 'fixture').update(body).digest('hex'),
    },
  }));
  expect(response.status).toBe(status);
  expect(log.mock.calls).toEqual([[label, 'database error (code: 42501)']]);
});
