vi.mock('./history-transport', () => ({ isolatedHistoryFetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args) }));

import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, expect, it, vi } from 'vitest';
import { HISTORY_TOTAL_MS, withHistoryCapacity } from './release-history-capacity';
import type { ReleaseHistoryResult } from './release-history';
// Next initializes these stores from the server runtime global.
Object.assign(globalThis, { AsyncLocalStorage });
const { unstable_cache } = await import('next/cache');
const { workAsyncStorage } = await import('next/dist/server/app-render/work-async-storage.external');
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each(['rejected', 'wait_timeout'] as const)('keeps the actual Next stale value and no-cache error on %s', async admission => {
  if (admission === 'wait_timeout') vi.useFakeTimers();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const active = Array.from({length: 4}, () => withHistoryCapacity(() => gate));
  await Promise.resolve();
  const queued = Array.from({length: admission === 'rejected' ? 8 : 0}, () => withHistoryCapacity(() => gate));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  let cold = false;
  const lastGood = { rows: ['fixture'], total: 1 };
  const cache = { generateSimpleCacheKey: async (key: string) => key,
    get: vi.fn(async () => cold ? null : ({ isStale: true, value: { kind: 'FETCH', data: { body: JSON.stringify(lastGood) } } })),
    set: vi.fn(async () => {}) };
  vi.stubGlobal('__incrementalCache', cache);
  const callback = unstable_cache(() => withHistoryCapacity(async () => ({ rows: [], total: 0 })), ['fixture-history'], {revalidate: 300});
  const store = { nextFetchId: 1, route: '/apps/releases', pendingRevalidates: {}, isStaticGeneration: false };
  try {
    const stale = await workAsyncStorage.run(store as never, () => callback());
    expect(stale).toEqual(lastGood);
    if (admission === 'wait_timeout') await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all(Object.values(store.pendingRevalidates));
    expect(cache.set).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('revalidating cache'), expect.objectContaining({message: 'Catalog history unavailable'}));
    expect(warn).toHaveBeenCalledWith('Catalog history RPC timing', expect.objectContaining({admission}));
    cold = true;
    const rejected = expect(workAsyncStorage.run({...store, pendingRevalidates: {}} as never, () => callback())).rejects.toThrow('Catalog history unavailable');
    if (admission === 'wait_timeout') await vi.advanceTimersByTimeAsync(5_000);
    await rejected;
    expect(cache.set).not.toHaveBeenCalled();
  } finally { release(); await Promise.all([...active, ...queued]); vi.useRealTimers(); }
});


