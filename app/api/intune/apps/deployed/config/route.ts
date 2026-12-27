import { NextRequest, NextResponse } from 'next/server';
import { getServerClientOrNull } from '@/lib/supabase';
import { getAppConfig } from '@/lib/config';
import { readDeployedApp } from '@/lib/db/deployed-app';
import { parseAccessToken } from '@/lib/auth-utils';
import { resolveTargetTenantId } from '@/lib/msp/tenant-resolution';

export async function GET(request: NextRequest) {
  try {
    const user = await parseAccessToken(request.headers.get('Authorization'));
    if (!user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    const { searchParams } = new URL(request.url);
    const wingetId = searchParams.get('wingetId');
    const intuneAppId = searchParams.get('intuneAppId');

    if (!wingetId) {
      return NextResponse.json(
        { error: 'wingetId parameter required' },
        { status: 400 }
      );
    }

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

    const job = await readDeployedApp(supabase, user.userId, tenantResolution.tenantId, wingetId, intuneAppId);
    return NextResponse.json({
      ...(job && getAppConfig().packager.mode === 'local' ? { contentReplacementUnavailable: true } : {}),
      config: job?.package_config ?? null,
      deployedAt: job?.completed_at ?? null,
      intuneAppId: job?.intune_app_id || null,
    });
  } catch {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
