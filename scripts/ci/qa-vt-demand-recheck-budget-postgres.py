from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import json
import runpy
import uuid

ROOT = Path(__file__).resolve().parents[2]
MIGRATION = '20261225210000_qa_vt_demand_recheck_budget'
TEST = ROOT / 'supabase/tests/qa_vt_demand_recheck_budget.sql'


def contracts(sql, transaction):
    fixture = runpy.run_path(str(Path(__file__).with_name('qa-vt-lease-deferral-postgres.py')))
    migration = fixture['read_migration']
    database = 'vt_demand_' + uuid.uuid4().hex

    def run(text, check=True):
        return sql(text, database=database, check=check)

    sql('create database ' + database + ' owner fixture_owner', database='postgres', role=None)
    try:
        sql('create schema extensions authorization fixture_owner;'
            'create extension pgcrypto with schema extensions', database=database, role=None)
        run(fixture['build_base_fixture_sql']())
        # The offline lease and coverage migrations replace the whole reservation
        # function, so the two historical source-pinned edits are unnecessary.
        for name in (*fixture['PREREQUISITES_AFTER_PINS'],
                     '20261222173000_qa_vt_coverage_upload_lane',
                     '20261223064500_qa_vt_dispatch_budget_retry_at',
                     '20261223070000_qa_vt_background_budget',
                     '20261224070000_qa_vt_claim_analysis_prefilter'):
            run(migration(name))
        check_analysis_history(sql, database, migration)
        before = run(TEST.read_text(), check=False)
        assert before.returncode and 'Demand lookup refused at 300' in before.stderr, before.stderr
        print('Before migration: Demand lookup refused at 300')
        run(migration(MIGRATION))
        stale = TEST.with_name('qa_vt_stale_clean_reanalysis.sql')
        before = run('begin;'+stale.read_text(), check=False)
        assert before.returncode and 'request binding rejected' in before.stderr, before.stderr
        print('Before migration: stale clean reanalysis rejected')
        run(migration('20261225230000_qa_vt_stale_clean_reanalysis'))
        for test in (TEST, TEST.with_name('qa_vt_background_budget.sql'),
                     TEST.with_name('qa_vt_recheck_headroom.sql')):
            run(test.read_text())
            print('PASS', test.name)
        run(stale.read_text())
        query = """
            select public.reserve_qa_vt_candidate_request('local-fixture-only',null,
              repeat('b',64),'reanalyse',recheck_lease)->>'reservationId'
            from public.qa_vt_requests where sha256=repeat('b',64) and operation='hash_lookup'
        """
        with ThreadPoolExecutor(max_workers=2) as pool:
            replies = list(pool.map(run, [query, query]))
        assert sum(bool(reply.stdout.strip()) for reply in replies) == 1
        assert run("select count(*) from public.qa_vt_requests where operation='reanalyse'").stdout.strip() == '1'
        run("select public.fixture_stale_lookup(repeat('b',64),'1 hour',2)")
        assert run("select count(*) from public.qa_installer_security_holds where sha256=repeat('b',64) "
                   "and released_at is null and malicious_verdicts=2").stdout.strip() == '1'
        print('PASS', stale.name, 'including concurrent reservations and fresh detections')
        runpy.run_path(str(ROOT / 'scripts/qa-automation/vt-claim-timeout.test.py'))['contracts'](
            sql, database, transaction)
    finally:
        sql('drop database ' + database + ' with (force)', database='postgres', role=None)


def check_analysis_history(sql, database, migration):
    fixture = runpy.run_path(str(Path(__file__).with_name('qa-vt-metadata-claim-postgres.py')))
    mixed = fixture['FIXTURE'].read_text()
    history = TEST.with_name('qa_vt_metadata_analysis_history.sql').read_text()

    def sample(size, timing, extra, calls):
        setup = f"begin; set local role fixture_owner;\n\\set fixture_size {size}\n\\set timing {timing}\n"
        scans = """select coalesce(idx_scan,0) from pg_stat_xact_user_tables
                   where relid='public.qa_vt_requests'::regclass;"""
        claim = "select public.claim_qa_vt_metadata_recheck('local-fixture-only',true);\n"
        output = sql(setup + mixed + '\n' + extra + scans
                     + "set local role anon; set local statement_timeout='3s';"
                     + claim * calls + "reset role;" + scans + "rollback;",
                     database=database, role=None).stdout
        start, *offers, end = map(json.loads, output.splitlines())
        return [fixture['normalize'](offer) for offer in offers], end - start

    def compare_offers():
        mixed_offers, _ = sample(15, 'false', '', 5)
        analysis, scans = sample(530, 'true', history, 1)
        assert analysis[0]['nextAnalysis']['candidateId'] == fixture['candidate_id'](4), analysis
        return mixed_offers + analysis, scans

    before, old_scans = compare_offers()
    sql(migration('20261231170000_qa_vt_metadata_analysis_history'), database=database)
    after, new_scans = compare_offers()
    assert before == after, (before, after)
    # Six unresolved analyses plus the rolling budget check. Allow headroom
    # for other fixed-cost probes, but never scan per resolved submission.
    assert old_scans > 500 and new_scans < 20, (old_scans, new_scans)
    print('PASS metadata claim parity, ledger index scans:', old_scans, '->', new_scans)
