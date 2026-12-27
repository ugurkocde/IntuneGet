import {
  hasReviewedInstallerScope,
  resolveApplicationInstallerSelectionScope,
  resolveApplicationInstallScope,
} from '@/lib/packaging-adapters';

export function resolveUpdateInstallerScopes(wingetId: string, rowScope?: string | null, requestedScope?: string) {
  if (!hasReviewedInstallerScope(wingetId)) {
    // A saved scope filters entries but does not override their metadata.
    return {
      runScope: undefined,
      selectionScope: requestedScope === undefined ? undefined : resolveApplicationInstallScope(wingetId, requestedScope),
      scopeMismatch: false,
    };
  }

  const runScope = resolveApplicationInstallScope(wingetId, requestedScope);
  const selectionScope = resolveApplicationInstallerSelectionScope(wingetId, runScope);
  const scope = rowScope?.trim().toLowerCase();
  return { runScope, selectionScope, scopeMismatch: !!scope && scope !== selectionScope };
}

export function incompatibleInstaller(wingetId: string, version: string, architecture?: string, scope?: string) {
  return {
    reason: 'no_compatible_installer' as const,
    message: `No installer for ${wingetId} ${version} matches architecture ${architecture || 'x64'}${scope ? ` and ${scope} install scope` : ''}.`,
  };
}
