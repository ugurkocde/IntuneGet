import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
const migration = '20261113201947_qa_curated_customer_fairness.sql';

export async function createFairnessDatabase() {
  let migrationTimeout: unknown;
  const db = new PGlite();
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
    await db.exec(await readFile(new URL(`../../../supabase/migrations/${name}`, import.meta.url),'utf8'));
  const security = await readFile(new URL('../../../supabase/migrations/20261012153307_qa_installer_security_holds.sql', import.meta.url), 'utf8');
  await db.exec(security.slice(security.indexOf('create function public.lock_qa_installer_security'),
    security.indexOf('create function public.next_qa_curated_security_eligible')));
  await db.exec(`create function next_qa_curated_security_eligible() returns jsonb language sql as $$select to_jsonb(q) from curated_verification_queue q where status='queued' and not qa_curated_installer_security_held(inputs) order by priority desc,enqueued_at,id limit 1$$;`);
  if (process.env.QA_FAIRNESS_BASELINE !== '1') await db.exec(await readFile(new URL(`../../../supabase/migrations/${migration}`,import.meta.url),'utf8'));
  else await db.exec('alter table qa_pipeline_control add column last_dispatch_kind text');
  if (process.env.QA_FAIRNESS_BASELINE !== '1') {
    await db.exec(`insert into qa_candidates(id,status,winget_id,architecture,started_at,finished_at) values
      (gen_random_uuid(),'passed','Seed','x64',now()-interval '6 hours',now()-interval '5 hours'),
      (gen_random_uuid(),'failed','Seed','x64',now()-interval '4 hours',now()-interval '2 hours'),
      (gen_random_uuid(),'passed','Seed','x64',now()-interval '20 days',now()),
      (gen_random_uuid(),'error','Seed','x64',now()-interval '1 minute',now())`);
    for (const name of ['20261113053000_qa_dispatch_lease_release.sql','20261212213747_qa_vt_candidate_deferral.sql'])
      await db.exec(await readFile(new URL(`../../../supabase/migrations/${name}`,import.meta.url),'utf8'));
    await db.exec('begin');
    await db.exec(await readFile(new URL('../../../supabase/migrations/20261231140000_qa_long_run_order.sql',import.meta.url),'utf8'));
    await db.exec(await readFile(new URL('../../../supabase/migrations/20261231160000_qa_curated_turn.sql',import.meta.url),'utf8'));
    migrationTimeout = (await db.query('show lock_timeout')).rows[0];
    await db.exec('commit');
  }
  return { db, migrationTimeout };
}
