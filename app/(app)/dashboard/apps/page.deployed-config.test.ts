// @vitest-environment happy-dom
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useUpdateAppSettings } from '@/hooks/use-update-app-settings';
import { act, createElement, useState, type ReactNode, type InputEvent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { NormalizedPackage } from '@/types/winget';
import type { useDeployedConfig } from '@/hooks/use-deployed-config';
const state = vi.hoisted(() => ({
  real: false,
  pkg: { id: 'Fixture.App', name: 'Fixture app', publisher: 'Fixture', version: '1.0' },
  loading: false, lookup: vi.fn(), params: new URLSearchParams(), deployed: true, config: {} as ReturnType<typeof useDeployedConfig>, editor: vi.fn(), retry: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => state.params }));
vi.mock('next/link', () => ({ default: ({ children }: { children: ReactNode }) => createElement('span', null, children) }));
vi.mock('next/dynamic', () => ({ default: () => function Editor(props: { isDeployed: boolean; deployedConfig: unknown; onClose: () => void; configurationRefreshNotice?: ReactNode }) {
  const [draft, setDraft] = useState('');
  state.editor(props);
  return createElement('div', { 'data-config-editor': true },
    createElement('input', { 'data-draft': true, value: draft, onInput: (event: InputEvent<HTMLInputElement>) => setDraft(event.currentTarget.value) }),
    createElement('button', { onClick: props.onClose }, 'Close fixture editor'), props.configurationRefreshNotice);
} }));
vi.mock('gt-next', () => ({ T: ({ children }: { children: ReactNode }) => children, Var: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/components/providers/UserSettingsProvider', () => ({ useUserSettings: () => ({ settings: { viewMode: 'grid' }, setViewMode: vi.fn() }) }));
vi.mock('@/hooks/use-near-viewport', () => ({ useNearViewport: () => ({ ref: { current: null }, near: false }) }));
vi.mock('@/hooks/use-deployed-catalog', () => ({ useDeployedCatalog: () => ({ query: {}, scopeKey: 'fixture' }) }));
vi.mock('@/hooks/use-deployed-packages', () => ({ useDeployedPackages: () => ({ deployedSet: new Set(state.deployed ? [state.pkg.id] : []) }) }));
vi.mock('@/hooks/use-tenant-deployments', () => ({ useTenantDeployments: () => ({ tenantDeployments: new Map() }) }));
vi.mock('@/hooks/useMicrosoftAuth', () => ({ useMicrosoftAuth: () => ({ isAuthenticated: true, getAccessToken: async () => 'fixture' }) }));
vi.mock('@/hooks/useMspOptional', () => ({ useMspOptional: () => ({ isMspUser: false }) }));
vi.mock('@/hooks/use-deployed-config', async importOriginal => {
  const real = await importOriginal<typeof import('@/hooks/use-deployed-config')>();
  return { useDeployedConfig: (...args: Parameters<typeof real.useDeployedConfig>) => {
    state.lookup(...args);
    return state.real ? real.useDeployedConfig(...args) : state.config;
  } };
});
vi.mock('@/hooks/use-bulk-add', () => ({ useBulkAdd: () => ({ bulkAdd: vi.fn() }) }));
vi.mock('@/hooks/use-qa', () => ({ useQaStatuses: () => ({ data: { statuses: {} } }) }));
vi.mock('@/hooks/use-curated-releases', () => ({ useCuratedReleases: () => ({ data: null }) }));
vi.mock('@/hooks/use-packages', () => ({
  useCategories: () => ({ data: { categories: [] } }), usePopularPackages: () => ({}),
  useSearchPackages: () => ({}), useInfinitePackages: () => ({ data: { pages: [{ packages: [state.pkg] }] } }),
  useCatalogPackage: () => ({ isLoading: state.loading, data: { package: state.pkg } }), usePackageManifest: () => ({ data: { installers: [{}], versions: ['1.0'] } }), useStoreManifest: () => ({}),
  ManifestFetchError: class extends Error { suggestions = []; },
}));
vi.mock('@/components/FeaturedApps', () => ({ FeaturedApps: () => null }));
vi.mock('@/components/AppCollection', () => ({ AppCollection: () => null }));
vi.mock('@/components/AppSearch', () => ({ AppSearch: () => null }));
vi.mock('@/components/AppCard', () => ({ AppCard: ({ package: pkg, onSelect }: { package: NormalizedPackage; onSelect: (p: NormalizedPackage) => void }) => createElement('button', { onClick: () => onSelect(pkg) }, 'Edit fixture app') }));
vi.mock('@/components/AppListItem', () => ({ AppListItem: () => null }));
vi.mock('@/components/VirtualAppList', () => ({ APP_GRID_TEMPLATE_COLUMNS: '', VirtualAppList: ({ items, renderItem }: { items: NormalizedPackage[]; renderItem: (p: NormalizedPackage) => ReactNode }) => items.map(renderItem) }));
import AppCatalogPage from './page';
let root: Root; let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  state.real = false; state.loading = false; state.deployed = true; state.params = new URLSearchParams(); state.editor.mockClear(); state.retry.mockReset();
  state.config = { latestJobId: 'job', trackedAppCount: 1, pairUnavailable: undefined, retryPair: vi.fn(), scopeKey: 'fixture-self', deployedConfig: null, deployedAt: null, intuneAppId: null, isLoading: false, isFetching: false, isPending: false, isError: true, error: new Error('private config failure'), refetch: state.retry };
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); onlineManager.setOnline(true); vi.useRealTimers(); vi.unstubAllGlobals(); });
const render = () => act(async () => root.render(createElement(AppCatalogPage)));
const select = async () => { await render(); const b = [...host.querySelectorAll('button')].find(x => x.textContent === 'Edit fixture app')!; await act(async () => b.click()); };
const editor = () => host.querySelector('[data-config-editor]');
const alert = () => host.querySelector('[role="alert"]');
it('blocks default editing on a failed configuration read and shows Retry and Close', async () => {
  await select(); expect(editor()).toBeNull(); expect(alert()).not.toBeNull();
  expect(host.textContent).not.toContain('private config failure'); expect(host.textContent).toContain('Retry'); expect(host.textContent).toContain('Close');
});
it('also blocks editing after a failed refetch with a cached configuration', async () => {
  state.config.deployedConfig = { displayName: 'Cached fixture config' } as NonNullable<typeof state.config.deployedConfig>;
  await select(); expect(editor()).toBeNull(); expect(alert()).not.toBeNull();
});
it('keeps a pending disabled read in the loading dialog', async () => {
  Object.assign(state.config, { isPending: true, isError: false, error: null });
  await select(); expect(editor()).toBeNull(); expect(host.querySelector('[aria-label="Loading package details"]')).not.toBeNull(); expect(alert()).toBeNull();
});
it('retries once, disables the in-flight retry and opens only after success', async () => {
  await select(); expect(alert()).not.toBeNull(); const button = [...alert()!.querySelectorAll('button')].find(x => x.textContent === 'Retry')!;
  expect(button.type).toBe('button'); await act(async () => button.click()); expect(state.retry).toHaveBeenCalledTimes(1);
  state.config.isFetching = true; await render();
  const pendingButton = [...alert()!.querySelectorAll('button')].find(x => x.textContent === 'Retry')!; expect(pendingButton.disabled).toBe(true); expect(editor()).toBeNull();
  Object.assign(state.config, { isFetching: false, isError: false, error: null, deployedConfig: { displayName: 'Loaded fixture config' } }); await render();
  expect(editor()).not.toBeNull(); expect(state.editor.mock.calls.at(-1)![0].deployedConfig).toEqual({ displayName: 'Loaded fixture config' });
});
it('closes the error dialog without opening defaults', async () => {
  await select(); expect(alert()).not.toBeNull(); const close = [...alert()!.querySelectorAll('button')].find(x => x.textContent === 'Close')!; await act(async () => close.click());
  expect(alert()).toBeNull(); expect(editor()).toBeNull();
});
it('preserves successful null settings and does not block an app that is not deployed', async () => {
  Object.assign(state.config, { isError: false, error: null }); await select();
  expect(editor()).not.toBeNull(); expect(state.editor.mock.calls.at(-1)![0].deployedConfig).toBeNull();
  state.deployed = false; Object.assign(state.config, { isError: true, error: new Error('not queried') }); await render();
  expect(editor()).not.toBeNull(); expect(state.editor.mock.calls.at(-1)![0].isDeployed).toBe(false);
});

const linked = { standard: 'main', companion: 'child' };
const typeDraft = async () => {
  const input = host.querySelector<HTMLInputElement>('[data-draft]')!;
  await act(async () => { input.value = 'Unsaved'; input.dispatchEvent(new Event('input', { bubbles: true })); });
};

it.each([
  ['pair arrives', undefined, { pair: linked }],
  ['pair disappears', linked, { pair: undefined }],
  ['selected half changes', linked, { intuneAppId: 'child' }],
  ['history unavailable', linked, { historyUnavailable: true, isError: true, pair: undefined, intuneAppId: null, deployedConfig: null }],
  ['refetch fails', linked, { isError: true, error: new Error('offline') }],
  ['exact link loses pair', linked, { pair: undefined }],
  ['exact app missing', linked, { intuneAppId: null, deployedConfig: null }],
] as const)('keeps the draft and save target when %s', async (scenario, pair, change) => {
  const opened = { intuneAppId: 'main', pair, deployedConfig: { separateUpdateOnlyApp: true, assignments: [] },
    pairDifferences: { categories: true, uninstall: false, exclusions: false }, contentReplacementUnavailable: true };
  Object.assign(state.config, opened, { isError: false });
  if (scenario.startsWith('exact')) {
    state.params = new URLSearchParams('deploy=Fixture.App&intuneAppId=main');
    await render();
  } else await select();
  await typeDraft();
  Object.assign(state.config, { deployedConfig: { updateOnlyCompanion: true }, pairDifferences: undefined,
    contentReplacementUnavailable: false }, change);
  await render();
  expect(host.querySelector<HTMLInputElement>('[data-draft]')?.value).toBe('Unsaved');
  expect(state.editor.mock.calls.at(-1)![0]).toMatchObject(opened);
  if (state.config.isError) expect(alert()?.textContent).toContain('Your unsaved edits are kept');
});

it.each(['reopen', 'tenant', 'package', 'account'])('starts a new draft on %s', async change => {
  Object.assign(state.config, { isError: false, intuneAppId: 'main', deployedConfig: { separateUpdateOnlyApp: true } });
  await select();
  await typeDraft();
  if (change === 'reopen') await act(async () => editor()!.querySelector('button')!.click());
  else state.config.scopeKey = change;
  Object.assign(state.config, { intuneAppId: 'child', deployedConfig: { displayName: 'Fresh' } });
  if (change === 'reopen') await select();
  else await render();
  expect(host.querySelector<HTMLInputElement>('[data-draft]')?.value).toBe('');
  expect(state.editor.mock.calls.at(-1)![0]).toMatchObject({ intuneAppId: 'child', deployedConfig: { displayName: 'Fresh' } });
});

it('keeps the mounted editor draft after a background refresh fails', async () => {
  Object.assign(state.config, { isError: false, error: null, deployedConfig: { displayName: 'Saved fixture' } });
  await select();
  const input = host.querySelector<HTMLInputElement>('[data-draft]')!;
  await act(async () => { input.value = 'Unsaved fixture draft'; input.dispatchEvent(new Event('input', { bubbles: true })); });
  Object.assign(state.config, { isError: true, error: new Error('private refresh error') });
  await render();
  expect(host.querySelector('[data-draft]')).toBe(input);
  expect(input.value).toBe('Unsaved fixture draft');
  expect(alert()!.textContent).toContain('Your unsaved edits are kept');
  expect(editor()!.contains(alert())).toBe(true);
  expect(host.querySelector('[aria-label="Saved configuration unavailable"]')).toBeNull();
  expect(host.textContent).not.toContain('private refresh error');
  const retry = alert()!.querySelector('button')!;
  await act(async () => retry.click()); expect(state.retry).toHaveBeenCalledTimes(1);
  state.config.isFetching = true; await render(); expect(alert()!.querySelector('button')!.disabled).toBe(true);
  state.config.scopeKey = 'fixture-another-tenant'; await render();
  expect(editor()).toBeNull(); expect(host.querySelector('[aria-label="Saved configuration unavailable"]')).not.toBeNull();
});

it('moves focus into the error dialog and restores it on close', async () => {
  await render(); const opener = [...host.querySelectorAll('button')].find(x => x.textContent === 'Edit fixture app')!;
  opener.focus(); await act(async () => opener.click());
  expect(document.activeElement?.textContent).toBe('Retry');
  const close = [...alert()!.querySelectorAll('button')].find(x => x.textContent === 'Close')!;
  await act(async () => close.click()); expect(document.activeElement).toBe(opener);
});

it('requires a successful read after a tenant round trip', async () => {
  Object.assign(state.config, { isError: false, error: null, deployedConfig: { displayName: 'Saved fixture' } });
  await select(); expect(editor()).not.toBeNull();
  Object.assign(state.config, { scopeKey: 'fixture-another-tenant', isPending: true });
  await render(); expect(editor()).toBeNull();
  Object.assign(state.config, { scopeKey: 'fixture-self', isPending: false, isError: true, error: new Error('cached refresh failure') });
  await render(); expect(editor()).toBeNull();
  expect(host.querySelector('[aria-label="Saved configuration unavailable"]')).not.toBeNull();
  Object.assign(state.config, { isError: false, error: null });
  await render(); expect(editor()).not.toBeNull();
});

it('opens the exact app before the deployment index loads and forgets the target on close', async () => {
  state.params = new URLSearchParams('deploy=Fixture.App&intuneAppId=older');
  state.deployed = false;
  Object.assign(state.config, { isError: false, error: null, deployedConfig: { displayName: 'Older' }, intuneAppId: 'older' });
  state.loading = true;
  await render();
  // Catalog URL persistence clears the initial query before the request resolves.
  state.params = new URLSearchParams();
  state.loading = false;
  await render();
  expect(state.lookup).toHaveBeenLastCalledWith('Fixture.App', 'older');
  expect(state.editor.mock.calls.at(-1)![0]).toMatchObject({ isDeployed: true, exactDeployment: true, intuneAppId: 'older' });
  await act(async () => editor()!.querySelector('button')!.click());
  await select();
  expect(state.editor.mock.calls.at(-1)![0].isDeployed).toBe(false);
});
it('never opens defaults for a missing exact deployment', async () => {
  state.params = new URLSearchParams('deploy=Fixture.App&intuneAppId=missing');
  Object.assign(state.config, { isError: false, error: null });
  await render();
  expect(editor()).toBeNull();
  expect(alert()?.textContent).toContain('No saved configuration');
});

it('removes the old editor on a tenant switch while the exact app is resolving', async () => {
  state.params = new URLSearchParams('deploy=Fixture.App&intuneAppId=older');
  Object.assign(state.config, { scopeKey: 'tenant-a', isError: false, deployedConfig: { displayName: 'First' }, intuneAppId: 'older' });
  await render(); expect(editor()).toBeTruthy();
  Object.assign(state.config, { scopeKey: 'tenant-b', isPending: true, deployedConfig: null, intuneAppId: null });
  await render(); expect(editor()).toBeNull();
  state.config.isPending = false;
  await render(); expect(editor()).toBeNull(); expect(alert()?.textContent).toContain('No saved configuration');
});

it('only offers Close when deployment history is unavailable', async () => {
  Object.assign(state.config, { historyUnavailable: true });
  await select();
  expect(alert()?.textContent).toContain('Close');
  expect(alert()?.textContent).not.toContain('Retry');
  expect(editor()).toBeNull();
});

it.each(['first opening', 'reopened', 'lookup fails again', 'request fails', 'switch package'])(
  'waits for a fresh pair on catalog Retry: %s', async scenario => {
    state.real = true;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const half = { config: { separateUpdateOnlyApp: true, assignments: [] }, intuneAppId: 'main' };
    const unavailable = { ...half, pairUnavailable: true };
    const paired = { ...half, pair: linked };
    let finish!: (response: Response) => void;
    const fetch = vi.fn();
    if (scenario !== 'first opening') fetch.mockResolvedValueOnce(Response.json(paired));
    fetch.mockResolvedValueOnce(Response.json(unavailable))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(Response.json({ ...half, intuneAppId: 'other' }));
    vi.stubGlobal('fetch', fetch);
    const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
    const open = async () => {
      await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(AppCatalogPage))));
      await act(async () => [...host.querySelectorAll('button')].find(x => x.textContent === 'Edit fixture app')!.click());
      await settle();
    };
    const props = () => state.editor.mock.calls.at(-1)![0];
    const loading = () => host.querySelector('[aria-label="Loading package details"]');
    if (scenario !== 'first opening') {
      await open();
      expect(props().pair).toEqual(linked);
      await act(async () => editor()!.querySelector('button')!.click());
    }
    await open();
    await act(async () => { props().onRetryPair(); });
    await settle();
    expect(editor()).toBeNull();
    expect(loading()).toBeTruthy();
    if (scenario === 'switch package') {
      await act(async () => loading()!.querySelector<HTMLElement>('[aria-hidden="true"]')!.click());
      const previous = state.pkg;
      try {
        state.pkg = { ...previous, id: 'Other.App' };
        await open();
        expect(props().intuneAppId).toBe('other');
      } finally {
        state.pkg = previous;
      }
    }
    finish(scenario === 'request fails' ? Response.json({}, { status: 503 }) :
      Response.json(scenario === 'lookup fails again' ? unavailable : paired));
    await settle();
    expect(loading()).toBeNull();
    if (scenario === 'request fails') {
      expect(alert()?.textContent).toContain('Retry');
      expect(editor()).toBeNull();
    } else {
      expect(editor()).toBeTruthy();
      if (scenario === 'switch package') expect(props().intuneAppId).toBe('other');
      else if (scenario === 'lookup fails again') expect(props().onRetryPair).toBeTypeOf('function');
      else expect(props()).toMatchObject({ pair: linked, onRetryPair: undefined });
    }
    client.clear();
  }
);

