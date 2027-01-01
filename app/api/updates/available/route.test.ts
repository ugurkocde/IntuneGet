import { NextRequest } from 'next/server';

const { parseAccessTokenMock, createServerClientMock, sqliteModeMock, databaseMock } = vi.hoisted(() => ({
  parseAccessTokenMock: vi.fn(),
  createServerClientMock: vi.fn(),
  sqliteModeMock: vi.fn(() => false),
  databaseMock: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ isSqliteMode: sqliteModeMock, getDatabase: databaseMock }));

vi.mock('@/lib/auth-utils', () => ({
  parseAccessToken: parseAccessTokenMock,
}));

vi.mock('@/lib/supabase', () => ({
  createServerClient: createServerClientMock,
  isSupabaseConfigured: () => true,
  isSupabaseServerConfigured: () => true,
}));

import { GET } from '@/app/api/updates/available/route';

function createAwaitableQuery(
  result: { data: unknown; error: unknown },
  operations: Array<{ method: string; args: unknown[] }>,
  pageCap = Infinity,
) {
  const query: Record<string, unknown> = {};

  let rows = Array.isArray(result.data) ? [...result.data] : null;
  let start = 0;
  let end: number | undefined;
  for (const method of ['select', 'eq', 'is', 'in', 'not', 'or', 'order', 'limit', 'range', 'abortSignal']) {
    query[method] = (...args: unknown[]) => {
      operations.push({ method, args });
      const [column, value] = args;
      const key = String(column);
      if (method === 'eq') rows = rows?.filter(row => row[key] === value) ?? null;
      if (method === 'is') rows = rows?.filter(row => (row[key] ?? null) === value) ?? null;
      if (method === 'in') rows = rows?.filter(row => (value as unknown[]).includes(row[key])) ?? null;
      if (method === 'not' && value === 'is') rows = rows?.filter(row => (row[key] ?? null) !== args[2]) ?? null;
      if (method === 'or' && key.startsWith('status.neq.cancelled,')) {
        rows = rows?.filter(row => row.status !== 'cancelled' || !key.includes(JSON.stringify(row.error_message))) ?? null;
      }
      if (method === 'order') {
        const direction = (value as { ascending?: boolean })?.ascending === false ? -1 : 1;
        rows?.sort((a, b) => direction * String(a[key]).localeCompare(String(b[key])));
      }
      if (method === 'limit') end = Number(column);
      if (method === 'range') {
        start = Number(column);
        end = Math.min(Number(value) + 1, start + pageCap);
      }
      if (method === 'abortSignal') (column as AbortSignal).throwIfAborted();
      return query;
    };
  }
  query.then = (resolve: (value: typeof result) => unknown) =>
    Promise.resolve({ ...result, data: rows?.slice(start, end) ?? result.data }).then(resolve);

  return query;
}

