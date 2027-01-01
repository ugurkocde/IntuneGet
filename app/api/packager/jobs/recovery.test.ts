import { createServer } from 'node:http';
import { once } from 'node:events';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as database from '@/lib/db';
import { sqliteDb as db, closeSqliteDb } from '@/lib/db/sqlite';
import { STALE_JOB_BATCH_SIZE } from '@/lib/db/recover-stale-jobs';
import { GET as health } from '../health/route';
import { staleJobFailurePatch } from '@/lib/stale-jobs';
import { ApiClient } from '@/packager/src/api-client';
import { JobPoller } from '@/packager/src/job-poller';
import { recoveryOwner, waitingForRecovery } from '@/packager/src/job-claim';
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

it.each([true, undefined])('clears the upload timestamp only with explicit no-app proof (%s)', async noAppCreated => {
  const { id } = await db.jobs.create(app);
  expect((await client.claimJob(id)).claimed).toBe(true);
  await client.updateStatus(id, 'uploading');
  const { upload_started_at: started, claimed_at } = (await db.jobs.getById(id))!;
  expect(started).toBeTruthy();
  await client.updateStatus(id, 'failed', {
    error: 'Graph API POST failed: 403', noAppCreated, claimedAt: noAppCreated ? claimed_at! : undefined,
  });
  expect(await db.jobs.getById(id)).toMatchObject({ status: 'failed', upload_started_at: noAppCreated ? null : started });
});

it.each(['INTUNE_APPROVAL_REQUIRED', 'WORKFLOW_RESULT_UNKNOWN'])(
  'retains a failed create checkpoint over HTTP for %s', async errorCode => {
    const { id } = await db.jobs.create(app);
    await client.claimJob(id);
    await client.updateStatus(id, 'uploading');
    const job = (await db.jobs.getById(id))!;
    const failure = { status: 'failed', claimedAt: job.claimed_at!, errorCode,
      errorDetails: { intuneResourceState: 'reconciliation_failed', diagnostics: 'private' } };
    expect((await client.updateJob(id, { ...failure, noAppCreated: true })).updated).toBe(false);
    expect((await client.updateJob(id, { ...failure, claimedAt: 'stale' })).updated).toBe(false);
    expect((await client.updateJob(id, failure)).updated).toBe(true);
    const saved = await db.jobs.getById(id);
    expect(saved).toMatchObject({ status: 'failed', error_code: errorCode, intune_app_id: null,
      error_category: errorCode === 'INTUNE_APPROVAL_REQUIRED' ? 'approval' : 'system',
      upload_started_at: job.upload_started_at });
    expect(saved?.error_details).toEqual({ intuneResourceState: 'reconciliation_failed' });
  });

it('records approval for the same app while protecting another activation or worker claim', async () => {
  const { id } = await db.jobs.create(app);
  await client.claimJob(id);
  const intuneAppId = '95bc5af1-405f-4567-90b3-2ed360974cf1';
  await client.updateStatus(id, 'uploading');
  await client.updateStatus(id, 'uploading', { intuneAppId });
  await client.updateStatus(id, 'uploading', { intuneAppId, activationVersion: '9' });
  const job = (await db.jobs.getById(id))!;
  const failure = { status: 'failed', claimedAt: job.claimed_at!, intuneAppId, errorCode: 'INTUNE_APPROVAL_REQUIRED',
    errorDetails: { intuneAppId, intuneResourceState: 'retained_existing_app' } };
  expect((await client.updateJob(id, { ...failure, intuneAppId: 'other' })).updated).toBe(false);
  expect((await client.updateJob(id, { ...failure, rejectedActivationVersion: '9' })).updated).toBe(false);
  expect((await client.updateJob(id, failure)).updated).toBe(true);
  expect(await db.jobs.getApprovalFailures('tenant', app.winget_id)).toMatchObject([{
    id, status: 'failed', error_code: failure.errorCode, error_category: 'approval', error_details: failure.errorDetails,
  }]);
});

it.each([{ intune_app_id: 'existing' }, { error_code: 'WORKFLOW_RESULT_UNKNOWN' }, { claimed_at: '2027-01-02' }])(
  'preserves a checkpoint racing a no-app report %o', async checkpoint => {
    const { id } = await db.jobs.create(app);
    expect((await client.claimJob(id)).claimed).toBe(true);
    await client.updateStatus(id, 'uploading');
    const { upload_started_at: started, claimed_at } = (await db.jobs.getById(id))!;
    const update = db.jobs.update.bind(db.jobs);
    vi.spyOn(db.jobs, 'update').mockImplementationOnce(async (...args) => {
      await update(id, checkpoint);
      return update(...args);
    });
    expect((await client.updateJob(id, { status: 'failed', noAppCreated: true, claimedAt: claimed_at! })).updated).toBe(false);
    expect(await db.jobs.getById(id)).toMatchObject({ status: 'uploading', upload_started_at: started, ...checkpoint });
  },
);

it('grants a single configuration claim and preserves it across HTTP recovery', async () => {
  const { id } = await db.jobs.create(app);
  const original = (await client.claimJob(id)).job!;
  const intuneAppId = 'app';
  await client.updateStatus(id, 'uploading');
  await client.updateStatus(id, 'uploading', { intuneAppId });
  await client.updateStatus(id, 'uploading', { intuneAppId, activationVersion: '9' });
  const configurationClaim = { version: '9', token: crypto.randomUUID() };
  const request = { intuneAppId, claimedAt: original.claimed_at, configurationClaim };
  const send = (extra = {}) => client.updateJob(id, { status: 'uploading', ...request, ...extra });
  expect((await send({ claimedAt: 'stale' })).updated).toBe(false);
  expect((await send({ configurationClaim: { ...configurationClaim, version: '8' } })).updated).toBe(false);
  const update = db.jobs.update.bind(db.jobs);
  vi.spyOn(db.jobs, 'update').mockImplementationOnce(async (...args) => {
    await client.updateStatus(id, 'uploading', request);
    return update(...args);
  });
  // An activation that read the job before the claim cannot replace it.
  expect((await client.updateJob(id, { status: 'uploading', intuneAppId, activationVersion: '9' })).updated).toBe(false);
  await client.updateStatus(id, 'uploading', request);
  expect((await send({ configurationClaim: { ...configurationClaim, token: crypto.randomUUID() } })).updated).toBe(false);
  await db.jobs.update(id, waitingForRecovery);
  const next = (await client.claimJob(id, intuneAppId)).job!;
  expect(next.error_details).toEqual({ localConfigurationAppId: intuneAppId,
    localConfigurationToken: configurationClaim.token, localConfigurationVersion: '9' });
  expect((await send({ claimedAt: next.claimed_at, configurationClaim: { ...configurationClaim, token: crypto.randomUUID() } })).updated).toBe(false);
  expect((await client.updateJob(id, { status: 'deployed', intuneAppId, claimedAt: 'stale' })).updated).toBe(false);
  await client.updateStatus(id, 'deployed', { intuneAppId, claimedAt: next.claimed_at, warnings: ['Check Intune'] });
  expect(await db.jobs.getById(id)).toMatchObject({ status: 'deployed', error_code: null, error_details: null, warnings: ['Check Intune'] });
});

