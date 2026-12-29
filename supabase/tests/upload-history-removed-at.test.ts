import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

const migration = (name: string) =>
  readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8');

it('adds a nullable removal timestamp without changing upload history or access', async () => {
  const pg = new PGlite();
  try {
    await pg.exec('create role service_role');
    await pg.exec(migration('001_packaging_jobs'));
    await pg.exec(`
      grant select, insert on public.upload_history to service_role;
      insert into public.upload_history (user_id, winget_id, version, display_name, intune_app_id)
      values ('one', 'Example.App', '1', 'Example', 'a'),
             ('two', 'Example.App', '2', 'Example', 'b');
    `);

    const history = async () => (await pg.query('select * from public.upload_history order by user_id')).rows;
    const access = async () => (await pg.query(`
      select relrowsecurity, relforcerowsecurity, relacl::text,
        (select jsonb_agg(p order by polname) from pg_policy p where polrelid = c.oid) as policies,
        (select jsonb_agg(t order by tgname) from pg_trigger t where tgrelid = c.oid) as triggers,
        (select jsonb_agg(attacl order by attname) from pg_attribute
          where attrelid = c.oid and attacl is not null) as column_grants
      from pg_class c where c.oid = 'public.upload_history'::regclass
    `)).rows;
    const before = await history();
    const permissions = await access();
    await expect(pg.query('select removed_at from public.upload_history')).rejects.toMatchObject({ code: '42703' });

    const sql = migration('20261229120000_upload_history_removed_at');
    await pg.exec(sql);
    expect((await pg.query(`
      select data_type, is_nullable, column_default from information_schema.columns
      where table_schema = 'public' and table_name = 'upload_history' and column_name = 'removed_at'
    `)).rows).toEqual([{ data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null }]);
    expect(await history()).toEqual(before.map(row => ({ ...row, removed_at: null })));
    expect(await access()).toEqual(permissions);

    await pg.exec("update public.upload_history set removed_at = now() where user_id = 'one'");
    const marked = await history();
    await pg.exec(sql);
    expect(await history()).toEqual(marked);
    expect(await access()).toEqual(permissions);
  } finally {
    await pg.close();
  }
});
