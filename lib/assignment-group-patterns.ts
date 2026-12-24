import { ASSIGNMENT_INTENT_OPTIONS, type AssignmentIntent } from '@/lib/assignment-intents';

export type AssignmentGroupPatterns = Partial<Record<AssignmentIntent, string>>;

export const ASSIGNMENT_GROUP_PATTERN_MAX_LENGTH = 64;

export function presetIntentForGroup(
  groupName: string,
  patterns?: AssignmentGroupPatterns | null,
): AssignmentIntent | null {
  const name = groupName.toLowerCase();
  let matchedIntent: AssignmentIntent | null = null;

  for (const { value: intent } of ASSIGNMENT_INTENT_OPTIONS) {
    const pattern = patterns?.[intent]?.trim().toLowerCase();
    if (!pattern || !name.includes(pattern)) continue;
    if (matchedIntent !== null) return null;
    matchedIntent = intent;
  }

  return matchedIntent;
}