it('keeps the exact activation across a lost HTTP worker and clears it on confirmed deployment', async () => {
  const { id } = await db.jobs.create(app);
  expect((await client.claimJob(id)).claimed).toBe(true);
  await client.updateStatus(id, 'uploading');
  await client.updateStatus(id, 'uploading', { intuneAppId: 'app' });
  await client.updateStatus(id, 'uploading', { intuneAppId: 'app', activationVersion: '9' });
  const stale = await db.jobs.update(id, { packager_heartbeat_at: '2020-01-01T00:00:00Z' });
  for (const [params, key, status] of [
    ['status=queued', 'fixture', 200], ['status=uploading&recoverUploads=1', 'fixture', 200],
    ['status=queued&recoverUploads=1', 'wrong', 401],
  ] as const) {
    const response = await fetch(baseUrl + '/api/packager/jobs?' + params, { headers: { Authorization: 'Bearer ' + key } });
    expect(response.status).toBe(status);
    await response.text();
    expect(await db.jobs.getById(id)).toEqual(stale);
  }
  const replacement = new JobPoller({
    mode: 'api', api: { url: baseUrl, key: 'fixture' }, packagerId: 'replacement',
    polling: { interval: 60_000, staleJobTimeout: 300_000 },
  } as ConstructorParameters<typeof JobPoller>[0]);
  const handler = vi.fn(async () => {});
  try {
    await replacement.start(handler);
  } finally {
    replacement.stop();
  }
  expect(handler).toHaveBeenCalledWith(expect.objectContaining({
    id, packager_id: 'replacement', status: 'uploading', intune_app_id: 'app', error_code: 'WORKFLOW_RESULT_UNKNOWN',
    error_details: { localActivationAppId: 'app', localActivationVersion: '9' },
  }));
  expect((await deploy(id)).updated).toBe(false);
  const resumed = new ApiClient({
    api: { url: baseUrl, key: 'fixture' }, packagerId: 'replacement',
  } as ConstructorParameters<typeof ApiClient>[0]);
  expect((await resumed.updateJob(id, { status: 'deployed', intuneAppId: 'app' })).updated).toBe(true);
  expect(await db.jobs.getById(id)).toMatchObject({ status: 'deployed', error_code: null, error_details: null });
  expect(await db.uploadHistory.listAll()).toHaveLength(1);
});

async function interruptedUpload(change = {}) {
  const { id } = await db.jobs.create(app);
  await db.jobs.update(id, {
    status: 'uploading', packager_id: 'lost', intune_app_id: 'app',
    packager_heartbeat_at: '2020-01-01T00:00:00Z', ...change,
  });
  return id;
}

it('filters before the stale batch limit, breaks heartbeat ties by ID and drains successive polls', async () => {
  for (const change of [
    { app_source: 'store' }, { status: 'packaging', github_run_id: 'hosted' }, { callback_run_id: 'hosted' },
    { archived_at: '2019' }, { cancelled_at: '2019' }, { packager_id: null }, { intune_app_id: null },
  ]) await interruptedUpload({ ...change, packager_heartbeat_at: '2019-01-01T00:00:00Z' });
  const ids = [];
  for (let i = 0; i <= STALE_JOB_BATCH_SIZE; i++) ids.push(await interruptedUpload());
  ids.sort();
  const first = await client.getQueuedJobs(50);
  expect(first.map(job => job.id).sort()).toEqual(ids.slice(0, STALE_JOB_BATCH_SIZE));
  expect((await client.getQueuedJobs(50)).map(job => job.id).sort()).toEqual(ids);
});

it('keeps a renewed claim when a heartbeat arrives between polling and release', async () => {
  const id = await interruptedUpload();
  const scan = db.jobs.getStaleJobs.bind(db.jobs);
  const heartbeat = new Date().toISOString();
  vi.spyOn(db.jobs, 'getStaleJobs').mockImplementationOnce(async (...args) => {
    const rows = await scan(...args);
    await db.jobs.update(id, { packager_heartbeat_at: heartbeat });
    return rows;
  });
  expect(await client.getQueuedJobs()).toEqual([]);
  expect(await db.jobs.getById(id)).toMatchObject({ packager_id: 'lost', packager_heartbeat_at: heartbeat });
  expect(await client.getQueuedJobs()).toEqual([]);
});

it('serves ordinary jobs through scan and release failures and continues the rest of the batch', async () => {
  const ordinary = await db.jobs.create(app);
  const failed = await interruptedUpload({ packager_heartbeat_at: '2019-01-01T00:00:00Z' });
  const next = await interruptedUpload({ status: 'packaging', intune_app_id: null });
  vi.spyOn(db.jobs, 'getStaleJobs').mockRejectedValueOnce(new Error('scan failed'));
  expect(await client.getQueuedJobs()).toMatchObject([{ id: ordinary.id }]);
  vi.spyOn(db.jobs, 'forceRelease').mockRejectedValueOnce(new Error('release failed'));
  expect((await client.getQueuedJobs(10)).map(job => job.id).sort()).toEqual([ordinary.id, next].sort());
  expect(await db.jobs.getById(failed)).toMatchObject({ packager_id: 'lost' });
  expect(await db.jobs.getById(next)).toMatchObject({ status: 'queued', packager_id: null });
});

it('reports a waiting checkpoint even when a legacy packager is busy', async () => {
  await interruptedUpload();
  const ordinary = await db.jobs.create(app);
  await client.claimJob(ordinary.id);
  const result = await (await health()).json();
  expect(result).toMatchObject({
    status: 'degraded', stats: { queuedJobs: 1, processingJobs: 1, staleJobsRecovered: 1 },
    issues: [expect.stringContaining('compatible packager')],
  });
});

