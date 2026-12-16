"""Offline held-installer VT recheck claim contract on disposable PG17 only."""
import hashlib
import json
from pathlib import Path
import re
import runpy
import subprocess
import uuid

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / 'scripts/qa-automation/fixtures'
MIGRATIONS = ROOT / 'supabase/migrations'
MIGRATION = '20261216213704_qa_vt_offline_held_recheck_claim.sql'
PREREQUISITES = [
    '20261011075101_qa_guarded_diagnostic_retests',
    '20260714201549_installer_preflight_health',
    '20261012153307_qa_installer_security_holds',
    '20261016190552_qa_vt_coverage_holds_and_quota',
    '20261022132553_qa_installer_recheck_customer_cadence',
    '20261209220000_qa_installer_recheck_setbased_demand',
]
SECRET = 'local-fixture-only'
H1 = 'a' * 64
H2 = 'b' * 64
H3 = 'c' * 64
CID1 = '11111111-1111-4111-8111-111111111111'
CID2 = '22222222-2222-4222-8222-222222222222'
CID3 = '33333333-3333-4333-8333-333333333333'


def literal(value):
    return "'" + value.replace("'", "''") + "'"


def read_migration(name):
    filename = name if name.endswith('.sql') else name + '.sql'
    return (MIGRATIONS / filename).read_text().replace('\r\n', '\n')


def build_fixture_sql():
    statements = []
    for table in json.loads((FIXTURES / 'diagnostic-retest-schema.json').read_text()):
        assert re.fullmatch(r'public\.[a-z_]+', table['name'])
        columns = []
        for column in table['columns']:
            assert re.fullmatch(r'[a-z_][a-z0-9_]*', column['name'])
            kind = column['data_type']
            if kind == 'ARRAY':
                kind = column['format'][1:] + '[]'
            elif kind == 'USER-DEFINED':
                kind = 'text'
            columns.append(
                '"' + column['name'] + '" ' + kind
                + (' default gen_random_uuid()' if column['name'] == 'id' and kind == 'uuid' else '')
            )
        if any(c['name'] == 'id' for c in table['columns']):
            columns.append('primary key(id)')
        if table['name'] == 'public.qa_repair_requests':
            columns.append('unique(candidate_id)')
        statements.append('create table ' + table['name'] + ' (' + ','.join(columns) + ');')
    statements.append(
        'create table public.catalog_file_reputation('
        'sha256 text primary key,status text,malicious integer,suspicious integer,'
        'total_engines integer,analyzed_at timestamptz,checked_at timestamptz,'
        'retry_after timestamptz,engine_count_version integer);'
    )
    statements.append(
        'grant usage on schema public,extensions to service_role;'
        'grant all on all tables in schema public to service_role;'
    )
    statements.append(
        'grant usage on schema public to anon,authenticated;'
        'alter default privileges in schema public grant all on tables to anon,authenticated,service_role;'
        'alter default privileges in schema public grant all on functions to anon,authenticated,service_role;'
    )
    baseline = json.loads((FIXTURES / 'diagnostic-retest-functions.json').read_text())
    reporter, count = re.subn(
        r"expected_secret_hash constant text := '[a-f0-9]{64}'",
        "expected_secret_hash constant text := '" + hashlib.sha256(SECRET.encode()).hexdigest() + "'",
        baseline['reporter'].replace('\r\n', '\n'),
    )
    assert count == 1
    statements += [baseline['claimant'].rstrip() + ';\n', reporter.rstrip() + ';\n']
    statements += [read_migration(name).rstrip().rstrip(';') + ';' for name in PREREQUISITES]
    return '\n'.join(statements)


