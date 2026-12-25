import type { PSADTConfig } from '@/types/psadt';

/** Apply verified execution defaults while retaining presentation choices. */
export function testedCuratedSettings(defaults: PSADTConfig, requested: PSADTConfig): PSADTConfig {
  const config = structuredClone(defaults);
  for (const key of ['brandingCompanyName', 'brandingCompanyNameFromTenant', 'brandingWelcomeTitle', 'brandingWelcomeMessage', 'brandingAccentColor',
    'brandingLogoPath', 'brandingLogoDarkPath', 'brandingBannerPath', 'windowLocation'] as const) {
    if (key in requested) Object.assign(config, { [key]: requested[key] });
  }
  if (requested.installTitlePattern !== undefined) config.installTitlePattern = requested.installTitlePattern;
  if (requested.omitVendorWhenNamePrefixed !== undefined) config.omitVendorWhenNamePrefixed = requested.omitVendorWhenNamePrefixed;
  config.progressDialog = { ...config.progressDialog,
    statusMessage: requested.progressDialog?.statusMessage,
    windowLocation: requested.progressDialog?.windowLocation };
  return config;
}
