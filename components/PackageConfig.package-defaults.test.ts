// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import type { Win32CartItem } from '@/types/upload';

vi.hoisted(() => {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } });
});

const manifestState = vi.hoisted(() => ({ data: undefined as unknown, isFetching: false, error: null as Error | null }));
vi.mock('gt-next', () => ({ T: ({ children }: { children: string }) => children }));
vi.mock('@/hooks/use-packages', () => ({
  useLocaleVariants: () => ({ data: { variants: [] }, isSuccess: true }),
  usePackageManifest: () => manifestState,
}));
const settingsState = vi.hoisted(() => ({ packageDefaults: null as unknown, packageDefaultsStatus: 'loaded', accountScope: 0, save: vi.fn(async () => undefined) }));
vi.mock('@/components/providers/UserSettingsProvider', () => ({ useUserSettings: () => ({ settings: { carryOverAssignments: false }, packageDefaults: settingsState.packageDefaults, packageDefaultsStatus: settingsState.packageDefaultsStatus, packageDefaultsAccountScope: settingsState.accountScope, savePackageDefaults: settingsState.save }) }));
const mspState = vi.hoisted(() => ({ selectedTenant: null as null | { display_name?: string | null; tenant_name?: string | null } }));
vi.mock('@/contexts/MspContext', () => ({ useMspOptional: () => (mspState.selectedTenant ? { selectedTenant: mspState.selectedTenant } : null) }));
vi.mock('@/hooks/use-update-app-settings', () => ({ useUpdateAppSettings: () => ({ isUpdating: false }) }));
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
const installer = { architecture: 'x64' as const, type: 'msi' as const, url: 'https://example.test/new.msi', sha256: 'B'.repeat(64), scope: 'machine' as const };
const pkg = { id: 'Example.App', name: 'Example App', publisher: 'Example', version: '1.0' };
const oldItem: Win32CartItem = {
  id: 'retained-cart-id', addedAt: '2026-07-09', appSource: 'win32', wingetId: 'Example.App',
  displayName: 'Example App', publisher: 'Example', version: '1.0', architecture: 'x64', installScope: 'machine',
  installerType: 'msi', installerUrl: 'https://example.test/old.msi', installerSha256: 'A'.repeat(64),
  installCommand: 'old command', uninstallCommand: 'old uninstall', detectionRules: [], forceCreate: true,
  psadtConfig: { ...DEFAULT_PSADT_CONFIG, deployMode: 'Silent', allowDefer: false, processesToClose: [] },
};
const defaults = { deployMode: 'NonInteractive', allowDefer: true, deferTimes: 5, installCommand: 'evil.exe', verifyInstall: false };
const button = (text: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.includes(text))!;
const render = (props: Record<string, unknown> = {}) => act(async () => root.render(createElement(PackageConfig, {
  package: pkg, installers: [installer], versions: ['1.0'], onClose: vi.fn(), ...props,
} as never)));

beforeEach(() => {
  manifestState.data = undefined;
  settingsState.accountScope = 0;
  settingsState.packageDefaultsStatus = 'loaded';
  settingsState.packageDefaults = null;
  settingsState.save.mockClear();
  mspState.selectedTenant = null;
  useCartStore.setState({ items: [] });
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = '';
});

it.each([
  ['Logitech.Presentation', 'user', 'machine'],
  ['AppiumDevelopers.AppiumInspector', 'machine', 'user'],
])('uses the reviewed execution scope in the cart for %s', async (id, label, run) => {
  await render({ package: { ...pkg, id }, installers: [{ ...installer, type: 'exe', scope: label }] });
  await act(async () => button('Add to Selection').click());
  expect(useCartStore.getState().items[0]).toMatchObject({ installScope: run });
});

