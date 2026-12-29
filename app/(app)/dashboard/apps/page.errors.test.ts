// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { NormalizedPackage } from '@/types/winget';

const state = vi.hoisted(() => ({
  user: { id: 'me', tenantId: 'home' }, tenant: 'selected', lookup: vi.fn(), bulkAdd: vi.fn(),
  params: new URLSearchParams('q=fixture'), observers: [] as IntersectionObserverCallback[] }));
vi.mock('@/hooks/useMicrosoftAuth', () => ({ useMicrosoftAuth: () => ({
  user: state.user, isAuthenticated: true, getAccessToken: async () => 'fixture',
}) }));
vi.mock('@/hooks/useMspOptional', () => ({ useMspOptional: () => ({ isMspUser: true, selectedTenantId: state.tenant }) }));
vi.mock('next/navigation', () => ({ useSearchParams: () => state.params }));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('next/link', () => ({ default: ({ children }: { children: ReactNode }) => createElement('span', null, children) }));
vi.mock('gt-next', () => ({ T: ({ children }: { children: ReactNode }) => children, Var: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/components/providers/UserSettingsProvider', () => ({ useUserSettings: () => ({ settings: { viewMode: 'grid' }, setViewMode: vi.fn() }) }));
vi.mock('@/hooks/use-near-viewport', () => ({ useNearViewport: () => ({ ref: { current: null }, near: false }) }));
vi.mock('@/hooks/use-deployed-packages', () => ({ useDeployedPackages: () => ({ deployedSet: new Set() }) }));
vi.mock('@/hooks/use-tenant-deployments', () => ({ useTenantDeployments: () => ({ tenantDeployments: new Map() }) }));
vi.mock('@/hooks/use-deployed-config', () => ({ useDeployedConfig: state.lookup }));
vi.mock('@/hooks/use-bulk-add', () => ({ useBulkAdd: () => ({ bulkAdd: state.bulkAdd }) }));
vi.mock('@/hooks/use-qa', () => ({ useQaStatuses: () => ({ data: { statuses: {} } }) }));
vi.mock('@/hooks/use-curated-releases', () => ({ useCuratedReleases: () => ({ data: null }) }));
vi.mock('@/components/FeaturedApps', () => ({ FeaturedApps: () => null }));
vi.mock('@/components/AppCollection', () => ({ AppCollection: () => null }));
vi.mock('@/components/AppSearch', () => ({ AppSearch: () => null }));
vi.mock('@/components/AppCard', () => ({ AppCard: (props: {
  package: NormalizedPackage; isDeployed: boolean; isBulkSelectMode: boolean;
  onSelect: (pkg: NormalizedPackage) => void; onBulkToggle: (pkg: NormalizedPackage) => void;
}) => createElement('button', {
  key: props.package.id, 'data-card': props.package.id, 'data-deployed': props.isDeployed,
  onClick: () => (props.isBulkSelectMode ? props.onBulkToggle : props.onSelect)(props.package),
}, props.package.name) }));
vi.mock('@/components/AppListItem', () => ({ AppListItem: () => null }));
vi.mock('@/components/VirtualAppList', () => ({ APP_GRID_TEMPLATE_COLUMNS: '', VirtualAppList: ({ items, renderItem }: { items: NormalizedPackage[]; renderItem: (pkg: NormalizedPackage) => ReactNode }) => items.map(renderItem) }));
import AppCatalogPage from './page';

let root: Root;
let host: HTMLDivElement;
let client: QueryClient;
const response = (body: object, status = 200) => new Response(JSON.stringify(body), { status });
const pkg = { id: 'Fixture.App', name: 'Fixture catalog row', publisher: 'Fixture', version: '1.0' };
const page = (offset = 0, hasMore = false) => ({ packages: [pkg], count: 1, total: hasMore ? 2 : 1, offset, limit: 20, hasMore });
let read: (url: string) => Promise<Response>;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.params = new URLSearchParams('q=fixture');
  state.user = { id: 'me', tenantId: 'home' };
  state.tenant = 'selected';
  state.lookup.mockReset().mockReturnValue({ deployedConfig: null, isLoading: false });
  state.bulkAdd.mockReset().mockResolvedValue({ succeeded: [], failed: [] });
  state.observers = [];
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: IntersectionObserverCallback) { state.observers.push(callback); }
    observe() {} unobserve() {} disconnect() {}
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  read = async () => response({}, 500);
  fetchMock = vi.fn(async (url: string) => url.startsWith('/api/winget/categories')
    ? response({ categories: [{ category: 'tools', count: 345 }], totalApps: 345 }) : read(url));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  host.remove();
  vi.unstubAllGlobals();
});
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
const render = async () => {
  await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(AppCatalogPage))));
  await settle();
};
const retry = () => host.querySelector<HTMLButtonElement>('[role="alert"] button')!;
const requests = (path: string) => fetchMock.mock.calls.filter(([url]) => String(url).startsWith(path));
it('shows an HTTP search failure and retries the same read without a false empty result', async () => {
  let fails = true;
  read = async () => fails ? response({}, 500) : response({ packages: [pkg], count: 1 });
  await render();
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(host.textContent).not.toContain('No packages matching');
  expect(retry().type).toBe('button');
  fails = false;
  await act(async () => retry().click());
  await settle();
  const calls = requests('/api/winget/search');
  expect(calls).toHaveLength(2);
  expect(calls[0][0]).toBe(calls[1][0]);
  expect(host.textContent).toContain(pkg.name);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});
