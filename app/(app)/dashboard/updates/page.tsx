'use client';

import type { AutoUpdateScope } from '@/types/update-policies';

import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { T, Var, useLocale } from "gt-next";
import { useMicrosoftAuth } from '@/hooks/useMicrosoftAuth';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { motion, useReducedMotion } from 'framer-motion';
import { toast } from 'sonner';
import {
  RefreshCw,
  AlertTriangle,
  CheckCircle2,
  Package,
  History,
  Search,
  XCircle,
  ArrowUpDown,
  Filter,
  Loader2,
  ArrowRight,
  Info,
  ShieldOff,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
  DropdownMenuLabel,
} from '@/components/ui/dropdown-menu';
import { PageHeader, AnimatedStatCard, StatCardGrid, AnimatedEmptyState } from '@/components/dashboard';
import { UpdateCard, UpdateCardSkeleton, AutoUpdateHistory } from '@/components/updates';
import { AutoUpdateAppsModal } from '@/components/updates/AutoUpdateAppsModal';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  useAvailableUpdates,
  useAutoUpdateHistory,
  useRefreshAvailableUpdates,
  useTriggerUpdate,
  useUpdatePolicy,
  useUpdatePolicies,
} from '@/hooks/use-updates';
import { useMspOptional } from '@/hooks/useMspOptional';
import { useUserSettings } from '@/components/providers/UserSettingsProvider';
import { fadeIn } from '@/lib/animations/variants';
import { cn } from '@/lib/utils';
import { classifyUpdateType } from '@/types/update-policies';
import type { AppUpdatePolicy, AvailableUpdate, TriggerUpdateResponse, UpdatePolicyType, UpdateType } from '@/types/update-policies';

type SortOption = 'name' | 'severity' | 'type' | 'detected';

const sortLabels: Record<SortOption, string> = {
  name: 'Name (A-Z)',
  severity: 'Critical first',
  type: 'Major first',
  detected: 'Oldest first',
};

function isHold(code?: string) {
  return code === 'VERSION_UNAVAILABLE' || code === 'PACKAGE_UNAVAILABLE';
}

