// @vitest-environment happy-dom
import { act, createElement, Suspense, startTransition } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const f = vi.hoisted(() => ({ patch: {} as Record<string, unknown>, user: { id: 'owner', tenantId: 'primary' }, tenant: 'customer-b', jobTenant: 'customer-b', jobOwner: 'owner', suspend: false, getToken: vi.fn(), fetch: vi.fn() }));
vi.mock('@/hooks/useMicrosoftAuth', () => ({ useMicrosoftAuth: () => ({ user: f.user, getAccessToken: f.getToken, signIn: vi.fn() }) }));
vi.mock('@/hooks/useMspOptional', () => ({ useMspOptional: () => ({ isMspUser: true, selectedTenantId: f.tenant, managedTenants: [{ tenant_id: 'customer-b', display_name: 'Customer B' }] }) }));
vi.mock('next/navigation', () => ({ useSearchParams: () => ({ get: () => null }), useRouter: () => ({ push: vi.fn() }) }));
vi.mock('gt-next', () => ({ T: ({ children }: { children: unknown }) => children, Var: ({ children }: { children: unknown }) => children, useGT: () => (text: string) => text, useLocale: () => 'en' }));
vi.mock('@/components/ProgressStepper', () => ({ ProgressStepper: () => { if (f.suspend) throw new Promise(() => {}); return null; } }));
vi.mock('framer-motion', async () => {
 const React = await import('react'); const cache = new Map();
 return { useReducedMotion: () => true, useInView: () => true, animate: () => ({ stop() {} }), AnimatePresence: ({ children }: { children: unknown }) => children,
 motion: new Proxy({}, { get: (_, tag: string) => {
  if (!cache.has(tag)) cache.set(tag, React.forwardRef(function MotionFixture(props: Record<string, unknown>, ref) {
   const clean = { ...props }; for (const key of ['initial','animate','exit','transition','layout','whileHover','whileTap','variants','custom']) delete clean[key];
   return React.createElement(tag, { ...clean, ref });
  })); return cache.get(tag);
 } }) };
});
import UploadsPage from './page';
let root: Root;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => {
 f.patch = {}; f.user = { id: 'owner', tenantId: 'primary' }; f.tenant = 'customer-b'; f.jobTenant = 'customer-b'; f.jobOwner = 'owner'; f.suspend = false;
 f.getToken.mockReset().mockResolvedValue('fixture-token'); f.fetch.mockReset().mockImplementation(async (_url: string, options?: RequestInit) => options?.method === 'POST' ? Response.json({ success: true, jobs: [{ id: 'new-job' }] }) : Response.json({ jobs: [{ id: 'job', user_id: f.jobOwner, tenant_id: f.jobTenant, display_name: 'Example app', publisher: 'Example', winget_id: 'Example.App', version: '1', architecture: 'x64', installer_type: 'msi', status: 'failed', progress_percent: 0, created_at: '2026-11-13T00:00:00Z', updated_at: '2026-11-13T00:00:00Z', package_config: { wingetId: 'Example.App', assignments: [] }, ...f.patch }] }));
 vi.stubGlobal('fetch', f.fetch); const node = document.createElement('div'); document.body.append(node); root = createRoot(node);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ''; vi.unstubAllGlobals(); vi.clearAllMocks(); });
