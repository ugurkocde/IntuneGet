'use client';

import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import {
  X,
  ShoppingCart,
  Trash2,
  Upload,
  ChevronRight,
  AlertCircle,
  Loader2,
  Shield,
  Settings,
  RefreshCw,
  ShieldAlert,
  Clock,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { AppIcon } from '@/components/AppIcon';
import { useCartStore, selectScopedItems } from '@/stores/cart-store';
import { describeDeploymentFailure } from '@/lib/deployment-failure-message';
import { isStoreDeployErrorCode } from '@/lib/store-deploy-recovery';
import dynamic from 'next/dynamic';
const CartItemConfig = dynamic(() => import('@/components/CartItemConfig').then(m => m.CartItemConfig));
const PackageConfig = dynamic(() => import('@/components/PackageConfig').then(m => m.PackageConfig));
import { mixesUpdateOnly, splitAssignments } from '@/lib/split-app';
import type { CartItem, StoreCartItem, Win32CartItem } from '@/types/upload';
import type { ManifestResponse } from '@/hooks/use-packages';
import { isStoreCartItem, isWin32CartItem } from '@/types/upload';
import { useMicrosoftAuth } from '@/hooks/useMicrosoftAuth';
import { usePermissionStatus } from '@/hooks/usePermissionStatus';
import { useMspOptional } from '@/hooks/useMspOptional';
import { PermissionStatusIndicator } from '@/components/PermissionStatusIndicator';
import {
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogAction,
  AlertDialogCancel,
} from '@/components/ui/alert-dialog';
import { toast } from 'sonner';
import { useQaStatuses } from '@/hooks/use-qa';
const QaDetailsDialog = dynamic(() => import('@/components/qa/QaDetailsDialog').then(m => m.QaDetailsDialog));
import type { QaStatus } from '@/types/qa';
import { useCuratedSettings } from '@/hooks/use-curated-settings';
import { CuratedSettingsNotice } from '@/components/CuratedSettingsNotice';

interface PackagingJob {
  id: string;
  winget_id: string;
  display_name: string;
  status: string;
  github_run_url?: string;
  variant?: 'standard' | 'companion';
  package_config?: { id?: string; updateOnlyCompanion?: boolean };
}

interface PackageApiResponse {
  success: boolean;
  jobs?: PackagingJob[];
  /** A cart id distinguishes variants of the same package in one batch. */
  errors?: { wingetId: string; itemId?: string; error: string; code?: string; jobId?: string }[];
  message?: string;
}

const STORE_MAY_EXIST_NOTICE = 'This Microsoft Store app may already exist in Intune. Check it in Deployments, then remove it from the cart.';

interface DeploymentError {
  code?: string;
  packageId?: string;
  title: string;
  message: string;
  retryable: boolean;
  blockedBeforeDispatch?: boolean;
  startedCount?: number;
  packageName?: string;
  packageVersion?: string;
}

interface PackageApiErrorResponse {
  error?: string;
  message?: string;
  code?: string;
  retryable?: boolean;
  package?: {
    wingetId?: string;
    displayName?: string;
    version?: string;
  };
}

function hasQaNotice(item: CartItem, status: QaStatus | null | undefined): boolean {
  return Boolean(
    status &&
      isWin32CartItem(item) &&
      (status.deploymentBlocked || (status.outcome === 'Failed' && !item.qaOverride)) &&
      (!item.installerSha256 || item.installerSha256.toUpperCase() === status.installerSha256?.toUpperCase()) &&
      status.testedVersion === item.version &&
      status.architecture.toLowerCase() === item.architecture.toLowerCase()
  );
}

export function UploadCart() {
  const router = useRouter();
  const items = useCartStore(selectScopedItems);
  const activeScope = useCartStore(state => state.activeScope);
  const isOpen = useCartStore((state) => state.isOpen);
  const toggleCart = useCartStore((state) => state.toggleCart);
  const closeCart = useCartStore((state) => state.closeCart);
  const removeItem = useCartStore((state) => state.removeItem);
  const updateItem = useCartStore((state) => state.updateItem);
  const clearCart = useCartStore((state) => state.clearCart);
  const [isDeploying, setIsDeploying] = useState(false);
  const deploymentInFlight = useRef(false);
  const [itemFailures, setItemFailures] = useState<Record<string, string>>({});
  const [showLargeDeployConfirm, setShowLargeDeployConfirm] = useState(false);
  const [error, setError] = useState<DeploymentError | null>(null);
  // Store items whose deployment failed after Intune may have created the app. They are never sent again.
  // The block lives on the persisted cart item, so a reload keeps it and each item keeps its own job link.
  // A pending block (written just before a request is sent) is hidden while that request runs here,
  // and shown once the outcome stayed unknown, including after a reload.
  const isStoreBlocked = (item: CartItem): item is StoreCartItem =>
    isStoreCartItem(item) && Boolean(item.storeBlock) && !(isDeploying && item.storeBlock?.pending);
  const blockedStoreItems = items.filter(isStoreBlocked);
  const hasBlockedStoreItem = blockedStoreItems.length > 0;
  const [editingItem, setEditingItem] = useState<CartItem | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [recovery, setRecovery] = useState<{ item: Win32CartItem; manifest: ManifestResponse } | null>(null);
  const blockedItem = error?.packageId
    ? items.find((item) => item.wingetId === error.packageId && (!error.packageVersion || item.version === error.packageVersion))
    : undefined;
  const needsVersionReview = error?.code === 'MANIFEST_UNAVAILABLE' && !!blockedItem;
  const [qaDetailsTarget, setQaDetailsTarget] = useState<{ wingetId: string; version: string } | null>(null);
  const { data: qaStatusesData } = useQaStatuses(
    items.filter(isWin32CartItem).map((item) => item.wingetId),
    isOpen || isDeploying
  );
  // winget id -> email of whoever already deployed it in this tenant, so we can
  // warn before a teammate's app is deployed a second time.
  const [tenantDeployedBy, setTenantDeployedBy] = useState<Map<string, string | null>>(new Map());

  const { isAuthenticated, user, getAccessToken, signIn, requestAdminConsent } = useMicrosoftAuth();
  const { isMspUser, selectedTenantId, selectedTenant } = useMspOptional();
  const destinationLabel = isMspUser && selectedTenantId
    ? selectedTenant?.display_name || 'the selected customer tenant'
    : user?.email ? 'your organization (' + user.email + ')' : 'your organization';
  useEffect(() => {
    setEditingItem(null); setRecovery(null); setQaDetailsTarget(null); setError(null); setItemFailures({}); setShowLargeDeployConfirm(false);
  }, [activeScope]);
  useEffect(() => {
    if (editingItem && !items.some(item => item.id === editingItem.id)) setEditingItem(null);
    if (recovery && !items.some(item => item.id === recovery.item.id)) setRecovery(null);
    if (qaDetailsTarget && !items.some(item => item.wingetId === qaDetailsTarget.wingetId && item.version === qaDetailsTarget.version)) setQaDetailsTarget(null);
  }, [items, editingItem, recovery, qaDetailsTarget]);
  const curatedSettings = useCuratedSettings(items, isOpen || isDeploying);
  const awaitingCuratedSettings = isAuthenticated && !curatedSettings.ready;
  const {
    status: permissionStatus,
    error: permissionError,
    errorMessage: permissionErrorMessage,
    isChecking,
    verify,
    canDeploy,
  } = usePermissionStatus();
  const needsPermissions = isAuthenticated && !canDeploy && permissionStatus !== 'checking';

  // Load tenant-wide deployments when the cart opens so we can flag apps a
  // teammate already deployed (non-fatal: on any failure we just skip warnings).
  useEffect(() => {
    if (!isOpen || !isAuthenticated || items.length === 0) return;
    let cancelled = false;
    (async () => {
      try {
        const accessToken = await getAccessToken();
        if (!accessToken) return;
        const response = await fetch('/api/intune/apps/deployed?scope=tenant', {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            ...(isMspUser && selectedTenantId ? { 'X-MSP-Tenant-Id': selectedTenantId } : {}),
          },
        });
        if (!response.ok || cancelled) return;
        const data = await response.json();
        const map = new Map<string, string | null>();
        for (const d of (data.tenantDeployments || []) as { wingetId: string; deployedBy: string | null }[]) {
          map.set(d.wingetId, d.deployedBy);
        }
        if (!cancelled) setTenantDeployedBy(map);
      } catch {
        // Non-fatal: no warnings shown
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, isAuthenticated, items.length, getAccessToken, isMspUser, selectedTenantId]);

  // Escape key handler for sidebar. Radix dialogs prevent default on Escape
  // but the event still bubbles to document, so yield while a nested overlay
  // (item config, large-deploy confirm) is open - Escape should dismiss that
  // layer, not the whole cart.
  useEffect(() => {
    if (!isOpen || editingItem || recovery || showLargeDeployConfirm) return;
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeCart();
    };
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [isOpen, editingItem, recovery, showLargeDeployConfirm, closeCart]);

  const handleReviewCurrentVersion = async () => {
    if (!blockedItem || !isWin32CartItem(blockedItem) || isRefreshing) return;
    setIsRefreshing(true);
    try {
      const response = await fetch(`/api/winget/manifest?id=${encodeURIComponent(blockedItem.wingetId)}`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(30_000),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Could not check the current version. Please try again.');
      // Do not reopen an item removed or edited while the lookup was running.
      const current = useCartStore.getState().items.find((item) => item.id === blockedItem.id);
      if (!current || !isWin32CartItem(current) || current.version !== blockedItem.version) return;
      setRecovery({ item: current, manifest: data as ManifestResponse });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not check the current version. Please try again.');
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleFixPermissions = () => {
    if (permissionError === 'network_error') {
      verify();
    } else {
      requestAdminConsent();
    }
  };

  const handleDeploy = async () => {
    if (deploymentInFlight.current || items.length === 0 || needsVersionReview || isRefreshing || awaitingCuratedSettings || hasBlockedStoreItem) return;
    deploymentInFlight.current = true;
    setIsDeploying(true);
    setError(null);
    setItemFailures({});
    const reviewedItems = items;
    const start = useCartStore.getState().activeScope;
    let scopeInvalidated = false;
    // Observe every transition, including a switch away and back in one render.
    const unsubscribe = useCartStore.subscribe((state, previous) => {
      if (state.scope !== previous.scope || state.activeScope !== previous.activeScope) scopeInvalidated = true;
    });
    const scopeIsCurrent = () => {
      const state = useCartStore.getState();
      if (!scopeInvalidated && start && state.scope === start && state.activeScope === start) return true;
      setError({ title: 'Cart changed', message: 'Review the current cart and check Deployments for requests already sent.', retryable: false });
      return false;
    };
    const startedJobs: PackagingJob[] = [];
    const confirmed = new Set<string>();
    let complete = false;
    let requestSent = false;
    const sent = new Set<string>();
    let activeBatch: CartItem[] = [];
    // Pending-marked copies of Store items, so a confirmed job still removes the item that is now in the cart.
    const markedCopies = new Map<string, CartItem>();
    // Only for an outcome known to have created nothing in Intune. An unknown outcome keeps the block.
    const clearPending = (ids: Iterable<string>) => {
      const target = new Set(ids);
      if (target.size === 0) return;
      useCartStore.setState(state => ({
        items: state.items.map(value => {
          if (!target.has(value.id) || !isStoreCartItem(value) || !value.storeBlock?.pending) return value;
          const next = { ...value };
          delete next.storeBlock;
          return next;
        }),
      }));
    };
    try {
      if (!scopeIsCurrent()) return;
      if (!isAuthenticated) {
        const signedIn = await signIn();
        if (!scopeIsCurrent()) return;
        if (!signedIn) {
          setError({ title: 'Microsoft sign-in required', message: 'Please sign in with Microsoft to deploy packages.', retryable: true });
          return;
        }
      }
      const accessToken = await getAccessToken();
      if (!scopeIsCurrent()) return;
      if (!accessToken) {
        setError({ title: 'Microsoft sign-in expired', message: 'Failed to get an access token. Please sign in again.', retryable: true });
        return;
      }
      if (curatedSettings.curatedItems.length > 0) {
        const verification = await curatedSettings.refetch();
        if (!scopeIsCurrent()) return;
        if (verification.isError || !verification.data || curatedSettings.curatedItems.some(item =>
          !verification.data.items.some(status => status.itemId === item.id && status.status === 'ready'))) return;
      }
      for (let offset = 0; offset < reviewedItems.length; offset += 10) {
        if (!scopeIsCurrent()) return;
        const batch = reviewedItems.slice(offset, offset + 10).filter(item => {
          const current = useCartStore.getState().items.find(value => value.id === item.id);
          if (current === item) return true;
          if (current) setItemFailures(previous => ({ ...previous, [item.id]: 'Changed during deployment, not sent.' }));
          return false;
        });
        if (batch.length === 0) continue;
        activeBatch = batch;
        for (const item of batch) sent.add(item.id);
        requestSent = true;
        // Persist a pending block before sending. A lost response or a reload during the request then
        // leaves the item blocked instead of deployable, since Intune may already hold the app.
        const storeIds = new Set(batch.filter(isStoreCartItem).map(item => item.id));
        if (storeIds.size > 0) {
          useCartStore.setState(state => ({
            items: state.items.map(value => {
              if (!storeIds.has(value.id) || !isStoreCartItem(value)) return value;
              const copy: StoreCartItem = { ...value, storeBlock: { pending: true } };
              markedCopies.set(value.id, copy);
              return copy;
            }),
          }));
        }
        const response = await fetch('/api/package', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
            ...(isMspUser ? { 'X-MSP-Tenant-Id': start!.slice(start!.lastIndexOf('|') + 1) } : {}),
          },
          body: JSON.stringify({ items: batch }),
        });
        if (!scopeIsCurrent()) return;
        if (!response.ok) {
          if (response.status >= 500 && !response.headers.get('content-type')?.includes('application/json')) throw new Error('Unknown outcome');
          let rejectionMessage = 'Review the remaining cart items before trying again.';
          if (response.headers.get('content-type')?.includes('application/json')) {
            const errorData = await response.json() as PackageApiErrorResponse;
            rejectionMessage = errorData.message || errorData.error || rejectionMessage;
            if (!scopeIsCurrent()) return;
            if (errorData.code === 'CURATED_CONFIG_VERIFICATION_REQUIRED' || errorData.code === 'CURATED_CONFIG_VERIFICATION_FAILED') {
              clearPending(storeIds);
              await curatedSettings.refetch();
              if (!scopeIsCurrent()) return;
              setError({ title: 'Deployment needs verification', message: 'Review the remaining cart items before continuing.', retryable: true });
              return;
            }
            if (response.status === 409 || (Boolean(errorData.code) && (response.status < 500 || response.status === 503))) {
              const retryable = errorData.retryable === true;
              clearPending(storeIds);
              setError({ code: errorData.code, packageId: errorData.package?.wingetId,
                title: errorData.code === 'DEPLOY_ROLE_REQUIRED' ? 'You need a deploy role' : errorData.code === 'DEPLOY_ACCESS_UNAVAILABLE' ? 'Your deploy access could not be checked' : errorData.code === 'MANIFEST_UNAVAILABLE' ? 'Selected version is no longer available' : retryable ? 'Installer verification temporarily unavailable' : 'Deployment blocked before upload',
                message: errorData.message || errorData.error || 'The installer could not be verified safely.', retryable,
                blockedBeforeDispatch: true, startedCount: startedJobs.length, packageName: errorData.package?.displayName, packageVersion: errorData.package?.version });
              return;
            }
          }
          if (response.status >= 500) throw new Error('Unknown outcome');
          clearPending(storeIds);
          setError({ title: 'Deployment request was rejected', message: rejectionMessage, retryable: true });
          return;
        }
        const data: PackageApiResponse = await response.json();
        if (!scopeIsCurrent()) return;
        const batchById = new Map(batch.map(item => [item.id, item]));
        const matched = new Set<string>();
        for (const job of data.jobs ?? []) {
          const id = job.package_config?.id;
          if (typeof job.id === 'string' && job.id) {
            if (!startedJobs.some(value => value.id === job.id)) startedJobs.push(job);
            if (id && batchById.has(id)) { matched.add(id); confirmed.add(id); }
          }
        }
        const retries = new Map<CartItem, Win32CartItem>();
        for (const item of batch) {
          if (!isWin32CartItem(item) || !item.separateUpdateOnlyApp || !mixesUpdateOnly(item.assignments ?? [])) continue;
          const accepted = data.jobs?.filter(job => job.id && job.package_config?.id === item.id) ?? [];
          const isCompanion = (job: PackagingJob) => job.variant === 'companion' || job.package_config?.updateOnlyCompanion;
          const standard = accepted.find(job => !isCompanion(job));
          const companion = accepted.find(isCompanion);
          if (standard && companion) continue;
          matched.delete(item.id);
          confirmed.delete(item.id);
          const sibling = standard ?? companion;
          if (!sibling) continue;
          const parts = splitAssignments(item.assignments ?? []);
          retries.set(item, { ...item, splitSiblingJobId: sibling.id,
            assignments: standard ? parts.companion : parts.standard });
        }
        useCartStore.setState(state => ({ items: state.items.filter(item =>
          !matched.has(item.id) || (batchById.get(item.id) !== item && markedCopies.get(item.id) !== item)).map(item => retries.get(item) ?? item) }));
        const unmatched = batch.filter(item => !matched.has(item.id));
        // A coded Store failure means a job exists and Intune may already hold the app, so it is never retried.
        // It is matched by cart item id only: user and system variants and Win32 items can share a winget id.
        const storeFailed: Record<string, { jobId?: string }> = {};
        for (const item of unmatched) {
          if (!isStoreCartItem(item)) continue;
          const stored = data.errors?.find(error => error.itemId === item.id && isStoreDeployErrorCode(error.code));
          if (stored) storeFailed[item.id] = { jobId: typeof stored.jobId === 'string' && stored.jobId ? stored.jobId : undefined };
        }
        const remaining = unmatched.filter(item => !storeFailed[item.id]);
        const failures: Record<string, string> = {};
        for (const id of Object.keys(storeFailed)) failures[id] = STORE_MAY_EXIST_NOTICE;
        let unknown = (data.jobs ?? []).some(job => !job.id || !job.package_config?.id || !batchById.has(job.package_config.id));
        // One per-item match feeds both the rows and the banner. A blocked Store error never counts for another item.
        // A Store item only takes errors addressed to its own cart item id: a same-id Win32 error says
        // nothing about whether the Store app was created, so it must not clear a pending Store block.
        const errorsFor = (item: CartItem) => data.errors?.filter(error => !isStoreDeployErrorCode(error.code)
          && (error.itemId ? error.itemId === item.id : !isStoreCartItem(item) && error.wingetId === item.wingetId)) ?? [];
        const createdNothing: string[] = [];
        for (const item of remaining) {
          const errors = errorsFor(item);
          if (errors.length > 0 && !errors.some(error => error.code === 'WORKFLOW_DISPATCH_UNCONFIRMED')) {
            failures[item.id] = describeDeploymentFailure({ errors }, [item]);
            createdNothing.push(item.id);
          } else { unknown = true; failures[item.id] = 'Outcome unknown. Please check Deployments before retrying.'; }
        }
        // A definitive uncoded failure (for example no token) created nothing, so a Store item is deployable again.
        clearPending(createdNothing);
        setItemFailures(previous => ({ ...previous, ...failures }));
        // Persisted with the cart item. The recovery links are rendered from these blocks, not from the shared banner.
        if (Object.keys(storeFailed).length > 0) {
          useCartStore.setState(state => ({
            items: state.items.map(value => storeFailed[value.id] && isStoreCartItem(value) ? { ...value, storeBlock: storeFailed[value.id] } : value),
          }));
        }
        if (unknown) throw new Error('Unknown outcome');
        // Blocked Store items are explained by their own section, so the banner covers only the other failures.
        if (remaining.length > 0) {
          const bannerErrors = [...new Set(remaining.flatMap(errorsFor))];
          setError({ title: 'Some deployments did not start', message: describeDeploymentFailure({ errors: bannerErrors }, remaining), retryable: true });
        }
      }
      complete = confirmed.size === reviewedItems.length;
    } catch {
      if (!scopeIsCurrent()) return;
      if (requestSent) {
        const labels: Record<string, string> = {};
        for (const item of activeBatch) if (!confirmed.has(item.id)) labels[item.id] = 'Outcome unknown. Please check Deployments before retrying.';
        for (const item of reviewedItems) if (!sent.has(item.id)) labels[item.id] = 'Not sent.';
        setItemFailures(previous => ({ ...labels, ...previous }));
      }
      setError(requestSent
        ? { title: 'Deployment outcome needs checking', message: 'Some requests may have started. Please check Deployments before retrying the remaining cart items.', retryable: false }
        : { title: 'Microsoft sign-in unavailable', message: 'Please sign in again before deploying the cart.', retryable: true });
    } finally {
      unsubscribe();
      deploymentInFlight.current = false;
      setIsDeploying(false);
      const current = useCartStore.getState();
      if (!scopeInvalidated && start && current.scope === start && current.activeScope === start && startedJobs.length > 0) {
        const count = startedJobs.length;
        const jobIds = startedJobs.map(job => job.id).join(',');
        const action = { label: 'View Progress', onClick: () => router.push(`/dashboard/uploads?jobs=${jobIds}`) };
        if (complete && current.items.length === 0) {
          closeCart();
          toast.success(`${count} deployment${count !== 1 ? 's' : ''} started`, { action });
          router.push(`/dashboard/uploads?jobs=${jobIds}`);
        } else {
          toast.warning(`${count} deployment${count !== 1 ? 's' : ''} started; ${current.items.length} items remain in the cart`, { action });
        }
      }
    }
  };

  const handleClearAll = () => {
    clearCart();
  };

  // Large batches get an explicit review step; small carts stay one-click.
  const contentReplacementCount = items.filter(item => isWin32CartItem(item) && item.updateMode === 'sameApp').length;
  const newAppCount = items.length - contentReplacementCount;
  const LARGE_DEPLOY_THRESHOLD = 10;
  const handleDeployClick = () => {
    if (items.length >= LARGE_DEPLOY_THRESHOLD) {
      setShowLargeDeployConfirm(true);
    } else {
      handleDeploy();
    }
  };

  return (
    <>
      {/* Always-visible floating cart button */}
      {!isOpen && items.length > 0 && (
        <button
          onClick={toggleCart}
          aria-label={`Open cart with ${items.length} app${items.length !== 1 ? 's' : ''}`}
          className="fixed bottom-6 right-6 z-40 flex items-center gap-2 px-4 py-3 rounded-full bg-accent-cyan hover:bg-accent-cyan-dim text-white shadow-lg transition-all hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-cyan focus-visible:ring-offset-2 focus-visible:ring-offset-bg-base"
        >
          <ShoppingCart className="w-5 h-5" />
          <span className="font-semibold">{items.length}</span>
        </button>
      )}

      {/* Cart sidebar */}
      {isOpen && (
        <div className="fixed inset-0 z-50 overflow-hidden" role="dialog" aria-modal="true" aria-labelledby="cart-title">
          {/* Backdrop with blur */}
          <div
            className="absolute inset-0 bg-black/60 backdrop-blur-sm animate-fade-in"
            onClick={closeCart}
            aria-hidden="true"
          />

          {/* Sidebar with slide animation */}
          <div className="absolute right-0 top-0 bottom-0 w-full max-w-md bg-bg-surface border-l border-overlay/5 shadow-2xl flex flex-col animate-slide-in-right">
            {/* Header */}
            <div className="flex items-center justify-between px-6 py-4 border-b border-overlay/5">
              <div className="flex items-center gap-3">
                <ShoppingCart className="w-5 h-5 text-accent-cyan" />
                <h2 id="cart-title" className="text-lg font-semibold text-text-primary">
                  Selected Apps
                </h2>
                  <p className="text-sm text-text-secondary">Destination: {destinationLabel}</p>
                <span className="px-2 py-0.5 bg-gradient-to-r from-accent-cyan/20 to-accent-violet/20 text-accent-cyan text-sm font-medium rounded border border-accent-cyan/20">
                  {items.length}
                </span>
              </div>
              <button
                onClick={closeCart}
                aria-label="Close cart"
                className="text-text-secondary hover:text-text-primary transition-colors"
              >
                <X className="w-6 h-6" />
              </button>
            </div>

            {/* Content */}
            <div className="flex-1 overflow-y-auto">
              {items.length === 0 ? (
                <div className="flex flex-col items-center justify-center h-full text-center px-6">
                  <div className="w-16 h-16 rounded-full bg-bg-elevated flex items-center justify-center mb-4 animate-float-slow">
                    <ShoppingCart className="w-8 h-8 text-text-muted" />
                  </div>
                  <h3 className="text-text-primary font-medium mb-1">No apps selected</h3>
                  <p className="text-text-secondary text-sm">
                    Select apps from the catalog to deploy to Intune
                  </p>
                </div>
              ) : (
                <div className="p-4 space-y-3">
                  {items.map((item, index) => (
                    <div
                      key={item.id}
                      className="glass-light rounded-lg p-4 animate-fade-up"
                      style={{ animationDelay: `${index * 50}ms` }}
                    >
                      <div className="flex items-start gap-3">
                        <AppIcon
                          packageId={item.wingetId}
                          packageName={item.displayName}
                          iconPath={item.iconPath}
                          size="md"
                          className="flex-shrink-0"
                        />
                        <div className="flex-1 min-w-0">
                          {(itemFailures[item.id] || isStoreBlocked(item)) && (
                            <p role="status" className="text-status-warning text-sm">{isStoreBlocked(item) ? STORE_MAY_EXIST_NOTICE : itemFailures[item.id]}</p>
                          )}
                          {isWin32CartItem(item) && item.splitSiblingJobId && (
                            <p className="text-status-warning text-sm">
                              Only the {item.assignments?.some(a => a.intent === 'updateOnly') ? 'Update Only' : 'standard'} app remains to deploy.
                            </p>
                          )}
                          <h4 className="text-text-primary font-medium truncate">
                            {item.displayName}
                          </h4>
                          <p className="text-text-muted text-sm truncate">
                            {item.publisher}
                          </p>
                        </div>
                        <div className="flex items-center gap-1">
                          <button
                            onClick={() => setEditingItem(item)}
                            className="text-text-muted hover:text-accent-cyan transition-colors p-1"
                            disabled={isDeploying}
                            aria-label={`Edit ${item.displayName} configuration`}
                          >
                            <Settings className="w-4 h-4" />
                          </button>
                          <button
                            onClick={() => removeItem(item.id)}
                            className="text-text-muted hover:text-status-error transition-colors p-1"
                            disabled={isDeploying}
                            aria-label={`Remove ${item.displayName} from cart`}
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>

                      <div className="mt-3 flex flex-wrap gap-2">
                        {!isStoreCartItem(item) && (
                          <span className="px-2 py-1 bg-bg-elevated rounded text-text-primary text-xs border border-overlay/5">
                            v{item.version}
                          </span>
                        )}
                        {isStoreCartItem(item) ? (
                          <>
                            <span className="px-2 py-1 bg-violet-500/10 rounded text-violet-300 text-xs font-medium border border-violet-500/20">
                              Store
                            </span>
                            <span className="px-2 py-1 bg-bg-elevated rounded text-text-primary text-xs border border-overlay/5">
                              {item.installExperience}
                            </span>
                          </>
                        ) : isWin32CartItem(item) ? (
                          <>
                            <span className="px-2 py-1 bg-bg-elevated rounded text-text-primary text-xs border border-overlay/5">
                              {item.architecture}
                            </span>
                            <span className="px-2 py-1 bg-bg-elevated rounded text-text-primary text-xs border border-overlay/5">
                              {item.installScope}
                            </span>
                            <span className="px-2 py-1 bg-bg-elevated rounded text-text-primary text-xs uppercase border border-overlay/5">
                              {item.installerType}
                            </span>
                            {item.sourceType === 'custom' && (
                              <span className="px-2 py-1 bg-amber-500/10 rounded text-amber-300 text-xs font-medium border border-amber-500/20">
                                Custom
                              </span>
                            )}
                            {item.sourceType === 'curated' && (
                              <span className="px-2 py-1 bg-accent-cyan/10 rounded text-accent-cyan text-xs font-medium border border-accent-cyan/20">Curated</span>
                            )}
                          </>
                        ) : null}
                        {item.forceCreate && (
                          <span className="px-2 py-1 bg-accent-cyan/10 rounded text-accent-cyan text-xs font-medium border border-accent-cyan/20 inline-flex items-center gap-1">
                            <RefreshCw className="w-3 h-3" />
                            Redeploy
                          </span>
                        )}
                        {item.qaOverride && (
                          <span className="inline-flex items-center gap-1 rounded border border-status-warning/20 bg-status-warning/10 px-2 py-1 text-xs font-medium text-status-warning">
                            <ShieldAlert className="h-3 w-3" />
                            Test override
                          </span>
                        )}
                      </div>

                      {hasQaNotice(item, qaStatusesData?.statuses[item.wingetId]) && (
                        <div className="mt-3 flex items-start gap-2 rounded-lg border border-status-error/20 bg-status-error/10 p-2.5">
                          <ShieldAlert className="mt-0.5 h-4 w-4 flex-shrink-0 text-status-error" />
                          <div className="flex-1 text-xs">
                            {qaStatusesData?.statuses[item.wingetId]?.deploymentBlocked ? (
                              <p className="font-medium text-status-error">This version is on hold and cannot be deployed. Choose another version or remove it.</p>
                            ) : (
                              <>
                                <p className="font-medium text-status-error">Installation test failed for this version</p>
                                <p className="mt-0.5 text-text-secondary">
                                  Version {item.version} did not complete the install, detection, or uninstall checks. Review the result before deploying.
                                </p>
                              </>
                            )}
                            <div className="mt-2 flex flex-wrap gap-3">
                              <button
                                type="button"
                                onClick={() => setQaDetailsTarget({ wingetId: item.wingetId, version: item.version })}
                                className="font-medium text-status-error underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-status-error"
                              >
                                View test details
                              </button>
                              {!qaStatusesData?.statuses[item.wingetId]?.deploymentBlocked && <button
                                type="button"
                                onClick={() => updateItem(item.id, { qaOverride: true })}
                                disabled={isDeploying}
                                className="font-medium text-status-error underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-status-error disabled:opacity-50"
                              >
                                Deploy anyway
                              </button>}
                            </div>
                          </div>
                        </div>
                      )}

                      {/* Teammate-duplicate warning: this app was already
                          deployed to the tenant by someone. Deploying again
                          would create a second Intune app unless forced. */}
                      {tenantDeployedBy.has(item.wingetId) && !item.forceCreate && !(isWin32CartItem(item) && item.updateMode === 'sameApp') && (
                        <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-2.5 dark:border-amber-500/20 dark:bg-amber-500/10">
                          <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-600 dark:text-amber-400" />
                          <div className="text-xs flex-1">
                            <p className="font-medium text-amber-900 dark:text-amber-300">Already deployed in this tenant</p>
                            <p className="mt-0.5 text-amber-800 dark:text-amber-200/80">
                              {tenantDeployedBy.get(item.wingetId)
                                ? `Deployed by ${tenantDeployedBy.get(item.wingetId)}. Deploying again is skipped unless you deploy as a new app.`
                                : 'Deploying again is skipped unless you deploy as a new app.'}
                            </p>
                            <button
                              onClick={() => updateItem(item.id, { forceCreate: true })}
                              disabled={isDeploying}
                              className="mt-1.5 font-medium text-amber-800 underline underline-offset-2 transition-colors hover:text-amber-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-600 focus-visible:ring-offset-2 disabled:opacity-50 dark:text-amber-300 dark:hover:text-amber-200 dark:focus-visible:ring-amber-400 dark:focus-visible:ring-offset-bg-elevated"
                            >
                              Deploy as new app anyway
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Footer */}
            {items.length > 0 && (
              <div className="border-t border-overlay/5 p-4 space-y-4">
                {/* Permission status indicator */}
                {isAuthenticated && (
                  <PermissionStatusIndicator
                    status={permissionStatus}
                    error={permissionError}
                    errorMessage={permissionErrorMessage}
                    onRetry={() => verify()}
                    isRetrying={isChecking}
                  />
                )}

                {awaitingCuratedSettings && (
                  <CuratedSettingsNotice
                    items={curatedSettings.curatedItems}
                    statuses={curatedSettings.data?.items}
                    unavailable={curatedSettings.isError}
                    refusal={curatedSettings.refusal}
                    checking={curatedSettings.isFetching}
                    onRetry={() => { void curatedSettings.refetch(); }}
                    onDefaults={(id, psadtConfig) => { updateItem(id, { psadtConfig, curatedSettingsMode: 'tested-defaults' }); setError(null); }}
                  />
                )}

                {/* Blocked Store items: one recovery link per item, from that item's own job id */}
                {hasBlockedStoreItem && (
                  <div role="alert" className="flex items-start gap-3 p-3 bg-status-error/10 border border-status-error/20 rounded-lg">
                    <AlertCircle className="w-5 h-5 text-status-error flex-shrink-0 mt-0.5" />
                    <div className="text-sm">
                      <p className="text-status-error font-medium">Microsoft Store deployment needs checking</p>
                      <p className="text-status-error/70 mt-1 break-words">
                        A Microsoft Store app may already exist in Intune. Check Deployments before deploying it again, then remove it from the cart to continue.
                      </p>
                      <ul className="mt-2 space-y-1">
                        {blockedStoreItems.map(blocked => (
                          <li key={blocked.id} className="text-text-secondary">
                            <span className="break-words">{blocked.displayName}</span>{': '}
                            <Link
                              href={blocked.storeBlock?.jobId ? `/dashboard/uploads?jobs=${encodeURIComponent(blocked.storeBlock.jobId)}` : '/dashboard/uploads'}
                              onClick={closeCart}
                              className="text-accent-cyan hover:underline"
                            >
                              {blocked.storeBlock?.pending ? 'Check Deployments' : 'View failed deployment'}
                            </Link>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                )}

                {/* Error message */}
                {error && (!error.packageId || blockedItem) && (
                  <div role="alert" className="flex items-start gap-3 p-3 bg-status-error/10 border border-status-error/20 rounded-lg">
                    <AlertCircle className="w-5 h-5 text-status-error flex-shrink-0 mt-0.5" />
                    <div className="text-sm">
                      <p className="text-status-error font-medium">{error.title}</p>
                      {(error.packageName || error.packageVersion) && (
                        <p className="text-text-secondary mt-1">
                          {[error.packageName, error.packageVersion && `v${error.packageVersion}`]
                            .filter(Boolean)
                            .join(' ')}
                        </p>
                      )}
                      <p className="text-status-error/70 mt-1 whitespace-pre-line break-words">{error.message}</p>
                      {error.blockedBeforeDispatch && (
                        <p className="text-text-muted mt-2">
                          {error.startedCount ? 'This batch did not start. Earlier deployments are available through View Progress.' : 'No packaging pipeline was started and no changes were made in Intune.'}
                        </p>
                      )}
                      {needsVersionReview && (
                        <div className="flex flex-wrap gap-2 mt-3">
                          <Button size="sm" onClick={handleReviewCurrentVersion} disabled={isRefreshing || isDeploying}>
                            {isRefreshing && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                            {isRefreshing ? 'Checking current version...' : 'Review current version'}
                          </Button>
                          <Button size="sm" variant="outline" disabled={isRefreshing || isDeploying} onClick={() => {
                            if (blockedItem) removeItem(blockedItem.id);
                            setError(null);
                          }}>
                            Remove unavailable app
                          </Button>
                        </div>
                      )}
                      {error.blockedBeforeDispatch && !error.retryable && !needsVersionReview && error.code !== 'DEPLOY_ROLE_REQUIRED' && (
                        <p className="text-text-muted mt-1">
                          {error.code === 'SAME_APP_RUN_AS_ACCOUNT_CHANGE'
                            ? 'Remove this update from the cart and deploy it as a new app.'
                            : 'Keep this app in the cart and try again after its trusted WinGet manifest is updated, or remove it to deploy the remaining apps.'}
                        </p>
                      )}
                    </div>
                  </div>
                )}

                {/* Auth warning if not signed in */}
                {!isAuthenticated && (
                  <div className="flex items-start gap-3 p-3 bg-accent-cyan/10 border border-accent-cyan/20 rounded-lg">
                    <AlertCircle className="w-5 h-5 text-accent-cyan flex-shrink-0 mt-0.5" />
                    <div className="text-sm">
                      <p className="text-accent-cyan font-medium">
                        Microsoft sign-in required
                      </p>
                      <p className="text-accent-cyan/70 mt-1">
                        You&apos;ll be prompted to sign in when you click Deploy.
                      </p>
                    </div>
                  </div>
                )}

                {/* Actions */}
                <div className="flex gap-3">
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button
                        variant="outline"
                        disabled={isDeploying}
                        className="flex-1 border-overlay/10 text-text-secondary hover:bg-overlay/5 hover:border-black/20"
                      >
                        Clear All
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>Clear all selected apps?</AlertDialogTitle>
                        <AlertDialogDescription>
                          This will remove {items.length} app{items.length !== 1 ? 's' : ''} from your selection. This action cannot be undone.
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction onClick={handleClearAll}>
                          Clear All
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                  <Button
                    onClick={needsPermissions ? handleFixPermissions : handleDeployClick}
                    disabled={isDeploying || isRefreshing || needsVersionReview || (hasBlockedStoreItem && !needsPermissions) || (awaitingCuratedSettings && !needsPermissions) || (isAuthenticated && permissionStatus === 'checking')}
                    className={`flex-1 text-white border-0 disabled:opacity-50 ${
                      isAuthenticated && !canDeploy && permissionStatus !== 'checking'
                        ? 'bg-status-error hover:bg-status-error/90'
                        : 'bg-accent-cyan hover:bg-accent-cyan-dim'
                    }`}
                  >
                    {isDeploying ? (
                      <>
                        <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                        Verifying installers...
                      </>
                    ) : isAuthenticated && permissionStatus === 'checking' ? (
                      <>
                        <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                        Checking...
                      </>
                    ) : isAuthenticated && !canDeploy ? (
                      <>
                        <Shield className="w-4 h-4 mr-2" />
                        {permissionError === 'network_error' ? 'Retry Check' : 'Grant Permissions'}
                      </>
                    ) : awaitingCuratedSettings && curatedSettings.refusal?.retryable !== false ? (
                      <>
                        <Clock className="w-4 h-4 mr-2" />
                        Awaiting verification
                      </>
                    ) : (
                      <>
                        <Upload className="w-4 h-4 mr-2" />
                        {error?.retryable && (!error.packageId || blockedItem) ? 'Retry deployment' : 'Deploy to Intune'}
                        <ChevronRight className="w-4 h-4 ml-2" />
                      </>
                    )}
                  </Button>
                </div>
              </div>
            )}
          </div>

          {/* Cart Item Config Modal */}
          {recovery && items.some((item) => item.id === recovery.item.id) && (
            <PackageConfig
              package={{
                id: recovery.item.wingetId,
                name: recovery.item.displayName,
                publisher: recovery.item.publisher,
                version: recovery.manifest.manifest.version,
                description: recovery.item.description,
                iconPath: recovery.item.iconPath,
              }}
              installers={recovery.manifest.installers}
              versions={recovery.manifest.versions}
              deployedConfig={{
                ...recovery.item,
                version: recovery.manifest.manifest.version,
                // A queued item's x64Only is a pending choice, not what the target app has.
                // Only the item's own target lock marks an existing restriction (#2164).
                x64Only: recovery.item.x64OnlyTargetLocked === true ? true : undefined,
              }}
              pendingX64Only={recovery.item.x64Only === true}
              replaceCartItemId={recovery.item.id}
              onAddedToCart={() => setError(null)}
              onClose={() => setRecovery(null)}
            />
          )}
          {editingItem && items.some(item => item.id === editingItem.id) && (
            <CartItemConfig
              item={editingItem}
              onClose={() => setEditingItem(null)}
            />
          )}

          {/* Large deployment confirmation */}
          <AlertDialog open={showLargeDeployConfirm} onOpenChange={setShowLargeDeployConfirm}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Deploy {items.length} apps to {destinationLabel}?</AlertDialogTitle>
                <AlertDialogDescription>
                  This will queue {items.length} packaging jobs in {destinationLabel}:{' '}
                  {newAppCount > 0 && <>create {newAppCount} new app{newAppCount !== 1 ? 's' : ''}</>}
                  {newAppCount > 0 && contentReplacementCount > 0 && ' and '}
                  {contentReplacementCount > 0 && <>replace content in {contentReplacementCount} existing app{contentReplacementCount !== 1 ? 's' : ''}</>}.
                  {' '}Review your selection before continuing.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Review Selection</AlertDialogCancel>
                <AlertDialogAction
                  className="bg-accent-cyan hover:bg-accent-cyan-dim"
                  onClick={() => {
                    setShowLargeDeployConfirm(false);
                    handleDeploy();
                  }}
                >
                  Deploy All
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      )}
      {qaDetailsTarget && items.some(item => item.wingetId === qaDetailsTarget.wingetId && item.version === qaDetailsTarget.version) && (
        <QaDetailsDialog
          wingetId={qaDetailsTarget.wingetId}
          catalogVersion={qaDetailsTarget.version}
          open={true}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setQaDetailsTarget(null);
          }}
        />
      )}
    </>
  );
}
