// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { flushSync } from 'react-dom';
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

const updateSettingsMock = vi.hoisted(() => vi.fn(async () => ({ success: true })));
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
vi.mock('@/hooks/useMicrosoftAuth', () => ({ useMicrosoftAuth: () => ({ getAccessToken: async () => 'fixture' }) }));
const msp = vi.hoisted(() => ({ isMspUser: false, selectedTenantId: 'customer' }));
vi.mock('@/hooks/useMspOptional', () => ({ useMspOptional: () => msp }));
vi.mock('@/hooks/use-update-app-settings', () => ({
  useUpdateAppSettings: () => ({ updateSettings: updateSettingsMock, isUpdating: false }),
}));
vi.mock('@/components/AppIcon', () => ({ AppIcon: () => null }));
vi.mock('gt-next', () => ({ T: ({ children }: { children: string }) => children }));
vi.mock('@/components/AssignmentConfig', () => ({
  AssignmentConfig: ({ assignments, onChange }: { assignments: { intent: string }[]; onChange: (value: unknown[]) => void }) =>
    createElement('div', null, assignments.map(a => a.intent).join(', '),
      createElement('button', { onClick: () => onChange([{ intent: 'updateOnly' }, { intent: 'required' }]) }, 'Mix assignments'),
      createElement('button', { onClick: () => onChange([{ intent: 'updateOnly' }]) }, 'Only updates')),
}));
vi.mock('@/components/CategoryConfig', () => ({ CategoryConfig: ({ onChange }: { onChange: (value: unknown[]) => void }) =>
  createElement('div', null,
    createElement('button', { onClick: () => onChange([]) }, 'Clear categories'),
    createElement('button', { onClick: () => onChange([{ id: 'old' }]) }, 'Restore categories')) }));
vi.mock('@/components/DependencyConfig', () => ({ DependencyConfig: () => null }));
vi.mock('@/components/EspProfileSelector', () => ({ EspProfileSelector: () => createElement('button', null, 'Choose ESP') }));

import { PackageConfig } from './PackageConfig';
import { useCartStore } from '@/stores/cart-store';

let root: Root;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const installer = { architecture: 'x64' as const, type: 'msi' as const, url: 'https://example.test/app.msi', sha256: 'B'.repeat(64), scope: 'machine' as const };
const pkg = { id: 'Contoso.App', name: 'Contoso App', publisher: 'Contoso', version: '1.0' };
const deployedWin32: Win32CartItem = {
  id: 'deployed-1',
  addedAt: '2026-11-27T00:00:00Z',
  appSource: 'win32',
  wingetId: 'Contoso.App',
  displayName: 'Contoso App',
  publisher: 'Contoso',
  version: '1.0',
  architecture: 'x64',
  installScope: 'machine',
  installerType: 'msi',
  installerUrl: 'https://example.test/app.msi',
  installerSha256: 'B'.repeat(64),
  installCommand: 'msiexec /i app.msi /qn',
  uninstallCommand: 'msiexec /x {1111} /qn',
  detectionRules: [],
  psadtConfig: { ...DEFAULT_PSADT_CONFIG, deployMode: 'Silent', allowDefer: false, processesToClose: [] },
};

const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
const switchByLabel = (labelText: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button[role="switch"]')].find((sw) => {
    const labelId = sw.getAttribute('aria-labelledby');
    return labelId ? document.getElementById(labelId)?.textContent?.includes(labelText) : false;
  });

const render = (props: Record<string, unknown> = {}) =>
  act(async () => root.render(createElement(PackageConfig, {
    package: pkg,
    installers: [installer],
    versions: ['1.0'],
    onClose: vi.fn(),
    ...props,
  } as never)));

beforeEach(() => {
  updateSettingsMock.mockClear();
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL;
  useCartStore.setState({ items: [] });
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = '';
});

