import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const migration = (name: string) => readFileSync(new URL(`../../supabase/migrations/${name}.sql`, import.meta.url), 'utf8');
let db: PGlite;
const candidate = {
  winget_id: 'Example.App', version: '1', architecture: 'x64',
  installer_url: 'https://example.test/setup.exe', installer_sha256: 'A'.repeat(64),
  installer_type: 'nullsoft', installer_file_name: 'setup.exe',
  package_profile_sha256: 'B'.repeat(64), test_level: 'psadt-package',
  status: 'queued', priority: 1000, demand_source: 'customer', test_config: { marker: 'original' },
};
const insert = async (row: typeof candidate & { finished_at?: string; failure_summary?: string } = candidate) => {
  const result = await db.query<{ result: { outcome: string; candidate: { id: string; status: string; priority: number } } }>(
    'select insert_qa_candidate_if_absent($1::jsonb) result', [JSON.stringify(row)]);
  const outcome = result.rows[0].result;
  return { ...outcome, rows: outcome.outcome === 'inserted' ? [outcome.candidate] : [] };
};
const superseded = async (profile: string, priority: number, finished_at: string) => (await insert({
  ...candidate, package_profile_sha256: profile.repeat(64), status: 'superseded',
  priority, finished_at, failure_summary: 'Superseded before dispatch: wrong-toolchain.',
})).candidate;

const attachRepair = async (id: string, status = 'pending') => (await db.query<{ id: string }>(`
  insert into qa_repair_requests (candidate_id, winget_id, version, architecture, status, failure_class)
  select id, winget_id, version, architecture, $2, 'app_lifecycle' from qa_candidates where id = $1
  returning id`, [id, status])).rows[0].id;

const installDiagnosticSchema = async () => {
  // Supply the tables used by the real adoption and grant functions in isolation.
  await db.exec(`
    create schema extensions;
    create extension pgcrypto with schema extensions;
    alter table qa_candidates add column phase text, add column recovery_attempts int,
      add column dispatched_at timestamptz, add column started_at timestamptz,
      add column github_run_id text, add column github_run_url text,
      add column phase_started_at timestamptz, add column phase_updated_at timestamptz,
      add column next_retry_at timestamptz;
    create table qa_pipeline_control(id text, paused boolean, required_packager_commit text,
      scheduler_packager_commit text, scheduler_seen_at timestamptz);
    create table qa_package_blocks(winget_id text, version text, architecture text,
      installer_sha256 text, block_code text);
    create table package_eligibility_blocks(winget_id text);
    create table curated_excluded_apps(winget_id text);
    create table qa_package_results(installer_sha256 text, package_profile_sha256 text,
      virustotal_malicious int, virustotal_suspicious int);
    create table packaging_jobs(qa_candidate_id uuid, status text, winget_id text, version text,
      architecture text, installer_sha256 text);
    create table qa_installer_security_holds(sha256 text, released_at timestamptz);
    create table catalog_file_reputation(sha256 text, status text, malicious int, suspicious int);
  `);
  await db.exec(migration('20261011075101_qa_guarded_diagnostic_retests').split('do $migration$')[0]);
  await db.exec(migration('20261012225940_qa_deployment_profile_adoption'));
};

const prepareAdoptedDiagnostic = async () => {
  await db.exec(`
    insert into qa_pipeline_control values ('global', false, 'current', 'current', now());
    insert into qa_package_blocks values ('Example.App', '1', 'x64', repeat('A', 64), 'failed_managed_lifecycle');
  `);
  const original = await superseded('B', 1000, '2026-12-17');
  const repairId = await attachRepair(original.id);
  const canonical = JSON.stringify({ toolchain: { packagerCommit: 'current' } });
  const [{ hash }] = (await db.query<{ hash: string }>(
    "select upper(encode(extensions.digest($1::text, 'sha256'), 'hex')) hash", [canonical],
  )).rows;
  const config = { marker: 'diagnostic', profileKind: 'catalog-default', scope: 'machine' };
  await db.query('update qa_candidates set test_config = $2 where id = $1', [original.id, config]);
  const diagnosticConfig = { ...config, packageProfileCanonicalJson: canonical, packageProfileSha256: hash };
  const diagnostic = (await insert({
    ...candidate, package_profile_sha256: hash, status: 'superseded', priority: 10,
    demand_source: 'operator', finished_at: '2026-12-18', failure_summary: 'Awaiting diagnostic retest grant',
    test_config: diagnosticConfig,
  })).candidate;
  await db.query('select adopt_qa_repair_current_candidate($1, $2)', [repairId, diagnostic.id]);
  return { diagnostic, repairId };
};

