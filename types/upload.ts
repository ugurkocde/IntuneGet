/**
 * Upload and Staging Types
 * For package staging, job tracking, and deployment workflow
 */

import type { DetectionRule, RequirementRule, AppRelationship } from './intune';
import type { WingetArchitecture, WingetScope, WingetInstallerType } from './winget';
import type { PSADTConfig } from './psadt';
import type { EspProfileSelection } from './esp';
import type { CuratedLicenceAcceptanceSnapshot } from '@/lib/curated-catalog/types';

// Staged package awaiting upload to Intune
export interface StagedPackage {
  id: string;
  userId: string;
  wingetId: string;
  displayName: string;
  publisher: string;
  version: string;
  architecture: WingetArchitecture;
  installScope: WingetScope;
  installerType: WingetInstallerType;

  // Package artifacts
  intunewinUrl?: string;
  intunewinSizeBytes?: number;
  installerUrl: string;
  installerSha256: string;
  installerSuccessCodes?: number[];

  // Commands
  installCommand: string;
  uninstallCommand: string;

  // Detection
  detectionRules: DetectionRule[];

  description?: string;
  iconPath?: string; // Icon path for the Intune app largeIcon

  // Requirement rules for Update Only deployments
  requirementRules?: RequirementRule[];

  // Status
  status: StagedPackageStatus;
  errorMessage?: string;

  // Timestamps
  createdAt: string;
  expiresAt?: string;
}

export type StagedPackageStatus =
  | 'pending'      // Awaiting packaging
  | 'packaging'    // Being processed by Azure Function
  | 'ready'        // Package ready for upload
  | 'uploading'    // Being uploaded to Intune
  | 'uploaded'     // Successfully deployed
  | 'failed';      // Error occurred

// Upload job tracking
export interface UploadJob {
  id: string;
  userId: string;
  stagedPackageId: string;

  // Intune details
  intuneAppId?: string;
  intuneAppUrl?: string;

  // Assignment
  assignedGroups?: GroupAssignment[];

  // Status
  status: UploadJobStatus;
  progressPercent: number;
  currentStep?: string;
  errorMessage?: string;

  // Timestamps
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
}

export type UploadJobStatus =
  | 'queued'       // In queue awaiting processing
  | 'packaging'    // Creating .intunewin package
  | 'uploading'    // Uploading to Intune
  | 'configuring'  // Setting detection rules and assignments
  | 'completed'    // Successfully deployed
  | 'failed';      // Error occurred

export interface GroupAssignment {
  groupId: string;
  groupName: string;
  intent: 'required' | 'available' | 'uninstall' | 'updateOnly';
}

// Flexible assignment target for package configuration
export interface PackageAssignment {
  type: 'allUsers' | 'allDevices' | 'group' | 'exclusionGroup';
  intent: 'required' | 'available' | 'uninstall' | 'updateOnly';
  groupId?: string;      // Only for type 'group' or 'exclusionGroup'
  groupName?: string;    // Display name for UI
  filterId?: string;       // Intune assignment filter ID
  filterName?: string;     // Display name for UI
  filterType?: 'include' | 'exclude';  // Filter mode
  // Advanced Win32/Store assignment settings (not applicable to exclusion groups).
  // Omitted = Intune defaults (showAll / notConfigured).
  notifications?: 'showAll' | 'showReboot' | 'hideAll';  // End-user notifications
  deliveryOptimizationPriority?: 'notConfigured' | 'foreground';  // DO download priority (Win32 only)
  // Opt in only for Available Win32 include assignments. Omitted or false stays off.
  autoUpdateSupersededApps?: boolean;
}

export interface IntuneAppCategorySelection {
  id: string;
  displayName: string;
}

// Package configuration form data
export interface PackageConfiguration {
  wingetId: string;
  version: string;
  architecture: WingetArchitecture;
  installScope: WingetScope;

  // Optional overrides
  customInstallCommand?: string;
  customUninstallCommand?: string;
  customDetectionRules?: DetectionRule[];
  separateUpdateOnlyApp?: true;

  // Assignment
  assignToGroups?: GroupAssignment[];
}

