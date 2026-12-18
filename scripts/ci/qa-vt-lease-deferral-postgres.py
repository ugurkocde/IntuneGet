"""Lease-bound VirusTotal rate-limit deferral contract on disposable PG17 only."""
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
MIGRATION = '20261217040000_qa_vt_lease_deferral.sql'
SIGNATURE = 'public.defer_qa_vt_lease_requests_until(text,uuid,uuid,timestamptz)'
PREREQUISITES_BEFORE_PINS = [
    '20261011075101_qa_guarded_diagnostic_retests',
    '20260714201549_installer_preflight_health',
    '20261012153307_qa_installer_security_holds',
    '20261016190552_qa_vt_coverage_holds_and_quota',
    '20261016201507_qa_vt_positive_hold_upgrade',
    '20261016210756_qa_vt_public_submission_bridge',
    '20261017005156_qa_vt_metadata_rechecks',
    '20261017032327_qa_vt_ledger_acl',
    '20261017142911_qa_vt_submission_dispatch_binding',
    '20261017162556_qa_vt_terminal_lookup_proof',
    '20261017162626_qa_vt_terminal_verdict_completion',
    '20261018044857_qa_vt_terminal_metadata_admission',
    '20261018104456_qa_vt_terminal_newer_index',
    '20261018130856_qa_vt_fair_metadata_selection',
    '20261018140859_qa_vt_metadata_drain',
    '20261018163200_qa_vt_preflight_priority',
    '20261018183000_qa_vt_upload_url_recovery',
    '20261018230638_qa_vt_post_analysis_hash_recheck',
    '20261019024840_qa_vt_post_upload_priority',
]
PREREQUISITES_AFTER_PINS = [
    '20261018011340_qa_vt_result_record_refresh',
    '20261019045306_qa_vt_analysis_record_refresh',
    '20261019105229_qa_dependency_execution_receipts',
    '20261019125457_qa_vt_dependency_lookup',
    '20261019141403_qa_vt_dependency_admission_bound',
    '20261212213455_qa_vt_dependency_recheck_reopen',
    '20261022132553_qa_installer_recheck_customer_cadence',
    '20261023022120_qa_vt_active_candidate_completion',
    '20261024002955_qa_vt_metadata_public_capability',
    '20261209220000_qa_installer_recheck_setbased_demand',
    '20261210010000_qa_vt_recheck_completion_requeue_conflict',
    '20261210120000_qa_installer_recheck_abandoned_lease_retry',
    '20261212213844_qa_vt_recheck_headroom',
    '20261216213704_qa_vt_offline_held_recheck_claim',
    '20261216222934_qa_vt_offline_lease_reservation',
]
SECRET = 'local-fixture-only'
H1 = 'a' * 64
H2 = 'b' * 64
H_RUN = 'c' * 64
CID1 = '11111111-1111-4111-8111-111111111111'
CID2 = '22222222-2222-4222-8222-222222222222'
CID_RUN = '33333333-3333-4333-8333-333333333333'


def literal(value):
    return "'" + value.replace("'", "''") + "'"


def read_migration(name):
    filename = name if name.endswith('.sql') else name + '.sql'
    return (MIGRATIONS / filename).read_text().replace('\r\n', '\n')


def build_base_fixture_sql():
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
    statements += [read_migration(name).rstrip().rstrip(';') + ';' for name in PREREQUISITES_BEFORE_PINS]
    return '\n'.join(statements)


