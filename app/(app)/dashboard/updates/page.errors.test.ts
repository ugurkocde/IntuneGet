// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ rows: [] as object[], trigger: vi.fn(), info: vi.fn(), hasUpdates: false, refresh: vi.fn(), refetch: vi.fn(), error: null as Error | null, userId: 'fixture-user' }));
vi.mock('sonner', () => ({ toast: { info: state.info, error: vi.fn() } }));
vi.mock('gt-next', () => ({ T: ({ children }: { children: ReactNode }) => children, Var: ({ children }: { children: ReactNode }) => children, useLocale: () => 'en-US' }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/hooks/useMicrosoftAuth', () => ({ useMicrosoftAuth: () => ({ user: { id: state.userId, tenantId: 'fixture-tenant' } }) }));
vi.mock('@/hooks/useMspOptional', () => ({ useMspOptional: () => ({ isMspUser: false, selectedTenantId: null, managedTenants: [] }) }));
vi.mock('@/components/providers/UserSettingsProvider', () => ({ useUserSettings: () => ({ settings: {} }) }));
vi.mock('@/hooks/use-updates', () => ({
  useAvailableUpdates: () => ({ data: { updates: state.rows.length ? state.rows : state.hasUpdates ? [{ id: 'app', display_name: 'Stored app', current_version: '1.0', latest_version: '2.0' }] : [], count: state.hasUpdates ? 1 : 0, criticalCount: 0 }, isLoading: false, isFetching: false, error: state.error, refetch: state.refetch }),
  useAutoUpdateHistory: () => ({ data: { history: [] }, isLoading: false, fetchMore: vi.fn(), hasMore: false, refetch: vi.fn() }),
  useRefreshAvailableUpdates: () => ({ refreshUpdates: state.refresh, isRefreshing: false }),
  useTriggerUpdate: () => ({ triggerUpdate: state.trigger }),
  useUpdatePolicy: () => ({ updatePolicy: vi.fn() }),
  useUpdatePolicies: () => ({ data: { policies: [] }, isLoading: false }),
}));
vi.mock('@/components/dashboard', () => ({
  PageHeader: ({ title, description, actions }: { title: ReactNode; description: ReactNode; actions: ReactNode }) => createElement('header', null, title, description, actions),
  AnimatedStatCard: () => null,
  StatCardGrid: ({ children }: { children: ReactNode }) => children,
  AnimatedEmptyState: ({ title, description, action }: { title: ReactNode; description: ReactNode; action?: { label: ReactNode; onClick: () => void } }) => createElement('section', null, title, description, action && createElement('button', { onClick: action.onClick }, action.label)),
}));
vi.mock('@/components/updates', () => ({ UpdateCard: ({ update, onTriggerUpdate }: { update: { display_name: string }; onTriggerUpdate: (row: object) => void }) => createElement('article', { onClick: () => onTriggerUpdate(update) }, update.display_name), UpdateCardSkeleton: () => createElement('div', null, 'Checking updates'), AutoUpdateHistory: () => null }));
vi.mock('@/components/updates/AutoUpdateAppsModal', () => ({ AutoUpdateAppsModal: () => null }));
vi.mock('framer-motion', () => ({ useReducedMotion: () => true, motion: { div: ({ children }: { children: ReactNode }) => createElement('div', null, children) } }));
import Page from './page';
let root: Root;
let host: HTMLDivElement;
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const render = async () => { await act(async () => root.render(createElement(Page))); };
const click = async (name: string) => {
  const button = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === name);
  expect(button).toBeDefined(); await act(async () => button!.click());
};
beforeEach(() => {
  state.rows = []; state.trigger.mockReset(); state.info.mockReset();
  state.hasUpdates = false; state.error = null; state.userId = 'fixture-user'; state.refresh.mockReset().mockResolvedValue({ success: true });
  state.refetch.mockReset().mockResolvedValue({ error: null });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); });
