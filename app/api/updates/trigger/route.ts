/**
 * Trigger Updates API Route
 * POST - Manually trigger update(s) for apps
 */

import { isRemoved } from '@/lib/db/stop-tracking';
import { isValidUuid } from '@/lib/allow-available-uninstall';
import { databaseErrorCode, errorForLog } from '@/lib/db/error-log';
import { NextRequest, NextResponse } from 'next/server';
import { DISPATCH_IDENTITY_KEY, UNCONFIRMED_AT_KEY, dispatchRateLimitHold, WorkflowDispatchUnconfirmedError, WorkflowDispatchRateLimitError, WorkflowDispatchRetryStopped } from '@/lib/workflow-dispatch-rate-limit';
import { buildStoredJobWorkflowInputs, storedJobItem } from '@/lib/auto-update/stored-job-workflow-inputs';
import { getLatestSupabaseUpload } from '@/lib/db/supabase-upload-history';
import { createServerClient, isSupabaseServerConfigured } from '@/lib/supabase';
import { getCatalogSource } from '@/lib/catalog';
import { parseAccessToken } from '@/lib/auth-utils';
import { resolveTargetTenantId } from '@/lib/msp/tenant-resolution';
import {
  AutoUpdateTrigger,
  getLatestInstallerInfo,
} from '@/lib/auto-update/trigger';
import {
  isGitHubActionsConfigured,
  triggerPackagingWorkflow,
} from '@/lib/github-actions';
import { getAppConfig } from '@/lib/config';
import { getFeatureFlags } from '@/lib/features';
import { normalizeIntuneDisplayName } from '@/lib/intune-display-name';
import { buildDeploymentConfigForApp, isObject } from '@/lib/update-policies/build-deployment-config';
import type {
  TriggerUpdateRequest,
  TriggerUpdateResponse,
  AppUpdatePolicy,
  DeploymentConfig,
} from '@/types/update-policies';
import type { Json, Database } from '@/types/database';
import { isSelfUpdatingApp } from '@/lib/self-updating-apps';
import { describeQaGateError, isQaGateError } from '@/lib/qa/gate';

// Batches of up to 10 apps run sequentially (DB lookups, job creation, and a
// workflow dispatch each); the platform default duration times out mid-batch
// and returns a non-JSON error page to the client
export const maxDuration = 300;

type PolicyRow = Database['public']['Tables']['app_update_policies']['Row'];
const settingsReadError = 'Could not load deployment settings. Try again.';

type ServerClient = ReturnType<typeof createServerClient>;

async function canRefreshManualSettings(supabase: ServerClient, policy: PolicyRow, cardAppId: string) {
  const config = policy.deployment_config as unknown as DeploymentConfig;
  if (policy.policy_type === 'auto_update' || !config.displayName || config.updateOnlyCompanion || config.pendingStandard) return false;

  // A companion card can exist before its configuration has reached the policy.
  const companion = await supabase.from('packaging_jobs').select('id')
    .eq('user_id', policy.user_id).eq('tenant_id', policy.tenant_id)
    .eq('winget_id', policy.winget_id).eq('status', 'deployed').eq('intune_app_id', cardAppId)
    .eq('package_config->>updateOnlyCompanion', 'true').limit(1).maybeSingle();
  if (companion.error) throw new Error(settingsReadError);
  return !companion.data;
}

