import { staleJobFailurePatch } from '@/lib/stale-jobs';
import { runStaleCleanup } from '@/lib/run-stale-cleanup';
import { createClient } from '@supabase/supabase-js';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';

vi.mock('@/lib/features', () => ({ getFeatureFlags: () => ({ localPackager: true }) }));

const db = new PGlite();
const sql = (name: string) => readFileSync('supabase/migrations/' + name + '.sql', 'utf8');
const policy = randomUUID();
const current = async () => (await db.query('SELECT * FROM app_update_policies')).rows[0];
const history = async (job: string) =>
  (await db.query<{ id: string }>('SELECT * FROM auto_update_history WHERE packaging_job_id=$1', [job])).rows[0];

beforeAll(async () => {
  await db.exec(`
    CREATE ROLE service_role BYPASSRLS;
    CREATE ROLE authenticated;
    CREATE ROLE anon;
    CREATE FUNCTION update_updated_at_column() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
    CREATE TABLE packaging_jobs(id uuid PRIMARY KEY, user_id text DEFAULT 'user', tenant_id text DEFAULT 'tenant',
      winget_id text DEFAULT 'App', version text DEFAULT '2', package_config jsonb, status text DEFAULT 'queued',
      error_code text, error_details jsonb, error_message text, completed_at timestamptz, github_run_id text,
      callback_run_id text, packager_id text, intune_app_id text, display_name text DEFAULT 'App',
      publisher text, intune_app_url text, archived_at timestamptz, cancelled_at timestamptz, updated_at timestamptz DEFAULT now());
    CREATE TABLE upload_history(id uuid PRIMARY KEY, packaging_job_id uuid, user_id text, winget_id text,
      version text, display_name text, publisher text, intune_app_id text, intune_app_url text,
      intune_tenant_id text, deployed_at timestamptz);
    CREATE TABLE user_profiles(id text PRIMARY KEY, email text);
    INSERT INTO user_profiles VALUES ('user','owner@example.test');
    CREATE TABLE user_notifications(user_id text,user_email text,type text,title text,message text,data jsonb);
  `);
  await db.exec(sql('012_app_update_policies'));
  await db.exec(sql('20261229120000_upload_history_removed_at'));
  await db.exec(sql('20261231210000_auto_update_tracking'));
  await db.exec(sql('20261231211000_direct_packager_policy'));
  await db.exec(sql('20261231230000_esp_profile_leases'));
}, 60000);
afterAll(async () => db.close());
beforeEach(async () => {
  await db.exec(`TRUNCATE app_update_policies, packaging_jobs, user_notifications, upload_history CASCADE;
    INSERT INTO app_update_policies(id,user_id,tenant_id,winget_id,policy_type)
      VALUES ('${policy}','user','tenant','App','auto_update')`);
});

async function admit(status = 'queued') {
  const id = randomUUID();
  const job = randomUUID();
  await db.exec(`
    INSERT INTO auto_update_history(id, policy_id, from_version, to_version, update_type)
      VALUES ('${id}', '${policy}', '1', '2', 'major');
    INSERT INTO packaging_jobs(id,is_auto_update,auto_update_policy_id,package_config,status)
      VALUES ('${job}', true, '${policy}', '{"autoUpdateHistoryId":"${id}"}','${status}');
  `);
  return job;
}

async function finish(job: string, status: string, code: string | null = null) {
  await db.query('UPDATE packaging_jobs SET status=$2, error_code=$3 WHERE id=$1', [job, status, code]);
}