describe('PackageConfig Allow available uninstall toggle', () => {
  it('explains copied assignments and still saves other settings', async () => {
    await render({ isDeployed: true, exactDeployment: true, intuneAppId: 'app',
      deployedConfig: { ...deployedWin32, assignments: [], assignmentsSource: 'carryOver' } });
    await act(async () => document.querySelector<HTMLInputElement>('input[value="settings"]')!.click());
    await act(async () => button('Assignment Configuration')!.click());
    expect(button('Mix assignments')).toBeFalsy();
    expect(document.body.textContent).toContain('Intune portal');
    expect(document.body.textContent).toContain('set to copy assignments');
    await act(async () => switchByLabel('Allow available uninstall')!.click());
    await act(async () => button('Update Settings')!.click());
    expect(updateSettingsMock).toHaveBeenCalledWith(expect.objectContaining({ allowAvailableUninstall: true, assignments: undefined }));
    await act(async () => document.querySelector<HTMLInputElement>('input[value="create"]')!.click());
    expect(document.body.textContent).toContain('will not include');
    expect(button('Mix assignments')).toBeFalsy();
  });

  it('shows toggle for deployed Win32 app, classifies change as Graph-only, and sends allowAvailableUninstall via Update Settings', async () => {
    await render({
      isDeployed: true,
      intuneAppId: '11111111-1111-4111-8111-111111111111',
      deployedConfig: deployedWin32,
    });

    const assignmentBtn = button('Assignment Configuration');
    expect(assignmentBtn).toBeTruthy();
    await act(async () => assignmentBtn!.click());

    const sw = switchByLabel('Allow available uninstall');
    expect(sw).toBeTruthy();
    expect(sw!.getAttribute('aria-checked')).toBe('false');

    await act(async () => { sw!.click(); });
    expect(sw!.getAttribute('aria-checked')).toBe('true');

    const updateBtn = button('Update Settings');
    expect(updateBtn).toBeTruthy();
    expect(updateBtn!.disabled).toBe(false);
    await act(async () => updateBtn!.click());

    expect(updateSettingsMock).toHaveBeenCalledWith(expect.objectContaining({
      intuneAppId: '11111111-1111-4111-8111-111111111111',
      wingetId: 'Contoso.App',
      allowAvailableUninstall: true,
    }));
  });

  it('pre-fills true from deployedConfig and sends explicit false when turned off', async () => {
    await render({
      isDeployed: true,
      intuneAppId: '11111111-1111-4111-8111-111111111111',
      deployedConfig: { ...deployedWin32, allowAvailableUninstall: true },
    });

    await act(async () => button('Assignment Configuration')!.click());
    const sw = switchByLabel('Allow available uninstall');
    expect(sw!.getAttribute('aria-checked')).toBe('true');

    await act(async () => { sw!.click(); });
    expect(sw!.getAttribute('aria-checked')).toBe('false');
    await act(async () => button('Update Settings')!.click());

    expect(updateSettingsMock).toHaveBeenCalledWith(expect.objectContaining({
      allowAvailableUninstall: false,
    }));
  });

  it('keeps allowAvailableUninstall undefined on fresh package when untouched', async () => {
    await render();
    await act(async () => button('Add to Selection')!.click());
    const items = useCartStore.getState().items;
    expect(items).toHaveLength(1);
    expect((items[0] as Win32CartItem).allowAvailableUninstall).toBeUndefined();
  });

  it('hides toggle for Store apps and sameApp content updates', async () => {
    await render({
      package: { ...pkg, appSource: 'store' },
      isDeployed: true,
      intuneAppId: '11111111-1111-4111-8111-111111111111',
      deployedConfig: deployedWin32,
    });
    expect(switchByLabel('Allow available uninstall')).toBeUndefined();

    await render({
      isDeployed: true,
      intuneAppId: '11111111-1111-4111-8111-111111111111',
      deployedConfig: deployedWin32,
    });
    const sameAppRadio = document.querySelector<HTMLInputElement>('input[name="content-update-mode"][value="sameApp"]');
    expect(sameAppRadio).toBeTruthy();
    await act(async () => { sameAppRadio!.click(); });
    expect(switchByLabel('Allow available uninstall')).toBeUndefined();
  });

  it('prompts before discarding when only allowAvailableUninstall changed', async () => {
    const onClose = vi.fn();
    await render({
      isDeployed: true,
      intuneAppId: '11111111-1111-4111-8111-111111111111',
      deployedConfig: deployedWin32,
      onClose,
    });
    const assignBtn = button('Assignment Configuration')!;
    await act(async () => {
      assignBtn.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      assignBtn.click();
    });
    const sw = switchByLabel('Allow available uninstall');
    expect(sw).toBeTruthy();
    await act(async () => {
      sw!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      sw!.click();
    });

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('omits allowAvailableUninstall from cart item on hosted Phase 1 Redeploy so POST /api/package never 400s', async () => {
    const prevSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevHostedFlag = process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL;
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://hosted.supabase.co';
    delete process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL;
    try {
      await render({
        isDeployed: true,
        intuneAppId: '11111111-1111-4111-8111-111111111111',
        deployedConfig: { ...deployedWin32, allowAvailableUninstall: true },
      });

      // Toggle remains available for Graph-only Update Settings
      await act(async () => button('Assignment Configuration')!.click());
      expect(switchByLabel('Allow available uninstall')?.getAttribute('aria-checked')).toBe('true');

      // Trigger a Redeploy (Add to Selection (Redeploy)) and verify allowAvailableUninstall is omitted
      const redeployBtn = button('Redeploy') ?? button('Add to Selection (Redeploy)');
      expect(redeployBtn).toBeTruthy();
      await act(async () => redeployBtn!.click());

      const items = useCartStore.getState().items;
      expect(items).toHaveLength(1);
      expect((items[0] as Win32CartItem).allowAvailableUninstall).toBeUndefined();
    } finally {
      if (prevSupabaseUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = prevSupabaseUrl;
      if (prevHostedFlag === undefined) delete process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL;
      else process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL = prevHostedFlag;
    }
  });
});

it.each([
  [{ separateUpdateOnlyApp: true }, 'Standard app'],
  [{ updateOnlyCompanion: true, updateOnlyCompanionOf: 'job' }, 'Update only app'],
  [{}, ''],
] as const)('shows the role and guards mixed assignments for %j', async (markers, role) => {
  await render({ isDeployed: true, intuneAppId: 'app', deployedConfig: { ...deployedWin32, ...markers } });
  if (role) expect(document.body.textContent).toContain(role);
  await act(async () => button('Assignment Configuration')!.click());
  await act(async () => button('Only updates')!.click());
  expect(button('Update Settings')!.disabled).toBe(role === 'Standard app');
  if (role === 'Standard app') expect(document.body.textContent).toContain('Open the Update Only entry in Deployments');
  await act(async () => button('Mix assignments')!.click());
  expect(button('Update Settings')!.disabled).toBe(Boolean(role));
  if (role) {
    expect(document.body.textContent).toContain(role === 'Standard app' ? 'Open the Update Only entry in Deployments' : 'Open the standard entry in Deployments');
    expect(button('Redeploy')).toBeUndefined();
    expect(document.body.textContent).not.toContain('Create a new app');
  }
});
it.each(['policy', 'carry over', 'deployment method', 'untouched'])(
  'guards split app Retry and close for %s', async choice => {
    const onClose = vi.fn();
    await render({ isDeployed: true, intuneAppId: 'app', onRetryPair: vi.fn(), onClose,
      deployedConfig: { ...deployedWin32, separateUpdateOnlyApp: true, updatePolicy: 'auto_update' } });
    await act(async () => button('App Updates')!.click());
    expect(button('Retry')).toBeTruthy();
    if (choice === 'policy') await act(async () => button('Ignore')!.click());
    if (choice === 'carry over') {
      const label = [...document.querySelectorAll('label')].find(l => l.textContent?.includes('Carry over assignments'));
      await act(async () => label!.querySelector('input')!.click());
    }
    if (choice === 'deployment method') {
      await act(async () => document.querySelector<HTMLInputElement>('input[value="sameApp"]')!.click());
    }
    const changed = choice !== 'untouched';
    expect.soft(Boolean(button('Retry'))).toBe(!changed);
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close configuration"]')!.click());
    expect(Boolean(button('Discard Changes'))).toBe(changed);
    expect(onClose).toHaveBeenCalledTimes(changed ? 0 : 1);
  }
);

it('offers a pair retry only before editing a split app', async () => {
  const onRetryPair = vi.fn();
  const props = { isDeployed: true, intuneAppId: 'app', onRetryPair };
  await render({ ...props, deployedConfig: deployedWin32 });
  expect(button('Retry')).toBeUndefined();
  await render({ ...props, deployedConfig: { ...deployedWin32, separateUpdateOnlyApp: true } });
  expect(document.body.textContent).toContain('Could not load the other part');
  await act(async () => button('Retry')!.click());
  expect(onRetryPair).toHaveBeenCalledOnce();
  const open = button('Assignment Configuration')!;
  await act(async () => { open.dispatchEvent(new Event('pointerdown', { bubbles: true })); open.click(); });
  await act(async () => button('Only updates')!.click());
  expect(button('Retry')).toBeUndefined();
});

it.each([{ wingetId: 'Custom.Test' }, { wingetId: 'IntuneGet.Curated.Test' }, { sourceType: 'custom' }])(
  'omits unavailable deployment links for %j', async identity => {
    await render({ isDeployed: true, intuneAppId: 'app', deployedConfig: { ...deployedWin32, separateUpdateOnlyApp: true, ...identity } });
    await act(async () => button('Assignment Configuration')!.click());
    await act(async () => button('Only updates')!.click());
    expect(document.body.textContent).toContain('only edit standard assignments');
    expect(document.body.textContent).not.toContain('entry in Deployments');
  });

it('explains where to change ESP without presenting an unsavable selector', async () => {
  await render({ isDeployed: true, intuneAppId: 'app', deployedConfig: deployedWin32 });
  await act(async () => button('Enrollment Status Page')!.click());
  expect(button('Choose ESP')).toBeUndefined();
  expect(document.body.textContent).toContain('Change Enrollment Status Page profiles');
  expect(document.body.textContent).toContain('Redeploy uses the saved profiles');
});

it.each([
  { separateUpdateOnlyApp: true },
  { updateOnlyCompanion: true, updateOnlyCompanionOf: 'job' },
  {},
])('defaults to the clicked app and offers settings without creating a split duplicate %j', async markers => {
  await render({ isDeployed: true, exactDeployment: true, intuneAppId: 'target', deployedConfig: { ...deployedWin32, ...markers } });
  expect(document.querySelector<HTMLInputElement>('input[value="sameApp"]')?.checked).toBe(true);
  expect(button('Update Content')).toBeTruthy();
  const split = Object.keys(markers).length > 0;
  expect(Boolean(document.querySelector('input[value="create"]'))).toBe(!split);
  await act(async () => document.querySelector<HTMLInputElement>('input[value="settings"]')!.click());
  expect(button('Update Settings')).toBeTruthy();
  expect(button('Redeploy')).toBeUndefined();
});
it('keeps the saved x86 user installer when updating content', async () => {
  await render({ isDeployed: true, exactDeployment: true, intuneAppId: 'target',
    installers: [installer, { ...installer, architecture: 'x86', scope: 'user' }],
    deployedConfig: { ...deployedWin32, architecture: 'x86', installScope: 'user' } });
  await act(async () => button('Update Content')!.click());
  expect(useCartStore.getState().items[0]).toMatchObject({
    version: '1.0', architecture: 'x86', installScope: 'user', updateMode: 'sameApp', targetIntuneAppId: 'target',
  });
});

it('does not silently replace a saved x86 user app with an x64 machine installer', async () => {
  await render({ isDeployed: true, exactDeployment: true, intuneAppId: 'target',
    deployedConfig: { ...deployedWin32, architecture: 'x86', installScope: 'user' } });
  expect(button('Update Content')!.disabled).toBe(true);
  expect(button('x86')!.className).toContain('bg-accent-cyan');
});
it('keeps split deployments in settings mode when content updates are unavailable', async () => {
  await render({ isDeployed: true, exactDeployment: true, contentReplacementUnavailable: true, intuneAppId: 'target',
    deployedConfig: { ...deployedWin32, separateUpdateOnlyApp: true } });
  expect(button('Update Settings')).toBeTruthy();
  expect(button('Update Content')).toBeUndefined();
  expect(document.body.textContent).toContain('Updates page');
  expect(button('Redeploy')).toBeUndefined();
});
it('sends the variant package ID when editing the selected deployment', async () => {
  await render({ isDeployed: true, exactDeployment: true, intuneAppId: 'target',
    package: { ...pkg, id: 'Mozilla.Firefox.de', parentWingetId: 'Mozilla.Firefox', isLocaleVariant: true, localeCode: 'de' },
    deployedConfig: { ...deployedWin32, wingetId: 'Mozilla.Firefox.de', localeCode: 'de' } });
  await act(async () => document.querySelector<HTMLInputElement>('input[value="settings"]')!.click());
  await act(async () => button('Assignment Configuration')!.click());
  await act(async () => button('Mix assignments')!.click());
  await act(async () => button('Update Settings')!.click());
  expect(updateSettingsMock).toHaveBeenCalledWith(expect.objectContaining({ wingetId: 'Mozilla.Firefox.de', intuneAppId: 'target' }));
});

it('shows both catalog assignments and saves the verified pair through paired-settings', async () => {
  const { useUpdateAppSettings } = await vi.importActual<typeof import('@/hooks/use-update-app-settings')>('@/hooks/use-update-app-settings');
  const client = new QueryClient();
  const fetch = vi.fn().mockResolvedValue(new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  const pair = { standard: 'main', companion: 'child' };
  const assignments = [{ intent: 'required' }, { intent: 'updateOnly' }];
  function Editor() {
    updateSettingsMock.mockImplementation(useUpdateAppSettings().updateSettings as typeof updateSettingsMock);
    return createElement(PackageConfig, {
      package: pkg, installers: [installer], onClose: vi.fn(), isDeployed: true, intuneAppId: 'child', pair,
      deployedConfig: { ...deployedWin32, updateOnlyCompanion: true, assignments },
    } as never);
  }
  try {
    await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(Editor))));
    await act(async () => button('Assignment Configuration')!.click());
    expect(document.body.textContent).toContain('required, updateOnly');
    expect(document.body.textContent).not.toContain('entry in Deployments');
    await act(async () => button('Only updates')!.click());
    await act(async () => button('Update Settings')!.click());
    expect(fetch.mock.calls[0][0]).toBe('/api/intune/apps/child/paired-settings');
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ pair, baselineAssignments: assignments, assignments: [{ intent: 'updateOnly' }] });
  } finally {
    updateSettingsMock.mockReset();
    vi.unstubAllGlobals();
    client.clear();
  }
});

