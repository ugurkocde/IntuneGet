import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

it('keeps the deployer group table to the service role and one row per tenant', async () => {
  const db = new PGlite();
  await db.exec('create role anon; create role authenticated; create role service_role bypassrls;');
  const migration = readFileSync('supabase/migrations/20270102120000_tenant_deployer_groups.sql', 'utf8');
  await db.exec(migration);
  await db.exec(migration);

  const insert = (tenant: string) => db.query(
    `insert into public.tenant_deployer_groups (tenant_id, group_id, group_name, updated_by_user_id)
     values ($1, 'cccccccc-0000-4000-8000-00000000000c', 'Deployers', 'user')`, [tenant]);
  await db.exec('set role service_role');
  await insert('tenant-a');
  await expect(insert('tenant-a')).rejects.toThrow(/duplicate key/);
  await expect(insert('TENANT-A')).rejects.toThrow(/check constraint/);
  for (const role of ['anon', 'authenticated']) {
    await db.exec(`reset role; set role ${role}`);
    await expect(db.query('select * from public.tenant_deployer_groups')).rejects.toThrow(/permission denied/);
    await expect(insert(`tenant-${role}`)).rejects.toThrow(/permission denied/);
  }
  await db.close();
});
