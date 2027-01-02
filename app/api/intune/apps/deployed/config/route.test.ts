import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/lib/supabase', async () => {
  const { createClient } = await import('@supabase/supabase-js');
  return { getServerClientOrNull: () => createClient('https://database.example.test', 'fixture-only', {
    auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: async (input, init) => {
      const url = new URL(String(input));
      const select = url.searchParams.get('select');
      if (url.pathname.endsWith('/upload_history') && select === 'removed_at') return Response.json(null);
      if (url.pathname.endsWith('/upload_history') && select === 'intune_app_id') return Response.json([]);
      if (select === 'id,completed_at,intune_app_id,version,display_name') return Response.json(null);
      return fetchMock(input, init);
    } },
  }) };
});
vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: async () => ({ userId: 'fixture-owner', tenantId: 'fixture-tenant', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] }) }));
vi.mock('@/lib/msp/tenant-resolution', () => ({ resolveTargetTenantId: async () => ({ tenantId: 'fixture-tenant', errorResponse: null }) }));
vi.mock('@/lib/intune/graph-client', () => ({ getServicePrincipalToken: async () => 'fixture-token' }));
vi.mock('@/lib/intune-api', () => ({
  getApp: async () => ({ displayName: 'Fixture app', rules: [], '@odata.type': '#microsoft.graph.win32LobApp' }),
  updateWin32AllowAvailableUninstall: vi.fn(),
  convertToGraphAssignments: (assignments: unknown) => assignments,
  assignToGroups: vi.fn(), syncAppCategories: vi.fn(), setAppRules: vi.fn(),
}));
vi.mock('@/lib/intune-relationships', () => ({
  syncAppRelationships: async (...args: unknown[]) => args[3], RelationshipUpdateError: class extends Error {},
}));
vi.mock('@/lib/requirement-rules', () => ({ buildCartItemRequirementRules: () => undefined }));
import { GET } from './route';
import { PATCH } from '../../[id]/settings/route';

afterEach(() => vi.clearAllMocks());

