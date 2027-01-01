/**
 * Available Updates API Route
 * GET - Get all available updates with policy information
 */

import { COUNTABLE_HISTORY, isSkippedAttempt } from '@/lib/auto-update/source-check';
import { historyPages } from '@/lib/db/stop-tracking';
import { NextRequest, NextResponse } from 'next/server';
import { createServerClient, isSupabaseServerConfigured } from '@/lib/supabase';
import { getDatabase, isSqliteMode } from '@/lib/db';
import { canRelinkFromDeployment } from '@/lib/update-policies/build-deployment-config';
import { loadUpdateHolds, type UpdateTarget } from '@/lib/auto-update/update-holds';
import { findDeploymentLink } from '@/lib/auto-update/deployment-link';
import { isUpdateOnlyCompanion } from '@/lib/auto-update/update-only-companion';
import { parseAccessToken } from '@/lib/auth-utils';
import { compareVersions } from '@/lib/version-compare';
import { isAutoUpdatePaused, type AvailableUpdate } from '@/types/update-policies';

type PolicySummary = NonNullable<AvailableUpdate['policy']>;

// PostgREST can cap a page below the requested range. Advance by returned
// rows (historyPages) and bound each URL independently of the size of the fleet.
async function readByIds<T>(ids: string[], load: (batch: string[]) => Promise<T[]>): Promise<T[]> {
  const rows: T[] = [];
  for (let i = 0; i < ids.length; i += 40) {
    rows.push(...await load(ids.slice(i, i + 40)));
  }
  return rows;
}

async function addLinkActions<P extends PolicySummary & { original_upload_history_id: string | null }>(
  updates: AvailableUpdate[], policies: P[],
  lookup: (policy: P) => Promise<PolicySummary['link_action']>,
) {
  // Multiple cards can share a policy. Check each visible policy only once.
  const visible = new Map(updates.map(update => [update.policy?.id, update.policy]));
  const candidates = policies.filter(policy => visible.has(policy.id) && policy.policy_type === 'auto_update' &&
    policy.is_enabled && !isAutoUpdatePaused(policy) && !policy.original_upload_history_id);
  const batchSize = 4;
  for (let start = 0; start < candidates.length; start += batchSize) {
    await Promise.all(candidates.slice(start, start + batchSize).map(async policy => {
      const summary = visible.get(policy.id);
      if (!summary) return;
      try {
        const action = await lookup(policy);
        if (action) summary.link_action = action;
      } catch {
        // A failed lookup cannot establish which action the customer needs.
      }
    }));
  }
}

/**
 * GET /api/updates/available
 * Get all available updates for the user, with policy information
 */
