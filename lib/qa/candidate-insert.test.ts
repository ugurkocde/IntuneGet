import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const migration = readFileSync(new URL('../../supabase/migrations/20261007224438_qa_candidate_conflict_free_insert.sql', import.meta.url), 'utf8');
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

describe('conflict-free QA candidate insertion', () => {
  beforeEach(async () => {
    db = new PGlite();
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
    await db.exec(migration);
    const repairsMigration = readFileSync(new URL(
      '../../supabase/migrations/20261006094500_qa_repair_requests_without_global_pause.sql', import.meta.url,
    ), 'utf8');
    await db.exec(repairsMigration.split('create or replace function')[0]);
    await db.exec(readFileSync(new URL(
      '../../supabase/migrations/20261220170300_qa_superseded_candidate_repair_handoff.sql', import.meta.url,
    ), 'utf8'));
  });
  afterEach(async () => { await db.close(); });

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
        ...replacement, status: 'superseded', finished_at: '2026-12-18',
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
