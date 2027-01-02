'use client';

import { installerUninstallIdentity } from '@/lib/uninstall-detection';
import { useState, useEffect, useMemo, useDeferredValue, useCallback, useRef } from 'react';
import { useMicrosoftAuth } from '@/hooks/useMicrosoftAuth';
import { useMspOptional } from '@/hooks/useMspOptional';
import { useUserSettings } from '@/components/providers/UserSettingsProvider';
import { useCartStore } from '@/stores/cart-store';
import { resolveApplicationInstallScope } from '@/lib/packaging-adapters';
import { generateDetectionRules, generateInstallCommand, generateUninstallCommand } from '@/lib/detection-rules';
import { buildCartItemRequirementRules } from '@/lib/requirement-rules';
import { DEFAULT_PSADT_CONFIG, getDefaultProcessesToClose } from '@/types/psadt';
import { toast } from '@/hooks/use-toast';
import type {
  UnmanagedApp,
  UnmanagedAppsResponse,
  UnmanagedAppsStats,
  UnmanagedAppsFilters,
  MatchStatus,
  DetectedAppDevicesResponse,
} from '@/types/unmanaged';
import type { ClaimAllModalState, ClaimAllItemStatus } from '@/components/unmanaged';

type ViewMode = 'grid' | 'list';

const defaultFilters: UnmanagedAppsFilters = {
  search: '',
  matchStatus: 'all',
  sortBy: 'deviceCount',
  sortOrder: 'desc',
  showClaimed: true,
};

export interface UseUnmanagedAppsReturn {
  // Data
  apps: UnmanagedApp[];
  filteredApps: UnmanagedApp[];
  statusCounts: { all: number; matched: number; partial: number; unmatched: number };
  computedStats: UnmanagedAppsStats;
  claimableCount: number;
  lastSynced: string | null;
  fromCache: boolean;
  isStale: boolean;
  staleReason: string | null;

  // UI state
  isLoading: boolean;
  isRefreshing: boolean;
  error: string | null;
  filters: UnmanagedAppsFilters;
  permissionError: string | null;
  viewMode: ViewMode;
  claimingAppId: string | null;

  // Modal state
  claimModalApp: UnmanagedApp | null;
  linkModalApp: UnmanagedApp | null;
  claimAllModal: ClaimAllModalState | null;
  deviceListApp: UnmanagedApp | null;

  // Actions
  setFilters: (filters: UnmanagedAppsFilters) => void;
  setViewMode: (mode: ViewMode) => void;
  setClaimModalApp: (app: UnmanagedApp | null) => void;
  setLinkModalApp: (app: UnmanagedApp | null) => void;
  setClaimAllModal: (state: ClaimAllModalState | null) => void;
  setDeviceListApp: (app: UnmanagedApp | null) => void;
  fetchAppDevices: (app: UnmanagedApp) => Promise<DetectedAppDevicesResponse>;
  setPermissionError: (error: string | null) => void;
  handleRefresh: () => Promise<void>;
  handleClaimApp: (app: UnmanagedApp) => Promise<void>;
  handleClaimAll: () => Promise<void>;
  handleLinkPackage: (app: UnmanagedApp, wingetPackageId: string) => Promise<void>;
  processClaimAll: (apps: UnmanagedApp[]) => Promise<void>;
  cancelClaimAll: () => void;
  retryFailedClaims: () => Promise<void>;
  clearFilters: () => void;
}

function isMicrosoftApp(app: UnmanagedApp): boolean {
  const publisherLower = (app.publisher || '').toLowerCase();
  const packageIdLower = (app.matchedPackageId || '').toLowerCase();
  const displayNameLower = app.displayName.toLowerCase();

  return (
    publisherLower.includes('microsoft') ||
    packageIdLower.startsWith('microsoft.') ||
    displayNameLower.startsWith('microsoft ')
  );
}

/** The server refused the claim itself, so the app must not stay in the cart. */
const isClaimRefused = (status: number, code: unknown) => status === 403 || code === 'DEPLOY_ACCESS_UNAVAILABLE';

