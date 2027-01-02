import { NextRequest } from 'next/server';

const {
  parseAccessTokenMock,
  createServerClientMock,
  getCatalogSourceMock,
  getAppForInstallerMock,
} = vi.hoisted(() => ({
  parseAccessTokenMock: vi.fn(),
  createServerClientMock: vi.fn(),
  getCatalogSourceMock: vi.fn(),
  getAppForInstallerMock: vi.fn(),
}));

vi.mock('@/lib/auth-utils', () => ({
  parseAccessToken: parseAccessTokenMock,
}));

vi.mock('@/lib/supabase', () => ({
  createServerClient: createServerClientMock,
  isSupabaseServerConfigured: () => true,
}));

vi.mock('@/lib/catalog', () => ({
  getCatalogSource: getCatalogSourceMock,
}));

// Tenant authorization has its own tests in lib/msp/tenant-resolution.test.ts.
// Here it allows the requested tenant unless a test says otherwise.
const { resolveTargetTenantIdMock } = vi.hoisted(() => ({ resolveTargetTenantIdMock: vi.fn() }));
vi.mock('@/lib/msp/tenant-resolution', () => ({
  resolveTargetTenantId: resolveTargetTenantIdMock,
}));
const allowRequestedTenant = async ({ requestedTenantId }: { requestedTenantId: string }) => ({
  tenantId: requestedTenantId,
  errorResponse: null,
});

import { NextResponse } from 'next/server';
import { POST } from '@/app/api/update-policies/route';

interface TableData {
  update_check_results?: Record<string, unknown> | null;
  upload_history?: Record<string, unknown> | null;
  packaging_jobs?: Record<string, unknown> | null;
  user_settings?: Record<string, unknown> | null;
  existing_policy?: ({ id: string; updated_at?: string } & Record<string, unknown>) | null;
  beforePolicyWrite?: () => void;
  companion_upload?: Record<string, unknown>;
}

/**
 * Builds a supabase mock whose query chain is fully thenable/awaitable at every
 * terminal (single / maybeSingle). The chain ignores filter arguments and just
 * resolves to the data registered for the table being queried.
 */
function createSupabaseMock(data: TableData) {
  const insertPayloads: Array<Record<string, unknown>> = [];
  const updatePayloads: Array<Record<string, unknown>> = [];

  const resultFor = (table: string): { data: unknown; error: null } => {
    switch (table) {
      case 'update_check_results':
        return { data: data.update_check_results ?? null, error: null };
      case 'upload_history':
        return { data: data.upload_history ?? null, error: null };
      case 'packaging_jobs':
        return { data: data.packaging_jobs ?? null, error: null };
      case 'user_settings':
        return { data: data.user_settings ?? null, error: null };
      default:
        return { data: null, error: null };
    }
  };

  const makeChain = (table: string) => {
    const result = resultFor(table);
    const chain: Record<string, unknown> = {};
    const passthrough = () => chain;
    for (const method of ['select', 'eq', 'order', 'limit']) {
      chain[method] = vi.fn(passthrough);
    }
    chain.single = vi.fn(async () => result);
    let excludeCompanion = false;
    chain.is = vi.fn((column: string, value: unknown) => {
      excludeCompanion ||= column === 'companion_job' && value === null;
      return chain;
    });
    chain.maybeSingle = vi.fn(async () => table === 'upload_history' && data.companion_upload && !excludeCompanion
      ? { data: data.companion_upload, error: null }
      : result);
    return chain;
  };

  const supabase = {
    from: (table: string) => {
      if (table === 'app_update_policies') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(function thisEq() {
              return {
                eq: vi.fn(() => ({
                  eq: vi.fn(() => ({
                    single: vi.fn(async () => ({
                      data: data.existing_policy ?? null,
                      error: null,
                    })),
                    maybeSingle: vi.fn(async () => ({
                      data: data.existing_policy ?? null,
                      error: null,
                    })),
                  })),
                })),
              };
            }),
          })),
          insert: vi.fn((payload: Record<string, unknown>) => {
            insertPayloads.push(payload);
            return {
              select: vi.fn(() => ({
                single: vi.fn(async () => ({
                  data: { id: 'policy-new', ...payload },
                  error: null,
                })),
              })),
            };
          }),
          update: vi.fn((payload: Record<string, unknown>) => {
            updatePayloads.push(payload);
            let expectedUpdatedAt: unknown;
            const write = async () => {
              data.beforePolicyWrite?.();
              if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== data.existing_policy?.updated_at) {
                return { data: null, error: null };
              }
              return { data: { id: data.existing_policy?.id, ...payload }, error: null };
            };
            const query = {
              eq: vi.fn((column: string, value: unknown) => {
                if (column === 'updated_at') expectedUpdatedAt = value;
                return query;
              }),
              select: vi.fn(() => query),
              single: write,
              maybeSingle: write,
            };
            return query;
          }),
        };
      }

      return makeChain(table);
    },
  };

  return { supabase, insertPayloads, updatePayloads };
}

