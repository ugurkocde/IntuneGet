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
import { withUninstallDetection } from '@/lib/uninstall-detection';
import { CustomAppModal } from './CustomAppModal';
vi.mock('./SavedCustomApps', () => ({ SavedCustomApps: () => null }));
import { CartItemConfig } from './CartItemConfig';
import { useCartStore } from '@/stores/cart-store';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import { generateRegistryMarkerDetectionRules } from '@/lib/detection-rules';
import type { DetectionRule } from '@/types/intune';
import type { Win32CartItem } from '@/types/upload';

let root: Root;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(async () => { await act(async () => root?.unmount()); document.body.innerHTML = ''; });

// A winget item as created by the catalog "Select" quick add.
const item = (): Win32CartItem => ({
  id: 'edge', addedAt: '2026-10-10', appSource: 'win32',
  wingetId: 'Microsoft.Edge', displayName: 'Microsoft Edge', publisher: 'Microsoft', version: '149.0.4022.98',
  description: 'Microsoft Edge browser, based on the Chromium open source browser.',
  architecture: 'x64', installScope: 'machine', installerType: 'wix', installerUrl: 'https://example.test/edge.msi', installerSha256: 'a'.repeat(64),
  installCommand: 'msiexec /i "edge.msi" /qn', uninstallCommand: 'msiexec /x "{GUID}" /qn', detectionRules: [],
  psadtConfig: structuredClone(DEFAULT_PSADT_CONFIG),
});

async function render(cart: Win32CartItem) {
  useCartStore.setState({ items: [cart] });
  const node = document.createElement('div'); document.body.append(node); root = createRoot(node);
  await act(async () => root.render(createElement(CartItemConfig, { item: cart, onClose: vi.fn() })));
}
const button = (label: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.includes(label) || b.getAttribute('aria-label') === label)!;
const openAdvanced = async () => {
  await act(async () => button('Advanced').click());
  await act(async () => button('Advanced Options').click());
};
const save = () => act(async () => button('Save Changes').click());
const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});
const descriptionField = () => document.querySelector<HTMLTextAreaElement>('#cart-description-override')!;

describe('cart item advanced options (#162)', () => {
  it('refreshes uninstall detection in both stores when switching to per-user', async () => {
    const cart = { ...item(), wingetId: 'Fixture.App', uninstallIdentity: {} };
    cart.psadtConfig.uninstallRegistryDetection = true;
    await render(cart);
    await act(async () => button('Per-User').click());
    await save();
    const saved = useCartStore.getState().items[0] as Win32CartItem;
    expect(JSON.stringify(saved.detectionRules)).toContain('HKCU:');
    expect(saved.psadtConfig.detectionRules).toEqual(saved.detectionRules);
  });

  it('offers the same advanced options as the catalog deployment configuration', async () => {
    await render(item());
    await openAdvanced();
    const text = document.body.textContent;
    expect(text).toContain('Description override');
    expect(text).toContain('Install command override');
    expect(text).toContain('Uninstall command override');
    expect(text).toContain('Post-install commands');
    expect(text).toContain('Post-uninstall commands');
    expect(descriptionField().value).toBe(item().description);
  });

  it('saves post-install and post-uninstall commands and a description override', async () => {
    await render(item());
    await openAdvanced();
    await act(async () => button('Add post-install command').click());
    await act(async () => button('Add post-uninstall command').click());
    await type(document.querySelector<HTMLInputElement>('input[aria-label="Post-install command 1"]')!, 'cmd.exe /c del "%Public%\\Desktop\\Microsoft Edge.lnk"');
    await type(document.querySelector<HTMLInputElement>('input[aria-label="Post-uninstall command 1"]')!, 'cmd.exe /c rmdir /s /q "C:\\ProgramData\\Edge"');
    await type(descriptionField(), '  Company browser  ');
    await save();
    expect(useCartStore.getState().items[0]).toMatchObject({
      description: 'Company browser',
      psadtConfig: {
        postInstallCommands: ['cmd.exe /c del "%Public%\\Desktop\\Microsoft Edge.lnk"'],
        postUninstallCommands: ['cmd.exe /c rmdir /s /q "C:\\ProgramData\\Edge"'],
      },
    });
  });

  it('shows and preserves commands configured before the app was added', async () => {
    const cart = item();
    cart.psadtConfig = { ...cart.psadtConfig, postInstallCommands: ['first', 'second'] };
    await render(cart);
    await openAdvanced();
    const inputs = [...document.querySelectorAll<HTMLInputElement>('input[aria-label^="Post-install command"]')];
    expect(inputs.map(input => input.value)).toEqual(['first', 'second']);
    await act(async () => button('Remove command').click());
    await save();
    expect(useCartStore.getState().items[0]).toMatchObject({ psadtConfig: { postInstallCommands: ['second'] } });
  });

  it('renders Allow available uninstall as a keyboard-operable switch button in CartItemConfig', async () => {
    await render(item());
    await act(async () => button('Assignment Configuration').click());
    const sw = [...document.querySelectorAll<HTMLButtonElement>('button[role="switch"]')].find((el) => {
      const labelId = el.getAttribute('aria-labelledby');
      return labelId ? document.getElementById(labelId)?.textContent?.includes('Allow available uninstall') : false;
    });
    expect(sw).toBeTruthy();
    expect(sw!.getAttribute('aria-checked')).toBe('false');
    await act(async () => sw!.click());
    expect(sw!.getAttribute('aria-checked')).toBe('true');
  });

  it('keeps the current description when the override is cleared', async () => {
    await render(item());
    await openAdvanced();
    await type(descriptionField(), '   ');
    await save();
    expect(useCartStore.getState().items[0].description).toBe(item().description);
  });
});