export async function GET(request: NextRequest) {
  try {
    const user = await parseAccessToken(request.headers.get('Authorization'));
    if (!user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    const searchParams = request.nextUrl.searchParams;
    const tenantId = searchParams.get('tenant_id')?.trim() || null;
    const includeDismissed = searchParams.get('include_dismissed') === 'true';
    const criticalOnly = searchParams.get('critical_only') === 'true';
    // By default only surface updates for IntuneGet-managed apps; fuzzy-matched
    // apps are opt-in to avoid accidentally updating mismatched/customized apps.
    const includeUnmanaged = searchParams.get('include_unmanaged') === 'true';

    if (isSqliteMode()) {
      const db = getDatabase();
      const updates = await db.updateCheckResults.list(user.userId, {
        tenantId: tenantId ?? undefined,
        includeDismissed,
        criticalOnly,
      });
      const policies = await db.updatePolicies.list(user.userId, tenantId ?? undefined);
      const recentErrors = new Map<string, string>();
      if (policies.some(isAutoUpdatePaused)) {
        try {
          const history = await db.autoUpdateHistory.list(user.userId, {
            tenantId: tenantId ?? undefined, limit: 200, offset: 0,
          });
          for (const row of history) {
            if (['failed', 'cancelled'].includes(row.status) && row.error_message
              && !isSkippedAttempt(row.status, row.error_message) && !recentErrors.has(row.policy_id)) {
              recentErrors.set(row.policy_id, row.error_message.slice(0, 1000));
            }
          }
        } catch {
          // Supplementary history must not hide successfully loaded updates.
        }
      }
      const policyMap = new Map(
        policies.map((policy) => [
          `${policy.winget_id}:${policy.tenant_id}`,
          {
            id: policy.id,
            policy_type: policy.policy_type,
            auto_update_scope: policy.auto_update_scope,
            is_enabled: policy.is_enabled,
            pinned_version: policy.pinned_version,
            last_auto_update_at: policy.last_auto_update_at,
            last_auto_update_version: policy.last_auto_update_version,
            consecutive_failures: policy.consecutive_failures,
            last_error: isAutoUpdatePaused(policy) ? recentErrors.get(policy.id) ?? null : null,
          } satisfies NonNullable<AvailableUpdate['policy']>,
        ])
      );

      const updatesWithPolicies: AvailableUpdate[] = updates
        .map((update) => ({
          ...update,
          is_managed: update.is_managed ?? true,
          // Rows only exist for apps deployed through IntuneGet.
          has_prior_deployment: true,
          policy: policyMap.get(`${update.winget_id}:${update.tenant_id}`) ?? null,
        }))
        .filter((update) => update.current_version !== 'Unknown')
        .filter((update) => compareVersions(update.current_version, update.latest_version) < 0)
        .filter((update) => update.policy?.last_auto_update_version !== update.latest_version)
        .filter((update) => includeUnmanaged || update.is_managed);

      await addLinkActions(updatesWithPolicies, policies, async policy => {
        const config = policy.deployment_config;
        if (config?.updateOnlyCompanion && config.displayName && !config.pendingStandard) return 'redeploy';
        return await canRelinkFromDeployment(db, user.userId, policy.tenant_id, policy.winget_id) ? 'reselect' : 'redeploy';
      });

      return NextResponse.json({
        updates: updatesWithPolicies,
        count: updatesWithPolicies.length,
        criticalCount: updatesWithPolicies.filter((update) => update.is_critical).length,
      });
    }

    if (!isSupabaseServerConfigured()) {
      return NextResponse.json({
        updates: [],
        count: 0,
        criticalCount: 0,
      });
    }

    const supabase = createServerClient();

    // Build query for update check results
    let query = supabase
      .from('update_check_results')
      .select('*')
      .eq('user_id', user.userId)
      .order('detected_at', { ascending: false })
      .order('id');

    // Filter by tenant if specified
    if (tenantId) {
      query = query.eq('tenant_id', tenantId);
    }

    // Exclude dismissed unless requested
    if (!includeDismissed) {
      query = query.is('dismissed_at', null);
    }

    // Filter critical only
    if (criticalOnly) {
      query = query.eq('is_critical', true);
    }

    const updates = await historyPages((from, to) => query.range(from, to));

    if (!updates || updates.length === 0) {
      return NextResponse.json({
        updates: [],
        count: 0,
        criticalCount: 0,
      });
    }

    // Get policies for these updates
    const wingetIds = [...new Set(updates.map((u) => u.winget_id))];
    const policies = await readByIds(wingetIds, batch => {
      let policiesQuery = supabase
        .from('app_update_policies')
        .select(`
          id, winget_id, tenant_id, policy_type, auto_update_scope, is_enabled, pinned_version,
          last_auto_update_at, last_auto_update_version, consecutive_failures, original_upload_history_id,
          architecture:deployment_config->>architecture, install_scope:deployment_config->>installScope,
          intune_display_name:deployment_config->>intuneDisplayName, companion:deployment_config->updateOnlyCompanion,
          display_name:deployment_config->>displayName, pending_standard:deployment_config->pendingStandard
        `)
        .eq('user_id', user.userId)
        .in('winget_id', batch)
        .order('id');
      if (tenantId) policiesQuery = policiesQuery.eq('tenant_id', tenantId);
      return historyPages((from, to) => policiesQuery.range(from, to));
    });

    const recentErrors = new Map<string, string>();
    const pausedIds = policies.filter(isAutoUpdatePaused).map(policy => policy.id);
    for (let i = 0; i < pausedIds.length; i += 40) {
      try {
        const { data: history, error: historyError } = await supabase
          .from('auto_update_history')
          .select('policy_id, error_message, triggered_at')
          .in('policy_id', pausedIds.slice(i, i + 40))
          .in('status', ['failed', 'cancelled'])
          .not('error_message', 'is', null)
          .or(COUNTABLE_HISTORY)
          .order('triggered_at', { ascending: false })
          .limit(200);
        if (!historyError) {
          for (const row of history ?? []) {
            if (row.error_message && !recentErrors.has(row.policy_id)) {
              recentErrors.set(row.policy_id, row.error_message.slice(0, 1000));
            }
          }
        }
      } catch {
        // The card already has a fallback when recent detail is unavailable.
      }
    }

    // Query upload_history to determine which apps were deployed through IntuneGet
    const deployedApps = await readByIds(wingetIds, batch => {
      let deployedQuery = supabase
        .from('upload_history')
        .select('winget_id, intune_tenant_id, intune_app_id, removed_at, packaging_jobs(package_config, architecture, install_scope)')
        .eq('user_id', user.userId)
        .in('winget_id', batch)
        .order('id');
      if (tenantId) deployedQuery = deployedQuery.eq('intune_tenant_id', tenantId);
      return historyPages((from, to) => deployedQuery.range(from, to));
    });
    const removed = new Set(deployedApps.filter(d => d.removed_at).map(d => `${d.intune_tenant_id}:${d.intune_app_id}`));
    for (const d of deployedApps) if (!d.removed_at) removed.delete(`${d.intune_tenant_id}:${d.intune_app_id}`);

    const targets = new Map<string, UpdateTarget[]>();
    function addTarget(key: string, target: UpdateTarget) {
      const list = targets.get(key) ?? [];
      list.push(target);
      targets.set(key, list);
    }
    const deployedSet = new Set<string>();
    for (const deployment of deployedApps) {
      const job = deployment.packaging_jobs as unknown as (UpdateTarget & { package_config: unknown }) | null;
      if (deployment.removed_at || isUpdateOnlyCompanion(job?.package_config)) continue;
      const key = `${deployment.winget_id}:${deployment.intune_tenant_id}`;
      if (job) addTarget(key, job);
      deployedSet.add(key);
    }

    // Create policy lookup
    const policyMap = new Map<string, AvailableUpdate['policy']>();
    for (const policy of policies) {
      const key = `${policy.winget_id}:${policy.tenant_id}`;
      if (policy.architecture || policy.install_scope) addTarget(key, policy);
      policyMap.set(key, {
        id: policy.id,
        policy_type: policy.policy_type,
        auto_update_scope: policy.auto_update_scope,
        is_enabled: policy.is_enabled,
        pinned_version: policy.pinned_version,
        last_auto_update_at: policy.last_auto_update_at,
        last_auto_update_version: policy.last_auto_update_version,
        consecutive_failures: policy.consecutive_failures,
        last_error: isAutoUpdatePaused(policy) ? recentErrors.get(policy.id) ?? null : null,
      });
    }

    // Combine updates with policy info and filter out Unknown versions
    const updatesWithPolicies: AvailableUpdate[] = updates
      .filter(update => !removed.has(`${update.tenant_id}:${update.intune_app_id}`))
      .map((update) => {
        const policyKey = `${update.winget_id}:${update.tenant_id}`;
        return {
          ...update,
          is_managed: update.is_managed ?? true,
          has_prior_deployment: deployedSet.has(policyKey),
          policy: policyMap.get(policyKey) || null,
        };
      })
      .filter((u) => u.current_version !== 'Unknown')
      .filter((u) => compareVersions(u.current_version, u.latest_version) < 0)
      .filter((u) => u.policy?.last_auto_update_version !== u.latest_version)
      .filter((u) => includeUnmanaged || u.is_managed);

    await addLinkActions(updatesWithPolicies, policies, async policy => {
      const upload = await findDeploymentLink(supabase, { ...policy, user_id: user.userId }, policy.intune_display_name ?? null);
      if (upload) return undefined;
      // The policy route retains split settings and their existing null link.
      if (policy.companion && policy.display_name && !policy.pending_standard) return 'redeploy';
      return await canRelinkFromDeployment(supabase, user.userId, policy.tenant_id, policy.winget_id) ? 'reselect' : 'redeploy';
    });

    const holds = await loadUpdateHolds(supabase, updatesWithPolicies.map(update => ({
      update, targets: targets.get(`${update.winget_id}:${update.tenant_id}`) ?? [],
    }))).catch(() => null);
    for (const update of updatesWithPolicies) {
      const hold = holds?.get(update.id);
      if (hold) update.hold = hold;
    }

    // Count critical updates
    const criticalCount = updatesWithPolicies.filter((u) => u.is_critical).length;

    return NextResponse.json({
      updates: updatesWithPolicies,
      count: updatesWithPolicies.length,
      criticalCount,
    });
  } catch {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/updates/available
 * Dismiss or un-dismiss updates
 */
export async function PATCH(request: NextRequest) {
  try {
    const user = await parseAccessToken(request.headers.get('Authorization'));
    if (!user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    const body = await request.json();
    const { update_ids, action } = body;

    if (!update_ids || !Array.isArray(update_ids) || update_ids.length === 0) {
      return NextResponse.json(
        { error: 'update_ids array is required' },
        { status: 400 }
      );
    }

    if (!['dismiss', 'restore'].includes(action)) {
      return NextResponse.json(
        { error: 'action must be "dismiss" or "restore"' },
        { status: 400 }
      );
    }

    if (isSqliteMode()) {
      const dismissedAt = action === 'dismiss' ? new Date().toISOString() : null;
      const changed = await getDatabase().updateCheckResults.setDismissed(update_ids, user.userId, dismissedAt);
      return NextResponse.json({ success: true, updated: changed, action });
    }

    if (!isSupabaseServerConfigured()) {
      return NextResponse.json(
        {
          error:
            'Update dismissal requires Supabase and is not available on this self-hosted deployment',
        },
        { status: 503 }
      );
    }

    const supabase = createServerClient();

    const updateData = {
      dismissed_at: action === 'dismiss' ? new Date().toISOString() : null,
      updated_at: new Date().toISOString(),
    };

    const { error } = await supabase
      .from('update_check_results')
      .update(updateData)
      .in('id', update_ids)
      .eq('user_id', user.userId);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to update updates' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      updated: update_ids.length,
      action,
    });
  } catch {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