describe('hosted deployed config selection', () => {
  it('saves an older selected app without changing another deployment of the same package', async () => {
    const assignments = [{ type: 'allUsers', intent: 'available' }];
    const original = { assignments: [{ type: 'allUsers', intent: 'required' }], description: 'Keep this' };
    const records: Record<string, typeof original> = { 'older-job': structuredClone(original), 'newer-job': structuredClone(original) };
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/tenant_consent')) return Response.json({ id: 'fixture-consent' });
      if (init?.method === 'PATCH') {
        const id = url.searchParams.get('id')?.slice(3) ?? '';
        records[id] = JSON.parse(String(init.body)).package_config;
        return Response.json({ id });
      }
      const id = url.searchParams.get('intune_app_id') === 'eq.older-app' ? 'older-job' : 'newer-job';
      return Response.json({ id, package_config: records[id] });
    });
    const response = await PATCH(new NextRequest('https://website.example.test/api/intune/apps/older-app/settings', {
      method: 'PATCH', headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
      body: JSON.stringify({ wingetId: 'Fixture.App', assignments }),
    }), { params: Promise.resolve({ id: 'older-app' }) });
    expect(response.status).toBe(200);
    expect(records['older-job']).toEqual({ ...original, assignments, assignmentsSource: 'settings' });
    expect(records['newer-job']).toEqual(original);
    const write = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    const query = new URL(String(write![0])).searchParams;
    expect(Object.fromEntries(query)).toMatchObject({
      id: 'eq.older-job', user_id: 'eq.fixture-owner', tenant_id: 'eq.fixture-tenant',
      winget_id: 'eq.Fixture.App', intune_app_id: 'eq.older-app', status: 'eq.deployed',
    });
    expect(query.has('archived_at')).toBe(false);
    const lookup = fetchMock.mock.calls.map(([input]) => new URL(String(input)))
      .find(url => url.pathname.endsWith('/packaging_jobs') && url.searchParams.has('order'))!;
    expect(lookup.searchParams.get('intune_app_id')).toBe('eq.older-app');
    expect(lookup.searchParams.get('order')).toBe('completed_at.desc,created_at.desc,id.desc');
    expect(lookup.searchParams.has('archived_at')).toBe(false);
  });

  for (const failure of ['missing', 'raced', 'denied']) {
    it(`reports an unsaved hosted edit after Graph when storage is ${failure}`, async () => {
      let reads = 0;
      fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/tenant_consent')) return Response.json({ id: 'fixture-consent' });
        if (init?.method === 'PATCH') return failure === 'denied'
          ? Response.json({ message: 'Fixture denied', code: '42501' }, { status: 403 }) : Response.json(null);
        return Response.json(failure === 'missing' && ++reads > 1 ? null : { id: 'fixture-job', package_config: { description: 'Keep this' } });
      });
      const response = await PATCH(new NextRequest('https://website.example.test/api/intune/apps/older-app/settings', {
        method: 'PATCH', headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
        body: JSON.stringify({ wingetId: 'Fixture.App', assignments: [] }),
      }), { params: Promise.resolve({ id: 'older-app' }) });
      expect(response.status).toBe(409);
      expect((await response.json()).error).toContain('Intune settings were updated');
    });
  }

  for (const appId of ['older-app', '', null]) {
    it(`filters the selected app without widening owner or tenant scope: ${String(appId)}`, async () => {
      fetchMock.mockResolvedValue(Response.json({ package_config: { description: 'Fixture' }, intune_app_id: 'older-app', completed_at: null }));
      const params = new URLSearchParams({ wingetId: 'Fixture.App' });
      if (appId !== null) params.set('intuneAppId', appId);
      const response = await GET(new NextRequest(`https://website.example.test/api/intune/apps/deployed/config?${params}`));
      expect(response.status).toBe(200);
      const query = new URL(String(fetchMock.mock.calls[0][0])).searchParams;
      expect(query.get('user_id')).toBe('eq.fixture-owner');
      expect(query.get('tenant_id')).toBe('eq.fixture-tenant');
      expect(query.get('winget_id')).toBe('eq.Fixture.App');
      expect(query.get('status')).toBe('eq.deployed');
      expect(query.get('intune_app_id')).toBe(appId === null ? null : `eq.${appId}`);
      expect(query.get('limit')).toBe('1');
    });
  }

  it('returns no config for an unknown app without retrying the latest deployment', async () => {
    fetchMock.mockResolvedValue(Response.json(null));
    const response = await GET(new NextRequest('https://website.example.test/api/intune/apps/deployed/config?wingetId=Fixture.App&intuneAppId=unknown-app'));
    expect(await response.json()).toEqual({ config: null, intuneAppId: null, deployedAt: null, latestJobId: null, trackedAppCount: 0 });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

it.each([['&intuneAppId=older', 500], ['', 200]] as const)('handles a failed saved config read %s', async (suffix, status) => {
  fetchMock.mockImplementation(async () => Response.json({ message: 'denied' }, { status: 403 }));
  const result = await GET(new NextRequest('https://example.test/config?wingetId=Fixture.App' + suffix));
  expect(result.status).toBe(status);
  if (!suffix) expect(await result.json()).toMatchObject({ config: null });
});

it.each([
  [{ separateUpdateOnlyApp: true }, 400],
  [{ updateOnlyCompanion: true, updateOnlyCompanionOf: 'standard' }, 400],
  [{ autoUpdateHistoryId: 'history' }, 400],
  [{}, 200],
] as const)('checks the hosted deployment before applying mixed assignments %j', async (markers, status) => {
  const { assignToGroups } = await import('@/lib/intune-api');
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/tenant_consent')) return Response.json({ id: 'consent' });
    if (url.searchParams.get('package_config->>updateOnlyCompanionOf') === 'eq.job') return Response.json({ id: 'child' });
    return Response.json({ id: 'job', package_config: markers });
  });
  const result = await PATCH(new NextRequest('https://example.test/settings', {
    method: 'PATCH', body: JSON.stringify({ wingetId: 'Fixture.App', assignments: [{ intent: 'updateOnly' }, { intent: 'available' }] }),
  }), { params: Promise.resolve({ id: 'older' }) });
  expect(result.status).toBe(status);
  expect(assignToGroups).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
});

