/**
 * SCCM Import API Route
 * Handles CSV/JSON file upload and parsing of SCCM application exports
 */

import { NextRequest, NextResponse } from 'next/server';
import { ensureSccmProfile } from '@/lib/sccm/profile';
import { createServerClient } from '@/lib/supabase';
import { getAuthFromRequest } from '@/lib/auth/parse-token';
import { requireTenantWriteAccess } from '@/lib/auth/tenant-write-access';
import { sccmCsvRows } from '@/lib/sccm/import-file';
import { logMigrationHistoryAsync } from '@/lib/sccm/history-logger';
import type {
  SccmApplication,
  SccmCsvRow,
  SccmImportFormat,
  SccmImportRequest,
  SccmImportResponse,
  SccmDeploymentTechnology,
} from '@/types/sccm';
import type { Json } from '@/types/database';

/**
 * PowerShell's ConvertTo-Json serializes a single-element array as a bare
 * object and an empty array as null. SCCM JSON exports therefore arrive with
 * fields like deploymentTypes or detectionClauses that may be an object or null
 * instead of an array. Downstream matching iterates these with the spread and
 * for...of operators, which throw on a non-iterable and surface as an HTTP 500
 * on Run Matching. Coerce every such field back to an array at import time so
 * the stored sccm_app_data is always well-shaped, including for exports that
 * were generated before the export script was fixed.
 */
function toArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (value === null || value === undefined) return [];
  return [value as T];
}

function normalizeSccmApplication(app: SccmApplication): SccmApplication {
  const deploymentTypes = toArray<SccmApplication['deploymentTypes'][number]>(
    app.deploymentTypes
  ).map(dt => ({
    ...dt,
    detectionClauses: toArray<SccmApplication['deploymentTypes'][number]['detectionClauses'][number]>(
      dt?.detectionClauses
    ),
    requirementsRules: toArray<NonNullable<SccmApplication['deploymentTypes'][number]['requirementsRules']>[number]>(
      dt?.requirementsRules
    ),
  }));

  return {
    ...app,
    deploymentTypes,
    adminCategories: toArray<string>(app.adminCategories),
  };
}

/**
 * Convert CSV row to SCCM application
 */
function csvRowToApp(row: SccmCsvRow): SccmApplication {
  // Determine technology from Technology field or infer from install command
  let technology: SccmDeploymentTechnology = 'Unknown';
  if (row.Technology) {
    const tech = row.Technology.toLowerCase();
    if (tech.includes('msix') || tech.includes('appx')) technology = 'MSIX';
    else if (tech.includes('msi')) technology = 'MSI';
    else if (tech.includes('script')) technology = 'Script';
    else if (tech.includes('appv') || tech.includes('app-v')) technology = 'AppV';
  } else if (row.InstallCommand) {
    const cmd = row.InstallCommand.toLowerCase();
    if (cmd.includes('msiexec')) technology = 'MSI';
    else if (cmd.includes('.ps1') || cmd.includes('powershell')) technology = 'Script';
  }

  return {
    ci_id: row.CI_ID,
    localizedDisplayName: row.LocalizedDisplayName,
    manufacturer: row.Manufacturer || null,
    softwareVersion: row.SoftwareVersion || null,
    deploymentTypes: [{
      name: 'Default',
      technology,
      installCommand: row.InstallCommand || null,
      uninstallCommand: row.UninstallCommand || null,
      installBehavior: (row.InstallBehavior as 'InstallForUser' | 'InstallForSystem') || 'InstallForSystem',
      rebootBehavior: 'BasedOnExitCode',
      detectionClauses: parseDetectionClause(row),
    }],
    adminCategories: row.AdminCategories ? row.AdminCategories.split(',').map(c => c.trim()) : [],
    isDeployed: row.IsDeployed?.toLowerCase() === 'true',
    deploymentCount: parseInt(row.DeploymentCount || '0', 10) || 0,
    contentSize: row.ContentSize ? parseInt(row.ContentSize, 10) : undefined,
    dateCreated: row.DateCreated,
    dateLastModified: row.DateLastModified,
    createdBy: row.CreatedBy,
    isSuperseded: row.IsSuperseded?.toLowerCase() === 'true',
    isExpired: row.IsExpired?.toLowerCase() === 'true',
    packageId: row.PackageID,
  };
}

