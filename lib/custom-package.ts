/**
 * True for a user-supplied package: an explicit custom source type, or the
 * "Custom." id prefix the cart gives them. One rule for the package route and
 * the description lookup, so a custom id never reaches the catalog.
 */
export function isCustomPackage(item: { sourceType?: string; wingetId?: string }): boolean {
  return item.sourceType === 'custom'
    || (typeof item.wingetId === 'string' && item.wingetId.startsWith('Custom.'));
}