it.each(['getReleaseHistory', 'countReleaseHistory'] as const)('cancels late %s body within the total budget and releases capacity for another route', async method => {
  vi.useFakeTimers();
  const { SupabaseCatalogSource } = await import('./supabase-source');
  const { executeRevalidates } = await import('next/dist/server/revalidation-utils');
  const { AfterContext } = await import('next/dist/server/after/after-context');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://catalog.example.invalid');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'synthetic-fixture-key');
  const signals: AbortSignal[] = [];
  let stopped = false;
  let stopBody: (() => void) | undefined;
  vi.stubGlobal('fetch', vi.fn(async (_input, init) => {
    const signal = init.signal as AbortSignal; signals.push(signal);
    return new Response(new ReadableStream({start(controller) {
      const stop = () => {stopped = true; controller.error(signal.reason ?? new DOMException("Fixture cleanup", "AbortError"));};
      stopBody = stop;
      if (signal.aborted) stop(); else signal.addEventListener('abort', stop, {once:true});
    }}));
  }));
  const lastGood = method === 'getReleaseHistory' ? {rows:[],total:3} : 3;
  const cache = {generateSimpleCacheKey:async(key:string)=>key,
    get:vi.fn(async()=>({isStale:true,value:{kind:'FETCH',data:{body:JSON.stringify(lastGood)}}})),set:vi.fn(async()=>{})};
  vi.stubGlobal('__incrementalCache',cache);
  const kept: Promise<unknown>[] = [];
  const source = new SupabaseCatalogSource();
  const afterContext = new AfterContext({waitUntil:(p:Promise<unknown>)=>{kept.push(p);},onClose:()=>{},onTaskError:()=>{}});
  const store = {nextFetchId:1,route:'/apps/releases',pendingRevalidates:{},isStaticGeneration:false,afterContext};
  const callback = unstable_cache(()=>source[method]({query:'',month:'',kind:'all',page:1}),['bounded-late',method],{revalidate:300});
  vi.spyOn(console,'warn').mockImplementation(()=>{});vi.spyOn(console,'error').mockImplementation(()=>{});
  try {
    await executeRevalidates(store as never);
    expect(await workAsyncStorage.run(store as never,()=>callback())).toEqual(lastGood);
    await vi.advanceTimersByTimeAsync(0);
    expect(signals).toHaveLength(1);expect(kept).toHaveLength(1);
    const join = Promise.allSettled([workAsyncStorage.run({...store,route:'/feed',pendingRevalidates:{}} as never,()=>source[method]({query:'',month:'',kind:'all',page:1}))]);
    await vi.advanceTimersByTimeAsync(9000);
    expect(stopped).toBe(true);expect(signals[0].aborted).toBe(true);
    expect((await join)[0].status).toBe('rejected');await Promise.all(kept);
    expect(await Promise.all(Array.from({length:4},()=>withHistoryCapacity(async()=>'other route')))).toEqual(Array(4).fill('other route'));
    expect(cache.set).not.toHaveBeenCalled();
  } finally {
    if (!stopped) stopBody?.();
    await vi.advanceTimersByTimeAsync(20000);
    await Promise.allSettled(Object.values(store.pendingRevalidates));
    vi.useRealTimers();vi.unstubAllEnvs();
  }
});


it('bounds keepalive even for an abort-ignoring transport without releasing its live capacity slot', async () => {
  vi.useFakeTimers();
  const {SupabaseCatalogSource} = await import('./supabase-source');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL','https://catalog.example.invalid');vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY','synthetic-fixture-key');
  let finish!: (r:Response)=>void;
  vi.stubGlobal('fetch',vi.fn(()=>new Promise<Response>(r=>{finish=r;})));
  vi.spyOn(console,'warn').mockImplementation(()=>{});
  let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
  const occupied=Array.from({length:3},()=>withHistoryCapacity(()=>gate));
  const kept: Promise<unknown>[]=[];
  const source=new SupabaseCatalogSource();
  const pending=workAsyncStorage.run({afterContext:{after:(p:Promise<unknown>)=>kept.push(p)}} as never,()=>source.countReleaseHistory({query:'',month:'',kind:'all',page:1}));
  const settled=Promise.allSettled([pending]);
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(9000);
  expect((await settled)[0].status).toBe('rejected');await Promise.all(kept);
  let admitted=false;
  const next=withHistoryCapacity(async()=>{admitted=true;});
  await vi.advanceTimersByTimeAsync(0);expect(admitted).toBe(false);
  finish(Response.json({rows:[],total:1}));
  await vi.advanceTimersByTimeAsync(0);await next;expect(admitted).toBe(true);
  release();await Promise.all(occupied);vi.useRealTimers();vi.unstubAllEnvs();
});


