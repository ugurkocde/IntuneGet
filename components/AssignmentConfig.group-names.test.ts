// @vitest-environment happy-dom
import { InteractionRequiredAuthError } from '@azure/msal-browser';
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cachedAccount, createMsalTestDouble } from '@/test-utils/msal-test-double';
import type { PackageAssignment } from '@/types/upload';
import { AssignmentConfig } from './AssignmentConfig';

vi.mock('@azure/msal-react', () => ({
  useMsal: () => msal.context,
  useIsAuthenticated: () => msal.context.accounts.length > 0,
}));

vi.mock('@/lib/msal-config', () => ({ graphScopes: ['fixture.read'] }));

vi.mock('@/components/providers/UserSettingsProvider', () => ({ useUserSettings: () => ({ packageDefaults: null }) }));
vi.mock('@/hooks/useMspOptional', () => ({
  useMspOptional: () => ({ isMspUser: true, selectedTenantId: 'customer-tenant' }),
}));

const included: PackageAssignment = {
  type: 'group',
  intent: 'available',
  groupId: 'AAAAAAAA-1111-4111-8111-111111111111',
  groupName: 'Old included name',
  filterId: 'filter-id',
  filterName: 'Test filter',
  filterType: 'exclude',
  autoUpdateSupersededApps: true,
};
const excluded: PackageAssignment = {
  type: 'exclusionGroup',
  intent: 'required',
  groupId: 'BBBBBBBB-2222-4222-8222-222222222222',
  groupName: 'Old excluded name',
};

let root: Root;
let msal: ReturnType<typeof createMsalTestDouble>;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  msal = createMsalTestDouble({ cachedAccounts: [cachedAccount] });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function render(initialAssignments: PackageAssignment[], { initializeMsal = true } = {}) {
  if (initializeMsal) {
    const initialization = msal.instance.initialize();
    msal.finishInitialization();
    await initialization;
  }

  const onChange = vi.fn();

  function Editor() {
    const [assignments, setAssignments] = useState(initialAssignments);
    return createElement(AssignmentConfig, {
      assignments,
      onChange(next) {
        onChange(next);
        setAssignments(next);
      },
    });
  }

  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const rerender = () => act(async () => root.render(createElement(Editor)));
  await rerender();
  return { onChange, rerender };
}

it('shows current names for included and excluded groups and updates only the saved labels', async () => {
  const lookup = vi.fn().mockResolvedValue(Response.json({
    names: {
      [included.groupId!.toLowerCase()]: 'Renamed include',
      [excluded.groupId!.toLowerCase()]: 'Renamed exclude',
    },
  }));
  vi.stubGlobal('fetch', lookup);

  const { onChange } = await render([included, excluded]);

  expect(document.body.textContent).toContain('Renamed include');
  expect(document.body.textContent).toContain('Renamed exclude');
  expect(onChange).toHaveBeenCalledExactlyOnceWith([
    { ...included, groupName: 'Renamed include' },
    { ...excluded, groupName: 'Renamed exclude' },
  ]);
  expect(lookup).toHaveBeenCalledTimes(1);
  const [url, options] = lookup.mock.calls[0];
  expect(new URL(url, 'http://localhost').searchParams.get('ids')).toBe(
    [included.groupId, excluded.groupId].join(',').toLowerCase()
  );
  expect(options.headers).toEqual({
    Authorization: 'Bearer fixture-token',
    'X-MSP-Tenant-Id': 'customer-tenant',
  });
});

it('shows the saved name and refreshes it without AbortSignal.any', async () => {
  const anyDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
  Object.defineProperty(AbortSignal, 'any', { configurable: true, value: undefined });
  try {
    expect(AbortSignal.any).toBeUndefined();
    const pending = Promise.withResolvers<Response>();
    const lookup = vi.fn().mockReturnValue(pending.promise);
    vi.stubGlobal('fetch', lookup);

    await render([included]);

    expect(document.body.textContent).toContain(included.groupName);
    const query = new URLSearchParams({ ids: included.groupId!.toLowerCase() });
    expect(lookup).toHaveBeenCalledExactlyOnceWith(
      `/api/intune/groups?${query}`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    await act(async () => {
      pending.resolve(Response.json({ names: { [included.groupId!.toLowerCase()]: 'Renamed include' } }));
    });

    expect(document.body.textContent).toContain('Renamed include');
  } finally {
    if (anyDescriptor) Object.defineProperty(AbortSignal, 'any', anyDescriptor);
    else Reflect.deleteProperty(AbortSignal, 'any');
  }
});

it('keeps the saved name until MSAL finishes initializing and then refreshes it once', async () => {
  const lookup = vi.fn().mockResolvedValue(Response.json({
    names: { [excluded.groupId!.toLowerCase()]: 'Renamed exclude' },
  }));
  vi.stubGlobal('fetch', lookup);
  const initialization = msal.instance.initialize();
  let editor: Awaited<ReturnType<typeof render>>;
  try {
    editor = await render([excluded], { initializeMsal: false });

    expect(document.body.textContent).toContain(excluded.groupName);
    expect(msal.instance.getActiveAccount).not.toHaveBeenCalled();
    expect(msal.instance.acquireTokenSilent).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(editor.onChange).not.toHaveBeenCalled();
  } finally {
    msal.finishInitialization();
    await initialization;
  }

  await editor.rerender();

  expect(lookup).toHaveBeenCalledOnce();
  expect(document.body.textContent).toContain('Renamed exclude');
});

it('keeps the saved name when silent token acquisition requires interaction', async () => {
  const lookup = vi.fn();
  vi.stubGlobal('fetch', lookup);
  const acquireTokenPopup = vi.fn();
  Object.assign(msal.instance, { acquireTokenPopup });
  msal.instance.acquireTokenSilent.mockRejectedValueOnce(new InteractionRequiredAuthError());

  const { onChange } = await render([excluded]);

  expect(document.body.textContent).toContain(excluded.groupName);
  expect(msal.instance.acquireTokenSilent).toHaveBeenCalledExactlyOnceWith({
    account: cachedAccount,
    scopes: ['fixture.read'],
  });
  expect(acquireTokenPopup).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();
  expect(onChange).not.toHaveBeenCalled();
});

it.each([403, 404])('keeps the saved name when the lookup returns %s', async (status) => {
  const lookup = vi.fn().mockResolvedValue(new Response(null, { status }));
  vi.stubGlobal('fetch', lookup);

  const { onChange } = await render([excluded]);

  expect(lookup).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).toContain(excluded.groupName);
  expect(onChange).not.toHaveBeenCalled();
});

it('preserves edits made while looking up a name', async () => {
  const pending = Promise.withResolvers<Response>();
  const lookup = vi.fn().mockReturnValue(pending.promise);
  vi.stubGlobal('fetch', lookup);
  const { onChange } = await render([included]);

  const select = document.querySelector<HTMLSelectElement>('select:not(#assignment-new-group-intent)')!;
  await act(async () => {
    select.value = 'uninstall';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => {
    pending.resolve(Response.json({ names: { [included.groupId!.toLowerCase()]: 'Renamed include' } }));
  });

  expect(onChange).toHaveBeenLastCalledWith([
    { ...included, intent: 'uninstall', autoUpdateSupersededApps: false, groupName: 'Renamed include' },
  ]);
  expect(lookup).toHaveBeenCalledTimes(1);
});