/**
 * Parse detection clause from CSV row
 */
function parseDetectionClause(row: SccmCsvRow): SccmApplication['deploymentTypes'][0]['detectionClauses'] {
  if (!row.DetectionType || !row.DetectionValue) {
    return [];
  }

  const detectionType = row.DetectionType.toLowerCase();

  if (detectionType.includes('msi') || detectionType.includes('productcode')) {
    return [{
      type: 'MSI',
      productCode: row.DetectionValue,
      propertyType: 'Exists',
    }];
  }

  if (detectionType.includes('file')) {
    // Try to parse file path
    const lastSlash = row.DetectionValue.lastIndexOf('\\');
    if (lastSlash > 0) {
      return [{
        type: 'File',
        path: row.DetectionValue.substring(0, lastSlash),
        fileName: row.DetectionValue.substring(lastSlash + 1),
        expressionOperator: 'Exists',
      }];
    }
  }

  if (detectionType.includes('registry')) {
    return [{
      type: 'Registry',
      hive: 'LocalMachine',
      keyPath: row.DetectionValue,
      propertyType: 'Exists',
    }];
  }

  return [];
}

/**
 * Parse JSON import format
 */
function parseJsonImport(content: string): SccmImportFormat | null {
  try {
    const parsed = JSON.parse(content);

    // Check if it's our expected format. applications may be a single object
    // (not an array) when the export contained exactly one app, due to the
    // ConvertTo-Json single-element quirk, so coerce it.
    if (parsed.version && parsed.applications) {
      return {
        ...parsed,
        applications: toArray<SccmApplication>(parsed.applications),
      } as SccmImportFormat;
    }

    // Check if it's a raw array of applications
    if (Array.isArray(parsed)) {
      return {
        version: '1.0',
        exportDate: new Date().toISOString(),
        source: 'json',
        applications: parsed,
      };
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Check whether content is directly parseable for the declared file type,
 * used to decide if a base64 decode attempt is needed at all
 */
function isParseableContent(text: string, fileType: string): boolean {
  if (fileType === 'json') {
    try {
      JSON.parse(text);
      return true;
    } catch {
      return false;
    }
  }
  // CSV exports always carry the CI_ID column header
  return text.includes('CI_ID');
}

/**
 * POST - Import SCCM applications from CSV or JSON
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await getAuthFromRequest(request);
    if (!auth) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    const body: SccmImportRequest = await request.json();

    if (!body.migrationName || !body.fileContent || !body.fileType) {
      return NextResponse.json(
        { error: 'Missing required fields: migrationName, fileContent, fileType' },
        { status: 400 }
      );
    }

    // Decode file content if base64. Plain text must win over a base64 decode
    // attempt: Buffer.from(x, 'base64') never throws, so decoding valid plain
    // JSON/CSV produces garbage that previously overwrote the real content.
    let content = body.fileContent;
    if (/^data:[^,]*;base64,/.test(body.fileContent)) {
      content = Buffer.from(body.fileContent.split('base64,')[1], 'base64').toString('utf-8');
    } else if (!isParseableContent(body.fileContent, body.fileType)) {
      const decoded = Buffer.from(body.fileContent, 'base64').toString('utf-8');
      if (isParseableContent(decoded, body.fileType)) {
        content = decoded;
      }
    }

    // Parse content based on file type
    const applications: { row: number; app: SccmApplication }[] = [];
    const errors: SccmImportResponse['errors'] = [];

    if (body.fileType === 'csv') {
      for (const { row, data, message } of sccmCsvRows(content)) {
        if (data) applications.push({ row, app: csvRowToApp(data) });
        else errors.push({ row, message });
      }
    } else if (body.fileType === 'json') {
      const parsed = parseJsonImport(content);
      if (!parsed) {
        return NextResponse.json(
          { error: 'Invalid JSON format' },
          { status: 400 }
        );
      }
      parsed.applications.forEach((app, index) => {
        const row = index + 1;
        if (!app?.ci_id || !app.localizedDisplayName) {
          errors.push({ row, ciId: app?.ci_id, message: 'Missing required fields: ci_id or localizedDisplayName' });
        } else {
          applications.push({ row, app: normalizeSccmApplication(app) });
        }
      });
    } else {
      return NextResponse.json(
        { error: 'Unsupported file type. Use csv or json.' },
        { status: 400 }
      );
    }

    const totalApps = applications.length + errors.length;
    if (applications.length === 0) {
      return NextResponse.json(
        {
          success: false, totalApps, validApps: 0, skippedApps: totalApps,
          error: 'No valid applications found in file',
          errors,
        },
        { status: 400 }
      );
    }

    // Migration data is shared by everyone in the tenant.
    const denied = await requireTenantWriteAccess({ user: auth, authHeader: request.headers.get('Authorization'), tenantId: auth.tenantId });
    if (denied) return denied;

    const supabase = createServerClient();

    await ensureSccmProfile(supabase, auth);

    // Create migration
    const { data: migration, error: migrationError } = await supabase
      .from('sccm_migrations')
      .insert({
        user_id: auth.userId,
        tenant_id: auth.tenantId,
        name: body.migrationName,
        description: body.migrationDescription,
        source_type: body.fileType,
        imported_file_name: body.fileName,
        status: 'importing',
        total_apps: applications.length,
      })
      .select()
      .single();

    if (migrationError || !migration) {
      return NextResponse.json(
        { error: 'Failed to create migration' },
        { status: 500 }
      );
    }

    // Insert applications in batches
    const batchSize = 100;
    let insertedCount = 0;

    for (let i = 0; i < applications.length; i += batchSize) {
      const batch = applications.slice(i, i + batchSize);

      const appRecords = batch.map(({ app }) => {
        const primaryDT = app.deploymentTypes[0];
        return {
          migration_id: migration.id,
          user_id: auth.userId,
          tenant_id: auth.tenantId,
          sccm_ci_id: app.ci_id,
          display_name: app.localizedDisplayName,
          manufacturer: app.manufacturer,
          version: app.softwareVersion,
          technology: primaryDT?.technology || 'Unknown',
          is_deployed: app.isDeployed,
          deployment_count: app.deploymentCount || 0,
          sccm_app_data: app as unknown as Json,
          sccm_detection_rules: (primaryDT?.detectionClauses || []) as unknown as Json,
          sccm_install_command: primaryDT?.installCommand,
          sccm_uninstall_command: primaryDT?.uninstallCommand,
          sccm_install_behavior: primaryDT?.installBehavior,
          sccm_admin_categories: app.adminCategories || [],
          match_status: 'pending',
          migration_status: 'pending',
        };
      });

      // A PostgREST bulk insert is atomic. Count submitted rows, independent
      // of any cap on the number of records returned by the server.
      const { error: insertError } = await supabase.from('sccm_apps').insert(appRecords);
      if (insertError) {
        for (const { row, app } of batch) {
          errors.push({ row, ciId: app.ci_id, message: 'Could not save this batch. Retry this row.' });
        }
      } else {
        insertedCount += batch.length;
      }
    }

    const counts = { totalApps, validApps: insertedCount, skippedApps: errors.length };
    const failed = insertedCount === 0;
    const message = failed ? 'No applications could be saved. Try importing again.'
      : errors.length ? `${errors.length} applications were skipped.` : null;
    const { error: statusError } = await supabase
      .from('sccm_migrations')
      .update({
        status: failed ? 'error' : 'ready',
        error_message: message,
        total_apps: insertedCount,
        updated_at: new Date().toISOString(),
      })
      .eq('id', migration.id);

    const error = statusError ? 'Could not finalize migration. Check saved applications before retrying.'
      : failed ? message : undefined;
    logMigrationHistoryAsync(supabase, {
      migration_id: migration.id,
      user_id: auth.userId,
      tenant_id: auth.tenantId,
      action: 'apps_imported',
      success: !error,
      error_message: error ?? undefined,
      new_value: { ...counts, fileName: body.fileName },
      affected_count: insertedCount,
    });

    const response: SccmImportResponse = {
      success: !error,
      migrationId: migration.id,
      ...counts,
      errors: errors.length ? errors.sort((a, b) => (a.row ?? 0) - (b.row ?? 0)) : undefined,
    };
    return NextResponse.json({ ...response, error }, { status: error ? 500 : 201 });
  } catch {
    return NextResponse.json(
      { error: 'Failed to import SCCM applications' },
      { status: 500 }
    );
  }
}