it('shows a network failure without exposing private error details', async () => {
  read = async () => { throw new Error('private upstream response'); };
  await render();
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(host.textContent).not.toContain('private upstream response');
  expect(host.textContent).not.toContain('No packages matching');
});
it('keeps a successful empty search as an empty result', async () => {
  read = async () => response({ packages: [], count: 0 });
  await render();
  expect(host.textContent).toContain('No packages matching');
  expect(host.querySelector('[role="alert"]')).toBeNull();
});
it('keeps cached search rows visible and disables Retry during a retry', async () => {
  let fails = false;
  let finish!: (value: Response) => void;
  read = async () => fails ? response({}, 503) : response({ packages: [pkg], count: 1 });
  await render();
  fails = true;
  await act(async () => { await client.invalidateQueries({ queryKey: ['packages', 'search'] }); });
  await settle();
  expect(host.textContent).toContain(pkg.name);
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  read = () => new Promise(resolve => { finish = resolve; });
  await act(async () => retry().click());
  await settle();
  expect(retry().disabled).toBe(true);
  expect(host.textContent).toContain(pkg.name);
  await act(async () => finish(response({ packages: [pkg], count: 1 })));
  await settle();
  expect(host.querySelector('[role="alert"]')).toBeNull();
});
it('shows an initial browse failure with a working explicit retry', async () => {
  state.params = new URLSearchParams();
  await render();
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  read = async () => response(page());
  await act(async () => retry().click());
  await settle();
  expect(requests('/api/winget/popular')).toHaveLength(2);
  expect(host.textContent).toContain(pkg.name);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});
