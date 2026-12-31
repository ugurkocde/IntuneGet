import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

let db: PGlite;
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
      winget_id text,version text,architecture text,installer_sha256 text);
    create table qa_live_sessions(github_run_id bigint,github_run_attempt int);
    grant select on qa_live_sessions to service_role;
    create table curated_qa_runs(github_run_id text,github_run_attempt int,kind text,config_verification_id uuid,app_id text,tested_version text,candidate_id text,outcome text,package_profile_sha256 text,packager_commit text);
    create table curated_config_verifications(id uuid primary key,status text,github_run_id text,verified_at timestamptz,failure_detail text);
    create table catalog_file_reputation(id int);
    create table packaging_jobs(status text,archived_at timestamptz);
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
},30000);
beforeEach(async () => {
  await db.exec('truncate qa_live_sessions,curated_config_verifications,curated_verification_queue,qa_candidates,curated_qa_runs,qa_pipeline_control,packaging_jobs,qa_installer_security_holds,qa_package_blocks,qa_retest_grants');
  await db.query("insert into qa_pipeline_control(id,paused,required_packager_commit,scheduler_packager_commit,scheduler_seen_at,last_dispatch_kind)values('global',false,$1,$1,now(),'curated')",[pin]);
});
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
    await db.exec(await readFile(new URL('../../supabase/migrations/20261231150000_release_curated_infrastructure_hold.sql', import.meta.url), 'utf8'));
  });
  const key = `config:${configId}`;
  const stamp = '2026-12-19T12:00:00.123456Z';
  const release = (args: (string | number | null)[] = [key, stamp, '42', 1]) =>
    db.query('select release_curated_infrastructure_hold($1,$2,$3,$4)', args);
  const snapshot = async () => (await db.query<{ row: { id: string; updated_at: string } }>(
    'select to_jsonb(q) as row from curated_verification_queue q where verification_key=$1', [key])).rows;
  const next = async () => (await db.query<{ id: string | null }>("select next_qa_curated_security_eligible()->>'id' as id")).rows[0].id;

  beforeEach(async () => {
    await queued(key);
    await db.query(`update curated_verification_queue set status='held', hold=$1, github_run_id='42',
      enqueued_at=$2::timestamptz - interval '1 day', dispatched_at=$2, finished_at=$2, updated_at=$2`, [hold, stamp]);
    await db.query("insert into curated_config_verifications(id,status,failure_detail) values($1,'requested','no evidence')", [configId]);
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
    await expect(release()).rejects.toThrow(/Cannot release/);
    expect(await snapshot()).toEqual(before);
  });

  it.each([
    ['key', [null, stamp, '42', 1]],
    ['timestamp', [key, null, '42', 1]],
    ['run id', [key, stamp, null, 1]],
    ['attempt', [key, stamp, '42', null]],
  ] as const)('refuses a null %s without changing the queue', async (_, args) => {
    const before = await snapshot();
    await expect(release([...args])).rejects.toThrow(/Cannot release/);
    expect(await snapshot()).toEqual(before);
  });

  // Exercise the function independently of the queue constraint that also rejects these combinations.
  it.each([
    "kind='release'",
    `hold=hold || '{"holdType":"other"}'`,
  ])('refuses inconsistent metadata (%s)', async change => {
    await db.exec('begin');
    try {
      await db.exec(`alter table curated_verification_queue drop constraint curated_verification_queue_hold_check;
        update curated_verification_queue set ${change}; savepoint invalid_hold`);
      const before = await snapshot();
      await expect(release()).rejects.toThrow(/Cannot release/);
      await db.exec('rollback to invalid_hold');
      expect(await snapshot()).toEqual(before);
    } finally { await db.exec('rollback'); }
  });

  it.each(['anon', 'authenticated'])('denies execution to %s', async role => {
    const before = await snapshot();
    await db.exec(`set role ${role}`);
    try { await expect(release()).rejects.toThrow(/permission denied for function release_curated_infrastructure_hold/); }
    finally { await db.exec('reset role'); }
    expect(await snapshot()).toEqual(before);
  });
});