it('sends mixed edits only with the verified pair and keeps content on the clicked app', async () => {
  const pair = { standard: 'standard', companion: 'target' };
  await render({ isDeployed: true, exactDeployment: true, pair, intuneAppId: 'target',
    deployedConfig: { ...deployedWin32, updateOnlyCompanion: true } });
  expect(document.querySelector<HTMLInputElement>('input[value="settings"]')?.checked).toBe(true);
  await act(async () => document.querySelector<HTMLInputElement>('input[value="sameApp"]')!.click());
  expect(button('Update Content')).toBeTruthy();
  await act(async () => document.querySelector<HTMLInputElement>('input[value="settings"]')!.click());
  await act(async () => button('Assignment Configuration')!.click());
  await act(async () => button('Mix assignments')!.click());
  await act(async () => button('Update Settings')!.click());
  expect(updateSettingsMock).toHaveBeenCalledWith(expect.objectContaining({ pair, baselineAssignments: [], assignments: [{ intent: 'updateOnly' }, { intent: 'required' }] }));
});

it('keeps the merged list out of the selected companion content update', async () => {
  await render({ isDeployed: true, exactDeployment: true, pair: { standard: 'main', companion: 'target' }, intuneAppId: 'target',
    deployedConfig: { ...deployedWin32, updateOnlyCompanion: true, assignments: [
      { type: 'allUsers', intent: 'available' }, { type: 'allDevices', intent: 'updateOnly' },
    ] } });
  await act(async () => document.querySelector<HTMLInputElement>('input[value="sameApp"]')!.click());
  await act(async () => button('Update Content')!.click());
  expect(useCartStore.getState().items).toHaveLength(1);
  expect(useCartStore.getState().items[0]).toMatchObject({ updateMode: 'sameApp', targetIntuneAppId: 'target' });
  expect(useCartStore.getState().items[0].assignments).toBeUndefined();
});

