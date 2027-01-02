/**
 * Who may change a tenant through IntuneGet.
 *
 * The server acts with app-only permissions, so Microsoft cannot check what the
 * signed-in user is allowed to do. Every route that writes to Intune, or that
 * changes what gets deployed, calls requireTenantWriteAccess after it resolved
 * the target tenant and before its first write.
 */

import { NextResponse } from 'next/server';
import type { TokenUserInfo } from '@/lib/auth-utils';
import { getDeployerGroup, isTransitiveGroupMember } from '@/lib/auth/deployer-group';
import {
  hasAnyDirectoryRole,
  resolveDirectoryRoles,
  TENANT_APPROVER_ROLE_NAMES,
  TENANT_APPROVER_ROLES,
} from '@/lib/auth/directory-roles';

type DeniedReason = 'no_role' | 'role_unknown' | 'lookup_failed';

export type DeployAccess =
  | { allowed: true; isAdministrator: boolean }
  | { allowed: false; isAdministrator: false; reason: DeniedReason };

interface Caller {
  user: Pick<TokenUserInfo, 'userId' | 'tenantId' | 'directoryRoles'>;
  authHeader: string | null;
}

export function isSameTenant(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Whether the caller may deploy to their own tenant. */
export async function checkOwnTenantDeployAccess({ user, authHeader }: Caller): Promise<DeployAccess> {
  // The role comes first, so a failed group lookup never blocks an administrator.
  const roles = await resolveDirectoryRoles(user, authHeader);
  if (roles && hasAnyDirectoryRole(roles, TENANT_APPROVER_ROLES)) {
    return { allowed: true, isAdministrator: true };
  }
  try {
    const group = await getDeployerGroup(user.tenantId);
    if (group && (await isTransitiveGroupMember(user.tenantId, group.id, user.userId))) {
      return { allowed: true, isAdministrator: false };
    }
  } catch {
    return { allowed: false, isAdministrator: false, reason: 'lookup_failed' };
  }
  return { allowed: false, isAdministrator: false, reason: roles ? 'no_role' : 'role_unknown' };
}

/**
 * Null when the caller may change the tenant, otherwise the response to return.
 *
 * A tenant other than the caller's own returns null: the caller must already
 * have passed resolveTargetTenantId with a requiredPermission for it.
 */
export async function requireTenantWriteAccess({
  user,
  authHeader,
  tenantId,
}: Caller & { tenantId: string }): Promise<NextResponse | null> {
  if (!isSameTenant(tenantId, user.tenantId)) return null;

  const access = await checkOwnTenantDeployAccess({ user, authHeader });
  if (access.allowed) return null;

  console.warn('[deploy-access-denied]', { reason: access.reason });
  const headers = { 'Cache-Control': 'no-store' };
  if (access.reason === 'lookup_failed') {
    return NextResponse.json(
      {
        error: 'Your deploy access could not be checked',
        message: 'IntuneGet could not check whether you are a member of the deployer group. Nothing was changed. Please try again in a moment.',
        code: 'DEPLOY_ACCESS_UNAVAILABLE',
        retryable: true,
      },
      { status: 503, headers }
    );
  }
  return NextResponse.json(
    {
      error: 'You need a deploy role for this action',
      message:
        `Your account needs one of these roles in your organization: ${TENANT_APPROVER_ROLE_NAMES.join(', ')}. ` +
        'An administrator can also choose a deployer group in Settings and add you to it. ' +
        'If a role was just activated for you, sign out and sign in again.',
      code: 'DEPLOY_ROLE_REQUIRED',
    },
    { status: 403, headers }
  );
}
