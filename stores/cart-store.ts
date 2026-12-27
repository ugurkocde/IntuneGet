/**
 * Cart Store
 * Zustand store for managing the upload cart
 */

import { installerUninstallIdentity } from '@/lib/uninstall-detection';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { CartItem, Win32CartItem, StoreCartItem, NewCartItem } from '@/types/upload';
import { isStoreCartItem, isWin32CartItem } from '@/types/upload';
import type { DetectionRule } from '@/types/intune';
import type { NormalizedInstaller, WingetScope } from '@/types/winget';
import type { PSADTConfig } from '@/types/psadt';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import { generateRegistryMarkerDetectionRules } from '@/lib/detection-rules';

interface CartState {
  items: CartItem[];
  scope: string | null;
  activeScope: string | null;
  isOpen: boolean;
  autoOpenOnAdd: boolean;
}

interface CartActions {
  syncScope: (scope: string | null) => void;
  resetForSignOut: () => void;
  addItem: (item: NewCartItem) => void;
  addItemSilent: (item: NewCartItem) => void;
  setAutoOpenOnAdd: (enabled: boolean) => void;
  setAutoOpenOnAddFromServer: (enabled: boolean) => void;
  removeItem: (id: string) => void;
  updateItem: (id: string, updates: Partial<CartItem>) => void;
  clearCart: () => void;
  toggleCart: () => void;
  openCart: () => void;
  closeCart: () => void;
  isInCart: (
    wingetId: string,
    version: string,
    architecture?: string,
    scopeOrExperience?: string,
    excludeItemId?: string,
  ) => boolean;
  getItemCount: () => number;
}

type CartStore = CartState & CartActions;
const EMPTY_ITEMS: CartItem[] = [];
export const selectScopedItems = (state: CartState): CartItem[] =>
  state.scope !== null && state.scope === state.activeScope ? state.items : EMPTY_ITEMS;

// The catalog may generate the marker from the manifest scope before the user
// selects a different scope. Match the exact previous marker in either hive.
export function updateCartMarkerRules(
  previous: Win32CartItem,
  scope: WingetScope,
  markerPath: string | undefined,
  rules: DetectionRule[] = previous.detectionRules,
): DetectionRule[] {
  const { wingetId, version, installScope, psadtConfig } = previous;
  if (scope === installScope && markerPath === psadtConfig.registryMarkerPath) return rules;
  const [machine] = generateRegistryMarkerDetectionRules(wingetId, version, 'machine', psadtConfig.registryMarkerPath);
  const [user] = generateRegistryMarkerDetectionRules(wingetId, version, 'user', psadtConfig.registryMarkerPath);
  if (machine.type !== 'registry' || user.type !== 'registry') return rules;
  const paths = [machine.keyPath.toUpperCase(), user.keyPath.toUpperCase()];
  const replacement = generateRegistryMarkerDetectionRules(wingetId, version, scope, markerPath);
  let replaced = false;
  return rules.flatMap(rule => {
    if (
      rule.type !== 'registry' ||
      !paths.includes(rule.keyPath?.toUpperCase()) ||
      rule.valueName?.toUpperCase() !== 'VERSION' ||
      rule.detectionType !== machine.detectionType ||
      rule.operator !== machine.operator ||
      rule.detectionValue !== machine.detectionValue ||
      rule.check32BitOn64System !== machine.check32BitOn64System
    ) return [rule];
    if (replaced) return [];
    replaced = true;
    return replacement;
  });
}

function applyRegistryMarkerPath(item: Win32CartItem, previous: Win32CartItem): Win32CartItem {
  const rewriteRules = (rules: DetectionRule[]) =>
    updateCartMarkerRules(previous, item.installScope, item.psadtConfig.registryMarkerPath, rules);
  return {
    ...item,
    detectionRules: rewriteRules(item.detectionRules),
    psadtConfig: {
      ...item.psadtConfig,
      detectionRules: rewriteRules(item.psadtConfig.detectionRules),
    },
  };
}

function generateCartItemId(item: NewCartItem): string {
  if ('appSource' in item && item.appSource === 'store') {
    const store = item as Omit<StoreCartItem, 'id' | 'addedAt'>;
    return `store-${store.wingetId}-${store.version}-${store.installExperience}-${Date.now()}`;
  }
  const win32 = item as Omit<Win32CartItem, 'id' | 'addedAt'>;
  return `${win32.wingetId}-${win32.version}-${win32.architecture || 'neutral'}-${win32.installScope}-${Date.now()}`;
}

