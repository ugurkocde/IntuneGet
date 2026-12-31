// @vitest-environment happy-dom
import { act, createElement, Fragment, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { LivePipelinePanel } from './LivePipelinePanel';

vi.mock('gt-next', () => ({
  T: ({ children }: { children: ReactNode }) => children,
  Var: Fragment,
  useGT: () => (text: string) => text,
  useLocale: () => 'en',
}));
vi.mock('@/components/AppIcon', () => ({ AppIcon: () => null }));

afterEach(() => { vi.unstubAllGlobals(); });

it.each([
  { queue: { count: 536, state: 'unknown' }, footer: 'Public QA · 536 in queue Waiting for the next dispatch check.' },
  { queue: { count: 0, state: 'unknown' }, footer: 'Public QA Waiting for the next dispatch check.' },
  { queue: { count: 0, state: 'known' }, footer: 'Public QA · 0 in queue' },
  { queue: { count: 536, state: 'known' }, footer: 'Public QA · 536 in queue' },
  { queue: { count: 0 }, footer: 'Public QA · 0 in queue' },
])('renders the public queue footer for $queue', async ({ queue, footer }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', async () => Response.json({
    serverTime: new Date().toISOString(), current: null, recent: [], queue: { ...queue, next: [], waiting: [] },
  }));
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(LivePipelinePanel)); });
    expect(container.querySelector('a[href="/qa"]')?.previousElementSibling?.textContent).toBe(footer);
  } finally {
    await act(async () => { root.unmount(); });
  }
});