// Base fields shared by all cart item types
interface CartItemBase {
  id: string; // Unique cart item ID
  wingetId: string;
  // How the item was added to the cart; absent = winget catalog
  sourceType?: 'winget' | 'custom' | 'curated';
  displayName: string;
  // Optional Intune app name for this deployment (#2162). Absent = displayName.
  // Store apps only: Win32 packaging also uses displayName as package identity.
  intuneDisplayName?: string;
  publisher: string;
  description?: string;
  version: string;
  iconPath?: string; // Icon path for display (parent icon for locale variants)

  // Assignment configuration
  assignments?: PackageAssignment[];
  assignmentsSource?: 'carryOver' | 'settings';

  // Intune category configuration
  categories?: IntuneAppCategorySelection[];

  // ESP profile configuration
  espProfiles?: EspProfileSelection[];

  // App relationships (dependencies / supersedence)
  relationships?: AppRelationship[];

  // Redeploy flag - skip duplicate detection during deployment
  forceCreate?: boolean;

  // Explicit acknowledgement of a failed QA result for this exact version.
  qaOverride?: boolean;

  // Update policy chosen during deployment configuration. Absent = "Notify"
  // (default): no policy row is written on deploy, preserving any policy set
  // earlier on the Updates page. Win32 only; the UI never sets it for Store apps.
  updatePolicy?: 'auto_update' | 'ignore';
  separateUpdateOnlyApp?: true;

  // Explicit per-app assignment carry-over for auto updates, set alongside
  // updatePolicy === 'auto_update'. Absent = follow the user's global
  // carryOverAssignments setting at update time.
  assignmentMigration?: {
    carryOverAssignments: boolean;
    removeAssignmentsFromPreviousApp: boolean;
  };

  // Cart metadata
  addedAt: string;
}

// Win32 LOB app - goes through packaging pipeline (PSADT + .intunewin + GitHub Actions)
export interface Win32CartItem extends CartItemBase {
  /** Successful sibling of a split deployment. Only the remaining assignments are retried. */
  splitSiblingJobId?: string;
  /** Apply even the implicit Notify choice when this fresh deployment completes. */
  startOver?: true;
  uninstallIdentity?: Pick<import('./winget').NormalizedInstaller, 'productCode' | 'appsAndFeaturesEntries' | 'msixBootstrapperPackageFamilyName'>;
  appSource: 'win32';
  // Explicit content replacement keeps the authorized existing app identity.
  // Omitting this retains the create new app path.
  updateMode?: 'create' | 'sameApp';
  targetIntuneAppId?: string;
  // Server-derived intent for future replacements of this app ID.
  updateOnlyRequirement?: boolean;
  // Win32-only Intune setting: allow users to uninstall an Available app from Company Portal.
  // Tri-state: undefined = omitted (Intune defaults to false on create; eligible for inheritance on auto-update).
  allowAvailableUninstall?: boolean;
  // Opt-in: target x64 devices only, not ARM64 devices running x64 emulation (#2164).
  // Only valid for x64 apps. Omitted = unchanged behaviour. Intune cannot switch this back in place.
  x64Only?: boolean;
  // Same-app update only: the target app already has the x64-only restriction, so the
  // switch stays on and cannot be removed when the item is edited again (#2164).
  x64OnlyTargetLocked?: boolean;
  curatedReleaseId?: string;
  curatedSettingsMode?: 'tested-defaults' | 'custom';
  // Server-set audit snapshot of the tenant's licence acceptance (curated apps)
  curatedLicenceAcceptance?: CuratedLicenceAcceptanceSnapshot;
  localeCode?: string; // Selected locale for language variant packages
  architecture: WingetArchitecture;
  installScope: WingetScope;
  installerType: WingetInstallerType;
  nestedInstallerType?: WingetInstallerType;
  nestedInstallerPath?: string;
  installerUrl: string;
  installerSha256: string;
  installerSuccessCodes?: number[];
  installCommand: string;
  uninstallCommand: string;
  detectionRules: DetectionRule[];
  requirementRules?: RequirementRule[];
  psadtConfig: PSADTConfig;
  // Package dependencies declared in the winget manifest (hints for DependencyConfig)
  manifestDependencies?: Array<{ packageIdentifier: string; minimumVersion?: string }>;
}