describe('GET /api/updates/available', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sqliteModeMock.mockReturnValue(false);
  });

  it('counts later pages, reads all policies and bounds package lists even with a reduced server cap', async () => {
    parseAccessTokenMock.mockResolvedValue({ userId: 'owner' });
    const updates = Array.from({ length: 42 }, (_, i) => ({
      id: String(i).padStart(2, '0'), user_id: 'owner', tenant_id: 'tenant', winget_id: 'App.' + i,
      intune_app_id: 'app-' + i, current_version: '1', latest_version: '2', is_critical: true,
    }));
    const data: Record<string, unknown[]> = {
      update_check_results: updates,
      app_update_policies: updates.map((row, i) => ({ ...row, policy_type: 'notify',
        last_auto_update_version: i === 41 ? null : '2' })),
      upload_history: updates.map(row => ({ ...row, intune_tenant_id: 'tenant' })),
    };
    const ops: Array<{ method: string; args: unknown[] }> = [];
    createServerClientMock.mockReturnValue({ from: (table: string) =>
      createAwaitableQuery({ data: data[table] ?? [], error: null }, ops, 3) });
    const result = await GET(new NextRequest('http://localhost/api/updates/available?tenant_id=tenant'));
    expect(await result.json()).toMatchObject({ count: 1, criticalCount: 1,
      updates: [{ id: '41', has_prior_deployment: true, policy: { id: '41' } }] });
    const lists = ops.filter(op => op.method === 'in' && op.args[0] === 'winget_id');
    expect(lists.length).toBeGreaterThanOrEqual(4);
    for (const { args } of lists) expect((args[1] as unknown[]).length).toBeLessThanOrEqual(40);
    expect(ops).toContainEqual({ method: 'range', args: [3, 502] });
  });

  it('19 hides a stale result for a removed app', async () => {
    parseAccessTokenMock.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-a' });
    const data: Record<string, unknown[]> = {
      update_check_results: [{ id: 'result', user_id: 'user-1', tenant_id: 'tenant-a', winget_id: 'Pkg', intune_app_id: 'app',
        current_version: '1', latest_version: '2', is_managed: true }],
      upload_history: [{ user_id: 'user-1', intune_tenant_id: 'tenant-a', winget_id: 'Pkg', intune_app_id: 'app', removed_at: 'today' }],
      app_update_policies: [],
    };
    createServerClientMock.mockReturnValue({ from: (table: string) => createAwaitableQuery({ data: data[table], error: null }, []) });
    const response = await GET(new NextRequest('http://localhost/api/updates/available?tenant_id=tenant-a'));
    expect(await response.json()).toMatchObject({ count: 0, updates: [] });
  });

  it('ignores removed targets across history pages when the active installer is held', async () => {
    parseAccessTokenMock.mockResolvedValue({ userId: 'owner' });
    const app = { user_id: 'owner', winget_id: 'Example.App' };
    const tables: Record<string, unknown[]> = {
      update_check_results: ['active', 'removed'].map(id => ({
        ...app, id, intune_app_id: id, tenant_id: 'tenant', current_version: '1', latest_version: '2',
      })),
      upload_history: [
        ...Array.from({ length: 1000 }, (_, i) => ({
          ...app, id: String(i).padStart(4, '0'), intune_tenant_id: 'tenant', intune_app_id: 'removed',
          removed_at: '2026-12-28', packaging_jobs: { architecture: 'x64', install_scope: 'user' },
        })),
        { ...app, id: '1000', intune_tenant_id: 'tenant', intune_app_id: 'active', removed_at: null,
          packaging_jobs: { architecture: 'x86', install_scope: 'machine' } },
      ],
      qa_package_blocks: [{ winget_id: app.winget_id, version: '2', architecture: 'x86',
        installer_sha256: 'A'.repeat(64), block_code: 'failed_managed_lifecycle' }],
    };
    const ops: Array<{ method: string; args: unknown[] }> = [];
    createServerClientMock.mockReturnValue({ from: (table: string) => createAwaitableQuery(
      { data: tables[table] ?? [], error: null }, table === 'upload_history' ? ops : []
    ) });
    const response = await GET(new NextRequest('http://localhost/api/updates/available?tenant_id=tenant'));
    expect(await response.json()).toMatchObject({ count: 1, updates: [
      { id: 'active', has_prior_deployment: true, hold: { reason: 'failed_test' } },
    ] });
    expect(ops).toContainEqual({ method: 'range', args: [1000, 1499] });
    expect(ops).toContainEqual({ method: 'select', args: [
      'winget_id, intune_tenant_id, intune_app_id, removed_at, packaging_jobs(package_config, architecture, install_scope)',
    ] });
  });

  it('returns 500 when upload history cannot be read', async () => {
    parseAccessTokenMock.mockResolvedValue({ userId: 'owner' });
    createServerClientMock.mockReturnValue({ from: (table: string) => createAwaitableQuery({
      data: table === 'update_check_results' ? [{ user_id: 'owner', winget_id: 'Example.App' }] : [],
      error: table === 'upload_history' ? { message: 'unavailable' } : null,
    }, []) });
    expect((await GET(new NextRequest('http://localhost/api/updates/available'))).status).toBe(500);
  });

  it('applies tenant filter to updates and policy lookup', async () => {
    parseAccessTokenMock.mockResolvedValue({
      userId: 'user-1',
      userEmail: 'user@example.com',
      tenantId: 'home-tenant',
      userName: 'User',
    });

    const updateOps: Array<{ method: string; args: unknown[] }> = [];
    const policyOps: Array<{ method: string; args: unknown[] }> = [];

    const updatesQuery = createAwaitableQuery(
      {
        data: [
          {
            id: 'upd-1',
            user_id: 'user-1',
            tenant_id: 'tenant-a',
            winget_id: 'Microsoft.Edge',
            intune_app_id: 'app-1',
            display_name: 'Edge',
            current_version: '1.0.0',
            latest_version: '1.1.0',
            is_critical: true,
            detected_at: '2026-02-01T00:00:00Z',
            notified_at: null,
            dismissed_at: null,
          },
        ],
        error: null,
      },
      updateOps
    );

    const policiesQuery = createAwaitableQuery(
      {
        data: [
          {
            id: 'pol-1',
            user_id: 'user-1',
            winget_id: 'Microsoft.Edge',
            tenant_id: 'tenant-a',
            policy_type: 'notify',
            is_enabled: true,
            pinned_version: null,
            last_auto_update_at: null,
            consecutive_failures: 0,
          },
        ],
        error: null,
      },
      policyOps
    );

    const uploadHistoryQuery = createAwaitableQuery(
      { data: [], error: null },
      []
    );

    createServerClientMock.mockReturnValue({
      from: (table: string) => {
        if (table === 'update_check_results') return updatesQuery;
        if (table === 'app_update_policies') return policiesQuery;
        if (table === 'upload_history') return uploadHistoryQuery;
        throw new Error(`Unexpected table: ${table}`);
      },
    });

    const request = new NextRequest(
      'http://localhost:3000/api/updates/available?tenant_id=tenant-a'
    );
    request.headers.set('Authorization', 'Bearer test-token');

    const response = await GET(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.count).toBe(1);
    expect(body.criticalCount).toBe(1);
    expect(body.updates[0].policy?.id).toBe('pol-1');

    expect(
      updateOps.some(
        (op) => op.method === 'eq' && op.args[0] === 'tenant_id' && op.args[1] === 'tenant-a'
      )
    ).toBe(true);
    expect(
      policyOps.some(
        (op) => op.method === 'eq' && op.args[0] === 'tenant_id' && op.args[1] === 'tenant-a'
      )
    ).toBe(true);
  });

  it('hides unmanaged updates by default and includes them on request', async () => {
    parseAccessTokenMock.mockResolvedValue({
      userId: 'user-1',
      userEmail: 'user@example.com',
      tenantId: 'home-tenant',
      userName: 'User',
    });

    const rows = [
      {
        id: 'upd-managed',
        user_id: 'user-1',
        tenant_id: 'tenant-a',
        winget_id: 'Microsoft.Edge',
        intune_app_id: 'app-1',
        display_name: 'Edge',
        current_version: '1.0.0',
        latest_version: '1.1.0',
        is_critical: false,
        is_managed: true,
        detected_at: '2026-02-01T00:00:00Z',
        notified_at: null,
        dismissed_at: null,
      },
      {
        id: 'upd-unmanaged',
        user_id: 'user-1',
        tenant_id: 'tenant-a',
        winget_id: 'VideoLAN.VLC',
        intune_app_id: 'app-2',
        display_name: 'VLC',
        current_version: '2.0.0',
        latest_version: '2.1.0',
        is_critical: false,
        is_managed: false,
        detected_at: '2026-02-01T00:00:00Z',
        notified_at: null,
        dismissed_at: null,
      },
    ];

    // Fresh awaitable queries per client call so two GETs don't share state.
    createServerClientMock.mockImplementation(() => ({
      from: (table: string) => {
        if (table === 'update_check_results')
          return createAwaitableQuery({ data: rows, error: null }, []);
        if (table === 'app_update_policies')
          return createAwaitableQuery({ data: [], error: null }, []);
        if (table === 'upload_history')
          return createAwaitableQuery({ data: [], error: null }, []);
        throw new Error(`Unexpected table: ${table}`);
      },
    }));

    // Default: unmanaged hidden
    const defaultReq = new NextRequest('http://localhost:3000/api/updates/available');
    defaultReq.headers.set('Authorization', 'Bearer test-token');
    const defaultBody = await (await GET(defaultReq)).json();
    expect(defaultBody.count).toBe(1);
    expect(defaultBody.updates[0].winget_id).toBe('Microsoft.Edge');
    expect(defaultBody.updates[0].is_managed).toBe(true);

    // include_unmanaged=true: both managed and unmanaged shown
    const allReq = new NextRequest(
      'http://localhost:3000/api/updates/available?include_unmanaged=true'
    );
    allReq.headers.set('Authorization', 'Bearer test-token');
    const allBody = await (await GET(allReq)).json();
    expect(allBody.count).toBe(2);
  });
});


