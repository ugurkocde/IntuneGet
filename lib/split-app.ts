import type { PackageAssignment } from '@/types/upload';

export interface PairDifferences { categories: boolean; uninstall: boolean }

export interface DeploymentPair { standard: string; companion: string }

export function splitAppRole(config: unknown) {
  if (!config || typeof config !== 'object') return null;
  if ('updateOnlyCompanion' in config && config.updateOnlyCompanion === true) return 'companion';
  if ('separateUpdateOnlyApp' in config && config.separateUpdateOnlyApp === true) return 'standard';
  return null;
}

export function mixesUpdateOnly(assignments: PackageAssignment[]) {
  return assignments.some(a => a.intent === 'updateOnly') && assignments.some(a => a.intent !== 'updateOnly');
}
