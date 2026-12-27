'use client';

import { useQuery, useInfiniteQuery } from '@tanstack/react-query';
import type { NormalizedPackage, NormalizedInstaller, LocaleVariant, StoreManifestResponse } from '@/types/winget';
import type { ChangelogData } from '@/components/InstallationChangelog';

interface PopularPackagesResponse {
  packages: NormalizedPackage[];
  count: number;
  total?: number;
  offset?: number;
  limit?: number;
  hasMore?: boolean;
}

interface SearchPackagesResponse {
  packages: NormalizedPackage[];
  count?: number;
}

interface CatalogPackageResponse {
  package: NormalizedPackage;
}

export interface ManifestResponse {
  manifest: { id: string; name: string; publisher: string; version: string };
  installers: NormalizedInstaller[];
  recommendedInstaller?: NormalizedInstaller;
  versions?: string[];
}

export class ManifestFetchError extends Error {
  constructor(message: string, public readonly suggestions: string[], public readonly retryable = true) {
    super(message);
    this.name = 'ManifestFetchError';
  }
}

interface Category {
  category: string;
  count: number;
}

interface CategoriesResponse {
  count: number;
  totalApps: number;
  categories: Category[];
}

interface ChangelogSummary {
  filesAdded: number;
  shortcutsCreated: number;
  servicesCreated: number;
  registryEntriesAdded: number;
  installedSizeMB: number | null;
}

interface ChangelogResponse {
  changelog: ChangelogData;
  summary: ChangelogSummary;
}

export function usePopularPackages(limit: number = 12, category?: string | null, enabled = true) {
  return useQuery<PopularPackagesResponse>({
    queryKey: ['packages', 'popular', limit, category],
    enabled,
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({ limit: limit.toString() });
      if (category) params.append('category', category);
      const response = await fetch(`/api/winget/popular?${params.toString()}`, { signal });
      if (!response.ok) {
        throw new Error('Failed to fetch popular packages');
      }
      return response.json();
    },
  });
}

interface InfinitePackagesResponse {
  packages: NormalizedPackage[];
  count: number;
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

export function useInfinitePackages(pageSize: number = 20, category?: string | null, sort?: string, enabled = true) {
  return useInfiniteQuery<InfinitePackagesResponse>({
    queryKey: ['packages', 'infinite', pageSize, category, sort],
    enabled,
    queryFn: async ({ pageParam = 0, signal }) => {
      const params = new URLSearchParams({
        limit: pageSize.toString(),
        offset: (pageParam as number).toString(),
      });
      if (category) params.append('category', category);
      if (sort) params.append('sort', sort);
      const response = await fetch(`/api/winget/popular?${params.toString()}`, { signal });
      if (!response.ok) {
        throw new Error('Failed to fetch packages');
      }
      return response.json();
    },
    initialPageParam: 0,
    getNextPageParam: (lastPage) => {
      if (!lastPage.hasMore) {
        return undefined;
      }

      return lastPage.offset + lastPage.count;
    },
  });
}

export function usePackagesByCategory(category: string, limit: number = 10, enabled = true) {
  return useQuery<PopularPackagesResponse>({
    queryKey: ['packages', 'byCategory', category, limit],
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({
        limit: limit.toString(),
        category,
      });
      const response = await fetch(`/api/winget/popular?${params.toString()}`, { signal });
      if (!response.ok) {
        throw new Error('Failed to fetch packages by category');
      }
      return response.json();
    },
    enabled: !!category && enabled,
    staleTime: 5 * 60 * 1000,
  });
}

export function useSearchPackages(query: string, limit: number = 50, category?: string | null, sort?: string) {
  return useQuery<SearchPackagesResponse>({
    queryKey: ['packages', 'search', query, limit, category, sort],
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({
        q: query,
        limit: limit.toString(),
      });
      if (category) params.append('category', category);
      if (sort) params.append('sort', sort);
      const response = await fetch(`/api/winget/search?${params.toString()}`, { signal });
      if (!response.ok) {
        throw new Error('Search failed');
      }
      return response.json();
    },
    enabled: query.length >= 2,
  });
}

