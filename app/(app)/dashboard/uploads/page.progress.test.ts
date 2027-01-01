// @vitest-environment happy-dom
import { act, createElement, Suspense } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const f = vi.hoisted(() => ({ user: { id: 'owner', tenantId: 'primary' }, tenant: 'customer-b', jobTenant: 'customer-b', jobOwner: 'owner', ids: '', getToken: vi.fn(), fetch: vi.fn() }));
vi.mock('@/hooks/useMicrosoftAuth', () => ({ useMicrosoftAuth: () => ({ user: f.user, getAccessToken: f.getToken, signIn: vi.fn() }) }));
vi.mock('@/hooks/useMspOptional', () => ({ useMspOptional: () => ({ isMspUser: true, selectedTenantId: f.tenant, managedTenants: [{ tenant_id: 'customer-b', display_name: 'Customer B' }] }) }));
vi.mock('next/navigation', () => ({ useSearchParams: () => ({ get: (key: string) => key === 'jobs' ? f.ids : null }), useRouter: () => ({ push: vi.fn() }) }));
vi.mock('gt-next', () => ({ T: ({ children }: { children: unknown }) => children, Var: ({ children }: { children: unknown }) => children, useGT: () => (text: string) => text, useLocale: () => 'en' }));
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

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12,'0');
const job = (n: number, name = 'Fixture app ' + n) => ({ id: id(n), user_id: 'owner', tenant_id: 'customer-b', display_name: name, publisher: 'Example', winget_id: 'Example.App'+n, version: '1', architecture: 'x64', installer_type: 'msi', status: 'deployed', progress_percent: 100, created_at: '2026-11-13T00:00:00Z', updated_at: '2026-11-13T00:00:00Z' });
const render = async () => { await act(async () => root.render(createElement(UploadsPage))); };
const extraCalls = () => f.fetch.mock.calls.filter(([url]) => String(url).includes('?jobId='));
beforeEach(() => { f.ids = ''; f.user = { id: 'owner', tenantId: 'primary' }; f.tenant = 'customer-b'; f.getToken.mockReset().mockResolvedValue('fixture-token'); f.fetch.mockReset(); vi.stubGlobal('fetch', f.fetch); const node = document.createElement('div'); document.body.append(node); root = createRoot(node); });
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML=''; vi.unstubAllGlobals(); vi.clearAllMocks(); vi.useRealTimers(); });
it('renders a requested owned job beyond the ordinary fifty', async () => {
 f.ids=id(51); f.fetch.mockImplementation(async (url: string) => url.includes('?jobId=') ? Response.json({ job: job(51,'Older requested app') }) : Response.json({ jobs: Array.from({length:50},(_,i)=>job(i+1)) }));
 await render(); expect(document.body.textContent).toContain('Older requested app'); expect(extraCalls()).toHaveLength(1);
});
it('loads at most four missing jobs per round and continues using the existing refresh', async () => {
 vi.useFakeTimers(); f.ids=Array.from({length:6},(_,i)=>id(i+1)).join(',');
 f.fetch.mockImplementation(async (url: string) => url.includes('?jobId=') ? Response.json({ job: job(Number(url.split('-').at(-1))) }) : Response.json({ jobs: [] }));
 await render(); expect(extraCalls()).toHaveLength(4); await act(async()=>vi.advanceTimersByTimeAsync(5000)); expect(extraCalls()).toHaveLength(6);
});
it('ignores foreign, mismatched, archived and absent jobs without a page error', async () => {
 f.ids=[1,2,3,4].map(id).join(','); f.fetch.mockImplementation(async (url: string) => {
 if(!url.includes('?jobId='))return Response.json({jobs:[]}); const n=Number(url.split('-').at(-1));
 if(n===4)return Response.json({error:'Not found'},{status:404});
 return Response.json({job:n===1?{...job(1,'Foreign fixture'),user_id:'other'}:n===2?job(99,'Mismatched fixture'):{...job(3,'Archived fixture'),archived_at:'2026-11-13T00:00:00Z'}});
 }); await render(); expect(extraCalls()).toHaveLength(4); expect(document.body.textContent).not.toMatch(/Foreign fixture|Mismatched fixture|Archived fixture|Failed to fetch/);
});
it('does not fetch highlighted jobs individually in tenant view', async () => {
 f.ids=id(51); f.fetch.mockImplementation(async(url:string)=>url.includes('?jobId=')?Response.json({job:job(51)}):Response.json({jobs:[]}));
 await render(); f.fetch.mockClear(); const button=[...document.querySelectorAll('button')].find(b=>b.textContent?.trim()==='All in tenant')!;
 await act(async()=>button.click()); expect(extraCalls()).toHaveLength(0); expect(f.fetch.mock.calls.some(([url])=>url==='/api/package?scope=tenant')).toBe(true);
});

