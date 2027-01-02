import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sameAppScopeChangeMessage, updateOnlyForDispatch } from '@/lib/auto-update/stored-job-workflow-inputs';
import { companionActive, companionAttempts, companionInProgress } from '@/lib/auto-update/companion-retry';
import { mixesUpdateOnly, splitAssignments, splitAppRole, splitResultUncertain } from '@/lib/split-app';
import { ACTIVE_DEPLOYMENT_STATUSES, SUCCEEDED_DEPLOYMENT_STATUSES } from '@/lib/deployment-status-groups';
import { isQaMaintenanceMode } from '@/lib/qa/maintenance';
import { CuratedCatalogError, isCuratedPackageId } from '@/lib/curated-catalog/core.mjs';
import { reconcileCuratedCartItem } from '@/lib/curated-catalog/server';
import { findCuratedApp } from '@/lib/curated-catalog/definitions';
import { assertCuratedLicenceAccepted, CuratedLicenceError } from '@/lib/curated-catalog/licence';
/**
 * Package API Route
 * Queues packaging jobs by triggering GitHub Actions workflows
 * or leaving them in queued state for local packager pickup
 */

import { NextRequest, NextResponse } from 'next/server';
import { logValue } from '@/lib/server-log';
import { readDeployedApp } from '@/lib/db/deployed-app';
import { createServerClient, isSupabaseServerConfigured } from '@/lib/supabase';
import { getDatabase } from '@/lib/db';
import { databaseErrorText, errorForLog } from '@/lib/db/error-log';
import { trackQueuedDispatch } from '@/lib/packaging-dispatch-tracking';
import { dispatchRateLimitHold, WorkflowDispatchRateLimitError, WorkflowDispatchUnconfirmedError, DISPATCH_IDENTITY_KEY, UNCONFIRMED_AT_KEY } from '@/lib/workflow-dispatch-rate-limit';
import {
  isGitHubActionsConfigured,
  triggerPackagingWorkflow,
  type WorkflowInputs,
} from '@/lib/github-actions';
import { getAppConfig } from '@/lib/config';
import { parseAccessToken } from '@/lib/auth-utils';
import { getFeatureFlags } from '@/lib/features';
import { isHostedAllowAvailableUninstallEnabled } from '@/lib/allow-available-uninstall';
import {
  hasStoredX64OnlyOptIn, isX64Architecture, validateX64Only,
  X64_ONLY_ARCHITECTURE_MISMATCH_MESSAGE, X64_ONLY_SAME_APP_REVERT_MESSAGE,
} from '@/lib/x64-only';
import { hasMsixExtension, isMsixInstallerPath, isMsixVersion, MSIX_URL_ERROR, MSIX_VERSION_ERROR, msixPackageFromMarker } from '@/lib/custom-msix';
import { isCustomInstallerType, isValidInstallerUrl, isValidSha256 } from '@/lib/custom-app';
import { verifyTenantConsent } from '@/lib/msp/consent-verification';
import { resolveTargetTenantId } from '@/lib/msp/tenant-resolution';
import { requireTenantWriteAccess } from '@/lib/auth/tenant-write-access';
import { checkStoredConsent } from '@/lib/msp/consent-cache';
import { extractSilentSwitches, isExplicitInstallCommandOverride } from '@/lib/msp/silent-switches';
import { buildIntuneAppDescription } from '@/lib/intune-description';
import { isCustomPackage, needsCatalogDescription, resolveCatalogDescriptions } from '@/lib/catalog-description';
import { INTUNE_DISPLAY_NAME_RULE_MESSAGE, normalizeIntuneDisplayName } from '@/lib/intune-display-name';
import { sanitizeAssignmentsForDispatch } from '@/lib/assignment-intents';
import { validAssignmentFilters } from '@/packager/src/assignment-filter';
import { refreshUpdateOnlyRequirementRules, removeUpdateOnlyRequirementRules } from '@/lib/requirement-rules';
import { parsePackageAssignments } from '@/lib/update-policies/build-deployment-config';
import type { IntuneWin32App, RequirementRule } from '@/types/intune';
import { acquireGraphToken } from '@/lib/graph-token';
import { isIntuneApprovalFailure } from '@/lib/intune-approval';
import { findPendingApprovalBlocks } from '@/lib/intune-approval-guard';
import { deployStoreApp, StoreDeployError, storeDeployErrorCode, storeDeployFailureFields } from '@/lib/store-app-deploy';
import {
  STORE_ID_MISMATCH_MESSAGE,
  STORE_REPEAT_BLOCKED_CODE,
  STORE_REPEAT_CHECK_UNAVAILABLE_CODE,
  STORE_REPEAT_BLOCKED_MESSAGE,
  STORE_TOKEN_FAILURE_MESSAGE,
  canonicalStoreId,
  storeDeployUserMessage,
} from '@/lib/store-deploy-recovery';
import {
  STALE_JOB_TIMEOUT_MINUTES,
  INTERMEDIATE_STATES,
  keepActuallyStaleJobs,
  staleJobFailurePatch,
} from '@/lib/stale-jobs';
import { canResumeLocalJob } from './local-resume';
import { publicationVersion } from '@/packager/src/activation-checkpoint';
import { waitingForRecovery } from '@/packager/src/job-claim';
import { repairStepsFromWarnings, storedRepairSteps } from '@/packager/src/configuration-repair';
import type { PackagingJob } from '@/lib/db/types';
import type { CartItem, Win32CartItem, StoreCartItem } from '@/types/upload';
import { isStoreCartItem, isWin32CartItem } from '@/types/upload';
import {
  enforceInstallerPreflight,
  InstallerPreflightError,
} from '@/lib/installer-preflight';
import { applyInstallerUrlOverride } from '@/lib/installer-url-overrides';
import { ensureQaDemand } from '@/lib/qa/demand';
import { QaGateNotPassedError, describeQaGateError, isQaGateError } from '@/lib/qa/gate';
import { isDeferredCustomerQaEnabled } from '@/lib/qa/continuity';
import {
  applyApplicationPackagingAdapter,
  stripCallerReviewedInstallFields,
  resolveApplicationInstallScope,
} from '@/lib/packaging-adapters';
import { normalizeCatalogDetectionRules } from '@/lib/catalog-detection';
import { inferSavedCustomMarkerPath } from '@/lib/registry-marker';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import { withoutTenantCompanyMarker } from '@/lib/package-defaults';
import { supportsUninstallDetection, unsupportedUninstallDetection, UninstallDetectionError } from '@/lib/uninstall-detection';
import { reconcileCatalogInstaller } from '@/lib/catalog-installer-reconciliation';
import { evaluatePackagingContract } from '@/lib/packaging-contract';
import type { NormalizedInstaller } from '@/types/winget';
import {
  getPackageEligibilityBlocks,
  getPackageCompatibilityBlock,
  PACKAGE_UNAVAILABLE_MESSAGE,
} from '@/lib/package-eligibility';
import { QA_PRIORITY_CUSTOMER } from '@/lib/qa/constants';
import { enrichCustomerQaStatus } from '@/lib/customer-qa-status';
import { unsupportedDependencyMessage, knownUnavailableDisposition } from '@/lib/unsupported-dependency';

export const maxDuration = 300;

interface PackageRequestBody {
  items: CartItem[];
  forceCreate?: boolean;
  resumeLocal?: { jobId: string; status: string; updatedAt: string };
  retryJobId?: string;
  retryCompanionJobId?: string;
  retrySplitStandardJobId?: string;
}

// A cart item survives partial acknowledgements and whole-request retries.
// Derive UUIDv8 keys server-side so even a late commit races on the same PK.
function splitJobId(...scope: string[]) {
  const bytes = createHash('sha256').update(JSON.stringify(['split-job-v1', ...scope])).digest();
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  return [bytes.subarray(0, 4), bytes.subarray(4, 6), bytes.subarray(6, 8),
    bytes.subarray(8, 10), bytes.subarray(10, 16)].map(part => part.toString('hex')).join('-');
}

const splitDispatchPending = 'Waiting to start split deployment';
const retryDispatchPending = 'Waiting to start deployment retry';
const deploymentUncertain = 'This deployment may already have reached Intune. Check its status in Deployments and Intune before retrying.';

class DeploymentRecoveryError extends Error {}

function retryJobKey(user: string, tenant: string, winget: string, version: string, previous: string, role: string) {
  return splitJobId(user, tenant, winget, version, 'retry', previous, role);
}

// A visible failure has its own Retry button. Only cross a hidden attempt
// after matchesJobInsert and splitResultUncertain checked identity and outcome.
function canAdvanceHiddenRetry(job: PackagingJob) {
  const config = job.package_config;
  const details = job.error_details;
  if (job.is_auto_update || job.auto_update_policy_id || isIntuneApprovalFailure(job) ||
      (job.app_source != null && job.app_source !== 'win32') ||
      !config || typeof config !== 'object' || Array.isArray(config) ||
      (config.appSource != null && config.appSource !== 'win32') ||
      (config.updateOnlyCompanionOf != null && !(config.updateMode === 'sameApp' && splitAppRole(config) === 'companion')) ||
      config.splitStandardJobId != null ||
      job.status_message === retryDispatchPending || job.status_message === splitDispatchPending ||
      job.packager_id != null || job.claimed_at != null || job.packager_heartbeat_at != null ||
      (details != null && (typeof details !== 'object' || Array.isArray(details) || details.splitDispatchClaim != null))) {
    return false;
  }

  const beforeDispatch = job.github_run_id == null && job.github_run_url == null && job.callback_run_id == null &&
    job.packaging_started_at == null && job.packaging_completed_at == null && job.upload_started_at == null &&
    job.infrastructure_retry_run_id == null && job.intunewin_url == null && job.progress_percent === 0 && details == null;
  if (job.status === 'cancelled') {
    return beforeDispatch && !!job.cancelled_at && job.error_message === 'Job cancelled by user while waiting for QA';
  }
  if (!job.archived_at || job.cancelled_at != null) return false;
  if (beforeDispatch) return true;
  // A signed failure can settle a started upload. Unknown outcomes, including
  // a linked run without a terminal callback, cannot authorize another job.
  const state = details?.intuneResourceState;
  return job.status === 'failed' && !!job.callback_run_id && typeof state === 'string' &&
    (['create_refused', 'deleted_uncommitted_app', 'create_not_attempted'].includes(state) ||
      (config.updateMode === 'sameApp' && ['retained_existing_app', 'activation_refused'].includes(state)));
}

function matchesJobInsert(row: PackagingJob, expected: Partial<PackagingJob>) {
  if (row.id !== expected.id || row.user_id !== expected.user_id || row.tenant_id !== expected.tenant_id ||
      row.winget_id !== expected.winget_id || row.version !== expected.version ||
      splitAppRole(row.package_config) !== splitAppRole(expected.package_config)) return false;
  // JSON columns omit undefined keys and may reorder properties. A standard
  // recreated from its sibling can explicitly reference its own original ID.
  const payload = (value: PackagingJob['package_config'] | undefined) => {
    const config = JSON.parse(JSON.stringify(value ?? null));
    if (splitAppRole(config) === 'standard' && config.splitStandardJobId === row.id) delete config.splitStandardJobId;
    // A retry from Deployments fills in optional cart defaults. Recognize the
    // same replacement on a later cart replay without ignoring real overrides.
    if (config && row.status_message !== splitDispatchPending && row.status_message !== retryDispatchPending) {
      delete config.addedAt;
      if (config.appSource === 'win32') delete config.appSource;
      if (Array.isArray(config.relationships) && !config.relationships.length) delete config.relationships;
      const args = config.psadtConfig?.reviewedInstallArguments;
      if (Array.isArray(args) && !args.length) delete config.psadtConfig.reviewedInstallArguments;
    }
    return config;
  };
  const saved = payload(row.package_config);
  const requested = payload(expected.package_config);
  // QA can refresh installer metadata and capacity holds can persist forceCreate.
  // Only terminal failures may advance on the stable pair identity alone. A
  // pending job always needs an exact payload match before it can dispatch.
  if (['failed', 'qa_failed', 'cancelled'].includes(row.status)) {
    const identity = (config: typeof saved) => [config.id, config.wingetId, config.version, config.updateMode,
      config.targetIntuneAppId, config.splitStandardJobId, config.updateOnlyCompanionOf, config.assignments,
      config.separateUpdateOnlyApp, config.startOver];
    return isDeepStrictEqual(identity(saved), identity(requested));
  }
  return isDeepStrictEqual(saved, requested);
}

