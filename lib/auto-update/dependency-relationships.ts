import type { DatabaseAdapter } from '@/lib/db/types';
import type { AppRelationship } from '@/types/intune';

const MAX_REPLACEMENT_HOPS = 50;
type ReplacementJobs = Pick<DatabaseAdapter['jobs'], 'findLatestReplacement'>;

export async function resolveAppReplacement(jobs: ReplacementJobs, tenantId: string, appId: string) {
  const visited = new Set<string>();
  let latest = appId;
  for (let hop = 0; hop < MAX_REPLACEMENT_HOPS; hop++) {
    visited.add(latest.toLowerCase());
    const replacement = await jobs.findLatestReplacement(tenantId, latest);
    if (!replacement) return { appId: latest, complete: true };
    // A cycle has no latest app.
    if (visited.has(replacement.toLowerCase())) return { appId, complete: false };
    latest = replacement;
  }
  return { appId: latest, complete: false };
}

export function deferDependencyUpdate() {
  const skipReason = 'IntuneGet could not verify the app dependencies. The update was deferred and will retry automatically.';
  console.warn(`[auto-update] ${skipReason}`);
  return { success: false, skipped: true, skipReason };
}

export async function remapDependencyRelationships(
  jobs: ReplacementJobs,
  tenantId: string,
  relationships: AppRelationship[] | undefined,
): Promise<AppRelationship[] | undefined> {
  if (!Array.isArray(relationships)) return relationships;

  return Promise.all(relationships.map(async relationship => {
    if (relationship?.relationshipType !== 'dependency' || !relationship.targetId) return relationship;

    const { appId: targetId } = await resolveAppReplacement(jobs, tenantId, relationship.targetId);
    return targetId === relationship.targetId ? relationship : { ...relationship, targetId };
  }));
}