function makeRequest(body: Record<string, unknown>) {
  return new NextRequest('http://localhost:3000/api/update-policies', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

describe('POST /api/update-policies', () => {
  it('resets the failure count when the owner explicitly selects automatic updates again', async () => {
    const { supabase, updatePayloads } = createSupabaseMock({ existing_policy: { id: 'paused-policy' } });
    createServerClientMock.mockReturnValue(supabase);
    const response = await POST(makeRequest({
      winget_id: 'Vendor.App', tenant_id: 'tenant-1', policy_type: 'auto_update',
      deployment_config: { displayName: 'Fixture app' },
    }));
    expect(response.status).toBe(200);
    expect(updatePayloads).toContainEqual(expect.objectContaining({ is_enabled: true, consecutive_failures: 0 }));
  });
  it('rejects invalid scopes before a hosted write and saves an explicit supported scope', async () => {
    parseAccessTokenMock.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-1', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] });
    const { supabase, insertPayloads } = createSupabaseMock({ existing_policy: null });
    createServerClientMock.mockReturnValue(supabase);
    const base = { winget_id: 'Vendor.Scope', tenant_id: 'tenant-1', policy_type: 'notify' };
    expect((await POST(makeRequest({ ...base, auto_update_scope: 'unsafe' }))).status).toBe(400);
    expect(insertPayloads).toHaveLength(0);
    expect((await POST(makeRequest({ ...base, auto_update_scope: 'major' }))).status).toBe(200);
    expect(insertPayloads[0].auto_update_scope).toBe('major');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resolveTargetTenantIdMock.mockImplementation(allowRequestedTenant);
    parseAccessTokenMock.mockResolvedValue({
      userId: 'user-1',
      userEmail: 'user@example.com',
      tenantId: 'home-tenant',
      userName: 'User',
    });
    getAppForInstallerMock.mockResolvedValue(null);
    getCatalogSourceMock.mockReturnValue({
      getAppForInstaller: getAppForInstallerMock,
    });
  });

  it('asks for the manage_policies permission on the tenant named in the body', async () => {
    const { supabase } = createSupabaseMock({ existing_policy: null });
    createServerClientMock.mockReturnValue(supabase);

    await POST(makeRequest({ winget_id: 'Vendor.App', tenant_id: 'tenant-1', policy_type: 'notify' }));

    expect(resolveTargetTenantIdMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        tokenTenantId: 'home-tenant',
        requestedTenantId: 'tenant-1',
        requiredPermission: 'manage_policies',
      })
    );
  });

  it('writes nothing when the caller may not act in that tenant', async () => {
    const { supabase, insertPayloads, updatePayloads } = createSupabaseMock({ existing_policy: { id: 'policy-1' } });
    createServerClientMock.mockReturnValue(supabase);
    resolveTargetTenantIdMock.mockResolvedValue({
      tenantId: 'home-tenant',
      errorResponse: NextResponse.json({ error: 'Not authorized to access other tenants' }, { status: 403 }),
    });

    const response = await POST(makeRequest({ winget_id: 'Vendor.App', tenant_id: 'someone-elses-tenant', policy_type: 'auto_update' }));

    expect(response.status).toBe(403);
    expect(insertPayloads).toHaveLength(0);
    expect(updatePayloads).toHaveLength(0);
  });

  it('derives the current version for pin_version when client omits it', async () => {
    const { supabase, insertPayloads } = createSupabaseMock({
      update_check_results: { current_version: '1.2.3', latest_version: '1.3.0' },
      existing_policy: null,
    });
    createServerClientMock.mockReturnValue(supabase);

    const response = await POST(
      makeRequest({
        winget_id: 'Microsoft.Edge',
        tenant_id: 'tenant-1',
        policy_type: 'pin_version',
      })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(insertPayloads).toHaveLength(1);
    expect(insertPayloads[0].pinned_version).toBe('1.2.3');
    expect(insertPayloads[0].policy_type).toBe('pin_version');
    expect(body.created).toBe(true);
  });

  it('returns 400 for pin_version when no current version can be derived', async () => {
    const { supabase } = createSupabaseMock({
      update_check_results: null,
      upload_history: null,
      existing_policy: null,
    });
    createServerClientMock.mockReturnValue(supabase);

    const response = await POST(
      makeRequest({
        winget_id: 'Missing.App',
        tenant_id: 'tenant-1',
        policy_type: 'pin_version',
      })
    );
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toContain('pinned_version');
  });

  it('retries when a companion completion wins the hosted policy write', async () => {
    const companion = { currentIntuneAppId: 'new-companion', uploadHistoryId: 'new-upload' };
    const fixtures: TableData = {
      existing_policy: { id: 'existing', updated_at: '2026-01-01T00:00:00.000Z' },
      beforePolicyWrite: () => {
        fixtures.existing_policy = {
          id: 'existing', updated_at: '2026-01-01T00:00:01.000Z',
          deployment_config: { displayName: 'Standard app', updateOnlyCompanion: companion },
        };
      },
    };
    const { supabase, updatePayloads } = createSupabaseMock(fixtures);
    createServerClientMock.mockReturnValue(supabase);

    const response = await POST(makeRequest({
      tenant_id: 'tenant-1', winget_id: 'Vendor.App', policy_type: 'notify',
    }));
    expect(response.status).toBe(200);
    expect((await response.json()).policy.deployment_config.updateOnlyCompanion).toEqual(companion);
    expect(updatePayloads).toHaveLength(2);
  });

  it('derives auto-update configuration from the latest standard upload when a companion uploaded later', async () => {
    const { supabase, insertPayloads } = createSupabaseMock({
      update_check_results: { current_version: '1.0.0', latest_version: '2.0.0' },
      upload_history: { id: 'upload-1', packaging_job_id: 'job-1' },
      companion_upload: { id: 'newer-companion-upload', packaging_job_id: 'companion-job' },
      packaging_jobs: {
        id: 'job-1',
        display_name: 'Microsoft Edge',
        publisher: 'Microsoft',
        architecture: 'x64',
        installer_type: 'exe',
        install_command: 'setup.exe /silent',
        uninstall_command: 'setup.exe /uninstall',
        install_scope: 'system',
        detection_rules: [],
        package_config: { assignments: [], categories: [] },
      },
      user_settings: { carryOverAssignments: true },
      existing_policy: null,
    });
    createServerClientMock.mockReturnValue(supabase);

    const response = await POST(
      makeRequest({
        winget_id: 'Microsoft.Edge',
        tenant_id: 'tenant-1',
        policy_type: 'auto_update',
      })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(insertPayloads).toHaveLength(1);
    expect(insertPayloads[0].policy_type).toBe('auto_update');
    expect(insertPayloads[0].original_upload_history_id).toBe('upload-1');
    const config = insertPayloads[0].deployment_config as Record<string, unknown>;
    expect(config).toBeTruthy();
    expect(config.displayName).toBe('Microsoft Edge');
    expect(config.forceCreateNewApp).toBe(true);
    expect(body.created).toBe(true);
  });

  it('does not save another installer family silent switch in a catalog default policy', async () => {
    const { supabase, insertPayloads } = createSupabaseMock({
      update_check_results: { current_version: '1.0.0', latest_version: '2.0.0' },
    });
    createServerClientMock.mockReturnValue(supabase);
    getCatalogSourceMock.mockReturnValue({
      getAppNamePublisher: vi.fn(async () => ({ name: 'Mixed Installer App', publisher: 'Example' })),
      getVersionInstallerInfo: vi.fn(async () => ({
        installer_url: 'https://example.invalid/setup.exe',
        installer_sha256: 'a'.repeat(64),
        installer_type: 'nullsoft',
        silent_args: '/S',
        installers: [
          { Architecture: 'x64', InstallerType: 'nullsoft', InstallerUrl: 'https://example.invalid/setup.exe', InstallerSha256: 'a'.repeat(64) },
          { Architecture: 'x64', Scope: 'machine', InstallerType: 'wix', InstallerUrl: 'https://example.invalid/setup.msi', InstallerSha256: 'b'.repeat(64), InstallerSwitches: { InstallLocation: 'INSTALLDIR="<INSTALLPATH>"' } },
        ],
      })),
    });

    const response = await POST(makeRequest({
      winget_id: 'Example.MixedInstaller',
      tenant_id: 'tenant-1',
      policy_type: 'auto_update',
    }));

    expect(response.status).toBe(200);
    expect(insertPayloads).toHaveLength(1);
    const config = insertPayloads[0].deployment_config as Record<string, unknown>;
    expect(config.installerType).toBe('wix');
    expect(config.installCommand).toContain('/qn /norestart ALLUSERS=1');
    expect(config.installCommand).not.toMatch(/(^|\s)\/S(\s|$)/i);
  });

  it('reports the searched scope when a policy needs a catalog default', async () => {
    const { supabase } = createSupabaseMock({
      update_check_results: { current_version: '1.0.0', latest_version: '2.0.0' },
    });
    createServerClientMock.mockReturnValue(supabase);
    getCatalogSourceMock.mockReturnValue({
      getAppNamePublisher: async () => ({ name: 'GrokBot', publisher: 'xAI' }),
      getVersionInstallerInfo: async () => ({
        installer_url: 'https://example.com/setup.exe',
        installers: [{ Architecture: 'x64', Scope: 'machine' }],
      }),
    });
    const response = await POST(makeRequest({
      winget_id: 'xAI.GrokBot', tenant_id: 'tenant-1', policy_type: 'auto_update',
    }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe(
      'No installer for xAI.GrokBot 2.0.0 matches architecture x64 and user install scope.'
    );
  });

  it('returns 400 for auto_update with no prior deployment and not in catalog', async () => {
    const { supabase } = createSupabaseMock({
      update_check_results: { current_version: '1.0.0', latest_version: '2.0.0' },
      upload_history: null,
      user_settings: null,
      existing_policy: null,
    });
    createServerClientMock.mockReturnValue(supabase);
    // Catalog returns no app -> buildDefaultDeploymentConfig returns null
    getCatalogSourceMock.mockReturnValue({
      getAppForInstaller: getAppForInstallerMock,
      getAppNamePublisher: vi.fn(async () => null),
      getVersionInstallerInfo: vi.fn(async () => null),
    });

    const response = await POST(
      makeRequest({
        winget_id: 'Not.InCatalog',
        tenant_id: 'tenant-1',
        policy_type: 'auto_update',
      })
    );
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toContain('Auto-update requires');
  });

  it('creates an ignore policy with just the policy type', async () => {
    const { supabase, insertPayloads } = createSupabaseMock({
      existing_policy: null,
    });
    createServerClientMock.mockReturnValue(supabase);

    const response = await POST(
      makeRequest({
        winget_id: 'Microsoft.Edge',
        tenant_id: 'tenant-1',
        policy_type: 'ignore',
      })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(insertPayloads).toHaveLength(1);
    expect(insertPayloads[0].policy_type).toBe('ignore');
    expect(insertPayloads[0].pinned_version).toBeNull();
    expect(insertPayloads[0].deployment_config).toBeNull();
    expect(body.created).toBe(true);
  });

  it('creates a notify policy with just the policy type', async () => {
    const { supabase, insertPayloads } = createSupabaseMock({
      existing_policy: null,
    });
    createServerClientMock.mockReturnValue(supabase);

    const response = await POST(
      makeRequest({
        winget_id: 'Microsoft.Edge',
        tenant_id: 'tenant-1',
        policy_type: 'notify',
      })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(insertPayloads[0].policy_type).toBe('notify');
    expect(body.created).toBe(true);
  });
});
