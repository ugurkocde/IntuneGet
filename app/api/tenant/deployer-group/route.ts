/**
 * Who may deploy to the caller's own tenant.
 *
 * GET    describes the caller's access and the deployer group.
 * PUT    { groupId } chooses the deployer group.
 * DELETE removes it.
 *
 * Always works on the tenant the caller signed in to, never on an MSP customer
 * tenant. Changes need an administrator role; group membership is not enough.
 */

import { NextRequest, NextResponse } from 'next/server';
import { parseAccessToken, type TokenUserInfo } from '@/lib/auth-utils';
import { createServerClient, isSupabaseServerConfigured } from '@/lib/supabase';
import { checkDeployerGroup, environmentDeployerGroupId, getDeployerGroup } from '@/lib/auth/deployer-group';
import {
  hasAnyDirectoryRole,
  resolveDirectoryRoles,
  TENANT_APPROVER_ROLE_NAMES,
  TENANT_APPROVER_ROLES,
} from '@/lib/auth/directory-roles';
import { checkOwnTenantDeployAccess } from '@/lib/auth/tenant-write-access';

export const dynamic = 'force-dynamic';

const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

const unauthenticated = () => json({ error: 'Authentication required' }, 401);
const unavailable = () =>
  json({ error: 'The deployer group is temporarily unavailable. Please try again.', retryable: true }, 503);

export async function GET(request: NextRequest) {
  try {
    const authHeader = request.headers.get('Authorization');
    const user = await parseAccessToken(authHeader);
    if (!user) return unauthenticated();

    const access = await checkOwnTenantDeployAccess({ user, authHeader });
    if (!access.allowed && access.reason === 'lookup_failed') return unavailable();
    const managedByEnvironment = environmentDeployerGroupId() !== null;
    return json({
      canDeploy: access.allowed,
      isAdministrator: access.isAdministrator,
      group: await getDeployerGroup(user.tenantId),
      managedByEnvironment,
      // False when only the environment variable can name a group.
      configurable: !managedByEnvironment && isSupabaseServerConfigured(),
    });
  } catch {
    return unavailable();
  }
}

/** The signed-in administrator, or the response that refuses the change. */
async function authorizeChange(request: NextRequest): Promise<{ user: TokenUserInfo } | { response: NextResponse }> {
  const authHeader = request.headers.get('Authorization');
  const user = await parseAccessToken(authHeader);
  if (!user) return { response: unauthenticated() };

  const roles = await resolveDirectoryRoles(user, authHeader);
  if (!roles || !hasAnyDirectoryRole(roles, TENANT_APPROVER_ROLES)) {
    return {
      response: json({
        error: `Only these roles can change the deployer group: ${TENANT_APPROVER_ROLE_NAMES.join(', ')}. If a role was just activated for you, sign out and sign in again.`,
        code: 'ADMINISTRATOR_REQUIRED',
      }, 403),
    };
  }
  if (environmentDeployerGroupId()) {
    return { response: json({ error: 'The deployer group is set by INTUNEGET_DEPLOYER_GROUP_ID on the server and cannot be changed here.' }, 409) };
  }
  if (!isSupabaseServerConfigured()) {
    return { response: json({ error: 'This server cannot store a deployer group. Set INTUNEGET_DEPLOYER_GROUP_ID on the server instead.' }, 503) };
  }
  return { user };
}

export async function PUT(request: NextRequest) {
  try {
    const authorized = await authorizeChange(request);
    if ('response' in authorized) return authorized.response;
    const { user } = authorized;

    const body = (await request.json().catch(() => null)) as { groupId?: unknown } | null;
    if (typeof body?.groupId !== 'string') return json({ error: 'groupId is required' }, 400);

    const check = await checkDeployerGroup(user.tenantId, body.groupId);
    if (!check.ok) {
      return check.reason === 'not_found'
        ? json({ error: 'This group does not exist in your organization.' }, 404)
        : json({ error: 'Choose a security group with assigned members. Microsoft 365 groups and dynamic groups cannot be used.' }, 400);
    }

    const { error } = await createServerClient().from('tenant_deployer_groups').upsert({
      tenant_id: user.tenantId.toLowerCase(),
      group_id: check.group.id,
      group_name: check.group.name,
      updated_by_user_id: user.userId,
      updated_by_email: user.userEmail,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'tenant_id' });
    return error ? unavailable() : json({ group: check.group });
  } catch {
    return unavailable();
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const authorized = await authorizeChange(request);
    if ('response' in authorized) return authorized.response;

    const { error } = await createServerClient()
      .from('tenant_deployer_groups')
      .delete()
      .eq('tenant_id', authorized.user.tenantId.toLowerCase());
    return error ? unavailable() : json({ group: null });
  } catch {
    return unavailable();
  }
}
