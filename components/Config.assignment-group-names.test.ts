// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateDetectionRules } from '@/lib/detection-rules';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import type { IntuneAppCategorySelection, PackageAssignment, Win32CartItem } from '@/types/upload';
import { CartItemConfig } from './CartItemConfig';
import { PackageConfig } from './PackageConfig';

vi.hoisted(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  });
});

const updateSettings = vi.hoisted(() => vi.fn(async () => ({ success: true })));
vi.mock('@/hooks/use-packages', () => ({
  useLocaleVariants: () => ({ data: { variants: [] }, isSuccess: true }),
  usePackageManifest: () => ({ data: undefined, isFetching: false, error: null }),
}));
vi.mock('@/hooks/use-update-app-settings', () => ({
  useUpdateAppSettings: () => ({ updateSettings, isUpdating: false }),
}));
vi.mock('@/components/providers/UserSettingsProvider', () => ({
  useUserSettings: () => ({ settings: {} }),
}));
vi.mock('@/components/AppIcon', () => ({ AppIcon: () => null }));
vi.mock('@/components/CategoryConfig', () => ({
  CategoryConfig: ({ onChange }: { onChange: (categories: IntuneAppCategorySelection[]) => void }) =>
    createElement('button', { onClick: () => onChange([{ id: 'category', displayName: 'New category' }]) }, 'Edit category'),
}));
vi.mock('@/components/DependencyConfig', () => ({ DependencyConfig: () => null }));
vi.mock('@/components/EspProfileSelector', () => ({ EspProfileSelector: () => null }));
vi.mock('@/components/updates/CartUpdatePolicyPicker', () => ({ CartUpdatePolicyPicker: () => null }));
vi.mock('@/components/AssignmentConfig', () => ({
  AssignmentConfig: ({ assignments, onChange }: {
    assignments: PackageAssignment[];
    onChange: (assignments: PackageAssignment[]) => void;
  }) => createElement('div', null,
    createElement('span', null, assignments[0]?.groupName),
    createElement('button', {
      onClick: () => onChange(assignments.map(assignment => ({ ...assignment, groupName: 'Renamed group' }))),
    }, 'Resolve group name'),
    createElement('button', {
      onClick: () => onChange(assignments.map(assignment => ({ ...assignment, filterType: 'exclude' }))),
    }, 'Edit assignment filter'),
  ),
}));

const assignment: PackageAssignment = {
  type: 'group', groupId: '11111111-1111-4111-8111-111111111111', groupName: 'Saved group',
  intent: 'available', filterId: '22222222-2222-4222-8222-222222222222', filterType: 'include',
};
const installer = {
  architecture: 'x64' as const, type: 'msi' as const, scope: 'machine' as const,
  url: 'https://example.test/app.msi', sha256: 'a'.repeat(64),
};
const app: Win32CartItem = {
  id: 'cart-item', addedAt: '2026-07-09', appSource: 'win32', wingetId: 'Example.App',
  displayName: 'Example App', publisher: 'Example', version: '1.0',
  architecture: installer.architecture, installScope: installer.scope, installerType: installer.type,
  installerUrl: installer.url, installerSha256: installer.sha256,
  installCommand: 'msiexec /i app.msi /qn', uninstallCommand: 'msiexec /x {GUID} /qn', detectionRules: [],
  psadtConfig: {
    ...DEFAULT_PSADT_CONFIG,
    detectionRules: generateDetectionRules(installer, 'Example App', 'Example.App', '1.0', DEFAULT_PSADT_CONFIG.registryMarkerPath),
  },
  assignments: [assignment],
};

let root: Root;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  updateSettings.mockClear();
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
});

function button(label: string) {
  const match = [...document.querySelectorAll('button')].find(
    element => element.textContent?.includes(label) || element.getAttribute('aria-label') === label,
  );
  expect(match, label).toBeDefined();
  return match!;
}

function click(label: string) {
  return act(async () => {
    const target = button(label);
    target.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    target.click();
  });
}

async function renderDialog(dialog: 'package' | 'cart', onClose = vi.fn()) {
  await act(async () => root.render(dialog === 'package'
    ? createElement(PackageConfig, {
      package: { id: app.wingetId, name: app.displayName, publisher: app.publisher, version: app.version },
      installers: [installer],
      versions: [app.version],
      isDeployed: true,
      intuneAppId: '33333333-3333-4333-8333-333333333333',
      deployedConfig: app,
      onClose,
    })
    : createElement(CartItemConfig, { item: app, onClose })));
  await click('Assignment Configuration');
  await click('Resolve group name');
  expect(document.body.textContent).toContain('Renamed group');
}

describe('assignment group label refresh', () => {
  it('keeps Update Settings disabled for a deployed app after a label refresh', async () => {
    await renderDialog('package');

    expect(button('Update Settings').disabled).toBe(true);
    expect(document.body.textContent).toContain('No changes detected');
  });

  it.each(['package', 'cart'] as const)('closes the %s dialog without a discard prompt after a label refresh', async (dialog) => {
    const onClose = vi.fn();
    await renderDialog(dialog, onClose);

    await click('Close configuration');

    expect(document.body.textContent).not.toContain('Discard configuration changes?');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('omits assignments when only their labels changed alongside a category edit', async () => {
    await renderDialog('package');
    await click('Category Configuration');
    await click('Edit category');
    await click('Update Settings');

    expect(updateSettings).toHaveBeenCalledWith(expect.objectContaining({
      assignments: undefined,
      categories: [{ id: 'category', displayName: 'New category' }],
    }));
  });

  it('sends the refreshed group name with a filter edit', async () => {
    await renderDialog('package');
    await click('Edit assignment filter');

    expect(button('Update Settings').disabled).toBe(false);
    await click('Update Settings');
    expect(updateSettings).toHaveBeenCalledWith(expect.objectContaining({
      assignments: [{ ...assignment, groupName: 'Renamed group', filterType: 'exclude' }],
    }));
  });

  it('prompts before discarding a filter edit in the cart', async () => {
    const onClose = vi.fn();
    await renderDialog('cart', onClose);
    await click('Edit assignment filter');
    await click('Close configuration');

    expect(document.body.textContent).toContain('Discard configuration changes?');
    expect(onClose).not.toHaveBeenCalled();
  });
});
