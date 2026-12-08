import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

describe('security hold skip audit migration', () => {
  let db: PGlite;
  const jobId = '11111111-1111-4111-8111-111111111111';

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      alter default privileges in schema public grant all on tables to public, anon, authenticated, service_role;
      create table packaging_jobs (id uuid primary key);
      insert into packaging_jobs values ('${jobId}');
    `);
    await db.exec(readFileSync('supabase/migrations/20261204220000_qa_security_hold_skips.sql', 'utf8'));
    await db.exec(`
      set role service_role;
      insert into qa_security_hold_skips (job_id, tenant_id, winget_id, version, installer_sha256, actor_user_id)
      values ('${jobId}', 'tenant', 'Example.App', '1', repeat('a', 64), 'operator');
      reset role;
    `);
  });
  afterAll(async () => { await db?.close(); });

  it('retains the audit record after job cleanup', async () => {
    await db.exec('delete from packaging_jobs');
    expect((await db.query('select job_id from qa_security_hold_skips')).rows).toEqual([{ job_id: jobId }]);
  });

  it('enables RLS and limits service privileges to reads and inserts', async () => {
    const { rows } = await db.query(`select grantee, privilege_type from information_schema.table_privileges
      where table_schema = 'public' and table_name = 'qa_security_hold_skips'
        and grantee in ('PUBLIC', 'anon', 'authenticated', 'service_role') order by privilege_type`);
    expect(rows).toEqual([
      { grantee: 'service_role', privilege_type: 'INSERT' },
      { grantee: 'service_role', privilege_type: 'SELECT' },
    ]);
    expect((await db.query("select relrowsecurity from pg_class where oid = 'public.qa_security_hold_skips'::regclass")).rows)
      .toEqual([{ relrowsecurity: true }]);
  });

  it.each([
    "update qa_security_hold_skips set actor_user_id = 'other'",
    'delete from qa_security_hold_skips',
    'truncate qa_security_hold_skips',
  ])('rejects owner mutation: %s', async sql => {
    await expect(db.exec(sql)).rejects.toThrow('Security hold skip audit records are immutable');
  });
});
