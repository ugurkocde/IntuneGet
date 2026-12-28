// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/hooks/useMicrosoftAuth', () => ({
  useMicrosoftAuth: () => ({ getAccessToken: async () => 'token' }),
}));
vi.mock('@/components/providers/UserSettingsProvider', () => ({ useUserSettings: () => ({ packageDefaults: null }) }));
vi.mock('@/hooks/useMspOptional', () => ({
  useMspOptional: () => ({ isMspUser: false, selectedTenantId: null }),
}));
import { AssignmentConfig } from './AssignmentConfig';
import type { PackageAssignment } from '@/types/upload';

let root: Root;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({ groups: [{ id: 'group-1', displayName: 'Finance Users' }] }),
  })));
});

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function render(assignments: PackageAssignment[], onChange: (next: PackageAssignment[]) => void, separateUpdateOnlyApp = false) {
  const node = document.createElement('div');
  document.body.append(node);
  root = createRoot(node);
  await act(async () => root.render(createElement(AssignmentConfig, { assignments, onChange, separateUpdateOnlyApp })));
}

const intentSelect = () =>
  document.querySelector<HTMLSelectElement>('#assignment-new-group-intent');

async function chooseIntent(value: string) {
  const select = intentSelect()!;
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function searchAndPickGroup(onFound?: (option: HTMLButtonElement) => void) {
  const input = document.querySelector<HTMLInputElement>('input[placeholder="Search Entra ID groups..."]')!;
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setValue.call(input, 'Finance');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  // Group search is debounced by 300 ms.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });
  const option = [...document.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Finance Users')
  )!;
  onFound?.(option);
  await act(async () => option.click());
}

describe('AssignmentConfig intent for new groups', () => {
  it('offers Required, Available, Uninstall and Update Only before a group is added', async () => {
    await render([{ type: 'allDevices', intent: 'required' }], vi.fn());

    const select = intentSelect();
    expect(select).not.toBeNull();
    expect(select!.value).toBe('required');
    expect([...select!.options].map((option) => option.value)).toEqual([
      'required',
      'available',
      'uninstall',
      'updateOnly',
    ]);
  });

  it('adds an included group with the chosen Available intent', async () => {
    const onChange = vi.fn();
    await render([{ type: 'allDevices', intent: 'required' }], onChange);

    await chooseIntent('available');
    expect(document.body.textContent).toContain('Users can install it themselves from Company Portal.');
    await searchAndPickGroup();

    expect(onChange).toHaveBeenLastCalledWith([
      { type: 'allDevices', intent: 'required' },
      { type: 'group', intent: 'available', groupId: 'group-1', groupName: 'Finance Users' },
    ]);
  });

  it('adds an included group with the chosen Uninstall intent', async () => {
    const onChange = vi.fn();
    await render([{ type: 'allUsers', intent: 'available' }], onChange);

    await chooseIntent('uninstall');
    await searchAndPickGroup();

    expect(onChange).toHaveBeenLastCalledWith([
      { type: 'allUsers', intent: 'available' },
      { type: 'group', intent: 'uninstall', groupId: 'group-1', groupName: 'Finance Users' },
    ]);
  });

  it('keeps exclusions on the required intent and hides the intent picker in exclude mode', async () => {
    const onChange = vi.fn();
    await render([{ type: 'allUsers', intent: 'available' }], onChange);

    await chooseIntent('available');
    const exclude = [...document.querySelectorAll('button')].find(
      (button) => button.textContent === 'Exclude'
    )!;
    await act(async () => exclude.click());
    expect(intentSelect()).toBeNull();

    await searchAndPickGroup();

    expect(onChange).toHaveBeenLastCalledWith([
      { type: 'allUsers', intent: 'available' },
      { type: 'exclusionGroup', intent: 'required', groupId: 'group-1', groupName: 'Finance Users' },
    ]);
  });
});


describe('AssignmentConfig full group names', () => {
  const name = 'Finance Users ' + 'North America production deployment group '.repeat(6);
  it('reveals full names for included and excluded assignments', async () => {
    await render([
      { type: 'group', intent: 'required', groupId: 'include', groupName: name },
      { type: 'exclusionGroup', intent: 'required', groupId: 'exclude', groupName: name },
    ], vi.fn());
    const labels = [...document.querySelectorAll('p')].filter(p => p.textContent === name);
    expect(labels).toHaveLength(2);
    for (const label of labels) expect(label.title).toBe(name);
  });
  it('reveals the complete search result name before selecting it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ groups: [{ id: 'long', displayName: name }] }) })));
    await render([{ type: 'allDevices', intent: 'required' }], vi.fn());
    await searchAndPickGroup(option => {
      const label = [...option.querySelectorAll('p')].find(p => p.textContent === name)!;
      expect(label).toBeDefined();
      expect(label.title).toBe(name);
    });
  });
});

it.each(['allUsers', 'allDevices'] as const)('removes just the standard %s target with the quick button', async type => {
  const onChange = vi.fn();
  const update = { type, intent: 'updateOnly' } as const;
  await render([update, { type, intent: 'required' }], onChange, true);
  const label = type === 'allUsers' ? 'All Users' : 'All Devices';
  await act(async () => [...document.querySelectorAll('button')].find(b => b.textContent === label)!.click());
  expect(onChange).toHaveBeenCalledWith([update]);
});

it('gives the same group on both apps distinct row keys', async () => {
  const errors = vi.spyOn(console, 'error');
  try {
    await render([{ type: 'group', groupId: 'same', intent: 'required' },
      { type: 'group', groupId: 'same', intent: 'updateOnly' }], vi.fn(), true);
    expect(errors.mock.calls.flat().join(' ')).not.toContain('same key');
  } finally { errors.mockRestore(); }
});
