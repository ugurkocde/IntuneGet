'use client';

import { mixesUpdateOnly } from '@/lib/split-app';
import { useState, useEffect, useEffectEvent, useCallback } from 'react';
import {
  Users,
  Monitor,
  Search,
  X,
  Loader2,
  ChevronDown,
  UserCircle,
  ToggleLeft,
  ToggleRight,
  ShieldBan,
  SlidersHorizontal,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useMicrosoftAuth } from '@/hooks/useMicrosoftAuth';
import { useMspOptional } from '@/hooks/useMspOptional';
import { useUserSettings } from '@/components/providers/UserSettingsProvider';
import { presetIntentForGroup } from '@/lib/assignment-group-patterns';
import {
  ASSIGNMENT_INTENT_OPTIONS,
  buildGroupAssignment,
  type AssignmentIntent,
} from '@/lib/assignment-intents';
import { ASSIGNMENT_GROUP_LOOKUP_LIMIT } from '@/lib/intune/assignment-group-names';
import type { PackageAssignment } from '@/types/upload';
import type { EntraIDGroup, IntuneAssignmentFilter } from '@/types/intune';

interface AssignmentConfigProps {
  assignments: PackageAssignment[];
  onChange: (assignments: PackageAssignment[]) => void;
  disableUpdateOnly?: boolean;
  supportsAutoUpdateSuperseded?: boolean;
  separateUpdateOnlyApp?: boolean;
  onSeparateUpdateOnlyAppChange?: (enabled: boolean) => void;
}

function getAssignmentGroupId(assignment: PackageAssignment) {
  if (assignment.type === 'group' || assignment.type === 'exclusionGroup') {
    return assignment.groupId?.toLowerCase();
  }
}