export default function UpdatesPage() {
  const router = useRouter();
  const locale = useLocale();
  const { user } = useMicrosoftAuth();
  const [search, setSearch] = useState('');
  const [showCriticalOnly, setShowCriticalOnly] = useState(false);
  const [showUnmanaged, setShowUnmanaged] = useState(false);
  const [updateTypeFilter, setUpdateTypeFilter] = useState<UpdateType | null>(null);
  const [sortBy, setSortBy] = useState<SortOption>('severity');
  const [activeTab, setActiveTab] = useState<'available' | 'history'>('available');
  const [updatingIds, setUpdatingIds] = useState<Set<string>>(new Set());
  const [bulkDialogOpen, setBulkDialogOpen] = useState(false);
  const [autoUpdateModalOpen, setAutoUpdateModalOpen] = useState(false);
  const [newAppDialogOpen, setNewAppDialogOpen] = useState(false);
  const [pendingNewAppUpdate, setPendingNewAppUpdate] = useState<AvailableUpdate | null>(null);
  const [bulkProgress, setBulkProgress] = useState<{
    phase: 'confirm' | 'updating' | 'done';
    held: string[];
    alreadyRunning: string[];
    completed: number;
    failed: number;
    total: number;
    errors: { name: string; error: string }[];
  }>({ phase: 'confirm', completed: 0, failed: 0, held: [], alreadyRunning: [], total: 0, errors: [] });
  const shouldReduceMotion = useReducedMotion();
  const { settings: userSettings } = useUserSettings();
  const { isMspUser, selectedTenantId, managedTenants } = useMspOptional();
  const tenantId = isMspUser ? selectedTenantId || undefined : undefined;
  const refreshScope = JSON.stringify([user?.id ?? null, user?.tenantId ?? null, tenantId ?? null]);
  const [checks, setChecks] = useState<Record<string, { checkedAt?: number; error?: Error; pending?: boolean }>>({});
  const currentRefreshScope = useRef(refreshScope);
  const activeRefreshes = useRef(new Set<string>());
  useEffect(() => { currentRefreshScope.current = refreshScope; }, [refreshScope]);
  const lastCheckedAt = checks[refreshScope]?.checkedAt;
  const refreshError = checks[refreshScope]?.error;
  const refreshPending = checks[refreshScope]?.pending === true;
  const hasGrantedManagedTenants = managedTenants.some(
    (tenant) => tenant.is_active && tenant.consent_status === 'granted' && Boolean(tenant.tenant_id)
  );
  const mspTenantSelectionRequired = isMspUser && hasGrantedManagedTenants && !selectedTenantId;

  // Data hooks
  const {
    data: updatesData,
    isLoading: isLoadingUpdates,
    error: updatesError,
    refetch: refetchUpdates,
    isFetching: isFetchingUpdates,
  } = useAvailableUpdates({
    tenantId,
    criticalOnly: showCriticalOnly,
    includeUnmanaged: showUnmanaged,
  });

  const {
    data: historyData,
    isLoading: isLoadingHistory,
    fetchMore: fetchMoreHistory,
    hasMore: hasMoreHistory,
    error: historyError,
    refetch: refetchHistory,
  } = useAutoUpdateHistory({ tenantId });

  const { refreshUpdates, isRefreshing } = useRefreshAvailableUpdates({ tenantId });
  const { triggerUpdate } = useTriggerUpdate();
  const { updatePolicy } = useUpdatePolicy();
  const { data: policiesData, isLoading: isLoadingPolicies } = useUpdatePolicies(tenantId);

  const updates = updatesData?.updates || [];
  const history = historyData?.history || [];
  const isCheckingUpdates = isLoadingUpdates || isRefreshing || refreshPending || (
    !updatesError && !refreshError && (!updatesData || (updates.length === 0 && lastCheckedAt === undefined))
  );

  // Filter and sort updates
  const filteredUpdates = useMemo(() => {
    let result = updates;

    // Search filter
    if (search.trim()) {
      const searchLower = search.toLowerCase();
      result = result.filter(
        (update) =>
          update.display_name.toLowerCase().includes(searchLower) ||
          update.winget_id.toLowerCase().includes(searchLower)
      );
    }

    // Update type filter
    if (updateTypeFilter) {
      result = result.filter((update) => {
        const type = classifyUpdateType(update.current_version, update.latest_version);
        return type === updateTypeFilter;
      });
    }

    // Sort
    result = [...result].sort((a, b) => {
      switch (sortBy) {
        case 'name':
          return a.display_name.localeCompare(b.display_name);
        case 'severity': {
          // Critical first, then by name
          if (a.is_critical !== b.is_critical) return a.is_critical ? -1 : 1;
          return a.display_name.localeCompare(b.display_name);
        }
        case 'type': {
          // Major > Minor > Patch
          const typeOrder: Record<string, number> = { major: 0, minor: 1, patch: 2 };
          const aType = classifyUpdateType(a.current_version, a.latest_version);
          const bType = classifyUpdateType(b.current_version, b.latest_version);
          const diff = typeOrder[aType] - typeOrder[bType];
          return diff !== 0 ? diff : a.display_name.localeCompare(b.display_name);
        }
        case 'detected':
          return new Date(a.detected_at).getTime() - new Date(b.detected_at).getTime();
        default:
          return 0;
      }
    });

    return result;
  }, [updates, search, updateTypeFilter, sortBy]);

  // Stats
  const availableCount = updates.length;
  const criticalCount = updates.filter((u) => u.is_critical).length;
  // Every app with auto-update enabled for this tenant, not just the ones
  // that currently have an update pending. Backs both the stat card count
  // and the card's click-through list.
  const autoUpdatePolicies = ((policiesData?.policies || []) as AppUpdatePolicy[]).filter(
    (p) => p.policy_type === 'auto_update' && p.is_enabled
  );
  const autoUpdateCount = autoUpdatePolicies.length;
  const recentAutoUpdates = history.filter(
    (h) => h.status === 'completed' && isWithinDays(h.completed_at, 7)
  ).length;
  const failedUpdates = history.filter(
    (h) => h.status === 'failed' && isWithinDays(h.triggered_at, 7)
  ).length;

  // Eligible updates for bulk action (exclude ignore and pinned).
  // "Update All" never includes unmanaged (fuzzy-matched) apps -- even when the
  // user has opted to view them -- to avoid mass-updating mismatched/customized apps.
  const bulkCandidates = filteredUpdates.filter(
    (u) =>
      u.is_managed &&
      u.policy?.policy_type !== 'ignore' &&
      u.policy?.policy_type !== 'pin_version'
  );

  const eligibleForBulkUpdate = bulkCandidates.filter(update => !update.hold);
  const heldNames = bulkCandidates.filter(update => update.hold).map(update => update.display_name);

  // Update type counts for filter
  const updateTypeCounts = useMemo(() => {
    const counts = { major: 0, minor: 0, patch: 0 };
    for (const u of updates) {
      const type = classifyUpdateType(u.current_version, u.latest_version);
      counts[type]++;
    }
    return counts;
  }, [updates]);

  // Oldest critical update age
  const oldestCriticalAge = (() => {
    const criticals = updates.filter((u) => u.is_critical);
    if (criticals.length === 0) return null;
    const oldest = criticals.reduce((prev, curr) =>
      new Date(prev.detected_at) < new Date(curr.detected_at) ? prev : curr
    );
    const days = Math.floor(
      (Date.now() - new Date(oldest.detected_at).getTime()) / (1000 * 60 * 60 * 24)
    );
    if (days === 0) return 'detected today';
    if (days === 1) return 'oldest: 1 day ago';
    return `oldest: ${days} days ago`;
  })();

  // Handlers
  const executeTriggerUpdate = useCallback(async (update: AvailableUpdate) => {
    setUpdatingIds((prev) => new Set(prev).add(update.id));
    try {
      const response = await triggerUpdate({
        winget_id: update.winget_id,
        tenant_id: update.tenant_id,
        intune_app_id: update.intune_app_id,
      });
      const result = response.results.find((r) => r.winget_id === update.winget_id &&
        r.tenant_id === update.tenant_id && r.intune_app_id === update.intune_app_id);
      if (result?.success) {
        router.push('/dashboard/uploads');
      } else if (isHold(result?.code)) {
        toast.info('This version is on hold. Your deployed version stays in place.');
        void refetchUpdates();
      } else if (result?.code === 'UPDATE_IN_PROGRESS') {
        toast.info(result.error);
      } else {
        toast.error(result?.error || 'The update could not be triggered.');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The update could not be triggered.';
      toast.error(message);
    } finally {
      setUpdatingIds((prev) => {
        const next = new Set(prev);
        next.delete(update.id);
        return next;
      });
    }
  }, [triggerUpdate, router, refetchUpdates]);

  const handleTriggerUpdate = useCallback(async (update: AvailableUpdate) => {
    // Confirm before updating an app that is new to IntuneGet OR not managed by
    // it (fuzzy-matched) -- the latter may be a mismatched package or carry local
    // customizations that a standard update could overwrite.
    if (!update.has_prior_deployment || !update.is_managed) {
      setPendingNewAppUpdate(update);
      setNewAppDialogOpen(true);
      return;
    }
    await executeTriggerUpdate(update);
  }, [executeTriggerUpdate]);

  const handleConfirmNewApp = useCallback(async () => {
    setNewAppDialogOpen(false);
    const updateToTrigger = pendingNewAppUpdate;
    setPendingNewAppUpdate(null);
    if (updateToTrigger) {
      await executeTriggerUpdate(updateToTrigger);
    }
  }, [pendingNewAppUpdate, executeTriggerUpdate]);

  // The confirmation dialog doubles as an "unmanaged app" warning when the
  // pending update is for an app IntuneGet did not deploy/claim/map.
  const pendingIsUnmanaged = !!pendingNewAppUpdate && !pendingNewAppUpdate.is_managed;

  const handlePolicyChange = useCallback(async (
    update: AvailableUpdate,
    policyType: UpdatePolicyType,
    scope?: AutoUpdateScope
  ) => {
    try {
      if (scope !== undefined) {
        if (!update.policy) throw new Error('No saved policy to update');
        await updatePolicy({ id: update.policy.id, auto_update_scope: scope });
      } else await updatePolicy({
        winget_id: update.winget_id,
        tenant_id: update.tenant_id,
        policy_type: policyType,
      });
      refetchUpdates();
    } catch (err) {
      // Surface the failure instead of silently swallowing it; don't refetch
      // stale data on failure.
      toast.error(
        err instanceof Error ? err.message : 'Failed to update the policy. Please try again.'
      );
    }
  }, [updatePolicy, refetchUpdates]);

  const handleBulkUpdate = useCallback(async () => {
    const total = eligibleForBulkUpdate.length;
    setBulkProgress({ phase: 'updating', completed: 0, failed: 0, held: [], alreadyRunning: [], total, errors: [] });
    setUpdatingIds(new Set(eligibleForBulkUpdate.map((u) => u.id)));

    const held: string[] = [];
    const alreadyRunning: string[] = [];
    let completed = 0;
    let failed = 0;
    const errors: { name: string; error: string }[] = [];

    try {
      // Use bulk API - batch into groups of 10 (API limit)
      const batchSize = 10;
      for (let i = 0; i < eligibleForBulkUpdate.length; i += batchSize) {
        const batch = eligibleForBulkUpdate.slice(i, i + batchSize);
        try {
          const response: TriggerUpdateResponse = await triggerUpdate({
            updates: batch.map((u) => ({
              winget_id: u.winget_id,
              tenant_id: u.tenant_id,
              intune_app_id: u.intune_app_id,
            })),
          });
          completed += response.triggered;
          failed += response.failed;
          for (const result of response.results) {
            if (!result.success) {
              const app = batch.find((u) => u.winget_id === result.winget_id &&
                u.tenant_id === result.tenant_id && u.intune_app_id === result.intune_app_id);
              if (isHold(result.code)) {
                held.push(app?.display_name || result.winget_id);
                failed--;
                continue;
              }
              if (result.code === 'UPDATE_IN_PROGRESS') {
                alreadyRunning.push(app?.display_name || result.winget_id);
                continue;
              }
              errors.push({ name: app?.display_name || result.winget_id, error: result.error || 'The update could not be triggered.' });
            }
          }
        } catch (err) {
          // Entire batch failed
          failed += batch.length;
          errors.push({
            name: `Batch of ${batch.length} apps`,
            error: err instanceof Error ? err.message : 'Request failed',
          });
        }
        setBulkProgress({ phase: 'updating', completed, failed, total, errors, alreadyRunning, held });
      }
    } finally {
      setUpdatingIds(new Set());
      setBulkProgress({ phase: 'done', completed, failed, total, errors, alreadyRunning, held });
    }
    if (held.length) void refetchUpdates();
  }, [eligibleForBulkUpdate, triggerUpdate, refetchUpdates]);

  const hasTriggeredAutoRefresh = useRef(new Set<string>());
  const handleRefresh = useCallback(async () => {
    if (activeRefreshes.current.has(refreshScope)) return;
    activeRefreshes.current.add(refreshScope);
    const updateCheck = (patch: { checkedAt?: number; error?: Error; pending?: boolean }) => {
      setChecks(previous => ({ ...previous, [refreshScope]: { ...previous[refreshScope], ...patch } }));
    };
    updateCheck({ error: undefined, pending: true });
    const scopeWasAbandoned = () => {
      if (currentRefreshScope.current === refreshScope) return false;
      if (lastCheckedAt === undefined) hasTriggeredAutoRefresh.current.delete(refreshScope);
      return true;
    };
    try {
      await refreshUpdates();
      // The query observer follows the current account and tenant.
      if (scopeWasAbandoned()) return;
      const result = await refetchUpdates();
      if (scopeWasAbandoned()) return;
      if (result.error) throw result.error;
      updateCheck({ checkedAt: Date.now(), error: undefined });
    } catch (error) {
      updateCheck({ error: error instanceof Error ? error : new Error('Failed to check for updates. Please try again.') });
    } finally {
      activeRefreshes.current.delete(refreshScope);
      updateCheck({ pending: false });
    }
  }, [refreshUpdates, refetchUpdates, refreshScope, lastCheckedAt]);

  // Auto-refresh when initial load returns empty results
  useEffect(() => {
    if (
      !isLoadingUpdates &&
      !isRefreshing &&
      !hasTriggeredAutoRefresh.current.has(refreshScope) &&
      !updatesError && updatesData !== undefined &&
      !mspTenantSelectionRequired &&
      updates.length === 0
    ) {
      hasTriggeredAutoRefresh.current.add(refreshScope);
      void handleRefresh();
    }
  }, [isLoadingUpdates, isRefreshing, mspTenantSelectionRequired, updates.length, handleRefresh, refreshScope, updatesError, updatesData]);

  // Check if any filters are active
  const hasActiveFilters = search.trim() !== '' || showCriticalOnly || updateTypeFilter !== null;

  const clearAllFilters = () => {
    setSearch('');
    setShowCriticalOnly(false);
    setUpdateTypeFilter(null);
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <PageHeader
        title={<T>App Updates</T>}
        description={<><T>Manage app updates and auto-update policies</T>{lastCheckedAt !== undefined && (
          <span className="block text-xs mt-1"><T>Last successful check</T>: <time dateTime={new Date(lastCheckedAt).toISOString()}>{new Date(lastCheckedAt).toLocaleString(locale)}</time></span>
        )}</>}
        gradient
        gradientColors="cyan"
        actions={
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              onClick={() => {
                void handleRefresh();
              }}
              disabled={isFetchingUpdates || isRefreshing || refreshPending}
              className="text-text-secondary hover:text-text-primary"
            >
              <RefreshCw
                className={cn(
                  'w-4 h-4 mr-2',
                  (isFetchingUpdates || isRefreshing || refreshPending) && 'animate-spin'
                )}
              />
              <T>Refresh</T>
            </Button>
            {(eligibleForBulkUpdate.length > 0 || bulkDialogOpen) && (
              <>
                <Button
                  onClick={() => {
                    setBulkProgress({ phase: 'confirm', completed: 0, failed: 0, held: [], alreadyRunning: [], total: eligibleForBulkUpdate.length, errors: [] });
                    setBulkDialogOpen(true);
                  }}
                  className="bg-accent-cyan hover:bg-accent-cyan-bright text-bg-deepest font-medium"
                >
                  <T>Update All</T> ({eligibleForBulkUpdate.length})
                </Button>
                <Dialog
                  open={bulkDialogOpen}
                  onOpenChange={(open) => {
                    if (!open && bulkProgress.phase === 'updating') return;
                    setBulkDialogOpen(open);
                  }}
                >
                  <DialogContent
                    className="bg-bg-surface border-overlay/10"
                    hideCloseButton={bulkProgress.phase === 'updating'}
                    onInteractOutside={(e) => {
                      if (bulkProgress.phase === 'updating') e.preventDefault();
                    }}
                  >
                    {bulkProgress.phase === 'confirm' && (
                      <>
                        <DialogHeader>
                          <DialogTitle>
                            <T>Update <Var>{eligibleForBulkUpdate.length}</Var> app{eligibleForBulkUpdate.length !== 1 ? 's' : ''}?</T>
                          </DialogTitle>
                          <DialogDescription asChild>
                            <div>
                              <span className="block mb-2">
                                <T>This will trigger updates for the following apps:</T>
                              </span>
                              {heldNames.length > 0 && (
                                <span className="block mb-2 max-h-24 overflow-y-auto break-words text-text-secondary">
                                  {heldNames.length === 1 ? <T>1 app is on hold and not included: <Var>{heldNames[0]}</Var>.</T>
                                    : <T><Var>{heldNames.length}</Var> apps are on hold and not included: <Var>{heldNames.join(', ')}</Var>.</T>}
                                </span>
                              )}
                              {eligibleForBulkUpdate.some(u => classifyUpdateType(u.current_version, u.latest_version) === 'major') && (
                                <span className="flex items-center gap-2 px-3 py-2 mb-2 bg-status-warning/10 border border-status-warning/20 rounded-lg text-sm text-status-warning">
                                  <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                                  <T>Includes major version updates -- review carefully</T>
                                </span>
                              )}
                              {(() => {
                                const newAppsCount = eligibleForBulkUpdate.filter(u => !u.has_prior_deployment).length;
                                if (newAppsCount === 0) return null;
                                return (
                                  <span className="flex items-center gap-2 px-3 py-2 mb-2 bg-violet-500/10 border border-violet-500/20 rounded-lg text-sm text-violet-500">
                                    <Info className="w-4 h-4 flex-shrink-0" />
                                    <T><Var>{newAppsCount}</Var> app{newAppsCount !== 1 ? 's' : ''} will have new app objects created in Intune (not previously deployed through IntuneGet)</T>
                                  </span>
                                );
                              })()}
                              <span className="block max-h-40 overflow-y-auto space-y-1">
                                {eligibleForBulkUpdate.map(u => {
                                  const type = classifyUpdateType(u.current_version, u.latest_version);
                                  return (
                                    <span key={u.id} className="flex items-center gap-2 text-sm text-text-muted">
                                      <span className={cn(
                                        'text-[10px] font-bold uppercase tracking-wide px-1 py-0.5 rounded border',
                                        type === 'major' ? 'text-status-warning bg-status-warning/10 border-status-warning/20' :
                                        type === 'minor' ? 'text-accent-cyan bg-accent-cyan/10 border-accent-cyan/20' :
                                        'text-text-muted bg-overlay/5 border-overlay/10'
                                      )}>
                                        {type}
                                      </span>
                                      {u.display_name} ({u.current_version} &rarr; {u.latest_version})
                                      {!u.has_prior_deployment && (
                                        <span className="text-[10px] font-bold uppercase tracking-wide px-1 py-0.5 rounded border text-violet-500 bg-violet-500/10 border-violet-500/20">
                                          NEW
                                        </span>
                                      )}
                                    </span>
                                  );
                                })}
                              </span>
                            </div>
                          </DialogDescription>
                        </DialogHeader>
                        <DialogFooter>
                          <Button
                            variant="ghost"
                            onClick={() => setBulkDialogOpen(false)}
                            className="border-overlay/10 text-text-secondary hover:bg-overlay/5"
                          >
                            <T>Cancel</T>
                          </Button>
                          <Button
                            onClick={() => void handleBulkUpdate()}
                            className="bg-accent-cyan hover:bg-accent-cyan-bright text-bg-deepest font-medium"
                          >
                            <T>Update All</T>
                          </Button>
                        </DialogFooter>
                      </>
                    )}

                    {bulkProgress.phase === 'updating' && (
                      <>
                        <DialogHeader>
                          <DialogTitle>
                            <T>Updating apps...</T>
                          </DialogTitle>
                          <DialogDescription>
                            <T>Processing <Var>{bulkProgress.completed + bulkProgress.failed + bulkProgress.held.length + bulkProgress.alreadyRunning.length}</Var> of <Var>{bulkProgress.total}</Var> apps</T>
                          </DialogDescription>
                        </DialogHeader>
                        <div className="px-6 pb-6 space-y-4">
                          <div className="w-full h-2 bg-overlay/10 rounded-full overflow-hidden">
                            <div
                              className="h-full bg-accent-cyan rounded-full transition-all duration-300"
                              style={{ width: `${bulkProgress.total > 0 ? ((bulkProgress.completed + bulkProgress.failed + bulkProgress.held.length + bulkProgress.alreadyRunning.length) / bulkProgress.total) * 100 : 0}%` }}
                            />
                          </div>
                          <div className="flex items-center justify-center gap-2 text-sm text-text-secondary">
                            <Loader2 className="w-4 h-4 animate-spin text-accent-cyan" />
                            <span>
                              {bulkProgress.completed} <T>triggered</T>
                              {bulkProgress.failed > 0 && (
                                <span className="text-status-error">, {bulkProgress.failed} <T>failed</T></span>
                              )}
                            </span>
                          </div>
                        </div>
                      </>
                    )}

                    {bulkProgress.phase === 'done' && (
                      <>
                        <DialogHeader>
                          <DialogTitle>
                            {bulkProgress.failed > 0 ? <T>Updates completed with errors</T>
                              : bulkProgress.held.length ? <T>Some updates are on hold</T>
                              : bulkProgress.alreadyRunning.length ? <T>Some updates were already in progress</T>
                              : <T>All updates triggered</T>}
                          </DialogTitle>
                          <DialogDescription>
                            <T><Var>{bulkProgress.completed}</Var> of <Var>{bulkProgress.total}</Var> app{bulkProgress.total !== 1 ? 's' : ''} triggered successfully</T>
                          </DialogDescription>
                        </DialogHeader>
                        <div className="px-6 pb-2 space-y-3">
                          <div className="flex items-center gap-4 text-sm">
                            {bulkProgress.completed > 0 && (
                              <span className="flex items-center gap-1.5 text-status-success">
                                <CheckCircle2 className="w-4 h-4" />
                                {bulkProgress.completed} <T>triggered</T>
                              </span>
                            )}
                            {bulkProgress.failed > 0 && (
                              <span className="flex items-center gap-1.5 text-status-error">
                                <XCircle className="w-4 h-4" />
                                {bulkProgress.failed} <T>failed</T>
                              </span>
                            )}
                          </div>
                          {bulkProgress.held.length > 0 && (
                            <p className="text-sm max-h-32 overflow-y-auto break-words"><T>On hold: <Var>{bulkProgress.held.join(', ')}</Var></T></p>
                          )}
                          {bulkProgress.alreadyRunning.length > 0 && (
                            <p className="text-sm"><T>Already in progress</T>: {bulkProgress.alreadyRunning.join(', ')}</p>
                          )}
                          {bulkProgress.errors.length > 0 && (
                            <div className="max-h-32 overflow-y-auto space-y-1">
                              {bulkProgress.errors.map((err, i) => (
                                <div key={i} className="flex items-start gap-2 text-xs text-status-error bg-status-error/5 border border-status-error/10 rounded-md px-2.5 py-1.5">
                                  <XCircle className="w-3 h-3 mt-0.5 flex-shrink-0" />
                                  <span><span className="font-medium">{err.name}:</span> {err.error}</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                        <DialogFooter>
                          <Button
                            variant="ghost"
                            onClick={() => setBulkDialogOpen(false)}
                            className="text-text-secondary hover:bg-overlay/5"
                          >
                            <T>Close</T>
                          </Button>
                          {bulkProgress.completed > 0 && (
                            <Button
                              onClick={() => {
                                setBulkDialogOpen(false);
                                router.push('/dashboard/uploads');
                              }}
                              className="bg-accent-cyan hover:bg-accent-cyan-bright text-bg-deepest font-medium"
                            >
                              <T>View Uploads</T>
                              <ArrowRight className="w-4 h-4 ml-1.5" />
                            </Button>
                          )}
                        </DialogFooter>
                      </>
                    )}
                  </DialogContent>
                </Dialog>
              </>
            )}
          </div>
        }
      />

      {/* New App Info Dialog */}
      <Dialog open={newAppDialogOpen} onOpenChange={setNewAppDialogOpen}>
        <DialogContent className="bg-bg-surface border-overlay/10">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {pendingIsUnmanaged ? (
                <>
                  <AlertTriangle className="w-5 h-5 text-status-warning" />
                  <T>Update app not managed by IntuneGet?</T>
                </>
              ) : (
                <>
                  <Info className="w-5 h-5 text-violet-500" />
                  <T>Create new app in Intune</T>
                </>
              )}
            </DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-3 pt-1">
                {pendingIsUnmanaged ? (
                  <>
                    <p>
                      <T><Var><span className="font-medium text-text-primary">{pendingNewAppUpdate?.display_name}</span></Var> was matched
                      to this Winget package automatically and is not managed by IntuneGet.</T>
                    </p>
                    <ul className="space-y-1.5 text-sm">
                      <li className="flex items-start gap-2">
                        <span className="mt-1 w-1 h-1 rounded-full bg-status-warning flex-shrink-0" />
                        <T>The match may be incorrect, or the app may use custom installers or steps</T>
                      </li>
                      <li className="flex items-start gap-2">
                        <span className="mt-1 w-1 h-1 rounded-full bg-status-warning flex-shrink-0" />
                        <T>Updating with the standard package could overwrite those customizations</T>
                      </li>
                      <li className="flex items-start gap-2">
                        <span className="mt-1 w-1 h-1 rounded-full bg-status-warning flex-shrink-0" />
                        <T>Only continue if you are sure this is the correct package</T>
                      </li>
                    </ul>
                  </>
                ) : (
                  <>
                <p>
                  <T><Var><span className="font-medium text-text-primary">{pendingNewAppUpdate?.display_name}</span></Var> was not
                  originally deployed through IntuneGet.</T>
                </p>
                <ul className="space-y-1.5 text-sm">
                  <li className="flex items-start gap-2">
                    <span className="mt-1 w-1 h-1 rounded-full bg-violet-500 flex-shrink-0" />
                    <T>A new app object will be created in Intune</T>
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="mt-1 w-1 h-1 rounded-full bg-violet-500 flex-shrink-0" />
                    <T>The existing app in Intune will not be modified</T>
                  </li>
                  {userSettings.carryOverAssignments ? (
                    <li className="flex items-start gap-2">
                      <span className="mt-1 w-1 h-1 rounded-full bg-violet-500 flex-shrink-0" />
                      <T>Assignments will be carried over from the existing app</T>
                    </li>
                  ) : (
                    <>
                      <li className="flex items-start gap-2">
                        <span className="mt-1 w-1 h-1 rounded-full bg-violet-500 flex-shrink-0" />
                        <T>You will need to assign groups after deployment</T>
                      </li>
                      <li className="flex items-start gap-2">
                        <span className="mt-1 w-1 h-1 rounded-full bg-violet-500 flex-shrink-0" />
                        <T>You can enable automatic assignment carryover in</T>{' '}
                        <Link href="/dashboard/settings" className="text-accent-cyan hover:text-accent-cyan-bright transition-colors underline underline-offset-2">
                          <T>Settings</T>
                        </Link>
                      </li>
                    </>
                  )}
                </ul>
                  </>
                )}
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => {
                setNewAppDialogOpen(false);
                setPendingNewAppUpdate(null);
              }}
              className="border-overlay/10 text-text-secondary hover:bg-overlay/5"
            >
              <T>Cancel</T>
            </Button>
            <Button
              onClick={() => void handleConfirmNewApp()}
              className={cn(
                'text-white font-medium',
                pendingIsUnmanaged
                  ? 'bg-status-warning hover:bg-status-warning/90'
                  : 'bg-violet-600 hover:bg-violet-700'
              )}
            >
              {pendingIsUnmanaged ? <T>Update anyway</T> : <T>Create New App</T>}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Critical Updates Banner */}
      {criticalCount > 0 && (
        <motion.div
          variants={shouldReduceMotion ? undefined : fadeIn}
          initial={shouldReduceMotion ? { opacity: 1 } : 'hidden'}
          animate={shouldReduceMotion ? { opacity: 1 } : 'visible'}
          role="alert"
          className="glass-light rounded-xl p-4 border-l-[3px] border-l-status-warning border-t border-r border-b border-black/[0.08] bg-gradient-to-r from-status-warning/5 to-transparent"
        >
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <AlertTriangle className="w-5 h-5 text-status-warning flex-shrink-0" />
              <p className="text-sm font-medium text-text-primary">
                <T><Var>{criticalCount}</Var> critical update{criticalCount !== 1 ? 's' : ''} require{criticalCount === 1 ? 's' : ''} attention</T>
                {oldestCriticalAge && (
                  <span className="text-text-muted font-normal ml-2">
                    ({oldestCriticalAge})
                  </span>
                )}
              </p>
            </div>
            {!showCriticalOnly && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setShowCriticalOnly(true)}
                className="text-status-warning hover:text-status-warning hover:bg-status-warning/10 text-xs font-medium flex-shrink-0"
              >
                <T>View Critical</T>
              </Button>
            )}
          </div>
        </motion.div>
      )}

      {/* Stats Cards */}
      <StatCardGrid columns={4}>
        <AnimatedStatCard
          title={<T>Available Updates</T>}
          value={availableCount}
          icon={Package}
          color="cyan"
          delay={0}
          loading={isCheckingUpdates}
          onClick={() => {
            setActiveTab('available');
            setShowCriticalOnly(false);
          }}
        />
        <AnimatedStatCard
          title={<T>Critical Updates</T>}
          value={criticalCount}
          icon={AlertTriangle}
          color={criticalCount > 0 ? 'warning' : 'neutral'}
          delay={0.1}
          loading={isCheckingUpdates}
          description={oldestCriticalAge || undefined}
          onClick={() => {
            setActiveTab('available');
            setShowCriticalOnly(true);
          }}
          isActive={activeTab === 'available' && showCriticalOnly}
        />
        <AnimatedStatCard
          title={<T>Auto-Update Enabled</T>}
          value={autoUpdateCount}
          icon={RefreshCw}
          color="success"
          delay={0.2}
          loading={isLoadingPolicies}
          onClick={() => setAutoUpdateModalOpen(true)}
        />
        <AnimatedStatCard
          title={<T>Updated (7 days)</T>}
          value={recentAutoUpdates}
          icon={CheckCircle2}
          color="violet"
          delay={0.3}
          loading={isLoadingHistory}
          description={failedUpdates > 0 ? `${failedUpdates} failed` : undefined}
          onClick={() => setActiveTab('history')}
        />
      </StatCardGrid>

      {/* Tabs */}
      <Tabs
        value={activeTab}
        onValueChange={(v: string) => setActiveTab(v as 'available' | 'history')}
      >
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 mb-6">
          <TabsList className="glass-light border border-overlay/5">
            <TabsTrigger value="available" className="data-[state=active]:bg-overlay/10">
              <Package className="w-4 h-4 mr-2" />
              <T>Available</T>
              {!isLoadingUpdates && availableCount > 0 && (
                <span className="ml-1.5 text-[11px] font-medium bg-overlay/[0.08] px-1.5 py-0.5 rounded-md tabular-nums">
                  {availableCount}
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger value="history" className="data-[state=active]:bg-overlay/10">
              <History className="w-4 h-4 mr-2" />
              <T>History</T>
              {!isLoadingHistory && history.length > 0 && (
                <span className="ml-1.5 text-[11px] font-medium bg-overlay/[0.08] px-1.5 py-0.5 rounded-md tabular-nums">
                  {history.length}
                </span>
              )}
            </TabsTrigger>
          </TabsList>
        </div>

        {/* Available Updates Tab */}
        <TabsContent value="available" className="mt-0">
          {/* Search & Filter Toolbar */}
          {activeTab === 'available' && !mspTenantSelectionRequired && (
            <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3 mb-4">
              {/* Search */}
              <div className="relative flex-1 w-full">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-text-muted" />
                <Input
                  placeholder="Search by name or package ID..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="pl-9 bg-bg-elevated border-overlay/10 text-text-primary placeholder:text-text-muted"
                />
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                {/* Critical filter */}
                <Button
                  variant={showCriticalOnly ? 'default' : 'ghost'}
                  size="sm"
                  onClick={() => setShowCriticalOnly(!showCriticalOnly)}
                  className={cn(
                    'h-8 text-xs',
                    showCriticalOnly
                      ? 'bg-status-warning/20 text-status-warning hover:bg-status-warning/30 border border-status-warning/20'
                      : 'text-text-secondary hover:text-text-primary'
                  )}
                >
                  <AlertTriangle className="w-3.5 h-3.5 mr-1.5" />
                  <T>Critical</T>
                  {criticalCount > 0 && (
                    <span className="ml-1 tabular-nums">{criticalCount}</span>
                  )}
                </Button>

                {/* Show unmanaged (fuzzy-matched) apps -- hidden by default and
                    always excluded from Update All to avoid mismatched updates */}
                <Button
                  variant={showUnmanaged ? 'default' : 'ghost'}
                  size="sm"
                  onClick={() => setShowUnmanaged(!showUnmanaged)}
                  title="Show updates for apps that were matched automatically and are not managed by IntuneGet. Hidden by default and never included in Update All."
                  className={cn(
                    'h-8 text-xs',
                    showUnmanaged
                      ? 'bg-accent-violet/20 text-accent-violet hover:bg-accent-violet/30 border border-accent-violet/20'
                      : 'text-text-secondary hover:text-text-primary'
                  )}
                >
                  <ShieldOff className="w-3.5 h-3.5 mr-1.5" />
                  <T>Unmanaged</T>
                </Button>

                {/* Update type filter */}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant={updateTypeFilter ? 'default' : 'ghost'}
                      size="sm"
                      className={cn(
                        'h-8 text-xs',
                        updateTypeFilter
                          ? 'bg-accent-cyan/20 text-accent-cyan hover:bg-accent-cyan/30 border border-accent-cyan/20'
                          : 'text-text-secondary hover:text-text-primary'
                      )}
                    >
                      <Filter className="w-3.5 h-3.5 mr-1.5" />
                      {updateTypeFilter ? <T>{updateTypeFilter.charAt(0).toUpperCase() + updateTypeFilter.slice(1)}</T> : <T>Type</T>}
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-44 bg-bg-elevated border-overlay/10 shadow-soft-lg">
                    <DropdownMenuLabel className="text-[11px] text-text-muted uppercase tracking-wide"><T>Update Type</T></DropdownMenuLabel>
                    <DropdownMenuSeparator className="bg-overlay/[0.06]" />
                    <DropdownMenuItem
                      onClick={() => setUpdateTypeFilter(null)}
                      className={cn('text-sm', !updateTypeFilter && 'text-accent-cyan')}
                    >
                      <T>All types</T>
                      {!updateTypeFilter && <CheckCircle2 className="w-3.5 h-3.5 ml-auto text-accent-cyan" />}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() => setUpdateTypeFilter('major')}
                      className={cn('text-sm', updateTypeFilter === 'major' && 'text-status-warning')}
                    >
                      <T>Major</T>
                      <span className="ml-auto text-[11px] text-text-muted tabular-nums">{updateTypeCounts.major}</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() => setUpdateTypeFilter('minor')}
                      className={cn('text-sm', updateTypeFilter === 'minor' && 'text-accent-cyan')}
                    >
                      <T>Minor</T>
                      <span className="ml-auto text-[11px] text-text-muted tabular-nums">{updateTypeCounts.minor}</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() => setUpdateTypeFilter('patch')}
                      className={cn('text-sm', updateTypeFilter === 'patch' && 'text-status-success')}
                    >
                      <T>Patch</T>
                      <span className="ml-auto text-[11px] text-text-muted tabular-nums">{updateTypeCounts.patch}</span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>

                {/* Sort */}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="sm" className="h-8 text-xs text-text-secondary hover:text-text-primary">
                      <ArrowUpDown className="w-3.5 h-3.5 mr-1.5" />
                      {sortLabels[sortBy]}
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-44 bg-bg-elevated border-overlay/10 shadow-soft-lg">
                    <DropdownMenuLabel className="text-[11px] text-text-muted uppercase tracking-wide"><T>Sort By</T></DropdownMenuLabel>
                    <DropdownMenuSeparator className="bg-overlay/[0.06]" />
                    {(Object.keys(sortLabels) as SortOption[]).map((option) => (
                      <DropdownMenuItem
                        key={option}
                        onClick={() => setSortBy(option)}
                        className={cn('text-sm', sortBy === option && 'text-accent-cyan')}
                      >
                        {sortLabels[option]}
                        {sortBy === option && <CheckCircle2 className="w-3.5 h-3.5 ml-auto text-accent-cyan" />}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>

                {/* Results count + clear */}
                {!isLoadingUpdates && updates.length > 0 && (
                  <div className="flex items-center gap-2">
                    <span className={cn(
                      'text-xs tabular-nums whitespace-nowrap',
                      hasActiveFilters ? 'text-accent-cyan font-medium' : 'text-text-muted'
                    )}>
                      {filteredUpdates.length} of {updates.length}
                    </span>
                    {hasActiveFilters && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={clearAllFilters}
                        className="h-6 px-1.5 text-[11px] text-text-muted hover:text-text-primary"
                      >
                        <XCircle className="w-3 h-3 mr-1" />
                        <T>Clear</T>
                      </Button>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {!mspTenantSelectionRequired && !isCheckingUpdates && !updatesError && refreshError && updates.length > 0 && (
            <div role="alert" className="flex items-center gap-2 px-3 py-2 mb-4 bg-status-warning/10 border border-status-warning/20 rounded-lg text-sm text-status-warning">
              <AlertTriangle className="w-4 h-4 flex-shrink-0" />
              <T>Some updates may be out of date. <Var>{refreshError.message}</Var></T>
            </div>
          )}

          {mspTenantSelectionRequired ? (
            <AnimatedEmptyState
              icon={Package}
              title={<T>Select a tenant to view updates</T>}
              description={<T>Use the tenant switcher in the header to pick which managed tenant you want to update.</T>}
              color="neutral"
              showOrbs={false}
            />
          ) : isCheckingUpdates ? (
            <UpdateCardSkeleton count={6} />
          ) : updatesError || (refreshError && updates.length === 0) ? (
            <AnimatedEmptyState
              icon={XCircle}
              title={<T>Failed to load updates</T>}
              description={(refreshError || updatesError)?.message}
              color="neutral"
              action={{
                label: <T>Try Again</T>,
                onClick: () => { void handleRefresh(); },
                variant: 'secondary',
              }}
            />
          ) : filteredUpdates.length > 0 ? (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              className="grid grid-cols-1 md:grid-cols-2 gap-4"
            >
              {filteredUpdates.map((update, index) => (
                <UpdateCard
                  key={update.id}
                  update={update}
                  onTriggerUpdate={handleTriggerUpdate}
                  onPolicyChange={handlePolicyChange}
                  isUpdating={updatingIds.has(update.id)}
                  index={index}
                />
              ))}
            </motion.div>
          ) : updates.length > 0 ? (
            <AnimatedEmptyState
              icon={Search}
              title={<T>No updates match your filters</T>}
              description={<T>Try adjusting your search or filter criteria</T>}
              color="neutral"
              showOrbs={false}
              action={{
                label: <T>Clear All Filters</T>,
                onClick: clearAllFilters,
                variant: 'secondary',
              }}
            />
          ) : (
            <AnimatedEmptyState
              icon={CheckCircle2}
              title={<T>All apps are up to date</T>}
              description={<T>No updates are currently available for your deployed apps</T>}
              color="cyan"
            />
          )}
        </TabsContent>

        {/* History Tab */}
        <TabsContent value="history" className="mt-0">
          {mspTenantSelectionRequired ? (
            <AnimatedEmptyState
              icon={History}
              title={<T>Select a tenant to view update history</T>}
              description={<T>Auto-update history is shown per tenant to avoid mixing deployment timelines.</T>}
              color="neutral"
              showOrbs={false}
            />
          ) : historyError ? (
            <AnimatedEmptyState
              icon={XCircle}
              title={<T>Failed to load update history</T>}
              description={historyError.message}
              color="neutral"
              action={{ label: <T>Try Again</T>, onClick: () => { void refetchHistory(); }, variant: 'secondary' }}
            />
          ) : (
            <AutoUpdateHistory
              history={history}
              isLoading={isLoadingHistory}
              onLoadMore={fetchMoreHistory}
              hasMore={hasMoreHistory}
            />
          )}
        </TabsContent>
      </Tabs>

      {/* Auto-update apps list, opened from the stat card */}
      <AutoUpdateAppsModal
        open={autoUpdateModalOpen}
        onOpenChange={setAutoUpdateModalOpen}
        policies={autoUpdatePolicies}
        onPolicyChange={async (policy, policyType, scope) => {
          if (scope !== undefined) {
            await updatePolicy({ id: policy.id, auto_update_scope: scope });
          } else await updatePolicy({
            winget_id: policy.winget_id,
            tenant_id: policy.tenant_id,
            policy_type: policyType,
          });
        }}
      />
    </div>
  );
}

function isWithinDays(dateString: string | null, days: number): boolean {
  if (!dateString) return false;
  const date = new Date(dateString);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffDays = diffMs / (1000 * 60 * 60 * 24);
  return diffDays <= days;
}
