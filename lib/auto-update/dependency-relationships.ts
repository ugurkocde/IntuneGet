import type { DatabaseAdapter } from '@/lib/db/types';
import type { AppRelationship } from '@/types/intune';

const MAX_REPLACEMENT_HOPS = 50;

export function deferDependencyUpdate() {
  const skipReason = 'IntuneGet could not verify the app dependencies. The update was deferred and will retry automatically.';
  console.warn(`[auto-update] ${skipReason}`);
  return { success: false, skipped: true, skipReason };
}

export async function remapDependencyRelationships(
  jobs: Pick<DatabaseAdapter['jobs'], 'findLatestReplacement'>,
  tenantId: string,
  relationships: AppRelationship[] | undefined,
): Promise<AppRelationship[] | undefined> {
  if (!Array.isArray(relationships)) return relationships;

  return Promise.all(relationships.map(async relationship => {
    if (relationship?.relationshipType !== 'dependency' || !relationship.targetId) return relationship;

    const visited = new Set<string>();
    let targetId = relationship.targetId;
    for (let hop = 0; hop < MAX_REPLACEMENT_HOPS; hop++) {
      const key = targetId.toLowerCase();
      // A cycle has no latest app, so keep the saved dependency.
      if (visited.has(key)) return relationship;
      visited.add(key);
      const replacement = await jobs.findLatestReplacement(tenantId, targetId);
      if (!replacement) break;
      targetId = replacement;
    }

    return targetId === relationship.targetId ? relationship : { ...relationship, targetId };
  }));
}
