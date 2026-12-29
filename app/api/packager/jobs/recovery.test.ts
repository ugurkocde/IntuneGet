import { createServer } from 'node:http';
import { once } from 'node:events';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as database from '@/lib/db';
import { sqliteDb as db, closeSqliteDb } from '@/lib/db/sqlite';
import { staleJobFailurePatch } from '@/lib/stale-jobs';
import { ApiClient } from '@/packager/src/api-client';
import * as rewiring from '@/lib/auto-update/parent-dependency-rewire';
import { DELETE, GET, PATCH, POST } from './route';

const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const handler = { GET, POST, DELETE, PATCH }[req.method as 'GET' | 'POST' | 'DELETE' | 'PATCH'];
  const response = await handler(new NextRequest('http://localhost' + req.url, {
    method: req.method, headers: { authorization: req.headers.authorization! }, body: body || undefined,
  }));
  res.writeHead(response.status).end(await response.text());
});
const app = {
  user_id: 'user', tenant_id: 'tenant', winget_id: 'Fixture.App', version: '2', display_name: 'Fixture',
  installer_type: 'exe', installer_url: 'https://example.invalid/app.exe',
};
let baseUrl: string;
let client: ApiClient;
beforeEach(async () => {
  vi.stubEnv('DATABASE_PATH', ':memory:');
  vi.stubEnv('DATABASE_MODE', 'sqlite');
  vi.stubEnv('PACKAGER_MODE', 'local');
  vi.stubEnv('PACKAGER_API_KEY', 'fixture');
  vi.spyOn(database, 'getDatabase').mockReturnValue(db);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port');
  baseUrl = 'http://127.0.0.1:' + address.port;
  client = new ApiClient({
    api: { url: baseUrl, key: 'fixture' }, packagerId: 'worker',
  } as ConstructorParameters<typeof ApiClient>[0]);
});
afterEach(async () => {
  server.close();
  await once(server, 'close');
  closeSqliteDb();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each(['archived_at', 'cancelled_at'])('skips %s before the SQLite queue limit and rejects an old ID', async field => {
  const first = await db.jobs.create(app);
  expect(await client.getQueuedJobs()).toMatchObject([{ id: first.id }]);
  await db.jobs.update(first.id, { [field]: '2020-01-01', created_at: '2019-01-01' });
  const next = await db.jobs.create(app);
  expect.soft(await client.getQueuedJobs()).toMatchObject([{ id: next.id }]);
  expect((await client.claimJob(first.id)).claimed).toBe(false);
  expect(await db.jobs.getById(first.id)).toMatchObject({ status: 'queued', packager_id: null });
  expect((await client.claimJob(next.id)).claimed).toBe(true);
});

it.each([{ archived_at: '2020-01-01' }, { cancelled_at: '2020-01-01' }, { status: 'cancelled' },
  { status: 'uploading' }, { status: 'deployed' }] as const)('rejects SQLite release after %o', async change => {
  const job = await db.jobs.create(app);
  await db.jobs.claim(job.id, 'worker');
  const current = await db.jobs.update(job.id, change);
  expect(await client.releaseJob(job.id)).toBe(false);
  expect(await db.jobs.getById(job.id)).toEqual(current);
});

const deploy = (id: string) => client.updateJob(id, { status: 'deployed', intuneAppId: 'app' });
const policy = () => db.updatePolicies.getByKey('user', 'tenant', 'Fixture.App');

it.each(['first retry', 'second retry', 'companion retry first', 'standard retry first'])(
  'keeps the split retry binding through SQLite completion (%s)', async order => {
    const config = { startOver: true, separateUpdateOnlyApp: true, updatePolicy: 'auto_update' };
    const original = await db.jobs.create({ ...app, package_config: config });
    const failed = async (id: string) => db.jobs.update(id, { status: 'failed' });
    await failed(original.id);
    const retry = { ...config, splitStandardJobId: original.id };
    if (order === 'second retry') await failed((await db.jobs.create({ ...app, package_config: retry })).id);
    const standard = await db.jobs.create({ ...app, package_config: retry });
    const child = { ...config, updateOnlyCompanion: true, updateOnlyCompanionOf: original.id,
      intuneDisplayName: 'Fixture (Update Only)' };
    if (order.endsWith('first')) await failed((await db.jobs.create({ ...app, package_config: child })).id);
    const companion = await db.jobs.create({ ...app, package_config: child });
    const sequence = order === 'standard retry first' ? [standard, companion] : [companion, standard];
    for (const job of sequence) {
      await db.jobs.claim(job.id, 'worker');
      expect((await client.updateJob(job.id, { status: 'deployed',
        intuneAppId: job === companion ? 'child' : 'main' })).updated).toBe(true);
    }
    expect(await policy()).toMatchObject({ policy_type: 'auto_update', original_upload_history_id: standard.id,
      deployment_config: { updateOnlyCompanion: { standardJobId: original.id, currentIntuneAppId: 'child',
        uploadHistoryId: companion.id } } });
  });

it('applies start over with Notify through the packager API and SQLite', async () => {
  const prior = await db.jobs.create({ ...app, package_config: { updatePolicy: 'auto_update', intuneDisplayName: 'Old name',
    assignments: [{ type: 'allUsers', intent: 'required' }] } });
  await db.jobs.claim(prior.id, 'worker');
  expect((await deploy(prior.id)).updated).toBe(true);
  expect(await policy()).toMatchObject({ policy_type: 'auto_update', original_upload_history_id: prior.id,
    deployment_config: { intuneDisplayName: 'Old name', assignments: [{ type: 'allUsers', intent: 'required' }] } });

  const fresh = await db.jobs.create({ ...app, package_config: { startOver: true, forceCreate: true,
    intuneDisplayName: 'New name', assignments: [] } });
  await db.jobs.claim(fresh.id, 'worker');
  expect((await client.updateJob(fresh.id, { status: 'deployed', intuneAppId: 'fresh' })).updated).toBe(true);
  expect(await policy()).toMatchObject({ policy_type: 'notify', original_upload_history_id: fresh.id,
    deployment_config: { intuneDisplayName: 'New name', assignments: [] } });
  expect(await db.jobs.getById(prior.id)).toMatchObject({ status: 'deployed', intune_app_id: 'app' });
});

it.each(['absent', 'disabled', 'deleted'])('repairs interrupted work with policy state %s and preserves newer changes', async state => {
  const prior = state === 'absent' ? null : await db.updatePolicies.upsert({ ...app, policy_type: 'notify' });
  const job = await db.jobs.create({ ...app, package_config: { updatePolicy: 'auto_update' } });
  await db.jobs.claim(job.id, 'worker');
  const check = { ...app, intune_app_id: 'app', current_version: '1', latest_version: '2' };
  await db.updateCheckResults.upsert({ ...check, updated_at: '2020-01-01T00:00:00.000Z' });
  const create = db.uploadHistory.create.bind(db.uploadHistory);
  vi.spyOn(db.uploadHistory, 'create').mockImplementationOnce(async data => {
    await create(data);
    vi.spyOn(db.uploadHistory, 'hasForJob').mockRejectedValueOnce(new Error('offline'));
    throw new Error('lost response');
  });
  expect((await deploy(job.id)).updated).toBe(false);
  expect(await policy()).toEqual(prior);
  if (prior && state === 'disabled') {
    await db.updatePolicies.update(prior.id, 'user', { is_enabled: false, updated_at: '2099-01-01T00:00:00.000Z' });
  }
  if (prior && state === 'deleted') await db.updatePolicies.delete(prior.id, 'user');
  expect((await Promise.all([deploy(job.id), deploy(job.id)])).every(r => r.updated)).toBe(true);
  const saved = await policy();
  expect(await db.updateCheckResults.list('user', {})).toHaveLength(0);
  if (prior) {
    if (state === 'disabled') expect(saved).toMatchObject({ policy_type: 'notify', is_enabled: false });
    else expect(saved).toBeNull();
    return;
  }
  expect(saved).toMatchObject({ policy_type: 'auto_update', original_upload_history_id: job.id });
  await db.updatePolicies.update(saved!.id, 'user', { is_enabled: false, policy_type: 'ignore' });
  await db.updateCheckResults.upsert({ ...check, latest_version: '3', updated_at: '2099-01-01T00:00:00.000Z' });
  expect((await deploy(job.id)).updated).toBe(true);
  expect(await policy()).toMatchObject({ is_enabled: false, policy_type: 'ignore' });
  expect(await db.updateCheckResults.list('user', {})).toHaveLength(1);
  await db.updatePolicies.delete(saved!.id, 'user');
  expect((await deploy(job.id)).updated).toBe(true);
  expect(await policy()).toBeNull();
  expect(await db.uploadHistory.listAll()).toHaveLength(1);
});

it('recovers a timed out automatic deployment through the packager client', async () => {
  const saved = await db.updatePolicies.upsert({ ...app, policy_type: 'auto_update', consecutive_failures: 1 });
  const job = await db.jobs.create({ ...app, is_auto_update: true, auto_update_policy_id: saved.id });
  await db.jobs.claim(job.id, 'worker');
  await db.autoUpdateHistory.create({ packaging_job_id: job.id, policy_id: saved.id, status: 'packaging',
    from_version: '1', to_version: '2', update_type: 'major' });
  await db.jobs.update(job.id, {
    ...staleJobFailurePatch(job, new Date().toISOString(), true), error_details: { timeout: true },
  });
  expect((await policy())?.consecutive_failures).toBe(2);
  for (let i = 0; i < 2; i++) expect((await deploy(job.id)).updated).toBe(true);
  expect(await db.jobs.getById(job.id)).toMatchObject({ status: 'deployed', error_message: null, error_details: null });
  expect(await db.autoUpdateHistory.list('user', { limit: 10, offset: 0 })).toMatchObject([{ status: 'completed', error_message: null }]);
  expect((await policy())?.consecutive_failures).toBe(1);
});

it('records deployment when the policy version read fails', async () => {
  const job = await db.jobs.create({ ...app, package_config: { updatePolicy: 'auto_update' } });
  await db.jobs.claim(job.id, 'worker');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(db.updatePolicies, 'getByKey').mockRejectedValueOnce({ code: 'SQLITE_BUSY', message: 'private' });
  const response = await fetch(baseUrl + '/api/packager/jobs', {
    method: 'PATCH', headers: { authorization: 'Bearer fixture' },
    body: JSON.stringify({ jobId: job.id, packagerId: 'worker', status: 'deployed', intuneAppId: 'app' }),
  });
  expect(response.status).toBe(200);
  expect(await db.jobs.getById(job.id)).toMatchObject({ status: 'deployed', intune_app_id: 'app' });
  expect(await db.uploadHistory.listAll()).toHaveLength(1);
  expect(await policy()).toMatchObject({ policy_type: 'auto_update', original_upload_history_id: job.id });
  expect(log).toHaveBeenCalledWith(`[Packager Jobs API] Policy version read failed for job ${job.id} (code: SQLITE_BUSY)`);
});

it('preserves an existing policy on replay with an unknown policy version', async () => {
  const prior = await db.updatePolicies.upsert({ ...app, policy_type: 'notify' });
  const job = await db.jobs.create({ ...app, package_config: { updatePolicy: 'auto_update' } });
  await db.jobs.claim(job.id, 'worker');
  vi.spyOn(db.updatePolicies, 'getByKey').mockRejectedValueOnce({ code: 'SQLITE_BUSY' });
  vi.spyOn(db.uploadHistory, 'create').mockRejectedValueOnce(new Error('offline'));
  expect((await deploy(job.id)).updated).toBe(false);
  expect((await db.jobs.getById(job.id))?.package_config).toMatchObject({ pendingPackagerPolicy: 'unknown' });
  expect((await deploy(job.id)).updated).toBe(true);
  expect(await policy()).toEqual(prior);
});

it('saves the chosen policy even if stale result cleanup fails', async () => {
  const job = await db.jobs.create({ ...app, package_config: { updatePolicy: 'auto_update' } });
  await db.jobs.claim(job.id, 'worker');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(db.updateCheckResults, 'deleteBeforeDeployment').mockRejectedValueOnce({ code: 'SQLITE_BUSY', message: 'private' });
  expect((await deploy(job.id)).updated).toBe(true);
  expect(await policy()).toMatchObject({ policy_type: 'auto_update' });
  expect(log).toHaveBeenCalledWith(`[Packager Jobs API] Cleanup failed for job ${job.id} (code: SQLITE_BUSY)`);
});

it('saves the policy across a heartbeat during dependency rewiring', async () => {
  const job = await db.jobs.create({ ...app, package_config: { updatePolicy: 'auto_update' } });
  await db.jobs.claim(job.id, 'worker');
  vi.spyOn(rewiring, 'rewireParentsAfterDeployment').mockImplementationOnce(async (_, deployed) => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(deployed.updated_at) + 1000 });
    try {
      expect((await client.updateJob(job.id, {})).updated).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  expect((await deploy(job.id)).updated).toBe(true);
  expect(await policy()).toMatchObject({ policy_type: 'auto_update' });
});

it('merges the companion app ID when the automatic standard deployment finishes during rewiring', async () => {
  const saved = await db.updatePolicies.upsert({ ...app, policy_type: 'auto_update', deployment_config: {
    displayName: 'Fixture', publisher: 'Fixture', architecture: 'x64', installerType: 'exe',
    installCommand: 'install', uninstallCommand: 'uninstall', installScope: 'machine', detectionRules: [],
    updateOnlyCompanion: { intuneDisplayName: 'Companion', assignments: [], currentIntuneAppId: 'old',
      uploadHistoryId: 'old-job', deployedVersion: '1' },
  } });
  const automatic = { ...app, is_auto_update: true, auto_update_policy_id: saved.id };
  const standard = await db.jobs.create(automatic);
  await db.jobs.claim(standard.id, 'other');
  await db.autoUpdateHistory.create({ packaging_job_id: standard.id, policy_id: saved.id, status: 'packaging',
    from_version: '1', to_version: '2', update_type: 'major' });
  const job = await db.jobs.create({ ...automatic, package_config: { updateOnlyCompanion: true, intuneDisplayName: 'Companion' } });
  await db.jobs.claim(job.id, 'worker');
  vi.spyOn(rewiring, 'rewireParentsAfterDeployment').mockImplementationOnce(async () => {
    await db.jobs.update(standard.id, { status: 'deployed', intune_app_id: 'standard', completed_at: '2099-01-01T00:00:00.000Z' });
  });
  expect((await deploy(job.id)).updated).toBe(true);
  expect((await policy())?.deployment_config?.updateOnlyCompanion?.currentIntuneAppId).toBe('app');
});

it('merges a simultaneous settings save with the initial cart policy', async () => {
  const saved = await db.updatePolicies.upsert({ ...app, policy_type: 'notify' });
  const job = await db.jobs.create({ ...app, package_config: { updatePolicy: 'auto_update' } });
  await db.jobs.claim(job.id, 'worker');
  vi.spyOn(rewiring, 'rewireParentsAfterDeployment').mockImplementationOnce(async () => {
    await db.updatePolicies.update(saved.id, 'user', { auto_update_scope: 'minor', updated_at: '2099-01-01T00:00:00.000Z' });
  });
  expect((await deploy(job.id)).updated).toBe(true);
  expect(await policy()).toMatchObject({ policy_type: 'auto_update', auto_update_scope: 'minor' });
});
