// Explicit assignments default an omitted mode to include. A mode without an
// ID must never fall back to targeting the entire group or device population.
export function hasValidAssignmentFilter(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { filterId, filterType } = value as { filterId?: unknown; filterType?: unknown };
  if (filterId == null) return filterType == null;
  return typeof filterId === 'string' && !!filterId.trim() &&
    (filterType == null || filterType === 'include' || filterType === 'exclude');
}

export function validAssignmentFilters(assignments: unknown): boolean {
  return assignments == null || (Array.isArray(assignments) && assignments.every(hasValidAssignmentFilter));
}

export function assertAssignmentFilters(assignments: unknown): void {
  if (!validAssignmentFilters(assignments)) throw new Error('Invalid assignment filter');
}
