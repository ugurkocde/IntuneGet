/** Graph app types that carry a rules collection (win32CatalogApp inherits it from win32LobApp). */
export const RULES_CAPABLE_APP_TYPES = [
  '#microsoft.graph.win32LobApp',
  '#microsoft.graph.win32CatalogApp',
] as const;
export type RulesCapableAppType = (typeof RULES_CAPABLE_APP_TYPES)[number];

export function isRulesCapableAppType(value: unknown): value is RulesCapableAppType {
  return typeof value === 'string' && (RULES_CAPABLE_APP_TYPES as readonly string[]).includes(value);
}
