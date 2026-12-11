import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { triggerPackagingWorkflow, type WorkflowInputs } from './github-actions';

const { getById, getLatestDeployed, acquireGraphToken } = vi.hoisted(() => ({
  getById: vi.fn(), getLatestDeployed: vi.fn(), acquireGraphToken: vi.fn(),
}));
vi.mock('@/lib/db', () => ({ getDatabase: () => ({ jobs: { getById, getLatestDeployed } }) }));
vi.mock('@/lib/graph-token', () => ({ acquireGraphToken }));
vi.mock('@/lib/catalog-installer-reconciliation', () => ({ reconcileCatalogInstaller: vi.fn(async (item) => ({ item, trustedInstallers: [] })) }));
vi.mock('@/lib/installer-preflight', () => ({ enforceInstallerPreflight: vi.fn(), InstallerPreflightError: class extends Error {} }));
vi.mock('@/lib/qa/gate', () => ({ enforceQaGate: vi.fn() }));
vi.mock('@/lib/winget-dependencies', () => ({ resolveWingetPackageDependencies: vi.fn(async () => []) }));

const target = '11111111-1111-4111-8111-111111111111';
const base = {
  jobId: 'fixture-job', tenantId: 'fixture-tenant', wingetId: 'Contoso.App', version: '2', displayName: 'Contoso App',
  publisher: 'Contoso', architecture: 'x64', installerUrl: 'https://example.test/setup.exe', installerSha256: 'A'.repeat(64),
  installerType: 'exe', silentSwitches: '/S', uninstallCommand: 'uninstall.exe /S', callbackUrl: 'https://example.test/callback',
} as WorkflowInputs;
const config = { token: 'fixture-token', owner: 'fixture', repo: 'fixture', workflowsRepo: 'fixture' };

let graph: ReturnType<typeof vi.fn>;
beforeEach(() => {
  getById.mockResolvedValue({
    id: base.jobId, tenant_id: base.tenantId, user_id: 'fixture-user', winget_id: base.wingetId, version: base.version,
    status: 'awaiting_qa', archived_at: null, cancelled_at: null,
    package_config: { updateMode: 'sameApp', targetIntuneAppId: target, wingetId: base.wingetId },
  });
  getLatestDeployed.mockResolvedValue({
    user_id: 'fixture-user', tenant_id: base.tenantId, winget_id: base.wingetId, status: 'deployed', archived_at: null, intune_app_id: target,
  });
  acquireGraphToken.mockResolvedValue({ accessToken: 'fixture-graph-token' });
  graph = vi.fn().mockImplementation(async (url: string) => String(url).startsWith('https://api.github.com/')
    ? new Response(null, { status: 204 })
    : new Response(JSON.stringify({ id: target, '@odata.type': '#microsoft.graph.win32LobApp' }), { status: 200 }));
  vi.stubGlobal('fetch', graph);
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

async function dispatch(inputs: WorkflowInputs) {
  let identity = '';
  await triggerPackagingWorkflow(inputs, config, { skipRunCapture: true, beforeDispatch: async value => { identity = value; } });
  const call = graph.mock.calls.find(([url]) => String(url).startsWith('https://api.github.com/'))!;
  const payload = JSON.parse(call[1].body);
  return { identity, payload, config: payload.client_payload.config as Record<string, unknown> };
}

describe('x64Only dispatch payload (#2164)', () => {
  it("emits config.x64Only as the string 'true' when it is on for an x64 app", async () => {
    const { config: sent } = await dispatch({ ...base, x64Only: true });
    expect(sent.x64Only).toBe('true');
  });

  it.each([undefined, false])('never emits config.x64Only when it is %s', async (value) => {
    const { config: sent } = await dispatch({ ...base, x64Only: value });
    expect(sent).not.toHaveProperty('x64Only');
  });

  it.each(['x86', 'arm64', undefined])('never emits config.x64Only for architecture %s', async (architecture) => {
    const { config: sent } = await dispatch({ ...base, architecture, x64Only: true });
    expect(sent).not.toHaveProperty('x64Only');
  });

  it('keeps the dispatch identity of a package without the flag unchanged, and changes it only when on', async () => {
    const without = await dispatch(base);
    const off = await dispatch({ ...base, x64Only: false });
    const on = await dispatch({ ...base, x64Only: true });
    expect(off.identity).toBe(without.identity);
    expect(on.identity).not.toBe(without.identity);
    expect(off.payload).toEqual(without.payload);
  });

  it('stays within the ten top level client_payload keys', async () => {
    const { payload } = await dispatch({ ...base, x64Only: true });
    expect(Object.keys(payload.client_payload).length).toBeLessThanOrEqual(10);
    expect(payload.client_payload).not.toHaveProperty('x64Only');
  });

  it('forwards it on a same-app update', async () => {
    const { config: sent } = await dispatch({ ...base, updateMode: 'sameApp', targetIntuneAppId: target, x64Only: true });
    expect(sent).toMatchObject({ updateMode: 'sameApp', targetIntuneAppId: target, x64Only: 'true' });
  });
});