async function manualSource(supabase: ServerClient, policy: PolicyRow, standard: boolean) {
  const { user_id, tenant_id, winget_id, original_upload_history_id: origin } = policy;
  const config = policy.deployment_config as unknown as DeploymentConfig;
  try {
    const latest = await getLatestSupabaseUpload(supabase, user_id, tenant_id, winget_id, {
      intuneDisplayName: config.intuneDisplayName ?? null, excludeContentUpdates: standard,
    });
    if (!standard || !origin || latest?.id === origin) return latest;

    // A stopped attempt may already have saved the newer job's settings, even
    // when an older job finished last or the stored name has outer spaces.
    const { data: saved, error } = await supabase.from('upload_history')
      .select('intune_app_id,version,job:packaging_jobs(created_at,package_config)').is('removed_at', null)
      .eq('id', origin).eq('user_id', user_id).eq('intune_tenant_id', tenant_id)
      .eq('winget_id', winget_id).eq('job.user_id', user_id).eq('job.tenant_id', tenant_id)
      .eq('job.winget_id', winget_id)
      .maybeSingle<{ intune_app_id: string; version: string; job: { created_at: string; package_config: Json } | null }>();
    if (error) throw error;
    if (!saved?.job) return latest;
    const pkg = isObject(saved.job.package_config) ? saved.job.package_config : {};
    const name = normalizeIntuneDisplayName(config.intuneDisplayName);
    const candidate = normalizeIntuneDisplayName(pkg.intuneDisplayName);
    if (!name.ok || !candidate.ok || candidate.value !== name.value || pkg.updateOnlyCompanion || pkg.updateMode === 'sameApp') return latest;
    if (!latest) return saved;

    if (!latest.packaging_job_id) return latest;
    const older = await supabase.from('packaging_jobs').select('id')
      .eq('id', latest.packaging_job_id).eq('user_id', user_id).eq('tenant_id', tenant_id)
      .eq('winget_id', winget_id).lt('created_at', saved.job.created_at).maybeSingle();
    if (older.error) throw older.error;
    return older.data ? saved : latest;
  } catch {
    throw new Error(settingsReadError);
  }
}

async function latestManualDeployment(supabase: ServerClient, policy: PolicyRow) {
  const config = policy.deployment_config as unknown as DeploymentConfig;
  const name = normalizeIntuneDisplayName(config.intuneDisplayName);
  if (!name.ok) return;

  const deployed = () => supabase.from('packaging_jobs')
    .select('id,package_config')
    .eq('user_id', policy.user_id).eq('tenant_id', policy.tenant_id)
    .eq('winget_id', policy.winget_id).eq('status', 'deployed');

  // A different named deployment can be newer. Keep looking past it, even across pages.
  const pageSize = 50;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await deployed().not('is_auto_update', 'is', true)
      .gt('created_at', policy.updated_at)
      .order('created_at', { ascending: false }).order('id', { ascending: false })
      .range(offset, offset + pageSize - 1);
    if (error) throw new Error(settingsReadError);
    for (const job of data) {
      const pkg = isObject(job.package_config) ? job.package_config : {};
      if (pkg.updateMode === 'sameApp' || pkg.updateOnlyCompanion || pkg.separateUpdateOnlyApp) continue;
      const candidate = normalizeIntuneDisplayName(pkg.intuneDisplayName);
      if (!candidate.ok || candidate.value !== name.value) continue;

      return { id: job.id, intuneDisplayName: name.value };
    }
    if (data.length < pageSize) return;
  }
}

async function refreshManualSettings(
  supabase: ReturnType<typeof createServerClient>, policy: PolicyRow, latestVersion: string,
) {
  const candidate = await latestManualDeployment(supabase, policy);
  if (!candidate) return;

  const { user_id: userId, tenant_id: tenantId, winget_id: wingetId } = policy;
  const built = await buildDeploymentConfigForApp(supabase, {
    userId, tenantId, wingetId, latestVersion, packagingJobId: candidate.id,
  });
  if (built.status === 'unavailable') return;
  if (built.status === 'read_error') throw new Error(built.message);
  if (built.status === 'orphaned_job' || !built.originalUploadHistoryId) throw new Error(settingsReadError);

  const { data: source, error } = await supabase.from('upload_history').select('intune_app_id,version').is('removed_at', null)
    .eq('id', built.originalUploadHistoryId).eq('packaging_job_id', candidate.id)
    .eq('user_id', userId).eq('intune_tenant_id', tenantId)
    .eq('winget_id', wingetId).maybeSingle();
  if (error || !source) throw new Error(settingsReadError);

  const previous = policy.deployment_config as unknown as DeploymentConfig;
  const config = built.deploymentConfig;
  config.intuneDisplayName = candidate.intuneDisplayName;
  config.assignmentMigration ??= previous.assignmentMigration;
  config.x64Only = previous.x64Only;
  config.description = previous.description;
  config.notes = previous.notes;

  const saved = await supabase.from('app_update_policies').update({
    deployment_config: config as unknown as Json,
    original_upload_history_id: built.originalUploadHistoryId,
    updated_at: new Date().toISOString(),
  }).eq('id', policy.id).eq('user_id', userId).eq('tenant_id', tenantId)
    .eq('updated_at', policy.updated_at).select().maybeSingle();
  if (saved.error) throw new Error('Could not save the deployment settings. Try again.');
  if (!saved.data) throw new Error('The update policy changed. Refresh the updates list and try again.');
  return { policy: saved.data, source };
}