it('rejects stale first admissions and overlapping jobs before moving the policy owner', async () => {
  const revision = async () => (await db.query<{ value: string }>(
    'SELECT updated_at::text AS value FROM app_update_policies')).rows[0].value;
  const makeHistory = async () => {
    const id = randomUUID();
    await db.query("INSERT INTO auto_update_history(id, policy_id, from_version, to_version, update_type) VALUES ($1,$2,'1','2','major')",
      [id, policy]);
    return id;
  };
  const submit = (attempt: string, snapshot: string) => db.query(
    'INSERT INTO packaging_jobs(id,is_auto_update,auto_update_policy_id,package_config) VALUES ($1,true,$2,$3)',
    [randomUUID(), policy, JSON.stringify({ autoUpdateHistoryId: attempt, autoUpdatePolicyRevision: snapshot })]);
  const before = await revision();
  await db.exec("UPDATE app_update_policies SET pinned_version='2'");
  const after = await revision();
  const first = await makeHistory(), second = await makeHistory();
  await expect(submit(first, before)).rejects.toMatchObject({ code: 'IG001' });
  await submit(second, after);
  // Even a different primary key with an up-to-date snapshot must lose.
  await expect(submit(first, await revision())).rejects.toMatchObject({ code: 'IG002' });
  expect((await db.query('SELECT id FROM packaging_jobs')).rows).toHaveLength(1);
  expect(await current()).toMatchObject({ active_update_history_id: second, consecutive_failures: 0 });
  expect((await db.query('SELECT packaging_job_id FROM auto_update_history WHERE id=$1', [first])).rows)
    .toEqual([{ packaging_job_id: null }]);
});

it('serializes competing ESP writers and prevents stale holders from releasing a newer lease', async () => {
  const acquire = async (id: string, release = false) => (await db.query<{ ok: boolean }>(
    "SELECT esp_profile_lease('tenant/profile', $1, $2) AS ok", [id, release])).rows[0].ok;
  const first = randomUUID(), next = randomUUID();
  await db.exec('SET ROLE service_role');
  try {
    expect(await acquire(first)).toBe(true);
    expect(await acquire(next)).toBe(false);
    await db.exec("UPDATE esp_profile_leases SET expires_at = now() - interval '1 minute'");
    expect(await acquire(next)).toBe(true);
    expect(await acquire(first, true)).toBe(false);
    expect(await acquire(first)).toBe(false);
    expect(await acquire(next, true)).toBe(true);
  } finally {
    await db.exec('RESET ROLE');
  }
});

it('counts each transition once, disables on three and emits one owner notice', async () => {
  for (const n of [1, 2, 3]) {
    const job = await admit();
    expect(await current()).toMatchObject({ consecutive_failures: n - 1, last_auto_update_version: '2' });
    await finish(job, 'failed');
    await finish(job, 'failed');
    expect(await history(job)).toMatchObject({ status: 'failed' });
    expect(await current()).toMatchObject({ consecutive_failures: n, is_enabled: n < 3, last_auto_update_version: null });
  }
  expect((await db.query('SELECT * FROM app_update_policies WHERE is_enabled AND consecutive_failures < 3')).rows).toHaveLength(0);
  expect((await db.query('SELECT data FROM user_notifications')).rows).toEqual([
    { data: { kind: 'auto_update_paused', policy_id: policy, tenant_id: 'tenant', winget_id: 'App', failures: 3 } },
  ]);
});

it.each(['deployed','duplicate_skipped'])('resets on %s and isolates older same-version results', async status => {
  await finish(await admit(), 'failed');
  const late = await admit();
  const owner = await admit();
  await finish(late, 'failed');
  expect(await current()).toMatchObject({ consecutive_failures: 1, last_auto_update_version: '2' });
  expect(await history(late)).toMatchObject({ status: 'failed' });
  await finish(owner, status);
  expect(await current()).toMatchObject({ consecutive_failures: 0, last_auto_update_version: '2' });
  expect(await history(owner)).toMatchObject({ status: 'completed' });
  await finish(await admit(), 'cancelled');
  expect(await current()).toMatchObject({ consecutive_failures: 1, last_auto_update_version: null });
});

it.each(['awaiting_qa', 'blocked_upstream'])('retiring a covered %s job is not a successful deployment', async status => {
  await finish(await admit(), 'failed', 'WORKFLOW_RESULT_UNKNOWN');
  const pending = await admit();
  await finish(pending, status);
  await db.query("UPDATE packaging_jobs SET status='duplicate_skipped', archived_at=now(), completed_at=now() WHERE id=$1", [pending]);
  expect(await history(pending)).toMatchObject({ status: 'cancelled' });
  expect(await current()).toMatchObject({ consecutive_failures: 1, active_update_history_id: null, last_auto_update_version: '2' });
});

