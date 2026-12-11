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

const win32Item = (overrides: Partial<Win32CartItem> = {}): Win32CartItem => ({
  id: 'contoso-win32', addedAt: '2026-12-11', appSource: 'win32',
  wingetId: 'Contoso.App', displayName: 'Contoso App', publisher: 'Contoso', version: '1.0.0',
  architecture: 'x64', installScope: 'machine', installerType: 'exe', installerUrl: 'https://example.test/setup.exe', installerSha256: 'a'.repeat(64),
  installCommand: '/S', uninstallCommand: '/U', detectionRules: [], psadtConfig: structuredClone(DEFAULT_PSADT_CONFIG),
  ...overrides,
});
const storeItem = (): StoreCartItem => ({
  id: 'store-app', addedAt: '2026-12-11', appSource: 'store', wingetId: '9NZVDKPMR9RD', packageIdentifier: '9NZVDKPMR9RD',
  displayName: 'Store App', publisher: 'Contoso', version: 'latest', installExperience: 'user',
});

async function render(cart: CartItem) {
  useCartStore.setState({ items: [cart] });
  const node = document.createElement('div'); document.body.append(node); root = createRoot(node);
  await act(async () => root.render(createElement(CartItemConfig, { item: cart, onClose: vi.fn() })));
}
const save = () => act(async () => [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Save Changes'))!.click());
const x64Switch = () => [...document.querySelectorAll<HTMLButtonElement>('button[role="switch"]')].find(sw => {
  const labelId = sw.getAttribute('aria-labelledby');
  return labelId ? document.getElementById(labelId)?.textContent?.includes('Only install on x64 devices') : false;
});

describe('cart item x64 devices only (#2164)', () => {
  it('is offered for an x64 Win32 app, defaults to off and saves nothing when untouched', async () => {
    await render(win32Item());
    expect(x64Switch()).toBeTruthy();
    expect(x64Switch()!.getAttribute('aria-checked')).toBe('false');
    await save();
    expect(useCartStore.getState().items[0]).not.toHaveProperty('x64Only', true);
    expect((useCartStore.getState().items[0] as Win32CartItem).x64Only).toBeUndefined();
  });

  it('saves x64Only true once switched on, and clears it when switched off again', async () => {
    await render(win32Item());
    await act(async () => x64Switch()!.click());
    expect(x64Switch()!.getAttribute('aria-checked')).toBe('true');
    await save();
    expect((useCartStore.getState().items[0] as Win32CartItem).x64Only).toBe(true);
  });

  it('starts on for an item that already has it', async () => {
    await render(win32Item({ x64Only: true }));
    expect(x64Switch()!.getAttribute('aria-checked')).toBe('true');
  });

  describe('same-app content update', () => {
    const target = '11111111-1111-4111-8111-111111111111';
    const sameApp = (overrides: Partial<Win32CartItem> = {}) =>
      win32Item({ updateMode: 'sameApp', targetIntuneAppId: target, x64Only: true, ...overrides });

    it('keeps the option on and disabled with a note when the target app already has it', async () => {
      await render(sameApp({ x64OnlyTargetLocked: true }));
      const sw = x64Switch()!;
      expect(sw.getAttribute('aria-checked')).toBe('true');
      expect(sw.disabled).toBe(true);
      await act(async () => sw.click());
      expect(sw.getAttribute('aria-checked')).toBe('true');
      const note = document.getElementById(sw.getAttribute('aria-describedby')!)!.textContent!;
      expect(note).toContain('needs a new app');
      expect(note).not.toMatch(new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`));
      await save();
      const saved = useCartStore.getState().items[0] as Win32CartItem;
      expect(saved.x64Only).toBe(true);
      expect(saved.x64OnlyTargetLocked).toBe(true);
    });

    it('lets a pending new opt-in on a target without the restriction be turned off', async () => {
      await render(sameApp());
      const sw = x64Switch()!;
      expect(sw.disabled).toBe(false);
      expect(sw.getAttribute('aria-checked')).toBe('true');
      await act(async () => sw.click());
      expect(sw.getAttribute('aria-checked')).toBe('false');
      await save();
      expect((useCartStore.getState().items[0] as Win32CartItem).x64Only).toBeUndefined();
    });
  });

  it.each(['x86', 'arm64'] as const)('is not offered for a %s Win32 app', async (architecture) => {
    await render(win32Item({ architecture }));
    expect(x64Switch()).toBeUndefined();
  });

  it('is not offered for a Store app', async () => {
    await render(storeItem());
    expect(x64Switch()).toBeUndefined();
  });

  it('says automatic updates do not keep the restriction yet, only when the option is offered', async () => {
    await render(win32Item());
    const note = document.querySelector('[data-testid="x64-only-auto-update-note"]')!;
    expect(note.textContent).toBe('Automatic updates do not keep this restriction yet.');
    expect(note.textContent).not.toMatch(new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`));
  });

  it('does not show the automatic update sentence for an arm64 app', async () => {
    await render(win32Item({ architecture: 'arm64' }));
    expect(document.querySelector('[data-testid="x64-only-auto-update-note"]')).toBeNull();
  });

  it('explains that Intune cannot switch it back in place, without em or en dashes', async () => {
    await render(win32Item());
    const text = document.getElementById(x64Switch()!.getAttribute('aria-describedby')!)!.textContent!;
    expect(text).toContain('cannot switch this back in place for an existing app');
    expect(text).not.toMatch(new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`));
  });
});