it('shows a failed live refresh instead of a successful empty state and can retry', async () => {
  state.refresh.mockRejectedValueOnce(new Error('Fixture scan was throttled'));
  await render();
  expect(host.textContent).toContain('Fixture scan was throttled');
  expect(host.textContent).not.toContain('All apps are up to date');
  await click('Try Again');
  expect(state.refresh).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain('All apps are up to date');
  expect(host.textContent).not.toContain('Fixture scan was throttled');
});
it('shows a refresh warning above stored updates unless the list query fails', async () => {
  state.hasUpdates = true;
  state.refresh.mockRejectedValueOnce(new Error('The WinGet catalog was unavailable.'));
  await render();
  await click('Refresh');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('The WinGet catalog was unavailable.');
  expect(host.querySelector('article')?.textContent).toBe('Stored app');
  expect(host.textContent).not.toContain('Failed to load updates');

  state.error = new Error('List unavailable');
  await render();
  expect(host.textContent).toContain('Failed to load updates');
  expect(host.querySelector('article')).toBeNull();
});
it('keeps the last successful check time when a later refresh fails', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-13T12:00:00Z'));
  await render();
  const lastChecked = host.querySelector('time')?.getAttribute('datetime');
  expect(lastChecked).toBe('2026-11-13T12:00:00.000Z');
  state.refresh.mockRejectedValueOnce(new Error('Fixture scan timed out'));
  await click('Refresh');
  expect(host.textContent).toContain('Fixture scan timed out');
  expect(host.textContent).not.toContain('All apps are up to date');
  expect(host.querySelector('time')?.getAttribute('datetime')).toBe(lastChecked);
});
it('does not auto refresh or show success after an initial query failure', async () => {
  state.error = new Error('Your session expired. Please sign in again.');
  await render();
  expect(host.textContent).toContain('Please sign in again');
  expect(host.textContent).not.toContain('All apps are up to date');
  expect(state.refresh).not.toHaveBeenCalled();
});
it('does not claim success while the first live scan has not completed', async () => {
  let finish!: (value: { success: boolean }) => void;
  state.refresh.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render();
  expect(host.textContent).not.toContain('All apps are up to date');
  expect(host.querySelector('time')).toBeNull();
  await act(async () => finish({ success: true }));
  expect(host.textContent).toContain('All apps are up to date');
});
it('does not display a late previous account refresh error or time in the new account', async () => {
  let fail!: (error: Error) => void;
  state.refresh.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  await render(); state.userId = 'fixture-other-user'; await render();
  const checked = host.querySelector('time')?.getAttribute('datetime');
  expect(checked).toBeDefined();
  await act(async () => fail(new Error('Previous account fixture failure')));
  expect(host.textContent).not.toContain('Previous account fixture failure');
  expect(host.querySelector('time')?.getAttribute('datetime')).toBe(checked);
});
it('keeps a retry busy through its refetch and prevents another refresh', async () => {
  state.error = new Error('Cached query failure');
  await render();
  let finish!: (value: { error: Error | null }) => void;
  state.refetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await click('Try Again');
  expect(host.textContent).toContain('Checking updates');
  expect(host.textContent).not.toContain('Try Again');
  const refresh = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Refresh');
  expect(refresh?.disabled).toBe(true);
  await act(async () => refresh!.click());
  expect(state.refresh).toHaveBeenCalledTimes(1);
  await act(async () => finish({ error: new Error('Refetch fixture failed') }));
  expect(host.textContent).toContain('Refetch fixture failed');
  expect(host.textContent).toContain('Try Again');
});
it('does not refetch the next account when an older account scan finishes', async () => {
  let finish!: (value: { success: boolean }) => void;
  state.refresh.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render();
  state.userId = 'fixture-other-user'; state.error = new Error('New account query failure');
  await render();
  await act(async () => finish({ success: true }));
  expect(state.refetch).not.toHaveBeenCalled();
  expect(host.textContent).toContain('New account query failure');
  expect(host.querySelector('time')).toBeNull();
});
it('discards a refetch completion after the account changes', async () => {
  let finish!: (value: { error: Error | null }) => void;
  state.refetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render();
  state.userId = 'fixture-other-user'; state.error = new Error('Other account query failure');
  await render();
  await act(async () => finish({ error: new Error('Previous refetch failure') }));
  state.userId = 'fixture-user'; state.error = new Error('Original account query failure'); await render();
  expect(host.textContent).not.toContain('Previous refetch failure');
  expect(host.querySelector('time')).toBeNull();
});
it.each(['scan', 'refetch'])('restarts an abandoned first %s when its account becomes active again', async phase => {
  let finish!: () => void;
  if (phase === 'scan') state.refresh.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ success: true }); }));
  else state.refetch.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ error: null }); }));
  await render();
  state.userId = 'fixture-other-user'; state.error = new Error('Other account query failed');
  await render();
  await act(async () => finish());
  state.userId = 'fixture-user'; state.error = null;
  await render();
  expect(state.refresh).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain('All apps are up to date');
});

const ready = { id: 'ready', display_name: 'Available', winget_id: 'Ready.App', current_version: '1.0', latest_version: '2.0',
  tenant_id: 'tenant', intune_app_id: 'intune', is_managed: true, has_prior_deployment: true };
const held = { ...ready, id: 'held', display_name: 'Held app', winget_id: 'Held.App', hold: { scope: 'app' } };
it('18 B excludes and names held apps in Update All', async () => {
  state.rows = [ready, held];
  await render();
  await click('Update All (1)');
  expect(document.body.textContent).toContain('1 app is on hold and not included: Held app.');
});
it.each(['VERSION_UNAVAILABLE', 'PACKAGE_UNAVAILABLE'])('19 B treats late %s as a hold in single and bulk updates', async code => {
  state.rows = [ready];
  state.trigger.mockResolvedValue({ triggered: 0, failed: 1, results: [{ ...ready, success: false, code, error: 'refusal' }] });
  await render();
  await act(async () => host.querySelector('article')!.click());
  expect(state.info).toHaveBeenCalledWith('This version is on hold. Your deployed version stays in place.');
  expect(state.refetch).toHaveBeenCalled();
  await click('Update All (1)');
  await act(async () => [...document.querySelectorAll('button')].find(b => b.textContent === 'Update All')!.click());
  expect(document.body.textContent).toContain('On hold: Available');
  expect(document.body.textContent).not.toContain('1 failed');
});

it('omits Update All when every app is held', async () => {
  state.rows = [held];
  await render();
  expect(host.textContent).not.toContain('Update All');
});
