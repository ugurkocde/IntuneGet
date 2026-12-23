import type { PackageAssignment } from '@/types/upload';

/** Omit the display label when checking for assignment edits. */
export function withoutAssignmentGroupNames(assignments?: readonly PackageAssignment[] | null) {
  return (assignments ?? []).map(({ groupName, ...assignment }) => assignment);
}
