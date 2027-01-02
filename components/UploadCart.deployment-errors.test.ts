// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.hoisted(() => {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } });
});
const mocks = vi.hoisted(() => ({ push: vi.fn(), success: vi.fn(), warning: vi.fn() }));
const auth = vi.hoisted(() => ({
  isAuthenticated: true, user: { id: 'test-user', tenantId: 'test-tenant' },
  getAccessToken: vi.fn().mockResolvedValue('test-token'),
}));
vi.mock('@/hooks/useMicrosoftAuth', () => ({ useMicrosoftAuth: () => auth }));
vi.mock('@/hooks/useMspOptional', () => ({ useMspOptional: () => ({ isMspUser: false, selectedTenantId: null }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('sonner', () => ({ toast: { success: mocks.success, warning: mocks.warning } }));
vi.mock('@/components/AdminConsentBanner', () => ({ clearConsentPending: vi.fn(), isConsentPending: () => false }));
import { UploadCart } from './UploadCart';
import { useCartStore } from '@/stores/cart-store';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import type { StoreCartItem, Win32CartItem } from '@/types/upload';

const storeItem: StoreCartItem = {
  id: 'store-app', addedAt: '2026-12-11', appSource: 'store', wingetId: '9NZVDKPMR9RD', packageIdentifier: '9NZVDKPMR9RD',
  displayName: 'Store App', publisher: 'Example', version: 'latest', installExperience: 'user',
};
const item: Win32CartItem = {
  id: 'test-app', addedAt: '2026-10-08', appSource: 'win32', wingetId: 'Example.App',
  displayName: 'Example App', publisher: 'Example', version: '1.0', architecture: 'x64', installScope: 'machine',
  installerType: 'msi', installerUrl: 'https://example.test/app.msi', installerSha256: 'a'.repeat(64),
  installCommand: 'install', uninstallCommand: 'uninstall', detectionRules: [], psadtConfig: DEFAULT_PSADT_CONFIG,
};
let root: Root | undefined;
let client: QueryClient | undefined;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(async () => {
  await act(async () => root?.unmount());
  client?.clear();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const consentOk = { verified: true, tenantId: 'test-tenant' };
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); };
const buttonByText = (text: string) => [...document.querySelectorAll('button')].find(value => value.textContent?.trim() === text);

async function mount(response: Response | (() => Response), entries: (Win32CartItem | StoreCartItem)[] = [item], consent: Record<string, unknown> = consentOk, statuses = {},
  settingsCheck?: () => Response) {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/package') return typeof response === 'function' ? response() : response;
    if (url.startsWith('/api/auth/verify-consent')) return Response.json(consent);
    if (settingsCheck && url === '/api/curated-catalog/settings-verification') return settingsCheck();
    return Response.json({ statuses, tenantDeployments: [] });
  }));
  useCartStore.setState({ scope: 'fixture|test-tenant', activeScope: 'fixture|test-tenant', isOpen: true, items: entries });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const node = document.createElement('div'); document.body.append(node); root = createRoot(node);
  await act(async () => root!.render(createElement(QueryClientProvider, { client: client! }, createElement(UploadCart))));
  await settle();
}

async function deploy(response: Response | (() => Response), entries: (Win32CartItem | StoreCartItem)[] = [item]) {
  await mount(response, entries);
  const button = buttonByText('Deploy to Intune')!;
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
}

describe('deploy role refusals', () => {
  const message = 'Your account needs one of these roles in your organization.';

  it('shows the explanation without advice about the app', async () => {
    await deploy(Response.json({ code: 'DEPLOY_ROLE_REQUIRED', error: 'You need a deploy role for this action', message }, { status: 403 }));
    const alert = document.querySelector('[role="alert"]')!.textContent;
    expect(alert).toContain(message);
    expect(alert).toContain('No packaging pipeline was started');
    expect(alert).not.toContain('trusted WinGet manifest');
  });

  it.each([
    ['DEPLOY_ROLE_REQUIRED', 403, 1],
    ['DEPLOY_ACCESS_UNAVAILABLE', 503, 2],
  ])('shows a %s refusal of the settings check for a cart with a curated app', async (code, status, checks) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      await mount(Response.json({}), [{ ...item, sourceType: 'curated' } as Win32CartItem], consentOk, {},
        () => Response.json({ code, error: 'Refused', message }, { status }));
      const retryable = code === 'DEPLOY_ACCESS_UNAVAILABLE';
      expect(document.body.textContent).toContain(message);
      expect(document.body.textContent?.includes('You need a deploy role')).toBe(!retryable);
      expect(document.body.textContent).not.toContain('Retry the check before deploying');
      expect(Boolean(buttonByText('Retry settings check'))).toBe(retryable);
      expect(Boolean(buttonByText('Awaiting verification'))).toBe(retryable);
      if (!retryable) expect(document.body.textContent).not.toContain('Checking settings');

      await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
      await settle();
      expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === '/api/curated-catalog/settings-verification')).toHaveLength(checks);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('deployment result presentation', () => {
  it.each(['SAME_APP_RUN_AS_ACCOUNT_CHANGE', 'MANIFEST_CHANGED'])('shows recovery advice for %s', async code => {
    await deploy(Response.json({ code, error: 'Deployment blocked', retryable: false,
      package: { wingetId: item.wingetId, displayName: item.displayName, version: item.version } }, { status: 409 }));
    const alert = document.querySelector('[role="alert"]')!.textContent;
    if (code === 'SAME_APP_RUN_AS_ACCOUNT_CHANGE') {
      expect(alert).toContain('as a new app');
      expect(alert).not.toContain('trusted WinGet manifest');
    } else {
      expect(alert).toContain('trusted WinGet manifest');
    }
  });

  it('explains a run account change returned as an individual dispatch failure', async () => {
    await deploy(Response.json({ jobs: [], errors: [{ wingetId: item.wingetId,
      code: 'SAME_APP_RUN_AS_ACCOUNT_CHANGE', error: 'private upstream text' }] }));
    const alert = document.querySelector('[role="alert"]')!.textContent;
    expect(alert).toContain('as a new app');
    expect(alert).not.toContain('private upstream text');
  });

  it('shows the fixed failure reason for its app and retains the cart without claiming no Intune changes', async () => {
    await deploy(Response.json({ success: false, jobs: [], errors: [{ wingetId: item.wingetId, error: 'Packaging pipeline not configured' }], message: '0 job(s) processed, 1 failed' }));
    const alert = document.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('Example App: Packaging pipeline not configured');
    expect(alert.textContent).not.toContain('0 job(s) processed');
    expect(alert.textContent).not.toContain('no changes were made in Intune');
    expect(useCartStore.getState().items).toHaveLength(1);
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it('does not render upstream response details in the error banner', async () => {
    const privateText = 'Graph errorBody request-id=private-fixture Bearer private-fixture-token';
    await deploy(Response.json({ success: false, jobs: [], errors: [{ wingetId: item.wingetId, error: privateText }], message: privateText }));
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Example App: Could not be started');
    expect(document.body.textContent).not.toContain('private-fixture');
  });

  it('retains rejected items and offers progress without a success toast', async () => {
    const rejected = { ...item, id: 'rejected', wingetId: 'Other.App', displayName: 'Other App' };
    await deploy(Response.json({ success: true, jobs: [{ id: 'job-1', package_config: item }], errors: [{ wingetId: rejected.wingetId, error: 'Packaging pipeline not configured' }] }), [item, rejected]);
    expect(useCartStore.getState().items).toEqual([rejected]);
    expect(mocks.push).not.toHaveBeenCalled();
    expect(mocks.success).not.toHaveBeenCalled();
    expect(mocks.warning).toHaveBeenCalled();
  });

  it('marks a non-JSON server failure as an unknown outcome', async () => {
    await deploy(new Response('Unavailable', { status: 500, headers: { 'content-type': 'text/plain' } }));
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('check Deployments');
    expect(useCartStore.getState().items).toHaveLength(1);
  });
  it.each(['STORE_APP_CREATE_FAILED', 'STORE_APP_NOT_PUBLISHED', 'STORE_APP_ASSIGN_FAILED', 'STORE_APP_CATEGORY_FAILED', 'STORE_APP_DEADLINE_EXCEEDED', 'STORE_DEPLOY_FAILED'])(
    'does not allow a Store item to be resubmitted after a coded failure (%s)', async code => {
      await deploy(Response.json({ success: false, jobs: [], errors: [{ wingetId: storeItem.wingetId, itemId: storeItem.id, error: 'Failed', code, jobId: 'job-store-1' }] }), [storeItem]);
      const alert = document.querySelector('[role="alert"]')!;
      expect(alert.textContent).toContain('may already exist in Intune');
      const link = alert.querySelector('a')!;
      expect(link.getAttribute('href')).toBe('/dashboard/uploads?jobs=job-store-1');
      expect([...document.querySelectorAll('[role="status"]')].some(value => value.textContent?.includes('may already exist in Intune'))).toBe(true);
      expect(document.body.textContent).not.toContain('Retry deployment');
      expect(document.body.textContent).not.toContain('Some deployments did not start');
      // The item stays visible so the user can remove it, but it cannot be sent again.
      expect(useCartStore.getState().items).toEqual([{ ...storeItem, storeBlock: { jobId: 'job-store-1' } }]);
      const deployButton = [...document.querySelectorAll('button')].find(value => value.textContent?.trim() === 'Deploy to Intune')!;
      expect(deployButton.disabled).toBe(true);
      const requestsBefore = vi.mocked(fetch).mock.calls.filter(([url]) => url === '/api/package').length;
      await act(async () => deployButton.click());
      expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === '/api/package')).toHaveLength(requestsBefore);
      expect(mocks.success).not.toHaveBeenCalled();
    });

  it('keeps a Store item retryable when no Intune app was created (no error code)', async () => {
    await deploy(Response.json({ success: false, jobs: [], errors: [{ wingetId: storeItem.wingetId, itemId: storeItem.id, error: 'Token acquisition failed: no token' }] }), [storeItem]);
    expect(useCartStore.getState().items).toEqual([storeItem]);
    expect(document.body.textContent).toContain('Retry deployment');
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Some deployments did not start');
  });

  it('keeps the cart open with the recovery link when a Store failure comes with a started deployment', async () => {
    await deploy(Response.json({ success: true, jobs: [{ id: 'job-1', package_config: item }], errors: [{ wingetId: storeItem.wingetId, itemId: storeItem.id, error: 'Failed', code: 'STORE_APP_ASSIGN_FAILED', jobId: 'job-store-1' }] }), [item, storeItem]);
    expect(useCartStore.getState().items).toEqual([{ ...storeItem, storeBlock: { jobId: 'job-store-1' } }]);
    expect(document.querySelector('[role="alert"] a')?.getAttribute('href')).toBe('/dashboard/uploads?jobs=job-store-1');
    expect(useCartStore.getState().isOpen).toBe(true);
    expect(mocks.push).not.toHaveBeenCalled();
    expect(mocks.success).not.toHaveBeenCalled();
    expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('1 deployment started'), expect.anything());
  });

  it('marks only the Store item named by the error, not its user or system sibling or a Win32 item with the same id', async () => {
    const system: StoreCartItem = { ...storeItem, id: 'store-system', installExperience: 'system' };
    const win32Same: Win32CartItem = { ...item, id: 'win32-same', wingetId: storeItem.wingetId, displayName: 'Win32 Same' };
    await deploy(Response.json({ success: false, jobs: [], errors: [
      { wingetId: storeItem.wingetId, itemId: system.id, error: 'Failed', code: 'STORE_APP_ASSIGN_FAILED', jobId: 'job-system' },
      { wingetId: storeItem.wingetId, itemId: storeItem.id, error: 'Token acquisition failed' },
      { wingetId: storeItem.wingetId, error: 'Packaging pipeline not configured' },
    ] }), [storeItem, system, win32Same]);
    const items = useCartStore.getState().items;
    expect(items.find(value => value.id === system.id)).toMatchObject({ storeBlock: { jobId: 'job-system' } });
    expect(items.find(value => value.id === storeItem.id)).not.toHaveProperty('storeBlock');
    expect(items.find(value => value.id === win32Same.id)).not.toHaveProperty('storeBlock');
    expect([...document.querySelectorAll('[role="status"]')].filter(value => value.textContent?.includes('may already exist in Intune'))).toHaveLength(1);
    expect(document.querySelector('[role="alert"] a')?.getAttribute('href')).toBe('/dashboard/uploads?jobs=job-system');
  });

  it('persists the block with the cart item and keeps it after a reload', async () => {
    await deploy(Response.json({ success: false, jobs: [], errors: [{ wingetId: storeItem.wingetId, itemId: storeItem.id, error: 'Failed', code: 'STORE_APP_CREATE_FAILED', jobId: 'job-store-1' }] }), [storeItem]);
    const saved = localStorage.getItem('intuneget-cart')!;
    expect(JSON.parse(saved).state.items[0].storeBlock).toEqual({ jobId: 'job-store-1' });

    await act(async () => root?.unmount());
    root = undefined;
    document.body.innerHTML = '';
    useCartStore.setState({ items: [] });
    localStorage.setItem('intuneget-cart', saved);
    await act(async () => { await useCartStore.persist.rehydrate(); });
    expect(useCartStore.getState().items[0].storeBlock).toEqual({ jobId: 'job-store-1' });

    await mount(Response.json({ success: true, jobs: [] }), useCartStore.getState().items);
    expect(document.querySelector('[role="alert"] a')?.getAttribute('href')).toBe('/dashboard/uploads?jobs=job-store-1');
    expect(buttonByText('Deploy to Intune')!.disabled).toBe(true);
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === '/api/package')).toHaveLength(0);
  });

  it('keeps each blocked Store item recovery link when a later batch fails too', async () => {
    const win32Items: Win32CartItem[] = Array.from({ length: 9 }, (_, index) => ({ ...item, id: `w${index}`, wingetId: `Example.App${index}`, displayName: `Win ${index}` }));
    const storeA: StoreCartItem = { ...storeItem, id: 'store-a', wingetId: 'STOREA', packageIdentifier: 'STOREA', displayName: 'Store A' };
    const storeB: StoreCartItem = { ...storeItem, id: 'store-b', wingetId: 'STOREB', packageIdentifier: 'STOREB', displayName: 'Store B' };
    const responses = [
      Response.json({ success: true, jobs: win32Items.map(value => ({ id: `job-${value.id}`, package_config: { id: value.id } })),
        errors: [{ wingetId: 'STOREA', itemId: 'store-a', error: 'Failed', code: 'STORE_APP_ASSIGN_FAILED', jobId: 'job-a' }] }),
      Response.json({ success: false, jobs: [], errors: [{ wingetId: 'STOREB', itemId: 'store-b', error: 'Failed', code: 'STORE_APP_CREATE_FAILED', jobId: 'job-b' }] }),
    ];
    await mount(() => responses.shift()!, [storeA, ...win32Items, storeB]);
    await act(async () => buttonByText('Deploy to Intune')!.click());
    await act(async () => buttonByText('Deploy All')!.click());
    await settle();
    expect(responses).toHaveLength(0);
    const hrefs = [...document.querySelectorAll('[role="alert"] a')].map(link => link.getAttribute('href'));
    expect(hrefs).toEqual(['/dashboard/uploads?jobs=job-a', '/dashboard/uploads?jobs=job-b']);
    const rows = [...document.querySelectorAll('[role="alert"] li')];
    expect(rows.find(row => row.textContent?.includes('Store A'))?.querySelector('a')?.getAttribute('href')).toBe('/dashboard/uploads?jobs=job-a');
    expect(rows.find(row => row.textContent?.includes('Store B'))?.querySelector('a')?.getAttribute('href')).toBe('/dashboard/uploads?jobs=job-b');
  });

  it('keeps the permission action enabled while a Store item is blocked, and blocks only deploy', async () => {
    const blocked: StoreCartItem = { ...storeItem, storeBlock: { jobId: 'job-store-1' } };
    await mount(Response.json({ success: true, jobs: [] }), [blocked], { verified: false, error: 'network_error', message: 'Could not check' });
    const retry = buttonByText('Retry Check')!;
    expect(retry.disabled).toBe(false);
    await act(async () => retry.click());
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === '/api/package')).toHaveLength(0);
  });

  describe('pending block while a Store request is in flight', () => {
    const savedItems = () => JSON.parse(localStorage.getItem('intuneget-cart')!).state.items as (StoreCartItem | Win32CartItem)[];

    it('persists a pending block before the request is sent', async () => {
      let seenAtRequest: unknown;
      await deploy(() => {
        seenAtRequest = savedItems().map(value => ({ id: value.id, block: (value as StoreCartItem).storeBlock }));
        return Response.json({ success: false, jobs: [], errors: [{ wingetId: storeItem.wingetId, itemId: storeItem.id, error: 'Token acquisition failed' }] });
      }, [storeItem, item]);
      expect(seenAtRequest).toEqual([{ id: storeItem.id, block: { pending: true } }, { id: item.id }]);
    });

    it('keeps the block when the response is lost, shows the notice and uploads link, and allows removal', async () => {
      await mount(() => { throw new TypeError('Failed to fetch'); }, [storeItem]);
      await act(async () => buttonByText('Deploy to Intune')!.click());
      await settle();
      expect(useCartStore.getState().items[0]).toMatchObject({ id: storeItem.id, storeBlock: { pending: true } });
      expect(savedItems()[0]).toMatchObject({ storeBlock: { pending: true } });
      expect([...document.querySelectorAll('[role="status"]')].some(value => value.textContent?.includes('may already exist in Intune'))).toBe(true);
      expect(document.querySelector('[role="alert"] a[href="/dashboard/uploads"]')).not.toBeNull();
      expect(buttonByText('Deploy to Intune')!.disabled).toBe(true);
      const requests = vi.mocked(fetch).mock.calls.filter(([url]) => url === '/api/package').length;
      await act(async () => buttonByText('Deploy to Intune')!.click());
      expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === '/api/package')).toHaveLength(requests);
      await act(async () => (document.querySelector(`[aria-label="Remove ${storeItem.displayName} from cart"]`) as HTMLButtonElement).click());
      expect(useCartStore.getState().items).toEqual([]);
    });

    it('keeps the block through a reload during the request', async () => {
      await mount(() => new Response(null), [storeItem]);
      vi.mocked(fetch).mockImplementation((async (url: string) => {
        if (url === '/api/package') return new Promise(() => {});
        return Response.json({ verified: true, tenantId: 'test-tenant' });
      }) as typeof fetch);
      await act(async () => { buttonByText('Deploy to Intune')!.click(); });
      const saved = localStorage.getItem('intuneget-cart')!;
      expect(JSON.parse(saved).state.items[0].storeBlock).toEqual({ pending: true });

      await act(async () => root?.unmount());
      root = undefined;
      document.body.innerHTML = '';
      useCartStore.setState({ items: [] });
      localStorage.setItem('intuneget-cart', saved);
      await act(async () => { await useCartStore.persist.rehydrate(); });
      await mount(Response.json({ success: true, jobs: [] }), useCartStore.getState().items);
      expect(buttonByText('Deploy to Intune')!.disabled).toBe(true);
      expect(document.querySelector('[role="alert"] a[href="/dashboard/uploads"]')).not.toBeNull();
    });

    it('clears the pending block after a token failure (nothing was created)', async () => {
      await deploy(Response.json({ success: false, jobs: [], errors: [{ wingetId: storeItem.wingetId, itemId: storeItem.id, error: 'Token acquisition failed' }] }), [storeItem]);
      expect(useCartStore.getState().items).toEqual([storeItem]);
      expect(savedItems()[0]).not.toHaveProperty('storeBlock');
      expect(buttonByText('Retry deployment')).toBeDefined();
    });

    it('clears the pending block after a request rejected before any job was created', async () => {
      await deploy(Response.json({ error: 'Admin consent is required before deployment.' }, { status: 403 }), [storeItem]);
      expect(useCartStore.getState().items).toEqual([storeItem]);
    });

    it('keeps the pending block when the server response is an unreadable 5xx', async () => {
      await deploy(new Response('Unavailable', { status: 500, headers: { 'content-type': 'text/plain' } }), [storeItem]);
      expect(useCartStore.getState().items[0]).toMatchObject({ storeBlock: { pending: true } });
    });

    it('keeps the pending block when only a same-id Win32 item reports a definitive failure', async () => {
      const win32Same: Win32CartItem = { ...item, id: 'win32-same', wingetId: storeItem.wingetId, displayName: 'Win32 Same' };
      await deploy(Response.json({ success: false, jobs: [], errors: [
        { wingetId: storeItem.wingetId, error: 'Packaging pipeline not configured' },
      ] }), [storeItem, win32Same]);
      expect(useCartStore.getState().items.find(value => value.id === storeItem.id)).toMatchObject({ storeBlock: { pending: true } });
      expect(savedItems().find(value => value.id === storeItem.id)).toMatchObject({ storeBlock: { pending: true } });
    });

    it('removes a confirmed Store item from the cart', async () => {
      await deploy(Response.json({ success: true, jobs: [{ id: 'job-1', package_config: { id: storeItem.id } }] }), [storeItem]);
      expect(useCartStore.getState().items).toEqual([]);
    });
  });

  it('keeps a blocked Store error out of the banner for a retryable Win32 item with the same id', async () => {
    const win32Same: Win32CartItem = { ...item, id: 'win32-same', wingetId: storeItem.wingetId, displayName: 'Win32 Same' };
    await deploy(Response.json({ success: false, jobs: [], errors: [
      { wingetId: storeItem.wingetId, itemId: storeItem.id, error: 'Failed', code: 'STORE_APP_ASSIGN_FAILED', jobId: 'job-store-1' },
      { wingetId: storeItem.wingetId, itemId: win32Same.id, error: 'Packaging pipeline not configured' },
    ] }), [storeItem, win32Same]);
    const banner = [...document.querySelectorAll('[role="alert"]')].find(value => value.textContent?.includes('Some deployments did not start'))!;
    expect(banner.textContent).toContain('Win32 Same: Packaging pipeline not configured');
    expect(banner.textContent).not.toContain('Could not be started');
    expect(banner.textContent).not.toContain('Store App');
  });

  it('shows the server consent message for a rejected request', async () => {
    await deploy(Response.json({ error: 'Admin consent is required before deployment.' }, { status: 403 }));
    expect(document.body.textContent).toContain('Admin consent is required before deployment.');
    expect(useCartStore.getState().items).toHaveLength(1);
  });

});

it.each([
  ['Failed', true, 'A', false], ['Passed', true, 'A', false], ['Failed', false, 'A', true], ['Failed', true, 'B', false],
] as const)('21 B %s blocked=%s hash=%s override=%s', async (outcome, deploymentBlocked, hash, override) => {
  await mount(Response.json({}), [item], consentOk, { [item.wingetId]: {
    testedVersion: item.version, architecture: 'x64', outcome, deploymentBlocked, installerSha256: hash.repeat(64),
  } });
  expect(Boolean(buttonByText('Deploy anyway'))).toBe(override);
  expect(Boolean(buttonByText('View test details'))).toBe(hash === 'A');
  expect(document.body.textContent?.includes('on hold and cannot be deployed')).toBe(deploymentBlocked && hash === 'A');
});
