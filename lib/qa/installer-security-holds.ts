import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database';

export interface InstallerSecurityHold { nextCheckAt: string; reason: string; malicious: number }
export type InstallerSecurityHolds = ReadonlyMap<string, InstallerSecurityHold>;
export function installerSecurityReason(malicious: number): string {
  if (malicious === 0) return 'VirusTotal: awaiting engine coverage, rechecking daily';
  return malicious === 1 ? 'VirusTotal: 1 engine flagged, rechecking daily' : 'VirusTotal refused execution for this installer hash.';
}

export const INSTALLER_SECURITY_REVIEW_MESSAGE = 'Installer security review is in progress. Packaging remains on hold.';

export function classifyInstallerSecuritySummary(summary: string | null | undefined): 'hold' | 'refused' | null {
  const message = summary?.trim();
  if (!message) return null;
  if (message === installerSecurityReason(2)) return 'refused';
  const verdicts = /^VirusTotal flagged this exact installer hash \(([1-9][0-9]{0,3}) malicious verdicts\); QA execution refused\.$/.exec(message);
  if (verdicts) return Number(verdicts[1]) >= 2 ? 'refused' : 'hold';
  if ([installerSecurityReason(0), installerSecurityReason(1)].includes(message) ||
      /^VirusTotal (?:installer )?security hold\b/i.test(message)) return 'hold';
  return null;
}

// Only the server loads these records. The public queue receives wording and
// the next check time, never the installer hash or internal refusal evidence.
export async function loadInstallerSecurityHolds(client: SupabaseClient<Database>, hashes: string[], signal?: AbortSignal): Promise<InstallerSecurityHolds> {
  const normalized = [...new Set(hashes.map(hash => hash.toLowerCase()).filter(hash => /^[a-f0-9]{64}$/.test(hash)))];
  const holds = new Map<string, InstallerSecurityHold>();
  for (let offset = 0; offset < normalized.length; offset += 100) {
    const query = client.from('qa_installer_security_holds').select('sha256,next_check_at,malicious_verdicts', signal ? { count: 'exact' } : {}).in('sha256', normalized.slice(offset, offset + 100)).is('released_at', null);
    if (signal) query.abortSignal(signal);
    const result = await query;
    if (result.error || !Array.isArray(result.data) || (signal && result.count !== result.data.length)) throw new Error('Installer security eligibility is unavailable');
    for (const row of result.data) {
      if (typeof row.sha256 !== 'string' || row.sha256.length !== 64 || !/^[a-f0-9]{64}$/.test(row.sha256) || !Number.isFinite(Date.parse(row.next_check_at)) || !Number.isInteger(row.malicious_verdicts) || row.malicious_verdicts < 0 || row.malicious_verdicts > 9999) throw new Error('Installer security eligibility is invalid');
      holds.set(row.sha256, { nextCheckAt: row.next_check_at, reason: installerSecurityReason(row.malicious_verdicts), malicious: row.malicious_verdicts });
    }
  }
  return holds;
}

// The lowercase hash is the primary key. Read its current row directly so a
// missing or partial active-hold list can never serve as proof of release.
export async function installerHoldReleasedAt(
  client: SupabaseClient<Database>, hash: string | null, finishedAt: string | null,
): Promise<number | null> {
  const timestamp = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash) || !finishedAt || !timestamp.test(finishedAt)) return null;
  try {
    const { data, error } = await client.from('qa_installer_security_holds')
      .select('sha256,released_at').eq('sha256', hash.toLowerCase()).maybeSingle();
    if (error || data?.sha256?.toLowerCase() !== hash.toLowerCase() || !data.released_at || !timestamp.test(data.released_at)) return null;
    const releasedAt = Date.parse(data.released_at);
    return releasedAt > Date.parse(finishedAt) ? releasedAt : null;
  } catch {
    return null;
  }
}
