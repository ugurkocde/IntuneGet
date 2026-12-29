// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { AvailableUpdate } from '@/types/update-policies';
vi.mock('gt-next', () => ({ useLocale: () => 'en-US', T: ({ children }: { children: ReactNode }) => children, Var: ({ children }: { children: ReactNode }) => children }));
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

const held = { id: 'held', winget_id: 'Example.App', display_name: 'Example', current_version: '1.0', latest_version: '2.0',
  detected_at: '2026-11-13T12:00:00Z', is_managed: true, has_prior_deployment: true,
  hold: { scope: 'version', reason: 'failed_test', latest_test_at: '2026-12-24T12:00:00Z', retest: 'open' },
} as AvailableUpdate;
it('16 B disables and describes a held update', async () => {
  const node = document.createElement('div');
  const root = createRoot(node);
  await act(async () => root.render(createElement(UpdateCard, { update: held, onPolicyChange: vi.fn(), onTriggerUpdate: vi.fn() })));
  const button = node.querySelector('button[aria-describedby]') as HTMLButtonElement;
  expect(button?.disabled).toBe(true);
  expect(button.textContent).toBe('On hold');
  const description = node.querySelector('[id="' + button.getAttribute('aria-describedby') + '"]')?.textContent;
  expect(description).toContain('did not pass our installation test');
  expect(description).toContain('Dec 24, 2026');
  expect(description).toContain('deployed version 1.0 stays in place');
  await act(async () => root.unmount());
});
it('labels a passing retest without promising release', async () => {
  const node = document.createElement('div');
  const root = createRoot(node);
  const update = { ...held, hold: { ...held.hold!, latest_test_passed: true } };
  await act(async () => root.render(createElement(UpdateCard, { update, onPolicyChange: vi.fn(), onTriggerUpdate: vi.fn() })));
  expect(node.textContent).toContain('still on hold');
  expect(node.textContent).toContain('A later installation test passed on Dec 24, 2026');
  expect(node.textContent).not.toContain('did not pass');
  await act(async () => root.unmount());
});
it.each([{ is_enabled: false, consecutive_failures: 3, last_error: 'Previous upload failed' }, { link_action: 'redeploy' }, { auto_update_scope: 'minor' }])(
  '17,20 G no automatic promise for %j and update works after refresh', async policy => {
    const node = document.createElement('div');
    const root = createRoot(node);
    const trigger = vi.fn();
    const update = { ...held, latest_version: '1.0.1', policy: { is_enabled: true, policy_type: 'auto_update', ...policy } } as AvailableUpdate;
    const render = (value: AvailableUpdate) => act(async () => root.render(createElement(UpdateCard, {
      update: value, onPolicyChange: vi.fn(), onTriggerUpdate: trigger,
    })));
    await render(update);
    if (policy.last_error) {
      expect(node.textContent).toContain('Automatic updates are paused.');
      expect(node.textContent).toContain(policy.last_error);
    }
    if (policy.link_action) expect(node.textContent).toContain('no linked deployment');
    if (policy.auto_update_scope) expect(node.textContent).toContain('Held by scope');
    expect(node.textContent).not.toContain('tried again');
    await render({ ...update, hold: null });
    await act(async () => [...node.querySelectorAll('button')].find(b => b.textContent === 'Update')!.click());
    expect(trigger).toHaveBeenCalledOnce();
    await act(async () => root.unmount());
  });
