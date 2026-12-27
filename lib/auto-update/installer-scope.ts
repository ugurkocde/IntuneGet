import type { VersionInstallerInfo } from '@/lib/catalog/types';
import type { WingetInstaller } from '@/types/winget';
import { normalizeInstallerSha256, selectWingetInstaller } from '@/lib/qa/candidate';
import {
  hasReviewedInstallerScope,
  resolveApplicationInstallerSelectionScope,
  resolveApplicationInstallScope,
} from '@/lib/packaging-adapters';

export function resolveUpdateInstallerScopes(
  wingetId: string,
  row: VersionInstallerInfo,
  architecture?: string,
  requestedScope?: string,
) {
  const installers = Array.isArray(row.installers) ? row.installers as WingetInstaller[] : [];
  const select = (scope?: 'user' | 'machine', target = architecture) =>
    selectWingetInstaller(installers, target, scope, wingetId) as WingetInstaller | null;
  if (!hasReviewedInstallerScope(wingetId)) {
    // A saved scope filters entries but does not override their metadata.
    const selectionScope = requestedScope === undefined ? undefined : resolveApplicationInstallScope(wingetId, requestedScope);
    return { runScope: undefined, selectionScope, scopeMismatch: false, rowSilentArgs: row.silent_args, selected: select(selectionScope) };
  }

  const runScope = resolveApplicationInstallScope(wingetId, requestedScope);
  const selectionScope = resolveApplicationInstallerSelectionScope(wingetId, runScope);
  const scope = row.installer_scope?.trim().toLowerCase();
  let selected = select(selectionScope);
  let scopeMismatch = !!scope && scope !== selectionScope;

  // QA promotion stores the run scope on both the row and its single validated installer.
  if (!selected && runScope !== selectionScope && scope === runScope) {
    const entry = installers[0];
    if (!installers.length) {
      scopeMismatch = false;
    } else if (installers.length === 1 && entry.Scope?.trim().toLowerCase() === runScope &&
      entry.InstallerUrl && entry.InstallerUrl === row.installer_url &&
      normalizeInstallerSha256(entry.InstallerSha256) &&
      entry.InstallerSha256.toLowerCase() === row.installer_sha256?.toLowerCase()) {
      // A new policy has no saved architecture and can use a validated x86 installer.
      const target = architecture ?? (entry.Architecture?.toLowerCase() === 'x86' ? 'x86' : 'x64');
      selected = select(runScope, target);
      scopeMismatch = !selected;
    }
  }
  // Catalog sync may have added a machine default before the reviewed run scope was applied.
  const rowSilentArgs = runScope === 'user' && selectionScope === 'machine' &&
    ['msi', 'wix'].includes(row.installer_type?.trim().toLowerCase() ?? '')
    ? row.silent_args?.replace(/(?:^|\s+)ALLUSERS\s*=\s*(?:1|"1")(?=\s|$)/gi, '').trim() || undefined
    : row.silent_args;
  return { runScope, selectionScope, scopeMismatch, selected, rowSilentArgs };
}

export function incompatibleInstaller(wingetId: string, version: string, architecture?: string, scope?: string) {
  return {
    reason: 'no_compatible_installer' as const,
    message: `No installer for ${wingetId} ${version} matches architecture ${architecture || 'x64'}${scope ? ` and ${scope} install scope` : ''}.`,
  };
}
