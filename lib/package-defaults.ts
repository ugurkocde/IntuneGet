import type { DeployMode, DialogPosition, PSADTConfig, RestartBehavior } from '@/types/psadt';
import type { PackageDefaults } from '@/types/user-settings';
import { ASSIGNMENT_INTENT_OPTIONS } from '@/lib/assignment-intents';
import { ASSIGNMENT_GROUP_PATTERN_MAX_LENGTH, type AssignmentGroupPatterns } from '@/lib/assignment-group-patterns';

/**
 * Saved defaults for newly configured Win32 packages (#2085).
 *
 * Accepts bounded controls and personal company text. Commands, detection rules,
 * paths, process names, images and verifyInstall remain package specific.
 */
const DEPLOY_MODES: readonly DeployMode[] = ['Silent', 'NonInteractive', 'Auto'];
const RESTART_BEHAVIORS: readonly RestartBehavior[] = ['Suppress', 'Force', 'Prompt'];
const DIALOG_POSITIONS: readonly DialogPosition[] = [
  'Default', 'Center', 'Top', 'Bottom', 'TopLeft', 'TopRight', 'BottomLeft', 'BottomRight',
];

const BOOLEAN_KEYS = [
  'restartRequired',
  'showClosePrompt',
  'blockExecution',
  'promptToSave',
  'persistPrompt',
  'minimizeWindows',
  'allowDefer',
  'checkDiskSpace',
  'removeExistingInstall',
  'uninstallRegistryDetection',
  'omitVendorWhenNamePrefixed',
] as const;

// Limits match the current PackageConfig inputs.
const INTEGER_LIMITS = {
  closeCountdown: [10, 300],
  deferTimes: [1, 99],
  deferDays: [1, 365],
} as const;
const RESTART_COUNTDOWN_LIMITS = [60, 3600] as const;
const RESTART_NO_HIDE_LIMITS = [10, 300] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function boundedInteger(value: unknown, [min, max]: readonly [number, number]): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : undefined;
}

function isValidDialogText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit
    && !/\p{Bidi_Control}/u.test(value)
    && !/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/u.test(value)
    && !/[\ud800-\udfff]/u.test(value);
}

export function isValidDefaultCompanyName(value: unknown): value is string {
  return isValidDialogText(value, 128);
}

export const INSTALL_TITLE_MAX_LENGTH = 256;

export function isValidInstallTitlePattern(value: unknown): value is string {
  return isValidDialogText(value, INSTALL_TITLE_MAX_LENGTH);
}

/**
 * Company name offered by the explicit "Use tenant name" action. Truncates on a
 * code point boundary within the 128 unit limit and returns '' when the result
 * would not pass the saved defaults validator, so the button is not offered.
 */
export function companyNameFromTenant(name: string | null | undefined): string {
  if (typeof name !== 'string') return '';
  let result = '';
  for (const ch of name.trim()) {
    if (result.length + ch.length > 128) break;
    result += ch;
  }
  result = result.trim();
  return result && isValidDefaultCompanyName(result) ? result : '';
}

/** True when the company name still holds the value "Use tenant name" copied. */
export function isTenantCopiedCompanyName(config: Pick<PSADTConfig, 'brandingCompanyName' | 'brandingCompanyNameFromTenant'>): boolean {
  return typeof config.brandingCompanyNameFromTenant === 'string'
    && config.brandingCompanyName === config.brandingCompanyNameFromTenant;
}

/**
 * Drops the editor-only tenant marker. Packaging, QA identity and dispatch
 * payloads must never carry it. Returns the same object when it is absent.
 */
export function withoutTenantCompanyMarker<T extends object>(config: T): T {
  if (!config || typeof config !== 'object' || !('brandingCompanyNameFromTenant' in config)) return config;
  const { brandingCompanyNameFromTenant: _marker, ...rest } = config as T & { brandingCompanyNameFromTenant?: unknown };
  return rest as T;
}

/** Drops the editor-only tenant marker from the psadtConfig inside a stored job's package_config. */
export function withoutTenantCompanyMarkerInJob<T extends { package_config?: unknown }>(job: T): T {
  const packageConfig = job?.package_config;
  if (!packageConfig || typeof packageConfig !== 'object' || Array.isArray(packageConfig)) return job;
  const psadtConfig = (packageConfig as Record<string, unknown>).psadtConfig;
  if (!psadtConfig || typeof psadtConfig !== 'object') return job;
  const clean = withoutTenantCompanyMarker(psadtConfig);
  if (clean === psadtConfig) return job;
  return { ...job, package_config: { ...packageConfig, psadtConfig: clean } };
}

/** String form of withoutTenantCompanyMarker for already serialised configs. */
export function stripTenantCompanyMarkerJson(json: string): string {
  if (!json.includes('brandingCompanyNameFromTenant')) return json;
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return json;
    return JSON.stringify(withoutTenantCompanyMarker(parsed));
  } catch {
    return json;
  }
}

