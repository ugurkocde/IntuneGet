import { z } from 'zod';
import { NextRequest, NextResponse } from 'next/server';
import { resolveTargetTenantId } from '@/lib/msp/tenant-resolution';
import { withSettingsAccess } from '../settings/access';
import { applyAppSettings } from '../settings/apply';
import { readDeployedApp, readDeploymentPair } from '@/lib/db/deployed-app';
import { splitAssignments, type DeploymentPair } from '@/lib/split-app';
import { hasValidAssignmentFilter } from '@/packager/src/assignment-filter';

const assignmentList = z.array(z.object({
  type: z.enum(['allUsers', 'allDevices', 'group', 'exclusionGroup']),
  intent: z.enum(['available', 'required', 'uninstall', 'updateOnly']),
  groupId: z.string().trim().min(1).optional(),
  groupName: z.string().optional(),
  filterId: z.string().min(1).optional(),
  filterName: z.string().optional(),
  filterType: z.enum(['include', 'exclude']).optional(),
  notifications: z.enum(['showAll', 'showReboot', 'hideAll']).optional(),
  deliveryOptimizationPriority: z.enum(['notConfigured', 'foreground']).optional(),
  autoUpdateSupersededApps: z.boolean().optional(),
}).refine(hasValidAssignmentFilter)
  .refine(a => (a.type !== 'group' && a.type !== 'exclusionGroup') || !!a.groupId));

// Parse all lists through the same schema so field order is consistent.
// Display labels can change without altering a target or filter.
function assignmentKeys(list: z.infer<typeof assignmentList>) {
  return JSON.stringify(list
    .map(({ groupName, filterName, ...settings }) => JSON.stringify({ ...settings, groupId: settings.groupId?.toLowerCase() })).sort());
}

function exclusionIds(list: z.infer<typeof assignmentList>) {
  return new Set(list.filter(a => a.type === 'exclusionGroup').map(a => a.groupId?.toLowerCase()));
}

interface SaveResult {
  success: boolean;
  unchanged?: boolean;
  missing?: boolean;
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
    const baseline = assignmentList.safeParse(body.baselineAssignments);
    const retry = z.array(z.enum(['standard', 'companion'])).max(2).optional().safeParse(body.retryAssignments);
    const requested = assignmentList.optional().safeParse(assignments);
    if (typeof wingetId !== 'string' || !wingetId || !pair ||
        !baseline.success || !requested.success || !retry.success ||
        (categories !== undefined && !Array.isArray(categories)) ||
        (allowAvailableUninstall !== undefined && typeof allowAvailableUninstall !== 'boolean')) {
      return NextResponse.json({ error: 'Invalid paired settings.' }, { status: 400 });
    }
    const selected = await readDeployedApp(supabase, user.userId, tenantId, wingetId, intuneAppId);
    const verified = await readDeploymentPair(supabase, user.userId, tenantId, wingetId, selected);
    const saved = z.object({ standard: assignmentList, companion: assignmentList }).safeParse(verified?.savedAssignments);
    const combined = assignmentList.safeParse(verified?.config.assignments);
    if (!verified || !saved.success || !combined.success || verified.pair.standard !== pair.standard || verified.pair.companion !== pair.companion) {
      return NextResponse.json({ error: 'The app pair could not be verified. Reopen this deployment.' }, { status: 409 });
    }

