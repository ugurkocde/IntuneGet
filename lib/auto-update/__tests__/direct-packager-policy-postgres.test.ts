import { PGlite } from '@electric-sql/pglite';
import { createClient } from '@supabase/supabase-js';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { POST as signedCallback } from '@/app/api/package/callback/route';
import { reconcileDeployments } from '../finish-deployment';
import { GET, PATCH } from '@/app/api/packager/jobs/route';
import { supabaseDb } from '@/lib/db/supabase-adapter';
import { rewireParentsAfterDeployment } from '../parent-dependency-rewire';
import { repairDirectPackagerPolicies } from '../direct-packager-policy';
import { companionBlock } from '../companion-retry';
import { companionAlreadyDeployed } from '../update-only-companion';
import type { AppUpdatePolicy } from '@/types/update-policies';

const db = new PGlite();
vi.mock('@/lib/supabase', () => ({
  createServerClient: () => client,
  isSupabaseServerConfigured: () => true,
}));
vi.mock('@/lib/db', () => ({
  isSqliteMode: () => false, getDatabase: () => supabaseDb, verifyPackagerApiKey: (key: string) => key === 'fixture',
}));
vi.mock('@/lib/msp/batch-orchestrator', () => ({ onJobCompleted: vi.fn(async () => {}) }));
vi.mock('@/lib/auto-update/cleanup', () => ({ handleAutoUpdateJobCompletion: vi.fn(async () => {}) }));
vi.mock('@/lib/features', () => ({ getFeatureFlags: () => ({ localPackager: true }) }));
vi.mock('../parent-dependency-rewire', () => ({ rewireParentsAfterDeployment: vi.fn() }));

// Translate the service's PostgREST requests into local PostgreSQL statements.
// Preserve PostgreSQL's JSON timestamps, including the revision's UTC offset.
const request: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const table = url.pathname.split('/').pop()!;
  const params: unknown[] = [];
  const bind = (value: unknown) => '$' + params.push(value);
  const filters: string[] = [];
  for (const [key, value] of url.searchParams) {
    if (['order', 'limit', 'select'].includes(key)) continue;
    const column = key === 'package_config->>pendingPackagerPolicy' ? "package_config->>'pendingPackagerPolicy'"
      : key === 'package_config->>updateOnlyCompanion' ? "package_config->>'updateOnlyCompanion'" : key;
    if (value.startsWith('eq.')) filters.push(column + '=' + bind(value.slice(3)));
    else if (value.startsWith('lte.')) filters.push(key + '<=' + bind(value.slice(4)));
    else if (value.startsWith('lt.')) filters.push(key + '<' + bind(value.slice(3)));
    else if (value === 'is.null') filters.push(key + ' IS NULL');
    else if (value === 'not.is.null') filters.push(column + ' IS NOT NULL');
    else throw new Error('Unsupported filter ' + key);
  }
  const where = filters.length ? ' WHERE ' + filters.join(' AND ') : '';
  const body = JSON.parse(String(init?.body ?? '{}'));
  const keys = Object.keys(body);
  const projection = url.searchParams.get('select') ?? '';
  if (projection.includes('pendingPackagerPolicy:')) {
    const direct = projection.includes('directPolicy:direct_packager_policies(job_id)')
      ? ', (SELECT to_jsonb(d) FROM direct_packager_policies d WHERE d.job_id=j.id) AS "directPolicy"' : '';
    const { rows } = await db.query(`SELECT j.*, package_config->>'pendingPackagerPolicy' AS "pendingPackagerPolicy"
      ${direct} FROM packaging_jobs j ${where}`, params);
    return Response.json(rows, { headers: { 'content-range': '0-' + (rows.length - 1) + '/' + rows.length } });
  }
  let sql = 'SELECT * FROM ' + table + where;
  if (init?.method === 'POST') {
    sql = 'INSERT INTO ' + table + '(' + keys.join() + ') VALUES (' + keys.map(k => bind(body[k])).join() + ') RETURNING *';
  } else if (init?.method === 'PATCH') {
    sql = 'UPDATE ' + table + ' SET ' + keys.map(k => k + '=' + bind(body[k])).join() + where + ' RETURNING *';
  } else if (init?.method === 'DELETE') {
    sql = 'DELETE FROM ' + table + where + ' RETURNING *';
  } else if (table === 'direct_packager_policies') {
    sql += ' ORDER BY retry_at';
  }
  const result = await db.query<{ row: unknown }>(
    'WITH result AS (' + sql + ') SELECT to_jsonb(result) AS row FROM result', params,
  );
  if (new Headers(init?.headers).get('accept')?.includes('object+json')) {
    return result.rows.length === 1 ? Response.json(result.rows[0].row)
      : Response.json({ code: 'PGRST116' }, { status: 406 });
  }
  return Response.json(result.rows.map(row => row.row));
};
const client = createClient('https://fixture.invalid', 'fixture-key', { global: { fetch: request } });