it('offers to repair different exclusions without changing assignments', async () => {
  const assignments = [{ type: 'allUsers', intent: 'required' }, { type: 'allDevices', intent: 'updateOnly' },
    { type: 'exclusionGroup', intent: 'required', groupId: 'excluded' }];
  await render({ isDeployed: true, exactDeployment: true, pair: { standard: 'main', companion: 'target' },
    pairDifferences: { categories: false, uninstall: false, exclusions: true }, intuneAppId: 'target',
    deployedConfig: { ...deployedWin32, updateOnlyCompanion: true, assignments } });
  expect(document.body.textContent).toContain('different excluded groups. Remove any exclusion you no longer want first.');
  await act(async () => button('Update Settings')!.click());
  expect(updateSettingsMock).toHaveBeenCalledWith(expect.objectContaining({ assignments, baselineAssignments: assignments }));
});

it('warns when shared settings differ and identifies the other app to reopen', async () => {
  await render({ isDeployed: true, exactDeployment: true, pair: { standard: 'main', companion: 'target' },
    pairDifferences: { categories: true, uninstall: true }, intuneAppId: 'target',
    deployedConfig: { ...deployedWin32, updateOnlyCompanion: true } });
  expect(document.body.textContent).toContain('Excluded groups apply to both apps');
  expect(document.body.textContent).toContain('different categories');
  expect(document.body.textContent).toContain('replaces both lists');
  expect(document.body.textContent).toContain('different uninstall settings');
  expect(document.body.textContent).toContain('reopen the standard app');
});

