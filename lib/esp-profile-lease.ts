import type { SupabaseClient } from '@supabase/supabase-js';
import { getServerClientOrNull } from './supabase';

export async function changeEspLease(key: string, holder: string, release: boolean) {
  const client: SupabaseClient | null = getServerClientOrNull();
  const db = client ? null : (await import('./db/sqlite')).getDb();
  db?.exec('CREATE TABLE IF NOT EXISTS esp_profile_leases (profile_key TEXT PRIMARY KEY, holder TEXT, expires_at INTEGER)');
  if (client) {
    const { data, error } = await client.rpc('esp_profile_lease', { p_key: key, p_holder: holder, p_release: release });
    if (error) throw new Error('ESP profile coordination unavailable');
    return data === true;
  }
  if (release) return db!.prepare('DELETE FROM esp_profile_leases WHERE profile_key = ? AND holder = ?').run(key, holder).changes > 0;
  return db!.prepare(`INSERT INTO esp_profile_leases VALUES (?, ?, unixepoch() + 45)
    ON CONFLICT(profile_key) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
    WHERE expires_at <= unixepoch()`).run(key, holder).changes > 0;
}

export async function withEspLease<T>(
  key: string,
  operation: (signal: AbortSignal, setWritePending: (pending: boolean) => void) => Promise<T>
): Promise<T> {
  const holder = crypto.randomUUID();
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    // Start the Graph deadline before acquisition so a delayed reply cannot outlive the lease.
    const signal = AbortSignal.timeout(30_000);
    if (await changeEspLease(key, holder, false)) {
      let writePending = false;
      try {
        signal.throwIfAborted();
        return await operation(signal, pending => { writePending = pending; });
      } finally {
        // A dropped response can precede the Graph commit even before the deadline.
        if (!writePending && !signal.aborted) {
          await changeEspLease(key, holder, true).catch(() => console.warn('ESP lease release failed. The lease will expire automatically.'));
        }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('ESP profile is busy');
}