/**
 * POST /api/updates/trigger
 * Manually trigger update deployment for one or more apps
 */
export async function POST(request: NextRequest) {
  try {
    const user = await parseAccessToken(request.headers.get('Authorization'));
    if (!user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    const body: TriggerUpdateRequest = await request.json();

    // Validate request - either single update or bulk
    let updateRequests: NonNullable<TriggerUpdateRequest['updates']>;

    if (body.updates && Array.isArray(body.updates) && body.updates.length > 0) {
      updateRequests = body.updates;
    } else if (body.winget_id && body.tenant_id) {
      updateRequests = [{ winget_id: body.winget_id, tenant_id: body.tenant_id, intune_app_id: body.intune_app_id }];
    } else {
      return NextResponse.json(
        { error: 'Either winget_id/tenant_id or updates array is required' },
        { status: 400 }
      );
    }

    // Limit bulk updates
    if (updateRequests.length > 10) {
      return NextResponse.json(
        { error: 'Maximum 10 updates can be triggered at once' },
        { status: 400 }
      );
    }

    if (updateRequests.some(req => !req || (req.intune_app_id !== undefined && !isValidUuid(req.intune_app_id)))) {
      return NextResponse.json({ error: 'intune_app_id must be a UUID' }, { status: 400 });
    }

    if (!isSupabaseServerConfigured()) {
      const unavailableError =
        'Update deployment requires Supabase and is not available on this self-hosted deployment';
      return NextResponse.json(
        {
          success: false,
          triggered: 0,
          failed: updateRequests.length,
          results: updateRequests.map((req) => ({
            winget_id: req.winget_id,
            tenant_id: req.tenant_id,
            intune_app_id: req.intune_app_id,
            success: false,
            error: unavailableError,
          })),
          error: unavailableError,
        },
        { status: 503 }
      );
    }

    const supabase = createServerClient();

    // The tenant ids come from the request body. Each one must be the
    // caller's own tenant or a customer tenant their MSP role may deploy to.
    // Rows stored earlier for a tenant are not proof of current access.
    for (const tenantId of new Set(updateRequests.map((req) => req.tenant_id))) {
      const tenantResolution = await resolveTargetTenantId({
        supabase,
        userId: user.userId,
        tokenTenantId: user.tenantId,
        requestedTenantId: tenantId,
        requiredPermission: 'deploy_apps',
      });
      if (tenantResolution.errorResponse) {
        return tenantResolution.errorResponse;
      }
    }

    // Get Supabase config for trigger
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !supabaseServiceKey) {
      return NextResponse.json(
        { error: 'Server configuration error' },
        { status: 500 }
      );
    }

    const autoUpdateTrigger = new AutoUpdateTrigger(supabaseUrl, supabaseServiceKey);

    const response: TriggerUpdateResponse = {
      success: true,
      triggered: 0,
      failed: 0,
      results: [],
    };

    // Read the user's global update settings once for the whole batch - they
    // do not change mid-request and per-item reads add up across 10 apps
    const { data: userSettingsRow, error: userSettingsError } = await (supabase as any)
      .from('user_settings')
      .select('settings')
      .eq('user_id', user.userId)
      .maybeSingle();
    if (userSettingsError) {
      console.warn(
        `Failed to read user_settings: ${databaseErrorCode(userSettingsError.code)}`
      );
    }
    const userSettings = (userSettingsRow?.settings as Record<string, unknown> | null) || null;
    const globalCarryOver = Boolean(userSettings?.carryOverAssignments);

    // A dispatch can fail or finish before the next card, leaving no active job to detect.
    const dispatches = new Map<string, 'started' | 'failed'>();
    for (const req of updateRequests) {
      const card = { winget_id: req.winget_id, tenant_id: req.tenant_id, intune_app_id: req.intune_app_id };
      try {
        // Self-updating apps are excluded from update detection; guard here
        // too in case a stale check result from before the exclusion remains
        if (isSelfUpdatingApp(req.winget_id)) {
          response.failed++;
          response.results.push({
            ...card,
            success: false,
            error: `${req.winget_id} keeps itself up to date on the device (Click-to-Run); IntuneGet does not deploy updates for it. Refresh the updates list to remove it.`,
          });
          continue;
        }

        let checks = supabase.from('update_check_results').select('*')
          .eq('user_id', user.userId)
          .eq('tenant_id', req.tenant_id)
          .eq('winget_id', req.winget_id);
        if (req.intune_app_id) checks = checks.eq('intune_app_id', req.intune_app_id);
        const { data: rows, error: updateError } = await checks.order('intune_app_id');
        if (updateError) throw new Error('Could not load the update. Try again.');

        // Older clients identify only the package. Prefer its latest standard deployment.
        const latest = rows.length > 1
          ? await getLatestSupabaseUpload(supabase, user.userId, req.tenant_id, req.winget_id)
          : null;
        const updateResult = rows.find(row => row.intune_app_id === latest?.intune_app_id) ?? rows[0];
        if (!updateResult || await isRemoved(supabase, user.userId, req.tenant_id, updateResult.intune_app_id)) {
          response.failed++;
          response.results.push({
            ...card,
            success: false,
            error: 'Update not found. Refresh the updates list and try again.',
          });
          continue;
        }

        card.intune_app_id = updateResult.intune_app_id;

        // Get or create policy for this app
        const { data: existing, error: readError } = await supabase
          .from('app_update_policies')
          .select('*')
          .eq('user_id', user.userId)
          .eq('tenant_id', req.tenant_id)
          .eq('winget_id', req.winget_id)
          .maybeSingle();
        if (readError) throw new Error('Could not load the update policy. Try again.');

        let policy = existing;
        let refreshedSource;
        let standard = false;
        if (policy?.deployment_config) {
          standard = await canRefreshManualSettings(supabase, policy, updateResult.intune_app_id);
          const refreshed = standard && await refreshManualSettings(supabase, policy, updateResult.latest_version);
          if (refreshed) {
            policy = refreshed.policy;
            refreshedSource = refreshed.source;
          }
        } else {
          standard = policy?.policy_type !== 'auto_update';
          const built = await buildDeploymentConfigForApp(supabase, {
            excludeContentUpdates: standard,
            userId: user.userId,
            tenantId: req.tenant_id,
            wingetId: req.winget_id,
            latestVersion: updateResult.latest_version,
          });

          if (built.status === 'read_error') throw new Error(built.message);
          if (built.status === 'orphaned_job') {
            response.failed++;
            response.results.push({
              ...card,
              success: false,
              error: 'Could not retrieve deployment configuration',
            });
            continue;
          }

          if (built.status === 'unavailable') {
            // Distinguish missing installer data from a missing catalog
            // entry so the user knows whether waiting for the catalog
            // sync can help
            const catalogRow = !built.failure && await getCatalogSource().appExists(req.winget_id);
            response.failed++;
            response.results.push({
              ...card,
              success: false,
              error: built.failure?.message ?? (catalogRow
                ? `No installer data is available for ${req.winget_id} ${updateResult.latest_version} yet - the catalog has not synced this version's manifest. Try again after the next catalog sync.`
                : `${req.winget_id} is not in the app catalog, so a deployment configuration cannot be built for it.`),
            });
            continue;
          }

          const { deploymentConfig, originalUploadHistoryId } = built;

          const config = {
            deployment_config: deploymentConfig as unknown as Json,
            original_upload_history_id: originalUploadHistoryId,
          };
          const policies = supabase.from('app_update_policies');
          const saved = policy
            ? await policies.update({ ...config, updated_at: new Date().toISOString() })
              .eq('user_id', user.userId).eq('tenant_id', req.tenant_id)
              .eq('id', policy.id).eq('updated_at', policy.updated_at)
              .is('deployment_config', null).select().maybeSingle()
            : await policies.insert({
              ...config, user_id: user.userId, tenant_id: req.tenant_id,
              winget_id: req.winget_id, policy_type: 'notify', is_enabled: true,
            }).select().single();

          if (saved.error || !saved.data) {
            throw new Error(saved.error && saved.error.code !== '23505'
              ? 'Could not save the deployment settings. Try again.'
              : 'The update policy changed. Refresh the updates list and try again.');
          }
          policy = saved.data;
        }

        // This explicit attempt does not resume the stored automatic policy.
        // Keep the same attempt object through config backfills and dispatch.
        policy.policy_type = 'auto_update';
        policy.is_enabled = true;
        policy.consecutive_failures = 0;

        // Get installer info
        const deploymentConfig = policy.deployment_config as unknown as DeploymentConfig | null;
        const installerResolution = await getLatestInstallerInfo(
          supabase,
          req.winget_id,
          deploymentConfig?.architecture,
          deploymentConfig?.installScope
        );

        if (!installerResolution.ok) {
          response.failed++;
          response.results.push({
            ...card,
            success: false,
            error: installerResolution.failure.message,
          });
          continue;
        }
        const installerInfo = installerResolution.info;

        const jobKey = JSON.stringify([req.tenant_id, req.winget_id, installerInfo.latestVersion]);
        const previousDispatch = dispatches.get(jobKey);
        if (previousDispatch) {
          if (previousDispatch === 'failed') {
            response.failed++;
            response.results.push({ ...card, success: false, skipped: true,
              error: 'The first request for this version did not start. Check Deployments before trying again.' });
            continue;
          }
          response.results.push({
            ...card, success: false,
            skipped: true, code: 'UPDATE_IN_PROGRESS',
            error: 'This version was already requested. Check Deployments for its status.',
          });
          continue;
        }

        let source = refreshedSource ?? await manualSource(supabase, policy, standard);
        // A content update may be the only remaining upload with the saved name.
        if (!source && standard) source = await manualSource(supabase, policy, false);
        if (!source && deploymentConfig?.intuneDisplayName) {
          response.failed++;
          response.results.push({
            ...card,
            success: false,
            error: 'Could not find the named Intune deployment for this update',
          });
          continue;
        }
        installerInfo.currentVersion = source && source.intune_app_id !== updateResult.intune_app_id
          ? source.version : updateResult.current_version;
        installerInfo.currentIntuneAppId = source?.intune_app_id || updateResult.intune_app_id;

        // Trigger the update (creates packaging job + history record in DB)
        // Manual triggers skip rate limits since the user explicitly confirmed
        const triggerResult = await autoUpdateTrigger.triggerAutoUpdate(
          policy as AppUpdatePolicy,
          installerInfo,
          { skipRateLimits: true, skipPriorDeploymentCheck: true, bypassUpdateScope: true,
            assignmentMigrationOverride: { carryOverAssignments: globalCarryOver, removeAssignmentsFromPreviousApp: false } }
        );

        let standardDeferred = false;
        const dispatchJob = async (
          packagingJobId: string,
          historyId: string | undefined,
          ownsHistory: boolean,
          response: Pick<TriggerUpdateResponse, 'triggered' | 'failed' | 'results'>,
        ) => {
          // Dispatch the GitHub Actions workflow to actually run the packaging
          const features = getFeatureFlags();
          const isLocalPackagerMode = features.localPackager;

          if (!isLocalPackagerMode && isGitHubActionsConfigured()) {
            const appConfig = getAppConfig();
            const baseUrl = appConfig.app.url || (process.env.VERCEL_URL
              ? `https://${process.env.VERCEL_URL}`
              : 'http://localhost:3000');
            const callbackUrl = `${baseUrl}/api/package/callback`;

            const deploymentConfig = policy.deployment_config as unknown as DeploymentConfig;

            // First dispatch and resume must hash the same persisted execution input.
            const { data: job, error: readError } = await supabase.from('packaging_jobs')
              .select('*').eq('id', packagingJobId)
              .eq('user_id', user.userId).eq('tenant_id', req.tenant_id)
              .eq('auto_update_policy_id', policy.id).eq('is_auto_update', true)
              .in('status', ['queued', 'awaiting_qa'])
              .is('github_run_id', null).is('callback_run_id', null)
              .is('cancelled_at', null).is('archived_at', null).maybeSingle();
            if (readError || !job) {
              if (readError) {
                const message = 'Packaging could not start safely. Refresh the deployment status.';
                const { data: won, error: writeError } = await supabase.from('packaging_jobs')
                  .update({ status: 'failed', error_message: message, completed_at: new Date().toISOString() })
                  .eq('id', packagingJobId).eq('user_id', user.userId)
                  .eq('tenant_id', req.tenant_id).eq('auto_update_policy_id', policy.id)
                  .eq('is_auto_update', true).in('status', ['queued', 'awaiting_qa'])
                  .is('github_run_id', null).is('callback_run_id', null)
                  .is('cancelled_at', null).is('archived_at', null).is('error_details', null)
                  .select('id').maybeSingle();
                if (won && !writeError && ownsHistory) {
                  await supabase.from('app_update_policies').update({ last_auto_update_version: null, updated_at: new Date().toISOString() })
                    .eq('id', policy.id).eq('user_id', user.userId).eq('tenant_id', req.tenant_id)
                    .eq('last_auto_update_version', installerInfo.latestVersion);
                  if (historyId) {
                    await supabase.from('auto_update_history').update({ status: 'failed',
                      error_message: message, completed_at: new Date().toISOString(),
                    }).eq('id', historyId);
                  }
                }
              }
              response.failed++;
              response.results.push({ ...card,
                success: false, packaging_job_id: packagingJobId,
                error: readError ? 'Packaging could not start safely. Refresh the deployment status.'
                  : 'Deployment status changed before packaging could start. Refresh the deployment status.',
              });
              return false;
            }
            const item = storedJobItem(job);
            const workflowInputs = buildStoredJobWorkflowInputs(job, item, {
              callbackUrl, qaOverride: false, sanitizeAssignments: true,
            });
            const isBatch = updateRequests.length > 1;
            const customSource = [deploymentConfig.sourceType, installerInfo.sourceType, item.sourceType].includes('custom');
            let claimedAt: string | null = null;
            let dispatchAttemptAt: string | null = null;
            let sentIdentity: string | undefined;
            const ownedWrite = (patch: Database['public']['Tables']['packaging_jobs']['Update'], afterClaim = false) => {
              let query = supabase.from('packaging_jobs').update(patch)
                .eq('id', job.id).eq('user_id', user.userId).eq('tenant_id', req.tenant_id)
                .eq('auto_update_policy_id', policy.id).eq('is_auto_update', true)
                .eq('status', afterClaim ? 'packaging' : job.status)
                .is('github_run_id', null).is('callback_run_id', null)
                .is('cancelled_at', null).is('archived_at', null).is('error_details', null);
              for (const field of ['qa_candidate_id', 'installer_sha256', 'architecture'] as const) {
                query = job[field] == null ? query.is(field, null) : query.eq(field, job[field]);
              }
              if (afterClaim) query = query.eq('packaging_started_at', dispatchAttemptAt!);
              else if (job.status === 'awaiting_qa') query = job.qa_resume_due_at == null
                ? query.is('qa_resume_due_at', null) : query.eq('qa_resume_due_at', job.qa_resume_due_at);
              return query.select('id').maybeSingle();
            };
            const recordStart = async (afterLookup = false) => {
              if (claimedAt || !dispatchAttemptAt) return;
              // GitHub accepted the dispatch. Retry only the guarded database write.
              const attempts = afterLookup ? 1 : 2;
              for (let attempt = 0; attempt < attempts; attempt++) {
                try {
                  const { data: won, error } = await ownedWrite({
                    status: 'packaging', packaging_started_at: dispatchAttemptAt,
                  });
                  if (error) throw error;
                  if (won) claimedAt = dispatchAttemptAt;
                  return;
                } catch {
                  if (attempt === attempts - 1 && (afterLookup || isBatch)) {
                    console.error('[Updates] Could not record confirmed packaging dispatch.');
                  }
                }
              }
            };
            try {
              const trigger = await triggerPackagingWorkflow(workflowInputs, undefined, {
                skipRunCapture: isBatch,
                beforeRunCapture: recordStart,
                requireQaPass: true,
                newJobAdmission: !customSource,
                beforeDispatch: async identity => {
                  sentIdentity = identity;
                  dispatchAttemptAt = new Date().toISOString();
                  if (job.status !== 'awaiting_qa') return;
                  const now = dispatchAttemptAt;
                  const { data: won, error } = await ownedWrite({ status: 'packaging',
                    status_message: customSource ? 'Preparing deployment' : 'Installation test passed; packaging started',
                    packaging_started_at: now, qa_completed_at: job.qa_completed_at ?? (customSource ? null : now) });
                  if (error) throw new Error('Could not claim packaging safely. Refresh the deployment status.');
                  if (!won) throw new WorkflowDispatchRetryStopped();
                  claimedAt = now;
                },
              });

              if (!claimedAt) await recordStart(!isBatch);
              // The start may have committed even if its response was lost.
              if (dispatchAttemptAt && trigger.runId) {
                try {
                  const { error } = await ownedWrite({
                    github_run_id: String(trigger.runId), github_run_url: trigger.runUrl,
                  }, true);
                  if (error) throw error;
                } catch {
                  // GitHub already accepted this job. Never send it again on a tracking failure.
                  if (claimedAt) console.error('[Updates] Could not record confirmed packaging dispatch.');
                }
              }
            } catch (error) {
              if (error instanceof WorkflowDispatchRetryStopped) {
                response.failed++;
                response.results.push({ ...card,
                  success: false, packaging_job_id: job.id,
                  error: 'Deployment status changed before packaging could start. Refresh the deployment status.' });
                return false;
              }
              if (error instanceof WorkflowDispatchUnconfirmedError || error instanceof WorkflowDispatchRateLimitError) {
                // Only a fresh ownerless admission can be deferred. The resume
                // path checks the exact payload pin before claiming or posting.
                const hold = customSource
                  ? item.sourceType === 'custom' &&
                    typeof sentIdentity === 'string' && /^[a-f0-9]{64}$/i.test(sentIdentity)
                    ? dispatchRateLimitHold(error, { [DISPATCH_IDENTITY_KEY]: sentIdentity, ...(error instanceof WorkflowDispatchUnconfirmedError ? { [UNCONFIRMED_AT_KEY]: dispatchAttemptAt ?? claimedAt ?? new Date().toISOString() } : {}) }) : null
                  : error instanceof WorkflowDispatchRateLimitError
                  ? error.dispatchIdentity === undefined ? null
                    : dispatchRateLimitHold(error, { [DISPATCH_IDENTITY_KEY]: error.dispatchIdentity })
                  : dispatchRateLimitHold(error, null);
                if (customSource && hold && error instanceof WorkflowDispatchUnconfirmedError) hold.status_message = 'Checking whether GitHub started packaging. No retry has been sent.';
                const patch: Database['public']['Tables']['packaging_jobs']['Update'] = hold ?? {
                  status: 'failed', error_code: error.code, error_stage: 'authenticate',
                  error_category: 'network', error_message: error.message,
                  completed_at: new Date().toISOString(),
                };
                const { data: won, error: writeError } = claimedAt
                  ? await ownedWrite(patch, true)
                  : await supabase.from('packaging_jobs').update(patch)
                    .eq('id', job.id).in('status', hold ? ['queued', 'awaiting_qa'] : ['queued'])
                    .is('github_run_id', null).is('callback_run_id', null)
                    .is('cancelled_at', null).is('archived_at', null).is('error_details', null)
                    .select('id').maybeSingle();
                if (won && !writeError && hold) {
                  if (ownsHistory) standardDeferred = true;
                  response.triggered++;
                  response.results.push({
                    ...card,
                    success: true, packaging_job_id: packagingJobId,
                    code: error.code,
                  });
                  return false;
                }
                if (won && !writeError && historyId) {
                  await supabase.from('auto_update_history').update({
                    status: 'failed', error_message: error.message,
                    completed_at: new Date().toISOString(),
                  }).eq('id', historyId);
                }
                response.failed++;
                response.results.push({
                  ...card, success: false,
                  packaging_job_id: packagingJobId, code: error.code,
                  error: writeError ? 'Could not schedule the automatic retry. Refresh the deployment status.'
                    : won ? 'Packaging could not start safely. Refresh the deployment status.'
                    : 'Deployment status changed before the retry could be scheduled. Refresh the deployment status.',
                });
                return false;
              }
              if (!isQaGateError(error)) {
                if (claimedAt) {
                  const { data: deferred, error: resumeError } = await ownedWrite({
                    status: 'awaiting_qa', packaging_started_at: null,
                    qa_resume_due_at: new Date(Date.now() + 60_000).toISOString(),
                  }, true);
                  if (deferred && !resumeError && ownsHistory) standardDeferred = true;
                }
                throw error;
              }

              // The status can change between the pre-job auto-update gate and
              // the final dispatch gate. Make that race an explicit safety
              // cancellation rather than leaving a queued/failed mystery job.
              const message = describeQaGateError(error);
              const completedAt = new Date().toISOString();
              const { data: cancelled, error: cancelError } = await ownedWrite({
                  status: 'cancelled',
                  status_message: 'Waiting for the installation test to finish',
                  error_message: message,
                  cancelled_at: completedAt,
                  completed_at: completedAt,
                });
              if (cancelled && !cancelError && historyId) {
                await supabase
                  .from('auto_update_history')
                  .update({
                    status: 'cancelled',
                    error_message: message,
                    completed_at: completedAt,
                  })
                  .eq('id', historyId);
              }

              response.failed++;
              response.results.push({
                ...card,
                success: false,
                skipped: true,
                code: error.code,
                error: cancelled && !cancelError ? message : 'Deployment status changed before packaging could start. Refresh the deployment status.',
              });
              return false;
            }
          }
          return true;
        };

        if (triggerResult.success && triggerResult.packagingJobId) {
          const companionJobId = triggerResult.companionPackagingJobId;
          let dispatched = false;
          try {
            dispatched = await dispatchJob(triggerResult.packagingJobId, triggerResult.historyId, true, response);
          } finally {
            dispatches.set(jobKey, dispatched || standardDeferred ? 'started' : 'failed');
            if (companionJobId) {
              try {
                if (dispatched || standardDeferred) {
                  await dispatchJob(companionJobId, undefined, false, { triggered: 0, failed: 0, results: [] });
                } else {
                  const cancelledAt = new Date().toISOString();
                  const { error } = await supabase.from('packaging_jobs').update({
                    status: 'cancelled',
                    status_message: 'Standard update could not be dispatched',
                    cancelled_at: cancelledAt,
                    completed_at: cancelledAt,
                  }).eq('id', companionJobId).eq('user_id', user.userId).eq('tenant_id', req.tenant_id)
                    .eq('auto_update_policy_id', policy.id).eq('is_auto_update', true)
                    .in('status', ['queued', 'awaiting_qa'])
                    .is('github_run_id', null).is('callback_run_id', null)
                    .is('cancelled_at', null).is('archived_at', null).is('error_details', null)
                    .select('id').maybeSingle();
                  if (error) console.error('Update Only companion cancellation failed:', databaseErrorCode(error.code));
                }
              } catch (error) {
                console.error('Failed to process the Update Only companion:', errorForLog(error));
              }
            }
          }
          if (!dispatched) {
            if (companionJobId) response.results.at(-1)!.companion_packaging_job_id = companionJobId;
            continue;
          }
          // If local packager mode, the job stays in 'queued'/'packaging' for local pickup

          response.triggered++;
          response.results.push({
            ...card,
            success: true,
            packaging_job_id: triggerResult.packagingJobId,
            ...(triggerResult.companionPackagingJobId
              ? { companion_packaging_job_id: triggerResult.companionPackagingJobId } : {}),
          });
        } else if (!triggerResult.success) {
          if (triggerResult.code !== 'UPDATE_IN_PROGRESS') response.failed++;
          response.results.push({
            ...card,
            success: false,
            skipped: triggerResult.skipped || undefined,
            code: triggerResult.code,
            error: triggerResult.error || triggerResult.skipReason || 'Unknown error',
          });
        }
      } catch (error) {
        response.failed++;
        response.results.push({
          ...card,
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    }

    response.success = response.failed === 0;

    return NextResponse.json(response);
  } catch {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
