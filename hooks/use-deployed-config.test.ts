// @vitest-environment happy-dom
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cachedAccount, createMsalTestDouble } from '@/test-utils/msal-test-double';
const state = vi.hoisted(() => ({ tenant: null as string | null, client: null as unknown as ReturnType<typeof import('@/test-utils/msal-test-double').createMsalTestDouble> }));
vi.mock('@azure/msal-react', () => ({ useMsal: () => state.client.context, useIsAuthenticated: () => state.client.context.accounts.length > 0 }));
vi.mock('@/lib/msal-config', () => ({ graphScopes: ['fixture.read'], getAdminConsentUrl: vi.fn() }));
vi.mock('./useMspOptional', () => ({ useMspOptional: () => ({ isMspUser: !!state.tenant, selectedTenantId: state.tenant }) }));
import { useUpdateAppSettings } from './use-update-app-settings';
import { useDeployedConfig } from './use-deployed-config';
let root: Root;
let host: HTMLDivElement;
let client: QueryClient;
let latest: ReturnType<typeof useDeployedConfig>;
const saved = { displayName: 'Saved fixture configuration' };
const response = (body: object, status = 200) => new Response(JSON.stringify(body), { status });
const success = () => response({ config: saved, deployedAt: '2026-01-01T00:00:00Z', intuneAppId: 'fixture-app' });
let target: string | undefined;
let update: ReturnType<typeof useUpdateAppSettings>['updateSettings'];
function Probe() {
  const { updateSettings } = useUpdateAppSettings();
  const value = useDeployedConfig('Fixture.App', target);
  useEffect(() => { latest = value; update = updateSettings; });
  return null;
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  target = undefined; state.tenant = null;
  state.client = createMsalTestDouble();
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); client.clear(); host.remove(); vi.unstubAllGlobals(); });
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
const render = async () => { await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(Probe)))); await settle(); };
const ready = async () => { const init = state.client.instance.initialize(); state.client.finishInitialization(); await init; };
it('waits for cached account initialization without failing the read or touching account storage', async () => {
  state.client.context.accounts = [cachedAccount];
  const fetch = vi.fn<(...args: unknown[]) => Promise<Response>>(async () => success()); vi.stubGlobal('fetch', fetch);
  await render();
  expect(state.client.instance.getActiveAccount).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(latest.error).toBeNull();
  expect(latest.isPending).toBe(true);
  await ready(); await render();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe('/api/intune/apps/deployed/config?wingetId=Fixture.App');
  expect(fetch.mock.calls[0][1]).toEqual({ headers: { Authorization: 'Bearer fixture-token' } });
  expect(latest.deployedConfig).toEqual(saved);
  expect(latest.isPending).toBe(false);
});
it('retries an HTTP failure with the same read and exposes the in-flight state', async () => {
  await ready(); let finish!: (r: Response) => void;
  const fetch = vi.fn().mockResolvedValueOnce(response({ error: 'private server response' }, 500)).mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
  vi.stubGlobal('fetch', fetch); await render();
  expect(latest.isError).toBe(true);
  let pending!: ReturnType<typeof latest.refetch>;
  await act(async () => { pending = latest.refetch(); }); await settle();
  expect(latest.isFetching).toBe(true);
  await act(async () => { finish(success()); await pending; }); await settle();
  expect(latest.isError).toBe(false); expect(latest.deployedConfig).toEqual(saved);
  expect(fetch).toHaveBeenCalledTimes(2); expect(fetch.mock.calls[0]).toEqual(fetch.mock.calls[1]);
});
it('exposes a cached refetch failure even though the saved configuration remains cached', async () => {
  await ready(); client.setQueryData(['catalog', 'deployed-config', 'Fixture.App', 'self', null, cachedAccount.tenantId, cachedAccount.localAccountId], { config: saved, intuneAppId: 'fixture-app', deployedAt: null }, { updatedAt: Date.now() - 180000 });
  vi.stubGlobal('fetch', vi.fn(async () => response({}, 503))); await render();
  expect(latest.isError).toBe(true); expect(latest.deployedConfig).toEqual(saved);
});
it('preserves a successful null configuration as a successful read', async () => {
  await ready(); vi.stubGlobal('fetch', vi.fn(async () => response({ config: null, deployedAt: null, intuneAppId: null })));
  await render(); expect(latest.isPending).toBe(false); expect(latest.isError).toBe(false); expect(latest.deployedConfig).toBeNull();
});

