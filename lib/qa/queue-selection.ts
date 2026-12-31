import { curatedQueueInputs } from './curated-queue';
import { resolveCuratedAppForLive } from './live-curated';
import { isQaRunnerArchitectureSupported } from './candidate';
import { validateCurrentQaPackageProfile } from './package-profile';
import type { Database, Json } from '@/types/database';
import type { InstallerSecurityHolds } from './installer-security-holds';
import type { SupabaseClient } from '@supabase/supabase-js';

export interface QaQueueCandidate {
  id: string; winget_id: string; version: string; architecture: string;
  installer_sha256: string; package_profile_sha256: string | null;
  test_config: Json; priority: number; enqueued_at: string;
  next_retry_at?: string | null;
  status?: string;
  test_level?: string;
  demand_source?: string;
  catalog_version_at_enqueue?: string | null;
}

const STALE_LOOKUP_LIMIT = 1000;

function hasCatalogSnapshot(candidate: QaQueueCandidate): boolean {
  return candidate.status === 'queued' && candidate.test_level === 'psadt-package' &&
    ['managed', 'catalog'].includes(candidate.demand_source || '') &&
    typeof candidate.test_config === 'object' && candidate.test_config !== null &&
    !Array.isArray(candidate.test_config) && candidate.test_config.profileKind === 'catalog-default' &&
    typeof candidate.catalog_version_at_enqueue === 'string' && candidate.catalog_version_at_enqueue.length > 0;
}

/** Match the existing retry guard without ordering vendor version strings. */
export function isStaleQaCatalogCandidate(candidate: QaQueueCandidate, catalogVersion: unknown, exempt = false): boolean {
  return !exempt && hasCatalogSnapshot(candidate) && typeof catalogVersion === 'string' && catalogVersion.length > 0 &&
    catalogVersion !== candidate.catalog_version_at_enqueue && catalogVersion !== candidate.version;
}

/** Unknown or truncated demand evidence never authorizes background supersession. */
export async function loadStaleQaCatalogCandidateIds(supabase: SupabaseClient, candidates: readonly QaQueueCandidate[]): Promise<Set<string>> {
  const background = candidates.filter(hasCatalogSnapshot);
  if (!background.length) return new Set();
  const ids = background.map(c => c.id), apps = [...new Set(background.map(c => c.winget_id))];
  const versions = [...new Set(background.map(c => c.version))];
  const activeJobs = ['awaiting_qa', 'queued', 'packaging'];
  const reads = await Promise.all([
    supabase.from('curated_apps').select('winget_id,latest_version').in('winget_id', apps).limit(STALE_LOOKUP_LIMIT),
    supabase.from('qa_retest_grants').select('candidate_id').in('candidate_id', ids).limit(STALE_LOOKUP_LIMIT),
    supabase.from('qa_repair_requests').select('candidate_id').in('candidate_id', ids).limit(STALE_LOOKUP_LIMIT),
    supabase.from('packaging_jobs').select('qa_candidate_id').in('status', activeJobs).in('qa_candidate_id', ids).limit(STALE_LOOKUP_LIMIT),
    // Version-only filtering also catches case variants of the WinGet identity.
    supabase.from('packaging_jobs').select('winget_id,version,architecture,installer_sha256').in('status', activeJobs).in('version', versions).limit(STALE_LOOKUP_LIMIT),
  ]);
  if (reads.some(r => r.error)) throw new Error('QA catalog supersession evidence is unavailable');
  if (reads.some(r => !Array.isArray(r.data) || r.data.length >= STALE_LOOKUP_LIMIT)) return new Set();
  const [catalog, grants, repairs, linked, payloadJobs] = [
    reads[0].data!, reads[1].data!, reads[2].data!, reads[3].data!, reads[4].data!,
  ] as const;
  const exempt = new Set<string>();
  for (const row of [...grants, ...repairs]) {
    if (typeof row.candidate_id !== 'string') return new Set();
    exempt.add(row.candidate_id);
  }
  for (const row of linked) {
    if (typeof row.qa_candidate_id !== 'string') return new Set();
    exempt.add(row.qa_candidate_id);
  }
  const payloadKey = (row: { winget_id: string; version: string; architecture: string; installer_sha256: string }) =>
    JSON.stringify([row.winget_id.toLowerCase(), row.version, row.architecture, row.installer_sha256.toUpperCase()]);
  const payloadFields = ['winget_id', 'version', 'architecture', 'installer_sha256'] as const;
  if (payloadJobs.some(row => payloadFields.some(key => typeof row[key] !== 'string'))) return new Set();
  const demandedPayloads = new Set(payloadJobs.map(payloadKey));
  const stale = new Set<string>();
  for (const candidate of background) {
    const bindings = catalog.filter(row => row.winget_id === candidate.winget_id);
    if (bindings.length !== 1) continue;
    if (isStaleQaCatalogCandidate(candidate, bindings[0].latest_version,
      exempt.has(candidate.id) || demandedPayloads.has(payloadKey(candidate)))) stale.add(candidate.id);
  }
  return stale;
}