async function claimJobDispatch(
  jobs: ReturnType<typeof getDatabase>['jobs'], job: PackagingJob, pending: string, message: string | null,
) {
  const claim = { splitDispatchClaim: crypto.randomUUID() };
  const guards = {
    user_id: job.user_id, tenant_id: job.tenant_id, winget_id: job.winget_id, version: job.version,
    status: 'queued', github_run_id: null, github_run_url: null,
    callback_run_id: null, cancelled_at: null, archived_at: null, packager_id: null, intune_app_id: null,
    intune_app_url: null, upload_started_at: null, error_code: null,
  };
  const updated = await jobs.update(job.id, {
    status_message: message, error_details: claim,
  }, { ...guards, status_message: pending, error_details: null }).catch(() => null);
  // A committed write may throw or return no row. Never issue a second
  // dispatch on the strength of the pending marker having disappeared.
  const read = () => jobs.getById(job.id).catch(() => null);
  const stored = updated ?? await read() ?? await read();
  if (!stored) {
    // Nothing was dispatched by this request. Restore retryability only if
    // this exact claim is still intact, never release a concurrent winner.
    await jobs.update(job.id, { status_message: pending, error_details: null },
      { ...guards, status_message: message, error_details: JSON.stringify(claim) }).catch(() => null);
  }
  if (!stored || !matchesJobInsert(stored, job) || stored.archived_at || stored.cancelled_at ||
      stored.status_message === pending ||
      (!ACTIVE_DEPLOYMENT_STATUSES.includes(stored.status) && !SUCCEEDED_DEPLOYMENT_STATUSES.includes(stored.status))) {
    throw new DeploymentRecoveryError('Could not verify the dispatch claim. Refresh Deployments before retrying.');
  }
  const details = stored.error_details;
  const owned = details && typeof details === 'object' && !Array.isArray(details) && details.splitDispatchClaim === claim.splitDispatchClaim;
  if (!SUCCEEDED_DEPLOYMENT_STATUSES.includes(stored.status) && splitResultUncertain(stored)) {
    throw new DeploymentRecoveryError(deploymentUncertain);
  }
  return { stored, owned: owned && stored.status === 'queued' && stored.status_message === message &&
    !stored.github_run_id && !stored.github_run_url && !stored.callback_run_id && !stored.packager_id && !stored.error_code };
}

interface PackagingJobRecord {
  id: string;
  user_id: string;
  tenant_id: string;
  winget_id: string;
  version: string;
  display_name: string;
  publisher: string;
  status: string;
  package_config: CartItem;
  github_run_id?: string;
  github_run_url?: string;
  created_at: string;
}

/**
 * Store publish waits and assign retries must stop this long before maxDuration,
 * leaving time for categories, ESP profiles, job finalization and Win32 dispatch (#2231).
 */
const STORE_DEPLOY_RESERVE_MS = 60_000;