describe('paused policy failure details', () => {
  const update = { id: 'fixture-update', user_id: 'fixture-owner', winget_id: 'Fixture.App', tenant_id: 'fixture-tenant', current_version: '1.0', latest_version: '1.1', is_managed: true };
  const paused = { id: 'fixture-policy', user_id: 'fixture-owner', winget_id: 'Fixture.App', tenant_id: 'fixture-tenant', policy_type: 'auto_update', is_enabled: false, consecutive_failures: 3 };
  const history = [
    { policy_id: 'fixture-policy', status: 'cancelled', error_message: 'Another request already started this update.', triggered_at: '2026-11-13T14:00:00Z' },
    { policy_id: 'fixture-policy', status: 'cancelled', error_message: 'Update source could not be verified before dispatch.', triggered_at: '2026-11-13T13:00:00Z' },
    { policy_id: 'fixture-policy', status: 'cancelled', error_message: 'Latest fixture failure', triggered_at: '2026-11-13T12:00:00Z' },
    { policy_id: 'fixture-policy', status: 'failed', error_message: 'Earlier fixture failure', triggered_at: '2026-11-13T11:00:00Z' },
  ];
  afterEach(() => sqliteModeMock.mockReturnValue(false));
  it('returns the latest failure using one bounded lookup of the owner paused policies', async () => {
    parseAccessTokenMock.mockResolvedValue({ userId: 'fixture-owner' });
    const historyOps: Array<{ method: string; args: unknown[] }> = [];
    const tables: string[] = [];
    createServerClientMock.mockReturnValue({ from: (table: string) => {
      tables.push(table);
      return createAwaitableQuery({ data: table === 'update_check_results' ? [update] : table === 'app_update_policies' ? [paused] : table === 'auto_update_history' ? history : [], error: null }, table === 'auto_update_history' ? historyOps : []);
    } });
    const response = await GET(new NextRequest('http://localhost/api/updates/available'));
    expect(response.status).toBe(200);
    const [item] = (await response.json()).updates;
    expect(item.policy.last_error).toBe('Latest fixture failure');
    expect(item).not.toHaveProperty('hold'); // 15 G: SQLite has no availability data.
    expect(tables.filter(t => t === 'auto_update_history')).toHaveLength(1);
    expect(historyOps).toContainEqual({ method: 'in', args: ['policy_id', ['fixture-policy']] });
    expect(historyOps).toContainEqual({ method: 'limit', args: [200] });
  });
  it('returns a recent failure for a paused self-hosted policy and scopes the history read to its owner', async () => {
    sqliteModeMock.mockReturnValue(true);
    parseAccessTokenMock.mockResolvedValue({ userId: 'fixture-owner' });
    const list = vi.fn().mockResolvedValue([{ ...history[0], status: 'completed', error_message: 'Ignore completed' }, ...history]);
    databaseMock.mockReturnValue({ updateCheckResults: { list: vi.fn().mockResolvedValue([update]) }, updatePolicies: { list: vi.fn().mockResolvedValue([paused]) }, autoUpdateHistory: { list } });
    const response = await GET(new NextRequest('http://localhost/api/updates/available?tenant_id=fixture-tenant'));
    expect(response.status).toBe(200);
    const [item] = (await response.json()).updates;
    expect(item.policy.last_error).toBe('Latest fixture failure');
    expect(item).not.toHaveProperty('hold'); // 15 G: SQLite has no availability data.
    expect(list).toHaveBeenCalledWith('fixture-owner', { tenantId: 'fixture-tenant', limit: 200, offset: 0 });
  });
  it('skips history for active policies and preserves updates when paused history is unavailable', async () => {
    sqliteModeMock.mockReturnValue(false);
    parseAccessTokenMock.mockResolvedValue({ userId: 'fixture-owner' });
    const historyRead = vi.fn();
    let enabled = true;
    createServerClientMock.mockReturnValue({ from: (table: string) => {
      if (table === 'auto_update_history') historyRead();
      return createAwaitableQuery({ data: table === 'update_check_results' ? [update] : table === 'app_update_policies' ? [{ ...paused, is_enabled: enabled, consecutive_failures: enabled ? 0 : 3 }] : [], error: table === 'auto_update_history' ? { message: 'fixture unavailable' } : null }, []);
    } });
    const request = () => new NextRequest('http://localhost/api/updates/available');
    const active = await GET(request());
    expect(active.status).toBe(200);
    expect((await active.json()).updates[0].policy.last_error).toBeNull();
    expect(historyRead).not.toHaveBeenCalled();
    enabled = false;
    const unavailable = await GET(request());
    expect(unavailable.status).toBe(200);
    const body = await unavailable.json();
    expect(body.count).toBe(1);
    expect(body.updates[0].policy.last_error).toBeNull();
  });

  it('preserves self-hosted updates when supplementary history throws', async () => {
    sqliteModeMock.mockReturnValue(true);
    parseAccessTokenMock.mockResolvedValue({ userId: 'fixture-owner' });
    databaseMock.mockReturnValue({ updateCheckResults: { list: vi.fn().mockResolvedValue([update]) }, updatePolicies: { list: vi.fn().mockResolvedValue([paused]) }, autoUpdateHistory: { list: vi.fn().mockRejectedValue(new Error('fixture history unavailable')) } });
    const response = await GET(new NextRequest('http://localhost/api/updates/available'));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.count).toBe(1);
    expect(body.updates[0].policy.last_error).toBeNull();
  });

});

