import { expect, it, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { POST } from './route';
import { changeEspLease, withEspLease } from '@/lib/esp-profile-lease';

vi.mock('@/lib/db', () => ({ verifyPackagerApiKey: (key: string) => key === 'fixture' }));
vi.mock('@/lib/features', () => ({ getFeatureFlags: () => ({ localPackager: true }) }));
vi.mock('@/lib/supabase', () => ({ getServerClientOrNull: () => null }));
vi.mock('@/lib/db/sqlite', async () => {
  const db = new BetterSqlite3(':memory:');
  return { getDb: () => db };
});

it('authenticates, shares Store lease keys, and only releases the matching holder', async () => {
  const holder = crypto.randomUUID();
  const request = (owner: string, release: boolean, key = 'fixture') => POST(new Request('http://localhost/', {
    method: 'POST', headers: { authorization: 'Bearer ' + key },
    body: JSON.stringify({ tenantId: 'TENANT', profileId: 'ESP', holder: owner, release }),
  }));
  expect((await request(holder, false, 'wrong')).status).toBe(401);
  expect((await request('invalid', false)).status).toBe(400);
  expect(await (await request(holder, false)).json()).toEqual({ changed: true });
  expect(await (await request(crypto.randomUUID(), true)).json()).toEqual({ changed: false });
  const key = JSON.stringify(['tenant', 'esp']);
  expect(await changeEspLease(key, crypto.randomUUID(), false)).toBe(false);
  expect(await (await request(holder, true)).json()).toEqual({ changed: true });
  expect(await changeEspLease(key, crypto.randomUUID(), false)).toBe(true);
});

it('retains the lease after a timed-out Store write so another worker cannot race it', async () => {
  const key = JSON.stringify(['tenant', 'slow-profile']);
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  try {
    await expect(withEspLease(key, async signal => {
      controller.abort(new Error('Graph timeout'));
      signal.throwIfAborted();
    })).rejects.toThrow('Graph timeout');
    expect(await changeEspLease(key, crypto.randomUUID(), false)).toBe(false);
  } finally {
    timeout.mockRestore();
  }
});
