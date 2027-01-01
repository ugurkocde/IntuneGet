'use client';

import { StopTracking } from './StopTracking';
import { T } from 'gt-next';
import { hasDeploymentEditLink, mixesUpdateOnly, splitAppRole, type DeploymentPair, type PairDifferences } from '@/lib/split-app';
import { ExistingAppRestartNote, RestartOptions, restartPromptHelp } from '@/components/RestartOptions';
import { InstallTitleFields, installOptionsForSave, SkipCurrentInstall, supportsSkipCurrentInstall } from '@/components/InstallOptions';
import { useState, useEffect, useRef, useMemo, useId } from 'react';
import {
  ArrowUpCircle,
  X,
  Settings,
  Terminal,
  FileCode,
  ChevronDown,
  ChevronRight,
  Check,
  Loader2,
  Plus,
  Trash2,
  Target,
  Bell,
  RefreshCw,
  HardDrive,
  MessageSquare,
  Clock,
  FolderTree,
  Palette,
  Globe,
  Search,
  Shield,
  Link2,
} from 'lucide-react';
import { PowerShellHooksConfig } from '@/components/PowerShellHooksConfig';
import { Button } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { cn } from '@/lib/utils';
import { AppIcon } from '@/components/AppIcon';
import { isWin32CartItem } from '@/types/upload';
import { AssignmentConfig } from '@/components/AssignmentConfig';
import { withoutAssignmentGroupNames } from '@/lib/intune/assignment-settings';
import { CartUpdatePolicyPicker, type CartUpdatePolicyValue } from '@/components/updates/CartUpdatePolicyPicker';
import { CategoryConfig } from '@/components/CategoryConfig';
import { DependencyConfig } from '@/components/DependencyConfig';
import { EspProfileSelector } from '@/components/EspProfileSelector';
import { resolveApplicationInstallScope, resolveApplicationInstallerSelectionScope, resolveApplicationInstallerSelectionType } from '@/lib/packaging-adapters';
import type { NormalizedPackage, NormalizedInstaller, WingetScope, WingetArchitecture, StoreManifestResponse } from '@/types/winget';
import type {
  PSADTConfig,
  ProcessToClose,
  DetectionRule,
  DeployMode,
  DialogPosition,
  DialogIcon,
  BalloonIcon,
  CustomPrompt,
  BalloonTipConfig,
} from '@/types/psadt';
import type { CartItem, NewCartItem, IntuneAppCategorySelection, PackageAssignment } from '@/types/upload';
import type { AppRelationship } from '@/types/intune';
import type { EspProfileSelection } from '@/types/esp';
import { DEFAULT_PSADT_CONFIG, getDefaultProcessesToClose, sanitizeProcessesToClose } from '@/types/psadt';
import { useCartStore, createStoreCartItem } from '@/stores/cart-store';
import { useUserSettings } from '@/components/providers/UserSettingsProvider';
import { useUpdateAppSettings } from '@/hooks/use-update-app-settings';
import { useMspOptional } from '@/contexts/MspContext';
import { useFocusTrap } from '@/hooks/use-focus-trap';
import type { ReactNode } from 'react';
import { generateDetectionRules, generateInstallCommand, generateUninstallCommand } from '@/lib/detection-rules';
import { getClientFeatureFlags } from '@/lib/features';
import { INTUNE_APP_SOURCE_MARKER } from '@/lib/intune-description';
import { resolveUninstallDetection, withUninstallDetection } from '@/lib/uninstall-detection';
import { buildCartItemRequirementRules } from '@/lib/requirement-rules';
import { isX64Architecture } from '@/lib/x64-only';
import { canUseCustomDetection, validateCustomDetectionRules } from '@/lib/custom-detection';
import { ConfigModeSwitch, DetectionSettings, ToggleOption } from '@/components/DetectionSettings';
import { createEmptyDetectionRule } from '@/components/CustomDetectionEditor';

// Strip the auto-appended "Source: IntuneGet.com" marker so the description
// editor shows only the human-authored text. The marker is re-appended at
// deploy time by buildIntuneAppDescription, which is idempotent.
function stripSourceMarker(value: string): string {
  const idx = value.toLowerCase().lastIndexOf(INTUNE_APP_SOURCE_MARKER.toLowerCase());
  return (idx === -1 ? value : value.slice(0, idx)).trimEnd();
}
import { useLocaleVariants, usePackageManifest } from '@/hooks/use-packages';
import { resolveListedWingetVersion } from '@/lib/winget-version';
import { countryCodeToFlag, cleanPackageName } from '@/lib/locale-utils';
import { Store } from 'lucide-react';
import { applyPackageDefaults, companyNameFromTenant, isTenantCopiedCompanyName, pickPackageDefaults } from '@/lib/package-defaults';
import type { PackageDefaults } from '@/types/user-settings';

// Keep aligned with the hosted runner architecture contract in lib/qa/candidate.ts.
export const HOSTED_QA_ARCHITECTURES: ReadonlySet<string> = new Set(['x64', 'x86']);
const HOSTED_QA_ARCH_REASON =
  'Hosted testing runs on x64 and x86 only, so ARM64 builds cannot be deployed yet.';

function firstSelectableArchitecture(installers: NormalizedInstaller[], hostedGate: boolean): WingetArchitecture | undefined {
  if (!hostedGate) return installers[0]?.architecture;
  return (['x64', 'x86', 'arm64'] as WingetArchitecture[]).find(
    (arch) => installers.some((installer) => installer.architecture === arch)
      && (!hostedGate || HOSTED_QA_ARCHITECTURES.has(arch))
  ) ?? installers[0]?.architecture;
}

interface PackageConfigProps {
  package: NormalizedPackage;
  installers: NormalizedInstaller[];
  versions?: string[];
  onClose: () => void;
  replaceCartItemId?: string;
  onAddedToCart?: () => void;
  isDeployed?: boolean;
  onStopTrackingOpenChange?: (open: boolean) => void;
  onStopTracking?: (running: boolean) => void;
  latestJobId?: string | null;
  trackedAppCount?: number;
  onStartOver?: () => void;
  startedOver?: boolean;
  pair?: DeploymentPair;
  pairDifferences?: PairDifferences;
  deployedConfig?: CartItem | null;
  intuneAppId?: string | null;
  exactDeployment?: boolean;
  contentReplacementUnavailable?: boolean;
  storeManifest?: StoreManifestResponse;
  configurationRefreshNotice?: ReactNode;
  onRetryPair?: () => void;
  /** Queued cart item opt-in that is not deployed yet. Starts the switch on without locking it. */
  pendingX64Only?: boolean;
}

type ConfigSection =
  | 'behavior'
  | 'deferral'
  | 'progress'
  | 'prompts'
  | 'restart'
  | 'diskspace'
  | 'detection'
  | 'assignment'
  | 'category'
  | 'esp'
  | 'updates'
  | 'dependencies'
  | 'branding'
  | 'advanced';

export function PackageConfig(props: PackageConfigProps) {
  const { packageDefaultsAccountScope } = useUserSettings();
  return <AccountPackageConfig key={packageDefaultsAccountScope ?? 0} {...props} />;
}

