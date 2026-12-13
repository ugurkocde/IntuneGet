import { expect, it } from 'vitest';
import { historicalFixture } from './installer-security-fixture';

const prerequisites = [
  '20260714201549_installer_preflight_health', '20261012153307_qa_installer_security_holds',
  '20261016190552_qa_vt_coverage_holds_and_quota', '20261016201507_qa_vt_positive_hold_upgrade',
  '20261016210756_qa_vt_public_submission_bridge', '20261017005156_qa_vt_metadata_rechecks',
  '20261017032327_qa_vt_ledger_acl', '20261017142911_qa_vt_submission_dispatch_binding',
  '20261017162556_qa_vt_terminal_lookup_proof', '20261017162626_qa_vt_terminal_verdict_completion',
  '20261018044857_qa_vt_terminal_metadata_admission', '20261018104456_qa_vt_terminal_newer_index',
  '20261018130856_qa_vt_fair_metadata_selection', '20261018140859_qa_vt_metadata_drain',
  '20261018163200_qa_vt_preflight_priority', '20261018183000_qa_vt_upload_url_recovery',
  '20261018230638_qa_vt_post_analysis_hash_recheck', '20261019024840_qa_vt_post_upload_priority',
  '20261019105229_qa_dependency_execution_receipts', '20261019125457_qa_vt_dependency_lookup',
  '20261019141403_qa_vt_dependency_admission_bound', '20261023022120_qa_vt_active_candidate_completion',
  '20261024002955_qa_vt_metadata_public_capability', '20261112153855_qa_vt_admission_prefilters',
  '20261127171800_qa_vt_admission_antijoin_fence', '20261212213455_qa_vt_dependency_recheck_reopen',
  '20261212213844_qa_vt_recheck_headroom',
];

