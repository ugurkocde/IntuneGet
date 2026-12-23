import { decodeJwt } from 'jose';
import { isManagedIdentityMode } from '@/lib/azure-app-credential';
import { acquireGraphToken } from '@/lib/graph-token';
import { syncAppRelationships } from '@/lib/intune-relationships';
import type { AppDependencyRewire, DatabaseAdapter, PackagingJob } from '@/lib/db/types';
import type { Json } from '@/types/database';
import type { AppRelationship } from '@/types/intune';
import { resolveAppReplacement } from './dependency-relationships';

const MAX_ATTEMPTS = 5;
const BATCH_SIZE = 25;
const LEASE_MS = 2 * 60 * 1000;

function packageConfig(job: Pick<PackagingJob, 'package_config'>) {
  const config = job.package_config;
  return config && typeof config === 'object' && !Array.isArray(config) ? config : null;
}

function replacementSource(job: PackagingJob) {
  const config = packageConfig(job);
  const source = config?.sourceIntuneAppId;
  return job.status === 'deployed' && job.is_auto_update && job.tenant_id && job.intune_app_id
    && config?.updateMode !== 'sameApp' && typeof source === 'string'
    && source.toLowerCase() !== job.intune_app_id.toLowerCase() ? source : null;
}

async function rewireParent(
  db: DatabaseAdapter, tenantId: string, parentId: string, sourceId: string, targetId: string, signal: AbortSignal,
) {
  const parent = await db.jobs.getLatestDeployedByApp(tenantId, parentId);
  const config = parent && packageConfig(parent);
  if (!parent || !config || !Array.isArray(config.relationships) || parentId.toLowerCase() === targetId.toLowerCase()) return;

  const saved = config.relationships as unknown as AppRelationship[];
  const previous = saved.find(relationship => relationship?.relationshipType === 'dependency'
    && typeof relationship.targetId === 'string' && relationship.targetId.toLowerCase() === sourceId.toLowerCase());
  if (!previous) return;

  signal.throwIfAborted();
  const { accessToken } = await acquireGraphToken(tenantId, signal);
  // Managed identity always returns a token from its home tenant.
  if (isManagedIdentityMode() && String(decodeJwt(accessToken).tid).toLowerCase() !== tenantId.toLowerCase()) {
    throw new Error('The deployment tenant does not match the managed identity');
  }

  const [rewired] = await syncAppRelationships(accessToken, parentId, [previous], [{ ...previous, targetId }], {
    rewireDependency: true, signal,
  });
  if (!rewired) return;

  const relationships = saved.flatMap(relationship => {
    if (relationship === previous) return [rewired];
    if (relationship?.relationshipType === 'dependency' && relationship.targetId?.toLowerCase() === targetId.toLowerCase()) return [];
    return [relationship];
  });
  const persisted = await db.jobs.update(parent.id, {
    package_config: { ...config, relationships } as unknown as Json,
  }, { tenant_id: tenantId, intune_app_id: parentId, status: 'deployed', updated_at: parent.updated_at });
  if (!persisted) throw new Error('The saved dependency settings changed');
}

async function processRewire(db: DatabaseAdapter, item: AppDependencyRewire, signal: AbortSignal) {
  const queue = db.dependencyRewires;
  if (item.attempts >= MAX_ATTEMPTS) {
    await queue.finish(item);
    console.warn('[auto-update] App dependency rewire reached its retry limit');
    return;
  }

  let tenantId: string | null = null;
  let sourceId: string | null = null;
  let parentId = item.parent_app_id;
  let lookupFailed = false;
  try {
    const job = await db.jobs.getById(item.replacement_job_id);
    tenantId = job?.tenant_id ?? null;
    sourceId = job && replacementSource(job);
    if (!tenantId || !sourceId) return await queue.finish(item);

    const parent = await resolveAppReplacement(db.jobs, tenantId, parentId);
    if (!parent.complete) return await queue.finish(item);
    parentId = parent.appId;
  } catch {
    lookupFailed = true;
  }

  signal.throwIfAborted();
  const now = new Date();
  const parentKey = `${tenantId ?? ''}:${parentId.toLowerCase()}`;
  if (!await queue.claim(item, parentKey, now.toISOString(), new Date(now.getTime() + LEASE_MS).toISOString())) return;

  const claimed = { ...item, attempts: item.attempts + 1 };
  try {
    if (lookupFailed || !tenantId || !sourceId) throw new Error('Could not resolve app deployments');
    const target = await resolveAppReplacement(db.jobs, tenantId, sourceId);
    if (target.complete && target.appId.toLowerCase() !== sourceId.toLowerCase()) {
      await rewireParent(db, tenantId, parentId, sourceId, target.appId, signal);
    }
  } catch {
    const retry = claimed.attempts < MAX_ATTEMPTS;
    await queue.finish(claimed, retry ? new Date().toISOString() : undefined);
    console.warn(retry ? '[auto-update] App dependency rewire will retry' : '[auto-update] App dependency rewire reached its retry limit');
    return;
  }
  await queue.finish(claimed);
}

export async function retryPendingDependencyRewires(db: DatabaseAdapter, replacementJobId?: string): Promise<void> {
  const signal = AbortSignal.timeout(replacementJobId ? 12_000 : 30_000);
  try {
    const items = await db.dependencyRewires.list(new Date().toISOString(), BATCH_SIZE, replacementJobId);
    for (const item of items) {
      if (signal.aborted) break;
      try {
        await processRewire(db, item, signal);
      } catch {
        console.warn('[auto-update] Could not process a pending app dependency rewire');
      }
    }
  } catch {
    console.warn('[auto-update] Could not read pending app dependency rewires');
  }
}

export async function rewireParentsAfterDeployment(db: DatabaseAdapter, job: PackagingJob): Promise<void> {
  if (replacementSource(job)) await retryPendingDependencyRewires(db, job.id);
}
