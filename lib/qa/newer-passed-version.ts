import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database';
import { compareVersions } from '@/lib/version-compare';
import { getPackageCompatibilityBlocks, packageCompatibilityKey } from '@/lib/package-eligibility';
import { loadInstallerSecurityHolds } from './installer-security-holds';

/** Null means no eligible version. Undefined means the lookup could not finish. */
export async function findNewerPassedVersion(
  client: SupabaseClient<Database>,
  wingetId: string,
  architecture: string,
  version: string,
  jobCreatedAt: string,
  deadline = Infinity,
): Promise<string | null | undefined> {
  const pageSize = 500;
  const candidates: Parameters<typeof getPackageCompatibilityBlocks>[1] = [];
  try {
    for (let offset = 0; ; offset += pageSize) {
      if (Date.now() >= deadline) return undefined;
      const { data, error } = await client.from('qa_package_results')
        .select('tested_version, installer_sha256, virustotal_malicious, virustotal_suspicious, tested_at_utc')
        .eq('winget_id', wingetId).eq('architecture', architecture).eq('outcome', 'Passed')
        .gt('tested_at_utc', jobCreatedAt)
        .order('package_profile_sha256').range(offset, offset + pageSize - 1);
      if (error || !data) return undefined;
      for (const row of data) {
        if (!row.tested_at_utc) continue;
        if ((row.virustotal_malicious ?? 0) > 0 || (row.virustotal_suspicious ?? 0) > 0) continue;
        if (compareVersions(row.tested_version, version) <= 0) continue;
        candidates.push({ wingetId, version: row.tested_version, architecture, installerSha256: row.installer_sha256 });
      }
      if (data.length < pageSize) break;
    }

    if (!candidates.length) return null;
    if (Date.now() >= deadline) return undefined;
    const holds = await loadInstallerSecurityHolds(client, candidates.map(candidate => candidate.installerSha256));
    if (Date.now() >= deadline) return undefined;
    const blocks = await getPackageCompatibilityBlocks(client, candidates);
    let newest: string | null = null;
    for (const candidate of candidates) {
      if (holds.has(candidate.installerSha256.toLowerCase()) || blocks.has(packageCompatibilityKey(candidate))) continue;
      if (newest === null || compareVersions(candidate.version, newest) > 0) newest = candidate.version;
    }
    return newest;
  } catch {
    return undefined;
  }
}