const readTarget = () => GET(new NextRequest('https://example.test/config?wingetId=Fixture.App&intuneAppId=older'));
const patchTarget = (assignments: unknown[], extra: Record<string, unknown> = {}) => PATCH(new NextRequest('https://example.test/settings', {
  method: 'PATCH', body: JSON.stringify({ wingetId: 'Fixture.App', assignments, ...extra }),
}), { params: Promise.resolve({ id: 'older' }) });

it.each(['legacy', 'marked', 'missing', 'policy', 'disabled'])('resolves hosted assignment history: %s', async kind => {
  const { assignToGroups } = await import('@/lib/intune-api');
  const job = { id: 'job', is_auto_update: true, intune_app_id: 'older', package_config: {
    sourceIntuneAppId: 'previous', assignmentMigration: { carryOverAssignments: kind !== 'disabled' },
    assignments: kind === 'missing' ? undefined : kind === 'policy' ? [{ intent: 'available' }] : [],
    assignmentsSource: kind === 'marked' ? 'carryOver' : undefined,
  } };
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/tenant_consent')) return Response.json({ id: 'consent' });
    if (url.searchParams.has('package_config->>updateOnlyCompanionOf')) return Response.json(null);
    if (init?.method === 'PATCH') job.package_config = JSON.parse(String(init.body)).package_config;
    return Response.json(job);
  });
  const known = kind === 'policy' || kind === 'disabled';
  const config = (await (await readTarget()).json()).config;
  expect(config.assignmentsSource).toBe(known ? undefined : 'carryOver');
  expect((await patchTarget([], { assignmentsSource: 'settings' })).status).toBe(known ? 200 : 409);
  expect(assignToGroups).toHaveBeenCalledTimes(known ? 1 : 0);
  if (known) {
    const reopened = (await (await readTarget()).json()).config;
    expect(reopened.assignments).toEqual([]);
    expect(reopened.assignmentsSource).not.toBe('carryOver');
  }
});

it('scopes the reverse lookup and fails before a write when only that lookup fails', async () => {
  const { assignToGroups } = await import('@/lib/intune-api');
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/tenant_consent')) return Response.json({ id: 'consent' });
    if (url.searchParams.has('package_config->>updateOnlyCompanionOf')) return Response.json({ message: 'denied' }, { status: 403 });
    return Response.json({ id: 'job', intune_app_id: 'older', package_config: { autoUpdateHistoryId: 'history' } });
  });
  expect((await readTarget()).status).toBe(500);
  expect((await patchTarget([{ intent: 'required' }])).status).toBe(500);
  expect(assignToGroups).not.toHaveBeenCalled();
  const reverse = fetchMock.mock.calls.map(([url]) => new URL(url).searchParams).filter(q => q.has('package_config->>updateOnlyCompanionOf'));
  expect(reverse).toHaveLength(2);
  for (const q of reverse) expect(Object.fromEntries(q)).toMatchObject({
    user_id: 'eq.fixture-owner', tenant_id: 'eq.fixture-tenant', winget_id: 'eq.Fixture.App',
    'package_config->>updateOnlyCompanionOf': 'eq.job',
  });
});

it('restores an earlier hosted deployment and preserves subsequent settings on the content job', async () => {
  const original = { id: 'base', package_config: { assignments: [{ intent: 'required' }], categories: [{ id: 'category' }], separateUpdateOnlyApp: true } };
  const latest = { id: 'content', intune_app_id: 'older', architecture: 'x86', version: '4', install_scope: 'user', installer_type: 'msi', package_config: { updateMode: 'sameApp' } };
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/tenant_consent')) return Response.json({ id: 'consent' });
    if (init?.method === 'PATCH') {
      latest.package_config = JSON.parse(String(init.body)).package_config;
      return Response.json({ id: latest.id });
    }
    if (url.searchParams.has('offset')) return Response.json([latest, original]);
    return Response.json(latest);
  });
  const expected = { ...original.package_config, architecture: 'x86', version: '4', installScope: 'user', installerType: 'msi' };
  expect((await (await readTarget()).json()).config).toMatchObject(expected);
  expect((await patchTarget([{ intent: 'available' }, { intent: 'updateOnly' }])).status).toBe(400);
  expect((await patchTarget([])).status).toBe(200);
  expect((await (await readTarget()).json()).config).toMatchObject({ ...expected, assignments: [] });
  const history = fetchMock.mock.calls.map(([url]) => new URL(url).searchParams).find(q => q.has('offset'))!;
  expect(Object.fromEntries(history)).toMatchObject({ intune_app_id: 'eq.older', winget_id: 'eq.Fixture.App', user_id: 'eq.fixture-owner', tenant_id: 'eq.fixture-tenant' });
});