const pairedEditor = { isDeployed: true, exactDeployment: true, pair: { standard: 'main', companion: 'target' }, intuneAppId: 'target' };

it('retries a failed side even after reverting its assignments', async () => {
  const assignments = [{ intent: 'updateOnly' }];
  await render({ ...pairedEditor, deployedConfig: { ...deployedWin32, updateOnlyCompanion: true, assignments } });
  await act(async () => button('Assignment Configuration')!.click());
  await act(async () => button('Mix assignments')!.click());
  updateSettingsMock.mockRejectedValueOnce(Object.assign(new Error('Save failed'), { retryAssignments: ['standard'] }));
  await act(async () => button('Update Settings')!.click());
  await act(async () => button('Only updates')!.click());
  expect(button('Update Settings')!.disabled).toBe(false);
  await act(async () => button('Update Settings')!.click());
  expect(updateSettingsMock).toHaveBeenLastCalledWith(expect.objectContaining({ assignments, retryAssignments: ['standard'] }));
});

it('retries shared edits after a refetch reflects the successful side', async () => {
  const deployedConfig = { ...deployedWin32, updateOnlyCompanion: true, categories: [{ id: 'old' }], allowAvailableUninstall: true };
  await render({ ...pairedEditor, deployedConfig });
  await act(async () => button('Assignment Configuration')!.click());
  await act(async () => switchByLabel('Allow available uninstall')!.click());
  await act(async () => button('Category Configuration')!.click());
  await act(async () => button('Clear categories')!.click());
  updateSettingsMock.mockRejectedValueOnce(new Error('Connection lost'));
  await act(async () => button('Update Settings')!.click());
  await render({ ...pairedEditor, deployedConfig: { ...deployedConfig, categories: [], allowAvailableUninstall: false } });
  expect(button('Update Settings')!.disabled).toBe(false);
  await act(async () => button('Update Settings')!.click());
  expect(updateSettingsMock).toHaveBeenCalledTimes(2);
  expect(updateSettingsMock).toHaveBeenLastCalledWith(expect.objectContaining({ categories: [], allowAvailableUninstall: false, assignments: undefined }));
});

