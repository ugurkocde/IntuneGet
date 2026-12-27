import { expect, it } from 'vitest';
import { resolveUpdateInstallerScopes } from '@/lib/auto-update/installer-scope';
import type { VersionInstallerInfo } from '@/lib/catalog/types';
import { buildQaPackageIdentity } from '@/lib/qa/package-profile';
import { buildQaCatalogTestConfig } from '@/lib/qa/test-config';
import { historicalFixture } from './installer-security-fixture';

const cases = [
  { id: 'AppiumDevelopers.AppiumInspector', label: 'machine', run: 'user', arch: 'x64' },
  { id: 'Logitech.Presentation', label: 'user', run: 'machine', arch: 'x86' },
  { id: 'Example.Same', label: 'user', run: 'user', arch: 'x64' },
  { id: 'Example.Unspecified', label: null, run: 'machine', arch: 'x64' },
];
const hash = 'A'.repeat(64);

it.each(cases)('keeps publisher metadata out of the execution profile for $id', ({ id, label, run, arch }) => {
  const config = buildQaCatalogTestConfig({
    app: { wingetId: id, name: id, publisher: 'Vendor', version: '2' },
    manifest: { Scope: label && 'machine' },
    installer: { Architecture: arch, InstallerType: 'exe', Scope: label === 'user' ? label : undefined,
      InstallerUrl: 'https://example.test/setup.exe', InstallerSha256: hash },
  });
  const { sourceInstallerScope, ...legacy } = config;
  const tuple = { wingetId: id, version: '2', architecture: arch, installerSha256: hash };
  const before = buildQaPackageIdentity({ ...legacy, ...tuple, installScope: run });
  const after = buildQaPackageIdentity({ ...config, ...tuple, installScope: config.scope });
  expect(after.canonicalJson).toBe(before.canonicalJson);
  expect(after.packageProfileSha256).toBe(before.packageProfileSha256);
  expect(config.scope).toBe(run);
  expect(sourceInstallerScope).toBe(label);
});

it('applies the unchanged migration to the repository reporter', async () => {
  const { pg, read } = await historicalFixture({ replayReporter: true });
  try {
    const result = await pg.query(`select md5(prosrc) as digest from pg_proc
      where oid = 'public.report_qa_candidate_result(text,uuid,text,text)'::regprocedure`);
    expect(result.rows).toEqual([{ digest: 'ba497cf9f8d65cf8ec3a9bf21359e65c' }]);
    await pg.exec(read('../../supabase/migrations/20261227120000_qa_publisher_scope.sql'));
  } finally {
    await pg.close();
  }
}, 30000);

it('promotes both publisher labels and preserves queued candidates and reporter permissions', async () => {
  const { pg, read } = await historicalFixture();
  try {
    await pg.exec(`
      alter table curated_apps alter column id add generated always as identity;
      alter table version_history alter column id add generated always as identity;
      create unique index on version_history(winget_id,version);
      create view qa_results as select winget_id, 'Passed' as outcome, test_level, version as tested_version,
        architecture, installer_sha256, package_profile_sha256 from qa_candidates;
      revoke all on function report_qa_candidate_result(text,uuid,text,text) from public;
      grant execute on function report_qa_candidate_result(text,uuid,text,text) to anon;
    `);
    const attributes = async () => (await pg.query(`select prosecdef, proconfig, proacl::text
      from pg_proc where proname='report_qa_candidate_result'`)).rows;
    const before = await attributes();
    // The historical fixture uses a local credential in place of the production digest.
    const migration = read('../../supabase/migrations/20261227120000_qa_publisher_scope.sql');
    await pg.exec(migration.replace('ba497cf9f8d65cf8ec3a9bf21359e65c', '3bda0a1954e862da3f0cc7554edd53b3'));
    expect(await attributes()).toEqual(before);
    for (const { id, label, run, arch } of [...cases, { id: 'Example.Legacy', label: undefined, run: 'user', arch: 'x64' }]) {
      const silentArgs = id.startsWith('Appium') ? '/qn' : '/S';
      const config = { profileKind: 'catalog-default', scope: run, sourceInstallerScope: label, silentArgs };
      await pg.query("insert into curated_apps(winget_id,latest_version) values ($1,'1')", [id]);
      const candidate = await pg.query<{ id: string }>(`insert into qa_candidates(winget_id,version,architecture,
        installer_url,installer_sha256,installer_type,test_level,package_profile_sha256,test_config,
        catalog_version_at_enqueue,status) values ($1,'2',$2,'https://example.test/setup',$3,$4,
        'psadt-package',$5,$6,'1','running') returning id`,
        [id, arch, hash, silentArgs === '/qn' ? 'msi' : 'exe', 'B'.repeat(64), JSON.stringify(config)]);
      await pg.query("select report_qa_candidate_result('local-fixture-only',$1,'passed',null)", [candidate.rows[0].id]);
      const row = (await pg.query<VersionInstallerInfo>('select * from version_history where winget_id=$1', [id])).rows[0];
      const expected = label === undefined ? run : label;
      expect(row.installer_scope, id).toBe(expected);
      expect(row.installers).toMatchObject([{ InstallerSwitches: { Silent: silentArgs } }]);
      const resolved = resolveUpdateInstallerScopes(id, row, arch, run);
      expect(resolved.selected).toBeTruthy();
      expect(resolved.selected?.Scope).toBe(expected ?? undefined);
      expect(resolved.scopeMismatch).toBe(false);
      expect(resolved.rowSilentArgs).toBe(silentArgs);
      if (label === 'machine' && run === 'user') {
        const synced = { ...row, silent_args: silentArgs + ' ALLUSERS=1' };
        expect(resolveUpdateInstallerScopes(id, synced, arch, run).rowSilentArgs).toBe(silentArgs);
      }
      if (label && label !== run) expect(resolved.runScope).toBe(run);
    }
  } finally {
    await pg.close();
  }
}, 30000);
