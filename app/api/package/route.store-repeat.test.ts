import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { STORE_ID_MISMATCH_MESSAGE, STORE_REPEAT_BLOCKED_MESSAGE, storeJobBlocksRepeat } from '@/lib/store-deploy-recovery';

const state = vi.hoisted(() => ({ tenantId: 'tenant-1', supabaseConfigured: false }));
const mocks = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  acquireGraphToken: vi.fn(),
  addAppToEspProfile: vi.fn(),
  resolveTargetTenantId: vi.fn(),
  checkStoredConsent: vi.fn(),
  verifyTenantConsent: vi.fn(),
  createServerClient: vi.fn(),
}));

vi.mock('@/lib/auth-utils', () => ({
  parseAccessToken: async () => ({ userId: 'user-1', tenantId: state.tenantId, userEmail: 'admin@contoso-fixture.example', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] }),
}));
vi.mock('@/lib/msp/tenant-resolution', () => ({ resolveTargetTenantId: mocks.resolveTargetTenantId }));
vi.mock('@/lib/msp/consent-cache', () => ({ checkStoredConsent: mocks.checkStoredConsent }));
vi.mock('@/lib/msp/consent-verification', () => ({ verifyTenantConsent: mocks.verifyTenantConsent }));
vi.mock('@/lib/intune-approval-guard', () => ({ findPendingApprovalBlocks: async () => [] }));
vi.mock('@/lib/graph-token', () => ({ acquireGraphToken: mocks.acquireGraphToken }));
vi.mock('@/lib/esp-api', () => ({ addAppToEspProfile: mocks.addAppToEspProfile }));
vi.mock('@/lib/intune-icon', () => ({ fetchIconAsBase64: async () => undefined }));
vi.mock('@/lib/db', () => ({ getDatabase: mocks.getDatabase, isSqliteMode: () => false }));
vi.mock('@/lib/supabase', () => ({
  createServerClient: mocks.createServerClient,
  isSupabaseServerConfigured: () => state.supabaseConfigured,
  getServerClientOrNull: () => null,
}));

import { POST } from './route';

const STORE_ID = '9NZVDKPMR9RD';
const TENANT_GUID = '11111111-2222-3333-4444-555555555555';
const GRAPH_BODY = `tenant ${TENANT_GUID} request-id=private-fixture admin@contoso-fixture.example`;

function storeItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'store-1', addedAt: '2026-12-11T00:00:00Z', appSource: 'store', wingetId: STORE_ID,
    packageIdentifier: STORE_ID, displayName: 'Mozilla Firefox', publisher: 'Mozilla',
    version: 'latest', installExperience: 'user', ...overrides,
  };
}

const post = (items: unknown[]) => POST(new NextRequest('https://fixture.invalid/api/package', {
  method: 'POST',
  headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
  body: JSON.stringify({ items }),
}));

const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status });

type Row = Record<string, unknown>;

