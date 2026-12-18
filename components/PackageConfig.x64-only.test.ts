// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import type { Win32CartItem } from '@/types/upload';

vi.hoisted(() => {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
});

vi.mock('@/hooks/use-packages', () => ({
  useLocaleVariants: () => ({ data: { variants: [] }, isSuccess: true }),
  usePackageManifest: () => ({ data: undefined, isFetching: false, error: null }),
}));
vi.mock('@/components/providers/UserSettingsProvider', () => ({
  useUserSettings: () => ({
    settings: { carryOverAssignments: false },
    packageDefaults: null,
    packageDefaultsStatus: 'loaded',
    packageDefaultsAccountScope: 0,
    savePackageDefaults: vi.fn(async () => undefined),
  }),
}));
vi.mock('@/hooks/use-update-app-settings', () => ({
  useUpdateAppSettings: () => ({ updateSettings: vi.fn(async () => ({ success: true })), isUpdating: false }),
}));
vi.mock('@/components/AppIcon', () => ({ AppIcon: () => null }));
vi.mock('@/components/AssignmentConfig', () => ({ AssignmentConfig: () => null }));
vi.mock('@/components/CategoryConfig', () => ({ CategoryConfig: () => null }));
vi.mock('@/components/DependencyConfig', () => ({ DependencyConfig: () => null }));
vi.mock('@/components/EspProfileSelector', () => ({ EspProfileSelector: () => null }));
vi.mock('@/components/updates/CartUpdatePolicyPicker', () => ({ CartUpdatePolicyPicker: () => null }));

import { PackageConfig } from './PackageConfig';
import { useCartStore } from '@/stores/cart-store';

let root: Root;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const installer = (architecture: 'x64' | 'x86' | 'arm64') => ({
  architecture, type: 'msi' as const, url: `https://example.test/app-${architecture}.msi`, sha256: 'B'.repeat(64), scope: 'machine' as const,
});
const pkg = { id: 'Contoso.App', name: 'Contoso App', publisher: 'Contoso', version: '1.0' };
const deployedWin32: Win32CartItem = {
  id: 'deployed-1', addedAt: '2026-11-27T00:00:00Z', appSource: 'win32', wingetId: 'Contoso.App', displayName: 'Contoso App',
  publisher: 'Contoso', version: '1.0', architecture: 'x64', installScope: 'machine', installerType: 'msi',
  installerUrl: 'https://example.test/app.msi', installerSha256: 'B'.repeat(64), installCommand: 'msiexec /i app.msi /qn',
  uninstallCommand: 'msiexec /x {1111} /qn', detectionRules: [],
  psadtConfig: { ...DEFAULT_PSADT_CONFIG, deployMode: 'Silent', allowDefer: false, processesToClose: [] },
};

const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
const x64Switch = () => [...document.querySelectorAll<HTMLButtonElement>('button[role="switch"]')].find((sw) => {
  const labelId = sw.getAttribute('aria-labelledby');
  return labelId ? document.getElementById(labelId)?.textContent?.includes('Only install on x64 devices') : false;
});
const render = (props: Record<string, unknown> = {}) =>
  act(async () => root.render(createElement(PackageConfig, {
    package: pkg, installers: [installer('x64')], versions: ['1.0'], onClose: vi.fn(), ...props,
  } as never)));

beforeEach(() => {
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  useCartStore.setState({ items: [] });
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root?.unmount()); document.body.innerHTML = ''; });