it.each([false, true])('isolates checkpoint recovery from legacy HTTP workers (repair=%s)', async repair => {
  const { id } = await db.jobs.create({ ...app, package_config: { forceCreate: true, localConfigurationRepair: repair } });
  await db.jobs.update(id, { ...waitingForRecovery, intune_app_id: 'app', created_at: '2020-01-01' });
  const ordinary = await db.jobs.create(app);
  expect(await db.jobs.getStats()).toMatchObject({ queued: 2, uploading: 0, activePackagers: 0 });
  const legacy = () => fetch(baseUrl + '/api/packager/jobs?limit=1&status=queued', {
    headers: { Authorization: 'Bearer fixture' },
  }).then(response => response.json());
  expect((await legacy()).jobs).toMatchObject([{ id: ordinary.id }]);
  expect((await client.claimJob(id)).claimed).toBe(false);
  expect((await client.claimJob(id, 'wrong')).claimed).toBe(false);
  expect((await client.claimJob(ordinary.id)).claimed).toBe(true);
  const poll = (packagerId: string) => new JobPoller({
    mode: 'api', api: { url: baseUrl, key: 'fixture' }, packagerId,
  } as ConstructorParameters<typeof JobPoller>[0])['claimNextJob']();
  for (const attempt of [1, 2]) {
    expect((await legacy()).jobs).toEqual([]);
    const claims = await Promise.all([poll('worker-a'), poll('worker-b')]);
    expect(claims.filter(result => result.claimed)).toHaveLength(1);
    const job = claims.find(result => result.claimed)!.job!;
    expect(await db.jobs.getStats()).toMatchObject({ queued: 0, uploading: 1 });
    expect(job).toMatchObject({ id, status: 'uploading', intune_app_id: 'app',
      package_config: { localConfigurationRepair: repair } });
    expect((await client.claimJob(id, 'app')).claimed).toBe(false);
    if (attempt === 1) {
      const observed = (await db.jobs.getById(id))!;
      expect(await db.jobs.forceRelease(id, observed)).toMatchObject(waitingForRecovery);
      expect(await db.jobs.forceRelease(id, observed)).toBeNull();
    }
  }
});

it.each([{ github_run_id: 'hosted' }, { callback_run_id: 'hosted' }, { app_source: 'store' },
  { packager_id: null }, { packager_id: 'worker' }, { claimed_at: 'now' }, { packager_heartbeat_at: 'now' },
  { archived_at: 'now' }, { cancelled_at: 'now' }] as const)('checks recovery eligibility at list and claim for %o', async change => {
  const { id } = await db.jobs.create(app);
  await db.jobs.update(id, { ...waitingForRecovery, intune_app_id: 'app' });
  expect(await client.getQueuedJobs()).toMatchObject([{ id, packager_id: recoveryOwner }]);
  await db.jobs.update(id, change);
  expect(await client.getQueuedJobs()).toEqual([]);
  expect((await client.claimJob(id, 'app')).claimed).toBe(false);
});

it.each([false, true])('retries a failed policy write without replaying the upload or overwriting a later edit (%s)', async edited => {
  const job = await db.jobs.create({ ...app, package_config: { updatePolicy: 'auto_update' } });
  await db.jobs.claim(job.id, 'worker');
  vi.spyOn(db.updatePolicies, 'insertIfAbsent').mockRejectedValueOnce(new Error('offline'));
  expect(await deploy(job.id)).toMatchObject({ updated: false, retryable: true });
  expect(await db.jobs.getById(job.id)).toMatchObject({
    status: 'deployed', intune_app_id: 'app', package_config: { pendingPackagerPolicy: 'absent' },
  });
  if (edited) await db.updatePolicies.upsert({ ...app, policy_type: 'ignore' });
  expect((await deploy(job.id)).updated).toBe(true);
  expect(await policy()).toMatchObject({ policy_type: edited ? 'ignore' : 'auto_update' });
  expect((await db.jobs.getById(job.id))?.package_config).not.toHaveProperty('pendingPackagerPolicy');
  expect(await db.uploadHistory.listAll()).toHaveLength(1);
});

it('resumes an expired policy claim after the worker lost the final response', async () => {
  const job = await db.jobs.create({ ...app, package_config: { updatePolicy: 'auto_update' } });
  await db.jobs.claim(job.id, 'worker');
  await db.jobs.update(job.id, { status: 'deployed', intune_app_id: 'app',
    package_config: { updatePolicy: 'auto_update', pendingPackagerPolicy: 'saving:1:absent' } });
  expect((await deploy(job.id)).updated).toBe(true);
  expect(await policy()).toMatchObject({ policy_type: 'auto_update' });
  expect((await db.jobs.getById(job.id))?.package_config).not.toHaveProperty('pendingPackagerPolicy');
});

it('repairs only the deployed app and leaves the original history, policy and dependencies intact', async () => {
  const job = await db.jobs.create({ ...app, package_config: { updatePolicy: 'auto_update' } });
  await db.jobs.claim(job.id, 'worker');
  await deploy(job.id);
  const original = await db.uploadHistory.listAll();
  const originalPolicy = await policy();
  const rewire = vi.spyOn(rewiring, 'rewireParentsAfterDeployment');
  await db.jobs.update(job.id, { status: 'uploading', package_config: { updatePolicy: 'ignore', localConfigurationRepair: true } });
  const result = await fetch(baseUrl + '/api/packager/jobs', {
    method: 'PATCH', headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobId: job.id, packagerId: 'worker', status: 'deployed', intuneAppId: 'another' }),
  });
  expect(result.status).toBe(409);
  await deploy(job.id);
  await deploy(job.id);
  expect(await db.uploadHistory.listAll()).toEqual(original);
  expect(await policy()).toEqual(originalPolicy);
  expect(rewire).not.toHaveBeenCalled();
});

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

