import type { DeploymentConfig } from '@/types/update-policies';
import { isUnityHubMsix } from '@/lib/packaging-adapters';

type Settings = Partial<Pick<DeploymentConfig, 'installCommand' | 'uninstallCommand' | 'psadtConfig'>>;

// PSADT fields are explicit edits. Older jobs can also store a generated
// command, just its switch tail, or an uninstall identity on the row.
export function unityHubMsixConflict(settings: Settings, generatedInstall = false, generatedUninstall = false) {
  const config = settings.psadtConfig;
  if (config?.uninstallRegistryDetection) {
    return { code: 'UNINSTALL_DETECTION_INVALID' as const,
      message: 'Unity Hub MSIX does not support uninstall registry detection. Turn off "Detect installed versions in the uninstall registry" and deploy again.' };
  }

  const install = settings.installCommand?.trim();
  const uninstall = settings.uninstallCommand?.trim();
  const customInstall = install && !generatedInstall && !/^(?:(?:"setup\.exe"|setup\.exe) )?\/S$/.test(install);
  const customUninstall = uninstall && !generatedUninstall && !/^REGISTRY_UNINSTALL(?:_KEY|_PRODUCT)?:/.test(uninstall);
  const override = config?.installCommand?.trim() || customInstall ? 'install command'
    : config?.uninstallCommand?.trim() || customUninstall ? 'uninstall command'
    : config?.customDetection ? 'custom detection rule' : null;
  if (override) {
    return { code: 'INSTALLER_OVERRIDE_UNSUPPORTED' as const,
      message: `Unity Hub MSIX cannot use the EXE ${override}. Remove the ${override} and deploy again.` };
  }
}

export function unityHubUpdateSkip(
  update: { wingetId: string; installerType: string; installCommand?: string; uninstallCommand?: string },
  saved: DeploymentConfig,
) {
  if (!isUnityHubMsix(update.wingetId, update.installerType)) return;
  const migrating = !isUnityHubMsix(update.wingetId, saved.installerType);
  if (!migrating && !saved.psadtConfig?.uninstallRegistryDetection) return;

  // Only the vendor's /S default is disposable. Additional arguments such
  // as /D= are customer settings even when saved outside PSADT.
  const generated = /^"?UnityHubSetup(?:-\d+(?:\.\d+)+(?:-(?:x64|arm64|x86))?(?:-msix-converter)?)?\.exe"? \/S$/i;
  const conflict = unityHubMsixConflict(saved, generated.test(saved.installCommand?.trim() || ''));
  if (conflict) return { success: false, skipped: true, code: conflict.code, skipReason: conflict.message };

  // Neither trigger may fall back to the old EXE if current metadata is incomplete.
  if (!update.installCommand?.trim() || !update.uninstallCommand?.trim()) {
    return { success: false, skipped: true, code: 'PACKAGE_UNAVAILABLE' as const,
      skipReason: 'Unity Hub MSIX is missing its install or uninstall command.' };
  }
}