describe('PowerShell session hooks', () => {
  it('saves exact multiline hooks and warns about storage and QA coverage', async () => {
    await render(item()); await openAdvanced();
    const install = "  Write-ADTLogEntry -Message 'synthetic'\n";
    const uninstall = "Write-ADTLogEntry -Message 'removed'";
    await type(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Post-install PowerShell"]')!, install);
    await type(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Post-uninstall PowerShell"]')!, uninstall);
    expect(document.body.textContent).toContain('Do not include secrets');
    expect(document.body.textContent).toContain('does not validate your custom PowerShell');
    await save();
    expect(useCartStore.getState().items[0]).toMatchObject({ psadtConfig: { postInstallPowerShell: install, postUninstallPowerShell: uninstall } });
  });
});

it('preserves a content update binding when editing its cart configuration', async () => {
  const cart = { ...item(), updateMode: 'sameApp' as const, targetIntuneAppId: '44444444-4444-4444-8444-444444444444' };
  await render(cart);
  expect(document.body.textContent).toContain('Change these with Update Settings.');
  expect(document.body.textContent).not.toContain('Assignment Configuration');
  await save();
  const stored = useCartStore.getState().items[0] as Win32CartItem;
  expect(stored.updateMode).toBe('sameApp');
  expect(stored.targetIntuneAppId).toBe(cart.targetIntuneAppId);
  for (const field of ['forceCreate', 'assignmentMigration', 'relationships', 'categories', 'assignments', 'espProfiles']) expect((stored as unknown as Record<string, unknown>)[field]).toBeUndefined();
});

const uninstall = 'Detect installed versions in the uninstall registry';
const custom = 'Use my own detection rules';
const toggle = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="switch"]')]
  .find(el => document.getElementById(el.getAttribute('aria-labelledby')!)?.textContent === label);
const switchRule = (label: string) => act(async () => toggle(label)!.click());
const marker = () => [...document.querySelectorAll('input')].find(el => el.placeholder === 'SOFTWARE\\IntuneGet\\Apps')!;
const fixture = (): Win32CartItem => ({
  ...item(), wingetId: 'Fixture.App',
  uninstallIdentity: { appsAndFeaturesEntries: [{ DisplayName: 'Registered Name', DisplayVersion: '4.3.2' }] },
});
function savedItem() {
  const saved = useCartStore.getState().items[0] as Win32CartItem;
  expect(saved.psadtConfig.detectionRules).toEqual(saved.detectionRules);
  return saved;
}

describe('cart detection', () => {
  it.each([
    { appsAndFeaturesEntries: [{ DisplayVersion: '1.0' }, { DisplayVersion: '2.0' }] },
    { msixBootstrapperPackageFamilyName: 'Fixture_123' },
  ])('keeps checked fallback identity without suggesting another add for %j', async identity => {
    const cart = { ...item(), wingetId: 'Fixture.App', installerType: 'exe' as const };
    cart.psadtConfig.uninstallRegistryDetection = true;
    const fallback = withUninstallDetection(cart, identity);
    await render({ ...cart, ...fallback });
    expect(toggle(custom)).toBeDefined();
    expect(toggle(uninstall)).toBeUndefined();
    expect(document.body.textContent).not.toContain('Add the app again');
    expect(fallback.uninstallIdentity).toMatchObject(identity);
    expect(fallback.psadtConfig).not.toHaveProperty('uninstallRegistryDetection');
  });

  it('starts in Quick and keeps detection available in Advanced', async () => {
    await render(fixture());
    for (const label of ['Detection Rules', 'Assignment Configuration', 'Category Configuration', 'Enrollment Status Page', 'App Updates', 'Dependencies & Supersedence']) {
      expect(button(label)).toBeDefined();
    }
    expect(button('Installation Behavior')).toBeUndefined();
    await act(async () => button('Advanced').click());
    expect(button('Installation Behavior')).toBeDefined();
    expect(toggle(custom)).toBeDefined();
    await act(async () => button('Quick').click());
    expect(button('Branding')).toBeUndefined();
  });

  it('keeps the installer identity when changing scope with uninstall detection on', async () => {
    const cart = fixture();
    cart.psadtConfig.uninstallRegistryDetection = true;
    await render(cart);
    await act(async () => button('Per-User').click());
    await save();
    const saved = savedItem();
    expect(saved.installScope).toBe('user');
    expect(JSON.stringify(saved.detectionRules)).toContain('HKCU:');
    expect(JSON.stringify(saved.detectionRules)).toContain('4.3.2.0');
    expect(saved.uninstallIdentity).toEqual(cart.uninstallIdentity);
  });

  it('uses the registered name and version when enabling uninstall detection', async () => {
    await render(fixture());
    await switchRule(uninstall);
    expect(toggle(custom)).toBeUndefined();
    await save();
    const saved = savedItem();
    expect(saved.psadtConfig.uninstallRegistryDetection).toBe(true);
    expect(saved.psadtConfig.customDetection).toBeUndefined();
    expect(JSON.stringify(saved.detectionRules)).toContain('Registered Name');
    expect(JSON.stringify(saved.detectionRules)).toContain('4.3.2.0');
  });

  it.each(['uninstallRegistryDetection', 'customDetection'] as const)('restores markers after disabling %s', async flag => {
    const cart = fixture();
    cart.psadtConfig[flag] = true;
    cart.psadtConfig.detectionRules = cart.detectionRules = [{ type: 'msi', productCode: '{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}' }];
    await render(cart);
    await switchRule(flag === 'customDetection' ? custom : uninstall);
    await save();
    const saved = savedItem();
    expect(saved.psadtConfig[flag]).toBeUndefined();
    expect(saved.detectionRules).toMatchObject([{ keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\Fixture_App' }]);
    expect(saved.uninstallIdentity).toEqual(cart.uninstallIdentity);
  });

  const preserved: DetectionRule[] = [
    { type: 'msi', productCode: '{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}' },
    { type: 'file', path: 'C:\\Apps', fileOrFolderName: 'fixture.exe', detectionType: 'exists', check32BitOn64System: false },
  ];

  it.each(preserved)('keeps migrated $type detection through scope and marker edits', async rule => {
    const cart = fixture();
    cart.detectionRules = [rule];
    await render(cart);
    await act(async () => button('Per-User').click());
    const identifier = rule.type === 'msi' ? rule.productCode : 'fixture.exe';
    expect(document.body.textContent).toContain(identifier);
    await type(marker(), 'SOFTWARE\\Company');
    expect(document.body.textContent).toContain(identifier);
    await save();
    expect(savedItem().detectionRules).toEqual([rule]);
  });

  it('restores migrated detection after temporarily enabling own rules', async () => {
    const cart = fixture();
    cart.detectionRules = preserved;
    await render(cart);
    await switchRule(custom);
    await switchRule(custom);
    await save();
    expect(savedItem().detectionRules).toEqual(preserved);
  });

  it.each([
    ['user', 'SOFTWARE\\B'], ['user', ''],
    ['machine', 'SOFTWARE\\B'], ['machine', ''],
  ] as const)('moves a scopeless EXE marker for %s to "%s"', async (scope, path) => {
    const cart = fixture();
    cart.installerType = 'exe';
    cart.installScope = scope;
    cart.psadtConfig.registryMarkerPath = 'SOFTWARE\\A';
    cart.detectionRules = cart.psadtConfig.detectionRules =
      generateRegistryMarkerDetectionRules(cart.wingetId, cart.version, undefined, cart.psadtConfig.registryMarkerPath);
    await render(cart);
    await type(marker(), path);
    await save();
    expect(savedItem().detectionRules).toEqual(
      generateRegistryMarkerDetectionRules(cart.wingetId, cart.version, scope, path || undefined),
    );
  });

  it.each(['winget', 'custom'] as const)('moves a %s marker on a scope-only edit', async sourceType => {
    const cart = fixture();
    cart.sourceType = sourceType;
    cart.detectionRules = cart.psadtConfig.detectionRules =
      generateRegistryMarkerDetectionRules(cart.wingetId, cart.version, 'machine');
    await render(cart);
    await act(async () => button('Per-User').click());
    await save();
    expect(savedItem().detectionRules).toEqual(generateRegistryMarkerDetectionRules(cart.wingetId, cart.version, 'user'));
  });

  it('moves only the exact managed marker and previews the new scope and path', async () => {
    const cart = fixture();
    const [managed] = generateRegistryMarkerDetectionRules(cart.wingetId, cart.version, 'machine');
    const others = [
      ...preserved,
      ...generateRegistryMarkerDetectionRules(cart.wingetId, '1.2', 'machine'),
      ...generateRegistryMarkerDetectionRules(cart.wingetId, cart.version, 'machine', 'SOFTWARE\\Other'),
      ...generateRegistryMarkerDetectionRules('Other.App', cart.version, 'machine'),
    ];
    cart.detectionRules = [managed, ...generateRegistryMarkerDetectionRules(cart.wingetId, cart.version, 'user'), ...others];
    await render(cart);
    await act(async () => button('Per-User').click());
    await type(marker(), 'SOFTWARE\\Company');
    expect(document.body.textContent).toContain('HKEY_CURRENT_USER\\SOFTWARE\\Company\\Fixture_App');
    expect(document.body.textContent).toContain('fixture.exe');
    await save();
    expect(savedItem().detectionRules).toEqual([
      ...generateRegistryMarkerDetectionRules(cart.wingetId, cart.version, 'user', 'SOFTWARE\\Company'), ...others,
    ]);
  });

  it('updates the displayed and saved marker path', async () => {
    const cart = fixture();
    cart.detectionRules = generateRegistryMarkerDetectionRules(cart.wingetId, cart.version, 'machine');
    await render(cart);
    await type(marker(), 'SOFTWARE\\Company');
    const keyPath = 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Company\\Fixture_App';
    expect(document.body.textContent).toContain(keyPath);
    await save();
    expect(savedItem().detectionRules).toMatchObject([{ keyPath }]);
  });

  it('validates own rules and keeps them independent of marker edits', async () => {
    await render(fixture());
    await switchRule(custom);
    await save();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Enter a registry key path');
    expect(savedItem().psadtConfig.customDetection).toBeUndefined();
    const keyPath = 'HKEY_LOCAL_MACHINE\\SOFTWARE\\IntuneGet\\Apps\\Fixture_App';
    const label = [...document.querySelectorAll('label')].find(el => el.textContent === 'Rule 1 key path')!;
    await type(document.getElementById(label.htmlFor) as HTMLInputElement, keyPath);
    await switchRule(custom);
    await switchRule(custom);
    await type(marker(), 'SOFTWARE\\Company');
    await save();
    const saved = savedItem();
    expect(saved.psadtConfig.customDetection).toBe(true);
    expect(saved.psadtConfig.uninstallRegistryDetection).toBeUndefined();
    expect(saved.detectionRules).toMatchObject([{ keyPath }]);
  });

  it('preserves the exact stored marker on unrelated saves', async () => {
    const cart = fixture();
    cart.psadtConfig.registryMarkerPath = 'SOFTWARE\\Company';
    cart.detectionRules = cart.psadtConfig.detectionRules = [{
      type: 'registry', keyPath: 'HKEY_LOCAL_MACHINE\\Software\\Company\\Fixture_App', detectionType: 'exists',
    }];
    await render(cart);
    await save();
    expect(savedItem().detectionRules).toEqual(cart.detectionRules);
  });

  it('preserves stored uninstall rules on unrelated saves', async () => {
    const cart = fixture();
    cart.psadtConfig.uninstallRegistryDetection = true;
    cart.detectionRules = cart.psadtConfig.detectionRules = [{ type: 'script', scriptContent: 'stored', runAs32Bit: false, enforceSignatureCheck: false }];
    await render(cart);
    await save();
    expect(savedItem().detectionRules).toEqual(cart.detectionRules);
  });

  it('blocks rebuilding uninstall rules without the original identity but allows unrelated saves', async () => {
    const cart = fixture();
    delete cart.uninstallIdentity;
    cart.psadtConfig.uninstallRegistryDetection = true;
    cart.detectionRules = cart.psadtConfig.detectionRules = [{ type: 'script', scriptContent: 'stored' }];
    await render(cart);
    await act(async () => button('Per-User').click());
    await act(async () => button('Assignment Configuration').click());
    await save();
    expect(savedItem().installScope).toBe('machine');
    expect(document.body.textContent).toContain('installer details');
    await act(async () => button('Per-Machine').click());
    await type(marker(), 'SOFTWARE\\Company');
    await save();
    expect(savedItem().psadtConfig.registryMarkerPath).toBe('SOFTWARE\\Company');
    expect(savedItem().detectionRules).toEqual(cart.detectionRules);
  });

  it('asks before discarding a detection edit', async () => {
    await render(fixture());
    await switchRule(uninstall);
    await act(async () => button('Cancel').click());
    expect(document.body.textContent).toContain('Discard configuration changes?');
  });

  it('explains missing installer details on older items', async () => {
    await render({ ...item(), wingetId: 'Fixture.App' });
    expect(toggle(uninstall)).toBeUndefined();
    expect(document.body.textContent).toContain('installer details');
    expect(toggle(custom)).toBeDefined();
  });

  it.each([{ installerType: 'msix' }, { installerType: 'appx' }, { installerType: 'zip', nestedInstallerType: 'msix' },
    { sourceType: 'custom' }, { sourceType: 'curated' }, { appSource: 'store' }])('hides detection for %o', async overrides => {
    const cart = { ...fixture(), ...overrides } as Win32CartItem;
    cart.detectionRules = cart.psadtConfig.detectionRules = generateRegistryMarkerDetectionRules(cart.wingetId, cart.version, 'machine');
    await render(cart);
    expect(button('Detection Rules')).toBeUndefined();
    expect(toggle(custom)).toBeUndefined();
    expect(toggle(uninstall)).toBeUndefined();
    expect(button('Quick')).toBeUndefined();
    if ('appSource' in overrides || overrides.sourceType === 'curated') {
      expect(marker()).toBeUndefined();
    } else {
      expect(marker()).toBeDefined();
      await type(marker(), 'SOFTWARE\\Company');
      await save();
      expect(savedItem().detectionRules).toMatchObject([{ keyPath: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Company\\Fixture_App' }]);
    }
  });
});

describe('custom MSIX', () => {
  it('requires identity and clears incompatible fields on type changes', async () => {
    const node = document.createElement('div'); document.body.append(node); root = createRoot(node);
    await act(async () => root.render(createElement(CustomAppModal, { onClose: vi.fn() })));
    const field = (name: string) => document.querySelector<HTMLInputElement>('#custom-app-' + name)!;
    const select = (value: string) => act(async () => {
      const el = field('installer-type');
      el.value = value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await type(field('uninstall'), 'old');
    await select('msix');
    expect(field('silent-switches')).toBeNull();
    expect(field('uninstall')).toBeNull();
    await type(field('version'), '1.bad');
    await act(async () => button('Add to Cart').click());
    expect(document.body.textContent).toContain('Enter a valid package name');
    expect(document.body.textContent).toContain('65535');
    await type(field('package-name'), 'Vendor.App');
    await select('exe');
    expect(field('package-name')).toBeNull();
    expect(field('uninstall').value).toBe('');
    await select('msix');
    expect(field('package-name').value).toBe('');
  });

  const msix = (): Win32CartItem => {
    const detectionRules: DetectionRule[] = [{ type: 'script', scriptContent: 'exit 1', enforceSignatureCheck: false, runAs32Bit: false }];
    return { ...item(), sourceType: 'custom', installerType: 'msix', uninstallCommand: 'MSIX_UNINSTALL:Vendor.App',
      detectionRules, psadtConfig: { ...item().psadtConfig, detectionRules, verifyInstall: true } };
  };
  it('fixes scope and commands and preserves both script copies on save', async () => {
    const cart = msix();
    await render(cart);
    expect(document.body.textContent).toContain('scope is fixed');
    expect(document.body.textContent).not.toContain('Verify installation');
    await act(async () => button('Advanced Options').click());
    expect(document.body.textContent).not.toContain('command override');
    await type(descriptionField(), 'Changed');
    await save();
    expect(useCartStore.getState().items[0]).toMatchObject({ description: 'Changed', uninstallCommand: cart.uninstallCommand,
      detectionRules: cart.detectionRules, psadtConfig: { detectionRules: cart.detectionRules, verifyInstall: false } });
  });
  it('saves the package requirement and split choice', async () => {
    await render({ ...msix(), separateUpdateOnlyApp: true, assignments: [
      { type: 'allUsers', intent: 'updateOnly' }, { type: 'allDevices', intent: 'required' },
    ] });
    await act(async () => button('Assignment Configuration').click());
    expect(document.body.textContent).toContain('provisioned for all users');
    await save();
    const saved = useCartStore.getState().items[0] as Win32CartItem;
    expect(saved.separateUpdateOnlyApp).toBe(true);
    const rule = saved.requirementRules?.[0];
    expect(rule && 'scriptContent' in rule && Buffer.from(rule.scriptContent, 'base64').toString())
      .toContain('Get-AppxProvisionedPackage');
  });
});

it('saves restart reporting with an explicit Suppress choice and no countdown', async () => {
  await render({ ...item(), updateMode: 'sameApp', targetIntuneAppId: 'app' });
  await act(async () => button('Advanced').click());
  if (!document.querySelector('select option[value="Suppress"]')) {
    await act(async () => button('Installation Behavior').click());
  }
  expect(document.body.textContent).toContain('Check it in Intune under Program, Device restart behavior.');
  await act(async () => document.querySelector<HTMLInputElement>('input[aria-label="Restart required after installation"]')!.click());
  const behavior = document.querySelector<HTMLSelectElement>('select[aria-label="Restart behavior"]')!;
  expect(behavior.value).toBe('Prompt');
  await act(async () => {
    behavior.value = 'Suppress';
    behavior.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(document.body.textContent).toContain('users may not be told about the restart');
  await save();
  expect(useCartStore.getState().items[0]).toMatchObject({
    psadtConfig: { restartRequired: true, restartBehavior: 'Suppress', restartPrompt: { enabled: false } },
  });
});
