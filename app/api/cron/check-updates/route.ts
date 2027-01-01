/**
 * Check Updates Cron Job
 * Runs daily to detect available updates for deployed Intune apps
 * Stores results in update_check_results for notification processing
 * Triggers auto-updates for apps with auto_update policy
 */

import { companionRetryVersion } from '@/lib/auto-update/companion-retry';
import { isUpdateOnlyCompanion } from '@/lib/auto-update/update-only-companion';
import { NextResponse } from 'next/server';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { getDatabase, isSqliteMode } from '@/lib/db';
import { runSqliteUpdateCheck } from '@/lib/auto-update/sqlite';
import { retryPendingDependencyRewires } from '@/lib/auto-update/parent-dependency-rewire';
import { getLatestSupabaseUpload } from '@/lib/db/supabase-upload-history';
import { parseVersion, compareVersions } from '@/lib/version-compare';
import {
  AutoUpdateTrigger,
  getLatestInstallerInfo,
} from '@/lib/auto-update/trigger';
import { AppUpdatePolicy, autoUpdateScopeReason, shouldSkipUpdate } from '@/types/update-policies';
import { getCatalogSource } from '@/lib/catalog';
import { needsCatalogDescription, resolveCatalogDescriptions } from '@/lib/catalog-description';
import { databaseErrorCode, databaseErrorText } from '@/lib/db/error-log';
import { logValue } from '@/lib/server-log';
import { filterPoliciesByCurrentAccess } from '@/lib/msp/revocation';

const BATCH_SIZE = 50;
const SCAN_CONCURRENCY = 3;
// Overlap network waits within the cron budget while bounding database load.
const AUTO_UPDATE_CONCURRENCY = 4;
const UTC_DAY_MS = 24 * 60 * 60 * 1000;
// Leave time for the current batch or trigger to finish and for cleanup.
const RUN_BUDGET_MS = 240_000;

interface UploadHistoryRecord {
  id: string;
  user_id: string;
  winget_id: string;
  version: string;
  display_name: string;
  intune_app_id: string;
  intune_tenant_id: string | null;
  removed_at?: string | null;
  deployed_at?: string | null;
  packaging_jobs: { updateOnlyCompanion: unknown } | null;
}

interface UpdateCheckInsert {
  user_id: string;
  tenant_id: string;
  winget_id: string;
  intune_app_id: string;
  display_name: string;
  current_version: string;
  latest_version: string;
  is_critical: boolean;
  is_managed: boolean;
  notified_at: string | null;
  detected_at: string;
  updated_at: string;
}

type ScheduledUpdate = Pick<UpdateCheckInsert, 'user_id' | 'tenant_id' | 'winget_id' | 'intune_app_id' |
  'current_version' | 'latest_version' | 'is_managed'> & { companionOnly?: boolean };

type CheckError = string | { message: string; log: string };

function queryFailure(prefix: string, error: { message: string; code?: string }) {
  return {
    message: `${prefix}: ${error.message}`,
    log: `${prefix}: database error (code: ${databaseErrorCode(error.code)})`,
  };
}

interface AutoUpdateResult {
  triggered: number;
  skipped: number;
  failed: number;
  deferred: number;
  errors: CheckError[];
}

interface ExistingUpdateCheckRow {
  id: string;
  user_id: string;
  tenant_id: string;
  winget_id: string;
  intune_app_id: string;
  current_version: string;
  display_name: string;
  latest_version: string;
  is_managed: boolean | null;
  notified_at: string | null;
}

interface FilterPolicyRow {
  user_id: string;
  tenant_id: string;
  winget_id: string;
  policy_type: string;
  pinned_version: string | null;
}

// PostgREST caps every response (1000 rows by default), so list reads are
// paged to make sure a large result is never silently truncated.
const PAGE_SIZE = 1000;
// Keeps each `id=in.(...)` delete well inside URL length limits.
const DELETE_CHUNK_SIZE = 100;

/**
 * Read every row of a query with keyset paging on `id`. The callback must
 * return the query filtered to `id > afterId` (when set), ordered by `id`
 * and limited to PAGE_SIZE. Keyset paging does not skip rows when other
 * requests delete rows between pages, and a project can lower max-rows
 * below PAGE_SIZE. Stop on an empty page or an exact count of the remaining rows.
 */