describe('saved package defaults', () => {
  it('hides Clear saved defaults with only saved patterns', async () => {
    settingsState.packageDefaults = { assignmentGroupPatterns: { required: '-Req' } };
    await render();
    await act(async () => button('Advanced').click());
    expect(button('Clear saved defaults')).toBeUndefined();
  });

  it('preserves the patterns when clearing package defaults', async () => {
    const assignmentGroupPatterns = { required: '-Req' };
    settingsState.packageDefaults = { assignmentGroupPatterns, brandingCompanyName: '' };
    await render();
    await act(async () => button('Advanced').click());
    await act(async () => button('Clear saved defaults').click());
    expect(settingsState.save).toHaveBeenCalledExactlyOnceWith({ assignmentGroupPatterns });
  });

  it.each(['loading', 'error'])('blocks saving and clearing unseen defaults while %s', async (status) => {
    settingsState.packageDefaultsStatus = status;
    settingsState.packageDefaults = { deployMode: 'Auto' };
    await render();
    await act(async () => button('Advanced').click());
    expect(button('Save as my defaults').disabled).toBe(true);
    await act(async () => button('Save as my defaults').click());
    expect(button('Clear saved defaults').disabled).toBe(true);
    await act(async () => button('Clear saved defaults').click());
    expect(settingsState.save).not.toHaveBeenCalled();
  });
  it('blocks adding until defaults load and then commits the seeded values', async () => {
    settingsState.packageDefaultsStatus = 'loading';
    await render();
    expect(button('Add to Selection').disabled).toBe(true);
    await act(async () => button('Add to Selection').click());
    expect(useCartStore.getState().items).toHaveLength(0);
    settingsState.packageDefaultsStatus = 'loaded';
    settingsState.packageDefaults = defaults;
    await render();
    expect(button('Add to Selection').disabled).toBe(false);
    await act(async () => button('Add to Selection').click());
    expect((useCartStore.getState().items[0] as Win32CartItem).psadtConfig.deployMode).toBe('NonInteractive');
  });

  it('allows standard settings after a failed defaults load', async () => {
    settingsState.packageDefaultsStatus = 'error';
    await render();
    expect(button('Add to Selection').disabled).toBe(false);
    await act(async () => button('Add to Selection').click());
    expect((useCartStore.getState().items[0] as Win32CartItem).psadtConfig.deployMode).toBe(DEFAULT_PSADT_CONFIG.deployMode);
  });

  it('does not gate Store apps or replacement cart items on defaults loading', async () => {
    settingsState.packageDefaultsStatus = 'loading';
    await render({ package: { ...pkg, appSource: 'store' } });
    expect(button('Add to Selection').disabled).toBe(false);
    useCartStore.setState({ items: [structuredClone(oldItem)] });
    await render({ deployedConfig: oldItem, replaceCartItemId: oldItem.id });
    expect(button('Update Selection').disabled).toBe(false);
  });
  it('keeps today\'s behavior without saved defaults', async () => {
    await render();
    await act(async () => button('Add to Selection').click());
    const item = useCartStore.getState().items[0] as Win32CartItem;
    expect(item.psadtConfig).toMatchObject({ deployMode: DEFAULT_PSADT_CONFIG.deployMode, allowDefer: DEFAULT_PSADT_CONFIG.allowDefer });
  });

  it('seeds a newly configured Win32 package with only the allowlisted defaults', async () => {
    settingsState.packageDefaults = defaults;
    await render();
    await act(async () => button('Add to Selection').click());
    const item = useCartStore.getState().items[0] as Win32CartItem;
    expect(item.psadtConfig).toMatchObject({ deployMode: 'NonInteractive', allowDefer: true, deferTimes: 5 });
    expect(item.psadtConfig.verifyInstall).toBe(DEFAULT_PSADT_CONFIG.verifyInstall);
    expect(item.installCommand).not.toContain('evil');
  });

  it('applies defaults that arrive after mount only while the config is untouched', async () => {
    await render();
    settingsState.packageDefaults = defaults;
    await render();
    await act(async () => button('Add to Selection').click());
    expect((useCartStore.getState().items[0] as Win32CartItem).psadtConfig.deployMode).toBe('NonInteractive');
  });

  it('ignores defaults for deployed configs and replaced cart items', async () => {
    settingsState.packageDefaults = { ...defaults, uninstallRegistryDetection: true };
    useCartStore.setState({ items: [structuredClone(oldItem)] });
    await render({ deployedConfig: oldItem, replaceCartItemId: oldItem.id });
    await act(async () => button('Update Selection').click());
    const config = (useCartStore.getState().items[0] as Win32CartItem).psadtConfig;
    expect(config).toMatchObject({ deployMode: 'Silent', allowDefer: false });
    expect(config).not.toHaveProperty('uninstallRegistryDetection');
  });

  it('saves the current allowed settings as defaults', async () => {
    await render();
    await act(async () => button('Advanced').click());
    await act(async () => button('Save as my defaults').click());
    expect(settingsState.save).toHaveBeenCalledOnce();
    const saved = settingsState.save.mock.calls[0][0] as Record<string, unknown>;
    expect(saved).toMatchObject({ deployMode: DEFAULT_PSADT_CONFIG.deployMode });
    for (const key of ['installCommand', 'detectionRules', 'processesToClose', 'verifyInstall', 'brandingCompanyName']) {
      expect(saved).not.toHaveProperty(key);
    }
  });

  it('leaves Store apps without PSADT defaults or default save controls', async () => {
    settingsState.packageDefaults = defaults;
    await render({ package: { ...pkg, appSource: 'store' } });
    expect(Array.from(document.querySelectorAll('button')).some((element) => element.textContent?.includes('Save as my defaults'))).toBe(false);
    await act(async () => button('Add to Selection').click());
    expect(useCartStore.getState().items[0]).toMatchObject({ appSource: 'store' });
    expect(useCartStore.getState().items[0]).not.toHaveProperty('psadtConfig');
  });

  it('does not seed defaults for a deployed app without a saved config', async () => {
    settingsState.packageDefaults = { deployMode: 'Auto' };
    await render({ isDeployed: true, deployedConfig: null });
    await act(async () => button('Advanced').click());
    await act(async () => button('Save as my defaults').click());
    expect(settingsState.save.mock.calls[0][0]).toMatchObject({ deployMode: DEFAULT_PSADT_CONFIG.deployMode });
  });

  it('discards seeded panel values when the account changes', async () => {
    settingsState.packageDefaults = { deployMode: 'Auto', brandingCompanyName: 'User A' };
    await render();
    settingsState.accountScope += 1;
    settingsState.packageDefaults = { deployMode: 'NonInteractive', brandingCompanyName: 'User B' };
    await render();
    await act(async () => button('Add to Selection').click());
    expect((useCartStore.getState().items[0] as Win32CartItem).psadtConfig.deployMode).toBe('NonInteractive');
    expect((useCartStore.getState().items[0] as Win32CartItem).psadtConfig.brandingCompanyName).toBe('User B');
  });

  it('does not apply late defaults after the user changes install behavior', async () => {
    await render();
    const advanced = Array.from(document.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Advanced');
    await act(async () => advanced?.click());
    const behavior = Array.from(document.querySelectorAll('button')).find((button) => button.textContent?.includes('Installation Behavior'));
    await act(async () => behavior?.click());
    const select = Array.from(document.querySelectorAll('select')).find((element) => Array.from(element.options).some((option) => option.value === 'NonInteractive'));
    expect(select).toBeDefined();
    await act(async () => { select!.value = 'NonInteractive'; select!.dispatchEvent(new Event('change', { bubbles: true })); });
    settingsState.packageDefaults = { deployMode: 'Auto', allowDefer: true };
    await render();
    await act(async () => button('Add to Selection').click());
    expect((useCartStore.getState().items[0] as Win32CartItem).psadtConfig.deployMode).toBe('NonInteractive');
    expect((useCartStore.getState().items[0] as Win32CartItem).psadtConfig.allowDefer).toBe(DEFAULT_PSADT_CONFIG.allowDefer);
  });
});


it('adds exact PowerShell session hooks without saving them as defaults', async () => {
  await render(); await act(async () => button('Advanced').click());
  await act(async () => button('Advanced Options').click());
  const input = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Post-install PowerShell"]')!;
  expect(input).not.toBeNull();
  const script = "Write-ADTLogEntry -Message 'synthetic'\n";
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, script);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button('Save as my defaults').click());
  expect(settingsState.save).toHaveBeenCalledTimes(1);
  expect(settingsState.save.mock.calls[0]).toEqual([expect.not.objectContaining({ postInstallPowerShell: expect.anything() })]);
  await act(async () => button('Add to Selection').click());
  expect((useCartStore.getState().items[0] as Win32CartItem).psadtConfig.postInstallPowerShell).toBe(script);
});


