import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(), client: vi.fn(), history: vi.fn(), entry: vi.fn(),
}));
vi.mock('@/lib/auth/parse-token', () => ({ getAuthFromRequest: mocks.auth }));
vi.mock('@/lib/supabase', () => ({ createServerClient: mocks.client }));
vi.mock('@/lib/sccm/history-logger', () => ({
  logMigrationHistoryAsync: mocks.history, createAppEntry: mocks.entry,
  createSuccessEntry: vi.fn(),
}));
vi.mock('@/lib/matching/sccm-matcher', () => ({ matchSccmApp: vi.fn() }));
import { GET, PATCH, POST } from './route';

function fixture(found = true) {
  const app = { id: 'app-1', migration_id: 'migration-1', display_name: 'Synthetic App',
    match_status: 'matched', matched_winget_id: 'Synthetic.App' };
  const lookup = { select: vi.fn(), eq: vi.fn(), single: vi.fn() };
  lookup.select.mockReturnValue(lookup); lookup.eq.mockReturnValue(lookup);
  lookup.single.mockResolvedValue({ data: found ? app : null, error: null });
  const write = { update: vi.fn(), eq: vi.fn(), select: vi.fn(), single: vi.fn() };
  write.update.mockReturnValue(write); write.eq.mockReturnValue(write); write.select.mockReturnValue(write);
  write.single.mockImplementation(async () => ({ data: { ...app, ...write.update.mock.calls[0][0] }, error: null }));
  const from = vi.fn().mockReturnValueOnce(lookup).mockReturnValue(write);
  mocks.client.mockReturnValue({ from });
  return { lookup, write, from };
}
function request(body: object) {
  return new NextRequest('https://example.test/api/sccm/match', {
    method: 'PATCH', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
  });
}

describe('SCCM exclusion requests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-1', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] });
  });
  it.each([
    ['POST', false], ['POST', true], ['GET', false], ['GET', true], ['PATCH', false], ['PATCH', true],
  ] as const)('sanitizes %s query errors (rejected %s)', async (method, reject) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const error = { code: '42501', message: 'private@example.test', details: 'private tenant', hint: 'private hint' };
      const { write, from } = fixture();
      const result = async () => {
        if (reject) throw error;
        return { data: null, error };
      };
      write.single.mockImplementation(result);
      const chain = () => query;
      const query = { select: chain, eq: chain, order: chain, range: chain,
        then: (resolve: () => void, fail: () => void) => result().then(resolve, fail) };
      if (method === 'POST') from.mockReturnValueOnce(write).mockReturnValue(query);
      if (method === 'GET') mocks.client.mockReturnValue({ from: () => query });
      const response = method === 'POST' ? await POST(request({ migrationId: 'migration-1' }))
        : method === 'PATCH' ? await PATCH(request({ appId: 'app-1', action: 'exclude' }))
        : await GET(new NextRequest('https://example.test/api/sccm/match?migrationId=migration-1'));
      expect(response.status).toBe(500);
      expect(log.mock.calls).toEqual([[expect.any(String), 'database error (code: 42501)']]);
    } finally {
      log.mockRestore();
    }
  });

  it.each([{ action: 'exclude' }, { matchStatus: 'excluded' }])(
    'excludes the owned app and records exclusion history for %j', async body => {
      const f = fixture();
      const response = await PATCH(request({ appId: 'app-1', ...body }));
      expect(response.status).toBe(200);
      expect((await response.json()).app.match_status).toBe('excluded');
      expect(f.lookup.eq).toHaveBeenCalledWith('tenant_id', 'tenant-1');
      expect(f.write.update).toHaveBeenCalledWith(expect.objectContaining({ match_status: 'excluded' }));
      expect(mocks.entry.mock.calls[0][3]).toBe('app_excluded');
    },
  );
  it('keeps manual linking behavior', async () => {
    const f = fixture();
    const response = await PATCH(request({ appId: 'app-1', action: 'link', wingetPackageId: 'Synthetic.Other' }));
    expect(response.status).toBe(200);
    expect(f.write.update).toHaveBeenCalledWith(expect.objectContaining({ match_status: 'matched', matched_winget_id: 'Synthetic.Other' }));
    expect(mocks.entry.mock.calls[0][3]).toBe('app_matched_manual');
  });
  it('does not write when the tenant lookup does not find the app', async () => {
    const f = fixture(false);
    expect((await PATCH(request({ appId: 'app-1', action: 'exclude' }))).status).toBe(404);
    expect(f.write.update).not.toHaveBeenCalled();
  });
});

describe('SCCM application sorting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({ userId: 'user-1', tenantId: 'tenant-1', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] });
  });
  it.each([
    ['name', 'asc', [['display_name', { ascending: true }]]],
    ['name', 'desc', [['display_name', { ascending: false }]]],
    ['status', 'desc', [['match_status', { ascending: false }], ['display_name', { ascending: true }]]],
    ['confidence', 'asc', [['match_confidence', { ascending: true }], ['display_name', { ascending: true }]]],
    ['deployments', 'asc', [['deployment_count', { ascending: true }], ['display_name', { ascending: true }]]],
    ['toString', 'desc', [['deployment_count', { ascending: false }], ['display_name', { ascending: true }]]],
    ['display_name.desc', 'asc', [['deployment_count', { ascending: false }], ['display_name', { ascending: true }]]],
    ['', '', [['deployment_count', { ascending: false }], ['display_name', { ascending: true }]]],
  ])('honors the requested %s %s order without accepting arbitrary columns', async (sortBy, sortDir, expected) => {
    const query = {
      select: vi.fn(), eq: vi.fn(), order: vi.fn(), range: vi.fn(),
      then: (resolve: (result: { data: unknown[]; count: number; error: null }) => unknown) =>
        Promise.resolve({ data: [], count: 0, error: null }).then(resolve),
    };
    for (const method of ['select', 'eq', 'order', 'range'] as const) query[method].mockReturnValue(query);
    mocks.client.mockReturnValue({ from: vi.fn(() => query) });
    const params = new URLSearchParams({ migrationId: 'migration-1', sortBy: String(sortBy), sortDir: String(sortDir) });
    const response = await GET(new NextRequest('https://example.test/api/sccm/match?' + params));
    expect(response.status).toBe(200);
    expect(query.order.mock.calls).toEqual(expected);
    expect(query.eq).toHaveBeenCalledWith('migration_id', 'migration-1');
    expect(query.eq).toHaveBeenCalledWith('tenant_id', 'tenant-1');
    expect(query.range).toHaveBeenCalledWith(0, 99);
  });
});
