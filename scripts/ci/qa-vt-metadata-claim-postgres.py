"""Metadata claim latency and result parity on a disposable PG17 fixture."""
import json
from pathlib import Path
import re
import runpy
import subprocess
import uuid

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / 'supabase/tests/qa_vt_metadata_claim_inline_helpers.sql'
MIGRATION = '20261217020000_qa_vt_metadata_claim_inline_helpers'
SELECTOR_MIGRATION = '20261217040611_qa_vt_bound_metadata_selector'
CACHE_MIGRATION = '20261217060550_qa_vt_metadata_claim_cache_probe'
PREFILTER_MIGRATION = '20261217081500_qa_vt_metadata_claim_prefilter'
TIMING_ROWS = 2_000
PROFILE_ROWS = 200
SUBMISSION_HISTORY_ROWS = 5_500
BASELINE = (
    '20261018044857_qa_vt_terminal_metadata_admission',
    '20261018104456_qa_vt_terminal_newer_index',
    '20261018130856_qa_vt_fair_metadata_selection',
    '20261018183000_qa_vt_upload_url_recovery',
    '20261018230638_qa_vt_post_analysis_hash_recheck',
    '20261019024840_qa_vt_post_upload_priority',
    '20261019105229_qa_dependency_execution_receipts',
    '20261019125457_qa_vt_dependency_lookup',
    '20261024002955_qa_vt_metadata_public_capability',
    '20261212213455_qa_vt_dependency_recheck_reopen',
    '20261212213844_qa_vt_recheck_headroom',
    '20261213065131_qa_vt_hold_metadata_admission',
    '20261213090000_qa_vt_revert_hold_metadata_admission',
    '20261216134040_qa_vt_claim_lookup_indexes',
)


def candidate_id(n):
    return f'87400000-0000-4000-8000-{n:012d}'


def normalize(result):
    # Validate that volatile values are UUIDs before masking them for comparison.
    for key in ('lease', 'reservationId'):
        if key in result:
            uuid.UUID(result[key])
            result[key] = '<uuid>'
    if 'nextPreflight' in result:
        preflight = result['nextPreflight']
        uuid.UUID(preflight['preflightLease'])
        preflight['preflightLease'] = '<uuid>'
    return result