beforeAll(async () => {
  await db.exec(`
    CREATE ROLE service_role BYPASSRLS;
    CREATE ROLE authenticated;
    CREATE ROLE anon;
    CREATE FUNCTION update_updated_at_column() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
    CREATE TABLE packaging_jobs(id uuid PRIMARY KEY, user_id text DEFAULT 'user', tenant_id text DEFAULT 'tenant',
      winget_id text DEFAULT 'App', version text DEFAULT '2', package_config jsonb, status text DEFAULT 'queued',
      status_message text, progress_percent integer, completed_at timestamptz, callback_run_id text, packager_id text DEFAULT 'direct', intune_app_id text,
      packager_heartbeat_at timestamptz, error_stage text, error_category text,
      display_name text DEFAULT 'App', publisher text, intune_app_url text, installer_type text DEFAULT 'msi',
      install_command text DEFAULT 'setup /quiet', error_code text, error_details jsonb, error_message text,
      github_run_id text, archived_at timestamptz, cancelled_at timestamptz, updated_at timestamptz DEFAULT now());
    CREATE TABLE update_check_results(user_id text, tenant_id text, winget_id text, updated_at timestamptz);
    CREATE TABLE upload_history(id uuid PRIMARY KEY, packaging_job_id uuid, user_id text, winget_id text,
      version text, display_name text, publisher text, intune_app_id text, intune_app_url text,
      intune_tenant_id text, deployed_at timestamptz, removed_at timestamptz);
  `);
  for (const migration of ['012_app_update_policies', '20261231210000_auto_update_tracking',
    '20261231211000_direct_packager_policy']) {
    await db.exec(readFileSync('supabase/migrations/' + migration + '.sql', 'utf8'));
  }
  await db.exec("ALTER TABLE app_update_policies ADD COLUMN IF NOT EXISTS auto_update_scope text DEFAULT 'all'");
}, 60000);
afterAll(async () => db.close());
beforeEach(async () => { await db.exec('TRUNCATE packaging_jobs, upload_history, app_update_policies CASCADE'); });

const original = randomUUID(), standard = randomUUID(), companion = randomUUID();
async function deploy(first: string, retried = true, startOver = true) {
  const common = { separateUpdateOnlyApp: true, ...(startOver ? { startOver: true } : {}), updatePolicy: 'auto_update' };
  await db.query(`INSERT INTO packaging_jobs(id,status,package_config) VALUES
    ($1,'failed',$2), ($3,'queued',$4), ($5,'queued',$6)`, [
    original, common, standard, retried ? { ...common, splitStandardJobId: original } : common,
    companion, { ...common, updateOnlyCompanion: true, updateOnlyCompanionOf: retried ? original : standard,
      intuneDisplayName: 'App Update Only' },
  ]);
  for (const id of first === standard ? [standard, companion] : [companion, standard]) {
    await db.query("UPDATE packaging_jobs SET status='deployed', intune_app_id=id::text WHERE id=$1", [id]);
  }
  await db.query("UPDATE direct_packager_policies SET retry_at=now()-interval '1 minute' WHERE job_id=$1", [first]);
}

async function startRepair(job: string, status = 'queued') {
  // The direct worker recorded both uploads, but the policy sweep has not run.
  await db.exec(`INSERT INTO upload_history(id,packaging_job_id,user_id,intune_tenant_id,winget_id,intune_app_id,version)
    SELECT id,id,user_id,tenant_id,winget_id,intune_app_id,version FROM packaging_jobs WHERE status='deployed'`);
  await db.query(`UPDATE packaging_jobs SET status=$2, packager_id=CASE WHEN $2='queued' THEN NULL ELSE 'repair' END,
    package_config=package_config || '{"localConfigurationRepair":true,"localRepairSteps":["assignments"]}'
    WHERE id=$1`, [job, status]);
}

const repairCases = ['queued', 'packaging', 'failed'].flatMap(status =>
  [false, true].flatMap(retried => [false, true].flatMap(startOver => [
    { status, retried, startOver, first: 'standard', repair: 'standard' },
    { status, retried, startOver, first: 'standard', repair: 'companion' },
    { status, retried, startOver, first: 'companion', repair: 'standard' },
    { status, retried, startOver, first: 'companion', repair: 'companion' },
  ])));

it.each(repairCases)(
  'keeps both links with $first first and $repair repair $status (retried=$retried, startOver=$startOver)',
  async ({ first, repair, status, retried, startOver }) => {
    await deploy(first === 'standard' ? standard : companion, retried, startOver);
    const job = repair === 'standard' ? standard : companion;
    await startRepair(job, status);
    expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 2, settled: 1 });
    if (status === 'queued') {
      await db.query("UPDATE packaging_jobs SET status='deployed',packager_id='repair' WHERE id=$1", [job]);
    }
    expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 1 });
    expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 0, settled: 0 });
    const policies = (await db.query('SELECT * FROM app_update_policies')).rows;
    expect(policies).toMatchObject([{
      policy_type: 'auto_update', original_upload_history_id: standard,
      deployment_config: { updateOnlyCompanion: { currentIntuneAppId: companion, uploadHistoryId: companion } },
    }]);
    expect(policies[0]).not.toHaveProperty('deployment_config.pendingStandard');
    expect((await db.query('SELECT id FROM upload_history')).rows).toHaveLength(2);
  },
);

