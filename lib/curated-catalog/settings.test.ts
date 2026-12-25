import { describe, expect, it } from 'vitest';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import { testedCuratedSettings } from './settings';

describe('testedCuratedSettings', () => {
  it('keeps title and branding choices while restoring tested install behavior', () => {
    const presentation = {
      installTitlePattern: '{AppVendor} {AppName}',
      omitVendorWhenNamePrefixed: true,
      brandingWelcomeTitle: 'Welcome',
    };
    expect(testedCuratedSettings(DEFAULT_PSADT_CONFIG, {
      ...DEFAULT_PSADT_CONFIG, ...presentation, skipInstallIfCurrentVersionPresent: true,
    })).toStrictEqual({ ...DEFAULT_PSADT_CONFIG, ...presentation });
  });

  it('adds no title keys when the customer has no title settings', () => {
    expect(testedCuratedSettings(DEFAULT_PSADT_CONFIG, DEFAULT_PSADT_CONFIG)).toStrictEqual(DEFAULT_PSADT_CONFIG);
    expect(testedCuratedSettings(DEFAULT_PSADT_CONFIG, {
      ...DEFAULT_PSADT_CONFIG, installTitlePattern: undefined, omitVendorWhenNamePrefixed: undefined,
    })).toStrictEqual(DEFAULT_PSADT_CONFIG);
  });
});