it('does not cache incomplete history when the total deadline interrupts reputation enrichment', async () => {
  vi.useFakeTimers();
  const {SupabaseCatalogSource}=await import('./supabase-source');
  const {createHistoryLoader}=await import('./release-history-cache');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL','https://catalog.example.invalid');vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY','synthetic-fixture-key');
  const row={winget_id:'Fixture.App',version:'1',name:'Fixture',publisher:null,previous_version:null,detected_at:'2026-01-01T00:00:00Z',release_date:null};
  let reputationSignal:AbortSignal|undefined;let cleanup:()=>void=()=>{};
  vi.stubGlobal('fetch',vi.fn(async(input,init)=>{
    if(String(input).includes('/rpc/')) return Response.json({rows:[row],total:1});
    if(String(input).includes('/version_history')) return Response.json([{winget_id:row.winget_id,version:row.version,release_notes_url:null,installer_sha256:'a'.repeat(64)}]);
    reputationSignal=init.signal;
    return new Promise<Response>((_,reject)=>{cleanup=()=>reject(new DOMException('Fixture cancellation','AbortError'));reputationSignal!.addEventListener('abort',cleanup,{once:true});});
  }));
  const lastGood={rows:[row],total:1};
  const cache={generateSimpleCacheKey:async(key:string)=>key,get:vi.fn(async()=>({isStale:true,value:{kind:'FETCH',data:{body:JSON.stringify(lastGood)}}})),set:vi.fn<(key:string,value:{data:{body:string}})=>Promise<void>>(async()=>{})};
  vi.stubGlobal('__incrementalCache',cache);vi.spyOn(console,'warn').mockImplementation(()=>{});vi.spyOn(console,'error').mockImplementation(()=>{});
  const kept:Promise<unknown>[]=[];const source=new SupabaseCatalogSource();
  const store={nextFetchId:1,route:'/apps/releases',pendingRevalidates:{},isStaticGeneration:false,afterContext:{after:(p:Promise<unknown>)=>kept.push(p)}};
  const callback=createHistoryLoader(filters => source.getReleaseHistory(filters));
  try {
    expect(await workAsyncStorage.run(store as never,()=>callback({query:'',month:'',kind:'all',page:1}))).toEqual(lastGood);
    await vi.advanceTimersByTimeAsync(0);expect(reputationSignal).toBeDefined();
    await vi.advanceTimersByTimeAsync(9000);expect(reputationSignal!.aborted).toBe(true);
    await Promise.all(kept);await Promise.all(Object.values(store.pendingRevalidates));
    expect(cache.set).not.toHaveBeenCalled();
  } finally {cleanup();await vi.advanceTimersByTimeAsync(20000);await Promise.allSettled(Object.values(store.pendingRevalidates));vi.useRealTimers();vi.unstubAllEnvs();}
});

