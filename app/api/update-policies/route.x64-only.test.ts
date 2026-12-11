import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  sqlite: false,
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

const stored = () => ({
  id: 'pol-1', user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Contoso.App', policy_type: 'auto_update',
  pinned_version: null, deployment_config: state.storedConfig, is_enabled: true,
});

vi.mock('@/lib/db', () => ({
  isSqliteMode: () => state.sqlite,
  getDatabase: () => ({
    updatePolicies: {
      getById: async () => stored(),
      getByKey: async () => stored(),
      update: async (_id: string, _user: string, data: Record<string, unknown>) => { state.writes.push(data); return { ...stored(), ...data }; },
      upsert: async (data: Record<string, unknown>) => { state.writes.push(data); return data; },
    },
  }),
}));

function supabaseFake() {
  const chain = (result: unknown) => {
    const c: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'order', 'limit']) c[method] = () => c;
    c.maybeSingle = async () => result;
    c.single = async () => result;
    return c;
  };
  return {
    from: () => ({
      select: () => chain({ data: stored(), error: null }),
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

const post = (deployment_config: unknown) => policyPost(new NextRequest('https://fixture.invalid/api/update-policies', {
  method: 'POST',
  headers: { Authorization: 'Bearer fixture' },
  body: JSON.stringify({ winget_id: 'Contoso.App', tenant_id: 'tenant-1', policy_type: 'auto_update', deployment_config }),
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
      state.writes = [];
      state.storedConfig = null;
      mocks.parseAccessToken.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-1' });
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
  },
);
