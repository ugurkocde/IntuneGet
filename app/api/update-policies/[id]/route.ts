/**
 * Update Policy by ID API Routes
 * GET - Get a specific policy
 * PATCH - Update a specific policy
 * DELETE - Delete a specific policy
 */

import { isAutoUpdateScope } from '@/types/update-policies';
import { hasInvalidAllowAvailableUninstall } from '@/lib/allow-available-uninstall';
import { sanitizePolicyDeploymentConfig } from '@/lib/x64-only';
import { NextRequest, NextResponse } from 'next/server';
import { createServerClient, isSupabaseServerConfigured } from '@/lib/supabase';
import { getDatabase, isSqliteMode } from '@/lib/db';
import { parseAccessToken, type TokenUserInfo } from '@/lib/auth-utils';
import { resolveTargetTenantId } from '@/lib/msp/tenant-resolution';
import { isSameTenant, requireTenantWriteAccess } from '@/lib/auth/tenant-write-access';
import type { AppUpdatePolicy, DeploymentConfig, UpdatePolicyType } from '@/types/update-policies';
import type { Database } from '@/types/database';

type AppUpdatePolicyUpdate = Database['public']['Tables']['app_update_policies']['Update'];

function policyConflict() {
  return NextResponse.json({ error: 'The policy changed. Refresh and try again.' }, { status: 409 });
}

function nextUpdateTime(previous: string) {
  return new Date(Math.max(Date.now(), Date.parse(previous) + 1)).toISOString();
}

interface RouteParams {
  params: Promise<{ id: string }>;
}

interface PolicyPatchBody {
  policy_type?: UpdatePolicyType;
  auto_update_scope?: AppUpdatePolicy['auto_update_scope'];
  pinned_version?: string | null;
  deployment_config?: DeploymentConfig | null;
  is_enabled?: boolean;
  original_upload_history_id?: string | null;
}

/**
 * SQLite (self-hosted) implementation of PATCH. Mirrors the Supabase path's
 * validation and field selection through the database adapter.
 */
async function patchPolicySqlite(id: string, user: TokenUserInfo, authHeader: string | null, body: PolicyPatchBody, attempt = 1): Promise<NextResponse> {
  const userId = user.userId;
  const database = getDatabase();
  const existing = await database.updatePolicies.getById(id, userId);
  if (!existing) {
    return NextResponse.json({ error: 'Policy not found' }, { status: 404 });
  }

  // A self-hosted installation serves one tenant: the caller's own.
  if (!isSameTenant(existing.tenant_id, user.tenantId)) {
    return NextResponse.json({ error: 'This installation cannot manage another tenant' }, { status: 403 });
  }
  const denied = await requireTenantWriteAccess({ user, authHeader, tenantId: existing.tenant_id });
  if (denied) return denied;

  if (body.policy_type !== undefined) {
    const validPolicyTypes: UpdatePolicyType[] = ['auto_update', 'notify', 'ignore', 'pin_version'];
    if (!validPolicyTypes.includes(body.policy_type)) {
      return NextResponse.json(
        { error: `Invalid policy_type. Must be one of: ${validPolicyTypes.join(', ')}` },
        { status: 400 }
      );
    }
  }

  // Validate the state that will exist after the update, not only the fields in
  // the request, so clearing pinned_version or deployment_config is rejected.
  // A request never introduces or changes x64Only (#2164); the stored value stays.
  if (body.deployment_config) {
    body.deployment_config = sanitizePolicyDeploymentConfig(body.deployment_config, existing.deployment_config);
  }

  const nextPolicyType = body.policy_type ?? existing.policy_type;
  const nextPinnedVersion =
    body.pinned_version !== undefined ? body.pinned_version : existing.pinned_version;
  const nextDeploymentConfig =
    body.deployment_config !== undefined ? body.deployment_config : existing.deployment_config;

  if (nextPolicyType === 'pin_version' && !nextPinnedVersion) {
    return NextResponse.json(
      { error: 'pinned_version is required for pin_version policy' },
      { status: 400 }
    );
  }
  if (nextPolicyType === 'auto_update' && !nextDeploymentConfig) {
    return NextResponse.json(
      { error: 'deployment_config is required for auto_update policy' },
      { status: 400 }
    );
  }

  const updateData: Partial<AppUpdatePolicy> = { updated_at: nextUpdateTime(existing.updated_at) };
  if (body.auto_update_scope !== undefined) updateData.auto_update_scope = body.auto_update_scope;
  if (body.policy_type !== undefined) updateData.policy_type = body.policy_type;
  if (body.pinned_version !== undefined) updateData.pinned_version = body.pinned_version;
  if (body.deployment_config !== undefined) updateData.deployment_config = body.deployment_config;
  if (body.is_enabled !== undefined) updateData.is_enabled = body.is_enabled;
  if (body.original_upload_history_id !== undefined) {
    updateData.original_upload_history_id = body.original_upload_history_id;
  }
  if (body.is_enabled === true) {
    updateData.consecutive_failures = 0;
  }

  const policy = await database.updatePolicies.update(id, userId, updateData, existing.updated_at);
  if (!policy && body.deployment_config === undefined && attempt < 3) {
    return patchPolicySqlite(id, user, authHeader, body, attempt + 1);
  }
  if (!policy) return policyConflict();
  return NextResponse.json({ policy });
}