it.each([
  [200, 200, 'main'], [409, 200, 'main'], [200, 503, 'main'],
  [200, 200, 'catalog'], [409, 200, 'catalog'], [200, 503, 'catalog'],
] as const)('waits for a fresh read on reopening the other app after a %i save with a %i read via %s', async (status, readStatus, entry) => {
  state.real = true;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const pair = { standard: 'main', companion: 'child' };
  const initial = [{ type: 'allUsers', intent: 'required' }, { type: 'allDevices', intent: 'updateOnly' }] as const;
  let assignments = [...initial];
  let save!: ReturnType<typeof useUpdateAppSettings>['updateSettings'];
  function Page() {
    save = useUpdateAppSettings().updateSettings;
    return createElement(AppCatalogPage);
  }
  const open = async (id: string) => {
    state.params = new URLSearchParams(id === 'catalog' ? '' : 'deploy=Fixture.App&intuneAppId=' + id);
    await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(Page, { key: id }))));
    if (id === 'catalog') await act(async () => [...host.querySelectorAll('button')].find(x => x.textContent === 'Edit fixture app')!.click());
  };
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === 'PATCH') {
      assignments = [initial[1]];
      return Response.json({ error: 'Partial failure' }, { status });
    }
    return Response.json({ intuneAppId: new URL(url, 'https://example.test').searchParams.get('intuneAppId') ?? 'main', pair, config: { assignments } });
  });
  vi.stubGlobal('fetch', fetch);
  await open(entry); await settle();
  expect(state.editor.mock.calls.at(-1)?.[0].deployedConfig.assignments).toEqual(initial);
  await act(async () => editor()!.querySelector('button')!.click());
  await open('child'); await settle();
  const draft = editor();
  expect(draft).toBeTruthy();
  await act(async () => {
    const result = save({ wingetId: 'Fixture.App', intuneAppId: 'child', pair, baselineAssignments: [...initial], assignments: [initial[1]] });
    if (status === 409) await expect(result).rejects.toThrow('Partial failure');
    else await result;
  });
  await settle();
  expect(editor()).toBe(draft);
  await act(async () => editor()!.querySelector('button')!.click());
  state.editor.mockClear();
  let finish!: (response: Response) => void;
  fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await open(entry); await settle();
  expect(state.editor).not.toHaveBeenCalled();
  finish(Response.json({ config: { assignments }, pair, intuneAppId: 'main' }, { status: readStatus }));
  await settle();
  if (readStatus === 503) {
    expect(state.editor).not.toHaveBeenCalled();
    expect(alert()?.textContent).toContain('Retry');
  } else {
    expect(state.editor.mock.calls[0][0].deployedConfig.assignments).toEqual([initial[1]]);
  }
  expect(JSON.parse(fetch.mock.calls.find(([, init]) => init.method === 'PATCH')![1].body as string).baselineAssignments).toEqual(initial);
  client.clear();
});