it.each([
  ['removed upload', 'UPDATE upload_history SET removed_at=now() WHERE packaging_job_id=$1'],
  ['different app', "UPDATE upload_history SET intune_app_id='other' WHERE packaging_job_id=$1"],
  ['different tenant', "UPDATE upload_history SET intune_tenant_id='other' WHERE packaging_job_id=$1"],
  ['missing upload', 'DELETE FROM upload_history WHERE packaging_job_id=$1'],
  ['ordinary queued job', "UPDATE packaging_jobs SET package_config=package_config-'localConfigurationRepair' WHERE id=$1"],
])(
  'does not advance an unverified repair checkpoint (%s)', async (_, change) => {
    await deploy(standard);
    await startRepair(companion);
    await db.query(change, [companion]);
    await db.query("UPDATE direct_packager_policies SET retry_at=now()+interval '1 hour' WHERE job_id=$1", [companion]);
    expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 1 });
    expect((await db.query('SELECT job_id,expected_policy FROM direct_packager_policies')).rows)
      .toEqual([{ job_id: companion, expected_policy: 'absent' }]);
  },
);

it.each([false, true].flatMap(startOver => [
  { first: 'standard', startOver }, { first: 'companion', startOver },
]))('keeps both deployments when $first finishes first (startOver=$startOver)', async ({ first, startOver }) => {
  await deploy(first === 'standard' ? standard : companion, true, startOver);
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 2, settled: 1 });
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 1 });
  expect((await db.query('SELECT * FROM app_update_policies')).rows).toMatchObject([{
    policy_type: 'auto_update', original_upload_history_id: standard,
    deployment_config: { updateOnlyCompanion: {
      ...(startOver ? { standardJobId: original } : {}), currentIntuneAppId: companion, uploadHistoryId: companion,
    } },
  }]);
});

it.each([{}, { updateMode: 'sameApp' }])('recovers direct automatic history without changing the policy for %o', async config => {
  const completed = '2026-03-10T00:00:00.000Z';
  await db.query('INSERT INTO packaging_jobs(id,is_auto_update,package_config) VALUES ($1,true,$2)',
    [standard, { ...config, autoUpdateHistoryId: randomUUID() }]);
  await db.query("UPDATE packaging_jobs SET status='deployed', intune_app_id='replacement', completed_at=$1", [completed]);
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 1 });
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 0, settled: 0 });
  expect((await db.query('SELECT packaging_job_id,intune_app_id,deployed_at FROM upload_history')).rows).toEqual([
    { packaging_job_id: standard, intune_app_id: 'replacement', deployed_at: new Date(completed) },
  ]);
  expect((await db.query('SELECT * FROM app_update_policies')).rows).toEqual([]);
});

it.each([false, true])('repairs the companion between a timeout and late standard success (edited = %s)', async edited => {
  const policy = randomUUID(), attempt = randomUUID();
  await db.query(`INSERT INTO app_update_policies(id,user_id,tenant_id,winget_id,policy_type,consecutive_failures,deployment_config)
    VALUES ($1,'user','tenant','App','auto_update',2,$2)`, [policy, {
    displayName: 'App', updateOnlyCompanion: { intuneDisplayName: 'Updates', currentIntuneAppId: 'old',
      uploadHistoryId: 'old-upload', deployedVersion: '1', assignments: [] },
  }]);
  await db.query(`INSERT INTO auto_update_history(id,policy_id,from_version,to_version,update_type)
    VALUES ($1,$2,'1','2','major')`, [attempt, policy]);
  await db.query(`INSERT INTO packaging_jobs(id,is_auto_update,auto_update_policy_id,package_config)
    VALUES ($1,true,$2,$3), ($4,true,$2,$5)`, [standard, policy, { autoUpdateHistoryId: attempt },
    companion, { updateOnlyCompanion: true, updateOnlyCompanionOf: standard, intuneDisplayName: 'Updates' }]);
  await db.query("UPDATE packaging_jobs SET status='deployed', intune_app_id='child' WHERE id=$1", [companion]);
  await db.query(`UPDATE packaging_jobs SET status='failed', completed_at=now(),
    error_message='Job timed out after 75 minutes without progress.' WHERE id=$1`, [standard]);
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 1 });
  const read = async () => (await db.query('SELECT * FROM app_update_policies')).rows[0];
  expect(await read()).toMatchObject({ consecutive_failures: 3, is_enabled: false,
    deployment_config: { updateOnlyCompanion: { currentIntuneAppId: 'child', uploadHistoryId: companion } } });
  // An explicit disable of an already paused policy must still win.
  if (edited) await db.exec('UPDATE app_update_policies SET is_enabled=false');
  await db.query(`UPDATE packaging_jobs SET status='deployed', intune_app_id='main',
    completed_at=now(), error_message=NULL WHERE id=$1`, [standard]);
  expect(await read()).toMatchObject({ consecutive_failures: edited ? 3 : 0, is_enabled: !edited,
    timed_out_history_id: null, deployment_config: { updateOnlyCompanion: { uploadHistoryId: companion } } });
  expect((await db.query('SELECT status FROM auto_update_history')).rows).toEqual([{ status: 'completed' }]);
});