it.each(['partial', 'missing_metadata', 'reputation_failure'] as const)(
  'stores a %s refresh using the production Next wrapper and recovers on a later refresh', async scenario => {
    vi.useFakeTimers();
    const { SupabaseCatalogSource } = await import('./supabase-source');
    const { createHistoryLoader, HISTORY_CACHE_SECONDS } = await import('./release-history-cache');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://catalog.example.invalid');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'synthetic-fixture-key');
    const row = {winget_id:'PrivateFixture.App',version:'1',name:'Fixture',publisher:null,previous_version:null,detected_at:'2026-01-01T00:00:00Z',release_date:null};
    const filters = {query:'private fixture search',month:'',kind:'all' as const,page:1};
    let recover = false;
    const fetch = vi.fn(async (input: unknown) => {
      if (String(input).includes('/rpc/')) return Response.json({rows:[row],total:1});
      if (String(input).includes('/version_history')) {
        if (scenario === 'partial' && !recover) return Response.json({}, {status:500});
        if (scenario === 'missing_metadata') return Response.json([]);
        return Response.json([{winget_id:row.winget_id,version:row.version,release_notes_url:null,installer_sha256:'a'.repeat(64)}]);
      }
      return scenario === 'reputation_failure' ? Response.json({}, {status:500}) : Response.json([]);
    });
    vi.stubGlobal('fetch', fetch);
    const warn = vi.spyOn(console,'warn').mockImplementation(() => {});
    const error = vi.spyOn(console,'error').mockImplementation(() => {});
    const lastGood = {rows:[row],total:1};
    let body = JSON.stringify(lastGood);
    let stale = true;
    const cache = {
      generateSimpleCacheKey: async (key: string) => key,
      get: vi.fn(async () => ({isStale:stale,value:{kind:'FETCH',data:{body}}})),
      set: vi.fn(async (_key: string, value: {data:{body:string};revalidate:number}) => {body=value.data.body;stale=false;}),
    };
    vi.stubGlobal('__incrementalCache',cache);
    const source = new SupabaseCatalogSource();
    const callback = createHistoryLoader(f => source.getReleaseHistory(f));
    const run = async () => {
      const store = {nextFetchId:1,route:'/apps/releases',pendingRevalidates:{},isStaticGeneration:false};
      const result = await workAsyncStorage.run(store as never, () => callback(filters));
      await Promise.all(Object.values(store.pendingRevalidates));
      return result;
    };
    try {
      expect(await run()).toEqual(lastGood);
      expect(cache.set).toHaveBeenCalledTimes(1);
      expect(cache.set.mock.calls[0][1].revalidate).toBe(HISTORY_CACHE_SECONDS);
      const refreshed = JSON.parse(body);
      expect(Boolean(refreshed.rows[0].detailsUnavailable)).toBe(scenario === 'partial');
      const admissionWarnings = () => warn.mock.calls.filter(([message]) => message === 'Catalog release history details unavailable');
      expect(admissionWarnings()).toHaveLength(scenario === 'partial' ? 1 : 0);
      expect(JSON.stringify(admissionWarnings())).not.toContain(row.winget_id);
      expect(JSON.stringify(admissionWarnings())).not.toContain(filters.query);
      const calls = fetch.mock.calls.length;
      expect(await run()).toEqual(refreshed);
      expect(fetch).toHaveBeenCalledTimes(calls);
      // Even another refresh within the TTL cannot emit a second admission warning.
      stale = true;
      await run();
      expect(admissionWarnings()).toHaveLength(scenario === 'partial' ? 1 : 0);
      await vi.advanceTimersByTimeAsync(HISTORY_CACHE_SECONDS * 1000);
      stale = true;
      await run();
      expect(admissionWarnings()).toHaveLength(scenario === 'partial' ? 2 : 0);
      recover = true;
      stale = true;
      await run();
      expect(JSON.parse(body).rows[0].detailsUnavailable).toBeUndefined();
      expect(error.mock.calls.some(([message]) => String(message).includes('revalidating cache'))).toBe(false);
    } finally {vi.useRealTimers();vi.unstubAllEnvs();}
  },
);

