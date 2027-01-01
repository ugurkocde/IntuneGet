import { isCustomPackage } from '@/lib/catalog-description';
import { isMsixVersion, msixPackageFromMarker } from '@/lib/custom-msix';
import { NextResponse } from 'next/server';
import { syncAppRelationships, RelationshipUpdateError } from '@/lib/intune-relationships';
import type { AppRelationship } from '@/types/intune';
import type { SettingsContext } from './access';
import { syncAppSettings } from '@/lib/update-policies/sync-app-settings';
import { saveAssignmentList } from '@/lib/intune/assignment-settings';
import { validAssignmentFilters } from '@/packager/src/assignment-filter';
import { readDeployedApp } from '@/lib/db/deployed-app';
import { hasDeploymentEditLink, mixesUpdateOnly, splitAppRole } from '@/lib/split-app';
import { getDatabase } from '@/lib/db';
import {
  getApp,
  assignToGroups,
  convertToGraphAssignments,
  syncAppCategories,
  setAppRules,
  updateWin32AllowAvailableUninstall,
} from '@/lib/intune-api';
import { isRulesCapableAppType } from '@/lib/intune-app-types';
import { logAllowAvailableUninstallDecision } from '@/lib/allow-available-uninstall';
import { buildCartItemRequirementRules, isManagedRequirementScript } from '@/lib/requirement-rules';
import type { PackageAssignment, IntuneAppCategorySelection } from '@/types/upload';
import type { Json } from '@/types/database';

export type SettingsPatch = {
  assignments?: PackageAssignment[];
  categories?: IntuneAppCategorySelection[];
  wingetId?: string;
  relationships?: AppRelationship[];
  baselineRelationships?: AppRelationship[];
  allowAvailableUninstall?: unknown;
};

