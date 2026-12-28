import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { _resetSnapshotStoreForTest, getSnapshotDb, SnapshotUnavailableError } from './snapshot-store';

const get = vi.hoisted(() => vi.fn());
vi.mock('node:https', () => ({ get }));

let dir: string;

afterEach(() => {
  _resetSnapshotStoreForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  get.mockReset();
  rmSync(dir, { recursive: true, force: true });
});

async function refresh(validChecksum: boolean) {
  dir = mkdtempSync(path.join(tmpdir(), 'catalog-refresh-'));
  vi.stubEnv('CATALOG_SNAPSHOT_DIR', dir);
  vi.stubEnv('CATALOG_SNAPSHOT_FILE', undefined);
  vi.stubEnv('CATALOG_SNAPSHOT_BASE_URL', 'https://catalog.test');
  const db = new Database(path.join(dir, 'catalog.sqlite'));
  db.pragma('synchronous = OFF');
  db.exec(`
    CREATE TABLE curated_apps(id);
    CREATE TABLE curated_fts(id);
    CREATE TABLE version_history(id);
    CREATE TABLE sccm_winget_mappings(id);
  `);
  db.close();

  const gzip = gzipSync('This downloaded file is not a SQLite database.');
  const sha256 = validChecksum ? createHash('sha256').update(gzip).digest('hex') : '0'.repeat(64);
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 1, version: 'new', sha256 }));
  get.mockImplementation((url: string, respond: (stream: Readable) => void) => {
    const body = url.endsWith('/manifest.json') ? manifest : gzip;
    respond(Object.assign(Readable.from([body]), { statusCode: 200 }));
    return new EventEmitter();
  });

  let logged!: () => void;
  const refreshFailed = new Promise<void>(resolve => { logged = resolve; });
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(method =>
    vi.spyOn(console, method).mockImplementation(() => { if (method === 'error') logged(); })
  );
  const current = await getSnapshotDb();
  await refreshFailed;
  expect(current.open).toBe(true);
  return spies.flatMap(spy => spy.mock.calls);
}

it('logs only the SQLite code when a background refresh downloads an invalid database', async () => {
  expect(await refresh(true)).toEqual([
    ['Catalog snapshot refresh failed:', 'Catalog snapshot: database error (code: SQLITE_NOTADB)'],
  ]);
});

it('logs the original snapshot error when the checksum fails', async () => {
  const calls = await refresh(false);
  expect(calls).toEqual([
    ['Catalog snapshot refresh failed:', new SnapshotUnavailableError('Catalog snapshot sha256 does not match the manifest')],
  ]);
  expect(calls[0][1]).toBeInstanceOf(SnapshotUnavailableError);
});
