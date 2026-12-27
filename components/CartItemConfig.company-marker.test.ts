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
async function openCompanyName(cart = item()) {
  useCartStore.setState({ items: [cart] });
  const node = document.createElement('div'); document.body.append(node); root = createRoot(node);
  await act(async () => root.render(createElement(CartItemConfig, { item: cart, onClose: vi.fn() })));
  if (cart.installerType !== 'msix') {
    await act(async () => [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Advanced')!.click());
  }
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

it('writes title and skip choices back to the cart', async () => {
  await openCompanyName();
  await type(document.querySelector<HTMLInputElement>('input[name="installTitlePattern"]')!, ' {AppVendor} {AppName} ');
  await act(async () => document.querySelector<HTMLInputElement>('input[name="omitVendorWhenNamePrefixed"]')!.click());
  await act(async () => [...document.querySelectorAll('button')].find(button => button.textContent?.includes('Installation Behavior'))!.click());
  await act(async () => document.querySelector<HTMLInputElement>('input[name="skipInstallIfCurrentVersionPresent"]')!.click());
  await act(async () => save());
  expect(useCartStore.getState().items[0].psadtConfig).toMatchObject({
    installTitlePattern: '{AppVendor} {AppName}', omitVendorWhenNamePrefixed: true, skipInstallIfCurrentVersionPresent: true,
  });
});

it('keeps the vendor choice while replacing a title and clears it on empty blur', async () => {
  await openCompanyName();
  const field = document.querySelector<HTMLInputElement>('input[name="installTitlePattern"]')!;
  const vendor = document.querySelector<HTMLInputElement>('input[name="omitVendorWhenNamePrefixed"]')!;
  await type(field, 'Original');
  await act(async () => vendor.click());
  await type(field, '');
  await type(field, 'Replacement');
  expect(vendor.checked).toBe(true);
  await type(field, '');
  await act(async () => { field.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
  expect(vendor.checked).toBe(false);
});

it('links the invalid title warning and clears it on blur', async () => {
  await openCompanyName();
  const field = document.querySelector<HTMLInputElement>('input[name="installTitlePattern"]')!;
  await type(field, 'Bad\u202e');
  const alert = document.querySelector('[role="alert"]')!;
  expect(field.getAttribute('aria-invalid')).toBe('true');
  expect(field.getAttribute('aria-describedby')?.split(' ')).toContain(alert.id);
  await act(async () => { field.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
  expect(alert.isConnected).toBe(false);
  expect(field.getAttribute('aria-invalid')).not.toBe('true');
  expect(field.getAttribute('aria-describedby')?.split(' ')).not.toContain(alert.id);
});

it('removes unsupported skip when saving another cart setting', async () => {
  const cart = item();
  cart.installerType = 'msix';
  cart.psadtConfig.skipInstallIfCurrentVersionPresent = true;
  await type(await openCompanyName(cart), 'New name');
  await act(async () => save());
  expect(useCartStore.getState().items[0].psadtConfig).not.toHaveProperty('skipInstallIfCurrentVersionPresent');
});
