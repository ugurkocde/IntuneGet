import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  rules: [] as Record<string, unknown>[],
  setRules: vi.fn(),
  appType: '#microsoft.graph.win32LobApp',
  row: {
    id: 'job-1',
    updated_at: '2026-11-27T00:00:00.000Z',
    package_config: { description: 'Contoso', assignments: [] as unknown[] } as Record<string, unknown>,
  },
  policyRow: {
    id: 'policy-1',
    updated_at: '2026-11-27T00:00:00.000Z',
    deployment_config: { displayName: 'Contoso', publisher: 'Contoso', architecture: 'x64', installerType: 'exe', installCommand: '/S', uninstallCommand: '/U', installScope: 'machine', detectionRules: [] } as Record<string, unknown>,
  },
  source: '11111111-1111-4111-8111-111111111111',
  conflictOnce: false,
  policyUpdateConflict: false,
  policyReadError: false,
  policyReadOrder: [] as string[],
  policyUpdateEqFilters: [] as Array<[string, unknown]>,
  jobUpdates: [] as Array<{ payload: Record<string, unknown>; filters: Array<[string, unknown]> }>,
  savedJobConfig: null as Record<string, unknown> | null,
  savedPolicyConfig: null as Record<string, unknown> | null,
  updateAllowAvailableUninstall: vi.fn(async () => undefined),
}));

vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: async () => ({ userId: 'owner', tenantId: 'tenant-1', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] }) }));
vi.mock('@/lib/msp/tenant-resolution', () => ({ resolveTargetTenantId: async () => ({ tenantId: 'tenant-1', errorResponse: null }) }));
vi.mock('@/lib/intune/graph-client', () => ({ getServicePrincipalToken: async () => 'fixture-token' }));
vi.mock('@/lib/intune-api', () => ({
  getApp: async () => ({ rules: state.rules, displayVersion: '9.9', id: '11111111-1111-4111-8111-111111111111', '@odata.type': state.appType, displayName: 'Contoso' }),
  syncAppCategories: async () => undefined,
  assignToGroups: async () => undefined,
  convertToGraphAssignments: () => [],
  setAppRules: state.setRules,
  updateWin32AllowAvailableUninstall: state.updateAllowAvailableUninstall,
}));
vi.mock('@/lib/intune-relationships', () => ({
  syncAppRelationships: async () => [],
  RelationshipUpdateError: class extends Error {},
}));
vi.mock('@/lib/db', () => ({
  getDatabase: () => ({ jobs: { getLatestDeployed: async () => state.row } }),
}));
vi.mock('@/lib/supabase', () => ({
  getServerClientOrNull: () => ({
    from: (table: string) => {
      let updatePayload: Record<string, unknown> | null = null;
      const eqFilters: Array<[string, unknown]> = [];
      const chain = {
        select: () => chain,
        order: () => chain,
        limit: () => chain,
        eq: (col: string, val: unknown) => {
          eqFilters.push([col, val]);
          return chain;
        },
        is: () => chain, filter: () => chain, not: () => chain,
        single: async () => ({ data: table === 'tenant_consent', error: null }),
        update: (value: Record<string, unknown>) => {
          updatePayload = value;
          return chain;
        },
        maybeSingle: async () => {
          if (table === 'upload_history') return { data: { intune_app_id: state.source }, error: null };
          if (table === 'packaging_jobs') {
            if (updatePayload) {
              state.policyReadOrder.push('job-update');
              state.jobUpdates.push({ payload: updatePayload, filters: [...eqFilters] });
              state.savedJobConfig = updatePayload.package_config as Record<string, unknown>;
              return { data: { id: state.row.id, updated_at: '2026-11-27T00:01:00.000Z' }, error: null };
            }
            state.policyReadOrder.push('job-read');
            return { data: state.row, error: null };
          }
          if (table === 'app_update_policies') {
            if (updatePayload) {
              state.policyReadOrder.push('policy-update');
              state.policyUpdateEqFilters = [...eqFilters];
              if (state.conflictOnce) {
                state.conflictOnce = false;
                state.policyRow.deployment_config.notes = 'concurrent';
                state.policyRow.updated_at = '2026-11-28T00:00:00.000Z';
                return { data: null, error: null };
              }
              if (state.policyUpdateConflict) {
                return { data: null, error: null };
              }
              state.savedPolicyConfig = updatePayload.deployment_config as Record<string, unknown>;
              return { data: { id: state.policyRow.id }, error: null };
            }
            state.policyReadOrder.push('policy-read');
            if (state.policyReadError) {
              return { data: null, error: { message: 'policy read failed' } };
            }
            return { data: state.policyRow, error: null };
          }
          return { data: null, error: null };
        },
      };
      return chain;
    },
  }),
}));

import { PATCH } from './route';