it('classifies a real getReleaseHistory RPC abort as a history timeout', async () => {
  const { SupabaseCatalogSource } = await import('./supabase-source');
  const { createHistoryLoader } = await import('./release-history-cache');
  vi.useFakeTimers();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://catalog.example.invalid');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'synthetic-fixture-key');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let rpcSignal: AbortSignal | undefined;
  const fetch = vi.fn<typeof globalThis.fetch>((_input, init) => new Promise((_resolve, reject) => {
    const signal = init!.signal!;
    rpcSignal = signal;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('__incrementalCache', {
    generateSimpleCacheKey: async (key: string) => key,
    get: async () => null,
    set: vi.fn(),
  });
  const source = new SupabaseCatalogSource();
  const load = createHistoryLoader(filters => source.getReleaseHistory(filters));
  const store = { nextFetchId: 1, route: '/apps/releases', pendingRevalidates: {}, isStaticGeneration: false };
  try {
    const settled = Promise.allSettled([workAsyncStorage.run(store as never, () =>
      load({ query: '', month: '', kind: 'all', page: 1 }))]);
    await vi.advanceTimersByTimeAsync(HISTORY_TOTAL_MS);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0][0])).toContain('/rpc/get_catalog_release_history_v2');
    expect(rpcSignal?.aborted).toBe(true);
    const [result] = await settled;
    expect(warn).toHaveBeenCalledWith('Catalog history budget expired, serving fallback');
    expect(result).toMatchObject({ status: 'rejected', reason: { cause: expect.any(DOMException) } });
    if (result.status === 'rejected') expect(result.reason.cause).toBe(rpcSignal?.reason);
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

it('throws a TimeoutError on a cold history-cache miss', async () => {
  const { createHistoryLoader } = await import('./release-history-cache');
  const timeout = new DOMException('History budget expired', 'TimeoutError');
  const cache = { generateSimpleCacheKey: async (key: string) => key, get: async () => null, set: vi.fn() };
  vi.stubGlobal('__incrementalCache', cache);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const load = createHistoryLoader(async () => { throw timeout; });
  const store = { nextFetchId: 1, route: '/apps/releases', pendingRevalidates: {}, isStaticGeneration: false };

  await expect(workAsyncStorage.run(store as never, () =>
    load({ query: '', month: '', kind: 'all', page: 1 }))).rejects.toBe(timeout);
  expect(cache.set).not.toHaveBeenCalled();
});

it('retries immediately when a first-page refresh exhausts the budget and there is no usable retained result', async () => {
  vi.useFakeTimers();
  try {
    const {createHistoryLoader,HISTORY_RETAINED_MAX_AGE_MS}=await import('./release-history-cache');
    const filters={query:'',month:'',kind:'all' as const,page:1};
    const old={rows:[],total:1,loadedAt:Date.now()-HISTORY_RETAINED_MAX_AGE_MS};
    let body=JSON.stringify(old), stale=true;
    const cache={
      generateSimpleCacheKey:async(key:string)=>key,
      get:async()=>({isStale:stale,value:{kind:'FETCH',data:{body}}}),
      set:vi.fn(async(_key:string,value:{data:{body:string}})=>{body=value.data.body;stale=false;}),
    };
    vi.stubGlobal('__incrementalCache',cache);
    const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
    vi.spyOn(console,'error').mockImplementation(()=>{});
    const timeout=new Error('Catalog history unavailable',{cause:new DOMException('History budget expired','TimeoutError')});
    const load=vi.fn<() => Promise<ReleaseHistoryResult>>().mockRejectedValue(timeout);
    const callback=createHistoryLoader(load);
    const run=async()=>{
      const store={nextFetchId:1,route:'/apps/releases',pendingRevalidates:{},isStaticGeneration:false};
      try { return await workAsyncStorage.run(store as never,()=>callback(filters)); }
      finally { await Promise.all(Object.values(store.pendingRevalidates)); }
    };
    await expect(run()).rejects.toBe(timeout);
    expect(cache.set).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('Catalog history budget expired, serving fallback');
    expect(load).toHaveBeenCalledTimes(1);
    const fresh={rows:[],total:2,apps:0,firstTracked:0,months:[],coverageStart:null,sync:null};
    load.mockResolvedValue(fresh);
    await expect(run()).resolves.toMatchObject(fresh);
    expect(load).toHaveBeenCalledTimes(2);
    expect(JSON.parse(body)).toMatchObject(fresh);
  } finally {vi.useRealTimers();}
});

it.each([
  ['direct statement timeout', { code: '57014', message: 'canceling statement due to statement timeout' }, false],
  ['wrapped statement timeout', { code: '57014', message: 'canceling statement due to statement timeout' }, true],
  ['wrapped TimeoutError message', { code: '', message: 'TypeError: fetch failed (TimeoutError: History budget expired)' }, true],
  ['wrapped TimeoutError name', { name: 'TimeoutError', message: 'History budget expired' }, true],
] as const)('classifies a %s on a cold deep read', async (_label, postgrestError, wrapped) => {
  const {createHistoryLoader}=await import('./release-history-cache');
  const failure=wrapped ? new Error('Catalog history unavailable',{cause:postgrestError}) : postgrestError;
  const fresh={rows:[],total:88_000,apps:0,firstTracked:0,months:[],coverageStart:null,sync:null};
  const cache={
    generateSimpleCacheKey:async(key:string)=>key,
    get:async()=>null,
    set:vi.fn(async()=>{}),
  };
  vi.stubGlobal('__incrementalCache',cache);
  const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
  const load=vi.fn<() => Promise<ReleaseHistoryResult>>().mockRejectedValueOnce(failure).mockResolvedValue(fresh);
  const callback=createHistoryLoader(load);
  const filters={query:'',month:'',kind:'all' as const,page:2143};
  const run=()=>workAsyncStorage.run({nextFetchId:1,route:'/apps/releases',pendingRevalidates:{},isStaticGeneration:false} as never,()=>callback(filters));

  const settled=await Promise.allSettled([run()]);
  expect(warn).toHaveBeenCalledWith('Catalog history budget expired, serving fallback');
  expect(settled).toEqual([{status:'rejected',reason:failure}]);
  expect(cache.set).not.toHaveBeenCalled();
  await expect(run()).resolves.toMatchObject(fresh);
  expect(load).toHaveBeenCalledTimes(2);
  expect(cache.set).toHaveBeenCalledTimes(1);
});

it('renews the warm cache TTL without logging an error when a TimeoutError interrupts refresh', async () => {
  const {createHistoryLoader}=await import('./release-history-cache');
  const now=Date.now();
  vi.spyOn(Date,'now').mockReturnValue(now);
  const lastGood={rows:[],total:1,loadedAt:now-300_000};
  const fresh={rows:[],total:2,apps:0,firstTracked:0,months:[],coverageStart:null,sync:null};
  let stale=false;
  let body=JSON.stringify(lastGood);
  const cache={
    generateSimpleCacheKey:async(key:string)=>key,
    get:async()=>({isStale:stale,value:{kind:'FETCH',data:{body}}}),
    set:vi.fn(async(_key:string,value:{data:{body:string}})=>{body=value.data.body;stale=false;}),
  };
  vi.stubGlobal('__incrementalCache',cache);
  vi.spyOn(console,'warn').mockImplementation(()=>{});
  const error=vi.spyOn(console,'error').mockImplementation(()=>{});
  const timeout=new Error('Catalog history unavailable',{cause:new DOMException('History budget expired','TimeoutError')});
  const load=vi.fn<() => Promise<ReleaseHistoryResult>>().mockRejectedValueOnce(timeout).mockResolvedValue(fresh);
  const callback=createHistoryLoader(load);
  const filters={query:'',month:'',kind:'all' as const,page:1};
  const run=async()=>{
    const store={nextFetchId:1,route:'/apps/releases',pendingRevalidates:{},isStaticGeneration:false};
    const result=await workAsyncStorage.run(store as never,()=>callback(filters));
    await Promise.all(Object.values(store.pendingRevalidates));
    return result;
  };

  await expect(run()).resolves.toEqual(lastGood);
  stale=true;
  await expect(run()).resolves.toEqual(lastGood);
  expect(error).not.toHaveBeenCalled();
  expect(cache.set).toHaveBeenCalledTimes(1);
  const retained=JSON.parse(body);
  expect(retained).toEqual({...lastGood,refreshFailedAt:new Date(now).toISOString()});
  await expect(run()).resolves.toEqual(retained);
  expect(load).toHaveBeenCalledTimes(1);
  stale=true;
  await expect(run()).resolves.toEqual(retained);
  expect(load).toHaveBeenCalledTimes(2);
  await expect(run()).resolves.toMatchObject(fresh);
});

it('renews the cache TTL after a failed refresh without extending the source age, then expires retained service', async () => {
  vi.useFakeTimers();
  const {createHistoryLoader,HISTORY_CACHE_SECONDS,HISTORY_RETAINED_MAX_AGE_MS}=await import('./release-history-cache');
  const loadedAt=Date.now();
  const original={rows:[{winget_id:'Fixture.Private',detailsUnavailable:true}],total:1,loadedAt};
  let body=JSON.stringify(original),stale=false,cold=false,fail=true;
  const sourceError=new Error('Catalog history unavailable',{cause:new Error('source unavailable')});
  const load=vi.fn(async()=>{if(fail)throw sourceError;return {rows:[],total:0} as never;});
  const cache={generateSimpleCacheKey:async(key:string)=>key,
    get:vi.fn(async()=>cold?null:({isStale:stale,value:{kind:'FETCH',data:{body}}})),
    set:vi.fn(async(_key:string,value:{data:{body:string};revalidate:number})=>{body=value.data.body;stale=false;})};
  vi.stubGlobal('__incrementalCache',cache);
  const warn=vi.spyOn(console,'warn').mockImplementation(()=>{}),error=vi.spyOn(console,'error').mockImplementation(()=>{});
  const callback=createHistoryLoader(load),filters={query:'private filter',month:'',kind:'all' as const,page:1};
  const run=async()=>{const store={nextFetchId:1,route:'/apps/releases',pendingRevalidates:{},isStaticGeneration:false};const value=await workAsyncStorage.run(store as never,()=>callback(filters));await Promise.all(Object.values(store.pendingRevalidates));return value;};
  try {
    await run(); // The instance learns the source timestamp from a served cache hit.
    expect(load).not.toHaveBeenCalled();
    stale=true;await run();
    expect(load).toHaveBeenCalledTimes(1);
    expect(JSON.parse(body)).toMatchObject({...original,refreshFailedAt:new Date(loadedAt).toISOString()});
    expect(cache.set.mock.calls[0][1].revalidate).toBe(HISTORY_CACHE_SECONDS);
    await run();await run();expect(load).toHaveBeenCalledTimes(1);
    stale=true;await run();expect(warn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(HISTORY_CACHE_SECONDS*1000);
    stale=true;await run();
    expect(JSON.parse(body).loadedAt).toBe(loadedAt);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(filters.query);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('Fixture.Private');
    expect(error).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(HISTORY_RETAINED_MAX_AGE_MS-HISTORY_CACHE_SECONDS*1000);
    const writes=cache.set.mock.calls.length;
    stale=true;await expect(run()).rejects.toThrow('Catalog history retained result expired');
    expect(cache.set).toHaveBeenCalledTimes(writes);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('revalidating cache'),sourceError);
    cold=true;
    await expect(run()).rejects.toBe(sourceError);
    fail=false;
    const recovered=await run();
    expect(recovered.loadedAt).toBe(Date.now());
    expect(recovered.refreshFailedAt).toBeUndefined();
  } finally {vi.useRealTimers();}
});

it('rejects marked known-age cache hits at the boundary', async () => {
  vi.useFakeTimers();
  const {createHistoryLoader,HISTORY_RETAINED_MAX_AGE_MS}=await import('./release-history-cache');
  const loadedAt=Date.now(), result={rows:[],total:1,loadedAt,refreshFailedAt:loadedAt};
  const cache={generateSimpleCacheKey:async(key:string)=>key,
    get:vi.fn(async()=>({isStale:false,value:{kind:'FETCH',data:{body:JSON.stringify(result)}}})),set:vi.fn(async()=>{})};
  vi.stubGlobal('__incrementalCache',cache);
  const load=vi.fn(async()=>{throw new Error('source unavailable');});
  const callback=createHistoryLoader(load);
  const run=()=>workAsyncStorage.run({nextFetchId:1,route:'/apps/releases',pendingRevalidates:{},isStaticGeneration:false} as never,()=>callback({query:'',month:'',kind:'all',page:1}));
  try {
    await vi.advanceTimersByTimeAsync(HISTORY_RETAINED_MAX_AGE_MS-1);
    expect(await run()).toEqual(result);
    await vi.advanceTimersByTimeAsync(1);
    await expect(run()).rejects.toThrow('Catalog history retained result expired');
    expect(load).not.toHaveBeenCalled();
  } finally {vi.useRealTimers();}
});

it.each([false,true])('serves an unmarked fresh hit across small clock skew and keeps marked future ages fail closed: %s', async marked => {
  const {createHistoryLoader}=await import('./release-history-cache');
  const loadedAt=Date.now()+60_000,result={rows:[],total:1,loadedAt,...(marked?{refreshFailedAt:loadedAt}:{})};
  const cache={generateSimpleCacheKey:async(key:string)=>key,
    get:vi.fn(async()=>({isStale:false,value:{kind:'FETCH',data:{body:JSON.stringify(result)}}})),set:vi.fn()};
  vi.stubGlobal('__incrementalCache',cache);
  const load=vi.fn(async()=>{throw new Error('must not load');}),callback=createHistoryLoader(load);
  const run=()=>workAsyncStorage.run({nextFetchId:1,route:'/apps/releases',pendingRevalidates:{},isStaticGeneration:false} as never,()=>callback({query:'',month:'',kind:'all',page:1}));
  if(marked)await expect(run()).rejects.toThrow('Catalog history retained result expired');
  else expect(await run()).toEqual(result);
  expect(load).not.toHaveBeenCalled();
});

it.each(['success', 'immediate', 'failure'] as const)('refreshes an idle 31-minute key in the foreground without duplicating Next background work: %s', async outcome => {
  vi.useFakeTimers();
  const {createHistoryLoader}=await import('./release-history-cache');
  const original={rows:[],total:1,loadedAt:Date.now()-31*60*1000};
  const fresh={rows:[],total:2};
  const failure=new Error('idle source unavailable');
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const load=vi.fn(async()=>{if(outcome!=='immediate')await gate;if(outcome==='failure')throw failure;return fresh as never;});
  let body=JSON.stringify(original),stale=true;
  const cache={generateSimpleCacheKey:async(key:string)=>key,
    get:vi.fn(async()=>({isStale:stale,value:{kind:'FETCH',data:{body}}})),
    set:vi.fn(async(_key:string,value:{data:{body:string}})=>{body=value.data.body;stale=false;})};
  vi.stubGlobal('__incrementalCache',cache);
  vi.spyOn(console,'error').mockImplementation(()=>{});
  const callback=createHistoryLoader(load),filters={query:'',month:'',kind:'all' as const,page:1};
  const stores=Array.from({length:2},()=>({nextFetchId:1,route:'/apps/releases',pendingRevalidates:{},isStaticGeneration:false}));
  const results=Promise.allSettled(stores.map(store=>workAsyncStorage.run(store as never,()=>callback(filters))));
  try {
    await vi.advanceTimersByTimeAsync(0);release();
    const settled=await results;
    await Promise.all(stores.flatMap(store=>Object.values(store.pendingRevalidates)));
    for(const result of settled){
      if(outcome==='failure')expect(result).toMatchObject({status:'rejected',reason:failure});
      else expect(result).toMatchObject({status:'fulfilled',value:{...fresh,loadedAt:Date.now()}});
    }
    expect(load).toHaveBeenCalledTimes(1);
    if(outcome==='failure')expect(cache.set).not.toHaveBeenCalled();
  } finally {release();await results;await Promise.all(stores.flatMap(store=>Object.values(store.pendingRevalidates)));vi.useRealTimers();}
});

it('does not retain unknown-age entries and bounds remembered filter keys to 200', async () => {
  const {createHistoryLoader}=await import('./release-history-cache');
  const original={rows:[],total:1,loadedAt:Date.now()};
  let cold=false,unknownAge=false;
  const sourceError=new Error('source failed');
  const cache={generateSimpleCacheKey:async(key:string)=>key,
    get:vi.fn(async()=>cold?null:({isStale:false,value:{kind:'FETCH',data:{body:JSON.stringify(unknownAge?{rows:[],total:1}:original)}}})),
    set:vi.fn(async()=>{})};
  vi.stubGlobal('__incrementalCache',cache);vi.spyOn(console,'warn').mockImplementation(()=>{});
  const callback=createHistoryLoader(async()=>{throw sourceError;});
  const run=(query:string)=>workAsyncStorage.run({nextFetchId:1,route:'/apps/releases',pendingRevalidates:{},isStaticGeneration:false} as never,()=>callback({query,month:'',kind:'all',page:1}));
  for(let i=0;i<201;i++)await run(String(i));
  cold=true;
  await expect(run('0')).rejects.toBe(sourceError);
  expect((await run('200')).refreshFailedAt).toBeTypeOf('string');
  cold=false;unknownAge=true;await run('legacy');cold=true;
  await expect(run('legacy')).rejects.toBe(sourceError);
});