it.each([
  ['queued', 'pending', 'failed'],
  ['packaging', 'packaging', 'deployed'],
  ['uploading', 'deploying', 'failed'],
])('returns ownership to the newest live %s job with %s history before it ends as %s', async (state, phase, result) => {
  await finish(await admit(), 'failed');
  const older = await admit();
  await db.query("UPDATE auto_update_history SET triggered_at=now()-interval '1 day' WHERE packaging_job_id=$1", [older]);
  const live = await admit();
  await finish(live, state);
  await db.query('UPDATE auto_update_history SET status=$2 WHERE packaging_job_id=$1', [live, phase]);
  const waiting = await admit('awaiting_qa');
  await finish(waiting, 'duplicate_skipped');
  expect(await history(waiting)).toMatchObject({ status: 'cancelled' });
  expect(await current()).toMatchObject({
    active_update_history_id: (await history(live)).id, consecutive_failures: 1, last_auto_update_version: '2',
  });
  await finish(live, result);
  await finish(older, result === 'failed' ? 'deployed' : 'failed');
  expect(await history(live)).toMatchObject({ status: result === 'failed' ? 'failed' : 'completed' });
  expect(await current()).toMatchObject({
    active_update_history_id: null, consecutive_failures: result === 'failed' ? 2 : 0,
    last_auto_update_version: result === 'failed' ? null : '2',
  });
});

it('excludes closed, foreign and mismatched attempts from a QA handoff', async () => {
  await finish(await admit(), 'failed');
  for (const change of ["tenant_id='other'", "version='3'", "status='completed'", 'archived_at=now()',
    'cancelled_at=now()', "package_config='{}'", "package_config=package_config || '{\"updateOnlyCompanion\":true}'"]) {
    await db.query(`UPDATE packaging_jobs SET ${change} WHERE id=$1`, [await admit()]);
  }
  await db.query("UPDATE auto_update_history SET status='cancelled' WHERE packaging_job_id=$1", [await admit()]);
  await finish(await admit('awaiting_qa'), 'duplicate_skipped');
  expect(await current()).toMatchObject({ active_update_history_id: null, consecutive_failures: 1, last_auto_update_version: '2' });
});

it('leaves a newer same-version owner in control when an older QA copy retires', async () => {
  const live = await admit();
  const waiting = await admit('awaiting_qa');
  const newer = await admit();
  await db.query("UPDATE auto_update_history SET triggered_at=now()-interval '1 day' WHERE packaging_job_id=$1", [newer]);
  await finish(waiting, 'duplicate_skipped');
  await finish(live, 'failed');
  expect(await current()).toMatchObject({ active_update_history_id: (await history(newer)).id, consecutive_failures: 0 });
});

it('does not reassign an owner after the policy version changes', async () => {
  const live = await admit();
  const waiting = await admit('awaiting_qa');
  await db.exec("UPDATE app_update_policies SET last_auto_update_version='3'");
  const decision = await current();
  await finish(waiting, 'duplicate_skipped');
  await finish(live, 'failed');
  expect(await current()).toEqual(decision);
});

it('rolls a failed policy write back with job and history, then retries once', async () => {
  const job = await admit();
  await db.exec('ALTER TABLE app_update_policies ADD CONSTRAINT force_failure CHECK(consecutive_failures=0)');
  await expect(finish(job, 'failed')).rejects.toThrow(/force_failure/);
  expect(await history(job)).toMatchObject({ status: 'packaging' });
  expect((await db.query('SELECT status FROM packaging_jobs')).rows).toEqual([{ status: 'queued' }]);
  await db.exec('ALTER TABLE app_update_policies DROP CONSTRAINT force_failure');
  await finish(job, 'failed');
  expect(await current()).toMatchObject({ consecutive_failures: 1 });
});

it.each(['notify','ignore','pin_version'])('does not pause %s or count superseded results', async type => {
  await db.query('UPDATE app_update_policies SET policy_type=$1, consecutive_failures=2', [type]);
  await finish(await admit(), 'failed', 'QA_SUPERSEDED_BY_NEWER_VERSION');
  expect(await current()).toMatchObject({ consecutive_failures: 2, last_auto_update_version: null });
  await finish(await admit(), 'qa_failed');
  expect(await current()).toMatchObject({ consecutive_failures: 3, is_enabled: true });
  expect((await db.query('SELECT * FROM user_notifications')).rows).toHaveLength(0);
});