def contracts(sql):
    database = 'vt_offline_claim_' + uuid.uuid4().hex

    def run(text, role='fixture_owner', check=True):
        return sql('\n' + text, database=database, role=role, check=check)

    def value(query, role='fixture_owner'):
        row = json.loads(run('select row_to_json(v) from (' + query + ') v', role=role).stdout.strip())
        assert len(row) == 1
        return next(iter(row.values()))

    def denied(query, pattern, role='anon'):
        result = run(query, role=role, check=False)
        assert result.returncode and re.search(pattern, result.stderr), result.stderr

    sql('create database ' + database + ' owner fixture_owner', role=None, database='postgres')
    try:
        sql(
            'create schema extensions authorization fixture_owner;'
            'create extension pgcrypto with schema extensions',
            role=None,
            database=database,
        )
        run(build_fixture_sql())

        # Seed held installers with only error candidates (zero active QA runs).
        run(
            "insert into public.qa_candidates(id,winget_id,version,architecture,status,test_level,installer_sha256,priority,failure_summary) values "
            + f"({literal(CID1)},'Vendor.One','1.0','x64','error','psadt-package',{literal(H1)},10,'VirusTotal: 1 engine flagged, rechecking daily'),"
            + f"({literal(CID2)},'Vendor.Two','1.0','x64','error','psadt-package',{literal(H2)},5,'VirusTotal: 1 engine flagged, rechecking daily'),"
            + f"({literal(CID3)},'Vendor.Three','1.0','x64','error','psadt-package',{literal(H3)},1,'VirusTotal: 1 engine flagged, rechecking daily');"
        )
        run(
            'insert into public.qa_installer_security_holds(sha256,malicious_verdicts,first_held_at,verdict_at,next_check_at) values '
            + f"({literal(H1)},1,now()-interval '10 days',now()-interval '10 days',now()-interval '1 minute'),"
            + f"({literal(H2)},1,now()-interval '10 days',now()-interval '10 days',now()-interval '1 minute'),"
            + f"({literal(H3)},1,now()-interval '10 days',now()-interval '10 days',now()-interval '1 minute');"
        )
        assert value("select count(*) from public.qa_candidates where status in ('dispatched','running')") == 0

        # RED: before migration, offline claim RPC does not exist and existing claim rejects no active QA run.
        denied(
            f"select public.claim_qa_installer_security_rechecks_offline({literal(SECRET)}, 1)",
            r'does not exist',
            role='anon',
        )
        denied(
            f"select public.claim_qa_installer_security_rechecks({literal(SECRET)}, {literal(CID1)}, 1)",
            r'Daily installer lookup requires an active QA run',
            role='anon',
        )
        print('RED offline held-installer claim absent before migration', flush=True)

        # GREEN: apply the additive migration.
        run('begin;\n' + read_migration(MIGRATION) + '\ncommit;')

        # Wrong secret rejected.
        denied(
            "select public.claim_qa_installer_security_rechecks_offline('wrong-secret', 1)",
            r'QA authentication rejected',
            role='anon',
        )
        denied(
            "select public.claim_qa_installer_security_rechecks_offline('wrong-secret', 1)",
            r'QA authentication rejected',
            role='service_role',
        )

        # Grants/revokes match existing claim: authenticated denied.
        denied(
            f"select public.claim_qa_installer_security_rechecks_offline({literal(SECRET)}, 1)",
            r'permission denied',
            role='authenticated',
        )

        # Limit bounds: 3, 0, and null rejected.
        for bad_limit in ('3', '0', 'null'):
            denied(
                f"select public.claim_qa_installer_security_rechecks_offline({literal(SECRET)}, {bad_limit})",
                r'Invalid daily lookup limit',
                role='anon',
            )

        # Claims due held rows with no active QA run, ordered by priority desc.
        first = value(
            f"select public.claim_qa_installer_security_rechecks_offline({literal(SECRET)}, 2)",
            role='anon',
        )
        assert len(first) == 2, first
        assert [row['sha256'] for row in first] == [H1, H2], first
        for row in first:
            uuid.UUID(row['lease'])
            hold_state = value(
                f"select jsonb_build_object("
                f"'lease', recheck_lease::text,"
                f"'lease_live', recheck_lease_expires_at > now(),"
                f"'retry_hours', extract(epoch from next_check_at - now()) / 3600.0,"
                f"'checked', checked_at is not null"
                f") from public.qa_installer_security_holds where sha256={literal(row['sha256'])}"
            )
            assert hold_state['lease'] == row['lease'], hold_state
            assert hold_state['lease_live'] is True, hold_state
            assert 1.5 <= hold_state['retry_hours'] <= 2.1, hold_state
            assert hold_state['checked'] is True, hold_state

        # Lease + retry horizon prevent a second immediate claim of H1 or H2; only H3 remains.
        second = value(
            f"select public.claim_qa_installer_security_rechecks_offline({literal(SECRET)}, 2)",
            role='service_role',
        )
        assert len(second) == 1 and second[0]['sha256'] == H3, second
        uuid.UUID(second[0]['lease'])

        # Third immediate claim returns empty array.
        third = value(
            f"select public.claim_qa_installer_security_rechecks_offline({literal(SECRET)}, 2)",
            role='anon',
        )
        assert third == [], third

        # Existing claim function remains unmodified and still requires an active QA run.
        denied(
            f"select public.claim_qa_installer_security_rechecks({literal(SECRET)}, {literal(CID1)}, 1)",
            r'Daily installer lookup requires an active QA run',
            role='anon',
        )
        print('PASS PG17 offline held-installer VT recheck claim contract', flush=True)
    finally:
        sql('drop database ' + database + ' with (force)', database='postgres', role=None)


if __name__ == '__main__':
    t = runpy.run_path(str(ROOT / 'scripts/qa-automation/vt-ledger-postgres.test.py'))
    if not re.fullmatch(r'[a-f0-9]{12,64}', t['CONTAINER']):
        raise ValueError('Only the Actions PG17 service container is accepted')
    ports = subprocess.run(
        ['docker', 'inspect', '--format', '{{json .HostConfig.PortBindings}}', t['CONTAINER']],
        capture_output=True, text=True, check=True, env=t['ENV'], timeout=10,
    )
    assert json.loads(ports.stdout) in (None, {})
    contracts(t['sql'])