it.each(['original', 'intermediate', 'newest', 'all'])('keeps hosted settings after dismissing %s', async which => {
  const assignments = [{ intent: 'available' }];
  const relationships = [{ targetId: 'dependency' }];
  const rows: { id: string; intune_app_id: string; updated_at: string; package_config: Record<string, unknown> }[] = [
    { id: 'intermediate', intune_app_id: 'older', updated_at: 'first', package_config: { updateMode: 'sameApp' } },
    { id: 'original', intune_app_id: 'older', updated_at: 'base', package_config: {
      assignments: [{ intent: 'required' }], categories: [{ id: 'old' }], relationships,
    } },
  ];
  const hidden = new Set<string>();
  const writes: Record<string, unknown>[] = [];
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/tenant_consent')) return Response.json({ id: 'consent' });
    const q = url.searchParams;
    const visible = rows.filter(row => !q.has('archived_at') || !hidden.has(row.id));
    if (init?.method === 'PATCH') {
      const row = visible.find(item => q.get('id') === 'eq.' + item.id && q.get('updated_at') === 'eq.' + item.updated_at);
      if (!row) return Response.json(null);
      row.package_config = JSON.parse(String(init.body)).package_config;
      row.updated_at += 'x';
      writes.push(row.package_config);
      return Response.json(row);
    }
    return Response.json(q.has('offset') ? visible : visible[0] ?? null);
  });
  if (which === 'original') {
    hidden.add('original');
    for (const response of [await readTarget(), await GET(new NextRequest('https://example.test/config?wingetId=Fixture.App'))]) {
      expect((await response.json()).config).toMatchObject(rows[1].package_config);
    }
  }
  expect((await patchTarget(assignments, { categories: [] })).status).toBe(200);
  const content = { updateMode: 'sameApp', version: '3' };
  rows.unshift({ id: 'newest', intune_app_id: 'older', updated_at: 'second', package_config: content });
  for (const row of rows) if (which === 'all' || row.id === which) hidden.add(row.id);
  for (const response of [await readTarget(), await GET(new NextRequest('https://example.test/config?wingetId=Fixture.App'))]) {
    expect((await response.json()).config).toMatchObject({ version: '3', assignments, categories: [], relationships });
  }
  expect((await patchTarget([], { relationships: [], baselineRelationships: relationships })).status).toBe(200);
  expect(writes[1]).toEqual({ ...content, relationships: [] });
  expect(rows[0].package_config).toEqual({ ...content, assignments: [], assignmentsSource: 'settings', relationships: [] });
  expect((await (await readTarget()).json()).config).toMatchObject({ assignments: [], categories: [], relationships: [] });
});

it('recognises a failed hosted companion', async () => {
  fetchMock.mockImplementation(async (input: string) => {
    const q = new URL(String(input)).searchParams;
    if (q.has('package_config->>updateOnlyCompanionOf')) return Response.json(q.get('status') === 'eq.deployed' ? null : { id: 'failed' });
    return Response.json({ id: 'standard', package_config: { autoUpdateHistoryId: 'history' } });
  });
  expect((await (await readTarget()).json()).config.separateUpdateOnlyApp).toBe(true);
});

