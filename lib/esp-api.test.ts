import { afterEach, describe, expect, it, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { addAppToEspProfile, listEspProfiles } from './esp-api';
import { getDb } from './db/sqlite';
import { changeEspLease } from './esp-profile-lease';

vi.mock('./supabase', () => ({ getServerClientOrNull: () => null }));
vi.mock('./db/sqlite', async () => {
  const db = new BetterSqlite3(':memory:');
  return { getDb: () => db };
});

afterEach(() => {
  vi.unstubAllGlobals();
  getDb().exec('DROP TABLE IF EXISTS esp_profile_leases');
});

it.each([true, false])('keeps existing and concurrent members, same batch=%s', async together => {
  let members = ['original'];
  const writes: string[][] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    if (init.method === 'PATCH') {
      members = JSON.parse(init.body).selectedMobileAppIds;
      writes.push(members);
      return new Response(null, { status: 204 });
    }
    const snapshot = [...members];
    await new Promise(resolve => setTimeout(resolve, 5));
    return Response.json({ selectedMobileAppIds: snapshot });
  }));
  const add = (id: string) => addAppToEspProfile('fixture', 'profile', id, 'tenant');
  const first = add('A');
  if (!together) await Promise.resolve();
  await Promise.all([first, add('B')]);
  expect(writes).toHaveLength(together ? 1 : 2);
  expect(members).toEqual(['original', 'A', 'B']);
  expect(await add('B')).toEqual({ alreadyAdded: true });
});

const key = JSON.stringify(['tenant', 'profile']);

it.each(['reset', 408, 503])('holds the lease for a delayed ESP write after %s', async fault => {
  let members = ['original'];
  let delayed: string[] | undefined;
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    if (init.method !== 'PATCH') return Response.json({ selectedMobileAppIds: members });
    const ids = JSON.parse(init.body).selectedMobileAppIds;
    if (!delayed) {
      delayed = ids;
      if (typeof fault === 'number') return new Response(null, { status: fault });
      throw new Error('Connection reset after send');
    }
    members = ids;
    return new Response(null, { status: 204 });
  }));
  const add = (id: string) => addAppToEspProfile('fixture', 'profile', id, 'tenant');
  await expect(add('A')).rejects.toThrow();
  expect(await changeEspLease(key, crypto.randomUUID(), false)).toBe(false);
  expect(delayed).toEqual(['original', 'A']);
  members = delayed!;
  getDb().prepare('UPDATE esp_profile_leases SET expires_at = unixepoch() - 1 WHERE profile_key = ?').run(key);
  await expect(add('B')).resolves.toEqual({ alreadyAdded: false });
  expect(members).toEqual(['original', 'A', 'B']);
  expect(await changeEspLease(key, crypto.randomUUID(), false)).toBe(true);
});

it.each([400, 403, 429])('releases the lease after Graph refuses an ESP PATCH with %i', async status => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ selectedMobileAppIds: [] }))
    .mockResolvedValueOnce(new Response(null, { status })));
  await expect(addAppToEspProfile('fixture', 'profile', 'A', 'tenant')).rejects.toThrow();
  expect(await changeEspLease(key, crypto.randomUUID(), false)).toBe(true);
});

it.each([{}, { selectedMobileAppIds: 'other' }, { selectedMobileAppIds: ['original', 42] }])(
  'does not PATCH unverifiable ESP membership %o', async profile => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(profile));
    vi.stubGlobal('fetch', fetch);
    await expect(addAppToEspProfile('fixture', 'profile', 'A', 'tenant')).rejects.toThrow('verify');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await changeEspLease(key, crypto.randomUUID(), false)).toBe(true);
  });

it('treats explicit null membership as empty', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ selectedMobileAppIds: null }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ selectedMobileAppIds: ['A'] }));
  vi.stubGlobal('fetch', fetch);
  expect(await addAppToEspProfile('fixture', 'profile', 'A', 'tenant')).toEqual({ alreadyAdded: false });
  expect(JSON.parse(fetch.mock.calls[1][1].body).selectedMobileAppIds).toEqual(['A']);
});

it('rejects a string readback even if it contains the requested ID', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ selectedMobileAppIds: [] }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ selectedMobileAppIds: 'A' })));
  await expect(addAppToEspProfile('fixture', 'profile', 'A', 'tenant')).rejects.toThrow('verify');
  expect(await changeEspLease(key, crypto.randomUUID(), false)).toBe(false);
});

it('rejects a successful PATCH whose readback lost an existing member', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ selectedMobileAppIds: ['original'] }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ selectedMobileAppIds: ['A'] })));
  await expect(addAppToEspProfile('fixture', 'profile', 'A', 'tenant')).rejects.toThrow('verify');
  expect(await changeEspLease(key, crypto.randomUUID(), false)).toBe(false);
});

describe('listEspProfiles', () => {
  it('handles a forbidden response without consuming private Graph details', async () => {
    const json = vi.fn().mockResolvedValue({ error: { message: 'private-tenant fixture@example.invalid' } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403, statusText: 'Forbidden', json }));
    await expect(listEspProfiles('fixture-token')).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining('existing DeviceManagementServiceConfig.ReadWrite.All admin consent'),
    });
    expect(json).not.toHaveBeenCalled();
  });

  it('does not consume upstream details for other failures', async () => {
    const response = Response.json({ error: { message: 'private-tenant fixture@example.invalid' } }, { status: 500 });
    const json = vi.spyOn(response, 'json');
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 500, headers: { 'Retry-After': '0' } }))
      .mockResolvedValueOnce(response);
    vi.stubGlobal('fetch', fetch);
    await expect(listEspProfiles('fixture-token')).rejects.toMatchObject({
      status: 500, message: 'Failed to list device enrollment configurations (500)',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(json).not.toHaveBeenCalled();
  });

  it('keeps successful profile filtering and sorting', async () => {
    const profile = (id: string, displayName: string) => ({ id, displayName, '@odata.type': '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration' });
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ value: [profile('b', 'Beta'), { id: 'other', displayName: 'Other', '@odata.type': '#microsoft.graph.other' }, profile('a', 'Alpha')] }) });
    vi.stubGlobal('fetch', fetch);
    expect((await listEspProfiles('fixture-token')).map(p => p.id)).toEqual(['a', 'b']);
    const url = new URL(fetch.mock.calls[0][0]);
    expect(url.pathname).toBe('/beta/deviceManagement/deviceEnrollmentConfigurations');
    expect(url.searchParams.get('$select')).toBe('id,displayName,description');
  });
});