it.each([null, standard, companion])('preserves a user edit between policy sweeps with repair of %s', async job => {
  await deploy(companion);
  if (job) await startRepair(job);
  await repairDirectPackagerPolicies(client);
  await db.exec("UPDATE app_update_policies SET policy_type='ignore'");
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 1 });
  expect((await db.query('SELECT * FROM app_update_policies')).rows).toMatchObject([{
    policy_type: 'ignore', original_upload_history_id: null,
  }]);
});

it.each(['user_id', 'tenant_id', 'winget_id'])('does not advance a matching ID across %s', async column => {
  await deploy(companion);
  await db.query(`UPDATE packaging_jobs SET ${column}='other' WHERE id=$1`, [standard]);
  await db.query("UPDATE direct_packager_policies SET retry_at=now()+interval '1 hour' WHERE job_id=$1", [standard]);
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 1 });
  expect((await db.query('SELECT job_id, expected_policy FROM direct_packager_policies')).rows)
    .toEqual([{ job_id: standard, expected_policy: 'absent' }]);
});

it.each([standard, companion])('advances the HTTP sibling lease when %s saves its upload', async writer => {
  await deploy(writer);
  const sibling = writer === standard ? companion : standard;
  await db.exec('DELETE FROM direct_packager_policies');
  await db.query(`UPDATE packaging_jobs SET package_config = package_config ||
    jsonb_build_object('pendingPackagerPolicy', CASE WHEN id=$1 THEN 'saving:123:absent' ELSE 'saving:456:absent' END)
    WHERE status='deployed'`, [writer]);
  await db.query('INSERT INTO upload_history(id,packaging_job_id) VALUES ($1,$1)', [writer]);
  await db.query(`INSERT INTO app_update_policies(user_id,tenant_id,winget_id,original_upload_history_id,deployment_config)
    VALUES ('user','tenant','App',$1,$2)`, writer === standard ? [writer, {}]
    : [null, { updateOnlyCompanion: { uploadHistoryId: writer } }]);
  const result = await db.query(`SELECT j.package_config->>'pendingPackagerPolicy' =
    'saving:456:' || p.id::text || ':' || (to_jsonb(p.updated_at) #>> '{}') AS advanced
    FROM packaging_jobs j CROSS JOIN app_update_policies p WHERE j.id=$1`, [sibling]);
  expect(result.rows).toEqual([{ advanced: true }]);
});

async function deployManual(id: string, updatePolicy: string, command: string) {
  await db.query('INSERT INTO packaging_jobs(id,package_config,install_command) VALUES ($1,$2,$3)',
    [id, { updatePolicy }, command]);
  await db.query("UPDATE packaging_jobs SET status='deployed', intune_app_id=id::text, completed_at=now() WHERE id=$1", [id]);
}

it('refreshes a stale HTTP snapshot only on the initial manual deployment', async () => {
  await deployManual(original, 'auto_update', 'old');
  await repairDirectPackagerPolicies(client);
  await db.query('INSERT INTO packaging_jobs(id,package_config) VALUES ($1,$2)',
    [standard, { updatePolicy: 'ignore', pendingPackagerPolicy: 'absent' }]);
  await db.query("UPDATE packaging_jobs SET status='deployed', intune_app_id=id::text WHERE id=$1", [standard]);
  const checkpoint = async () => (await db.query(`SELECT j.packager_policy_order,
    j.package_config->>'pendingPackagerPolicy' AS revision FROM packaging_jobs j WHERE j.id=$1`, [standard])).rows[0];
  const initial = await checkpoint();
  const expected = await db.query("SELECT id::text || ':' || (to_jsonb(updated_at) #>> '{}') AS revision FROM app_update_policies");
  expect(initial).toMatchObject(expected.rows[0]);
  await db.exec("UPDATE app_update_policies SET policy_type='notify'");
  await db.query("UPDATE packaging_jobs SET status='deployed' WHERE id=$1", [standard]);
  expect(await checkpoint()).toEqual(initial);
});

it.each([['auto_update', 'ignore'], ['ignore', 'auto_update'], ['auto_update', 'auto_update']].flatMap(
  ([older, newer]) => [false, true].flatMap(existing => [false, true].map(newestFirst =>
    ({ older, newer, existing, newestFirst }))),
))('keeps the later $older → $newer deployment (existing=$existing, newest first=$newestFirst)', async ({
  older, newer, existing, newestFirst,
}) => {
  if (existing) await db.exec(`INSERT INTO app_update_policies(user_id,tenant_id,winget_id,policy_type)
    VALUES ('user','tenant','App','notify')`);
  await deployManual(original, older, 'old /quiet');
  await deployManual(standard, newer, 'new /quiet');
  await db.query("UPDATE direct_packager_policies SET retry_at=now()-interval '1 minute' WHERE job_id=$1",
    [newestFirst ? standard : original]);
  for (let i = 0; i < 3; i++) await repairDirectPackagerPolicies(client);
  expect((await db.query('SELECT * FROM app_update_policies')).rows).toMatchObject([{
    policy_type: newer, original_upload_history_id: standard,
    deployment_config: newer === 'auto_update' ? { installCommand: 'new /quiet' } : null,
  }]);
  expect((await db.query('SELECT id FROM upload_history')).rows).toHaveLength(2);
  expect((await db.query('SELECT job_id FROM direct_packager_policies')).rows).toEqual([]);
});