const ordinary = { intuneAppId: 'old-app', config: { displayName: 'Original' } };
const replaced = { intuneAppId: 'new-app', config: { displayName: 'Replacement' } };
const split = { intuneAppId: 'child', pair: linked, config: { updateOnlyCompanion: true } };

async function openOrdinaryApp() {
  state.real = true;
  vi.useFakeTimers();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const fetch = vi.fn().mockImplementation(() => Promise.resolve(Response.json(ordinary)));
  vi.stubGlobal('fetch', fetch);
  let save!: ReturnType<typeof useUpdateAppSettings>['updateSettings'];
  function Page() {
    save = useUpdateAppSettings().updateSettings;
    return createElement(AppCatalogPage);
  }
  const advance = (ms = 10) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const open = async () => {
    await act(async () => [...host.querySelectorAll('button')].find(x => x.textContent === 'Edit fixture app')!.click());
  };
  const loading = () => host.querySelector('[aria-label="Loading package details"]');
  const saveDraft = async () => {
    const { intuneAppId, pair } = state.editor.mock.calls.at(-1)![0];
    await act(async () => { await save({ wingetId: state.pkg.id, intuneAppId, pair, assignments: [] }); });
    return fetch.mock.calls.find(([, init]) => init.method === 'PATCH')!;
  };
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(Page))));
  await open();
  await advance();
  expect(state.editor.mock.calls.at(-1)?.[0].intuneAppId).toBe('old-app');
  await act(async () => editor()!.querySelector('button')!.click());
  state.editor.mockClear();
  return { open, advance, fetch, loading, saveDraft };
}

