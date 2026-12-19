import { afterEach, expect, it, vi } from 'vitest';
import { createServer, type Socket } from 'node:net';
import { isolatedHistoryFetch } from './history-transport';
import { SupabaseCatalogSource } from './supabase-source';
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const close of cleanup.splice(0)) await close(); });
async function fixture(handle: (socket: Socket, number: number, data: string) => void) {
  let connections = 0;
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    const number = ++connections; sockets.add(socket); socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    let received = Buffer.alloc(0);
    let handled = false;
    socket.on('data', chunk => {
      if (handled) return;
      received = Buffer.concat([received, chunk]);
      const end = received.indexOf('\r\n\r\n');
      if (end < 0) return;
      const length = Number(received.subarray(0, end).toString().match(/(?:^|\r\n)content-length:\s*(\d+)/i)?.[1] ?? 0);
      if (received.length < end + 4 + length) return;
      handled = true;
      handle(socket, number, received.subarray(0, end + 4 + length).toString());
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }));
  return { url: `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/rpc`, connections: () => connections };
}
const recover = (url: string, init: RequestInit, phases: string[] = []) =>
  isolatedHistoryFetch(url, init, phase => phases.push(phase), { recoverMissingHeaders: true });
it('recovers a fully written read that never receives headers on one fresh connection inside the caller deadline', async () => {
  const bytes: string[] = [];
  const f = await fixture((socket, number, data) => { bytes.push(data); if (number === 2) socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n[]'); });
  const phases: string[] = [];
  const response = await recover(f.url, { method: 'POST', body: '{"page_number":2}', headers: { apikey: 'fixture', 'x-client-info': 'fixture.1.v2' }, signal: AbortSignal.timeout(5000) }, phases);
  expect(await response.json()).toEqual([]); expect(f.connections()).toBe(2);
  expect(phases).toContain('headersRetry');
  expect(bytes).toHaveLength(2);
  expect(bytes[1]).toBe(bytes[0]);
}, 10000);
it.each([
  { query: '', retries: false },
  { query: 'fixture', retries: true },
])('records headers recovery only for the filtered v2 read (query=$query)', async ({ query, retries }) => {
  const result = { rows: [], total: 0 };
  const f = await fixture((socket, number) => {
    const body = JSON.stringify(result);
    const timer = setTimeout(() => socket.end(
      'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body,
    ), number === 1 ? 5500 : 1500);
    socket.once('close', () => clearTimeout(timer));
  });
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', new URL(f.url).origin);
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fixture-service');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

  await expect(new SupabaseCatalogSource().getReleaseHistory({ query, month: '', kind: 'all', page: 1 }))
    .resolves.toEqual(result);

  expect(warn).toHaveBeenCalledWith('Catalog history RPC timing', expect.objectContaining({ rpc: 'v2' }));
  const timing = warn.mock.calls.find(([message]) => message === 'Catalog history RPC timing')?.[1];
  expect(timing.transportPhases.headersRetry !== undefined).toBe(retries);
  expect(f.connections()).toBe(retries ? 2 : 1);
});
it('never retries an HTTP error or a body that stalls after headers', async () => {
  const f = await fixture(socket => socket.write('HTTP/1.1 500 Error\r\nContent-Length: 20\r\n\r\n['));
  const controller = new AbortController();
  const response = await recover(f.url, { signal: controller.signal });
  expect(response.status).toBe(500);
  const body = response.text(); controller.abort(new DOMException('fixture', 'TimeoutError'));
  await expect(body).rejects.toThrow();expect(f.connections()).toBe(1);
});
it('does not retry after a caller abort or a transport error', async () => {
  const f = await fixture(socket => socket.destroy());
  await expect(recover(f.url, { signal: AbortSignal.timeout(500) })).rejects.toThrow();
  expect(f.connections()).toBe(1);
  const reason = new DOMException('fixture', 'TimeoutError');
  await expect(recover(f.url, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  expect(f.connections()).toBe(1);
});
it('cancels the recovery timer when the caller aborts a sent request', async () => {
  vi.useFakeTimers();
  let sent!: () => void;
  const received = new Promise<void>(resolve => { sent = resolve; });
  const f = await fixture(() => sent());
  const controller = new AbortController();
  const read = recover(f.url, { method: 'POST', body: '{}', signal: controller.signal });
  await received;
  const reason = new DOMException('fixture', 'TimeoutError'); controller.abort(reason);
  await expect(read).rejects.toBe(reason);
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.connections()).toBe(1);
});
it('stops after one recovery attempt and keeps the existing total deadline', async () => {
  const f = await fixture(() => {});const signal = AbortSignal.timeout(8000);
  const began = performance.now();
  const error = await recover(f.url, { method: 'POST', body: '{}', signal }).catch(error => error);
  expect(error).toBe(signal.reason);
  expect(f.connections()).toBe(2);expect(performance.now()-began).toBeLessThan(9000);
}, 10000);
