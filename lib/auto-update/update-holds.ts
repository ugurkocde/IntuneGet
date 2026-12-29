import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/types/database';
import type { AvailableUpdate, UpdateHold } from '@/types/update-policies';
import { isCuratedPackageId } from '@/lib/curated-catalog/core.mjs';
import { getPackageEligibilityBlocks, packageCompatibilityKey } from '@/lib/package-eligibility';
import { isQaRunnerArchitectureSupported } from '@/lib/qa/candidate';
import { unsupportedDependencyIdentifier } from '@/lib/unsupported-dependency';
import { getLatestInstallerInfo } from './trigger';

type Client = SupabaseClient<Database>;
type Block = Pick<Database['public']['Tables']['qa_package_blocks']['Row'],
  'winget_id' | 'version' | 'architecture' | 'installer_sha256' | 'block_code' | 'detail'>;
export type UpdateTarget = { architecture?: string | null; install_scope?: string | null };
type Input = { update: Pick<AvailableUpdate, 'id' | 'winget_id' | 'latest_version'>; targets: UpdateTarget[] };

const unique = (values: string[]) => [...new Set(values)];
const tuple = (row: Pick<Block, 'winget_id' | 'version' | 'installer_sha256'> & { architecture: string }) =>
  packageCompatibilityKey({ wingetId: row.winget_id, version: row.version,
    architecture: row.architecture, installerSha256: row.installer_sha256 });

function describeBlock(block: Block): Pick<UpdateHold, 'reason' | 'dependency'> {
  switch (block.block_code) {
    case 'failed_managed_lifecycle': return { reason: 'failed_test' };
    case 'unreviewed_dependency': return { reason: 'dependency',
      dependency: unsupportedDependencyIdentifier({ code: block.block_code, detail: block.detail }) ?? undefined };
    case 'unverified_file_reputation':
    case 'expired_signing_certificate': return { reason: 'security' };
    default: return { reason: 'unsupported' };
  }
}

async function addEvidence(
  client: Client, matches: Map<string, Block[]>, holds: Map<string, UpdateHold>,
  deadline: AbortSignal, timeout: Promise<null>
) {
  const blocks = [...matches.values()].flat();
  if (!blocks.length) return;
  const ids = unique(blocks.map(b => b.winget_id));
  const versions = unique(blocks.map(b => b.version));
  const tests = new Map<string, { date: string; passed: boolean }>();
  const repairs = new Map<string, UpdateHold['retest']>();
  if (!deadline.aborted) await Promise.race([timeout, Promise.allSettled([
    (async () => {
      const { data, error } = await client.from('qa_package_results')
        .select('winget_id, tested_version, architecture, installer_sha256, tested_at_utc, outcome')
        .in('winget_id', ids).in('tested_version', versions).order('tested_at_utc', { ascending: false }).limit(1000).abortSignal(deadline);
      if (error) return;
      for (const row of data ?? []) {
        const key = tuple({ ...row, version: row.tested_version });
        if (!tests.has(key)) tests.set(key, { date: row.tested_at_utc, passed: row.outcome === 'Passed' });
      }
    })(),
    (async () => {
      const { data, error } = await client.from('qa_repair_requests')
        .select('winget_id, version, architecture, status, qa_candidates!inner(installer_sha256)')
        .in('winget_id', ids).in('version', versions).order('updated_at', { ascending: false }).limit(1000).abortSignal(deadline);
      if (error) return;
      for (const row of data ?? []) {
        const candidate = row.qa_candidates as unknown as { installer_sha256: string };
        if (!candidate?.installer_sha256) continue;
        const key = tuple({ ...row, installer_sha256: candidate.installer_sha256 });
        if (!repairs.has(key)) repairs.set(key, row.status === 'blocked' ? 'closed' :
          ['pending', 'in_progress', 'requeued'].includes(row.status) ? 'open' : 'unknown');
      }
    })(),
  ])]);
  if (deadline.aborted) {
    tests.clear();
    repairs.clear();
  }
  for (const [id, rows] of matches) {
    const keys = rows.map(tuple);
    const latest = keys.map(key => tests.get(key)).filter(test => test !== undefined)
      .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))[0];
    const states = keys.map(key => repairs.get(key) ?? 'unknown');
    const reasons = rows.map(describeBlock);
    const same = reasons.every(r => r.reason === reasons[0].reason && r.dependency === reasons[0].dependency);
    holds.set(id, { scope: 'version', ...(same ? reasons[0] : { reason: 'unsupported' }),
      latest_test_at: latest?.date ?? null, ...(keys.every(key => tests.get(key)?.passed) ? { latest_test_passed: true } : {}),
      retest: states.every(state => state === states[0]) ? states[0] : 'unknown' });
  }
}

