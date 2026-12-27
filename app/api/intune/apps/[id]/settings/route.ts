import { NextRequest, NextResponse } from 'next/server';
import { resolveTargetTenantId } from '@/lib/msp/tenant-resolution';
import { withSettingsAccess } from './access';
import { applyAppSettings } from './apply';

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withSettingsAccess(request, params, scope =>
    resolveTargetTenantId({ ...scope, requiredPermission: 'deploy_apps' }), async (context, intuneAppId, body) => {
    if (body.pair !== undefined) {
      return NextResponse.json({ error: 'Use paired settings to edit both apps.' }, { status: 400 });
    }
    return applyAppSettings(context, intuneAppId, body);
  });
}
