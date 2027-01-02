/**
 * Update Policies API Routes
 * GET - List all policies for the user
 * POST - Create or update a policy
 */

import { isAutoUpdateScope } from '@/types/update-policies';
import { hasInvalidAllowAvailableUninstall } from '@/lib/allow-available-uninstall';
import { sanitizePolicyDeploymentConfig } from '@/lib/x64-only';
import { NextRequest, NextResponse } from 'next/server';
import { createServerClient, isSupabaseServerConfigured } from '@/lib/supabase';
import { getDatabase, isSqliteMode } from '@/lib/db';
import { getCatalogSource } from '@/lib/catalog';
import { parseAccessToken } from '@/lib/auth-utils';
import { resolveTargetTenantId } from '@/lib/msp/tenant-resolution';
import { requireTenantWriteAccess } from '@/lib/auth/tenant-write-access';
import {
  buildDeploymentConfigForApp,
  buildDeploymentConfigFromAdapter,
} from '@/lib/update-policies/build-deployment-config';
import type { AppUpdatePolicyInput, AppUpdatePolicy, DeploymentConfig } from '@/types/update-policies';
import type { Json } from '@/types/database';

function preserveCompanionConfig(
  config: DeploymentConfig | null | undefined,
  stored: DeploymentConfig | null | undefined,
  builtFromStandardUpload: boolean,
): DeploymentConfig | null {
  const cleaned = sanitizePolicyDeploymentConfig(config, stored);
  if (!cleaned) return stored?.updateOnlyCompanion ? stored : null;
  const { updateOnlyCompanion: _incomingCompanion, pendingStandard: _incomingPending, ...standard } = cleaned;
  return {
    ...standard,
    ...(stored?.updateOnlyCompanion ? { updateOnlyCompanion: stored.updateOnlyCompanion } : {}),
    ...(stored?.pendingStandard && !builtFromStandardUpload ? { pendingStandard: true } : {}),
  };
}

function policyWriteConflict(): NextResponse {
  return NextResponse.json({ error: 'Update policy changed while it was being saved. Try again.' }, { status: 409 });
}

/**
 * SQLite (self-hosted) implementation of the policy upsert. Derives a pinned
 * version from the local deployment history and an auto-update deployment
 * config from the local packaging job, then stores it through the adapter.
 */
