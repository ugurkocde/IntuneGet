import { databaseOperationError } from '@/lib/db/error-log';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database';

export type PackageEligibilityBlockCode =
  | 'vendor_retired'
  | 'upstream_removed'
  | 'unsupported_managed_install'
  | 'unsupported_managed_uninstall'
  | 'unsupported_installer_source';

export interface PackageEligibilityBlock {
  wingetId: string;
  code: PackageEligibilityBlockCode;
}

export type PackageCompatibilityBlockCode =
  Database['public']['Tables']['qa_package_blocks']['Row']['block_code'];

export interface PackageCompatibilityBlock {
  wingetId: string;
  version: string;
  architecture: 'x64' | 'x86' | 'arm64';
  installerSha256: string;
  code: PackageCompatibilityBlockCode;
  detail: string;
}

export const PACKAGE_UNAVAILABLE_MESSAGE =
  'This app is not available for automated deployment.';

export const PACKAGE_VERSION_UNAVAILABLE_MESSAGE =
  'This app version is not available for automated deployment.';

type CompatibilityInput = { wingetId: string; version: string; architecture: string; installerSha256: string };
export function packageCompatibilityKey(input: CompatibilityInput): string {
  return JSON.stringify([input.wingetId.trim(), input.version.trim(), input.architecture.trim().toLowerCase(), input.installerSha256.trim().toUpperCase()]);
}
export const COMPATIBILITY_BATCH_LIMIT = 1000;
export async function getPackageCompatibilityBlocks(supabase: SupabaseClient<Database>, inputs: CompatibilityInput[], signal?: AbortSignal): Promise<Set<string>> {
  if (!inputs.length) return new Set();
  const wanted = new Set(inputs.map(packageCompatibilityKey));
  const unique = (values: string[]) => [...new Set(values)];
  const query = supabase.from('qa_package_blocks')
    .select('winget_id, version, architecture, installer_sha256', signal ? { count: 'exact' } : {})
    .in('winget_id', unique(inputs.map(x => x.wingetId.trim())))
    .in('version', unique(inputs.map(x => x.version.trim())))
    .in('architecture', unique(inputs.map(x => x.architecture.trim().toLowerCase())) as Array<'x64' | 'x86' | 'arm64'>)
    .in('installer_sha256', unique(inputs.map(x => x.installerSha256.trim().toUpperCase())))
    .limit(COMPATIBILITY_BATCH_LIMIT);
  if (signal) query.abortSignal(signal);
  const { data, error, count } = await query;
  if (error || (signal && (!data || count !== data.length)) || (data?.length ?? 0) >= COMPATIBILITY_BATCH_LIMIT) throw new Error('Could not verify complete package compatibility batch');
  return new Set((data || []).map(row => packageCompatibilityKey({ wingetId: row.winget_id, version: row.version, architecture: row.architecture, installerSha256: row.installer_sha256 })).filter(key => wanted.has(key)));
}

// Keep PostgREST URLs bounded even for long package IDs and versions. A SHA
// can be shared by multiple releases, so only an exact tuple can block work.
export async function getPackageCompatibilityCodes(
  supabase: SupabaseClient<Database>, inputs: readonly CompatibilityInput[]
): Promise<Map<string, PackageCompatibilityBlockCode>> {
  const wanted = new Set(inputs.map(packageCompatibilityKey));
  const hashes = [...new Set(inputs.map(input => input.installerSha256.trim().toUpperCase()))];
  const codes = new Map<string, PackageCompatibilityBlockCode>();
  const chunkSize = 50;
  for (let offset = 0; offset < hashes.length; offset += chunkSize) {
    const { data, error, count } = await supabase.from('qa_package_blocks')
      .select('winget_id, version, architecture, installer_sha256, block_code', { count: 'exact' })
      .in('installer_sha256', hashes.slice(offset, offset + chunkSize))
      .limit(COMPATIBILITY_BATCH_LIMIT);
    if (error) throw databaseOperationError('Could not verify package compatibility', error);
    if (!Array.isArray(data) || count !== data.length || data.length > COMPATIBILITY_BATCH_LIMIT) {
      throw new Error('Could not verify complete package compatibility batch');
    }
    for (const row of data) {
      const key = packageCompatibilityKey({
        wingetId: row.winget_id, version: row.version,
        architecture: row.architecture, installerSha256: row.installer_sha256,
      });
      if (!wanted.has(key)) continue;
      if (!row.block_code || codes.has(key)) throw new Error('Ambiguous package compatibility block');
      codes.set(key, row.block_code);
    }
  }
  return codes;
}