it.each(['WORKFLOW_DISPATCH_UNCONFIRMED', 'WORKFLOW_DISPATCH_UNRECONCILED', 'WORKFLOW_DISPATCH_IDENTITY_CHANGED'])(
  'retains unresolved dispatch %s until the run is known', async code => {
    const job = await admit();
    if (code.endsWith('IDENTITY_CHANGED')) await db.exec(`UPDATE packaging_jobs SET error_details='{"workflow_dispatch_unconfirmed_at":"then"}'`);
    await finish(job, 'failed', code);
    expect(await current()).toMatchObject({ consecutive_failures: 1, last_auto_update_version: '2' });
    const known = await admit();
    await db.query("UPDATE packaging_jobs SET callback_run_id='run' WHERE id=$1", [known]);
    await finish(known, 'cancelled', code);
    expect(await current()).toMatchObject({ consecutive_failures: 2, last_auto_update_version: null });
  },
);

it('commits hosted history and terminal state together, with one row after replay', async () => {
  const job = await admit();
  await db.query("UPDATE packaging_jobs SET callback_run_id='run', intune_app_id='app' WHERE id=$1", [job]);
  await db.exec("ALTER TABLE upload_history ADD CONSTRAINT unavailable CHECK (false)");
  await expect(finish(job, 'deployed')).rejects.toThrow(/unavailable/);
  expect(await history(job)).toMatchObject({ status: 'packaging' });
  await db.exec("ALTER TABLE upload_history DROP CONSTRAINT unavailable");
  await finish(job, 'deployed');
  await finish(job, 'deployed');
  expect((await db.query('SELECT id,intune_app_id FROM upload_history')).rows).toEqual([{ id: job, intune_app_id: 'app' }]);
  expect(await history(job)).toMatchObject({ status: 'completed' });
});

it('does not enqueue the original cart policy when repairing local configuration', async () => {
  const id = randomUUID();
  await db.query("INSERT INTO upload_history(id,packaging_job_id,intune_app_id) VALUES ($1,$1,'app')", [id]);
  await db.query(`INSERT INTO packaging_jobs(id,packager_id,intune_app_id,package_config)
    VALUES ($1,'worker','app','{"localConfigurationRepair":true,"updatePolicy":"ignore"}')`, [id]);
  await finish(id, 'deployed');
  expect((await db.query('SELECT * FROM direct_packager_policies')).rows).toEqual([]);
});

it('queues direct manual policy work exactly once and advances only a matched sibling revision', async () => {
  const standard = randomUUID(), companion = randomUUID(), sameApp = randomUUID();
  await db.exec(`
    DELETE FROM app_update_policies;
    INSERT INTO packaging_jobs(id,packager_id,package_config) VALUES
      ('${standard}','direct','{"updatePolicy":"auto_update","separateUpdateOnlyApp":true}'),
      ('${companion}','direct','{"updateOnlyCompanion":true,"updateOnlyCompanionOf":"${standard}"}'),
      (gen_random_uuid(),'http','{"pendingPackagerPolicy":"absent"}'),
      (gen_random_uuid(),null,'{"updatePolicy":"ignore"}'),
      ('${sameApp}','direct','{"updateMode":"sameApp"}');
    UPDATE packaging_jobs SET status='deployed', intune_app_id='app';
    UPDATE packaging_jobs SET status='deployed';
  `);
  const queued = async () => (await db.query('SELECT job_id,expected_policy FROM direct_packager_policies')).rows;
  expect(await queued()).toHaveLength(3);
  expect(await queued()).toContainEqual({ job_id: sameApp, expected_policy: 'history' });
  expect(await queued()).toContainEqual({ job_id: standard, expected_policy: 'absent' });
  await db.exec(`
    INSERT INTO upload_history(id, packaging_job_id) VALUES ('${standard}','${standard}');
    INSERT INTO app_update_policies(id,user_id,tenant_id,winget_id,original_upload_history_id)
      VALUES ('${policy}','user','tenant','App','${standard}');
  `);
  expect(await queued()).toContainEqual({ job_id: companion, expected_policy: expect.stringContaining(policy + ':') });
  const before = await queued();
  await db.exec("UPDATE app_update_policies SET policy_type='ignore'");
  expect(await queued()).toEqual(before);
});

