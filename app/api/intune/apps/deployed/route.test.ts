import { NextRequest, NextResponse } from 'next/server';

const {
  parseAccessTokenMock,
  getServerClientOrNullMock,
  resolveTargetTenantIdMock,
} = vi.hoisted(() => ({
  parseAccessTokenMock: vi.fn(),
  getServerClientOrNullMock: vi.fn(),
  resolveTargetTenantIdMock: vi.fn(),
}));

vi.mock('@/lib/auth-utils', () => ({
  parseAccessToken: parseAccessTokenMock,
}));

vi.mock('@/lib/supabase', () => ({
  getServerClientOrNull: getServerClientOrNullMock,
}));

vi.mock('@/lib/msp/tenant-resolution', () => ({
  resolveTargetTenantId: resolveTargetTenantIdMock,
}));

import { sqliteDb, closeSqliteDb } from '@/lib/db/sqlite';

const packages = vi.hoisted(() => vi.fn());
vi.mock('@/lib/catalog', () => ({ getCatalogSource: () => ({ getPackagesByWingetIds: packages }) }));
vi.mock('@/lib/db', () => ({ getDatabase: () => sqliteDb, isSqliteMode: () => true }));

import { GET } from '@/app/api/intune/apps/deployed/route';

function createAwaitableUploadHistoryQuery(
  result: { data: unknown; error: unknown },
  operations: Array<{ method: string; args: unknown[] }>
) {
  const query: Record<string, unknown> = {};

  query.select = (...args: unknown[]) => {
    operations.push({ method: 'select', args });
    return query;
  };
  query.eq = (...args: unknown[]) => {
    operations.push({ method: 'eq', args });
    return query;
  };
  for (const method of ['order', 'limit', 'gt', 'is']) {
    query[method] = (...args: unknown[]) => {
      operations.push({ method, args });
      return query;
    };
  }
  let read = false;
  query.then = (resolve: (value: { data: unknown; error: unknown }) => unknown) =>
    Promise.resolve(read ? { data: [], error: null } : result).then(value => {
      read = true;
      return resolve(value);
    });

  return query;
}

describe('GET /api/intune/apps/deployed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns unique deployed winget IDs for authenticated user and tenant', async () => {
    parseAccessTokenMock.mockResolvedValue({
      userId: 'user-1',
      userEmail: 'user@example.com',
      tenantId: 'tenant-home',
      userName: 'User',
    });

    const operations: Array<{ method: string; args: unknown[] }> = [];
    const uploadHistoryQuery = createAwaitableUploadHistoryQuery(
      {
        data: [
          { id: '1', winget_id: 'Microsoft.Edge' },
          { id: '2', winget_id: 'Microsoft.Edge' },
          { id: '3', winget_id: 'Git.Git' },
        ],
        error: null,
      },
      operations
    );

    getServerClientOrNullMock.mockReturnValue({
      from: (table: string) => {
        if (table === 'upload_history') {
          return uploadHistoryQuery;
        }
        throw new Error(`Unexpected table: ${table}`);
      },
    });

    resolveTargetTenantIdMock.mockResolvedValue({
      tenantId: 'tenant-home',
      errorResponse: null,
    });

    const request = new NextRequest('http://localhost:3000/api/intune/apps/deployed');
    request.headers.set('Authorization', 'Bearer test-token');

    const response = await GET(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.deployedWingetIds).toEqual(['Microsoft.Edge', 'Git.Git']);
    expect(body.count).toBe(2);
    expect(
      operations.some(
        (op) => op.method === 'eq' && op.args[0] === 'user_id' && op.args[1] === 'user-1'
      )
    ).toBe(true);
    expect(
      operations.some(
        (op) => op.method === 'eq' && op.args[0] === 'intune_tenant_id' && op.args[1] === 'tenant-home'
      )
    ).toBe(true);
  });

  it('applies tenant override via X-MSP-Tenant-Id', async () => {
    parseAccessTokenMock.mockResolvedValue({
      userId: 'user-1',
      userEmail: 'user@example.com',
      tenantId: 'tenant-home',
      userName: 'User',
    });

    const uploadHistoryQuery = createAwaitableUploadHistoryQuery(
      { data: [], error: null },
      []
    );

    getServerClientOrNullMock.mockReturnValue({
      from: () => uploadHistoryQuery,
    });

    resolveTargetTenantIdMock.mockResolvedValue({
      tenantId: 'tenant-managed',
      errorResponse: null,
    });

    const request = new NextRequest('http://localhost:3000/api/intune/apps/deployed');
    request.headers.set('Authorization', 'Bearer test-token');
    request.headers.set('X-MSP-Tenant-Id', 'tenant-managed');

    const response = await GET(request);

    expect(response.status).toBe(200);
    expect(resolveTargetTenantIdMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        tokenTenantId: 'tenant-home',
        requestedTenantId: 'tenant-managed',
      })
    );
  });

  it('returns 401 without valid auth', async () => {
    parseAccessTokenMock.mockResolvedValue(null);

    const request = new NextRequest('http://localhost:3000/api/intune/apps/deployed');

    const response = await GET(request);
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body.error).toBe('Authentication required');
  });

  it('returns resolver-provided 403 response for unauthorized tenant access', async () => {
    parseAccessTokenMock.mockResolvedValue({
      userId: 'user-1',
      userEmail: 'user@example.com',
      tenantId: 'tenant-home',
      userName: 'User',
    });

    getServerClientOrNullMock.mockReturnValue({
      from: vi.fn(),
    });

    resolveTargetTenantIdMock.mockResolvedValue({
      tenantId: 'tenant-home',
      errorResponse: NextResponse.json(
        { error: 'Not authorized to access other tenants' },
        { status: 403 }
      ),
    });

    const request = new NextRequest('http://localhost:3000/api/intune/apps/deployed');
    request.headers.set('Authorization', 'Bearer test-token');
    request.headers.set('X-MSP-Tenant-Id', 'tenant-blocked');

    const response = await GET(request);
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body.error).toBe('Not authorized to access other tenants');
  });

  it('handles empty deployment history', async () => {
    parseAccessTokenMock.mockResolvedValue({
      userId: 'user-1',
      userEmail: 'user@example.com',
      tenantId: 'tenant-home',
      userName: 'User',
    });

    const uploadHistoryQuery = createAwaitableUploadHistoryQuery(
      { data: [], error: null },
      []
    );

    getServerClientOrNullMock.mockReturnValue({
      from: () => uploadHistoryQuery,
    });

    resolveTargetTenantIdMock.mockResolvedValue({
      tenantId: 'tenant-home',
      errorResponse: null,
    });

    const request = new NextRequest('http://localhost:3000/api/intune/apps/deployed');
    request.headers.set('Authorization', 'Bearer test-token');

    const response = await GET(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.deployedWingetIds).toEqual([]);
    expect(body.count).toBe(0);
  });
});