async function savePolicySqlite(userId: string, body: AppUpdatePolicyInput): Promise<NextResponse> {
  const database = getDatabase();
  for (let attempt = 0; attempt < 3; attempt++) {
    let derivedPinnedVersion = body.pinned_version || null;
    let derivedDeploymentConfig: DeploymentConfig | null = body.deployment_config || null;
    let derivedOriginalUploadHistoryId = body.original_upload_history_id || null;
    let builtFromStandardUpload = false;

    const existing = await database.updatePolicies.getByKey(userId, body.tenant_id, body.winget_id);
    const storedConfig = existing?.deployment_config;
    if (storedConfig?.updateOnlyCompanion && storedConfig.displayName && !storedConfig.pendingStandard) {
      derivedDeploymentConfig ??= storedConfig;
      derivedOriginalUploadHistoryId ??= existing?.original_upload_history_id ?? null;
    }

    if (body.policy_type === 'pin_version' && !derivedPinnedVersion) {
      const latest = await database.uploadHistory.getLatest(userId, body.tenant_id, body.winget_id);
      derivedPinnedVersion = latest?.version || null;

      if (!derivedPinnedVersion) {
        return NextResponse.json(
          { error: 'pinned_version is required for pin_version policy' },
          { status: 400 }
        );
      }
    }

    if (body.policy_type === 'auto_update' && !derivedDeploymentConfig) {
      const catalogApp = await getCatalogSource().getAppForInstaller(body.winget_id);
      const built = await buildDeploymentConfigFromAdapter(database, {
        userId,
        tenantId: body.tenant_id,
        wingetId: body.winget_id,
        latestVersion: catalogApp?.latest_version || '',
      });

      if (built.status === 'read_error') return NextResponse.json({ error: built.message }, { status: 503 });
      if (built.status !== 'ok') {
        return NextResponse.json(
          {
            error:
              built.status === 'orphaned_job'
                ? 'Could not retrieve the saved deployment settings for this app. Deploy the app again, then turn on automatic updates.'
                : built.failure?.message ?? 'Auto-update requires a prior deployment of this app, or the app must be in the catalog.',
          },
          { status: 400 }
        );
      }

      derivedDeploymentConfig = built.deploymentConfig;
      derivedOriginalUploadHistoryId = built.originalUploadHistoryId;
      builtFromStandardUpload = built.originalUploadHistoryId !== null;
    }

    const policyData = {
      user_id: userId,
      tenant_id: body.tenant_id,
      winget_id: body.winget_id,
      policy_type: body.policy_type,
      ...(body.auto_update_scope !== undefined ? { auto_update_scope: body.auto_update_scope } : {}),
      pinned_version: body.policy_type === 'pin_version' ? derivedPinnedVersion : null,
      deployment_config: derivedDeploymentConfig === null
        ? storedConfig ?? null
        : preserveCompanionConfig(derivedDeploymentConfig, storedConfig, builtFromStandardUpload),
      original_upload_history_id: !body.deployment_config && body.policy_type !== 'auto_update' && existing
        ? existing.original_upload_history_id
        : derivedOriginalUploadHistoryId,
      is_enabled: body.is_enabled ?? true,
      ...(body.policy_type === 'auto_update' && body.is_enabled !== false ? { consecutive_failures: 0 } : {}),
      updated_at: new Date(Math.max(Date.now(), (Date.parse(existing?.updated_at ?? '') || 0) + 1)).toISOString(),
    };

    if (existing) {
      const policy = await database.updatePolicies.update(existing.id, userId, policyData, existing.updated_at);
      if (policy) return NextResponse.json({ policy, created: false });
    } else if (await database.updatePolicies.insertIfAbsent(policyData)) {
      const policy = await database.updatePolicies.getByKey(userId, body.tenant_id, body.winget_id);
      if (policy) return NextResponse.json({ policy, created: true });
    }
  }
  return policyWriteConflict();
}

