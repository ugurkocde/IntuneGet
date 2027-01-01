import { createClient } from '@supabase/supabase-js';
import { ApiClient } from './api-client.js';
import type { PackagerConfig } from './config.js';

export async function withEspLease(config: PackagerConfig, tenantId: string, profileId: string,
  update: (deadline: number, setWritePending: (pending: boolean) => void) => Promise<void>): Promise<void> {
  const holder = crypto.randomUUID();
  const key = JSON.stringify([tenantId.toLowerCase(), profileId.toLowerCase()]);
  const api = config.mode === 'api' ? new ApiClient(config) : null;
  const db = api ? null : createClient(config.supabase.url, config.supabase.serviceRoleKey, {
    ...(config.proxy?.enabled ? { global: { fetch: config.proxy.webFetch } } : {}),
    auth: { persistSession: false, autoRefreshToken: false },
  });

  async function change(release: boolean, signal: AbortSignal) {
    if (api) return api.changeEspLease(tenantId, profileId, holder, release, signal);
    const { data, error } = await db!.rpc('esp_profile_lease', {
      p_key: key, p_holder: holder, p_release: release,
    }).abortSignal(signal);
    if (error || typeof data !== 'boolean') throw new Error('ESP coordination unavailable');
    return data;
  }

  const waitUntil = Date.now() + 30_000;
  const signal = AbortSignal.timeout(30_000);
  while (Date.now() < waitUntil) {
    // Count network time against the 45s lease, leaving margin for an in-flight PATCH.
    const deadline = Date.now() + 30_000;
    if (await change(false, signal)) {
      let writePending = false;
      try {
        if (Date.now() >= deadline) throw new Error('ESP lease deadline exceeded');
        await update(deadline, pending => { writePending = pending; });
        return;
      } finally {
        // Keep the remaining lease if Graph could still commit a delayed PATCH.
        if (!writePending && Date.now() < deadline) {
          await change(true, AbortSignal.timeout(5000)).catch(() => console.warn('ESP lease will expire automatically'));
        }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('ESP profile is busy');
}