it('keeps loaded browse rows after a page failure and retries only on request', async () => {
  state.params = new URLSearchParams();
  let fails = true;
  read = async url => new URL(url, 'https://example.invalid').searchParams.get('offset') === '0'
    ? response(page(0, true)) : fails ? response({}, 503) : response({ ...page(1), packages: [{ ...pkg, id: 'Fixture.Next', name: 'Next fixture row' }] });
  await render();
  const intersect = () => state.observers.at(-1)!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
  await act(async () => intersect());
  await settle();
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(host.textContent).toContain(pkg.name);
  expect(host.textContent).not.toContain("You've seen all the apps");
  await act(async () => intersect());
  await settle();
  expect(requests('/api/winget/popular')).toHaveLength(2);
  fails = false;
  await act(async () => retry().click());
  await settle();
  const calls = requests('/api/winget/popular');
  expect(calls).toHaveLength(3);
  expect(calls[2][0]).toBe(calls[1][0]);
  expect(host.textContent).toContain('Next fixture row');
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it('filters catalog links using the Inventory search parameter', async () => {
 state.params = new URLSearchParams('search=Example%20App');
 read = async () => response({ packages: [pkg], count: 1 });
 await render();
 const calls = requests('/api/winget/search');
 expect(calls).toHaveLength(1);
 expect(new URL(calls[0][0], 'https://example.test').searchParams.get('q')).toBe('Example App');
});

const personal = '/api/intune/apps/deployed?include=packages';
const apps = [
  { ...pkg, name: 'Zulu', id: 'One.de', category: 'Tools', popularityRank: 1, created_at: '2021-01-01', isLocaleVariant: true, parentWingetId: 'One' },
  { ...pkg, name: 'Alpha', id: 'Two', category: 'Tools', created_at: '2022-01-01' },
  { ...pkg, name: 'Beta', id: 'Three', category: 'Tools', popularityRank: 2, created_at: '2023-01-01' },
  { ...pkg, name: 'Outside', id: 'Four', category: 'Other', created_at: '2020-01-01' },
];
function fixture(params = 'deployed=1') {
  state.params = new URLSearchParams(params);
  read = async url => url === personal ? response({
    packages: apps, deployedWingetIds: apps.map(a => a.id), count: 4, notInCatalog: 0,
  }) : response(page());
}
const cards = () => [...host.querySelectorAll('[data-card]')].map(el => el.textContent);
const button = (text: string, scope: ParentNode = host) =>
  [...scope.querySelectorAll('button')].find(el => el.textContent?.startsWith(text))!;
const click = async (el: HTMLElement) => {
  expect(el).toBeTruthy();
  await act(async () => el.click());
  await settle();
};
const toggle = () => button('Deployed by you');

it('B9 toggles the personal list and persists only the flag', async () => {
  fixture('');
  await render();
  await click(toggle());
  expect(cards()).toEqual(['Zulu', 'Beta', 'Alpha', 'Outside']);
  expect(location.search).toBe('?deployed=1');
  expect(toggle().getAttribute('aria-pressed')).toBe('true');
  expect(host.textContent).not.toContain('Discover');
  await click(toggle());
  expect(location.search).toBe('');
  expect(cards()).toEqual([pkg.name]);
});

it('B10 restores the flag, filters publisher and category locally and applies all sorts', async () => {
  fixture('deployed=1&q=FIX&category=tools');
  await render();
  expect(cards()).toEqual(['Zulu', 'Beta', 'Alpha']);
  await click(button('A-Z'));
  expect(cards()).toEqual(['Alpha', 'Beta', 'Zulu']);
  await click(button('Newest'));
  expect(cards()).toEqual(['Beta', 'Alpha', 'Zulu']);
  expect(requests('/api/winget/search')).toHaveLength(0);
  expect(requests('/api/winget/popular')).toHaveLength(0);
  expect(host.textContent).not.toContain('345');
});

it('B11 selects visible cards and excludes hidden selections from Quick Add', async () => {
  fixture();
  await render();
  await click(host.querySelector('[aria-label="Enter selection mode"]')!);
  await click(button('Zulu'));
  await click(button('Select All'));
  expect(host.textContent).toContain('4 selected');
  await click(button('Tools'));
  expect(host.textContent).toContain('3 selected');
  await click(button('Quick Add All'));
  expect(state.bulkAdd.mock.calls[0][0].map((app: NormalizedPackage) => app.id)).toEqual(['One.de', 'Three', 'Two']);
});

it('B12 searches by id and opens the deployed variant', async () => {
  fixture('deployed=1&q=ONE.DE');
  await render();
  expect(cards()).toEqual(['Zulu']);
  expect(button('Zulu').dataset.deployed).toBe('true');
  await click(button('Zulu'));
  expect(state.lookup).toHaveBeenCalledWith('One.de', null);
});

it('B13 keeps filters on failure, retries and explains excluded items even when empty', async () => {
  fixture();
  read = async () => response({}, 500);
  await render();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Could not load your deployed apps.');
  expect(toggle()).toBeTruthy();
  read = async () => response({ packages: [], deployedWingetIds: ['Custom.One'], count: 1, notInCatalog: 1 });
  await click(retry());
  expect(requests(personal)).toHaveLength(2);
  expect(host.querySelector('[role="status"]')?.textContent).toContain('You have not deployed');
  expect(host.textContent).toContain('1 deployed app is not shown');
  expect(toggle()).toBeTruthy();
});

it('B13 resets an unmatched deployed search', async () => {
  fixture('deployed=1&q=unmatched');
  await render();
  expect(host.textContent).toContain('None of your deployed apps match these filters.');
  await click(button('Reset filters'));
  expect(location.search).toBe('');
  expect(cards()).toEqual([pkg.name]);
});

it.each(['tenant', 'home', 'account'])('B14 isolates the list on change of %s', async key => {
  fixture();
  await render();
  expect(cards()).toContain('Zulu');
  expect(requests(personal)[0][1].headers['X-MSP-Tenant-Id']).toBe('selected');
  read = () => new Promise(() => {});
  if (key === 'tenant') state.tenant = 'next';
  else state.user = { ...state.user, [key === 'home' ? 'tenantId' : 'id']: 'next' };
  await render();
  expect(cards()).toEqual([]);
  expect(host.querySelector('[role="status"]')?.textContent).toContain('Loading your deployed apps...');
});

it('B15 toggles from the mobile dialog and restores focus', async () => {
  fixture('');
  await render();
  const opener = button('Filters');
  await click(opener);
  await click(button('Deployed by you', host.querySelector('[role="dialog"]')!));
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(opener);
  expect(cards()).toContain('Zulu');
});

it.each(['', 'q=fixture'])('G16 keeps ordinary requests unchanged when off (%s)', async query => {
  fixture('deployed=0&' + query);
  await render();
  expect(cards()).toEqual([pkg.name]);
  expect(requests('/api/intune/apps/deployed')).toHaveLength(0);
  expect(requests('/api/winget/').map(([url]) => url).filter(url => !url.includes('categories'))).toEqual([
    query ? '/api/winget/search?q=fixture&limit=50&sort=popular' : '/api/winget/popular?limit=20&offset=0&sort=popular',
  ]);
});

it('rejects incomplete successful responses without rendering partial cards', async () => {
  fixture();
  read = async () => response({ packages: apps.slice(0, 1), deployedWingetIds: ['One.de', 'Two'], count: 2, notInCatalog: 0 });
  await render();
  expect(cards()).toEqual([]);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Could not load your deployed apps.');
});

it('clears bulk selections when the same app is present in a different tenant', async () => {
  fixture();
  await render();
  await click(host.querySelector('[aria-label="Enter selection mode"]')!);
  await click(button('Zulu'));
  expect(button('Quick Add All')).toBeTruthy();
  state.tenant = 'other';
  await render();
  expect(cards()).toContain('Zulu');
  expect(button('Quick Add All')).toBeUndefined();
});