it('honors an intervening user edit even after advancing a later deployment', async () => {
  await deployManual(original, 'ignore', 'old');
  await deployManual(standard, 'auto_update', 'new');
  await db.query("UPDATE direct_packager_policies SET retry_at=now()+interval '1 hour' WHERE job_id=$1", [standard]);
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 1 });
  await db.exec("UPDATE app_update_policies SET policy_type='notify',is_enabled=false");
  await db.exec("UPDATE direct_packager_policies SET retry_at=now()-interval '1 minute'");
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 1 });
  expect((await db.query('SELECT * FROM app_update_policies')).rows).toMatchObject([{
    policy_type: 'notify', is_enabled: false, original_upload_history_id: original,
  }]);
});

it.each([standard, companion])('keeps both links for a later split deployment starting with %s', async first => {
  const earlier = randomUUID();
  await deployManual(earlier, 'ignore', 'old');
  await deploy(first, true, false);
  await db.query("UPDATE direct_packager_policies SET retry_at=now()-interval '2 minutes' WHERE job_id=$1", [earlier]);
  for (let i = 0; i < 3; i++) await repairDirectPackagerPolicies(client);
  expect((await db.query('SELECT * FROM app_update_policies')).rows).toMatchObject([{
    policy_type: 'auto_update', original_upload_history_id: standard,
    deployment_config: { updateOnlyCompanion: { uploadHistoryId: companion } },
  }]);
  expect((await db.query('SELECT id FROM upload_history')).rows).toHaveLength(3);
  expect((await db.query('SELECT job_id FROM direct_packager_policies')).rows).toEqual([]);
});

const automaticCases = ['admit', 'deployed', 'failed', 'cancelled', 'link', 'linkLast', 'pause',
  'schedulerFailure', 'schedulerPause', 'retire', 'backfill', 'restore'].flatMap(event =>
  ['none', 'before', 'after'].map(edit => ({ event, edit })));

it.each(automaticCases)('keeps manual intent across automatic $event (edit=$edit)', async ({ event, edit }) => {
  const policy = randomUUID(), attempt = randomUUID(), auto = randomUUID();
  await db.query(`INSERT INTO app_update_policies(id,user_id,tenant_id,winget_id,policy_type,consecutive_failures)
    VALUES ($1,'user','tenant','App','auto_update',$2)`, [policy, ['pause', 'schedulerPause'].includes(event) ? 2 : 0]);
  const admit = async () => {
    await db.query(`INSERT INTO auto_update_history(id,policy_id,from_version,to_version,update_type)
      VALUES ($1,$2,'1','2','major')`, [attempt, policy]);
    await db.query(`INSERT INTO packaging_jobs(id,is_auto_update,auto_update_policy_id,package_config)
      VALUES ($1,true,$2,$3)`, [auto, policy, {
      autoUpdateHistoryId: attempt, ...(event.startsWith('link') ? { separateUpdateOnlyApp: true } : {}),
    }]);
  };
  if (!['admit', 'schedulerFailure', 'schedulerPause', 'backfill', 'restore'].includes(event)) await admit();
  const choice = event === 'pause' ? 'auto_update' : 'ignore';
  await deployManual(standard, choice, 'manual');
  const save = () => db.exec("UPDATE app_update_policies SET policy_type='notify',is_enabled=false");
  if (edit === 'before') await save();
  if (event === 'admit') await admit();
  else if (event === 'schedulerFailure' || event === 'schedulerPause') {
    await db.exec(`UPDATE app_update_policies SET consecutive_failures=consecutive_failures+1
      ${event === 'schedulerPause' ? ',is_enabled=false' : ''}`);
  } else if (event === 'retire') {
    await db.query("UPDATE packaging_jobs SET status='awaiting_qa' WHERE id=$1", [auto]);
    await db.query("UPDATE packaging_jobs SET status='duplicate_skipped',completed_at=now() WHERE id=$1", [auto]);
    expect((await db.query('SELECT status FROM auto_update_history')).rows).toEqual([{ status: 'cancelled' }]);
  } else if (event === 'backfill' || event === 'restore') {
    await db.query("INSERT INTO upload_history(id) VALUES ($1)", [original]);
    const change = event === 'restore' ? 'original_upload_history_id=$1' : 'deployment_config=$1';
    const result = await db.query(`UPDATE app_update_policies SET scheduler_backfill=true,${change}
      RETURNING scheduler_backfill`, [event === 'restore' ? original : { assignments: [] }]);
    expect(result.rows).toEqual(edit === 'before' ? [{ scheduler_backfill: false }] : []);
  } else {
    await db.query("UPDATE packaging_jobs SET status=$2, completed_at=now(), intune_app_id=id::text WHERE id=$1",
      [auto, event === 'pause' ? 'failed' : event.startsWith('link') ? 'deployed' : event]);
    if (event.startsWith('link')) await db.query(
      "UPDATE direct_packager_policies SET retry_at=now()-interval '1 minute' WHERE job_id=$1", [event === 'link' ? auto : standard]);
  }
  if (edit === 'after') await save();
  for (let i = 0; i < 3; i++) await repairDirectPackagerPolicies(client);
  const [result] = (await db.query('SELECT * FROM app_update_policies')).rows;
  expect(result).toMatchObject({
    policy_type: edit === 'none' ? choice : 'notify',
    is_enabled: edit === 'none' && event !== 'pause',
    consecutive_failures: ['pause', 'schedulerPause'].includes(event) ? 3
      : ['failed', 'cancelled', 'schedulerFailure'].includes(event) ? 1 : 0,
  });
  if (edit === 'none') expect(result.original_upload_history_id).toBe(event.startsWith('link') ? auto : standard);
  expect((await db.query('SELECT * FROM direct_packager_policies')).rows).toEqual([]);
});

