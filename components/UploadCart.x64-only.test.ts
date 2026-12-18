// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, lazy, Suspense } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.hoisted(() => {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } });
});
const auth = vi.hoisted(() => ({
  isAuthenticated: true, user: { id: 'user', tenantId: 'tenant' },
  getAccessToken: vi.fn().mockResolvedValue('test-token'),
}));
vi.mock('@/hooks/useMicrosoftAuth', () => ({ useMicrosoftAuth: () => auth }));
vi.mock('@/hooks/useMspOptional', () => ({ useMspOptional: () => ({ isMspUser: false, selectedTenantId: null }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/dynamic', () => ({
  default: (loader: () => Promise<React.ComponentType<never>>) => {
    const Lazy = lazy(async () => ({ default: await loader() }));
    return (props: object) => createElement(Suspense, { fallback: null }, createElement(Lazy as never, props));
  },
}));
vi.mock('@/components/AdminConsentBanner', () => ({ clearConsentPending: vi.fn(), isConsentPending: () => false }));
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
import { UploadCart } from './UploadCart';
import { useCartStore } from '@/stores/cart-store';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import type { Win32CartItem } from '@/types/upload';

let root: Root | undefined;
let client: QueryClient | undefined;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(async () => {
  await act(async () => root?.unmount());
  client?.clear();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const target = '11111111-1111-4111-8111-111111111111';
const baseItem: Win32CartItem = {
  id: 'old-app', addedAt: '2026-11-27', appSource: 'win32', wingetId: 'Contoso.App',
  displayName: 'Contoso App', publisher: 'Contoso', version: '1.0', architecture: 'x64', installScope: 'machine',
  installerType: 'msi', installerUrl: 'https://example.test/app.msi', installerSha256: 'A'.repeat(64),
  installCommand: 'install', uninstallCommand: 'uninstall', detectionRules: [], psadtConfig: DEFAULT_PSADT_CONFIG,
};

async function openRecovery(item: Win32CartItem) {
  const fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/package') return Response.json({
      code: 'MANIFEST_UNAVAILABLE', retryable: false, message: 'Review the current version.',
      package: { wingetId: item.wingetId, displayName: item.displayName, version: item.version },
    }, { status: 409 });
    if (url.startsWith('/api/auth/verify-consent')) return Response.json({ verified: true, tenantId: 'tenant' });
    if (url.startsWith('/api/winget/manifest')) return Response.json({
      manifest: { id: item.wingetId, version: '2.0' },
      installers: [{ architecture: 'x64', type: 'msi', url: 'https://example.test/new.msi', sha256: 'B'.repeat(64), scope: 'machine' }],
      versions: ['2.0'],
    });
    return Response.json({ statuses: {}, tenantDeployments: [] });
  });
  vi.stubGlobal('fetch', fetchMock);
  useCartStore.setState({ scope: 'fixture|test-tenant', activeScope: 'fixture|test-tenant', isOpen: true, items: [item] });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const node = document.createElement('div'); document.body.append(node); root = createRoot(node);
  await act(async () => root!.render(createElement(QueryClientProvider, { client: client! }, createElement(UploadCart))));
  const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); };
  await settle();
  const button = (text: string) => [...document.querySelectorAll('button')].find(node => node.textContent?.trim() === text)!;
  await act(async () => button('Deploy to Intune').click());
  await act(async () => button('Review current version').click());
  const x64Switch = () => [...document.querySelectorAll<HTMLButtonElement>('button[role="switch"]')].find((sw) => {
    const labelId = sw.getAttribute('aria-labelledby');
    return labelId ? document.getElementById(labelId)?.textContent?.includes('Only install on x64 devices') : false;
  });
  // The editor is a lazy chunk, so wait until it has rendered.
  for (let i = 0; i < 100 && !x64Switch(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  return { x64Switch, button };
}

describe('version recovery x64 only (#2164)', () => {
  it('keeps a pending opt-in on an unrestricted target switchable and saves it unlocked', async () => {
    const { x64Switch, button } = await openRecovery({ ...baseItem, x64Only: true, updateMode: 'sameApp', targetIntuneAppId: target });
    const sw = x64Switch()!;
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(sw.disabled).toBe(false);
    await act(async () => sw.click());
    expect(x64Switch()!.getAttribute('aria-checked')).toBe('false');
    await act(async () => x64Switch()!.click());
    await act(async () => button('Update Content').click());
    const saved = useCartStore.getState().items[0] as Win32CartItem;
    expect(saved.x64Only).toBe(true);
    expect(saved.x64OnlyTargetLocked).toBeUndefined();
  });

  it('keeps an item whose target already has the restriction locked', async () => {
    const { x64Switch, button } = await openRecovery({
      ...baseItem, x64Only: true, x64OnlyTargetLocked: true, updateMode: 'sameApp', targetIntuneAppId: target,
    });
    const sw = x64Switch()!;
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(sw.disabled).toBe(true);
    await act(async () => button('Update Content').click());
    const saved = useCartStore.getState().items[0] as Win32CartItem;
    expect(saved.x64Only).toBe(true);
    expect(saved.x64OnlyTargetLocked).toBe(true);
  });
});