function AccountPackageConfig({ package: pkg, installers, versions = [], onClose, replaceCartItemId, onAddedToCart, isDeployed = false, onStopTrackingOpenChange, onStopTracking, latestJobId, trackedAppCount, onStartOver, startedOver, deployedConfig, pair, pairDifferences, intuneAppId, exactDeployment, contentReplacementUnavailable, storeManifest, configurationRefreshNotice, onRetryPair, pendingX64Only }: PackageConfigProps) {
  const isStoreApp = pkg.appSource === 'store';
  const canUpdateSettings = isDeployed && !!intuneAppId;
  const role = canUpdateSettings ? splitAppRole(deployedConfig) : null;
  const canOpenOther = !isStoreApp && hasDeploymentEditLink(deployedConfig?.wingetId ?? pkg.id, deployedConfig?.appSource, deployedConfig?.sourceType);
  const canReplaceContent = Boolean(!contentReplacementUnavailable && canUpdateSettings && !isStoreApp && deployedConfig && isWin32CartItem(deployedConfig) && deployedConfig.sourceType !== 'custom');
  const [updateMode, setUpdateMode] = useState<'create' | 'sameApp' | 'settings'>(
    exactDeployment && canReplaceContent && !pair ? 'sameApp' : role || exactDeployment ? 'settings' : 'create'
  );
  const settingsOnly = !!role || updateMode === 'settings';
  const retainedSameApp = Boolean(replaceCartItemId && deployedConfig && isWin32CartItem(deployedConfig) && deployedConfig.updateMode === 'sameApp' && deployedConfig.targetIntuneAppId);
  const sameApp = retainedSameApp || (canReplaceContent && updateMode === 'sameApp');
  const contentTarget = retainedSameApp && deployedConfig && isWin32CartItem(deployedConfig) ? deployedConfig.targetIntuneAppId : intuneAppId;
  const hostedQaArchGate = !isStoreApp && getClientFeatureFlags().hostedServices
    && deployedConfig?.sourceType !== 'custom'
    && deployedConfig?.sourceType !== 'curated'
    && !(deployedConfig?.wingetId ?? pkg.id).toLowerCase().startsWith('intuneget.curated.');

  // Store app install experience state
  const [storeInstallExperience, setStoreInstallExperience] = useState<'user' | 'system'>('user');

  // Selection state - pre-fill from deployed config when available
  const defaultVersion = isStoreApp
    ? pkg.version
    : resolveListedWingetVersion(pkg.version, versions) ?? pkg.version;
  const [parentVersion, setParentVersion] = useState(() => {
    const requestedVersion = deployedConfig?.version || pkg.version;
    return isStoreApp ? requestedVersion
      : resolveListedWingetVersion(requestedVersion, versions) ?? requestedVersion;
  });
  const [selectedArch, setSelectedArch] = useState<WingetArchitecture>(() => {
    const win32Config = deployedConfig && 'architecture' in deployedConfig ? deployedConfig : null;
    const preferred = win32Config?.architecture || 'x64';
    const available = new Set(installers.map((i) => i.architecture));
    if (canUpdateSettings && win32Config?.architecture) return preferred;
    return available.has(preferred) ? preferred : (firstSelectableArchitecture(installers, hostedQaArchGate) || 'x64');
  });
  const [requestedScope, setSelectedScope] = useState<WingetScope>(() => {
    const win32Config = deployedConfig && 'installScope' in deployedConfig ? deployedConfig : null;
    return win32Config?.installScope || 'machine';
  });
  const [showVersions, setShowVersions] = useState(false);

  // Language variant state
  const [selectedLocale, setSelectedLocale] = useState<string | null>(() => {
    const win32Config = deployedConfig && 'localeCode' in deployedConfig ? deployedConfig : null;
    return pkg.localeCode || win32Config?.localeCode || null;
  }
  );
  const [showLocaleDropdown, setShowLocaleDropdown] = useState(false);
  const [localeSearch, setLocaleSearch] = useState('');
  const localeDropdownRef = useRef<HTMLDivElement>(null);

  // Fetch locale variants for this package.
  // The API returns empty (count: 0) for packages without variants.
  // Cached for 5 minutes via React Query staleTime.
  const { data: variantData, isSuccess: variantsLoaded } = useLocaleVariants(pkg.id);
  const localeVariants = variantsLoaded ? (variantData?.variants ?? []) : (pkg.localeVariants ?? []);

  // Clear stale selectedLocale if it doesn't exist in the resolved variants
  useEffect(() => {
    if (!pkg.isLocaleVariant && variantsLoaded && selectedLocale) {
      const exists = localeVariants.some((v) => v.localeCode === selectedLocale);
      if (!exists) setSelectedLocale(null);
    }
  }, [pkg.isLocaleVariant, variantsLoaded, localeVariants, selectedLocale]);

  // Derive the effective winget ID based on locale selection
  const effectiveWingetId = useMemo(() => {
    if (pkg.isLocaleVariant || !selectedLocale || localeVariants.length === 0) return pkg.id;
    const variant = localeVariants.find((v) => v.localeCode === selectedLocale);
    return variant?.wingetId || pkg.id;
  }, [selectedLocale, localeVariants, pkg.id, pkg.isLocaleVariant]);

  // Keep the parent's choice while a localized package uses its own release history.
  const [localeVersion, setLocaleVersion] = useState<{ id: string; version: string }>();
  const localized = effectiveWingetId !== pkg.id;
  const requestedVersion = localized
    ? (localeVersion?.id === effectiveWingetId ? localeVersion.version
      : localeVariants.find(v => v.wingetId === effectiveWingetId)?.version || undefined)
    : parentVersion;
  const isNonDefaultVersion = !isStoreApp && (localized || requestedVersion !== defaultVersion);
  const { data: versionManifest, isFetching: isFetchingVersionInstallers, error: versionInstallerError } = usePackageManifest(
    effectiveWingetId, requestedVersion, undefined, !isNonDefaultVersion
  );
  const manifestMatches = !!versionManifest && (!localized || versionManifest.manifest.id === effectiveWingetId) &&
    (!requestedVersion || versionManifest.manifest.version === requestedVersion) && !versionInstallerError;
  const selectedVersion = requestedVersion ?? (manifestMatches ? versionManifest.manifest.version : '');
  const effectiveInstallers = isNonDefaultVersion
    ? manifestMatches ? versionManifest.installers : []
    : installers;

  // Close locale dropdown on outside click
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (localeDropdownRef.current && !localeDropdownRef.current.contains(e.target as Node)) {
        setShowLocaleDropdown(false);
        setLocaleSearch('');
      }
    }
    if (showLocaleDropdown) {
      document.addEventListener('mousedown', handleClickOutside);
      return () => document.removeEventListener('mousedown', handleClickOutside);
    }
  }, [showLocaleDropdown]);

  // Saved defaults (#2085) only seed brand new Win32 packages. Deployed
  // configs, replaced cart items and Store apps keep their own settings.
  const { packageDefaults: savedPackageDefaults, packageDefaultsStatus, savePackageDefaults } = useUserSettings();
  const { assignmentGroupPatterns, ...savedDefaults } = savedPackageDefaults ?? {};
  const hasSavedDefaults = Object.keys(savedDefaults).length > 0;
  const mspSelectedTenant = useMspOptional()?.selectedTenant;
  const selectedTenantName = companyNameFromTenant(mspSelectedTenant?.display_name || mspSelectedTenant?.tenant_name);
  const companyNameId = useId();
  const canSeedDefaults = !isDeployed && !deployedConfig && !replaceCartItemId && !isStoreApp;
  const seedDefaults = canSeedDefaults ? savedPackageDefaults ?? null : null;
  const defaultsPending = canSeedDefaults && packageDefaultsStatus === 'loading';
  const configEditedRef = useRef(false);
  const seededDefaultsRef = useRef<PackageDefaults | null>(seedDefaults);

  // PSADT config state - pre-fill from deployed config when available
  const restoreSuppress = useRef(false);
  const [config, setConfig] = useState<PSADTConfig>(() => {
    const win32Config = deployedConfig && 'psadtConfig' in deployedConfig ? deployedConfig : null;
    if (win32Config?.psadtConfig) {
      return win32Config.psadtConfig;
    }
    return applyPackageDefaults({
      ...DEFAULT_PSADT_CONFIG,
      processesToClose: getDefaultProcessesToClose(pkg.name, installers[0]?.type || 'exe'),
    }, seedDefaults);
  });

  // Defaults that finish loading after mount apply once, unless the user has
  // already changed the config.
  useEffect(() => {
    if (!seedDefaults || seededDefaultsRef.current || configEditedRef.current) return;
    seededDefaultsRef.current = seedDefaults;
    setConfig((prev) => applyPackageDefaults(prev, seedDefaults));
  }, [seedDefaults]);

  const [defaultsStatus, setDefaultsStatus] = useState<{ kind: 'saved' | 'cleared' | 'error'; message: string } | null>(null);
  const [isDefaultsSaving, setIsDefaultsSaving] = useState(false);
  const saveCurrentAsDefaults = async (clear: boolean) => {
    if (typeof savePackageDefaults !== 'function' || isDefaultsSaving || packageDefaultsStatus !== 'loaded') return;
    setIsDefaultsSaving(true);
    setDefaultsStatus(null);
    try {
      // Saved defaults follow the user across tenants, so a name copied by
      // "Use tenant name" stays on the package. The marker lives in the config,
      // so it also holds for reopened and recovered packages.
      const configToSave = isTenantCopiedCompanyName(config)
        ? { ...config, brandingCompanyName: savedPackageDefaults?.brandingCompanyName }
        : config;
      const options = installOptionsForSave(configToSave, false);
      if (!uninstallDetectionSupported || customDetectionActive || restoreUninstallDetection) {
        options.uninstallRegistryDetection = savedPackageDefaults?.uninstallRegistryDetection;
      }
      const defaults = clear ? null : pickPackageDefaults(options);
      await savePackageDefaults(assignmentGroupPatterns ? { ...defaults, assignmentGroupPatterns } : defaults);
      setDefaultsStatus(clear
        ? { kind: 'cleared', message: 'Saved defaults cleared. New packages use the standard settings.' }
        : { kind: 'saved', message: 'Saved. New packages you configure will start with these settings.' });
    } catch (err) {
      setDefaultsStatus({ kind: 'error', message: err instanceof Error ? err.message : 'Package defaults were not saved.' });
    } finally {
      setIsDefaultsSaving(false);
    }
  };

  // Editable Intune app description (#117). Defaults to the package description;
  // left blank, it falls back to the package default at deploy time. The
  // "Source: IntuneGet.com" marker is appended later by buildIntuneAppDescription.
  const [description, setDescription] = useState<string>(
    () => stripSourceMarker(deployedConfig?.description ?? pkg.description ?? '')
  );

  const copiedAssignments = deployedConfig?.assignmentsSource === 'carryOver';
  // A background refresh must never advance the baseline of an open draft.
  const [baselineAssignments] = useState(() => deployedConfig?.assignments ?? []);
  const [assignments, setAssignments] = useState<PackageAssignment[]>(
    baselineAssignments
  );
  const [retryAssignments, setRetryAssignments] = useState<(keyof DeploymentPair)[]>([]);
  const [openingConfig] = useState(deployedConfig);
  const [retryShared, setRetryShared] = useState({ categories: false, uninstall: false });
  const settingsBaseline = pair ? openingConfig : deployedConfig;
  const deployedAllowAvailableUninstall =
    settingsBaseline && isWin32CartItem(settingsBaseline)
      ? settingsBaseline.allowAvailableUninstall
      : undefined;
  const [allowAvailableUninstall, setAllowAvailableUninstall] = useState<boolean | undefined>(
    deployedAllowAvailableUninstall
  );
  const handleAllowAvailableUninstallChange = (checked: boolean) => {
    if (checked) {
      setAllowAvailableUninstall(true);
    } else {
      setAllowAvailableUninstall(deployedAllowAvailableUninstall === true ? false : undefined);
    }
  };
  // x64 devices only (#2164): offered for x64 Win32 apps, default off. Intune cannot
  // switch it back in place, so a change is a redeploy change, never a Graph patch.
  const deployedX64Only = Boolean(deployedConfig && isWin32CartItem(deployedConfig) && deployedConfig.x64Only === true);
  const [x64Only, setX64Only] = useState<boolean>(pendingX64Only ?? deployedX64Only);
  const showX64OnlyToggle = !isStoreApp && isX64Architecture(selectedArch);
  // A same-app update keeps the restriction Intune keeps, so it stays on and cannot be removed here.
  const x64OnlyLocked = sameApp && deployedX64Only;
  const [categories, setCategories] = useState<IntuneAppCategorySelection[]>(
    deployedConfig?.categories || []
  );
  const [espProfiles, setEspProfiles] = useState<EspProfileSelection[]>(
    deployedConfig?.espProfiles || []
  );
  // Keep the baseline paired with this editor's desired state across refetches.
  const [baselineRelationships] = useState<AppRelationship[]>(
    () => (deployedConfig?.relationships || []).map(relationship => ({ ...relationship }))
  );
  const [relationships, setRelationships] = useState<AppRelationship[]>(
    () => baselineRelationships.map(relationship => ({ ...relationship }))
  );
  const [separateUpdateOnlyApp, setSeparateUpdateOnlyApp] = useState(deployedConfig?.separateUpdateOnlyApp === true);
  const [updatePolicy, setUpdatePolicy] = useState<CartUpdatePolicyValue>(
    deployedConfig?.updatePolicy
  );
  const { settings: userSettings } = useUserSettings();
  const [carryOverAssignments, setCarryOverAssignments] = useState<boolean>(
    deployedConfig?.assignmentMigration?.carryOverAssignments ??
      Boolean(userSettings.carryOverAssignments)
  );

  // UI state
  const [expandedSection, setExpandedSection] = useState<ConfigSection | null>(isStoreApp ? 'assignment' : 'detection');
  const [isAddingToCart, setIsAddingToCart] = useState(false);
  const [processesError, setProcessesError] = useState<string | null>(null);
  const [customDetectionErrors, setCustomDetectionErrors] = useState<string[]>([]);
  const [addedToCartSuccess, setAddedToCartSuccess] = useState(false);
  const [configMode, setConfigMode] = useState<'quick' | 'advanced'>('quick');

  const quickSections: ConfigSection[] = ['detection', 'assignment', 'category', 'esp', 'updates', 'dependencies'];
  const isQuickSection = (section: ConfigSection) => quickSections.includes(section);
  const visibleSections = configMode === 'quick' ? quickSections : null; // null = show all

  // Cart store
  const addItemToStore = useCartStore((state) => state.addItem);
  const updateCartItem = useCartStore((state) => state.updateItem);
  const addItem = (item: NewCartItem) => {
    if (replaceCartItemId) updateCartItem(replaceCartItemId, item);
    else addItemToStore(item);
  };
  const isInCart = useCartStore((state) => state.isInCart);

  // Settings update mutation (for deployed apps with known Intune app ID)
  const { updateSettings, isUpdating } = useUpdateAppSettings();
  const [settingsSuccess, setSettingsSuccess] = useState(false);
  const [pairedSuccess, setPairedSuccess] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const mixedSplitAssignments = !!role && !pair && !sameApp && mixesUpdateOnly(assignments);
  const invalidSplitAssignments = mixedSplitAssignments ||
    (role === 'standard' && !pair && !sameApp && assignments.some(assignment => assignment.intent === 'updateOnly'));
  const canSetAllowAvailableUninstallOnCreate =
    process.env.NEXT_PUBLIC_HOSTED_ALLOW_AVAILABLE_UNINSTALL === 'true' ||
    !process.env.NEXT_PUBLIC_SUPABASE_URL;
  const showAllowAvailableUninstallToggle =
    !isStoreApp &&
    !sameApp &&
    (canUpdateSettings || canSetAllowAvailableUninstallOnCreate);

  const { comparableAssignments, hasAssignmentChanges } = useMemo(() => {
    const comparableAssignments = withoutAssignmentGroupNames(assignments);
    const deployedAssignments = withoutAssignmentGroupNames(pair ? baselineAssignments : deployedConfig?.assignments);
    return {
      comparableAssignments,
      hasAssignmentChanges: !copiedAssignments && (!!pairDifferences?.exclusions || (!!pair && retryAssignments.length > 0) ||
        JSON.stringify(comparableAssignments) !== JSON.stringify(deployedAssignments)),
    };
  }, [assignments, copiedAssignments, deployedConfig, pair, baselineAssignments, pairDifferences?.exclusions, retryAssignments]);

  const selectedScope = resolveApplicationInstallScope(effectiveWingetId, requestedScope);
  const selectionScope = resolveApplicationInstallerSelectionScope(effectiveWingetId, selectedScope);

  const hasAllowAvailableUninstallChange = !isStoreApp && ((!!pair && retryShared.uninstall) ||
    (allowAvailableUninstall === true) !== (deployedAllowAvailableUninstall === true));
  const hasCategoryChanges = (!!pair && retryShared.categories) || JSON.stringify(categories) !== JSON.stringify(settingsBaseline?.categories || []);
  // Change detection: categorize modifications as Graph-patchable vs requires-redeploy
  const changeState = useMemo(() => {
    if (!isDeployed || !deployedConfig) {
      return { hasGraphChanges: false, hasRedeployChanges: false };
    }

    // Graph-patchable: assignments + categories
    const hasRelationshipChanges = JSON.stringify(relationships) !== JSON.stringify(baselineRelationships);
    const hasGraphChanges =
      hasAssignmentChanges ||
      hasCategoryChanges ||
      hasRelationshipChanges ||
      hasAllowAvailableUninstallChange;

    // Redeploy-required: version, architecture, scope, locale, PSADT config
    const hasVersionChange = selectedVersion !== deployedConfig.version;
    const win32Deployed = 'architecture' in deployedConfig ? deployedConfig : null;
    const hasArchChange = win32Deployed ? selectedArch !== win32Deployed.architecture : false;
    const hasScopeChange = win32Deployed ? selectedScope !== win32Deployed.installScope : false;
    const hasLocaleChange = win32Deployed ? (selectedLocale || null) !== (win32Deployed.localeCode || null) : false;
    const hasPsadtChange = win32Deployed
      ? JSON.stringify(config) !== JSON.stringify(win32Deployed.psadtConfig)
      : false;
    // Description is written into the package and applied during (re)deployment,
    // so a change to it requires a redeploy rather than a Graph settings patch.
    const deployedDescription = stripSourceMarker(deployedConfig.description ?? pkg.description ?? '');
    const hasDescriptionChange = description.trim() !== deployedDescription.trim();
    const hasX64OnlyChange = showX64OnlyToggle && !x64OnlyLocked && x64Only !== deployedX64Only;
    const hasRedeployChanges =
      hasVersionChange || hasArchChange || hasScopeChange || hasLocaleChange || hasPsadtChange || hasDescriptionChange || hasX64OnlyChange;

    return { hasGraphChanges, hasRedeployChanges };
  }, [isDeployed, deployedConfig, hasAssignmentChanges, hasCategoryChanges, hasAllowAvailableUninstallChange,
      selectedVersion, selectedArch, selectedScope, selectedLocale, config, description, pkg.description, relationships, baselineRelationships,
      showX64OnlyToggle, x64OnlyLocked, x64Only, deployedX64Only]);

  // Bind installer metadata to both architecture and scope. Some manifests
  // publish separate user and machine entries with different vendor switches
  // even when both entries download the same binary.
  const reviewedType = resolveApplicationInstallerSelectionType(effectiveWingetId, effectiveInstallers, selectedArch);
  const architectureInstallers = effectiveInstallers.filter(
    (installer) => installer.architecture === selectedArch && (!reviewedType || installer.type === reviewedType)
  );
  // The package API also serves older QA rows with a single run-labelled installer.
  const legacyInstaller = selectionScope !== selectedScope && effectiveInstallers.length === 1 &&
    architectureInstallers[0]?.scope === selectedScope ? architectureInstallers[0] : undefined;
  const selectedInstaller =
    architectureInstallers.find((installer) => installer.scope === selectionScope) ||
    architectureInstallers.find((installer) => !installer.scope) ||
    legacyInstaller ||
    (canUpdateSettings || reviewedType ? undefined : architectureInstallers[0] ||
      effectiveInstallers.find((installer) => installer.architecture === firstSelectableArchitecture(effectiveInstallers, hostedQaArchGate)));
  const uninstallCommand = config.uninstallCommand || (selectedInstaller ? generateUninstallCommand(selectedInstaller, pkg.name) : '');
  const skipSupported = supportsSkipCurrentInstall(config, selectedInstaller?.type, selectedInstaller?.nestedInstallerType, uninstallCommand);
  const scopeIsAvailable = (scope: WingetScope) =>
    resolveApplicationInstallScope(effectiveWingetId, scope) === scope &&
    (!!legacyInstaller || architectureInstallers.some((installer) => !installer.scope ||
      installer.scope === resolveApplicationInstallerSelectionScope(effectiveWingetId, scope)));
  // Customer-authored detection rules are offered only for ordinary catalog
  // Win32 installers. Curated, MSIX/APPX (including nested) and custom-source
  // items keep their generated detection.
  const customDetectionSupported =
    !isStoreApp &&
    !!selectedInstaller &&
    canUseCustomDetection({
      wingetId: effectiveWingetId,
      sourceType: deployedConfig?.sourceType ?? 'winget',
      installerType: selectedInstaller.type,
      nestedInstallerType: selectedInstaller.nestedInstallerType,
    });
  const customDetectionActive = config.customDetection === true && customDetectionSupported;
  // Keep the user's choice while an unsupported installer needs marker rules.
  const [restoreUninstallDetection, setRestoreUninstallDetection] = useState(false);
  const uninstallTarget = customDetectionSupported && selectedInstaller ? resolveUninstallDetection({
    architecture: selectedInstaller.architecture,
    wingetId: effectiveWingetId, displayName: pkg.name, installerType: selectedInstaller.type,
    nestedInstallerType: selectedInstaller.nestedInstallerType, uninstallCommand, installScope: selectedScope,
  }, config, selectedVersion, selectedInstaller) : undefined;
  const uninstallDetectionSupported = !!uninstallTarget?.rules;
  const uninstallRequested = config.uninstallRegistryDetection === true || restoreUninstallDetection;
  const uninstallDetectionActive = uninstallDetectionSupported && !customDetectionActive && uninstallRequested;
  const uninstallNotice = restoreUninstallDetection && !!selectedInstaller && !customDetectionActive && !uninstallDetectionSupported;
  const lastCustomRulesRef = useRef<DetectionRule[] | null>(null);
  useEffect(() => {
    if (customDetectionActive) lastCustomRulesRef.current = config.detectionRules;
  }, [customDetectionActive, config.detectionRules]);
  const availableArchitectures = [...new Set(effectiveInstallers.map((i) => i.architecture))];
  const archBlocked = hostedQaArchGate && !!selectedInstaller
    && !HOSTED_QA_ARCHITECTURES.has(selectedInstaller.architecture);
  const showArchitectureReason = hostedQaArchGate && availableArchitectures.includes('arm64');
  const availableVersions = localized ? (manifestMatches ? versionManifest.versions ?? [] : []) : versions.length > 0 ? versions : (pkg.versions ?? []);
  const hasMultipleVersions = availableVersions.length > 1;
  const inCart = isStoreApp
    ? isInCart(pkg.packageIdentifier || pkg.id, selectedVersion, undefined, storeInstallExperience, replaceCartItemId)
    : selectedInstaller
      ? isInCart(effectiveWingetId, selectedVersion, selectedInstaller.architecture, selectedScope, replaceCartItemId)
      : false;

  const modalRef = useFocusTrap<HTMLDivElement>();

  // Unsaved-changes guard. The baseline snapshot is captured lazily on the
  // user's first interaction inside the modal, so programmatic settling on
  // mount (scope auto-sync, locale variant resolution) never counts as dirty.
  const [showStopTracking, setShowStopTracking] = useState(false);
  const [showStartOver, setShowStartOver] = useState(false);
  const startOverButton = useRef<HTMLButtonElement>(null);
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);
  const discardReturnFocus = useRef<HTMLElement | null>(null);
  const configSnapshot = JSON.stringify({
    storeInstallExperience, selectedVersion, selectedArch, selectedScope,
    selectedLocale, config, description, assignments: comparableAssignments, separateUpdateOnlyApp, allowAvailableUninstall, x64Only, categories,
    espProfiles, relationships, updatePolicy, carryOverAssignments, updateMode,
  });
  const latestSnapshotRef = useRef(configSnapshot);
  latestSnapshotRef.current = configSnapshot;
  const baselineSnapshotRef = useRef<string | null>(null);
  const captureBaseline = () => {
    if (baselineSnapshotRef.current === null) {
      baselineSnapshotRef.current = latestSnapshotRef.current;
    }
  };
  const isDirty = baselineSnapshotRef.current !== null && baselineSnapshotRef.current !== configSnapshot;
  const requestClose = () => {
    // While the discard dialog is open, Escape belongs to the dialog (Radix
    // prevents default but the event still bubbles to the document listener).
    if (showDiscardConfirm || showStartOver || showStopTracking) return;
    if (isDirty) {
      discardReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setShowDiscardConfirm(true);
    } else {
      onClose();
    }
  };
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;

  // Escape key handler
  useEffect(() => {
    const handleEscape = (e: KeyboardEvent) => {
      // A dialog can dismiss in capture and finish rendering before this listener runs.
      if (e.key === 'Escape' && !e.defaultPrevented) requestCloseRef.current();
    };
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, []);

  // Auto-select scope based on manifest's Scope field when installer changes
  // Skip the initial mount when pre-filled from deployed config (user's previous choice takes priority)
  const skipInitialScopeSync = useRef(!!deployedConfig);
  useEffect(() => {
    if (skipInitialScopeSync.current) {
      skipInitialScopeSync.current = false;
      return;
    }
    if (selectedInstaller?.scope) {
      setSelectedScope(resolveApplicationInstallScope(effectiveWingetId, selectedInstaller.scope));
    }
  }, [selectedInstaller, effectiveWingetId]);

  // When the installer set changes (e.g. after switching to a different version),
  // only new apps can fall back to a different architecture automatically.
  useEffect(() => {
    if (
      (!canUpdateSettings || localized) && effectiveInstallers.length > 0 &&
      !effectiveInstallers.some((i) => i.architecture === selectedArch)
    ) {
      setSelectedArch(firstSelectableArchitecture(effectiveInstallers, hostedQaArchGate)!);
    }
  }, [canUpdateSettings, localized, effectiveInstallers, selectedArch, hostedQaArchGate]);

  // Generate detection rules when installer, version, locale, or marker path changes
  // Pass effectiveWingetId so locale variant packages get correct detection markers.
  // Customer-authored rules stay fixed while custom detection is on; switching it
  // off (or selecting an installer that does not support it) restores generated rules.
  useEffect(() => {
    if (!selectedInstaller || customDetectionActive) return;
    setRestoreUninstallDetection(uninstallRequested && !uninstallDetectionSupported);
    const rules = uninstallDetectionActive ? uninstallTarget.rules : generateDetectionRules(
      selectionScope !== selectedScope ? { ...selectedInstaller, scope: selectedScope } : selectedInstaller,
      pkg.name,
      effectiveWingetId,
      selectedVersion,
      config.registryMarkerPath
    );
    setConfig((prev) => {
      if (uninstallDetectionActive) return { ...prev, uninstallRegistryDetection: true, detectionRules: rules };
      if (uninstallRequested && prev.uninstallRegistryDetection) {
        const { uninstallRegistryDetection: _uninstall, customDetection: _custom, ...rest } = prev;
        return { ...rest, detectionRules: rules };
      }
      if (prev.customDetection !== true) return { ...prev, detectionRules: rules };
      const { customDetection: _customDetection, ...rest } = prev;
      return { ...rest, detectionRules: rules };
    });
  }, [selectedInstaller, pkg.name, effectiveWingetId, selectedVersion, config.registryMarkerPath, customDetectionActive, uninstallDetectionActive, selectionScope, selectedScope, uninstallDetectionSupported, uninstallRequested]);

  const setCustomDetection = (enabled: boolean) => {
    configEditedRef.current = true;
    setCustomDetectionErrors([]);
    if (enabled) {
      const rules = lastCustomRulesRef.current ?? [createEmptyDetectionRule('registry')];
      lastCustomRulesRef.current = rules;
      setConfig((prev) => ({ ...prev, customDetection: true, detectionRules: rules }));
    } else {
      lastCustomRulesRef.current = config.detectionRules;
      setConfig((prev) => {
        const { customDetection: _customDetection, ...rest } = prev;
        return rest;
      });
    }
  };

  const handleAddToCart = async () => {
    if ((!sameApp && settingsOnly) || invalidSplitAssignments || addedToCartSuccess || defaultsPending || archBlocked) return;

    // Store apps don't need an installer
    if (!isStoreApp && !selectedInstaller) return;
    // Don't add while installers for a newly-selected version are still loading,
    // otherwise the cart could capture the previous version's installer.
    if (!isStoreApp && isFetchingVersionInstallers) return;
    if (!isStoreApp && inCart) return;

    // The packaging pipeline rejects close-process entries without an
    // executable name, so block adding to cart instead of storing a config
    // that fails minutes later during packaging.
    const sanitizedProcesses = isStoreApp
      ? null
      : sanitizeProcessesToClose(config.processesToClose);
    if (sanitizedProcesses && sanitizedProcesses.invalid.length > 0) {
      setProcessesError(
        'Each process to close needs an executable name, for example chrome. Fill in the process name or remove the row.'
      );
      setExpandedSection('behavior');
      return;
    }

    if (customDetectionActive) {
      const validation = validateCustomDetectionRules(config.detectionRules);
      if (!validation.valid) {
        setCustomDetectionErrors(validation.errors);
        setExpandedSection('detection');
        return;
      }
    }

    setIsAddingToCart(true);
    try {
      if (isStoreApp) {
        // Store app: simplified cart item
        // Use enriched data from Store manifest when available
        const storeItem = createStoreCartItem(
          pkg.packageIdentifier || pkg.id,
          pkg.name,
          storeManifest?.publisher || pkg.publisher,
          selectedVersion,
          storeInstallExperience,
          {
            description: storeManifest?.description || pkg.description,
            iconPath: storeManifest?.iconUrl || pkg.iconPath,
          }
        );
        addItem({
          ...storeItem,
          assignments: assignments.length > 0 ? assignments : undefined,
          categories: categories.length > 0 ? categories : undefined,
          espProfiles: espProfiles.length > 0 ? espProfiles : undefined,
          relationships: relationships.length > 0 ? relationships : undefined,
          ...(isDeployed || startedOver ? { forceCreate: true } : {}),
        });
      } else {
        // Win32 app: full cart item with installer details
        // Build display name with locale suffix if a non-default locale is selected
        const selectedLocaleInfo = selectedLocale
          ? localeVariants.find((v) => v.localeCode === selectedLocale)
          : null;
        // Strip trailing locale tags like "(en-US)" from the base name only when replacing with a selected locale
        const displayName = selectedLocaleInfo
          ? `${cleanPackageName(pkg.name)} (${selectedLocaleInfo.localeName})`
          : pkg.name;

        addItem(withUninstallDetection({
          appSource: 'win32',
          ...(deployedConfig && isWin32CartItem(deployedConfig) && deployedConfig.sourceType === 'curated' ? {
            sourceType: 'curated' as const,
            curatedReleaseId: deployedConfig.curatedReleaseId,
          } : {}),
          wingetId: effectiveWingetId,
          displayName,
          publisher: pkg.publisher,
          description: description.trim() || pkg.description,
          version: selectedVersion,
          architecture: selectedInstaller!.architecture,
          installScope: selectedScope,
          installerType: selectedInstaller!.type,
          installerUrl: selectedInstaller!.url,
          installerSha256: selectedInstaller!.sha256,
          installerSuccessCodes: selectedInstaller!.installerSuccessCodes,
          nestedInstallerType: selectedInstaller!.nestedInstallerType,
          nestedInstallerPath: selectedInstaller!.nestedInstallerPath,
          manifestDependencies: selectedInstaller!.packageDependencies,
          installCommand: config.installCommand || generateInstallCommand(selectedInstaller!, selectedScope),
          uninstallCommand,
          psadtConfig: installOptionsForSave(sanitizedProcesses
            ? { ...config, processesToClose: sanitizedProcesses.processes }
            : config, skipSupported),
          ...(!sameApp ? { assignments: assignments.length > 0 ? assignments : undefined } : {}),
          requirementRules: buildCartItemRequirementRules(
            displayName,
            selectedInstaller!.type,
            selectedInstaller!.productCode,
            sameApp ? [] : assignments,
            selectedVersion
          ),
          ...(!sameApp ? {
            categories: categories.length > 0 ? categories : undefined,
            espProfiles: espProfiles.length > 0 ? espProfiles : undefined,
            relationships: relationships.length > 0 ? relationships : undefined,
            allowAvailableUninstall:
              canSetAllowAvailableUninstallOnCreate && typeof allowAvailableUninstall === 'boolean'
                ? allowAvailableUninstall
                : undefined,
            updatePolicy,
            separateUpdateOnlyApp: separateUpdateOnlyApp ? true : undefined,
            assignmentMigration: updatePolicy === 'auto_update' ? { carryOverAssignments, removeAssignmentsFromPreviousApp: false } : undefined,
            ...(isDeployed || startedOver ? { forceCreate: true } : {}),
            ...(startedOver ? { startOver: true as const } : {}),
          } : { updateMode: 'sameApp' as const, targetIntuneAppId: contentTarget!, forceCreate: undefined, assignments: undefined, categories: undefined, espProfiles: undefined, relationships: undefined, allowAvailableUninstall: undefined, assignmentMigration: undefined }),
          x64Only: showX64OnlyToggle && (x64OnlyLocked || x64Only) ? true : undefined,
          x64OnlyTargetLocked: showX64OnlyToggle && x64OnlyLocked ? true : undefined,
          localeCode: selectedLocale || undefined,
          iconPath: pkg.iconPath,
        }, selectedInstaller!, uninstallTarget));
      }
      setAddedToCartSuccess(true);
      onAddedToCart?.();
      setTimeout(() => onClose(), 1200);
    } finally {
      setIsAddingToCart(false);
    }
  };

  const handleUpdateSettings = async () => {
    if (!intuneAppId || invalidSplitAssignments) return;
    setSettingsError(null);
    setSettingsSuccess(false);
    try {
      const result = await updateSettings({
        pair,
        retryAssignments: pair && retryAssignments.length ? retryAssignments : undefined,
        baselineAssignments: pair ? baselineAssignments : undefined,
        intuneAppId,
        wingetId: exactDeployment ? pkg.id : effectiveWingetId,
        assignments: hasAssignmentChanges ? assignments : undefined,
        categories: hasCategoryChanges ? categories : undefined,
        relationships: JSON.stringify(relationships) !== JSON.stringify(baselineRelationships) ? relationships : undefined,
        baselineRelationships,
        allowAvailableUninstall: hasAllowAvailableUninstallChange ? allowAvailableUninstall === true : undefined,
      });
      if (pair) {
        setRetryShared({ categories: false, uninstall: false });
        setRetryAssignments([]);
      }
      setPairedSuccess(!!pair && !result?.standard?.unchanged && !result?.companion?.unchanged);
      setSettingsSuccess(true);
      setTimeout(() => onClose(), 1200);
    } catch (err) {
      if (pair && !(err instanceof Error && 'nothingWritten' in err)) {
        setRetryShared({ categories: hasCategoryChanges, uninstall: hasAllowAvailableUninstallChange });
        if (err instanceof Error && 'retryAssignments' in err && Array.isArray(err.retryAssignments)) {
          setRetryAssignments(err.retryAssignments);
        }
      }
      setSettingsError(err instanceof Error ? err.message : 'Failed to update settings');
    }
  };

  const updateConfig = (updates: Partial<PSADTConfig>) => {
    configEditedRef.current = true;
    setConfig((prev) => ({ ...prev, ...updates }));
  };

  const addProcess = () => {
    configEditedRef.current = true;
    setConfig((prev) => ({
      ...prev,
      processesToClose: [
        ...prev.processesToClose,
        { name: '', description: '' },
      ],
    }));
  };

  const removeProcess = (index: number) => {
    configEditedRef.current = true;
    setProcessesError(null);
    setConfig((prev) => ({
      ...prev,
      processesToClose: prev.processesToClose.filter((_, i) => i !== index),
    }));
  };

  const updateProcess = (index: number, updates: Partial<ProcessToClose>) => {
    configEditedRef.current = true;
    setProcessesError(null);
    setConfig((prev) => ({
      ...prev,
      processesToClose: prev.processesToClose.map((p, i) =>
        i === index ? { ...p, ...updates } : p
      ),
    }));
  };

  // Post-install / post-uninstall command list editors (#118)
  const addCommand = (key: 'postInstallCommands' | 'postUninstallCommands') => {
    configEditedRef.current = true;
    setConfig((prev) => ({ ...prev, [key]: [...(prev[key] || []), ''] }));
  };

  const updateCommand = (
    key: 'postInstallCommands' | 'postUninstallCommands',
    index: number,
    value: string
  ) => {
    configEditedRef.current = true;
    setConfig((prev) => ({
      ...prev,
      [key]: (prev[key] || []).map((c, i) => (i === index ? value : c)),
    }));
  };

  const removeCommand = (
    key: 'postInstallCommands' | 'postUninstallCommands',
    index: number
  ) => {
    configEditedRef.current = true;
    setConfig((prev) => ({
      ...prev,
      [key]: (prev[key] || []).filter((_, i) => i !== index),
    }));
  };

  const toggleSection = (section: ConfigSection) => {
    setExpandedSection(expandedSection === section ? null : section);
  };

  return (
    <div className="fixed inset-0 z-50 overflow-hidden" role="dialog" aria-modal="true" aria-labelledby="package-config-title">
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={requestClose} aria-hidden="true" />

      {/* Modal */}
      <div
        ref={modalRef}
        className="absolute right-0 top-0 bottom-0 w-full max-w-2xl bg-bg-surface border-l border-overlay/10 shadow-2xl overflow-hidden flex flex-col"
        onClickCapture={captureBaseline}
        onChangeCapture={captureBaseline}
        onPointerDownCapture={captureBaseline}
        onKeyDownCapture={captureBaseline}
      >
        {/* Header */}
        <div className="flex-shrink-0 bg-bg-surface/95 backdrop-blur-sm border-b border-overlay/10 px-6 py-4">
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-start gap-4">
              <AppIcon
                packageId={pkg.id}
                packageName={pkg.name}
                iconPath={storeManifest?.iconUrl || pkg.iconPath}
                size="lg"
                className="border-accent-cyan/30"
              />
              <div>
                <h2 id="package-config-title" className="text-xl font-bold text-text-primary">{cleanPackageName(pkg.name)}</h2>
                <p className="text-text-muted text-sm">{storeManifest?.publisher || pkg.publisher}</p>
                <p className="text-text-muted text-xs font-mono mt-1">{pkg.id}</p>
              </div>
            </div>
            <button onClick={requestClose} aria-label="Close configuration" className="text-text-muted hover:text-text-primary transition-colors">
              <X className="w-6 h-6" />
            </button>
          </div>
        </div>

        {role && !pair && onRetryPair && (
          <div role="alert" className="flex-shrink-0 px-6 py-3 text-status-warning">
            <T>Could not load the other part of this split app.</T>
            {!isDirty && !isUpdating && !settingsSuccess && (
              <button type="button" className="ml-2 text-accent-cyan" onClick={onRetryPair}><T>Retry</T></button>
            )}
          </div>
        )}
        {configurationRefreshNotice && <div className="flex-shrink-0 px-6 py-3">{configurationRefreshNotice}</div>}

        {/* Content */}
        <div className="flex-1 overflow-y-auto">
          <div className="p-6 space-y-6">
            {startedOver && (
              <div className="rounded-lg border border-accent-cyan/20 bg-accent-cyan/10 p-3 text-sm">
                <p className="font-medium text-accent-cyan"><T>Starting over</T></p>
                <p><T>Deploying creates a new app in Intune. Close without adding it to keep using your saved settings.</T></p>
              </div>
            )}
            {/* Edit mode banner for deployed apps */}
            {isDeployed && (
              <div className="flex items-start gap-3 p-3 bg-accent-cyan/10 border border-accent-cyan/20 rounded-lg">
                <RefreshCw className="w-5 h-5 text-accent-cyan flex-shrink-0 mt-0.5" />
                <div className="text-sm">
                  <p className="text-accent-cyan font-medium">Editing deployed configuration</p>
                  <div className="flex flex-wrap gap-x-4">
                    {onStartOver && (
                      <button
                        ref={startOverButton}
                        type="button"
                        disabled={isUpdating || isAddingToCart || settingsSuccess || addedToCartSuccess}
                        onClick={() => setShowStartOver(true)}
                        className="my-2 rounded text-accent-cyan underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-accent-cyan disabled:opacity-50"
                      >
                        {isStoreApp ? <T>Start over</T> : <T>Start over with my defaults</T>}
                      </button>
                    )}
                    {onStopTracking && !replaceCartItemId && !startedOver && (
                      <StopTracking wingetId={pkg.id} latestJobId={latestJobId ?? null}
                        intuneAppId={intuneAppId} count={trackedAppCount ?? 0} split={!!pair || !!role}
                        disabled={isUpdating || isAddingToCart || settingsSuccess || addedToCartSuccess}
                        open={showStopTracking} setOpen={open => {
                          setShowStopTracking(open);
                          onStopTrackingOpenChange?.(open);
                        }} onSuccess={onStopTracking} />
                    )}
                  </div>
                  {pair && !sameApp && <p><T>Update Only assignments go to the Update Only app. Other included targets go to the standard app. Excluded groups apply to both apps unless an app includes that group or has no targets. Category and uninstall setting changes apply to both. Relationships apply only to the app you opened.</T></p>}
                  {pair && !sameApp && pairDifferences?.exclusions && (
                    <p><T>These apps have different excluded groups. Remove any exclusion you no longer want first. Select Update Settings to apply the listed exclusions to both apps where possible.</T></p>
                  )}
                  {pair && !sameApp && pairDifferences?.categories && (
                    <p><T>These apps have different categories. Changing categories replaces both lists.</T></p>
                  )}
                  {pair && !sameApp && pairDifferences?.uninstall && (
                    <p><T>These apps have different uninstall settings.</T></p>
                  )}
                  {pair && !sameApp && (pairDifferences?.categories || pairDifferences?.uninstall) && (
                    <p>{role === 'companion'
                      ? <T>To copy a setting shown here, reopen the standard app and change that setting to match.</T>
                      : <T>To copy a setting shown here, reopen the Update Only app and change that setting to match.</T>}</p>
                  )}
                  {(!pair || sameApp) && role === 'standard' && <p><T>Standard app. Changes apply only to this app.</T></p>}
                  {(!pair || sameApp) && role === 'companion' && <p><T>Update only app. Changes apply only to this app.</T></p>}
                  {role && !canReplaceContent && <p><T>Only settings can be changed here, so use the Updates page to update this split app.</T></p>}
                  <p className="text-accent-cyan/70 mt-1">
                    {!canUpdateSettings
                      ? 'Changes will be applied as a new deployment.'
                      : !changeState.hasGraphChanges && !changeState.hasRedeployChanges
                      ? 'No changes detected. Previous settings have been pre-filled.'
                      : changeState.hasGraphChanges && !changeState.hasRedeployChanges
                      ? 'Assignment and category changes can be applied instantly with Update Settings.'
                      : !changeState.hasGraphChanges && changeState.hasRedeployChanges
                      ? 'Package configuration changes require a redeployment.'
                      : 'Assignment/category changes can be applied instantly. Package configuration changes also detected -- those require a separate redeployment.'}
                    {!canUpdateSettings && deployedConfig ? ' Previous settings have been pre-filled.' : !canUpdateSettings ? ' Using default settings (no previous config found).' : ''}
                  </p>
                </div>
              </div>
            )}

            {/* Microsoft Store badge */}
            {isStoreApp && (
              <div className="flex items-center gap-2 px-3 py-2 bg-violet-500/10 border border-violet-500/20 rounded-lg">
                <Store className="w-4 h-4 text-violet-400" />
                <span className="text-sm font-medium text-violet-300">Microsoft Store App</span>
                <span className="text-xs text-violet-400/70 ml-auto font-mono">{pkg.packageIdentifier || pkg.id}</span>
              </div>
            )}

            {/* Store App: Install Experience */}
            {isStoreApp && (
              <div>
                <label className="block text-sm font-medium text-text-muted mb-2">Install Experience</label>
                <div className="flex gap-2">
                  {(['user', 'system'] as const).map((exp) => (
                    <button
                      key={exp}
                      onClick={() => setStoreInstallExperience(exp)}
                      className={cn(
                        'flex-1 px-4 py-2.5 rounded-lg border text-sm font-medium transition-colors',
                        storeInstallExperience === exp
                          ? 'bg-accent-cyan border-accent-cyan text-white'
                          : 'bg-bg-elevated border-overlay/15 text-text-primary hover:border-overlay/20'
                      )}
                    >
                      {exp === 'user' ? 'Per-User (Recommended)' : 'Per-System'}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Store App: Enriched metadata from Store APIs */}
            {isStoreApp && storeManifest && (
              <div className="space-y-3">
                {/* Description */}
                {storeManifest.description && storeManifest.description !== pkg.description && (
                  <div>
                    <label className="block text-sm font-medium text-text-muted mb-1">Description</label>
                    <p className="text-sm text-text-secondary leading-relaxed">{storeManifest.description}</p>
                  </div>
                )}

                {/* PackageFamilyName */}
                {storeManifest.packageFamilyName && (
                  <div>
                    <label className="block text-sm font-medium text-text-muted mb-1">Package Family Name</label>
                    <div className="px-3 py-2 bg-bg-elevated border border-overlay/10 rounded-lg">
                      <code className="text-xs text-text-secondary font-mono break-all">{storeManifest.packageFamilyName}</code>
                    </div>
                  </div>
                )}

                {/* Supported Architectures */}
                {storeManifest.architectures.length > 0 && (
                  <div>
                    <label className="block text-sm font-medium text-text-muted mb-1">Supported Architectures</label>
                    <div className="flex flex-wrap gap-1.5">
                      {storeManifest.architectures.map((arch) => (
                        <span
                          key={arch}
                          className="inline-flex items-center px-2.5 py-1 rounded-md bg-bg-elevated border border-overlay/10 text-xs font-medium text-text-secondary"
                        >
                          {arch}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Win32 App: Version & Architecture Selection */}
            {!isStoreApp && (<>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {/* Version */}
              <div>
                <label className="block text-sm font-medium text-text-muted mb-2">Version</label>
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => hasMultipleVersions && setShowVersions(!showVersions)}
                    disabled={!hasMultipleVersions}
                    className={cn(
                      'w-full flex items-center justify-between px-4 py-2.5 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary transition-colors text-sm',
                      hasMultipleVersions ? 'hover:border-overlay/20 cursor-pointer' : 'cursor-default'
                    )}
                  >
                    <span>v{selectedVersion}</span>
                    {isFetchingVersionInstallers ? (
                      <Loader2 className="w-4 h-4 animate-spin text-text-muted" />
                    ) : hasMultipleVersions ? (
                      <ChevronDown className={cn('w-4 h-4 transition-transform', showVersions && 'rotate-180')} />
                    ) : null}
                  </button>
                  {showVersions && hasMultipleVersions && (
                    <div className="absolute z-10 w-full mt-1 bg-bg-elevated border border-overlay/15 rounded-lg shadow-xl max-h-48 overflow-y-auto">
                      {availableVersions.slice(0, 50).map((version) => (
                        <button
                          type="button"
                          key={version}
                          onClick={() => {
                            if (localized) setLocaleVersion({ id: effectiveWingetId, version });
                            else setParentVersion(version);
                            setShowVersions(false);
                          }}
                          className={cn(
                            'w-full px-4 py-2 text-left text-sm hover:bg-overlay/15 transition-colors',
                            version === selectedVersion ? 'text-accent-cyan bg-accent-cyan/10' : 'text-text-primary'
                          )}
                        >
                          v{version}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Architecture */}
              <div>
                <label className="block text-sm font-medium text-text-muted mb-2">Architecture</label>
                <div className="flex flex-wrap gap-2">
                  {(['x64', 'x86', 'arm64'] as WingetArchitecture[]).map((arch) => {
                    const available = availableArchitectures.includes(arch)
                      && (!hostedQaArchGate || HOSTED_QA_ARCHITECTURES.has(arch));
                    return (
                      <button
                        key={arch}
                        onClick={() => available && setSelectedArch(arch)}
                        disabled={!available}
                        className={cn(
                          'flex-1 px-3 py-2.5 rounded-lg border text-sm font-medium transition-colors',
                          selectedArch === arch
                            ? 'bg-accent-cyan border-accent-cyan text-white'
                            : available
                            ? 'bg-bg-elevated border-overlay/15 text-text-primary hover:border-overlay/20'
                            : 'bg-bg-elevated/50 border-overlay/[0.07] text-text-muted cursor-not-allowed'
                        )}
                      >
                        {arch}
                      </button>
                    );
                  })}
                </div>
                {canUpdateSettings && effectiveInstallers.length > 0 && !selectedInstaller && (
                  <p className="mt-2 text-sm text-status-warning" role="status"><T>This version has no installer for the selected architecture and install scope. Choose a compatible combination before deploying.</T></p>
                )}
                {showArchitectureReason && (
                  <p className="mt-2 text-sm text-text-muted" role="status">{HOSTED_QA_ARCH_REASON}</p>
                )}
                {archBlocked && selectedInstaller?.architecture !== 'arm64' && (
                  <p className="mt-2 text-sm text-text-muted" role="status">
                    Hosted testing runs on x64 and x86 only, so {selectedInstaller?.architecture} builds cannot be deployed yet.
                  </p>
                )}
                {showX64OnlyToggle && (
                  <div className="mt-3">
                    <ToggleOption
                      label="Only install on x64 devices"
                      description={x64OnlyLocked
                        ? 'This app is already limited to x64 devices. Removing that needs a new app.'
                        : 'Do not offer this app to ARM64 devices that run x64 apps through emulation. Intune cannot switch this back in place for an existing app, so undoing it later needs a new app.'}
                      checked={x64OnlyLocked || x64Only}
                      onChange={setX64Only}
                      disabled={x64OnlyLocked}
                    />
                    <p className="mt-2 text-sm text-text-muted" data-testid="x64-only-auto-update-note">
                      Automatic updates do not keep this restriction yet.
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* Language Selector - only shown when locale variants exist */}
            {!pkg.isLocaleVariant && localeVariants.length > 0 && (
              <div>
                <label className="block text-sm font-medium text-text-muted mb-2">
                  <Globe className="w-3.5 h-3.5 inline-block mr-1.5 -mt-0.5" />
                  Language
                </label>
                <div className="relative" ref={localeDropdownRef}>
                  <button
                    onClick={() => {
                      setShowLocaleDropdown(!showLocaleDropdown);
                      setLocaleSearch('');
                    }}
                    aria-haspopup="listbox"
                    aria-expanded={showLocaleDropdown}
                    className="w-full flex items-center justify-between px-4 py-2.5 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary hover:border-overlay/20 transition-colors text-sm"
                  >
                    <span className="flex items-center gap-2">
                      {selectedLocale ? (
                        <>
                          <span>{countryCodeToFlag(
                            localeVariants.find((v) => v.localeCode === selectedLocale)?.countryFlag || ''
                          )}</span>
                          <span>
                            {localeVariants.find((v) => v.localeCode === selectedLocale)?.localeName || selectedLocale}
                          </span>
                        </>
                      ) : (
                        <>
                          <span>{countryCodeToFlag('US')}</span>
                          <span>English (US) - Default</span>
                        </>
                      )}
                    </span>
                    <ChevronDown className={cn('w-4 h-4 transition-transform', showLocaleDropdown && 'rotate-180')} />
                  </button>

                  {showLocaleDropdown && (
                    <div className="absolute z-20 w-full mt-1 bg-bg-elevated border border-overlay/15 rounded-lg shadow-xl max-h-64 overflow-hidden flex flex-col">
                      {/* Search input for large variant lists */}
                      {localeVariants.length > 10 && (
                        <div className="p-2 border-b border-overlay/10">
                          <div className="relative">
                            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-text-muted" />
                            <input
                              type="text"
                              placeholder="Search languages..."
                              value={localeSearch}
                              onChange={(e) => setLocaleSearch(e.target.value)}
                              className="w-full pl-8 pr-3 py-1.5 bg-bg-primary border border-overlay/10 rounded text-sm text-text-primary placeholder:text-text-muted focus:outline-none focus:border-accent-cyan/40"
                              autoFocus
                            />
                          </div>
                        </div>
                      )}

                      <div className="overflow-y-auto">
                        {/* Default (English/base package) option */}
                        <button
                          onClick={() => {
                            setSelectedLocale(null);
                            setShowLocaleDropdown(false);
                            setLocaleSearch('');
                          }}
                          className={cn(
                            'w-full px-4 py-2 text-left text-sm hover:bg-overlay/15 transition-colors flex items-center gap-2',
                            !selectedLocale ? 'text-accent-cyan bg-accent-cyan/10' : 'text-text-primary'
                          )}
                        >
                          <span>{countryCodeToFlag('US')}</span>
                          <span>English (US) - Default</span>
                        </button>

                        {/* Locale variant options */}
                        {localeVariants
                          .filter((v) => {
                            if (!localeSearch) return true;
                            const search = localeSearch.toLowerCase();
                            return (
                              v.localeName.toLowerCase().includes(search) ||
                              v.localeCode.toLowerCase().includes(search)
                            );
                          })
                          .map((variant) => (
                            <button
                              key={variant.localeCode}
                              onClick={() => {
                                setSelectedLocale(variant.localeCode);
                                setShowLocaleDropdown(false);
                                setLocaleSearch('');
                              }}
                              className={cn(
                                'w-full px-4 py-2 text-left text-sm hover:bg-overlay/15 transition-colors flex items-center gap-2',
                                selectedLocale === variant.localeCode
                                  ? 'text-accent-cyan bg-accent-cyan/10'
                                  : 'text-text-primary'
                              )}
                            >
                              <span>{countryCodeToFlag(variant.countryFlag)}</span>
                              <span>{variant.localeName}</span>
                              <span className="text-text-muted text-xs ml-auto">{variant.localeCode}</span>
                            </button>
                          ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Install Scope */}
            <div>
              <label className="block text-sm font-medium text-text-muted mb-2">Install Scope</label>
              <div className="flex gap-2">
                {(['machine', 'user'] as WingetScope[]).map((scope) => {
                  const isRecommended = scope === resolveApplicationInstallScope(effectiveWingetId, selectedInstaller?.scope);
                  const label = scope === 'machine' ? 'Per-Machine' : 'Per-User';
                  const isAvailable = scopeIsAvailable(scope);

                  return (
                    <button
                      key={scope}
                      onClick={() => setSelectedScope(scope)}
                      disabled={!isAvailable}
                      className={cn(
                        'flex-1 px-4 py-2.5 rounded-lg border text-sm font-medium transition-colors',
                        !isAvailable && 'cursor-not-allowed opacity-45',
                        selectedScope === scope
                          ? 'bg-accent-cyan border-accent-cyan text-white'
                          : 'bg-bg-elevated border-overlay/15 text-text-primary hover:border-overlay/20'
                      )}
                    >
                      {isRecommended ? `${label} (Recommended)` : label}
                    </button>
                  );
                })}
              </div>
            </div>
            </>)}

            <div className="border-t border-overlay/10 pt-6">
              {!isStoreApp && <div className="flex items-center justify-between mb-4">
                <h3 className="text-lg font-semibold text-text-primary flex items-center gap-2">
                  <Settings className="w-5 h-5 text-accent-cyan" />
                  Deployment Configuration
                </h3>
                <ConfigModeSwitch configMode={configMode} setConfigMode={setConfigMode} />
              </div>}

              {!isStoreApp && configMode === 'advanced' && typeof savePackageDefaults === 'function' && (
                <div className="rounded-lg border border-overlay/10 bg-bg-elevated px-3 py-2 text-xs text-text-secondary">
                  <p>
                    Save install behavior, deferral, restart, disk space, uninstall registry detection, install title and company name for new packages. These personal defaults apply across the tenants you select. Commands, custom detection rules, processes and images are never saved. Packages already in your cart keep their settings.
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <button type="button" disabled={isDefaultsSaving || packageDefaultsStatus !== 'loaded'} onClick={() => void saveCurrentAsDefaults(false)} className="rounded-md border border-overlay/15 px-2 py-1 text-text-primary hover:bg-overlay/5 disabled:opacity-50">
                      {isDefaultsSaving ? 'Saving defaults...' : 'Save as my defaults'}
                    </button>
                    {hasSavedDefaults && (
                      <button type="button" disabled={isDefaultsSaving || packageDefaultsStatus !== 'loaded'} onClick={() => void saveCurrentAsDefaults(true)} className="rounded-md px-2 py-1 text-text-muted hover:text-text-primary disabled:opacity-50">
                        Clear saved defaults
                      </button>
                    )}
                    {defaultsStatus && (
                      <span role={defaultsStatus.kind === 'error' ? 'alert' : 'status'} className={defaultsStatus.kind === 'error' ? 'text-red-400' : 'text-text-muted'}>
                        {defaultsStatus.message}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {/* Installation Behavior (advanced only, win32 only) */}
              {!isStoreApp && (visibleSections === null || visibleSections.includes('behavior')) && <ConfigSection
                title="Installation Behavior"
                icon={<Settings className="w-4 h-4" />}
                expanded={expandedSection === 'behavior'}
                onToggle={() => toggleSection('behavior')}
              >
                <div className="space-y-4">
                  {/* Deploy Mode */}
                  <div>
                    <label className="block text-sm font-medium text-text-secondary mb-2">
                      Deploy mode
                    </label>
                    <select
                      value={config.deployMode || 'Silent'}
                      onChange={(e) => updateConfig({ deployMode: e.target.value as DeployMode })}
                      className="w-full px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm"
                    >
                      <option value="Silent">Silent - No UI popups (recommended)</option>
                      <option value="NonInteractive">Non-Interactive - Show progress only</option>
                      <option value="Auto">Auto-detect (PSADT default)</option>
                    </select>
                    <p className="text-xs text-text-muted mt-1">
                      Controls whether PSADT shows dialogs during installation. Silent is recommended for Intune.
                    </p>
                  </div>

                  {/* Remove Existing Install Toggle */}
                  <ToggleOption
                    label="Remove existing installation first"
                    description="Uninstalls any detected existing installation of this application before installing. Use when upgrades fail because a previous version is present."
                    checked={config.removeExistingInstall || false}
                    onChange={(checked) => updateConfig({ removeExistingInstall: checked })}
                  />

                  {skipSupported && <SkipCurrentInstall config={config} onChange={updateConfig} />}

                  {/* Verify Install Toggle */}
                  <ToggleOption
                    label="Verify installation before marking as installed"
                    description="After the installer finishes, checks Add/Remove Programs for the application and fails the deployment if it is not found. Prevents false success from installers that exit without installing."
                    checked={config.verifyInstall || false}
                    onChange={(checked) => updateConfig({ verifyInstall: checked })}
                  />

                  {/* Processes to Close */}
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <label className="block text-sm font-medium text-text-secondary">
                        Processes to close before install
                      </label>
                      <button
                        onClick={addProcess}
                        className="text-accent-cyan hover:text-accent-cyan-dim text-sm flex items-center gap-1"
                      >
                        <Plus className="w-4 h-4" />
                        Add
                      </button>
                    </div>
                    <div className="space-y-2">
                      {config.processesToClose.length === 0 ? (
                        <p className="text-text-muted text-sm italic">No processes configured</p>
                      ) : (
                        config.processesToClose.map((process, index) => (
                          <div key={index} className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                            <input
                              type="text"
                              value={process.name}
                              onChange={(e) => updateProcess(index, { name: e.target.value })}
                              placeholder="Process name (e.g., chrome)"
                              className={cn(
                                'flex-1 px-3 py-2 bg-bg-elevated border rounded-lg text-text-primary text-sm',
                                processesError && !process.name.trim() && process.description.trim()
                                  ? 'border-red-500/60'
                                  : 'border-overlay/15'
                              )}
                            />
                            <input
                              type="text"
                              value={process.description}
                              onChange={(e) => updateProcess(index, { description: e.target.value })}
                              placeholder="Display name"
                              className="flex-1 px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm"
                            />
                            <button
                              onClick={() => removeProcess(index)}
                              className="text-text-muted hover:text-red-400 transition-colors"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        ))
                      )}
                      {processesError && (
                        <p className="text-red-400 text-sm">{processesError}</p>
                      )}
                    </div>
                  </div>

                  {/* Show Close Prompt Toggle */}
                  <div className="space-y-3">
                    <ToggleOption
                      label="Show close prompt to users"
                      description="When enabled, users see a countdown dialog if the app is running"
                      checked={config.showClosePrompt || false}
                      onChange={(checked) => updateConfig({ showClosePrompt: checked })}
                    />

                    {/* Countdown Duration - only show when close prompt is enabled */}
                    {config.showClosePrompt && (
                      <div className="ml-6 border-l-2 border-overlay/15 pl-4">
                        <label className="block text-sm font-medium text-text-secondary mb-2">
                          Countdown duration (seconds)
                        </label>
                        <div className="flex items-center gap-3">
                          <input
                            type="range"
                            min="10"
                            max="300"
                            step="10"
                            value={config.closeCountdown || 60}
                            onChange={(e) => updateConfig({ closeCountdown: parseInt(e.target.value) })}
                            className="flex-1"
                          />
                          <span className="text-text-primary text-sm font-mono w-12 text-right">
                            {config.closeCountdown || 60}s
                          </span>
                        </div>
                      </div>
                    )}

                    {/* Block Execution Toggle */}
                    <ToggleOption
                      label="Block execution during install"
                      description="Prevent users from launching the application during installation"
                      checked={config.blockExecution || false}
                      onChange={(checked) => updateConfig({ blockExecution: checked })}
                    />

                    {/* Prompt to Save Toggle */}
                    <ToggleOption
                      label="Prompt to save documents"
                      description="Ask users to save their work before closing applications"
                      checked={config.promptToSave || false}
                      onChange={(checked) => updateConfig({ promptToSave: checked })}
                    />

                    {/* Persist Prompt Toggle */}
                    <ToggleOption
                      label="Persist prompt until answered"
                      description="Make the dialog reappear if user closes it without responding"
                      checked={config.persistPrompt || false}
                      onChange={(checked) => updateConfig({ persistPrompt: checked })}
                    />

                    {/* Minimize Windows Toggle */}
                    <ToggleOption
                      label="Minimize other windows"
                      description="Minimize all other windows when showing the installation dialog"
                      checked={config.minimizeWindows || false}
                      onChange={(checked) => updateConfig({ minimizeWindows: checked })}
                    />
                  </div>

                  {/* Window Location */}
                  <div>
                    <label className="block text-sm font-medium text-text-secondary mb-2">
                      Dialog position
                    </label>
                    <select
                      value={config.windowLocation || 'Default'}
                      onChange={(e) => updateConfig({ windowLocation: e.target.value as DialogPosition })}
                      className="w-full px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm"
                    >
                      <option value="Default">Default</option>
                      <option value="Center">Center</option>
                      <option value="Top">Top</option>
                      <option value="Bottom">Bottom</option>
                      <option value="TopLeft">Top Left</option>
                      <option value="TopRight">Top Right</option>
                      <option value="BottomLeft">Bottom Left</option>
                      <option value="BottomRight">Bottom Right</option>
                    </select>
                  </div>

                  {(!settingsOnly || sameApp) && (
                    <RestartOptions config={config} restoreSuppress={restoreSuppress} onChange={next => {
                      configEditedRef.current = true;
                      setConfig(next);
                    }} />
                  )}
                </div>
              </ConfigSection>}

              {/* Deferral Settings (advanced only, win32 only) */}
              {!isStoreApp && (visibleSections === null || visibleSections.includes('deferral')) && <ConfigSection
                title="Deferral Settings"
                icon={<Clock className="w-4 h-4" />}
                expanded={expandedSection === 'deferral'}
                onToggle={() => toggleSection('deferral')}
              >
                <div className="space-y-4">
                  {/* Allow Deferral Toggle */}
                  <ToggleOption
                    label="Allow users to defer installation"
                    description="Let users postpone the installation to a later time"
                    checked={config.allowDefer}
                    onChange={(checked) => updateConfig({ allowDefer: checked })}
                  />

                  {config.allowDefer && (
                    <div className="ml-6 border-l-2 border-overlay/15 pl-4 space-y-4">
                      {/* Maximum Deferrals */}
                      <div>
                        <label className="block text-sm font-medium text-text-secondary mb-2">
                          Maximum deferrals allowed
                        </label>
                        <input
                          type="number"
                          min="1"
                          max="99"
                          value={config.deferTimes || 3}
                          onChange={(e) => updateConfig({ deferTimes: parseInt(e.target.value) || 3 })}
                          className="w-24 px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm"
                        />
                      </div>

                      {/* Deferral Days */}
                      <div>
                        <label className="block text-sm font-medium text-text-secondary mb-2">
                          Deferral days limit (optional)
                        </label>
                        <input
                          type="number"
                          min="1"
                          max="365"
                          value={config.deferDays || ''}
                          onChange={(e) => updateConfig({ deferDays: e.target.value ? parseInt(e.target.value) : undefined })}
                          placeholder="No limit"
                          className="w-24 px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm"
                        />
                        <p className="text-text-muted text-xs mt-1">Number of days user can defer from first prompt</p>
                      </div>

                      {/* Deferral Deadline */}
                      <div>
                        <label className="block text-sm font-medium text-text-secondary mb-2">
                          Deferral deadline (optional)
                        </label>
                        <input
                          type="date"
                          value={config.deferDeadline || ''}
                          onChange={(e) => updateConfig({ deferDeadline: e.target.value || undefined })}
                          className="px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm"
                        />
                        <p className="text-text-muted text-xs mt-1">After this date, users cannot defer</p>
                      </div>

                      {/* Force Close Countdown */}
                      <div>
                        <label className="block text-sm font-medium text-text-secondary mb-2">
                          Force close countdown (optional)
                        </label>
                        <div className="flex items-center gap-3">
                          <input
                            type="number"
                            min="0"
                            max="3600"
                            value={config.forceCloseProcessesCountdown || ''}
                            onChange={(e) => updateConfig({ forceCloseProcessesCountdown: e.target.value ? parseInt(e.target.value) : undefined })}
                            placeholder="Not set"
                            className="w-24 px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm"
                          />
                          <span className="text-text-muted text-sm">seconds</span>
                        </div>
                        <p className="text-text-muted text-xs mt-1">Forces countdown regardless of deferral settings</p>
                      </div>
                    </div>
                  )}
                </div>
              </ConfigSection>}

              {/* Progress & Notifications (advanced only, win32 only) */}
              {!isStoreApp && (visibleSections === null || visibleSections.includes('progress')) && <ConfigSection
                title="Progress & Notifications"
                icon={<Bell className="w-4 h-4" />}
                expanded={expandedSection === 'progress'}
                onToggle={() => toggleSection('progress')}
              >
                <div className="space-y-4">
                  {/* Progress Dialog */}
                  <ToggleOption
                    label="Show progress dialog"
                    description="Display a progress window during installation"
                    checked={config.progressDialog?.enabled || false}
                    onChange={(checked) => updateConfig({
                      progressDialog: { ...config.progressDialog, enabled: checked }
                    })}
                  />

                  {config.progressDialog?.enabled && (
                    <div className="ml-6 border-l-2 border-overlay/15 pl-4 space-y-4">
                      <div>
                        <label className="block text-sm font-medium text-text-secondary mb-2">
                          Status message (optional)
                        </label>
                        <input
                          type="text"
                          value={config.progressDialog?.statusMessage || ''}
                          onChange={(e) => updateConfig({
                            progressDialog: { ...config.progressDialog, enabled: true, statusMessage: e.target.value || undefined }
                          })}
                          placeholder="Installing application..."
                          className="w-full px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm"
                        />
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-text-secondary mb-2">
                          Window position
                        </label>
                        <select
                          value={config.progressDialog?.windowLocation || 'Default'}
                          onChange={(e) => updateConfig({
                            progressDialog: { ...config.progressDialog, enabled: true, windowLocation: e.target.value as DialogPosition }
                          })}
                          className="w-full px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm"
                        >
                          <option value="Default">Default</option>
                          <option value="Center">Center</option>
                          <option value="BottomRight">Bottom Right</option>
                        </select>
                      </div>
                    </div>
                  )}

                  {/* Balloon Tips Section */}
                  <div className="border-t border-overlay/15 pt-4 mt-4">
                    <div className="flex items-center justify-between mb-3">
                      <label className="block text-sm font-medium text-text-secondary">
                        Balloon notifications
                      </label>
                      <button
                        onClick={() => {
                          const newTip: BalloonTipConfig = {
                            enabled: true,
                            timing: 'start',
                            title: 'Installation',
                            text: 'Installation in progress...',
                            icon: 'Info',
                            displayTime: 10000,
                          };
                          updateConfig({
                            balloonTips: [...(config.balloonTips || []), newTip]
                          });
                        }}
                        className="text-accent-cyan hover:text-accent-cyan-dim text-sm flex items-center gap-1"
                      >
                        <Plus className="w-4 h-4" />
                        Add
                      </button>
                    </div>
                    {(!config.balloonTips || config.balloonTips.length === 0) ? (
                      <p className="text-text-muted text-sm italic">No balloon notifications configured</p>
                    ) : (
                      <div className="space-y-3">
                        {config.balloonTips.map((tip, index) => (
                          <div key={index} className="bg-bg-elevated/50 rounded-lg p-3 space-y-2">
                            <div className="flex items-center justify-between">
                              <span className="text-sm font-medium text-text-primary">Notification {index + 1}</span>
                              <button
                                onClick={() => {
                                  const newTips = config.balloonTips.filter((_, i) => i !== index);
                                  updateConfig({ balloonTips: newTips });
                                }}
                                className="text-text-muted hover:text-red-400 transition-colors"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <select
                                value={tip.timing}
                                onChange={(e) => {
                                  const newTips = [...config.balloonTips];
                                  newTips[index] = { ...tip, timing: e.target.value as 'start' | 'end' };
                                  updateConfig({ balloonTips: newTips });
                                }}
                                className="px-2 py-1.5 bg-bg-elevated border border-overlay/15 rounded text-text-primary text-sm"
                              >
                                <option value="start">At start</option>
                                <option value="end">At end</option>
                              </select>
                              <select
                                value={tip.icon}
                                onChange={(e) => {
                                  const newTips = [...config.balloonTips];
                                  newTips[index] = { ...tip, icon: e.target.value as BalloonIcon };
                                  updateConfig({ balloonTips: newTips });
                                }}
                                className="px-2 py-1.5 bg-bg-elevated border border-overlay/15 rounded text-text-primary text-sm"
                              >
                                <option value="Info">Info</option>
                                <option value="Warning">Warning</option>
                                <option value="Error">Error</option>
                                <option value="None">None</option>
                              </select>
                            </div>
                            <input
                              type="text"
                              value={tip.title}
                              onChange={(e) => {
                                const newTips = [...config.balloonTips];
                                newTips[index] = { ...tip, title: e.target.value };
                                updateConfig({ balloonTips: newTips });
                              }}
                              placeholder="Title"
                              className="w-full px-2 py-1.5 bg-bg-elevated border border-overlay/15 rounded text-text-primary text-sm"
                            />
                            <input
                              type="text"
                              value={tip.text}
                              onChange={(e) => {
                                const newTips = [...config.balloonTips];
                                newTips[index] = { ...tip, text: e.target.value };
                                updateConfig({ balloonTips: newTips });
                              }}
                              placeholder="Message text"
                              className="w-full px-2 py-1.5 bg-bg-elevated border border-overlay/15 rounded text-text-primary text-sm"
                            />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </ConfigSection>}

              {/* Custom Prompts (advanced only, win32 only) */}
              {!isStoreApp && (visibleSections === null || visibleSections.includes('prompts')) && <ConfigSection
                title="Custom Prompts"
                icon={<MessageSquare className="w-4 h-4" />}
                expanded={expandedSection === 'prompts'}
                onToggle={() => toggleSection('prompts')}
              >
                <div className="space-y-4">
                  <div className="flex items-center justify-between mb-2">
                    <p className="text-text-muted text-sm">Add custom dialog prompts at specific points during installation.</p>
                    <button
                      onClick={() => {
                        const newPrompt: CustomPrompt = {
                          enabled: true,
                          timing: 'pre-install',
                          title: 'Installation Notice',
                          message: 'Please read the following information before proceeding.',
                          icon: 'Information',
                          buttonRightText: 'Continue',
                          timeout: 0,
                          persistPrompt: false,
                        };
                        updateConfig({
                          customPrompts: [...(config.customPrompts || []), newPrompt]
                        });
                      }}
                      className="text-accent-cyan hover:text-accent-cyan-dim text-sm flex items-center gap-1"
                    >
                      <Plus className="w-4 h-4" />
                      Add Prompt
                    </button>
                  </div>

                  {(!config.customPrompts || config.customPrompts.length === 0) ? (
                    <p className="text-text-muted text-sm italic">No custom prompts configured</p>
                  ) : (
                    <div className="space-y-4">
                      {config.customPrompts.map((prompt, index) => (
                        <div key={index} className="bg-bg-elevated/50 rounded-lg p-4 space-y-3">
                          <div className="flex items-center justify-between">
                            <span className="text-sm font-medium text-text-primary">Prompt {index + 1}</span>
                            <div className="flex items-center gap-2">
                              <ToggleOption
                                label=""
                                description=""
                                checked={prompt.enabled}
                                onChange={(checked) => {
                                  const newPrompts = [...config.customPrompts];
                                  newPrompts[index] = { ...prompt, enabled: checked };
                                  updateConfig({ customPrompts: newPrompts });
                                }}
                              />
                              <button
                                onClick={() => {
                                  const newPrompts = config.customPrompts.filter((_, i) => i !== index);
                                  updateConfig({ customPrompts: newPrompts });
                                }}
                                className="text-text-muted hover:text-red-400 transition-colors"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </div>
                          </div>
                          <div className="grid grid-cols-2 gap-3">
                            <div>
                              <label className="block text-xs text-text-muted mb-1">Timing</label>
                              <select
                                value={prompt.timing}
                                onChange={(e) => {
                                  const newPrompts = [...config.customPrompts];
                                  newPrompts[index] = { ...prompt, timing: e.target.value as CustomPrompt['timing'] };
                                  updateConfig({ customPrompts: newPrompts });
                                }}
                                className="w-full px-2 py-1.5 bg-bg-elevated border border-overlay/15 rounded text-text-primary text-sm"
                              >
                                <option value="pre-install">Before Install</option>
                                <option value="post-install">After Install</option>
                                <option value="pre-uninstall">Before Uninstall</option>
                                <option value="post-uninstall">After Uninstall</option>
                              </select>
                            </div>
                            <div>
                              <label className="block text-xs text-text-muted mb-1">Icon</label>
                              <select
                                value={prompt.icon}
                                onChange={(e) => {
                                  const newPrompts = [...config.customPrompts];
                                  newPrompts[index] = { ...prompt, icon: e.target.value as DialogIcon };
                                  updateConfig({ customPrompts: newPrompts });
                                }}
                                className="w-full px-2 py-1.5 bg-bg-elevated border border-overlay/15 rounded text-text-primary text-sm"
                              >
                                <option value="None">None</option>
                                <option value="Information">Information</option>
                                <option value="Warning">Warning</option>
                                <option value="Error">Error</option>
                                <option value="Question">Question</option>
                              </select>
                            </div>
                          </div>
                          <div>
                            <label className="block text-xs text-text-muted mb-1">Title</label>
                            <input
                              type="text"
                              value={prompt.title}
                              onChange={(e) => {
                                const newPrompts = [...config.customPrompts];
                                newPrompts[index] = { ...prompt, title: e.target.value };
                                updateConfig({ customPrompts: newPrompts });
                              }}
                              placeholder="Dialog title"
                              className="w-full px-2 py-1.5 bg-bg-elevated border border-overlay/15 rounded text-text-primary text-sm"
                            />
                          </div>
                          <div>
                            <label className="block text-xs text-text-muted mb-1">Message</label>
                            <textarea
                              value={prompt.message}
                              onChange={(e) => {
                                const newPrompts = [...config.customPrompts];
                                newPrompts[index] = { ...prompt, message: e.target.value };
                                updateConfig({ customPrompts: newPrompts });
                              }}
                              placeholder="Dialog message"
                              rows={2}
                              className="w-full px-2 py-1.5 bg-bg-elevated border border-overlay/15 rounded text-text-primary text-sm resize-none"
                            />
                          </div>
                          <div className="grid grid-cols-3 gap-2">
                            <div>
                              <label className="block text-xs text-text-muted mb-1">Left Button</label>
                              <input
                                type="text"
                                value={prompt.buttonLeftText || ''}
                                onChange={(e) => {
                                  const newPrompts = [...config.customPrompts];
                                  newPrompts[index] = { ...prompt, buttonLeftText: e.target.value || undefined };
                                  updateConfig({ customPrompts: newPrompts });
                                }}
                                placeholder="Optional"
                                className="w-full px-2 py-1.5 bg-bg-elevated border border-overlay/15 rounded text-text-primary text-sm"
                              />
                            </div>
                            <div>
                              <label className="block text-xs text-text-muted mb-1">Middle Button</label>
                              <input
                                type="text"
                                value={prompt.buttonMiddleText || ''}
                                onChange={(e) => {
                                  const newPrompts = [...config.customPrompts];
                                  newPrompts[index] = { ...prompt, buttonMiddleText: e.target.value || undefined };
                                  updateConfig({ customPrompts: newPrompts });
                                }}
                                placeholder="Optional"
                                className="w-full px-2 py-1.5 bg-bg-elevated border border-overlay/15 rounded text-text-primary text-sm"
                              />
                            </div>
                            <div>
                              <label className="block text-xs text-text-muted mb-1">Right Button</label>
                              <input
                                type="text"
                                value={prompt.buttonRightText || ''}
                                onChange={(e) => {
                                  const newPrompts = [...config.customPrompts];
                                  newPrompts[index] = { ...prompt, buttonRightText: e.target.value || undefined };
                                  updateConfig({ customPrompts: newPrompts });
                                }}
                                placeholder="Continue"
                                className="w-full px-2 py-1.5 bg-bg-elevated border border-overlay/15 rounded text-text-primary text-sm"
                              />
                            </div>
                          </div>
                          <div className="grid grid-cols-2 gap-3">
                            <div>
                              <label className="block text-xs text-text-muted mb-1">Timeout (seconds)</label>
                              <input
                                type="number"
                                min="0"
                                value={prompt.timeout || 0}
                                onChange={(e) => {
                                  const newPrompts = [...config.customPrompts];
                                  newPrompts[index] = { ...prompt, timeout: parseInt(e.target.value) || 0 };
                                  updateConfig({ customPrompts: newPrompts });
                                }}
                                className="w-full px-2 py-1.5 bg-bg-elevated border border-overlay/15 rounded text-text-primary text-sm"
                              />
                            </div>
                            <div className="flex items-end pb-1">
                              <ToggleOption
                                label="Persist"
                                description=""
                                checked={prompt.persistPrompt || false}
                                onChange={(checked) => {
                                  const newPrompts = [...config.customPrompts];
                                  newPrompts[index] = { ...prompt, persistPrompt: checked };
                                  updateConfig({ customPrompts: newPrompts });
                                }}
                              />
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </ConfigSection>}

              {/* Restart Prompt (advanced only, win32 only) */}
              {!isStoreApp && (visibleSections === null || visibleSections.includes('restart')) && <ConfigSection
                title="Restart Prompt"
                icon={<RefreshCw className="w-4 h-4" />}
                expanded={expandedSection === 'restart'}
                onToggle={() => toggleSection('restart')}
              >
                <div className="space-y-4">
                  <ToggleOption
                    label="Show restart prompt after installation"
                    description={restartPromptHelp}
                    checked={config.restartPrompt?.enabled || false}
                    onChange={(checked) => updateConfig({
                      restartPrompt: { ...config.restartPrompt, enabled: checked, countdownSeconds: config.restartPrompt?.countdownSeconds || 600, countdownNoHideSeconds: config.restartPrompt?.countdownNoHideSeconds || 60 }
                    })}
                  />

                  {config.restartPrompt?.enabled && (
                    <div className="ml-6 border-l-2 border-overlay/15 pl-4 space-y-4">
                      <div>
                        <label className="block text-sm font-medium text-text-secondary mb-2">
                          Countdown duration (seconds)
                        </label>
                        <div className="flex items-center gap-3">
                          <input
                            type="range"
                            min="60"
                            max="3600"
                            step="60"
                            value={config.restartPrompt?.countdownSeconds || 600}
                            onChange={(e) => updateConfig({
                              restartPrompt: { ...config.restartPrompt, enabled: true, countdownSeconds: parseInt(e.target.value), countdownNoHideSeconds: config.restartPrompt?.countdownNoHideSeconds || 60 }
                            })}
                            className="flex-1"
                          />
                          <span className="text-text-primary text-sm font-mono w-16 text-right">
                            {config.restartPrompt?.countdownSeconds || 600}s
                          </span>
                        </div>
                        <p className="text-text-muted text-xs mt-1">Total time before automatic restart</p>
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-text-secondary mb-2">
                          No-hide countdown (seconds)
                        </label>
                        <div className="flex items-center gap-3">
                          <input
                            type="range"
                            min="10"
                            max="300"
                            step="10"
                            value={config.restartPrompt?.countdownNoHideSeconds || 60}
                            onChange={(e) => updateConfig({
                              restartPrompt: { ...config.restartPrompt, enabled: true, countdownSeconds: config.restartPrompt?.countdownSeconds || 600, countdownNoHideSeconds: parseInt(e.target.value) }
                            })}
                            className="flex-1"
                          />
                          <span className="text-text-primary text-sm font-mono w-16 text-right">
                            {config.restartPrompt?.countdownNoHideSeconds || 60}s
                          </span>
                        </div>
                        <p className="text-text-muted text-xs mt-1">Time before restart when user cannot dismiss the dialog</p>
                      </div>
                    </div>
                  )}
                </div>
              </ConfigSection>}

              {/* Disk Space Check (advanced only, win32 only) */}
              {!isStoreApp && (visibleSections === null || visibleSections.includes('diskspace')) && <ConfigSection
                title="Disk Space Check"
                icon={<HardDrive className="w-4 h-4" />}
                expanded={expandedSection === 'diskspace'}
                onToggle={() => toggleSection('diskspace')}
              >
                <div className="space-y-4">
                  <ToggleOption
                    label="Check disk space before installation"
                    description="Verify sufficient disk space is available before proceeding"
                    checked={config.checkDiskSpace || false}
                    onChange={(checked) => updateConfig({ checkDiskSpace: checked })}
                  />

                  {config.checkDiskSpace && (
                    <div className="ml-6 border-l-2 border-overlay/15 pl-4">
                      <label className="block text-sm font-medium text-text-secondary mb-2">
                        Required disk space (MB)
                      </label>
                      <div className="flex items-center gap-3">
                        <input
                          type="number"
                          min="1"
                          max="100000"
                          value={config.requiredDiskSpace || ''}
                          onChange={(e) => updateConfig({ requiredDiskSpace: e.target.value ? parseInt(e.target.value) : undefined })}
                          placeholder="Auto-detect"
                          className="w-32 px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm"
                        />
                        <span className="text-text-muted text-sm">MB</span>
                      </div>
                      <p className="text-text-muted text-xs mt-1">Leave empty to auto-detect from installer size</p>
                    </div>
                  )}
                </div>
              </ConfigSection>}

              {/* Detection Rules (quick + advanced, win32 only) */}
              {!isStoreApp && (visibleSections === null || visibleSections.includes('detection')) && <ConfigSection
                title="Detection Rules"
                icon={<FileCode className="w-4 h-4" />}
                expanded={expandedSection === 'detection'}
                onToggle={() => toggleSection('detection')}
              >
                <DetectionSettings
                  config={config}
                  customDetectionSupported={customDetectionSupported}
                  customDetectionActive={customDetectionActive}
                  uninstallDetectionSupported={uninstallDetectionSupported}
                  uninstallDetectionActive={uninstallDetectionActive}
                  uninstallNotice={uninstallNotice}
                  customDetectionErrors={customDetectionErrors}
                  setCustomDetection={setCustomDetection}
                  onMarkerChange={(registryMarkerPath) => updateConfig({ registryMarkerPath })}
                  onUninstallChange={(enabled) => {
                    configEditedRef.current = true;
                    setRestoreUninstallDetection(false);
                    setConfig(({ uninstallRegistryDetection: _previous, ...rest }) =>
                      enabled ? { ...rest, uninstallRegistryDetection: true } : rest);
                  }}
                  onRulesChange={(detectionRules) => {
                    setCustomDetectionErrors([]);
                    lastCustomRulesRef.current = detectionRules;
                    updateConfig({ detectionRules });
                  }}
                />
              </ConfigSection>}

              {/* Assignment Configuration (quick + advanced, all app types) */}
              {!sameApp && (isStoreApp || visibleSections === null || visibleSections.includes('assignment')) && <ConfigSection
                title="Assignment Configuration"
                icon={<Target className="w-4 h-4" />}
                expanded={expandedSection === 'assignment'}
                onToggle={() => toggleSection('assignment')}
              >
                {copiedAssignments ? (
                  <p className="text-sm text-text-secondary"><T>This update was set to copy assignments from the previous version. IntuneGet does not know the current list. Change assignments in the Intune portal.</T></p>
                ) : <AssignmentConfig
                  assignments={assignments}
                  onChange={setAssignments}
                  supportsAutoUpdateSuperseded={!isStoreApp}
                  separateUpdateOnlyApp={!!pair || separateUpdateOnlyApp}
                  onSeparateUpdateOnlyAppChange={!isStoreApp && !role ? setSeparateUpdateOnlyApp : undefined}
                />}
                {showAllowAvailableUninstallToggle && (
                  <div className="mt-4 pt-4 border-t border-overlay/10">
                    <ToggleOption
                      label="Allow available uninstall"
                      description="Allow users to uninstall this Win32 app from Company Portal when assigned as Available. Applies to the entire app and is preserved across auto-updates."
                      checked={allowAvailableUninstall === true}
                      onChange={handleAllowAvailableUninstallChange}
                    />
                  </div>
                )}
              </ConfigSection>}

              {/* Category Configuration (quick + advanced, all app types) */}
              {!sameApp && (isStoreApp || visibleSections === null || visibleSections.includes('category')) && <ConfigSection
                title="Category Configuration"
                icon={<FolderTree className="w-4 h-4" />}
                expanded={expandedSection === 'category'}
                onToggle={() => toggleSection('category')}
              >
                <CategoryConfig
                  categories={categories}
                  onChange={setCategories}
                />
              </ConfigSection>}

              {/* ESP Configuration (quick + advanced, all app types) */}
              {!sameApp && (isStoreApp || visibleSections === null || visibleSections.includes('esp')) && <ConfigSection
                title="Enrollment Status Page"
                icon={<Shield className="w-4 h-4" />}
                expanded={expandedSection === 'esp'}
                onToggle={() => toggleSection('esp')}
              >
                {canUpdateSettings ? (
                  <p className="text-sm text-text-secondary"><T>Change Enrollment Status Page profiles on the Deployments page. Update Settings cannot change them.</T>{!settingsOnly && <T> Redeploy uses the saved profiles.</T>}</p>
                ) : (
                  <EspProfileSelector
                    espProfiles={espProfiles}
                    onChange={setEspProfiles}
                    mode="pre-deploy"
                    hasRequiredAssignment={assignments.some((a) => a.intent === 'required')}
                  />
                )}
              </ConfigSection>}

              {/* App Updates (quick + advanced, win32 only) */}
              {!sameApp && !isStoreApp && (visibleSections === null || visibleSections.includes('updates')) && <ConfigSection
                title="App Updates"
                icon={<ArrowUpCircle className="w-4 h-4" />}
                expanded={expandedSection === 'updates'}
                onToggle={() => toggleSection('updates')}
              >
                <div className="space-y-3">
                  <p className="text-sm text-text-secondary">
                    Choose how IntuneGet handles future versions of this app.
                  </p>
                  <CartUpdatePolicyPicker
                    value={updatePolicy}
                    onChange={setUpdatePolicy}
                    carryOverAssignments={carryOverAssignments}
                    onCarryOverAssignmentsChange={setCarryOverAssignments}
                  />
                </div>
              </ConfigSection>}

              {/* Dependencies & Supersedence (quick + advanced, win32 only) */}
              {!sameApp && !isStoreApp && (visibleSections === null || visibleSections.includes('dependencies')) && <ConfigSection
                title="Dependencies & Supersedence"
                icon={<Link2 className="w-4 h-4" />}
                expanded={expandedSection === 'dependencies'}
                onToggle={() => toggleSection('dependencies')}
              >
                <DependencyConfig
                  relationships={relationships}
                  onChange={setRelationships}
                  manifestDependencies={selectedInstaller?.packageDependencies}
                />
              </ConfigSection>}

              {/* Teaser for quick mode (win32 only) */}
              {!isStoreApp && configMode === 'quick' && (
                <button
                  onClick={() => setConfigMode('advanced')}
                  className="w-full py-3 px-4 rounded-lg border border-dashed border-overlay/15 text-sm text-text-secondary hover:text-text-primary hover:border-overlay/25 transition-colors text-center"
                >
                  7 more configuration sections available
                </button>
              )}

              {/* Branding (advanced only, win32 only) */}
              {!isStoreApp && (visibleSections === null || visibleSections.includes('branding')) && <ConfigSection
                title="Branding"
                icon={<Palette className="w-4 h-4" />}
                expanded={expandedSection === 'branding'}
                onToggle={() => toggleSection('branding')}
              >
                <div className="space-y-4">
                  <InstallTitleFields config={config} onChange={next => {
                    configEditedRef.current = true;
                    setConfig(next);
                  }} />
                  <div>
                    <label htmlFor={companyNameId} className="block text-sm font-medium text-text-secondary mb-2">
                      Company name
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        id={companyNameId}
                        type="text"
                        maxLength={128}
                        value={config.brandingCompanyName || ''}
                        onChange={(e) => updateConfig({ brandingCompanyName: e.target.value, brandingCompanyNameFromTenant: undefined })}
                        placeholder="PSAppDeployToolkit (default)"
                        className="w-full px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm"
                      />
                      {selectedTenantName && (
                        <button
                          type="button"
                          onClick={() => {
                            updateConfig({
                              brandingCompanyName: selectedTenantName,
                              brandingCompanyNameFromTenant: selectedTenantName,
                            });
                          }}
                          title={`Copy "${selectedTenantName}" into the company name`}
                          className="shrink-0 px-3 py-2 rounded-lg border border-overlay/15 text-sm text-text-secondary hover:text-text-primary hover:border-overlay/25 transition-colors"
                        >
                          Use tenant name
                        </button>
                      )}
                    </div>
                    {isTenantCopiedCompanyName(config) && (
                      <p className="mt-1 text-xs text-text-muted">
                        Tenant names stay on this package only and are not saved as your defaults.
                      </p>
                    )}
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-text-secondary mb-2">
                      Welcome dialog title (optional)
                    </label>
                    <input
                      type="text"
                      value={config.brandingWelcomeTitle || ''}
                      onChange={(e) => updateConfig({ brandingWelcomeTitle: e.target.value || undefined })}
                      placeholder={`${pkg.name} Installation`}
                      className="w-full px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-text-secondary mb-2">
                      Welcome dialog custom message
                    </label>
                    <textarea
                      value={config.brandingWelcomeMessage || ''}
                      onChange={(e) => updateConfig({ brandingWelcomeMessage: e.target.value || undefined })}
                      rows={3}
                      placeholder="Optional message for the installation welcome prompt"
                      className="w-full px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-text-secondary mb-2">
                      Fluent accent color
                    </label>
                    <input
                      type="text"
                      value={config.brandingAccentColor || ''}
                      onChange={(e) => updateConfig({ brandingAccentColor: e.target.value || undefined })}
                      placeholder="0xFF0078D7 or #0078D7"
                      className="w-full px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm font-mono"
                    />
                    <p className="text-text-muted text-xs mt-1">
                      Supports hex values like 0xFF0078D7 or standard color names.
                    </p>
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-text-secondary mb-2">
                      Logo path / URL
                    </label>
                    <input
                      type="text"
                      value={config.brandingLogoPath || ''}
                      onChange={(e) => updateConfig({ brandingLogoPath: e.target.value || undefined })}
                      placeholder="Leave empty to keep default logo"
                      className="w-full px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-text-secondary mb-2">
                      Dark mode logo path / URL
                    </label>
                    <input
                      type="text"
                      value={config.brandingLogoDarkPath || ''}
                      onChange={(e) => updateConfig({ brandingLogoDarkPath: e.target.value || undefined })}
                      placeholder="Optional dark mode logo"
                      className="w-full px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-text-secondary mb-2">
                      Banner path / URL
                    </label>
                    <input
                      type="text"
                      value={config.brandingBannerPath || ''}
                      onChange={(e) => updateConfig({ brandingBannerPath: e.target.value || undefined })}
                      placeholder="Optional classic UI banner"
                      className="w-full px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm"
                    />
                  </div>
                </div>
              </ConfigSection>}

              {/* Advanced (advanced only, win32 only) */}
              {!isStoreApp && (visibleSections === null || visibleSections.includes('advanced')) && <ConfigSection
                title="Advanced Options"
                icon={<Terminal className="w-4 h-4" />}
                expanded={expandedSection === 'advanced'}
                onToggle={() => toggleSection('advanced')}
              >
                <div className="space-y-4">
                  {/* Custom Description */}
                  <div>
                    <label className="block text-sm font-medium text-text-secondary mb-2">
                      Description override
                    </label>
                    <textarea
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      rows={3}
                      placeholder={pkg.description || 'Description shown in Intune and Company Portal'}
                      className="w-full px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm resize-y"
                    />
                    <p className="text-text-muted text-xs mt-1">
                      Shown in Intune and the Company Portal. Leave empty to use the default description.
                    </p>
                  </div>

                  {/* Custom Install Command */}
                  <div>
                    <label className="block text-sm font-medium text-text-secondary mb-2">
                      Install command override
                    </label>
                    <input
                      type="text"
                      value={config.installCommand || ''}
                      onChange={(e) => updateConfig({ installCommand: e.target.value || undefined })}
                      placeholder={selectedInstaller ? generateInstallCommand(selectedInstaller, selectedScope) : ''}
                      className="w-full px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm font-mono"
                    />
                    <p className="text-text-muted text-xs mt-1">Leave empty to use auto-generated command</p>
                  </div>

                  {/* Custom Uninstall Command */}
                  <div>
                    <label className="block text-sm font-medium text-text-secondary mb-2">
                      Uninstall command override
                    </label>
                    <input
                      type="text"
                      value={config.uninstallCommand || ''}
                      onChange={(e) => updateConfig({ uninstallCommand: e.target.value || undefined })}
                      placeholder={selectedInstaller ? generateUninstallCommand(selectedInstaller, pkg.name) : ''}
                      className="w-full px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm font-mono"
                    />
                  </div>

                  <PowerShellHooksConfig config={config} onChange={updateConfig} />

                  {/* Post-install commands (#118) */}
                  <div>
                    <label className="block text-sm font-medium text-text-secondary mb-2">
                      Post-install commands
                    </label>
                    <div className="space-y-2">
                      {(config.postInstallCommands || []).map((cmd, index) => (
                        <div key={index} className="flex items-center gap-2">
                          <input
                            type="text"
                            value={cmd}
                            onChange={(e) => updateCommand('postInstallCommands', index, e.target.value)}
                            placeholder={'e.g. powershell.exe -NoProfile -Command "Remove-Item \'$env:Public\\Desktop\\App.lnk\' -Force"'}
                            className="flex-1 px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm font-mono"
                          />
                          <button
                            type="button"
                            onClick={() => removeCommand('postInstallCommands', index)}
                            className="flex-shrink-0 text-text-muted hover:text-red-400 transition-colors p-1"
                            aria-label="Remove command"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      ))}
                      <button
                        type="button"
                        onClick={() => addCommand('postInstallCommands')}
                        className="flex items-center gap-1.5 text-xs font-medium text-accent-cyan hover:text-accent-cyan/80 transition-colors"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Add command
                      </button>
                    </div>
                    <p className="text-text-muted text-xs mt-1">
                      Run after the app installs (in order), e.g. to remove a desktop shortcut. Each runs via cmd.exe; a failure fails the deployment.
                    </p>
                  </div>

                  {/* Post-uninstall commands (#118) */}
                  <div>
                    <label className="block text-sm font-medium text-text-secondary mb-2">
                      Post-uninstall commands
                    </label>
                    <div className="space-y-2">
                      {(config.postUninstallCommands || []).map((cmd, index) => (
                        <div key={index} className="flex items-center gap-2">
                          <input
                            type="text"
                            value={cmd}
                            onChange={(e) => updateCommand('postUninstallCommands', index, e.target.value)}
                            placeholder={'e.g. cmd.exe /c rmdir /s /q "C:\\ProgramData\\App"'}
                            className="flex-1 px-3 py-2 bg-bg-elevated border border-overlay/15 rounded-lg text-text-primary text-sm font-mono"
                          />
                          <button
                            type="button"
                            onClick={() => removeCommand('postUninstallCommands', index)}
                            className="flex-shrink-0 text-text-muted hover:text-red-400 transition-colors p-1"
                            aria-label="Remove command"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      ))}
                      <button
                        type="button"
                        onClick={() => addCommand('postUninstallCommands')}
                        className="flex items-center gap-1.5 text-xs font-medium text-accent-cyan hover:text-accent-cyan/80 transition-colors"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Add command
                      </button>
                    </div>
                    <p className="text-text-muted text-xs mt-1">
                      Run after the app uninstalls (in order), e.g. to clean up leftover files.
                    </p>
                  </div>
                </div>
              </ConfigSection>}

            </div>
          </div>
        </div>

        {versionInstallerError && isNonDefaultVersion && (
          <p role="alert" className="px-6 py-3 text-sm text-status-error">
            {versionInstallerError.message}
          </p>
        )}
        {(canReplaceContent || retainedSameApp) && <fieldset className="px-4 py-3 space-y-2 border-t border-overlay/10">
          <legend className="text-sm font-medium">Deployment method</legend>
          {(role || exactDeployment) && <label className="block text-sm"><input type="radio" name="content-update-mode" value="settings" checked={!sameApp && settingsOnly} onChange={() => setUpdateMode('settings')} /> <T>Update settings</T></label>}
          {!role && <label className="block text-sm"><input disabled={retainedSameApp} type="radio" name="content-update-mode" value="create" checked={!sameApp && !settingsOnly} onChange={() => setUpdateMode('create')} /> Create a new app</label>}
          <label className="block text-sm"><input type="radio" name="content-update-mode" value="sameApp" checked={sameApp} onChange={() => setUpdateMode('sameApp')} /> Update this app's content</label>
          {sameApp && <div className="text-xs text-text-secondary space-y-2">
            <ExistingAppRestartNote />
            <p>IntuneGet replaces the installer content of this app and keeps its app ID, assignments, categories, dependencies and supersedence. Change these with Update Settings.</p>
            <p>The app name, version, publisher, description, notes, icon, file name, setup path, install and uninstall commands, architecture, install behavior, return codes, detection and requirement rules, MSI information and minimum Windows version are rewritten from this package. Changes made to those fields directly in Intune will be overwritten.</p>
          </div>}
        </fieldset>}
        {/* Footer */}
        <div className="flex-shrink-0 border-t border-overlay/10 p-4 bg-bg-surface/95 space-y-2">
          {copiedAssignments && !sameApp && !settingsOnly && (
            <p className="text-sm text-text-secondary"><T>The new app will not include assignments from the previous version. Add any assignments you need in the cart before deploying.</T></p>
          )}
          {settingsSuccess && (
            <div className="flex items-center gap-2 p-2 bg-green-500/10 border border-green-500/20 rounded-lg text-sm text-green-400">
              <Check className="w-4 h-4" />
              {pairedSuccess ? <T>Settings saved for the standard and Update Only apps.</T> : 'Settings updated successfully'}
            </div>
          )}
          {settingsError && (
            <div className="flex items-center gap-2 p-2 bg-red-500/10 border border-red-500/20 rounded-lg text-sm text-red-400">
              <X className="w-4 h-4" />
              {settingsError}
            </div>
          )}
          {canUpdateSettings && !sameApp ? (
            <div className="space-y-2">
              {invalidSplitAssignments && (
                <p role="alert" className="text-sm text-status-error">
                  {role === 'standard'
                    ? <T>On this part of the split app, you can only edit standard assignments.</T>
                    : <T>On this part of the split app, you can only edit Update Only assignments.</T>}
                  {canOpenOther && <> {role === 'standard'
                    ? <T>Open the Update Only entry in Deployments when available.</T>
                    : <T>Open the standard entry in Deployments when available.</T>}</>}
                </p>
              )}
              {!changeState.hasGraphChanges && !settingsSuccess && !isUpdating && (
                <p className="text-text-muted text-xs text-center">
                  No assignment or category changes to apply
                </p>
              )}
              <div className="flex gap-3">
                <Button
                  onClick={handleUpdateSettings}
                  disabled={invalidSplitAssignments || isUpdating || settingsSuccess || !changeState.hasGraphChanges}
                  className={cn(
                    'flex-1 py-5 text-base font-medium',
                    !changeState.hasGraphChanges && !settingsSuccess
                      ? 'bg-accent-cyan/50 text-white/60 cursor-not-allowed'
                      : 'bg-accent-cyan hover:bg-accent-cyan-dim text-white'
                  )}
                >
                  {isUpdating ? (
                    <>
                      <Loader2 className="w-5 h-5 mr-2 animate-spin" />
                      Updating...
                    </>
                  ) : settingsSuccess ? (
                    <>
                      <Check className="w-5 h-5 mr-2" />
                      Updated
                    </>
                  ) : (
                    <>
                      <Settings className="w-5 h-5 mr-2" />
                      Update Settings
                    </>
                  )}
                </Button>
                {!settingsOnly && <Button
                  onClick={handleAddToCart}
                  disabled={invalidSplitAssignments || defaultsPending || archBlocked || (!isStoreApp && (!selectedInstaller || isFetchingVersionInstallers)) || inCart || isAddingToCart || addedToCartSuccess}
                  variant="outline"
                  className={cn(
                    'py-5 text-base font-medium',
                    inCart || addedToCartSuccess
                      ? 'border-green-500/20 text-green-400 hover:bg-green-600/10'
                      : 'border-overlay/15 text-text-primary hover:bg-overlay/10'
                  )}
                >
                  {isAddingToCart ? (
                    <Loader2 className="w-5 h-5 animate-spin" />
                  ) : inCart || addedToCartSuccess ? (
                    <Check className="w-5 h-5" />
                  ) : (
                    <>
                      <RefreshCw className="w-5 h-5 mr-2" />
                      Redeploy
                    </>
                  )}
                </Button>}
              </div>
            </div>
          ) : (
            <Button
              onClick={handleAddToCart}
              disabled={defaultsPending || archBlocked || (!isStoreApp && (!selectedInstaller || isFetchingVersionInstallers)) || inCart || isAddingToCart || addedToCartSuccess}
              className={cn(
                'w-full py-5 text-base font-medium',
                inCart || addedToCartSuccess
                  ? 'bg-green-600/10 text-green-400 hover:bg-green-600/10 cursor-default'
                  : 'bg-accent-cyan hover:bg-accent-cyan-dim text-white'
              )}
            >
              {isAddingToCart ? (
                <>
                  <Loader2 className="w-5 h-5 mr-2 animate-spin" />
                  Adding...
                </>
              ) : inCart || addedToCartSuccess ? (
                <Check className="w-5 h-5" />
              ) : sameApp ? (
                <>Update Content</>
              ) : isDeployed ? (
                <>
                  <RefreshCw className="w-5 h-5 mr-2" />
                  Add to Selection (Redeploy)
                </>
              ) : (
                <>
                  <Plus className="w-5 h-5 mr-2" />
                  {replaceCartItemId ? 'Update Selection' : 'Add to Selection'}
                </>
              )}
            </Button>
          )}
        </div>
      </div>

      {/* Start over confirmation */}
      <AlertDialog open={showStartOver} onOpenChange={setShowStartOver}>
        <AlertDialogContent
          className="max-h-[90dvh] overflow-y-auto"
          onCloseAutoFocus={event => {
            event.preventDefault();
            startOverButton.current?.focus();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle><T>Start over with this app?</T></AlertDialogTitle>
            <AlertDialogDescription>
              <T>Your saved settings will not be loaded, and unsaved changes here are discarded. The app in Intune stays as it is, including its assignments. Deploying creates a new app in Intune.</T>
              {!isStoreApp && <> <T>After that, IntuneGet uses the new app and the update choice you make here for future updates.</T></>}
              {(pair || role) && <> <T>The standard app and the Update Only app both stay in Intune, but IntuneGet will no longer update them.</T></>}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel type="button"><T>Keep editing</T></AlertDialogCancel>
            <AlertDialogAction type="button" onClick={() => {
              setShowStartOver(false);
              onStartOver?.();
            }}><T>Start over</T></AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Discard unsaved changes confirmation */}
      <AlertDialog open={showDiscardConfirm} onOpenChange={setShowDiscardConfirm}>
        <AlertDialogContent onCloseAutoFocus={event => {
          const target = discardReturnFocus.current;
          if (target && modalRef.current?.contains(target)) {
            event.preventDefault();
            target.focus();
          }
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard configuration changes?</AlertDialogTitle>
            <AlertDialogDescription>
              You have unsaved changes to this package configuration. Closing now will discard them.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep Editing</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setShowDiscardConfirm(false);
                onClose();
              }}
            >
              Discard Changes
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

// Sub-components

interface ConfigSectionProps {
  title: string;
  icon: React.ReactNode;
  expanded: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}

function ConfigSection({ title, icon, expanded, onToggle, children }: ConfigSectionProps) {
  const sectionId = useId();
  const contentId = `${sectionId}-content`;
  const headerId = `${sectionId}-header`;

  return (
    <div className="border border-overlay/10 rounded-lg overflow-hidden mb-3">
      <button
        id={headerId}
        onClick={onToggle}
        aria-expanded={expanded}
        aria-controls={contentId}
        className="w-full flex items-center justify-between px-4 py-3 bg-bg-elevated/50 hover:bg-overlay/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-cyan"
      >
        <div className="flex items-center gap-2 text-text-primary">
          {icon}
          <span className="font-medium">{title}</span>
        </div>
        <ChevronRight className={cn('w-4 h-4 text-text-muted transition-transform', expanded && 'rotate-90')} />
      </button>
      {expanded && (
        <div id={contentId} role="region" aria-labelledby={headerId} className="p-4 bg-bg-surface/50">
          {children}
        </div>
      )}
    </div>
  );
}