/** Returns trimmed patterns, or null for a malformed pattern map. */
export function sanitizeAssignmentGroupPatterns(value: unknown): AssignmentGroupPatterns | null {
  if (!isPlainObject(value)) return null;

  const patterns: AssignmentGroupPatterns = {};
  for (const [key, rawPattern] of Object.entries(value)) {
    const intent = ASSIGNMENT_INTENT_OPTIONS.find((option) => option.value === key)?.value;
    if (!intent || typeof rawPattern !== 'string') return null;
    const pattern = rawPattern.trim();
    if (pattern.length > ASSIGNMENT_GROUP_PATTERN_MAX_LENGTH) return null;
    if (pattern) patterns[intent] = pattern;
  }
  return patterns;
}

/** Returns a clean defaults object, or null when nothing valid remains. */
export function sanitizePackageDefaults(value: unknown): PackageDefaults | null {
  if (!isPlainObject(value)) return null;
  const result: PackageDefaults = {};
  const patterns = sanitizeAssignmentGroupPatterns(value.assignmentGroupPatterns);
  if (patterns && Object.keys(patterns).length > 0) result.assignmentGroupPatterns = patterns;
  if (isValidInstallTitlePattern(value.installTitlePattern) && value.installTitlePattern.trim()) {
    result.installTitlePattern = value.installTitlePattern.trim();
  }
  if (isValidDefaultCompanyName(value.brandingCompanyName)) {
    result.brandingCompanyName = value.brandingCompanyName;
  }

  if (DEPLOY_MODES.includes(value.deployMode as DeployMode)) {
    result.deployMode = value.deployMode as DeployMode;
  }
  if (RESTART_BEHAVIORS.includes(value.restartBehavior as RestartBehavior)) {
    result.restartBehavior = value.restartBehavior as RestartBehavior;
  }
  if (DIALOG_POSITIONS.includes(value.windowLocation as DialogPosition)) {
    result.windowLocation = value.windowLocation as DialogPosition;
  }
  for (const key of BOOLEAN_KEYS) {
    if (key === 'restartRequired' && value[key] !== true) continue;
    if (typeof value[key] === 'boolean') result[key] = value[key] as boolean;
  }
  for (const key of Object.keys(INTEGER_LIMITS) as (keyof typeof INTEGER_LIMITS)[]) {
    const parsed = boundedInteger(value[key], INTEGER_LIMITS[key]);
    if (parsed !== undefined) result[key] = parsed;
  }
  if (isPlainObject(value.progressDialog) && typeof value.progressDialog.enabled === 'boolean') {
    result.progressDialog = { enabled: value.progressDialog.enabled };
  }
  if (isPlainObject(value.restartPrompt)) {
    const prompt = value.restartPrompt;
    const countdownSeconds = boundedInteger(prompt.countdownSeconds, RESTART_COUNTDOWN_LIMITS);
    const countdownNoHideSeconds = boundedInteger(prompt.countdownNoHideSeconds, RESTART_NO_HIDE_LIMITS);
    if (typeof prompt.enabled === 'boolean' && countdownSeconds !== undefined && countdownNoHideSeconds !== undefined) {
      result.restartPrompt = { enabled: prompt.enabled, countdownSeconds, countdownNoHideSeconds };
    }
  }

  return Object.keys(result).length > 0 ? result : null;
}

/** Picks the saveable defaults out of a package's current PSADT config. */
export function pickPackageDefaults(config: PSADTConfig): PackageDefaults | null {
  if (config.installTitlePattern !== undefined && !isValidInstallTitlePattern(config.installTitlePattern)) {
    throw new Error('Package defaults contain an invalid value for installTitlePattern.');
  }
  const clean = sanitizePackageDefaults(config);
  const keys = ['deployMode', 'restartBehavior', 'windowLocation', ...BOOLEAN_KEYS, ...Object.keys(INTEGER_LIMITS), 'restartPrompt', 'progressDialog', 'brandingCompanyName'] as const;
  for (const key of keys) {
    if (key === 'restartRequired' && config.restartRequired === false) continue;
    if ((key === 'deferTimes' || key === 'deferDays') && config.allowDefer !== true) continue;
    if (config[key as keyof PSADTConfig] !== undefined && (!clean || !(key in clean))) {
      throw new Error(`Package defaults contain an invalid value for ${key}. Check its countdown or deferral limits before saving.`);
    }
  }
  return clean;
}

/** Seeds a new package's starting config. Package specific fields are kept. */
export function applyPackageDefaults(config: PSADTConfig, defaults: PackageDefaults | null): PSADTConfig {
  const { assignmentGroupPatterns: _patterns, ...clean } = sanitizePackageDefaults(defaults) ?? {};
  if (!clean.uninstallRegistryDetection || config.customDetection) delete clean.uninstallRegistryDetection;
  if (Object.keys(clean).length === 0) return config;
  return {
    ...config,
    ...clean,
    ...(config.installTitlePattern !== undefined ? { installTitlePattern: config.installTitlePattern } : {}),
    ...(config.omitVendorWhenNamePrefixed !== undefined ? { omitVendorWhenNamePrefixed: config.omitVendorWhenNamePrefixed } : {}),
    ...(config.brandingCompanyName !== undefined ? { brandingCompanyName: config.brandingCompanyName } : {}),
    ...(clean.progressDialog ? { progressDialog: { ...config.progressDialog, ...clean.progressDialog } } : {}),
    ...(clean.restartPrompt ? { restartPrompt: { ...clean.restartPrompt } } : {}),
  };
}