describe('personal catalog', () => {
  const request = (query = '') => GET(new NextRequest('http://localhost/api/intune/apps/deployed' + query));
  const row = (id: number, winget_id = 'Recent') => ({ id: String(id).padStart(6, '0'), winget_id });
  function hosted(...pages: (object[] | Error)[]) {
    const operations: Array<{ method: string; args: unknown[] }> = [];
    getServerClientOrNullMock.mockReturnValue({
      from: () => {
        const page = pages.shift() ?? [];
        return createAwaitableUploadHistoryQuery(page instanceof Error
          ? { data: null, error: page } : { data: page, error: null }, operations);
      },
    });
    return operations;
  }
  beforeEach(() => {
    parseAccessTokenMock.mockResolvedValue({ userId: 'me', tenantId: 'home' });
    resolveTargetTenantIdMock.mockResolvedValue({ tenantId: 'chosen' });
    packages.mockReset();
  });

  it('B1 reads beyond 1000 records', async () => {
    const ops = hosted(Array.from({ length: 1000 }, (_, i) => row(i)), [row(1000, 'Older')]);
    expect(await (await request()).json()).toEqual({ deployedWingetIds: ['Recent', 'Older'], count: 2 });
    expect(ops).toContainEqual({ method: 'gt', args: ['id', '000999'] });
    for (const args of [['user_id', 'me'], ['intune_tenant_id', 'chosen']]) {
      expect(ops.filter(op => op.method === 'eq' && op.args.join() === args.join())).toHaveLength(3);
    }
  });

  it('B2 continues past short pages until empty', async () => {
    hosted([row(1)], [row(2)], [row(3, 'Last')]);
    expect((await (await request()).json()).deployedWingetIds).toContain('Last');
  });

  it.each([new Error('private'), [row(1)]])('B3 rejects failed or stalled paging (%j)', async failure => {
    hosted([row(1)], failure);
    expect((await request()).status).toBe(500);
  });

  it('B4 reads older SQLite history, including legacy rows, only for this account and tenant', async () => {
    getServerClientOrNullMock.mockReturnValue(null);
    vi.stubEnv('DATABASE_PATH', ':memory:');
    try {
      const add = (winget_id: string, intune_tenant_id: string | null, user_id = 'me') =>
        sqliteDb.uploadHistory.create({ user_id, winget_id, intune_tenant_id,
          version: '1', display_name: winget_id, intune_app_id: crypto.randomUUID(),
          deployed_at: winget_id === 'Older' ? '2020-01-01' : '2026-01-01' });
      await add('Older', 'home');
      await add('Legacy', null);
      await add('Hidden', 'other');
      await add('Colleague', 'home', 'other');
      for (let i = 0; i < 55; i++) await add('Recent', 'home');
      expect(await sqliteDb.uploadHistory.getByUserId('me')).toHaveLength(50);
      expect((await (await request()).json()).deployedWingetIds.sort()).toEqual(['Legacy', 'Older', 'Recent']);
    } finally {
      closeSqliteDb();
      vi.unstubAllEnvs();
    }
  });

  it('B5 counts distinct missing ids including custom apps', async () => {
    hosted([row(1), row(2, 'Custom.One'), row(3, 'Custom.One')]);
    packages.mockResolvedValue([{ id: 'Recent' }]);
    expect(await (await request('?include=packages')).json()).toEqual({
      deployedWingetIds: ['Recent', 'Custom.One'], count: 2, packages: [{ id: 'Recent' }], notInCatalog: 1,
    });
  });

  it('B7 returns a generic error if catalog lookup fails', async () => {
    hosted([row(1)]);
    packages.mockRejectedValue(new Error('private database text'));
    const res = await request('?include=packages');
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('private');
  });

  it('G8 preserves both default and tenant response shapes without catalog reads', async () => {
    const ops = hosted([row(1)]);
    expect(await (await request()).json()).toEqual({ deployedWingetIds: ['Recent'], count: 1 });
    expect(ops).toContainEqual({ method: 'eq', args: ['user_id', 'me'] });
    expect(ops).toContainEqual({ method: 'eq', args: ['intune_tenant_id', 'chosen'] });
    hosted([{ winget_id: 'Other', user_email: 'other@example.org' }]);
    expect(await (await request('?scope=tenant&include=packages')).json()).toEqual({
      deployedWingetIds: ['Other'], count: 1, scope: 'tenant',
      tenantDeployments: [{ wingetId: 'Other', deployedBy: 'other@example.org' }],
    });
    expect(packages).not.toHaveBeenCalled();
  });
});