it.each(['network', 'server'])('retries a transient %s progress lookup on the existing refresh', async (failure) => {
 vi.useFakeTimers(); f.ids=id(51); let attempts=0;
 f.fetch.mockImplementation(async (url:string) => {
  if (!url.includes('?jobId=')) return Response.json({jobs:[]});
  if (attempts++ === 0) { if(failure === 'network') throw new Error('Synthetic network failure'); return Response.json({error:'Synthetic unavailable'}, {status:503}); }
  return Response.json({job:job(51,'Recovered requested app')});
 });
 await render(); expect(extraCalls()).toHaveLength(1);
 await act(async()=>vi.advanceTimersByTimeAsync(5000));
 expect(extraCalls()).toHaveLength(2); expect(document.body.textContent).toContain('Recovered requested app');
});

it('keeps retry reads bounded while giving unread jobs a turn', async () => {
 vi.useFakeTimers(); f.ids=[1,2,3,4,5].map(id).join(',');
 f.fetch.mockImplementation(async(url:string)=>url.includes('?jobId=') ? Response.json({error:'Synthetic unavailable'},{status:503}) : Response.json({jobs:[]}));
 await render(); expect(extraCalls()).toHaveLength(4);
 await act(async()=>vi.advanceTimersByTimeAsync(5000));
 expect(extraCalls()).toHaveLength(8); expect(extraCalls().some(([url])=>String(url).endsWith(id(5)))).toBe(true);
});

it('keeps a dismissed highlighted job out of the next refreshed list', async () => {
 f.ids=id(51); let dismissed=false;
 f.fetch.mockImplementation(async(url:string) => {
  if(url==='/api/package/cancel'){dismissed=true;return Response.json({success:true});}
  if(url.includes('?jobId='))return dismissed?Response.json({error:'Not found'},{status:404}):Response.json({job:job(51,'Dismiss fixture')});
  return Response.json({jobs:[]});
 });
 await render(); expect(document.body.textContent).toContain('Dismiss fixture');
 await act(async()=>[...document.querySelectorAll('button')].find(b=>b.textContent?.trim()==='Dismiss')!.click());
 await act(async()=>[...document.querySelectorAll('button')].filter(b=>b.textContent?.trim()==='Dismiss').at(-1)!.click());
 expect(dismissed).toBe(true); expect(document.body.textContent).not.toContain('Dismiss fixture');
});

it('filters the same stopped jobs counted by the Failed card', async () => {
 f.fetch.mockResolvedValue(Response.json({ jobs: [
  { ...job(1, 'Failed fixture'), status: 'failed' },
  { ...job(2, 'Stopped fixture'), status: 'qa_failed' },
  { ...job(3, 'Cancelled fixture'), status: 'cancelled' },
 ] }));
 await render();
 const failed = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Failed')!;
 await act(async () => failed.click());
 expect(document.body.textContent).toContain('Failed fixture');
 expect(document.body.textContent).toContain('Stopped fixture');
 expect(document.body.textContent).not.toContain('Cancelled fixture');
});

