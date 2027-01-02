/**
 * The deployer group: an Entra group whose members may deploy to their own
 * tenant without an administrator role. Custom Intune roles are not visible in
 * the sign-in token, so an administrator names a group instead.
 */

import { isValidUuid } from '@/lib/allow-available-uninstall';
import { getServicePrincipalToken, invalidateServicePrincipalToken } from '@/lib/intune/graph-client';
import { createServerClient, isSupabaseServerConfigured } from '@/lib/supabase';

const GRAPH_TIMEOUT_MS = 10_000;

export interface DeployerGroup {
  id: string;
  /** Null when the environment variable names the group. */
  name: string | null;
}

/** The group from INTUNEGET_DEPLOYER_GROUP_ID, or null when it is not set. */
export function environmentDeployerGroupId(): string | null {
  return process.env.INTUNEGET_DEPLOYER_GROUP_ID?.trim() || null;
}

/** The deployer group of a tenant. Throws when it cannot be read. */
export async function getDeployerGroup(tenantId: string): Promise<DeployerGroup | null> {
  const environmentId = environmentDeployerGroupId();
  if (environmentId) return { id: environmentId, name: null };
  if (!isSupabaseServerConfigured()) return null;

  const { data, error } = await createServerClient()
    .from('tenant_deployer_groups')
    .select('group_id, group_name')
    .eq('tenant_id', tenantId.toLowerCase())
    .maybeSingle();
  if (error) throw new Error('Deployer group could not be read');
  return data ? { id: data.group_id, name: data.group_name } : null;
}

/** GET with the app-only token of the tenant. Null means the object does not exist. */
async function graphGet(tenantId: string, path: string): Promise<Record<string, unknown> | null> {
  const token = await getServicePrincipalToken(tenantId);
  if (!token) throw new Error('Graph token unavailable');
  const response = await fetch(`https://graph.microsoft.com/v1.0${path}`, {
    headers: { Authorization: `Bearer ${token}`, ConsistencyLevel: 'eventual' },
    signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
  });
  if (response.status === 404) return null;
  if (response.status === 401) invalidateServicePrincipalToken(tenantId);
  if (!response.ok) throw new Error(`Graph returned ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

/** Whether the user is a direct or nested member. Throws without a clear answer. */
export async function isTransitiveGroupMember(
  tenantId: string,
  groupId: string,
  userId: string
): Promise<boolean> {
  if (!isValidUuid(groupId) || !isValidUuid(userId)) throw new Error('Invalid directory object id');
  const filter = encodeURIComponent(`id eq '${userId}'`);
  const body = await graphGet(
    tenantId,
    `/groups/${groupId}/transitiveMembers/microsoft.graph.user?$filter=${filter}&$count=true&$select=id`
  );
  if (!body) return false;
  if (!Array.isArray(body.value)) throw new Error('Unexpected Graph response');
  return body.value.some((row) => typeof row?.id === 'string' && row.id.toLowerCase() === userId.toLowerCase());
}

export type GroupCheck =
  | { ok: true; group: { id: string; name: string } }
  | { ok: false; reason: 'not_found' | 'unsupported' };

/**
 * Reads a group and accepts only assigned security groups. Members of
 * Microsoft 365 groups and dynamic groups can change without an administrator.
 */
export async function checkDeployerGroup(tenantId: string, groupId: string): Promise<GroupCheck> {
  if (!isValidUuid(groupId)) return { ok: false, reason: 'not_found' };
  const group = await graphGet(tenantId, `/groups/${groupId}?$select=id,displayName,securityEnabled,groupTypes`);
  if (!group) return { ok: false, reason: 'not_found' };
  if (typeof group.id !== 'string' || typeof group.displayName !== 'string' || !Array.isArray(group.groupTypes)) {
    throw new Error('Unexpected Graph response');
  }
  if (
    group.securityEnabled !== true ||
    group.groupTypes.includes('Unified') ||
    group.groupTypes.includes('DynamicMembership')
  ) {
    return { ok: false, reason: 'unsupported' };
  }
  return { ok: true, group: { id: group.id.toLowerCase(), name: group.displayName } };
}