vi.mock('@/lib/auto-update/trigger', () => ({
  getLatestInstallerInfo: async () => ({ ok: true, info: { latestVersion: '2', installerSha256: 'a'.repeat(64) } }),
}));
it.each([false, true])('7 B, 11 G returns all updates with exact evidence unless lookup fails (%s)', async fail => {
  sqliteModeMock.mockReturnValue(false);
  parseAccessTokenMock.mockResolvedValue({ userId: 'owner' });
  const tuple = { winget_id: 'Example.App', version: '2', architecture: 'x64', installer_sha256: 'A'.repeat(64) };
  const tables: Record<string, unknown[]> = {
    update_check_results: ['Example.App', 'Other.App'].map(winget_id => ({ id: winget_id, user_id: 'owner', winget_id, tenant_id: 'tenant',
      current_version: '1', latest_version: '2', is_managed: true })),
    qa_package_blocks: [{ ...tuple, block_code: 'failed_managed_lifecycle', detail: 'private' }],
    qa_package_results: [{ ...tuple, tested_version: '2', tested_at_utc: '2026-12-24T00:00:00Z' }],
  };
  createServerClientMock.mockReturnValue({ from: (table: string) => createAwaitableQuery({
    data: tables[table] ?? [], error: fail && table === 'qa_package_blocks' ? { message: 'private' } : null,
  }, []) });
  const body = await (await GET(new NextRequest('http://localhost/api/updates/available'))).json();
  expect(body.count).toBe(2);
  expect(body.updates[1].hold).toBeFalsy();
  if (fail) expect(body.updates[0].hold).toBeFalsy();
  else expect(body.updates[0].hold).toMatchObject({ reason: 'failed_test', latest_test_at: '2026-12-24T00:00:00Z' });
  expect(JSON.stringify(body)).not.toContain('private');
});