function call(body: Record<string, unknown>) {
  return PATCH(
    new NextRequest('https://fixture.invalid/api/intune/apps/11111111-1111-4111-8111-111111111111/settings', {
      method: 'PATCH',
      headers: { Authorization: 'Bearer fixture' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }) }
  );
}

describe('PATCH /api/intune/apps/[id]/settings allowAvailableUninstall', () => {
  beforeEach(() => {
    state.rules = [];
    state.setRules.mockClear();
    state.row.package_config = { description: 'Contoso', assignments: [] };
    state.appType = '#microsoft.graph.win32LobApp';
    state.conflictOnce = false;
    delete state.policyRow.deployment_config.notes;
    state.policyUpdateConflict = false;
    state.policyReadError = false;
    state.policyReadOrder = [];
    state.policyUpdateEqFilters = [];
    state.jobUpdates = [];
    state.savedJobConfig = null;
    state.savedPolicyConfig = null;
    state.updateAllowAvailableUninstall.mockClear();
  });

  it.each([
    { sourceType: 'custom', wingetId: 'Contoso.App' },
    { wingetId: 'Custom.Contoso.App' },
    { wingetId: 'Custom.App', installScope: 'user', version: '2.0', uninstallCommand: 'MSIX_UNINSTALL:Bad name' },
    { wingetId: 'Custom.App', installScope: 'user', version: 'bad', uninstallCommand: 'MSIX_UNINSTALL:Vendor.App' },
    { wingetId: 'Custom.App', installScope: 'unknown', version: '2.0', uninstallCommand: 'MSIX_UNINSTALL:Vendor.App' },
  ])('refuses incomplete custom MSIX settings %j', async config => {
    state.row.package_config = { ...config, installerType: 'msix' };
    const response = await call({
      wingetId: config.wingetId, allowAvailableUninstall: true,
      assignments: [{ type: 'allUsers', intent: 'updateOnly' }],
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('deploy the app again with Update Only');
    expect(state.setRules).not.toHaveBeenCalled();
    expect(state.updateAllowAvailableUninstall).not.toHaveBeenCalled();
    expect(state.jobUpdates).toHaveLength(0);
  });

  it('keeps detection and unrelated requirements and writes the saved package rule only on change', async () => {
    const body = { wingetId: 'Custom.App', assignments: [{ type: 'allUsers', intent: 'updateOnly' }] };
    state.row.package_config = { installerType: 'msix', version: '2.0', installScope: 'user',
      uninstallCommand: 'MSIX_UNINSTALL:Vendor.App' };
    const other = [{ ruleType: 'detection' }, { ruleType: 'requirement', keyPath: 'other' }];
    state.rules = other;
    expect((await call(body)).status).toBe(200);
    state.rules = state.setRules.mock.calls[0][3];
    expect(state.rules).toEqual([...other, expect.objectContaining({ runAsAccount: 'user' })]);
    const script = Buffer.from(String(state.rules[2].scriptContent), 'base64').toString();
    expect(script).toContain("Get-AppxPackage -Name 'Vendor.App'");
    expect(script).toContain('2.0.0.0');
    expect((await call(body)).status).toBe(200);
    expect(state.setRules).toHaveBeenCalledOnce();
    state.row.package_config.version = '3.0';
    expect((await call(body)).status).toBe(200);
    expect(state.setRules.mock.calls[1][3]).toEqual([...other, expect.objectContaining({ runAsAccount: 'user' })]);
  });

  const edit = { wingetId: 'Contoso.App', assignments: [{ type: 'allUsers', intent: 'available' }], categories: [] };
  it('merges settings after a conflict with another policy edit', async () => {
    state.conflictOnce = true;
    expect((await call(edit)).status).toBe(200);
    expect(state.savedPolicyConfig).toMatchObject({ assignments: edit.assignments, categories: [], notes: 'concurrent' });
    expect(state.policyUpdateEqFilters).toContainEqual(['updated_at', state.policyRow.updated_at]);
    expect(state.policyUpdateEqFilters).toContainEqual(['tenant_id', 'tenant-1']);
  });

  it('keeps Graph changes on failure and heals on retry', async () => {
    state.policyUpdateConflict = true;
    const result = await call(edit);
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ policySyncStale: true });
    expect(state.savedJobConfig).toMatchObject({ assignments: edit.assignments, categories: [] });
    expect(state.policyReadOrder.filter(step => step === 'policy-update')).toHaveLength(3);
    state.policyUpdateConflict = false;
    expect((await call(edit)).status).toBe(200);
    expect(state.savedPolicyConfig).toMatchObject({ assignments: edit.assignments, categories: [] });
  });

  it('reports a policy read error after the job save and accepts the same edit again', async () => {
    state.policyReadError = true;
    const result = await call(edit);
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ policySyncStale: true, jobRolledBack: false });
    expect(state.savedJobConfig).toMatchObject({ assignments: edit.assignments, categories: [] });
    state.policyReadError = false;
    expect((await call(edit)).status).toBe(200);
    expect(state.savedPolicyConfig).toMatchObject({ assignments: edit.assignments, categories: [] });
  });

  it('leaves a different app alone', async () => {
    const source = state.source;
    try {
      state.source = 'other';
      expect((await call(edit)).status).toBe(200);
      expect(state.savedPolicyConfig).toBeNull();
    } finally { state.source = source; }
  });

  it('keeps the previous shared categories on the companion when only the standard app changes', async () => {
    const config = state.policyRow.deployment_config;
    const categories = [{ id: 'existing', displayName: 'Existing' }];
    try {
      state.policyRow.deployment_config = { categories, updateOnlyCompanion: { currentIntuneAppId: 'other', assignments: [] } };
      expect((await call({ wingetId: edit.wingetId, categories: [] })).status).toBe(200);
      expect(state.savedPolicyConfig).toMatchObject({ categories: [], updateOnlyCompanion: { categories, assignments: [] } });
    } finally { state.policyRow.deployment_config = config; }
  });

  it('never applies an older companion edit to the standard app', async () => {
    state.row.package_config.updateOnlyCompanion = true;
    try {
      expect((await call(edit)).status).toBe(200);
      expect(state.savedPolicyConfig).toBeNull();
    } finally { delete state.row.package_config.updateOnlyCompanion; }
  });

  it('edits the companion while the standard app is pending', async () => {
    const config = state.policyRow.deployment_config;
    try {
      state.policyRow.deployment_config = { pendingStandard: true, updateOnlyCompanion: { currentIntuneAppId: state.source } };
      const assignments = [{ type: 'allDevices', intent: 'updateOnly' }];
      expect((await call({ ...edit, assignments })).status).toBe(200);
      expect(state.savedPolicyConfig).toEqual({ pendingStandard: true, updateOnlyCompanion: {
        currentIntuneAppId: state.source, assignments, categories: [], requirementRules: expect.any(Array),
      } });
    } finally { state.policyRow.deployment_config = config; }
  });

  it('rejects non-boolean allowAvailableUninstall with 400', async () => {
    const res = await call({ wingetId: 'Contoso.App', allowAvailableUninstall: 'true' });
    expect(res.status).toBe(400);
    expect(state.updateAllowAvailableUninstall).not.toHaveBeenCalled();
  });

  it('rejects allowAvailableUninstall on non-win32LobApp with 400', async () => {
    state.appType = '#microsoft.graph.winGetApp';
    const res = await call({ wingetId: 'Contoso.App', allowAvailableUninstall: true });
    expect(res.status).toBe(400);
    expect(state.updateAllowAvailableUninstall).not.toHaveBeenCalled();
  });

  it('patches Graph and persists allowAvailableUninstall to packaging_jobs and app_update_policies with optimistic updated_at guard after job save', async () => {
    const res = await call({ wingetId: 'Contoso.App', allowAvailableUninstall: true });
    expect(res.status).toBe(200);
    expect(state.updateAllowAvailableUninstall).toHaveBeenCalledWith(
      'fixture-token',
      '11111111-1111-4111-8111-111111111111',
      true
    );
    expect(state.savedJobConfig?.allowAvailableUninstall).toBe(true);
    expect(state.savedJobConfig?.allowAvailableUninstallSource).toBe('explicit_settings_patch');
    expect(state.savedPolicyConfig?.allowAvailableUninstall).toBe(true);
    expect(state.policyUpdateEqFilters).toContainEqual(['updated_at', state.policyRow.updated_at]);
    expect(state.policyReadOrder.indexOf('policy-read')).toBeGreaterThan(state.policyReadOrder.indexOf('job-update'));
  });

  it('keeps all applied settings when policy update conflicts', async () => {
    state.policyUpdateConflict = true;
    const newAssignments = [{ type: 'allUsers', intent: 'available' }];
    const newCategories = [{ id: 'cat-1', displayName: 'Productivity' }];
    const res = await call({
      wingetId: 'Contoso.App',
      allowAvailableUninstall: true,
      assignments: newAssignments,
      categories: newCategories,
    });
    expect(res.status).toBe(409);
    const body = await res.json() as Record<string, unknown>;
    expect(String(body.error)).toMatch(/auto-update policy.*(stale|out of sync|previous value)/i);
    expect(body.policySyncStale).toBe(true);
    expect(body.jobRolledBack).toBe(false);
    expect(state.jobUpdates).toHaveLength(1);
    expect(state.savedJobConfig).toMatchObject({
      allowAvailableUninstall: true, assignments: newAssignments, categories: newCategories,
    });
  });
});