    // Check both sides before the first write. A partial save can leave one
    // side at the requested state and the other at the original baseline.
    const opening = splitAssignments(baseline.data);
    const desired = requested.data && splitAssignments(requested.data);
    let unsavableExclusion = false;
    if (desired && requested.data) {
      const exclusions = requested.data.filter(a => a.type === 'exclusionGroup');
      const retained = new Set<string | undefined>();
      for (const role of ['standard', 'companion'] as const) {
        // A targetless app can keep its own exclusions, but cannot acquire new ones.
        if (desired[role].every(a => a.type === 'exclusionGroup')) {
          const existing = exclusionIds(saved.data[role]);
          desired[role] = exclusions.filter(a => existing.has(a.groupId?.toLowerCase()));
        }
        for (const a of desired[role]) if (a.type === 'exclusionGroup') retained.add(a.groupId?.toLowerCase());
      }
      unsavableExclusion = exclusions.some(a => !retained.has(a.groupId?.toLowerCase()));
    }
    const displayed = splitAssignments(combined.data);
    // Splitting hides exclusions on a side without targets. Check its saved
    // groups against the full list the admin saw, including one-sided groups.
    const openedExclusions = exclusionIds(baseline.data);
    const savedExclusions = exclusionIds(combined.data);
    // Only a newly added target can displace an exclusion during a partial swap.
    const restoringRemoved = [...exclusionIds(requested.data ?? [])].some(id =>
      openedExclusions.has(id) && !savedExclusions.has(id) &&
      !(desired && (['standard', 'companion'] as const).some(role => {
        const current = assignmentKeys(saved.data[role]);
        return current === assignmentKeys(desired[role]) && current !== assignmentKeys(opening[role]) &&
          desired[role].some(a => a.type === 'group' && a.groupId?.toLowerCase() === id) &&
          !opening[role].some(a => a.type === 'group' && a.groupId?.toLowerCase() === id);
      })));
    for (const role of ['standard', 'companion'] as const) {
      const current = assignmentKeys(saved.data[role]);
      const original = assignmentKeys(opening[role]);
      const newExclusion = [...exclusionIds(saved.data[role])].some(id => !openedExclusions.has(id));
      const changed = newExclusion || (assignmentKeys(displayed[role]) !== original && current !== original);
      if (restoringRemoved || (changed && (!desired || current !== assignmentKeys(desired[role])))) {
        return NextResponse.json({ error: 'Assignments changed since you opened this app. Reopen it and review the current assignments.' }, { status: 409 });
      }
    }

    if (unsavableExclusion) {
      return NextResponse.json({ error: 'An excluded group cannot be saved on either app. Check the included groups and targets.' }, { status: 400 });
    }

    const save = async (role: keyof DeploymentPair): Promise<SaveResult> => {
      const id = verified.pair[role];
      const job = role === 'standard' ? verified.main : verified.child;
      // Supersedence targets and dependency baselines belong to the selected app.
      const relationships = id === intuneAppId ? body.relationships : undefined;
      // Compare with the opening baseline so a retry can still repair a stale policy.
      // A local write can fail after Graph accepted the list, even if the admin now reverts it.
      const changed = desired && (retry.data?.includes(role) || assignmentKeys(desired[role]) !== assignmentKeys(opening[role]) ||
        assignmentKeys(desired[role]) !== assignmentKeys(saved.data[role]));
      const patch = {
        wingetId, categories, allowAvailableUninstall,
        assignments: changed ? desired?.[role] : undefined,
        relationships, baselineRelationships: body.baselineRelationships,
      };
      if (!relationships && !patch.assignments && !categories && allowAvailableUninstall === undefined) {
        return { success: true, unchanged: true };
      }
      const result = await applyAppSettings(context, id, patch, job);
      if (result.status === 404) return { success: false, missing: true, error: 'App is missing in Intune.' };
      return { ...await result.json(), success: result.ok };
    };
    // Each save records only its own settings. The policy is shared, so serialize its writes.
    const standard = await save('standard');
    const companion = await save('companion');
    const success = standard.success && companion.success;
    const describe = (result: SaveResult) => result.success
      ? (result.unchanged ? 'unchanged.' : 'saved.') : result.missing ? 'missing in Intune.' : 'save failed. ' + result.error;
    const guidance = standard.missing || companion.missing
      ? 'Retrying will not restore the missing app. Redeploy it before editing the pair again.'
      : 'Some changes may already be in Intune.';
    return NextResponse.json({
      success, standard, companion,
      error: success ? undefined : `Standard app: ${describe(standard)} Update Only app: ${describe(companion)} ${guidance}`,
    }, { status: success ? 200 : 409 });
  });
}