it.each([
  ...[400, 401, 403, 409].map(status => [String(status), () => new Response('{}', { status }), []] as const),
  ['rejected fetch', () => { throw new TypeError('Connection lost'); }, ['standard', 'companion']],
  ['unreadable 200', () => new Response('{'), ['standard', 'companion']],
  ['partial 409', () => Response.json({ standard: { success: true }, companion: { success: false } }, { status: 409 }), ['companion']],
] as const)('sends only necessary fields after reverting paired edits following %s', async (_, result, retries) => {
  const { useUpdateAppSettings } = await vi.importActual<typeof import('@/hooks/use-update-app-settings')>('@/hooks/use-update-app-settings');
  const client = new QueryClient();
  const fetch = vi.fn().mockImplementationOnce(result)
    .mockResolvedValueOnce(new Response('{}', { status: 409 })).mockResolvedValueOnce(new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  const assignments = [{ intent: 'updateOnly' }];
  const categories = [{ id: 'old' }];
  function Editor() {
    const { updateSettings } = useUpdateAppSettings();
    updateSettingsMock.mockImplementation(updateSettings as typeof updateSettingsMock);
    return createElement(PackageConfig, {
      package: pkg, installers: [installer], versions: ['1.0'], onClose: vi.fn(), ...pairedEditor,
      deployedConfig: { ...deployedWin32, updateOnlyCompanion: true, assignments, categories, allowAvailableUninstall: true },
    } as never);
  }
  try {
    await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(Editor))));
    await act(async () => button('Assignment Configuration')!.click());
    await act(async () => button('Mix assignments')!.click());
    await act(async () => switchByLabel('Allow available uninstall')!.click());
    await act(async () => button('Category Configuration')!.click());
    await act(async () => button('Clear categories')!.click());
    await act(async () => button('Update Settings')!.click());
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ categories: [], allowAvailableUninstall: false });
    await act(async () => button('Restore categories')!.click());
    await act(async () => button('Assignment Configuration')!.click());
    await act(async () => switchByLabel('Allow available uninstall')!.click());
    if (!retries.length) {
      // Keep an assignment edit so we can inspect the next PATCH after a refusal.
      await act(async () => button('Update Settings')!.click());
      const body = JSON.parse(fetch.mock.calls[1][1].body);
      expect.soft(body).not.toHaveProperty('categories');
      expect(body).not.toHaveProperty('allowAvailableUninstall');
      expect(body).not.toHaveProperty('retryAssignments');
      return;
    }
    await act(async () => button('Only updates')!.click());
    expect(button('Update Settings')!.disabled).toBe(false);
    await act(async () => button('Update Settings')!.click());
    const retry = { assignments, retryAssignments: retries, categories, allowAvailableUninstall: true };
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject(retry);
    await act(async () => button('Update Settings')!.click());
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toMatchObject(retry);
  } finally {
    updateSettingsMock.mockReset();
    vi.unstubAllGlobals();
    client.clear();
  }
});