it.each([
  [replaced, '/api/intune/apps/new-app/settings'],
  [split, '/api/intune/apps/child/paired-settings'],
] as const)('saves to the current deployment after cache expiry: %s', async (fresh, endpoint) => {
  const { open, advance, fetch, saveDraft } = await openOrdinaryApp();
  await advance(120_001);
  fetch.mockResolvedValueOnce(Response.json(fresh));
  await open();
  await advance();
  const [url, init] = await saveDraft();
  expect(url).toBe(endpoint);
  expect(JSON.parse(init.body).pair).toEqual('pair' in fresh ? linked : undefined);
  expect(state.editor.mock.calls[0][0].deployedConfig).toEqual(fresh.config);
});

it('opens valid cache immediately and keeps the draft and target when it expires', async () => {
  const { open, advance, fetch, loading, saveDraft } = await openOrdinaryApp();
  await open();
  const initial = editor();
  expect(initial).toBeTruthy();
  expect(loading()).toBeNull();
  await typeDraft();
  await advance(120_001);
  expect(editor()).toBe(initial);
  expect(loading()).toBeNull();
  expect(host.querySelector<HTMLInputElement>('[data-draft]')?.value).toBe('Unsaved');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect((await saveDraft())[0]).toBe('/api/intune/apps/old-app/settings');
});

