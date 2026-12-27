import type { Json } from '@/types/database';
import type { PackageAssignment } from '@/types/upload';

// A policy rebuilt from any deployed job must distinguish a settings clear
// from an empty dispatch list that requests a copy from the previous version.
export function saveAssignmentList(config: Record<string, Json | undefined>, assignments: PackageAssignment[]) {
  config.assignments = assignments as unknown as Json;
  config.assignmentsSource = 'settings';
}

/** Omit the display label when checking for assignment edits. */
export function withoutAssignmentGroupNames(assignments?: readonly PackageAssignment[] | null) {
  return (assignments ?? []).map(({ groupName, ...assignment }) => assignment);
}