it('admits only qualified coverage holds and carries a fresh 404 into the existing public upload lane', async () => {
  const { pg, read } = await historicalFixture();
  const secret = 'local-fixture-only';
  const candidate = '81000000-0000-4000-8000-000000000001';
  const sha = 'a'.repeat(64);
  const summary = 'VirusTotal: awaiting engine coverage, rechecking daily';
  const migrate = (name: string) => pg.exec(read(`../../supabase/migrations/${name}.sql`));
  const admit = `public.admit_qa_vt_terminal_metadata_rechecks('${secret}')`;
  const assertAdmission = `do $$
    declare inserted integer := ${admit};
    begin
      if inserted <> 2 then
        raise exception 'Expected publishing and coverage-hold admissions, got %', inserted;
      end if;
    end;
  $$`;

  try {
    for (const migration of prerequisites) await migrate(migration);
    await pg.exec(`
      insert into public.qa_candidates(id,winget_id,version,architecture,github_run_id,installer_sha256,
        package_profile_sha256,test_level,status,phase,failure_summary,finished_at,dispatched_at,attempts,enqueued_at,installer_url)
      select id,'Fixture.Coverage.'||run_id,'1','x64',run_id,repeat(hash_char,64),repeat('B',64),
        'psadt-package','error',phase,summary,clock_timestamp()-age,now()-interval '16 days',
        1,now()-interval '17 days','https://example.invalid/installer'
      from (values
        ('${candidate}'::uuid,'101','A','scanning_installer','${summary}',interval '1 hour'),
        (gen_random_uuid(),'102','b','scanning_installer','Defender scan failed',interval '1 hour'),
        (gen_random_uuid(),'103','c','scanning_installer','${summary}',interval '1 hour'),
        (gen_random_uuid(),'104','d','scanning_installer','${summary}',interval '1 hour'),
        (gen_random_uuid(),'105','e','scanning_installer','${summary}',interval '15 days'),
        (gen_random_uuid(),'106','f','publishing',null,interval '2 hours'),
        (gen_random_uuid(),'107','a','scanning_installer','Defender scan failed',interval '1 hour'),
        (gen_random_uuid(),'108','9','scanning_installer','${summary}',interval '1 hour')
      ) as fixtures(id,run_id,hash_char,phase,summary,age);
      insert into public.qa_installer_security_holds(sha256,malicious_verdicts,released_at)
      values ('${sha}',0,null),(repeat('d',64),1,null),(repeat('e',64),0,null),(repeat('9',64),0,now());
      insert into public.packaging_jobs(id,qa_candidate_id,status)
      values (gen_random_uuid(),'${candidate}','awaiting_qa');
      insert into public.qa_vt_submission_intents(sha256,candidate_id,winget_id,version,architecture,
        manifest_installer_url,execution_installer_url,preflight_cache_key,verified_at,dispatch_started_at,
        dispatch_attempt,profile_sha256,github_run_id)
      select lower(installer_sha256),id,winget_id,version,architecture,installer_url,installer_url,
        'fixture-dispatch',now(),dispatched_at,attempts,package_profile_sha256,github_run_id
      from public.qa_candidates where id='${candidate}';
    `);
    const holds = 'select * from public.qa_installer_security_holds order by sha256';
    const beforeHolds = (await pg.query(holds)).rows;
    const security = `select oid,proacl::text,prosecdef,proconfig from pg_proc
      where pronamespace='public'::regnamespace and proname in (
        'admit_qa_vt_terminal_metadata_rechecks','qa_vt_terminal_identity','qa_vt_submission_identity',
        'claim_qa_vt_metadata_recheck','qa_vt_installed_dependency_entries') order by oid`;
    const beforeSecurity = (await pg.query(security)).rows;

    await pg.exec('begin');
    await expect(pg.exec(assertAdmission)).rejects.toThrow('Expected publishing and coverage-hold admissions, got 1');
    await pg.exec('rollback');
    await migrate('20261213065131_qa_vt_hold_metadata_admission');
    await pg.exec(assertAdmission);
    expect((await pg.query(security)).rows).toEqual(beforeSecurity);
    expect((await pg.query(`select ${admit} as inserted`)).rows).toEqual([{ inserted: 0 }]);
    expect((await pg.query(`select run_id,last_http_status,attempts
      from public.qa_vt_metadata_rechecks order by run_id`)).rows).toEqual([
      { run_id: '101', last_http_status: null, attempts: 0 },
      { run_id: '106', last_http_status: null, attempts: 0 },
    ]);
    expect((await pg.query('select 1 from public.qa_vt_requests')).rows).toEqual([]);
    expect((await pg.query(holds)).rows).toEqual(beforeHolds);
    expect((await pg.query('select public.qa_vt_submission_identity($1,$2) as eligible', [candidate, sha])).rows)
      .toEqual([{ eligible: false }]);

    await pg.exec('set enable_seqscan=off');
    const plan = await pg.query(`explain
      select id from public.qa_candidates
      where test_level = 'psadt-package'
        and ((phase = 'publishing' and status in ('error', 'failed', 'passed'))
          or (phase = 'scanning_installer' and status = 'error' and failure_summary = '${summary}'))
        and finished_at is not null and finished_at >= now() - interval '14 days'`);
    expect(JSON.stringify(plan.rows)).toContain('qa_candidates_vt_coverage_hold_admission_idx');
    expect(JSON.stringify(plan.rows)).toContain('qa_candidates_vt_terminal_admission_idx');
    await pg.exec('reset enable_seqscan');

    // The metadata-only caller can claim the waiting customer, and the hosted
    // caller can offer preflight only after the recorded synthetic 404 is due.
    const claim = async (args: string) => (await pg.query<{
      offer: {
        candidateId?: string; lease?: string;
        nextPreflight?: { candidateId: string; preflightLease: string };
        nextSubmission?: { candidateId: string; sha256: string };
      };
    }>(`select public.claim_qa_vt_metadata_recheck('${secret}'${args}) as offer`)).rows[0].offer;
    const metadata = await claim(',false');
    expect(metadata).toMatchObject({ candidateId: candidate, lease: expect.any(String) });
    await pg.query('select public.complete_qa_vt_metadata_recheck($1,$2,404)', [secret, metadata.lease]);
    await pg.query("update public.qa_vt_metadata_rechecks set retry_at=now()-interval '1 second' where candidate_id=$1", [candidate]);
    const preflight = (await claim('')).nextPreflight;
    expect(preflight).toMatchObject({ candidateId: candidate, preflightLease: expect.any(String) });
    const verified = await pg.query("select public.record_qa_vt_terminal_preflight($1,$2,$3,$4,'verified') as result",
      [secret, preflight?.preflightLease, candidate, sha]);
    expect(verified.rows).toEqual([{ result: { admitted: true } }]);
    expect((await claim('')).nextSubmission).toMatchObject({ candidateId: candidate, sha256: sha });

    const reserve = (operation: string) => pg.query<{ result: { reservationId: string } }>(
      'select public.reserve_qa_vt_candidate_request($1,$2,$3,$4) as result', [secret, candidate, sha, operation]);
    await expect(reserve('upload_url')).rejects.toThrow('Public installer provider404 proof unavailable');
    const lookup = (await reserve('hash_lookup')).rows[0].result;
    expect(lookup.reservationId).toEqual(expect.any(String));
    await pg.query("select public.record_qa_vt_submission_analysis($1,$2,$3,$4,'not_found')",
      [secret, candidate, sha, lookup.reservationId]);
    expect((await reserve('upload_url')).rows[0].result.reservationId).toEqual(expect.any(String));
    expect((await reserve('upload')).rows[0].result.reservationId).toEqual(expect.any(String));
    expect((await pg.query(holds)).rows).toEqual(beforeHolds);
    expect((await pg.query('select phase,status from public.qa_candidates where id=$1', [candidate])).rows)
      .toEqual([{ phase: 'scanning_installer', status: 'error' }]);
  } finally {
    await pg.close();
  }
}, 60000);