it('blocks an expired configuration when the reopening read fails', async () => {
  const { open, advance, fetch, loading } = await openOrdinaryApp();
  await advance(120_001);
  fetch.mockResolvedValueOnce(Response.json({}, { status: 503 }));
  await open();
  await advance();
  expect(state.editor).not.toHaveBeenCalled();
  expect(loading()).toBeNull();
  expect(alert()?.textContent).toContain('Retry');
});

it('blocks expired data while offline and opens the refreshed app on reconnect', async () => {
  const { open, advance, fetch, loading } = await openOrdinaryApp();
  await advance(120_001);
  onlineManager.setOnline(false);
  fetch.mockResolvedValueOnce(Response.json(replaced));
  await open();
  await advance();
  expect(state.editor).not.toHaveBeenCalled();
  expect(loading()).toBeNull();
  expect(alert()?.textContent).toContain('Close');
  await act(async () => onlineManager.setOnline(true));
  await advance();
  expect(state.editor.mock.calls[0][0].intuneAppId).toBe('new-app');
});

it('waits for the new opening if closed during an expired read', async () => {
  const { open, advance, fetch, loading } = await openOrdinaryApp();
  await advance(120_001);
  let finish!: (response: Response) => void;
  fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(Response.json(replaced));
  await open();
  await advance();
  expect(loading()).toBeTruthy();
  await act(async () => loading()!.querySelector<HTMLElement>('[aria-hidden="true"]')!.click());
  await open();
  finish(Response.json(ordinary));
  await advance();
  expect(state.editor.mock.calls[0][0].intuneAppId).toBe('new-app');
});

