'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useMicrosoftAuth } from './useMicrosoftAuth';
import { useMspOptional } from './useMspOptional';
import type { CartItem } from '@/types/upload';
import { splitAppRole, type DeploymentPair, type PairDifferences } from '@/lib/split-app';

interface DeployedConfigResponse {
  latestJobId?: string | null;
  trackedAppCount?: number;
  historyUnavailable?: boolean;
  pair?: DeploymentPair;
  pairUnavailable?: boolean;
  pairDifferences?: PairDifferences;
  contentReplacementUnavailable?: boolean;
  config: CartItem | null;
  deployedAt: string | null;
  intuneAppId: string | null;
}

export function useDeployedConfig(wingetId: string | null, intuneAppId?: string | null) {
  const { getAccessToken, isAuthenticated, isInitializing, user } = useMicrosoftAuth();
  const { isMspUser, selectedTenantId } = useMspOptional();
  const tenantKey = isMspUser ? selectedTenantId || 'primary' : 'self';

  const scope = [wingetId, tenantKey, intuneAppId ?? null, user?.tenantId ?? null, user?.id ?? null];

  const scopeKey = JSON.stringify(scope);
  const [retrying, setRetrying] = useState<{ scopeKey: string } | null>(null);
  if (retrying && retrying.scopeKey !== scopeKey) setRetrying(null);
  const queryKey = ['catalog', 'deployed-config', ...scope];
  const needsFreshRead = (data?: DeployedConfigResponse) =>
    !!intuneAppId || !!data?.historyUnavailable || !!data?.pair || !!splitAppRole(data?.config);

  const query = useQuery<DeployedConfigResponse>({
    queryKey,
    queryFn: async ({ signal }) => {
      const token = await getAccessToken();
      if (!token) {
        throw new Error('Not authenticated');
      }

      const response = await fetch(
        `/api/intune/apps/deployed/config?wingetId=${encodeURIComponent(wingetId!)}${intuneAppId ? `&intuneAppId=${encodeURIComponent(intuneAppId)}` : ''}`,
        {
          ...(intuneAppId ? { signal } : {}),
          headers: {
            Authorization: `Bearer ${token}`,
            ...(isMspUser && selectedTenantId
              ? { 'X-MSP-Tenant-Id': selectedTenantId }
              : {}),
          },
        }
      );

      if (!response.ok) {
        const errorBody = await response.json().catch(() => ({}));
        if (errorBody.code === 'HISTORY_UNAVAILABLE') {
          return { historyUnavailable: true, config: null, intuneAppId: null, deployedAt: null };
        }
        throw new Error(errorBody.error || 'Failed to fetch deployed config');
      }

      return response.json();
    },
    enabled: isAuthenticated && !isInitializing && !!wingetId,
    staleTime: query => needsFreshRead(query.state.data) ? 0 : 2 * 60 * 1000,
  });

  // Keep the query's update counts intact across repeated openings. A late
  // completion must not release a newer retry, even for the same package.
  const retryPair = async () => {
    const attempt = { scopeKey };
    setRetrying(attempt);
    try {
      await query.refetch();
    } finally {
      setRetrying(current => current === attempt ? null : current);
    }
  };

  // Wait for the opening fetch, including a refresh of expired ordinary data.
  // Expiry alone starts no request. The page keeps an already opened draft
  // through background fetches and exposes a paused read via Retry and Close.
  const awaitingRead = retrying?.scopeKey === scopeKey || query.isFetching || !query.isEnabled;
  return {
    latestJobId: query.data?.latestJobId ?? null,
    trackedAppCount: query.data?.trackedAppCount ?? 0,
    pairDifferences: query.data?.pairDifferences,
    historyUnavailable: query.data?.historyUnavailable,
    pair: query.data?.pair,
    pairUnavailable: query.data?.pairUnavailable,
    retryPair,
    contentReplacementUnavailable: query.data?.contentReplacementUnavailable,
    scopeKey,
    deployedConfig: query.data?.config ?? null,
    deployedAt: query.data?.deployedAt ?? null,
    intuneAppId: query.data?.intuneAppId ?? null,
    isLoading: query.isLoading,
    isPending: !query.isPaused && (query.isPending || awaitingRead),
    isError: query.isPaused || (!awaitingRead && (query.isError || !!query.data?.historyUnavailable)),
    isFetching: query.isFetching,
    refetch: query.refetch,
    error: query.error,
  };
}
