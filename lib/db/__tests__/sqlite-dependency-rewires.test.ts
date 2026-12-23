import { afterEach, expect, it, vi } from 'vitest';
import { closeSqliteDb, sqliteDb } from '../sqlite';

afterEach(() => {
  closeSqliteDb();
  vi.unstubAllEnvs();
});

it('queues only saved parent dependencies in the tenant upon recording a replacement deployment', async () => {
  vi.stubEnv('DATABASE_PATH', ':memory:');
  const source = '11111111-1111-4111-8111-111111111111';
  const parent = '22222222-2222-4222-8222-222222222222';
  const replacement = '33333333-3333-4333-8333-333333333333';
  const create = (tenantId: string, appId?: string, relationshipType = 'dependency') =>
    sqliteDb.jobs.create({
      user_id: 'fixture-user', tenant_id: tenantId, winget_id: 'Fixture.App',
      display_name: 'Fixture App', installer_type: 'exe', installer_url: 'https://fixture.invalid/app.exe',
      version: '2', is_auto_update: !appId, status: 'uploading',
      package_config: appId ? { relationships: [{ targetId: source, relationshipType }] } : { sourceIntuneAppId: source },
    });
  const parentJob = await create('tenant', parent);
  await sqliteDb.jobs.update(parentJob.id, { status: 'deployed', intune_app_id: parent });
  const anotherTenant = await create('other-tenant', '44444444-4444-4444-8444-444444444444');
  await sqliteDb.jobs.update(anotherTenant.id, { status: 'deployed', intune_app_id: '44444444-4444-4444-8444-444444444444' });
  const supersedence = await create('tenant', '55555555-5555-4555-8555-555555555555', 'supersedence');
  await sqliteDb.jobs.update(supersedence.id, { status: 'deployed', intune_app_id: '55555555-5555-4555-8555-555555555555' });

  const replacementJob = await create('tenant');
  await sqliteDb.jobs.update(replacementJob.id, { status: 'deployed', intune_app_id: replacement });
  const pending = await sqliteDb.dependencyRewires.list(new Date().toISOString(), 20);
  expect(pending).toEqual([expect.objectContaining({ replacement_job_id: replacementJob.id, parent_app_id: parent, attempts: 0 })]);
  await sqliteDb.jobs.update(replacementJob.id, { status: 'deployed' });
  expect(await sqliteDb.dependencyRewires.list(new Date().toISOString(), 20)).toEqual(pending);

  const secondJob = await create('tenant');
  await sqliteDb.jobs.update(secondJob.id, { status: 'deployed', intune_app_id: replacement });
  const now = new Date();
  const [second] = await sqliteDb.dependencyRewires.list(now.toISOString(), 1, secondJob.id);
  const lease = new Date(now.getTime() + 60_000).toISOString();
  const parentKey = `tenant:${parent}`;
  expect(await sqliteDb.dependencyRewires.claim(pending[0], parentKey, now.toISOString(), lease)).toBe(true);
  expect(await sqliteDb.dependencyRewires.claim(second, parentKey, now.toISOString(), lease)).toBe(false);
  await sqliteDb.dependencyRewires.finish({ ...pending[0], attempts: 1 });
  expect(await sqliteDb.dependencyRewires.claim(second, parentKey, now.toISOString(), lease)).toBe(true);
});