export function AssignmentConfig({
  assignments, onChange, disableUpdateOnly = false, supportsAutoUpdateSuperseded = false, separateUpdateOnlyApp, onSeparateUpdateOnlyAppChange,
}: AssignmentConfigProps) {
  const [enabled, setEnabled] = useState(() => assignments.length > 0);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<EntraIDGroup[]>([]);
  const [selectedGroupIds, setSelectedGroupIds] = useState(new Set<string>());
  const [isSearching, setIsSearching] = useState(false);
  const [showDropdown, setShowDropdown] = useState(false);
  const [blockedPreset, setBlockedPreset] = useState<string | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [assignmentMode, setAssignmentMode] = useState<'include' | 'exclude'>('include');
  const [newGroupIntent, setNewGroupIntent] = useState<AssignmentIntent>('required');

  // Filter state
  const [availableFilters, setAvailableFilters] = useState<IntuneAssignmentFilter[]>([]);
  const [isLoadingFilters, setIsLoadingFilters] = useState(false);
  const [filtersLoaded, setFiltersLoaded] = useState(false);
  const [filtersError, setFiltersError] = useState<string | null>(null);
  const [expandedFilterRow, setExpandedFilterRow] = useState<number | null>(null);

  const { packageDefaults } = useUserSettings();
  const { getAccessToken } = useMicrosoftAuth();
  const { isMspUser, selectedTenantId } = useMspOptional();
  const mspTenantId = isMspUser ? selectedTenantId : null;
  const groupIdsKey = JSON.stringify([...new Set(assignments.flatMap((assignment) => {
    const id = getAssignmentGroupId(assignment);
    return id ? [id] : [];
  }))].sort());

  const applyGroupNames = useEffectEvent((names: Record<string, string>) => {
    // Merge into the latest rows so edits made during the lookup are preserved.
    const updated = assignments.map((assignment) => {
      const id = getAssignmentGroupId(assignment);
      const groupName = id && names[id];
      return typeof groupName === 'string' && groupName && groupName !== assignment.groupName
        ? { ...assignment, groupName }
        : assignment;
    });
    if (updated.some((assignment, index) => assignment !== assignments[index])) {
      onChange(updated);
    }
  });

  useEffect(() => {
    const ids: string[] = JSON.parse(groupIdsKey);
    if (!enabled || ids.length === 0) return;

    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => controller.abort(), 10_000);
    let cancelled = false;

    async function refreshGroupNames() {
      const names: Record<string, string> = {};
      try {
        const accessToken = await getAccessToken({ silentOnly: true });
        if (!accessToken) return;

        for (let offset = 0; offset < ids.length && !signal.aborted; offset += ASSIGNMENT_GROUP_LOOKUP_LIMIT) {
          const batch = ids.slice(offset, offset + ASSIGNMENT_GROUP_LOOKUP_LIMIT);
          const query = new URLSearchParams({ ids: batch.join(',') });
          const response = await fetch(`/api/intune/groups?${query}`, {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              ...(mspTenantId ? { 'X-MSP-Tenant-Id': mspTenantId } : {}),
            },
            signal,
          });
          if (!response.ok) break;

          const data = await response.json();
          if (!signal.aborted) Object.assign(names, data.names);
        }
      } catch {
        // Keep any names already resolved before the optional refresh failed.
      }
      if (!cancelled && Object.keys(names).length > 0) applyGroupNames(names);
    }

    void refreshGroupNames();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [enabled, getAccessToken, groupIdsKey, mspTenantId]);

  // When toggling off, clear assignments
  const handleToggle = () => {
    const newEnabled = !enabled;
    setEnabled(newEnabled);
    if (!newEnabled) {
      setSelectedGroupIds(new Set());
      onChange([]);
    }
  };

  // Check if specific assignment types are present
  const hasAllDevices = assignments.some((a) => a.type === 'allDevices');
  const hasAllUsers = assignments.some((a) => a.type === 'allUsers');

  // Fetch assignment filters on first interaction
  const loadFilters = useCallback(async () => {
    if (filtersLoaded || isLoadingFilters) return;

    setIsLoadingFilters(true);
    setFiltersError(null);
    try {
      const accessToken = await getAccessToken();
      if (!accessToken) return;

      const response = await fetch('/api/intune/filters', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          ...(isMspUser && selectedTenantId ? { 'X-MSP-Tenant-Id': selectedTenantId } : {}),
        },
      });

      if (response.ok) {
        const data = await response.json();
        setAvailableFilters(data.filters || []);
        // Only mark as loaded on success, so a failure (e.g. missing permission
        // that the admin then fixes) can be retried by reopening the panel.
        setFiltersLoaded(true);
      } else {
        // Surface the real reason (e.g. missing permission) instead of letting
        // an error masquerade as an empty filter list.
        const data = await response.json().catch(() => ({}));
        setFiltersError(
          data.error || `Failed to load assignment filters (${response.status})`
        );
      }
    } catch (err) {
      console.error('Failed to load assignment filters:', err);
      setFiltersError('Failed to load assignment filters. Please try again.');
    } finally {
      setIsLoadingFilters(false);
    }
  }, [filtersLoaded, isLoadingFilters, getAccessToken, isMspUser, selectedTenantId]);

  // Debounced group search
  const searchGroups = useCallback(
    async (query: string, signal: AbortSignal) => {
      setIsSearching(true);
      setSearchError(null);

      try {
        const accessToken = await getAccessToken();
        if (signal.aborted) return;
        if (!accessToken) {
          setSearchError('Not authenticated');
          return;
        }

        const response = await fetch(
          `/api/intune/groups?search=${encodeURIComponent(query)}`,
          {
            signal,
            headers: {
              Authorization: `Bearer ${accessToken}`,
              ...(isMspUser && selectedTenantId ? { 'X-MSP-Tenant-Id': selectedTenantId } : {}),
            },
          }
        );

        if (!response.ok) {
          const data = await response.json();
          throw new Error(data.error || 'Failed to search groups');
        }

        const data = await response.json();
        if (!signal.aborted) setSearchResults(data.groups || []);
      } catch (err) {
        if (signal.aborted) return;
        console.error('Group search error:', err);
        setSearchError(err instanceof Error ? err.message : 'Search failed');
        setSearchResults([]);
      } finally {
        if (!signal.aborted) setIsSearching(false);
      }
    },
    [getAccessToken, isMspUser, selectedTenantId]
  );

  // Debounce search input
  useEffect(() => {
    if (searchQuery.length < 2) return;

    const controller = new AbortController();
    const timer = setTimeout(() => void searchGroups(searchQuery, controller.signal), 300);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [searchQuery, searchGroups]);

  // A pair can have the same target on both apps. Remove the standard entry first.
  const removeQuickTarget = (type: 'allUsers' | 'allDevices') => {
    if (!separateUpdateOnlyApp) {
      onChange(assignments.filter(a => a.type !== type));
      return;
    }
    const standard = assignments.findIndex(a => a.type === type && a.intent !== 'updateOnly');
    removeAssignment(standard >= 0 ? standard : assignments.findIndex(a => a.type === type));
  };

  // Toggle all devices assignment
  const toggleAllDevices = () => {
    if (hasAllDevices) {
      removeQuickTarget('allDevices');
    } else {
      onChange([...assignments, { type: 'allDevices', intent: 'required' }]);
    }
  };

  // Toggle all users assignment
  const toggleAllUsers = () => {
    if (hasAllUsers) {
      removeQuickTarget('allUsers');
    } else {
      onChange([...assignments, { type: 'allUsers', intent: 'available' }]);
    }
  };

  const assignedGroupTypes = new Map<string, 'group' | 'exclusionGroup'>();
  for (const assignment of assignments) {
    if (assignment.type !== 'group' && assignment.type !== 'exclusionGroup') continue;
    const id = getAssignmentGroupId(assignment);
    if (id) assignedGroupTypes.set(id, assignment.type);
  }

  const selectedGroups = searchResults.filter((group) => {
    const id = group.id.toLowerCase();
    return selectedGroupIds.has(id) && !assignedGroupTypes.has(id);
  });

  function changeAssignmentMode(mode: typeof assignmentMode) {
    if (mode === assignmentMode) return;
    setBlockedPreset(null);
    setAssignmentMode(mode);
    setSelectedGroupIds(new Set());
  }

  function addGroupAssignments(groups: EntraIDGroup[]) {
    const seenIds = new Set(assignedGroupTypes.keys());
    const additions: PackageAssignment[] = [];
    for (const group of groups) {
      const id = group.id.toLowerCase();
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const preset = assignmentMode === 'include'
        ? presetIntentForGroup(group.displayName, packageDefaults?.assignmentGroupPatterns)
        : null;
      const intent = preset !== null && ASSIGNMENT_INTENT_OPTIONS.some((option) => option.value === preset)
        ? preset
        : newGroupIntent;
      if (disableUpdateOnly && intent === 'updateOnly') {
        setBlockedPreset(group.displayName);
        return;
      }
      additions.push(buildGroupAssignment(group, assignmentMode, intent));
    }
    if (additions.length === 0) return;

    setBlockedPreset(null);
    onChange([...assignments, ...additions]);
    setSelectedGroupIds(new Set());
    setSearchQuery('');
    setSearchResults([]);
    setIsSearching(false);
    setShowDropdown(false);
  }

  // Update assignment intent
  const updateIntent = (index: number, intent: AssignmentIntent) => {
    const updated = [...assignments];
    updated[index] = { ...updated[index], intent, ...(intent !== 'available' ? { autoUpdateSupersededApps: false } : {}) };
    onChange(updated);
  };

  // Update assignment filter
  const updateFilter = (index: number, filter: IntuneAssignmentFilter | null, filterType?: 'include' | 'exclude') => {
    const updated = [...assignments];
    if (filter) {
      updated[index] = {
        ...updated[index],
        filterId: filter.id,
        filterName: filter.displayName,
        filterType: filterType || updated[index].filterType || 'include',
      };
    } else {
      const { filterId: _, filterName: __, filterType: ___, ...rest } = updated[index];
      updated[index] = rest as PackageAssignment;
    }
    onChange(updated);
    setExpandedFilterRow(null);
  };

  // Update filter type on an existing filter
  const updateFilterType = (index: number, filterType: 'include' | 'exclude') => {
    const updated = [...assignments];
    updated[index] = { ...updated[index], filterType };
    onChange(updated);
  };

  // Update end-user notification behavior
  const updateNotifications = (
    index: number,
    notifications: 'showAll' | 'showReboot' | 'hideAll'
  ) => {
    const updated = [...assignments];
    updated[index] = { ...updated[index], notifications };
    onChange(updated);
  };

  // Update delivery optimization priority
  const updateDeliveryOptimizationPriority = (
    index: number,
    deliveryOptimizationPriority: 'notConfigured' | 'foreground'
  ) => {
    const updated = [...assignments];
    updated[index] = { ...updated[index], deliveryOptimizationPriority };
    onChange(updated);
  };

  // Remove an assignment
  const removeAssignment = (index: number) => {
    onChange(assignments.filter((_, i) => i !== index));
    if (expandedFilterRow !== null) {
      if (expandedFilterRow === index) {
        setExpandedFilterRow(null);
      } else if (expandedFilterRow > index) {
        setExpandedFilterRow(expandedFilterRow - 1);
      }
    }
  };

  // Get display name for assignment target
  const getTargetDisplay = (assignment: PackageAssignment): string => {
    switch (assignment.type) {
      case 'allUsers':
        return 'All Users';
      case 'allDevices':
        return 'All Devices';
      case 'group':
        return assignment.groupName || 'Unknown Group';
      case 'exclusionGroup':
        return assignment.groupName || 'Unknown Group';
      default:
        return 'Unknown';
    }
  };

  // Get intent color
  const getIntentColor = (intent: string): string => {
    switch (intent) {
      case 'required':
        return 'text-blue-400 bg-blue-500/10 border-blue-500/30';
      case 'available':
        return 'text-green-400 bg-green-500/10 border-green-500/30';
      case 'uninstall':
        return 'text-red-400 bg-red-500/10 border-red-500/30';
      case 'updateOnly':
        return 'text-amber-400 bg-amber-500/10 border-amber-500/30';
      default:
        return 'text-text-muted bg-slate-500/10 border-slate-500/30';
    }
  };

  return (
    <div className="space-y-4">
      {/* Enable/Disable Toggle */}
      <div>
        <button
          type="button"
          onClick={handleToggle}
          className="flex items-center gap-3 w-full p-3 rounded-lg border border-overlay/15 bg-bg-elevated/50 hover:bg-overlay/10 transition-colors"
        >
          {enabled ? (
            <ToggleRight className="w-6 h-6 text-blue-400 flex-shrink-0" />
          ) : (
            <ToggleLeft className="w-6 h-6 text-text-muted flex-shrink-0" />
          )}
          <div className="flex-1 text-left">
            <p className={cn('text-sm font-medium', enabled ? 'text-text-primary' : 'text-text-muted')}>
              Configure Assignments
            </p>
            <p className="text-xs text-text-muted">
              {enabled
                ? 'Assignments will be applied when deployed'
                : 'Deploy without assignments - configure later in Intune'}
            </p>
          </div>
        </button>
      </div>

      {/* Assignment Configuration (shown when enabled) */}
      {enabled && (
        <>
          {/* Quick Assignment Buttons */}
          <div>
            <label className="block text-sm font-medium text-text-secondary mb-2">
              Quick Assignment
            </label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={toggleAllDevices}
                className={cn(
                  'flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg border text-sm font-medium transition-colors',
                  hasAllDevices
                    ? 'bg-blue-600 border-blue-500 text-white'
                    : 'bg-bg-elevated border-overlay/15 text-text-muted hover:border-overlay/20 hover:text-text-primary'
                )}
              >
                <Monitor className="w-4 h-4" />
                <span>All Devices</span>
              </button>
              <button
                type="button"
                onClick={toggleAllUsers}
                className={cn(
                  'flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg border text-sm font-medium transition-colors',
                  hasAllUsers
                    ? 'bg-green-600 border-green-500 text-white'
                    : 'bg-bg-elevated border-overlay/15 text-text-muted hover:border-overlay/20 hover:text-text-primary'
                )}
              >
                <Users className="w-4 h-4" />
                <span>All Users</span>
              </button>
            </div>
            <p className="text-text-muted text-xs mt-2">
              {hasAllDevices && hasAllUsers && 'Required for all devices, available for all users'}
              {hasAllDevices && !hasAllUsers && 'Required for all devices in tenant'}
              {!hasAllDevices && hasAllUsers && 'Available in Company Portal for all users'}
              {!hasAllDevices && !hasAllUsers && 'Select targets above or add groups below'}
            </p>
          </div>

          {/* Group Search */}
          <div>
            <label className="block text-sm font-medium text-text-secondary mb-2">
              Add Group Assignment
            </label>

            {/* Include/Exclude Mode Toggle */}
            <div className="flex items-center gap-1 mb-2">
              <button
                type="button"
                onClick={() => changeAssignmentMode('include')}
                className={cn(
                  'px-3 py-1.5 rounded-l-lg border text-xs font-medium transition-colors',
                  assignmentMode === 'include'
                    ? 'bg-blue-600 border-blue-500 text-white'
                    : 'bg-bg-elevated border-overlay/15 text-text-muted hover:text-text-primary'
                )}
              >
                Include
              </button>
              <button
                type="button"
                onClick={() => changeAssignmentMode('exclude')}
                className={cn(
                  'px-3 py-1.5 rounded-r-lg border border-l-0 text-xs font-medium transition-colors',
                  assignmentMode === 'exclude'
                    ? 'bg-red-600 border-red-500 text-white'
                    : 'bg-bg-elevated border-overlay/15 text-text-muted hover:text-text-primary'
                )}
              >
                Exclude
              </button>
              <span className="text-text-muted text-xs ml-2">
                {assignmentMode === 'exclude'
                  ? 'Groups will be excluded from the assignment'
                  : 'Groups will be included in the assignment'}
              </span>
            </div>

            {/* Intent for newly added groups (each row can still be changed below) */}
            {assignmentMode === 'include' && (
              <div className="mb-2">
                <div className="flex items-center gap-2">
                  <label
                    htmlFor="assignment-new-group-intent"
                    className="text-xs text-text-muted flex-shrink-0"
                  >
                    Add groups as
                  </label>
                  <div className="relative">
                    <select
                      id="assignment-new-group-intent"
                      value={newGroupIntent}
                      onChange={(e) => setNewGroupIntent(e.target.value as AssignmentIntent)}
                      className={cn(
                        'appearance-none pl-3 pr-8 py-1.5 rounded border text-xs font-medium cursor-pointer focus:outline-none',
                        getIntentColor(newGroupIntent)
                      )}
                    >
                      {ASSIGNMENT_INTENT_OPTIONS.map((option) => (
                        <option
                          key={option.value} disabled={disableUpdateOnly && option.value === 'updateOnly'}
                          value={option.value}
                          className="bg-bg-elevated text-text-primary"
                        >
                          {option.label}
                        </option>
                      ))}
                    </select>
                    <ChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 w-3 h-3 pointer-events-none" />
                  </div>
                </div>
                <p className="text-text-muted text-xs mt-1">
                  {ASSIGNMENT_INTENT_OPTIONS.find((option) => option.value === newGroupIntent)?.description}
                </p>
              </div>
            )}

            <div className="relative">
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-text-muted" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setSelectedGroupIds(new Set());
                    setSearchResults([]);
                    setBlockedPreset(null);
                    setSearchError(null);
                    setIsSearching(e.target.value.length >= 2);
                    setShowDropdown(true);
                  }}
                  onFocus={() => setShowDropdown(true)}
                  placeholder="Search Entra ID groups..."
                  className={cn(
                    'w-full pl-10 pr-10 py-2.5 bg-bg-elevated border rounded-lg text-text-primary text-sm placeholder-text-muted focus:outline-none',
                    assignmentMode === 'exclude'
                      ? 'border-red-500/30 focus:border-red-500/50'
                      : 'border-overlay/15 focus:border-overlay/20'
                  )}
                />
                {isSearching && (
                  <Loader2 className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-text-muted animate-spin" />
                )}
              </div>

              {/* Search Results Dropdown */}
              {showDropdown && searchQuery.length >= 2 && (
                <div className="w-full mt-1 bg-bg-elevated border border-overlay/15 rounded-lg shadow-xl">
                  <div className="max-h-48 overflow-y-auto">
                    {searchError ? (
                      <div className="px-4 py-3 text-red-400 text-sm">{searchError}</div>
                    ) : searchResults.length === 0 ? (
                      <div className="px-4 py-3 text-text-muted text-sm">
                        {isSearching ? 'Searching...' : 'No groups found'}
                      </div>
                    ) : (
                      searchResults.map((group) => {
                        const id = group.id.toLowerCase();
                        const existingType = assignedGroupTypes.get(id);
                        const isDisabled = existingType !== undefined;
                        const isAddedSameMode = existingType === (assignmentMode === 'include' ? 'group' : 'exclusionGroup');
                        const isAddedOppositeMode = isDisabled && !isAddedSameMode;

                        return (
                          <div key={id} className={cn(
                            'flex items-center pl-4',
                            isDisabled ? 'opacity-50 cursor-not-allowed' : 'hover:bg-overlay/10'
                          )}>
                            <input
                              type="checkbox"
                              aria-label={`Select ${group.displayName}`}
                              checked={!isDisabled && selectedGroupIds.has(id)}
                              disabled={isDisabled}
                              onChange={(event) => {
                                setBlockedPreset(null);
                                const checked = event.currentTarget.checked;
                                setSelectedGroupIds((prev) => {
                                  const next = new Set(prev);
                                  if (checked) next.add(id);
                                  else next.delete(id);
                                  return next;
                                });
                              }}
                            />
                            <button
                              type="button"
                              onClick={() => addGroupAssignments([group])}
                              disabled={isDisabled}
                              className="min-w-0 flex-1 px-3 py-2 text-left flex items-center gap-3 disabled:cursor-not-allowed"
                            >
                              <UserCircle className="w-5 h-5 text-text-muted flex-shrink-0" />
                              <div className="min-w-0 flex-1">
                                <p className="text-text-primary text-sm whitespace-normal break-words" title={group.displayName}>{group.displayName}</p>
                                {group.description && (
                                  <p className="text-text-muted text-xs truncate">{group.description}</p>
                                )}
                              </div>
                              {isAddedSameMode && (
                                <span className="text-xs text-text-muted flex-shrink-0">Added</span>
                              )}
                              {isAddedOppositeMode && (
                                <span className="text-xs text-amber-400 flex-shrink-0">
                                  Already {existingType === 'group' ? 'included' : 'excluded'}
                                </span>
                              )}
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
                  {blockedPreset && <p role="alert" className="px-4 py-2 text-sm text-status-error">
                    {blockedPreset} defaults to Update Only, which is unavailable for custom MSIX apps. Change the preset or selection.
                  </p>}
                  {selectedGroups.length > 0 && (
                    <div className="flex justify-end border-t border-overlay/15 bg-bg-elevated px-3 py-2">
                      <button
                        type="button"
                        onClick={() => addGroupAssignments(selectedGroups)}
                        className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-500"
                      >
                        Add {selectedGroups.length} {selectedGroups.length === 1 ? 'group' : 'groups'}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Assignment List */}
          {assignments.length > 0 && (
            <div>
              <label className="block text-sm font-medium text-text-secondary mb-2">
                Configured Assignments ({assignments.length})
              </label>
              <div className="space-y-2">
                {assignments.map((assignment, index) => {
                  const isExclusion = assignment.type === 'exclusionGroup';

                  return (
                    <div
                      key={`${assignment.type}-${assignment.groupId || index}-${separateUpdateOnlyApp ? index : ''}`}
                      className={cn(
                        'rounded-lg border',
                        isExclusion
                          ? 'bg-red-500/5 border-red-500/20'
                          : 'bg-bg-elevated/50 border-overlay/15'
                      )}
                    >
                      <div className="flex items-center gap-3 p-3">
                        {/* Target Icon */}
                        <div className="flex-shrink-0">
                          {assignment.type === 'allUsers' && (
                            <Users className="w-5 h-5 text-text-muted" />
                          )}
                          {assignment.type === 'allDevices' && (
                            <Monitor className="w-5 h-5 text-text-muted" />
                          )}
                          {assignment.type === 'group' && (
                            <UserCircle className="w-5 h-5 text-text-muted" />
                          )}
                          {isExclusion && (
                            <ShieldBan className="w-5 h-5 text-red-400" />
                          )}
                        </div>

                        {/* Target Name */}
                        <div className="flex-1 min-w-0">
                          <p title={getTargetDisplay(assignment)} className={cn(
                            'text-sm font-medium whitespace-normal break-words',
                            isExclusion ? 'text-red-300' : 'text-text-primary'
                          )}>
                            {getTargetDisplay(assignment)}
                          </p>
                          <p className={cn(
                            'text-xs',
                            isExclusion ? 'text-red-400/70' : 'text-text-muted'
                          )}>
                            {isExclusion ? 'Excluded' : assignment.type === 'group' ? 'Included' : assignment.type === 'allUsers' ? 'All Users' : assignment.type === 'allDevices' ? 'All Devices' : assignment.type}
                          </p>
                        </div>

                        {/* Intent Dropdown (not shown for exclusion groups) */}
                        {!isExclusion && (
                          <div className="relative flex-shrink-0">
                            <select
                              value={assignment.intent}
                              onChange={(e) =>
                                updateIntent(index, e.target.value as AssignmentIntent)
                              }
                              className={cn(
                                'appearance-none pl-3 pr-8 py-1.5 rounded border text-xs font-medium cursor-pointer focus:outline-none',
                                getIntentColor(assignment.intent)
                              )}
                            >
                              {ASSIGNMENT_INTENT_OPTIONS.map((option) => (
                                <option
                                  key={option.value} disabled={disableUpdateOnly && option.value === 'updateOnly'}
                                  value={option.value}
                                  className="bg-bg-elevated text-text-primary"
                                >
                                  {option.label}
                                </option>
                              ))}
                            </select>
                            <ChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 w-3 h-3 pointer-events-none" />
                          </div>
                        )}

                        {/* Exclusion badge */}
                        {isExclusion && (
                          <span className="flex-shrink-0 px-2 py-1 rounded border text-xs font-medium text-red-400 bg-red-500/10 border-red-500/30">
                            Excluded
                          </span>
                        )}

                        {/* Filter button */}
                        <button
                          type="button"
                          onClick={() => {
                            if (expandedFilterRow === index) {
                              setExpandedFilterRow(null);
                            } else {
                              loadFilters();
                              setExpandedFilterRow(index);
                            }
                          }}
                          className={cn(
                            'flex-shrink-0 p-1 rounded transition-colors',
                            assignment.filterId
                              ? 'text-purple-400 hover:text-purple-300'
                              : 'text-text-muted hover:text-text-primary'
                          )}
                          title={
                            assignment.filterId
                              ? `Filter: ${assignment.filterName}`
                              : isExclusion
                              ? 'Add filter'
                              : 'Assignment settings (filter, notifications, priority)'
                          }
                        >
                          <SlidersHorizontal className="w-4 h-4" />
                        </button>

                        {/* Remove Button */}
                        <button
                          type="button"
                          onClick={() => removeAssignment(index)}
                          className="flex-shrink-0 text-text-muted hover:text-red-400 transition-colors p-1"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>

                      {/* Filter indicator row */}
                      {assignment.filterId && expandedFilterRow !== index && (
                        <div className="px-3 pb-2 flex items-center gap-2">
                          <SlidersHorizontal className="w-3 h-3 text-purple-400 flex-shrink-0" />
                          <span className="text-xs text-purple-400 truncate">
                            Filter: {assignment.filterName}
                          </span>
                          <span className={cn(
                            'text-xs px-1.5 py-0.5 rounded border',
                            assignment.filterType === 'exclude'
                              ? 'text-red-400 bg-red-500/10 border-red-500/30'
                              : 'text-green-400 bg-green-500/10 border-green-500/30'
                          )}>
                            {assignment.filterType === 'exclude' ? 'Exclude' : 'Include'}
                          </span>
                          <button
                            type="button"
                            onClick={() => updateFilter(index, null)}
                            className="text-text-muted hover:text-red-400 transition-colors ml-auto"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      )}

                      {/* Expanded settings panel: filter + (for non-exclusion) notifications and DO priority */}
                      {expandedFilterRow === index && (
                        <div className="px-3 pb-3 border-t border-overlay/10 pt-2 space-y-3">
                          {/* Assignment filter */}
                          <div className="space-y-1.5">
                            <label className="block text-xs font-medium text-text-secondary">
                              Assignment filter
                            </label>
                            {isLoadingFilters ? (
                              <div className="flex items-center gap-2 text-text-muted text-xs py-1">
                                <Loader2 className="w-3 h-3 animate-spin" />
                                Loading filters...
                              </div>
                            ) : filtersError ? (
                              <p className="text-amber-400 text-xs py-1">{filtersError}</p>
                            ) : availableFilters.length === 0 ? (
                              <p className="text-text-muted text-xs py-1">
                                No assignment filters available in this tenant.
                              </p>
                            ) : (
                              <div className="flex items-center gap-2">
                                <select
                                  value={assignment.filterId || ''}
                                  onChange={(e) => {
                                    if (e.target.value === '') {
                                      updateFilter(index, null);
                                    } else {
                                      const filter = availableFilters.find((f) => f.id === e.target.value);
                                      if (filter) {
                                        updateFilter(index, filter);
                                      }
                                    }
                                  }}
                                  className="flex-1 text-xs bg-bg-elevated border border-overlay/15 rounded-lg px-3 py-2 text-text-primary focus:outline-none"
                                >
                                  <option value="">No filter</option>
                                  {availableFilters.map((filter) => (
                                    <option key={filter.id} value={filter.id}>
                                      {filter.displayName} ({filter.platform})
                                    </option>
                                  ))}
                                </select>
                                {assignment.filterId && (
                                  <select
                                    value={assignment.filterType || 'include'}
                                    onChange={(e) => updateFilterType(index, e.target.value as 'include' | 'exclude')}
                                    className="text-xs bg-bg-elevated border border-overlay/15 rounded px-2 py-2 text-text-primary focus:outline-none"
                                  >
                                    <option value="include">Include</option>
                                    <option value="exclude">Exclude</option>
                                  </select>
                                )}
                              </div>
                            )}
                          </div>

                          {/* End-user notifications + delivery optimization priority
                              (Win32 assignment settings; not applicable to exclusions) */}
                          {!isExclusion && (
                            <>
                              {supportsAutoUpdateSuperseded && assignment.intent === 'available' && (
                                <div className="space-y-1.5">
                                  <label className="flex items-start gap-2 text-xs text-text-secondary">
                                    <input
                                      type="checkbox"
                                      aria-label="Automatically update superseded app versions"
                                      checked={assignment.autoUpdateSupersededApps === true}
                                      onChange={(e) => onChange(assignments.map((row, rowIndex) => rowIndex === index ? { ...row, autoUpdateSupersededApps: e.target.checked } : row))}
                                    />
                                    <span>Automatically update superseded app versions</span>
                                  </label>
                                  <p className="text-xs text-text-muted">Applies to apps installed from Company Portal when this app supersedes them. This option does not create a supersedence relationship.</p>
                                </div>
                              )}
                              <div className="space-y-1.5">
                                <label className="block text-xs font-medium text-text-secondary">
                                  End user notifications
                                </label>
                                <select
                                  value={assignment.notifications || 'showAll'}
                                  onChange={(e) =>
                                    updateNotifications(
                                      index,
                                      e.target.value as 'showAll' | 'showReboot' | 'hideAll'
                                    )
                                  }
                                  className="w-full text-xs bg-bg-elevated border border-overlay/15 rounded-lg px-3 py-2 text-text-primary focus:outline-none"
                                >
                                  <option value="showAll">Show all toast notifications</option>
                                  <option value="showReboot">Show toast notifications for restarts only</option>
                                  <option value="hideAll">Hide all toast notifications</option>
                                </select>
                              </div>

                              <div className="space-y-1.5">
                                <label className="block text-xs font-medium text-text-secondary">
                                  Delivery optimization priority
                                </label>
                                <select
                                  value={assignment.deliveryOptimizationPriority || 'notConfigured'}
                                  onChange={(e) =>
                                    updateDeliveryOptimizationPriority(
                                      index,
                                      e.target.value as 'notConfigured' | 'foreground'
                                    )
                                  }
                                  className="w-full text-xs bg-bg-elevated border border-overlay/15 rounded-lg px-3 py-2 text-text-primary focus:outline-none"
                                >
                                  <option value="notConfigured">Content download in background</option>
                                  <option value="foreground">Content download in foreground</option>
                                </select>
                              </div>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Update Only Info Banner */}
          {!disableUpdateOnly && assignments.some((a) => a.intent === 'updateOnly') && (
            <div className="p-3 bg-amber-500/10 rounded-lg border border-amber-500/20 space-y-2">
              <p className="text-amber-400 text-sm">
                <span className="font-medium">Update Only:</span>{' '}
                Devices with an older installed version are eligible for the update.
                If a version cannot be compared, Intune checks whether the app is installed.
              </p>
              {mixesUpdateOnly(assignments) && (
                <>
                  {onSeparateUpdateOnlyAppChange && (
                    <label className="flex items-start gap-2 text-sm text-text-primary">
                      <input type="checkbox" className="mt-0.5" checked={separateUpdateOnlyApp === true}
                        onChange={event => onSeparateUpdateOnlyAppChange(event.target.checked)} />
                      Publish Update Only assignments as a separate app
                    </label>
                  )}
                  {!separateUpdateOnlyApp && (
                    <p className="text-amber-400 text-sm">
                      With a single app, the Update Only requirement applies to every assignment.
                    </p>
                  )}
                </>
              )}
            </div>
          )}

          {/* Empty State when enabled but no assignments */}
          {assignments.length === 0 && (
            <div className="p-4 bg-bg-elevated/30 rounded-lg border border-overlay/[0.07] text-center">
              <p className="text-text-muted text-sm">
                Select a quick assignment option or search for groups above.
                Groups can be added as Required, Available in Company Portal, or Uninstall.
              </p>
            </div>
          )}
        </>
      )}
    </div>
  );
}
