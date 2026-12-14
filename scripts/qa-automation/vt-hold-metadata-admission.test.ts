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

it('restores publishing-only admission and leaves previously admitted coverage-hold rows intact', async () => {
  const { pg, read } = await historicalFixture();
  const secret = 'local-fixture-only';
  const admittedHold = '81000000-0000-4000-8000-000000000101';
  const unadmittedHold = '81000000-0000-4000-8000-000000000102';
  const publishing = '81000000-0000-4000-8000-000000000103';
  const migrate = (name: string) => pg.exec(read(`../../supabase/migrations/${name}.sql`));
  const admit = () => pg.query('select public.admit_qa_vt_terminal_metadata_rechecks($1) as inserted', [secret]);
  const identity = (id: string) => pg.query('select public.qa_vt_terminal_identity($1) as eligible', [id]);
  const index = () => pg.query(`
    select to_regclass('public.qa_candidates_vt_coverage_hold_admission_idx')::text as name
  `);
  const definitions = () => pg.query(`
    select oid, pg_get_functiondef(oid) as definition, proacl::text as acl
    from pg_proc
    where pronamespace = 'public'::regnamespace and proname in (
      'qa_vt_terminal_identity', 'admit_qa_vt_terminal_metadata_rechecks',
      'claim_qa_vt_metadata_recheck', 'qa_vt_submission_identity', 'qa_vt_installed_dependency_entries'
    )
    order by oid
  `);
  const rechecks = () => pg.query('select * from public.qa_vt_metadata_rechecks order by run_id');

  try {
    for (const migration of prerequisites) await migrate(migration);
    const originalDefinitions = (await definitions()).rows;
    expect(originalDefinitions).toHaveLength(6);

    await migrate('20261213065131_qa_vt_hold_metadata_admission');
    await pg.exec(`
      insert into public.qa_candidates(id,winget_id,version,architecture,github_run_id,installer_sha256,
        package_profile_sha256,test_level,status,phase,failure_summary,finished_at,dispatched_at,attempts,enqueued_at,installer_url)
      select id,'Fixture.Coverage.'||run_id,'1','x64',run_id,repeat(hash_char,64),repeat('B',64),
        'psadt-package','error',phase,summary,now()-interval '1 hour',now()-interval '2 hours',
        1,now()-interval '3 hours','https://example.invalid/installer'
      from (values
        ('${admittedHold}'::uuid,'101','a','scanning_installer','VirusTotal: awaiting engine coverage, rechecking daily'),
        ('${unadmittedHold}'::uuid,'102','b','scanning_installer','VirusTotal: awaiting engine coverage, rechecking daily'),
        ('${publishing}'::uuid,'103','c','publishing',null)
      ) as fixtures(id,run_id,hash_char,phase,summary);
      insert into public.qa_installer_security_holds(sha256,malicious_verdicts,released_at)
      values (repeat('a',64),0,null);
    `);
    expect((await identity(admittedHold)).rows).toEqual([{ eligible: true }]);
    expect((await admit()).rows).toEqual([{ inserted: 2 }]);
    expect((await index()).rows).toEqual([{ name: 'qa_candidates_vt_coverage_hold_admission_idx' }]);
    const originalRechecks = (await rechecks()).rows;
    expect(originalRechecks).toMatchObject([{ candidate_id: admittedHold }, { candidate_id: publishing }]);
    // The second hold becomes eligible under #2283 but has yet to be admitted.
    await pg.exec("insert into public.qa_installer_security_holds(sha256,malicious_verdicts) values (repeat('b',64),0)");
    expect((await identity(unadmittedHold)).rows).toEqual([{ eligible: true }]);

    await migrate('20261213090000_qa_vt_revert_hold_metadata_admission');

    expect((await identity(unadmittedHold)).rows).toEqual([{ eligible: false }]);
    expect((await identity(admittedHold)).rows).toEqual([{ eligible: false }]);
    expect((await identity(publishing)).rows).toEqual([{ eligible: true }]);
    expect((await admit()).rows).toEqual([{ inserted: 0 }]);
    expect((await index()).rows).toEqual([{ name: null }]);
    // Compare the exact publishing predicate positions, dependency gate and ACLs.
    expect((await definitions()).rows).toEqual(originalDefinitions);
    expect((await rechecks()).rows).toEqual(originalRechecks);

    const claim = await pg.query('select public.claim_qa_vt_metadata_recheck($1,false) as offer', [secret]);
    expect(claim.rows).toMatchObject([{ offer: { candidateId: publishing, lease: expect.any(String) } }]);
    expect((await rechecks()).rows[0]).toEqual(originalRechecks[0]);
  } finally {
    await pg.close();
  }
}, 60000);