async function render() { await act(async () => root.render(createElement(Suspense, { fallback: 'Loading fixture' }, createElement(UploadsPage)))); }
function retry() { const b = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Retry safely'); expect(b).toBeDefined(); return b!; }
const posts = () => f.fetch.mock.calls.filter(([, options]) => options?.method === 'POST');
it('retries a customer job in its original tenant and names the destination', async () => {
 await render(); expect(document.body.textContent).toContain('Tenant: Customer B'); await act(async () => retry().click());
 expect(posts()).toHaveLength(1); expect(posts()[0][1].headers['X-MSP-Tenant-Id']).toBe('customer-b');
 expect(JSON.parse(posts()[0][1].body)).toMatchObject({ retryJobId: 'job', items: [{ wingetId: 'Example.App' }] });
});
it('refuses a retry when the selected tenant differs from the job tenant', async () => {
 f.tenant = 'customer-a'; await render(); await act(async () => retry().click()); expect(posts()).toHaveLength(0); expect(document.body.textContent).toContain('Select the original tenant');
});
it('refuses an old card after another account signs in', async () => {
 f.jobOwner = 'another-owner'; await render(); await act(async () => retry().click()); expect(posts()).toHaveLength(0);
});
it('rechecks the current tenant after token acquisition', async () => {
 await render(); let resolve!: (token: string) => void; f.getToken.mockImplementationOnce(() => new Promise<string>(r => { resolve = r; }));
 await act(async () => retry().click()); f.tenant = 'customer-a'; await render(); await act(async () => resolve('fixture-token')); expect(posts()).toHaveLength(0);
});
it('does not guess a destination for a job without a stored tenant', async () => {
 f.jobTenant = ''; await render(); await act(async () => retry().click()); expect(posts()).toHaveLength(0);
});

it('keeps the committed retry scope when React suspends a different tenant render', async () => {
 await render(); let resolve!: (token: string) => void; f.getToken.mockImplementationOnce(() => new Promise<string>(r => { resolve = r; }));
 await act(async () => retry().click());
 f.tenant = 'customer-a'; f.suspend = true;
 await act(async () => { startTransition(() => root.render(createElement(Suspense, { fallback: 'Loading fixture' }, createElement(UploadsPage)))); });
 expect(document.body.textContent).toContain('Example app');
 await act(async () => resolve('fixture-token'));
 expect(posts()).toHaveLength(1); expect(posts()[0][1].headers['X-MSP-Tenant-Id']).toBe('customer-b');
});

it('creates a duplicate app only after confirmation, and cancellation sends nothing', async () => {
 f.fetch.mockImplementation(async (_url: string, options?: RequestInit) => options?.method === 'POST' ? Response.json({ success:true,jobs:[{id:'new-job'}] }) : Response.json({jobs:[{id:'job',user_id:'owner',tenant_id:'customer-b',display_name:'Example app',publisher:'Example',winget_id:'Example.App',version:'1',architecture:'x64',installer_type:'msi',status:'duplicate_skipped',progress_percent:0,created_at:'2026-11-13T00:00:00Z',updated_at:'2026-11-13T00:00:00Z',error_details:{existingVersion:'1'},package_config:{wingetId:'Example.App',assignments:[]}}]}));
 await render();
 const button=(text:string)=>[...document.querySelectorAll('button')].find(b=>b.textContent?.trim()===text)!;
 await act(async()=>button('Deploy as new app anyway').click());
 expect(posts()).toHaveLength(0);expect(document.querySelector('[role="dialog"]')).not.toBeNull();
 await act(async()=>button('Keep existing app').click());expect(posts()).toHaveLength(0);
 await act(async()=>button('Deploy as new app anyway').click());
 await act(async()=>button('Deploy as new app').click());
 expect(posts()).toHaveLength(1);expect(JSON.parse(posts()[0][1].body).forceCreate).toBe(true);
});


vi.mock('@/components/EspProfileSelector', () => ({ EspProfileSelector: () => null }));
it.each([
  [{}, true],
  [{ user_id: 'other' }, false],
  [{ tenant_id: 'other' }, false],
  [{ tenant_id: null }, false],
  [{ app_source: 'store' }, false],
  [{ package_config: { appSource: 'store' } }, false],
  [{ package_config: { sourceType: 'custom' } }, false],
  [{ winget_id: 'Custom.Example.App' }, false],
  [{ winget_id: 'IntuneGet.Curated.Firefox' }, false],
  [{ status: 'completed' }, false],
  [{ intune_app_id: null }, false],
  [{ intune_app_url: null }, true],
])('offers editing only for my deployed catalog app in the selected tenant (%j)', async (override, visible) => {
  f.fetch.mockImplementation(async () => Response.json({ jobs: [{
    id: 'job', user_id: 'owner', tenant_id: 'customer-b', display_name: 'Example app',
    publisher: 'Example', winget_id: 'Example.App', version: '1', architecture: 'x64',
    installer_type: 'msi', status: 'deployed', progress_percent: 100,
    created_at: '2026-11-13T00:00:00Z', updated_at: '2026-11-13T00:00:00Z',
    intune_app_id: 'older&app', intune_app_url: 'https://example.test/older', package_config: {}, ...override,
  }] }));
  await render();
  const link = [...document.links].find(a => a.textContent?.includes('Edit app in IntuneGet'));
  expect(link?.getAttribute('href')).toBe(visible ? '/dashboard/apps?deploy=Example.App&intuneAppId=older%26app' : undefined);
});

it('links each deployed member of a pair to its own Intune app', async () => {
  const pair = ['standard', 'companion'].map((role, index) => ({
    id: role, user_id: 'owner', tenant_id: 'customer-b', display_name: 'Example app',
    publisher: 'Example', winget_id: 'Example.App', version: '1', architecture: 'x64',
    installer_type: 'msi', status: 'deployed', progress_percent: 100,
    created_at: '2026-11-13T00:00:00Z', updated_at: '2026-11-13T00:00:00Z',
    intune_app_id: role, package_config: index ? { updateOnlyCompanion: true } : { separateUpdateOnlyApp: true },
  }));
  f.fetch.mockImplementation(async () => Response.json({ jobs: pair }));
  await render();
  const links = [...document.links].filter(a => a.textContent?.includes('Edit app in IntuneGet'));
  expect(links.map(a => a.getAttribute('href'))).toEqual([
    '/dashboard/apps?deploy=Example.App&intuneAppId=standard',
    '/dashboard/apps?deploy=Example.App&intuneAppId=companion',
  ]);
});

it.each(['failed', 'deployed', 'unknown'])('sends only the saved %s checkpoint for local recovery', async scenario => {
 const status = scenario === 'unknown' ? 'failed' : scenario;
 f.patch = { status, packager_id: 'worker', intune_app_id: 'app', warnings: ['Assignments could not be confirmed. Check the published app in Intune.'] };
 if (scenario === 'unknown') Object.assign(f.patch, { error_code: 'WORKFLOW_RESULT_UNKNOWN',
   error_details: { localActivationAppId: 'app', localActivationVersion: '9' } });
 await render();
 const label = status === 'failed' ? 'Retry safely' : 'Retry configuration on this app';
 const button = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === label);
 expect(button).toBeDefined();
 await act(async () => button!.click());
 expect(JSON.parse(posts()[0][1].body)).toEqual({ resumeLocal: { jobId: 'job', status, updatedAt: '2026-11-13T00:00:00Z' } });
 expect(posts()[0][1].headers['X-MSP-Tenant-Id']).toBe('customer-b');
});

