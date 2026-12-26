'use client';

import { useId, useState } from 'react';
import { INSTALL_TITLE_MAX_LENGTH, isValidInstallTitlePattern } from '@/lib/package-defaults';
import type { PSADTConfig } from '@/types/psadt';

const SWITCH_CLASS = 'h-6 w-10 shrink-0 cursor-pointer appearance-none rounded-full bg-overlay/15 p-1 before:block before:h-4 before:w-4 before:rounded-full before:bg-white before:transition-transform checked:bg-accent-cyan checked:before:translate-x-4 focus-visible:ring-2 focus-visible:ring-accent-cyan disabled:cursor-not-allowed disabled:opacity-50';

export function supportsSkipCurrentInstall(
  config: PSADTConfig, installerType?: string, nestedInstallerType?: string, uninstallCommand?: string,
) {
  const type = (installerType?.toLowerCase() === 'zip' ? nestedInstallerType : installerType)?.toLowerCase();
  return !!type && !['portable', 'msix', 'appx'].includes(type) && !uninstallCommand?.startsWith('MSIX_UNINSTALL:') &&
    config.reviewedMultiProductInstallMinimumCount == null && config.reviewedRegistryInstallEvidence == null;
}

// Keep transient choices in the editor, including when a submit happens before blur.
export function installOptionsForSave(config: PSADTConfig, skipSupported: boolean): PSADTConfig {
  const next = { ...config };
  if (!skipSupported) delete next.skipInstallIfCurrentVersionPresent;
  if (!next.installTitlePattern?.trim()) {
    delete next.installTitlePattern;
    delete next.omitVendorWhenNamePrefixed;
  }
  return next;
}

export function SkipCurrentInstall({ config, onChange }: {
  config: PSADTConfig;
  onChange: (updates: Partial<PSADTConfig>) => void;
}) {
  const descriptionId = useId();

  return (
    <div>
      <label className="flex items-center gap-2 text-sm font-medium text-text-primary">
        <input type="checkbox" className={SWITCH_CLASS} role="switch" name="skipInstallIfCurrentVersionPresent" aria-describedby={descriptionId}
          checked={config.skipInstallIfCurrentVersionPresent === true}
          onChange={event => onChange({ skipInstallIfCurrentVersionPresent: event.target.checked })} />
        Skip installation if the same or a newer version is installed
      </label>
      <p id={descriptionId} className="mt-1 text-xs text-text-muted">
        If exactly one matching installation with the same or a newer version is found, the installer, dependencies, pre-install and post-install commands, and prompts are skipped. Otherwise installation runs normally. Custom detection rules must also accept newer versions.
      </p>
    </div>
  );
}

type TitleOptions = Pick<PSADTConfig, 'installTitlePattern' | 'omitVendorWhenNamePrefixed'>;

export function InstallTitleFields<T extends TitleOptions>({ config, onChange, saveOnBlur = false }: {
  config: T;
  onChange: (next: T) => void;
  saveOnBlur?: boolean;
}) {
  const helpId = useId();
  const errorId = useId();
  // Keep spaces while typing between tokens, but only persist trimmed text.
  const [draft, setDraft] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  const pattern = config.installTitlePattern ?? '';

  function commit(value: string, onBlur = false) {
    const trimmed = value.trim();
    const clearVendor = onBlur && !trimmed && config.omitVendorWhenNamePrefixed !== undefined;
    if (trimmed === pattern && !clearVendor) return;
    const next = { ...config };
    if (trimmed) {
      next.installTitlePattern = trimmed;
    } else {
      delete next.installTitlePattern;
      if (clearVendor) delete next.omitVendorWhenNamePrefixed;
    }
    onChange(next);
  }

  return (
    <div className="space-y-2 sm:col-span-2">
      <label className="flex flex-col gap-1 text-sm font-medium text-text-secondary">
        Install title pattern
        <input type="text" name="installTitlePattern" maxLength={INSTALL_TITLE_MAX_LENGTH}
          className="w-full rounded-md border border-overlay/15 bg-bg-elevated px-3 py-2 text-text-primary"
          aria-invalid={invalid} aria-describedby={invalid ? `${helpId} ${errorId}` : helpId} value={draft ?? pattern}
          onChange={event => {
            const value = event.target.value;
            const valid = isValidInstallTitlePattern(value);
            setInvalid(!valid);
            if (!valid) return;
            setDraft(value);
            if (!saveOnBlur) commit(value);
          }}
          onBlur={event => {
            if (isValidInstallTitlePattern(event.target.value)) commit(event.target.value, true);
            setInvalid(false);
            setDraft(undefined);
          }} />
      </label>
      <p id={helpId} className="text-xs text-text-muted">
        {'Use {AppVendor}, {AppName}, {AppVersion}, {AppArch} or {AppLang}. Example: {AppName} {AppVersion}. Leave blank for the default title.'}
      </p>
      {invalid && <p id={errorId} role="alert" className="text-sm text-red-400">Remove control or invisible formatting characters from the title.</p>}
      <label className="flex items-center gap-2 text-sm text-text-secondary">
        <input type="checkbox" className={SWITCH_CLASS} role="switch" name="omitVendorWhenNamePrefixed" disabled={!pattern}
          checked={config.omitVendorWhenNamePrefixed === true}
          onChange={event => onChange({ ...config, omitVendorWhenNamePrefixed: event.target.checked })} />
        Leave out the vendor when the app name already starts with it
      </label>
    </div>
  );
}
