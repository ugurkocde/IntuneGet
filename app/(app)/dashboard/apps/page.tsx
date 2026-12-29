'use client';

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { T, Var } from "gt-next";
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import {
  Package,
  Loader2,
  Search,
  Sparkles,
  LayoutGrid,
  ArrowUpDown,
  ArrowDownAZ,
  Clock,
  List,
  LayoutGrid as GridIcon,
  Tags,
  SlidersHorizontal,
  ChevronDown,
  ChevronRight,
  X,
  ListChecks,
  Check,
  Plus,
  AlertTriangle,
} from 'lucide-react';
import { toast } from 'sonner';
import { AppSearch } from '@/components/AppSearch';
import { APP_GRID_TEMPLATE_COLUMNS, VirtualAppList } from '@/components/VirtualAppList';
import { useNearViewport } from '@/hooks/use-near-viewport';
import { AppCard } from '@/components/AppCard';
import { AppListItem } from '@/components/AppListItem';
import dynamic from 'next/dynamic';
const PackageConfig = dynamic(() => import('@/components/PackageConfig').then(m => m.PackageConfig));
const CustomAppModal = dynamic(() => import('@/components/CustomAppModal').then(m => m.CustomAppModal));

import { FeaturedApps } from '@/components/FeaturedApps';
import { AppCollection } from '@/components/AppCollection';
import {
  usePopularPackages,
  useSearchPackages,
  usePackageManifest,
  useStoreManifest,
  useCategories,
  useInfinitePackages,
  useCatalogPackage,
  ManifestFetchError,
} from '@/hooks/use-packages';
import { filterDeployedPackages, useDeployedCatalog } from '@/hooks/use-deployed-catalog';
import { useDeployedPackages } from '@/hooks/use-deployed-packages';
import { useTenantDeployments } from '@/hooks/use-tenant-deployments';
import { useDeployedConfig } from '@/hooks/use-deployed-config';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import { useBulkAdd } from '@/hooks/use-bulk-add';
import { useQaStatuses } from '@/hooks/use-qa';
import { useCuratedReleases } from '@/hooks/use-curated-releases';
import { useCartStore } from '@/stores/cart-store';
import type { NormalizedPackage } from '@/types/winget';
import { getCategoryLabel } from '@/lib/category-utils';
import { useUserSettings } from '@/components/providers/UserSettingsProvider';
import { findExactCatalogPackage } from '@/lib/catalog/exact-package';

const PREFERRED_COLLECTION_CATEGORIES = [
  'developer-tools',
  'development',
  'utilities',
  'productivity',
  'communication',
  'browsers',
  'browser',
  'security',
  'media',
  'graphics',
  'cloud-storage',
  'system',
  'gaming',
  'runtime',
  'virtualization',
];

const SORT_OPTIONS = [
  { key: 'popular', label: 'Popular', icon: ArrowUpDown },
  { key: 'name', label: 'A-Z', icon: ArrowDownAZ },
  { key: 'newest', label: 'Newest', icon: Clock },
] as const;

function SavedConfigurationError({ onClose, onRetry, isFetching, missing, historyUnavailable }: { historyUnavailable?: boolean; missing: boolean; onClose: () => void; onRetry: () => void; isFetching: boolean }) {
  const focusRef = useFocusTrap<HTMLDivElement>();
  return (<div ref={focusRef} tabIndex={-1} className="fixed inset-0 z-50 overflow-hidden" role="dialog" aria-modal="true" aria-label="Saved configuration unavailable">
          <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onClose} aria-hidden="true" />
          <div className="absolute right-0 top-0 bottom-0 w-full max-w-2xl bg-bg-surface border-l border-overlay/5 shadow-2xl flex items-center justify-center">
            <div role="alert" className="text-center px-6">
              <h3 className="text-text-primary font-medium mb-2"><T>Could not load saved configuration</T></h3>
              <p className="text-text-secondary text-sm mb-4">{historyUnavailable ? <T>The deployment history needed to load these settings is unavailable.</T> : missing ? <T>No saved configuration was found for this app.</T> : <T>Your saved settings could not be loaded. Retry before editing this app.</T>}</p>
              <div className="flex justify-center gap-3">
                {!missing && !historyUnavailable && <button type="button" onClick={onRetry} disabled={isFetching} className="rounded-lg bg-accent-cyan px-4 py-2 text-sm text-white disabled:opacity-50"><T>Retry</T></button>}
                <button type="button" onClick={onClose} className="rounded-lg border border-overlay/10 bg-bg-elevated px-4 py-2 text-sm text-text-primary"><T>Close</T></button>
              </div>
            </div>
          </div>
        </div>);
}