it.each(['retained_existing_app', 'activation_refused', 'committed_not_activated', 'activation_unconfirmed', 'content_commit_unconfirmed', 'retained_commit_outcome_uncertain'])(
  'checks the content update outcome before offering a retry for %s', async intuneResourceState => {
    const targetIntuneAppId = '11111111-1111-4111-8111-111111111111';
    f.patch = { callback_run_id: '123', upload_started_at: 'earlier', progress_percent: 70,
      package_config: { wingetId: 'Example.App', updateMode: 'sameApp', targetIntuneAppId, updateOnlyCompanion: true },
      error_details: { intuneResourceState } };
    await render();
    if (intuneResourceState === 'retained_existing_app' || intuneResourceState === 'activation_refused') {
      await act(async () => retry().click());
      expect(JSON.parse(posts()[0][1].body)).toMatchObject({
        retryCompanionJobId: 'job', items: [{ updateMode: 'sameApp', targetIntuneAppId }],
      });
    } else {
      expect(document.body.textContent).toContain('may already exist in Intune');
      expect(document.body.textContent).not.toContain('Retry safely');
    }
  });

it.each([
 { packager_id: 'worker', upload_started_at: 'earlier' },
 { callback_run_id: '123', error_details: { intuneResourceState: 'content_commit_unconfirmed' } },
 { callback_run_id: '123', progress_percent: 70 },
])('holds ordinary uploads with uncertain publication %j', async evidence => {
 f.patch = { ...evidence, package_config: { wingetId: 'Example.App', startOver: true, forceCreate: true } };
 await render();
 expect(document.body.textContent).toContain('Check Intune before deploying it again.');
 expect(document.body.textContent).not.toContain('Retry safely');
});

it.each(['create_refused', 'retained_existing_app'])('sends the original job for a confirmed %s', async intuneResourceState => {
 f.patch = { callback_run_id: '123', upload_started_at: 'earlier', error_details: { intuneResourceState },
   package_config: { wingetId: 'Example.App', updateMode: intuneResourceState === 'create_refused' ? 'create' : 'sameApp' } };
 await render();
 await act(async () => retry().click());
 expect(JSON.parse(posts()[0][1].body)).toMatchObject({ retryJobId: 'job', forceCreate: false });
});

it.each([{ is_auto_update: true }, { auto_update_policy_id: 'policy' }])(
  'directs a failed automatic deployment to its policy instead of submitting a partial cart %j', async policy => {
    f.patch = { ...policy, package_config: { assignments: [], autoUpdateHistoryId: 'history' } };
    await render();
    expect(document.body.textContent).not.toContain('Retry safely');
    const link = [...document.links].find(a => a.textContent?.includes('Review in App Updates'));
    expect(link?.getAttribute('href')).toBe('/dashboard/updates');
    expect(posts()).toHaveLength(0);
  });

it('does not fall back to a new deployment for automatic checkpoints', async () => {
 f.patch = { packager_id: 'worker', intune_app_id: 'app', is_auto_update: true };
 await render();
 expect(document.body.textContent).not.toContain('Retry safely');
});

it('asks for an Intune check before a fresh deployment when publication is uncertain', async () => {
  f.patch = { status: 'failed', error_code: 'WORKFLOW_RESULT_UNKNOWN',
    error_message: 'The app may already exist in Intune. Check Intune before redeploying.' };
  await render();
  expect(document.body.textContent).toContain('Check Intune before redeploying.');
  expect(document.body.textContent).not.toContain('Retry safely');
});
