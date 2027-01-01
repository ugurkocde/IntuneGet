import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { GET } from './route';

const { email, hook, client } = vi.hoisted(() => ({ email: vi.fn(), hook: vi.fn(), client: {} }));
vi.mock('@/lib/cron-auth', () => ({ isAuthorizedCronRequest: () => true }));
vi.mock('@/lib/email/service', () => ({ isEmailConfigured: () => true, sendUpdateNotificationEmail: email }));
vi.mock('@/lib/webhooks/service', () => ({ deliverWebhook: hook }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => client }));

let db: PGlite;
const prefs = { user_id: 'u', email_enabled: true, email_frequency: 'weekly', email_address: 'u@example.invalid' };
const hooks = [{ id: 'one', user_id: 'u', is_enabled: true }];
const receipt = async (updates: unknown, channel: string | null, required: string[]) =>
  (await db.query('select * from record_update_notification($1, $2, $3, $4)', [
    'u', JSON.stringify(updates), channel, required,
  ])).rows;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create table update_check_results (
      id uuid primary key default gen_random_uuid(), user_id text default 'u', tenant_id text default 't',
      winget_id text, latest_version text default '2', notified_at timestamptz, dismissed_at timestamptz
    );
  `);
  await db.exec(await readFile(new URL('../../../../supabase/migrations/20261231200000_update_notification_channels.sql',
    import.meta.url), 'utf8'));
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.invalid');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fixture');
  Object.assign(client, {
    rpc: async (name: string, args: { p_updates: unknown; p_channel: string | null; p_required: string[] }) => {
      expect(name).toBe('record_update_notification');
      return { data: await receipt(args.p_updates, args.p_channel, args.p_required) };
    },
    from(table: string) {
      let after = false;
      const filters: string[] = [];
      const q = {
        eq: () => q, in: () => q, order: () => q, limit: () => q, select: () => q,
        gt() { after = true; return q; },
        is(column: string) { filters.push(column); return q; },
        maybeSingle: async () => ({ data: table === 'notification_preferences' ? prefs : null }),
        insert: async () => ({}), update: () => ({ eq: async () => ({}) }),
        async then(resolve: (result: unknown) => void) {
          const data = after ? [] : table === 'notification_preferences' ? [prefs]
            : table === 'webhook_configurations' ? hooks
            : table === 'update_check_results' ? (await db.query('select * from update_check_results')).rows
              .filter(row => filters.every(k => (row as Record<string, unknown>)[k] === null)) : [];
          resolve({ data });
        },
      };
      return q;
    },
  });
}, 60000);

afterAll(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await db?.close();
});

async function run(day: string) {
  vi.setSystemTime(new Date(day + 'T09:00:00Z'));
  const response = await GET(new Request('https://fixture.invalid/api/cron/send-notifications'));
  return response.json();
}

it('keeps weekly email pending, retries only failed destinations and resets receipts for a new version', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  await db.exec("insert into update_check_results(winget_id) values ('App.One')");
  hook.mockResolvedValue({ success: true });
  email.mockResolvedValue({ success: true });
  expect(await run('2026-12-01')).toMatchObject({ emailsSent: 0, webhooksSent: 1, updatesProcessed: 0 });
  expect(await run('2026-12-02')).toMatchObject({ emailsSent: 0, webhooksSent: 0 });
  expect(await run('2026-12-06')).toMatchObject({ emailsSent: 1, webhooksSent: 0, updatesProcessed: 1 });
  expect(email.mock.calls[0][1].updates).toMatchObject([{ winget_id: 'App.One', latest_version: '2' }]);
  expect(hook).toHaveBeenCalledTimes(1);

  const prior = (await db.query('select id, latest_version from update_check_results')).rows;
  await db.exec("update update_check_results set latest_version = '3'");
  expect(await receipt(prior, 'email', ['email'])).toEqual([]);
  prefs.email_frequency = 'daily';
  email.mockResolvedValueOnce({ success: false, error: 'unavailable' });
  expect(await run('2026-12-07')).toMatchObject({ emailsSent: 0, webhooksSent: 1, updatesProcessed: 0 });
  await db.exec("insert into update_check_results(winget_id) values ('App.Two')");
  hooks.push({ id: 'two', user_id: 'u', is_enabled: true });
  hook.mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false, error: 'failed' });
  expect(await run('2026-12-08')).toMatchObject({ emailsSent: 1, webhooksSent: 1, updatesProcessed: 0 });
  expect(hook.mock.calls[2][1].updates).toMatchObject([{ winget_id: 'App.Two' }]);
  expect(email.mock.calls[2][1].summary.total).toBe(2);
  expect(await run('2026-12-09')).toMatchObject({ emailsSent: 0, webhooksSent: 1, updatesProcessed: 2 });
  expect(hook.mock.calls[4][0].id).toBe('two');
  expect(await run('2026-12-10')).toMatchObject({ pendingUpdates: 0 });
}, 30000);