it.each(['plain', 'disable', 'newer', 'companion', 'already disabled'])(
  'recovers a timed out automatic deployment through the packager client (%s)', async scenario => {
  const saved = await db.updatePolicies.upsert({ ...app, policy_type: 'auto_update', consecutive_failures: 2,
    is_enabled: scenario !== 'already disabled', last_auto_update_version: '2', deployment_config: {
      displayName: 'Fixture', publisher: 'Fixture', architecture: 'x64', installerType: 'exe',
      installCommand: 'install', uninstallCommand: 'uninstall', installScope: 'machine', detectionRules: [],
      updateOnlyCompanion: { intuneDisplayName: 'Updates', assignments: [], currentIntuneAppId: 'old',
        uploadHistoryId: 'old-job', deployedVersion: '1' },
    } });
  const job = await db.jobs.create({ ...app, is_auto_update: true, auto_update_policy_id: saved.id });
  await db.jobs.claim(job.id, 'worker');
  await db.autoUpdateHistory.create({ packaging_job_id: job.id, policy_id: saved.id, status: 'packaging',
    from_version: '1', to_version: '2', update_type: 'major' });
  await db.jobs.update(job.id, {
    ...staleJobFailurePatch(job, new Date().toISOString(), true), error_details: { timeout: true },
  });
  expect(await policy()).toMatchObject({ consecutive_failures: 3, is_enabled: false, last_auto_update_version: null });
  if (scenario === 'disable') await db.updatePolicies.update(saved.id, 'user', { is_enabled: false });
  if (scenario === 'newer') await db.autoUpdateHistory.create({ policy_id: saved.id, status: 'pending',
    from_version: '2', to_version: '3', update_type: 'major', triggered_at: '2099-01-01T00:00:00.000Z' });
  if (scenario === 'companion') {
    const child = await db.jobs.create({ ...app, is_auto_update: true, auto_update_policy_id: saved.id,
      package_config: { updateOnlyCompanion: true, updateOnlyCompanionOf: job.id, intuneDisplayName: 'Updates' } });
    await db.jobs.claim(child.id, 'worker');
    expect((await client.updateJob(child.id, { status: 'deployed', intuneAppId: 'child' })).updated).toBe(true);
    expect((await policy())?.deployment_config?.updateOnlyCompanion?.currentIntuneAppId).toBe('child');
  }
  for (let i = 0; i < 2; i++) expect((await deploy(job.id)).updated).toBe(true);
  expect(await db.jobs.getById(job.id)).toMatchObject({ status: 'deployed', error_message: null, error_details: null });
  expect((await db.autoUpdateHistory.list('user', { limit: 10, offset: 0 })).find(h => h.packaging_job_id === job.id))
    .toMatchObject({ status: 'completed', error_message: null });
  expect((await db.uploadHistory.listAll()).filter(h => h.packaging_job_id === job.id)).toHaveLength(1);
  const superseded = scenario === 'disable' || scenario === 'newer';
  expect(await policy()).toMatchObject({ consecutive_failures: superseded ? 3 : 0,
    is_enabled: !superseded && scenario !== 'already disabled', last_auto_update_version: superseded ? null : '2' });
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

it('uses the transactional revision after a failed lookup and preserves an edit before replay', async () => {
  const prior = await db.updatePolicies.upsert({ ...app, policy_type: 'notify' });
  const job = await db.jobs.create({ ...app, package_config: { updatePolicy: 'auto_update' } });
  await db.jobs.claim(job.id, 'worker');
  vi.spyOn(db.updatePolicies, 'getByKey').mockRejectedValueOnce({ code: 'SQLITE_BUSY' });
  vi.spyOn(db.uploadHistory, 'create').mockRejectedValueOnce(new Error('offline'));
  expect((await deploy(job.id)).updated).toBe(false);
  expect((await db.jobs.getById(job.id))?.package_config).toMatchObject({ pendingPackagerPolicy: prior.id + ':' + prior.updated_at });
  const edited = await db.updatePolicies.update(prior.id, 'user', { is_enabled: false, updated_at: '2099-01-01T00:00:00Z' });
  expect((await deploy(job.id)).updated).toBe(true);
  expect(await policy()).toEqual(edited);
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

it.each([false, true])('merges a simultaneous settings save with the initial cart policy (poll=%s)', async poll => {
  const saved = await db.updatePolicies.upsert({ ...app, policy_type: 'notify' });
  const job = await db.jobs.create({ ...app, package_config: { updatePolicy: 'auto_update' } });
  await db.jobs.claim(job.id, 'worker');
  vi.spyOn(rewiring, 'rewireParentsAfterDeployment').mockImplementationOnce(async () => {
    await db.updatePolicies.update(saved.id, 'user', { auto_update_scope: 'minor', updated_at: '2099-01-01T00:00:00.000Z' });
    if (poll) await client.getQueuedJobs();
  });
  expect((await deploy(job.id)).updated).toBe(true);
  expect(await policy()).toMatchObject({ policy_type: 'auto_update', auto_update_scope: 'minor' });
});

it.each(['history', 'policy', 'edited', 'deleted'])('a replacement worker poll finishes interrupted HTTP work (%s)', async failure => {
  const prior = failure === 'deleted' ? await db.updatePolicies.upsert({ ...app, policy_type: 'notify' }) : null;
  const job = await db.jobs.create({ ...app, package_config: { updatePolicy: 'auto_update' } });
  await db.jobs.claim(job.id, 'worker');
  if (failure === 'policy') vi.spyOn(db.updatePolicies, 'insertIfAbsent').mockRejectedValueOnce(new Error('offline'));
  else vi.spyOn(db.uploadHistory, 'create').mockRejectedValueOnce(new Error('offline'));
  expect((await deploy(job.id)).updated).toBe(false);
  const completed = await db.jobs.getById(job.id);
  if (failure === 'edited') await db.updatePolicies.upsert({ ...app, policy_type: 'ignore' });
  if (prior) await db.updatePolicies.delete(prior.id, 'user');

  const replacement = new ApiClient({
    api: { url: baseUrl, key: 'fixture' }, packagerId: 'replacement',
  } as ConstructorParameters<typeof ApiClient>[0]);
  expect(await replacement.getQueuedJobs()).toEqual([]);
  expect(await replacement.getQueuedJobs()).toEqual([]);
  expect(await db.uploadHistory.listAll()).toMatchObject([{ packaging_job_id: job.id, deployed_at: completed!.completed_at }]);
  expect((await db.jobs.getById(job.id))?.package_config).not.toHaveProperty('pendingPackagerPolicy');
  if (prior) expect(await policy()).toBeNull();
  else expect(await policy()).toMatchObject({ policy_type: failure === 'edited' ? 'ignore' : 'auto_update' });
});

it('recovers after the initial HTTP reporter exits before inserting history', async () => {
  const job = await db.jobs.create(app);
  await db.jobs.claim(job.id, 'worker');
  await db.jobs.update(job.id, { status: 'deployed', intune_app_id: 'app',
    package_config: { updatePolicy: 'auto_update', pendingPackagerPolicy: 'absent', pendingPackagerReportUntil: Date.now() + 30_000 } });
  await client.getQueuedJobs();
  expect(await db.uploadHistory.listAll()).toHaveLength(0);
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31_000 });
  try {
    await client.getQueuedJobs();
    expect(await policy()).toMatchObject({ policy_type: 'auto_update', original_upload_history_id: job.id });
    expect((await db.jobs.getById(job.id))?.package_config).toEqual({ updatePolicy: 'auto_update' });
  } finally {
    vi.useRealTimers();
  }
});

it('keeps polling available after history failure, respects the lease, and retries after expiry', async () => {
  const job = await db.jobs.create(app);
  await db.jobs.claim(job.id, 'worker');
  await db.jobs.update(job.id, { status: 'deployed', intune_app_id: 'app',
    package_config: { updatePolicy: 'auto_update', pendingPackagerPolicy: 'saving:1:absent' } });
  const queued = await db.jobs.create(app);
  const insert = vi.spyOn(db.uploadHistory, 'create').mockRejectedValueOnce(new Error('offline'));
  expect(await client.getQueuedJobs()).toMatchObject([{ id: queued.id }]);
  await client.getQueuedJobs();
  expect(insert).toHaveBeenCalledTimes(1);
  expect(await policy()).toBeNull();
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31_000 });
  try {
    await client.getQueuedJobs();
    expect(await policy()).toMatchObject({ policy_type: 'auto_update' });
    expect(await db.uploadHistory.listAll()).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it('limits recovery to five deployments per poll and drains the remainder on the next poll', async () => {
  for (let i = 0; i < 6; i++) {
    const job = await db.jobs.create({ ...app, winget_id: 'Fixture.' + i });
    await db.jobs.claim(job.id, 'worker');
    await db.jobs.update(job.id, { status: 'deployed', intune_app_id: 'app-' + i,
      package_config: { updatePolicy: 'auto_update', pendingPackagerPolicy: 'absent' } });
  }
  await client.getQueuedJobs();
  expect(await db.uploadHistory.listAll()).toHaveLength(5);
  await client.getQueuedJobs();
  expect(await db.uploadHistory.listAll()).toHaveLength(6);
  expect(await db.jobs.getPendingPackagerPolicies(5)).toEqual([]);
});

it('rejects upload and failure after timeout but keeps a late checkpoint and accepts success', async () => {
  const job = await db.jobs.create(app);
  await db.jobs.claim(job.id, 'worker');
  const timeout = await db.jobs.update(job.id, {
    status: 'failed', completed_at: '2025-01-01T00:00:00.000Z', error_message: 'timeout', error_code: 'TIMEOUT',
  });
  const refused = { updated: false, retryable: false };
  expect(await client.updateJob(job.id, { status: 'uploading' })).toMatchObject(refused);
  expect(await client.updateJob(job.id, { status: 'failed', error: 'refused' })).toMatchObject(refused);
  expect(await db.jobs.getById(job.id)).toEqual(timeout);
  expect((await client.updateJob(job.id, { status: 'failed', error: 'refused', intuneAppId: 'app' })).updated).toBe(true);
  expect(await db.jobs.getById(job.id)).toMatchObject({
    status: 'failed', completed_at: timeout!.completed_at, error_message: 'timeout', error_code: 'TIMEOUT', intune_app_id: 'app',
  });
  expect(await client.updateJob(job.id, { status: 'deployed', intuneAppId: 'other' })).toMatchObject(refused);
  expect(await db.uploadHistory.listAll()).toHaveLength(0);
  expect((await deploy(job.id)).updated).toBe(true);
  expect(await db.jobs.getById(job.id)).toMatchObject({ status: 'deployed', error_message: null });
});

it.each(['history', 'policy', 'lease', 'edited', 'existing'].flatMap(failure =>
  [false, true].map(childFirst => ({ failure, childFirst }))))(
  'recovers split HTTP deployment after $failure (companion interrupted first = $childFirst)', async ({ failure, childFirst }) => {
    const config = { separateUpdateOnlyApp: true, updatePolicy: 'auto_update', startOver: true };
    const original = await db.jobs.create({ ...app, package_config: config });
    const retry = failure !== 'history';
    if (retry) await db.jobs.update(original.id, { status: 'failed' });
    const standard = retry ? await db.jobs.create({ ...app, package_config: {
      ...config, splitStandardJobId: original.id,
    } }) : original;
    const child = await db.jobs.create({ ...app, package_config: {
      ...config, updateOnlyCompanion: true, updateOnlyCompanionOf: original.id, intuneDisplayName: 'Companion',
    } });
    const [first, second] = childFirst ? [child, standard] : [standard, child];
    for (const job of [first, second]) await db.jobs.claim(job.id, 'worker');
    const finish = (id: string) => client.updateJob(id, { status: 'deployed', intuneAppId: id });
    if (failure === 'existing') {
      await db.updatePolicies.upsert({ ...app, policy_type: 'ignore' });
      vi.spyOn(db.updatePolicies, 'update').mockRejectedValueOnce(new Error('offline'));
    } else if (failure === 'history') vi.spyOn(db.uploadHistory, 'create').mockRejectedValueOnce(new Error('offline'));
    else vi.spyOn(db.updatePolicies, 'insertIfAbsent').mockRejectedValueOnce(new Error('offline'));
    expect(await finish(first.id)).toMatchObject({ updated: false, retryable: true });
    const expiry = Date.now() + 30_000;
    if (failure === 'lease') await db.jobs.update(first.id, { package_config: {
      ...(first.package_config as object), pendingPackagerPolicy: 'saving:' + expiry + ':absent',
    } });
    expect((await finish(second.id)).updated).toBe(true);
    const current = (await policy())!;
    const replacement = new ApiClient({
      api: { url: baseUrl, key: 'fixture' }, packagerId: 'replacement',
    } as ConstructorParameters<typeof ApiClient>[0]);
    if (failure === 'edited') await db.updatePolicies.update(current.id, 'user', {
      policy_type: 'ignore', updated_at: '2099-01-01T00:00:00.000Z',
    });
    if (failure === 'lease') {
      await replacement.getQueuedJobs();
      expect((await db.jobs.getById(first.id))?.package_config).toMatchObject({
        pendingPackagerPolicy: 'saving:' + expiry + ':' + current.id + ':' + current.updated_at,
      });
      vi.useFakeTimers({ toFake: ['Date'], now: expiry + 1 });
    }
    try {
      expect(await replacement.getQueuedJobs()).toEqual([]);
      expect(await db.jobs.getPendingPackagerPolicies(5)).toEqual([]);
      expect(await db.uploadHistory.listAll()).toHaveLength(2);
      if (failure === 'edited') {
        expect(await policy()).toMatchObject({ policy_type: 'ignore', deployment_config: current.deployment_config });
      } else {
        expect(await policy()).toMatchObject({ policy_type: 'auto_update', original_upload_history_id: standard.id,
          deployment_config: { updateOnlyCompanion: { standardJobId: original.id, currentIntuneAppId: child.id,
            uploadHistoryId: child.id } } });
        expect((await policy())?.deployment_config).not.toHaveProperty('pendingStandard');
      }
    } finally {
      vi.useRealTimers();
    }
  });

it.each((['deployed', 'failed', 'cancelled'] as const).flatMap(status =>
  [false, true].map(edited => ({ status, edited }))
))('recovers the automatic companion when the standard job is $status (edited = $edited)', async ({ status, edited }) => {
  const saved = await db.updatePolicies.upsert({ ...app, policy_type: 'auto_update', deployment_config: {
    displayName: 'Fixture', publisher: 'Fixture', architecture: 'x64', installerType: 'exe',
    installCommand: 'install', uninstallCommand: 'uninstall', installScope: 'machine', detectionRules: [],
    updateOnlyCompanion: { intuneDisplayName: 'Companion', assignments: [], currentIntuneAppId: 'old',
      uploadHistoryId: 'old-job', deployedVersion: '1' },
  } });
  const automatic = { ...app, is_auto_update: true, auto_update_policy_id: saved.id };
  const standard = await db.jobs.create(automatic);
  await db.autoUpdateHistory.create({ packaging_job_id: standard.id, policy_id: saved.id, status: 'packaging',
    from_version: '1', to_version: '2', update_type: 'major' });
  const child = await db.jobs.create({ ...automatic, package_config: {
    updateOnlyCompanion: true, updateOnlyCompanionOf: standard.id, intuneDisplayName: 'Companion',
  } });
  for (const job of [child, standard]) await db.jobs.claim(job.id, 'worker');
  vi.spyOn(db.uploadHistory, 'create').mockRejectedValueOnce(new Error('offline'));
  expect(await deploy(child.id)).toMatchObject({ updated: false, retryable: true });
  if (edited) await db.updatePolicies.update(saved.id, 'user', {
    policy_type: 'ignore', updated_at: '2099-01-01T00:00:00.000Z',
  });
  if (status === 'cancelled') await db.jobs.update(standard.id, { status, cancelled_at: new Date().toISOString() });
  else expect((await client.updateJob(standard.id, status === 'deployed'
    ? { status, intuneAppId: 'standard' } : { status, error: 'Packaging failed' })).updated).toBe(true);
  await client.getQueuedJobs();
  expect(await db.jobs.getPendingPackagerPolicies(5)).toEqual([]);
  expect(await policy()).toMatchObject({ policy_type: edited ? 'ignore' : 'auto_update', consecutive_failures: status === 'deployed' ? 0 : 1,
    deployment_config: { updateOnlyCompanion: { currentIntuneAppId: edited ? 'old' : 'app' } } });
});

it.each([false, true])('recovers the automatic standard upload link after a failed policy write (edited = %s)', async edited => {
  const saved = await db.updatePolicies.upsert({ ...app, policy_type: 'auto_update', original_upload_history_id: 'prior',
    deployment_config: {
      displayName: 'Fixture', publisher: 'Fixture', architecture: 'x64', installerType: 'exe',
      installCommand: 'install', uninstallCommand: 'uninstall', installScope: 'machine', detectionRules: [],
      updateOnlyCompanion: { intuneDisplayName: 'Companion', assignments: [], currentIntuneAppId: 'child',
        uploadHistoryId: 'child-job', deployedVersion: '2' },
    } });
  await db.updatePolicies.update(saved.id, 'user', { consecutive_failures: 1, updated_at: '2025-01-01T00:00:00.000Z' });
  const job = await db.jobs.create({ ...app, is_auto_update: true, auto_update_policy_id: saved.id,
    package_config: { separateUpdateOnlyApp: true } });
  await db.autoUpdateHistory.create({ packaging_job_id: job.id, policy_id: saved.id, status: 'packaging',
    from_version: '1', to_version: '2', update_type: 'major' });
  await db.jobs.claim(job.id, 'worker');
  vi.spyOn(db.updatePolicies, 'update').mockRejectedValueOnce(new Error('offline'));
  expect(await deploy(job.id)).toMatchObject({ updated: false, retryable: true });
  expect(await policy()).toMatchObject({ consecutive_failures: 0, original_upload_history_id: 'prior' });
  if (edited) await db.updatePolicies.update(saved.id, 'user', { policy_type: 'ignore', updated_at: '2099-01-01T00:00:00.000Z' });
  expect((await deploy(job.id)).updated).toBe(true);
  expect(await policy()).toMatchObject({ original_upload_history_id: edited ? 'prior' : job.id,
    policy_type: edited ? 'ignore' : 'auto_update', deployment_config: { updateOnlyCompanion: { currentIntuneAppId: 'child' } } });
  expect(await db.uploadHistory.listAll()).toHaveLength(1);
  expect((await db.jobs.getById(job.id))?.package_config).not.toHaveProperty('pendingPackagerPolicy');
});

it('leaves other owners, tenants, apps and pair identities on their original revisions', async () => {
  const standard = await db.jobs.create({ ...app, package_config: { separateUpdateOnlyApp: true, updatePolicy: 'auto_update' } });
  await db.jobs.claim(standard.id, 'worker');
  const siblings = [];
  for (const change of [{ user_id: 'other' }, { tenant_id: 'other' }, { winget_id: 'Other.App' }, {}]) {
    const job = await db.jobs.create({ ...app, ...change });
    await db.jobs.update(job.id, { status: 'deployed', package_config: {
      updateOnlyCompanion: true, updateOnlyCompanionOf: Object.keys(change).length ? standard.id : 'unrelated',
      pendingPackagerPolicy: 'absent',
    } });
    siblings.push(job.id);
  }
  expect((await deploy(standard.id)).updated).toBe(true);
  for (const id of siblings) {
    expect((await db.jobs.getById(id))?.package_config).toMatchObject({ pendingPackagerPolicy: 'absent' });
  }
});

it.each([['auto_update', 'ignore'], ['ignore', 'auto_update'], ['auto_update', 'auto_update']].flatMap(
  ([older, newer]) => [false, true].flatMap(newestFirst => ['empty', 'existing', 'edited'].map(state =>
    ({ older, newer, newestFirst, state }))),
))('recovers HTTP deployments $older → $newer (newest first=$newestFirst, $state)', async ({
  older, newer, newestFirst, state,
}) => {
  if (state !== 'empty') await db.updatePolicies.upsert({ ...app, policy_type: 'notify' });
  const jobs = [];
  const outage = vi.spyOn(db.updatePolicies, state === 'empty' ? 'insertIfAbsent' : 'update');
  outage.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
  for (const updatePolicy of [older, newer]) {
    const job = await db.jobs.create({ ...app, package_config: { updatePolicy } });
    await db.jobs.claim(job.id, 'worker');
    expect(await deploy(job.id)).toMatchObject({ updated: false, retryable: true });
    jobs.push(job.id);
  }
  const [first, second] = newestFirst ? [jobs[1], jobs[0]] : jobs;
  expect((await deploy(first)).updated).toBe(true);
  const saved = (await policy())!;
  if (state === 'edited') await db.updatePolicies.update(saved.id, 'user', {
    policy_type: 'notify', is_enabled: false, updated_at: '2099-01-01T00:00:00.000Z',
  });
  expect((await deploy(second)).updated).toBe(true);
  expect(await policy()).toMatchObject(state === 'edited' ? { policy_type: 'notify', is_enabled: false }
    : { policy_type: newer, original_upload_history_id: jobs[1] });
  expect(await db.uploadHistory.listAll()).toHaveLength(2);
  expect(await db.jobs.getPendingPackagerPolicies(5)).toEqual([]);
});

it('does not let a delayed initial report replace a later deployment during rewiring', async () => {
  const first = await db.jobs.create({ ...app, package_config: { updatePolicy: 'auto_update' } });
  const last = await db.jobs.create({ ...app, package_config: { updatePolicy: 'ignore' } });
  for (const job of [first, last]) await db.jobs.claim(job.id, 'worker');
  vi.spyOn(rewiring, 'rewireParentsAfterDeployment').mockImplementationOnce(async () => {
    expect((await deploy(last.id)).updated).toBe(true);
  });
  expect((await deploy(first.id)).updated).toBe(true);
  expect(await policy()).toMatchObject({ policy_type: 'ignore', original_upload_history_id: last.id });
  expect(await db.uploadHistory.listAll()).toHaveLength(2);
  expect(await db.jobs.getPendingPackagerPolicies(5)).toEqual([]);
});

it('captures the policy at deployment if an earlier job finished during the HTTP version read', async () => {
  const first = await db.jobs.create({ ...app, package_config: { updatePolicy: 'auto_update' } });
  const last = await db.jobs.create({ ...app, package_config: { updatePolicy: 'ignore' } });
  for (const job of [first, last]) await db.jobs.claim(job.id, 'worker');
  vi.spyOn(db.updatePolicies, 'getByKey').mockImplementationOnce(async () => {
    expect((await deploy(first.id)).updated).toBe(true);
    return null;
  });
  expect((await deploy(last.id)).updated).toBe(true);
  expect(await policy()).toMatchObject({ policy_type: 'ignore', original_upload_history_id: last.id });
  expect(await db.uploadHistory.listAll()).toHaveLength(2);
  expect(await db.jobs.getPendingPackagerPolicies(5)).toEqual([]);
});

it.each(['admit', 'deployed', 'failed', 'cancelled', 'link', 'linkLast', 'pause'].flatMap(event =>
  ['none', 'before', 'after'].map(edit => ({ event, edit })))
)('preserves interrupted manual HTTP choices across automatic $event (edit=$edit)', async ({ event, edit }) => {
  const saved = await db.updatePolicies.upsert({ ...app, policy_type: 'auto_update', consecutive_failures: event === 'pause' ? 2 : 0 });
  const choice = event === 'pause' ? 'auto_update' : 'ignore';
  const manual = await db.jobs.create({ ...app, package_config: { updatePolicy: choice } });
  await db.jobs.claim(manual.id, 'worker');
  const active = await db.jobs.create({ ...app, is_auto_update: true, auto_update_policy_id: saved.id,
    package_config: event.startsWith('link') ? { separateUpdateOnlyApp: true } : {} });
  await db.jobs.claim(active.id, 'worker');
  await db.autoUpdateHistory.create({ packaging_job_id: active.id, policy_id: saved.id, status: 'packaging',
    from_version: '1', to_version: '2', update_type: 'major' });
  vi.spyOn(db.updatePolicies, 'update').mockRejectedValueOnce(new Error('offline'));
  expect(await deploy(manual.id)).toMatchObject({ updated: false, retryable: true });
  const save = () => db.updatePolicies.update(saved.id, 'user', {
    policy_type: 'notify', is_enabled: false, updated_at: '2099-01-01T00:00:00.000Z',
  });
  if (edit === 'before') await save();
  if (event === 'admit') await db.updatePolicies.update(saved.id, 'user', {
    last_auto_update_at: '2026-04-04T00:00:00.000Z', last_auto_update_version: '2', updated_at: '2026-04-04T00:00:00.000Z',
  });
  else if (event === 'cancelled') await db.jobs.update(active.id, { status: 'cancelled' });
  else if (event === 'failed' || event === 'pause') {
    expect((await client.updateJob(active.id, { status: 'failed', error: 'Packaging failed' })).updated).toBe(true);
  } else if (event === 'linkLast') {
    vi.spyOn(db.updatePolicies, 'update').mockRejectedValueOnce(new Error('offline'));
    expect(await deploy(active.id)).toMatchObject({ updated: false, retryable: true });
  } else expect((await deploy(active.id)).updated).toBe(true);
  if (edit === 'after') await save();
  expect((await deploy(manual.id)).updated).toBe(true);
  if (event === 'linkLast') expect((await deploy(active.id)).updated).toBe(true);
  const result = await policy();
  expect(result).toMatchObject({
    policy_type: edit === 'none' ? choice : 'notify',
    is_enabled: edit === 'none' && event !== 'pause',
    consecutive_failures: event === 'pause' ? 3 : ['failed', 'cancelled'].includes(event) ? 1 : 0,
  });
  if (edit === 'none') expect(result?.original_upload_history_id).toBe(event.startsWith('link') ? active.id : manual.id);
  expect(await db.jobs.getPendingPackagerPolicies(5)).toEqual([]);
});

it.each(['later', 'disable'])('guards an initial report after a failed version read against %s', async action => {
  const saved = await db.updatePolicies.upsert({ ...app, policy_type: 'notify' });
  const first = await db.jobs.create({ ...app, package_config: { updatePolicy: 'auto_update' } });
  const last = await db.jobs.create({ ...app, package_config: { updatePolicy: 'ignore' } });
  for (const job of [first, last]) await db.jobs.claim(job.id, 'worker');
  vi.spyOn(db.updatePolicies, 'getByKey').mockRejectedValueOnce({ code: 'SQLITE_BUSY' });
  vi.spyOn(rewiring, 'rewireParentsAfterDeployment').mockImplementationOnce(async () => {
    if (action === 'later') expect((await deploy(last.id)).updated).toBe(true);
    else await db.updatePolicies.update(saved.id, 'user', { is_enabled: false, updated_at: '2099-01-01T00:00:00.000Z' });
  });
  expect((await deploy(first.id)).updated).toBe(true);
  expect(await policy()).toMatchObject(action === 'later' ? { policy_type: 'ignore', original_upload_history_id: last.id }
    : { policy_type: 'notify', is_enabled: false });
});

it.each(['standard', 'companion', 'manual'].flatMap(kind =>
  ['none', 'history', 'policy'].flatMap(outage => [false, true].map(edit => ({ kind, outage, edit })))
))('captures the automatic HTTP revision after a failed lookup ($kind, outage=$outage, edit=$edit)', async ({
  kind, outage, edit,
}) => {
  const prior = await db.updatePolicies.upsert({ ...app, policy_type: 'auto_update', deployment_config: {
    displayName: 'Fixture', publisher: 'Fixture', architecture: 'x64', installerType: 'exe',
    installCommand: 'install', uninstallCommand: 'uninstall', installScope: 'machine', detectionRules: [],
    updateOnlyCompanion: { intuneDisplayName: 'Updates', currentIntuneAppId: 'old', uploadHistoryId: 'prior',
      deployedVersion: '1', assignments: [] },
  } });
  const active = await db.jobs.create({ ...app, is_auto_update: true, auto_update_policy_id: prior.id,
    package_config: kind === 'companion' ? { updateOnlyCompanion: true, intuneDisplayName: 'Updates' }
      : { separateUpdateOnlyApp: true } });
  await db.jobs.claim(active.id, 'worker');
  if (kind !== 'companion') await db.autoUpdateHistory.create({ packaging_job_id: active.id, policy_id: prior.id,
    status: 'packaging', from_version: '1', to_version: '2', update_type: 'major' });
  if (kind === 'manual') {
    const manual = await db.jobs.create({ ...app, package_config: { updatePolicy: 'ignore' } });
    await db.jobs.claim(manual.id, 'worker');
    vi.spyOn(db.updatePolicies, 'update').mockRejectedValueOnce(new Error('offline'));
    expect(await deploy(manual.id)).toMatchObject({ updated: false, retryable: true });
  }
  vi.spyOn(db.updatePolicies, 'getByKey').mockRejectedValueOnce({ code: 'SQLITE_BUSY' });
  if (outage === 'history') vi.spyOn(db.uploadHistory, 'create').mockRejectedValueOnce(new Error('offline'));
  if (outage === 'policy') vi.spyOn(db.updatePolicies, 'update').mockRejectedValueOnce(new Error('offline'));
  expect((await deploy(active.id)).updated).toBe(outage === 'none');
  if (edit) await db.updatePolicies.update(prior.id, 'user', {
    policy_type: 'notify', is_enabled: false, updated_at: '2099-01-01T00:00:00Z',
  });
  if (outage !== 'none') expect((await deploy(active.id)).updated).toBe(true);
  await client.getQueuedJobs();
  const saved = await policy();
  expect(saved).toMatchObject({ policy_type: edit ? 'notify' : kind === 'manual' ? 'ignore' : 'auto_update', is_enabled: !edit });
  if (kind === 'companion') expect(saved?.deployment_config?.updateOnlyCompanion?.uploadHistoryId).toBe(
    edit && outage !== 'none' ? 'prior' : active.id);
  else expect(saved?.original_upload_history_id).toBe(edit && outage !== 'none' ? null : active.id);
  expect(await db.jobs.getPendingPackagerPolicies(5)).toEqual([]);
});

it.each(['standard', 'companion'].flatMap(kind =>
  ['ignore', 'auto_update', 'split', 'settings', 'poll', 'duplicate', 'queuedBeforeEdit', 'queuedAfterEdit', 'pair'].map(action => ({ kind, action }))),
)('guards a delayed automatic $kind during $action', async ({ kind, action }) => {
  const prior = await db.updatePolicies.upsert({ ...app, policy_type: 'auto_update', deployment_config: {
    displayName: 'Fixture', publisher: 'Fixture', architecture: 'x64', installerType: 'exe',
    installCommand: 'install', uninstallCommand: 'uninstall', installScope: 'machine', detectionRules: [],
    updateOnlyCompanion: { intuneDisplayName: 'Updates', currentIntuneAppId: 'old', uploadHistoryId: 'prior',
      deployedVersion: '1', assignments: [] },
  } });
  const auto = { ...app, is_auto_update: true, auto_update_policy_id: prior.id };
  const main = await db.jobs.create({ ...auto, package_config: { separateUpdateOnlyApp: true } });
  await db.autoUpdateHistory.create({ packaging_job_id: main.id, policy_id: prior.id, status: 'packaging',
    from_version: '1', to_version: '2', update_type: 'major' });
  const child = await db.jobs.create({ ...auto, package_config: {
    updateOnlyCompanion: true, updateOnlyCompanionOf: main.id, intuneDisplayName: 'Updates',
  } });
  const manual = await db.jobs.create({ ...app, package_config: action === 'split'
    ? { updatePolicy: 'auto_update', separateUpdateOnlyApp: true, updateOnlyCompanion: true,
      updateOnlyCompanionOf: 'other', intuneDisplayName: 'New updates' } :
    { updatePolicy: action.startsWith('queued') ? 'ignore' : action } });
  for (const job of [main, child, manual]) await db.jobs.claim(job.id, 'worker');
  const choices = {
    assignments: [{ type: 'group', groupId: 'new-group', intent: 'updateOnly' } as const],
    categories: [{ id: 'new', displayName: 'New' }], intuneDisplayName: 'Edited updates',
  };
  const queueManual = async () => {
    vi.spyOn(db.updatePolicies, 'update').mockRejectedValueOnce(new Error('offline'));
    expect(await deploy(manual.id)).toMatchObject({ updated: false, retryable: true });
  };
  vi.spyOn(rewiring, 'rewireParentsAfterDeployment').mockImplementationOnce(async () => {
    if (['settings', 'poll', 'duplicate'].includes(action) || action.startsWith('queued')) {
      if (action === 'queuedBeforeEdit') await queueManual();
      await db.updatePolicies.update(prior.id, 'user', {
        policy_type: 'notify', is_enabled: false, updated_at: '2099-01-01T00:00:00Z',
        deployment_config: { ...prior.deployment_config!, updateOnlyCompanion: {
          ...prior.deployment_config!.updateOnlyCompanion!, ...choices,
        } },
      });
      if (action === 'queuedAfterEdit') await queueManual();
      if (action === 'poll') await client.getQueuedJobs();
      if (action === 'duplicate') expect(await deploy(kind === 'standard' ? main.id : child.id))
        .toMatchObject({ updated: false, retryable: true });
      return;
    }
    const second = action === 'pair' ? (kind === 'standard' ? child : main) : manual;
    expect((await deploy(second.id)).updated).toBe(true);
  });
  expect((await deploy(kind === 'standard' ? main.id : child.id)).updated).toBe(true);
  if (action.startsWith('queued')) expect((await deploy(manual.id)).updated).toBe(true);
  const saved = await policy();
  if (action === 'queuedAfterEdit') expect(saved).toMatchObject({ policy_type: 'ignore', original_upload_history_id: manual.id });
  else if (['settings', 'poll', 'duplicate', 'queuedBeforeEdit'].includes(action)) expect(saved).toMatchObject({ policy_type: 'notify', is_enabled: false,
    original_upload_history_id: kind === 'standard' ? main.id : null,
    deployment_config: { updateOnlyCompanion: { ...choices, ...(kind === 'standard' ? { uploadHistoryId: 'prior' } :
      { currentIntuneAppId: 'app', deployedVersion: '2', uploadHistoryId: child.id }) } } });
  else if (action === 'pair') expect(saved).toMatchObject({ original_upload_history_id: main.id,
    deployment_config: { updateOnlyCompanion: { uploadHistoryId: child.id } } });
  else if (action === 'split') expect(saved).toMatchObject({ original_upload_history_id: null,
    deployment_config: { updateOnlyCompanion: { uploadHistoryId: manual.id } } });
  else expect(saved).toMatchObject({ policy_type: action, original_upload_history_id: manual.id });
  expect(await db.jobs.getPendingPackagerPolicies(5)).toEqual([]);
});