describe('conflict-free QA candidate insertion', () => {
  beforeAll(async () => {
    db = new PGlite({ extensions: { pgcrypto } });
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create table curated_apps(winget_id text primary key);
      insert into curated_apps values ('Example.App'),('example.app'),('Other.App');
      create table qa_candidates(
        id uuid primary key default gen_random_uuid(),
        winget_id text not null references curated_apps(winget_id), definition_path text,
        version text not null, architecture text not null,
        installer_url text not null, installer_sha256 text not null check(installer_sha256 ~ '^[A-F0-9]{64}$'),
        installer_type text not null, installer_file_name text not null,
        test_level text not null, package_profile_sha256 text not null,
        test_config jsonb not null default '{}', catalog_version_at_enqueue text,
        status text not null, priority integer not null default 0, demand_source text not null default 'catalog',
        failure_summary text, finished_at timestamptz, updated_at timestamptz not null default now(),
        attempts integer not null default 0, enqueued_at timestamptz not null default now()
      );
      create unique index qa_candidates_exact_package_key on qa_candidates
        (winget_id,version,architecture,installer_sha256,package_profile_sha256) where package_profile_sha256 is not null;
      create unique index qa_candidates_one_active_payload_idx on qa_candidates
        (lower(winget_id),version,lower(architecture),upper(installer_sha256))
        where test_level='psadt-package' and status in ('queued','dispatched','running');
      create unique index qa_candidates_single_active_idx on qa_candidates ((true)) where status in ('dispatched','running');
    `);
    await db.exec(migration('20261007224438_qa_candidate_conflict_free_insert'));
    const repairsMigration = migration('20261006094500_qa_repair_requests_without_global_pause');
    await db.exec(repairsMigration.split('create or replace function')[0]);
    await db.exec(migration('20261110051729_qa_corrected_profile_repair').split('do $migration$')[0]);
    await installDiagnosticSchema();
    await db.exec(migration('20261220170300_qa_superseded_candidate_repair_handoff'));
  });
  beforeEach(async () => {
    await db.exec(`
      reset role;
      drop index if exists unexpected_filename_key;
      truncate qa_candidates, qa_repair_requests, qa_repair_profile_corrections, qa_retest_grants,
        qa_pipeline_control, qa_package_blocks, package_eligibility_blocks, curated_excluded_apps,
        qa_package_results, packaging_jobs, qa_installer_security_holds, catalog_file_reputation;
    `);
  });
  afterAll(async () => { await db?.close(); });

  it.each(['queued', 'running', 'passed', 'failed', 'error', 'superseded'])('reuses exact %s without overwriting evidence or attempts', async status => {
    await insert();
    await db.query('update qa_candidates set status=$1,attempts=3,failure_summary=$2', [status, 'retained']);
    const before = (await db.query('select * from qa_candidates')).rows;
    expect((await insert({ ...candidate, priority: 2000, test_config: { marker: 'replacement' } })).rows).toEqual([]);
    expect((await db.query('select * from qa_candidates')).rows).toEqual(before);
  });

  it('arbitrates competing exact inserts into one row', async () => {
    const results = await Promise.all([insert(), insert(), insert()]);
    expect(results.map(result => result.rows.length).sort()).toEqual([0, 0, 1]);
    expect((await db.query('select count(*)::int n from qa_candidates')).rows).toEqual([{ n: 1 }]);
  });

  it('ignores a normalized active payload conflict across different profiles', async () => {
    await insert();
    const result = await insert({ ...candidate, winget_id: 'example.app', package_profile_sha256: 'C'.repeat(64) });
    expect(result.outcome).toBe('active_conflict');
    expect(result.candidate.status).toBe('queued');
    expect(result.rows).toEqual([]);
    expect((await db.query('select count(*)::int n from qa_candidates')).rows).toEqual([{ n: 1 }]);
  });

  it('allows a new version and a new profile after the prior lifecycle ended', async () => {
    await insert();
    expect((await insert({ ...candidate, version: '2' })).rows).toHaveLength(1);
    await db.exec("update qa_candidates set status='passed'");
    expect((await insert({ ...candidate, package_profile_sha256: 'C'.repeat(64) })).rows).toHaveLength(1);
  });

  it.each([
    ['insert', 'pending', 1, 2000],
    ['insert', 'in_progress', 3000, 3000],
    ['reactivate', 'requeued', 1, 2000],
  ] as const)('hands off the exact superseded tuple on %s with a %s repair', async (mode, openStatus, priority, expectedPriority) => {
    const replacement = { ...candidate, package_profile_sha256: 'C'.repeat(64), priority };
    const old = [
      { profile: 'B', status: openStatus, priority: 2000, finishedAt: '2026-12-19' },
      { profile: 'D', status: 'blocked', priority: 4000, finishedAt: '2026-12-18' },
      { profile: 'E', status: 'resolved', priority: 4000, finishedAt: '2026-12-18' },
      { profile: '1', status: 'pending', priority: 4000, finishedAt: '2026-12-17' },
      { profile: 'F', status: 'pending', priority: 4000, finishedAt: '2026-12-20', version: '2' },
      { profile: 'A', status: 'requeued', priority: 4000, finishedAt: '2026-12-20', architecture: 'arm64' },
    ];
    for (const prior of old) {
      const { candidate: source } = await insert({
        ...candidate,
        package_profile_sha256: prior.profile.repeat(64),
        status: 'superseded',
        priority: prior.priority,
        finished_at: prior.finishedAt,
        failure_summary: 'Superseded before dispatch: wrong-toolchain.',
        version: prior.version ?? candidate.version,
        architecture: prior.architecture ?? candidate.architecture,
      });
      await db.query(`insert into qa_repair_requests
        (candidate_id, winget_id, version, architecture, status, failure_class, resolution, updated_at)
        select id, winget_id, version, architecture, $2, 'app_lifecycle', $3, $4
        from qa_candidates where id = $1`, [source.id, prior.status, prior.profile, '2026-12-18']);
    }

    const repairs = async () => (await db.query<{ resolution: string; updated_at: Date }>(
      'select * from qa_repair_requests order by resolution',
    )).rows;
    const before = await repairs();
    let queued;
    if (mode === 'reactivate') {
      const { candidate: dormant } = await insert({
        ...replacement, status: 'superseded', finished_at: '2026-12-20',
        failure_summary: 'Superseded before dispatch: wrong-toolchain.',
      });
      [queued] = (await db.query<{ id: string; priority: number }>(
        `update qa_candidates set status = 'queued', priority = $2, finished_at = null,
          failure_summary = null where id = $1 and status = 'superseded' returning id, priority`,
        [dormant.id, priority],
      )).rows;
    } else {
      queued = (await insert(replacement)).candidate;
    }

    const after = await repairs();
    expect.soft(queued.priority).toBe(expectedPriority);
    expect.soft(after.find(row => row.resolution === 'B')).toEqual({
      ...before.find(row => row.resolution === 'B'),
      candidate_id: queued.id,
      updated_at: expect.any(Date),
    });
    expect.soft(after.find(row => row.resolution === 'B')?.updated_at)
      .not.toEqual(before.find(row => row.resolution === 'B')?.updated_at);
    expect(after.filter(row => row.resolution !== 'B')).toEqual(before.filter(row => row.resolution !== 'B'));
  });

  it.each([
    ['pending', 2000],
    ['in_progress', 2000],
    ['requeued', 2000],
    ['blocked', 1],
    ['resolved', 1],
    ['no repair', 1],
  ] as const)('reactivates a superseded candidate with %s at priority %i', async (status, expectedPriority) => {
    const source = await superseded('B', 2000, '2026-12-18');
    const repairId = status === 'no repair' ? null : await attachRepair(source.id, status);
    const { rows } = await db.query(`
      update qa_candidates set status = 'queued', priority = 1, finished_at = null, failure_summary = null
      where id = $1 and status = 'superseded' returning id, priority
    `, [source.id]);

    expect.soft(rows).toEqual([{ id: source.id, priority: expectedPriority }]);
    if (repairId) {
      expect((await db.query('select candidate_id, status from qa_repair_requests where id = $1', [repairId])).rows)
        .toEqual([{ candidate_id: source.id, status }]);
    }
  });

  it.each(['blocked', 'resolved', 'no repair'])('ignores a newer superseded row with %s when selecting the repair priority', async status => {
    const older = await superseded('B', 2000, '2026-12-18');
    const repairId = await attachRepair(older.id);
    const newer = await superseded('D', 2100, '2026-12-19');
    if (status !== 'no repair') await attachRepair(newer.id, status);

    const replacement = (await insert({
      ...candidate, package_profile_sha256: 'C'.repeat(64), priority: 1, demand_source: 'catalog',
    })).candidate;
    expect.soft(replacement.priority).toBe(2000);
    expect((await db.query('select candidate_id from qa_repair_requests where id = $1', [repairId])).rows)
      .toEqual([{ candidate_id: replacement.id }]);
  });

  it.each(['blocked', 'resolved', 'no repair'])('keeps catalog priority when the only superseded row has %s', async status => {
    const older = await superseded('B', 2100, '2026-12-18');
    if (status !== 'no repair') await attachRepair(older.id, status);

    const replacement = (await insert({
      ...candidate, package_profile_sha256: 'C'.repeat(64), priority: 1, demand_source: 'catalog',
    })).candidate;
    expect(replacement.priority).toBe(1);
  });

  it('leaves a repair with its adopted diagnostic candidate when another profile queues', async () => {
    const { diagnostic, repairId } = await prepareAdoptedDiagnostic();
    const replacement = (await insert({
      ...candidate, package_profile_sha256: 'C'.repeat(64), priority: 1, demand_source: 'catalog',
    })).candidate;

    expect.soft(replacement.priority).toBe(1);
    expect((await db.query('select candidate_id, status from qa_repair_requests where id = $1', [repairId])).rows)
      .toEqual([{ candidate_id: diagnostic.id, status: 'pending' }]);
  });

  it.each(['pending', 'in_progress'])('keeps priority 10 and repair ownership when granting a retest for a %s repair', async status => {
    const { diagnostic, repairId } = await prepareAdoptedDiagnostic();
    await db.query('update qa_repair_requests set status = $2 where id = $1', [repairId, status]);
    const competing = await superseded('D', 2000, '2026-12-19');
    const competingRepairId = await attachRepair(competing.id);
    const [{ grant_id }] = (await db.query<{ grant_id: string }>(
      "select create_qa_retest_grant($1, now() + interval '1 hour', 'Collect lifecycle evidence') grant_id",
      [diagnostic.id],
    )).rows;

    expect.soft((await db.query('select status, priority from qa_candidates where id = $1', [diagnostic.id])).rows)
      .toEqual([{ status: 'queued', priority: 10 }]);
    expect((await db.query('select candidate_id, repair_request_id from qa_retest_grants where id = $1', [grant_id])).rows)
      .toEqual([{ candidate_id: diagnostic.id, repair_request_id: repairId }]);
    expect((await db.query('select candidate_id, status from qa_repair_requests where id = $1', [repairId])).rows)
      .toEqual([{ candidate_id: diagnostic.id, status: 'requeued' }]);
    expect((await db.query('select candidate_id, status from qa_repair_requests where id = $1', [competingRepairId])).rows)
      .toEqual([{ candidate_id: competing.id, status: 'pending' }]);
  });

  it.each(['corrected profile lineage', 'non-package test level'])('does not hand off a repair from %s', async sourceKind => {
    const source = await superseded('B', 2000, '2026-12-18');
    const repairId = await attachRepair(source.id);
    if (sourceKind === 'corrected profile lineage') {
      const original = await superseded('D', 1, '2026-12-17');
      await db.query(`insert into qa_repair_profile_corrections
        (repair_id, old_candidate_id, new_candidate_id, old_profile, new_profile, contract)
        values ($1, $2, $3, repeat('D', 64), repeat('B', 64), 'exe-embedded-msi-target@1779')`,
      [repairId, original.id, source.id]);
    } else {
      await db.query("update qa_candidates set test_level = 'installer-preflight' where id = $1", [source.id]);
    }

    const replacement = (await insert({ ...candidate, package_profile_sha256: 'C'.repeat(64), priority: 1 })).candidate;
    expect.soft(replacement.priority).toBe(1);
    expect((await db.query('select candidate_id from qa_repair_requests where id = $1', [repairId])).rows)
      .toEqual([{ candidate_id: source.id }]);
  });

  it.each(['running', 'dispatched', 'error', 'failed'])('refuses direct lifecycle state %s', async status => {
    await expect(insert({ ...candidate, status })).rejects.toThrow('Unsupported QA candidate insertion state');
  });

  it('keeps validation and foreign-key failures visible', async () => {
    await expect(insert({ ...candidate, installer_sha256: 'bad' })).rejects.toThrow(/check constraint/);
    await expect(insert({ ...candidate, winget_id: 'Missing.App' })).rejects.toThrow(/foreign key/);
  });

  it.each(['failed', 'error', 'superseded', 'passed'])('joins another active profile before a terminal exact %s candidate', async status => {
    await insert();
    await db.query('update qa_candidates set status=$1,attempts=3,failure_summary=$2', [status, 'retained']);
    const active = await insert({ ...candidate, package_profile_sha256: 'C'.repeat(64) });
    const before = (await db.query('select * from qa_candidates order by id')).rows;
    const result = await insert();
    expect(result.outcome).toBe('active_conflict');
    expect(result.candidate.id).toBe(active.candidate.id);
    expect((await db.query('select * from qa_candidates order by id')).rows).toEqual(before);
  });

  it('rejects lifecycle metadata and inconsistent terminal states', async () => {
    await expect(insert({ ...candidate, id: '00000000-0000-4000-8000-000000000001' } as typeof candidate)).rejects.toThrow('Unsupported QA candidate fields');
    await expect(insert({ ...candidate, github_run_id: '123' } as typeof candidate)).rejects.toThrow('Unsupported QA candidate fields');
    await expect(insert({ ...candidate, status: 'passed' })).rejects.toThrow('Unsupported QA candidate insertion state');
    await expect(insert({ ...candidate, test_level: 'installer-preflight' })).rejects.toThrow('Unsupported QA candidate insertion state');
  });

  it('does not silently swallow an unrelated unique constraint', async () => {
    await insert();
    await db.exec('create unique index unexpected_filename_key on qa_candidates(installer_file_name)');
    await expect(insert({ ...candidate, winget_id: 'Other.App' })).rejects.toThrow(/unexpected_filename_key/);
  });

  it('is invoker-only and inaccessible to public client roles', async () => {
    const roles = await db.query(`select prosecdef,
      has_function_privilege('anon','insert_qa_candidate_if_absent(jsonb)','execute') anon,
      has_function_privilege('authenticated','insert_qa_candidate_if_absent(jsonb)','execute') authenticated,
      has_function_privilege('service_role','insert_qa_candidate_if_absent(jsonb)','execute') service
      from pg_proc where proname='insert_qa_candidate_if_absent'`);
    expect(roles.rows).toEqual([{ prosecdef: false, anon: false, authenticated: false, service: true }]);
    await db.exec('set role anon');
    await expect(insert()).rejects.toThrow(/permission denied/);
  });
});