def contracts(sql):
    database = 'vt_lease_defer_' + uuid.uuid4().hex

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
        run(build_base_fixture_sql())

        pilot_patch = read_migration('20261110134102_qa_defender_pilot_no_upload')
        pilot_pin = 'cd14fa085865af02c1b5f3b0ac1401352f2297ff26a6204d3e92d3f74b236602'
        assert pilot_patch.count(pilot_pin) == 1
        fixture_pin = value(
            "select encode(extensions.digest(pg_get_functiondef("
            "'public.reserve_qa_vt_candidate_request(text,uuid,text,text,uuid)'::regprocedure),'sha256'),'hex')"
        )
        run(pilot_patch.replace(pilot_pin, fixture_pin))

        static_patch = read_migration('20261111044500_qa_reader_static_scan_reservation')
        for signature, prod_pin in (
            ('reserve_qa_vt_candidate_request(text,uuid,text,text,uuid)',
             'd82f5cd1df5c869f330f267988052c6c9d0bd2f82a705d4430fcb41b3d19455c'),
            ('report_qa_vt_candidate_rate_limit(text,uuid,uuid,timestamptz)',
             'ffaaf313f296124c509c6e0bd38c2827df2a54a3a403488eb723ca296bb89e7f'),
        ):
            assert static_patch.count(prod_pin) == 1
            fixture_pin = value(
                'select encode(extensions.digest(pg_get_functiondef('
                + literal('public.' + signature) + "::regprocedure),'sha256'),'hex')"
            )
            static_patch = static_patch.replace(prod_pin, fixture_pin)
        run(static_patch)

        for name in PREREQUISITES_AFTER_PINS:
            run(read_migration(name))

        # Match production: qa_candidates has RLS enabled with zero anon policies.
        run('alter table public.qa_candidates enable row level security;')
        run('revoke all on public.qa_candidates from public, anon, authenticated;')

        # Seed two held installers with error candidates, plus one running candidate for non-lease reservation test.
        run(
            'insert into public.qa_candidates(id,winget_id,version,architecture,status,test_level,installer_sha256,priority,failure_summary,enqueued_at) values '
            + f"({literal(CID1)},'Vendor.One','1.0','x64','error','psadt-package',{literal(H1)},10,'VirusTotal: 1 engine flagged, rechecking daily',now()),"
            + f"({literal(CID2)},'Vendor.Two','1.0','x64','error','psadt-package',{literal(H2)},5,'VirusTotal: 1 engine flagged, rechecking daily',now()),"
            + f"({literal(CID_RUN)},'Vendor.Run','1.0','x64','running','psadt-package',{literal(H_RUN)},1,null,now());"
        )
        run(
            'insert into public.qa_installer_security_holds(sha256,malicious_verdicts,first_held_at,verdict_at,next_check_at) values '
            + f"({literal(H1)},1,now()-interval '10 days',now()-interval '10 days',now()-interval '1 minute'),"
            + f"({literal(H2)},1,now()-interval '10 days',now()-interval '10 days',now()-interval '1 minute');"
        )

        # Claim offline leases as anon and reserve one offline lookup (candidate_id = null).
        claimed = value(
            f'select public.claim_qa_installer_security_rechecks_offline({literal(SECRET)}, 2)',
            role='anon',
        )
        assert [row['sha256'] for row in claimed] == [H1, H2], claimed
        lease1, lease2 = claimed[0]['lease'], claimed[1]['lease']

        res1 = value(
            f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, null, {literal(H1)}, 'hash_lookup', {literal(lease1)}::uuid)",
            role='anon',
        )['reservationId']
        res_run = value(
            f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, {literal(CID_RUN)}::uuid, {literal(H_RUN)}, 'hash_lookup', null)",
            role='anon',
        )['reservationId']

        # RED: before migration, candidate-bound defer rejects null candidate_id and lease-bound defer does not exist.
        denied(
            f"select public.defer_qa_vt_candidate_requests_until({literal(SECRET)}, null, {literal(res1)}::uuid, now()+interval '5 minutes')",
            r'QA VirusTotal reservation owner rejected',
            role='anon',
        )
        denied(
            f"select public.defer_qa_vt_lease_requests_until({literal(SECRET)}, {literal(lease1)}::uuid, {literal(res1)}::uuid, now()+interval '5 minutes')",
            r'does not exist',
            role='anon',
        )
        assert value('select blocked_until from public.qa_vt_request_budget where id=true') is None
        print('RED lease-bound deferral missing and candidate-bound deferral rejects null owner before migration', flush=True)

        # GREEN: apply migration and verify ACL, security settings, ownership, deadline bounds and blocking effect.
        run('begin;\n' + read_migration(MIGRATION) + '\ncommit;')

        assert value(f"select has_function_privilege('anon', {literal(SIGNATURE)}, 'EXECUTE')") is True
        assert value(f"select has_function_privilege('authenticated', {literal(SIGNATURE)}, 'EXECUTE')") is False
        assert value(f"select has_function_privilege('service_role', {literal(SIGNATURE)}, 'EXECUTE')") is False
        assert value(f"select prosecdef and proconfig = ARRAY['search_path=\"\"'] from pg_proc where oid={literal(SIGNATURE)}::regprocedure") is True
        assert value("select has_table_privilege('anon', 'public.qa_candidates', 'SELECT')") is False

        for role in ('authenticated', 'service_role'):
            denied(
                f"select public.defer_qa_vt_lease_requests_until({literal(SECRET)}, {literal(lease1)}::uuid, {literal(res1)}::uuid, now()+interval '5 minutes')",
                r'permission denied',
                role=role,
            )

        # Wrong secret rejected.
        denied(
            f"select public.defer_qa_vt_lease_requests_until('wrong-secret', {literal(lease1)}::uuid, {literal(res1)}::uuid, now()+interval '5 minutes')",
            r'QA authentication rejected',
            role='anon',
        )

        # Wrong lease, null lease, null reservation, and non-leased reservation rejected.
        for lease_expr, res_expr in (
            (f'{literal(lease2)}::uuid', f'{literal(res1)}::uuid'),
            (f'{literal(str(uuid.uuid4()))}::uuid', f'{literal(res1)}::uuid'),
            ('null::uuid', f'{literal(res1)}::uuid'),
            (f'{literal(lease1)}::uuid', 'null::uuid'),
            (f'{literal(lease1)}::uuid', f'{literal(res_run)}::uuid'),
        ):
            denied(
                f"select public.defer_qa_vt_lease_requests_until({literal(SECRET)}, {lease_expr}, {res_expr}, now()+interval '5 minutes')",
                r'QA VirusTotal reservation owner rejected',
                role='anon',
            )

        # Invalid retry deadlines rejected.
        for retry_expr in ('null::timestamptz', "now()-interval '1 minute'", "now()+interval '32 days'"):
            denied(
                f"select public.defer_qa_vt_lease_requests_until({literal(SECRET)}, {literal(lease1)}::uuid, {literal(res1)}::uuid, {retry_expr})",
                r'Invalid VirusTotal retry deadline',
                role='anon',
            )
        assert value('select blocked_until from public.qa_vt_request_budget where id=true') is None

        # Valid lease-bound deferral records blocked_until and blocks subsequent reservations (including vt-public).
        run(
            f"select public.defer_qa_vt_lease_requests_until({literal(SECRET)}, {literal(lease1)}::uuid, {literal(res1)}::uuid, now()+interval '5 minutes')",
            role='anon',
        )
        blocked_first = value('select to_json(blocked_until) from public.qa_vt_request_budget where id=true')
        assert blocked_first is not None
        blocked_secs = value('select extract(epoch from blocked_until - now()) from public.qa_vt_request_budget where id=true')
        assert 290 <= blocked_secs <= 310, blocked_secs

        blocked_reply = value(
            f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, null, {literal(H2)}, 'hash_lookup', {literal(lease2)}::uuid)",
            role='anon',
        )
        assert blocked_reply['reservationId'] is None and blocked_reply['retryAt'] == blocked_first, blocked_reply
        public_blocked = value(
            f"select public.reserve_qa_vt_request({literal(H_RUN)}, 'hash_lookup')",
            role='service_role',
        )
        assert public_blocked['reservationId'] is None and public_blocked['retryAt'] == blocked_first, public_blocked

        # Monotonicity: earlier deadline never shrinks blocked_until; later deadline extends it.
        run(
            f"select public.defer_qa_vt_lease_requests_until({literal(SECRET)}, {literal(lease1)}::uuid, {literal(res1)}::uuid, now()+interval '2 minutes')",
            role='anon',
        )
        assert value('select to_json(blocked_until) from public.qa_vt_request_budget where id=true') == blocked_first
        run(
            f"select public.defer_qa_vt_lease_requests_until({literal(SECRET)}, {literal(lease1)}::uuid, {literal(res1)}::uuid, now()+interval '10 minutes')",
            role='anon',
        )
        blocked_second = value('select to_json(blocked_until) from public.qa_vt_request_budget where id=true')
        assert value(f'select blocked_until > {literal(blocked_first)}::timestamptz from public.qa_vt_request_budget where id=true') is True, (blocked_first, blocked_second)

        # Stale reservation outside the 10-minute window is rejected.
        run(f"update public.qa_vt_requests set reserved_at=now()-interval '11 minutes' where id={literal(res1)}::uuid")
        denied(
            f"select public.defer_qa_vt_lease_requests_until({literal(SECRET)}, {literal(lease1)}::uuid, {literal(res1)}::uuid, now()+interval '15 minutes')",
            r'VirusTotal request reservation unavailable',
            role='anon',
        )

        print('PASS PG17 lease-bound VT rate-limit deferral ACL, ownership, monotonicity and blocking contract', flush=True)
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