export async function applyAppSettings(
  { supabase, user, tenantId, graphToken }: SettingsContext,
  intuneAppId: string,
  body: SettingsPatch,
  verified?: NonNullable<Awaited<ReturnType<typeof readDeployedApp>>>
) {
  let phase: 'app-lookup' | 'local-config' | 'allow-available-uninstall' | 'requirement-rules' | 'set-rules' | 'convert-assignments' | 'assignments' | 'categories' | 'config-read' | 'config-save' | 'policy-sync' = 'app-lookup';
  const applied: string[] = [];
  try {
    if (!validAssignmentFilters(body.assignments)) {
      return NextResponse.json({ error: 'Invalid assignment filter' }, { status: 400 });
    }
    // Verify the app still exists in Intune
    const existingApp = await getApp(graphToken, intuneAppId);

    if (!existingApp) {
      return NextResponse.json(
        { error: 'App not found in Intune. It may have been deleted. Try redeploying instead.' },
        { status: 404 }
      );
    }

    const {
      assignments,
      categories,
      wingetId,
      relationships,
      baselineRelationships,
      allowAvailableUninstall,
    } = body;

    if (allowAvailableUninstall !== undefined) {
      if (typeof allowAvailableUninstall !== 'boolean') {
        return NextResponse.json(
          { error: 'allowAvailableUninstall must be a boolean' },
          { status: 400 }
        );
      }
      if (existingApp['@odata.type'] !== '#microsoft.graph.win32LobApp') {
        return NextResponse.json(
          { error: 'Allow available uninstall is only supported for Win32 apps' },
          { status: 400 }
        );
      }
    }
    const validatedAllowAvailableUninstall: boolean | undefined =
      typeof allowAvailableUninstall === 'boolean' ? allowAvailableUninstall : undefined;

    const mixed = assignments && mixesUpdateOnly(assignments);
    if (mixed && (typeof wingetId !== 'string' || !wingetId)) {
      return NextResponse.json({ error: 'A matching deployed package is required.' }, { status: 400 });
    }
    phase = 'config-read';
    const source = verified ?? (typeof wingetId === 'string' && wingetId
      ? await readDeployedApp(supabase, user.userId, tenantId, wingetId, intuneAppId)
      : null);
    const config = source?.package_config;
    const deployment = config && typeof config === 'object' && !Array.isArray(config) ? config : null;
    if ((wingetId || assignments) && !deployment) {
      return NextResponse.json({
        error: supabase ? 'Refresh the matching deployment before changing settings.'
          : 'No matching local deployment configuration was found. Refresh before updating Intune settings.',
      }, { status: 409 });
    }
    const updateOnly = assignments?.some(assignment => assignment.intent === 'updateOnly');
    const identity = {
      sourceType: typeof deployment?.sourceType === 'string' ? deployment.sourceType : undefined,
      wingetId: typeof deployment?.wingetId === 'string' ? deployment.wingetId : wingetId,
      uninstallCommand: deployment?.uninstallCommand,
      installScope: deployment?.installScope,
    };
    const customMsix = updateOnly && deployment?.installerType === 'msix' && isCustomPackage(identity);
    if (customMsix && (!msixPackageFromMarker(identity.uninstallCommand) || !isMsixVersion(deployment.version) ||
        (identity.installScope !== 'user' && identity.installScope !== 'machine' && identity.installScope !== 'system'))) {
      return NextResponse.json({
        error: 'The saved MSIX settings are incomplete or invalid. Please deploy the app again with Update Only.',
      }, { status: 400 });
    }
    const role = splitAppRole(deployment);
    const canOpenOther = hasDeploymentEditLink(identity.wingetId, deployment?.appSource, identity.sourceType);
    if (role === 'standard' && updateOnly) {
      return NextResponse.json({ error: 'On this part of the split app, you can only edit standard assignments.' +
        (canOpenOther ? ' Open the Update Only entry in Deployments when available.' : '') }, { status: 400 });
    }
    if (assignments && deployment?.assignmentsSource === 'carryOver') {
      return NextResponse.json({ error: 'IntuneGet does not have the assignment list. Change assignments in the Intune portal.' }, { status: 409 });
    }
    if (mixed && role) {
      return NextResponse.json({ error: 'On this part of the split app, you can only edit Update Only assignments.' +
        (canOpenOther ? ' Open the standard entry in Deployments when available.' : '') }, { status: 400 });
    }

    // Decide the requirement rules write before any Intune setting changes, so an
    // app type without a rules collection is refused without a partial update.
    phase = 'requirement-rules';
    const productCode = existingApp.msiInformation?.productCode;
    const requirementRules = assignments
      ? buildCartItemRequirementRules(
          existingApp.displayName,
          customMsix ? 'msix' : productCode ? 'msi' : 'exe',
          productCode,
          assignments,
          customMsix ? deployment.version as string : existingApp.displayVersion,
          identity
        )
      : null;
    const existingRules = existingApp.rules ?? [];
    let retainedRules = existingRules;
    let needsRulesWrite = false;
    if (customMsix && requirementRules) {
      // Graph may return extra fields. Compare only the fields we write.
      const managed = existingRules.filter(rule => isManagedRequirementScript(rule));
      retainedRules = existingRules.filter(rule => !managed.includes(rule));
      needsRulesWrite = managed.length !== 1 || Object.entries(requirementRules[0]).some(
        ([key, value]) => Reflect.get(managed[0], key) !== value
      );
    } else {
      needsRulesWrite = Boolean(requirementRules && !existingRules.some(rule => rule.ruleType === 'requirement'));
    }
    const appType = existingApp['@odata.type'];
    if (needsRulesWrite && !isRulesCapableAppType(appType)) {
      return NextResponse.json(
        { error: 'Update only assignments are only supported for Win32 apps' },
        { status: 400 }
      );
    }

    phase = 'local-config';
    // Validate the exact local deployment before changing its Intune settings.
    const localDb = wingetId && !supabase ? getDatabase() : null;
    const localJob = localDb ? source : null;
    const localConfig = localJob?.package_config;

    // Relationship edits require a saved deployment bound to this user, tenant and exact app.
    // Persist this phase before any legacy assignment/category writes can fail.
    // A retry after a later phase failed may already have saved these edges.
    // Graph refreshes display names and versions on save.
    const relationshipValues = (items: AppRelationship[]) => items.map(item =>
      [item?.relationshipType, item?.targetId, item?.dependencyType, item?.supersedenceType]);
    const alreadySaved = deployment && Array.isArray(relationships) && Array.isArray(baselineRelationships) &&
      Array.isArray(deployment.relationships ?? []) && JSON.stringify(relationshipValues(relationships)) ===
        JSON.stringify(relationshipValues((deployment.relationships ?? []) as unknown as AppRelationship[]));
    if (relationships !== undefined && !alreadySaved) {
      if (typeof wingetId !== 'string' || !wingetId) return NextResponse.json({ error: 'A matching deployed package is required.' }, { status: 400 });
      const config = source?.package_config;
      if (!source || !config || typeof config !== 'object' || Array.isArray(config)) return NextResponse.json({ error: 'Refresh the matching deployed package before updating relationships.' }, { status: 409 });
      if (!Array.isArray(baselineRelationships) || JSON.stringify(baselineRelationships) !== JSON.stringify(config.relationships ?? [])) {
        return NextResponse.json({ error: 'The saved relationships changed. Refresh the app before trying again.' }, { status: 409 });
      }
      const savedRelationships = await syncAppRelationships(graphToken, intuneAppId, (config.relationships ?? []) as unknown as AppRelationship[], relationships);
      applied.push('relationships');
      const fields = { relationships: savedRelationships };
      if (!supabase) {
        const { sqliteDeployedConfig } = await import('@/lib/db/sqlite');
        if (!sqliteDeployedConfig.mergeFields(source.id, { userId: user.userId, tenantId, wingetId, intuneAppId }, fields, source.updated_at)) throw new Error('Save failed');
      } else {
        // Compare the source snapshot so a concurrent settings write is never overwritten.
        const { data: saved, error } = await supabase.from('packaging_jobs')
          .update({ package_config: { ...source.rawPackageConfig, relationships: savedRelationships } as unknown as Json })
          .eq('id', source.id).eq('user_id', user.userId).eq('tenant_id', tenantId)
          .eq('winget_id', wingetId).eq('intune_app_id', intuneAppId).eq('status', 'deployed')
          .eq('updated_at', source.updated_at).select('id').maybeSingle();
        if (error || !saved) throw new Error('Save failed');
      }
    }

    // Apply allowAvailableUninstall on Win32 app
    if (validatedAllowAvailableUninstall !== undefined) {
      phase = 'allow-available-uninstall';
      await updateWin32AllowAvailableUninstall(graphToken, intuneAppId, validatedAllowAvailableUninstall);
      applied.push('allowAvailableUninstall');
      logAllowAvailableUninstallDecision({
        wingetId,
        updateMode: 'settings_patch',
        allowAvailableUninstall: validatedAllowAvailableUninstall,
        source: 'explicit_settings_patch',
        graphReadStatus: 'not_needed',
      });
    }

    // Apply assignments
    if (assignments) {
      phase = 'requirement-rules';
      if (needsRulesWrite && requirementRules && isRulesCapableAppType(appType)) {
        phase = 'set-rules';
        await setAppRules(graphToken, intuneAppId, appType, [
          ...retainedRules,
          ...requirementRules,
        ]);
      }

      phase = 'convert-assignments';
      const graphAssignments = convertToGraphAssignments(assignments);
      phase = 'assignments';
      await assignToGroups(graphToken, intuneAppId, graphAssignments);
    }

    // Sync categories
    if (categories) {
      phase = 'categories';
      await syncAppCategories(graphToken, intuneAppId, categories);
    }

    // Persist updated assignments/categories/allowAvailableUninstall in the most recent packaging_jobs row
    const hasConfigChanges = Boolean(assignments || categories || validatedAllowAvailableUninstall !== undefined);
    if (wingetId && supabase && hasConfigChanges) {
      phase = 'config-read';
      const { data: latestJob, error: latestError } = await supabase
        .from('packaging_jobs')
        .select('id, package_config, updated_at')
        .eq('user_id', user.userId)
        .eq('tenant_id', tenantId)
        .eq('winget_id', wingetId)
        .eq('intune_app_id', intuneAppId)
        .eq('status', 'deployed')
        .order('completed_at', { ascending: false })
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (latestError || (verified && latestJob?.id !== verified.id)) {
        return NextResponse.json({ error: 'Intune settings were updated, but the deployment changed or could not be read. Refresh before trying again.' }, { status: 409 });
      }

      if (latestJob?.package_config && typeof latestJob.package_config === 'object' && !Array.isArray(latestJob.package_config)) {
        const priorConfig = latestJob.package_config as Record<string, Json | undefined>;
        const updatedConfig: Record<string, Json | undefined> = {
          ...priorConfig,
        };
        if (assignments) {
          saveAssignmentList(updatedConfig, assignments);
        }
        if (categories) {
          updatedConfig.categories = categories as unknown as Json;
        }
        if (validatedAllowAvailableUninstall !== undefined) {
          updatedConfig.allowAvailableUninstall = validatedAllowAvailableUninstall;
          updatedConfig.allowAvailableUninstallSource = 'explicit_settings_patch';
        }
        phase = 'config-save';
        const { data: saved, error: saveError } = await supabase
          .from('packaging_jobs')
          .update({ package_config: updatedConfig })
          .eq('id', latestJob.id)
          .eq('updated_at', latestJob.updated_at)
          .eq('user_id', user.userId)
          .eq('tenant_id', tenantId)
          .eq('winget_id', wingetId)
          .eq('intune_app_id', intuneAppId)
          .eq('status', 'deployed')
          .select('id, updated_at')
          .maybeSingle();
        if (saveError || !saved) {
          return NextResponse.json(
            { error: 'Intune settings were updated, but the deployment configuration could not be saved. Refresh before trying again.' },
            { status: 409 }
          );
        }
      } else {
        return NextResponse.json(
          { error: 'Intune settings were updated, but no matching deployment configuration was available to save. Refresh before trying again.' },
          { status: 409 }
        );
      }
    } else if (localDb && localJob && localConfig && typeof localConfig === 'object' && !Array.isArray(localConfig) && hasConfigChanges) {
      phase = 'config-save';
      const { sqliteDeployedConfig } = await import('@/lib/db/sqlite');
      const saved = sqliteDeployedConfig.mergeFields(localJob.id, {
        userId: user.userId, tenantId, wingetId: wingetId!, intuneAppId,
      }, { assignments, categories, allowAvailableUninstall: validatedAllowAvailableUninstall });
      if (!saved) {
        return NextResponse.json(
          { error: 'Intune settings were updated, but the local deployment changed before they could be saved. Refresh the deployment before trying again.' },
          { status: 409 }
        );
      }
    }

    if (wingetId && hasConfigChanges) {
      phase = 'policy-sync';
      const synced = await syncAppSettings(supabase, {
        userId: user.userId, tenantId, wingetId, intuneAppId, assignments, categories,
        isCompanion: role === 'companion',
        allowAvailableUninstall: validatedAllowAvailableUninstall, requirementRules: requirementRules ?? undefined,
      });
      if (!synced) {
        return NextResponse.json({
          error: 'Intune settings were saved, but the auto-update policy is out of sync. Retry before the next automatic update.',
          policySyncStale: true,
          jobRolledBack: false,
        }, { status: 409 });
      }
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    if (err instanceof RelationshipUpdateError) {
      return NextResponse.json({ error: err.kind === 'approval_pending' ? 'Relationship update is awaiting administrator approval. Refresh before trying again.' : err.message, pending: err.kind === 'approval_pending', mayHaveApplied: err.mayHaveApplied, applied }, { status: err.kind === 'invalid' ? 400 : 409 });
    }
    if (applied.length) {
      const partialMessage = applied.includes('relationships')
        ? 'Relationships were applied, but the remaining settings or saved configuration could not be updated. Refresh before trying again.'
        : 'Some Intune settings were applied, but the remaining settings or saved configuration could not be updated. Refresh before trying again.';
      return NextResponse.json({ error: partialMessage, applied }, { status: 409 });
    }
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