it('waits for startup, scopes the exact read and refetches it after a settings patch', async () => {
  target = 'older&app';
  state.client.context.accounts = [cachedAccount];
  const fetch = vi.fn<(...args: unknown[]) => Promise<Response>>(async () => response({ config: saved, intuneAppId: target, success: true }));
  vi.stubGlobal('fetch', fetch);
  await render();
  expect(fetch).not.toHaveBeenCalled();
  await ready(); await render();
  expect(fetch.mock.calls[0][0]).toBe('/api/intune/apps/deployed/config?wingetId=Fixture.App&intuneAppId=older%26app');
  expect(client.getQueriesData({ queryKey: ['catalog', 'deployed-config', 'Fixture.App', 'self', target] })).toHaveLength(1);
  expect(JSON.parse(latest.scopeKey)).toContain(target);
  await act(async () => { await update({ wingetId: 'Fixture.App', intuneAppId: target! }); });
  await settle();
  expect(fetch.mock.calls[2]).toEqual([fetch.mock.calls[0][0], {
    headers: { Authorization: 'Bearer fixture-token' }, signal: expect.any(AbortSignal),
  }]);
  expect((fetch.mock.calls[2][1] as RequestInit).signal).not.toBe((fetch.mock.calls[0][1] as RequestInit).signal);
});

it('scopes catalog pairs to the signed-in account and selected MSP tenant', async () => {
  await ready();
  const fetch = vi.fn(async () => response({ pair: { standard: 'main', companion: 'child' }, config: saved, intuneAppId: 'child' }));
  vi.stubGlobal('fetch', fetch);
  state.tenant = 'first';
  await render();
  expect(JSON.parse(latest.scopeKey)).toEqual(['Fixture.App', 'first', null, cachedAccount.tenantId, cachedAccount.localAccountId]);
  state.tenant = 'second';
  await render();
  expect(fetch).toHaveBeenLastCalledWith('/api/intune/apps/deployed/config?wingetId=Fixture.App',
    expect.objectContaining({ headers: expect.objectContaining({ 'X-MSP-Tenant-Id': 'second' }) }));
});

it('separates MSP tenants and multiple deployments of a package', async () => {
  await ready();
  const fetch = vi.fn<(...args: unknown[]) => Promise<Response>>(async () => response({ config: { displayName: state.tenant + target }, intuneAppId: target }));
  vi.stubGlobal('fetch', fetch);
  state.tenant = 'first'; target = 'older'; await render();
  const oldScope = latest.scopeKey;
  state.tenant = 'second'; await render();
  expect(latest.scopeKey).not.toBe(oldScope);
  expect(fetch.mock.calls[1][1]).toMatchObject({ headers: { 'X-MSP-Tenant-Id': 'second' } });
  expect(latest.deployedConfig?.displayName).toBe('secondolder');
  target = 'newer'; await render();
  expect(latest.deployedConfig?.displayName).toBe('secondnewer');
});

it('uses the paired endpoint and retains the draft on partial failure', async () => {
  await ready();
  target = 'child';
  const pair = { standard: 'main', companion: target };
  const fetch = vi.fn().mockResolvedValueOnce(response({ config: saved, intuneAppId: target, pair }))
    .mockResolvedValueOnce(response({ error: 'Standard app saved. Update Only app failed.', standard: { success: true }, companion: { success: false } }, 409));
  vi.stubGlobal('fetch', fetch);
  await render();
  expect(latest.pair).toEqual(pair);
  await act(async () => {
    await expect(update({ wingetId: 'Fixture.App', intuneAppId: target!, pair, assignments: [] })).rejects.toMatchObject({ message: expect.stringContaining('Update Only app failed'), retryAssignments: ['companion'] });
  });
  expect(fetch.mock.calls[1][0]).toBe('/api/intune/apps/child/paired-settings');
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({ pair, assignments: [] });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([
  ['fetch throws', () => { throw new TypeError('Connection lost'); }, ['standard', 'companion']],
  ['non-JSON 409', async () => new Response('Conflict', { status: 409 }), ['standard', 'companion']],
  ['empty 500', async () => response({}, 500), ['standard', 'companion']],
  ['non-JSON 502', async () => new Response('Bad gateway', { status: 502 }), ['standard', 'companion']],
  ['partial 503', async () => response({ standard: { success: false } }, 503), ['standard']],
  ...[400, 401, 403, 409].map(status => [String(status), async () => response({}, status), undefined] as const),
] as const)('sets assignment retries for %s according to the save outcome', async (_, patch, expected) => {
  await ready();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(success()).mockImplementationOnce(patch));
  await render();
  await act(async () => {
    const error = await update({ wingetId: 'Fixture.App', intuneAppId: 'main', pair: { standard: 'main', companion: 'child' }, assignments: [] })
      .catch(reason => reason);
    expect(error).toBeInstanceOf(Error);
    expect(error.retryAssignments).toEqual(expected);
    expect(error.nothingWritten).toBe(expected ? undefined : true);
  });
});