it.each(['categories', 'uninstall'])('can undo a partial %s save after a settings reload', async field => {
  const deployedConfig = { ...deployedWin32, updateOnlyCompanion: true, categories: [{ id: 'old' }], allowAvailableUninstall: true };
  const category = field === 'categories';
  await render({ ...pairedEditor, deployedConfig });
  await act(async () => button(category ? 'Category Configuration' : 'Assignment Configuration')!.click());
  await act(async () => (category ? button('Clear categories') : switchByLabel('Allow available uninstall'))!.click());
  updateSettingsMock.mockRejectedValueOnce(new Error('Save failed'));
  await act(async () => button('Update Settings')!.click());
  const saved = category ? { categories: [] } : { allowAvailableUninstall: false };
  expect(updateSettingsMock).toHaveBeenCalledWith(expect.objectContaining(saved));
  await render({ ...pairedEditor, deployedConfig: { ...deployedConfig, ...saved } });
  await act(async () => (category ? button('Restore categories') : switchByLabel('Allow available uninstall'))!.click());
  expect(button('Update Settings')!.disabled).toBe(false);
  await act(async () => button('Update Settings')!.click());
  expect(updateSettingsMock).toHaveBeenLastCalledWith(expect.objectContaining({
    categories: category ? deployedConfig.categories : undefined, allowAvailableUninstall: category ? undefined : true,
  }));
});

describe('stop tracking', () => {
  const confirm = () => [...document.querySelectorAll('button')].find(b => b.textContent === 'Stop tracking')!;
  const show = async (props = {}) => {
    const client = new QueryClient();
    const success = vi.fn();
    const draw = () => act(async () => root.render(createElement(QueryClientProvider, { client },
      createElement(PackageConfig, { package: pkg, installers: [installer], onClose: vi.fn(), isDeployed: true,
        deployedConfig: deployedWin32, onStopTracking: success, latestJobId: 'newest', intuneAppId: 'old',
        trackedAppCount: 2, ...props } as never))));
    await draw();
    return { client, success, draw };
  };
  beforeEach(() => { msp.isMspUser = true; msp.selectedTenantId = 'customer'; });
  afterEach(() => { msp.isMspUser = false; vi.unstubAllGlobals(); });
  it('30 preserves edits on cancel and Escape and returns keyboard focus', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await show();
    await act(async () => button('Assignment Configuration')!.click());
    const toggle = switchByLabel('Allow available uninstall')!;
    await act(async () => toggle.click());
    const checked = toggle.getAttribute('aria-checked');
    const trigger = button('Stop tracking this app')!;
    for (const escape of [true, false]) {
      await act(async () => trigger.click());
      expect(document.activeElement?.textContent).toBe('Keep tracking');
      await act(async () => {
        if (escape) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        else button('Keep tracking')!.click();
      });
      await vi.waitFor(() => expect(document.activeElement === trigger).toBe(true));
      expect(toggle.getAttribute('aria-checked')).toBe(checked);
    }
    expect(fetch).not.toHaveBeenCalled();
  });
  it('31 and 32 submit once and refresh deployed apps, policies and updates', async () => {
    const fetch = vi.fn(async () => Response.json({ removed: true }));
    vi.stubGlobal('fetch', fetch);
    const { client, success } = await show();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    client.setQueryData(['catalog', 'deployed-config', pkg.id, 'customer'], {});
    await act(async () => button('Stop tracking this app')!.click());
    await act(async () => { confirm().click(); confirm().click(); });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith('/api/intune/apps/deployed/config?wingetId=Contoso.App&expectedJobId=newest', {
      method: 'DELETE', headers: { Authorization: 'Bearer fixture', 'X-MSP-Tenant-Id': 'customer' },
    });
    expect(client.getQueryData(['catalog', 'deployed-config', pkg.id, 'customer'])).toBeUndefined();
    expect(invalidate.mock.calls.map(args => args[0]?.queryKey)).toEqual([['catalog', 'deployed'], ['availableUpdates'], ['updatePolicies']]);
    expect(success).toHaveBeenCalledWith(false);
  });
  it.each([['DEPLOYMENT_ACTIVE', 'in progress'], ['CONFIGURATION_CHANGED', 'deployed again'],
    ['REMOVAL_INCOMPLETE', 'Automatic updates are off'], ['denied', 'No permission'],
    ['unknown', 'Nothing was changed'], ['network', 'Could not confirm']])('33 retries %s in place', async (code, message) => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ code, error: 'No permission' }, { status: code === 'denied' ? 403 : 500 }));
    if (code === 'network') fetch.mockReset().mockRejectedValueOnce(new Error());
    fetch.mockResolvedValueOnce(Response.json({ removed: true }));
    vi.stubGlobal('fetch', fetch);
    const { success } = await show();
    await act(async () => button('Stop tracking this app')!.click());
    confirm().focus();
    await act(async () => confirm().click());
    expect(document.activeElement).toBe(button('Keep tracking'));
    expect(document.querySelector('[role=dialog] [role=alert]')?.textContent).toContain(message);
    await act(async () => confirm().click());
    expect(success).toHaveBeenCalledOnce();
  });
  it.each(['ordinary', 'split', 'exact', 'store', 'custom', 'curated', 'new', 'cart', 'startedOver'])('34 visibility for %s', async kind => {
    await show({ isDeployed: kind !== 'new', startedOver: kind === 'startedOver', replaceCartItemId: kind === 'cart' ? 'cart' : undefined,
      exactDeployment: kind === 'exact', package: { ...pkg, appSource: kind === 'store' ? 'store' : 'win32' },
      deployedConfig: { ...deployedWin32, sourceType: kind, separateUpdateOnlyApp: kind === 'split' } });
    expect(!!button('Stop tracking this app')).toBe(!['new', 'cart', 'startedOver'].includes(kind));
  });
  it('35 ignores a late completion after changing tenant', async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { finish = resolve; })));
    const { success, draw } = await show();
    await act(async () => button('Stop tracking this app')!.click());
    await act(async () => confirm().click());
    msp.selectedTenantId = 'another';
    await draw();
    await act(async () => finish(Response.json({ removed: true })));
    expect(success).not.toHaveBeenCalled();
  });
});

