import { NextRequest, NextResponse } from 'next/server';
import { getServerClientOrNull } from '@/lib/supabase';
import { getDatabase, isSqliteMode } from '@/lib/db';
import { parseAccessToken } from '@/lib/auth-utils';
import { resolveTargetTenantId } from '@/lib/msp/tenant-resolution';
import { getCatalogSource } from '@/lib/catalog';

async function personalResponse(deployedWingetIds: string[], includePackages: boolean) {
  const count = deployedWingetIds.length;
  if (!includePackages) return NextResponse.json({ deployedWingetIds, count });

  const packages = await getCatalogSource().getPackagesByWingetIds(deployedWingetIds);
  return NextResponse.json({ deployedWingetIds, count, packages, notInCatalog: count - packages.length });
}

interface TenantJobRow {
  winget_id: string;
  user_email: string | null;
}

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
    const mspTenantId = request.headers.get('X-MSP-Tenant-Id');

    const scope = request.nextUrl.searchParams.get('scope');
    const includePackages = request.nextUrl.searchParams.get('include') === 'packages';
    if (!supabase) {
      if (scope === 'tenant') {
        const jobs = await getDatabase().jobs.getByTenantId(user.tenantId);
        const tenantDeployments = jobs
          .filter((job) => job.status === 'deployed')
          .map((job) => ({ wingetId: job.winget_id, deployedBy: job.user_email }));
        return NextResponse.json({
          tenantDeployments,
          deployedWingetIds: tenantDeployments.map((item) => item.wingetId),
          count: tenantDeployments.length,
          scope: 'tenant',
        });
      }

      if (!isSqliteMode()) throw new Error('Deployment database unavailable');
      const { sqliteDeployedConfig } = await import('@/lib/db/sqlite');
      return await personalResponse(sqliteDeployedConfig.deployedWingetIds(user.userId, user.tenantId), includePackages);
    }

    const tenantResolution = await resolveTargetTenantId({
      supabase,
      userId: user.userId,
      tokenTenantId: user.tenantId,
      requestedTenantId: mspTenantId,
    });

    if (tenantResolution.errorResponse) {
      return tenantResolution.errorResponse;
    }

    // scope=tenant returns every user's IntuneGet deployments in the tenant
    // (with attribution) so the cart can warn about apps a teammate already
    // deployed. packaging_jobs carries user_email; upload_history does not.
    if (scope === 'tenant') {
      const { data, error } = await supabase
        .from('packaging_jobs')
        .select('winget_id, user_email')
        .eq('tenant_id', tenantResolution.tenantId)
        .eq('status', 'deployed');

      if (error) {
        return NextResponse.json(
          { error: 'Failed to fetch tenant deployed packages' },
          { status: 500 }
        );
      }

      const byWingetId = new Map<string, string | null>();
      for (const row of (data || []) as TenantJobRow[]) {
        if (row.winget_id && !byWingetId.has(row.winget_id)) {
          byWingetId.set(row.winget_id, row.user_email);
        }
      }

      const tenantDeployments = Array.from(byWingetId, ([wingetId, deployedBy]) => ({
        wingetId,
        deployedBy,
      }));

      return NextResponse.json({
        tenantDeployments,
        deployedWingetIds: tenantDeployments.map((d) => d.wingetId),
        count: tenantDeployments.length,
        scope: 'tenant',
      });
    }

    const ids = new Set<string>();
    let cursor: string | undefined;
    // A hosted row cap can be lower than our limit. Only an empty page ends the read.
    while (true) {
      let query = supabase.from('upload_history')
        .select('id, winget_id').is('removed_at', null)
        .eq('user_id', user.userId)
        .eq('intune_tenant_id', tenantResolution.tenantId)
        .order('id', { ascending: true })
        .limit(1000);
      if (cursor) query = query.gt('id', cursor);
      const { data, error } = await query;
      if (error || !Array.isArray(data)) {
        return NextResponse.json({ error: 'Failed to fetch deployed packages' }, { status: 500 });
      }
      if (!data.length) break;
      for (const row of data) {
        if (!row.id || (cursor && row.id <= cursor)) throw new Error('Invalid history page');
        cursor = row.id;
        if (row.winget_id) ids.add(row.winget_id);
      }
    }
    return await personalResponse([...ids], includePackages);
  } catch {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
