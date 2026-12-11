// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.hoisted(() => {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem: () => {}, removeItem: () => {} } });
});
vi.mock('@/components/providers/UserSettingsProvider', () => ({ useUserSettings: () => ({ settings: {} }) }));
vi.mock('@/components/AssignmentConfig', () => ({ AssignmentConfig: () => null }));
vi.mock('@/components/CategoryConfig', () => ({ CategoryConfig: () => null }));
vi.mock('@/components/DependencyConfig', () => ({ DependencyConfig: () => null }));
vi.mock('@/components/EspProfileSelector', () => ({ EspProfileSelector: () => null }));
vi.mock('@/components/updates/CartUpdatePolicyPicker', () => ({ CartUpdatePolicyPicker: () => null }));
import { CartItemConfig } from './CartItemConfig';
import { useCartStore } from '@/stores/cart-store';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import type { CartItem, StoreCartItem, Win32CartItem } from '@/types/upload';

let root: Root;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(async () => { await act(async () => root?.unmount()); document.body.innerHTML = ''; });

const storeItem = (overrides: Partial<StoreCartItem> = {}): StoreCartItem => ({
  id: 'firefox-store', addedAt: '2026-12-11', appSource: 'store',
  wingetId: '9NZVDKPMR9RD', packageIdentifier: '9NZVDKPMR9RD', displayName: 'Mozilla Firefox',
  publisher: 'Mozilla', version: 'latest', installExperience: 'user', ...overrides,
});
const win32Item = (): Win32CartItem => ({
  id: 'firefox-win32', addedAt: '2026-12-11', appSource: 'win32',
  wingetId: 'Mozilla.Firefox', displayName: 'Mozilla Firefox', publisher: 'Mozilla', version: '1.0.0',
  architecture: 'x64', installScope: 'machine', installerType: 'exe', installerUrl: 'https://example.test/setup.exe', installerSha256: 'a'.repeat(64),
  installCommand: '/S', uninstallCommand: '/U', detectionRules: [], psadtConfig: structuredClone(DEFAULT_PSADT_CONFIG),
});

async function render(cart: CartItem) {
  useCartStore.setState({ items: [cart] });
  const node = document.createElement('div'); document.body.append(node); root = createRoot(node);
  await act(async () => root.render(createElement(CartItemConfig, { item: cart, onClose: vi.fn() })));
}
const save = () => act(async () => [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Save Changes'))!.click());
const type = (el: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});
const nameField = () => document.querySelector<HTMLInputElement>('#cart-intune-display-name');

describe('cart item custom Intune app name (#2162)', () => {
  it('defaults to the catalog name and saves a trimmed custom name', async () => {
    await render(storeItem());
    expect(nameField()!.value).toBe('');
    expect(nameField()!.placeholder).toBe('Mozilla Firefox');
    await type(nameField()!, '  Update Only - Mozilla Firefox  ');
    await save();
    expect(useCartStore.getState().items[0]).toMatchObject({ intuneDisplayName: 'Update Only - Mozilla Firefox' });
  });

  it('clears a saved custom name when the field is emptied', async () => {
    await render(storeItem({ intuneDisplayName: 'Update Only - Mozilla Firefox' }));
    expect(nameField()!.value).toBe('Update Only - Mozilla Firefox');
    await type(nameField()!, '   ');
    await save();
    expect(useCartStore.getState().items[0].intuneDisplayName).toBeUndefined();
  });

  it('blocks saving an invalid name without changing the cart item', async () => {
    await render(storeItem());
    await type(nameField()!, 'Fire\u202Efox');
    await save();
    expect(document.body.textContent).toContain('Use up to 256 characters');
    expect(useCartStore.getState().items[0].intuneDisplayName).toBeUndefined();
  });

  it('offers the same field for Win32 packages and saves the name separately', async () => {
    await render(win32Item());
    expect(nameField()!.placeholder).toBe('Mozilla Firefox');
    await type(nameField()!, '  Update Only - Mozilla Firefox  ');
    await save();
    expect(useCartStore.getState().items[0]).toMatchObject({
      displayName: 'Mozilla Firefox',
      intuneDisplayName: 'Update Only - Mozilla Firefox',
    });
  });
});
