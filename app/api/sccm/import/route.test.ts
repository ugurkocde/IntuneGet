import { createClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { notifyUserOfPendingUpdates } from '@/lib/notifications/notify-user';
import { skippedImportFile } from '@/lib/sccm/import-file';
import { POST as importApps } from './route';
import { POST as createMigration } from '../migrations/route';

const identity = { userId: 'user', tenantId: 'tenant', email: 'account@example.test', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] };
const sendMail = vi.hoisted(() => vi.fn(async () => ({ success: true })));
vi.mock('@/lib/auth/parse-token', () => ({ getAuthFromRequest: async () => identity }));
vi.mock('@/lib/email/service', () => ({
  sendUpdateNotificationEmail: sendMail,
  isEmailConfigured: () => true,
}));
vi.mock('@/lib/webhooks/service', () => ({ deliverWebhook: vi.fn() }));
vi.mock('@/lib/supabase', () => ({ createServerClient: () => db }));

let email: string | undefined;
let batch: number;
const rejected = new Set<number>();
const saved: Record<string, string>[] = [];
const history: Record<string, unknown>[] = [];
const migrations: Record<string, unknown>[] = [];

// Run the real PostgREST client against an in-memory transport, including
// conflict resolution, atomic batches, history and the digest recipient lookup.
const db = createClient('http://localhost:54321', 'fixture', {
  auth: { persistSession: false, autoRefreshToken: false },
  global: { fetch: async (url, init) => {
    const table = new URL(String(url)).pathname.split('/').pop();
    const body = init?.body && JSON.parse(String(init.body));
    switch (table) {
      case 'user_profiles':
        if (body) {
          const ignore = new Headers(init.headers).get('prefer')?.includes('resolution=ignore-duplicates');
          if (!email || !ignore) email = body.email;
        }
        return Response.json(email ? [{ id: 'user', email }] : []);
      case 'sccm_migrations':
        if (init?.method === 'PATCH') Object.assign(migrations.at(-1)!, body);
        else migrations.push({ ...body, id: 'migration' });
        return Response.json(migrations.at(-1));
      case 'sccm_apps':
        if (rejected.has(++batch)) return Response.json({ message: 'Rejected' }, { status: 409 });
        saved.push(...body);
        return new Response(null, { status: 201 });
      case 'sccm_migration_history':
        history.push(body);
        break;
      case 'notification_preferences':
        return Response.json([{ email_enabled: true }]);
    }
    return Response.json([]);
  } },
});

beforeEach(() => {
  email = 'contact@example.test';
  batch = 0;
  rejected.clear();
  saved.length = migrations.length = history.length = 0;
  sendMail.mockClear();
});

function request(body: object) {
  return new NextRequest('http://localhost/api/sccm/import', { method: 'POST', body: JSON.stringify(body) });
}

const csv = 'CI_ID,LocalizedDisplayName,Technology,InstallCommand\r\n' +
  '1,"One, Inc.",MSIX,"line ""one""\r\nline two"\r\n2,Two,AppX,run\n3,Three,MSI,run\n4,Four,Other,run';
const upload = (fileContent = csv, fileType = 'csv') =>
  importApps(request({ fileContent, fileType, fileName: 'fixture.' + fileType, migrationName: 'Test' }));

it.each(['create', 'import'])('preserves existing email and creates missing profiles from identity on %s', async path => {
  const post = () => path === 'create'
    ? createMigration(request({ name: 'Test', email: 'untrusted@example.test' }))
    : upload();
  expect((await post()).status).toBe(201);
  expect(email).toBe('contact@example.test');
  email = undefined;
  expect((await post()).status).toBe(201);
  expect(email).toBe(identity.email);
});

it('preserves quoted content, classifies technologies and reports malformed source lines', async () => {
  const content = csv + '\n5,Wrong width\n6,,Script,run\n7,"unclosed';
  const result = await (await upload(content)).json();
  expect(result).toMatchObject({ success: true, totalApps: 7, validApps: 4, skippedApps: 3 });
  expect(result.errors.map((e: { row: number }) => e.row)).toEqual([7, 8, 9]);
  expect(saved.map(app => app.technology)).toEqual(['MSIX', 'MSIX', 'MSI', 'Unknown']);
  expect(saved[0]).toMatchObject({ display_name: 'One, Inc.', sccm_install_command: 'line "one"\r\nline two' });
});

it('reports complete failure and still sends the digest to the original address', async () => {
  rejected.add(1);
  const response = await upload();
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ success: false, totalApps: 4, validApps: 0, skippedApps: 4 });
  expect(migrations[0]).toMatchObject({ status: 'error', total_apps: 0 });
  await vi.waitFor(() => expect(history[0]).toMatchObject({ success: false, affected_count: 0 }));
  await notifyUserOfPendingUpdates(db, 'user', { respectFrequency: false, pendingUpdates: [{
    id: 'update', tenant_id: 'tenant', winget_id: 'Vendor.App', latest_version: '2',
  } as import('@/types/notifications').UpdateCheckResult] });
  expect(sendMail).toHaveBeenCalledWith('contact@example.test', expect.anything(), undefined);
});

it.each(['csv', 'json'])('reimports just the rejected second batch of a %s export', async type => {
  const apps = Array.from({ length: 103 }, (_, i) => ({ ci_id: String(i), localizedDisplayName: 'Line\nTwo' }));
  const content = type === 'csv' ? 'CI_ID,LocalizedDisplayName\n' +
    apps.map(app => app.ci_id + ',"Line\nTwo"').join('\n') : JSON.stringify({ version: '1', applications: apps });
  rejected.add(2);
  const result = await (await upload(content, type)).json();
  expect(result).toMatchObject({ success: true, totalApps: 103, validApps: 100, skippedApps: 3 });
  expect(migrations[0]).toMatchObject({ status: 'ready', total_apps: 100 });
  const retry = skippedImportFile(content, type as 'csv' | 'json', new Set(result.errors.map((e: { row: number }) => e.row)));
  expect(await (await upload(retry, type)).json()).toMatchObject({ success: true, validApps: 3, skippedApps: 0 });
  expect(saved.map(app => app.sccm_ci_id)).toEqual(apps.map(app => app.ci_id));
});