export function useCatalogPackage(packageId: string | null, resolveVariant = false) {
  return useQuery<CatalogPackageResponse>({
    queryKey: ['packages', 'catalog-package', packageId, resolveVariant],
    queryFn: async ({ signal }) => {
      const response = await fetch(
        `/api/winget/catalog-package?id=${encodeURIComponent(packageId!)}${resolveVariant ? '&resolveVariant=1' : ''}`,
        { signal },
      );
      if (!response.ok) {
        throw new Error(
          response.status === 404
            ? 'Package not found in the supported catalog'
            : 'Failed to load catalog package',
        );
      }
      return response.json();
    },
    enabled: !!packageId,
    retry: false,
  });
}

export function usePackageManifest(id: string, version?: string, arch?: string, skip?: boolean) {
  return useQuery<ManifestResponse, ManifestFetchError>({
    queryKey: ['packages', 'manifest', id, version, arch],
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({ id });
      if (version) params.append('version', version);
      if (arch) params.append('arch', arch);

      const response = await fetch(`/api/winget/manifest?${params.toString()}`, { signal });
      if (!response.ok) {
        const body = await response.json().catch(() => null) as {
          message?: string;
          retryable?: boolean;
          suggestions?: Array<{ id?: string; name?: string }>;
        } | null;
        const suggestions = body?.suggestions
          ?.map((suggestion) => suggestion.name || suggestion.id)
          .filter(Boolean)
          .map(String) || [];
        throw new ManifestFetchError(
          body?.message || 'Failed to fetch manifest',
          suggestions,
          body?.retryable !== false && response.status !== 409 && response.status !== 404,
        );
      }
      return response.json();
    },
    enabled: !!id && !skip,
    retry: (failureCount, error) => error.retryable && failureCount < 1,
  });
}

export function useCategories() {
  return useQuery<CategoriesResponse>({
    queryKey: ['categories'],
    queryFn: async ({ signal }) => {
      const response = await fetch('/api/winget/categories', { signal });
      if (!response.ok) {
        throw new Error('Failed to fetch categories');
      }
      return response.json();
    },
    staleTime: 5 * 60 * 1000, // Cache for 5 minutes
  });
}

export function useInstallationChangelog(id: string, version?: string) {
  return useQuery<ChangelogResponse>({
    queryKey: ['changelog', id, version],
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({ id });
      if (version) params.append('version', version);
      const response = await fetch(`/api/winget/changelog?${params.toString()}`, { signal });
      if (!response.ok) {
        if (response.status === 404) {
          // Return null data for 404 (no changelog available)
          return { changelog: null, summary: null } as unknown as ChangelogResponse;
        }
        throw new Error('Failed to fetch changelog');
      }
      return response.json();
    },
    enabled: !!id,
    staleTime: 10 * 60 * 1000, // Cache for 10 minutes
  });
}

interface LocaleVariantsResponse {
  parentId: string;
  count: number;
  variants: LocaleVariant[];
}

export function useLocaleVariants(parentWingetId: string | null) {
  return useQuery<LocaleVariantsResponse>({
    queryKey: ['packages', 'variants', parentWingetId],
    queryFn: async ({ signal }) => {
      const response = await fetch(`/api/winget/variants?id=${encodeURIComponent(parentWingetId!)}`, { signal });
      if (!response.ok) {
        throw new Error('Failed to fetch locale variants');
      }
      return response.json();
    },
    enabled: !!parentWingetId,
    staleTime: 5 * 60 * 1000,
  });
}

class FetchError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function useStoreManifest(packageIdentifier: string | undefined, skip?: boolean) {
  return useQuery<StoreManifestResponse>({
    queryKey: ['store', 'manifest', packageIdentifier],
    queryFn: async ({ signal }) => {
      const response = await fetch(`/api/store/manifest?id=${encodeURIComponent(packageIdentifier!)}`, { signal });
      if (!response.ok) {
        throw new FetchError('Failed to fetch store manifest', response.status);
      }
      return response.json();
    },
    enabled: !!packageIdentifier && !skip,
    staleTime: 30 * 60 * 1000,
    retry: (failureCount, error) => {
      if (error instanceof FetchError && error.status >= 400 && error.status < 500) return false;
      return failureCount < 2;
    },
  });
}
