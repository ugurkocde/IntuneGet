import type { PackageAssignment } from '@/types/upload';

export interface PairDifferences { categories: boolean; uninstall: boolean; exclusions: boolean }

export interface DeploymentPair { standard: string; companion: string }

export function hasDeploymentEditLink(wingetId: unknown, appSource: unknown, sourceType: unknown) {
  return typeof wingetId === 'string' && !!wingetId && !/^(Custom|IntuneGet\.Curated)\./i.test(wingetId) &&
    appSource !== 'store' && sourceType !== 'custom';
}

export function splitAppRole(config: unknown) {
  if (!config || typeof config !== 'object') return null;
  if ('updateOnlyCompanion' in config && config.updateOnlyCompanion === true) return 'companion';
  if ('separateUpdateOnlyApp' in config && config.separateUpdateOnlyApp === true) return 'standard';
  return null;
}

export function mixesUpdateOnly(assignments: PackageAssignment[]) {
  return assignments.some(a => a.type !== 'exclusionGroup' && a.intent === 'updateOnly') &&
    assignments.some(a => a.type !== 'exclusionGroup' && a.intent !== 'updateOnly');
}

// Policies store the two target lists separately. Older pairs may have
// exclusions on just one side. Preserve each app's own included targets.
export function splitAssignments(list: PackageAssignment[], savedCompanion?: PackageAssignment[]) {
  if (!savedCompanion && list.every(a => a.type === 'exclusionGroup')) {
    return { standard: list.slice(), companion: [] };
  }
  const standard = list.filter(a => a.type === 'exclusionGroup' ? !!savedCompanion : a.intent !== 'updateOnly');
  const companion = savedCompanion?.slice() ?? list.filter(a => a.type !== 'exclusionGroup' && a.intent === 'updateOnly');

  function addExclusions(target: PackageAssignment[], source: PackageAssignment[]) {
    if (!target.some(a => a.type !== 'exclusionGroup')) return;
    // Both an inclusion and an existing exclusion reserve the group on this app.
    const groups = new Set(target.map(a => a.groupId?.toLowerCase()));
    for (const assignment of source) {
      if (assignment.type !== 'exclusionGroup') continue;
      const id = assignment.groupId?.toLowerCase();
      if (!groups.has(id)) {
        groups.add(id);
        target.push(assignment);
      }
    }
  }

  addExclusions(standard, savedCompanion ?? list);
  addExclusions(companion, list);
  return { standard, companion };
}
