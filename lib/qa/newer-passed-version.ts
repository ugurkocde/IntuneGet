import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database';
import { compareVersions } from '@/lib/version-compare';
import { COMPATIBILITY_BATCH_LIMIT, getPackageCompatibilityBlocks, packageCompatibilityKey } from '@/lib/package-eligibility';
import { loadInstallerSecurityHolds } from './installer-security-holds';

type Request = { wingetId: string; architecture: string; version: string; jobCreatedAt: string };
const pageSize = 500;
const resultLimit = 5000;

/** Results follow request order. Undefined means the entire lookup was inconclusive. */
export async function findNewerPassedVersions(
  client: SupabaseClient<Database>, requests: Request[], deadline: number, signal: AbortSignal,
) {
  if (requests.length > 50) return undefined;
  return lookup(client, requests, deadline, signal);
}

// The two recovery callers keep their original exact filters and pagination.
// Display reads also require complete counts and fit in one hold and block batch.
async function lookup(
  client: SupabaseClient<Database>, requests: Request[], deadline: number, signal?: AbortSignal,
): Promise<Array<string | null> | undefined> {
  if (!requests.length) return [];
  const expired = () => signal?.aborted || Date.now() >= deadline;
  const ids = [...new Set(requests.map(request => request.wingetId))];
  const architectures = [...new Set(requests.map(request => request.architecture))];
  const earliest = requests.reduce((a, b) => Date.parse(a.jobCreatedAt) <= Date.parse(b.jobCreatedAt) ? a : b);
  const candidates: Parameters<typeof getPackageCompatibilityBlocks>[1] = [];
  const matches = requests.map(() => [] as number[]);
  let total: number | undefined;
  try {
    for (let offset = 0; ; offset += pageSize) {
      if (expired()) return undefined;
      const query = client.from('qa_package_results')
        .select('winget_id, architecture, tested_version, installer_sha256, virustotal_malicious, virustotal_suspicious, tested_at_utc',
          signal ? { count: 'exact' } : {});
      if (ids.length === 1) query.eq('winget_id', ids[0]);
      else query.in('winget_id', ids);
      if (architectures.length === 1) query.eq('architecture', architectures[0]);
      else query.in('architecture', architectures);
      query.eq('outcome', 'Passed').gt('tested_at_utc', earliest.jobCreatedAt)
        .order('package_profile_sha256').range(offset, offset + pageSize - 1);
      if (signal) query.abortSignal(signal);
      const { data, error, count } = await query;
      if (error || !data || expired()) return undefined;
      if (signal) {
        if (count == null || count >= resultLimit || (total !== undefined && total !== count)
          || data.length !== Math.min(pageSize, count - offset)) return undefined;
        total = count;
      }
      for (const row of data) {
        if (!row.tested_at_utc || (row.virustotal_malicious ?? 0) > 0 || (row.virustotal_suspicious ?? 0) > 0) continue;
        const wingetId = signal ? row.winget_id : requests[0].wingetId;
        const architecture = signal ? row.architecture : requests[0].architecture;
        const index = candidates.length;
        requests.forEach((request, i) => {
          if (request.wingetId !== wingetId || request.architecture !== architecture
            || (signal && !(Date.parse(row.tested_at_utc) > Date.parse(request.jobCreatedAt)))
            || compareVersions(row.tested_version, request.version) <= 0) return;
          matches[i].push(index);
          if (index === candidates.length) candidates.push({ wingetId, version: row.tested_version, architecture, installerSha256: row.installer_sha256 });
        });
        if (signal && candidates.length >= COMPATIBILITY_BATCH_LIMIT) return undefined;
      }
      if (data.length < pageSize || offset + data.length === total) break;
    }

    if (!candidates.length) return requests.map(() => null);
    if (expired()) return undefined;
    const hashes = candidates.map(candidate => candidate.installerSha256);
    if (signal && (new Set(hashes.map(hash => hash.toLowerCase())).size > 100 || hashes.some(hash => !/^[a-f0-9]{64}$/i.test(hash)))) return undefined;
    const holds = signal ? await loadInstallerSecurityHolds(client, hashes, signal)
      : await loadInstallerSecurityHolds(client, hashes);
    if (expired()) return undefined;
    const blocks = signal ? await getPackageCompatibilityBlocks(client, candidates, signal)
      : await getPackageCompatibilityBlocks(client, candidates);
    if (expired()) return undefined;
    return matches.map(indices => {
      let best: string | null = null;
      for (const index of indices) {
        const candidate = candidates[index];
        if (holds.has(candidate.installerSha256.toLowerCase()) || blocks.has(packageCompatibilityKey(candidate))) continue;
        if (best === null || compareVersions(candidate.version, best) > 0) best = candidate.version;
      }
      return best;
    });
  } catch {
    return undefined;
  }
}

/** Null means no eligible version. Undefined means the lookup could not finish. */
export async function findNewerPassedVersion(
  client: SupabaseClient<Database>,
  wingetId: string,
  architecture: string,
  version: string,
  jobCreatedAt: string,
  deadline = Infinity,
): Promise<string | null | undefined> {
  return (await lookup(client, [{ wingetId, architecture, version, jobCreatedAt }], deadline))?.[0];
}
