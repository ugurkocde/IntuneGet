import type { DatabaseAdapter } from '@/lib/db/types';
import type { AppRelationship } from '@/types/intune';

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
    while (!visited.has(targetId.toLowerCase())) {
      visited.add(targetId.toLowerCase());
      const replacement = await jobs.findLatestReplacement(tenantId, targetId);
      if (!replacement) return targetId === relationship.targetId ? relationship : { ...relationship, targetId };
      targetId = replacement;
    }

    // A cycle has no latest app, so keep the saved dependency.
    return relationship;
  }));
}