export async function POST(request: NextRequest) {
  const requestStartedAt = Date.now();
  try {
    const user = await parseAccessToken(request.headers.get('Authorization'));
    if (!user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    const userId = user.userId;
    const userEmail = user.userEmail;
    const tokenTenantId = user.tenantId;

    // One canonical Store id (#2245). The repeat guard, the job record and the Graph payload
    // all read it, so a Store item whose wingetId and packageIdentifier differ is refused first,
    // before any tenant, consent or database read, job write or Graph call.
    const rawBody: unknown = await request.json();
    const rawItems = rawBody && typeof rawBody === 'object' ? (rawBody as PackageRequestBody).items : undefined;
    if (Array.isArray(rawItems)) {
      for (const item of rawItems) {
        if (!item || typeof item !== 'object' || Array.isArray(item) || !isStoreCartItem(item)) continue;
        const storeId = canonicalStoreId(item.wingetId, item.packageIdentifier);
        if (!storeId) {
          return NextResponse.json({ error: 'Invalid Microsoft Store app', message: STORE_ID_MISMATCH_MESSAGE }, { status: 400 });
        }
        item.wingetId = storeId;
        item.packageIdentifier = storeId;
      }
    }

    // Check for MSP tenant override header and enforce tenant access checks
    // (membership, managed tenant consent, and customer-only access mode)
    const supabaseServerConfigured = isSupabaseServerConfigured();
    const mspTenantId = request.headers.get('X-MSP-Tenant-Id');
    const { tenantId, errorResponse: tenantError } = supabaseServerConfigured
      ? await resolveTargetTenantId({
          supabase: createServerClient(),
          userId,
          tokenTenantId,
          requestedTenantId: mspTenantId,
          requiredPermission: 'deploy_apps',
        })
      : { tenantId: tokenTenantId, errorResponse: null };

    if (tenantError) {
      return tenantError;
    }

    const denied = await requireTenantWriteAccess({ user, authHeader: request.headers.get('Authorization'), tenantId });
    if (denied) return denied;

    // Verify admin consent for the target tenant before accepting jobs
    // This prevents jobs from being queued when uploads will ultimately fail.
    //
    // Fast path: if a recent successful verification is cached in Supabase
    // (verify-consent route writes this on every successful check), trust it
    // and skip the live token call. The cart's "Ready to deploy" indicator
    // already does an authoritative check via /api/auth/verify-consent, so a
    // present cache record means the user just passed that gate moments ago.
    // This also avoids transient token-endpoint blips that would otherwise be
    // misclassified as a deployment-blocking error.
    const hasCachedConsent = await checkStoredConsent(tenantId);
    let consentResult: Awaited<ReturnType<typeof verifyTenantConsent>>;

    if (hasCachedConsent) {
      consentResult = { verified: true };
    } else {
      consentResult = await verifyTenantConsent(tenantId);
    }

    if (!consentResult.verified) {
      const isPermissionError = consentResult.error === 'insufficient_intune_permissions';
      const isTransient = consentResult.error === 'network_error' || consentResult.error === 'missing_credentials';
      if (isTransient) {
        console.error('[package-unavailable]', {
          stage: 'consent',
          reason: consentResult.error === 'network_error' ? 'network_error' : 'missing_credentials',
        });
      }

      const errorTitle = isPermissionError
        ? 'Intune permissions required'
        : isTransient
          ? 'Could not verify consent'
          : 'Admin consent required';

      const errorMessage = isPermissionError
        ? 'Admin consent was granted but Intune permissions (DeviceManagementApps.ReadWrite.All) are missing. Please have a Global Administrator re-grant admin consent.'
        : consentResult.error === 'network_error'
          ? "We couldn't reach Microsoft to verify your tenant's consent right now. This is usually a transient issue. Please try again in a moment."
          : consentResult.error === 'missing_credentials'
            ? 'Server configuration issue. Please contact your administrator.'
            : 'Admin consent has not been granted for your organization. Please complete the onboarding process.';

      return NextResponse.json(
        {
          error: errorTitle,
          message: errorMessage,
          consentRequired: consentResult.error === 'consent_not_granted',
          permissionsRequired: isPermissionError,
          retryable: isTransient,
        },
        { status: isTransient ? 503 : 403 }
      );
    }

    // Parse request body
    const { items: submittedItems, forceCreate, resumeLocal, retryJobId, retryCompanionJobId, retrySplitStandardJobId } =
      (rawBody && typeof rawBody === 'object' ? rawBody : {}) as PackageRequestBody;
    let items = submittedItems;
    let checkpoint: PackagingJob | undefined;
    if (retryJobId !== undefined) {
      const item = Array.isArray(items) && items.length === 1 ? items[0] : undefined;
      if (typeof retryJobId !== 'string' || !retryJobId.trim() || !item || !isWin32CartItem(item) ||
          resumeLocal !== undefined || retryCompanionJobId !== undefined || retrySplitStandardJobId !== undefined) {
        return NextResponse.json({ error: 'Invalid deployment retry.' }, { status: 400 });
      }
      const job = await getDatabase().jobs.getById(retryJobId);
      const stored = job?.package_config as Partial<Win32CartItem> | null;
      if (!job || job.id !== retryJobId || !tenantId || job.user_id !== userId || job.tenant_id !== tenantId ||
          job.is_auto_update || job.auto_update_policy_id ||
          (job.app_source && job.app_source !== 'win32') || !stored || splitAppRole(stored) ||
          (stored.appSource && stored.appSource !== 'win32') || !job.winget_id || !job.version ||
          item.wingetId !== job.winget_id || item.version !== job.version ||
          stored.wingetId !== job.winget_id || stored.version !== job.version) {
        return NextResponse.json({ error: 'Deployment not found.' }, { status: 404 });
      }
      if (!['failed', 'qa_failed'].includes(job.status) || job.archived_at || job.cancelled_at ||
          isIntuneApprovalFailure(job) || splitResultUncertain(job)) {
        return NextResponse.json({ error: 'Cannot retry this deployment. Refresh Deployments and check Intune.' }, { status: 409 });
      }
      // A retry cannot turn a content update into a create or change the original target.
      // Only a separate, intentional deployment can override the saved settings.
      if ((forceCreate !== undefined && forceCreate !== false) || item.updateMode !== stored.updateMode ||
          item.targetIntuneAppId !== stored.targetIntuneAppId) {
        return NextResponse.json({ error: 'Invalid deployment retry.' }, { status: 400 });
      }
      items = [structuredClone(stored) as Win32CartItem];
    }
    if (resumeLocal !== undefined) {
      const features = getFeatureFlags();
      if (!features.pipeline || !features.localPackager || !resumeLocal ||
          typeof resumeLocal.jobId !== 'string' || !resumeLocal.jobId ||
          submittedItems !== undefined || forceCreate !== undefined ||
          retryCompanionJobId !== undefined || retrySplitStandardJobId !== undefined) {
        return NextResponse.json({ error: 'Invalid local deployment retry.' }, { status: 400 });
      }
      const job = await getDatabase().jobs.getById(resumeLocal.jobId);
      if (!job || !tenantId || job.user_id !== userId || job.tenant_id !== tenantId) {
        return NextResponse.json({ error: 'Deployment not found.' }, { status: 404 });
      }
      if (!canResumeLocalJob(job) || job.status !== resumeLocal.status || job.updated_at !== resumeLocal.updatedAt) {
        return NextResponse.json({ error: 'Cannot resume this deployment. Refresh Uploads and check Intune.' }, { status: 409 });
      }
      if ((job.package_config as Partial<Win32CartItem> & { updateOnlyCompanion?: boolean }).updateOnlyCompanion === true) {
        const attempts = await companionAttempts(supabaseServerConfigured ? createServerClient() : null,
          { user_id: userId, tenant_id: tenantId, winget_id: job.winget_id }, job.version);
        // This path resumes the exact checkpoint under a status and revision
        // guard. Only another attempt can conflict with that recovery.
        if (companionInProgress(attempts.filter(attempt => attempt.id !== job.id))) {
          return NextResponse.json({ error: companionActive.skipReason }, { status: 409 });
        }
      }
      checkpoint = job;
      // Validate a copy through the normal approval, licence, manifest and preflight checks.
      // Keep the worker's original settings, including split deployment identity, intact.
      items = [structuredClone(job.package_config) as unknown as Win32CartItem];
    }
    let splitStandardJobId: string | undefined;
    let contentReplacementId: string | undefined;
    let companionRetry: { updateOnlyCompanion: true; updateOnlyCompanionOf: string; separateUpdateOnlyApp?: true } | undefined;

    if (retrySplitStandardJobId !== undefined) {
      const job = typeof retrySplitStandardJobId === 'string'
        ? await getDatabase().jobs.getById(retrySplitStandardJobId)
        : null;
      const stored = job?.package_config as (Partial<Win32CartItem> & {
        updateOnlyCompanion?: boolean; splitStandardJobId?: string;
      }) | null;
      const item = Array.isArray(items) && items.length === 1 ? items[0] : undefined;
      if (!job || job.id !== retrySplitStandardJobId || job.user_id !== userId || job.tenant_id !== tenantId ||
          !['failed', 'qa_failed', 'cancelled', 'duplicate_skipped'].includes(job.status) || retryCompanionJobId !== undefined ||
          stored?.separateUpdateOnlyApp !== true || stored.updateOnlyCompanion === true ||
          !item || isStoreCartItem(item) || item.updateMode === 'sameApp' || item.wingetId !== job.winget_id || item.version !== job.version) {
        return NextResponse.json({ error: 'The standard deployment could not be found for retry.' }, { status: 404 });
      }
      if (job.status !== 'duplicate_skipped' && splitResultUncertain(job)) {
        return NextResponse.json({ error: deploymentUncertain }, { status: 409 });
      }
      item.separateUpdateOnlyApp = true;
      // The companion refers to the first standard job across every retry,
      // even when the user kept the existing policy settings.
      splitStandardJobId = stored.splitStandardJobId ?? job.id;
      if (stored.startOver === true) item.startOver = true;
      else delete item.startOver;
    }

    if (retryCompanionJobId !== undefined) {
      const job = typeof retryCompanionJobId === 'string' ? await getDatabase().jobs.getById(retryCompanionJobId) : null;
      const stored = job?.package_config as (Partial<Win32CartItem> & {
        updateOnlyCompanion?: true; updateOnlyCompanionOf?: string;
        sourceIntuneAppId?: string; autoSupersede?: boolean;
      }) | null;
      if (!job || job.id !== retryCompanionJobId || job.user_id !== userId || job.tenant_id !== tenantId ||
          (!['failed', 'duplicate_skipped'].includes(job.status) &&
            !(job.status === 'qa_failed' && stored?.updateMode === 'sameApp') &&
            !(['qa_failed', 'cancelled'].includes(job.status) && stored?.separateUpdateOnlyApp === true)) ||
          stored?.updateOnlyCompanion !== true || (stored.updateMode !== 'sameApp' && !stored.updateOnlyCompanionOf)) {
        return NextResponse.json({ error: 'The Update Only deployment could not be found for retry.' }, { status: 404 });
      }
      if (job.status !== 'duplicate_skipped' && splitResultUncertain(job)) {
        return NextResponse.json({ error: deploymentUncertain }, { status: 409 });
      }
      // Check content history in the insertion loop. The exact replacement
      // may be several verified, hidden attempts after the original job.
      if (stored.updateMode === 'sameApp') {
        contentReplacementId = retryJobKey(userId, tenantId, job.winget_id, job.version, job.id, 'companion');
      } else {
        const attempts = await companionAttempts(supabaseServerConfigured ? createServerClient() : null,
          { user_id: userId, tenant_id: tenantId, winget_id: job.winget_id }, job.version);
        if (companionInProgress(attempts)) {
          return NextResponse.json({ error: companionActive.skipReason }, { status: 409 });
        }
      }
      // Content retries verify the target again below, including its current role.
      if (stored.updateMode !== 'sameApp' && stored.updateOnlyCompanionOf) {
        companionRetry = {
          updateOnlyCompanion: true,
          updateOnlyCompanionOf: stored.updateOnlyCompanionOf,
          separateUpdateOnlyApp: stored.separateUpdateOnlyApp,
        };
      }
      const relationships = [...(stored.relationships ?? [])];
      if (stored.autoSupersede && stored.sourceIntuneAppId &&
          !relationships.some(relationship => relationship.targetId === stored.sourceIntuneAppId)) {
        relationships.push({
          relationshipType: 'supersedence', supersedenceType: 'update', targetId: stored.sourceIntuneAppId,
          targetDisplayName: stored.intuneDisplayName ?? job.display_name,
        });
      }
      items = [{
        ...stored,
        appSource: 'win32',
        id: stored.id ?? job.id,
        wingetId: job.winget_id,
        displayName: job.display_name,
        publisher: job.publisher ?? '',
        version: job.version,
        architecture: job.architecture as Win32CartItem['architecture'],
        installerType: job.installer_type as Win32CartItem['installerType'],
        installerUrl: job.installer_url ?? '',
        installerSha256: job.installer_sha256 ?? '',
        installCommand: stored.installCommand ?? job.install_command ?? '',
        uninstallCommand: stored.uninstallCommand ?? job.uninstall_command ?? '',
        installScope: job.install_scope as Win32CartItem['installScope'],
        psadtConfig: stored.psadtConfig ?? DEFAULT_PSADT_CONFIG,
        detectionRules: stored.detectionRules ?? (job.detection_rules as unknown as Win32CartItem['detectionRules'] ?? []),
        addedAt: stored.addedAt ?? job.created_at,
        ...(stored.updateMode === 'sameApp' ? {} : { forceCreate, relationships }),
      }];
    }

    if (!Array.isArray(items) || items.length === 0) {
      return NextResponse.json(
        { error: 'No items provided for packaging' },
        { status: 400 }
      );
    }

    // Limit batch size
    if (items.length > 10) {
      return NextResponse.json(
        { error: 'Maximum 10 items per batch' },
        { status: 400 }
      );
    }

    // Reject the entire invalid custom detection request before packaging side effects.
    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return NextResponse.json({ error: 'Invalid package item' }, { status: 400 });
      }
      if (!isStoreCartItem(item) && isCustomPackage(item) && !isCustomInstallerType(item.installerType)) {
        return NextResponse.json({ error: 'Unsupported custom installer type. Choose a type supported by Add Custom App.' }, { status: 400 });
      }
      if (!isStoreCartItem(item) && isCustomPackage(item) && item.installerType === 'msix') {
        if (!msixPackageFromMarker(item.uninstallCommand)) {
          return NextResponse.json({ error: 'Invalid MSIX uninstall marker. Add the app again with a valid package name.' }, { status: 400 });
        }
        if (!isMsixVersion(item.version)) return NextResponse.json({ error: MSIX_VERSION_ERROR }, { status: 400 });
      }
      if (!validAssignmentFilters(item.assignments)) {
        return NextResponse.json({ error: 'Invalid assignment filter' }, { status: 400 });
      }
      const binding = item as unknown as Record<string, unknown>;
      // Custom Intune app name (#2162). Blank keeps the catalog name. It is stored
      // in package_config for the owner's retries; the tenant-wide job list
      // omits it on other users' jobs (withoutCustomIntuneName). Win32 packaging
      // keeps the catalog displayName for PSADT, detection and QA identity.
      if ('intuneDisplayName' in binding) {
        const intuneDisplayName = normalizeIntuneDisplayName(binding.intuneDisplayName);
        if (!intuneDisplayName.ok) {
          return NextResponse.json({ error: 'Invalid custom Intune app name', message: INTUNE_DISPLAY_NAME_RULE_MESSAGE }, { status: 400 });
        }
        if (intuneDisplayName.value === undefined) {
          delete binding.intuneDisplayName;
        } else {
          binding.intuneDisplayName = intuneDisplayName.value;
        }
      }
      // A new deployment owns its list, even when seeded from saved settings.
      delete binding.pendingPackagerPolicy;
      delete binding.pendingPackagerReportUntil;
      delete binding.localConfigurationRepair;
      delete binding.localRepairSteps;
      delete binding.assignmentsSource;
      delete binding.updateOnlyRequirement;
      delete binding.updateOnlyCompanion;
      delete binding.updateOnlyCompanionOf;
      delete binding.splitStandardJobId;
      const sameApp = binding.updateMode === 'sameApp';
      if (binding.startOver !== true || !isWin32CartItem(item) || sameApp ||
          item.sourceType === 'custom' || item.sourceType === 'curated' ||
          /^(custom|intuneget\.curated)\./i.test(item.wingetId)) {
        delete binding.startOver;
      } else {
        binding.forceCreate = true;
      }
      if ((binding.updateMode !== undefined && binding.updateMode !== 'create' && !sameApp) ||
          (!sameApp && binding.targetIntuneAppId !== undefined) ||
          (sameApp && (typeof binding.targetIntuneAppId !== 'string' ||
            !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(binding.targetIntuneAppId) ||
            isStoreCartItem(item) || item.sourceType === 'custom' || forceCreate === true ||
            ['forceCreate', 'sourceIntuneAppId', 'autoSupersede', 'assignmentMigration', 'assignments', 'categories', 'espProfiles', 'relationships', 'allowAvailableUninstall'].some(key => binding[key] !== undefined)))) {
        return NextResponse.json({ error: 'Same-app content updates are not available yet' }, { status: 400 });
      }
      if (binding.allowAvailableUninstall !== undefined) {
        if (typeof binding.allowAvailableUninstall !== 'boolean') {
          return NextResponse.json({ error: 'Invalid allowAvailableUninstall setting' }, { status: 400 });
        }
        if (isStoreCartItem(item)) {
          return NextResponse.json({ error: 'Allow available uninstall is only supported for Win32 apps' }, { status: 400 });
        }
        if (!getFeatureFlags().localPackager && !isHostedAllowAvailableUninstallEnabled()) {
          return NextResponse.json(
            { error: 'Allow available uninstall on new hosted packages is not enabled yet. Configure it after deployment via Update Settings.' },
            { status: 400 }
          );
        }
      }
      // x64 devices only (#2164): a boolean, and true only for x64 Win32 apps.
      // Allowed on same-app updates too; the workflow applies it to the PATCH.
      const x64OnlyError = validateX64Only(
        binding.x64Only,
        binding.sourceType === 'custom' ? binding.architecture || 'x64' : binding.architecture,
        !isStoreCartItem(item)
      );
      if (x64OnlyError) {
        return NextResponse.json({ error: x64OnlyError }, { status: 400 });
      }
      // A custom app without an architecture is packaged as x64, and validation
      // above accepted the opt-in on that basis. Store the same value so the
      // self-hosted packager, which needs an explicit x64, applies it.
      if (binding.sourceType === 'custom' && binding.x64Only === true && !binding.architecture) {
        binding.architecture = 'x64';
      }
      const psadtConfig = (item as unknown as { psadtConfig?: unknown }).psadtConfig;
      if (psadtConfig !== undefined && (psadtConfig === null || typeof psadtConfig !== 'object' || Array.isArray(psadtConfig))) {
        return NextResponse.json({ error: 'Invalid PSADT settings' }, { status: 400 });
      }
      if (psadtConfig !== undefined) {
        // Reviewed install arguments come only from the adapter table. Drop any
        // caller-supplied value before the config is adapted, stored or
        // dispatched; only the adapter table may write them afterwards.
        (item as unknown as { psadtConfig: object }).psadtConfig =
          stripCallerReviewedInstallFields(psadtConfig as object);
      }
      for (const field of ['postInstallPowerShell', 'postUninstallPowerShell'] as const) {
        const value = (psadtConfig as Record<string, unknown> | undefined)?.[field];
        if (value !== undefined && (typeof value !== 'string' || value.length > 8192)) {
          return NextResponse.json({ error: 'PowerShell hooks must be strings of at most 8192 characters' }, { status: 400 });
        }
      }
      const restartRequired = (psadtConfig as { restartRequired?: unknown } | undefined)?.restartRequired;
      if (restartRequired !== undefined && typeof restartRequired !== 'boolean') {
        return NextResponse.json({ error: `${item.displayName || item.wingetId}: Invalid restart required setting` }, { status: 400 });
      }
      const uninstallFlag = (psadtConfig as { uninstallRegistryDetection?: unknown } | undefined)?.uninstallRegistryDetection;
      if (uninstallFlag !== undefined && typeof uninstallFlag !== 'boolean') {
        return NextResponse.json({ error: `${item.displayName || item.wingetId}: Invalid uninstall registry detection setting` }, { status: 400 });
      }
      if (uninstallFlag === true && (isStoreCartItem(item) || !supportsUninstallDetection(item, item.psadtConfig))) {
        return NextResponse.json({ error: `${item.displayName || item.wingetId}: ${unsupportedUninstallDetection(item.wingetId)}` }, { status: 400 });
      }
      const flag = (item as unknown as { psadtConfig?: { customDetection?: unknown } }).psadtConfig?.customDetection;
      if (flag !== undefined && typeof flag !== 'boolean') {
        return NextResponse.json({ error: 'Invalid custom detection setting' }, { status: 400 });
      }
      if (!isStoreCartItem(item) && item.psadtConfig?.customDetection) {
        const validation = validateCustomDetectionRules(item.detectionRules);
        if (!canUseCustomDetection(item) || !validation.valid) {
          return NextResponse.json({ error: 'Invalid custom detection rules', message: validation.errors.join(' ') || 'Custom detection is supported only for ordinary catalog Win32 apps.' }, { status: 400 });
        }
      } else if (isStoreCartItem(item) && (item as unknown as { psadtConfig?: { customDetection?: boolean } }).psadtConfig?.customDetection) {
        return NextResponse.json({ error: 'Custom detection is not supported for Store apps' }, { status: 400 });
      }
    }

    // Get database adapter (SQLite or Supabase)
    const db = getDatabase();

    // This checkpoint precedes every Store/Win32 insert and curated QA demand.
    // Neither request-level nor item-level forceCreate bypasses approval safety.
    // Check the stored canonical ID and any legacy submitted casing before demand.
    const approvalBlocks = await findPendingApprovalBlocks({ tenantId,
      wingetIds: items.flatMap(item => {
        const curated = typeof item.wingetId === 'string' &&
          (isCuratedPackageId(item.wingetId) || item.sourceType === 'curated')
          ? findCuratedApp(item.wingetId) : undefined;
        return curated ? [curated.packageId, item.wingetId] : [item.wingetId];
      }) }, { db });
    if (approvalBlocks.length) {
      const block = approvalBlocks[0];
      return NextResponse.json({ error: 'Intune approval unresolved', code: block.code,
        message: block.message, package: { wingetId: block.wingetId }, retryable: false }, { status: 409 });
    }

    // Partition items into store apps and win32 apps
    const storeItems: StoreCartItem[] = [];
    const win32Items: Win32CartItem[] = [];

    for (const item of items) {
      if (isCuratedPackageId(item.wingetId) || item.sourceType === 'curated') {
        try {
          if (isStoreCartItem(item)) throw new CuratedCatalogError('Curated pilot applications require Win32 packaging.');
          // Custom PSADT execution settings are queued for VM verification
          // on first use and rejected until that verification passes.
          Object.assign(item, (await reconcileCuratedCartItem(item as Win32CartItem, { tenantId, userId })).item);
        } catch (error) {
          if (!(error instanceof CuratedCatalogError)) throw error;
          return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
        }
      }
      if (isStoreCartItem(item)) {
        storeItems.push(item);
      } else {
        // Treat missing appSource as win32 for backward compatibility
        win32Items.push(item as Win32CartItem);
      }
    }

    // Repeat guard (#2245), independent of browser state. An earlier Store job for this tenant and
    // Store app id that is still running, or failed after the create step, may have left the app
    // in Intune, so a second deployment is refused before any job row or Graph write.
    // The lookup is tenant scoped, indexed and limited to one row. Neither forceCreate nor a
    // missing browser block bypasses it. A pre-create failure is not matched and stays retryable.
    for (const wingetId of new Set(storeItems.map(item => item.wingetId))) {
      let earlier: Awaited<ReturnType<typeof db.jobs.getUnresolvedStoreJob>>;
      try {
        earlier = await db.jobs.getUnresolvedStoreJob(tenantId, wingetId);
      } catch {
        // Nothing has been created yet, so this is a retryable refusal before dispatch, and only a
        // fixed line is logged.
        console.warn(`[Package] Store repeat check unavailable for ${logValue(wingetId, 64)} (status: 503, code: ${STORE_REPEAT_CHECK_UNAVAILABLE_CODE})`);
        return NextResponse.json({
          error: 'Microsoft Store deployment check unavailable',
          code: STORE_REPEAT_CHECK_UNAVAILABLE_CODE,
          message: 'The deployment could not be checked right now. Nothing was sent to Intune. Please try again in a moment.',
          retryable: true,
        }, { status: 503 });
      }
      if (!earlier) continue;
      const blocked = storeItems.find(item => item.wingetId === wingetId)!;
      console.warn(`[Package] Store repeat refused for ${logValue(wingetId, 64)} (status: 409, code: ${STORE_REPEAT_BLOCKED_CODE})`);
      return NextResponse.json({
        error: 'Microsoft Store deployment already attempted',
        code: STORE_REPEAT_BLOCKED_CODE,
        message: STORE_REPEAT_BLOCKED_MESSAGE,
        jobId: earlier.id,
        package: { wingetId, displayName: blocked.displayName, version: blocked.version },
        retryable: false,
      }, { status: 409 });
    }

    const liveAccounts = new Map<Win32CartItem, 'system' | 'user'>();
    // Retry safely re-posts the stored item here, so history and Graph must be
    // checked anew for the current authenticated user and resolved tenant.
    for (const item of win32Items) {
      if (item.updateMode !== 'sameApp') continue;
      const target = item.targetIntuneAppId!.toLowerCase();
      try {
        const deployed = await db.jobs.getLatestDeployed(userId, tenantId, item.wingetId, target);
        if (!deployed || deployed.user_id !== userId || deployed.tenant_id !== tenantId ||
            deployed.winget_id !== item.wingetId || deployed.status !== 'deployed' ||
            deployed.intune_app_id?.toLowerCase() !== target) {
          return NextResponse.json({ error: 'Update target is not an active deployment for this user and tenant',
            code: 'SAME_APP_TARGET_NOT_DEPLOYED' }, { status: 409 });
        }
        const { accessToken } = await acquireGraphToken(tenantId);
        const response = await fetch(`https://graph.microsoft.com/beta/deviceAppManagement/mobileApps/${target}`,
          { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(10_000) });
        if (response.status === 404) {
          return NextResponse.json({ error: 'Update target is no longer available', code: 'SAME_APP_TARGET_MISSING' }, { status: 409 });
        }
        if (response.status !== 200) throw new Error('Target verification unavailable');
        const app: IntuneWin32App = await response.json();
        if (app?.id?.toLowerCase() !== target || app?.['@odata.type'] !== '#microsoft.graph.win32LobApp') {
          return NextResponse.json({ error: 'Update target is not the expected Win32 app', code: 'SAME_APP_TARGET_MISSING' }, { status: 409 });
        }
        const account = app.installExperience?.runAsAccount;
        if (account === 'system' || account === 'user') liveAccounts.set(item, account);
        item.targetIntuneAppId = deployed.intune_app_id!.toLowerCase();
        const previous = deployed.package_config as (Partial<Win32CartItem> & {
          updateOnlyCompanion?: boolean; updateOnlyCompanionOf?: string;
        }) | null;
        // Older content jobs omitted the link. The verified app history also includes dismissed jobs.
        let role = previous;
        if (previous?.updateMode === 'sameApp' && previous.updateOnlyCompanion !== true) {
          const saved = await readDeployedApp(supabaseServerConfigured ? createServerClient() : null,
            userId, tenantId, item.wingetId, target);
          if (saved) role = saved.package_config as typeof previous;
        }
        if (retryCompanionJobId !== undefined && role?.updateOnlyCompanion !== true) {
          return NextResponse.json({ error: 'The update target is no longer an Update Only companion.' }, { status: 409 });
        }
        if (role?.updateOnlyCompanion === true) {
          Object.assign(item, {
            updateOnlyCompanion: true,
            ...(typeof role.updateOnlyCompanionOf === 'string' ? { updateOnlyCompanionOf: role.updateOnlyCompanionOf } : {}),
          });
        }
        const priorAssignments = parsePackageAssignments(previous);
        const updateOnly = priorAssignments.length > 0
          ? priorAssignments.some((assignment) => assignment.intent === 'updateOnly')
          : previous?.updateOnlyRequirement === true;
        const liveRequirements = app.rules
          ?.filter((rule) => rule.ruleType === 'requirement') as RequirementRule[] | undefined;
        const existingRequirements = liveRequirements ?? previous?.requirementRules;
        const refreshedRequirements = refreshUpdateOnlyRequirementRules(
          item.displayName,
          item.installerType,
          item.version,
          updateOnly,
          existingRequirements,
          item.detectionRules?.find((rule) => rule.type === 'msi')?.productCode ?? app.msiInformation?.productCode,
          item
        );
        const managedRequirement = refreshedRequirements !== existingRequirements;
        item.updateOnlyRequirement = managedRequirement || undefined;
        if (managedRequirement) item.requirementRules = refreshedRequirements;
        const inheritedName = normalizeIntuneDisplayName(previous?.intuneDisplayName);
        if (!item.intuneDisplayName && inheritedName.ok && inheritedName.value) {
          item.intuneDisplayName = inheritedName.value;
        }
        // The workflow only ever adds the x64-only restriction to an existing
        // app (#2164); it cannot lift it. Keep the stored record equal to the
        // restriction Intune keeps: carry the previous opt-in forward when the
        // request is silent, and refuse an explicit opt-out or a non-x64 installer
        // it cannot apply.
        // Dismissal archives the opt-in job, so a record that survives only as an
        // archived row still counts.
        if (hasStoredX64OnlyOptIn(deployed.package_config) || await db.jobs.hasX64OnlyDeployment(tenantId, target)) {
          if (!isX64Architecture(item.architecture)) {
            return NextResponse.json({ error: X64_ONLY_ARCHITECTURE_MISMATCH_MESSAGE,
              code: 'X64_ONLY_ARCHITECTURE_MISMATCH' }, { status: 400 });
          }
          if (item.x64Only === false) {
            return NextResponse.json({ error: X64_ONLY_SAME_APP_REVERT_MESSAGE,
              code: 'X64_ONLY_CANNOT_BE_REVERTED' }, { status: 400 });
          }
          item.x64Only = true;
        }
      } catch {
        return NextResponse.json({ error: 'Could not verify the update target',
          code: 'SAME_APP_TARGET_UNAVAILABLE', retryable: true }, { status: 503 });
      }
    }
    // Persist the opt-in only when it is on, so apps that never opted in carry no key.
    for (const item of win32Items) {
      if (item.x64Only !== true) delete item.x64Only;
    }
    if (win32Items.some(item => item.updateMode === 'sameApp') && getFeatureFlags().localPackager) {
      return NextResponse.json({ error: 'Content replacement requires GitHub Actions packaging' }, { status: 400 });
    }

    // Publisher licence agreements are accepted per tenant, never per cart.
    // Record the acceptance that authorized each curated job for audit; the
    // dispatch and local packager claim paths verify it again.
    for (const item of win32Items) {
      delete item.curatedLicenceAcceptance;
      if (item.sourceType !== 'curated') continue;
      try {
        const acceptance = await assertCuratedLicenceAccepted(tenantId, item.wingetId, db);
        if (acceptance) item.curatedLicenceAcceptance = acceptance;
      } catch (error) {
        if (!(error instanceof CuratedLicenceError)) throw error;
        return NextResponse.json({
          error: 'Licence agreement required',
          message: error.message,
          code: error.code,
          attestation: error.attestation,
          package: { wingetId: item.wingetId, displayName: item.displayName, version: item.version },
        }, { status: 409 });
      }
    }

    const catalogWin32Items = win32Items.filter(
      (item) => item.sourceType !== 'custom' && typeof item.wingetId === 'string'
    );
    const eligibilityBlocks = supabaseServerConfigured
      ? await getPackageEligibilityBlocks(
          createServerClient(),
          catalogWin32Items.map((item) => item.wingetId)
        )
      : [];
    if (eligibilityBlocks.length > 0) {
      const block = eligibilityBlocks[0];
      const blockedItem = catalogWin32Items.find(
        (item) => item.wingetId === block.wingetId
      );
      return NextResponse.json({
        error: 'App unavailable',
        message: PACKAGE_UNAVAILABLE_MESSAGE,
        code: 'PACKAGE_UNAVAILABLE',
        package: {
          wingetId: block.wingetId,
          displayName: blockedItem?.displayName || block.wingetId,
          version: blockedItem?.version,
        },
      }, { status: 409 });
    }

    // Apply reviewed behavior constraints before preflight, QA identity, job
    // persistence, and Intune run-as selection so every packaging route uses
    // the same effective scope. Custom packages remain fully user-controlled.
    for (const item of win32Items) {
      if (
        item.sourceType !== 'custom' &&
        typeof item.wingetId === 'string' &&
        item.wingetId.trim()
      ) {
        item.installScope = resolveApplicationInstallScope(
          item.wingetId,
          item.installScope
        );
      }
    }

    // Validate installer URLs for win32 items. Custom apps (issue #109)
    // require HTTPS. Preserve HTTP support for trusted catalog sources, whose
    // manifest and hash are verified separately before dispatch.
    for (const item of win32Items) {
      const isCustom = isCustomPackage(item);
      if (!isValidInstallerUrl(item.installerUrl, { allowHttp: !isCustom })) {
        return NextResponse.json(
          {
            error: `Invalid installer URL for "${item.displayName || item.wingetId}": the installer URL must be a valid ${isCustom ? 'HTTPS' : 'http or https'} URL`,
          },
          { status: 400 }
        );
      }
      if (isCustom && item.installerType !== 'msix' && hasMsixExtension(item.installerUrl)) {
        return NextResponse.json({ error: 'Choose MSIX as the installer type for an MSIX package or bundle.' }, { status: 400 });
      }
      if (isCustom && item.installerType === 'msix') {
        if (!isMsixInstallerPath(item.installerUrl)) return NextResponse.json({ error: MSIX_URL_ERROR }, { status: 400 });
        item.psadtConfig = { ...item.psadtConfig, verifyInstall: false };
      }
      const installerSha256 = item.installerSha256?.trim() || '';
      if (installerSha256 && !isValidSha256(installerSha256)) {
        return NextResponse.json(
          {
            error: `Invalid installer SHA256 for "${item.displayName || item.wingetId}": expected a 64-character hexadecimal value`,
          },
          { status: 400 }
        );
      }
      // Catalog packages must retain their trusted manifest hash. Custom apps
      // may omit it and have the packaging runner calculate it after download.
      if (!installerSha256 && item.sourceType !== 'custom') {
        return NextResponse.json(
          {
            error: `Missing installer SHA256 for "${item.displayName || item.wingetId}": catalog packages require a trusted manifest hash`,
          },
          { status: 400 }
        );
      }
      if (item.sourceType === 'custom') {
        const packagingContract = evaluatePackagingContract({
          wingetId: item.wingetId,
          sourceType: item.sourceType,
          installerType: item.installerType,
          silentArgs: extractSilentSwitches(
            item.installCommand,
            item.installerType,
            item.nestedInstallerType,
            { explicitOverride: isExplicitInstallCommandOverride(item.installCommand, item.psadtConfig) }
          ),
          nestedInstallerType: item.nestedInstallerType,
          nestedInstallerFiles: item.nestedInstallerPath ? [item.nestedInstallerPath] : [],
        });
        if (!packagingContract.valid) {
          return NextResponse.json({
            error: 'Installer validation blocked this deployment',
            message: packagingContract.message,
            code: 'SILENT_INSTALL_UNAVAILABLE',
          }, { status: 400 });
        }
      }
    }

    // Re-resolve catalog metadata from the live trusted manifest after the
    // requested scope has been finalized. This prevents a stale cart command
    // from combining a machine deployment with a per-user installer (or the
    // reverse). Explicit PSADT command overrides remain authoritative.
    const trustedInstallersByItem = new Map<Win32CartItem, NormalizedInstaller[]>();
    for (let i = 0; i < win32Items.length; i += 2) {
      const batch = win32Items.slice(i, i + 2);
      const reconciliationResults = await Promise.allSettled(
        batch.map(async (item) => {
          if (
            item.sourceType === 'custom' ||
            typeof item.wingetId !== 'string' ||
            !item.wingetId.trim()
          ) return null;
          const reconciled = await reconcileCatalogInstaller(item);
          Object.assign(item, reconciled.item);
          trustedInstallersByItem.set(item, reconciled.trustedInstallers);
          return reconciled;
        })
      );

      const failedIndex = reconciliationResults.findIndex(
        (result) => result.status === 'rejected'
      );
      if (failedIndex !== -1) {
        const failed = reconciliationResults[failedIndex] as PromiseRejectedResult;
        const failedItem = batch[failedIndex];
        const error = failed.reason;
        if (error instanceof UninstallDetectionError) {
          return NextResponse.json({ error: `${failedItem.displayName || failedItem.wingetId}: ${error.message}` }, { status: 400 });
        }
        if (error instanceof InstallerPreflightError) {
          console.warn('Installer selection blocked before dispatch', {
            requestId: request.headers.get('x-vercel-id'),
            wingetId: failedItem.wingetId,
            version: failedItem.version,
            code: error.code,
            retryable: error.retryable,
          });
          if (error.retryable) {
            console.error('[package-unavailable]', { stage: 'manifest', reason: 'retryable_installer_validation' });
          }
          return NextResponse.json({
            error: 'Installer validation blocked this deployment',
            message: error.message,
            code: error.code,
            retryable: error.retryable,
            package: {
              wingetId: failedItem.wingetId,
              displayName: failedItem.displayName || failedItem.wingetId,
              version: failedItem.version,
            },
            expectedSha256: failedItem.installerSha256?.toUpperCase(),
            actualSha256: error.actualSha256,
          }, { status: error.retryable ? 503 : 409 });
        }
        throw error;
      }
    }

    // Reconciliation can switch the install scope even when the URL and hash match.
    for (const [item, account] of liveAccounts) {
      const message = sameAppScopeChangeMessage(account, item.installScope);
      if (message) {
        return NextResponse.json({
          error: message,
          code: 'SAME_APP_RUN_AS_ACCOUNT_CHANGE',
          package: { wingetId: item.wingetId, displayName: item.displayName || item.wingetId, version: item.version },
          retryable: false,
        }, { status: 409 });
      }
    }

    // Trusted manifest reconciliation can change the effective installer type.
    for (const item of win32Items) {
      if (item.psadtConfig?.customDetection && !canUseCustomDetection(item)) {
        return NextResponse.json({ error: 'Custom detection is not supported for this resolved installer' }, { status: 400 });
      }
    }

    // Enforce installer health before creating job rows. Work in pairs to
    // bound outbound bandwidth for a ten-app cart while keeping normal
    // batches responsive.
    for (let i = 0; i < win32Items.length; i += 2) {
      const preflightResults = await Promise.allSettled(
        win32Items.slice(i, i + 2).map((item) => {
          const executionInstallerUrl = applyInstallerUrlOverride(
            item.wingetId,
            item.version,
            item.architecture || '',
            item.installerUrl,
          );
          return enforceInstallerPreflight({
            wingetId: item.wingetId,
            version: item.version,
            architecture: item.architecture,
            installerUrl: executionInstallerUrl,
            manifestInstallerUrl: item.installerUrl,
            installerSha256: item.installerSha256,
            installerType: item.installerType,
            installScope: item.installScope,
            sourceType: item.sourceType,
          },
          trustedInstallersByItem.get(item),
          );
        }),
      );

      const failedIndex = preflightResults.findIndex((result) => result.status === 'rejected');
      if (failedIndex !== -1) {
        const failed = preflightResults[failedIndex] as PromiseRejectedResult;
        const failedItem = win32Items[i + failedIndex];
        const error = failed.reason;
        if (error instanceof InstallerPreflightError) {
          console.warn('Installer preflight blocked before dispatch', {
            requestId: request.headers.get('x-vercel-id'),
            wingetId: failedItem.wingetId,
            version: failedItem.version,
            code: error.code,
            retryable: error.retryable,
          });
          if (error.retryable) {
            console.error('[package-unavailable]', { stage: 'installer_preflight', reason: 'retryable_installer_validation' });
          }
          return NextResponse.json({
            error: 'Installer validation blocked this deployment',
            message: error.message,
            code: error.code,
            retryable: error.retryable,
            package: {
              wingetId: failedItem.wingetId,
              displayName: failedItem.displayName || failedItem.wingetId,
              version: failedItem.version,
            },
            expectedSha256: failedItem.installerSha256?.toUpperCase(),
            actualSha256: error.actualSha256,
          }, { status: error.retryable ? 503 : 409 });
        }
        throw error;
      }
    }

    if (checkpoint) {
      const item = win32Items[0];
      const stored = checkpoint.package_config as Record<string, import('@/types/database').Json>;
      const repair = checkpoint.status === 'deployed' || stored.localConfigurationRepair === true;
      const localRepairSteps = checkpoint.status === 'deployed'
        ? repairStepsFromWarnings(stored, checkpoint.warnings) : storedRepairSteps(stored);
      if (repair && !localRepairSteps) {
        return NextResponse.json({ error: 'Cannot identify pending configuration. Check the published app in Intune.' }, { status: 409 });
      }
      const historyMatches = repair
        ? (await db.uploadHistory.getLatest(userId, tenantId, checkpoint.winget_id,
          { packagingJobId: checkpoint.id }))?.intune_app_id === checkpoint.intune_app_id
        : !(await db.uploadHistory.hasForJob(checkpoint.id));
      // The packager reads the original row. Never validate a replacement installer
      // and then release a different payload. Claim-time QA still gates this job.
      if (!item || !historyMatches || checkpoint.winget_id !== item.wingetId || checkpoint.version !== item.version ||
          checkpoint.installer_url !== item.installerUrl || checkpoint.installer_type !== item.installerType ||
          (checkpoint.architecture || 'x64') !== (item.architecture || 'x64') ||
          (checkpoint.install_scope ?? '') !== (item.installScope ?? '') ||
          (checkpoint.installer_sha256 ?? '').toLowerCase() !== (item.installerSha256 ?? '').toLowerCase()) {
        return NextResponse.json({ error: 'The original deployment could not be verified. Check Intune before retrying.' }, { status: 409 });
      }
      const resumed = await db.jobs.update(checkpoint.id, {
        ...waitingForRecovery, app_source: 'win32',
        ...(!supabaseServerConfigured ? { progress_message: null } : {}),
        packaging_completed_at: null, upload_started_at: null,
        completed_at: null, error_message: null,
        ...(!publicationVersion(checkpoint) && { error_code: null, error_details: null }),
        error_stage: null, error_category: null,
        ...(repair ? { package_config: { ...stored, localConfigurationRepair: true, localRepairSteps } } : {}),
      }, {
        user_id: userId, tenant_id: tenantId, status: checkpoint.status, updated_at: checkpoint.updated_at,
        packager_id: checkpoint.packager_id, intune_app_id: checkpoint.intune_app_id,
        archived_at: null, cancelled_at: null,
      });
      if (!resumed) return NextResponse.json({ error: 'Deployment changed. Refresh Uploads.' }, { status: 409 });
      return NextResponse.json({ success: true, jobs: [{ id: resumed.id, status: resumed.status }] });
    }

    const jobs: PackagingJobRecord[] = [];
    const errors: { variant?: 'standard' | 'companion'; wingetId: string; itemId?: string; error: string; code?: string; jobId?: string }[] = [];
    // Store results already have their own redacted log line (#2245). The generic loop below
    // would add the job id, version, status or the customer message, so it skips these entries.
    const storeLogged = new Set<object>();
    // Keep database diagnostics out of logs without changing the response.
    const databaseFailures = new Map<object, string>();

    // ========================================================================
    // Handle Store apps - deploy synchronously via Graph API (no packaging)
    // ========================================================================
    if (storeItems.length > 0) {
      let accessToken: string | undefined;
      try {
        const tokenResult = await acquireGraphToken(tenantId);
        accessToken = tokenResult.accessToken;
      } catch (error) {
        // The upstream failure text can carry tenant details, so nothing from it is logged.
        console.error(`[Package] Store token acquisition failed for ${storeItems.map(item => logValue(item.wingetId, 64)).join(', ')} (code: STORE_TOKEN_FAILED)`);
        // If token fails, mark all store items as errors with a fixed message
        for (const item of storeItems) {
          const tokenError = {
            wingetId: item.wingetId,
            itemId: item.id,
            error: STORE_TOKEN_FAILURE_MESSAGE,
          };
          storeLogged.add(tokenError);
          errors.push(tokenError);
        }
      }

      if (accessToken) {
        // Item index -> job id for Store deployments that failed after their job was recorded.
        // Such a failure may have left an Intune app behind, so the response names the job.
        const failedStoreJobIds = new Map<number, string>();
        const storeResults = await Promise.allSettled(
          storeItems.map(async (item, itemIndex) => {
            const jobId = crypto.randomUUID();

            // Create job record (store apps have no installer fields)
            const jobRecord = await db.jobs.create({
              id: jobId,
              user_id: userId,
              user_email: userEmail,
              tenant_id: tenantId,
              winget_id: item.wingetId,
              version: item.version,
              display_name: item.displayName,
              publisher: item.publisher,
              package_config: item as unknown as import('@/types/database').Json,
              status: 'uploading',
              progress_percent: 50,
              app_source: 'store',
            } as Record<string, unknown>);

            if (!jobRecord) throw new Error('Failed to create job record');

            try {
              // Deploy via Graph API
              const result = await deployStoreApp(item, accessToken!, {
                tenantId,
                deadline: requestStartedAt + maxDuration * 1000 - STORE_DEPLOY_RESERVE_MS,
              });

              // Mark as deployed
              await db.jobs.update(jobId, {
                status: 'deployed',
                progress_percent: 100,
                intune_app_id: result.intuneAppId,
                intune_app_url: result.intuneAppUrl,
                ...(result.warnings?.length ? { warnings: result.warnings } : {}),
                completed_at: new Date().toISOString(),
              });

              // A removal marker may already own this ID. Never replace it or undo deployment.
              try {
                await db.uploadHistory.create({
                  id: jobId,
                  packaging_job_id: jobId,
                  user_id: userId,
                  winget_id: item.wingetId,
                  version: item.version,
                  display_name: item.displayName,
                  publisher: item.publisher,
                  intune_app_id: result.intuneAppId,
                  intune_app_url: result.intuneAppUrl,
                  intune_tenant_id: tenantId,
                });
              } catch {
                console.error('Store deployment', 'UPLOAD_HISTORY_WRITE_FAILED');
              }

              return {
                jobId,
                item,
                result,
                createdAt: jobRecord.created_at || new Date().toISOString(),
              };
            } catch (deployError) {
              failedStoreJobIds.set(itemIndex, jobId);
              // Mark job as failed so it doesn't stay stuck in 'uploading'
              await db.jobs.update(jobId, {
                status: 'failed',
                progress_percent: 0,
                ...storeDeployFailureFields(deployError),
                completed_at: new Date().toISOString(),
              }).catch(() => {}); // Best-effort cleanup
              throw deployError;
            }
          })
        );

        for (let i = 0; i < storeResults.length; i++) {
          const result = storeResults[i];
          if (result.status === 'fulfilled') {
            const { jobId, item, createdAt } = result.value;
            const deployedJob: PackagingJobRecord = {
              id: jobId,
              user_id: userId,
              tenant_id: tenantId,
              winget_id: item.wingetId,
              version: item.version,
              display_name: item.displayName,
              publisher: item.publisher,
              status: 'deployed',
              package_config: item,
              created_at: createdAt,
            };
            storeLogged.add(deployedJob);
            jobs.push(deployedJob);
            // Only the Store app id and the HTTP status. No job id, version or internal status.
            console.info(`[Package] Store deploy succeeded for ${logValue(item.wingetId, 64)} (status: 200)`);
          } else {
            const failedJobId = failedStoreJobIds.get(i);
            const failedCode = storeDeployErrorCode(result.reason);
            // Only the Store app id, code and Graph status are logged. No body, tenant or user detail.
            const failedStatus = result.reason instanceof StoreDeployError ? result.reason.graphStatus : undefined;
            console.error(`[Package] Store deploy failed for ${logValue(storeItems[i]?.wingetId ?? 'unknown', 64)} (code: ${failedCode}, status: ${failedStatus ?? 'none'})`);
            const storeError = {
              wingetId: storeItems[i]?.wingetId || 'unknown',
              // The cart marks only this item, since user and system variants share a wingetId.
              itemId: storeItems[i]?.id,
              // A fixed message per code, never the upstream detail.
              error: failedJobId ? storeDeployUserMessage(failedCode) : 'The Microsoft Store deployment could not be started. Try again.',
              // The stored code tells the cart whether the Intune app may already exist.
              ...(failedJobId ? { code: failedCode, jobId: failedJobId } : {}),
            };
            storeLogged.add(storeError);
            errors.push(storeError);
          }
        }
      }
    }

    // ========================================================================
    // Handle Win32 apps - existing packaging pipeline
    // ========================================================================
    if (win32Items.length > 0) {
      // Check if packaging pipeline is configured
      const config = getAppConfig();
      const features = getFeatureFlags();
      const isLocalPackagerMode = features.localPackager;

      if (!features.pipeline) {
        for (const item of win32Items) {
          errors.push({ wingetId: item.wingetId, error: 'Packaging pipeline not configured' });
        }
      } else if (!isLocalPackagerMode && !isGitHubActionsConfigured()) {
        for (const item of win32Items) {
          errors.push({ wingetId: item.wingetId, error: 'GitHub Actions packaging service not configured' });
        }
      } else {
        // Get callback URL from environment (only used in GitHub mode)
        const config2 = getAppConfig();
        const baseUrl = config2.app.url || (process.env.VERCEL_URL
          ? `https://${process.env.VERCEL_URL}`
          : 'http://localhost:3000');
        const callbackUrl = `${baseUrl}/api/package/callback`;

        const pendingDispatches: {
          item: Win32CartItem;
          updateOnly: boolean;
          jobId: string;
          createdAt: string;
        }[] = [];

        // Items built without a description (e.g. from a search result) get the
        // catalog one (#2163). Resolved once for the whole cart, in parallel under a
        // single short deadline, so a slow catalog never delays dispatch: ids that
        // have not answered keep the generic text. Same-app updates keep their
        // current payload and custom apps have no catalog entry.
        const catalogDescriptions = await resolveCatalogDescriptions(
          win32Items
            .filter((item) => needsCatalogDescription(item.description, item))
            .map((item) => item.wingetId)
        );

        // Phase 1: Create all win32 job records
        for (const item of win32Items) {
          try {
            if (item.sourceType !== 'custom') {
              const requestedPsadtConfig = item.psadtConfig || DEFAULT_PSADT_CONFIG;
              let detectionRules = requestedPsadtConfig.customDetection || requestedPsadtConfig.uninstallRegistryDetection === true ? item.detectionRules : normalizeCatalogDetectionRules({
                detectionRules: item.detectionRules,
                fallbackDetectionRules: requestedPsadtConfig.detectionRules,
                wingetId: item.wingetId,
                version: item.version,
                installScope: item.installScope,
                markerPath: requestedPsadtConfig.registryMarkerPath,
                installerType: item.nestedInstallerType || item.installerType,
              });
              const inferredMarkerPath = requestedPsadtConfig.customDetection || requestedPsadtConfig.uninstallRegistryDetection === true || requestedPsadtConfig.registryMarkerPath
                ? null
                : inferSavedCustomMarkerPath({
                    detectionRules,
                    wingetId: item.wingetId,
                    version: item.version,
                    installScope: item.installScope,
                  });
              const effectivePsadtConfig = inferredMarkerPath
                ? { ...requestedPsadtConfig, registryMarkerPath: inferredMarkerPath }
                : requestedPsadtConfig;
              if (inferredMarkerPath) {
                detectionRules = normalizeCatalogDetectionRules({
                  detectionRules,
                  wingetId: item.wingetId,
                  version: item.version,
                  installScope: item.installScope,
                  markerPath: inferredMarkerPath,
                  installerType: item.nestedInstallerType || item.installerType,
                });
              }
              item.detectionRules = detectionRules;
              item.psadtConfig = applyApplicationPackagingAdapter(
                item.wingetId,
                { ...effectivePsadtConfig, detectionRules }
              );
            }
            // Stored on the job (item is the package_config) so held jobs and
            // retries send the same text.
            if (needsCatalogDescription(item.description, item)) {
              const description = catalogDescriptions.get(item.wingetId);
              if (description !== undefined) item.description = description;
            }
            const installerSha256 = item.installerSha256?.trim() || '';
            const qaDemand = isQaMaintenanceMode() || item.sourceType === 'custom' || !supabaseServerConfigured
              ? null
              : await ensureQaDemand(createServerClient(), {
                  wingetId: item.wingetId,
                  displayName: item.displayName,
                  publisher: item.publisher || 'Unknown Publisher',
                  version: item.version,
                  architecture: item.architecture,
                  installerUrl: item.installerUrl,
                  installerSha256,
                  installerType: item.installerType,
                  nestedInstallerType: item.nestedInstallerType,
                  nestedInstallerPath: item.nestedInstallerPath,
                  silentSwitches: extractSilentSwitches(
                    item.installCommand,
                    item.installerType,
                    item.nestedInstallerType,
                    { explicitOverride: isExplicitInstallCommandOverride(item.installCommand, item.psadtConfig) }
                  ),
                  installerSuccessCodes: item.installerSuccessCodes,
                  uninstallCommand: item.uninstallCommand,
                  installScope: item.installScope,
                  psadtConfig: JSON.stringify(withoutTenantCompanyMarker(item.psadtConfig)),
                  detectionRules: JSON.stringify(item.detectionRules || []),
                  priority: QA_PRIORITY_CUSTOMER,
                  demandSource: 'customer',
                });
            const qaDeferred = qaDemand?.state === 'waiting' && isDeferredCustomerQaEnabled();
            // This is display classification of an existing exact block only.
            // An unavailable lookup retains the original closed QA disposition.
            const unsupportedMessage = qaDemand?.state === 'failed' && !qaDemand.candidateId
              ? unsupportedDependencyMessage(await getPackageCompatibilityBlock(createServerClient(), {
                  wingetId: item.wingetId, version: item.version, architecture: item.architecture || 'x64', installerSha256,
                }).catch(() => null)) : null;
            const unavailable = qaDemand?.state === 'failed' && !qaDemand.candidateId && !unsupportedMessage
              ? knownUnavailableDisposition(qaDemand.failureSummary, { architecture: item.architecture }) : null;
            // Self-hosted installs have no QA pipeline, so local jobs must remain pollable.
            const initialStatus = isLocalPackagerMode && !supabaseServerConfigured
              ? 'queued'
              : qaDemand?.state === 'waiting' && !qaDeferred
                ? 'awaiting_qa'
                : qaDemand?.state === 'failed'
                  ? unsupportedMessage || unavailable ? 'failed' : 'qa_failed'
                  : 'queued';
            const now = new Date().toISOString();

            const jobData: Parameters<typeof db.jobs.create>[0] = {
              user_id: userId,
              user_email: userEmail,
              tenant_id: tenantId,
              winget_id: item.wingetId,
              version: item.version,
              display_name: item.displayName,
              publisher: item.publisher,
              architecture: item.architecture,
              installer_type: item.installerType,
              installer_url: item.installerUrl,
              installer_sha256: installerSha256,
              install_command: item.installCommand,
              uninstall_command: item.uninstallCommand,
              install_scope: item.installScope,
              detection_rules: item.detectionRules as unknown as import('@/types/database').Json,
              status: initialStatus,
              status_message: qaDemand?.state === 'waiting'
                ? qaDeferred
                  ? 'Preparing deployment while installation validation remains scheduled'
                  : 'Waiting for installation validation before deployment'
                : qaDemand?.state === 'failed'
                  ? unsupportedMessage || unavailable?.message || qaDemand.failureSummary?.trim() || 'This app did not pass the isolated installation test.'
                  : null,
              progress_percent: 0,
              execution_profile_sha256: qaDemand?.identity.executionProfileSha256 || null,
              presentation_profile_sha256: qaDemand?.identity.presentationProfileSha256 || null,
              qa_candidate_id: qaDemand?.candidateId || null,
              qa_requested_at: qaDemand ? now : null,
              qa_completed_at: qaDemand?.state === 'passed' ? now : null,
              error_message: qaDemand?.state === 'failed'
                ? unsupportedMessage || unavailable?.message || qaDemand.failureSummary?.trim() || 'This app did not pass the isolated installation test.'
                : null,
              error_code: qaDemand?.state === 'failed' ? unsupportedMessage ? 'DEPENDENCY_NOT_SUPPORTED' : unavailable?.code || 'QA_FAILED_EXECUTION_PROFILE' : null,
              error_stage: qaDemand?.state === 'failed' ? 'validation' : null,
              error_category: qaDemand?.state === 'failed' ? unsupportedMessage || unavailable ? 'validation' : 'installer' : null,
              ...(unsupportedMessage || unavailable ? { completed_at: now } : {}),
            };

            const candidates = item.updateMode !== 'sameApp' && item.separateUpdateOnlyApp === true &&
              Array.isArray(item.assignments) ? item.assignments : [];
            const { standard: standardAssignments, companion: updateAssignments } = splitAssignments(candidates);
            const split = mixesUpdateOnly(candidates);
            // A new pair must be addressable even when both insert responses are lost.
            if ((split || item.splitSiblingJobId !== undefined) && (typeof item.id !== 'string' || !item.id.trim())) {
              errors.push({ wingetId: item.wingetId, error: 'Split deployments require a cart item ID.' });
              continue;
            }
            let siblingStandardId: string | undefined;
            let siblingCompanionOf: string | undefined;
            if (item.splitSiblingJobId !== undefined) {
              const sibling = typeof item.splitSiblingJobId === 'string'
                ? await db.jobs.getById(item.splitSiblingJobId) : null;
              const config = sibling?.package_config as (Partial<Win32CartItem> & { updateOnlyCompanionOf?: string; splitStandardJobId?: string }) | null;
              const role = splitAppRole(config);
              if (!split && sibling && sibling.id === item.splitSiblingJobId && sibling.user_id === userId && sibling.tenant_id === tenantId &&
                  sibling.winget_id === item.wingetId && sibling.version === item.version &&
                  config?.id === item.id && config?.separateUpdateOnlyApp && !companionRetry && !retrySplitStandardJobId) {
                if (role === 'standard' && updateAssignments.length) {
                  siblingStandardId = config.splitStandardJobId ?? sibling.id;
                }
                if (role === 'companion' && standardAssignments.some(a => a.type !== 'exclusionGroup')) {
                  siblingCompanionOf = config.updateOnlyCompanionOf;
                }
              }
              if (!siblingStandardId && !siblingCompanionOf) {
                errors.push({ wingetId: item.wingetId, itemId: item.id, error: 'Could not verify the other split deployment.' });
                continue;
              }
              delete item.splitSiblingJobId;
            }
            // A retry sends the saved standard job, whose Update Only assignments
            // were already moved to the companion.
            const retryingSplitStandard = retrySplitStandardJobId !== undefined &&
              standardAssignments.some(a => a.type !== 'exclusionGroup') &&
              !updateAssignments.some(a => a.type !== 'exclusionGroup');
            if (!split && !siblingStandardId && !siblingCompanionOf && !retryingSplitStandard) delete item.separateUpdateOnlyApp;
            const productCode = item.detectionRules?.find(rule => rule.type === 'msi')?.productCode;
            const companionName = `${item.intuneDisplayName ?? item.displayName} (Update Only)`;
            if ((split || siblingStandardId) && !normalizeIntuneDisplayName(companionName).ok) {
              errors.push({ wingetId: item.wingetId, itemId: item.id, error: 'Shorten the app name to publish an Update Only companion.' });
              continue;
            }

            // Regenerate the installation check before either worker can map
            // Update Only to a required assignment, even for an older cart.
            if (item.updateMode !== 'sameApp' && (companionRetry || item.assignments?.some(assignment => assignment.intent === 'updateOnly'))) {
              item.requirementRules = refreshUpdateOnlyRequirementRules(
                item.displayName, item.installerType, item.version, true, item.requirementRules, productCode, item,
              );
            }

            const retryId = retrySplitStandardJobId ?? retryCompanionJobId;
            const splitId = (role: string) => retryId
              ? retryJobKey(userId, tenantId, item.wingetId, item.version, retryId, role)
              : splitJobId(userId, tenantId, item.wingetId, item.version, 'cart', item.id, role);
            // Each generation is keyed by its immediate predecessor, including hidden attempts.
            let jobId: string;
            if (retryJobId) {
              jobId = retryJobKey(userId, tenantId, item.wingetId, item.version, retryJobId, 'ordinary');
            } else if (contentReplacementId) {
              jobId = contentReplacementId;
            } else if (item.updateMode === 'sameApp') {
              // Content updates bypass duplicate detection in Intune. Older
              // callers without cart IDs share one key per target and version.
              const cartId = typeof item.id === 'string' && item.id.trim() ? item.id : '';
              jobId = splitJobId(userId, tenantId, item.wingetId, item.version, 'content', item.targetIntuneAppId!, cartId);
            } else {
              jobId = item.separateUpdateOnlyApp || companionRetry
                ? splitId(companionRetry ? 'companion' : 'standard') : crypto.randomUUID();
            }
            const variants = split || siblingStandardId || siblingCompanionOf ? [
              { id: jobId, item: { ...item, ...(siblingCompanionOf ? { splitStandardJobId: siblingCompanionOf } : {}), assignments: standardAssignments,
                requirementRules: removeUpdateOnlyRequirementRules(item.requirementRules, productCode) } },
              { id: splitId('companion'), item: { ...item, assignments: updateAssignments,
                intuneDisplayName: companionName, updateOnlyCompanion: true, updateOnlyCompanionOf: siblingStandardId ?? jobId,
                requirementRules: refreshUpdateOnlyRequirementRules(
                  item.displayName, item.installerType, item.version, true, item.requirementRules, productCode, item,
                ),
              } },
            ].filter(({ item }) => siblingStandardId ? splitAppRole(item) === 'companion'
              : siblingCompanionOf ? splitAppRole(item) === 'standard' : true) : [{ id: jobId, item: {
              ...item,
              ...companionRetry,
              ...(retryingSplitStandard && splitStandardJobId ? { splitStandardJobId } : {}),
            } }];

            for (const variantJob of variants) {
              let { id: jobId, item } = variantJob;
              const variant = splitAppRole(item);
              const recoverable = !!variant || !!retryJobId || item.updateMode === 'sameApp';
              const pending = variant ? splitDispatchPending : retryDispatchPending;
              const claimDispatch = recoverable && !isLocalPackagerMode && initialStatus === 'queued';
              let jobRecord: PackagingJob | null = null;
              let recovered = false;
              let updateOnly: boolean;
              try {
                updateOnly = updateOnlyForDispatch(item);
                // A cart replay can advance the same retry chain as an explicit
                // retry. Include automatic and archived attempts in both paths.
                const history = variant === 'companion' && (contentReplacementId || (item.updateMode !== 'sameApp' && !companionRetry))
                  ? await companionAttempts(supabaseServerConfigured ? createServerClient() : null,
                    { user_id: userId, tenant_id: tenantId, winget_id: item.wingetId }, item.version)
                  : [];
                for (let attempt = 0; ; attempt++) {
                  const insert = {
                    ...jobData, id: jobId, package_config: item as unknown as import('@/types/database').Json,
                    ...(claimDispatch ? { status_message: pending } : {}),
                  };
                  const blocked = companionInProgress(history.filter(row => row.id !== jobId));
                  try {
                    // Walk existing records to recover an exact acknowledgement,
                    // but do not insert a replacement or take a new dispatch claim.
                    if (blocked) throw new DeploymentRecoveryError(companionActive.skipReason);
                    jobRecord = await db.jobs.create(insert);
                    if (recoverable && jobRecord && !matchesJobInsert(jobRecord, insert)) {
                      throw new DeploymentRecoveryError('Could not verify the saved deployment.');
                    }
                    if (jobRecord || !recoverable) break;
                    throw new Error('Failed to create job record');
                  } catch (error) {
                    if (!recoverable) throw error;
                    const saved = await db.jobs.getById(jobId);
                    if (!saved || !matchesJobInsert(saved, insert)) throw error;
                    const succeeded = SUCCEEDED_DEPLOYMENT_STATUSES.includes(saved.status);
                    if (!succeeded && splitResultUncertain(saved)) throw new DeploymentRecoveryError(deploymentUncertain);
                    // Retrying the replacement directly must reserve the same ID
                    // as walking here from the original job or cart.
                    if (['failed', 'qa_failed', 'cancelled'].includes(saved.status)) {
                      const splitCreate = variant && item.updateMode !== 'sameApp';
                      if (!splitCreate && (!(retryJobId || contentReplacementId) || !canAdvanceHiddenRetry(saved))) {
                        throw new DeploymentRecoveryError('This retry already finished. Refresh Deployments and check the latest attempt.');
                      }
                      if (initialStatus === 'failed' || initialStatus === 'qa_failed') {
                        throw new DeploymentRecoveryError(jobData.status_message || 'Installation validation failed.');
                      }
                      if (attempt >= 20) throw new DeploymentRecoveryError(variant
                        ? 'Split retry limit reached. Check Deployments.' : 'Deployment retry limit reached. Check Deployments.');
                      if (variant === 'standard') item = { ...item,
                        splitStandardJobId: splitStandardJobId ?? siblingCompanionOf ?? variantJob.id };
                      jobId = retryJobKey(userId, tenantId, item.wingetId, item.version, jobId, variant ?? 'ordinary');
                      continue;
                    }
                    if (!succeeded && (saved.archived_at || saved.cancelled_at || !ACTIVE_DEPLOYMENT_STATUSES.includes(saved.status))) {
                      throw new DeploymentRecoveryError(deploymentUncertain);
                    }
                    if (blocked && (contentReplacementId || (saved.status === 'queued' && saved.status_message === pending))) throw error;
                    jobRecord = saved;
                    recovered = true;
                    break;
                  }
                }

                if (!jobRecord) {
                  errors.push({ wingetId: item.wingetId, itemId: item.id, error: 'Failed to create job record' });
                  continue;
                }

                // Both the inserter and a concurrent replay may see a queued
                // row without run IDs. Only one can consume the pending marker.
                let dispatchOwned = false;
                if (claimDispatch && jobRecord.status === 'queued' && jobRecord.status_message === pending) {
                  const claim = await claimJobDispatch(db.jobs, jobRecord, pending, jobData.status_message ?? null);
                  jobRecord = claim.stored;
                  dispatchOwned = !!claim.owned;
                }
                if (recoverable && (claimDispatch ? !dispatchOwned : recovered)) {
                  jobs.push({ id: jobId, user_id: userId, tenant_id: tenantId, winget_id: item.wingetId,
                    version: item.version, display_name: item.displayName, publisher: item.publisher,
                    status: jobRecord.status, package_config: item, created_at: jobRecord.created_at });
                  continue;
                }
              } catch (error) {
                if (retryJobId || contentReplacementId) {
                  const message = error instanceof DeploymentRecoveryError ? error.message
                    : 'Could not verify this retry. Refresh Deployments before trying again.';
                  return NextResponse.json({ error: message }, { status: error instanceof DeploymentRecoveryError ? 409 : 503 });
                }
                if (!recoverable) throw error;
                const failure: typeof errors[number] = { wingetId: item.wingetId, itemId: item.id, variant: variant ?? undefined,
                  error: error instanceof DeploymentRecoveryError ? error.message : 'Failed to create job record' };
                const text = databaseErrorText(error);
                if (text) databaseFailures.set(failure, text);
                errors.push(failure);
                continue;
              }

              if ((qaDemand?.state === 'waiting' && !qaDeferred) || qaDemand?.state === 'failed') {
                jobs.push({
                  id: jobId,
                  user_id: userId,
                  tenant_id: tenantId,
                  winget_id: item.wingetId,
                  version: item.version,
                  display_name: item.displayName,
                  publisher: item.publisher,
                  status: initialStatus,
                  package_config: item,
                  created_at: jobRecord?.created_at || now,
                });
                continue;
              }

              // Local packager mode: leave passed/custom jobs queued for pickup.
              if (isLocalPackagerMode) {
                jobs.push({
                  id: jobId,
                  user_id: userId,
                  tenant_id: tenantId,
                  winget_id: item.wingetId,
                  version: item.version,
                  display_name: item.displayName,
                  publisher: item.publisher,
                  status: 'queued',
                  package_config: item,
                  created_at: jobRecord?.created_at || new Date().toISOString(),
                });
                continue;
              }

              pendingDispatches.push({
                item,
                updateOnly,
                jobId,
                createdAt: jobRecord?.created_at || new Date().toISOString(),
              });
            }
          } catch (error) {
            const failure = {
              wingetId: item.wingetId,
              error: error instanceof Error ? error.message : 'Unknown error',
            };
            const text = databaseErrorText(error);
            if (text) databaseFailures.set(failure, text);
            errors.push(failure);
          }
        }

        // Phase 2: Dispatch workflows. Upload execution is serialized per tenant
        // by the workflow concurrency group, preventing Intune URI/SAS bursts.
        const isBatch = pendingDispatches.length > 1;

        const dispatchIdentities = new Map<string, string>();
        const dispatchTimes = new Map<string, string>();
        const dispatchResults = await Promise.allSettled(
          pendingDispatches.map(async ({ item, updateOnly, jobId, createdAt }) => {
            const installerSha256 = item.installerSha256?.trim() || '';
            const workflowInputs: WorkflowInputs = {
              ...(item.updateMode === 'sameApp' ? { updateMode: 'sameApp', targetIntuneAppId: item.targetIntuneAppId } : {}),
              ...(updateOnly ? { updateOnly } : {}),
              jobId,
              tenantId,
              wingetId: item.wingetId,
              displayName: item.displayName,
              ...(item.intuneDisplayName ? { intuneDisplayName: item.intuneDisplayName } : {}),
              description: buildIntuneAppDescription({
                description: item.description,
                fallback: `Deployed via IntuneGet from Winget: ${item.wingetId}`,
              }),
              publisher: item.publisher,
              version: item.version,
              architecture: item.sourceType === 'custom' ? item.architecture || 'x64' : item.architecture,
              installerUrl: item.installerUrl,
              installerSha256,
              hashValidationMode: installerSha256 ? 'strict' : 'calculate',
              installerType: item.installerType,
              nestedInstallerType: item.nestedInstallerType,
              nestedInstallerPath: item.nestedInstallerPath,
              silentSwitches: extractSilentSwitches(
                item.installCommand,
                item.installerType,
                item.nestedInstallerType,
                { explicitOverride: isExplicitInstallCommandOverride(item.installCommand, item.psadtConfig) }
              ),
              installerSuccessCodes: item.installerSuccessCodes,
              uninstallCommand: item.uninstallCommand,
              callbackUrl,
              psadtConfig: item.psadtConfig ? JSON.stringify(withoutTenantCompanyMarker(item.psadtConfig)) : undefined,
              detectionRules: item.detectionRules ? JSON.stringify(item.detectionRules) : undefined,
              requirementRules: item.requirementRules ? JSON.stringify(item.requirementRules) : undefined,
              assignments: item.updateMode !== 'sameApp' && item.assignments
                ? JSON.stringify(
                    sanitizeAssignmentsForDispatch(
                      item.assignments,
                      Boolean(item.requirementRules?.length)
                    )
                  )
                : undefined,
              categories: item.updateMode !== 'sameApp' && item.categories ? JSON.stringify(item.categories) : undefined,
              espProfiles: item.updateMode !== 'sameApp' && item.espProfiles ? JSON.stringify(item.espProfiles) : undefined,
              relationships: item.updateMode !== 'sameApp' && item.relationships && item.relationships.length > 0
                ? JSON.stringify(item.relationships)
                : undefined,
              installScope: item.installScope,
              allowAvailableUninstall: item.updateMode !== 'sameApp' && typeof item.allowAvailableUninstall === 'boolean'
                ? item.allowAvailableUninstall
                : undefined,
              x64Only: item.x64Only === true ? true : undefined,
              forceCreate: item.forceCreate || forceCreate,
              qaOverride: item.sourceType === 'curated' ? false : isQaMaintenanceMode() || item.qaOverride,
              sourceType: item.sourceType,
              curatedReleaseId: item.curatedReleaseId,
            };

            const tracking = trackQueuedDispatch(db.jobs, jobId, () => dispatchTimes.get(jobId), isBatch);
            const triggerResult = await triggerPackagingWorkflow(
              workflowInputs,
              undefined,
              { skipRunCapture: isBatch, beforeRunCapture: tracking.beforeRunCapture, newJobAdmission: item.sourceType !== 'custom',
                beforeDispatch: async identity => { dispatchIdentities.set(jobId, identity); dispatchTimes.set(jobId, new Date().toISOString()); } }
            );

            await tracking.finish(triggerResult);

            return { item, jobId, createdAt, triggerResult };
          })
        );

        // Collect results from parallel dispatches
        for (let idx = 0; idx < dispatchResults.length; idx++) {
          const result = dispatchResults[idx];
          if (result.status === 'fulfilled') {
            const { item, jobId, createdAt } = result.value;
            jobs.push({
              id: jobId,
              user_id: userId,
              tenant_id: tenantId,
              winget_id: item.wingetId,
              version: item.version,
              display_name: item.displayName,
              publisher: item.publisher,
              status: 'packaging',
              package_config: item,
              created_at: createdAt,
            });
          } else {
            const dispatch = pendingDispatches[idx];
            const uncertainCode = result.reason instanceof WorkflowDispatchUnconfirmedError ? result.reason.code : undefined;
            const rateLimit = result.reason instanceof WorkflowDispatchRateLimitError || result.reason instanceof WorkflowDispatchUnconfirmedError ? result.reason : null;
            const custom = dispatch?.item.sourceType === 'custom';
            const identity = dispatch && dispatchIdentities.get(dispatch.jobId);
            const pinnedCustom = custom && rateLimit &&
              typeof identity === 'string' && /^[a-f0-9]{64}$/i.test(identity) &&
              Boolean(dispatch.item.installerSha256?.trim());
            const rateHold = rateLimit && (!custom || pinnedCustom)
              ? dispatchRateLimitHold(rateLimit, pinnedCustom ? { [DISPATCH_IDENTITY_KEY]: identity, ...(rateLimit instanceof WorkflowDispatchUnconfirmedError ? { [UNCONFIRMED_AT_KEY]: dispatchTimes.get(dispatch.jobId) ?? new Date().toISOString() } : {}) } : null) : null;
            if (rateHold && dispatch) {
              let retryWriteFailed = false;
              const held = await db.jobs.update(dispatch.jobId, {
                ...rateHold,
                ...(pinnedCustom && rateLimit instanceof WorkflowDispatchUnconfirmedError ? { status_message: 'Checking whether GitHub started packaging. No retry has been sent.' } : {}),
                ...((rateLimit instanceof WorkflowDispatchUnconfirmedError || pinnedCustom) && forceCreate && !dispatch.item.forceCreate
                  ? { package_config: { ...dispatch.item, forceCreate: true } as unknown as import('@/types/database').Json }
                  : {}),
              }, {
                status: 'queued', github_run_id: null, callback_run_id: null, cancelled_at: null, archived_at: null,
              }).catch(() => {
                retryWriteFailed = true;
                console.error(`[Package] Could not schedule a capacity retry for job ${logValue(dispatch.jobId)}`);
                return null;
              });
              if (held) jobs.push({ id: dispatch.jobId, user_id: userId, tenant_id: tenantId,
                winget_id: dispatch.item.wingetId, version: dispatch.item.version,
                display_name: dispatch.item.displayName, publisher: dispatch.item.publisher,
                status: 'awaiting_qa', package_config: dispatch.item, created_at: dispatch.createdAt });
              else errors.push({ wingetId: dispatch.item.wingetId, itemId: dispatch.item.id, variant: splitAppRole(dispatch.item) ?? undefined, ...(uncertainCode ? { code: uncertainCode } : {}),
                error: retryWriteFailed
                  ? 'Packaging could not schedule its automatic retry. Refresh the deployment status.'
                  : 'Packaging status changed before the retry could be scheduled. Refresh the deployment status.' });
              continue;
            }
            // The final dispatch boundary re-checks QA, security and
            // compatibility evidence. A block there is a validation outcome
            // with its own reason, not a failure to start the workflow.
            const qaGateError = isQaGateError(result.reason) ? result.reason : null;
            const scopeChange = result.reason instanceof InstallerPreflightError && result.reason.code === 'SAME_APP_RUN_AS_ACCOUNT_CHANGE'
              ? result.reason : null;
            const reputationHold = qaGateError instanceof QaGateNotPassedError && qaGateError.details.reason === 'reputation';
            const dispatchError = qaGateError
              ? describeQaGateError(qaGateError)
              : result.reason instanceof Error ? result.reason.message : 'Unknown error';
            if (dispatch) {
              const failurePatch: Partial<PackagingJob> = {
                status: reputationHold ? 'awaiting_qa' : 'failed',
                status_message: reputationHold ? dispatchError : null,
                progress_percent: 0,
                error_stage: qaGateError || scopeChange ? 'validation' : 'authenticate',
                error_category: scopeChange ? 'validation' : qaGateError ? null : 'network',
                error_code: scopeChange?.code ?? qaGateError?.code ?? rateLimit?.code ?? 'WORKFLOW_DISPATCH_FAILED',
                error_message: dispatchError,
                completed_at: reputationHold ? null : new Date().toISOString(),
              };
              const failureUpdate = result.reason instanceof WorkflowDispatchUnconfirmedError
                ? db.jobs.update(dispatch.jobId, failurePatch, {
                  status: 'queued', github_run_id: null, callback_run_id: null, cancelled_at: null, archived_at: null,
                })
                : db.jobs.update(dispatch.jobId, failurePatch);
              await failureUpdate.catch((updateError) => {
                console.error(`Failed to mark dispatch ${dispatch.jobId} as failed:`, errorForLog(updateError));
              });
            }
            if (reputationHold && dispatch) {
              jobs.push({ id: dispatch.jobId, user_id: userId, tenant_id: tenantId,
                winget_id: dispatch.item.wingetId, version: dispatch.item.version,
                display_name: dispatch.item.displayName, publisher: dispatch.item.publisher,
                status: 'awaiting_qa', package_config: dispatch.item, created_at: dispatch.createdAt });
              continue;
            }
            const failure: typeof errors[number] = {
              wingetId: dispatch?.item.wingetId || 'unknown',
              ...(splitAppRole(dispatch?.item) ? { itemId: dispatch.item.id, variant: splitAppRole(dispatch.item) ?? undefined, jobId: dispatch.jobId } : {}),
              error: dispatchError,
              ...(scopeChange ? { code: scopeChange.code, itemId: dispatch?.item.id } : {}),
              ...(uncertainCode ? { code: uncertainCode } : {}),
            };
            const text = databaseErrorText(result.reason);
            if (text) databaseFailures.set(failure, text);
            errors.push(failure);
          }
        }
      }
    }

    // Record each deployment start and failure in the server log so operators
    // can trace actions that change Intune without opening the web UI.
    for (const job of jobs) {
      if (storeLogged.has(job)) continue;
      console.info(
        `[Package] Deployment job ${logValue(job.id)} created for ${logValue(job.winget_id)} ${logValue(job.version)} (status: ${logValue(job.status)})`
      );
    }
    for (const failure of errors) {
      if (storeLogged.has(failure)) continue;
      console.error(`[Package] Deployment of ${logValue(failure.wingetId)} failed: ${logValue(databaseFailures.get(failure) ?? failure.error)}`);
    }

    // Return results
    const totalJobs = jobs.length;
    const storeDeployed = jobs.filter(j => j.status === 'deployed').length;
    const win32Queued = totalJobs - storeDeployed;

    return NextResponse.json({
      success: totalJobs > 0,
      jobs: jobs.map(job => {
        const variant = splitAppRole(job.package_config);
        return variant ? { ...job, itemId: job.package_config.id, variant } : job;
      }),
      errors: errors.length > 0 ? errors : undefined,
      message: errors.length > 0
        ? `${totalJobs} job(s) processed, ${errors.length} failed`
        : storeDeployed > 0 && win32Queued > 0
          ? `${storeDeployed} Store app(s) deployed, ${win32Queued} Win32 app(s) queued`
          : storeDeployed > 0
            ? `${storeDeployed} Store app(s) deployed successfully`
            : `${win32Queued} job(s) queued successfully`,
    });
  } catch (err) {
    console.error('[Package] Failed to create packaging jobs:', errorForLog(err));
    // Self-hosted operators read their own logs, so surface the real message there.
    const detail = !isSupabaseServerConfigured() && err instanceof Error ? err.message : null;
    return NextResponse.json(
      { error: detail ?? 'Internal server error' },
      { status: 500 }
    );
  }
}