/**
 * GET /api/update-policies/[id]
 * Get a specific update policy
 */
export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    const user = await parseAccessToken(request.headers.get('Authorization'));
    if (!user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    const { id } = await params;

    if (isSqliteMode()) {
      const policy = await getDatabase().updatePolicies.getById(id, user.userId);
      if (!policy) {
        return NextResponse.json({ error: 'Policy not found' }, { status: 404 });
      }
      return NextResponse.json({ policy });
    }

    if (!isSupabaseServerConfigured()) {
      return NextResponse.json({ policy: null });
    }

    const supabase = createServerClient();

    // Get policy by ID, ensuring it belongs to the user
    const { data: policy, error } = await supabase
      .from('app_update_policies')
      .select('*')
      .eq('id', id)
      .eq('user_id', user.userId)
      .single();

    if (error && error.code !== 'PGRST116') {
      return NextResponse.json(
        { error: 'Failed to fetch policy' },
        { status: 500 }
      );
    }

    if (!policy) {
      return NextResponse.json(
        { error: 'Policy not found' },
        { status: 404 }
      );
    }

    return NextResponse.json({
      policy: policy as AppUpdatePolicy,
    });
  } catch {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/update-policies/[id]
 * Update a specific policy
 */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  try {
    const user = await parseAccessToken(request.headers.get('Authorization'));
    if (!user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    const { id } = await params;
    const body: PolicyPatchBody = await request.json();
    if (body.auto_update_scope !== undefined && !isAutoUpdateScope(body.auto_update_scope)) {
      return NextResponse.json({ error: 'Invalid auto_update_scope' }, { status: 400 });
    }
    if (hasInvalidAllowAvailableUninstall(body.deployment_config)) {
      return NextResponse.json({ error: 'deployment_config.allowAvailableUninstall must be a boolean' }, { status: 400 });
    }

    if (isSqliteMode()) {
      return await patchPolicySqlite(id, user, request.headers.get('Authorization'), body);
    }

    if (!isSupabaseServerConfigured()) {
      return NextResponse.json(
        { error: 'Auto-update policies require hosted services' },
        { status: 503 }
      );
    }

    return await patchPolicyHosted(id, user, request.headers.get('Authorization'), body);
  } catch {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

async function patchPolicyHosted(id: string, user: TokenUserInfo, authHeader: string | null, body: PolicyPatchBody) {
  const supabase = createServerClient();
  const attempts = body.deployment_config === undefined ? 3 : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    // Verify policy exists and belongs to user
    const { data: existingPolicy, error: fetchError } = await supabase
      .from('app_update_policies')
      .select('*')
      .eq('id', id)
      .eq('user_id', user.userId)
      .single();

    if (fetchError && fetchError.code !== 'PGRST116') {
      return NextResponse.json(
        { error: 'Failed to fetch policy' },
        { status: 500 }
      );
    }

    if (!existingPolicy) {
      return NextResponse.json(
        { error: 'Policy not found' },
        { status: 404 }
      );
    }

    // Owning the row is not enough: the policy acts on a tenant, and the
    // caller's access to that tenant may have ended since it was created.
    const tenantResolution = await resolveTargetTenantId({
      supabase,
      userId: user.userId,
      tokenTenantId: user.tenantId,
      requestedTenantId: existingPolicy.tenant_id,
      requiredPermission: 'manage_policies',
    });
    if (tenantResolution.errorResponse) {
      return tenantResolution.errorResponse;
    }
    const denied = await requireTenantWriteAccess({ user, authHeader, tenantId: existingPolicy.tenant_id });
    if (denied) return denied;

    // Validate the policy type if provided, then the effective state after the
    // update so clearing pinned_version or deployment_config is rejected.
    if (body.policy_type !== undefined) {
      const validPolicyTypes: UpdatePolicyType[] = ['auto_update', 'notify', 'ignore', 'pin_version'];
      if (!validPolicyTypes.includes(body.policy_type)) {
        return NextResponse.json(
          { error: `Invalid policy_type. Must be one of: ${validPolicyTypes.join(', ')}` },
          { status: 400 }
        );
      }
    }

    // A request never introduces or changes x64Only (#2164); the stored value stays.
    if (body.deployment_config) {
      body.deployment_config = sanitizePolicyDeploymentConfig(body.deployment_config, existingPolicy.deployment_config);
    }

    const nextPolicyType = body.policy_type ?? existingPolicy.policy_type;
    const nextPinnedVersion =
      body.pinned_version !== undefined ? body.pinned_version : existingPolicy.pinned_version;
    const nextDeploymentConfig =
      body.deployment_config !== undefined ? body.deployment_config : existingPolicy.deployment_config;

    if (nextPolicyType === 'pin_version' && !nextPinnedVersion) {
      return NextResponse.json(
        { error: 'pinned_version is required for pin_version policy' },
        { status: 400 }
      );
    }

    if (nextPolicyType === 'auto_update' && !nextDeploymentConfig) {
      return NextResponse.json(
        { error: 'deployment_config is required for auto_update policy' },
        { status: 400 }
      );
    }

    // Build update data
    const updateData: AppUpdatePolicyUpdate = {
      updated_at: nextUpdateTime(existingPolicy.updated_at),
    };

    // Only include fields that are provided
    if (body.auto_update_scope !== undefined) updateData.auto_update_scope = body.auto_update_scope;
    if (body.policy_type !== undefined) updateData.policy_type = body.policy_type;
    if (body.pinned_version !== undefined) updateData.pinned_version = body.pinned_version;
    if (body.deployment_config !== undefined) {
      updateData.deployment_config = body.deployment_config as unknown as AppUpdatePolicyUpdate['deployment_config'];
    }
    if (body.is_enabled !== undefined) updateData.is_enabled = body.is_enabled;
    if (body.original_upload_history_id !== undefined) updateData.original_upload_history_id = body.original_upload_history_id;

    // Reset consecutive failures if explicitly enabled
    if (body.is_enabled === true) {
      updateData.consecutive_failures = 0;
    }

    // Update the policy
    const { data: policy, error } = await supabase
      .from('app_update_policies')
      .update(updateData)
      .eq('id', id)
      .eq('user_id', user.userId)
      .eq('updated_at', existingPolicy.updated_at)
      .select()
      .maybeSingle();

    if (error) {
      return NextResponse.json(
        { error: 'Failed to update policy' },
        { status: 500 }
      );
    }
    if (!policy) continue;

    return NextResponse.json({
      policy: policy as AppUpdatePolicy,
    });
  }
  return policyConflict();
}

/**
 * DELETE /api/update-policies/[id]
 * Delete a specific policy
 */
export async function DELETE(request: NextRequest, { params }: RouteParams) {
  try {
    const user = await parseAccessToken(request.headers.get('Authorization'));
    if (!user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    const { id } = await params;

    if (isSqliteMode()) {
      const deleted = await getDatabase().updatePolicies.delete(id, user.userId);
      if (!deleted) {
        return NextResponse.json({ error: 'Policy not found' }, { status: 404 });
      }
      return NextResponse.json({ success: true, deleted: true });
    }

    if (!isSupabaseServerConfigured()) {
      return NextResponse.json(
        { error: 'Auto-update policies require hosted services' },
        { status: 503 }
      );
    }

    const supabase = createServerClient();

    // Delete the policy (only if it belongs to the user)
    const { error, count } = await supabase
      .from('app_update_policies')
      .delete({ count: 'exact' })
      .eq('id', id)
      .eq('user_id', user.userId);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to delete policy' },
        { status: 500 }
      );
    }

    if (count === 0) {
      return NextResponse.json(
        { error: 'Policy not found' },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      deleted: true,
    });
  } catch {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
