/**
 * ESP Profiles API Route
 * Fetches available Enrollment Status Page profiles from the tenant
 */

import { NextRequest, NextResponse } from 'next/server';
import { getServerClientOrNull } from '@/lib/supabase';
import { resolveTargetTenantId } from '@/lib/msp/tenant-resolution';
import { parseAccessToken } from '@/lib/auth-utils';
import { acquireGraphToken } from '@/lib/graph-token';
import { EspProfileListError, EspProfilePermissionError, listEspProfiles } from '@/lib/esp-api';
import { isRetryableGraphStatus } from '@/lib/intune/graph-client';

export async function GET(request: NextRequest) {
  try {
    const user = await parseAccessToken(request.headers.get('Authorization'));
    if (!user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    const supabase = getServerClientOrNull();
    if (!supabase) {
      return NextResponse.json({ profiles: [], count: 0 });
    }
    const mspTenantId = request.headers.get('X-MSP-Tenant-Id');

    const tenantResolution = await resolveTargetTenantId({
      supabase,
      userId: user.userId,
      tokenTenantId: user.tenantId,
      requestedTenantId: mspTenantId,
    });

    if (tenantResolution.errorResponse) {
      return tenantResolution.errorResponse;
    }

    const tenantId = tenantResolution.tenantId;

    const { data: consentData, error: consentError } = await supabase
      .from('tenant_consent')
      .select('*')
      .eq('tenant_id', tenantId)
      .eq('is_active', true)
      .single();

    if (consentError || !consentData) {
      return NextResponse.json(
        { error: 'Admin consent not found. Please complete the admin consent flow.' },
        { status: 403 }
      );
    }

    let graphToken: string;
    try {
      const tokenResult = await acquireGraphToken(tenantId);
      graphToken = tokenResult.accessToken;
    } catch {
      return NextResponse.json(
        { error: 'Failed to get Graph API token' },
        { status: 500 }
      );
    }

    const profiles = await listEspProfiles(graphToken);

    return NextResponse.json({
      profiles,
      count: profiles.length,
    });
  } catch (err) {
    if (err instanceof EspProfileListError && err.status === 401) {
      console.warn('[ESP Profiles] list denied', { status: 401 });
      return NextResponse.json(
        { error: 'Intune could not authenticate the ESP profile request. Please try again.', code: 'esp_graph_unauthorized' },
        { status: 401 }
      );
    }
    if (err instanceof EspProfilePermissionError) {
      console.warn('[ESP Profiles] list denied', { status: 403 });
      return NextResponse.json(
        { error: err.message, code: 'esp_graph_forbidden' },
        { status: 403 }
      );
    }
    if (err instanceof EspProfileListError && err.status === 400) {
      console.warn('[ESP Profiles] list rejected', { status: 400 });
      return NextResponse.json(
        { error: 'Intune rejected the ESP profile request for this tenant. Check that Intune is set up and licensed for this tenant.', code: 'esp_graph_bad_request' },
        { status: 422 }
      );
    }
    console.error('[ESP Profiles] list failed', { status: err instanceof EspProfileListError ? err.status : 500 });
    if (err instanceof EspProfileListError && isRetryableGraphStatus(err.status)) {
      return NextResponse.json(
        { error: 'Intune is temporarily unavailable. Please try again shortly.' },
        { status: 503, headers: { 'Retry-After': '3' } }
      );
    }
    return NextResponse.json(
      { error: 'Failed to fetch ESP profiles' },
      { status: 500 }
    );
  }
}