export const useCartStore = create<CartStore>()(
  persist(
    (set, get) => ({
      items: [],
      scope: null,
      activeScope: null,
      isOpen: false,
      autoOpenOnAdd: true,

      syncScope: (active) => {
        const state = get();
        if (active === null) {
          if (state.activeScope !== null) set({ activeScope: null });
        } else if (active !== state.scope) {
          set({ items: [], scope: active, activeScope: active, isOpen: false });
        } else if (state.activeScope !== active) {
          set({ activeScope: active });
        }
      },
      resetForSignOut: () => set({ items: [], scope: null, activeScope: null, isOpen: false }),

      addItem: (item) => {
        const id = generateCartItemId(item);
        const shouldOpenCart = get().autoOpenOnAdd;
        set((state) => ({
          items: [
            ...state.items,
            {
              ...item,
              id,
              addedAt: new Date().toISOString(),
            } as CartItem,
          ],
          isOpen: shouldOpenCart,
        }));
      },

      addItemSilent: (item) => {
        const id = generateCartItemId(item);
        set((state) => ({
          items: [
            ...state.items,
            {
              ...item,
              id,
              addedAt: new Date().toISOString(),
            } as CartItem,
          ],
          // Don't open cart - used for bulk operations
        }));
      },

      removeItem: (id) => {
        set((state) => ({
          items: state.items.filter((item) => item.id !== id),
        }));
      },

      setAutoOpenOnAdd: (enabled) => {
        set({ autoOpenOnAdd: enabled });
      },
      setAutoOpenOnAddFromServer: (enabled) => {
        set({ autoOpenOnAdd: enabled });
      },

      updateItem: (id, updates) => {
        set((state) => ({
          items: state.items.map((item) => {
            if (item.id !== id) return item;
            const merged = { ...item, ...updates } as CartItem;
            // Editable detection saves already supply the final rules in both locations.
            if (
              isWin32CartItem(item) && isWin32CartItem(merged) &&
              !('detectionRules' in updates) && !merged.psadtConfig.customDetection &&
              (item.installScope !== merged.installScope ||
                item.psadtConfig.registryMarkerPath !== merged.psadtConfig.registryMarkerPath)
            ) {
              return applyRegistryMarkerPath(merged, item);
            }
            return merged;
          }),
        }));
      },

      clearCart: () => {
        set({ items: [] });
      },

      toggleCart: () => {
        set((state) => ({ isOpen: !state.isOpen }));
      },

      openCart: () => {
        set({ isOpen: true });
      },

      closeCart: () => {
        set({ isOpen: false });
      },

      isInCart: (wingetId, version, architecture, scopeOrExperience, excludeItemId) => {
        return get().items.some((item) => {
          if (item.id === excludeItemId) return false;
          if (item.wingetId !== wingetId || item.version !== version) return false;
          if (isStoreCartItem(item)) {
            // Store items distinguish by installExperience (user vs system)
            if (!scopeOrExperience) return true;
            return item.installExperience === scopeOrExperience;
          }
          if (isWin32CartItem(item)) {
            // Win32 items distinguish by architecture AND installScope
            if (architecture && item.architecture !== architecture) return false;
            if (scopeOrExperience && item.installScope !== scopeOrExperience) return false;
            return true;
          }
          return true;
        });
      },

      getItemCount: () => {
        return get().items.length;
      },
    }),
    {
      name: 'intuneget-cart',
      version: 2,
      partialize: (state) => ({
        items: state.items,
        scope: state.scope,
        autoOpenOnAdd: state.autoOpenOnAdd,
      }),
      migrate: (persistedState: unknown) => {
        const state = persistedState as { autoOpenOnAdd?: boolean };
        return { items: [], scope: null, autoOpenOnAdd: state?.autoOpenOnAdd ?? true };
      },
    }
  )
);

// Helper function to create a Win32 cart item from package and installer data
export function createCartItem(
  wingetId: string,
  displayName: string,
  publisher: string,
  version: string,
  installer: NormalizedInstaller,
  installScope: WingetScope = 'machine',
  psadtConfig?: Partial<PSADTConfig>
): Omit<Win32CartItem, 'id' | 'addedAt'> {
  // Import detection rule generator
  const { generateDetectionRules, generateInstallCommand, generateUninstallCommand } = require('@/lib/detection-rules');

  // Pass wingetId and version for registry marker detection (most reliable for EXE installers)
  // A custom marker root from the provided psadtConfig is honored at generation time
  const detectionRules = generateDetectionRules(
    installer,
    displayName,
    wingetId,
    version,
    psadtConfig?.registryMarkerPath
  );

  return {
    appSource: 'win32',
    wingetId,
    displayName,
    publisher,
    version,
    architecture: installer.architecture,
    installScope,
    uninstallIdentity: installerUninstallIdentity(installer),
    installerType: installer.type,
    nestedInstallerType: installer.nestedInstallerType,
    nestedInstallerPath: installer.nestedInstallerPath,
    installerUrl: installer.url,
    installerSha256: installer.sha256,
    installerSuccessCodes: installer.installerSuccessCodes,
    installCommand: generateInstallCommand(installer, installScope),
    uninstallCommand: generateUninstallCommand(installer, displayName),
    detectionRules,
    psadtConfig: {
      ...DEFAULT_PSADT_CONFIG,
      detectionRules,
      ...psadtConfig,
    },
  };
}

// Helper function to create a Store cart item
export function createStoreCartItem(
  packageIdentifier: string,
  displayName: string,
  publisher: string,
  version: string,
  installExperience: 'user' | 'system' = 'user',
  options?: {
    description?: string;
    iconPath?: string;
  }
): Omit<StoreCartItem, 'id' | 'addedAt'> {
  return {
    appSource: 'store',
    wingetId: packageIdentifier, // Use store ID as the wingetId for consistency
    displayName,
    publisher,
    version,
    packageIdentifier,
    installExperience,
    description: options?.description,
    iconPath: options?.iconPath,
  };
}