describe('POST /api/package Store repeat guard (#2245)', () => {
  const graphFetch = vi.fn();
  let rows: Row[];
  let created: Row[];

  /** Graph behaviour per step: create succeeds or is rejected, then assign succeeds or fails. */
  function graph(create: 'ok' | 'forbidden', assign: 'ok' | 'fail' = 'ok') {
    graphFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
      const target = String(url);
      if (target.endsWith('/deviceAppManagement/mobileApps') && init?.method === 'POST') {
        return create === 'ok' ? json({ id: 'app-1' }, 201) : json({ error: { message: GRAPH_BODY } }, 403);
      }
      if (target.includes('publishingState')) return json({ publishingState: 'published' }, 200);
      return assign === 'ok' ? new Response(null, { status: 204 }) : json({ error: { message: GRAPH_BODY } }, 500);
    });
  }

  const withAssignment = (overrides: Record<string, unknown> = {}) =>
    storeItem({ assignments: [{ type: 'allDevices', intent: 'required' }], ...overrides });

  beforeEach(() => {
    vi.clearAllMocks();
    state.tenantId = 'tenant-1';
    state.supabaseConfigured = false;
    mocks.resolveTargetTenantId.mockImplementation(async () => ({ tenantId: state.tenantId, errorResponse: null }));
    mocks.checkStoredConsent.mockResolvedValue(true);
    mocks.verifyTenantConsent.mockResolvedValue({ verified: true });
    rows = [];
    created = [];
    mocks.getDatabase.mockReturnValue({
      jobs: {
        create: async (data: Row) => {
          const row = { ...data, created_at: new Date().toISOString(), archived_at: null };
          rows.push(row);
          created.push(row);
          return row;
        },
        update: async (id: string, fields: Row) => {
          Object.assign(rows.find(row => row.id === id)!, fields);
          return {};
        },
        // Same contract as the adapters: this exact tenant and Store app id, archived rows skipped, limit 1.
        getUnresolvedStoreJob: async (tenantId: string, wingetId: string) =>
          rows.find(row => row.tenant_id === tenantId && row.winget_id === wingetId && row.app_source === 'store'
            && !row.archived_at && storeJobBlocksRepeat(row)) ?? null,
      },
      uploadHistory: { create: async () => ({}) },
    });
    mocks.acquireGraphToken.mockResolvedValue({ accessToken: 'graph-token' });
    mocks.addAppToEspProfile.mockResolvedValue({ alreadyAdded: false });
    graphFetch.mockReset();
    vi.stubGlobal('fetch', graphFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses the deployed job id for Store upload history', async () => {
    graph('ok');
    const history = vi.spyOn(mocks.getDatabase().uploadHistory, 'create');
    expect((await post([storeItem()])).status).toBe(200);
    expect(created[0].status).toBe('deployed');
    expect(history).toHaveBeenCalledWith(expect.objectContaining({
      id: created[0].id, packaging_job_id: created[0].id,
    }));
  });

  it.each(['23505', '08006'])('keeps a successful deployment repeatable after history error %s', async code => {
    graph('ok');
    const history = vi.spyOn(mocks.getDatabase().uploadHistory, 'create')
      .mockRejectedValueOnce({ code, message: 'private' });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = await (await post([storeItem()])).json();
    expect(created[0].status).toBe('deployed');
    expect(first.success).toBe(true);
    expect(history).toHaveBeenCalledOnce();
    expect(log.mock.calls).toEqual([['Store deployment', 'UPLOAD_HISTORY_WRITE_FAILED']]);
    expect((await post([storeItem()])).status).toBe(200);
    expect(created[1].status).toBe('deployed');
  });

  it('refuses with a retryable 503 before anything is created when the repeat check fails', async () => {
    graph('ok');
    const db = mocks.getDatabase();
    db.jobs.getUnresolvedStoreJob = async () => { throw Object.assign(new Error(`lookup failed for ${TENANT_GUID}`), { details: GRAPH_BODY }); };
    const spies = (['error', 'warn', 'info', 'log'] as const).map(level => vi.spyOn(console, level).mockImplementation(() => {}));
    const response = await post([withAssignment()]);
    const output = spies.flatMap(spy => spy.mock.calls.map(call => call.map(String).join(' '))).join('\n');
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'STORE_REPEAT_CHECK_UNAVAILABLE', retryable: true });
    expect(created).toHaveLength(0);
    expect(graphFetch).not.toHaveBeenCalled();
    expect(output).not.toContain(TENANT_GUID);
    expect(output).not.toContain('contoso-fixture');
  });

  it('refuses a repeat for the same tenant and app after a post-create failure', async () => {
    graph('ok', 'fail');
    const first = await (await post([withAssignment()])).json();
    expect(first.errors[0]).toMatchObject({ code: 'STORE_APP_ASSIGN_FAILED' });
    const earlierJobId = first.errors[0].jobId;
    const graphCallsBefore = graphFetch.mock.calls.length;

    const response = await post([withAssignment({ id: 'store-2' })]);
    const body = await response.json();
    expect(response.status).toBe(409);
    expect(body).toMatchObject({
      code: 'STORE_REPEAT_BLOCKED', message: STORE_REPEAT_BLOCKED_MESSAGE, jobId: earlierJobId,
      package: { wingetId: STORE_ID }, retryable: false,
    });
    // Nothing was written or sent for the refused request.
    expect(created).toHaveLength(1);
    expect(graphFetch.mock.calls.length).toBe(graphCallsBefore);
  });

  it('refuses even when the caller sends forceCreate', async () => {
    graph('ok', 'fail');
    await post([withAssignment()]);
    const response = await POST(new NextRequest('https://fixture.invalid/api/package', {
      method: 'POST',
      headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [withAssignment({ id: 'store-2' })], forceCreate: true }),
    }));
    expect(response.status).toBe(409);
  });

  it('strips start over from Store jobs', async () => {
    graph('ok');
    expect((await post([storeItem({ startOver: true })])).status).toBe(200);
    expect(created[0].package_config).not.toHaveProperty('startOver');
  });

  it('allows the same Store app for a different tenant', async () => {
    graph('ok', 'fail');
    await post([withAssignment()]);
    state.tenantId = 'tenant-2';
    graph('ok', 'ok');
    const response = await post([withAssignment({ id: 'store-2' })]);
    expect(response.status).toBe(200);
    expect(created).toHaveLength(2);
    expect(created[1].tenant_id).toBe('tenant-2');
    expect((await response.json()).jobs[0]).toMatchObject({ status: 'deployed', tenant_id: 'tenant-2' });
  });

  it('allows a retry after a failure that happened before any Intune write', async () => {
    graph('forbidden');
    const first = await (await post([storeItem()])).json();
    expect(first.errors[0]).toMatchObject({ code: 'STORE_APP_CREATE_FAILED' });
    expect(rows[0]).toMatchObject({ status: 'failed', error_category: 'permission' });

    graph('ok');
    const response = await post([storeItem({ id: 'store-2' })]);
    expect(response.status).toBe(200);
    expect(created).toHaveLength(2);
    expect((await response.json()).jobs[0]).toMatchObject({ status: 'deployed' });
  });

  it('allows a retry after a token failure, which records no job', async () => {
    mocks.acquireGraphToken.mockRejectedValueOnce(new Error('no token'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await post([storeItem()]);
    expect(created).toHaveLength(0);
    graph('ok');
    expect((await post([storeItem()])).status).toBe(200);
  });

  it('blocks while an earlier job for the same tenant and app is still in progress', async () => {
    rows.push({ id: 'running-job', tenant_id: 'tenant-1', winget_id: STORE_ID, app_source: 'store', status: 'uploading', archived_at: null });
    graph('ok');
    const response = await post([storeItem()]);
    expect(response.status).toBe(409);
    expect((await response.json()).jobId).toBe('running-job');
    expect(graphFetch).not.toHaveBeenCalled();
  });

  describe('block window', () => {
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
    const earlier = (fields: Row) => rows.push({ id: 'earlier-job', tenant_id: 'tenant-1', winget_id: STORE_ID, app_source: 'store',
      status: 'failed', error_code: 'STORE_DEPLOY_OUTCOME_UNKNOWN', error_category: 'intune_api', archived_at: null, ...fields });

    it('still blocks a job inside the window', async () => {
      earlier({ created_at: hoursAgo(23) });
      graph('ok');
      const response = await post([storeItem()]);
      expect(response.status).toBe(409);
      expect((await response.json()).jobId).toBe('earlier-job');
    });

    it('no longer blocks the same job once it is older than the window, even if nobody dismissed it', async () => {
      earlier({ created_at: hoursAgo(25) });
      graph('ok');
      const response = await post([storeItem()]);
      expect(response.status).toBe(200);
      expect(created).toHaveLength(1);
    });

    it('never lets another tenant be affected by a job inside the window', async () => {
      earlier({ created_at: hoursAgo(1), tenant_id: 'tenant-2' });
      graph('ok');
      expect((await post([storeItem()])).status).toBe(200);
    });
  });

  it('allows the deployment again once the earlier job is dismissed', async () => {
    rows.push({ id: 'old-job', tenant_id: 'tenant-1', winget_id: STORE_ID, app_source: 'store', status: 'failed',
      error_code: 'STORE_APP_ASSIGN_FAILED', error_category: 'intune_api', archived_at: '2026-12-10T00:00:00Z' });
    graph('ok');
    expect((await post([storeItem()])).status).toBe(200);
  });

  describe('one canonical Store id', () => {
    const graphPostBodies = () => graphFetch.mock.calls
      .filter(([, init]) => init?.method === 'POST' && init?.body)
      .map(([, init]) => JSON.parse(String(init.body)));

    it.each([
      ['wingetId differs from packageIdentifier', { wingetId: '9OTHERAPP000' }],
      ['packageIdentifier differs from wingetId', { packageIdentifier: '9OTHERAPP000' }],
      ['packageIdentifier is missing', { packageIdentifier: undefined }],
      ['wingetId is blank', { wingetId: '  ' }],
    ])('rejects with 400, no job write and no Graph call when %s', async (_name, overrides) => {
      graph('ok');
      const response = await post([storeItem(overrides)]);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'Invalid Microsoft Store app', message: STORE_ID_MISMATCH_MESSAGE });
      expect(created).toHaveLength(0);
      expect(graphFetch).not.toHaveBeenCalled();
    });

    it.each([
      ['wingetId differs from packageIdentifier', { wingetId: '9OTHERAPP000' }],
      ['wingetId is blank', { wingetId: '  ' }],
      ['the id is not alphanumeric', { wingetId: '9NZ%', packageIdentifier: '9NZ%' }],
    ])('reads no tenant, consent or database state before refusing: %s', async (_name, overrides) => {
      state.supabaseConfigured = true;
      graph('ok');
      const response = await post([storeItem(overrides)]);
      expect(response.status).toBe(400);
      expect(mocks.resolveTargetTenantId).not.toHaveBeenCalled();
      expect(mocks.createServerClient).not.toHaveBeenCalled();
      expect(mocks.checkStoredConsent).not.toHaveBeenCalled();
      expect(mocks.verifyTenantConsent).not.toHaveBeenCalled();
      expect(mocks.getDatabase).not.toHaveBeenCalled();
    });

    it('cannot dodge the guard for one app by submitting a different wingetId', async () => {
      rows.push({ id: 'running-job', tenant_id: 'tenant-1', winget_id: STORE_ID, app_source: 'store', status: 'uploading', archived_at: null });
      graph('ok');
      // Before the fix the guard looked up the other id and Graph created STORE_ID again.
      const response = await post([storeItem({ wingetId: '9OTHERAPP000' })]);
      expect(response.status).toBe(400);
      expect(created).toHaveLength(0);
      expect(graphFetch).not.toHaveBeenCalled();
    });

    it('uses the normalized id for the guard lookup, the job record and the Graph payload', async () => {
      graph('ok');
      const response = await post([storeItem({ wingetId: ` ${STORE_ID.toLowerCase()} ` })]);
      expect(response.status).toBe(200);
      expect(created[0]).toMatchObject({ winget_id: STORE_ID });
      expect((created[0].package_config as Row)).toMatchObject({ wingetId: STORE_ID, packageIdentifier: STORE_ID });
      expect(graphPostBodies()[0]).toMatchObject({ packageIdentifier: STORE_ID });
      // The same normalized id now hits the guard for the earlier unresolved job.
      rows[0].status = 'uploading';
      const repeat = await post([storeItem({ id: 'store-2', wingetId: STORE_ID.toLowerCase() })]);
      expect(repeat.status).toBe(409);
    });
  });

  describe('log redaction', () => {
    function spyLogs() {
      const spies = (['error', 'warn', 'info', 'log', 'debug'] as const).map(level => vi.spyOn(console, level).mockImplementation(() => {}));
      const lines = () => spies.flatMap(spy => spy.mock.calls.map(call => call.map(String).join(' ')));
      return Object.assign(() => lines().join('\n'), { lines });
    }

    it('logs exactly one line with only the Store app id and status after a success', async () => {
      const logs = spyLogs();
      graph('ok');
      const response = await post([withAssignment()]);
      expect(response.status).toBe(200);
      expect(logs.lines()).toEqual([`[Package] Store deploy succeeded for ${STORE_ID} (status: 200)`]);
    });

    it('logs exactly one line with only status, code and Store app id after a failure', async () => {
      const logs = spyLogs();
      graph('ok', 'fail');
      const response = await post([withAssignment()]);
      expect((await response.json()).errors[0]).toMatchObject({ code: 'STORE_APP_ASSIGN_FAILED' });
      expect(logs.lines()).toEqual([`[Package] Store deploy failed for ${STORE_ID} (code: STORE_APP_ASSIGN_FAILED, status: 500)`]);
    });
    const expectClean = (output: string) => {
      expect(output).not.toContain(TENANT_GUID);
      expect(output).not.toContain('private-fixture');
      expect(output).not.toContain('contoso-fixture');
      expect(output).not.toContain('graph-token');
    };

    it('logs only status, code and Store app id when create and assign fail', async () => {
      const logs = spyLogs();
      graph('forbidden');
      await post([storeItem()]);
      state.tenantId = TENANT_GUID;
      graph('ok', 'fail');
      await post([withAssignment()]);
      const output = logs();
      expectClean(output);
      expect(output).toContain(STORE_ID);
      expect(output).toContain('STORE_APP_CREATE_FAILED');
      expect(output).toContain('STORE_APP_ASSIGN_FAILED');
      expect(output).toMatch(/status: 403/);
      expect(output).toMatch(/status: 500/);
    });

    it('never logs the exception from a failed ESP profile step', async () => {
      const logs = spyLogs();
      graph('ok');
      mocks.addAppToEspProfile.mockRejectedValue(new Error(`Graph 403: ${GRAPH_BODY}`));
      const response = await post([storeItem({ espProfiles: [{ id: 'esp-1', displayName: 'Default ESP' }] })]);
      expect((await response.json()).jobs[0]).toMatchObject({ status: 'deployed' });
      const output = logs();
      expectClean(output);
      expect(output).toContain(STORE_ID);
    });

    it('never logs a network error raised while polling the publishing state', async () => {
      vi.useFakeTimers();
      try {
        const logs = spyLogs();
        graphFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
          if (String(url).endsWith('/deviceAppManagement/mobileApps') && init?.method === 'POST') return json({ id: 'app-1' }, 201);
          if (String(url).includes('publishingState')) throw new Error(`connect failed for ${GRAPH_BODY}`);
          return new Response(null, { status: 204 });
        });
        const pending = post([withAssignment()]);
        await vi.advanceTimersByTimeAsync(220_000);
        await pending;
        const output = logs();
        expectClean(output);
        expect(output).toContain(STORE_ID);
      } finally {
        vi.useRealTimers();
      }
    });

    it('never logs the token failure text or tenant id', async () => {
      const logs = spyLogs();
      mocks.acquireGraphToken.mockRejectedValue(new Error(`AADSTS7000215 ${GRAPH_BODY}`));
      await post([storeItem()]);
      const output = logs();
      expectClean(output);
      expect(output).not.toContain('AADSTS');
      expect(output).toContain(STORE_ID);
    });

    it('logs no tenant, user or job detail when a repeat is refused', async () => {
      state.tenantId = TENANT_GUID;
      rows.push({ id: 'running-job', tenant_id: TENANT_GUID, winget_id: STORE_ID, app_source: 'store', status: 'uploading', archived_at: null });
      const logs = spyLogs();
      const response = await post([storeItem()]);
      expect(response.status).toBe(409);
      const output = logs();
      expectClean(output);
      expect(output).not.toContain('running-job');
      expect(output).toContain(STORE_ID);
      expect(output).toContain('STORE_REPEAT_BLOCKED');
    });
  });
});