it.each(['unknown', 'known'].flatMap(snapshot => [false, true].map(child => ({ snapshot, child }))))(
  'uses a $snapshot automatic HTTP revision across deployment (companion=$child)', async ({ snapshot, child }) => {
    const policy = randomUUID(), attempt = randomUUID();
    await db.query(`INSERT INTO app_update_policies(id,user_id,tenant_id,winget_id,policy_type)
      VALUES ($1,'user','tenant','App','auto_update')`, [policy]);
    await db.query(`INSERT INTO auto_update_history(id,policy_id,from_version,to_version,update_type)
      VALUES ($1,$2,'1','2','major')`, [attempt, policy]);
    const config = child ? { updateOnlyCompanion: true, updateOnlyCompanionOf: standard }
      : { separateUpdateOnlyApp: true, autoUpdateHistoryId: attempt };
    await db.query(`INSERT INTO packaging_jobs(id,is_auto_update,auto_update_policy_id,package_config)
      VALUES ($1,true,$2,$3)`, [companion, policy, config]);
    const revision = async () => (await db.query<{ value: string }>(
      "SELECT id::text || ':' || (to_jsonb(updated_at) #>> '{}') AS value FROM app_update_policies")).rows[0].value;
    const before = await revision();
    await db.exec("UPDATE app_update_policies SET is_enabled=false");
    await db.query(`UPDATE packaging_jobs SET status='deployed',completed_at=now(),intune_app_id=id::text,package_config=$2
      WHERE id=$1`, [companion, { ...config, pendingPackagerPolicy: snapshot === 'known' ? before : 'unknown' }]);
    const checkpoint = (await db.query("SELECT package_config->>'pendingPackagerPolicy' AS value FROM packaging_jobs")).rows;
    expect(checkpoint).toEqual([{ value: snapshot === 'known' ? before : await revision() }]);
  });

it.each(['', 'saving:1900000000000:'])('protects the manual HTTP revision during a backfill (prefix "%s")', async prefix => {
  const policy = randomUUID();
  await db.query(`INSERT INTO app_update_policies(id,user_id,tenant_id,winget_id,policy_type)
    VALUES ($1,'user','tenant','App','auto_update')`, [policy]);
  await db.query(`INSERT INTO packaging_jobs(id, package_config) VALUES ($1, '{"updatePolicy":"ignore"}')`, [standard]);
  await db.query(`UPDATE packaging_jobs SET status='deployed', intune_app_id=id::text,
    package_config=package_config || '{"pendingPackagerPolicy":"unknown"}' WHERE id=$1`, [standard]);
  await db.query(`UPDATE packaging_jobs SET package_config=jsonb_set(package_config,'{pendingPackagerPolicy}',
    to_jsonb($1::text || (package_config->>'pendingPackagerPolicy')))`, [prefix]);
  const backfill = () => db.query(`UPDATE app_update_policies SET scheduler_backfill=true,
    deployment_config='{"assignments":[]}' RETURNING scheduler_backfill`);
  expect((await backfill()).rows).toEqual([]);
  // The same fields can be edited directly. That save supersedes the queued choice.
  expect((await db.query(`UPDATE app_update_policies SET deployment_config='{"categories":[]}' RETURNING id`)).rows)
    .toEqual([{ id: policy }]);
  expect((await backfill()).rows).toEqual([{ scheduler_backfill: false }]);
});

async function pollWorker() {
  const response = await GET(new NextRequest('http://localhost/api/packager/jobs', {
    headers: { authorization: 'Bearer fixture' },
  }));
  expect(response.status).toBe(200);
}