// Cap read-side healing per request to keep the GET fast
const STALE_HEAL_BATCH_SIZE = 25;

/**
 * Mark jobs stuck in intermediate states beyond the stale timeout as failed.
 * Read-side safety net for deployments where the cleanup cron never runs
 * (e.g. missing CRON_SECRET or self-hosted without cron). Returns the job
 * list with corrected statuses.
 */
async function healStaleJobs(
  db: ReturnType<typeof getDatabase>,
  jobs: PackagingJob[]
): Promise<PackagingJob[]> {
  const cutoff = Date.now() - STALE_JOB_TIMEOUT_MINUTES * 60 * 1000;

  const staleCandidates = jobs
    .filter((job) => {
      if (!INTERMEDIATE_STATES.includes(job.status)) return false;
      const lastActivity = job.updated_at || job.created_at;
      return new Date(lastActivity).getTime() < cutoff;
    })
    .slice(0, STALE_HEAL_BATCH_SIZE);

  const { localPackager } = getFeatureFlags();
  const staleJobs = await keepActuallyStaleJobs(staleCandidates, {
    // Only the cleanup pass inspects completed workflows for runner loss.
    awaitingRunnerInspection: () => !localPackager,
  });

  if (staleJobs.length === 0) {
    return jobs;
  }

  const now = new Date().toISOString();
  const healedById = new Map<string, PackagingJob>();
  await Promise.all(staleJobs.map(async (job) => {
    // Let the cron perform its final receipt check before settling an unknown result.
    if (job.workflowResultUnknown) return;
    const patch = staleJobFailurePatch(job, now, localPackager);
    try {
      const updated = await db.jobs.update(job.id, patch, {
        status: job.status, updated_at: job.updated_at, callback_run_id: job.callback_run_id ?? null,
      });
      if (updated) healedById.set(job.id, { ...job, ...patch });
    } catch (error) {
      console.error(`Failed to heal stale job ${job.id}:`, errorForLog(error));
    }
  }));
  return jobs.map((job) => healedById.get(job.id) ?? job);
}