it('recovers missed and interrupted legacy cleanup once while leaving uncertain checkpoints intact', async () => {
  for (const kind of ['missed', 'partial', 'uncertain']) {
    const job = await admit();
    await db.exec(`
      DROP TRIGGER track_automatic_packaging_job ON packaging_jobs;
      UPDATE app_update_policies SET active_update_history_id=NULL, consecutive_failures=0;
      UPDATE packaging_jobs SET status='failed' WHERE id='${job}';
    `);
    if (kind !== 'missed') {
      await db.query("UPDATE auto_update_history SET status='failed', completed_at=now() WHERE packaging_job_id=$1", [job]);
    }
    if (kind === 'uncertain') {
      await db.query("UPDATE packaging_jobs SET error_code='WORKFLOW_DISPATCH_UNCONFIRMED' WHERE id=$1", [job]);
    }
    for (let replay = 0; replay < 2; replay++) {
      await db.exec(sql('20261231210000_auto_update_tracking'));
      expect(await history(job)).toMatchObject({ status: 'failed' });
      expect(await current()).toMatchObject(kind === 'uncertain'
        ? { consecutive_failures: 0, last_auto_update_version: '2' }
        : { consecutive_failures: 1, last_auto_update_version: null });
    }
  }
});

it('ignores a companion and an unrelated tenant even with a copied history ID', async () => {
  const owner = await admit();
  const id = (await history(owner) as { id: string }).id;
  await db.exec(`
    INSERT INTO packaging_jobs(id,is_auto_update,auto_update_policy_id,tenant_id,package_config) VALUES
      (gen_random_uuid(),true,'${policy}','tenant','{"updateOnlyCompanion":true,"autoUpdateHistoryId":"${id}"}'),
      (gen_random_uuid(),true,'${policy}','other','{"autoUpdateHistoryId":"${id}"}');
    UPDATE packaging_jobs SET status='failed' WHERE id <> '${owner}';
  `);
  expect(await current()).toMatchObject({ consecutive_failures: 0, active_update_history_id: id });
  expect(await history(owner)).toMatchObject({ status: 'packaging' });
});

async function timeOutWorker(local = true) {
  const job = await admit();
  const patch = staleJobFailurePatch({ status: 'uploading' }, new Date().toISOString(), local);
  await db.query("UPDATE packaging_jobs SET status='uploading', packager_id='worker' WHERE id=$1", [job]);
  await db.query('UPDATE packaging_jobs SET status=$2, error_message=$3, error_code=$4, completed_at=$5 WHERE id=$1',
    [job, patch.status, patch.error_message, patch.error_code ?? null, patch.completed_at]);
  return job;
}

async function confirm(job: string, worker = 'worker') {
  await db.query(`UPDATE packaging_jobs SET status='deployed', packager_id=$2, intune_app_id='app',
    error_message=NULL, error_code=NULL, completed_at=now() WHERE id=$1`, [job, worker]);
}