it('saves an explicitly cleared company without resurrecting the personal default', async () => {
  settingsState.packageDefaults = { brandingCompanyName: 'Saved company' };
  await render();
  await act(async () => button('Advanced').click());
  await act(async () => button('Branding').click());
  const input = document.querySelector('input[placeholder="PSAppDeployToolkit (default)"]') as HTMLInputElement;
  expect(input.value).toBe('Saved company');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button('Save as my defaults').click());
  expect(settingsState.save).toHaveBeenCalledWith(expect.objectContaining({ brandingCompanyName: '' }));
});

describe('use tenant name button', () => {
  const openBranding = async () => {
    await act(async () => button('Advanced').click());
    await act(async () => button('Branding').click());
  };
  const companyInput = () => document.querySelector('input[placeholder="PSAppDeployToolkit (default)"]') as HTMLInputElement;
  const tenantButton = () => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Use tenant name');

  it('hides the button when no tenant name is known', async () => {
    await render();
    await openBranding();
    expect(tenantButton()).toBeUndefined();
  });

  it('copies the selected tenant display name into the field only on click, without saving', async () => {
    mspState.selectedTenant = { display_name: 'Contoso Ltd', tenant_name: 'contoso.onmicrosoft.com' };
    await render();
    await openBranding();
    expect(companyInput().value).toBe('');
    expect(tenantButton()).toBeDefined();
    await act(async () => tenantButton()!.click());
    expect(companyInput().value).toBe('Contoso Ltd');
    expect(settingsState.save).not.toHaveBeenCalled();
  });

  it('never splits a character when truncating, so the field holds a valid value', async () => {
    mspState.selectedTenant = { display_name: 'A'.repeat(127) + '\u{1F600}', tenant_name: null };
    await render();
    await openBranding();
    await act(async () => tenantButton()!.click());
    expect(companyInput().value).toBe('A'.repeat(127));
    await act(async () => button('Save as my defaults').click());
    expect(settingsState.save).toHaveBeenCalledOnce();
    expect(settingsState.save.mock.calls[0][0]).not.toHaveProperty('brandingCompanyName');
  });

  it('does not persist a copied tenant name as a personal default, but keeps it on the package', async () => {
    mspState.selectedTenant = { display_name: 'Contoso Ltd', tenant_name: null };
    await render();
    await openBranding();
    expect(document.body.textContent).not.toContain('Tenant names stay on this package only');
    await act(async () => tenantButton()!.click());
    expect(document.body.textContent).toContain('Tenant names stay on this package only and are not saved as your defaults.');
    await act(async () => button('Save as my defaults').click());
    expect(settingsState.save).toHaveBeenCalledOnce();
    expect(settingsState.save.mock.calls[0][0]).not.toHaveProperty('brandingCompanyName');
    expect(companyInput().value).toBe('Contoso Ltd');
    await act(async () => button('Add to Selection').click());
    expect((useCartStore.getState().items[0] as Win32CartItem).psadtConfig.brandingCompanyName).toBe('Contoso Ltd');
  });

  it('saves a company name the user edited after copying the tenant name', async () => {
    mspState.selectedTenant = { display_name: 'Contoso Ltd', tenant_name: null };
    await render();
    await openBranding();
    await act(async () => tenantButton()!.click());
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(companyInput(), 'My Own Company');
      companyInput().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button('Save as my defaults').click());
    expect(settingsState.save).toHaveBeenCalledWith(expect.objectContaining({ brandingCompanyName: 'My Own Company' }));
  });

  it('keeps a previously saved company default when saving with a copied tenant name', async () => {
    settingsState.packageDefaults = { brandingCompanyName: 'Fabrikam IT' };
    mspState.selectedTenant = { display_name: 'Contoso Ltd', tenant_name: null };
    await render();
    await openBranding();
    expect(companyInput().value).toBe('Fabrikam IT');
    await act(async () => tenantButton()!.click());
    expect(companyInput().value).toBe('Contoso Ltd');
    await act(async () => button('Save as my defaults').click());
    expect(settingsState.save).toHaveBeenCalledWith(expect.objectContaining({ brandingCompanyName: 'Fabrikam IT' }));
  });

  describe('reopened and recovered packages', () => {
    const setCompany = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(companyInput(), value);
      companyInput().dispatchEvent(new Event('input', { bubbles: true }));
    });
    const stored = (psadt: Record<string, unknown>): Win32CartItem => ({
      ...oldItem, psadtConfig: { ...oldItem.psadtConfig, ...psadt } as Win32CartItem['psadtConfig'],
    });
    const reopenDeployed = (item: Win32CartItem) => render({
      isDeployed: true, intuneAppId: '44444444-4444-4444-8444-444444444444', deployedConfig: item,
    });

    it('does not persist the tenant name of a reopened deployed package as a personal default', async () => {
      settingsState.packageDefaults = { brandingCompanyName: 'Fabrikam IT' };
      await reopenDeployed(stored({ brandingCompanyName: 'Contoso Ltd', brandingCompanyNameFromTenant: 'Contoso Ltd' }));
      await openBranding();
      expect(companyInput().value).toBe('Contoso Ltd');
      expect(document.body.textContent).toContain('Tenant names stay on this package only');
      await act(async () => button('Save as my defaults').click());
      expect(settingsState.save).toHaveBeenCalledOnce();
      expect(settingsState.save.mock.calls[0][0]).toMatchObject({ brandingCompanyName: 'Fabrikam IT' });
    });

    it('saves no company default for a reopened tenant name when none was saved before', async () => {
      await reopenDeployed(stored({ brandingCompanyName: 'Contoso Ltd', brandingCompanyNameFromTenant: 'Contoso Ltd' }));
      await openBranding();
      await act(async () => button('Save as my defaults').click());
      expect(settingsState.save).toHaveBeenCalledOnce();
      expect(settingsState.save.mock.calls[0][0]).not.toHaveProperty('brandingCompanyName');
    });

    it('keeps the marker through the cart so Review current version does not save the tenant name', async () => {
      settingsState.packageDefaults = { brandingCompanyName: 'Fabrikam IT' };
      mspState.selectedTenant = { display_name: 'Contoso Ltd', tenant_name: null };
      await render();
      await openBranding();
      await act(async () => tenantButton()!.click());
      await act(async () => button('Add to Selection').click());
      const cartItem = useCartStore.getState().items[0] as Win32CartItem;
      expect(cartItem.psadtConfig.brandingCompanyName).toBe('Contoso Ltd');

      // UploadCart reopens the stored cart item with these exact props.
      mspState.selectedTenant = null;
      await render({ key: 'recovered', deployedConfig: { ...cartItem, version: '2.0' }, replaceCartItemId: cartItem.id });
      await openBranding();
      expect(companyInput().value).toBe('Contoso Ltd');
      await act(async () => button('Save as my defaults').click());
      expect(settingsState.save).toHaveBeenCalledOnce();
      expect(settingsState.save.mock.calls[0][0]).toMatchObject({ brandingCompanyName: 'Fabrikam IT' });
    });

    it('still saves a company name the user typed on a reopened package', async () => {
      await reopenDeployed(stored({ brandingCompanyName: 'Contoso Ltd', brandingCompanyNameFromTenant: 'Contoso Ltd' }));
      await openBranding();
      await setCompany('My Own Company');
      await act(async () => button('Save as my defaults').click());
      expect(settingsState.save).toHaveBeenCalledWith(expect.objectContaining({ brandingCompanyName: 'My Own Company' }));
    });

    it('saves the stored company of a package that never used the tenant button', async () => {
      await reopenDeployed(stored({ brandingCompanyName: 'Typed Company' }));
      await openBranding();
      await act(async () => button('Save as my defaults').click());
      expect(settingsState.save).toHaveBeenCalledWith(expect.objectContaining({ brandingCompanyName: 'Typed Company' }));
    });

    it('treats a stale marker as user text once the company name was changed elsewhere', async () => {
      await reopenDeployed(stored({ brandingCompanyName: 'Edited In Cart', brandingCompanyNameFromTenant: 'Contoso Ltd' }));
      await openBranding();
      expect(document.body.textContent).not.toContain('Tenant names stay on this package only');
      await act(async () => button('Save as my defaults').click());
      expect(settingsState.save).toHaveBeenCalledWith(expect.objectContaining({ brandingCompanyName: 'Edited In Cart' }));
    });
  });

  it('hides the button when the tenant name would not be a valid company default', async () => {
    mspState.selectedTenant = { display_name: 'Contoso \u202eLtd', tenant_name: null };
    await render();
    await openBranding();
    expect(tenantButton()).toBeUndefined();
  });

  it('truncates a long tenant name to a value the company field accepts', async () => {
    mspState.selectedTenant = { display_name: 'B'.repeat(140), tenant_name: null };
    await render();
    await openBranding();
    await act(async () => tenantButton()!.click());
    expect(companyInput().value).toBe('B'.repeat(128));
    expect(settingsState.save).not.toHaveBeenCalled();
  });

  it('falls back to the tenant name and keeps the field editable', async () => {
    mspState.selectedTenant = { display_name: null, tenant_name: 'Fabrikam' };
    await render();
    await openBranding();
    await act(async () => tenantButton()!.click());
    expect(companyInput().value).toBe('Fabrikam');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(companyInput(), 'Fabrikam Inc');
      companyInput().dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(companyInput().value).toBe('Fabrikam Inc');
    expect(settingsState.save).not.toHaveBeenCalled();
  });
});

