import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  parseAccessToken: vi.fn(),
  getDatabase: vi.fn(),
  createServerClient: vi.fn(),
}));

vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: mocks.parseAccessToken }));
vi.mock('@/lib/msp/tenant-resolution', () => ({
  resolveTargetTenantId: async () => ({ tenantId: 'tenant-1', errorResponse: null }),
}));
vi.mock('@/lib/db', () => ({ getDatabase: mocks.getDatabase, isSqliteMode: () => false }));
vi.mock('@/lib/supabase', () => ({
  createServerClient: mocks.createServerClient,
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

describe('update policy deployment_config.x64Only validation (#2164)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.parseAccessToken.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-1' });
  });

  it.each([['POST', post], ['PATCH', patch]] as const)('%s rejects a non boolean value', async (_method, send) => {
    const response = await send({ architecture: 'x64', x64Only: 'true' });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('deployment_config.x64Only must be a boolean');
    expect(mocks.createServerClient).not.toHaveBeenCalled();
  });

  it.each([['POST', post], ['PATCH', patch]] as const)('%s rejects true for a non x64 app', async (_method, send) => {
    for (const architecture of ['x86', 'arm64', undefined]) {
      const response = await send({ architecture, x64Only: true });
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe('deployment_config.x64Only is only supported for x64 Win32 apps');
    }
    expect(mocks.createServerClient).not.toHaveBeenCalled();
  });
});
