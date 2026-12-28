from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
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