it('offers Clear History when only cancelled jobs remain', async () => {
 f.fetch.mockResolvedValue(Response.json({ jobs: [{ ...job(1), status: 'cancelled' }] }));
 await render();
 expect([...document.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Clear History')).toBe(true);
});

const actionButtons = (label: string) => [...document.querySelectorAll('button')].filter(b => b.textContent?.trim() === label);
const confirmCancel = async () => {
 await act(async () => actionButtons('Cancel')[0].click());
 await act(async () => actionButtons('Cancel Upload')[0].click());
};
it('shows the automatic retry reason and scheduled time', async () => {
 const message = 'Intune did not accept the new app yet. This can happen shortly after connecting a tenant. Nothing was created. Retrying once automatically in a few minutes.';
 const nextEventAt = '2030-01-01T00:00:00.000Z';
 f.fetch.mockResolvedValue(Response.json({ jobs: [{ ...job(1), status: 'awaiting_qa', progress_percent: 0,
  qa_status: { category: 'automatic_retry', message, nextEventAt } }] }));
 await render();
 expect(document.body.textContent).toContain('Retry scheduled');
 expect(document.body.textContent).toContain(message);
 expect(document.querySelector('time[datetime="' + nextEventAt + '"]')?.textContent).toBe(new Date(nextEventAt).toLocaleString());
});
it('keeps waiting uploads cancellable when automated deployment is unavailable', async () => {
 const message = 'This version cannot be deployed automatically. Choose another version in the catalog.';
 f.fetch.mockResolvedValue(Response.json({ jobs: [{ ...job(1), status: 'awaiting_qa', progress_percent: 0,
  qa_status: { category: 'unavailable', reasonCode: 'PUBLICATION_BLOCKED', message, nextEventAt: null } }] }));
 await render();
 expect(document.body.textContent).toContain('Version not available');
 expect(document.body.textContent).toContain(message);
 expect(actionButtons('Cancel')[0].disabled).toBe(false);
 expect(actionButtons('Dismiss')).toHaveLength(0);
});
it('hides Cancel and Dismiss for teammate jobs in tenant view', async () => {
 f.fetch.mockResolvedValue(Response.json({ jobs: [{ ...job(1), user_id: 'teammate', status: 'queued' }, { ...job(2), user_id: 'teammate' }] }));
 await render(); await act(async () => actionButtons('All in tenant')[0].click());
 expect(actionButtons('Cancel')).toHaveLength(0); expect(actionButtons('Dismiss')).toHaveLength(0);
});
it('keeps owner actions available and prevents a second action while the token is pending', async () => {
 f.fetch.mockResolvedValue(Response.json({ jobs: [{ ...job(1), status: 'queued' }, { ...job(2), status: 'queued' }] }));
 await render(); let release!: (value: string | null) => void;
 f.getToken.mockImplementation(() => new Promise(resolve => { release = resolve; }));
 await confirmCancel();
 expect(actionButtons('Cancel')[0].disabled).toBe(true);
 await act(async () => actionButtons('Cancel').find(b => !b.disabled)?.click());
 await act(async () => actionButtons('Cancel Upload')[0]?.click());
 expect(document.body.textContent).toContain('Wait for the current deployment action');
 expect(f.getToken).toHaveBeenCalledTimes(2); // initial list token and one action token
 await act(async () => release(null));
 expect(actionButtons('Cancel').every(b => !b.disabled)).toBe(true);
 expect(f.fetch.mock.calls.filter(([url]) => url === '/api/package/cancel')).toHaveLength(0);
});
it('restores the owned row and clears the pending action when the server refuses it', async () => {
 f.fetch.mockImplementation(async (url: string) => url === '/api/package/cancel'
  ? Response.json({ error: 'Synthetic permission refusal' }, { status: 403 })
  : Response.json({ jobs: [{ ...job(1, 'Owned active fixture'), status: 'queued' }] }));
 await render(); await confirmCancel();
 expect(document.body.textContent).toContain('Synthetic permission refusal');
 expect(document.body.textContent).toContain('Owned active fixture');
 expect(actionButtons('Cancel')[0].disabled).toBe(false);
});

it('does not submit a second job while the first POST is pending', async () => {
 let finish!: (response: Response) => void;
 f.fetch.mockImplementation((url: string) => url === '/api/package/cancel'
  ? new Promise(resolve => { finish = resolve; })
  : Promise.resolve(Response.json({ jobs: [{ ...job(1), status: 'queued' }, { ...job(2), status: 'queued' }] })));
 await render(); await confirmCancel(); await confirmCancel();
 expect(f.fetch.mock.calls.filter(([url]) => url === '/api/package/cancel')).toHaveLength(1);
 await act(async () => finish(Response.json({ success: true })));
 expect(actionButtons('Cancel').every(b => !b.disabled)).toBe(true);
});
it('clears the pending action after a token rejection', async () => {
 f.fetch.mockResolvedValue(Response.json({ jobs: [{ ...job(1), status: 'queued' }] }));
 await render(); f.getToken.mockRejectedValueOnce(new Error('Synthetic token failure'));
 await confirmCancel();
 expect(actionButtons('Cancel')[0].disabled).toBe(false);
 expect(f.fetch.mock.calls.filter(([url]) => url === '/api/package/cancel')).toHaveLength(0);
});
it('does not send an old owner action after an account switch during token acquisition', async () => {
 f.fetch.mockResolvedValue(Response.json({ jobs: [{ ...job(1), status: 'queued' }] }));
 await render(); let release!: (value: string) => void;
 f.getToken.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
 await confirmCancel(); f.user = { id: 'other-owner', tenantId: 'primary' }; await render();
 await act(async () => release('fixture-token'));
 expect(f.fetch.mock.calls.filter(([url]) => url === '/api/package/cancel')).toHaveLength(0);
});

it('preserves refreshed rows when action token acquisition rejects', async () => {
 let rows = [{ ...job(1, 'Old snapshot'), status: 'queued' }];
 f.fetch.mockImplementation(async () => Response.json({ jobs: rows }));
 await render(); let reject!: (error: Error) => void;
 f.getToken.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
 await confirmCancel();
 rows = [{ ...job(2, 'Fresh snapshot'), status: 'queued' }];
 await act(async () => actionButtons('Refresh')[0].click());
 expect(document.body.textContent).toContain('Fresh snapshot');
 await act(async () => reject(new Error('Synthetic delayed token failure')));
 expect(document.body.textContent).toContain('Fresh snapshot');
 expect(document.body.textContent).not.toContain('Old snapshot');
 expect(f.fetch.mock.calls.filter(([url]) => url === '/api/package/cancel')).toHaveLength(0);
});
it('does not cancel stale owned rows while a newly selected tenant list is pending', async () => {
 f.fetch.mockResolvedValue(Response.json({ jobs: [{ ...job(1), status: 'queued' }] }));
 await render();
 f.getToken.mockImplementationOnce(() => new Promise(() => {}));
 f.tenant = 'customer-c'; await render();
 await confirmCancel();
 expect(document.body.textContent).toContain('Refresh deployments before cancelling');
 expect(f.fetch.mock.calls.filter(([url]) => url === '/api/package/cancel')).toHaveLength(0);
});

it.each([
 { tenant: 'customer-b', jobTenant: 'customer-c' },
 { tenant: '', jobTenant: 'customer-c' },
 { tenant: 'customer-b', jobTenant: undefined },
].flatMap(scope => [false, true].map(dismiss => ({ ...scope, dismiss }))))('allows owned jobs in a fresh mine list regardless of destination: %j', async ({ tenant, jobTenant, dismiss }) => {
 f.tenant = tenant;
 f.fetch.mockImplementation(async (url: string) => url === '/api/package/cancel'
  ? Response.json({ success: true })
  : Response.json({ jobs: [{ ...job(1), tenant_id: jobTenant, status: dismiss ? 'deployed' : 'queued' }] }));
 await render();
 if (dismiss) {
  await act(async () => actionButtons('Dismiss')[0].click());
  await act(async () => actionButtons('Dismiss').at(-1)!.click());
 } else await confirmCancel();
 const posts = f.fetch.mock.calls.filter(([url]) => url === '/api/package/cancel');
 expect(posts).toHaveLength(1);
 expect(JSON.parse(posts[0][1].body)).toEqual({ jobId: id(1), dismiss });
});
it.each(['cancel', 'dismiss'])('preserves refreshed rows and statuses after a failed %s POST', async (action) => {
 let finish!: (response: Response) => void;
 let rows = [{ ...job(1, 'Owned row'), status: action === 'cancel' ? 'queued' : 'deployed' }];
 f.fetch.mockImplementation((url: string) => url === '/api/package/cancel'
  ? new Promise(resolve => { finish = resolve; })
  : Promise.resolve(Response.json({ jobs: rows })));
 await render();
 if (action === 'cancel') await confirmCancel();
 else {
  await act(async () => actionButtons('Dismiss')[0].click());
  await act(async () => actionButtons('Dismiss').at(-1)!.click());
 }
 rows = [{ ...job(1, 'Updated owned row'), status: 'deployed' }, { ...job(2, 'New refreshed row'), status: 'deployed' }];
 await act(async () => actionButtons('Refresh')[0].click());
 await act(async () => finish(Response.json({ error: 'Synthetic POST failure' }, { status: 403 })));
 expect(document.body.textContent).toContain('Updated owned row');
 expect(document.body.textContent).toContain('New refreshed row');
 expect(document.body.textContent).toContain('Synthetic POST failure');
 expect(actionButtons('Cancel')).toHaveLength(0);
});

it('removes only a confirmed dismissed row even if the reconciliation refresh fails', async () => {
 let finish!: (response: Response) => void;
 let dismissed = false;
 let rows = [job(1, 'Dismissed fixture'), job(2, 'Original survivor')];
 f.fetch.mockImplementation((url: string) => url === '/api/package/cancel'
  ? new Promise(resolve => { finish = resolve; })
  : Promise.resolve(dismissed ? Response.json({ error: 'Synthetic refresh failure' }, { status: 503 }) : Response.json({ jobs: rows })));
 await render();
 await act(async () => actionButtons('Dismiss')[0].click());
 await act(async () => actionButtons('Dismiss').at(-1)!.click());
 rows = [job(1, 'Dismissed fixture'), job(2, 'Updated survivor'), job(3, 'New survivor')];
 await act(async () => actionButtons('Refresh')[0].click());
 dismissed = true;
 await act(async () => finish(Response.json({ success: true })));
 expect(document.body.textContent).not.toContain('Dismissed fixture');
 expect(document.body.textContent).toContain('Updated survivor');
 expect(document.body.textContent).toContain('New survivor');
 expect(document.body.textContent).toContain('Synthetic refresh failure');
});

it('shows the scanner verdict recorded by a failed job without promising another scan', async () => {
  const reason = 'VirusTotal: 1 engine flagged, rechecking daily';
  f.fetch.mockResolvedValue(Response.json({ jobs: [{
    ...job(1), status: 'qa_failed', error_code: 'QA_FAILED_EXECUTION_PROFILE',
    error_message: reason, status_message: reason, error_stage: 'validation', error_category: 'installer',
  }] }));
  await render();
  expect(document.body.textContent).toContain('This job recorded one VirusTotal engine flag for the installer.');
  expect(document.body.textContent).not.toContain('rechecking daily');
  expect(document.body.textContent).not.toContain('before the installation test ran');
  expect(document.body.textContent).not.toContain('QA_FAILED_EXECUTION_PROFILE');
  expect(document.body.textContent).not.toContain('.intunewin');
});

it('omits QA_FAILED_EXECUTION_PROFILE for both live scanner holds and recorded pending coverage holds', async () => {
  const pendingReason = 'VirusTotal: awaiting engine coverage, rechecking daily';
  f.fetch.mockResolvedValue(Response.json({ jobs: [
    {
      ...job(1, 'TeamViewer Live Hold'), status: 'qa_failed', error_code: 'QA_FAILED_EXECUTION_PROFILE',
      error_message: 'VirusTotal: 1 engine flagged, rechecking daily',
      status_message: 'VirusTotal: 1 engine flagged, rechecking daily',
      error_stage: 'validation', error_category: 'installer',
      qa_status: {
        category: 'installer_security_hold',
        message: 'A security check stopped this deployment before the installation test ran.',
        nextEventAt: null,
      },
    },
    {
      ...job(2, 'Recorded Coverage Wait'), status: 'qa_failed', error_code: 'QA_FAILED_EXECUTION_PROFILE',
      error_message: pendingReason, status_message: pendingReason,
      error_stage: 'validation', error_category: 'installer',
    },
  ] }));
  await render();
  expect(document.body.textContent).toContain('Security check blocked deployment');
  expect(document.body.textContent).toContain('This job recorded a pending VirusTotal scan for the installer.');
  expect(document.body.textContent).not.toContain('QA_FAILED_EXECUTION_PROFILE');
  expect(document.body.textContent).not.toContain('rechecking daily');
  expect(document.body.textContent).not.toContain('.intunewin');
});

it('keeps the QA failure code and diagnostic for an installation failure', async () => {
  f.fetch.mockResolvedValue(Response.json({ jobs: [{
    ...job(1), status: 'qa_failed', error_code: 'QA_FAILED_EXECUTION_PROFILE',
    error_message: 'Installer exited with code 1603', error_stage: 'validation', error_category: 'installer',
  }] }));
  await render();
  expect(document.body.textContent).toContain('QA_FAILED_EXECUTION_PROFILE');
  expect(document.body.textContent).toContain('Installer exited with code 1603');
});

const companion = { updateOnlyCompanion: true };
const standard = { separateUpdateOnlyApp: true };
const button = (label: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === label);
const toggle = () => button('Update Only apps');
const click = async (label: string) => {
  const target = button(label);
  expect(target, label).toBeDefined();
  await act(async () => target!.click());
};
const titles = () => [...document.querySelectorAll('h3')].map(h => h.textContent);
const counters = () => [...document.querySelectorAll('[role="button"]')].map(card => card.textContent);

const restart = { psadtConfig: { restartRequired: true } };

it('shows Restart required only for boolean true', async () => {
  f.fetch.mockResolvedValue(Response.json({ jobs: [
    ...[true, false, 'true', 1, null].map((restartRequired, i) => ({
      ...job(i + 1), package_config: { psadtConfig: { restartRequired } },
    })),
    { ...job(6), package_config: { psadtConfig: {} } },
    { ...job(7), package_config: null },
    job(8),
  ] }));
  await render();
  expect(titles()).toHaveLength(8);
  expect(document.querySelector('h3')?.parentElement?.textContent).toBe('Fixture app 1Restart required');
  expect(document.body.textContent?.match(/Restart required/g)).toHaveLength(1);
});

it('shows Restart required alongside Update Only', async () => {
  f.fetch.mockResolvedValue(Response.json({ jobs: [
    { ...job(1, 'Pair'), package_config: { ...companion, ...restart } },
  ] }));
  await render();
  expect(document.querySelector('h3')?.parentElement?.textContent).toBe('PairUpdate OnlyRestart required');
});

it('shows Restart required for another owner in tenant view without offering editing', async () => {
  f.fetch.mockImplementation(async (url: string) => Response.json({ jobs: url.includes('scope=tenant') ? [
    { ...job(1), user_id: 'other', intune_app_id: 'other-app', package_config: restart },
  ] : [] }));
  await render();
  await click('All in tenant');
  expect(document.querySelector('h3')?.parentElement?.textContent).toBe('Fixture app 1Restart required');
  expect(document.body.textContent).not.toContain('Edit app in IntuneGet');
});

it('hides Restart required for Store apps even with the setting enabled', async () => {
  f.fetch.mockResolvedValue(Response.json({ jobs: [{ ...job(1), app_source: 'store', package_config: restart }] }));
  await render();
  expect(titles()).toEqual(['Fixture app 1']);
  expect(document.body.textContent).not.toContain('Restart required');
});

it('keeps the same request count and hides the Update Only toggle with just a restart job', async () => {
  f.fetch.mockResolvedValueOnce(Response.json({ jobs: [job(1)] }))
    .mockResolvedValueOnce(Response.json({ jobs: [{ ...job(1), package_config: restart }] }));
  await render();
  const calls = f.fetch.mock.calls.length;
  await act(async () => root.render(null));
  f.fetch.mockClear();
  await render();
  expect(titles()).toEqual(['Fixture app 1']);
  expect(toggle()).toBeUndefined();
  expect(f.fetch).toHaveBeenCalledTimes(calls);
});

it('marks only the separate companion when both apps have the same title', async () => {
  f.fetch.mockImplementation(async () => Response.json({ jobs: [
    { ...job(1, 'Pair'), package_config: standard },
    { ...job(2, 'Pair'), package_config: companion },
  ] }));
  await render();
  expect([...document.querySelectorAll('h3')].map(h => h.parentElement?.textContent))
    .toEqual(['Pair', 'PairUpdate Only']);
});

it('hides the badge and toggle for standard, assignment-only, Store and unconfigured apps', async () => {
  f.fetch.mockImplementation(async () => Response.json({ jobs: [
    { ...job(1), package_config: standard },
    { ...job(2), package_config: { assignments: [{ type: 'allDevices', intent: 'updateOnly' }] } },
    { ...job(3), app_source: 'store' },
    job(4),
  ] }));
  await render();
  expect(titles()).toHaveLength(4);
  expect(document.body.textContent).not.toContain('Update Only');
  expect(toggle()).toBeUndefined();
});

it('filters independently of status and counts each status within the selected app type', async () => {
  f.fetch.mockImplementation(async () => Response.json({ jobs: [
    { ...job(1), package_config: standard },
    { ...job(2), package_config: companion },
    { ...job(3), status: 'failed', package_config: standard },
    { ...job(4), status: 'failed', package_config: companion },
    { ...job(5), status: 'queued', package_config: companion },
  ] }));
  await render();
  expect(toggle()?.getAttribute('aria-pressed')).toBe('false');
  expect(toggle()?.closest('[role="tablist"]')).toBeNull();
  await click('Update Only apps');
  expect(toggle()?.getAttribute('aria-pressed')).toBe('true');
  expect(titles()).toEqual(['Fixture app 2', 'Fixture app 4', 'Fixture app 5']);
  expect(counters()).toEqual(['Total3', 'Active1', 'Completed1', 'Failed1']);
  await click('Failed');
  expect(titles()).toEqual(['Fixture app 4']);
  await click('Update Only apps');
  expect(titles()).toEqual(['Fixture app 3', 'Fixture app 4']);
  await click('All');
  expect(titles()).toHaveLength(5);
  expect(counters()).toEqual(['Total5', 'Active1', 'Completed2', 'Failed2']);
});

it('keeps Clear History available when Update Only hides the only finished job', async () => {
  f.fetch.mockImplementation(async () => Response.json({ jobs: [
    { ...job(1), package_config: standard },
    { ...job(2), status: 'queued', package_config: companion },
  ] }));
  await render();
  await click('Update Only apps');
  expect(titles()).toEqual(['Fixture app 2']);
  expect(button('Clear History')?.disabled).toBe(false);
});

it('hides the security hold icon only on narrow cards', async () => {
  f.fetch.mockImplementation(async () => Response.json({ jobs: [
    { ...job(1), status: 'qa_failed', qa_status: { category: 'installer_security_hold' } },
  ] }));
  await render();
  const icon = document.querySelector('h3')?.closest('.min-w-0.flex-1')?.previousElementSibling;
  expect(icon?.classList.contains('hidden')).toBe(true);
  expect(icon?.classList.contains('sm:flex')).toBe(true);
});

it('scrolls only the stage rows on narrow cards', async () => {
  f.fetch.mockImplementation(async () => Response.json({ jobs: [
    { ...job(1), status: 'uploading', progress_percent: 75 },
  ] }));
  await render();
  const bar = document.querySelector('[aria-label="Deployment progress"]')!;
  const stepper = bar.parentElement!.parentElement!;
  const stages = stepper.firstElementChild!;
  expect(stages.getAttribute('role')).toBe('group');
  expect(stages.getAttribute('aria-label')).toBe('Deployment stages');
  expect(stages.classList.contains('max-sm:overflow-x-auto')).toBe(true);
  for (const row of stages.children) {
    expect(row.classList.contains('max-sm:min-w-md')).toBe(true);
  }
  expect(stepper.closest('[class*="overflow-x-auto"]')).toBeNull();
});

it('allows assignment rows to wrap and protects the status from shrinking', async () => {
  const assignments = Array.from({ length: 9 }, (_, i) => ({
    type: 'group', groupName: `Group ${i}`, intent: 'required',
  }));
  f.fetch.mockImplementation(async () => Response.json({ jobs: [
    { ...job(1), package_config: { assignments } },
  ] }));
  await render();
  const spans = [...document.querySelectorAll('span')];
  const chip = spans.find(span => span.textContent === 'Group 0(required)');
  const status = spans.find(span => span.textContent === 'Deployed');
  expect.soft(chip?.parentElement?.classList.contains('flex-wrap')).toBe(true);
  expect.soft(status?.parentElement?.parentElement?.classList.contains('sm:flex-wrap')).toBe(true);
  expect.soft(status?.parentElement?.classList.contains('sm:shrink-0')).toBe(true);
  expect(status?.classList.contains('sm:whitespace-nowrap')).toBe(true);
});

it('clears only the status filter when no loaded Update Only apps match it', async () => {
  f.fetch.mockImplementation(async () => Response.json({ jobs: [
    { ...job(1), status: 'failed', package_config: standard },
    { ...job(2), package_config: companion },
  ] }));
  await render();
  await click('Update Only apps');
  await click('Failed');
  expect(document.body.textContent).toContain('No Update Only apps match this status');
  button('Show all statuses')!.focus();
  await click('Show all statuses');
  expect(document.activeElement === toggle()).toBe(true);
  expect(button('All')?.getAttribute('aria-selected')).toBe('true');
  expect(toggle()?.getAttribute('aria-pressed')).toBe('true');
  expect(titles()).toEqual(['Fixture app 2']);
});

it('keeps hidden active jobs live and lets users reset after polling removes the last companion', async () => {
  vi.useFakeTimers();
  const active = { ...job(1), status: 'queued', package_config: standard };
  f.fetch.mockResolvedValueOnce(Response.json({ jobs: [active, { ...job(2), package_config: companion }] }))
    .mockImplementation(async () => Response.json({ jobs: [active] }));
  await render();
  await click('Update Only apps');
  expect(counters()).toContain('Active0');
  expect(document.body.textContent).toContain('Live');
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(f.fetch).toHaveBeenCalledTimes(2);
  expect(toggle()?.getAttribute('aria-pressed')).toBe('true');
  expect(document.body.textContent).toContain('No Update Only apps in the loaded deployments');
  expect(document.body.textContent).not.toContain('No uploads yet');
  button('Show all app types')!.focus();
  await click('Show all app types');
  expect(document.activeElement === button('All')).toBe(true);
  expect(toggle()).toBeUndefined();
  expect(titles()).toEqual(['Fixture app 1']);
});

it('marks another owner’s companion in tenant view without offering editing', async () => {
  f.fetch.mockImplementation(async (url: string) => Response.json({ jobs: url.includes('scope=tenant') ? [
    { ...job(1), user_id: 'other', intune_app_id: 'other-app', package_config: companion },
  ] : [] }));
  await render();
  await click('All in tenant');
  expect(document.querySelector('h3')?.parentElement?.textContent).toBe('Fixture app 1Update Only');
  expect(document.body.textContent).not.toContain('Edit app in IntuneGet');
});