/**
 * GET /api/update-policies
 * Get all update policies for the user, optionally filtered by tenant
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
    const tenantId = searchParams.get('tenant_id');

    if (isSqliteMode()) {
      const policies = await getDatabase().updatePolicies.list(user.userId, tenantId ?? undefined);
      return NextResponse.json({ policies, count: policies.length });
    }

    if (!isSupabaseServerConfigured()) {
      return NextResponse.json({ policies: [], count: 0 });
    }

    const supabase = createServerClient();

    // Build query - conditionally add tenant filter
    const { data: policies, error } = tenantId
      ? await supabase
          .from('app_update_policies')
          .select('*')
          .eq('user_id', user.userId)
          .eq('tenant_id', tenantId)
          .order('updated_at', { ascending: false })
      : await supabase
          .from('app_update_policies')
          .select('*')
          .eq('user_id', user.userId)
          .order('updated_at', { ascending: false });

    if (error) {
      return NextResponse.json(
        { error: 'Failed to fetch policies' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      policies: policies as AppUpdatePolicy[],
      count: policies?.length || 0,
    });
  } catch {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/update-policies
 * Create or update an update policy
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

    const body: AppUpdatePolicyInput = await request.json();
    if (body.auto_update_scope !== undefined && !isAutoUpdateScope(body.auto_update_scope)) {
      return NextResponse.json({ error: 'Invalid auto_update_scope' }, { status: 400 });
    }
    if (hasInvalidAllowAvailableUninstall(body.deployment_config)) {
      return NextResponse.json({ error: 'deployment_config.allowAvailableUninstall must be a boolean' }, { status: 400 });
    }
    // Validate required fields
    if (!body.winget_id || !body.tenant_id || !body.policy_type) {
      return NextResponse.json(
        { error: 'Missing required fields: winget_id, tenant_id, policy_type' },
        { status: 400 }
      );
    }

    // Validate policy type
    const validPolicyTypes = ['auto_update', 'notify', 'ignore', 'pin_version'];
    if (!validPolicyTypes.includes(body.policy_type)) {
      return NextResponse.json(
        { error: `Invalid policy_type. Must be one of: ${validPolicyTypes.join(', ')}` },
        { status: 400 }
      );
    }

    if (isSqliteMode()) {
      // A self-hosted installation serves one tenant: the caller's own.
      if (body.tenant_id !== user.tenantId) {
        return NextResponse.json(
          { error: 'This installation cannot manage another tenant' },
          { status: 403 }
        );
      }
      const denied = await requireTenantWriteAccess({ user, authHeader: request.headers.get('Authorization'), tenantId: user.tenantId });
      if (denied) return denied;
      return await savePolicySqlite(user.userId, body);
    }

    if (!isSupabaseServerConfigured()) {
      return NextResponse.json(
        { error: 'Auto-update policies require hosted services' },
        { status: 503 }
      );
    }

    const supabase = createServerClient();

    // tenant_id comes from the request body. It must be the caller's own
    // tenant or a customer tenant their MSP role may set policies for.
    const tenantResolution = await resolveTargetTenantId({
      supabase,
      userId: user.userId,
      tokenTenantId: user.tenantId,
      requestedTenantId: body.tenant_id,
      requiredPermission: 'manage_policies',
    });
    if (tenantResolution.errorResponse) {
      return tenantResolution.errorResponse;
    }
    const denied = await requireTenantWriteAccess({ user, authHeader: request.headers.get('Authorization'), tenantId: body.tenant_id });
    if (denied) return denied;

    for (let attempt = 0; attempt < 3; attempt++) {
      const { data: existingPolicy, error: readError } = await supabase
        .from('app_update_policies')
        .select('id, deployment_config, original_upload_history_id, updated_at')
        .eq('user_id', user.userId)
        .eq('tenant_id', body.tenant_id)
        .eq('winget_id', body.winget_id)
        .maybeSingle();
      if (readError) return NextResponse.json({ error: 'Failed to read policy' }, { status: 500 });
      const storedConfig = existingPolicy?.deployment_config as DeploymentConfig | null | undefined;

      // Fields the client may omit for pin_version / auto_update. We derive them
      // server-side below so the bell-icon dropdown can set these policies with
      // just { winget_id, tenant_id, policy_type }.
      let derivedPinnedVersion = body.pinned_version || null;
      let derivedDeploymentConfig: DeploymentConfig | null = body.deployment_config || null;
      let derivedOriginalUploadHistoryId = body.original_upload_history_id || null;
      let builtFromStandardUpload = false;

      if (storedConfig?.updateOnlyCompanion && storedConfig.displayName && !storedConfig.pendingStandard) {
        derivedDeploymentConfig ??= storedConfig;
        derivedOriginalUploadHistoryId ??= existingPolicy?.original_upload_history_id ?? null;
      }

      // Pin version requires a version. If the client didn't send one, derive the
      // currently deployed version for this app.
      if (body.policy_type === 'pin_version' && !derivedPinnedVersion) {
        const { data: updateRow } = await supabase
          .from('update_check_results')
          .select('current_version')
          .eq('user_id', user.userId)
          .eq('tenant_id', body.tenant_id)
          .eq('winget_id', body.winget_id)
          .maybeSingle();

        derivedPinnedVersion = updateRow?.current_version || null;

        if (!derivedPinnedVersion) {
          const { data: latestUpload } = await supabase
            .from('upload_history')
            .select('version').is('removed_at', null)
            .eq('user_id', user.userId)
            .eq('intune_tenant_id', body.tenant_id)
            .eq('winget_id', body.winget_id)
            .order('deployed_at', { ascending: false })
            .limit(1)
            .maybeSingle();

          derivedPinnedVersion = latestUpload?.version || null;
        }

        if (!derivedPinnedVersion) {
          return NextResponse.json(
            { error: 'pinned_version is required for pin_version policy' },
            { status: 400 }
          );
        }
      }

      // Auto-update requires a deployment config. If the client didn't send one,
      // build it from the app's prior deployment or the catalog.
      if (body.policy_type === 'auto_update' && !derivedDeploymentConfig) {
        // Resolve the app's latest version: prefer the update check row, fall
        // back to the catalog's latest_version.
        const { data: updateRow } = await supabase
          .from('update_check_results')
          .select('latest_version')
          .eq('user_id', user.userId)
          .eq('tenant_id', body.tenant_id)
          .eq('winget_id', body.winget_id)
          .maybeSingle();

        let latestVersion = updateRow?.latest_version || '';
        if (!latestVersion) {
          const catalogApp = await getCatalogSource().getAppForInstaller(body.winget_id);
          latestVersion = catalogApp?.latest_version || '';
        }

        const built = await buildDeploymentConfigForApp(supabase, {
          userId: user.userId,
          tenantId: body.tenant_id,
          wingetId: body.winget_id,
          latestVersion,
        });

        if (built.status === 'read_error') return NextResponse.json({ error: built.message }, { status: 503 });
        if (built.status !== 'ok') {
          return NextResponse.json(
            {
              error:
                built.status === 'orphaned_job'
                  ? 'Could not retrieve the saved deployment settings for this app. Deploy the app again, then turn on automatic updates.'
                  : built.failure?.message ?? 'Auto-update requires a prior deployment of this app, or the app must be in the catalog.',
            },
            { status: 400 }
          );
        }

        derivedDeploymentConfig = built.deploymentConfig;
        derivedOriginalUploadHistoryId = built.originalUploadHistoryId;
        builtFromStandardUpload = built.originalUploadHistoryId !== null;
      }

      // Changing notification preferences leaves the deployment and its source together.
      const deploymentConfig = derivedDeploymentConfig === null
        ? storedConfig
        : preserveCompanionConfig(derivedDeploymentConfig, storedConfig, builtFromStandardUpload);

      const policyData = {
        user_id: user.userId,
        tenant_id: body.tenant_id,
        winget_id: body.winget_id,
        policy_type: body.policy_type,
        ...(body.auto_update_scope !== undefined ? { auto_update_scope: body.auto_update_scope } : {}),
        pinned_version: body.policy_type === 'pin_version' ? derivedPinnedVersion : null,
        deployment_config: (deploymentConfig ?? null) as unknown as Json,
        original_upload_history_id: !body.deployment_config && body.policy_type !== 'auto_update' && existingPolicy
          ? existingPolicy.original_upload_history_id
          : derivedOriginalUploadHistoryId,
        is_enabled: body.is_enabled ?? true,
        ...(body.policy_type === 'auto_update' && body.is_enabled !== false ? { consecutive_failures: 0 } : {}),
        updated_at: new Date().toISOString(),
      };

      const result = existingPolicy
        ? await supabase.from('app_update_policies').update(policyData)
          .eq('id', existingPolicy.id).eq('user_id', user.userId)
          .eq('updated_at', existingPolicy.updated_at).select().maybeSingle()
        : await supabase.from('app_update_policies').insert(policyData).select().single();

      if (!existingPolicy && result.error?.code === '23505') continue;
      if (result.error) {
        return NextResponse.json({ error: 'Failed to save policy' }, { status: 500 });
      }
      if (result.data) {
        return NextResponse.json({ policy: result.data as AppUpdatePolicy, created: !existingPolicy });
      }
    }
    return policyWriteConflict();
  } catch {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