it('stops after 200 hosted jobs without exposing empty settings', async () => {
  const row = { id: 'latest', intune_app_id: 'older', package_config: { updateMode: 'sameApp' } };
  const pages: number[] = [];
  fetchMock.mockImplementation(async (input: string) => {
    const q = new URL(String(input)).searchParams;
    if (!q.has('offset')) return Response.json(row);
    const offset = Number(q.get('offset'));
    pages.push(offset);
    return Response.json(offset >= 200 ? [{ id: 'base', package_config: { assignments: [] } }] : Array(Number(q.get('limit'))).fill(row));
  });
  expect((await (await readTarget()).json()).config).toBeNull();
  expect(pages).toEqual([0, 25, 50, 75, 100, 125, 150, 175]);
});

it.each(['standard', 'companion', 'single', 'pending', 'lookup error'])('opens the hosted catalog config: %s', async scenario => {
  const standard = { id: 'base', intune_app_id: 'main', package_config: {
    separateUpdateOnlyApp: scenario !== 'single', assignments: [{ type: 'allUsers', intent: 'required' }],
  } };
  const child = { id: 'child', intune_app_id: 'other', package_config: {
    updateOnlyCompanion: true, updateOnlyCompanionOf: 'base', assignments: [{ type: 'allDevices', intent: 'updateOnly' }],
  } };
  const latest = scenario === 'companion' ? child : standard;
  fetchMock.mockImplementation(async (input: string) => {
    const q = new URL(input).searchParams;
    if (q.has('package_config->>updateOnlyCompanionOf')) {
      if (scenario === 'lookup error') return Response.json({ code: '42501', message: 'private details' }, { status: 403 });
      return Response.json(scenario === 'pending' ? [] : [child]);
    }
    if (q.has('id') || q.get('intune_app_id') === 'eq.main') return Response.json(standard);
    return Response.json(q.has('intune_app_id') ? child : latest);
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const result = await GET(new NextRequest('https://example.test/config?wingetId=Fixture.App'));
  expect(result.status).toBe(200);
  const body = await result.json();
  const warnings = warn.mock.calls.slice();
  warn.mockRestore();
  if (scenario === 'lookup error') {
    expect(body.pairUnavailable).toBe(true);
    expect(warnings).toEqual([['Deployment pair lookup failed', '42501']]);
  } else expect(body.pairUnavailable).toBeUndefined();
  expect(body.intuneAppId).toBe(latest.intune_app_id);
  if (scenario === 'standard' || scenario === 'companion') {
    expect(body).toMatchObject({ pair: { standard: 'main', companion: 'other' }, pairDifferences: { exclusions: false },
      config: { assignments: [...standard.package_config.assignments, ...child.package_config.assignments] } });
  } else {
    expect(body.pair).toBeUndefined();
    expect(body.config).toMatchObject(standard.package_config);
    if (scenario === 'single') expect(fetchMock).toHaveBeenCalledTimes(1);
  }
});

it.each(['success', 'lookup', 'partial', 'one replacement', 'several replacements', 'ambiguous'])('verifies hosted links in both directions and surfaces lookup failures: %s', async scenario => {
  const fail = scenario === 'lookup';
  let rejectChild = scenario === 'partial';
  const originalChild = { currentIntuneAppId: 'other', assignments: [{ type: 'allDevices', intent: 'updateOnly' }],
    categories: [{ id: 'previous' }], allowAvailableUninstall: true };
  const policy = { id: 'policy', updated_at: '2026-01-01T00:00:00Z', deployment_config: { updateOnlyCompanion: originalChild } };
  const standardEdit = { assignments: [{ type: 'allUsers', intent: 'available' }], categories: [], allowAvailableUninstall: false };
  const standard = { id: 'base', intune_app_id: 'older', package_config: { separateUpdateOnlyApp: true, assignments: [{ type: 'allUsers', intent: 'required' }] } };
  const child = { id: 'child', intune_app_id: 'other', package_config: { updateOnlyCompanion: true, updateOnlyCompanionOf: 'base', assignments: [{ type: 'allDevices', intent: 'updateOnly' }] } };
  const count = scenario === 'one replacement' ? 1 : scenario === 'several replacements' ? 3 : 0;
  const replacements = Array.from({ length: count }, (_, i) => ({
    id: 'replacement-' + i, intune_app_id: 'other', package_config: {
      updateMode: 'sameApp', targetIntuneAppId: 'other', updateOnlyCompanion: true, updateOnlyCompanionOf: 'base',
    },
  }));
  const current = replacements[0] ?? child;
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/tenant_consent')) return Response.json({ id: 'consent' });
    const q = url.searchParams;
    if (url.pathname.endsWith('/upload_history')) return Response.json({ intune_app_id: 'older' });
    if (url.pathname.endsWith('/app_update_policies')) {
      if (init?.method === 'PATCH') {
        if (q.get('updated_at') !== 'eq.' + policy.updated_at) return Response.json(null);
        Object.assign(policy, JSON.parse(String(init.body)));
      }
      return Response.json(policy);
    }
    if (q.has('package_config->>updateOnlyCompanionOf')) {
      if (fail) return Response.json({}, { status: 403 });
      if (scenario === 'ambiguous') return Response.json([child, { ...child, id: 'another', intune_app_id: 'third' }]);
      const originalsOnly = q.get('or') === '(package_config->>updateMode.is.null,package_config->>updateMode.neq.sameApp)';
      return Response.json(originalsOnly ? [child] : [...replacements, child].slice(0, 2));
    }
    if (q.has('offset')) return Response.json([...replacements, child]);
    const row = q.get('intune_app_id') === 'eq.other' ? current : standard;
    if (init?.method === 'PATCH' && row === child && rejectChild) {
      rejectChild = false;
      return Response.json({ message: 'Save failed' }, { status: 409 });
    }
    if (init?.method === 'PATCH') row.package_config = JSON.parse(String(init.body)).package_config;
    return Response.json(row);
  });
  const pair = { standard: 'older', companion: 'other' };
  for (const id of Object.values(pair)) {
    const response = await GET(new NextRequest('https://example.test/config?wingetId=Fixture.App&intuneAppId=' + id));
    expect(response.status).toBe(fail ? 500 : 200);
    if (scenario === 'ambiguous') expect((await response.json()).pair).toBeUndefined();
    else if (!fail) expect(await response.json()).toMatchObject({ pair, config: { assignments: [{ type: 'allUsers', intent: 'required' }, { type: 'allDevices', intent: 'updateOnly' }] } });
  }
  const { PATCH: savePair } = await import('../../[id]/paired-settings/route');
  const baselineAssignments = [...standard.package_config.assignments, ...child.package_config.assignments];
  const save = () => savePair(new NextRequest('https://example.test/paired-settings', {
    method: 'PATCH', body: JSON.stringify({ pair, wingetId: 'Fixture.App', baselineAssignments, ...standardEdit }),
  }), { params: Promise.resolve({ id: 'older' }) });
  if (scenario === 'ambiguous') {
    expect((await save()).status).toBe(409);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
    return;
  }
  if (scenario === 'partial') {
    const partial = await save();
    expect(partial.status).toBe(409);
    expect(await partial.json()).toMatchObject({ standard: { success: true }, companion: { success: false } });
    expect(policy.deployment_config).toMatchObject({ ...standardEdit, updateOnlyCompanion: originalChild });
    expect(standard.package_config.assignments[0].intent).toBe('available');
    expect(child.package_config.assignments[0].intent).toBe('updateOnly');
  }
  expect((await save()).status).toBe(fail ? 500 : 200);
  if (!fail) expect(policy.deployment_config).toMatchObject({
    ...standardEdit, updateOnlyCompanion: { ...standardEdit, currentIntuneAppId: 'other', assignments: [] },
  });
  expect(current.package_config).toMatchObject({ assignments: fail ? [{ type: 'allDevices', intent: 'updateOnly' }] : [] });
  for (const [input] of fetchMock.mock.calls) {
    const url = new URL(input);
    if (!url.pathname.endsWith('/packaging_jobs')) continue;
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ status: 'eq.deployed', user_id: 'eq.fixture-owner', tenant_id: 'eq.fixture-tenant', winget_id: 'eq.Fixture.App' });
    expect(url.searchParams.has('archived_at')).toBe(false);
  }
});