const currentEditor = () => state.editor.mock.calls.at(-1)![0];

it('33 keeps the editor available for retry when an incomplete removal refreshes badges', async () => {
  Object.assign(state.config, { isError: false, deployedConfig: { displayName: 'Saved' } });
  await select();
  await typeDraft();
  await act(async () => currentEditor().onStopTrackingOpenChange(true));
  state.deployed = false;
  await render();
  await act(async () => currentEditor().onStopTrackingOpenChange(false));
  expect(currentEditor().onStopTracking).toBeTypeOf('function');
  expect(host.querySelector<HTMLInputElement>('[data-draft]')?.value).toBe('Unsaved');
});

it('32 closes the draft, announces success and focuses a catalog heading', async () => {
  Object.assign(state.config, { isError: false, deployedConfig: { displayName: 'Saved' } });
  await select();
  await typeDraft();
  await act(async () => currentEditor().onStopTracking(true));
  expect(editor()).toBeNull();
  const status = [...host.querySelectorAll('[role=status]')].find(node => node.textContent?.includes('no longer tracks'));
  expect(status?.textContent).toContain('The app is still in Intune');
  expect(status?.textContent).toContain('An update had already started');
  await vi.waitFor(() => expect(document.activeElement?.tagName).toMatch(/^H[12]$/));
});