def contracts(t):
    sql, migration, database = (t[key] for key in ('sql', 'migration', 'DB'))
    sql('create database ' + database + ' owner fixture_owner', database='postgres', role=None)
    try:
        sql('create schema extensions authorization fixture_owner;'
            'create extension pgcrypto with schema extensions', role=None)
        t['fixture']()
        # Some historical migration files depend on the end of the input
        # stream to terminate their final statement.
        sql('\n;\n'.join(migration(name) for name in (*t['LEDGER'], *BASELINE)))

        def setup(size, timing):
            return (f"\n\\set fixture_size {size}\n"
                    f"\\set timing {'true' if timing else 'false'}\n"
                    "begin;\n" + FIXTURE.read_text() + "\n")

        def claim(capability):
            return f"select public.claim_qa_vt_metadata_recheck('local-fixture-only'{capability});\n"

        def results(capability):
            output = sql(setup(15, False) + "set local role anon;\n"
                         + claim(capability) * 5 + "rollback;").stdout
            return [normalize(json.loads(line)) for line in output.splitlines()]

        def profile_claim(extra_setup='', expected_winner=1):
            # Read transaction-local counters immediately, with no stats flush or
            # wall-clock threshold. The SQL helpers have SET clauses, so
            # PostgreSQL records their calls instead of inlining them itself.
            output = sql("set track_functions = 'all';set role fixture_owner;"
                         + setup(PROFILE_ROWS, True) + extra_setup + "set local role anon;\n"
                         + claim(', true') + """
                         reset role;
                         select json_build_array(
                           coalesce(sum(calls) filter (where funcname='qa_vt_terminal_public_source'),0),
                           coalesce(sum(calls) filter (where funcname='qa_vt_post_analysis_hash_recheck_ready'),0),
                           coalesce(sum(calls) filter (where funcname='qa_vt_terminal_identity'),0))
                         from pg_stat_xact_user_functions where schemaname='public';
                         rollback;
                         """, role=None).stdout
            result, counts = map(json.loads, output.splitlines())
            assert result.get('nextPreflight', {}).get('candidateId') == candidate_id(expected_winner), result
            return counts

        def check_headroom(capability):
            # Leave two eligible rows, with 299 reservations outside the
            # 60-second allowance and one expired reservation outside 24 hours.
            # The first claim consumes the last recheck slot. The second must
            # refuse with the retry time of the oldest counted reservation.
            output = sql("set role fixture_owner;" + setup(15, False) + """
                delete from public.qa_vt_metadata_rechecks where run_id not in ('5','6');
                delete from public.qa_vt_requests;
                delete from public.qa_vt_submission_intents;
                update public.qa_vt_metadata_rechecks set retry_at=now() where run_id='5';
                insert into public.qa_vt_requests(sha256,operation,reserved_at)
                select lpad(to_hex(n),64,'d'),'hash_lookup',
                  now()-case when n=300 then interval '25 hours' else interval '2 hours' end
                from generate_series(1,300) n;
                set local role anon;
                """ + claim(capability) * 2 + """
                reset role;
                select json_build_object(
                  'reservations',count(*) filter (where reserved_at>now()-interval '24 hours'),
                  'retryAt', now()+interval '22 hours',
                  'pending', (select state='pending' and lease is null and attempts=0
                    and retry_at=now()+interval '22 hours'
                    from public.qa_vt_metadata_rechecks where run_id='5'))
                from public.qa_vt_requests where operation='hash_lookup';
                rollback;
                """, role=None).stdout
            allowed, refused, state = map(json.loads, output.splitlines())
            assert normalize(allowed) == lookup(6), allowed
            assert refused == {'reservationId': None, 'retryAt': state['retryAt']}, refused
            assert state['reservations'] == 300 and state['pending'] is True, state

        def check_metadata_cache_drain():
            # Most queued rows are 404s and unrelated to the reputation cache.
            # The fourth metadata claim should stop after three cached offers.
            output = sql(setup(TIMING_ROWS, True) + """
                update public.qa_candidates
                set installer_sha256=repeat('a',56)||lpad(to_hex(github_run_id::int),8,'0');
                update public.qa_vt_metadata_rechecks q set sha256=c.installer_sha256
                from public.qa_candidates c where c.id=q.candidate_id;
                insert into public.catalog_file_reputation(sha256,status,malicious,suspicious,
                  total_engines,analyzed_at,checked_at,retry_after,engine_count_version)
                select repeat(case when n<=4 then 'a' else 'b' end,56)||lpad(to_hex(n),8,'0'),
                  'found',0,0,70,now()-interval '1 hour',now(),
                  now()+case when n=4 then interval '-1 minute' else interval '1 day' end,2
                from generate_series(1,12000) n;
                update public.qa_vt_metadata_rechecks set last_http_status=null
                where candidate_id='87400000-0000-4000-8000-000000000004';
                analyze public.catalog_file_reputation;
                set local role anon;
                set local statement_timeout='3s';
                """ + claim(', false') * 4 + """
                reset role;
                select json_build_array(seq_scan,idx_scan)
                from pg_stat_xact_user_tables
                where relid='public.catalog_file_reputation'::regclass;
                select count(*) from public.qa_vt_requests;
                rollback;
                """).stdout
            *offers, scans, reservations = map(json.loads, output.splitlines())
            expected_offers = [{'cached': True, 'candidateId': candidate_id(n)} for n in (1, 2, 3)]
            assert offers == expected_offers + [stop], offers
            assert reservations == 0, reservations
            sequential_scans, index_scans = scans
            assert sequential_scans == 0 and index_scans > 0, scans
            print('PASS four metadata-only claims used indexed cache lookups without a table scan',
                  flush=True)

        def check_public_submission_prefilter():
            output = sql("set track_functions = 'all';set role fixture_owner;"
                         + setup(SUBMISSION_HISTORY_ROWS + 1, True) + """
                update public.qa_candidates
                set installer_sha256=repeat('a',56)||lpad(to_hex(github_run_id::int),8,'0');
                insert into public.qa_vt_submission_intents(sha256,candidate_id,winget_id,version,
                  architecture,manifest_installer_url,execution_installer_url,preflight_cache_key,
                  verified_at,dispatch_started_at,dispatch_attempt,profile_sha256,github_run_id,outcome)
                select installer_sha256,id,winget_id,version,architecture,installer_url,installer_url,
                  'qa-vt-terminal:fixture',
                  case when github_run_id='1' then now()-interval '2 hours'
                    when github_run_id='2' then now()+interval '1 hour'
                    when github_run_id::int%2=0 then now()-interval '2 hours'
                    else now()-interval '7 hours' end,
                  dispatched_at,attempts,package_profile_sha256,github_run_id,
                  case when github_run_id::int>2 and github_run_id::int%2=0 then 'too_large'
                    else 'pending' end
                from public.qa_candidates;
                analyze public.qa_vt_submission_intents;
                set local role anon;
                """ + claim(', true') + """
                reset role;
                select coalesce(sum(calls),0) from pg_stat_xact_user_functions
                where funcid='public.qa_vt_submission_admissible(text)'::regprocedure;
                rollback;
                """, role=None).stdout
            result, calls = map(json.loads, output.splitlines())
            expected_submission = {
                'candidateId': candidate_id(1), 'sha256': 'a' * 56 + '00000001',
                'installerUrl': 'https://example.invalid/installer',
            }
            assert result == stop | {'nextSubmission': expected_submission}, result
            assert calls == 1, f'Expected 1 submission admissibility call, got {calls:,}'
            print(f'PASS public claim offered the eligible intent with {calls} admissibility call '
                  f'and {SUBMISSION_HISTORY_ROWS:,} ineligible intents', flush=True)

        def lookup(n):
            return {'candidateId': candidate_id(n), 'sha256': f'{n:x}'.rjust(64, 'a'),
                    'lease': '<uuid>', 'reservationId': '<uuid>'}

        stop = {'stop': 'no_eligible_work'}
        cached = {'cached': True, 'candidateId': candidate_id(1)}
        preflight = stop | {'nextPreflight': {
            'candidateId': candidate_id(2), 'runId': '2', 'profileSha256': 'B' * 64,
            'sha256': 'a' * 63 + '2', 'installerUrl': 'https://example.invalid/installer',
            'preflightLease': '<uuid>',
        }}
        expected = {
            ', true': [lookup(6), lookup(3), preflight, cached, stop],
            ', false': [lookup(6), lookup(3), cached, stop, stop],
            '': [lookup(6), lookup(3), preflight, cached, stop],
        }
        before = {capability: results(capability) for capability in expected}
        assert before == expected, before
        boundary = """select oid::regprocedure,proowner,proacl,prosecdef,proconfig
        from pg_proc where oid in ('public.claim_qa_vt_metadata_recheck(text)'::regprocedure,
          'public.claim_qa_vt_metadata_recheck(text,boolean)'::regprocedure)
        order by oid"""
        original_boundary = sql(boundary).stdout

        for capability in expected:
            check_headroom(capability)
        identity = "select pg_get_functiondef('public.qa_vt_terminal_identity(uuid)'::regprocedure)"
        original_identity = sql(identity).stdout

        # Due rows exclude the two active-lease rows in every group of twenty.
        due = PROFILE_ROWS - 2 * (PROFILE_ROWS // 20)
        legacy_public, legacy_post_analysis, _ = profile_claim()
        assert legacy_public >= due and legacy_post_analysis >= due, (
            legacy_public, legacy_post_analysis, due)
        print(f'RED legacy anon claim with {due} due rows made '
              f'{legacy_public} public-source and {legacy_post_analysis} post-analysis helper calls',
              flush=True)

        sql(migration(MIGRATION))
        assert sql(boundary).stdout == original_boundary
        assert sql(identity).stdout == original_identity
        # The public-source guard still rechecks the winning row before it
        # mutates the lease. Neither helper should run for the due-row scan.
        migrated_counts = profile_claim()
        assert migrated_counts[:2] == [1, 0], migrated_counts
        print('GREEN migrated anon claim made 1 public-source call for the winner '
              'and 0 post-analysis helper calls', flush=True)

        # Queue row 1 is superseded by candidate 2. Queue row 3 is due and
        # first by retry time, but candidate 19 owns its active preflight lease.
        ownership_fixture = f"""
            update public.qa_candidates set winget_id='Fixture.Claim1', enqueued_at=now()
            where id='{candidate_id(2)}';
            update public.qa_candidates set installer_sha256=lpad(to_hex(19),64,'a')
            where id='{candidate_id(3)}';
            update public.qa_vt_metadata_rechecks
            set sha256=lpad(to_hex(19),64,'a'), retry_at=now()-interval '2 minutes'
            where candidate_id='{candidate_id(3)}';
        """
        _, _, before_identity_calls = profile_claim(ownership_fixture, expected_winner=2)
        assert before_identity_calls >= due - 2, before_identity_calls
        print(f'RED metadata selector made {before_identity_calls} terminal identity calls '
              f'with {due} due rows', flush=True)

        sql(migration(SELECTOR_MIGRATION))
        assert sql(boundary).stdout == original_boundary
        assert sql(identity).stdout == original_identity
        # The preflight winner still gets the fresh-snapshot source and identity
        # checks. The due rows must add no further identity helper calls.
        ownership_counts = profile_claim(ownership_fixture, expected_winner=2)
        assert ownership_counts == [1, 0, 1], ownership_counts
        print('GREEN metadata selector made 1 terminal identity call for the preflight '
              'winner and honored supersession and the active preflight lease', flush=True)

        sql(migration(CACHE_MIGRATION))
        sql(migration(PREFILTER_MIGRATION))
        assert sql(boundary).stdout == original_boundary
        assert sql(identity).stdout == original_identity
        green = sql(setup(TIMING_ROWS, True) + "set local role anon;\n"
                    + "set local statement_timeout='3s';\n\\timing on\n"
                    + claim(', true') + 'rollback;')
        result, duration, *_ = green.stdout.splitlines()
        assert json.loads(result).get('nextPreflight', {}).get('candidateId') == candidate_id(1), result
        print(f'GREEN anon claim met the 3s deadline with {TIMING_ROWS:,} queued rows: {duration}', flush=True)

        after = {capability: results(capability) for capability in expected}
        assert after == before, after
        print('PASS claim parity for both overloads, including quarantine, package block, '
              'private or invalid URL, and active security hold exclusions', flush=True)
        for capability in expected:
            check_headroom(capability)
        print('PASS both overloads refuse at 300 rolling-24h hash_lookup reservations', flush=True)
        check_metadata_cache_drain()
        check_public_submission_prefilter()
    finally:
        sql('drop database ' + database + ' with (force)', database='postgres', role=None)


if __name__ == '__main__':
    ledger = runpy.run_path(str(ROOT / 'scripts/qa-automation/vt-ledger-postgres.test.py'))
    if not re.fullmatch(r'[a-f0-9]{12,64}', ledger['CONTAINER']):
        raise ValueError('Only the Actions PG17 service container is accepted')
    ports = subprocess.run(
        ['docker', 'inspect', '--format', '{{json .HostConfig.PortBindings}}', ledger['CONTAINER']],
        capture_output=True, text=True, check=True, env=ledger['ENV'], timeout=10,
    )
    assert json.loads(ports.stdout) in (None, {})
    contracts(ledger)
