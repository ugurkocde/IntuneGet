'use client';

import type { DeploymentPair } from '@/lib/split-app';
import type { AppRelationship } from '@/types/intune';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMicrosoftAuth } from './useMicrosoftAuth';
import { useMspOptional } from './useMspOptional';
import type { PackageAssignment, IntuneAppCategorySelection } from '@/types/upload';

interface UpdateAppSettingsRequest {
  pair?: DeploymentPair;
  intuneAppId: string;
  wingetId: string;
  assignments?: PackageAssignment[];
  baselineAssignments?: PackageAssignment[];
  categories?: IntuneAppCategorySelection[];
  relationships?: AppRelationship[];
  baselineRelationships?: AppRelationship[];
  allowAvailableUninstall?: boolean;
}

export function useUpdateAppSettings() {
  const { getAccessToken } = useMicrosoftAuth();
  const { isMspUser, selectedTenantId } = useMspOptional();
  const queryClient = useQueryClient();
  const tenantKey = isMspUser ? selectedTenantId || 'primary' : 'self';

  const mutation = useMutation<{
    success: boolean;
    standard?: { unchanged?: boolean };
    companion?: { unchanged?: boolean };
  }, Error, UpdateAppSettingsRequest>({
    mutationFn: async ({ pair, intuneAppId, wingetId, assignments, baselineAssignments, categories, relationships, baselineRelationships, allowAvailableUninstall }) => {
      const token = await getAccessToken();
      if (!token) {
        throw new Error('Not authenticated');
      }

      const response = await fetch(
        `/api/intune/apps/${encodeURIComponent(intuneAppId)}/${pair ? 'paired-settings' : 'settings'}`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            ...(isMspUser && selectedTenantId
              ? { 'X-MSP-Tenant-Id': selectedTenantId }
              : {}),
          },
          body: JSON.stringify({ pair, assignments, baselineAssignments, categories, wingetId, relationships, baselineRelationships, allowAvailableUninstall }),
        }
      );

      if (!response.ok) {
        const errorBody = await response.json().catch(() => ({}));
        throw new Error(errorBody.error || 'Failed to update app settings');
      }

      return response.json();
    },
    onError: (_error, variables) => {
      if (variables.pair) queryClient.invalidateQueries({
        queryKey: ['catalog', 'deployed-config', variables.wingetId, tenantKey], refetchType: 'none',
      });
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({
        queryKey: ['catalog', 'deployed-config', variables.wingetId, tenantKey],
      });
    },
  });

  return {
    updateSettings: mutation.mutateAsync,
    isUpdating: mutation.isPending,
    error: mutation.error,
    reset: mutation.reset,
  };
}
