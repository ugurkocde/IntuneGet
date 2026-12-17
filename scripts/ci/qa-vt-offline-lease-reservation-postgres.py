"""Offline leased held-installer VT hash_lookup reservation contract on disposable PG17 only."""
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
MIGRATION = '20261216222934_qa_vt_offline_lease_reservation.sql'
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
]
SECRET = 'local-fixture-only'
H1 = 'a' * 64
H2 = 'b' * 64
H3 = 'c' * 64
H_FILL = 'd' * 64
CID1 = '11111111-1111-4111-8111-111111111111'
CID2 = '22222222-2222-4222-8222-222222222222'
CID3 = '33333333-3333-4333-8333-333333333333'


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
    database = 'vt_offline_lease_' + uuid.uuid4().hex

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

        # Apply the two source-pinned historical patches (normalizing only the disposable fixture pin).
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

        # Seed held installers with only error candidates (zero active QA runs).
        run(
            'insert into public.qa_candidates(id,winget_id,version,architecture,status,test_level,installer_sha256,priority,failure_summary,enqueued_at) values '
            + f"({literal(CID1)},'Vendor.One','1.0','x64','error','psadt-package',{literal(H1)},10,'VirusTotal: 1 engine flagged, rechecking daily',now()),"
            + f"({literal(CID2)},'Vendor.Two','1.0','x64','error','psadt-package',{literal(H2)},5,'VirusTotal: 1 engine flagged, rechecking daily',now()),"
            + f"({literal(CID3)},'Vendor.Three','1.0','x64','error','psadt-package',{literal(H3)},1,'VirusTotal: 1 engine flagged, rechecking daily',now());"
        )
        run(
            'insert into public.qa_installer_security_holds(sha256,malicious_verdicts,first_held_at,verdict_at,next_check_at) values '
            + f"({literal(H1)},1,now()-interval '10 days',now()-interval '10 days',now()-interval '1 minute'),"
            + f"({literal(H2)},1,now()-interval '10 days',now()-interval '10 days',now()-interval '1 minute'),"
            + f"({literal(H3)},1,now()-interval '10 days',now()-interval '10 days',now()-interval '1 minute');"
        )
        assert value("select count(*) from public.qa_candidates where status in ('dispatched','running')") == 0

        # Claim offline leases with zero active QA candidates.
        claimed = value(
            f'select public.claim_qa_installer_security_rechecks_offline({literal(SECRET)}, 2)',
            role='anon',
        )
        assert [row['sha256'] for row in claimed] == [H1, H2], claimed
        lease1, lease2 = claimed[0]['lease'], claimed[1]['lease']
        claimed3 = value(
            f'select public.claim_qa_installer_security_rechecks_offline({literal(SECRET)}, 1)',
            role='anon',
        )
        assert len(claimed3) == 1 and claimed3[0]['sha256'] == H3, claimed3
        lease3 = claimed3[0]['lease']

        # RED: before migration, offline leased hash_lookup is rejected with no active candidate.
        denied(
            f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, null, {literal(H1)}, 'hash_lookup', {literal(lease1)}::uuid)",
            r'QA VirusTotal request binding rejected',
            role='anon',
        )
        denied(
            f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, {literal(CID1)}::uuid, {literal(H1)}, 'hash_lookup', {literal(lease1)}::uuid)",
            r'QA VirusTotal request binding rejected',
            role='service_role',
        )
        props_query = (
            "select jsonb_build_array(proowner,proacl::text,prosecdef,proconfig,provolatile) "
            "from pg_proc where oid='public.reserve_qa_vt_candidate_request(text,uuid,text,text,uuid)'::regprocedure"
        )
        props_before = value(props_query)
        print('RED offline leased hash_lookup rejected before migration', flush=True)

        # GREEN: apply the additive migration and verify identical properties/ACL.
        run('begin;\n' + read_migration(MIGRATION) + '\ncommit;')
        assert value(props_query) == props_before
        denied(
            f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, null, {literal(H1)}, 'hash_lookup', {literal(lease1)}::uuid)",
            r'permission denied',
            role='authenticated',
        )
        denied(
            f"select public.reserve_qa_vt_candidate_request('wrong-secret', null, {literal(H1)}, 'hash_lookup', {literal(lease1)}::uuid)",
            r'QA authentication rejected',
            role='anon',
        )

        # 1. Offline leased hash_lookup succeeds with null candidate_id and zero active candidates.
        res1 = value(
            f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, null, {literal(H1)}, 'hash_lookup', {literal(lease1)}::uuid)",
            role='anon',
        )
        assert res1['reservationId'] and res1['retryAt'] is None, res1
        uuid.UUID(res1['reservationId'])
        req1 = value(
            f"select jsonb_build_object('sha256',sha256,'op',operation,'cid',candidate_id,'lease',recheck_lease::text) "
            f"from public.qa_vt_requests where id={literal(res1['reservationId'])}::uuid"
        )
        assert req1 == {'sha256': H1, 'op': 'hash_lookup', 'cid': None, 'lease': lease1}, req1
        hold1_hours = value(
            f"select extract(epoch from next_check_at - now()) / 3600.0 "
            f"from public.qa_installer_security_holds where sha256={literal(H1)}"
        )
        assert 23.5 <= hold1_hours <= 24.1, hold1_hours

        # Single-use lease: redeeming the same lease a second time is rejected.
        denied(
            f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, null, {literal(H1)}, 'hash_lookup', {literal(lease1)}::uuid)",
            r'QA VirusTotal recheck lease rejected',
            role='anon',
        )

        # 2. Offline leased hash_lookup also succeeds when passing the non-active error candidate_id.
        res2 = value(
            f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, {literal(CID2)}::uuid, {literal(H2)}, 'hash_lookup', {literal(lease2)}::uuid)",
            role='service_role',
        )
        assert res2['reservationId'] and res2['retryAt'] is None, res2
        req2 = value(
            f"select jsonb_build_object('sha256',sha256,'op',operation,'cid',candidate_id::text,'lease',recheck_lease::text) "
            f"from public.qa_vt_requests where id={literal(res2['reservationId'])}::uuid"
        )
        assert req2 == {'sha256': H2, 'op': 'hash_lookup', 'cid': CID2, 'lease': lease2}, req2

        # 3. Wrong lease and mismatched hash/lease are rejected.
        wrong_lease = str(uuid.uuid4())
        denied(
            f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, null, {literal(H3)}, 'hash_lookup', {literal(wrong_lease)}::uuid)",
            r'QA VirusTotal request binding rejected',
            role='anon',
        )
        denied(
            f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, {literal(CID3)}::uuid, {literal(H3)}, 'hash_lookup', {literal(wrong_lease)}::uuid)",
            r'QA VirusTotal request binding rejected',
            role='anon',
        )
        denied(
            f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, null, {literal(H3)}, 'hash_lookup', {literal(lease1)}::uuid)",
            r'QA VirusTotal request binding rejected',
            role='anon',
        )

        # 4. Non-lease call with no active candidate is still rejected.
        denied(
            f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, null, {literal(H3)}, 'hash_lookup', null)",
            r'QA VirusTotal request binding rejected',
            role='anon',
        )
        denied(
            f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, {literal(CID3)}::uuid, {literal(H3)}, 'hash_lookup', null)",
            r'QA VirusTotal request binding rejected',
            role='anon',
        )

        # 5. Upload and analysis operations without an active candidate are still rejected (even with a live lease).
        for op in ('upload_url', 'upload', 'analysis_lookup'):
            denied(
                f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, null, {literal(H3)}, {literal(op)}, {literal(lease3)}::uuid)",
                r'QA VirusTotal request binding rejected',
                role='anon',
            )
            denied(
                f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, {literal(CID3)}::uuid, {literal(H3)}, {literal(op)}, null)",
                r'QA VirusTotal request binding rejected',
                role='anon',
            )

        # 6. Shared quota and 300-request recheck headroom are still enforced.
        run(
            f"insert into public.qa_vt_requests(sha256,operation,reserved_at) "
            f"select {literal(H_FILL)},'hash_lookup',now()-interval '2 hours' from generate_series(1,298)"
        )
        headroom = value(
            f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, null, {literal(H3)}, 'hash_lookup', {literal(lease3)}::uuid)",
            role='anon',
        )
        assert headroom['reservationId'] is None and headroom['retryAt'] is not None, headroom
        assert value(f"select count(*) from public.qa_vt_requests where recheck_lease={literal(lease3)}::uuid") == 0
        run(f'delete from public.qa_vt_requests where sha256={literal(H_FILL)}')

        # 7. Expired lease is rejected.
        run(
            f"update public.qa_installer_security_holds set recheck_lease_expires_at=now()-interval '1 second' "
            f"where sha256={literal(H3)}"
        )
        denied(
            f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, null, {literal(H3)}, 'hash_lookup', {literal(lease3)}::uuid)",
            r'QA VirusTotal request binding rejected',
            role='anon',
        )
        denied(
            f"select public.reserve_qa_vt_candidate_request({literal(SECRET)}, {literal(CID3)}::uuid, {literal(H3)}, 'hash_lookup', {literal(lease3)}::uuid)",
            r'QA VirusTotal request binding rejected',
            role='anon',
        )

        # 8. Complete the leased offline recheck via complete_qa_installer_security_recheck.
        completed = value(
            f"select public.complete_qa_installer_security_recheck({literal(SECRET)}, {literal(H1)}, {literal(lease1)}::uuid, 0, 0, 70, now()-interval '1 minute')",
            role='anon',
        )
        assert completed is True, completed
        after_complete = value(
            f"select jsonb_build_object("
            f"'released', released_at is not null,"
            f"'lease_cleared', recheck_lease is null and recheck_lease_expires_at is null"
            f") from public.qa_installer_security_holds where sha256={literal(H1)}"
        )
        assert after_complete == {'released': True, 'lease_cleared': True}, after_complete
        assert value(
            f"select status='found' and malicious=0 and total_engines=70 and engine_count_version=2 "
            f"from public.catalog_file_reputation where sha256={literal(H1)}"
        ) is True
        assert value(f'select status from public.qa_candidates where id={literal(CID1)}::uuid') == 'queued'

        print('PASS PG17 offline leased VT hash_lookup reservation and completion contract', flush=True)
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