it.each(['ordinary', 'split', 'exact', 'reopen', 'scope', 'refresh'])('start over isolates the editor for %s', async scenario => {
  const saved = { displayName: 'Saved', separateUpdateOnlyApp: scenario === 'split' };
  Object.assign(state.config, { isError: false, deployedConfig: saved, intuneAppId: 'main',
    pair: scenario === 'split' ? linked : undefined });
  if (scenario === 'exact') {
    state.params = new URLSearchParams('deploy=Fixture.App&intuneAppId=main');
    await render();
  } else await select();
  await typeDraft();
  expect(currentEditor().onStopTracking).toBeTypeOf('function');
  expect(currentEditor().onStartOver).toBeTypeOf('function');
  await act(async () => currentEditor().onStartOver());
  expect(host.querySelector<HTMLInputElement>('[data-draft]')?.value).toBe('');
  expect(currentEditor()).toMatchObject({ isDeployed: false, startedOver: true, exactDeployment: false,
    deployedConfig: null, intuneAppId: null });
  expect(currentEditor().pair).toBeUndefined();
  expect(currentEditor().onStopTracking).toBeUndefined();
  expect(currentEditor().onStartOver).toBeUndefined();
  if (scenario === 'reopen') {
    await act(async () => currentEditor().onClose());
    await select();
    expect(currentEditor()).toMatchObject({ isDeployed: true, deployedConfig: saved });
  } else if (scenario === 'scope') {
    Object.assign(state.config, { scopeKey: 'other', deployedConfig: { displayName: 'Other' } });
    await render();
    expect(currentEditor()).toMatchObject({ isDeployed: true, deployedConfig: { displayName: 'Other' } });
  } else if (scenario === 'refresh') {
    Object.assign(state.config, { isError: true, error: new Error('offline') });
    await render();
    expect(currentEditor().startedOver).toBe(true);
    expect(alert()).toBeNull();
  }
});

it.each(['CUSTOM.Example', 'intuneget.Curated.Example'])('does not offer start over for %s without saved settings', async id => {
  const previous = state.pkg.id;
  try {
    state.pkg.id = id;
    Object.assign(state.config, { isError: false });
    await select();
    expect(currentEditor().onStartOver).toBeUndefined();
  } finally {
    state.pkg.id = previous;
  }
});

it.each(['custom', 'curated', 'new'])('does not offer start over for %s', async sourceType => {
  state.deployed = sourceType !== 'new';
  Object.assign(state.config, { isError: false, deployedConfig: state.deployed ? { sourceType } : null });
  await select();
  expect(typeof currentEditor().onStopTracking).toBe(state.deployed ? 'function' : 'undefined');
  expect(currentEditor().onStartOver).toBeUndefined();
});