it('overrides a seeded title and saves skip only on the package', async () => {
  settingsState.packageDefaults = { installTitlePattern: '{AppName}' };
  await render();
  await act(async () => button('Advanced').click());
  await act(async () => button('Installation Behavior').click());
  const skip = document.querySelector<HTMLInputElement>('input[name="skipInstallIfCurrentVersionPresent"]')!;
  expect(skip.checked).toBe(false);
  await act(async () => skip.click());
  await act(async () => button('Branding').click());
  const field = document.querySelector<HTMLInputElement>('input[name="installTitlePattern"]')!;
  expect(field.value).toBe('{AppName}');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, ' {AppVendor} {AppName} ');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => document.querySelector<HTMLInputElement>('input[name="omitVendorWhenNamePrefixed"]')!.click());
  const title = { installTitlePattern: '{AppVendor} {AppName}', omitVendorWhenNamePrefixed: true };
  await act(async () => button('Save as my defaults').click());
  expect(settingsState.save.mock.calls[0][0]).toMatchObject(title);
  expect(settingsState.save.mock.calls[0][0]).not.toHaveProperty('skipInstallIfCurrentVersionPresent');
  await act(async () => button('Add to Selection').click());
  expect(useCartStore.getState().items[0].psadtConfig).toMatchObject({ ...title, skipInstallIfCurrentVersionPresent: true });
});

