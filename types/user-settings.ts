import type { AssignmentGroupPatterns } from "@/lib/assignment-group-patterns";
import type { DeployMode, DialogPosition, RestartBehavior, RestartPromptConfig } from "./psadt";

export type ThemeMode = "light" | "dark";
export type ViewMode = "grid" | "list";

/**
 * Saved PSADT defaults for new Win32 packages and group assignment presets.
 */
export interface PackageDefaults {
  assignmentGroupPatterns?: AssignmentGroupPatterns;
  brandingCompanyName?: string;
  installTitlePattern?: string;
  omitVendorWhenNamePrefixed?: boolean;
  deployMode?: DeployMode;
  restartBehavior?: RestartBehavior;
  restartRequired?: boolean;
  windowLocation?: DialogPosition;
  showClosePrompt?: boolean;
  blockExecution?: boolean;
  promptToSave?: boolean;
  persistPrompt?: boolean;
  minimizeWindows?: boolean;
  allowDefer?: boolean;
  checkDiskSpace?: boolean;
  removeExistingInstall?: boolean;
  uninstallRegistryDetection?: boolean;
  closeCountdown?: number;
  deferTimes?: number;
  deferDays?: number;
  restartPrompt?: RestartPromptConfig;
  progressDialog?: { enabled: boolean };
}

export interface UserSettings {
  theme: ThemeMode;
  sidebarCollapsed: boolean;
  selectedTenantId: string | null;
  cartAutoOpenOnAdd: boolean;
  viewMode: ViewMode;
  quickStartDismissed: boolean;
  onboardingCompleted: boolean;
  carryOverAssignments: boolean;
  supersedePreviousApp: boolean;
}

export type UserSettingsUpdate = Partial<UserSettings>;

/** Server settings, including server only values the provider keeps apart. */
export interface StoredUserSettings extends UserSettings {
  packageDefaults: PackageDefaults | null;
}

export type StoredUserSettingsUpdate = Partial<StoredUserSettings>;

export const DEFAULT_USER_SETTINGS: UserSettings = {
  theme: "light",
  sidebarCollapsed: false,
  selectedTenantId: null,
  cartAutoOpenOnAdd: true,
  viewMode: "grid",
  quickStartDismissed: false,
  onboardingCompleted: false,
  carryOverAssignments: false,
  supersedePreviousApp: false,
};

export interface UserSettingsResponse {
  settings: StoredUserSettings;
  hasStoredSettings?: boolean;
}
