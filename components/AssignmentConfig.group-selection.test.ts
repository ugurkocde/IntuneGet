// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PackageAssignment } from '@/types/upload';
import { AssignmentConfig } from './AssignmentConfig';

const groups = [
  { id: 'one', displayName: '7Zip-Avl' },
  { id: 'two', displayName: '7Zip-Uni' },
  { id: 'three', displayName: '7Zip-Avl-Uni' },
  { id: 'four', displayName: '7Zip-Already-Included' },
  { id: 'five', displayName: '7Zip-Already-Excluded' },
];
const getAccessToken = vi.hoisted(() => vi.fn(async () => 'token'));

vi.mock('@/hooks/useMicrosoftAuth', () => ({ useMicrosoftAuth: () => ({ getAccessToken }) }));
vi.mock('@/hooks/useMspOptional', () => ({ useMspOptional: () => ({ isMspUser: false }) }));
vi.mock('@/components/providers/UserSettingsProvider', () => ({
  useUserSettings: () => ({ packageDefaults: { assignmentGroupPatterns: { available: '-Avl', uninstall: '-Uni', updateOnly: '-Already-Included' } } }),
}));

let root: Root;
const onChange = vi.fn();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ groups })));
  onChange.mockClear();
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function button(label: string) {
  return [...document.querySelectorAll('button')].find((element) => element.textContent?.includes(label));
}

function checkbox(groupName: string) {
  const input = document.querySelector<HTMLInputElement>(`input[type="checkbox"][aria-label="Select ${groupName}"]`);
  expect(input).not.toBeNull();
  return input!;
}

async function search(query: string) {
  const input = document.querySelector<HTMLInputElement>('input[placeholder="Search Entra ID groups..."]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, query);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
}

async function render(assignments: PackageAssignment[] = []) {
  await act(async () => root.render(createElement(AssignmentConfig, { assignments, onChange })));
  if (assignments.length === 0) await act(async () => button('Configure Assignments')!.click());
  await search('7Zip');
}

describe('AssignmentConfig group selection', () => {
  it('blocks a bulk selection containing an Update Only preset for custom MSIX', async () => {
    await act(async () => root.render(createElement(AssignmentConfig, { assignments: [], onChange, disableUpdateOnly: true })));
    await act(async () => button('Configure Assignments')!.click());
    await search('7Zip');
    await act(async () => { checkbox('7Zip-Uni').click(); checkbox('7Zip-Already-Included').click(); });
    await act(async () => button('Add 2 groups')!.click());
    expect(onChange).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('7Zip-Already-Included defaults to Update Only');
    await act(async () => checkbox('7Zip-Already-Included').click());
    await act(async () => button('Add 1 group')!.click());
    expect(onChange).toHaveBeenCalledExactlyOnceWith([
      { type: 'group', groupId: 'two', groupName: '7Zip-Uni', intent: 'uninstall' },
    ]);
    expect(document.querySelector<HTMLOptionElement>('option[value="updateOnly"]')?.disabled).toBe(true);
  });

  it('keeps search results in normal flow so the section grows with them', async () => {
    await render();
    expect(checkbox('7Zip-Uni').closest('.absolute')).toBeNull();
  });

  it('keeps the Add button outside the bounded results list', async () => {
    await render();
    const group = checkbox('7Zip-Uni');
    await act(async () => group.click());
    const list = group.closest('.overflow-y-auto');
    expect(list?.classList.contains('max-h-48')).toBe(true);
    const add = button('Add 1 group');
    expect(add).toBeDefined();
    expect(list!.contains(add!)).toBe(false);
  });

  it('adds selected groups in one call with individual presets and a fallback for ambiguous matches', async () => {
    const assignments: PackageAssignment[] = [
      { type: 'group', groupId: 'FOUR', groupName: '7Zip-Already-Included', intent: 'required' },
      { type: 'exclusionGroup', groupId: 'five', groupName: '7Zip-Already-Excluded', intent: 'required' },
    ];
    await render(assignments);
    await act(async () => {
      for (const { displayName } of groups) checkbox(displayName).click();
      button('7Zip-Already-Included')!.click();
      button('7Zip-Already-Excluded')!.click();
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(checkbox('7Zip-Already-Included').disabled).toBe(true);
    expect(checkbox('7Zip-Already-Excluded').disabled).toBe(true);

    await act(async () => button('Add 3 groups')!.click());
    expect(onChange).toHaveBeenCalledExactlyOnceWith([
      ...assignments,
      { type: 'group', groupId: 'one', groupName: '7Zip-Avl', intent: 'available' },
      { type: 'group', groupId: 'two', groupName: '7Zip-Uni', intent: 'uninstall' },
      { type: 'group', groupId: 'three', groupName: '7Zip-Avl-Uni', intent: 'required' },
    ]);
    await search('7Zip');
    expect(checkbox('7Zip-Avl').checked).toBe(false);
  });

  it('clears selection on query and mode changes and keeps single exclusions required', async () => {
    await render();
    await act(async () => checkbox('7Zip-Uni').click());
    expect(button('Add 1 group')).toBeDefined();
    await search('7Zip-U');
    expect(button('Add 1 group')).toBeUndefined();

    await act(async () => checkbox('7Zip-Uni').click());
    await act(async () => button('Exclude')!.click());
    expect(button('Add 1 group')).toBeUndefined();

    await act(async () => button('7Zip-Uni')!.click());
    expect(onChange).toHaveBeenCalledExactlyOnceWith([
      { type: 'exclusionGroup', groupId: 'two', groupName: '7Zip-Uni', intent: 'required' },
    ]);
  });
});
