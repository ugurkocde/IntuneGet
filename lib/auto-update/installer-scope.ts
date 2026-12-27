import {
  resolveApplicationInstallerSelectionScope,
  resolveApplicationInstallScope,
} from '@/lib/packaging-adapters';

export function resolveUpdateInstallerScopes(wingetId: string, requestedScope?: string) {
  const runScope = resolveApplicationInstallScope(wingetId, requestedScope);
  // Without a saved choice, constrain selection only if the adapter forces
  // the same execution scope regardless of the caller's preference.
  if (requestedScope === undefined && resolveApplicationInstallScope(wingetId, 'user') !== runScope) {
    return { runScope: undefined, selectionScope: undefined };
  }
  return { runScope, selectionScope: resolveApplicationInstallerSelectionScope(wingetId, runScope) };
}

export function incompatibleInstaller(wingetId: string, version: string, architecture?: string, scope?: string) {
  return {
    reason: 'no_compatible_installer' as const,
    message: `No installer for ${wingetId} ${version} matches architecture ${architecture || 'x64'}${scope ? ` and ${scope} install scope` : ''}.`,
  };
}