async function fetchAllRows(
  query: (
    afterId: string | null
  ) => PromiseLike<{ data: unknown[] | null; count?: number | null; error: { message: string } | null }>
): Promise<{ data: unknown[]; error: { message: string } | null }> {
  const rows: unknown[] = [];
  let afterId: string | null = null;
  for (;;) {
    const { data, error, count } = await query(afterId);
    if (error) {
      return { data: rows, error };
    }
    const page = data ?? [];
    if (page.length === 0) {
      return { data: rows, error: null };
    }
    rows.push(...page);
    if (count != null && page.length === count) return { data: rows, error: null };
    const lastId = (page[page.length - 1] as { id?: unknown }).id;
    if (typeof lastId !== 'string' || lastId === afterId) {
      // Never loop on a page that cannot advance the key.
      const error = { code: 'PAGE_STUCK', message: 'Paged read did not return an advancing id', details: null, hint: null };
      return { data: rows, error };
    }
    afterId = lastId;
  }
}

function deployedAtMs(record: UploadHistoryRecord): number {
  const time = record.deployed_at ? Date.parse(record.deployed_at) : NaN;
  return Number.isNaN(time) ? 0 : time;
}

/**
 * Process auto-updates for detected updates
 */
async function processAutoUpdates(
  supabase: SupabaseClient,
  autoUpdateTrigger: AutoUpdateTrigger,
  updates: ScheduledUpdate[],
  budgetSpent: () => boolean
): Promise<AutoUpdateResult> {
  const result: AutoUpdateResult = {
    triggered: 0,
    skipped: 0,
    failed: 0,
    deferred: 0,
    errors: [],
  };

  if (updates.length === 0) return result;

  // Read every enabled auto-update policy. Few users have one, while a user
  // filter would list every user with an update and exceed URL limits.
  const { data: policyRows, error: policyError } = await fetchAllRows((afterId) => {
    const query = supabase
      .from('app_update_policies')
      .select('*')
      .eq('policy_type', 'auto_update')
      .eq('is_enabled', true);
    return (afterId ? query.gt('id', afterId) : query).order('id').limit(PAGE_SIZE);
  });

  if (policyError) {
    result.errors.push(queryFailure('Failed to fetch policies', policyError));
    return result;
  }

  const allPolicies = policyRows as AppUpdatePolicy[];
  if (allPolicies.length === 0) {
    return result;
  }

  // This run has no signed-in user, so access is checked here: a policy only
  // acts while its owner may still work in the policy's tenant.
  const access = await filterPoliciesByCurrentAccess(
    supabase as unknown as Parameters<typeof filterPoliciesByCurrentAccess>[0],
    allPolicies
  );
  if (access.error) {
    const suffix = '. Auto-updates were skipped for this run.';
    result.errors.push({ message: access.error + suffix, log: (access.logError ?? access.error) + suffix });
  } else if (access.denied.length > 0) {
    console.warn(
      `[auto-update] ${access.denied.length} policies skipped: the owner no longer has access to the tenant`
    );
  }
  const policies = access.allowed;

  // Create lookup map for policies
  const policyMap = new Map<string, AppUpdatePolicy>();
  policies.forEach((policy) => {
    const key = `${policy.user_id}:${policy.tenant_id}:${policy.winget_id}`;
    policyMap.set(key, policy);
  });

  // Give policies that have never triggered, or triggered least recently, the first slots.
  const candidates = updates.flatMap((update) => {
    const policy = policyMap.get(`${update.user_id}:${update.tenant_id}:${update.winget_id}`);
    if (!policy) return [];
    if (update.companionOnly) {
      const version = companionRetryVersion(policy, update.latest_version);
      if (!version) return [];
      update = { ...update, current_version: version };
    }
    const lastTriggered = policy.last_auto_update_at ? Date.parse(policy.last_auto_update_at) : Number.MIN_SAFE_INTEGER;
    return [{ update, policy, lastTriggered }];
  }).sort((a, b) => a.lastTriggered - b.lastTriggered);

  // Missing descriptions are filled from the catalog (#2163). Resolve every
  // distinct eligible id once, in parallel under one shared deadline, instead of
  // letting each job wait out its own: a stalled catalog then costs the pass one
  // deadline in total, not one per job. Ids that have not answered keep the
  // generic text.
  const catalogDescriptions = budgetSpent() ? new Map<string, string>() : await resolveCatalogDescriptions(
    candidates.flatMap(({ update, policy }) => {
      if (
        shouldSkipUpdate(policy, update.latest_version) ||
        autoUpdateScopeReason(policy.auto_update_scope, update.current_version, update.latest_version)
      ) {
        return [];
      }
      const config = policy.deployment_config;
      return needsCatalogDescription(config?.description, {
        sourceType: config?.sourceType,
        wingetId: update.winget_id,
      })
        ? [update.winget_id]
        : [];
    })
  );

  const processedPolicies = new Set<string>();
  const blockedTenants = new Set<string>();
  // Process each policy once, even when several Intune apps share a Winget ID.
  async function processCandidate({ update, policy }: typeof candidates[number]) {
    if (processedPolicies.has(policy.id)) return;

    // Check if update should be skipped based on policy
    if (shouldSkipUpdate(policy, update.latest_version)) {
      result.skipped++;
      return;
    }

    if (blockedTenants.has(policy.tenant_id)) {
      processedPolicies.add(policy.id);
      result.skipped++;
      return;
    }

    if (budgetSpent()) {
      // Count the remaining policies without doing any work for them.
      processedPolicies.add(policy.id);
      result.deferred++;
      return;
    }

    if (autoUpdateTrigger.isRateLimited(policy.user_id, policy.tenant_id)) {
      processedPolicies.add(policy.id);
      result.skipped++;
      return;
    }

    try {
      const source = await getLatestSupabaseUpload(supabase, update.user_id, update.tenant_id, update.winget_id, {
        intuneDisplayName: policy.deployment_config?.intuneDisplayName ?? null,
      });
      if (!source && (policy.deployment_config?.intuneDisplayName || update.is_managed)) return;
      if (update.companionOnly && (!source?.packaging_job_id || compareVersions(source.version, update.latest_version) !== 0)) return;
      const currentVersion = !update.companionOnly && source && source.intune_app_id !== update.intune_app_id
        ? source.version : update.current_version;
      processedPolicies.add(policy.id);
      if (compareVersions(currentVersion, update.latest_version) >= 0 ||
          // The trigger checks retry scope against the refreshed companion version.
          (!update.companionOnly && autoUpdateScopeReason(policy.auto_update_scope, currentVersion, update.latest_version))) {
        result.skipped++;
        return;
      }

      // Get installer info for the new version
      const installerResolution = await getLatestInstallerInfo(
        supabase,
        update.winget_id,
        policy.deployment_config?.architecture,
        policy.deployment_config?.installScope
      );

      if (!installerResolution.ok) {
        result.errors.push(
          `${update.winget_id} v${update.latest_version}: ${installerResolution.failure.message}`
        );
        result.failed++;
        return;
      }
      const installerInfo = installerResolution.info;

      if (update.companionOnly && installerInfo.latestVersion !== update.latest_version) return;
      installerInfo.currentVersion = currentVersion;
      installerInfo.currentIntuneAppId = source?.intune_app_id || update.intune_app_id;

      // Scheduled jobs, including the companion, enter the guarded QA resume
      // path. The manual trigger uses inline dispatch.
      const triggerResult = await autoUpdateTrigger.triggerAutoUpdate(
        policy,
        installerInfo,
        {
          admitViaQaResume: true, catalogDescriptions,
          ...(update.companionOnly ? { retryStandardJobId: source!.packaging_job_id! } : {}),
        }
      );

      if (triggerResult.success) {
        result.triggered++;
      } else if (triggerResult.tokenError === 'consent_not_granted' || triggerResult.error === 'Tenant consent is no longer active') {
        blockedTenants.add(policy.tenant_id);
        if (triggerResult.skipped) result.skipped++;
        else result.failed++;
        result.errors.push(`Auto-updates blocked for tenant ${policy.tenant_id}: Tenant consent is no longer active`);
      } else if (triggerResult.skipped) {
        result.skipped++;
        // Surface persistent verification problems even when the policy stays enabled.
        if (triggerResult.code === 'RATE_LIMIT_UNVERIFIED') {
          const prefix = `Rate limit could not be verified for ${update.winget_id}: `;
          result.errors.push({
            message: prefix + triggerResult.skipReason,
            log: prefix + (triggerResult.logError ?? triggerResult.skipReason),
          });
        }
        if (triggerResult.code === 'CURATED_RELEASE_UNAVAILABLE' || triggerResult.code === 'CURATED_CATALOG_EXPIRED') {
          result.errors.push(`${triggerResult.code} for ${update.winget_id}: ${triggerResult.skipReason}`);
        }
        if (triggerResult.code === 'POLICY_CHANGED' || triggerResult.code === 'SAVED_SETTINGS_UNVERIFIED') {
          console.warn(`[auto-update] Skipped update (${triggerResult.code})`);
        } else if (triggerResult.code === 'UNINSTALL_DETECTION_INVALID') {
          console.warn(`[auto-update] ${update.winget_id} skipped (${triggerResult.code})`);
        } else if (triggerResult.code === 'UPDATE_SCOPE_HELD' || triggerResult.code === 'CURATED_LICENCE_NOT_ACCEPTED' || triggerResult.code?.startsWith('CURATED_CONFIG_VERIFICATION')) {
          console.warn(`[auto-update] ${update.winget_id} skipped for tenant ${update.tenant_id}: ${triggerResult.skipReason}`);
        }
      } else {
        result.failed++;
        const prefix = `Failed to trigger auto-update for ${update.winget_id}: `;
        result.errors.push({
          message: prefix + triggerResult.error,
          log: prefix + (triggerResult.logError ?? triggerResult.error),
        });
      }
    } catch (error) {
      result.failed++;
      const prefix = `Error processing auto-update for ${update.winget_id}: `;
      const message = error instanceof Error ? error.message : String(error);
      result.errors.push({ message: prefix + message, log: prefix + (databaseErrorText(error) ?? message) });
    }
  }

  // Rate checks read before writing. Reserve both scopes through the entire
  // trigger, including any decision to block a tenant or retry a sibling.
  const active = new Map<Promise<void>, AppUpdatePolicy>();
  while (candidates.length || active.size) {
    const users = new Set<string>();
    const tenants = new Set<string>();
    for (const policy of active.values()) {
      users.add(policy.user_id);
      tenants.add(policy.tenant_id);
    }

    for (let i = 0; i < candidates.length && active.size < AUTO_UPDATE_CONCURRENCY;) {
      const { policy } = candidates[i];
      const waiting = users.has(policy.user_id) || tenants.has(policy.tenant_id);
      // Reserve waiting candidates' scopes too so neither queue can jump ahead.
      users.add(policy.user_id);
      tenants.add(policy.tenant_id);
      if (waiting) {
        i++;
        continue;
      }

      const [candidate] = candidates.splice(i, 1);
      const task = processCandidate(candidate).finally(() => active.delete(task));
      active.set(task, policy);
    }
    await Promise.race(active.keys());
  }

  return result;
}

