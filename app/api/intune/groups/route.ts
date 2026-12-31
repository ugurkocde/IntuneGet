/**
 * Intune Groups API Route
 * Searches Entra ID groups and resolves saved assignment names by ID.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getServerClientOrNull } from '@/lib/supabase';
import { resolveTargetTenantId } from '@/lib/msp/tenant-resolution';
import { parseAccessToken } from '@/lib/auth-utils';
import { getEntraIDGroups } from '@/lib/intune-api';
import { getServicePrincipalToken } from '@/lib/intune/graph-client';
import { resolveGroupNamesById } from '@/lib/intune/assignment-group-names';

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const search = searchParams.get('search') || '';
    const ids = searchParams.get('ids');

    const user = await parseAccessToken(request.headers.get('Authorization'));
    if (!user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    // Get the service principal access token from the database
    const supabase = getServerClientOrNull();
    const mspTenantId = request.headers.get('X-MSP-Tenant-Id');

    const tenantResolution = supabase ? await resolveTargetTenantId({
      supabase,
      userId: user.userId,
      tokenTenantId: user.tenantId,
      requestedTenantId: mspTenantId,
    }) : { tenantId: user.tenantId, errorResponse: null };

    if (tenantResolution.errorResponse) {
      return tenantResolution.errorResponse;
    }

    const tenantId = tenantResolution.tenantId;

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

    // Get the service principal token to call Graph API
    const graphToken = await getServicePrincipalToken(tenantId);

    if (!graphToken) {
      return NextResponse.json(
        { error: 'Failed to get Graph API token' },
        { status: 500 }
      );
    }

    if (ids !== null) {
      const { names } = await resolveGroupNamesById(ids.split(','), graphToken, request.signal);
      return NextResponse.json({ names });
    }

    // Fetch groups from Graph API using the intune-api helper
    const groups = await getEntraIDGroups(graphToken, search || undefined);

    return NextResponse.json({
      groups,
      count: groups.length,
    });
  } catch (error) {
    if (!request.signal.aborted) {
      const status = (error as { status?: unknown } | null)?.status;
      const name = error instanceof Error ? error.name : 'UnknownError';
      console.error('Failed to fetch groups', typeof status === 'number' ? status : name);
    }
    return NextResponse.json(
      { error: 'Failed to fetch groups' },
      { status: 500 }
    );
  }
}
