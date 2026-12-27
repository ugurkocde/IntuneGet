import type { Json } from '@/types/database';
import type { PackageAssignment } from '@/types/upload';

// A settings clear on an automatic job must be distinguishable from the
// empty dispatch list used to request a copy from the previous version.
export function saveAssignmentList(config: Record<string, Json | undefined>, assignments: PackageAssignment[]) {
  config.assignments = assignments as unknown as Json;
  if (config.sourceIntuneAppId) config.assignmentsSource = 'settings';
}

/** Omit the display label when checking for assignment edits. */
export function withoutAssignmentGroupNames(assignments?: readonly PackageAssignment[] | null) {
  return (assignments ?? []).map(({ groupName, ...assignment }) => assignment);
}
