import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vitest';

it('queues same-tenant dependency rewires for hosted deployments with service-role access', async () => {
  const pg = new PGlite();
  try {
    await pg.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE ROLE service_role BYPASSRLS;
      CREATE TABLE public.packaging_jobs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        status text NOT NULL,
        tenant_id text,
        intune_app_id text,
        is_auto_update boolean NOT NULL DEFAULT false,
        package_config jsonb
      );
      GRANT SELECT, INSERT, UPDATE ON public.packaging_jobs TO service_role;
    `);
    await pg.exec(readFileSync('supabase/migrations/20261223170000_app_dependency_rewires.sql', 'utf8'));
    await pg.exec(`
      SET ROLE service_role;
      INSERT INTO public.packaging_jobs (status, tenant_id, intune_app_id, package_config)
      VALUES
        ('deployed', 'tenant', 'parent', '{"relationships": ["legacy", {"relationshipType": "dependency", "targetId": "SOURCE"}]}'),
        ('deployed', 'other-tenant', 'foreign-parent', '{"relationships": [{"relationshipType": "dependency", "targetId": "source"}]}'),
        ('deployed', 'tenant', 'superseding-app', '{"relationships": [{"relationshipType": "supersedence", "targetId": "source"}]}'),
        ('deployed', 'tenant', 'legacy-app', '{"relationships": null}'),
        ('failed', 'tenant', 'failed-parent', '{"relationships": [{"relationshipType": "dependency", "targetId": "source"}]}');
      INSERT INTO public.packaging_jobs (id, status, tenant_id, intune_app_id, is_auto_update, package_config)
      VALUES ('11111111-1111-4111-8111-111111111111', 'uploading', 'tenant', 'replacement', true, '{"sourceIntuneAppId": "source"}');
      UPDATE public.packaging_jobs SET status = 'deployed' WHERE intune_app_id = 'replacement';
      UPDATE public.packaging_jobs SET status = 'deployed' WHERE intune_app_id = 'replacement';
    `);
    expect((await pg.query('SELECT replacement_job_id, parent_app_id, attempts FROM public.app_dependency_rewires')).rows)
      .toEqual([{ replacement_job_id: '11111111-1111-4111-8111-111111111111', parent_app_id: 'parent', attempts: 0 }]);
    await pg.exec('SET ROLE authenticated;');
    await expect(pg.query('SELECT * FROM public.app_dependency_rewires')).rejects.toMatchObject({ code: '42501' });
  } finally {
    await pg.close();
  }
}, 30_000);