// Presentation only. The trigger checks availability again before creating a job.
export async function loadUpdateHolds(client: Client, inputs: Input[]): Promise<Map<string, UpdateHold>> {
  const deadline = AbortSignal.timeout(3000);
  const timeout = new Promise<null>(resolve => deadline.addEventListener('abort', () => resolve(null), { once: true }));
  const holds = new Map<string, UpdateHold>();
  const ids = unique(inputs.map(i => i.update.winget_id).filter(id => !isCuratedPackageId(id)));
  const blocks = new Map<string, Block>();
  const versions = new Set<string>();
  const apps = new Set<string>();
  try {
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      const offered = inputs.filter(({ update }) => batch.includes(update.winget_id));
      const result = await Promise.race([timeout, Promise.all([
        client.from('qa_package_blocks').select('winget_id, version, architecture, installer_sha256, block_code, detail')
          .in('winget_id', batch).in('version', unique(offered.map(i => i.update.latest_version))).limit(1000).abortSignal(deadline),
        getPackageEligibilityBlocks(client, batch, deadline),
      ])]);
      if (!result || deadline.aborted) return holds;
      const [{ data, error }, eligibility] = result;
      if (error || !data || data.length >= 1000) continue;
      for (const app of eligibility) apps.add(app.wingetId);
      for (const row of data) {
        blocks.set(tuple(row), row);
        versions.add(JSON.stringify([row.winget_id, row.version]));
      }
    }
  } catch {
    return holds;
  }

  const requests = new Map<string, { id: string; arch: string; scope?: string }>();
  const pending = new Map<Input['update'], string[]>();
  for (const { update, targets } of inputs) {
    const id = update.winget_id;
    if (isCuratedPackageId(id) || targets.some(t => !isQaRunnerArchitectureSupported(t.architecture))) continue;
    if (apps.has(id)) {
      holds.set(update.id, { scope: 'app', reason: 'unsupported', latest_test_at: null, retest: 'unknown' });
      continue;
    }
    if (!versions.has(JSON.stringify([id, update.latest_version]))) continue;
    // Scope selects the payload. Once selected, demand checks the same tuple
    // for both scopes, including blocks whose code mentions a particular scope.
    pending.set(update, (targets.length ? targets : [{}]).map(target => {
      const arch = target.architecture || 'x64';
      const scope = target.install_scope || undefined;
      const key = JSON.stringify([id, arch, scope]);
      if (requests.size < 20) requests.set(key, { id, arch, scope });
      return key;
    }));
  }
  if (!requests.size) return holds;
  const work = requests.entries();
  const resolved = new Map<string, Block>();
  async function worker() {
    for (const [key, { id, arch, scope }] of work) {
      if (deadline.aborted) return;
      try {
        const result = await getLatestInstallerInfo(client, id, arch, scope);
        if (!result.ok || !/^[a-f0-9]{64}$/i.test(result.info.installerSha256)) continue;
        const block = blocks.get(packageCompatibilityKey({ wingetId: id, version: result.info.latestVersion,
          architecture: arch, installerSha256: result.info.installerSha256 }));
        if (block) resolved.set(key, block);
      } catch {
        // Leave this target actionable when the catalog cannot confirm it.
      }
    }
  }
  await Promise.race([Promise.all(Array.from({ length: 4 }, worker)), timeout]);
  const matches = new Map<string, Block[]>();
  for (const [update, keys] of pending) {
    const rows = keys.map(key => resolved.get(key));
    if (rows.every((row): row is Block => row?.version === update.latest_version)) matches.set(update.id, rows);
  }
  await addEvidence(client, matches, holds, deadline, timeout);
  return holds;
}
