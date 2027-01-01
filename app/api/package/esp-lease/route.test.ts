import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import BetterSqlite3 from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateSignature } from '@/lib/callback-signature';
import { changeEspLease, withEspLease } from '@/lib/esp-profile-lease';
import { POST } from './route';

const getById = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db', () => ({ getDatabase: () => ({ jobs: { getById } }) }));
vi.mock('@/lib/supabase', () => ({ getServerClientOrNull: () => null }));
vi.mock('@/lib/db/sqlite', async () => {
  const db = new BetterSqlite3(':memory:');
  return { getDb: () => db };
});

const job = {
  id: crypto.randomUUID(), tenant_id: crypto.randomUUID(), status: 'uploading',
  callback_run_id: '123', github_run_id: '123', package_config: { espProfiles: [{ id: 'ESP' }] },
};
const payload = {
  jobId: job.id, tenantId: job.tenant_id.toUpperCase(), profileId: 'ESP',
  attemptId: '123-1', holder: crypto.randomUUID(), release: false,
};
function signed(data = payload, secret = 'fixture') {
  const body = JSON.stringify(data);
  return { method: 'POST', body, headers: { 'X-Signature': generateSignature(body, secret) } };
}
beforeEach(() => {
  vi.stubEnv('CALLBACK_SECRET', 'fixture');
  getById.mockReset().mockResolvedValue(job);
});
afterEach(() => { vi.unstubAllEnvs(); });

it('coordinates HTTP lease requests with Store and local writers through SQLite', async () => {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const response = await POST(new Request('http://localhost/api/package/esp-lease', {
      method: req.method, headers: { 'X-Signature': String(req.headers['x-signature']) }, body,
    }));
    res.writeHead(response.status).end(await response.text());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/package/esp-lease';
  const send = async (data = payload) => {
    const response = await fetch(url, signed(data));
    expect(response.status).toBe(200);
    return response.json();
  };
  const key = JSON.stringify([job.tenant_id, 'esp']);
  try {
    await withEspLease(key, async () => { expect(await send()).toEqual({ changed: false }); });
    expect(await send()).toEqual({ changed: true });
    expect(await send({ ...payload, release: true, holder: crypto.randomUUID() })).toEqual({ changed: false });
    expect(await changeEspLease(key, crypto.randomUUID(), false)).toBe(false);
    expect(await send({ ...payload, release: true })).toEqual({ changed: true });
    await withEspLease(key, async () => { expect(await send()).toEqual({ changed: false }); });
  } finally { server.close(); }
});

it.each([false, true])('refuses rerun lease changes (release=%s)', async release => {
  const request = new Request('http://localhost/', signed({ ...payload, attemptId: '123-2', release }));
  expect((await POST(request)).status).toBe(403);
});

it('requires a valid signature and a valid lease request before lookup', async () => {
  const call = (init: RequestInit) => POST(new Request('http://localhost/', init));
  expect((await call(signed(payload, 'wrong'))).status).toBe(401);
  expect((await call(signed({ ...payload, profileId: '../other' }))).status).toBe(400);
  vi.stubEnv('CALLBACK_SECRET', '');
  expect((await call(signed())).status).toBe(503);
  expect(getById).not.toHaveBeenCalled();
});

it('accepts only the active hosted owner and saved selection', async () => {
  const call = () => POST(new Request('http://localhost/', signed()));
  for (const change of [
    { id: crypto.randomUUID() }, { tenant_id: crypto.randomUUID() }, { status: 'deployed' },
    { callback_run_id: '124' }, { github_run_id: null }, { infrastructure_retry_run_id: '123' },
    { cancelled_at: 'now' }, { archived_at: 'now' }, { packager_id: 'local' },
    { package_config: { espProfiles: [{ id: 'other' }] } },
    { package_config: { ...job.package_config, updateMode: 'sameApp' } },
  ]) {
    getById.mockResolvedValueOnce({ ...job, ...change });
    expect((await call()).status).toBe(403);
  }
  getById.mockRejectedValueOnce(new Error('offline'));
  expect((await call()).status).toBe(503);
});