describe('PackageConfig x64 devices only (#2164)', () => {
  it('is offered for an x64 Win32 app, defaults to off and adds no x64Only when untouched', async () => {
    await render();
    expect(x64Switch()).toBeTruthy();
    expect(x64Switch()!.getAttribute('aria-checked')).toBe('false');
    await act(async () => button('Add to Selection')!.click());
    expect((useCartStore.getState().items[0] as Win32CartItem).x64Only).toBeUndefined();
  });

  it('adds x64Only true to the cart item once switched on', async () => {
    await render();
    await act(async () => x64Switch()!.click());
    expect(x64Switch()!.getAttribute('aria-checked')).toBe('true');
    await act(async () => button('Add to Selection')!.click());
    expect((useCartStore.getState().items[0] as Win32CartItem).x64Only).toBe(true);
  });

  it('pre-fills from a deployed config that has it', async () => {
    await render({ isDeployed: true, intuneAppId: '11111111-1111-4111-8111-111111111111', deployedConfig: { ...deployedWin32, x64Only: true } });
    expect(x64Switch()!.getAttribute('aria-checked')).toBe('true');
  });

  describe('same-app content update', () => {
    const target = '11111111-1111-4111-8111-111111111111';
    const sameApp = (x64Only?: boolean) => ({
      isDeployed: true, intuneAppId: target, replaceCartItemId: 'cart-1',
      deployedConfig: { ...deployedWin32, updateMode: 'sameApp', targetIntuneAppId: target, ...(x64Only ? { x64Only } : {}) },
    });

    it('shows the option on and disabled with a note when the target app already has it', async () => {
      await render(sameApp(true));
      const sw = x64Switch()!;
      expect(sw.getAttribute('aria-checked')).toBe('true');
      expect(sw.disabled).toBe(true);
      await act(async () => sw.click());
      expect(sw.getAttribute('aria-checked')).toBe('true');
      const note = document.getElementById(sw.getAttribute('aria-describedby')!)!.textContent!;
      expect(note).toContain('needs a new app');
      expect(note).not.toMatch(new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`));
    });

    it('keeps the option switchable when the target app does not have it', async () => {
      await render(sameApp());
      expect(x64Switch()!.disabled).toBe(false);
      expect(x64Switch()!.getAttribute('aria-checked')).toBe('false');
    });

    it('marks the cart item locked only when the target app already has the restriction', async () => {
      const seed = { ...deployedWin32, id: 'cart-1' } as Win32CartItem;
      useCartStore.setState({ items: [seed] });
      await render(sameApp(true));
      await act(async () => button('Update Content')!.click());
      const locked = useCartStore.getState().items[0] as Win32CartItem;
      expect(locked.x64Only).toBe(true);
      expect(locked.x64OnlyTargetLocked).toBe(true);

      useCartStore.setState({ items: [seed] });
      await act(async () => root.unmount());
      document.body.innerHTML = '';
      const container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);
      await render(sameApp());
      await act(async () => x64Switch()!.click());
      await act(async () => button('Update Content')!.click());
      const pending = useCartStore.getState().items[0] as Win32CartItem;
      expect(pending.x64Only).toBe(true);
      expect(pending.x64OnlyTargetLocked).toBeUndefined();
    });
  });

  it.each(['x86', 'arm64'] as const)('is not offered when the only installer is %s', async (architecture) => {
    await render({ installers: [installer(architecture)] });
    expect(x64Switch()).toBeUndefined();
  });

  it('is not offered for a Store app', async () => {
    await render({ package: { ...pkg, appSource: 'store' } });
    expect(x64Switch()).toBeUndefined();
  });

  it('says automatic updates do not keep the restriction yet', async () => {
    await render();
    const note = document.querySelector('[data-testid="x64-only-auto-update-note"]')!;
    expect(note.textContent).toBe('Automatic updates do not keep this restriction yet.');
    expect(note.textContent).not.toMatch(new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`));
  });

  it('does not show the automatic update sentence when the option is not offered', async () => {
    await render({ installers: [installer('arm64')] });
    expect(document.querySelector('[data-testid="x64-only-auto-update-note"]')).toBeNull();
  });

  it('explains that Intune cannot switch it back in place, without em or en dashes', async () => {
    await render();
    const text = document.getElementById(x64Switch()!.getAttribute('aria-describedby')!)!.textContent!;
    expect(text).toContain('cannot switch this back in place for an existing app');
    expect(text).not.toMatch(new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`));
  });
});
