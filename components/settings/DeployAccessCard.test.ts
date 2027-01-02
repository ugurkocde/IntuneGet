// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ getAccessToken: async () => 'token' }));
vi.mock('@/hooks/useMicrosoftAuth', () => ({ useMicrosoftAuth: () => auth }));
vi.mock('gt-next', () => ({ T: ({ children }: { children: unknown }) => children, Var: ({ children }: { children: unknown }) => children }));
import { DeployAccessCard } from './DeployAccessCard';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const group = { id: 'group-1', name: 'App Deployers' };
const administrator = { canDeploy: true, isAdministrator: true, group: null, managedByEnvironment: false, configurable: true };
const fetchMock = vi.fn();
let root: Root;

const settle = (ms = 0) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
async function render(access: Record<string, unknown>) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/intune/groups')) {
      return Response.json({ groups: [
        { id: 'group-1', displayName: 'App Deployers', securityEnabled: true },
        { id: 'group-2', displayName: 'Mail List', securityEnabled: false },
      ] });
    }
    if (init?.method === 'PUT') return Response.json({ group });
    if (init?.method === 'DELETE') return Response.json({ group: null });
    return Response.json(access);
  });
  await act(async () => root.render(createElement(DeployAccessCard)));
  await settle();
}
const button = (text: string) => Array.from(document.querySelectorAll('button')).find((entry) => entry.textContent?.includes(text));
const text = () => document.body.textContent ?? '';

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

it('lets an administrator choose and remove a group', async () => {
  await render(administrator);
  expect(text()).toContain('No group chosen');
  const input = document.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'App');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle(350);
  expect(text()).not.toContain('Mail List');
  await act(async () => button('App Deployers')!.click());
  await settle();
  expect(fetchMock).toHaveBeenCalledWith('/api/tenant/deployer-group',
    expect.objectContaining({ method: 'PUT', body: JSON.stringify({ groupId: 'group-1' }) }));
  expect(text()).toContain('App Deployers');

  await act(async () => button('Remove group')!.click());
  await settle();
  expect(text()).toContain('No group chosen');
});

it.each([
  [true, 'You can deploy because you are a member'],
  [false, 'You cannot deploy at the moment'],
])('is read only for everybody else (can deploy: %s)', async (canDeploy, expected) => {
  await render({ ...administrator, isAdministrator: false, canDeploy, group });
  expect(text()).toContain('App Deployers');
  expect(text()).toContain(expected);
  expect(document.querySelector('input')).toBeNull();
  expect(button('Remove group')).toBeUndefined();
});

it('is read only when the server configuration names the group', async () => {
  await render({ ...administrator, group: { id: 'group-1', name: null }, managedByEnvironment: true, configurable: false });
  expect(text()).toContain('group-1');
  expect(text()).toContain('set in the server configuration');
  expect(document.querySelector('input')).toBeNull();
});

it('shows the message of a failed request', async () => {
  fetchMock.mockResolvedValue(Response.json({ error: 'The deployer group is temporarily unavailable.' }, { status: 503 }));
  await act(async () => root.render(createElement(DeployAccessCard)));
  await settle();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('temporarily unavailable');
});

it('clears an earlier load error after a successful load', async () => {
  const getAccessToken = auth.getAccessToken;
  try {
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'Temporarily unavailable.' }, { status: 503 }));
    await act(async () => root.render(createElement(DeployAccessCard)));
    await settle();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    // A new session gives the card a new token function, which loads again.
    auth.getAccessToken = async () => 'next-token';
    await render(administrator);
    expect(text()).toContain('No group chosen');
    expect(document.querySelector('[role="alert"]')).toBeNull();
  } finally {
    auth.getAccessToken = getAccessToken;
  }
});
