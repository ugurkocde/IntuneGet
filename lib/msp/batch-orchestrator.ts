import { isQaMaintenanceMode } from '@/lib/qa/maintenance';
/**
 * MSP Batch Deployment Orchestrator
 * Processes pending batch deployments by creating packaging jobs and tracking completion.
 * Works in tandem with the cron endpoint (every 2 min) and the package callback route.
 */

import { createServerClient } from '@/lib/supabase';
import { getCatalogSource } from '@/lib/catalog';
import { getDatabase } from '@/lib/db';
import { databaseErrorCode, errorForLog } from '@/lib/db/error-log';
import { trackQueuedDispatch } from '@/lib/packaging-dispatch-tracking';
import { findPendingApprovalBlocks } from '@/lib/intune-approval-guard';
import {
  isGitHubActionsConfigured,
  triggerPackagingWorkflow,
} from '@/lib/github-actions';
import { CuratedCatalogError, isCuratedPackageId } from '@/lib/curated-catalog/core.mjs';
import { buildCuratedCartItem } from '@/lib/curated-catalog/package';
import { getApprovedCuratedRelease } from '@/lib/curated-catalog/server';
import { assertCuratedLicenceAccepted, CuratedLicenceError } from '@/lib/curated-catalog/licence';
import { getAppConfig } from '@/lib/config';
import { buildStoredJobWorkflowInputs } from '@/lib/auto-update/stored-job-workflow-inputs';
import { DISPATCH_IDENTITY_KEY, dispatchRateLimitHold, WorkflowDispatchRateLimitError, WorkflowDispatchUnconfirmedError } from '@/lib/workflow-dispatch-rate-limit';
import { applyApplicationPackagingAdapter, resolveApplicationInstallScope, resolveApplicationInstallerSelectionScope } from '@/lib/packaging-adapters';
import { resolveUpdateInstallerScopes } from '@/lib/auto-update/installer-scope';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import type { Win32CartItem } from '@/types/upload';
import type { Json } from '@/types/database';
import { verifyTenantConsent } from '@/lib/msp/consent-verification';
import { extractSilentSwitches } from '@/lib/msp/silent-switches';
import { queueWebhookDelivery } from '@/lib/msp/webhook-service';
import { readBatchProgress, saveBatchCounters } from './batch-progress';
import { createAuditLog } from '@/lib/audit-logger';
import {
  describeQaGateError,
  enforceQaGate,
  isQaGateError,
  QaGateNotPassedError,
  type AnyQaGateError,
} from '@/lib/qa/gate';
import { SUCCEEDED_DEPLOYMENT_STATUSES, TERMINAL_DEPLOYMENT_STATUSES } from '@/lib/deployment-status-groups';
import { normalizeInstaller } from '@/lib/manifest-api';
import { selectTrustedCatalogInstaller } from '@/lib/catalog-installer-reconciliation';
import type { WingetInstaller } from '@/types/winget';

// Recover overdue items only when no active packaging job owns them.
const STALE_TIMEOUT_MINUTES = 45;
const CONSENT_RETRY_WINDOW_MS = 60 * 60_000;

/** Pending tenants in one batch have no individual creation timestamp. */
export function loadPendingBatchItems(supabase: ReturnType<typeof createServerClient>, batchId: string, availableSlots: number) {
  return supabase.from('msp_batch_deployment_items').select('*')
    .eq('batch_id', batchId).eq('status', 'pending')
    .order('tenant_display_name', { ascending: true })
    .order('id', { ascending: true }).limit(availableSlots);
}

interface InstallerDetails {
  architecture: string;
  installer_url: string;
  installer_sha256: string;
  installer_type: string;
  silent_args: string;
  installer_scope: string;
}

interface BatchSummary {
  deferredBatchIds: Set<string>;
  batchesProcessed: number;
  itemsStarted: number;
  errors: string[];
}

interface RecoverySummary {
  itemsStarted: number;
  staleItemsRecovered: number;
  batchesCompleted: number;
  errors: string[];
}

// ============================================
// Main Entry Points
// ============================================

/**
 * Process all pending batches. Called by the cron endpoint.
 * Transitions each pending batch to in_progress and starts items up to concurrency limit.
 */