// Microsoft Store app - deployed via Graph API winGetApp (single API call, no packaging)
export interface StoreCartItem extends CartItemBase {
  appSource: 'store';
  packageIdentifier: string; // Microsoft Store product ID, e.g. "9WZDNCRFJ3PZ"
  installExperience: 'user' | 'system';
  /**
   * Set client side after a coded Store failure. Intune may already hold the app, so the
   * item is never sent again. Persisted with the cart so a reload keeps the block (#2237).
   * `pending` is written just before the request is sent and cleared once the outcome is
   * known to have created nothing, so a lost response or a reload keeps the item blocked.
   */
  storeBlock?: { jobId?: string; pending?: boolean };
}

// Discriminated union - use appSource to distinguish
export type CartItem = Win32CartItem | StoreCartItem;

// Input type for adding items to the cart (without auto-generated fields)
export type NewCartItem = Omit<Win32CartItem, 'id' | 'addedAt'> | Omit<StoreCartItem, 'id' | 'addedAt'>;

// Type guards
export function isStoreCartItem(item: CartItem): item is StoreCartItem {
  return item.appSource === 'store';
}

export function isWin32CartItem(item: CartItem): item is Win32CartItem {
  // Missing appSource defaults to win32 for backward compatibility with persisted carts
  return !item.appSource || item.appSource === 'win32';
}

// Batch upload request
export interface BatchUploadRequest {
  items: CartItem[];
  commonSettings?: {
    installScope?: WingetScope;
    assignToGroups?: GroupAssignment[];
  };
}

// Packaging job for Azure Function queue
export interface PackagingJob {
  id: string;
  userId: string;
  stagedPackageId: string;

  // Download info
  downloadUrl: string;
  installerType: WingetInstallerType;
  installerSha256: string;

  // Package info
  packageId: string;
  version: string;
  displayName: string;
  publisher: string;

  // Installation
  installCommand: string;
  uninstallCommand: string;
  installScope: WingetScope;
  architecture: WingetArchitecture;

  // Detection
  detectionRules: DetectionRule[];

  // Timestamps
  createdAt: string;
}

// Packaging result from Azure Function
export interface PackagingResult {
  success: boolean;
  stagedPackageId: string;

  // On success
  intunewinUrl?: string;
  intunewinSizeBytes?: number;
  encryptionInfo?: IntunewinEncryptionInfo;

  // On failure
  errorMessage?: string;
  errorCode?: string;
}

// Encryption info for .intunewin
export interface IntunewinEncryptionInfo {
  encryptionKey: string;
  macKey: string;
  initializationVector: string;
  mac: string;
  profileIdentifier: string;
  fileDigest: string;
  fileDigestAlgorithm: string;
}

// User profile with Microsoft credentials
export interface UserProfile {
  id: string;
  email: string;
  name?: string;

  // Microsoft OAuth
  microsoftAccessToken?: string;
  microsoftRefreshToken?: string;
  tokenExpiresAt?: string;

  // Intune tenant
  intuneTenantId?: string;
  tenantName?: string;

  // Timestamps
  createdAt: string;
  updatedAt: string;
}

// App metadata for curated configurations
export interface AppMetadata {
  id: string;
  wingetId: string;
  displayName?: string;
  publisher?: string;
  category?: string;

  // Detection rules stored as metadata
  detectionRules?: DetectionRule[];
  detectionScript?: string;

  // Installation configuration
  installCommandOverride?: string;
  uninstallCommandOverride?: string;
  installBehavior: 'system' | 'user';

  // Quality metadata
  testedVersion?: string;
  knownIssues?: string;
  notes?: string;

  // Timestamps
  createdAt: string;
  updatedAt: string;
}

// Real-time upload progress update
export interface UploadProgressUpdate {
  jobId: string;
  status: UploadJobStatus;
  progressPercent: number;
  currentStep: string;
  timestamp: string;
}

// Dashboard statistics
export interface DashboardStats {
  totalPackagesDeployed: number;
  packagesThisMonth: number;
  pendingUploads: number;
  failedUploads: number;
  recentActivity: RecentActivity[];
}

export interface RecentActivity {
  id: string;
  type: 'upload' | 'package' | 'error';
  description: string;
  timestamp: string;
  status: 'success' | 'pending' | 'failed';
  relatedId?: string;
}
