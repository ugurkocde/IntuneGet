import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { QaLiveResponse } from '@/types/qa';
import { QaLiveClient } from './QaLiveClient';

vi.mock('gt-next', () => ({ T: Fragment, Var: Fragment }));
vi.mock('@/components/AppIcon', () => ({ AppIcon: () => null }));
vi.mock('@/hooks/use-qa', () => ({
  useQaLive: () => ({ data: snapshot }),
  useCuratedQaHistory: () => ({}),
}));

const snapshot = {
  serverTime: '2026-10-08T18:00:00Z',
  runner: { state: 'idle', heartbeatAt: null },
  scheduler: { state: 'healthy', lastPollAt: null },
  current: null,
  vmBusy: null,
  recent: [],
  queue: { count: 0, next: [], waiting: [] } as QaLiveResponse['queue'],
};

function renderQueue(queue: Pick<QaLiveResponse['queue'], 'count' | 'next' | 'state'>) {
  snapshot.queue = { ...queue, waiting: [] };
  return renderToStaticMarkup(createElement(QaLiveClient));
}

describe('Next in queue', () => {
  it.each([{ state: 'known' as const }, {}])('keeps known and legacy empty snapshots clear with %j', state => {
    const html = renderQueue({ count: 0, next: [], ...state });
    expect(html).toContain('The queue is clear.');
    expect(html).toContain('No application is waiting to be tested.');
  });

  it('shows a dispatch check in both empty sections when the count is unknown', () => {
    const html = renderQueue({ count: 0, next: [], state: 'unknown' });
    expect(html.match(/Waiting for the next dispatch check\./g)).toHaveLength(2);
    expect(html).not.toContain('The queue is clear.');
    expect(html).not.toContain('No application is waiting to be tested.');
    expect(html).not.toContain('0 waiting');
  });

  it('shows a dispatch check when tests are waiting but their order is unknown', () => {
    const html = renderQueue({ count: 536, next: [], state: 'unknown' });
    expect(html).toContain('536 waiting');
    expect(html).not.toContain('Checking queue');
    expect(html.match(/Waiting for the next dispatch check\./g)).toHaveLength(2);
    expect(html).not.toContain('The queue is clear.');
  });

  it('lists the next test when its order is known', () => {
    const next: QaLiveResponse['queue']['next'] = [{ wingetId: 'Example.App', displayName: 'Example App', version: '1.2', architecture: 'x64', enqueuedAt: snapshot.serverTime }];
    const html = renderQueue({ count: 1, next }).split('aria-labelledby="queue-heading">')[1].split('</section>')[0];
    expect(html).toContain('Example App');
    expect(html).toContain('1.2 · x64');
    expect(html).not.toContain('The queue is clear.');
    expect(html).not.toContain('Waiting for the next dispatch check.');
  });
});
