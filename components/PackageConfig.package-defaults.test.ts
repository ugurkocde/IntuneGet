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

const manifestState = vi.hoisted(() => ({ data: undefined, isFetching: false, error: null as Error | null }));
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
    settingsState.packageDefaults = defaults;
    useCartStore.setState({ items: [structuredClone(oldItem)] });
    await render({ deployedConfig: oldItem, replaceCartItemId: oldItem.id });
    await act(async () => button('Update Selection').click());
    expect((useCartStore.getState().items[0] as Win32CartItem).psadtConfig).toMatchObject({ deployMode: 'Silent', allowDefer: false });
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