it('keeps a simultaneous manual scope edit and cart choice across a worker poll', async () => {
  await db.exec("INSERT INTO app_update_policies(user_id,tenant_id,winget_id,policy_type) VALUES ('user','tenant','App','notify')");
  await db.query(`INSERT INTO packaging_jobs(id,status,package_config) VALUES ($1,'uploading','{"updatePolicy":"auto_update"}')`, [standard]);
  vi.mocked(rewireParentsAfterDeployment).mockImplementationOnce(async () => {
    await db.exec("UPDATE app_update_policies SET auto_update_scope='minor'");
    await pollWorker();
  });
  const response = await PATCH(new NextRequest('http://localhost/api/packager/jobs', {
    method: 'PATCH', headers: { authorization: 'Bearer fixture' },
    body: JSON.stringify({ jobId: standard, packagerId: 'direct', intuneAppId: standard, status: 'deployed' }),
  }));
  expect(response.status).toBe(200);
  expect((await db.query('SELECT * FROM app_update_policies')).rows).toMatchObject([{
    policy_type: 'auto_update', auto_update_scope: 'minor', original_upload_history_id: standard,
  }]);
});

it.each(['standard', 'companion', 'legacy'].flatMap(kind =>
  ['ignore', 'auto_update', 'split', 'settings', 'poll', 'duplicate', 'queuedBeforeEdit', 'queuedAfterEdit', 'pair'].map(action => ({ kind, action }))),
)('guards a delayed automatic HTTP $kind during $action', async ({ kind, action }) => {
  const policy = randomUUID(), attempt = randomUUID(), manual = randomUUID();
  await db.query(`INSERT INTO app_update_policies(id,user_id,tenant_id,winget_id,policy_type,deployment_config)
    VALUES ($1,'user','tenant','App','auto_update',$2)`, [policy, {
    displayName: 'App', updateOnlyCompanion: { uploadHistoryId: 'old', currentIntuneAppId: 'old',
      assignments: [], deployedVersion: '1', intuneDisplayName: 'Updates' },
  }]);
  await db.query(`INSERT INTO auto_update_history(id,policy_id,from_version,to_version,update_type)
    VALUES ($1,$2,'1','2','major')`, [attempt, policy]);
  await db.query(`INSERT INTO packaging_jobs(id,status,is_auto_update,auto_update_policy_id,package_config)
    VALUES ($1,'uploading',true,$2,$3), ($4,'uploading',true,$2,$5)`, [
    standard, policy, { separateUpdateOnlyApp: true, autoUpdateHistoryId: attempt }, companion,
    { updateOnlyCompanion: true, intuneDisplayName: 'Updates', ...(kind === 'legacy' ? {} : { updateOnlyCompanionOf: standard }) },
  ]);
  const report = (jobId: string) => PATCH(new NextRequest('http://localhost/api/packager/jobs', {
    method: 'PATCH', headers: { authorization: 'Bearer fixture' },
    body: JSON.stringify({ jobId, packagerId: 'direct', intuneAppId: jobId, status: 'deployed' }),
  }));
  const first = kind === 'standard' ? standard : companion;
  vi.mocked(rewireParentsAfterDeployment).mockImplementationOnce(async () => {
    if (['settings', 'poll', 'duplicate'].includes(action) || action.startsWith('queued')) {
      if (action === 'queuedBeforeEdit') await deployManual(manual, 'ignore', 'new');
      await db.exec("UPDATE app_update_policies SET policy_type='notify',is_enabled=false");
      if (action === 'queuedAfterEdit') await deployManual(manual, 'ignore', 'new');
      if (action === 'poll') await pollWorker();
      if (action === 'duplicate') expect((await report(first)).status).toBe(503);
      return;
    }
    if (action !== 'pair') await db.query(`INSERT INTO packaging_jobs(id,status,package_config)
      VALUES ($1,'uploading',$2)`, [manual, action === 'split' ? { updatePolicy: 'auto_update', separateUpdateOnlyApp: true,
      updateOnlyCompanion: true, updateOnlyCompanionOf: randomUUID(), intuneDisplayName: 'New updates' } : { updatePolicy: action }]);
    const second = action === 'pair' ? (first === standard ? companion : standard) : manual;
    expect((await report(second)).status).toBe(200);
  });
  expect((await report(first)).status).toBe(200);
  if (action.startsWith('queued')) {
    await db.exec("UPDATE direct_packager_policies SET retry_at=now()-interval '1 minute'");
    expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 1 });
  }
  const [saved] = (await db.query('SELECT * FROM app_update_policies')).rows;
  if (action === 'queuedAfterEdit') expect(saved).toMatchObject({ policy_type: 'ignore', original_upload_history_id: manual });
  else if (['settings', 'poll', 'duplicate', 'queuedBeforeEdit'].includes(action)) expect(saved).toMatchObject({ policy_type: 'notify', is_enabled: false,
    original_upload_history_id: kind === 'standard' ? standard : null,
    deployment_config: { updateOnlyCompanion: kind === 'standard' ? { uploadHistoryId: 'old' } :
      { uploadHistoryId: companion, deployedVersion: '2', currentIntuneAppId: companion } } });
  else if (action === 'pair') expect(saved).toMatchObject({ original_upload_history_id: standard,
    deployment_config: { updateOnlyCompanion: { uploadHistoryId: companion } } });
  else if (action === 'split') expect(saved).toMatchObject({
    original_upload_history_id: null,
    deployment_config: { updateOnlyCompanion: { uploadHistoryId: manual } },
  });
  else expect(saved).toMatchObject({ policy_type: action, original_upload_history_id: manual });
  expect((await db.query("SELECT id FROM packaging_jobs WHERE package_config ? 'pendingPackagerPolicy'")).rows).toEqual([]);
  expect((await db.query("SELECT id FROM upload_history")).rows).toHaveLength(['settings', 'poll', 'duplicate'].includes(action) ? 1 : 2);
});

