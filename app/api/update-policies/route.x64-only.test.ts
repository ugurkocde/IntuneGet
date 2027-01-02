import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  sqlite: false,
  conflict: false,
  revision: 0,
  writes: [] as Array<Record<string, unknown>>,
  storedConfig: null as Record<string, unknown> | null,
}));
const mocks = vi.hoisted(() => ({
  parseAccessToken: vi.fn(),
}));

vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: mocks.parseAccessToken }));
vi.mock('@/lib/msp/tenant-resolution', () => ({
  resolveTargetTenantId: async () => ({ tenantId: 'tenant-1', errorResponse: null }),
}));
vi.mock('@/lib/catalog', () => ({
  getCatalogSource: () => ({ getAppForInstaller: async () => ({ latest_version: '2.0' }) }),
}));

const builtConfig = () => ({
  status: 'ok',
  deploymentConfig: { architecture: 'x64', installScope: 'machine' },
  originalUploadHistoryId: null,
});
vi.mock('@/lib/update-policies/build-deployment-config', () => ({
  buildDeploymentConfigForApp: async () => builtConfig(),
  buildDeploymentConfigFromAdapter: async () => builtConfig(),
}));

const stored = () => ({
  updated_at: new Date(Date.UTC(2026, 0, 1) + state.revision).toISOString(), id: 'pol-1', user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Contoso.App', policy_type: 'auto_update',
  original_upload_history_id: 'prior', pinned_version: null, deployment_config: state.storedConfig, is_enabled: true,
});

function stale(expected: unknown) {
  if (state.conflict) {
    state.conflict = false;
    state.revision++;
  }
  return expected !== stored().updated_at;
}

vi.mock('@/lib/db', () => ({
  isSqliteMode: () => state.sqlite,
  getDatabase: () => ({
    updatePolicies: {
      getById: async () => stored(),
      getByKey: async () => stored(),
      update: async (_id: string, _user: string, data: Record<string, unknown>, expected?: string) => {
        if (expected && stale(expected)) return null;
        state.writes.push(data);
        return { ...stored(), ...data };
      },
      upsert: async (data: Record<string, unknown>) => { state.writes.push(data); return data; },
    },
  }),
}));

function supabaseFake() {
  const chain = (result: unknown) => {
    const c: Record<string, unknown> = {};
    for (const method of ['select', 'order', 'limit']) c[method] = () => c;
    c.eq = (column: string, value: string) => {
      if (column === 'updated_at' && stale(value)) result = { data: null, error: null };
      return c;
    };
    c.maybeSingle = async () => result;
    c.single = async () => result;
    return c;
  };
  return {
    from: (table: string) => ({
      select: (columns: string) => chain({
        data: table === 'app_update_policies' ? (columns === 'id' ? { id: 'pol-1' } : stored()) : null,
        error: null,
      }),
      insert: (data: Record<string, unknown>) => { state.writes.push(data); return chain({ data, error: null }); },
      update: (data: Record<string, unknown>) => { state.writes.push(data); return chain({ data: { ...stored(), ...data }, error: null }); },
    }),
  };
}
vi.mock('@/lib/supabase', () => ({
  createServerClient: () => supabaseFake(),
  isSupabaseServerConfigured: () => true,
  getServerClientOrNull: () => null,
}));

import { POST as policyPost } from './route';
import { PATCH as policyPatch } from './[id]/route';

const post = (deployment_config: unknown, policy_type = 'auto_update') => policyPost(new NextRequest('https://fixture.invalid/api/update-policies', {
  method: 'POST',
  headers: { Authorization: 'Bearer fixture' },
  body: JSON.stringify({ winget_id: 'Contoso.App', tenant_id: 'tenant-1', policy_type, deployment_config, pinned_version: policy_type === 'pin_version' ? '1' : undefined }),
}));
const patch = (deployment_config: unknown) => policyPatch(new NextRequest('https://fixture.invalid/api/update-policies/pol-1', {
  method: 'PATCH',
  headers: { Authorization: 'Bearer fixture' },
  body: JSON.stringify({ deployment_config }),
}), { params: Promise.resolve({ id: 'pol-1' }) });

const savedConfig = () => state.writes.at(-1)!.deployment_config as Record<string, unknown>;

