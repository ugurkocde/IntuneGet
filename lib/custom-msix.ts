export function isMsixPackageName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9.-]{3,50}(?:_[a-hjkmnp-tv-z0-9]{13})?$/.test(value);
}

export function isMsixVersion(value: unknown): value is string {
  return typeof value === 'string' && /^\d+(?:\.\d+){1,3}$/.test(value)
    && value.split('.').every(part => Number(part) <= 65535);
}

function installerPath(url: string): string | null {
  let path;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  try {
    return decodeURIComponent(path).trimEnd();
  } catch {
    return path.trimEnd();
  }
}

export function hasMsixExtension(url: string): boolean {
  return /\.msix(bundle)?$/i.test(installerPath(url) ?? '');
}

export function isMsixInstallerPath(url: string): boolean {
  const path = installerPath(url);
  return path !== null && !/\.(exe|msi|zip|appinstaller)$/i.test(path);
}

export const MSIX_VERSION_ERROR = 'Enter an MSIX version with 2 to 4 numbers from 0 to 65535 separated by periods.';
export const MSIX_URL_ERROR = 'Use an MSIX package or bundle URL instead of an EXE, MSI, ZIP or App Installer file.';

export function msixPackageFromMarker(command: unknown): string | undefined {
  return typeof command === 'string' ? /^MSIX_UNINSTALL:([A-Za-z0-9.-]{3,50})$/.exec(command)?.[1] : undefined;
}