export function useUnmanagedApps(): UseUnmanagedAppsReturn {
  const { getAccessToken, isAuthenticated } = useMicrosoftAuth();
  const { isMspUser, selectedTenantId } = useMspOptional();
  const addItem = useCartStore((state) => state.addItem);
  const addItemSilent = useCartStore((state) => state.addItemSilent);
  const cartItems = useCartStore((state) => state.items);
  const tokenRef = useRef<string | null>(null);
  const mspHeaders = useMemo<Record<string, string>>(() => {
    const headers: Record<string, string> = {};

    if (isMspUser && selectedTenantId) {
      headers['X-MSP-Tenant-Id'] = selectedTenantId;
    }

    return headers;
  }, [isMspUser, selectedTenantId]);

  // Data state
  const [apps, setApps] = useState<UnmanagedApp[]>([]);
  const [lastSynced, setLastSynced] = useState<string | null>(null);
  const [fromCache, setFromCache] = useState(false);
  const [isStale, setIsStale] = useState(false);
  const [staleReason, setStaleReason] = useState<string | null>(null);

  // UI state
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<UnmanagedAppsFilters>(defaultFilters);
  const [permissionError, setPermissionError] = useState<string | null>(null);
  const { settings: userSettings, setViewMode: persistViewMode } = useUserSettings();
  const [viewMode, setViewModeLocal] = useState<ViewMode>(userSettings.viewMode);
  const setViewMode = useCallback((mode: ViewMode) => {
    setViewModeLocal(mode);
    void persistViewMode(mode);
  }, [persistViewMode]);

  // Modal state
  const [claimModalApp, setClaimModalApp] = useState<UnmanagedApp | null>(null);
  const [linkModalApp, setLinkModalApp] = useState<UnmanagedApp | null>(null);
  const [claimingAppId, setClaimingAppId] = useState<string | null>(null);
  const [claimAllModal, setClaimAllModal] = useState<ClaimAllModalState | null>(null);
  const [deviceListApp, setDeviceListApp] = useState<UnmanagedApp | null>(null);

  // Get current access token
  const getToken = useCallback(async (): Promise<string | null> => {
    const token = await getAccessToken();
    tokenRef.current = token;
    return token;
  }, [getAccessToken]);

  // Fetch unmanaged apps. Returns true on success, false on failure.
  const fetchApps = useCallback(async (forceRefresh = false): Promise<boolean> => {
    setError(null);
    const accessToken = await getToken();
    if (!accessToken) {
      setError('Authentication failed. Please sign in again.');
      return false;
    }

    try {
      const url = `/api/intune/unmanaged-apps${forceRefresh ? '?refresh=true' : ''}`;
      // Hard client-side timeout: the route bounds its own scan, but if the
      // request itself stalls the page must not spin forever.
      const response = await fetch(url, {
        signal: AbortSignal.timeout(120_000),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          ...mspHeaders,
        },
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));

        if (response.status === 403 && errorData.permissionRequired) {
          setPermissionError(errorData.permissionRequired);
          return false;
        }

        throw new Error(errorData.error || 'Failed to fetch unmanaged apps');
      }

      setPermissionError(null);
      const data: UnmanagedAppsResponse = await response.json();
      setApps(data.apps);
      setLastSynced(data.lastSynced);
      setFromCache(data.fromCache);
      setIsStale(data.stale === true);
      setStaleReason(data.stale === true ? data.staleReason ?? null : null);
      return true;
    } catch (err) {
      console.error('Error fetching unmanaged apps:', err);
      const timedOut =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      const message = timedOut
        ? 'The request took too long to respond. Your tenant may be throttled by Microsoft Graph - wait a minute and try again.'
        : err instanceof Error
          ? err.message
          : 'Failed to fetch unmanaged apps';
      setError(message);
      return false;
    }
  }, [getToken, mspHeaders]);

  // Initial load — fires once per tenant when authentication is ready.
  // fetchApps identity changes (due to mspHeaders/getToken recreations) must
  // NOT re-trigger the load; the ref ensures a single execution per tenant.
  const loadedForTenantRef = useRef<string | null>(null);
  const fetchAppsRef = useRef(fetchApps);
  fetchAppsRef.current = fetchApps;
  const tenantKey = isMspUser ? (selectedTenantId ?? 'self') : 'self';

  useEffect(() => {
    if (!isAuthenticated || loadedForTenantRef.current === tenantKey) return;
    loadedForTenantRef.current = tenantKey;

    const load = async () => {
      setIsLoading(true);
      await fetchAppsRef.current();
      setIsLoading(false);
    };
    load();
  }, [isAuthenticated, tenantKey]);

  // Refresh handler
  const handleRefresh = useCallback(async () => {
    setIsRefreshing(true);
    const success = await fetchApps(true);
    setIsRefreshing(false);
    if (success) {
      toast({
        title: 'Refreshed',
        description: 'Unmanaged apps list has been updated',
      });
    }
  }, [fetchApps]);

  // Fetch the devices a discovered app is installed on (device count drill-down).
  // Resolves the complete deduplicated device list across all detected versions.
  const fetchAppDevices = useCallback(
    async (app: UnmanagedApp): Promise<DetectedAppDevicesResponse> => {
      const accessToken = await getToken();
      if (!accessToken) {
        throw new Error('Authentication failed. Please sign in again.');
      }
      let response: Response;
      try {
        // The route bounds its Graph fan-out to ~40s; this timeout only covers
        // a stalled request so the modal never spins forever.
        response = await fetch(
          `/api/intune/detected-app-devices?appId=${encodeURIComponent(app.discoveredAppId)}`,
          {
            signal: AbortSignal.timeout(60_000),
            headers: {
              Authorization: `Bearer ${accessToken}`,
              ...mspHeaders,
            },
          }
        );
      } catch (err) {
        if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
          throw new Error('The device list request timed out. Please try again in a moment.');
        }
        throw err;
      }
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error || 'Failed to load devices');
      }
      return response.json();
    },
    [getToken, mspHeaders]
  );

  // Cart winget IDs for quick lookup
  const cartWingetIds = useMemo(() => {
    return new Set(cartItems.map(item => item.wingetId));
  }, [cartItems]);

  // Non-Microsoft apps (base filtering + dedup by discoveredAppId)
  const nonMicrosoftApps = useMemo(() => {
    const seen = new Set<string>();
    return apps.filter(app => {
      if (seen.has(app.discoveredAppId)) return false;
      seen.add(app.discoveredAppId);
      return !isMicrosoftApp(app);
    });
  }, [apps]);

  const sortedApps = useMemo(() => {
    return [...nonMicrosoftApps].sort((a, b) => {
      let comparison = 0;
      switch (filters.sortBy) {
        case 'name':
          comparison = a.displayName.localeCompare(b.displayName);
          break;
        case 'deviceCount':
          comparison = a.deviceCount - b.deviceCount;
          break;
        case 'publisher':
          comparison = (a.publisher || '').localeCompare(b.publisher || '');
          break;
        case 'matchStatus': {
          const statusOrder = { matched: 0, partial: 1, unmatched: 2, pending: 3 };
          comparison = statusOrder[a.matchStatus] - statusOrder[b.matchStatus];
          break;
        }
      }
      return filters.sortOrder === 'desc' ? -comparison : comparison;
    });

  }, [nonMicrosoftApps, filters.sortBy, filters.sortOrder]);
  const indexedApps = useMemo(() => sortedApps.map(app => ({
    app, search: [app.displayName, app.publisher, app.matchedPackageId].join(' ').toLowerCase(),
  })), [sortedApps]);
  const deferredSearch = useDeferredValue(filters.search);
  const filteredApps = useMemo(() => {
    const needle = deferredSearch.trim().toLowerCase();
    return indexedApps.filter(({ app, search }) =>
      (!needle || search.includes(needle)) &&
      (filters.matchStatus === 'all' || app.matchStatus === filters.matchStatus) &&
      (filters.showClaimed || !(app.isClaimed || (!!app.matchedPackageId && cartWingetIds.has(app.matchedPackageId))))
    ).map(({ app }) => ({
      ...app,
      inCart: !!app.matchedPackageId && cartWingetIds.has(app.matchedPackageId),
      isClaimed: app.isClaimed || (!!app.matchedPackageId && cartWingetIds.has(app.matchedPackageId)),
    }));
  }, [indexedApps, deferredSearch, filters.matchStatus, filters.showClaimed, cartWingetIds]);

  // Status counts
  const statusCounts = useMemo(() => {
    return {
      all: nonMicrosoftApps.length,
      matched: nonMicrosoftApps.filter(a => a.matchStatus === 'matched').length,
      partial: nonMicrosoftApps.filter(a => a.matchStatus === 'partial').length,
      unmatched: nonMicrosoftApps.filter(a => a.matchStatus === 'unmatched').length,
    };
  }, [nonMicrosoftApps]);

  // Computed stats
  const computedStats = useMemo((): UnmanagedAppsStats => {
    const appsWithClaimSync = nonMicrosoftApps.map(app => ({
      ...app,
      inCart: !!app.matchedPackageId && cartWingetIds.has(app.matchedPackageId),
      isClaimed: app.isClaimed || (!!app.matchedPackageId && cartWingetIds.has(app.matchedPackageId)),
    }));

    return {
      total: appsWithClaimSync.length,
      matched: appsWithClaimSync.filter(a => a.matchStatus === 'matched').length,
      partial: appsWithClaimSync.filter(a => a.matchStatus === 'partial').length,
      unmatched: appsWithClaimSync.filter(a => a.matchStatus === 'unmatched').length,
      claimed: appsWithClaimSync.filter(a => a.isClaimed).length,
      totalDevices: appsWithClaimSync.reduce((sum, a) => sum + (a.deviceCount || 0), 0),
    };
  }, [nonMicrosoftApps, cartWingetIds]);

  // Claimable count (matched, not claimed, has packageId)
  const claimableCount = useMemo(() => {
    return filteredApps.filter(
      (app) => app.matchStatus === 'matched' && !app.isClaimed && app.matchedPackageId
    ).length;
  }, [filteredApps]);

  // Claim app handler
  const handleClaimApp = useCallback(async (app: UnmanagedApp) => {
    if (app.claimStatus === 'deploying' || app.claimStatus === 'deployed') return;
    const accessToken = await getToken();
    if (!accessToken || !app.matchedPackageId) return;

    setClaimingAppId(app.discoveredAppId);

    try {
      const manifestResponse = await fetch(
        `/api/winget/manifest?id=${encodeURIComponent(app.matchedPackageId)}&arch=x64`
      );

      if (!manifestResponse.ok) {
        if (manifestResponse.status === 403) {
          throw new Error('Permission denied. Check your access permissions.');
        } else if (manifestResponse.status >= 500) {
          throw new Error('Server error. Please try again later.');
        }
        throw new Error('Failed to fetch package manifest');
      }

      const { recommendedInstaller, manifest } = await manifestResponse.json();

      if (!recommendedInstaller) {
        throw new Error('No compatible installer found for this package');
      }

      const installScope = resolveApplicationInstallScope(app.matchedPackageId, recommendedInstaller.scope);
      const detectionRules = generateDetectionRules(
        { ...recommendedInstaller, scope: installScope },
        manifest?.name || app.displayName,
        app.matchedPackageId,
        manifest?.version || app.version || ''
      );

      const processesToClose = getDefaultProcessesToClose(
        manifest?.name || app.displayName,
        recommendedInstaller.type
      );

      let addedCartItem: (typeof cartItems)[number] | undefined;
      if (!useCartStore.getState().isInCart(app.matchedPackageId, manifest?.version || app.version || '', recommendedInstaller.architecture, installScope)) {
        addItem({
          appSource: 'win32',
          wingetId: app.matchedPackageId,
          displayName: manifest?.name || app.displayName,
          publisher: manifest?.publisher || app.publisher || '',
          version: manifest?.version || app.version || '',
          architecture: recommendedInstaller.architecture,
          installScope,
          uninstallIdentity: installerUninstallIdentity(recommendedInstaller),
          installerType: recommendedInstaller.type,
          nestedInstallerType: recommendedInstaller.nestedInstallerType,
          nestedInstallerPath: recommendedInstaller.nestedInstallerPath,
          manifestDependencies: recommendedInstaller.packageDependencies,
          installerUrl: recommendedInstaller.url,
          installerSha256: recommendedInstaller.sha256,
          installCommand: generateInstallCommand(recommendedInstaller, installScope),
          uninstallCommand: generateUninstallCommand(
            recommendedInstaller,
            manifest?.name || app.displayName
          ),
          detectionRules,
          requirementRules: buildCartItemRequirementRules(
            manifest?.name || app.displayName,
            recommendedInstaller.type,
            recommendedInstaller.productCode,
            undefined
          ),
          psadtConfig: {
            ...DEFAULT_PSADT_CONFIG,
            processesToClose,
            detectionRules,
          },
        });
        addedCartItem = useCartStore.getState().items.at(-1);
      }

      const claimResponse = await fetch('/api/intune/claim', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          ...mspHeaders,
        },
        body: JSON.stringify({
          discoveredAppId: app.discoveredAppId,
          discoveredAppName: app.displayName,
          wingetPackageId: app.matchedPackageId,
          deviceCount: app.deviceCount,
        }),
      });

      if (!claimResponse.ok) {
        const errorData = await claimResponse.json().catch(() => ({}));
        if (claimResponse.status === 409) {
          const cart = useCartStore.getState();
          if (addedCartItem && cart.items.includes(addedCartItem)) cart.removeItem(addedCartItem.id);
          await fetchApps();
          throw new Error(errorData.error || 'This app is already deploying or deployed.');
        }
        if (isClaimRefused(claimResponse.status, errorData.code)) {
          const cart = useCartStore.getState();
          if (addedCartItem && cart.items.includes(addedCartItem)) cart.removeItem(addedCartItem.id);
          throw new Error(errorData.message || errorData.error || 'Permission denied. You may not have access to claim apps.');
        } else if (claimResponse.status >= 500) {
          throw new Error('Server error while recording claim. The app was added to your cart.');
        }
        throw new Error(errorData.error || 'Failed to record claim');
      }

      setApps((prev) =>
        prev.map((a) =>
          a.discoveredAppId === app.discoveredAppId
            ? { ...a, isClaimed: true, claimStatus: 'pending' }
            : a
        )
      );

      // Only close modal on success
      setClaimModalApp(null);
    } catch (error) {
      console.error('Error claiming app:', error);
      // Re-throw so the modal can display the error inline
      throw error;
    } finally {
      setClaimingAppId(null);
    }
  }, [getToken, addItem, mspHeaders, fetchApps]);

  // Claim single app (used by handleClaimAll)
  const claimSingleApp = useCallback(async (
    app: UnmanagedApp,
    accessToken: string
  ): Promise<{ app: UnmanagedApp; success: boolean; refusal?: string }> => {
    try {
      const manifestResponse = await fetch(
        `/api/winget/manifest?id=${encodeURIComponent(app.matchedPackageId!)}&arch=x64`
      );

      if (!manifestResponse.ok) {
        return { app, success: false };
      }

      const { recommendedInstaller, manifest } = await manifestResponse.json();

      if (!recommendedInstaller) {
        return { app, success: false };
      }

      const installScope = resolveApplicationInstallScope(app.matchedPackageId!, recommendedInstaller.scope);
      const detectionRules = generateDetectionRules(
        { ...recommendedInstaller, scope: installScope },
        manifest?.name || app.displayName,
        app.matchedPackageId!,
        manifest?.version || app.version || ''
      );

      const processesToClose = getDefaultProcessesToClose(
        manifest?.name || app.displayName,
        recommendedInstaller.type
      );

      let addedCartItem: (typeof cartItems)[number] | undefined;
      if (!useCartStore.getState().isInCart(app.matchedPackageId!, manifest?.version || app.version || '', recommendedInstaller.architecture, installScope)) {
        addItemSilent({
          appSource: 'win32',
          wingetId: app.matchedPackageId!,
          displayName: manifest?.name || app.displayName,
          publisher: manifest?.publisher || app.publisher || '',
          version: manifest?.version || app.version || '',
          architecture: recommendedInstaller.architecture,
          installScope,
          uninstallIdentity: installerUninstallIdentity(recommendedInstaller),
          installerType: recommendedInstaller.type,
          nestedInstallerType: recommendedInstaller.nestedInstallerType,
          nestedInstallerPath: recommendedInstaller.nestedInstallerPath,
          manifestDependencies: recommendedInstaller.packageDependencies,
          installerUrl: recommendedInstaller.url,
          installerSha256: recommendedInstaller.sha256,
          installCommand: generateInstallCommand(recommendedInstaller, installScope),
          uninstallCommand: generateUninstallCommand(
            recommendedInstaller,
            manifest?.name || app.displayName
          ),
          detectionRules,
          psadtConfig: {
            ...DEFAULT_PSADT_CONFIG,
            processesToClose,
            detectionRules,
          },
        });
        addedCartItem = useCartStore.getState().items.at(-1);
      }

      const claimResponse = await fetch('/api/intune/claim', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          ...mspHeaders,
        },
        body: JSON.stringify({
          discoveredAppId: app.discoveredAppId,
          discoveredAppName: app.displayName,
          wingetPackageId: app.matchedPackageId,
          deviceCount: app.deviceCount,
        }),
      });

      if (!claimResponse.ok) {
        const errorData = await claimResponse.json().catch(() => ({}));
        if (isClaimRefused(claimResponse.status, errorData.code)) {
          const cart = useCartStore.getState();
          if (addedCartItem && cart.items.includes(addedCartItem)) cart.removeItem(addedCartItem.id);
          return { app, success: false, refusal: errorData.message || errorData.error || 'You may not have access to claim apps.' };
        }
        if (claimResponse.status === 409) {
          const cart = useCartStore.getState();
          if (addedCartItem && cart.items.includes(addedCartItem)) cart.removeItem(addedCartItem.id);
          await fetchApps();
          toast({ title: 'App claim changed', description: errorData.error || 'This app is already deploying or deployed.', variant: 'destructive' });
        }
        return { app, success: false };
      }

      return { app, success: true };
    } catch (error) {
      console.error(`Error claiming app ${app.displayName}:`, error);
      return { app, success: false };
    }
  }, [addItemSilent, mspHeaders, fetchApps]);

  // Claim All cancellation ref
  const claimAllCancelledRef = useRef(false);

  // Process claim all (called after confirmation)
  const processClaimAll = useCallback(async (appsToProcess: UnmanagedApp[]) => {
    const accessToken = await getToken();
    if (!accessToken) return;

    claimAllCancelledRef.current = false;

    // Merge new pending items with any existing results (preserves previous successes on retry)
    setClaimAllModal((prev) => {
      if (!prev) return null;
      const mergedResults = new Map(prev.results);
      appsToProcess.forEach((a) => mergedResults.set(a.discoveredAppId, 'pending'));
      return { ...prev, phase: 'processing', results: mergedResults };
    });

    const BATCH_SIZE = 5;
    const successfulAppIds: string[] = [];
    let refusalShown = false;

    for (let i = 0; i < appsToProcess.length; i += BATCH_SIZE) {
      if (claimAllCancelledRef.current) {
        // Mark remaining unprocessed apps as 'failed' so they appear in "Retry Failed"
        setClaimAllModal((prev) => {
          if (!prev) return null;
          const updatedResults = new Map(prev.results);
          for (let j = i; j < appsToProcess.length; j++) {
            const appId = appsToProcess[j].discoveredAppId;
            if (updatedResults.get(appId) === 'pending') {
              updatedResults.set(appId, 'failed');
            }
          }
          return { ...prev, results: updatedResults, isComplete: true };
        });

        // Still update apps that succeeded before cancellation
        if (successfulAppIds.length > 0) {
          setApps((prev) =>
            prev.map((a) =>
              successfulAppIds.includes(a.discoveredAppId)
                ? { ...a, isClaimed: true, claimStatus: 'pending' }
                : a
            )
          );
        }
        return;
      }

      const batch = appsToProcess.slice(i, i + BATCH_SIZE);

      const results = await Promise.allSettled(
        batch.map((app) => claimSingleApp(app, accessToken))
      );

      // The reason is the same for every app, so it is shown once.
      const refused = results.find((result) => result.status === 'fulfilled' && result.value.refusal);
      if (!refusalShown && refused?.status === 'fulfilled') {
        refusalShown = true;
        toast({ title: 'Apps were not claimed', description: refused.value.refusal, variant: 'destructive' });
      }

      setClaimAllModal((prev) => {
        if (!prev) return null;
        const updatedResults = new Map(prev.results);
        results.forEach((result, idx) => {
          const appId = batch[idx].discoveredAppId;
          if (result.status === 'fulfilled' && result.value.success) {
            updatedResults.set(appId, 'success');
            successfulAppIds.push(appId);
          } else {
            updatedResults.set(appId, 'failed');
          }
        });
        return { ...prev, results: updatedResults };
      });
    }

    setApps((prev) =>
      prev.map((a) =>
        successfulAppIds.includes(a.discoveredAppId)
          ? { ...a, isClaimed: true, claimStatus: 'pending' }
          : a
      )
    );

    setClaimAllModal((prev) => (prev ? { ...prev, isComplete: true } : null));
  }, [getToken, claimSingleApp]);

  // Cancel claim all - sets the ref so processClaimAll stops on next batch
  const cancelClaimAll = useCallback(() => {
    claimAllCancelledRef.current = true;
    // processClaimAll checks this ref at the top of each batch loop iteration
    // and will mark remaining pending items as 'failed' + set isComplete: true
  }, []);

  // Ref to hold latest claimAllModal for retryFailedClaims (avoids stale closure)
  const claimAllModalRef = useRef(claimAllModal);
  claimAllModalRef.current = claimAllModal;

  // Retry failed claims
  const retryFailedClaims = useCallback(async () => {
    const currentModal = claimAllModalRef.current;
    if (!currentModal) return;

    const failedApps = currentModal.apps.filter(
      (app) => currentModal.results.get(app.discoveredAppId) === 'failed'
    );

    if (failedApps.length === 0) return;

    setClaimAllModal((prev) =>
      prev ? { ...prev, isComplete: false } : null
    );

    await processClaimAll(failedApps);
  }, [processClaimAll]);

  // Claim all matched apps handler - opens confirmation first
  const handleClaimAll = useCallback(async () => {
    const claimableApps = filteredApps.filter(
      (app) => app.matchStatus === 'matched' && !app.isClaimed && app.matchedPackageId
    );

    if (claimableApps.length === 0) {
      toast({
        title: 'No apps to claim',
        description: 'All matched apps have already been claimed',
      });
      return;
    }

    // Open modal in confirmation phase
    setClaimAllModal({
      isOpen: true,
      phase: 'confirm',
      apps: claimableApps,
      results: new Map(),
      isComplete: false,
    });
  }, [filteredApps]);

  // Link package handler
  const handleLinkPackage = useCallback(async (app: UnmanagedApp, wingetPackageId: string) => {
    const accessToken = await getToken();
    if (!accessToken) return;

    try {
      const response = await fetch('/api/mappings', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          ...mspHeaders,
        },
        body: JSON.stringify({
          discoveredAppName: app.displayName,
          discoveredPublisher: app.publisher,
          wingetPackageId,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.message || errorData.error || 'Failed to create mapping');
      }

      const responseData = await response.json();
      if (responseData.cacheWarning) {
        console.warn('Cache update warning:', responseData.cacheWarning);
      }

      setApps((prev) =>
        prev.map((a) =>
          a.discoveredAppId === app.discoveredAppId
            ? {
                ...a,
                matchStatus: 'matched' as MatchStatus,
                matchedPackageId: wingetPackageId,
                matchConfidence: 1.0,
              }
            : a
        )
      );

      toast({
        title: 'Package linked',
        description: `${app.displayName} has been linked to ${wingetPackageId}`,
      });
    } catch (error) {
      console.error('Error linking package:', error);
      toast({
        title: 'Error',
        description: error instanceof Error ? error.message : 'Failed to link package',
        variant: 'destructive',
      });
      throw error;
    }
  }, [getToken, mspHeaders]);

  const clearFilters = useCallback(() => {
    setFilters(defaultFilters);
  }, []);

  return {
    apps,
    filteredApps,
    statusCounts,
    computedStats,
    claimableCount,
    lastSynced,
    fromCache,
    isStale,
    staleReason,
    isLoading,
    isRefreshing,
    error,
    filters,
    permissionError,
    viewMode,
    claimingAppId,
    claimModalApp,
    linkModalApp,
    claimAllModal,
    deviceListApp,
    setFilters,
    setViewMode,
    setClaimModalApp,
    setLinkModalApp,
    setClaimAllModal,
    setDeviceListApp,
    fetchAppDevices,
    setPermissionError,
    handleRefresh,
    handleClaimApp,
    handleClaimAll,
    handleLinkPackage,
    processClaimAll,
    cancelClaimAll,
    retryFailedClaims,
    clearFilters,
  };
}
