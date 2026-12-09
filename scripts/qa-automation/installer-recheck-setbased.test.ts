import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

// Regression for the 2026-12-07 outage: the daily held-installer claim ran a
// correlated awaiting-demand probe per hold, hit the statement timeout (HTTP
// 500) on every QA run, and no hold was rechecked for two days.
const active = '11111111-1111-4111-8111-111111111111';
const held = '22222222-2222-4222-8222-222222222222';
const hash = 'a'.repeat(64);
const read = (name: string) => fs.readFileSync(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8');

async function fixture() {
  const pg = new PGlite();
  await pg.exec(`create table qa_candidates(id uuid primary key,installer_sha256 text,test_level text,status text,priority integer,next_retry_at timestamptz);
    create table packaging_jobs(id uuid default gen_random_uuid(),installer_sha256 text,qa_candidate_id uuid,status text,archived_at timestamptz);
    create table qa_vt_requests(sha256 text,operation text,reserved_at timestamptz);
    create table qa_installer_security_holds(sha256 text primary key,malicious_verdicts integer,first_held_at timestamptz,verdict_at timestamptz,next_check_at timestamptz,checked_at timestamptz,released_at timestamptz,recheck_lease uuid,recheck_lease_expires_at timestamptz);
    create function authenticate_qa_installer_recheck(text) returns void language plpgsql as $$begin if $1 <> 'fixture' then raise exception 'auth';end if;end$$;
    insert into qa_candidates values('${active}',repeat('b',64),'psadt-package','running',1,now()),('${held}','${hash}','psadt-package','error',1,now());
    insert into qa_installer_security_holds values('${hash}',1,now()-interval '1 day',now()-interval '1 day',now()-interval '1 hour',now()-interval '2 days',null,null,null);`);
  const base = read('20261012153307_qa_installer_security_holds.sql');
  const start = base.indexOf('create function public.claim_qa_installer_security_rechecks(');
  const end = base.indexOf('revoke all on function public.claim_qa_installer_security_rechecks', start);
  await pg.exec(base.slice(start, end));
  await pg.exec(read('20261022132553_qa_installer_recheck_customer_cadence.sql'));
  // QA_RECHECK_SETBASED_BASELINE=1 skips the fix to prove the guard fails before it.
  if (!process.env.QA_RECHECK_SETBASED_BASELINE) await pg.exec(read('20261209220000_qa_installer_recheck_setbased_demand.sql'));
  return pg;
}

const claim = async (pg: PGlite) =>
  (await pg.query<{ r: { sha256: string }[] }>('select claim_qa_installer_security_rechecks($1,$2,5) r', ['fixture', active])).rows[0].r;

it('does not probe packaging_jobs once per held hash', async () => {
  const pg = await fixture();
  try {
    const src = (await pg.query<{ s: string }>("select prosrc s from pg_proc where proname='claim_qa_installer_security_rechecks'")).rows[0].s;
    expect(src).not.toMatch(/exists\s*\(\s*select\s+1\s+from\s+public\.packaging_jobs/i);
    expect(src).toMatch(/h\.sha256\s+in\s*\(/i);
  } finally { await pg.close(); }
}, 30000);

it('keeps a held hash with direct awaiting demand on daily cadence, case-insensitively', async () => {
  const pg = await fixture();
  try {
    expect(await claim(pg)).toEqual([]);
    await pg.query("insert into packaging_jobs(installer_sha256,status) values($1,'awaiting_qa')", [hash.toUpperCase()]);
    expect((await claim(pg)).map(x => x.sha256)).toEqual([hash]);
  } finally { await pg.close(); }
}, 30000);

it('keeps a held hash whose awaiting job is linked only through its candidate', async () => {
  const pg = await fixture();
  try {
    await pg.query("insert into packaging_jobs(installer_sha256,qa_candidate_id,status) values(null,$1,'awaiting_qa')", [held]);
    expect((await claim(pg)).map(x => x.sha256)).toEqual([hash]);
  } finally { await pg.close(); }
}, 30000);

it('ignores archived and non-awaiting jobs and still honors the weekly floor', async () => {
  const pg = await fixture();
  try {
    await pg.query("insert into packaging_jobs(installer_sha256,status,archived_at) values($1,'awaiting_qa',now())", [hash]);
    await pg.query("insert into packaging_jobs(installer_sha256,status) values($1,'completed')", [hash]);
    expect(await claim(pg)).toEqual([]);
    await pg.exec(`update qa_installer_security_holds set first_held_at=now()-interval '8 days'`);
    expect((await claim(pg)).map(x => x.sha256)).toEqual([hash]);
  } finally { await pg.close(); }
}, 30000);
