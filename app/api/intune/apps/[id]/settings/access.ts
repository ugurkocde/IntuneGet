import { NextRequest, NextResponse } from 'next/server';
import { getServerClientOrNull } from '@/lib/supabase';
import type { resolveTargetTenantId } from '@/lib/msp/tenant-resolution';
import { getServicePrincipalToken } from '@/lib/intune/graph-client';
import { parseAccessToken } from '@/lib/auth-utils';
import { requireTenantWriteAccess } from '@/lib/auth/tenant-write-access';
import type { DeploymentPair } from '@/lib/split-app';
import type { SettingsPatch } from './apply';

export interface SettingsContext {
  supabase: ReturnType<typeof getServerClientOrNull>;
  user: { userId: string };
  tenantId: string;
  graphToken: string;
}

export async function withSettingsAccess(
  request: NextRequest,
  params: Promise<{ id: string }>,
  resolveTenant: typeof resolveTargetTenantId,
  save: (context: SettingsContext, id: string, body: SettingsPatch & { pair?: DeploymentPair; baselineAssignments?: unknown; retryAssignments?: unknown }) => Promise<NextResponse>
) {
  let phase: 'params' | 'authentication' | 'tenant-resolution' | 'consent' | 'graph-token' | 'request-body' | 'settings' = 'params';
  try {
    const { id: intuneAppId } = await params;

    phase = 'authentication';
    const user = await parseAccessToken(request.headers.get('Authorization'));
    if (!user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    // Resolve tenant (MSP-aware)
    phase = 'tenant-resolution';
    const supabase = getServerClientOrNull();
    const mspTenantId = request.headers.get('X-MSP-Tenant-Id');

    const tenantResolution = supabase ? await resolveTenant({
      supabase,
      userId: user.userId,
      tokenTenantId: user.tenantId,
      requestedTenantId: mspTenantId,
    }) : { tenantId: user.tenantId, errorResponse: null };

    if (tenantResolution.errorResponse) {
      return tenantResolution.errorResponse;
    }

    const tenantId = tenantResolution.tenantId;
    const denied = await requireTenantWriteAccess({ user, authHeader: request.headers.get('Authorization'), tenantId });
    if (denied) return denied;

    phase = 'consent';
    // Verify admin consent
    const { data: consentData, error: consentError } = supabase ? await supabase
      .from('tenant_consent')
      .select('*')
      .eq('tenant_id', tenantId)
      .eq('is_active', true)
      .single() : { data: true, error: null };

    if (consentError || !consentData) {
      return NextResponse.json(
        { error: 'Admin consent not found. Please complete the admin consent flow.' },
        { status: 403 }
      );
    }

    phase = 'graph-token';
    // Get service principal token
    const graphToken = await getServicePrincipalToken(tenantId);

    if (!graphToken) {
      console.error('[intune-app-settings] Update failed', { phase });
      return NextResponse.json(
        { error: 'Failed to get Graph API token' },
        { status: 500 }
      );
    }

    phase = 'request-body';
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Invalid settings.' }, { status: 400 });
    }
    phase = 'settings';
    return await save({ supabase, user, tenantId, graphToken }, intuneAppId, body);
  } catch (err) {
    // Log only a fixed phase. Errors and request data may contain customer secrets.
    const errorKind = err instanceof Error && ['Error', 'TypeError', 'SyntaxError', 'AbortError', 'TimeoutError'].includes(err.name)
      ? err.name : 'other';
    console.error('[intune-app-settings] Update failed', { phase, errorKind });
    return NextResponse.json(
      { error: 'Failed to update app settings' },
      { status: 500 }
    );
  }
}
