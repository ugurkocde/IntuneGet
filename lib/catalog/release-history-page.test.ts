import { createElement, Fragment, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReleaseHistoryFilters, ReleaseHistoryResult } from './release-history';
import { rememberHistoryTotal } from './release-history-capacity';
const state = vi.hoisted(() => ({
  result:null as ReleaseHistoryResult|null,
  getReleaseHistory:vi.fn<(filters: ReleaseHistoryFilters) => Promise<ReleaseHistoryResult|null>>(async (): Promise<ReleaseHistoryResult|null> => state.result),
  countReleaseHistory:vi.fn(async () => 0),
}));
vi.mock('@/lib/catalog', () => ({getCatalogSource:()=>state}));
vi.mock('./release-history-cache', () => ({createHistoryLoader:(load:unknown)=>load}));
vi.mock('next/cache',()=>({unstable_cache:(load:unknown)=>load}));
vi.mock('gt-next/server',()=>({getGT:async()=>(text:string)=>text}));
vi.mock('gt-next',()=>({T:({children}:{children:ReactNode})=>createElement(Fragment,null,children),Var:({children}:{children:ReactNode})=>createElement(Fragment,null,children)}));
vi.mock('@/components/landing/Header',()=>({Header:()=>null}));
vi.mock('@/components/landing/sections/Footer',()=>({Footer:()=>null}));
vi.mock('@/components/landing/ReleaseFeedDialog',()=>({ReleaseFeedDialog:()=>null}));
vi.mock('@/components/AppIcon',()=>({AppIcon:()=>null}));
import Page from '../../app/(marketing)/apps/releases/page';
afterEach(()=>{state.result=null;vi.clearAllMocks();});

it('returns not found for page 10001 without a history read', async () => {
  await expect(Page({ searchParams: Promise.resolve({ page: '10001' }) }))
    .rejects.toMatchObject({ digest: 'NEXT_HTTP_ERROR_FALLBACK;404' });
  expect(state.getReleaseHistory).not.toHaveBeenCalled();
  expect(state.countReleaseHistory).not.toHaveBeenCalled();
});

it('returns not found for a cold out-of-range request using the first-page total',async()=>{
  state.result={rows:[],total:161,apps:0,firstTracked:0,months:[],coverageStart:null,sync:null};
  await expect(Page({searchParams:Promise.resolve({page:'1484',q:'fixture'})}))
    .rejects.toMatchObject({digest:'NEXT_HTTP_ERROR_FALLBACK;404'});
  expect(state.getReleaseHistory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({query:'fixture',page:1}));
});

it('returns not found above the actual last page without reading the requested deep page',async()=>{
  state.result={rows:[],total:88_000,apps:0,firstTracked:0,months:[],coverageStart:null,sync:null};
  await expect(Page({searchParams:Promise.resolve({page:'2500',q:'fixture'})}))
    .rejects.toMatchObject({digest:'NEXT_HTTP_ERROR_FALLBACK;404'});
  expect(state.getReleaseHistory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({query:'fixture',page:1}));
  expect(state.countReleaseHistory).not.toHaveBeenCalled();
});

it('uses a known total to return not found without a page read',async()=>{
  const filters={query:'known total fixture',month:'',kind:'all' as const,page:1};
  rememberHistoryTotal(filters,4_000);
  await expect(Page({searchParams:Promise.resolve({page:'101',q:filters.query})}))
    .rejects.toMatchObject({digest:'NEXT_HTTP_ERROR_FALLBACK;404'});
  expect(state.getReleaseHistory).not.toHaveBeenCalled();
});

it.each([1484,2143])('renders production-depth page %i and links to the actual last page',async page=>{
  state.result={rows:[],total:88_000,apps:0,firstTracked:0,months:[],coverageStart:null,sync:null};
  state.getReleaseHistory.mockResolvedValueOnce(state.result).mockResolvedValueOnce({
    ...state.result,
    rows:[{winget_id:'Fixture.Deep',name:'Deep Release Fixture',publisher:null,version:'1',previous_version:null,detected_at:'2026-11-21T01:00:00Z',release_date:null}],
  });
  const html=renderToStaticMarkup(await Page({searchParams:Promise.resolve({page:String(page),q:'fixture'})}));
  expect(html).toContain('Deep Release Fixture');
  expect(html).toContain('href="/apps/releases?q=fixture&amp;page=2200"');
  expect(state.getReleaseHistory.mock.calls.map(([filters])=>filters.page)).toEqual([1,page]);
});

it('loads an in-range cold deep page after checking the first-page total',async()=>{
  state.result={rows:[],total:6040,apps:0,firstTracked:0,months:[],coverageStart:null,sync:null};
  await Page({searchParams:Promise.resolve({page:'151',q:'fixture'})});
  expect(state.getReleaseHistory.mock.calls.map(([filters])=>filters.page)).toEqual([1,151]);
});

it('renders the existing fallback when the first-page read times out',async()=>{
  state.getReleaseHistory.mockRejectedValueOnce(new Error('Catalog history unavailable', {
    cause:new DOMException('History budget expired','TimeoutError'),
  }));
  const html=renderToStaticMarkup(await Page({searchParams:Promise.resolve({})}));
  expect(html).toContain('History is temporarily unavailable');
});
it('renders the retained history notice and preserves unavailable scan details',async()=>{
  state.result={loadedAt:Date.parse('2026-11-21T02:00:00Z'),refreshFailedAt:Date.parse('2026-11-21T02:05:00Z'),rows:[{winget_id:'Fixture.App',name:'Fixture',publisher:null,version:'1',previous_version:null,detected_at:'2026-11-21T01:00:00Z',release_date:null,detailsUnavailable:true}],total:1,apps:1,firstTracked:1,months:['2026-11'],coverageStart:null,sync:null};
  const html=renderToStaticMarkup(await Page({searchParams:Promise.resolve({})}));
  expect(html).toContain('A refresh failed and will be retried.');
  expect(html).toContain('2026-11-21T02:00:00.000Z');
  expect(html).toContain('Scan details temporarily unavailable');
});
it('does not show a failed refresh notice for a newly loaded result',async()=>{
  state.result={loadedAt:Date.now(),rows:[],total:0,apps:0,firstTracked:0,months:[],coverageStart:null,sync:null};
  const html=renderToStaticMarkup(await Page({searchParams:Promise.resolve({})}));
  expect(html).not.toContain('A refresh failed and will be retried.');
});
