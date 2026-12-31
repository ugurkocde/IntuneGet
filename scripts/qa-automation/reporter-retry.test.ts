import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { historicalFixture } from './installer-security-fixture';

it('requeues infrastructure reports only on the first two attempts', async () => {
  const { pg, read } = await historicalFixture({ replayReporter: true });
  try {
    await pg.exec(read('../../supabase/migrations/20261227120000_qa_publisher_scope.sql').replace(/\r\n/g, '\n'));
    const reporter = async () => (await pg.query<{ definition: string }>(`
      select pg_get_functiondef(oid) as definition, proowner, proacl::text, prosecdef, proconfig
      from pg_proc where oid = 'public.report_qa_candidate_result(text,uuid,text,text)'::regprocedure
    `)).rows[0];
    const before = await reporter();
    const migration = read('../../supabase/migrations/20261231120000_qa_third_infrastructure_attempt.sql');
    await pg.exec(migration);
    const after = await reporter();
    expect(after).toEqual({
      ...before,
      definition: before.definition.replaceAll("normalized_outcome = 'retry' and attempts < 2",
        "normalized_outcome = 'retry' and attempts < 3"),
    });
    await expect(pg.exec(migration)).rejects.toThrow('Unrecognized QA result reporter retry conditions');

    // Use a local credential only after checking the installed definition.
    const digest = createHash('sha256').update('local-fixture-only').digest('hex');
    await pg.exec(after.definition.replace(/expected_secret_hash constant text := '[a-f0-9]{64}'/,
      `expected_secret_hash constant text := '${digest}'`));

    for (const attempts of [1, 2, 3]) {
      for (const outcome of ['retry', 'passed', 'failed']) {
        const { rows: [candidate] } = await pg.query<{ id: string }>(`
          insert into qa_candidates(winget_id, version, architecture, status, attempts, test_config,
            dispatched_at, started_at, github_run_id, github_run_url, phase, phase_started_at, phase_updated_at)
          values ($1, '1', 'x64', 'running', $2, '{"profileKind":"deployment-config"}',
            now(), now(), '123', 'https://example.test/run', 'install', now(), now()) returning id
        `, [`Example.${outcome}${attempts}`, attempts]);
        const evidence = async () => (await pg.query(`
          select dispatched_at, started_at, github_run_id, github_run_url, phase, phase_started_at, phase_updated_at
          from qa_candidates where id = $1
        `, [candidate.id])).rows[0];
        const original = await evidence();
        await pg.query("select report_qa_candidate_result('local-fixture-only', $1, $2, 'summary')",
          [candidate.id, outcome]);
        const { rows } = await pg.query(`
          select status, attempts, finished_at is not null as finished, failure_summary
          from qa_candidates where id = $1
        `, [candidate.id]);
        const queued = outcome === 'retry' && attempts < 3;
        expect(rows, `${outcome} attempt ${attempts}`).toEqual([{
          status: queued ? 'queued' : outcome === 'retry' ? 'error' : outcome,
          attempts, finished: !queued, failure_summary: outcome === 'passed' ? null : 'summary',
        }]);
        expect(await evidence()).toEqual(queued
          ? Object.fromEntries(Object.keys(original).map(key => [key, null])) : original);
      }
    }
  } finally {
    await pg.close();
  }
}, 30000);
