import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { afterEach, afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { qaTimeoutRecoveryUpdate } from './recovery';
import { orderByRunHints } from './queue-selection';
let db: PGlite;
let migrationTimeout: unknown;
const pin = 'a'.repeat(40), ordinaryId = '10000000-0000-4000-8000-000000000001';
const configId = '20000000-0000-4000-8000-000000000001';
const hold = { schemaVersion: 2, holdType: 'failed_config_requires_classification', runId: '42', attempt: 1,
  configVerificationId: configId, conclusion: 'failure', reason: 'GitHub run concluded failure; classification required.' };
const blockedHash = 'b'.repeat(64), blockedInputs = { candidate: JSON.stringify({ vendorSha256: blockedHash }) };
const migration = '20261113201947_qa_curated_customer_fairness.sql';
const claim = async (kind: string, id: string) => (await db.query<{ result: { row?: { id: string }; reason?: string; queue?: string } }>(
  'select claim_qa_work($1,$2,$3) result', [kind, id, pin])).rows[0].result;
const queued = async (key: string, app = 'chrome', version = '1') => (await db.query<{ id: string }>(
  "insert into curated_verification_queue(verification_key,app_id,version,kind,inputs) values($1,$2,$3,'config','{}') returning id", [key,app,version])).rows[0].id;
const ordinary = async (priority = 0) => db.query("insert into qa_candidates(id,status,priority,enqueued_at,next_retry_at,test_level,demand_source) values($1,'queued',$2,now()-interval '1 day',now(),'psadt-package','customer')", [ordinaryId,priority]);
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;
    create table qa_pipeline_control(id text primary key,paused boolean,required_packager_commit text,scheduler_packager_commit text,scheduler_seen_at timestamptz);
    create table qa_candidates(id uuid primary key,status text,priority int,enqueued_at timestamptz,next_retry_at timestamptz,test_level text,demand_source text,
      attempts int default 0,dispatched_at timestamptz,phase text,phase_started_at timestamptz,phase_updated_at timestamptz,failure_summary text,updated_at timestamptz,
      winget_id text,version text,architecture text,installer_sha256 text,started_at timestamptz,finished_at timestamptz);
    alter table qa_candidates add column github_run_id text, add column github_run_url text;
    create function authenticate_qa_installer_recheck(text) returns void language sql as $$select null::void$$;
    create table qa_live_sessions(github_run_id bigint,github_run_attempt int);
    grant select on qa_live_sessions to service_role;
    create table curated_qa_runs(github_run_id text,github_run_attempt int,kind text,config_verification_id uuid,app_id text,tested_version text,candidate_id text,outcome text,package_profile_sha256 text,packager_commit text);
    create table curated_config_verifications(id uuid primary key,status text,github_run_id text,verified_at timestamptz,failure_detail text);
    create table catalog_file_reputation(id int);
    create table packaging_jobs(status text,archived_at timestamptz,winget_id text,version text,architecture text,installer_sha256 text,qa_candidate_id uuid);
    create table qa_installer_security_holds(sha256 text,released_at timestamptz);
    create table qa_package_blocks(winget_id text,version text,architecture text,installer_sha256 text);
    create table qa_retest_grants(candidate_id uuid primary key,eligible boolean);
    create function qa_retest_grant_eligible(p uuid) returns boolean language sql as $$select coalesce((select eligible from public.qa_retest_grants where candidate_id=p),false)$$;
    grant all on qa_pipeline_control,qa_candidates,curated_qa_runs,curated_config_verifications,qa_installer_security_holds to service_role;`);
  for (const name of ['20261005193149_curated_priority_queue.sql','20261016010507_curated_reviewed_tuple_hold.sql'])
    await db.exec(await readFile(new URL(`../../supabase/migrations/${name}`, import.meta.url),'utf8'));
  const security = await readFile(new URL('../../supabase/migrations/20261012153307_qa_installer_security_holds.sql', import.meta.url), 'utf8');
  await db.exec(security.slice(security.indexOf('create function public.lock_qa_installer_security'),
    security.indexOf('create function public.next_qa_curated_security_eligible')));
  await db.exec(`create function next_qa_curated_security_eligible() returns jsonb language sql as $$select to_jsonb(q) from curated_verification_queue q where status='queued' and not qa_curated_installer_security_held(inputs) order by priority desc,enqueued_at,id limit 1$$;`);
  if (process.env.QA_FAIRNESS_BASELINE !== '1') await db.exec(await readFile(new URL(`../../supabase/migrations/${migration}`,import.meta.url),'utf8'));
  else await db.exec('alter table qa_pipeline_control add column last_dispatch_kind text');
  if (process.env.QA_FAIRNESS_BASELINE !== '1') {
    await db.exec(`insert into qa_candidates(id,status,winget_id,architecture,started_at,finished_at) values
      (gen_random_uuid(),'passed','Seed','x64',now()-interval '6 hours',now()-interval '5 hours'),
      (gen_random_uuid(),'failed','Seed','x64',now()-interval '4 hours',now()-interval '2 hours'),
      (gen_random_uuid(),'passed','Seed','x64',now()-interval '20 days',now()),
      (gen_random_uuid(),'error','Seed','x64',now()-interval '1 minute',now())`);
    for (const name of ['20261113053000_qa_dispatch_lease_release.sql','20261212213747_qa_vt_candidate_deferral.sql'])
      await db.exec(await readFile(new URL(`../../supabase/migrations/${name}`,import.meta.url),'utf8'));
    await db.exec('begin');
    await db.exec(await readFile(new URL('../../supabase/migrations/20261231140000_qa_long_run_order.sql',import.meta.url),'utf8'));
    await db.exec(await readFile(new URL('../../supabase/migrations/20261231160000_qa_curated_turn.sql',import.meta.url),'utf8'));
    migrationTimeout = (await db.query('show lock_timeout')).rows[0];
    await db.exec('commit');
  }
},30000);
beforeEach(async () => {
  await db.exec('begin; truncate qa_live_sessions,curated_config_verifications,curated_verification_queue,qa_candidates,curated_qa_runs,qa_pipeline_control,packaging_jobs,qa_installer_security_holds,qa_package_blocks,qa_retest_grants');
  await db.query("insert into qa_pipeline_control(id,paused,required_packager_commit,scheduler_packager_commit,scheduler_seen_at,last_dispatch_kind)values('global',false,$1,$1,now(),'curated')",[pin]);
});
afterEach(async () => { await db.exec('rollback'); });
afterAll(async () => db?.close());
describe('curated classification and customer slot fairness', () => {
  it('gives ordinary the slot after curated, then permits curated after ordinary', async () => {
    await ordinary();const id=await queued(`config:${configId}`);await db.exec("insert into packaging_jobs values('awaiting_qa',null)");
    expect(await claim('curated',id)).toMatchObject({reason:'higher_priority_work',queue:'ordinary'});
    expect(await claim('ordinary',ordinaryId)).toMatchObject({row:{id:ordinaryId}});
    expect((await db.query<{ last_dispatch_kind: string }>("select last_dispatch_kind from qa_pipeline_control where id='global'")).rows[0].last_dispatch_kind).toBe('ordinary');
    await db.exec("update qa_candidates set status='passed'");
    expect(await claim('curated',id)).toMatchObject({row:{id}});
  });
  it('retains the old priority order when no customer awaits QA', async () => {
    await ordinary();const id=await queued(`config:${configId}`);
    expect(await claim('curated',id)).toMatchObject({row:{id}});
  });
  it('keeps the last dispatch kind when reconciliation clears old dispatch timestamps', async () => {
    await db.exec("update qa_pipeline_control set last_dispatch_kind='ordinary'");
    const first=await queued(`config:${configId}`);
    expect(await claim('curated',first)).toMatchObject({row:{id:first}});
    await db.query("update curated_verification_queue set status='completed',dispatched_at=null where id=$1",[first]);
    await ordinary();const next=await queued('config:20000000-0000-4000-8000-000000000002');
    await db.exec("insert into packaging_jobs values('awaiting_qa',null)");
    expect(await claim('curated',next)).toMatchObject({reason:'higher_priority_work',queue:'ordinary'});
    expect(await claim('ordinary',ordinaryId)).toMatchObject({row:{id:ordinaryId}});
  });
  it('does not strand curated behind an ordinary row blocked without a grant', async () => {
    await ordinary(3000);const id=await queued(`config:${configId}`);
    await db.exec(`insert into packaging_jobs values('awaiting_qa',null);insert into qa_retest_grants values('${ordinaryId}',false)`);
    expect(await claim('curated',id)).toMatchObject({row:{id}});
  });
  it('keeps failed configs held through cooldown, history loss and changed inputs', async () => {
    const id=await queued(`config:${configId}`);
    await db.query("update curated_verification_queue set status='held',hold=$1,github_run_id='42'where id=$2",[hold,id]);
    const before=(await db.query('select *from curated_verification_queue where id=$1',[id])).rows[0];
    await db.exec('delete from curated_qa_runs');
    expect((await db.query<{ result: unknown }>("select enqueue_curated_verification($1,'chrome','1','config','{\"changed\":true}')result",[`config:${configId}`])).rows[0].result).toEqual({held:true,reason:'failed_config_requires_classification'});
    expect((await db.query('select *from curated_verification_queue where id=$1',[id])).rows[0]).toEqual(before);
  });
  it('skips same-version siblings in both selection and claiming, but allows another version', async () => {
    const held=await queued(`config:${configId}`);await db.query("update curated_verification_queue set status='held',hold=$1 where id=$2",[hold,held]);
    const sibling=await queued('config:20000000-0000-4000-8000-000000000002');
    const next=await queued('config:20000000-0000-4000-8000-000000000003','chrome','2');
    expect((await db.query<{ result: { id: string } }>('select next_qa_curated_security_eligible()result')).rows[0].result.id).toBe(next);
    expect(await claim('curated',sibling)).toMatchObject({reason:'higher_priority_work'});
    expect(await claim('curated',next)).toMatchObject({row:{id:next}});
  });
  it.each([{...hold,reviewRef:'fake'},{...hold,profileSha256:'b'.repeat(64)},{...hold,conclusion:'success'}])('rejects false or extra runtime hold metadata', async value => {
    expect((await db.query<{ valid: boolean }>('select curated_verification_hold_valid($1)valid',[value])).rows[0].valid).toBe(false);
  });
  it('pins a runtime hold to the exact config key and forbids release rows', async () => {
    const id=await queued('config:20000000-0000-4000-8000-000000000002');
    await expect(db.query("update curated_verification_queue set status='held',hold=$1 where id=$2",[hold,id])).rejects.toThrow();
    await expect(db.query("insert into curated_verification_queue(verification_key,app_id,version,kind,inputs,status,hold)values('release:x','chrome','1','release','{}','held',$1)",[hold])).rejects.toThrow();
  });
  it('retains the pin, heartbeat, global control and active-run gates', async () => {
    await ordinary();
    expect((await db.query<{ result:{reason:string} }>('select claim_qa_work($1,$2,$3)result',['ordinary',ordinaryId,'wrong'])).rows[0].result.reason).toBe('packager_release_pending');
    await db.exec("update qa_pipeline_control set paused=true");
    expect(await claim('ordinary',ordinaryId)).toMatchObject({reason:'maintenance_paused'});
    await db.exec("update qa_pipeline_control set paused=false,scheduler_seen_at=now()-interval '16 minutes'");
    expect(await claim('ordinary',ordinaryId)).toMatchObject({reason:'packager_release_pending'});
    await db.exec("update qa_pipeline_control set scheduler_seen_at=now();update qa_candidates set status='running'");
    expect(await claim('ordinary',ordinaryId)).toMatchObject({reason:'qa_active'});
  });
  it('never boosts a security-held ordinary installer or claims a held curated installer', async () => {
    await ordinary();const id=await queued(`config:${configId}`);
    await db.exec("insert into packaging_jobs values('awaiting_qa',null);update qa_candidates set installer_sha256='bad';insert into qa_installer_security_holds values('bad',null)");
    expect(await claim('ordinary',ordinaryId)).toMatchObject({reason:'higher_priority_work',queue:'curated'});
    await db.query("update curated_verification_queue set inputs=$1 where id=$2", [blockedInputs,id]);
    await db.query("insert into qa_installer_security_holds values($1,null)", [blockedHash]);
    expect(await claim('curated',id)).toMatchObject({reason:'queue_empty'});
  });
});

describe('manual curated infrastructure release', () => {
  beforeAll(async () => {
    await db.exec('alter default privileges grant all on tables to public, anon, authenticated, service_role');
    await db.exec(await readFile(new URL('../../supabase/migrations/20261231150000_release_curated_infrastructure_hold.sql', import.meta.url), 'utf8'));
    await db.exec('alter default privileges revoke all on tables from public, anon, authenticated, service_role');
  });
  it.each(['release_curated_infrastructure_hold', 'claim_qa_work'])('locks dispatch before rows in %s', async name => {
    const { rows } = await db.query<{ body: string }>(
      "select lower(prosrc) body from pg_proc where proname=$1 and pronamespace='public'::regnamespace", [name]);
    expect(rows).toHaveLength(1);
    const lock = rows[0].body.indexOf("pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch', 0))");
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(rows[0].body.search(/\bfor (?:no key )?update\b|\bupdate public\./)).toBeGreaterThan(lock);
  });

  const key = `config:${configId}`;
  const stamp = '2026-12-19T12:00:00.123456Z';
  const evidence = 'Run 42, attempt 1 verify skipped, attempt 2 verify skipped';
  const release = (args: (string | number | null)[] = [key, stamp, '42', 1, evidence]) =>
    db.query('select release_curated_infrastructure_hold($1,$2,$3,$4,$5)', args);
  const audit = async () => (await db.query('select to_jsonb(r) as row from curated_infrastructure_hold_releases r')).rows;
  const snapshot = async () => (await db.query<{ row: { id: string; updated_at: string; dispatched_at: string; finished_at: string } }>(
    'select to_jsonb(q) as row from curated_verification_queue q where verification_key=$1', [key])).rows;
  const next = async () => (await db.query<{ id: string | null }>("select next_qa_curated_security_eligible()->>'id' as id")).rows[0].id;

  beforeEach(async () => {
    await queued(key);
    await db.query(`update curated_verification_queue set status='held', hold=$1, github_run_id='42',
      enqueued_at=$2::timestamptz - interval '1 day', dispatched_at=$2::timestamptz - interval '1 minute', finished_at=$2, updated_at=$2`, [hold, stamp]);
    await db.query("insert into curated_config_verifications(id,status,failure_detail) values($1,'requested','no evidence')", [configId]);
  });

  it('enables RLS and limits audit access despite permissive default grants', async () => {
    expect((await db.query(`select relrowsecurity from pg_class
      where oid='public.curated_infrastructure_hold_releases'::regclass`)).rows).toEqual([{ relrowsecurity: true }]);
    expect((await db.query(`select grantee, privilege_type from information_schema.table_privileges
      where table_schema='public' and table_name='curated_infrastructure_hold_releases'
        and grantee in ('PUBLIC','anon','authenticated','service_role') order by privilege_type`)).rows).toEqual([
      { grantee: 'service_role', privilege_type: 'INSERT' },
      { grantee: 'service_role', privilege_type: 'SELECT' },
    ]);
  });

  it('records the original hold exactly once and refuses a second release', async () => {
    const [{ row }] = await snapshot();
    await db.exec('set role service_role');
    await release();
    const records = await audit();
    expect(records).toEqual([{ row: {
      id: expect.any(String), queue_id: row.id, verification_key: key, app_id: 'chrome', version: '1',
      hold, github_run_id: '42', dispatched_at: row.dispatched_at, finished_at: row.finished_at,
      released_at: expect.any(String), evidence,
    } }]);
    const released = await snapshot();
    await db.exec('savepoint already_released');
    await expect(release()).rejects.toThrow(/Cannot release/);
    await db.exec('rollback to already_released');
    expect(await snapshot()).toEqual(released);
    expect(await audit()).toEqual(records);
  });

  it('aborts the release if the audit insert fails', async () => {
    const before = await snapshot();
    await db.exec('revoke insert on curated_infrastructure_hold_releases from service_role; set role service_role; savepoint denied_insert');
    await expect(release()).rejects.toThrow(/permission denied for table curated_infrastructure_hold_releases/);
    await db.exec('rollback to denied_insert');
    expect(await snapshot()).toEqual(before);
    expect(await audit()).toEqual([]);
  });

  it('restores the original queue position and unblocks the sibling', async () => {
    const [before] = await snapshot();
    const sibling = await queued('config:20000000-0000-4000-8000-000000000002');
    expect(await next()).toBeNull();
    await db.exec('set role service_role');
    try { await release(); } finally { await db.exec('reset role'); }
    const [after] = await snapshot();
    expect(after.row).toEqual({ ...before.row, status: 'queued', hold: null, github_run_id: null,
      dispatched_at: null, finished_at: null, updated_at: expect.any(String) });
    expect(after.row.updated_at).not.toBe(before.row.updated_at);
    expect(await next()).toBe(before.row.id);
    expect(await claim('curated', before.row.id)).toMatchObject({ row: { id: before.row.id } });
    await db.query("update curated_verification_queue set status='completed' where id=$1", [before.row.id]);
    expect(await next()).toBe(sibling);
    expect(await claim('curated', sibling)).toMatchObject({ row: { id: sibling } });
  });

  it('still prevents dispatch if a security hold arrives after release', async () => {
    await db.query('update curated_verification_queue set inputs=$1', [blockedInputs]);
    await release();
    await db.query('insert into qa_installer_security_holds values($1,null)', [blockedHash]);
    expect(await next()).toBeNull();
    await expect(db.exec("update curated_verification_queue set status='dispatched'"))
      .rejects.toThrow(/Installer security hold prevents curated QA dispatch/);
  });

  const reviewed = { schemaVersion: 1, runId: '42', attempt: 1, profileSha256: blockedHash, packagerCommit: pin,
    definitionSha256: blockedHash, diagnosticsSha256: blockedHash, reviewRef: 'node:delegated-task:review', reason: 'Reviewed failure' };
  it.each([
    ['missing key', 'delete from curated_verification_queue'],
    ['non-held status', "update curated_verification_queue set status='completed'"],
    ['reviewed hold', `update curated_verification_queue set hold='${JSON.stringify(reviewed)}'`],
    ['stale timestamp', "update curated_verification_queue set updated_at=updated_at+interval '1 microsecond'"],
    ['queue run mismatch', "update curated_verification_queue set github_run_id='43'"],
    ['hold run mismatch', `update curated_verification_queue set hold=hold || '{"runId":"43"}'`],
    ['attempt mismatch', `update curated_verification_queue set hold=hold || '{"attempt":2}'`],
    ['VM failure', "insert into curated_qa_runs(github_run_id,github_run_attempt,outcome) values('42',1,'Failed')"],
    ['another attempt', "insert into curated_qa_runs(github_run_id,github_run_attempt,outcome) values('42',2,'Passed')"],
    ['live session', 'insert into qa_live_sessions values(42,1)'],
    ['live session for another attempt', 'insert into qa_live_sessions values(42,2)'],
    ['verifying config', "update curated_config_verifications set status='verifying'"],
    ['missing config', 'delete from curated_config_verifications'],
    ['failed config', "update curated_config_verifications set status='failed'"],
    ['passed config', "update curated_config_verifications set status='passed'"],
    ['verification timestamp', 'update curated_config_verifications set verified_at=now()'],
    ['linked run', "update curated_config_verifications set github_run_id='42'"],
    ['installer security hold', `update curated_verification_queue set inputs='${JSON.stringify(blockedInputs)}';
      insert into qa_installer_security_holds values('${blockedHash}',null)`],
  ])('refuses %s without changing the queue', async (_, setup) => {
    await db.exec(setup);
    const before = await snapshot();
    await db.exec('savepoint invalid_hold');
    await expect(release()).rejects.toThrow(/Cannot release/);
    await db.exec('rollback to invalid_hold');
    expect(await snapshot()).toEqual(before);
    expect(await audit()).toEqual([]);
  });

  it.each([
    ['key', [null, stamp, '42', 1, evidence]],
    ['timestamp', [key, null, '42', 1, evidence]],
    ['run id', [key, stamp, null, 1, evidence]],
    ['attempt', [key, stamp, '42', null, evidence]],
    ['evidence', [key, stamp, '42', 1, null]],
  ] as const)('refuses a null %s without changing the queue', async (_, args) => {
    const before = await snapshot();
    await db.exec('savepoint invalid_hold');
    await expect(release([...args])).rejects.toThrow(/Cannot release/);
    await db.exec('rollback to invalid_hold');
    expect(await snapshot()).toEqual(before);
    expect(await audit()).toEqual([]);
  });

  it('requires the evidence argument', async () => {
    const before = await snapshot();
    await db.exec('savepoint omitted_evidence');
    await expect(db.query('select release_curated_infrastructure_hold($1,$2,$3,$4)', [key, stamp, '42', 1]))
      .rejects.toThrow(/does not exist/);
    await db.exec('rollback to omitted_evidence');
    expect(await snapshot()).toEqual(before);
    expect(await audit()).toEqual([]);
  });

  it.each(['', ' \t\n ', 'x'.repeat(4001)])('refuses blank or oversized evidence (case %#)', async value => {
    const before = await snapshot();
    await db.exec('savepoint bad_evidence');
    await expect(release([key, stamp, '42', 1, value])).rejects.toThrow(/Cannot release.*evidence/);
    await db.exec('rollback to bad_evidence');
    expect(await snapshot()).toEqual(before);
    expect(await audit()).toEqual([]);
  });

  // Exercise the function independently of the queue constraint that also rejects these combinations.
  it.each([
    "kind='release'",
    `hold=hold || '{"schemaVersion":3}'`,
    `hold=hold || '{"holdType":"other"}'`,
  ])('refuses inconsistent metadata (%s)', async change => {
    await db.exec(`alter table curated_verification_queue drop constraint curated_verification_queue_hold_check;
      update curated_verification_queue set ${change}; savepoint invalid_hold`);
    const before = await snapshot();
    await expect(release()).rejects.toThrow(/Cannot release/);
    await db.exec('rollback to invalid_hold');
    expect(await snapshot()).toEqual(before);
    expect(await audit()).toEqual([]);
  });

  it.each(['anon', 'authenticated'])('denies execution to %s', async role => {
    const before = await snapshot();
    await db.exec(`savepoint denied_role; set role ${role}`);
    try { await expect(release()).rejects.toThrow(/permission denied for function release_curated_infrastructure_hold/); }
    finally { await db.exec('rollback to denied_role'); }
    expect(await snapshot()).toEqual(before);
    expect(await audit()).toEqual([]);
  });
});

it('claims a shorter peer under the lock while ignoring supersession and unstarted errors', async () => {
  await ordinary(1000);
  await db.exec(`
    update qa_candidates set winget_id='VS', architecture='x64',version='2',installer_sha256='AA',enqueued_at=now()-interval '1 hour';
    insert into qa_candidates(id,status,priority,enqueued_at,next_retry_at,test_level,winget_id,architecture,version,installer_sha256)
      values ('${configId}','queued',1000,now(),now(),'psadt-package','Other','x64','2','BB');
    insert into qa_candidates(id,status,winget_id,architecture,started_at,finished_at) values
      (gen_random_uuid(),'running','VS','x64',now()-interval '2 hours',null),
      (gen_random_uuid(),'superseded','VS','x64',now()-interval '30 days',now()),
      (gen_random_uuid(),'error','VS','x64',null,now()),
      (gen_random_uuid(),'passed','VS','x86',now()-interval '1 minute',now());
    update qa_candidates set status='failed',finished_at=now() where status='running';
    insert into packaging_jobs values ('awaiting_qa',null,'vs','2','x64','aa','${ordinaryId}'),('awaiting_qa',now(),'VS','2','x64','AA',null);
  `);
  expect((await db.query('select seconds::int, jobs from qa_queue_run_hints() where id=$1',[ordinaryId])).rows).toEqual([{seconds:7200,jobs:1}]);
  expect(await claim('ordinary',configId)).toMatchObject({reason:'higher_priority_work'});
  await db.exec(`insert into packaging_jobs(status,qa_candidate_id) values ('awaiting_qa','${configId}')`);
  for (const [field, value, restore] of [['priority','999','1000'],['next_retry_at',"now()+interval '1 hour'",'now()']]) {
    await db.exec(`update qa_candidates set ${field}=${value} where id='${configId}'`);
    expect(await claim('ordinary',configId)).toMatchObject({reason:'higher_priority_work'});
    await db.exec(`update qa_candidates set ${field}=${restore} where id='${configId}'`);
  }
  await db.exec("insert into qa_installer_security_holds values('bb',null)");
  expect(await claim('ordinary',configId)).toMatchObject({reason:'higher_priority_work'});
  await db.exec('truncate qa_installer_security_holds');
  expect(await claim('ordinary',configId)).toMatchObject({row:{id:configId}});
  expect(await claim('ordinary',ordinaryId)).toMatchObject({reason:'qa_active'});
});

const vs = 'Microsoft.VisualStudio.2022.Community';
async function pair() {
  await ordinary(1000);
  await db.exec(`
    update qa_candidates set winget_id='${vs}', architecture='x64',version='2',installer_sha256='AA',enqueued_at=now()-interval '28 hours';
    insert into qa_candidates(id,status,priority,enqueued_at,next_retry_at,test_level,winget_id,architecture,version,installer_sha256)
      values ('${configId}','queued',1000,now(),now(),'psadt-package','Other','x64','2','BB');
  `);
}
async function elapsed() {
  return (await db.query<{seconds:number}>('select seconds::int from qa_queue_run_hints() where id=$1',[ordinaryId])).rows[0].seconds;
}
async function run(minutes: number, status: string, publishing?: number) {
  await db.query(`update qa_candidates set status='running',started_at=now()-make_interval(mins=>$1),
    phase=case when $2::int is null then 'installing' else 'publishing' end,
    phase_started_at=now()-make_interval(mins=>$2) where id=$3`,[minutes,publishing??null,ordinaryId]);
  await db.query("update qa_candidates set status=$1,started_at=null,finished_at=null,phase=null,phase_started_at=null where id=$2",[status,ordinaryId]);
}
it('keeps elapsed time when a running candidate requeues in place',async()=>{
  await pair(); await run(160,'queued');
  expect(await elapsed()).toBe(9600);
});
it('stops at publication and ignores a 20 day outlier',async()=>{
  await pair(); await run(600,'queued',450);
  expect(await elapsed()).toBe(9000);
  await run(28800,'queued');
  expect(await elapsed()).toBe(9000);
});
it('ignores a short error after a long run but accepts a shorter completed test',async()=>{
  await pair(); await run(150,'passed'); await run(1,'error');
  await db.exec("update qa_candidates set status='queued'");
  expect(await elapsed()).toBe(9000);
  await run(5,'failed'); await db.exec("update qa_candidates set status='queued'");
  expect(await elapsed()).toBe(300);
});
it('permits a result update when the duration write fails',async()=>{
  await pair();
  await db.exec("alter table qa_run_durations add constraint reject_duration check(false) not valid");
  try {
    await run(10,'passed');
    expect((await db.query("select status from qa_candidates where id=$1",[ordinaryId])).rows).toEqual([{status:'passed'}]);
  } finally { await db.exec('alter table qa_run_durations drop constraint reject_duration'); }
});
it('counts a linked job only for the linked installer',async()=>{
  await pair();
  await db.exec(`insert into packaging_jobs values ('awaiting_qa',null,'Other','2','x64','BB','${ordinaryId}')`);
  expect((await db.query('select jobs from qa_queue_run_hints() order by enqueued_at')).rows).toEqual([{jobs:1},{jobs:0}]);
});
it('lets Visual Studio yield after 28 hours in the queue and protects it after 12 hours deferred',async()=>{
  await pair();
  expect(await elapsed()).toBe(8040);
  expect(await claim('ordinary',configId)).toMatchObject({row:{id:configId}});
  await db.exec(`update qa_candidates set status='queued' where id='${configId}';
    update qa_candidates set deferred_since=now()-interval '12 hours' where id='${ordinaryId}' and deferred_since is not null`);
  expect(await claim('ordinary',configId)).toMatchObject({reason:'higher_priority_work'});
  expect(await claim('ordinary',ordinaryId)).toMatchObject({row:{id:ordinaryId}});
});
it('lets an older curated row go before the promoted peer',async()=>{
  await pair(); const id=await queued(`config:${configId}`);
  await db.exec("update curated_verification_queue set priority=1000,enqueued_at=now()-interval '2 hours'");
  expect(await claim('curated',id)).toMatchObject({row:{id}});
  expect((await db.query('select deferred_since is not null as deferred from qa_candidates where id=$1',[ordinaryId])).rows).toEqual([{deferred:true}]);
});

it('does not renew the deferral on another pass and clears it for a new run', async () => {
  await pair();
  await db.exec(`update qa_candidates set deferred_since=now()-interval '10 hours' where id='${ordinaryId}'`);
  expect(await claim('ordinary', configId)).toMatchObject({row:{id:configId}});
  expect((await db.query("select deferred_since=now()-interval '10 hours' as preserved from qa_candidates where id=$1",[ordinaryId])).rows).toEqual([{preserved:true}]);
  await db.exec(`update qa_candidates set status='passed' where id='${configId}'`);
  expect(await claim('ordinary',ordinaryId)).toMatchObject({row:{id:ordinaryId}});
  await run(150,'queued');
  expect((await db.query('select deferred_since from qa_queue_run_hints()')).rows).toEqual([{deferred_since:null}]);
});

it('limits migration locks to its transaction', async () => {
  expect(migrationTimeout).toEqual({lock_timeout:'5s'});
  expect((await db.query('show lock_timeout')).rows[0]).toEqual({lock_timeout:'0'});
});

async function readHints() {
  // Match the RPC transport. Raw numeric columns in PGlite are strings.
  return (await db.query<{ hint: Parameters<typeof orderByRunHints>[0][number] }>(
    'select to_jsonb(h) hint from qa_queue_run_hints() h')).rows.map(row => row.hint);
}
async function planned() {
  const hints = await readHints();
  return orderByRunHints(hints,new Date()).ordered;
}

it.each([2,3])('starts all %i clocks on the first pass under continuous short arrivals', async count => {
  await pair();
  await db.query(`insert into qa_candidates(id,status,priority,enqueued_at,next_retry_at,test_level,winget_id,architecture,version,installer_sha256)
    select gen_random_uuid(),'queued',1000,now()-make_interval(hours=>20-i),now(),'psadt-package',$1,'x64',i::text,'CC'
    from generate_series(1,$2::int-1) i`,[vs,count]);
  for (let hour=0;hour<12;hour++) {
    expect((await planned())[0]).toBe(configId);
    expect((await claim('ordinary',configId)).row?.id).toBe(configId);
    await db.exec(`update qa_candidates set status='queued',enqueued_at=now() where id='${configId}';
      update qa_candidates set deferred_since=deferred_since-interval '1 hour' where status='queued'`);
  }
  expect((await db.query("select id from qa_candidates where deferred_since=now()-interval '12 hours'")).rows).toHaveLength(count);
  for (let i=0;i<count;i++) {
    const [next] = await planned();
    expect(next).not.toBe(configId);
    expect((await claim('ordinary',configId)).reason).toBe('higher_priority_work');
    expect((await claim('ordinary',next)).row?.id).toBe(next);
    await db.query("update qa_candidates set status='passed' where id=$1",[next]);
  }
});

it('chooses a shorter long run on equal demand and still accepts a legacy FIFO claim', async () => {
  await pair();
  await db.exec("insert into qa_run_durations values ('Other','x64',4800,now())");
  expect((await planned())[0]).toBe(configId);
  expect((await claim('ordinary',configId)).row?.id).toBe(configId);
  await db.exec("update qa_candidates set status='queued'");
  expect((await claim('ordinary',ordinaryId)).row?.id).toBe(ordinaryId);
});

it('protects an overdue run behind a newly eligible older long head', async () => {
  await pair();
  await db.exec(`insert into qa_candidates(id,status,priority,enqueued_at,next_retry_at,test_level,winget_id,architecture,deferred_since)
    values(gen_random_uuid(),'queued',1000,now()-interval '20 hours',now(),'psadt-package','${vs}','x64',now()-interval '13 hours')`);
  expect((await claim('ordinary',configId)).reason).toBe('higher_priority_work');
  const [next] = await planned();
  expect(next).toBe((await db.query('select id from qa_candidates where deferred_since is not null')).rows[0].id);
  expect((await claim('ordinary',next)).row?.id).toBe(next);
});

it.each(['lease release','did not start','VirusTotal','temporary installer failure','execution'])('tracks deferral through %s', async mode => {
  await pair();
  await db.exec(`update qa_candidates set deferred_since=now()-interval '13 hours' where id='${ordinaryId}'`);
  expect((await claim('ordinary',ordinaryId)).row?.id).toBe(ordinaryId);
  if (mode === 'lease release') {
    await db.query("select release_qa_candidate_dispatch_lease('', $1, '12', now())",[ordinaryId]);
  } else if (mode === 'did not start') {
    const row = (await db.query<Parameters<typeof qaTimeoutRecoveryUpdate>[0]>(
      'select * from qa_candidates where id=$1',[ordinaryId])).rows[0];
    const recovery = qaTimeoutRecoveryUpdate(row,new Date().toISOString(),2);
    expect(recovery).not.toHaveProperty('deferred_since');
    await db.query('update qa_candidates set status=$1,dispatched_at=$2,phase=$3 where id=$4',
      [recovery.status,recovery.dispatched_at,recovery.phase,ordinaryId]);
  } else if (mode === 'VirusTotal') {
    await db.exec(`update qa_candidates set status='running',started_at=now(),github_run_id='12',phase='scanning_installer' where id='${ordinaryId}';
      select report_qa_vt_candidate_deferral('','${ordinaryId}','12',now()+interval '1 hour')`);
  } else {
    if (mode === 'execution') {
      await db.exec(`update qa_candidates set status='running',phase='preparing_package' where id='${ordinaryId}';
        update qa_candidates set phase='restoring_vm' where id='${ordinaryId}'`);
      expect((await db.query("select id from qa_candidates where deferred_since is not null")).rows).toEqual([{id:ordinaryId}]);
      await db.exec(`update qa_candidates set phase='installing' where id='${ordinaryId}';
        update qa_candidates set phase='publishing' where id='${ordinaryId}'`);
    }
    await db.query("update qa_candidates set status='queued',phase=null,dispatched_at=null,enqueued_at=now(),priority=2100 where id=$1",[ordinaryId]);
  }
  await db.query("update qa_candidates set priority=2050 where id=$1",[ordinaryId]);
  await db.query("update qa_candidates set priority=2100 where id=$1",[ordinaryId]);
  expect((await db.query("select status,deferred_since is null as cleared from qa_candidates where id=$1",[ordinaryId])).rows)
    .toEqual([{status:'queued',cleared:mode==='execution'}]);
});

it.each(['error','queued'])('only raises already long durations on %s', async status => {
  await pair();
  await db.exec('delete from qa_run_durations');
  await run(150,status);
  expect((await db.query('select seconds from qa_run_durations')).rows).toEqual([]);
  await run(60,'passed'); await run(150,status);
  expect((await db.query('select seconds::int from qa_run_durations')).rows).toEqual([{seconds:3600}]);
  await run(61,'failed'); await run(240,status); await run(241,status);
  expect((await db.query('select seconds::int from qa_run_durations')).rows).toEqual([{seconds:14400}]);
});

it('keeps a blocked long head on page one for retirement with 120 peers', async () => {
  await pair();
  await db.exec(`insert into qa_package_blocks values ('${vs}','2','x64','AA');
    insert into qa_candidates(id,status,priority,enqueued_at,next_retry_at,test_level,winget_id,architecture)
      select gen_random_uuid(),'queued',1000,now()+make_interval(secs=>i),now(),'psadt-package','short','x64' from generate_series(1,119) i`);
  expect((await planned())[0]).toBe(ordinaryId);
  await db.query("update qa_candidates set status='superseded' where id=$1",[ordinaryId]);
  expect((await claim('ordinary',configId)).row?.id).toBe(configId);
});

it('accepts the dispatcher selection across seeded random queues', async () => {
  let seed = 3132;
  const random = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
  const rejected: number[] = [];
  for (let trial = 0; trial < 60; trial++) {
    await db.exec(`delete from qa_candidates; delete from packaging_jobs; delete from curated_verification_queue;
      delete from qa_run_durations; delete from qa_package_blocks; delete from qa_retest_grants;
      update qa_pipeline_control set last_dispatch_kind='${random(2) ? 'ordinary' : 'curated'}';`);
    const rows = Array.from({length: 8}, (_, i) =>
      `('app${i}',${i < 6 ? 1000 : 500},${random(4)},${i < 2 ? 8040 : [600,4800,8040][random(3)]},${random(15)},${i})`);
    await db.exec(`with sample(app,priority,jobs,seconds,age,idx) as (values ${rows.join(',')}),
      history as (insert into qa_run_durations select app,'x64',seconds,now() from sample),
      work as (insert into qa_candidates(id,winget_id,version,architecture,installer_sha256,status,priority,enqueued_at,next_retry_at,test_level,deferred_since)
        select gen_random_uuid(),app,'1','x64',app,'queued',priority,now()-make_interval(hours=>10-idx),now(),'psadt-package',
        case when age>0 then now()-make_interval(hours=>age) end from sample returning id,winget_id)
      insert into packaging_jobs(status,qa_candidate_id)
      select 'awaiting_qa',id from work join sample on app=winget_id cross join lateral generate_series(1,jobs);
      insert into qa_package_blocks select winget_id,version,architecture,installer_sha256 from qa_candidates
        where winget_id in ('app${random(6)}','app${random(6)}');
      insert into qa_retest_grants select id,${!!random(2)} from qa_candidates where winget_id='app${random(6)}'`);
    const hints = await readHints();
    const blocked = hints.filter(h => h.blocked).map(h => h.id);
    const next = orderByRunHints(hints,new Date()).ordered.find(id => !blocked.includes(id))!;
    // The dispatcher retires package blocks on the scanned page before claiming.
    await db.query("update qa_candidates set status='superseded' where id=any($1::uuid[])",[blocked]);
    if (random(3)) {
      const id = await queued(`config:${configId}`);
      await db.exec(`update curated_verification_queue set priority=1000,enqueued_at=now()-make_interval(mins=>${random(720)})`);
      const result = await claim('curated',id);
      if (result.row) continue;
      expect(result).toMatchObject({reason:'higher_priority_work',queue:'ordinary'});
    }
    if ((await claim('ordinary',next)).row?.id !== next) rejected.push(trial);
  }
  expect(rejected).toEqual([]);
},30000);

it('backfills the last bounded result and restricts duration access to the service',async()=>{
  expect((await db.query(`select seconds::int,relrowsecurity,
    has_table_privilege('service_role','qa_run_durations','select') as service,
    has_table_privilege('authenticated','qa_run_durations','select') as signed_in,
    has_table_privilege('anon','qa_run_durations','select') as anon
    from qa_run_durations,pg_class where oid='qa_run_durations'::regclass and winget_id='Seed'`)).rows)
    .toEqual([{seconds:7200,relrowsecurity:true,service:true,signed_in:false,anon:false}]);
});

describe('bounded curated turns', () => {
  beforeEach(async () => {
    await db.exec("update qa_pipeline_control set last_curated_dispatch_at=now()-interval '7 hours'");
  });
  const ageQueue = () => db.exec("update curated_verification_queue set enqueued_at=now()-interval '25 hours'");
  it('starts unknown history in cooldown and keeps the preview service-only', async () => {
    await ordinary(2050);
    const id = await queued(`config:${configId}`);
    await ageQueue();
    await db.exec('update qa_pipeline_control set last_curated_dispatch_at=default');
    expect(await claim('curated',id)).toMatchObject({queue:'ordinary'});
    expect((await db.query(`select has_function_privilege('anon','qa_curated_before(uuid)','execute') as anon,
      has_function_privilege('authenticated','qa_curated_before(uuid)','execute') as signed_in,
      has_function_privilege('service_role','qa_curated_before(uuid)','execute') as service`)).rows)
      .toEqual([{anon:false,signed_in:false,service:true}]);
    await expect(db.exec('update qa_pipeline_control set last_curated_dispatch_at=null')).rejects.toThrow(/not-null/);
  });

  it('requires strictly more than 24 hours and chooses the oldest eligible request', async () => {
    await ordinary(2050);
    const older = await queued(`config:${configId}`);
    const newer = await queued(`config:${ordinaryId}`, 'other');
    await db.exec("update curated_verification_queue set enqueued_at=now()-interval '24 hours'");
    expect(await claim('curated', older)).toMatchObject({queue:'ordinary'});
    await ageQueue();
    await db.query("update curated_verification_queue set priority=1900,enqueued_at=now()-interval '26 hours' where id=$1",[older]);
    expect((await db.query("select next_qa_curated_security_eligible()->>'id' id")).rows).toEqual([{id:older}]);
    expect((await db.query("select qa_curated_before($1)->>'id' id",[ordinaryId])).rows).toEqual([{id:older}]);
    expect(await claim('curated', newer)).toMatchObject({queue:'curated'});
    expect(await claim('ordinary', ordinaryId)).toMatchObject({queue:'curated'});
    expect(await claim('curated', older)).toMatchObject({row:{id:older}});
  });

  it('keeps the cooldown after a normal claim loses its queue timestamp and ordinary work runs', async () => {
    const id = await queued(`config:${configId}`);
    expect(await claim('curated',id)).toMatchObject({row:{id}});
    await db.exec("update curated_verification_queue set status='queued',dispatched_at=null");
    await ageQueue();
    await ordinary(2050);
    expect(await claim('ordinary',ordinaryId)).toMatchObject({row:{id:ordinaryId}});
    await db.exec("update qa_candidates set status='queued'");
    expect(await claim('curated',id)).toMatchObject({queue:'ordinary'});
    await db.exec("update qa_pipeline_control set last_curated_dispatch_at=now()-interval '6 hours'+interval '1 second'");
    expect((await db.query('select qa_curated_before($1) winner',[ordinaryId])).rows).toEqual([{winner:null}]);
    expect(await claim('curated',id)).toMatchObject({queue:'ordinary'});
    await db.exec("update qa_pipeline_control set last_curated_dispatch_at=now()-interval '6 hours'");
    expect(await claim('curated',id)).toMatchObject({row:{id}});
  });

  it.each([false,true])('preserves long run clocks during a turn, overdue=%s', async overdue => {
    await pair();
    await db.exec("update qa_candidates set priority=2050; insert into packaging_jobs values('awaiting_qa',null)");
    if (overdue) await db.query("update qa_candidates set deferred_since=now()-interval '12 hours' where id=$1",[ordinaryId]);
    const id = await queued(`config:${configId}`);
    await ageQueue();
    expect(await claim('curated',id)).toMatchObject({row:{id}});
    expect((await db.query("select id from qa_candidates where deferred_since=now()-interval '12 hours'")).rows)
      .toEqual(overdue ? [{id:ordinaryId}] : []);
    if (!overdue) expect((await db.query('select id from qa_candidates where deferred_since is not null')).rows).toEqual([]);
    await db.exec("update curated_verification_queue set status='queued',dispatched_at=null");
    expect(await claim('curated',id)).toMatchObject({queue:'ordinary'});
    const next = overdue ? ordinaryId : configId;
    expect(await claim('ordinary',next)).toMatchObject({row:{id:next}});
  });

  it('keeps all gates and skips held tuples and security holds even when overdue', async () => {
    await ordinary(2050);
    const held = await queued(`config:${configId}`);
    await db.query("update curated_verification_queue set status='held',hold=$1 where id=$2",[hold,held]);
    const sibling = await queued(`config:${ordinaryId}`);
    const blocked = await queued('release:blocked','other');
    await db.query('update curated_verification_queue set inputs=$1 where id=$2',[blockedInputs,blocked]);
    await db.query('insert into qa_installer_security_holds values($1,null)',[blockedHash]);
    await ageQueue();
    for (const id of [held,sibling,blocked]) expect(await claim('curated',id)).toMatchObject({queue:'ordinary'});
    const ready = await queued('release:ready','ready');
    await ageQueue();
    await db.exec('update qa_pipeline_control set paused=true');
    expect(await claim('curated',ready)).toMatchObject({reason:'maintenance_paused'});
    await db.exec("update qa_pipeline_control set paused=false; update qa_candidates set status='running'");
    expect(await claim('curated',ready)).toMatchObject({reason:'qa_active'});
    await db.exec("update qa_candidates set status='queued'");
    expect(await claim('curated',ready)).toMatchObject({row:{id:ready}});
  });
});
