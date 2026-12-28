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
  retryAssignments?: (keyof DeploymentPair)[];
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
    mutationFn: async ({ pair, intuneAppId, wingetId, assignments, baselineAssignments, retryAssignments, categories, relationships, baselineRelationships, allowAvailableUninstall }) => {
      const token = await getAccessToken();
      if (!token) {
        const error = new Error('Not authenticated');
        throw pair ? Object.assign(error, { nothingWritten: true }) : error;
      }

      let response: Response;
      let errorBody;
      try {
        response = await fetch(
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
            body: JSON.stringify({ pair, assignments, baselineAssignments, retryAssignments, categories, wingetId, relationships, baselineRelationships, allowAvailableUninstall }),
          }
        );
        if (response.ok) return await response.json();
        // A 409 can follow a partial write, so an unreadable result leaves both apps uncertain.
        errorBody = (pair && response.status === 409
          ? await response.json()
          : await response.json().catch(() => ({}))) ?? {};
      } catch (error) {
        if (!pair || !assignments) throw error;
        throw Object.assign(error instanceof Error ? error : new Error('Failed to update app settings'), {
          retryAssignments: ['standard', 'companion'],
        });
      }

      const error = new Error(errorBody.error || 'Failed to update app settings');
      if (pair && response.status < 500 && !errorBody.standard && !errorBody.companion) {
        throw Object.assign(error, { nothingWritten: true });
      }
      if (pair && assignments && (response.status === 409 || response.status >= 500)) {
        const failed = (['standard', 'companion'] as const).filter(role => errorBody[role]?.success === false);
        // A partial save also returns 409. A conflict has no per-app failures.
        if (failed.length) throw Object.assign(error, { retryAssignments: failed });
        if (response.status >= 500) throw Object.assign(error, { retryAssignments: ['standard', 'companion'] });
      }
      throw error;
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
