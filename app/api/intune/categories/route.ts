/**
 * Intune Categories API Route
 * Fetches available Intune mobile app categories for deployment configuration
 */

import { NextRequest, NextResponse } from 'next/server';
import { getServerClientOrNull } from '@/lib/supabase';
import { resolveTargetTenantId } from '@/lib/msp/tenant-resolution';
import { parseAccessToken } from '@/lib/auth-utils';
import { getMobileAppCategories } from '@/lib/intune-api';
import { getServicePrincipalToken } from '@/lib/intune/graph-client';

export async function GET(request: NextRequest) {
  let fetchingCategories = false;
  try {
    const user = await parseAccessToken(request.headers.get('Authorization'));
    if (!user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    const supabase = getServerClientOrNull();
    const mspTenantId = request.headers.get('X-MSP-Tenant-Id');
    let tenantId = user.tenantId;
    if (supabase) {
      const tenantResolution = await resolveTargetTenantId({ supabase, userId: user.userId, tokenTenantId: user.tenantId, requestedTenantId: mspTenantId });
      if (tenantResolution.errorResponse) return tenantResolution.errorResponse;
      tenantId = tenantResolution.tenantId;
      const { data, error } = await supabase.from('tenant_consent').select('*').eq('tenant_id', tenantId).eq('is_active', true).single();
      if (error || !data) return NextResponse.json({ error: 'Admin consent not found. Please complete the admin consent flow.' }, { status: 403 });
    }

    const graphToken = await getServicePrincipalToken(tenantId);
    if (!graphToken) {
      return NextResponse.json(
        { error: 'Unable to obtain a Microsoft Graph token. Please run admin consent again for IntuneGet in this tenant.' },
        { status: 403 }
      );
    }

    fetchingCategories = true;
    const categories = await getMobileAppCategories(graphToken);
    fetchingCategories = false;

    return NextResponse.json({
      categories,
      count: categories.length,
    });
  } catch (error) {
    const graphStatus =
      fetchingCategories && error instanceof Error && 'status' in error && typeof error.status === 'number'
        ? error.status
        : undefined;
    if (graphStatus === 400) {
      console.warn('[Intune Categories] list rejected', { status: 400 });
      return NextResponse.json(
        { error: 'Intune rejected the app category request for this tenant. Check that Intune is set up and licensed for this tenant.', code: 'categories_graph_bad_request' },
        { status: 422 }
      );
    }

    console.error({
      errorClass: error instanceof Error ? error.constructor.name : 'Unknown',
      ...(graphStatus === undefined ? {} : { graphStatus }),
    });

    if (graphStatus === 401 || graphStatus === 403) {
      return NextResponse.json(
        { error: 'Microsoft Graph denied access to Intune app categories. Verify the Intune app permissions and run admin consent again for IntuneGet in this tenant.' },
        { status: 403 }
      );
    }

    return NextResponse.json(
      { error: 'Failed to fetch Intune app categories' },
      { status: 500 }
    );
  }
}