export interface CatalogExclusion {
  wingetId: string;
  reason: string;
}

/**
 * Look up a winget ID on the permanent catalog denylist
 * (public.curated_excluded_apps). Excluded packages never enter
 * curated_apps, so app requests for them can never be fulfilled and
 * must be refused with the recorded reason instead of accepted.
 * Case-insensitive because users often type a differently-cased id.
 */
export async function getCatalogExclusion(
  supabase: SupabaseClient<Database>,
  wingetId: string
): Promise<CatalogExclusion | null> {
  const id = wingetId.trim();
  if (!id) return null;

  const { data, error } = await supabase
    .from('curated_excluded_apps')
    .select('winget_id, reason')
    .ilike('winget_id', id)
    .limit(1)
    .maybeSingle();
  if (error) {
    throw databaseOperationError('Could not verify package availability', error);
  }

  return data ? { wingetId: data.winget_id, reason: data.reason } : null;
}

export async function getPackageEligibilityBlocks(
  supabase: SupabaseClient<Database>,
  wingetIds: readonly string[],
  signal?: AbortSignal
): Promise<PackageEligibilityBlock[]> {
  const ids = Array.from(
    new Set(wingetIds.map((id) => id.trim()).filter(Boolean))
  );
  if (ids.length === 0) return [];

  const query = supabase
    .from('package_eligibility_blocks')
    .select('winget_id, block_code')
    .in('winget_id', ids);
  const { data, error } = await (signal ? query.abortSignal(signal) : query);
  if (error) {
    throw databaseOperationError('Could not verify package availability', error);
  }

  return (data || []).map((row) => ({
    wingetId: row.winget_id,
    code: row.block_code,
  }));
}

/**
 * Look up a reviewed compatibility block for one immutable installer payload.
 * Exact tuple matching prevents a bad vendor release from reaching either QA
 * or customer packaging without disabling a future corrected release.
 */
export async function getPackageCompatibilityBlock(
  supabase: SupabaseClient<Database>,
  input: {
    wingetId: string;
    version: string;
    architecture: string;
    installerSha256: string;
  }
): Promise<PackageCompatibilityBlock | null> {
  const architecture = input.architecture.trim().toLowerCase();
  const installerSha256 = input.installerSha256.trim().toUpperCase();
  if (
    !input.wingetId.trim() ||
    !input.version.trim() ||
    !['x64', 'x86', 'arm64'].includes(architecture) ||
    !/^[A-F0-9]{64}$/.test(installerSha256)
  ) {
    return null;
  }

  const { data, error } = await supabase
    .from('qa_package_blocks')
    .select('winget_id, version, architecture, installer_sha256, block_code, detail')
    .eq('winget_id', input.wingetId.trim())
    .eq('version', input.version.trim())
    .eq('architecture', architecture as 'x64' | 'x86' | 'arm64')
    .eq('installer_sha256', installerSha256)
    .maybeSingle();
  if (error) {
    throw databaseOperationError('Could not verify package compatibility', error);
  }

  return data
    ? {
        wingetId: data.winget_id,
        version: data.version,
        architecture: data.architecture,
        installerSha256: data.installer_sha256,
        code: data.block_code,
        detail: data.detail,
      }
    : null;
}