describe.each([['hosted Supabase', false], ['self-hosted SQLite', true]] as const)(
  'update policies never take x64Only from a request, %s (#2164)',
  (_label, sqlite) => {
    beforeEach(() => {
      vi.clearAllMocks();
      state.sqlite = sqlite;
      state.conflict = false;
      state.revision = 0;
      state.writes = [];
      state.storedConfig = null;
      mocks.parseAccessToken.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-1', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] });
    });

    it.each(['notify', 'ignore', 'pin_version'])('keeps settings and upload on %s', async type => {
      state.storedConfig = { architecture: 'arm64', displayName: 'Saved' };
      const response = await post(undefined, type);
      expect((await response.json()).policy).toMatchObject({
        policy_type: type, deployment_config: state.storedConfig, original_upload_history_id: 'prior',
      });
    });

    it('rebuilds ordinary settings when enabling auto-update', async () => {
      state.storedConfig = { architecture: 'arm64' };
      const response = await post(undefined);
      expect((await response.json()).policy).toMatchObject({
        deployment_config: builtConfig().deploymentConfig, original_upload_history_id: null,
      });
    });

    it('re-reads a changed policy for a PATCH without deployment_config', async () => {
      state.storedConfig = { architecture: 'x64' };
      state.conflict = true;
      expect((await patch(undefined)).status).toBe(200);
      expect(state.writes.at(-1)).not.toHaveProperty('deployment_config');
    });

    it('returns a conflict if settings changed after PATCH read the policy', async () => {
      state.conflict = true;
      expect((await patch({ architecture: 'x64', assignments: [] })).status).toBe(409);
    });

    it('POST drops x64Only true', async () => {
      const response = await post({ architecture: 'x64', x64Only: true });
      expect(response.status).toBe(200);
      expect(savedConfig()).toEqual({ architecture: 'x64' });
      expect(savedConfig()).not.toHaveProperty('x64Only');
    });

    it('POST drops a non boolean x64Only instead of storing it', async () => {
      const response = await post({ architecture: 'arm64', x64Only: 'true' });
      expect(response.status).toBe(200);
      expect(savedConfig()).toEqual({ architecture: 'arm64' });
    });

    it.each([undefined, { architecture: 'x64', installScope: 'machine' }])(
      'POST keeps the stored x64Only when the requested deployment config is %j',
      async (config) => {
        state.storedConfig = { architecture: 'x64', x64Only: true };
        const response = await post(config);
        expect(response.status).toBe(200);
        expect(savedConfig()).toEqual({ architecture: 'x64', installScope: 'machine', x64Only: true });
      },
    );

    it('POST keeps the stored config when switching to notify without a replacement config', async () => {
      state.storedConfig = { architecture: 'x64', x64Only: true };
      const response = await post(undefined, 'notify');
      expect(response.status).toBe(200);
      expect((await response.json()).policy.deployment_config).toEqual({ architecture: 'x64', x64Only: true });
    });

    it('POST keeps the stored x64Only when the request tries to turn it off', async () => {
      state.storedConfig = { architecture: 'x64', x64Only: true };
      const response = await post({ architecture: 'x64', x64Only: false });
      expect(response.status).toBe(200);
      expect(savedConfig()).toEqual({ architecture: 'x64', x64Only: true });
    });

    it.each([['POST', post], ['PATCH', patch]] as const)('%s leaves x64Only absent when neither config has it', async (_method, save) => {
      state.storedConfig = { architecture: 'x64' };
      const response = await save({ architecture: 'x64', installScope: 'machine' });
      expect(response.status).toBe(200);
      expect(savedConfig()).toEqual({ architecture: 'x64', installScope: 'machine' });
    });

    it('PATCH does not introduce x64Only on a policy without it', async () => {
      const response = await patch({ architecture: 'x64', x64Only: true });
      expect(response.status).toBe(200);
      expect(savedConfig()).toEqual({ architecture: 'x64' });
      expect(savedConfig()).not.toHaveProperty('x64Only');
    });

    it('PATCH keeps the stored x64Only when the request tries to turn it off', async () => {
      state.storedConfig = { architecture: 'x64', x64Only: true };
      const response = await patch({ architecture: 'x64', x64Only: false });
      expect(response.status).toBe(200);
      expect(savedConfig()).toEqual({ architecture: 'x64', x64Only: true });
    });

    it('PATCH keeps the stored x64Only when the request omits it', async () => {
      state.storedConfig = { architecture: 'x64', x64Only: true };
      const response = await patch({ architecture: 'x64', installScope: 'machine' });
      expect(response.status).toBe(200);
      expect(savedConfig()).toEqual({ architecture: 'x64', installScope: 'machine', x64Only: true });
    });

    it('PATCH keeps the stored x64Only when the request omits the entire config', async () => {
      state.storedConfig = { architecture: 'x64', x64Only: true };
      const response = await patch(undefined);
      expect(response.status).toBe(200);
      expect((await response.json()).policy.deployment_config).toEqual({ architecture: 'x64', x64Only: true });
    });
  },
);
