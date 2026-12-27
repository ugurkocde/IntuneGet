import { NextRequest, NextResponse } from 'next/server';
import { resolveTargetTenantId } from '@/lib/msp/tenant-resolution';
import { withSettingsAccess } from '../settings/access';
import { applyAppSettings } from '../settings/apply';
import { readDeployedApp, readDeploymentPair } from '@/lib/db/deployed-app';
import type { DeploymentPair } from '@/lib/split-app';

interface SaveResult {
  success: boolean;
  unchanged?: boolean;
  error?: string;
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withSettingsAccess(request, params, scope =>
    resolveTargetTenantId({ ...scope, requiredPermission: 'deploy_apps' }), async (context, intuneAppId, body) => {
    const { supabase, user, tenantId } = context;
    const { wingetId, assignments, categories, allowAvailableUninstall, pair } = body;
    if (typeof wingetId !== 'string' || !wingetId || !pair ||
        (assignments !== undefined && (!Array.isArray(assignments) ||
          assignments.some(a => !a || !['available', 'required', 'uninstall', 'updateOnly'].includes(a.intent)))) ||
        (categories !== undefined && !Array.isArray(categories)) ||
        (allowAvailableUninstall !== undefined && typeof allowAvailableUninstall !== 'boolean')) {
      return NextResponse.json({ error: 'Invalid paired settings.' }, { status: 400 });
    }
    const selected = await readDeployedApp(supabase, user.userId, tenantId, wingetId, intuneAppId);
    const verified = await readDeploymentPair(supabase, user.userId, tenantId, wingetId, selected);
    if (!verified || verified.pair.standard !== pair.standard || verified.pair.companion !== pair.companion) {
      return NextResponse.json({ error: 'The app pair could not be verified. Reopen this deployment.' }, { status: 409 });
    }

    const save = async (role: keyof DeploymentPair): Promise<SaveResult> => {
      const id = verified.pair[role];
      const job = role === 'standard' ? verified.main : verified.child;
      // Supersedence targets and dependency baselines belong to the selected app.
      const relationships = id === intuneAppId ? body.relationships : undefined;
      const patch = {
        wingetId, categories, allowAvailableUninstall,
        assignments: assignments?.filter(a => (a.intent === 'updateOnly') === (role === 'companion')),
        relationships, baselineRelationships: body.baselineRelationships,
      };
      if (!relationships && !assignments && !categories && allowAvailableUninstall === undefined) {
        return { success: true, unchanged: true };
      }
      const result = await applyAppSettings(context, id, patch, job);
      return { ...await result.json(), success: result.ok };
    };
    // Each save records only its own settings. The policy is shared, so serialize its writes.
    const standard = await save('standard');
    const companion = await save('companion');
    const success = standard.success && companion.success;
    const describe = (result: SaveResult) => result.success
      ? (result.unchanged ? 'unchanged.' : 'saved.') : 'save failed. ' + result.error;
    return NextResponse.json({
      success, standard, companion,
      error: success ? undefined : `Standard app: ${describe(standard)} Update Only app: ${describe(companion)} Some changes may already be in Intune.`,
    }, { status: success ? 200 : 409 });
  });
}