it.each([null, 'app'])('keeps an owned cron timeout visible for a late success with checkpoint %s', async checkpoint => {
  const job = await admit();
  await db.query("UPDATE packaging_jobs SET status='uploading', packager_id='worker', intune_app_id=$1, updated_at=now()-interval '2 hours'", [checkpoint]);
  const read = async () => (await db.query('SELECT * FROM packaging_jobs WHERE id=$1 AND archived_at IS NULL', [job])).rows[0];
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.invalid');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'fixture');
  onTestFinished(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  const unexpected: string[] = [];
  // Exercise the real cron, cleanup service and tracking trigger. Only the
  // PostgREST transport is replaced, with this worker as the sole stale row.
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const params = url.searchParams;
    if (init.method === 'GET') {
      if (url.pathname.endsWith('/auto_update_history')) return Response.json(await history(job));
      if (params.get('id') === 'eq.' + job) {
        const row = await read() as Record<string, unknown>;
        const fields = params.get('select')!.split(',').map(key => key.trim());
        return Response.json(Object.fromEntries(fields.map(key => [key, row[key]])));
      }
      return Response.json(params.get('updated_at')?.startsWith('lt.') ? [await read()] : []);
    }
    if (init.method === 'PATCH' && params.get('id') === 'in.(' + job + ')') {
      const patch = JSON.parse(String(init.body));
      await db.query('UPDATE packaging_jobs SET status=$1, error_message=$2, completed_at=$3, updated_at=$4 WHERE id=$5',
        [patch.status, patch.error_message, patch.completed_at, patch.updated_at, job]);
      return Response.json([{ id: job }]);
    }
    unexpected.push(init.method + ' ' + url.pathname);
    return Response.json({}, { status: 400 });
  });
  const response = await runStaleCleanup(createClient('https://fixture.invalid', 'fixture'));
  expect(await response.json()).toMatchObject({ success: true, cleaned: 1 });
  expect(unexpected).toEqual([]);
  expect(await read()).toMatchObject({ status: 'failed', intune_app_id: checkpoint });
  expect(await history(job)).toMatchObject({ status: 'failed' });
  await confirm(job);
  expect(await read()).toMatchObject({ status: 'deployed', intune_app_id: 'app' });
  expect(await history(job)).toMatchObject({ status: 'completed' });
  expect(await current()).toMatchObject({ consecutive_failures: 0, last_auto_update_version: '2' });
});

it.each([true, false])('reverses an owned timeout pause once with local mode %s', async local => {
  await finish(await admit(), 'failed');
  await finish(await admit(), 'failed');
  const job = await timeOutWorker(local);
  expect(await current()).toMatchObject({ consecutive_failures: 3, is_enabled: false });
  await confirm(job);
  expect(await history(job)).toMatchObject({ status: 'completed', error_message: null });
  const corrected = await current();
  expect(corrected).toMatchObject({ consecutive_failures: 0, last_auto_update_version: '2', is_enabled: true });
  await confirm(job);
  expect(await current()).toEqual(corrected);
  expect((await db.query("SELECT id FROM auto_update_history WHERE status='failed'")).rows).toHaveLength(2);
});

it.each(['edit', 'new attempt', 'new failure'])('corrects only history after %s', async change => {
  await db.exec('UPDATE app_update_policies SET consecutive_failures=2');
  const job = await timeOutWorker();
  if (change === 'edit') await db.exec('UPDATE app_update_policies SET is_enabled=false');
  else {
    const next = await admit();
    if (change === 'new failure') await finish(next, 'failed');
  }
  const edited = await current();
  await confirm(job);
  expect(await history(job)).toMatchObject({ status: 'completed', error_message: null });
  expect(await current()).toEqual(edited);
});

it.each(['different worker', 'ordinary failure', 'repair'])('does not overturn a timeout for %s', async kind => {
  const job = await timeOutWorker();
  if (kind === 'ordinary failure') await db.exec("UPDATE packaging_jobs SET error_message='installer failed'");
  if (kind === 'repair') await db.exec(`UPDATE packaging_jobs SET package_config=package_config || '{"localConfigurationRepair":true}'`);
  await confirm(job, kind === 'different worker' ? 'other' : 'worker');
  expect(await history(job)).toMatchObject({ status: 'failed' });
  expect(await current()).toMatchObject({ consecutive_failures: 1 });
});

it('keeps the version for unknown publication even with a known run through migration replay', async () => {
  const job = await admit();
  await db.exec("UPDATE packaging_jobs SET callback_run_id='run', github_run_id='run'");
  await finish(job, 'failed', 'WORKFLOW_RESULT_UNKNOWN');
  expect(await current()).toMatchObject({ consecutive_failures: 1, last_auto_update_version: '2' });
  await db.exec('UPDATE app_update_policies SET updated_at=now(); UPDATE auto_update_history SET completed_at=now()');
  await db.exec(sql('20261231210000_auto_update_tracking'));
  expect(await current()).toMatchObject({ consecutive_failures: 1, last_auto_update_version: '2' });
});

