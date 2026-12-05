import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database';
import type { CustomerSecurityHoldSkip } from '@/types/customer-qa';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const ZERO_SHA256 = '0'.repeat(64);

export interface VerifiedSecurityHoldSkip extends CustomerSecurityHoldSkip {
  jobId: string;
  tenantId: string;
  wingetId: string;
  version: string;
}

export function normalizeInstallerSha256(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (!SHA256_PATTERN.test(normalized) || normalized === ZERO_SHA256) return null;
  return normalized;
}

/**
 * Server-side verification of a customer opt-in security hold skip.
 * Scoped strictly to (jobId, tenantId, wingetId, version, installerSha256).
 * Fails closed on any missing/invalid field, mismatch, or read error.
 */
export async function loadVerifiedSecurityHoldSkip(
  client: SupabaseClient<Database>,
  input: {
    jobId?: string | null;
    tenantId?: string | null;
    wingetId: string;
    version: string;
    installerSha256?: string | null;
  },
): Promise<VerifiedSecurityHoldSkip | null> {
  const jobId = typeof input.jobId === 'string' ? input.jobId.trim() : '';
  const tenantId = typeof input.tenantId === 'string' ? input.tenantId.trim() : '';
  const wingetId = typeof input.wingetId === 'string' ? input.wingetId.trim() : '';
  const version = typeof input.version === 'string' ? input.version.trim() : '';
  const normalizedSha256 = normalizeInstallerSha256(input.installerSha256);

  if (!UUID_PATTERN.test(jobId) || !tenantId || !wingetId || !version || !normalizedSha256) {
    return null;
  }

  try {
    const result = await client
      .from('qa_security_hold_skips')
      .select('job_id,tenant_id,winget_id,version,installer_sha256,actor_user_id,actor_email,malicious_verdicts,suspicious_verdicts,total_engines,skipped_at')
      .eq('job_id', jobId)
      .maybeSingle();

    if (!result || result.error || !result.data) return null;
    const row = result.data;
    const rowHash = normalizeInstallerSha256(row.installer_sha256);
    if (
      row.job_id !== jobId ||
      row.tenant_id !== tenantId ||
      row.winget_id.trim().toLowerCase() !== wingetId.toLowerCase() ||
      row.version.trim() !== version ||
      rowHash !== normalizedSha256
    ) {
      return null;
    }

    const skippedAt = row.skipped_at && Number.isFinite(Date.parse(row.skipped_at))
      ? new Date(row.skipped_at).toISOString()
      : null;
    if (!skippedAt) return null;

    return {
      jobId: row.job_id,
      tenantId: row.tenant_id,
      wingetId: row.winget_id,
      version: row.version,
      installerSha256: rowHash,
      actor: (row.actor_email && row.actor_email.trim()) || row.actor_user_id,
      skippedAt,
      malicious: typeof row.malicious_verdicts === 'number' ? row.malicious_verdicts : null,
      suspicious: typeof row.suspicious_verdicts === 'number' ? row.suspicious_verdicts : null,
      totalEngines: typeof row.total_engines === 'number' ? row.total_engines : null,
    };
  } catch {
    return null;
  }
}

/**
 * Display-only batch lookup of skip audit records for a set of job IDs.
 * Never authorizes packaging; errors degrade cleanly to an empty map.
 */
export async function loadSecurityHoldSkipsByJobIds(
  client: SupabaseClient<Database>,
  jobIds: string[],
): Promise<Map<string, CustomerSecurityHoldSkip>> {
  const skips = new Map<string, CustomerSecurityHoldSkip>();
  const validIds = [...new Set(jobIds.filter((id) => typeof id === 'string' && UUID_PATTERN.test(id)))];
  if (!validIds.length) return skips;

  try {
    for (let offset = 0; offset < validIds.length; offset += 100) {
      const slice = validIds.slice(offset, offset + 100);
      const result = await client
        .from('qa_security_hold_skips')
        .select('job_id,installer_sha256,actor_user_id,actor_email,malicious_verdicts,suspicious_verdicts,total_engines,skipped_at')
        .in('job_id', slice)
        .limit(slice.length + 1);

      if (!result || result.error || !Array.isArray(result.data)) return new Map();
      for (const row of result.data) {
        const hash = normalizeInstallerSha256(row.installer_sha256);
        const skippedAt = row.skipped_at && Number.isFinite(Date.parse(row.skipped_at))
          ? new Date(row.skipped_at).toISOString()
          : null;
        if (!hash || !skippedAt || !UUID_PATTERN.test(row.job_id)) continue;
        skips.set(row.job_id, {
          actor: (row.actor_email && row.actor_email.trim()) || row.actor_user_id,
          skippedAt,
          installerSha256: hash,
          malicious: typeof row.malicious_verdicts === 'number' ? row.malicious_verdicts : null,
          suspicious: typeof row.suspicious_verdicts === 'number' ? row.suspicious_verdicts : null,
          totalEngines: typeof row.total_engines === 'number' ? row.total_engines : null,
        });
      }
    }
    return skips;
  } catch {
    return new Map();
  }
}
