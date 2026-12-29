'use client';

import { useQuery } from '@tanstack/react-query';
import type { DeployedPackage } from '@/lib/catalog/types';
import { useMicrosoftAuth } from './useMicrosoftAuth';
import { useMspOptional } from './useMspOptional';

interface PersonalCatalog {
  deployedWingetIds: string[];
  count: number;
  packages: DeployedPackage[];
  notInCatalog: number;
}

export function useDeployedCatalog(enabled: boolean) {
  const { getAccessToken, isAuthenticated, user } = useMicrosoftAuth();
  const { isMspUser, selectedTenantId } = useMspOptional();
  const tenant = isMspUser ? selectedTenantId : null;
  const scope = [user?.id, user?.tenantId, tenant];
  const query = useQuery({
    queryKey: ['catalog', 'deployed', 'packages', ...scope],
    enabled: enabled && isAuthenticated && !!user?.id && !!user.tenantId,
    retry: false,
    queryFn: async ({ signal }) => {
      const token = await getAccessToken();
      if (!token) throw new Error('Not authenticated');
      const response = await fetch('/api/intune/apps/deployed?include=packages', {
        signal,
        headers: {
          Authorization: 'Bearer ' + token,
          ...(tenant ? { 'X-MSP-Tenant-Id': tenant } : {}),
        },
      });
      if (!response.ok) throw new Error('Deployed catalog unavailable');
      const data: PersonalCatalog = await response.json();
      const ids = new Set(data.deployedWingetIds);
      if (!Array.isArray(data.deployedWingetIds) || ids.size !== data.count || ids.size !== data.deployedWingetIds.length ||
          !Array.isArray(data.packages) || !data.packages.every(pkg =>
            typeof pkg.name === 'string' && typeof pkg.publisher === 'string' && pkg.version && ids.delete(pkg.id)) ||
          ids.size !== data.notInCatalog) throw new Error('Incomplete deployed catalog');
      return data;
    },
  });
  return { scopeKey: JSON.stringify(scope), query };
}

export function filterDeployedPackages(
  packages: DeployedPackage[], search: string, category: string | null, sort: 'popular' | 'name' | 'newest'
) {
  const query = search.length >= 2 ? search.toLowerCase() : '';
  return packages.filter(pkg =>
    (!category || pkg.category?.toLowerCase() === category.toLowerCase()) &&
    (!query || [pkg.name, pkg.publisher, pkg.id].some(value => value.toLowerCase().includes(query)))
  ).sort((a, b) => {
    if (sort === 'popular') {
      const rank = (a.popularityRank ?? Infinity) - (b.popularityRank ?? Infinity);
      if (rank) return rank;
    }
    if (sort === 'newest') {
      const date = (Date.parse(b.created_at ?? '') || 0) - (Date.parse(a.created_at ?? '') || 0);
      if (date) return date;
    }
    return a.name.localeCompare(b.name);
  });
}
