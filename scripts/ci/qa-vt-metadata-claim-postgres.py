"""Metadata claim latency and result parity on a disposable PG17 fixture."""
import json
from pathlib import Path
import re
import runpy
import subprocess
import uuid

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / 'supabase/tests/qa_vt_metadata_claim_inline_helpers.sql'
MIGRATION = '20261216222308_qa_vt_metadata_claim_inline_helpers'
TIMING_ROWS = 2_000
BASELINE = (
    '20261018044857_qa_vt_terminal_metadata_admission',
    '20261018104456_qa_vt_terminal_newer_index',
    '20261018130856_qa_vt_fair_metadata_selection',
    '20261018183000_qa_vt_upload_url_recovery',
    '20261018230638_qa_vt_post_analysis_hash_recheck',
    '20261019024840_qa_vt_post_upload_priority',
    '20261024002955_qa_vt_metadata_public_capability',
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

        def claim_case(capability, timing=False, check=True):
            args = "'local-fixture-only'" + capability
            claim = f'select public.claim_qa_vt_metadata_recheck({args});\n'
            # Fixtures and mutations roll back together. The timeout covers each
            # RPC statement individually, with the same role as PostgREST.
            setup = (f"\n\\set fixture_size {TIMING_ROWS if timing else 7}\n"
                     f"\\set timing {'true' if timing else 'false'}\n"
                     "\\set VERBOSITY verbose\nbegin;\n" + FIXTURE.read_text())
            return sql(setup + "\nset local role anon;\n"
                       + ("set local statement_timeout='3s';\n\\timing on\n" if timing else "")
                       + claim * (1 if timing else 5) + 'rollback;', check=check)

        def results(capability):
            output = claim_case(capability).stdout
            return [normalize(json.loads(line)) for line in output.splitlines()]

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

        red = claim_case(', true', timing=True, check=False)
        if red.returncode:
            assert '57014: canceling statement due to statement timeout' in red.stderr, red.stderr
            print(f'RED legacy anon claim with {TIMING_ROWS:,} due rows: '
                  '57014: canceling statement due to statement timeout', flush=True)
        else:
            # Hardware may run the baseline within budget. The migrated call
            # still has to meet the same hard PostgreSQL deadline.
            print(f'Legacy claim completed on this runner: {red.stdout.splitlines()[1]}', flush=True)

        sql(migration(MIGRATION))
        assert sql(boundary).stdout == original_boundary
        green = claim_case(', true', timing=True)
        result, duration, *_ = green.stdout.splitlines()
        assert json.loads(result).get('nextPreflight', {}).get('candidateId') == candidate_id(1), result
        print(f'PASS anon claim with {TIMING_ROWS:,} due rows and a 3s timeout: {duration}', flush=True)
        after = {capability: results(capability) for capability in expected}
        assert after == before, after
        print('PASS cached verdict, public preflight, post-analysis readiness, leased SHA, '
              'recent request and awaiting_qa order match both legacy overloads', flush=True)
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