export async function GET(request: Request) {
  const startedAt = Date.now();
  const deadlineAt = startedAt + RUN_BUDGET_MS;
  const budgetSpent = () => Date.now() >= deadlineAt;

  // Fail closed: without a configured secret, "Bearer undefined" must not pass.
  if (!isAuthorizedCronRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  // Self-hosted deployments have no Supabase. Run the catalog-based check
  // through the database adapter and queue any auto-update jobs for the local
  // packager. Schedule this route externally (see the self-hosting docs).
  if (isSqliteMode()) {
    try {
      const { reconcileDeployments } = await import('@/lib/auto-update/finish-deployment');
      await reconcileDeployments(getDatabase(), true);
      const summary = await runSqliteUpdateCheck(getDatabase());
      return NextResponse.json({ success: !summary.catalogErrors?.length, mode: 'sqlite', ...summary });
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Update check failed' },
        { status: 500 }
      );
    }
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !supabaseServiceKey) {
    return NextResponse.json(
      { error: 'Missing Supabase configuration' },
      { status: 500 }
    );
  }

  const supabase = createClient(supabaseUrl, supabaseServiceKey);

  // Initialize auto-update trigger
  const autoUpdateTrigger = new AutoUpdateTrigger(supabaseUrl, supabaseServiceKey);

  try {
    await retryPendingDependencyRewires(getDatabase());

    // Get users with notifications enabled
    const { data: notificationUsers, error: usersError } = await supabase
      .from('notification_preferences')
      .select('user_id, notify_critical_only')
      .eq('email_enabled', true);

    if (usersError) {
      throw usersError;
    }

    // Also get users with enabled webhooks
    const { data: webhookUsers, error: webhooksError } = await supabase
      .from('webhook_configurations')
      .select('user_id')
      .eq('is_enabled', true);

    if (webhooksError) {
      throw webhooksError;
    }

    // Discover split targets in the existing user lookup. Fetch the full
    // policy snapshot only when dispatching candidates after the batch scan.
    const { data: autoUsers, error: autoUpdateError } = await fetchAllRows(afterId => {
      const query = supabase.from('app_update_policies')
        .select('id,user_id,tenant_id,winget_id,companion_version:deployment_config->updateOnlyCompanion->>deployedVersion', { count: 'exact' })
        .eq('policy_type', 'auto_update').eq('is_enabled', true);
      return (afterId ? query.gt('id', afterId) : query).order('id').limit(PAGE_SIZE);
    });
    if (autoUpdateError) throw autoUpdateError;
    const autoUpdateUsers = autoUsers as Array<Pick<AppUpdatePolicy, 'user_id' | 'tenant_id' | 'winget_id'> & {
      companion_version: string | null;
    }>;
    const splitApps = new Set(autoUpdateUsers.filter(row => row.companion_version)
      .map(row => `${row.user_id}:${row.tenant_id}:${row.winget_id}`));

    // Always include users that have deployed apps tracked in upload_history.
    // Without this, updates can stay at zero for users who did not enable notifications.
    const { data: deploymentUsers, error: deploymentUsersError } = await fetchAllRows((afterId) => {
      const query = supabase.from('upload_history').select('id, user_id');
      return (afterId ? query.gt('id', afterId) : query).order('id').limit(PAGE_SIZE);
    });

    if (deploymentUsersError) {
      throw deploymentUsersError;
    }

    // Combine unique user IDs
    const userIds = new Set<string>();
    notificationUsers?.forEach((u) => userIds.add(u.user_id));
    webhookUsers?.forEach((u) => userIds.add(u.user_id));
    autoUpdateUsers?.forEach((u) => userIds.add(u.user_id));
    (deploymentUsers as Array<{ user_id: string }>).forEach((u) => userIds.add(u.user_id));

    if (userIds.size === 0) {
      return NextResponse.json({
        success: true,
        message: 'No users with tracked deployments',
        usersChecked: 0,
        usersDeferred: 0,
        updatesFound: 0,
        autoUpdates: { triggered: 0, skipped: 0, failed: 0, deferred: 0 },
      });
    }

    // Get all curated apps with their latest versions
    const errors: CheckError[] = [];
    const curatedApps = await getCatalogSource().getAllLatestVersions((catalog) => {
      errors.push(`The ${catalog} catalog was unavailable.`);
    });
    const catalogsComplete = errors.length === 0;

    // Create a map for quick lookup
    const latestVersions = new Map<string, string>();
    curatedApps?.forEach((app) => {
      if (app.latest_version) {
        latestVersions.set(app.winget_id, app.latest_version);
      }
    });

    // Get all ignore/pin policies to filter out updates
    // A missing policy would let an ignored or pinned app through, so a
    // failed read stops the run.
    const { data: filterPolicies, error: filterPoliciesError } = await fetchAllRows((afterId) => {
      const query = supabase
        .from('app_update_policies')
        .select('id, user_id, tenant_id, winget_id, policy_type, pinned_version')
        .in('policy_type', ['ignore', 'pin_version']);
      return (afterId ? query.gt('id', afterId) : query).order('id').limit(PAGE_SIZE);
    });

    if (filterPoliciesError) {
      throw filterPoliciesError;
    }

    // Create lookup for ignored apps
    const ignoredApps = new Set<string>();
    const pinnedVersions = new Map<string, string>();
    (filterPolicies as FilterPolicyRow[]).forEach((policy) => {
      const key = `${policy.user_id}:${policy.tenant_id}:${policy.winget_id}`;
      if (policy.policy_type === 'ignore') {
        ignoredApps.add(key);
      } else if (policy.policy_type === 'pin_version' && policy.pinned_version) {
        pinnedVersions.set(key, policy.pinned_version);
      }
    });

    let totalUpdatesFound = 0;
    let totalUsersChecked = 0;
    const updatesByBatch: ScheduledUpdate[][] = [];

    const userIdArray = Array.from(userIds);
    const batchCount = Math.ceil(userIdArray.length / BATCH_SIZE);
    // Give each batch a turn at the start of the run as the UTC day changes.
    const firstBatch = Math.floor(startedAt / UTC_DAY_MS) % batchCount;
    let usersDeferred = userIdArray.length;

    async function scanBatch(batch: string[], scheduled: ScheduledUpdate[]) {
      // Get deployed apps for this batch of users
      const { data: deployedRows, error: deployedError } = await fetchAllRows((afterId) => {
        // PostgREST -> preserves the JSON type. ->> would turn true and "true" into the same text.
        const query = supabase.from('upload_history').select(
          'id,user_id,winget_id,version,display_name,intune_app_id,intune_tenant_id,deployed_at,removed_at,' +
          'packaging_jobs(updateOnlyCompanion:package_config->updateOnlyCompanion)'
        ).in('user_id', batch);
        return (afterId ? query.gt('id', afterId) : query).order('id').limit(PAGE_SIZE);
      });

      if (deployedError) {
        const failure = queryFailure('Skipped a batch, could not load deployed apps', deployedError);
        console.error(`[check-updates] ${failure.log}`);
        errors.push(failure);
        return;
      }

      const deployments = deployedRows as UploadHistoryRecord[];
      const isCompanion = (row: typeof deployments[number]) => isUpdateOnlyCompanion(row.packaging_jobs);
      const deployedApps = deployments.filter(row => !row.removed_at && !isCompanion(row));
      const identity = (row: UploadHistoryRecord) => `${row.user_id}:${row.intune_tenant_id}:${row.intune_app_id}`;
      const activeIds = new Set(deployments.filter(row => !row.removed_at).map(identity));
      const excludedUpdateKeys = new Set(deployments.filter(row => isCompanion(row) || (row.removed_at && !activeIds.has(identity(row))))
        .map(row => `${row.user_id}:${row.intune_tenant_id || 'default'}:${row.winget_id}:${row.intune_app_id}`));
      if (deployments.length === 0) {
        return;
      }

      // Load prior update rows for this batch so the upsert can preserve
      // notified_at for unchanged updates but reset it to null when
      // latest_version changed. Without the reset, an app that was already
      // notified for an older version never notifies again on the next bump.
      // Without these rows every pending update would look new and be
      // notified again, so the batch is skipped when they cannot be loaded.
      const { data: priorData, error: priorError } = await fetchAllRows((afterId) => {
        const query = supabase
          .from('update_check_results')
          .select('id, user_id, tenant_id, winget_id, intune_app_id, current_version, display_name, latest_version, is_managed, notified_at')
          .in('user_id', batch);
        return (afterId ? query.gt('id', afterId) : query).order('id').limit(PAGE_SIZE);
      });

      if (priorError) {
        const failure = queryFailure('Skipped a batch, could not load existing update rows', priorError);
        console.error(`[check-updates] ${failure.log}`);
        errors.push(failure);
        return;
      }

      const priorRows = priorData as ExistingUpdateCheckRow[];
      const priorMap = new Map<string, ExistingUpdateCheckRow>();
      const priorRowsByApp = new Map<string, ExistingUpdateCheckRow[]>();
      priorRows.forEach((row) => {
        priorMap.set(`${row.user_id}:${row.tenant_id}:${row.winget_id}:${row.intune_app_id}`, row);
        const appKey = `${row.user_id}:${row.tenant_id}:${row.winget_id}`;
        if (!excludedUpdateKeys.has(`${appKey}:${row.intune_app_id}`)) {
          priorRowsByApp.set(appKey, [...(priorRowsByApp.get(appKey) ?? []), row]);
        }
      });

      // Row keys whose app this batch compared against the catalog. Only these
      // may be removed by the stale cleanup below. Rows written by the
      // on-demand refresh for apps the cron never scans (teammate deployments,
      // claimed apps, manual mappings, catalog matches) are left alone; the
      // refresh recomputes them and the 30 day cleanup is their backstop.
      const evaluatedUpdateKeys = new Set(excludedUpdateKeys);
      const activeUpdateKeys = new Set<string>();

      // Group by user and tenant
      const userTenantApps = new Map<string, UploadHistoryRecord[]>();
      deployedApps.forEach((app: UploadHistoryRecord) => {
        const key = `${app.user_id}:${app.intune_tenant_id || 'default'}`;
        if (!userTenantApps.has(key)) {
          userTenantApps.set(key, []);
        }
        userTenantApps.get(key)!.push(app);
      });

      // Check for updates
      const updates: UpdateCheckInsert[] = [];

      for (const [key, apps] of userTenantApps) {
        const [userId, tenantId] = key.split(':');
        totalUsersChecked++;

        // Get unique apps by winget_id (keep the latest deployment). Ties go
        // to the most recent deployment, the closest match without a Graph
        // call to the refresh, which prefers the most recently modified
        // Intune object. The cron cannot see objects deleted in Intune: if the
        // newest deployment was deleted there, the refresh compares an older
        // object, and the two can still disagree about that app.
        const uniqueApps = new Map<string, UploadHistoryRecord>();
        apps.forEach((app) => {
          const existing = uniqueApps.get(app.winget_id);
          if (!existing) {
            uniqueApps.set(app.winget_id, app);
            return;
          }
          const comparison = compareVersions(app.version, existing.version);
          if (comparison > 0 || (comparison === 0 && deployedAtMs(app) > deployedAtMs(existing))) {
            uniqueApps.set(app.winget_id, app);
          }
        });

        for (const app of uniqueApps.values()) {
          const latestVersion = latestVersions.get(app.winget_id);
          if (!latestVersion) continue;

          // Check if this app is ignored
          const appKey = `${userId}:${tenantId}:${app.winget_id}`;
          if (ignoredApps.has(appKey)) {
            continue; // Skip ignored apps
          }

          // Check if pinned to a specific version
          const pinnedVersion = pinnedVersions.get(appKey);
          if (pinnedVersion && latestVersion !== pinnedVersion) {
            continue; // Skip if pinned to different version
          }

          // Every deployment of this app by this user is covered by the
          // comparison below: the newest one is compared and older Intune
          // objects of the same app are superseded by it.
          const ownIntuneAppIds = new Set(
            apps
              .filter((deployment) => deployment.winget_id === app.winget_id)
              .map((deployment) => deployment.intune_app_id)
          );
          for (const intuneAppId of ownIntuneAppIds) {
            evaluatedUpdateKeys.add(`${appKey}:${intuneAppId}`);
          }

          // A companion retry participates in the same budget and tenant queue,
          // without creating an available update or notifying the user.
          if (splitApps.has(appKey) && compareVersions(app.version, latestVersion) === 0) {
            scheduled.push({ user_id: userId, tenant_id: tenantId, winget_id: app.winget_id,
              intune_app_id: app.intune_app_id, current_version: app.version, latest_version: latestVersion,
              is_managed: true, companionOnly: true });
          }

          // Compare versions
          if (compareVersions(app.version, latestVersion) < 0) {
            // The refresh keeps one row per app, for the newest Intune object
            // in the tenant. When that is an object this user did not deploy
            // (for example a teammate's copy) that is at least as new as the
            // user's deployment and still outdated, update that row instead
            // of adding a second row for the same app.
            const refreshRow = (priorRowsByApp.get(appKey) ?? [])
              .filter((row) => !ownIntuneAppIds.has(row.intune_app_id))
              .reduce<ExistingUpdateCheckRow | null>(
                (newest, row) =>
                  !newest || compareVersions(row.current_version, newest.current_version) > 0
                    ? row
                    : newest,
                null
              );
            const target =
              refreshRow &&
              compareVersions(refreshRow.current_version, app.version) >= 0 &&
              compareVersions(refreshRow.current_version, latestVersion) < 0
                ? {
                    intune_app_id: refreshRow.intune_app_id,
                    display_name: refreshRow.display_name,
                    current_version: refreshRow.current_version,
                    // Keep the refresh's provenance for an object this user
                    // did not deploy.
                    is_managed: refreshRow.is_managed ?? true,
                  }
                : {
                    intune_app_id: app.intune_app_id,
                    display_name: app.display_name,
                    current_version: app.version,
                    // The cron only scans apps from upload_history, so its
                    // own rows are for IntuneGet-managed apps.
                    is_managed: true,
                  };

            // Check if it's a critical update (major version change)
            const latestMajor = parseVersion(latestVersion).major;
            const isCritical = latestMajor > parseVersion(target.current_version).major;

            // Preserve notified_at only when the same version is still pending;
            // a changed latest_version resets it so the new version notifies.
            const targetKey = `${appKey}:${target.intune_app_id}`;
            const prior = priorMap.get(targetKey);
            const notifiedAt =
              prior && prior.latest_version === latestVersion ? prior.notified_at : null;
            const now = new Date().toISOString();

            const updateRecord = {
              user_id: userId,
              tenant_id: tenantId,
              winget_id: app.winget_id,
              ...target,
              latest_version: latestVersion,
              is_critical: isCritical,
              notified_at: notifiedAt,
              detected_at: now,
              updated_at: now,
            };

            updates.push(updateRecord);
            // Auto-updates act on this user's own deployment.
            scheduled.push({
              ...updateRecord,
              intune_app_id: app.intune_app_id,
              current_version: app.version,
              is_managed: true,
            });
            activeUpdateKeys.add(targetKey);
          }
        }
      }

      // Upsert updates
      let upsertFailed = false;
      if (updates.length > 0) {
        const { error: upsertError } = await supabase
          .from('update_check_results')
          .upsert(updates, {
            onConflict: 'user_id,tenant_id,winget_id,intune_app_id',
          });

        if (upsertError) {
          upsertFailed = true;
          const failure = queryFailure("Error upserting updates, kept the batch's existing rows", upsertError);
          console.error(`[check-updates] ${failure.log}`);
          errors.push(failure);
        } else {
          totalUpdatesFound += updates.length;
        }
      }

      // Remove stale rows for apps this batch evaluated that are no longer
      // outdated. This clears outdated entries from older Intune app objects
      // and resolved updates. Rows for apps the batch did not evaluate are
      // kept with their notified and dismissed state, so they are not
      // notified again. When the upsert failed, nothing is removed, so the
      // batch keeps a consistent set of rows until the next run.
      const staleIds = upsertFailed ? [] : priorRows
        .filter((row) => {
          const rowKey = `${row.user_id}:${row.tenant_id}:${row.winget_id}:${row.intune_app_id}`;
          return evaluatedUpdateKeys.has(rowKey) && !activeUpdateKeys.has(rowKey);
        })
        .map((row) => row.id);

      for (let start = 0; start < staleIds.length; start += DELETE_CHUNK_SIZE) {
        const { error: staleDeleteError } = await supabase
          .from('update_check_results')
          .delete()
          .in('id', staleIds.slice(start, start + DELETE_CHUNK_SIZE));

        if (staleDeleteError) {
          errors.push(queryFailure('Error deleting stale updates', staleDeleteError));
        }
      }
    }

    // Stagger starts to avoid a burst of reads, but overlap slow batches.
    // Observe every rejection immediately and drain started work before returning a 500.
    const activeScans = new Set<Promise<void>>();
    const scanFailures: unknown[] = [];
    for (let i = 0; i < batchCount; i++) {
      if (activeScans.size === SCAN_CONCURRENCY) await Promise.race(activeScans);
      if (scanFailures.length || budgetSpent()) break;

      const start = ((firstBatch + i) % batchCount) * BATCH_SIZE;
      const batch = userIdArray.slice(start, start + BATCH_SIZE);
      usersDeferred -= batch.length;
      // Preserve the rotated order for policies tied on last trigger time.
      const scheduled: ScheduledUpdate[] = [];
      updatesByBatch.push(scheduled);
      const task = scanBatch(batch, scheduled)
        .catch(error => { scanFailures.push(error); })
        .finally(() => activeScans.delete(task));
      activeScans.add(task);
      if (i + 1 < batchCount) await new Promise(resolve => setTimeout(resolve, 100));
    }
    await Promise.all(activeScans);
    if (scanFailures.length) throw scanFailures[0];

    // Process auto-updates for all detected updates
    const autoUpdateResult = await processAutoUpdates(
      supabase, autoUpdateTrigger, updatesByBatch.flat(), budgetSpent
    );

    if (usersDeferred > 0 || autoUpdateResult.deferred > 0) {
      errors.push(`Time budget reached: ${usersDeferred} users and ${autoUpdateResult.deferred} auto-updates deferred to the next run`);
    }
    errors.push(...autoUpdateResult.errors);

    // Age alone cannot tell us whether an unavailable catalog still has an update.
    if (catalogsComplete) {
      const { error: cleanupError } = await supabase
        .from('update_check_results')
        .delete()
        .lt('detected_at', new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString());

      if (cleanupError) {
        errors.push(queryFailure('Cleanup error', cleanupError));
      }
    }

    // Surface every collected error (auto-update policy reads, stale deletes,
    // the 30 day cleanup) in the server log, not only in the response body.
    if (errors.length > 0) {
      // Errors carry upstream exception text, so redact and bound them.
      console.error(
        `[check-updates] Finished with ${errors.length} error(s): ${logValue(errors.map(entry => typeof entry === 'string' ? entry : entry.log).join(' | '), 4000)}`
      );
    }

    return NextResponse.json({
      success: errors.length === 0,
      usersChecked: totalUsersChecked,
      usersDeferred,
      updatesFound: totalUpdatesFound,
      autoUpdates: {
        triggered: autoUpdateResult.triggered,
        skipped: autoUpdateResult.skipped,
        failed: autoUpdateResult.failed,
        deferred: autoUpdateResult.deferred,
      },
      errors: errors.length > 0 ? errors.map(entry => typeof entry === 'string' ? entry : entry.message) : undefined,
    });
  } catch (error) {
    const errorMessage =
      error instanceof Error
        ? error.message
        : typeof (error as { message?: unknown })?.message === 'string'
          ? (error as { message: string }).message
          : 'Unknown error';
    console.error(`[check-updates] Update check failed: ${databaseErrorText(error) ?? errorMessage}`);
    return NextResponse.json({ error: errorMessage }, { status: 500 });
  }
}

// Allow up to 5 minutes for the job to complete
export const maxDuration = 300;