it('holds a direct companion both during recovery and after recovery with an older policy snapshot', async () => {
  const policy = randomUUID(), attempt = randomUUID();
  await db.query(`INSERT INTO app_update_policies(id,user_id,tenant_id,winget_id,policy_type,deployment_config)
    VALUES ($1,'user','tenant','App','auto_update',$2)`, [policy, {
    displayName: 'App', updateOnlyCompanion: { uploadHistoryId: 'old', currentIntuneAppId: 'old',
      assignments: [], deployedVersion: '1', intuneDisplayName: 'Updates' },
  }]);
  await db.query(`INSERT INTO auto_update_history(id,policy_id,from_version,to_version,update_type)
    VALUES ($1,$2,'1','2','major')`, [attempt, policy]);
  await db.query(`INSERT INTO packaging_jobs(id,is_auto_update,auto_update_policy_id,package_config)
    VALUES ($1,true,$2,$3), ($4,true,$2,$5)`, [
    standard, policy, { autoUpdateHistoryId: attempt }, companion,
    { updateOnlyCompanion: true, intuneDisplayName: 'Updates', updateOnlyCompanionOf: standard },
  ]);
  await db.query("UPDATE packaging_jobs SET status='failed' WHERE id=$1", [standard]);
  const read = async () => (await client.from('app_update_policies').select('*').single()).data as AppUpdatePolicy;
  const snapshot = await read();
  const check = (p: AppUpdatePolicy) => companionBlock(client, p, '2', false, async () => false);
  await db.query("UPDATE packaging_jobs SET status='deployed', intune_app_id=id::text, completed_at=now() WHERE id=$1", [companion]);
  expect(await check(snapshot)).toMatchObject({ skipped: true });
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 1 });
  expect(await check(snapshot)).toMatchObject({ skipped: true });
  const fresh = await read();
  expect(await check(fresh)).toBeUndefined();
  expect(companionAlreadyDeployed(fresh.deployment_config?.updateOnlyCompanion, '2')).toBe(true);
  expect(fresh.consecutive_failures).toBe(1);
});

it.each([false, true])('recovers a signed deployment after a policy outage and respects a later edit (%s)', async edited => {
  vi.stubEnv('CALLBACK_SECRET', 'signed-test');
  try {
    await db.query(`INSERT INTO packaging_jobs(id,status,callback_run_id,github_run_id,packager_id,package_config)
      VALUES ($1,'uploading','43','43',NULL,$2)`, [standard, { updatePolicy: 'auto_update' }]);
    await db.exec("ALTER TABLE app_update_policies ADD CONSTRAINT simulate_outage CHECK (false)");
    const body = JSON.stringify({ jobId: standard, status: 'deployed', runId: '43', intuneAppId: standard });
    const send = () => signedCallback(new NextRequest('http://localhost/api/package/callback', {
      method: 'POST', body, headers: { 'X-Signature': createHmac('sha256', 'signed-test').update(body).digest('base64') },
    }));
    expect(await (await send()).json()).toMatchObject({ success: true });
    const pending = () => supabaseDb.jobs.getPendingPackagerPolicies(5, true);
    expect(await pending()).toMatchObject([{ id: standard, status: 'deployed', package_config: { pendingPackagerPolicy: 'absent' } }]);
    expect(await supabaseDb.jobs.getPendingPackagerPolicies(5)).toEqual([]);
    await db.exec('ALTER TABLE app_update_policies DROP CONSTRAINT simulate_outage');
    if (edited) await db.exec(`INSERT INTO app_update_policies(user_id,tenant_id,winget_id,policy_type)
      VALUES ('user','tenant','App','ignore')`);
    await reconcileDeployments(supabaseDb, true);
    expect(await pending()).toEqual([]);
    expect(await (await send()).json()).toMatchObject({ ignored: true, success: true });
    await reconcileDeployments(supabaseDb, true);
    expect((await db.query('SELECT id FROM upload_history')).rows).toEqual([{ id: standard }]);
    expect((await db.query('SELECT policy_type, original_upload_history_id FROM app_update_policies')).rows)
      .toEqual([{ policy_type: edited ? 'ignore' : 'auto_update', original_upload_history_id: edited ? null : standard }]);
  } finally {
    vi.unstubAllEnvs();
    await db.exec('ALTER TABLE app_update_policies DROP CONSTRAINT IF EXISTS simulate_outage');
  }
});
