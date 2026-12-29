// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { AvailableUpdate } from '@/types/update-policies';
vi.mock('gt-next', () => ({ T: ({ children }: { children: ReactNode }) => children, Var: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/components/AppIcon', () => ({ AppIcon: () => null }));
vi.mock('./UpdatePolicySelector', () => ({ UpdatePolicySelector: ({ paused, onPolicyChange }: { paused?: boolean; onPolicyChange: (type: 'auto_update') => Promise<void> }) => createElement('button', { onClick: () => onPolicyChange('auto_update') }, paused ? 'Resume' : 'Active selector') }));
vi.mock('framer-motion', () => ({ useReducedMotion: () => true, AnimatePresence: ({ children }: { children: ReactNode }) => children,
  motion: { div: ({ children }: { children: ReactNode }) => createElement('div', null, children), span: ({ children }: { children: ReactNode }) => createElement('span', null, children) } }));
import { UpdateCard } from './UpdateCard';
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
it('shows a paused policy and forwards the selector recovery action', async () => {
  const node = document.createElement('div'); document.body.append(node); const root = createRoot(node);
  const update = { id: 'fixture-update', winget_id: 'Fixture.App', display_name: 'Fixture app', current_version: '1.0.0', latest_version: '1.0.1',
    detected_at: '2026-11-13T12:00:00Z', is_managed: true, has_prior_deployment: true,
    policy: { id: 'fixture-policy', policy_type: 'auto_update', is_enabled: false, consecutive_failures: 3 } } as AvailableUpdate;
  const change = vi.fn(async () => {});
  try {
    await act(async () => root.render(createElement(UpdateCard, { update, onPolicyChange: change, onTriggerUpdate: vi.fn(), onDismiss: vi.fn() })));
    expect(node.textContent).toContain('Paused');
    const resume = [...node.querySelectorAll('button')].find(b => b.textContent === 'Resume');
    expect(resume).toBeDefined();
    await act(async () => resume!.click());
    expect(change).toHaveBeenCalledWith(update, 'auto_update', undefined);
  } finally { await act(async () => root.unmount()); node.remove(); }
});


it.each(['A fixture upload failed', '<img src=x onerror=alert(1)>', null])('shows the paused failure detail or an honest fallback: %s', async (lastError) => {
  const node = document.createElement('div'); document.body.append(node); const root = createRoot(node);
  const update = { id: 'fixture-update', winget_id: 'Fixture.App', display_name: 'Fixture app', current_version: '1.0', latest_version: '1.1', detected_at: '2026-11-13T12:00:00Z', is_managed: true, has_prior_deployment: true,
    policy: { id: 'fixture-policy', policy_type: 'auto_update', is_enabled: false, consecutive_failures: 3, last_error: lastError } } as AvailableUpdate;
  try {
    await act(async () => root.render(createElement(UpdateCard, { update, onPolicyChange: vi.fn(), onTriggerUpdate: vi.fn() })));
    expect(node.textContent).toContain(lastError ?? 'No recent failure detail is available.');
    expect(node.querySelector('img')).toBeNull();
  } finally { await act(async () => root.unmount()); node.remove(); }
});

it.each(['reselect', 'redeploy'] as const)('replaces the green automatic status with %s instructions', async action => {
  const node = document.createElement('div');
  const root = createRoot(node);
  const update = { id: 'fixture-update', winget_id: 'Fixture.App', display_name: 'Fixture app',
    current_version: '1.0', latest_version: '1.1', detected_at: '2026-11-13T12:00:00Z', is_managed: true,
    policy: { id: 'fixture-policy', policy_type: 'auto_update', is_enabled: true, consecutive_failures: 0,
      link_action: action } } as AvailableUpdate;
  try {
    await act(async () => root.render(createElement(UpdateCard, { update, onPolicyChange: vi.fn(), onTriggerUpdate: vi.fn() })));
    const notice = node.querySelector('[role="status"]')?.textContent;
    expect(notice).toContain('no linked deployment');
    expect(notice).toContain('wait for it to finish');
    expect([...node.querySelectorAll('span')].some(span => span.textContent === 'Auto-update')).toBe(false);
    if (action === 'reselect') {
      expect(notice).toContain('Notify only');
      expect(notice).toContain('Auto-update');
      expect(notice).toContain('latest deployment');
      expect(notice).not.toContain('catalog');
    } else {
      expect(notice).toContain('Auto update');
      expect(notice).toContain('new Intune app');
      expect(notice).toContain('assignments');
      expect(notice).toContain('Deploy as new app anyway');
      expect(notice).toContain('Deployments');
    }
  } finally { await act(async () => root.unmount()); }
});