export async function processPendingBatches(): Promise<BatchSummary> {
  const supabase = createServerClient();
  const summary: BatchSummary = { deferredBatchIds: new Set(), batchesProcessed: 0, itemsStarted: 0, errors: [] };

  try {
    // Get all pending batches
    const { data: batches, error } = await supabase
      .from('msp_batch_deployments')
      .select('*')
      .eq('status', 'pending')
      .order('created_at', { ascending: true });

    if (error) {
      summary.errors.push(`Failed to query pending batches: ${error.message}`);
      return summary;
    }

    if (!batches || batches.length === 0) {
      return summary;
    }

    for (const batch of batches) {
      try {
        // Transition batch to in_progress
        await supabase
          .from('msp_batch_deployments')
          .update({
            status: 'in_progress',
            started_at: new Date().toISOString(),
          })
          .eq('id', batch.id)
          .eq('status', 'pending'); // Optimistic lock

        const started = await startBatchItems(batch.id, summary.deferredBatchIds);
        summary.itemsStarted += started;
        summary.batchesProcessed++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unknown error';
        summary.errors.push(`Batch ${batch.id}: ${msg}`);
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    summary.errors.push(`processPendingBatches: ${msg}`);
  }

  return summary;
}

type BatchClient = ReturnType<typeof createServerClient>;
type StaleItem = { id: string; batch_id: string; packaging_job_id: string | null };

async function recoverStaleItems(
  supabase: BatchClient, staleItems: StaleItem[], staleThreshold: string, summary: RecoverySummary,
) {
  const changed = new Set<string>();
  // Dispatch time includes runner waits. Let the job lifecycle enforce its own timeouts.
  if (staleItems.length > 0) {
    const linkedIds = staleItems.flatMap(item => item.packaging_job_id ? [item.packaging_job_id] : []);
    const linked = linkedIds.length ? await supabase.from('packaging_jobs')
      .select('id, status, error_message, completed_at').in('id', linkedIds) : { data: [], error: null };
    if (linked.error) {
      throw new Error('Could not verify held batch jobs');
    }
    const jobs = new Map(linked.data?.map(job => [job.id, job]));
    for (const item of staleItems) {
      const job = item.packaging_job_id ? jobs.get(item.packaging_job_id) : undefined;
      if (job && !TERMINAL_DEPLOYMENT_STATUSES.includes(job.status)) continue;

      const succeeded = job && SUCCEEDED_DEPLOYMENT_STATUSES.includes(job.status);
      const failure = job?.status === 'cancelled' ? 'Packaging was cancelled'
        : job?.status === 'qa_failed' ? 'QA failed' : 'Packaging failed';
      const recovery = supabase.from('msp_batch_deployment_items')
        .update({
          status: succeeded ? 'completed' : 'failed',
          error_message: succeeded ? null : job ? job.error_message || failure : 'Timed out waiting for packaging',
          completed_at: job?.completed_at ?? new Date().toISOString(),
        })
        .eq('batch_id', item.batch_id).eq('id', item.id)
        .eq('status', 'in_progress').lt('started_at', staleThreshold);
      const { data: recovered, error } = await (item.packaging_job_id
        ? recovery.eq('packaging_job_id', item.packaging_job_id)
        : recovery.is('packaging_job_id', null)).select('id').maybeSingle();
      if (error) summary.errors.push(`Could not recover batch item ${item.id}`);
      else if (recovered) {
        summary.staleItemsRecovered++;
        changed.add(item.batch_id);
      }
    }
  }

  return changed;
}

async function recoverCancelledItems(supabase: BatchClient, staleThreshold: string, summary: RecoverySummary) {
  // Start from outstanding items, never the history of cancelled headers. Seek
  // past active jobs without using offsets that shift when a repair succeeds.
  const pageSize = 100;
  let cursor: string | undefined;
  while (true) {
    const query = supabase.from('msp_batch_deployment_items')
      .select('id, batch_id, packaging_job_id, msp_batch_deployments!inner(status)')
      .eq('msp_batch_deployments.status', 'cancelled')
      .eq('status', 'in_progress').order('id').limit(pageSize);
    if (cursor) query.gt('id', cursor);
    const { data: items, error } = await query.lt('started_at', staleThreshold);
    if (error) throw error;
    if (!items.length) return;

    const changed = await recoverStaleItems(supabase, items, staleThreshold, summary);
    for (const batchId of changed) {
      try {
        const { counters } = await readBatchProgress(supabase, batchId);
        await saveBatchCounters(supabase, batchId, counters, ['cancelled']);
      } catch {
        summary.errors.push(`Could not recount cancelled batch ${batchId}`);
      }
    }
    if (items.length < pageSize) return;
    cursor = items[items.length - 1].id;
  }
}

/**
 * Advance in-progress batches: recover stale items and check for completion.
 * Called by the cron endpoint.
 */
export async function advanceInProgressBatches(deferredBatchIds: ReadonlySet<string> = new Set()): Promise<RecoverySummary> {
  const supabase = createServerClient();
  const summary: RecoverySummary = { itemsStarted: 0, staleItemsRecovered: 0, batchesCompleted: 0, errors: [] };

  try {
    // Get all in_progress batches
    const { data: batches, error } = await supabase
      .from('msp_batch_deployments')
      .select('id')
      .eq('status', 'in_progress');

    if (error) {
      summary.errors.push(`Failed to query in_progress batches: ${error.message}`);
      return summary;
    }

    const staleThreshold = new Date(Date.now() - STALE_TIMEOUT_MINUTES * 60 * 1000).toISOString();

    for (const batch of batches ?? []) {
      try {
        // Find stale items (in_progress for too long)
        const { data: staleItems, error: staleError } = await supabase
          .from('msp_batch_deployment_items')
          .select('id, batch_id, packaging_job_id')
          .eq('batch_id', batch.id)
          .eq('status', 'in_progress')
          .lt('started_at', staleThreshold);

        if (staleError) {
          summary.errors.push(`Stale check for batch ${batch.id}: ${staleError.message}`);
          continue;
        }

        await recoverStaleItems(supabase, staleItems, staleThreshold, summary);

        // Try to start more items and check completion
        // Cron also visits newly started batches here. Avoid retrying an outage twice.
        if (!deferredBatchIds.has(batch.id)) {
          summary.itemsStarted += await startBatchItems(batch.id);
        }
        const completed = await advanceBatch(batch.id);
        if (completed) {
          summary.batchesCompleted++;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unknown error';
        summary.errors.push(`Recovery for batch ${batch.id}: ${msg}`);
      }
    }

    await recoverCancelledItems(supabase, staleThreshold, summary);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    summary.errors.push(`advanceInProgressBatches: ${msg}`);
  }

  return summary;
}

// ============================================
// Core Logic
// ============================================

function describeBatchQaSkip(error: AnyQaGateError): string {
  return error instanceof QaGateNotPassedError
    ? `${error.message}. This deployment was skipped and will not start automatically. Create a new batch deployment once the check passes, or choose another version.`
    : describeQaGateError(error);
}

/**
 * Start pending items for a batch up to its concurrency limit.
 * Returns the number of items started.
 */
async function startBatchItems(batchId: string, deferredBatchIds?: Set<string>): Promise<number> {
  const supabase = createServerClient();

  // Get batch details
  const { data: batch, error: batchError } = await supabase
    .from('msp_batch_deployments')
    .select('*')
    .eq('id', batchId)
    .single();

  if (batchError || !batch) {
    console.error(`[BatchOrchestrator] Failed to load batch ${batchId}:`, databaseErrorCode(batchError?.code));
    return 0;
  }

  if (batch.status !== 'in_progress') return 0;

  // Count currently in_progress items
  const { count: inProgressCount, error: countError } = await supabase
    .from('msp_batch_deployment_items')
    .select('id', { count: 'exact', head: true })
    .eq('batch_id', batchId)
    .eq('status', 'in_progress');

  if (countError) {
    console.error(`[BatchOrchestrator] Failed to count in_progress items:`, databaseErrorCode(countError.code));
    return 0;
  }

  const currentInProgress = inProgressCount || 0;
  const availableSlots = batch.concurrency_limit - currentInProgress;

  if (availableSlots <= 0) {
    return 0;
  }

  // Get pending items
  const { data: pendingItems, error: pendingError } = await loadPendingBatchItems(supabase, batchId, availableSlots);

  if (pendingError) {
    // Database messages can include customer data. Log the code, never row values.
    const code = /^[A-Z0-9_]{2,20}$/.test(pendingError.code || '') ? pendingError.code : 'unknown';
    console.error(`[BatchOrchestrator] Failed to load pending items (${code})`);
    return 0;
  }
  if (!pendingItems || pendingItems.length === 0) {
    return 0;
  }

  // Check pipeline configuration
  if (!isGitHubActionsConfigured()) {
    // Mark all pending items as failed since we can't process them
    const itemIds = pendingItems.map((item) => item.id);
    await supabase
      .from('msp_batch_deployment_items')
      .update({
        status: 'failed',
        error_message: 'GitHub Actions packaging pipeline not configured',
        completed_at: new Date().toISOString(),
      })
      .in('id', itemIds);
    return 0;
  }

  const curated = isCuratedPackageId(batch.winget_id);
  let packageDefaults: Omit<Win32CartItem, 'id' | 'addedAt'> | null = null;
  let unavailableMessage = 'Package version not found in catalog';
  if (curated) {
    try {
      const { app, release } = getApprovedCuratedRelease(batch.winget_id, batch.version);
      if (batch.architecture && batch.architecture !== app.architecture) {
        throw new CuratedCatalogError('The selected architecture does not match the approved curated release.');
      }
      packageDefaults = buildCuratedCartItem(app, release);
    } catch (error) {
      unavailableMessage = error instanceof CuratedCatalogError
        ? error.message : 'The curated release could not be verified. Try again later.';
    }
  } else {
    const installer = await lookupInstallerDetails(batch.winget_id, batch.version, batch.architecture || 'x64');
    if (installer) {
      packageDefaults = {
        wingetId: batch.winget_id, displayName: batch.display_name, publisher: '', version: batch.version,
        architecture: installer.architecture, installerUrl: installer.installer_url,
        installerSha256: installer.installer_sha256, installerType: installer.installer_type,
        installCommand: installer.silent_args, uninstallCommand: '', installScope: installer.installer_scope,
        description: await lookupAppDescription(batch.winget_id) ?? undefined,
        psadtConfig: applyApplicationPackagingAdapter(batch.winget_id, DEFAULT_PSADT_CONFIG),
      } as Win32CartItem;
    }
  }

  // Build callback URL
  const config = getAppConfig();
  const baseUrl =
    config.app.url ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000');
  const callbackUrl = `${baseUrl}/api/package/callback`;

  const db = getDatabase();
  let started = 0;

  // Evaluate the package tuple once before processing tenants. This avoids
  // creating one misleading job per tenant for a known current QA failure.
  let qaGateError: AnyQaGateError | null = null;
  if (packageDefaults) {
    try {
      await enforceQaGate({
        qaOverride: !curated && isQaMaintenanceMode(),
        wingetId: packageDefaults.wingetId,
        version: packageDefaults.version,
        architecture: packageDefaults.architecture,
        installerSha256: packageDefaults.installerSha256,
        ...(curated && { sourceType: 'curated', curatedReleaseId: packageDefaults.curatedReleaseId }),
      });
    } catch (error) {
      if (isQaGateError(error)) qaGateError = error;
      else if (curated && error instanceof CuratedCatalogError) {
        packageDefaults = null;
        unavailableMessage = error.message;
      } else throw error;
    }
  }

  // Pending items have no creation time. Bound retries by the age of the batch.
  const consentDeadline = Date.parse(batch.started_at ?? batch.created_at) + CONSENT_RETRY_WINDOW_MS;
  let networkErrors = 0;
  for (const item of pendingItems) {
    if (networkErrors >= 2) break;
    let jobId: string | null = null;
    let linked = false;
    let dispatched = false;
    try {
      // If no installer details, fail the item
      if (!packageDefaults) {
        await supabase
          .from('msp_batch_deployment_items')
          .update({
            status: 'failed',
            error_message: unavailableMessage,
            completed_at: new Date().toISOString(),
          })
          .eq('id', item.id);
        continue;
      }

      if (qaGateError) {
        await supabase
          .from('msp_batch_deployment_items')
          .update({
            status: 'skipped',
            error_message: describeBatchQaSkip(qaGateError),
            completed_at: new Date().toISOString(),
          })
          .eq('id', item.id);
        continue;
      }

      // Verify tenant consent
      const consentResult = await verifyTenantConsent(item.tenant_id);
      if (!consentResult.verified) {
        let message = 'Tenant consent not granted or revoked';
        if (consentResult.error === 'network_error') {
          networkErrors++;
          deferredBatchIds?.add(batchId);
          if (Date.now() < consentDeadline) continue;
          message = 'Microsoft could not be reached to check tenant consent. Try the deployment again.';
        } else if (consentResult.error === 'missing_credentials') {
          message = 'Server credentials are unavailable. Contact support.';
        }
        await supabase
          .from('msp_batch_deployment_items')
          .update({
            status: 'failed',
            error_message: message,
            completed_at: new Date().toISOString(),
          })
          .eq('id', item.id)
          .eq('status', 'pending');
        continue;
      }

      // A curated publisher licence is accepted per customer tenant, so an
      // acceptance for one tenant never authorizes the rest of the batch.
      let acceptance;
      try {
        acceptance = await assertCuratedLicenceAccepted(item.tenant_id, packageDefaults.wingetId, db);
      } catch (error) {
        if (!(error instanceof CuratedLicenceError)) throw error;
        await supabase
          .from('msp_batch_deployment_items')
          .update({
            status: 'skipped',
            error_message: error.message,
            completed_at: new Date().toISOString(),
          })
          .eq('id', item.id);
        continue;
      }

      const approvalBlocks = await findPendingApprovalBlocks({ tenantId: item.tenant_id,
        wingetIds: curated ? [packageDefaults.wingetId, batch.winget_id] : [batch.winget_id] }, { db });
      if (approvalBlocks.length) {
        await supabase.from('msp_batch_deployment_items').update({ status: 'skipped',
          error_message: approvalBlocks[0].message, completed_at: new Date().toISOString() })
          .eq('id', item.id);
        continue;
      }

      // Create packaging job
      jobId = crypto.randomUUID();
      const packageConfig = {
        ...packageDefaults, id: jobId,
        ...(acceptance && { curatedLicenceAcceptance: acceptance }),
      } as Win32CartItem;
      const jobRecord = await db.jobs.create({
        id: jobId,
        user_id: batch.created_by_user_id,
        user_email: batch.created_by_email,
        tenant_id: item.tenant_id,
        winget_id: packageConfig.wingetId,
        version: packageConfig.version,
        display_name: packageConfig.displayName,
        publisher: packageConfig.publisher || null,
        architecture: packageConfig.architecture,
        install_command: packageConfig.installCommand,
        uninstall_command: packageConfig.uninstallCommand,
        ...(curated && { detection_rules: packageConfig.detectionRules as unknown as Json }),
        package_config: packageConfig as unknown as Json,
        installer_type: packageConfig.installerType,
        installer_url: packageConfig.installerUrl,
        installer_sha256: packageConfig.installerSha256,
        install_scope: packageConfig.installScope,
        status: 'queued',
        progress_percent: 0,
      });

      if (!jobRecord) {
        await supabase
          .from('msp_batch_deployment_items')
          .update({
            status: 'failed',
            error_message: 'Failed to create packaging job record',
            completed_at: new Date().toISOString(),
          })
          .eq('id', item.id);
        continue;
      }

      // Claim the batch slot before any worker can report a dispatch result.
      const { data: claimed, error: linkError } = await supabase.from('msp_batch_deployment_items')
        .update({ packaging_job_id: jobId, status: 'in_progress', started_at: new Date().toISOString() })
        .eq('id', item.id).eq('status', 'pending').select('id').maybeSingle();
      if (linkError || !claimed) {
        await supabase.from('packaging_jobs').update({
          status: 'failed', error_code: 'BATCH_ITEM_LINK_FAILED',
          error_message: 'Could not claim the batch item before dispatch', completed_at: new Date().toISOString(),
        }).eq('id', jobId).eq('status', 'queued').is('github_run_id', null).is('callback_run_id', null)
          .is('cancelled_at', null).is('archived_at', null);
        continue;
      }
      linked = true;

      // Trigger GitHub Actions workflow
      const workflowInputs = buildStoredJobWorkflowInputs(
        jobRecord as Parameters<typeof buildStoredJobWorkflowInputs>[0], packageConfig,
        { callbackUrl, qaOverride: !curated && isQaMaintenanceMode(), sanitizeAssignments: false },
      );
      let dispatchTime: string | undefined;
      const tracking = trackQueuedDispatch(db.jobs, jobId, () => dispatchTime);
      const triggerResult = await triggerPackagingWorkflow(workflowInputs, undefined, {
        newJobAdmission: true,
        beforeDispatch: async () => { dispatchTime = new Date().toISOString(); },
        beforeRunCapture: tracking.beforeRunCapture,
      });

      dispatched = true;
      await tracking.finish(triggerResult);

      started++;
    } catch (err) {
      // A confirmed dispatch is owned by its callbacks even if saving run
      // metadata failed. Keep the item linked for callback and sweep recovery.
      if (dispatched) {
        console.error('[BatchOrchestrator] Could not persist dispatched job metadata');
        started++;
        continue;
      }
      let failedByThisAttempt = false;
      if (jobId && (err instanceof WorkflowDispatchUnconfirmedError || err instanceof WorkflowDispatchRateLimitError)) {
        const hold = err instanceof WorkflowDispatchRateLimitError
          ? err.dispatchIdentity === undefined ? null : dispatchRateLimitHold(err, { [DISPATCH_IDENTITY_KEY]: err.dispatchIdentity })
          : dispatchRateLimitHold(err, null);
        const { data: won, error: writeError } = await supabase.from('packaging_jobs')
          .update(hold ?? { status: 'failed', error_code: err.code, error_stage: 'authenticate',
            error_category: 'network', error_message: err.message, completed_at: new Date().toISOString() })
          .eq('id', jobId).eq('status', 'queued').is('github_run_id', null).is('callback_run_id', null)
          .is('cancelled_at', null).is('archived_at', null).is('error_details', null).select('id').maybeSingle();
        failedByThisAttempt = !hold && !!won && !writeError;
        if (hold && won && !writeError) {
          started++;
          continue;
        }
      }
      const isQaSkip = isQaGateError(err);
      let msg = isQaSkip
        ? describeBatchQaSkip(err)
        : err instanceof Error ? err.message : 'Failed to trigger packaging workflow';
      if (isQaSkip && jobId) {
        await db.jobs.update(jobId, {
          status: 'cancelled',
          status_message: 'Skipped because a required check has not passed',
          error_message: msg,
          cancelled_at: new Date().toISOString(),
          completed_at: new Date().toISOString(),
        });
      }
      if (!isQaSkip && jobId && !failedByThisAttempt) {
        const { data: failed, error: failError } = await supabase.from('packaging_jobs').update({
          status: 'failed', error_code: 'WORKFLOW_DISPATCH_FAILED',
          error_stage: 'authenticate', error_category: 'network', error_message: msg,
          completed_at: new Date().toISOString(),
        }).eq('id', jobId).eq('status', 'queued')
          .is('github_run_id', null).is('callback_run_id', null)
          .is('cancelled_at', null).is('archived_at', null).select('id').maybeSingle();
        if (failError) continue;
        if (!failed) {
          try {
            const current = await db.jobs.getById(jobId);
            if (current && ['completed', 'failed', 'duplicate_skipped'].includes(current.status)) continue;
            if (current && (current.callback_run_id || current.github_run_id
              || (!current.cancelled_at && current.status !== 'cancelled'))) {
              // Another worker, callback or cleanup owns this job state.
              started++;
              continue;
            }
            if (current?.cancelled_at || current?.status === 'cancelled') msg = 'Packaging was cancelled';
          } catch {
            // An unavailable read cannot disprove a concurrent worker's claim.
            continue;
          }
        }
      }
      const itemFailure = supabase
        .from('msp_batch_deployment_items')
        .update({
          status: isQaSkip ? 'skipped' : 'failed',
          error_message: msg,
          completed_at: new Date().toISOString(),
        })
        .eq('id', item.id);
      await (linked && jobId ? itemFailure.eq('packaging_job_id', jobId).eq('status', 'in_progress') : itemFailure);
    }
  }

  return started;
}

/**
 * Called from the callback route when a packaging job completes.
 * Looks up the batch item, updates its status, and advances the batch.
 */
export async function onJobCompleted(
  jobId: string,
  status: 'completed' | 'failed',
  errorMessage?: string
): Promise<void> {
  const supabase = createServerClient();

  try {
    const { data: item, error } = await supabase
      .from('msp_batch_deployment_items')
      .update({
        status,
        error_message: status === 'failed' ? (errorMessage || 'Packaging failed') : null,
        completed_at: new Date().toISOString(),
      })
      .eq('packaging_job_id', jobId)
      .eq('status', 'in_progress')
      .select('batch_id').maybeSingle();
    if (error) throw error;
    if (!item) return;

    // Start next pending items and check batch completion
    await startBatchItems(item.batch_id);
    await advanceBatch(item.batch_id);
  } catch (err) {
    console.error(`[BatchOrchestrator] onJobCompleted error for job ${jobId}:`, errorForLog(err));
  }
}

/**
 * Update batch counters and check if the batch is complete.
 * Returns true if the batch transitioned to a terminal state.
 */
async function advanceBatch(batchId: string): Promise<boolean> {
  const supabase = createServerClient();

  const { counters, total, skipped, unfinished } = await readBatchProgress(supabase, batchId);
  if (unfinished) {
    await saveBatchCounters(supabase, batchId, counters, ['in_progress', 'cancelled']);
    return false;
  }

  // Only the worker that transitions the batch owns its completion events.
  const finalStatus = counters.failed_tenants === total ? 'failed' : 'completed';
  const { data: batch, error } = await supabase.from('msp_batch_deployments')
    .update({ ...counters, status: finalStatus, completed_at: new Date().toISOString() })
    .eq('id', batchId).eq('status', 'in_progress')
    .select('*').maybeSingle();
  if (error) throw error;
  if (!batch) {
    await saveBatchCounters(supabase, batchId, counters, ['cancelled']);
    return false;
  }

  try {
    await queueWebhookDelivery(batch.organization_id, 'batch.completed', {
      batch_id: batchId,
      winget_id: batch.winget_id,
      display_name: batch.display_name,
      version: batch.version,
      status: finalStatus,
      total_tenants: total,
      ...counters,
      skipped_tenants: skipped,
    });
  } catch (err) {
    console.error(`[BatchOrchestrator] Webhook delivery error for batch ${batchId}:`, errorForLog(err));
  }

  // Audit log
  const auditAction = finalStatus === 'completed'
    ? 'batch.deployment_completed' as const
    : 'batch.deployment_failed' as const;

  try {
    await createAuditLog({
      organization_id: batch.organization_id,
      user_id: batch.created_by_user_id,
      user_email: batch.created_by_email || '',
      action: auditAction,
      resource_type: 'batch_deployment',
      resource_id: batchId,
      details: {
        winget_id: batch.winget_id,
        version: batch.version,
        status: finalStatus,
        total_tenants: total,
        ...counters,
        skipped_tenants: skipped,
      },
    });
  } catch (err) {
    console.error(`[BatchOrchestrator] Audit log error for batch ${batchId}:`, errorForLog(err));
  }

  return true;
}

// ============================================
// Helpers
// ============================================

/**
 * Look up the curated app description for a package.
 * Returns undefined when the app is not in the catalog or has no description.
 */
async function lookupAppDescription(wingetId: string): Promise<string | undefined> {
  return getCatalogSource().getAppDescription(wingetId);
}

/**
 * Look up installer details from the version_history table.
 * Falls back to parsing the installers JSONB if the top-level fields are null.
 */
export async function lookupInstallerDetails(
  wingetId: string,
  version: string,
  architecture: string,
): Promise<InstallerDetails | null> {
  const data = await getCatalogSource().getLatestVersionInstallerInfo(wingetId, version);

  if (!data) {
    return null;
  }

  if (data.installers && Array.isArray(data.installers) && data.installers.length > 0) {
    const installers = (data.installers as Array<Record<string, unknown>>)
      .map((value) => normalizeInstaller(value as unknown as WingetInstaller, wingetId));
    const runScope = resolveApplicationInstallScope(wingetId);
    const selectionScope = resolveApplicationInstallerSelectionScope(wingetId, runScope);
    // Older single-installer QA rows can still carry the execution scope.
    const legacy = selectionScope !== runScope && data.installer_scope === runScope
      ? resolveUpdateInstallerScopes(wingetId, data, architecture).selected
      : null;
    const preferred = selectTrustedCatalogInstaller(installers, {
      wingetId,
      version,
      architecture,
      installScope: legacy?.Scope === runScope ? runScope : selectionScope,
    });
    if (preferred?.url) {
      const type = preferred.type || 'exe';
      return {
        architecture: preferred.architecture || architecture,
        installer_url: preferred.url,
        installer_sha256: preferred.sha256 || '',
        installer_type: type,
        silent_args: preferred.silentArgs || extractSilentSwitches('', type),
        installer_scope: runScope,
      };
    }
  }

  return null;
}