export function orderQaQueue<T extends { order(column: string, options: { ascending: boolean }): T }>(query: T): T {
  return query.order('priority', { ascending: false })
    .order('enqueued_at', { ascending: true }).order('id', { ascending: true });
}

// Shared by the dispatcher and public queue. Reasons remain private.
export function qaQueueCandidateReason(candidate: QaQueueCandidate, now: Date, holds: InstallerSecurityHolds = new Map()): string | null {
  if (holds.has(candidate.installer_sha256.toLowerCase())) return 'installer-security-hold';
  if (!Number.isInteger(candidate.priority) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate.id) ||
      !Number.isFinite(Date.parse(candidate.enqueued_at))) return 'queue-metadata-invalid';
  if (!candidate.next_retry_at || (candidate.next_retry_at !== '-infinity' && !Number.isFinite(Date.parse(candidate.next_retry_at)))) return 'queue-retry-missing';
  if (candidate.next_retry_at && Date.parse(candidate.next_retry_at) > now.getTime()) return 'source-retry-pending';
  if (!isQaRunnerArchitectureSupported(candidate.architecture)) return 'runner-architecture-unsupported';
  const validation = validateCurrentQaPackageProfile({
    testConfig: candidate.test_config, candidatePackageProfileSha256: candidate.package_profile_sha256,
    candidateWingetId: candidate.winget_id, candidateVersion: candidate.version,
    candidateArchitecture: candidate.architecture, candidateInstallerSha256: candidate.installer_sha256,
  });
  return validation.valid ? null : validation.reason;
}

type RunHint = Database['public']['Functions']['qa_queue_run_hints']['Returns'][number];

const MAX_WAIT_MS = 12 * 60 * 60 * 1000;

export async function readRunHints(supabase: SupabaseClient, timeoutMs: number): Promise<RunHint[]> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const lookup = supabase.rpc('qa_queue_run_hints', {});
    const result = await Promise.race([
      'abortSignal' in lookup ? lookup.abortSignal(controller.signal) : lookup,
      new Promise<null>(resolve => {
        timer = setTimeout(() => { resolve(null); controller.abort(); }, timeoutMs);
      }),
    ]);
    if (!result || result.error || !Array.isArray(result.data)) {
      console.warn('[qa-queue] using FIFO', { reason: result ? 'lookup-error' : 'timeout', timeoutMs });
      return [];
    }
    return result.data;
  } catch {
    console.warn('[qa-queue] using FIFO', { reason: 'lookup-failed', timeoutMs });
    return [];
  } finally {
    clearTimeout(timer);
  }
}