it.each(['clean', 'edited', 'discard'])('respects handled Escape after the dialog closes (%s)', async mode => {
  const onClose = vi.fn();
  await render({ isDeployed: true, intuneAppId: 'app', deployedConfig: deployedWin32, onStartOver: vi.fn(), onClose });
  if (mode !== 'clean') {
    await act(async () => button('Assignment Configuration')!.click());
    await act(async () => switchByLabel('Allow available uninstall')!.click());
  }
  const trigger = button('Start over with my defaults')!;
  await act(async () => {
    trigger.focus();
    if (mode === 'discard') trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    else trigger.click();
  });
  const openDialog = () => document.querySelector('[role="dialog"][data-state="open"]');
  expect(openDialog()).not.toBeNull();
  // Trusted keys allow React to commit the capture-phase dismissal before
  // the document bubble listener runs. Synthetic dispatch alone does not.
  const flushDismissal = vi.fn((event: KeyboardEvent) => {
    event.preventDefault();
    flushSync(() => openDialog()?.querySelector<HTMLButtonElement>('button')?.click());
  });
  window.addEventListener('keydown', flushDismissal, { capture: true, once: true });
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
  expect(flushDismissal).toHaveBeenCalledOnce();
  expect(onClose).not.toHaveBeenCalled();
  expect(openDialog()).toBeNull();
  await vi.waitFor(() => expect(document.activeElement === trigger).toBe(true));
});

it.each(['confirm', 'save'])('start over protects unsaved edits and pending close on %s', async action => {
  const onStartOver = vi.fn();
  const onClose = vi.fn();
  await render({ isDeployed: true, intuneAppId: '11111111-1111-4111-8111-111111111111',
    deployedConfig: { ...deployedWin32, allowAvailableUninstall: true }, onStartOver, onClose });
  await act(async () => button('Assignment Configuration')!.click());
  const toggle = switchByLabel('Allow available uninstall')!;
  await act(async () => toggle.click());
  const trigger = button('Start over with my defaults');
  expect(trigger).toBeDefined();
  if (action === 'save') {
    await act(async () => button('Update Settings')!.click());
    expect(trigger!.disabled).toBe(true);
    return;
  }
  for (const choice of ['cancel', 'escape', 'confirm']) {
    await act(async () => trigger!.click());
    const dialog = document.querySelector('[role="dialog"][data-state="open"]')!;
    expect(dialog.textContent).toContain('Start over with this app?');
    await act(async () => {
      if (choice === 'escape') document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      else [...dialog.querySelectorAll('button')].find(b => b.textContent === (choice === 'cancel' ? 'Keep editing' : 'Start over'))!.click();
    });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(onClose).not.toHaveBeenCalled();
    expect(onStartOver).toHaveBeenCalledTimes(choice === 'confirm' ? 1 : 0);
  }
});
