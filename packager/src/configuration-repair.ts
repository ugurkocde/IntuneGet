// Shared by the retry endpoint and the standalone worker. Only the exact
// diagnostics emitted by the worker can authorize a configuration repair.
export const skippedAssignments = 'Assignments were skipped because requirement rules could not be confirmed.';

function ids(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => typeof item?.id === 'string' && item.id ? [item.id] : []);
}

function allowedSteps(config: Record<string, unknown>) {
  const steps = new Map([
    ['Requirement rules', 'requirements'],
    ['Assignments', 'assignments'],
    ['Relationships', 'relationships'],
  ]);
  const categories = ids(config.categories);
  if (!categories.length && Array.isArray(config.categoryIds)) {
    categories.push(...config.categoryIds.filter(id => typeof id === 'string' && id));
  }
  for (const id of categories) {
    if (/^[a-zA-Z0-9_-]+$/.test(id)) steps.set(`Category ${id}`, `category:${id}`);
  }
  // Older workers reported categories as a single operation.
  if (categories.length === 1 && steps.has(`Category ${categories[0]}`)) {
    steps.set('Categories', `category:${categories[0]}`);
  }
  for (const id of ids(config.espProfiles)) {
    if (/^[a-zA-Z0-9_-]+$/.test(id)) steps.set(`Enrollment Status Page ${id}`, `esp:${id}`);
  }
  return steps;
}

export function repairStepsFromWarnings(config: Record<string, unknown>, warnings: unknown): string[] | null {
  if (!Array.isArray(warnings) || !warnings.length) return null;
  const allowed = allowedSteps(config);
  const steps = new Set<string>();
  for (const warning of warnings) {
    if (typeof warning !== 'string') return null;
    const label = /^(.+) could not be confirmed(?: \(Graph HTTP \d{3}\))?\. Check the published app in Intune\.$/.exec(warning)?.[1];
    const step = warning === skippedAssignments ? 'assignments' : label && allowed.get(label);
    if (!step || steps.has(step)) return null;
    steps.add(step);
  }
  if (steps.has('requirements') !== warnings.includes(skippedAssignments)) return null;
  return [...steps];
}

export function storedRepairSteps(config: Record<string, unknown>): string[] | null {
  const steps = config.localRepairSteps;
  const allowed = new Set(allowedSteps(config).values());
  if (!Array.isArray(steps) || !steps.length || !steps.every(step => allowed.has(step)) ||
      (steps.includes('requirements') && !steps.includes('assignments'))) return null;
  return steps;
}