// Compare against the first eligible ordinary row after applying the shared
// run plan. Keep the cooldown and priority comparison inside the claim's RPC.
export async function readCuratedQueueLeader(supabase: SupabaseClient, ordinaryId: string | null) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const lookup = supabase.rpc('qa_curated_before', { p_ordinary_id: ordinaryId });
    const result = await Promise.race([
      'abortSignal' in lookup ? lookup.abortSignal(controller.signal) : lookup,
      new Promise<null>(resolve => {
        timer = setTimeout(() => { resolve(null); controller.abort(); }, 750);
      }),
    ]);
    if (!result || result.error || result.data === undefined) throw new Error();
    const row = result.data;
    if (row === null) return { status: 'ordinary' } as const;

    // Retirement can expose another curated winner in the same dispatch.
    // Count this row, but withhold predictions until the next snapshot.
    const app = resolveCuratedAppForLive(row.app_id);
    if (!app) return { status: 'invalid' } as const;
    try {
      curatedQueueInputs(row);
    } catch {
      return { status: 'invalid' } as const;
    }
    return { status: 'curated', item: { wingetId: app.packageId, displayName: app.name, version: row.version,
      architecture: app.architecture, enqueuedAt: row.enqueued_at } } as const;
  } catch {
    console.warn('[qa-live] curated queue order unavailable');
    return { status: 'unknown' } as const;
  } finally {
    clearTimeout(timer);
  }
}

// Within a priority, an overdue long run takes precedence over a deferrable
// long head. Otherwise prefer greater demand, then shorter runs on ties.
export async function planQaQueue(supabase: SupabaseClient, now: Date, cachedRead?: () => Promise<RunHint[]>) {
  const hints = cachedRead ? await cachedRead().catch(() => {
    console.warn('[qa-queue] using FIFO', { reason: 'cache-error' });
    return [];
  }) : await readRunHints(supabase, 2000);
  return orderByRunHints(hints, now);
}

export function orderByRunHints(hints: RunHint[], now: Date) {
  const byId = new Map(hints.map(h => [h.id, h]));
  // Keep blocked rows in their original slots so dispatch can retire them.
  const pending = hints.filter(h => !h.blocked);
  const ordered: string[] = [];
  const moved = new Set<string>();
  const aged = (h: RunHint) => !!h.deferred_since && now.getTime() - Date.parse(h.deferred_since) >= MAX_WAIT_MS;
  const overdue = (h: RunHint) => (h.seconds ?? 0) > 3600 && aged(h);
  for (const slot of hints) {
    if (slot.blocked) {
      ordered.push(slot.id);
      continue;
    }
    let pick = 0;
    for (let i = 1; i < pending.length; i++) {
      const head = pending[pick], peer = pending[i];
      if (peer.priority !== head.priority || (head.seconds ?? 0) <= 3600 || aged(head)) break;
      if (overdue(peer) || peer.jobs > head.jobs ||
          (peer.jobs === head.jobs && (peer.seconds ?? 0) < (head.seconds ?? 0))) {
        moved.add(head.id);
        pick = i;
      }
    }
    ordered.push(pending.splice(pick, 1)[0].id);
  }
  const rank = new Map(ordered.map((id, i) => [id, i]));
  return {
    // When a peer crosses a page boundary, fetch by the planned IDs so the
    // normal keyset cursor never skips a deferred row or reads it twice.
    reordered: moved.size > 0,
    ordered,
    apply<T extends QaQueueCandidate>(rows: T[]): T[] {
      if (!moved.size) return rows;
      const known = rows.filter(r => byId.get(r.id)?.priority === r.priority);
      known.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
      let i = 0;
      return rows.map(r => byId.get(r.id)?.priority === r.priority ? known[i++] : r);
    },
    logDispatch(candidate: QaQueueCandidate) {
      const first = hints[0];
      if (first && moved.has(first.id) && first.id !== candidate.id && first.priority === candidate.priority &&
          rank.get(candidate.id)! < rank.get(first.id)!) log(first, 'deferred-for-demand');
      const h = byId.get(candidate.id);
      if (h && (h.seconds ?? 0) > 3600) log(h, aged(h) ? 'started-max-wait' : 'started-next-ready');
    },
  };

  function log(h: RunHint, reason: string) {
    console.info('[qa-dispatch] long run', {
      app: h.winget_id, version: h.version, expectedMinutes: Math.ceil(h.seconds! / 60),
      waitingJobs: h.jobs, reason,
    });
  }
}