/**
 * GET handler for checking job status
 */
// The tenant-wide job list (#2162) leaves out the custom Intune app name on
// other users' jobs: a failed job may carry a proposed name that never reached
// Intune. The caller's own jobs keep it so a retry from All activity uses it.
function withoutCustomIntuneName<T>(job: T, callerUserId: string): T {
  if ((job as { user_id?: unknown }).user_id === callerUserId) return job;
  const config = (job as { package_config?: unknown }).package_config;
  if (!config || typeof config !== 'object' || !('intuneDisplayName' in config)) return job;
  const rest = { ...(config as Record<string, unknown>) };
  delete rest.intuneDisplayName;
  return { ...job, package_config: rest };
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const jobId = searchParams.get('jobId');

  const db = getDatabase();

  try {
    if (jobId) {
      const user = await parseAccessToken(request.headers.get('Authorization'));
      if (!user) {
        return NextResponse.json(
          { error: 'Authentication required' },
          { status: 401 }
        );
      }

      const job = await db.jobs.getById(jobId);

      // Return 404 (not 403) on a foreign job so job existence isn't leaked
      // to a caller who doesn't own it.
      if (!job || (job as { user_id?: string }).user_id !== user.userId) {
        return NextResponse.json(
          { error: 'Job not found' },
          { status: 404 }
        );
      }

      const [displayJob] = await enrichCustomerQaStatus([job]);
      return NextResponse.json({ job: displayJob });
    }

    // List the signed-in user's jobs. Use the token's userId (the same value
    // jobs are stored under and the dashboard reads) instead of trusting a
    // client-supplied id, so older completed activity shows here too.
    const user = await parseAccessToken(request.headers.get('Authorization'));
    if (!user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    // scope=tenant shows every user's deployments in the tenant (so a team on
    // one tenant can see each other's IntuneGet apps and avoid duplicates).
    const scope = searchParams.get('scope');
    if (scope === 'tenant') {
      const mspTenantId = request.headers.get('X-MSP-Tenant-Id');
      const { tenantId, errorResponse } = await resolveTargetTenantId({
        supabase: createServerClient(),
        userId: user.userId,
        tokenTenantId: user.tenantId,
        requestedTenantId: mspTenantId,
      });
      if (errorResponse) {
        return errorResponse;
      }

      const tenantJobs = await db.jobs.getByTenantId(tenantId, 50);
      return NextResponse.json({ jobs: (await enrichCustomerQaStatus(tenantJobs)).map((job) => withoutCustomIntuneName(job, user.userId)), scope: 'tenant' });
    }

    const jobs = await db.jobs.getByUserId(user.userId, 50);

    // Self-heal jobs stuck in intermediate states (safety net for
    // deployments where the cleanup cron is not running)
    const healedJobs = await healStaleJobs(db, jobs);

    return NextResponse.json({ jobs: await enrichCustomerQaStatus(healedJobs) });
  } catch (err) {
    console.error('[Package] Failed to fetch jobs:', errorForLog(err));
    const detail = !isSupabaseServerConfigured() && err instanceof Error ? err.message : null;
    return NextResponse.json(
      { error: detail ?? 'Failed to fetch jobs' },
      { status: 500 }
    );
  }
}
import { canUseCustomDetection, validateCustomDetectionRules } from '@/lib/custom-detection';