it.each([
  { type: 'portable' }, { type: 'msix' }, { type: 'appx' }, { type: 'zip' },
  { type: 'zip', nestedInstallerType: 'portable' }, { type: 'zip', nestedInstallerType: 'msix' },
  { type: 'exe', msixBootstrapperPackageFamilyName: 'Example_123' },
])('hides skip for %j', async (overrides) => {
  await render({ installers: [{ ...installer, ...overrides }] });
  await act(async () => button('Advanced').click());
  await act(async () => button('Installation Behavior').click());
  expect(document.body.textContent).toContain('Remove existing installation first');
  expect(document.querySelector('input[name="skipInstallIfCurrentVersionPresent"]')).toBeNull();
});

it('omits the vendor setting from defaults and the cart after clearing without blur', async () => {
  settingsState.packageDefaults = { installTitlePattern: 'Original', omitVendorWhenNamePrefixed: true };
  await render();
  await act(async () => button('Advanced').click());
  await act(async () => button('Branding').click());
  const field = document.querySelector<HTMLInputElement>('input[name="installTitlePattern"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button('Save as my defaults').click());
  expect(settingsState.save.mock.calls[0][0]).not.toHaveProperty('omitVendorWhenNamePrefixed');
  await act(async () => button('Add to Selection').click());
  expect(useCartStore.getState().items[0].psadtConfig).not.toHaveProperty('omitVendorWhenNamePrefixed');
});

it('retains skip when returning to EXE but omits it when submitting MSIX', async () => {
  await render({ installers: [{ ...installer, type: 'exe' }, { ...installer, architecture: 'x86', type: 'msix' }] });
  await act(async () => button('Advanced').click());
  await act(async () => button('Installation Behavior').click());
  const skip = () => document.querySelector<HTMLInputElement>('input[name="skipInstallIfCurrentVersionPresent"]');
  await act(async () => skip()!.click());
  await act(async () => button('x86').click());
  expect(skip()).toBeNull();
  await act(async () => button('x64').click());
  expect(skip()?.checked).toBe(true);
  await act(async () => button('x86').click());
  await act(async () => button('Add to Selection').click());
  expect(useCartStore.getState().items[0].psadtConfig).not.toHaveProperty('skipInstallIfCurrentVersionPresent');
});

describe('uninstall registry defaults', () => {
  const toggle = (label = 'Detect installed versions in the uninstall registry') =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(element =>
      document.getElementById(element.getAttribute('aria-labelledby') ?? '')?.textContent === label)!;
  const enabled = { uninstallRegistryDetection: true };
  const add = async () => {
    await act(async () => button('Add to Selection').click());
    return useCartStore.getState().items[0] as Win32CartItem;
  };

  it('applies a late default to both sets of rules', async () => {
    settingsState.packageDefaultsStatus = 'loading';
    await render();
    settingsState.packageDefaultsStatus = 'loaded';
    settingsState.packageDefaults = enabled;
    await render();
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    const item = await add();
    expect(item.psadtConfig).toMatchObject(enabled);
    expect(item.detectionRules[0].type).toBe('script');
    expect(item.psadtConfig.detectionRules).toEqual(item.detectionRules);
  });

  it('keeps an explicit off when defaults arrive late', async () => {
    settingsState.packageDefaultsStatus = 'loading';
    await render({ deployedConfig: { ...oldItem, psadtConfig: { ...oldItem.psadtConfig, ...enabled } } });
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    await render();
    await act(async () => toggle().click());
    settingsState.packageDefaultsStatus = 'loaded';
    settingsState.packageDefaults = enabled;
    await render();
    expect((await add()).psadtConfig).not.toHaveProperty('uninstallRegistryDetection');
  });

  it.each([true, false])('can override a saved %s on one app', async (value) => {
    settingsState.packageDefaults = { uninstallRegistryDetection: value };
    await render();
    expect(toggle().getAttribute('aria-checked')).toBe(String(value));
    await act(async () => toggle().click());
    expect((await add()).detectionRules[0].type).toBe(value ? 'registry' : 'script');
  });

  it('explains fallback and preserves the preference when saving an unsupported app', async () => {
    settingsState.packageDefaults = enabled;
    await render({ installers: [{ ...installer, type: 'portable' }] });
    expect(document.body.textContent).toContain('Uninstall registry detection was turned off');
    await act(async () => button('Advanced').click());
    await act(async () => button('Save as my defaults').click());
    expect(settingsState.save).toHaveBeenCalledWith(expect.objectContaining(enabled));
    const item = await add();
    expect(item.psadtConfig).not.toHaveProperty('uninstallRegistryDetection');
    expect(item.detectionRules[0].type).toBe('registry');
    expect(item.uninstallIdentity).toEqual({});
  });

  it('replaces stale cart identity when the new manifest has conflicting versions', async () => {
    const existing = { ...oldItem, uninstallIdentity: { productCode: 'old' },
      psadtConfig: { ...oldItem.psadtConfig, ...enabled } };
    const appsAndFeaturesEntries = [{ DisplayVersion: '1.0' }, { DisplayVersion: '2.0' }];
    useCartStore.setState({ items: [existing] });
    await render({ deployedConfig: existing, replaceCartItemId: existing.id, installers: [{ ...installer, appsAndFeaturesEntries }] });
    await act(async () => button('Update Selection').click());
    const updated = useCartStore.getState().items[0] as Win32CartItem;
    expect(updated.uninstallIdentity).toEqual({ appsAndFeaturesEntries });
    expect(updated.psadtConfig).not.toHaveProperty('uninstallRegistryDetection');
    expect(updated.detectionRules[0].type).toBe('registry');
  });

  const versions = ['1.0', '125', '126', '2.0'];
  const notice = 'Uninstall registry detection was turned off';
  const selectVersion = async (from: string, version: string) => {
    await act(async () => button('v' + from).click());
    manifestState.data = { manifest: { version }, installers: [installer] };
    await act(async () => button('v' + version).click());
  };

  it.each(['manual', 'replacement', 'off then on', 'custom then off', 'deployed', 'two unsupported', 'late default'])(
    'restores registry detection for the current version after %s', async scenario => {
      const existing = { ...oldItem, psadtConfig: { ...oldItem.psadtConfig, ...enabled } };
      const replacement = scenario === 'replacement';
      if (replacement) useCartStore.setState({ items: [existing] });
      if (scenario === 'late default') settingsState.packageDefaultsStatus = 'loading';
      if (['off then on', 'custom then off', 'two unsupported'].includes(scenario)) settingsState.packageDefaults = enabled;
      await render({
        versions,
        ...(replacement ? { deployedConfig: existing, replaceCartItemId: existing.id } : {}),
        ...(scenario === 'deployed' ? { isDeployed: true, deployedConfig: existing } : {}),
      });
      if (scenario === 'off then on') await act(async () => toggle().click());
      if (scenario === 'manual' || scenario === 'off then on') await act(async () => toggle().click());
      await selectVersion('1.0', '125');
      if (scenario === 'late default') {
        settingsState.packageDefaults = enabled;
        settingsState.packageDefaultsStatus = 'loaded';
        await render({ versions });
      }
      expect(document.body.textContent).toContain(notice);
      if (scenario === 'custom then off') {
        const custom = () => toggle('Use my own detection rules');
        await act(async () => custom().click());
        expect(document.body.textContent).not.toContain(notice);
        await act(async () => custom().click());
      }
      if (scenario === 'two unsupported') {
        await selectVersion('125', '126');
        expect(document.body.textContent).toContain(notice);
      }
      await selectVersion(scenario === 'two unsupported' ? '126' : '125', '2.0');
      expect(toggle().getAttribute('aria-checked')).toBe('true');
      expect(document.body.textContent).not.toContain(notice);
      if (scenario === 'custom then off') {
        await act(async () => button('Advanced').click());
        await act(async () => button('Save as my defaults').click());
        expect(settingsState.save).toHaveBeenCalledWith(expect.objectContaining(enabled));
      }
      await act(async () => button(replacement ? 'Update Selection' : 'Add to Selection').click());
      const item = useCartStore.getState().items[0] as Win32CartItem;
      expect(item.psadtConfig).toMatchObject(enabled);
      expect(item.detectionRules[0]).toMatchObject({ type: 'script', scriptContent: expect.stringContaining("[version]'2.0.0.0'") });
      expect(item.psadtConfig.detectionRules).toEqual(item.detectionRules);
    }
  );

  it('waits for custom detection to end before restoring a pending choice', async () => {
    settingsState.packageDefaults = enabled;
    await render({ versions });
    await selectVersion('1.0', '125');
    const custom = () => toggle('Use my own detection rules');
    await act(async () => custom().click());
    await selectVersion('125', '2.0');
    expect(custom().getAttribute('aria-checked')).toBe('true');
    expect(toggle()).toBeUndefined();
    expect(document.body.textContent).not.toContain(notice);
    await act(async () => custom().click());
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    expect((await add()).detectionRules[0].type).toBe('script');
  });

  it('respects explicit off after restoration across another unsupported version', async () => {
    settingsState.packageDefaults = enabled;
    await render({ versions });
    await selectVersion('1.0', '125');
    await selectVersion('125', '1.0');
    await act(async () => toggle().click());
    await selectVersion('1.0', '126');
    await selectVersion('126', '2.0');
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    expect(document.body.textContent).not.toContain(notice);
    expect((await add()).detectionRules[0].type).toBe('registry');
  });

  it.each([false, true])('returns to a supported version with explicit off set to %s', async explicitOff => {
    settingsState.packageDefaults = enabled;
    await render({ versions });
    if (explicitOff) await act(async () => toggle().click());
    await selectVersion('1.0', '125');
    expect(toggle()).toBeUndefined();
    expect(document.body.textContent?.includes(notice)).toBe(!explicitOff);
    await selectVersion('125', '1.0');
    expect(toggle().getAttribute('aria-checked')).toBe(String(!explicitOff));
    expect(document.body.textContent).not.toContain('Uninstall registry detection was turned off');
    await act(async () => button('Advanced').click());
    await act(async () => button('Save as my defaults').click());
    expect(settingsState.save.mock.calls[0][0].uninstallRegistryDetection === true).toBe(!explicitOff);
    expect((await add()).detectionRules[0].type).toBe(explicitOff ? 'registry' : 'script');
  });

  it('adds authored rules unchanged when the registry default is on', async () => {
    settingsState.packageDefaults = enabled;
    await render();
    await act(async () => toggle().click());
    await act(async () => toggle('Use my own detection rules').click());
    const field = (label: string) => document.getElementById(
      [...document.querySelectorAll('label')].find(el => el.textContent?.trim() === label)!.htmlFor
    ) as HTMLInputElement;
    await act(async () => {
      const type = field('Rule 1 type');
      type.value = 'msi';
      type.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const productCode = '{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}';
    await act(async () => {
      const code = field('Rule 1 product code');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(code, productCode);
      code.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const item = await add();
    expect(item.psadtConfig.customDetection).toBe(true);
    expect(item.psadtConfig).not.toHaveProperty('uninstallRegistryDetection');
    expect(item.detectionRules).toEqual([{ type: 'msi', productCode }]);
    expect(item.psadtConfig.detectionRules).toEqual(item.detectionRules);
  });

  it('preserves the preference when saving custom rules', async () => {
    await render();
    await act(async () => toggle('Use my own detection rules').click());
    settingsState.packageDefaults = enabled;
    await render();
    await act(async () => button('Advanced').click());
    await act(async () => button('Save as my defaults').click());
    expect(settingsState.save).toHaveBeenCalledWith(expect.objectContaining(enabled));
  });
});

describe('start over', () => {
  it('uses the new package defaults and forces a new Win32 deployment', async () => {
    settingsState.packageDefaults = defaults;
    await render({ startedOver: true });
    await act(async () => button('Add to Selection').click());
    expect(useCartStore.getState().items[0]).toMatchObject({ forceCreate: true, startOver: true,
      psadtConfig: { deployMode: 'NonInteractive', deferTimes: 5 } });
  });

  it('forces a new Store deployment without the policy marker', async () => {
    await render({ startedOver: true, package: { ...pkg, appSource: 'store', id: '9NZVDKPMR9RD' }, installers: [] });
    await act(async () => button('Add to Selection').click());
    const item = useCartStore.getState().items[0];
    expect(item).toMatchObject({ appSource: 'store', forceCreate: true });
    expect(item).not.toHaveProperty('startOver');
  });

  it('disables the action while a successful add is closing', async () => {
    await render({ isDeployed: true, onStartOver: vi.fn() });
    await act(async () => button('Add to Selection').click());
    expect(button('Start over with my defaults')?.disabled).toBe(true);
  });

  it('leaves ordinary redeploys unmarked', async () => {
    await render({ isDeployed: true });
    await act(async () => button('Add to Selection').click());
    expect(useCartStore.getState().items[0]).toMatchObject({ forceCreate: true });
    expect(useCartStore.getState().items[0]).not.toHaveProperty('startOver');
  });

  it('has no action for cart edits', async () => {
    await render({ deployedConfig: oldItem, replaceCartItemId: oldItem.id });
    expect(button('Start over')).toBeUndefined();
  });
});

const restartCheckbox = () => document.querySelector<HTMLInputElement>('input[aria-label="Restart required after installation"]');

it.each(['Suppress', 'Prompt', 'Force'])('toggles restart reporting from %s across section changes', async restartBehavior => {
  settingsState.packageDefaults = { restartBehavior };
  await render();
  await act(async () => button('Advanced').click());
  await act(async () => button('Installation Behavior').click());
  const behavior = () => document.querySelector<HTMLSelectElement>('select[aria-label="Restart behavior"]')!;
  expect(restartCheckbox()).toBeTruthy();
  await act(async () => restartCheckbox()!.click());
  expect(behavior().value).toBe(restartBehavior === 'Suppress' ? 'Prompt' : restartBehavior);
  await act(async () => button('Installation Behavior').click());
  await act(async () => button('Installation Behavior').click());
  await act(async () => restartCheckbox()!.click());
  expect(behavior().value).toBe(restartBehavior);
  await act(async () => button('Add to Selection').click());
  expect((useCartStore.getState().items[0] as Win32CartItem).psadtConfig).not.toHaveProperty('restartRequired');
});

it('explains retained behavior for content replacement and hides reporting for settings edits', async () => {
  await render({ isDeployed: true, exactDeployment: true, intuneAppId: '44444444-4444-4444-8444-444444444444', deployedConfig: oldItem });
  await act(async () => button('Advanced').click());
  expect(document.body.textContent).toContain('The restart behavior of the existing Intune app is not changed.');
  await act(async () => button('Installation Behavior').click());
  expect(restartCheckbox()).toBeTruthy();
  await act(async () => document.querySelector<HTMLInputElement>('input[value="settings"]')!.click());
  expect(restartCheckbox()).toBeNull();
  expect(document.body.textContent).not.toContain('Check it in Intune under Program');
});

it('keeps restart defaults out of Store and existing cart items', async () => {
  settingsState.packageDefaults = { restartRequired: true, restartBehavior: 'Prompt' };
  await render({ package: { ...pkg, appSource: 'store' } });
  expect(button('Installation Behavior')).toBeUndefined();
  expect(restartCheckbox()).toBeNull();
  await render({ key: 'cart', deployedConfig: oldItem, replaceCartItemId: oldItem.id });
  await act(async () => button('Advanced').click());
  await act(async () => button('Installation Behavior').click());
  expect(restartCheckbox()?.checked ?? false).toBe(false);
});
