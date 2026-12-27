'use client';

import { withUninstallDetection } from '@/lib/uninstall-detection';
import { useState, useCallback } from 'react';
import { useCartStore } from '@/stores/cart-store';
import { resolveApplicationInstallScope } from '@/lib/packaging-adapters';
import { generateDetectionRules, generateInstallCommand, generateUninstallCommand } from '@/lib/detection-rules';
import { buildCartItemRequirementRules } from '@/lib/requirement-rules';
import { DEFAULT_PSADT_CONFIG, getDefaultProcessesToClose } from '@/types/psadt';
import { toast } from 'sonner';
import type { NormalizedPackage } from '@/types/winget';
import { useUserSettings } from '@/components/providers/UserSettingsProvider';
import { applyPackageDefaults } from '@/lib/package-defaults';

interface QuickAddOptions {
  architecture?: string;
}

interface QuickAddResult {
  quickAdd: (e: React.MouseEvent | React.KeyboardEvent) => Promise<void>;
  isLoading: boolean;
}

export function useQuickAdd(
  pkg: NormalizedPackage,
  options: QuickAddOptions = {}
): QuickAddResult {
  const { architecture = 'x64' } = options;
  const [isLoading, setIsLoading] = useState(false);
  const addItem = useCartStore((state) => state.addItem);
  const removeItem = useCartStore((state) => state.removeItem);
  const { packageDefaults, packageDefaultsStatus } = useUserSettings();

  const quickAdd = useCallback(
    async (e: React.MouseEvent | React.KeyboardEvent) => {
      e.stopPropagation();
      if (pkg.appSource !== 'store' && packageDefaultsStatus === 'loading') {
        toast.info('Package defaults are still loading');
        return;
      }
      setIsLoading(true);
      let unsubscribe: (() => void) | undefined;

      try {
        // Store apps: no manifest fetch needed, add directly
        if (pkg.appSource === 'store') {
          addItem({
            appSource: 'store',
            wingetId: pkg.packageIdentifier || pkg.id,
            displayName: pkg.name,
            publisher: pkg.publisher,
            description: pkg.description,
            version: pkg.version,
            packageIdentifier: pkg.packageIdentifier || pkg.id,
            installExperience: 'user',
            iconPath: pkg.iconPath,
          });

          toast.success(`${pkg.name} added`, {
            description: 'Microsoft Store app',
            action: {
              label: 'Undo',
              onClick: () => {
                const items = useCartStore.getState().items;
                const addedItem = items.find(
                  (item) => item.wingetId === (pkg.packageIdentifier || pkg.id) && item.version === pkg.version
                );
                if (addedItem) {
                  removeItem(addedItem.id);
                }
              },
            },
          });
          return;
        }

        // Win32 apps: fetch manifest and select best installer
        const start = useCartStore.getState().activeScope;
        let scopeInvalidated = false;
        unsubscribe = useCartStore.subscribe((state, previous) => {
          if (state.scope !== previous.scope || state.activeScope !== previous.activeScope) scopeInvalidated = true;
        });
        const response = await fetch(
          `/api/winget/manifest?id=${encodeURIComponent(pkg.id)}&arch=${encodeURIComponent(architecture)}`
        );

        if (!response.ok) {
          throw new Error('Failed to fetch installers');
        }

        const data = await response.json();
        const current = useCartStore.getState();
        if (scopeInvalidated || (start && (current.scope !== start || current.activeScope !== start))) {
          throw new Error('Account changed during selection. Select the app again.');
        }
        const installer = data.recommendedInstaller;

        if (installer) {
          const installScope = resolveApplicationInstallScope(pkg.id, installer.scope);
          const detectionRules = generateDetectionRules({ ...installer, scope: installScope }, pkg.name, pkg.id, pkg.version);
          const processesToClose = getDefaultProcessesToClose(pkg.name, installer.type);

          addItem(withUninstallDetection({
            appSource: 'win32',
            wingetId: pkg.id,
            displayName: pkg.name,
            publisher: pkg.publisher,
            description: pkg.description,
            version: pkg.version,
            architecture: installer.architecture,
            installScope,
            installerType: installer.type,
            nestedInstallerType: installer.nestedInstallerType,
            nestedInstallerPath: installer.nestedInstallerPath,
            manifestDependencies: installer.packageDependencies,
            installerUrl: installer.url,
            installerSha256: installer.sha256,
            installCommand: generateInstallCommand(installer, installScope),
            uninstallCommand: generateUninstallCommand(installer, pkg.name),
            requirementRules: buildCartItemRequirementRules(
              pkg.name,
              installer.type,
              installer.productCode,
              undefined
            ),
            psadtConfig: applyPackageDefaults({
              ...DEFAULT_PSADT_CONFIG,
              processesToClose,
              detectionRules,
            }, packageDefaults),
          }, installer));

          toast.success(`${pkg.name} added`, {
            description: `v${pkg.version} -- ${installer.architecture}`,
            action: {
              label: 'Undo',
              onClick: () => {
                const items = useCartStore.getState().items;
                const addedItem = items.find(
                  (item) => item.wingetId === pkg.id && item.version === pkg.version
                );
                if (addedItem) {
                  removeItem(addedItem.id);
                }
              },
            },
          });
        } else {
          toast.error('No compatible installer found', {
            description: `Could not find a suitable installer for ${pkg.name}`,
          });
        }
      } catch (error) {
        console.error('Error adding to cart:', error);
        toast.error('Failed to add app', {
          description: 'Could not fetch package information. Please try again.',
        });
      } finally {
        unsubscribe?.();
        setIsLoading(false);
      }
    },
    [pkg.id, pkg.name, pkg.publisher, pkg.description, pkg.version, pkg.appSource, pkg.packageIdentifier, pkg.iconPath, architecture, addItem, removeItem, packageDefaults, packageDefaultsStatus]
  );

  return { quickAdd, isLoading: isLoading || (pkg.appSource !== 'store' && packageDefaultsStatus === 'loading') };
}