it('retains the original direct revision across repair and never recreates acknowledged work', async () => {
  const job = randomUUID();
  await db.exec(`
    INSERT INTO packaging_jobs(id,packager_id,package_config) VALUES
      ('${job}','worker','{"updatePolicy":"auto_update"}');
    UPDATE packaging_jobs SET status='deployed', intune_app_id='app';
    INSERT INTO upload_history(id,packaging_job_id,intune_app_id) VALUES ('${job}','${job}','app');
  `);
  const queue = async () => (await db.query('SELECT * FROM direct_packager_policies')).rows;
  const original = await queue();
  expect(original).toHaveLength(1);
  await db.exec(`
    UPDATE packaging_jobs SET status='queued',packager_id=NULL,
      package_config=package_config || '{"localConfigurationRepair":true}';
    UPDATE app_update_policies SET policy_type='ignore';
  `);
  expect(await queue()).toEqual(original);
  await confirm(job);
  expect(await queue()).toEqual(original);
  await db.exec("DELETE FROM direct_packager_policies; UPDATE packaging_jobs SET status='queued',packager_id=NULL");
  await confirm(job);
  expect(await queue()).toEqual([]);
  expect((await db.query('SELECT id FROM upload_history')).rows).toEqual([{ id: job }]);
});

it.each([false, true])('advances the HTTP standard checkpoint with its own automatic reset (edited = %s)', async edited => {
  await finish(await admit(), 'failed');
  const job = await admit();
  const revision = async () => (await db.query<{ value: string }>(
    "SELECT id::text || ':' || (to_jsonb(updated_at) #>> '{}') AS value FROM app_update_policies")).rows[0].value;
  const before = await revision();
  if (edited) await db.exec("UPDATE app_update_policies SET policy_type='ignore'");
  await db.query(`UPDATE packaging_jobs SET status='deployed', packager_id='worker', intune_app_id='app',
    package_config=package_config || $2::jsonb WHERE id=$1`,
    [job, { separateUpdateOnlyApp: true, pendingPackagerPolicy: before }]);
  const after = await revision();
  expect(after).not.toBe(before);
  expect((await db.query("SELECT package_config->>'pendingPackagerPolicy' AS marker FROM packaging_jobs WHERE id=$1",
    [job])).rows).toEqual([{ marker: edited ? before : after }]);
  expect(await current()).toMatchObject({ consecutive_failures: 0, policy_type: edited ? 'ignore' : 'auto_update' });
  expect((await db.query('SELECT * FROM direct_packager_policies WHERE job_id=$1', [job])).rows).toEqual([]);
});

it.each(['deployed', 'failed', 'cancelled', 'qa_failed'].flatMap(status =>
  [false, true].map(edited => ({ status, edited }))
))('advances only the matching automatic companion on $status (edited = $edited)', async ({ status, edited }) => {
  const standard = await admit();
  const child = randomUUID();
  await db.query(`INSERT INTO packaging_jobs(id,is_auto_update,auto_update_policy_id,package_config,packager_id)
    VALUES ($1,true,$2,$3,'direct')`, [child, policy, { updateOnlyCompanion: true, updateOnlyCompanionOf: standard }]);
  await db.query("UPDATE packaging_jobs SET status='deployed', intune_app_id='child' WHERE id=$1", [child]);
  const expected = async () => (await db.query<{ expected_policy: string }>(
    'SELECT expected_policy FROM direct_packager_policies WHERE job_id=$1', [child])).rows[0].expected_policy;
  const before = await expected();
  if (edited) await db.exec("UPDATE app_update_policies SET policy_type='ignore'");
  await db.query("UPDATE packaging_jobs SET status=$2, packager_id='direct', intune_app_id=$3 WHERE id=$1",
    [standard, status, status === 'deployed' ? 'main' : null]);
  const after = (await db.query<{ revision: string }>(
    "SELECT id::text || ':' || (to_jsonb(updated_at) #>> '{}') AS revision FROM app_update_policies")).rows[0].revision;
  expect(after).not.toBe(before);
  expect(await expected()).toBe(edited ? before : after);
  expect(await current()).toMatchObject({ policy_type: edited ? 'ignore' : 'auto_update',
    consecutive_failures: status === 'deployed' ? 0 : 1 });
});
