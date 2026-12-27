// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { AutoUpdateHistory } from './AutoUpdateHistory';
import type { AutoUpdateHistoryWithPolicy } from '@/types/update-policies';

vi.mock('framer-motion', () => ({
  motion: { div: ({ children }: { children: React.ReactNode }) => children },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
  useReducedMotion: () => true,
}));
vi.mock('gt-next', () => ({ T: ({ children }: { children: string }) => children }));

it.each(['completed', 'failed', 'cancelled', 'packaging'])('shows appropriate details for a %s update', async status => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const message = status === 'completed' ? 'Hosted updates skipped the Update Only app.' : 'Deployment failed';
  const history = [{ id: 'job', status, policy: { winget_id: 'Test.App', tenant_id: 't' }, display_name: 'Test', update_type: 'patch',
    triggered_at: new Date().toISOString(), error_message: message }] as AutoUpdateHistoryWithPolicy[];
  try {
    await act(async () => root.render(createElement(AutoUpdateHistory, { history })));
    await act(async () => container.querySelector('button')!.click());
    const detail = Array.from(container.querySelectorAll('p')).find(p => p.textContent === message);
    if (status === 'packaging') {
      expect(detail).toBeUndefined();
      return;
    }
    expect(detail).toBeDefined();
    expect(detail!.classList.contains('text-status-error')).toBe(status === 'failed' || status === 'cancelled');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
