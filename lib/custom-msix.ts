export function isMsixPackageName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9.-]{3,50}(?:_[a-hjkmnp-tv-z0-9]{13})?$/.test(value);
}

export function isMsixVersion(value: unknown): value is string {
  return typeof value === 'string' && /^\d+(?:\.\d+){1,3}$/.test(value)
    && value.split('.').every(part => Number(part) <= 65535);
}

export function isMsixInstallerPath(url: string): boolean {
  try {
    return !/\.(exe|msi|zip|appinstaller)$/i.test(decodeURIComponent(new URL(url).pathname).trimEnd());
  } catch {
    return false;
  }
}

export const MSIX_VERSION_ERROR = 'Enter an MSIX version with 2 to 4 numbers from 0 to 65535 separated by periods.';
export const MSIX_URL_ERROR = 'Use an MSIX package or bundle URL instead of an EXE, MSI, ZIP or App Installer file.';
export const MSIX_UPDATE_ERROR = 'Update Only is unavailable for custom MSIX apps. Choose another assignment intent.';