export default function AppCatalogPage() {
  const searchParams = useSearchParams();
  const [deploymentIntentId] = useState(() => searchParams.get('deploy')?.trim() || null);

  const [intentAppId] = useState(() => searchParams.get('intuneAppId')?.trim() || null);
  const [targetAppId, setTargetAppId] = useState<string | null>(null);

  // Initialize state from URL params
  const [deployedOnly, setDeployedOnly] = useState(searchParams.get('deployed') === '1');
  const [searchQuery, setSearchQuery] = useState(searchParams.get('q') || searchParams.get('search') || '');
  const [selectedPackage, setSelectedPackage] = useState<NormalizedPackage | null>(null);
  const [startOverScope, setStartOverScope] = useState<string | null>(null);
  const [openedConfig, setOpenedConfig] = useState<Pick<ReturnType<typeof useDeployedConfig>,
    'scopeKey' | 'latestJobId' | 'trackedAppCount' | 'deployedConfig' | 'intuneAppId' | 'pair' | 'pairDifferences' | 'contentReplacementUnavailable' | 'pairUnavailable'
  > & { packageId: string; personalScope: string; retainEditor?: boolean } | null>(null);
  const [deploymentIntentError, setDeploymentIntentError] = useState<string | null>(null);
  const processedDeploymentIntentRef = useRef<string | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<string | null>(searchParams.get('category') || null);
  const validSorts = ['popular', 'name', 'newest'] as const;
  const sortParam = searchParams.get('sort');
  const [sortBy, setSortBy] = useState<'popular' | 'name' | 'newest'>(
    validSorts.includes(sortParam as typeof validSorts[number]) ? (sortParam as 'popular' | 'name' | 'newest') : 'popular'
  );
  const { settings: userSettings, setViewMode: persistViewMode } = useUserSettings();
  const [viewMode, setViewModeLocal] = useState<'grid' | 'list'>(userSettings.viewMode);
  const [mounted, setMounted] = useState(false);
  const [isMobileFiltersOpen, setIsMobileFiltersOpen] = useState(false);
  const [isSortSectionOpen, setIsSortSectionOpen] = useState(true);
  const [isCategoriesSectionOpen, setIsCategoriesSectionOpen] = useState(true);

  // Custom app modal state
  const [isCustomAppModalOpen, setIsCustomAppModalOpen] = useState(false);

  // Bulk selection state
  const [isBulkSelectMode, setIsBulkSelectMode] = useState(false);
  const [selectedPackageIds, setSelectedPackageIds] = useState<Set<string>>(new Set());
  const [isBulkAdding, setIsBulkAdding] = useState(false);
  const [bulkProgress, setBulkProgress] = useState<{ completed: number; total: number } | null>(null);
  const { bulkAdd } = useBulkAdd();

  const loadMoreRef = useRef<HTMLDivElement>(null);
  const resultsHeading = useRef<HTMLHeadingElement>(null);
  const catalogHeading = useRef<HTMLHeadingElement>(null);
  const [stopped, setStopped] = useState<{ name: string; running: boolean } | null>(null);
  const resultsSectionRef = useRef<HTMLElement>(null);
  const resultsContentRef = useRef<HTMLDivElement>(null);
  const mobileFilterRef = useRef<HTMLDivElement>(null);
  const mobileFilterTriggerRef = useRef<HTMLButtonElement>(null);
  const previousBrowseControlsRef = useRef({
    sortBy: 'popular' as 'popular' | 'name' | 'newest',
    selectedCategory: null as string | null,
    hasSearched: false,
    deployedOnly: false,
  });

  const setViewMode = useCallback((mode: 'grid' | 'list') => {
    setViewModeLocal(mode);
    void persistViewMode(mode);
  }, [persistViewMode]);

  useEffect(() => {
    setMounted(true);
  }, []);

  // URL persistence: sync state changes to URL params
  useEffect(() => {
    if (!mounted) return;
    const params = new URLSearchParams();
    if (deployedOnly) params.set('deployed', '1');
    if (searchQuery) params.set('q', searchQuery);
    if (selectedCategory) params.set('category', selectedCategory);
    if (sortBy !== 'popular') params.set('sort', sortBy);
    const paramString = params.toString();
    const newUrl = paramString ? `?${paramString}` : window.location.pathname;
    window.history.replaceState(null, '', newUrl);
  }, [mounted, deployedOnly, searchQuery, selectedCategory, sortBy]);

  // Mobile filter: focus trap + escape handler
  useEffect(() => {
    if (!isMobileFiltersOpen) return;

    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsMobileFiltersOpen(false);
        mobileFilterTriggerRef.current?.focus();
      }
    };

    const handleFocusTrap = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const panel = mobileFilterRef.current;
      if (!panel) return;

      const focusable = panel.querySelectorAll<HTMLElement>(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
      );
      if (focusable.length === 0) return;

      const first = focusable[0];
      const last = focusable[focusable.length - 1];

      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleEscape);
    document.addEventListener('keydown', handleFocusTrap);

    // Focus the first focusable element in the panel
    requestAnimationFrame(() => {
      const panel = mobileFilterRef.current;
      if (panel) {
        const first = panel.querySelector<HTMLElement>('button, [href], input');
        first?.focus();
      }
    });

    return () => {
      document.removeEventListener('keydown', handleEscape);
      document.removeEventListener('keydown', handleFocusTrap);
    };
  }, [isMobileFiltersOpen]);

  // Bulk selection handlers
  const toggleBulkSelectMode = useCallback(() => {
    setIsBulkSelectMode((prev) => {
      if (prev) setSelectedPackageIds(new Set());
      return !prev;
    });
  }, []);

  const handleBulkToggle = useCallback((pkg: NormalizedPackage) => {
    setSelectedPackageIds((prev) => {
      const next = new Set(prev);
      if (next.has(pkg.id)) {
        next.delete(pkg.id);
      } else {
        next.add(pkg.id);
      }
      return next;
    });
  }, []);

  const hasSearched = searchQuery.length >= 2;
  const isBrowseMode = !deployedOnly && !hasSearched && selectedCategory === null;
  const { ref: discoveryRef, near: discoveryNear } = useNearViewport<HTMLElement>();
  const [visibleQaIds, setVisibleQaIds] = useState<string[]>([]);
  const handleVisiblePackages = useCallback((packages: NormalizedPackage[]) => {
    const ids = packages.filter(pkg => pkg.appSource !== 'store').map(pkg => pkg.id);
    setVisibleQaIds(previous => previous.join(',') === ids.join(',') ? previous : ids);
  }, []);
  const { data: categoriesData } = useCategories();
  const { data: featuredData, isLoading: isLoadingFeatured } = usePopularPackages(5, null, isBrowseMode && discoveryNear);
  const { data: searchData, isLoading: isSearching, isFetching, isError: isSearchError, refetch: refetchSearch } = useSearchPackages(deployedOnly ? '' : searchQuery, 50, selectedCategory, sortBy);

  const {
    data: infiniteData,
    isLoading: isLoadingInfinite,
    isFetchingNextPage,
    isFetching: isFetchingBrowse,
    isError: isBrowseError,
    isFetchNextPageError,
    hasNextPage,
    fetchNextPage,
    refetch: refetchBrowse,
  } = useInfinitePackages(20, selectedCategory, sortBy, !hasSearched && !deployedOnly);
  const { deployedSet: badges } = useDeployedPackages(!deployedOnly);
  const { tenantDeployments } = useTenantDeployments(!deployedOnly);
  const { query: personal, scopeKey: personalScope } = useDeployedCatalog(deployedOnly);
  // A selection or open editor from another account must not carry into this list.
  const [previousScope, setPreviousScope] = useState(personalScope);
  if (previousScope !== personalScope) {
    setPreviousScope(personalScope);
    setStopped(null);
    if (deployedOnly) {
      setSelectedPackageIds(new Set());
      setSelectedPackage(null);
      setOpenedConfig(null);
      setTargetAppId(null);
      setStartOverScope(null);
    }
  }
  const deployedSet = useMemo(() => deployedOnly ? new Set(personal.data?.deployedWingetIds) : badges,
    [deployedOnly, personal.data, badges]);
  const missingCount = personal.data?.notInCatalog ?? 0;
  const {
    data: deploymentIntentData,
    isLoading: isLoadingDeploymentIntent,
    isFetching: isFetchingDeploymentIntent,
  } = useCatalogPackage(deploymentIntentId, !!intentAppId);

  // A partial removal can drop the badge before its retry finishes. Keep the
  // open editor attached to its original account and package until close.
  const isSelectedDeployed = selectedPackage ? !!targetAppId || deployedSet.has(selectedPackage.id) ||
    (!!openedConfig?.retainEditor && openedConfig.packageId === selectedPackage.id && openedConfig.personalScope === personalScope) : false;
  const liveConfig = useDeployedConfig(isSelectedDeployed ? selectedPackage?.id ?? null : null, targetAppId);
  const {
    historyUnavailable, scopeKey: configScopeKey, isPending: isDeployedConfigPending,
    isError: isDeployedConfigError, isFetching: isFetchingDeployedConfig, refetch: refetchDeployedConfig,
  } = liveConfig;
  // A background read can change both the role and save endpoint. Keep them
  // together with the draft until the editor closes or its scope changes.
  const snapshot = openedConfig?.scopeKey === configScopeKey ? openedConfig : null;
  const { latestJobId, trackedAppCount, deployedConfig, intuneAppId, pair, pairDifferences, contentReplacementUnavailable, pairUnavailable } = snapshot ?? liveConfig;
  const startedOver = isSelectedDeployed && startOverScope === configScopeKey;
  if (startOverScope !== null && startOverScope !== configScopeKey) setStartOverScope(null);
  const sourceType = deployedConfig?.sourceType;
  const canStartOver = isSelectedDeployed && !startedOver && sourceType !== 'custom' && sourceType !== 'curated' &&
    !/^(custom|intuneget\.curated)\./i.test(selectedPackage?.id ?? '');
  const missingConfig = !!targetAppId && !isDeployedConfigPending && !isDeployedConfigError &&
    (!deployedConfig || typeof deployedConfig !== 'object' || Array.isArray(deployedConfig) || intuneAppId !== targetAppId);
  const isDeployedConfigBlocked = missingConfig || (isSelectedDeployed && !snapshot &&
    (isDeployedConfigPending || isDeployedConfigError));

  const isSelectedStoreApp = selectedPackage?.appSource === 'store';
  const {
    data: manifestData,
    isLoading: isLoadingInstallers,
    isError: isInstallerError,
    error: installerError,
  } = usePackageManifest(
    selectedPackage?.id || '',
    selectedPackage?.version,
    undefined,
    isSelectedStoreApp // skip manifest fetch for store apps
  );
  const { data: storeManifestData, isLoading: isLoadingStoreManifest } = useStoreManifest(
    isSelectedStoreApp ? (selectedPackage?.packageIdentifier || selectedPackage?.id) : undefined,
    !isSelectedStoreApp
  );

  const featuredPackages = featuredData?.packages || [];
  const searchPackages = searchData?.packages || [];
  const allPackages = useMemo(() => {
    const pages = infiniteData?.pages || [];
    const seen = new Set<string>();
    const uniquePackages: NormalizedPackage[] = [];

    for (const page of pages) {
      for (const pkg of page.packages) {
        if (seen.has(pkg.id)) {
          continue;
        }

        seen.add(pkg.id);
        uniquePackages.push(pkg);
      }
    }

    return uniquePackages;
  }, [infiniteData?.pages]);
  const selectedInstallers = manifestData?.installers || [];
  const selectedVersions = manifestData?.versions || [];
  const manifestReady = isSelectedStoreApp ? !isLoadingStoreManifest : !isLoadingInstallers && selectedInstallers.length > 0;
  useEffect(() => {
    if (snapshot && isSelectedDeployed) return;
    if (!selectedPackage || !isSelectedDeployed || isDeployedConfigBlocked || !manifestReady) {
      setOpenedConfig(null);
    } else {
      setOpenedConfig({ packageId: selectedPackage.id, personalScope, scopeKey: configScopeKey, latestJobId, trackedAppCount, deployedConfig, intuneAppId, pair, pairDifferences,
        contentReplacementUnavailable, pairUnavailable });
    }
  }, [selectedPackage, personalScope, isSelectedDeployed, isDeployedConfigBlocked, manifestReady, snapshot, configScopeKey, latestJobId, trackedAppCount, deployedConfig,
    intuneAppId, pair, pairDifferences, contentReplacementUnavailable, pairUnavailable]);

  const showSearchResults = !deployedOnly && hasSearched;
  const { data: qaStatusesData } = useQaStatuses(visibleQaIds, !deployedOnly);
  const curatedReleases = useCuratedReleases();
  const curatedAppIds = new Map(
    !curatedReleases.isError && curatedReleases.data?.expiresAt && Date.parse(curatedReleases.data.expiresAt) > Date.now()
      ? curatedReleases.data.entries.flatMap(entry =>
        entry.status === 'approved' && entry.release && entry.app.wingetId
          ? [[entry.app.wingetId.toLowerCase(), entry.app.id] as const]
          : [])
      : []
  );
  const showCategoryResults = !deployedOnly && !hasSearched && selectedCategory !== null;
  const activeSortLabel = SORT_OPTIONS.find((option) => option.key === sortBy)?.label || 'Popular';

  const showInitialLoading = showSearchResults && isSearching && searchPackages.length === 0;
  const showEmptyState = showSearchResults && !isSearchError && !isSearching && !isFetching && searchPackages.length === 0;

  useEffect(() => {
    if (
      !deploymentIntentId ||
      processedDeploymentIntentRef.current === deploymentIntentId ||
      isLoadingDeploymentIntent ||
      isFetchingDeploymentIntent
    ) {
      return;
    }

    processedDeploymentIntentRef.current = deploymentIntentId;
    const exactPackage = findExactCatalogPackage(
      deploymentIntentData?.package ? [deploymentIntentData.package] : [],
      deploymentIntentId,
    );

    if (exactPackage) {
      setDeploymentIntentError(null);
      setTargetAppId(intentAppId);
      setSelectedPackage(exactPackage);
      return;
    }

    setDeploymentIntentError(deploymentIntentId);
  }, [
    intentAppId,
    deploymentIntentData?.package,
    deploymentIntentId,
    isFetchingDeploymentIntent,
    isLoadingDeploymentIntent,
  ]);

  const personalPackages = useMemo(() => {
    if (!deployedOnly || !personal.data || personal.isError) return [];
    return filterDeployedPackages(personal.data.packages, searchQuery, selectedCategory, sortBy);
  }, [deployedOnly, personal.data, personal.isError, searchQuery, selectedCategory, sortBy]);
  const visiblePackages = deployedOnly ? personalPackages : showSearchResults ? searchPackages : allPackages;
  const loadedCount = visiblePackages.length;
  const selectedCount = deployedOnly
    ? visiblePackages.filter(pkg => selectedPackageIds.has(pkg.id)).length
    : selectedPackageIds.size;
  const activeCategoryLabel = selectedCategory ? getCategoryLabel(selectedCategory) : null;
  const collectionCategories = useMemo(() => {
    const available = categoriesData?.categories || [];
    if (available.length === 0) {
      return [];
    }

    const availableSet = new Set(available.map((cat) => cat.category));
    const preferredAvailable = PREFERRED_COLLECTION_CATEGORIES.filter((category) =>
      availableSet.has(category)
    );
    const byCount = [...available]
      .sort((a, b) => b.count - a.count)
      .map((cat) => cat.category);

    const merged = new Set<string>([...preferredAvailable, ...byCount]);
    return Array.from(merged).slice(0, 8);
  }, [categoriesData?.categories]);
  const totalAvailableCount = useMemo(() => {
    if (showSearchResults) {
      return searchData?.count ?? searchPackages.length;
    }

    const infiniteTotal = infiniteData?.pages?.[0]?.total;
    if (typeof infiniteTotal === 'number') {
      return infiniteTotal;
    }

    if (selectedCategory) {
      const categoryTotal = categoriesData?.categories.find((c) => c.category === selectedCategory)?.count;
      if (typeof categoryTotal === 'number') {
        return categoryTotal;
      }
    }

    return categoriesData?.totalApps ?? allPackages.length;
  }, [
    showSearchResults,
    searchData?.count,
    searchPackages.length,
    infiniteData?.pages,
    selectedCategory,
    categoriesData?.categories,
    categoriesData?.totalApps,
    allPackages.length,
  ]);

  // Bulk selection callbacks (depend on derived data above)
  const handleSelectAllVisible = useCallback(() => {
    setSelectedPackageIds(new Set(visiblePackages.map((p) => p.id)));
  }, [visiblePackages]);

  const handleClearBulkSelection = useCallback(() => {
    setSelectedPackageIds(new Set());
  }, []);

  const handleBulkQuickAdd = useCallback(async () => {
    const cartItems = useCartStore.getState().items;
    const cartIds = new Set(cartItems.map((item) => `${item.wingetId}@${item.version}`));
    const selected = visiblePackages
      .filter((p) => selectedPackageIds.has(p.id))
      .filter((p) => !cartIds.has(`${p.id}@${p.version}`));
    if (selected.length === 0) {
      toast.info('All selected apps are already in the cart');
      return;
    }

    setIsBulkAdding(true);
    setBulkProgress({ completed: 0, total: selected.length });

    const result = await bulkAdd(selected, (progress) => {
      setBulkProgress({ completed: progress.completed, total: progress.total });
    });

    setIsBulkAdding(false);
    setBulkProgress(null);

    if (result.failed.length === 0) {
      toast.success(`Added ${result.succeeded.length} app${result.succeeded.length !== 1 ? 's' : ''} to selection`);
    } else {
      toast.warning(
        `Added ${result.succeeded.length} of ${selected.length} apps`,
        { description: `${result.failed.length} failed: ${result.failed.map((f) => f.name).join(', ')}` }
      );
    }

    setIsBulkSelectMode(false);
    setSelectedPackageIds(new Set());
  }, [visiblePackages, selectedPackageIds, bulkAdd]);

  const handleObserver = useCallback((entries: IntersectionObserverEntry[]) => {
    const [target] = entries;
    if (target.isIntersecting && !deployedOnly && !hasSearched && !isBrowseError && hasNextPage && !isFetchingBrowse) {
      fetchNextPage();
    }
  }, [deployedOnly, fetchNextPage, hasNextPage, hasSearched, isBrowseError, isFetchingBrowse]);

  useEffect(() => {
    const element = loadMoreRef.current;
    if (!element) return;

    const observer = new IntersectionObserver(handleObserver, {
      root: null,
      rootMargin: '120px',
      threshold: 0.1,
    });

    observer.observe(element);

    return () => {
      observer.disconnect();
    };
  }, [handleObserver]);

  useEffect(() => {
    const previousState = previousBrowseControlsRef.current;
    const controlsChanged =
      previousState.deployedOnly !== deployedOnly ||
      previousState.sortBy !== sortBy ||
      previousState.selectedCategory !== selectedCategory ||
      previousState.hasSearched !== hasSearched;

    previousBrowseControlsRef.current = { sortBy, selectedCategory, hasSearched, deployedOnly };

    if (!mounted || !controlsChanged || selectedPackage) {
      return;
    }

    const target = resultsContentRef.current || resultsSectionRef.current;
    if (!target) {
      return;
    }

    const stickyOffset = 176;
    const targetTop = target.getBoundingClientRect().top + window.scrollY - stickyOffset;
    window.scrollTo({ top: Math.max(targetTop, 0), behavior: 'smooth' });
  }, [deployedOnly, hasSearched, mounted, selectedCategory, selectedPackage, sortBy]);

  const handleSelectPackage = (pkg: NormalizedPackage) => {
    setStartOverScope(null);
    setOpenedConfig(null);
    setTargetAppId(null);
    setSelectedPackage(pkg);
  };

  const handleCloseConfig = () => {
    setStartOverScope(null);
    setOpenedConfig(null);
    setTargetAppId(null);
    setSelectedPackage(null);
  };

  const handleSeeAll = (category: string) => {
    setSelectedCategory(category);
  };

  const handleCategoryChange = (category: string | null) => {
    setSelectedCategory(category);
    setIsMobileFiltersOpen(false);
  };

  const handleSortChange = (sort: 'popular' | 'name' | 'newest') => {
    setSortBy(sort);
    setIsMobileFiltersOpen(false);
  };

  const changeDeployedOnly = (enabled: boolean) => {
    setDeployedOnly(enabled);
    setSelectedPackageIds(new Set());
    if (isMobileFiltersOpen) {
      setIsMobileFiltersOpen(false);
      mobileFilterTriggerRef.current?.focus();
    }
  };

  const resetFilters = () => {
    if (deployedOnly) changeDeployedOnly(false);
    setSelectedCategory(null);
    setSortBy('popular');
  };

  const renderLoadingSkeletons = () => (
    <div className="grid gap-4" style={{ gridTemplateColumns: APP_GRID_TEMPLATE_COLUMNS }}>
      {[...Array(6)].map((_, i) => (
        <div key={i} className="rounded-xl border border-overlay/10 bg-bg-elevated p-5">
          <div className="flex items-start gap-4">
            <div className="w-16 h-16 rounded-lg bg-bg-surface animate-shimmer" />
            <div className="flex-1">
              <div className="h-5 bg-bg-surface rounded w-32 mb-2 animate-shimmer" />
              <div className="h-4 bg-bg-surface rounded w-24 mb-3 animate-shimmer" />
              <div className="h-4 bg-bg-surface rounded w-full animate-shimmer" />
            </div>
          </div>
        </div>
      ))}
    </div>
  );

  const renderFilterPanel = (helpId: string) => (
    <div className="rounded-2xl border border-overlay/10 bg-bg-elevated p-4 shadow-soft space-y-4">
      <div className="flex items-center justify-between">
        <div className="inline-flex items-center gap-2">
          <SlidersHorizontal className="w-4 h-4 text-accent-cyan" />
          <h3 className="text-sm font-semibold tracking-wide text-text-primary uppercase"><T>Filters</T></h3>
        </div>
        {(deployedOnly || selectedCategory !== null || sortBy !== 'popular') && (
          <button
            onClick={resetFilters}
            className="text-xs font-medium text-text-secondary hover:text-text-primary transition-colors"
          >
            <T>Reset</T>
          </button>
        )}
      </div>

      <div className="border-t border-overlay/10 pt-3 space-y-2">
        <button
          type="button"
          aria-pressed={deployedOnly}
          aria-describedby={helpId}
          onClick={() => changeDeployedOnly(!deployedOnly)}
          className={`w-full flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm font-medium focus-visible:ring-2 focus-visible:ring-accent-cyan ${
            deployedOnly ? 'border-accent-cyan/25 bg-accent-cyan/10 text-accent-cyan'
              : 'border-overlay/10 text-text-primary hover:bg-bg-surface'
          }`}
        >
          <T>Deployed by you</T>
          {deployedOnly && <span className="text-[11px] font-semibold uppercase tracking-wide"><T>Active</T></span>}
        </button>
        <p id={helpId} className="text-xs leading-relaxed text-text-secondary">
          <T>Shows catalog apps you deployed with IntuneGet in the selected tenant.</T>
        </p>
      </div>

      <div className="border-t border-overlay/10 pt-3 space-y-2">
        <button
          onClick={() => setIsSortSectionOpen((prev) => !prev)}
          className="w-full flex items-center justify-between text-sm font-medium text-text-primary"
        >
          <span><T>Sort</T></span>
          {isSortSectionOpen ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        </button>
        {isSortSectionOpen && (
          <div className="space-y-1">
            {SORT_OPTIONS.map(({ key, label, icon: Icon }) => (
              <button
                key={key}
                onClick={() => handleSortChange(key)}
                className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-sm transition-colors ${
                  sortBy === key
                    ? 'bg-accent-cyan/10 text-accent-cyan border border-accent-cyan/25'
                    : 'text-text-secondary hover:text-text-primary hover:bg-bg-surface border border-transparent'
                }`}
              >
                <span className="inline-flex items-center gap-2">
                  <Icon className="w-4 h-4" />
                  {label}
                </span>
                {sortBy === key && <span className="text-[11px] font-semibold uppercase tracking-wide"><T>Active</T></span>}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="border-t border-overlay/10 pt-3 space-y-2">
        <button
          onClick={() => setIsCategoriesSectionOpen((prev) => !prev)}
          className="w-full flex items-center justify-between text-sm font-medium text-text-primary"
        >
          <span><T>Categories</T></span>
          {isCategoriesSectionOpen ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        </button>
        {isCategoriesSectionOpen && (
          <div className="max-h-[380px] overflow-y-auto pr-1 space-y-1">
            <button
              onClick={() => handleCategoryChange(null)}
              className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-sm transition-colors ${
                selectedCategory === null
                  ? 'bg-accent-cyan/10 text-accent-cyan border border-accent-cyan/25'
                  : 'text-text-secondary hover:text-text-primary hover:bg-bg-surface border border-transparent'
              }`}
            >
              <span><T>All</T></span>
              {!deployedOnly && <span className="text-xs">{categoriesData?.totalApps ?? 0}</span>}
            </button>

            {(categoriesData?.categories || []).map((cat) => (
              <button
                key={cat.category}
                onClick={() => handleCategoryChange(cat.category)}
                className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-sm transition-colors ${
                  selectedCategory === cat.category
                    ? 'bg-accent-cyan/10 text-accent-cyan border border-accent-cyan/25'
                    : 'text-text-secondary hover:text-text-primary hover:bg-bg-surface border border-transparent'
                }`}
              >
                <span>{getCategoryLabel(cat.category)}</span>
                {!deployedOnly && <span className="text-xs">{cat.count}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );

  const renderPackages = (packages: NormalizedPackage[], keyPrefix: string) => (
    <VirtualAppList
      key={`${keyPrefix}-${deployedOnly}-${viewMode}-${selectedCategory}-${searchQuery}-${sortBy}`}
      items={packages}
      grid={viewMode === 'grid'}
      itemKey={pkg => pkg.id}
      onVisibleItemsChange={deployedOnly ? undefined : handleVisiblePackages}
      renderItem={pkg => {
        const Item = viewMode === 'grid' ? AppCard : AppListItem;
        return <Item package={pkg} onSelect={handleSelectPackage}
          isDeployed={deployedSet.has(pkg.id)}
          tenantDeployedBy={deployedOnly ? undefined : tenantDeployments.get(pkg.id)} isBulkSelectMode={isBulkSelectMode}
          isBulkSelected={selectedPackageIds.has(pkg.id)} onBulkToggle={handleBulkToggle}
          qaStatus={deployedOnly ? null : qaStatusesData?.statuses[pkg.id] ?? null}
          curatedAppId={curatedAppIds.get(pkg.id.toLowerCase())} />;
      }}
    />
  );

  return (
    <div className="space-y-6 pb-4">
      <div className={mounted ? 'animate-fade-up stagger-1' : 'opacity-0'}>
        <section className="relative overflow-hidden rounded-2xl border border-overlay/10 bg-bg-elevated/95 shadow-soft-md p-6 md:p-8">
          <div className="absolute inset-0 pointer-events-none bg-gradient-radial-cyan opacity-60" />
          <div className="absolute right-0 top-0 h-28 w-28 md:h-40 md:w-40 bg-gradient-to-bl from-accent-violet/10 via-accent-cyan/5 to-transparent blur-2xl" />

          <div className="relative">
            <h1 ref={catalogHeading} tabIndex={-1} className="text-display-sm text-text-primary"><T>App Catalog</T></h1>
            <p className="text-text-secondary mt-2 max-w-2xl">
              <T>Browse Winget applications or choose reviewed releases from the IntuneGet Curated Catalog.</T>
            </p>

            <div className="mt-5 flex flex-wrap items-center gap-2">
              <Link href="/dashboard/apps/curated" className="inline-flex items-center gap-2 rounded-full border border-accent-cyan/30 bg-accent-cyan/10 px-3 py-1.5 text-sm font-medium text-accent-cyan hover:bg-accent-cyan/20">
                <Sparkles className="h-4 w-4" /><T>Curated Catalog</T>
              </Link>
              {!deployedOnly && (
                <span className="inline-flex items-center gap-2 rounded-full border border-overlay/10 bg-bg-surface px-3 py-1.5 text-sm text-text-secondary">
                  <Package className="w-4 h-4 text-accent-cyan" />
                  <span className="font-medium text-text-primary">{categoriesData?.totalApps?.toLocaleString() || '...'}</span>
                  <T>packages</T>
                </span>
              )}
              {activeCategoryLabel && !hasSearched && (
                <span className="inline-flex items-center gap-2 rounded-full border border-overlay/10 bg-bg-surface px-3 py-1.5 text-sm text-text-secondary">
                  <Tags className="w-4 h-4 text-accent-violet" />
                  {activeCategoryLabel}
                </span>
              )}
            </div>
          </div>
        </section>
      </div>

      <div className={mounted ? 'animate-fade-up stagger-2' : 'opacity-0'}>
        <section className="sticky top-[4.5rem] z-20 -mx-1 px-1">
          <div className="rounded-2xl border border-overlay/10 bg-bg-elevated/95 backdrop-blur-md shadow-soft-lg p-3 md:p-4 space-y-3">
            <div className="flex flex-col lg:flex-row lg:items-center gap-3">
              <div className="flex-1 min-w-0">
                <AppSearch value={searchQuery} onChange={setSearchQuery} isLoading={!deployedOnly && isFetching} />
              </div>

              <div className="flex items-center gap-2 self-end lg:self-auto">
                <button
                  ref={mobileFilterTriggerRef}
                  onClick={() => setIsMobileFiltersOpen(true)}
                  className="lg:hidden inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border border-overlay/10 bg-bg-surface text-sm text-text-secondary hover:text-text-primary hover:bg-overlay/5 transition-colors"
                >
                  <SlidersHorizontal className="w-4 h-4" />
                  <T>Filters</T>
                </button>

                {/* Bulk select toggle */}
                <button
                  onClick={toggleBulkSelectMode}
                  aria-pressed={isBulkSelectMode}
                  aria-label={isBulkSelectMode ? 'Exit selection mode' : 'Enter selection mode'}
                  className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border text-sm transition-colors ${
                    isBulkSelectMode
                      ? 'border-accent-cyan/30 bg-accent-cyan/10 text-accent-cyan'
                      : 'border-overlay/10 bg-bg-surface text-text-secondary hover:text-text-primary hover:bg-overlay/5'
                  }`}
                >
                  <ListChecks className="w-4 h-4" />
                  <span className="hidden sm:inline">{isBulkSelectMode ? <T>Cancel</T> : <T>Select</T>}</span>
                </button>

                {/* Custom app via installer URL */}
                <button
                  onClick={() => setIsCustomAppModalOpen(true)}
                  aria-label="Add custom app"
                  className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border border-overlay/10 bg-bg-surface text-sm text-text-secondary hover:text-text-primary hover:bg-overlay/5 transition-colors"
                >
                  <Plus className="w-4 h-4" />
                  <span className="hidden sm:inline"><T>Custom app</T></span>
                </button>

                <div className="inline-flex items-center rounded-lg border border-overlay/10 bg-bg-surface p-0.5" role="group" aria-label="View mode">
                  <button
                    onClick={() => setViewMode('grid')}
                    aria-pressed={viewMode === 'grid'}
                    aria-label="Grid view"
                    className={`p-1.5 rounded-md transition-colors ${
                      viewMode === 'grid'
                        ? 'bg-bg-elevated text-text-primary shadow-soft'
                        : 'text-text-secondary hover:text-text-primary hover:bg-overlay/5'
                    }`}
                  >
                    <GridIcon className="w-4 h-4" />
                  </button>
                  <button
                    onClick={() => setViewMode('list')}
                    aria-pressed={viewMode === 'list'}
                    aria-label="List view"
                    className={`p-1.5 rounded-md transition-colors ${
                      viewMode === 'list'
                        ? 'bg-bg-elevated text-text-primary shadow-soft'
                        : 'text-text-secondary hover:text-text-primary hover:bg-overlay/5'
                    }`}
                  >
                    <List className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>

            {!deployedOnly && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-2 rounded-lg border border-overlay/10 bg-bg-surface px-3 py-1.5 text-sm text-text-secondary">
                  {showSearchResults ? (
                    <Search className="w-4 h-4 text-accent-cyan" />
                  ) : showCategoryResults ? (
                    <Tags className="w-4 h-4 text-accent-violet" />
                  ) : (
                    <LayoutGrid className="w-4 h-4 text-accent-cyan" />
                  )}
                  {showSearchResults ? (
                    <>
                      <span className="font-medium text-text-primary">{searchPackages.length}</span>
                      <T>result{searchPackages.length !== 1 ? 's' : ''} for</T> &ldquo;{searchQuery}&rdquo;
                    </>
                  ) : showCategoryResults ? (
                    <>
                      <T>Category:</T>
                      <span className="font-medium text-text-primary">{activeCategoryLabel}</span>
                    </>
                  ) : (
                    <>
                      <T>Sorting</T> <span className="font-medium text-text-primary">{activeSortLabel}</span>
                      <T>across all packages</T>
                    </>
                  )}
                </span>

                {!showSearchResults && (
                  <span className="hidden lg:inline-flex items-center gap-2 rounded-lg border border-overlay/10 bg-bg-surface px-3 py-1.5 text-sm text-text-secondary">
                    <ArrowUpDown className="w-4 h-4 text-accent-cyan" />
                    <T>Sort</T> <span className="font-medium text-text-primary">{activeSortLabel}</span>
                  </span>
                )}

                {!showSearchResults && (
                  <span className="inline-flex items-center gap-2 rounded-lg border border-overlay/10 bg-bg-surface px-3 py-1.5 text-sm text-text-secondary">
                    <Package className="w-4 h-4 text-accent-cyan" />
                    <T>Showing</T> <span className="font-medium text-text-primary">{loadedCount}</span> <T>of</T>{' '}
                    <span className="font-medium text-text-primary">{totalAvailableCount}</span>
                  </span>
                )}
              </div>
            )}
          </div>
        </section>
      </div>

      {deploymentIntentError && (
        <div
          role="alert"
          className="flex flex-col gap-4 rounded-2xl border border-status-warning/25 bg-status-warning/[0.08] p-5 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex min-w-0 items-start gap-3">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-status-warning" aria-hidden="true" />
            <div className="min-w-0">
              <p className="font-semibold text-text-primary"><T>This app is no longer available</T></p>
              <p className="mt-1 text-sm text-text-secondary">
                <T>The selected package could not be found in the supported catalog. No alternative package was selected.</T>
              </p>
              <code translate="no" className="mt-2 block break-all text-xs text-text-muted">
                {deploymentIntentError}
              </code>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              setDeploymentIntentError(null);
              setSearchQuery('');
            }}
            className="min-h-11 shrink-0 rounded-xl border border-overlay/10 bg-bg-elevated px-4 text-sm font-medium text-text-primary transition-colors hover:bg-overlay/[0.05] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-cyan"
          >
            <T>Browse supported apps</T>
          </button>
        </div>
      )}

      {!deployedOnly && (hasSearched ? isSearchError : isBrowseError) && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-status-error/30 bg-status-error/5 p-4">
          <p className="text-sm text-text-primary">
            {loadedCount > 0 ? <T>Could not refresh catalog results.</T> : <T>Could not load catalog results.</T>}
          </p>
          <button
            type="button"
            disabled={hasSearched ? isFetching : isFetchingBrowse}
            onClick={() => {
              if (hasSearched) void refetchSearch();
              else if (isFetchNextPageError) void fetchNextPage();
              else void refetchBrowse();
            }}
            className="rounded-lg border border-overlay/10 bg-bg-elevated px-4 py-2 text-sm text-text-primary hover:bg-overlay/5 disabled:opacity-50"
          >
            <T>Retry</T>
          </button>
        </div>
      )}

      {showInitialLoading ? (
        <div className="flex items-center justify-center py-20">
          <div className="text-center">
            <Loader2 className="w-10 h-10 text-accent-cyan animate-spin mx-auto mb-4" />
            <p className="text-text-secondary"><T>Searching packages...</T></p>
          </div>
        </div>
      ) : showEmptyState ? (
        <div className="flex items-center justify-center py-20">
          <div className="text-center max-w-sm">
            <div className="w-20 h-20 mx-auto mb-6 rounded-2xl bg-bg-surface flex items-center justify-center border border-overlay/10">
              <Search className="w-10 h-10 text-text-muted" />
            </div>
            <h3 className="text-text-primary font-semibold text-lg mb-2">
              <T>No packages matching</T> &ldquo;{searchQuery}&rdquo;
            </h3>
            <p className="text-text-secondary text-sm mb-6">
              <T>Check your spelling or try a broader term. You can also browse categories to discover apps.</T>
            </p>
            <div className="flex items-center justify-center gap-3">
              <button
                onClick={() => setSearchQuery('')}
                className="px-4 py-2 text-sm font-medium text-text-primary bg-bg-elevated hover:bg-overlay/5 rounded-lg border border-overlay/10 transition-colors"
              >
                <T>Clear Search</T>
              </button>
              <button
                onClick={() => { setSearchQuery(''); setSelectedCategory(null); }}
                className="px-4 py-2 text-sm font-medium text-white bg-accent-cyan hover:bg-accent-cyan-dim rounded-lg border-0 transition-colors"
              >
                <T>Browse All</T>
              </button>
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-[280px_minmax(0,1fr)]">
            <aside className="hidden lg:block lg:sticky lg:top-[5.25rem] self-start">
              {renderFilterPanel('deployed-help')}
            </aside>

            <div className="min-w-0 space-y-10">
              <section ref={resultsSectionRef} className="space-y-4">
                {/* Category breadcrumb */}
                {showCategoryResults && (
                  <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-sm">
                    <button
                      onClick={() => setSelectedCategory(null)}
                      className="text-text-secondary hover:text-accent-cyan transition-colors"
                    >
                      <T>App Catalog</T>
                    </button>
                    <ChevronRight className="w-3.5 h-3.5 text-text-muted" />
                    <span className="text-text-primary font-medium">{activeCategoryLabel}</span>
                  </nav>
                )}

                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    {showSearchResults ? (
                      <Search className="w-5 h-5 text-accent-cyan" />
                    ) : showCategoryResults ? (
                      <Tags className="w-5 h-5 text-accent-violet" />
                    ) : (
                      <LayoutGrid className="w-5 h-5 text-accent-violet" />
                    )}

                    <h2 ref={resultsHeading} tabIndex={-1} className="text-xl font-bold tracking-tight text-text-primary">
                      {deployedOnly
                        ? <T>Deployed by you</T>
                        : showSearchResults
                        ? <T>Search Results</T>
                        : showCategoryResults
                        ? activeCategoryLabel
                        : <T>All Apps</T>}
                    </h2>
                  </div>
                  {!showSearchResults && (
                    <p className="text-sm text-text-secondary">
                      <T>Sorted by</T> <span className="font-medium text-text-primary">{activeSortLabel}</span>
                    </p>
                  )}
                </div>

                {deployedOnly ? (
                  <div ref={resultsContentRef} className="scroll-mt-44 space-y-4 text-sm text-text-secondary">
                    {personal.isError ? (
                      <div role="alert" className="flex items-center gap-3">
                        <T>Could not load your deployed apps.</T>
                        <button type="button" disabled={personal.isFetching} onClick={() => void personal.refetch()}
                          className="rounded-lg border border-overlay/10 px-3 py-2 font-medium text-text-primary disabled:opacity-50">
                          <T>Retry</T>
                        </button>
                      </div>
                    ) : (
                      <div role="status">
                        {personal.isPending ? <T>Loading your deployed apps...</T>
                          : loadedCount === 1 ? <T>Showing 1 deployed app</T>
                          : loadedCount > 1 ? <T>Showing <Var>{loadedCount}</Var> deployed apps</T>
                          : hasSearched || selectedCategory ? <T>None of your deployed apps match these filters.</T>
                          : <T>You have not deployed any catalog apps with IntuneGet in this tenant yet.</T>}
                      </div>
                    )}
                    {personal.isSuccess && !loadedCount && (hasSearched || selectedCategory) && (
                      <button type="button" className="font-medium text-accent-cyan underline"
                        onClick={() => { setSearchQuery(''); resetFilters(); }}>
                        <T>Reset filters</T>
                      </button>
                    )}
                    {personal.isSuccess && missingCount > 0 && (
                      <p>
                        {missingCount === 1
                          ? <T>1 deployed app is not shown because it is not in this catalog. See <Link className="underline" href="/dashboard/uploads">Deployments</Link>.</T>
                          : <T><Var>{missingCount}</Var> deployed apps are not shown because they are not in this catalog. See <Link className="underline" href="/dashboard/uploads">Deployments</Link>.</T>}
                      </p>
                    )}
                    {loadedCount > 0 && renderPackages(visiblePackages, 'deployed')}
                  </div>
                ) : showSearchResults ? (
                  <div ref={resultsContentRef} className="scroll-mt-44">
                    {renderPackages(visiblePackages, 'search')}
                  </div>
                ) : isLoadingInfinite && allPackages.length === 0 ? (
                  <div ref={resultsContentRef} className="scroll-mt-44">
                    {renderLoadingSkeletons()}
                  </div>
                ) : (
                  <>
                    <div ref={resultsContentRef} className="scroll-mt-44">
                      {renderPackages(visiblePackages, showCategoryResults ? 'category' : 'browse')}
                    </div>
                    <div ref={loadMoreRef} className="h-20 flex items-center justify-center mt-4" role="status" aria-live="polite">
                      {isFetchingNextPage && (
                        <div className="flex items-center gap-3 text-text-secondary">
                          <Loader2 className="w-5 h-5 animate-spin text-accent-cyan" />
                          <span className="text-sm"><T>Loading more apps...</T></span>
                        </div>
                      )}
                      {!isBrowseError && !hasNextPage && allPackages.length > 0 && (
                        <p className="text-text-muted text-sm"><T>You&apos;ve seen all the apps</T></p>
                      )}
                    </div>
                  </>
                )}
              </section>

              {isBrowseMode && (
                <section ref={discoveryRef} className={mounted ? 'animate-fade-up stagger-4 space-y-8' : 'space-y-8 opacity-0'}>
                  <div className="flex items-center gap-2">
                    <Sparkles className="w-5 h-5 text-accent-cyan" />
                    <h2 className="text-xl font-bold tracking-tight text-text-primary"><T>Discover</T></h2>
                  </div>

                  <div className="space-y-8">
                    <div className="space-y-4">
                      <h3 className="text-sm font-medium uppercase tracking-wide text-text-muted"><T>Featured</T></h3>
                      <FeaturedApps
                        packages={featuredPackages}
                        onSelect={handleSelectPackage}
                        isLoading={isLoadingFeatured}
                        deployedSet={deployedSet}
                        tenantDeployments={tenantDeployments}
                      />
                    </div>

                    <div className="space-y-8">
                      {collectionCategories.map((category) => (
                        <AppCollection
                          key={category}
                          category={category}
                          onSelect={handleSelectPackage}
                          onSeeAll={handleSeeAll}
                          deployedSet={deployedSet}
                        tenantDeployments={tenantDeployments}
                        />
                      ))}
                    </div>
                  </div>
                </section>
              )}
            </div>
          </div>

          {isMobileFiltersOpen && (
            <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true" aria-labelledby="mobile-filters-title">
              <button
                aria-label="Close filters"
                className="absolute inset-0 bg-black/45 backdrop-blur-sm"
                onClick={() => {
                  setIsMobileFiltersOpen(false);
                  mobileFilterTriggerRef.current?.focus();
                }}
              />
              <div ref={mobileFilterRef} className="absolute left-0 top-0 bottom-0 w-[86%] max-w-sm bg-bg-base border-r border-overlay/10 shadow-2xl flex flex-col">
                <div className="flex items-center justify-between px-4 py-3 border-b border-overlay/10">
                  <h3 id="mobile-filters-title" className="text-sm font-semibold uppercase tracking-wide text-text-primary"><T>Filters</T></h3>
                  <button
                    onClick={() => {
                      setIsMobileFiltersOpen(false);
                      mobileFilterTriggerRef.current?.focus();
                    }}
                    aria-label="Close filters"
                    className="p-1.5 rounded-md text-text-secondary hover:text-text-primary hover:bg-overlay/5"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                <div className="p-4 overflow-y-auto">
                  {renderFilterPanel('mobile-deployed-help')}
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {isCustomAppModalOpen && (
        <CustomAppModal onClose={() => setIsCustomAppModalOpen(false)} />
      )}

      {deploymentIntentId &&
        processedDeploymentIntentRef.current !== deploymentIntentId &&
        (isLoadingDeploymentIntent || isFetchingDeploymentIntent) && (
          <div
            className="fixed inset-0 z-50 overflow-hidden"
            role="dialog"
            aria-modal="true"
            aria-label="Loading selected catalog app"
          >
            <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" aria-hidden="true" />
            <div className="absolute bottom-0 right-0 top-0 flex w-full max-w-2xl items-center justify-center border-l border-overlay/5 bg-bg-surface shadow-2xl">
              <div className="px-6 text-center" role="status" aria-live="polite">
                <Loader2 className="mx-auto mb-4 h-10 w-10 animate-spin text-accent-cyan motion-reduce:animate-none" aria-hidden="true" />
                <p className="font-medium text-text-primary"><T>Opening your selected app</T></p>
                <p className="mt-1 text-sm text-text-secondary">
                  <T>Confirming the exact package in the supported catalog…</T>
                </p>
              </div>
            </div>
          </div>
        )}

      <div role="status" className="fixed bottom-6 left-1/2 z-40 w-[90%] max-w-lg -translate-x-1/2">
        {stopped && <div className="rounded-lg border border-overlay/10 bg-bg-elevated p-4 text-text-primary shadow-lg">
          <T>IntuneGet no longer tracks {stopped.name}. The app is still in Intune.</T>
          {stopped.running && <p><T>An update had already started. If it finishes, the app appears here again and you can remove it again.</T></p>}
          <button type="button" className="ml-2 underline" onClick={() => setStopped(null)}><T>Dismiss</T></button>
        </div>}
      </div>
      {selectedPackage && manifestReady && !isDeployedConfigBlocked && (
        <PackageConfig
          key={startedOver ? configScopeKey + ':start-over' : isSelectedDeployed ? configScopeKey : undefined}
          startedOver={startedOver}
          latestJobId={latestJobId}
          trackedAppCount={trackedAppCount}
          onStopTrackingOpenChange={stopOpen => {
            // A partial removal can clear the badge while the draft is still open.
            if (stopOpen) setOpenedConfig(current => current?.scopeKey === configScopeKey
              ? { ...current, retainEditor: true } : current);
          }}
          onStopTracking={isSelectedDeployed && !startedOver ? running => {
            handleCloseConfig();
            setStopped({ name: selectedPackage.name, running });
            requestAnimationFrame(() => (resultsHeading.current ?? catalogHeading.current)?.focus());
          } : undefined}
          onStartOver={canStartOver ? () => setStartOverScope(configScopeKey) : undefined}
          onRetryPair={!startedOver && pairUnavailable ? () => {
            setOpenedConfig(null);
            void liveConfig.retryPair();
          } : undefined}
          pair={startedOver ? undefined : pair}
          pairDifferences={startedOver ? undefined : pairDifferences}
          package={selectedPackage}
          installers={selectedInstallers}
          versions={selectedVersions}
          onClose={handleCloseConfig}
          isDeployed={isSelectedDeployed && !startedOver}
          deployedConfig={startedOver ? null : deployedConfig}
          intuneAppId={startedOver ? null : intuneAppId}
          exactDeployment={!startedOver && !!targetAppId}
          contentReplacementUnavailable={startedOver ? undefined : contentReplacementUnavailable}
          configurationRefreshNotice={!startedOver && isSelectedDeployed && snapshot && isDeployedConfigError ? (
            <div role="alert" className="rounded-lg border border-status-warning/30 bg-bg-surface p-4">
              <p><T>Could not refresh saved configuration. Your unsaved edits are kept.</T></p>
              {!historyUnavailable && <button type="button" onClick={() => void refetchDeployedConfig()} disabled={isFetchingDeployedConfig} className="mt-2 text-accent-cyan disabled:opacity-50"><T>Retry</T></button>}
            </div>
          ) : null}
          storeManifest={storeManifestData}
        />
      )}

      {selectedPackage && ((isSelectedStoreApp && isLoadingStoreManifest) || (!isSelectedStoreApp && isLoadingInstallers) || (isSelectedDeployed && isDeployedConfigPending && isDeployedConfigBlocked)) && (
        <div className="fixed inset-0 z-50 overflow-hidden" role="dialog" aria-modal="true" aria-label="Loading package details">
          <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={handleCloseConfig} aria-hidden="true" />
          <div className="absolute right-0 top-0 bottom-0 w-full max-w-2xl bg-bg-surface border-l border-overlay/5 shadow-2xl flex items-center justify-center animate-slide-in-right">
            <div className="text-center">
              <div className="relative">
                <Loader2 className="w-10 h-10 text-accent-cyan animate-spin mx-auto mb-4" />
                <div className="absolute inset-0 w-10 h-10 mx-auto blur-xl bg-accent-cyan/30 animate-pulse-glow" />
              </div>
              <p className="text-text-secondary"><T>Loading package details...</T></p>
            </div>
          </div>
        </div>
      )}

      {selectedPackage && manifestReady && isSelectedDeployed && (missingConfig || isDeployedConfigError) && isDeployedConfigBlocked && (
        <SavedConfigurationError historyUnavailable={historyUnavailable} missing={missingConfig} onClose={handleCloseConfig} onRetry={() => void refetchDeployedConfig()} isFetching={isFetchingDeployedConfig} />
      )}



      {selectedPackage && !isSelectedStoreApp && !isLoadingInstallers && selectedInstallers.length === 0 && (
        <div className="fixed inset-0 z-50 overflow-hidden" role="dialog" aria-modal="true" aria-label="No installers found">
          <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={handleCloseConfig} aria-hidden="true" />
          <div className="absolute right-0 top-0 bottom-0 w-full max-w-2xl bg-bg-surface border-l border-overlay/5 shadow-2xl flex items-center justify-center animate-slide-in-right">
            <div className="text-center px-6">
              <div className="w-16 h-16 mx-auto mb-4 rounded-full bg-status-error/10 flex items-center justify-center">
                <Package className="w-8 h-8 text-status-error" />
              </div>
              <h3 className="text-text-primary font-medium mb-2"><T>No installers found</T></h3>
              <p className="text-text-secondary text-sm mb-4">
                {isInstallerError && installerError instanceof Error ? (
                  installerError.message
                ) : (
                  <T>Unable to find installer information for this package version.</T>
                )}
              </p>
              {installerError instanceof ManifestFetchError && installerError.suggestions.length > 0 && (
                <p className="text-text-secondary text-sm mb-4">
                  <T>Suggestions:</T> {installerError.suggestions.join(', ')}
                </p>
              )}
              <button
                onClick={handleCloseConfig}
                className="px-4 py-2 bg-bg-elevated hover:bg-overlay/10 text-text-primary rounded-lg transition-colors"
              >
                <T>Close</T>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Floating bulk action bar */}
      {isBulkSelectMode && selectedCount > 0 && (
        <div className="fixed bottom-20 inset-x-3 z-40 mx-auto flex w-fit max-w-[calc(100vw-1.5rem)] flex-wrap items-center justify-center gap-x-3 gap-y-2 px-4 py-3 sm:px-5 rounded-2xl bg-bg-elevated/95 backdrop-blur-md border border-overlay/10 shadow-2xl">
          <span className="text-sm font-medium text-text-primary whitespace-nowrap">
            {selectedCount} <T>selected</T>
          </span>
          <div className="hidden sm:block w-px h-5 bg-overlay/10" />
          <button
            onClick={handleSelectAllVisible}
            className="text-sm text-text-secondary hover:text-accent-cyan transition-colors whitespace-nowrap"
          >
            <T>Select All</T>
          </button>
          <button
            onClick={handleClearBulkSelection}
            className="text-sm text-text-secondary hover:text-text-primary transition-colors whitespace-nowrap"
          >
            <T>Clear</T>
          </button>
          <div className="hidden sm:block w-px h-5 bg-overlay/10" />
          <button
            onClick={handleBulkQuickAdd}
            disabled={isBulkAdding}
            className="inline-flex items-center gap-2 px-4 py-1.5 rounded-lg bg-accent-cyan hover:bg-accent-cyan-dim text-white text-sm font-medium transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            {isBulkAdding && bulkProgress ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <T>Adding <Var>{bulkProgress.completed}</Var>/<Var>{bulkProgress.total}</Var>...</T>
              </>
            ) : (
              <>
                <Check className="w-4 h-4" />
                <T>Quick Add All</T>
              </>
            )}
          </button>
        </div>
      )}


    </div>
  );
}
