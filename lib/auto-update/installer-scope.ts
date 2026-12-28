import type { VersionInstallerInfo } from '@/lib/catalog/types';
import type { WingetInstaller } from '@/types/winget';
import { normalizeInstallerSha256, selectWingetInstaller } from '@/lib/qa/candidate';
import {
  hasReviewedInstallerScope,
  resolveApplicationInstallerSelectionScope,
  resolveApplicationInstallerSelectionType,
  resolveApplicationInstallScope,
} from '@/lib/packaging-adapters';

function withoutMachineDefault(args?: string | null) {
  return args?.replace(/(?:^|\s+)ALLUSERS\s*=\s*(?:1|"1")(?=\s|$)/gi, '').trim() || undefined;
}

export function resolveUpdateInstallerScopes(
  wingetId: string,
  row: VersionInstallerInfo,
  architecture?: string,
  requestedScope?: string,
) {
  const installers = Array.isArray(row.installers) ? row.installers as WingetInstaller[] : [];
  const select = (scope?: 'user' | 'machine', target = architecture) =>
    selectWingetInstaller(installers, target, scope, wingetId) as WingetInstaller | null;
  const reviewed = hasReviewedInstallerScope(wingetId);
  const requested = resolveApplicationInstallScope(wingetId, requestedScope);
  const selectionScope = reviewed
    ? resolveApplicationInstallerSelectionScope(wingetId, requested)
    : requestedScope === undefined ? undefined : requested;
  const scope = row.installer_scope?.trim().toLowerCase();
  let selected = select(selectionScope);
  let scopeMismatch = reviewed && !!scope && scope !== selectionScope;
  let runScope = reviewed ? requested : undefined;
  const target = architecture || 'x64';
  const requiredType = resolveApplicationInstallerSelectionType(wingetId,
    installers.length ? installers : [{ architecture: target, url: row.installer_url ?? undefined }], target);
  if (requiredType === 'msix') {
    // Never let a flattened EXE row supply the URL or hash of an incomplete MSIX.
    if (!selected?.InstallerUrl || !normalizeInstallerSha256(selected.InstallerSha256)) {
      selected = null;
      scopeMismatch = true;
    }
    runScope = requested;
  }

  // Older QA promotions stored the run scope on both the row and its single validated installer.
  if (requiredType !== 'msix' && !selected && runScope && runScope !== selectionScope && scope === runScope) {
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
  // Sync flattens the machine default into the row. QA promotion also copies
  // it into the entry, whose switches take precedence during normalization.
  const type = (selected?.InstallerType || row.installer_type)?.trim().toLowerCase();
  const nested = selected?.NestedInstallerType?.trim().toLowerCase();
  // Promoted ZIPs lose the nested type. Only infer MSI from matching generated defaults.
  const zipMsi = type === 'zip' && /^\/qn(?: \/norestart)? ALLUSERS=1$/.test(row.silent_args ?? '') &&
    (nested ? nested === 'msi' || nested === 'wix' : selected?.InstallerSwitches?.Silent === row.silent_args);
  const userMsi = requested === 'user' && selected && !selected.Scope?.trim() &&
    (type === 'msi' || type === 'wix' || zipMsi);
  if (userMsi && selected) {
    runScope = 'user';
    const switches = selected.InstallerSwitches;
    if (switches?.Silent && (!zipMsi || switches.Silent === row.silent_args)) {
      selected = { ...selected, InstallerSwitches: { ...switches, Silent: withoutMachineDefault(switches.Silent) } };
    }
  }
  const rowSilentArgs = userMsi || (runScope === 'user' && selectionScope === 'machine' &&
    ['msi', 'wix'].includes(row.installer_type?.trim().toLowerCase() ?? ''))
    ? withoutMachineDefault(row.silent_args)
    : row.silent_args;
  return { runScope, selectionScope, scopeMismatch, selected, rowSilentArgs };
}

export function incompatibleInstaller(wingetId: string, version: string, architecture?: string, scope?: string) {
  return {
    reason: 'no_compatible_installer' as const,
    message: `No installer for ${wingetId} ${version} matches architecture ${architecture || 'x64'}${scope ? ` and ${scope} install scope` : ''}.`,
  };
}
