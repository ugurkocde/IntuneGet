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
import type { Win32CartItem } from '@/types/upload';

let root: Root;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(async () => { await act(async () => root?.unmount()); document.body.innerHTML = ''; });
const item = (): Win32CartItem => ({
  id: 'app', addedAt: '2026-10-05', appSource: 'win32', wingetId: 'Contoso.App', displayName: 'App', publisher: 'Contoso', version: '1.0.0',
  architecture: 'x64', installScope: 'machine', installerType: 'msi', installerUrl: 'https://example.test/app.msi', installerSha256: 'a'.repeat(64),
  installCommand: 'install', uninstallCommand: 'uninstall', detectionRules: [],
  psadtConfig: { ...structuredClone(DEFAULT_PSADT_CONFIG), brandingCompanyName: 'Contoso Ltd', brandingCompanyNameFromTenant: 'Contoso Ltd' },
  assignments: [{ type: 'allDevices', intent: 'required' }],
});
async function openCompanyName() {
  const cart = item();
  useCartStore.setState({ items: [cart] });
  const node = document.createElement('div'); document.body.append(node); root = createRoot(node);
  await act(async () => root.render(createElement(CartItemConfig, { item: cart, onClose: vi.fn() })));
  const branding = [...document.querySelectorAll('button')].find(button => button.textContent?.trim().startsWith('Branding'))!;
  if (!document.querySelector('input[placeholder="PSAppDeployToolkit (default)"]')) await act(async () => branding.click());
  return document.querySelector<HTMLInputElement>('input[placeholder="PSAppDeployToolkit (default)"]')!;
}
const type = async (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
const save = () => [...document.querySelectorAll('button')].find(button => button.textContent?.includes('Save Changes'))!.click();

describe('cart editor company name marker', () => {
  it.each([['replaced', 'Mine'], ['cleared', '']])('drops the tenant marker when the company name is %s', async (_label, value) => {
    const input = await openCompanyName();
    await type(input, value);
    await act(async () => save());
    const saved = useCartStore.getState().items[0].psadtConfig;
    expect(saved.brandingCompanyName).toBe(value || undefined);
    expect(saved.brandingCompanyNameFromTenant).toBeUndefined();
  });
});
