import {expect,it} from 'vitest';
import {historicalFixture} from './installer-security-fixture';

it('admits installed or unconfirmed exit 0 dependency hashes from the same run and preserves cache, quota, leases and holds',async()=>{
  const f=await historicalFixture();
  try {
    for(const n of ['20260714201549_installer_preflight_health','20261012153307_qa_installer_security_holds',
      '20261016190552_qa_vt_coverage_holds_and_quota','20261016201507_qa_vt_positive_hold_upgrade',
      '20261016210756_qa_vt_public_submission_bridge','20261017005156_qa_vt_metadata_rechecks',
      '20261017032327_qa_vt_ledger_acl','20261017142911_qa_vt_submission_dispatch_binding',
      '20261017162556_qa_vt_terminal_lookup_proof','20261017162626_qa_vt_terminal_verdict_completion',
      '20261018044857_qa_vt_terminal_metadata_admission','20261018104456_qa_vt_terminal_newer_index',
      '20261018130856_qa_vt_fair_metadata_selection', '20261018140859_qa_vt_metadata_drain',
      '20261018163200_qa_vt_preflight_priority', '20261018183000_qa_vt_upload_url_recovery',
      '20261018230638_qa_vt_post_analysis_hash_recheck', '20261019024840_qa_vt_post_upload_priority',
      '20261019105229_qa_dependency_execution_receipts']) {
      await f.pg.exec(f.read('../../supabase/migrations/'+n+'.sql'));
    }
    await expect(f.pg.query("select admit_qa_vt_dependency_rechecks('local-fixture-only')")).rejects.toThrow(/does not exist/);
    const prior=(await f.pg.query<{definition:string}>("select pg_get_functiondef('reserve_qa_vt_candidate_request(text,uuid,text,text,uuid)'::regprocedure) definition")).rows[0].definition;
    if(!process.env.QA_DEPENDENCY_LOOKUP_BASELINE) await f.pg.exec(f.read('../../supabase/migrations/20261019125457_qa_vt_dependency_lookup.sql'));
    await expect(f.pg.query("select admit_qa_vt_dependency_rechecks('wrong')")).rejects.toThrow(/authentication/);
    for(const role of ['anon','authenticated','service_role']) {
      expect((await f.pg.query<{allowed:boolean}>("select has_table_privilege($1,'qa_vt_dependency_rechecks','INSERT') allowed",[role])).rows[0].allowed).toBe(false);
    }
    expect((await f.pg.query<{allowed:boolean}>("select has_function_privilege('authenticated','admit_qa_vt_dependency_rechecks(text)','EXECUTE') allowed")).rows[0].allowed).toBe(false);
    const bound=f.read('../../supabase/tests/qa_vt_dependency_admission_bound.sql');
    await expect(f.pg.exec(bound)).rejects.toThrow(/ADMISSION_UNBOUNDED/);
    await f.pg.exec('rollback');
    await f.pg.exec(f.read('../../supabase/migrations/20261019141403_qa_vt_dependency_admission_bound.sql'));
    await f.pg.exec(f.read('../../supabase/migrations/20261212213455_qa_vt_dependency_recheck_reopen.sql'));
    await f.pg.exec(bound);
    await f.pg.exec(f.read('../../supabase/migrations/20261218120818_qa_vt_recheck_unconfirmed_dependencies.sql'));
    expect((await f.pg.query<{definition:string}>("select pg_get_functiondef('reserve_qa_vt_candidate_request(text,uuid,text,text,uuid)'::regprocedure) definition")).rows[0].definition).toBe(prior);
    await f.pg.exec(f.read('../../supabase/migrations/20261024002955_qa_vt_metadata_public_capability.sql'));
    await f.pg.exec(f.read('../../supabase/migrations/20261212213844_qa_vt_recheck_headroom.sql'));
    const customer = f.read('../../supabase/tests/qa_vt_dependency_customer_demand.sql');
    await expect(f.pg.exec(customer)).rejects.toThrow(/Unlinked expired dependency was not admitted/);
    await f.pg.exec('rollback');
    await f.pg.exec(f.read('../../supabase/migrations/20261227090000_qa_vt_dependency_customer_demand.sql'));
    await f.pg.exec(bound);
    await f.pg.exec(customer);
    for(const role of ['anon','authenticated','service_role']) {
      expect((await f.pg.query<{allowed:boolean}>("select has_function_privilege($1,'qa_vt_customer_dependency_hashes()','EXECUTE') allowed",[role])).rows[0].allowed).toBe(role==='service_role');
    }
    for (const migration of [
      '20261222173000_qa_vt_coverage_upload_lane',
      '20261223070000_qa_vt_background_budget',
      '20261225210000_qa_vt_demand_recheck_budget',
    ]) {
      await f.pg.exec(f.read('../../supabase/migrations/' + migration + '.sql'));
    }
    const lookup = f.read('../../supabase/tests/qa_vt_dependency_lookup.sql');
    await expect(f.pg.exec(lookup)).rejects.toThrow(/Customer dependency refused at 300/);
    await f.pg.exec('rollback');
    await f.pg.exec(f.read('../../supabase/migrations/20261227130000_qa_vt_dependency_lookup_budget.sql'));
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const result = await f.pg.query<{allowed: boolean}>(
        "select has_function_privilege($1,'qa_vt_reserve_customer_lookup(text)','EXECUTE') allowed", [role]);
      expect(result.rows[0].allowed).toBe(false);
    }
    await f.pg.exec(lookup);
    const newest = f.read('../../supabase/tests/qa_vt_newest_bundled_dependency.sql');
    await expect(f.pg.exec(newest)).rejects.toThrow(/Newest bundled prerequisite missing/);
    await f.pg.exec('rollback');
    await f.pg.exec(f.read('../../supabase/migrations/20270101010001_qa_vt_newest_bundled_dependency.sql'));
    await f.pg.exec(newest);
    await f.pg.exec(customer);
    await f.pg.exec(lookup);
  }finally{await f.pg.close();}
},30000);
