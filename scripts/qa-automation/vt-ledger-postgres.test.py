"""Real PostgreSQL concurrency contracts using the existing historical fixtures.

Only the disposable Actions service is reachable. This does not prove that live
production callers have drained; that requires a separate deployment observation.
"""
import concurrent.futures
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import threading
import time
import uuid

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = Path(__file__).resolve().parent / "fixtures"
MIGRATIONS = ROOT / "supabase" / "migrations"
PREREQUISITES = ["20260714201549_installer_preflight_health",
                 "20261012153307_qa_installer_security_holds"]
LEDGER = ["20261016190552_qa_vt_coverage_holds_and_quota",
          "20261016201507_qa_vt_positive_hold_upgrade",
          "20261016210756_qa_vt_public_submission_bridge",
          "20261017005156_qa_vt_metadata_rechecks",
          "20261017032327_qa_vt_ledger_acl",
          "20261017142911_qa_vt_submission_dispatch_binding",
          "20261017162556_qa_vt_terminal_lookup_proof",
          "20261017162626_qa_vt_terminal_verdict_completion"]
SECRET = "local-fixture-only"
CID = "11111111-1111-4111-8111-111111111111"
MID = "22222222-2222-4222-8222-222222222222"
LEASE = "33333333-3333-4333-8333-333333333333"
HASH = "a" * 64
PROFILE = "B" * 64
CONTAINER = os.environ.get("PG_TEST_CONTAINER", "")
ENV = {k: os.environ[k] for k in ("PATH", "HOME", "LANG") if k in os.environ}
DB = "vt_contract_" + uuid.uuid4().hex


def literal(value):
    return "'" + value.replace("'", "''") + "'"


def migration(name):
    return (MIGRATIONS / (name + ".sql")).read_text().replace("\r\n", "\n")


def command(database=DB, application="vt-contract"):
    return ["docker", "exec", "-i", "--env", "PGAPPNAME=" + application,
            CONTAINER, "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1",
            "-U", "postgres", "-d", database]


def sql(text, role="fixture_owner", database=DB, check=True, application="vt-contract"):
    prefix = "set statement_timeout='10s';set lock_timeout='5s';"
    if role:
        if role not in ("fixture_owner", "service_role", "anon", "authenticated"):
            raise ValueError("Unexpected fixture role")
        prefix += "set role " + role + ";"
    result = subprocess.run(command(database, application), input=prefix + text,
                            text=True, capture_output=True, env=ENV, timeout=20)
    if check and result.returncode:
        raise AssertionError(result.stderr)
    return result


def value(query, role="fixture_owner"):
    row = json.loads(sql("select row_to_json(v) from (" + query + ") v", role).stdout.strip())
    assert len(row) == 1
    return next(iter(row.values()))


def denied(query, pattern, role="service_role"):
    result = sql(query, role, check=False)
    assert result.returncode and re.search(pattern, result.stderr), result.stderr


def fixture():
    # Reuse the JSON schema/functions and historical migrations from
    # installer-security-fixture.ts. No production schema or data is downloaded.
    statements = []
    for table in json.loads((FIXTURES / "diagnostic-retest-schema.json").read_text()):
        assert re.fullmatch(r"public\.[a-z_]+", table["name"])
        columns = []
        for column in table["columns"]:
            assert re.fullmatch(r"[a-z_][a-z0-9_]*", column["name"])
            kind = column["data_type"]
            if kind == "ARRAY":
                kind = column["format"][1:] + "[]"
            elif kind == "USER-DEFINED":
                kind = "text"
            columns.append('"' + column["name"] + '" ' + kind +
                           (" default gen_random_uuid()" if column["name"] == "id" and kind == "uuid" else ""))
        if any(c["name"] == "id" for c in table["columns"]):
            columns.append("primary key(id)")
        if table["name"] == "public.qa_repair_requests":
            columns.append("unique(candidate_id)")
        statements.append("create table " + table["name"] + " (" + ",".join(columns) + ");")
    statements.append("create table public.catalog_file_reputation(sha256 text primary key,status text,malicious integer,suspicious integer,total_engines integer,analyzed_at timestamptz,checked_at timestamptz,retry_after timestamptz,engine_count_version integer);")
    statements.append("grant usage on schema public,extensions to service_role;grant all on all tables in schema public to service_role;")
    # Match Supabase's inherited grants so migration revocations are exercised,
    # rather than mistaking a missing schema grant for table ACL protection.
    statements.append("grant usage on schema public to anon,authenticated;"
                      "alter default privileges in schema public grant all on tables to anon,authenticated,service_role;"
                      "alter default privileges in schema public grant all on functions to anon,authenticated,service_role;")
    baseline = json.loads((FIXTURES / "diagnostic-retest-functions.json").read_text())
    reporter, count = re.subn(r"expected_secret_hash constant text := '[a-f0-9]{64}'",
                             "expected_secret_hash constant text := '" + hashlib.sha256(SECRET.encode()).hexdigest() + "'",
                             baseline["reporter"].replace("\r\n", "\n"))
    assert count == 1
    # PGlite accepts each function at EOF without a terminator; psql needs a
    # separator when those same fixture definitions share one stdin stream.
    statements += [baseline["claimant"].rstrip() + ";\n", reporter.rstrip() + ";\n",
                   migration("20261011075101_qa_guarded_diagnostic_retests")]
    statements += [migration(name) for name in PREREQUISITES]
    sql("\n".join(statements))


def parallel(queries, role="service_role"):
    barrier = threading.Barrier(len(queries))
    def run(query):
        barrier.wait(timeout=10)
        return sql(query, role, check=False)
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(queries)) as pool:
        return list(pool.map(run, queries))


def reset():
    sql("truncate qa_vt_requests,qa_vt_metadata_rechecks,qa_vt_submission_intents;"
        "update qa_vt_request_budget set blocked_until=null;delete from qa_candidates;")


def candidate(candidate_id=CID, status="running", hash_value=HASH):
    sql("insert into qa_candidates(id,status,test_level,installer_sha256,package_profile_sha256,github_run_id,phase,finished_at) values(" +
        ",".join(map(literal, [candidate_id, status, "psadt-package", hash_value, PROFILE, "12345", "publishing"])) +
        "," + ("null" if status == "running" else "now()") + ")")
    sql("update qa_candidates set winget_id='Fixture.App',version='1',architecture='x64',"
        "installer_url='https://example.invalid/installer',attempts=1,dispatched_at=now(),enqueued_at=now() "
        "where id=" + literal(candidate_id))


def reserve():
    return "select reserve_qa_vt_request('" + HASH + "','hash_lookup')"


def wait_for(query):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if value(query, role=None):
            return
        time.sleep(.05)
    raise AssertionError("Separate-session barrier timed out")


@contextmanager
def transaction(text, application, role="service_role", database=DB):
    session = subprocess.Popen(command(database, application), stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=ENV)
    try:
        session.stdin.write("set statement_timeout='10s';set lock_timeout='5s';set role " + role +
                            ";begin;" + text + ";\n")
        session.stdin.flush()
        wait_for("select exists(select 1 from pg_stat_activity where application_name=" +
                 literal(application) + " and state='idle in transaction')")
        yield session
    finally:
        if session.poll() is None:
            try:
                session.stdin.write("rollback;\n\\q\n")
                session.stdin.flush()
            except OSError:
                pass  # The reader may exit first; communicate still drains and reaps.
        try:
            session.communicate(timeout=15)
        except subprocess.TimeoutExpired:
            session.kill()
            session.communicate(timeout=5)


def terminal_admission_dispatch_lock_contract():
    for name in ('20261213065131_qa_vt_hold_metadata_admission',
                 '20261213090000_qa_vt_revert_hold_metadata_admission'):
        sql(migration(name))

    sql("truncate public.qa_vt_upload_url_recovery_grants, public.qa_vt_requests, "
        "public.qa_vt_metadata_rechecks, public.qa_vt_submission_intents, public.qa_vt_dependency_rechecks;"
        "delete from public.packaging_jobs;delete from public.qa_candidates;")
    candidate(status="error")
    queue_count = "select count(*) from public.qa_vt_metadata_rechecks"
    admission = "select public.admit_qa_vt_terminal_metadata_rechecks(" + literal(SECRET) + ")"

    def admit_while_dispatch_is_locked():
        with transaction("select pg_advisory_xact_lock(hashtextextended('intuneget-qa-dispatch',0))",
                         "vt-terminal-admission-dispatch"):
            return sql("\n\\set VERBOSITY verbose\nset lock_timeout='1s';" + admission,
                       role="service_role", check=False)

    before = admit_while_dispatch_is_locked()
    assert before.returncode != 0 and "55P03: canceling statement due to lock timeout" in before.stderr, before
    print("FAIL before try-lock migration (expected): " + before.stderr.splitlines()[0])
    assert value(queue_count) == 0

    sql(migration('20261217130000_qa_vt_admission_try_lock'))
    after = admit_while_dispatch_is_locked()
    assert after.returncode == 0 and after.stdout.strip() == "0", after
    assert value(queue_count) == 0
    assert value(admission, role="service_role") == 1
    assert value(queue_count) == 1
    assert value(admission, role="service_role") == 0
    print("PASS after try-lock migration: contention returned 0 under a 1s lock timeout; "
          "uncontended admission returned 1, then 0 on retry")


def contracts():
    assert 170000 <= value("select current_setting('server_version_num')::int") < 180000
    assert value("select not rolsuper from pg_roles where rolname='fixture_owner'")
    fixture()
    # A positive security hold must survive both rollback and commit.
    sql("insert into qa_installer_security_holds(sha256,malicious_verdicts) values(repeat('f',64),3)")
    sql("insert into qa_installer_security_holds(sha256,malicious_verdicts) select encode(extensions.digest('synthetic-hold-'||n,'sha256'),'hex'),1 from generate_series(1,1142) n")
    hold_query = "select row_to_json(h) from qa_installer_security_holds h order by sha256"
    hold = sql(hold_query).stdout
    ddl = "\n".join(migration(name) for name in LEDGER)
    for ending in ("rollback", "commit"):
        session = subprocess.Popen(command(application="vt-ddl"), stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=ENV)
        try:
            session.stdin.write("set statement_timeout='10s';set lock_timeout='5s';set role fixture_owner;begin;" + ddl + "\nselect 'DDL_READY';\n")
            session.stdin.flush()
            # The separate session proves uncommitted DDL is invisible.
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                if value("select exists(select 1 from pg_stat_activity where application_name='vt-ddl' and state='idle in transaction')", role=None):
                    break
                if session.poll() is not None:
                    raise AssertionError(session.stderr.read())
                time.sleep(.05)
            else:
                raise AssertionError("DDL session did not reach its barrier")
            assert value("select to_regclass('public.qa_vt_requests') is null")
            session.stdin.write(ending + ";\n\\q\n")
            session.stdin.flush()
            output, error = session.communicate(timeout=15)
            assert session.returncode == 0 and "DDL_READY" in output, error
        finally:
            if session.poll() is None:
                session.kill()
                session.communicate(timeout=5)
        assert value("select (to_regclass('public.qa_vt_requests') is not null)") == (ending == "commit")
        assert sql(hold_query).stdout == hold
    print("PASS PG17 transactional migration visibility, rollback and positive hold preservation")
    # This is a synthetic tracked caller, not proof about unmetered production
    # requests. Its transaction must drain before a later reservation proceeds.
    with transaction("select pg_advisory_xact_lock(hashtextextended('intuneget-vt-request-budget',0));"
                     "insert into qa_vt_requests(sha256,operation) values(repeat('a',64),'hash_lookup')",
                     "vt-drain") as session:
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            waiting = pool.submit(sql, reserve(), "service_role", DB, True, "vt-reserve-wait")
            wait_for("select exists(select 1 from pg_stat_activity where application_name='vt-reserve-wait' and wait_event='advisory')")
            assert not waiting.done()
            session.stdin.write("commit;\n\\q\n")
            session.stdin.flush()
            assert json.loads(waiting.result(timeout=15).stdout)["reservationId"]
    assert value("select count(*) from qa_vt_requests") == 2
    reset()
    print("PASS real lock wait and synthetic tracked caller drain before admission")
    timeout = sql("begin;set local transaction_timeout='100ms';select pg_sleep(.5);commit", role=None, check=False)
    assert timeout.returncode and "transaction timeout" in timeout.stderr
    assert not value("select exists(select 1 from pg_stat_activity where datname=current_database() and state='idle in transaction')", role=None)
    print("PASS PostgreSQL17 transaction timeout terminates its backend")
    # Every path uses the same global cap, including direct invoker requests.
    rows = parallel([reserve()] * 8)
    assert all(r.returncode == 0 for r in rows), [r.stderr for r in rows]
    replies = [json.loads(r.stdout) for r in rows]
    assert sum(bool(r["reservationId"]) for r in replies) == 4
    deadline = value("select to_json(min(reserved_at)+interval '60 seconds') from qa_vt_requests")
    assert all(r["reservationId"] or r["retryAt"] == deadline for r in replies)
    assert value("select count(*) from qa_vt_requests") == 4
    print("PASS concurrent global four-per-minute admission with exact retry deadline")
    reset()
    sql("insert into qa_vt_requests(sha256,operation,reserved_at) select repeat('a',64),'hash_lookup',now()-interval '2 hours' from generate_series(1,450)")
    denied_reply = value(reserve(), "service_role")
    assert denied_reply["reservationId"] is None
    assert denied_reply["retryAt"] == value("select to_json(min(reserved_at)+interval '24 hours') from qa_vt_requests")
    assert value("select count(*) from qa_vt_requests") == 450
    sql("update qa_vt_requests set reserved_at=now()-interval '25 hours'")
    assert value(reserve(), "service_role")["reservationId"]
    print("PASS rolling daily cap and expiry without quota refunds")
    reset()
    candidate()
    request = "select reserve_qa_vt_candidate_request('local-fixture-only','" + CID + "','" + HASH + "','hash_lookup')"
    rows = parallel([request] * 3)
    assert sum(r.returncode == 0 for r in rows) == 2
    assert sum("lookup budget exhausted" in r.stderr for r in rows) == 1
    assert value("select count(*) from qa_vt_requests") == 2
    denied(request.replace(SECRET, "wrong"), "authentication")
    print("PASS concurrent candidate allowance and authentication")
    sql("insert into qa_vt_submission_intents(sha256,candidate_id,winget_id,version,architecture,manifest_installer_url,execution_installer_url,preflight_cache_key,verified_at) values('" + HASH + "','" + CID + "','Fixture.App','1','x64','https://example.invalid/installer','https://example.invalid/installer','synthetic',now())")
    sql("update qa_vt_submission_intents i set dispatch_started_at=c.dispatched_at,dispatch_attempt=c.attempts,"
        "profile_sha256=c.package_profile_sha256,github_run_id=c.github_run_id from qa_candidates c where c.id=i.candidate_id")
    sql("update qa_candidates set status='error',finished_at=now() where id=" + literal(CID))
    selected = value("select claim_qa_vt_metadata_recheck('local-fixture-only')", "service_role")
    assert selected["stop"] == "no_eligible_work" and selected["nextSubmission"]["candidateId"] == CID
    # The terminal phase has its own bounded allowance after the two in-run
    # requests. A caller must attest an actual provider404 for this exact slot.
    denied(request.replace("'hash_lookup'", "'upload_url'"), "provider404")
    proof_request = value(request, "service_role")["reservationId"]
    sql("select record_qa_vt_submission_analysis('local-fixture-only','" + CID + "','" + HASH + "','" + proof_request + "','not_found')", "service_role")
    denied("select record_qa_vt_submission_analysis('local-fixture-only','" + CID + "','" + HASH + "','" + proof_request + "','not_found')", "reservation")
    upload = request.replace("'hash_lookup'", "'upload_url'")
    rows = parallel([upload] * 2)
    assert sum(r.returncode == 0 for r in rows) == 1
    assert any("already reserved or stale" in r.stderr for r in rows)
    assert value("select count(*) from qa_vt_requests") == 4
    print("PASS concurrent upload URL reservation deduplication (synthetic intent only)")
    # Advance the synthetic request timestamps past the minute window without
    # refunding or deleting any reservation, so the fifth total slot can run.
    sql("update qa_vt_requests set reserved_at=reserved_at-interval '2 minutes'")
    assert value(upload.replace("'upload_url'", "'upload'"), "service_role")["reservationId"]
    sql("select record_qa_vt_submission_analysis('local-fixture-only','" + CID + "','" + HASH + "',null,'ambiguous')", "service_role")
    denied(upload, "admission rejected")
    assert value("select count(*) from qa_vt_requests") == 5
    print("PASS exact terminal dispatch selection and ambiguous submission without retry or refund")
    reset()
    candidate(status="error")
    sql("insert into qa_vt_submission_intents(sha256,candidate_id,winget_id,version,architecture,manifest_installer_url,execution_installer_url,preflight_cache_key,verified_at,dispatch_started_at,dispatch_attempt,profile_sha256,github_run_id) select lower(installer_sha256),id,winget_id,version,architecture,installer_url,installer_url,'synthetic',now(),dispatched_at,attempts,package_profile_sha256,github_run_id from qa_candidates where id=" + literal(CID))
    terminal_request = value(request, "service_role")["reservationId"]
    completion = "select complete_qa_vt_metadata_recheck('local-fixture-only','" + terminal_request + "',200,null,0,0,60,now())"
    rows = parallel([completion] * 2)
    assert sum(r.returncode == 0 for r in rows) == 1
    assert any("reservation rejected" in r.stderr for r in rows)
    assert value("select response_recorded_at is not null from qa_vt_requests")
    assert value("select status='found' and total_engines=60 and engine_count_version=2 from catalog_file_reputation where sha256=" + literal(HASH))
    assert value("select malicious_verdicts=3 and released_at is null from qa_installer_security_holds where sha256=repeat('f',64)")
    sql("delete from catalog_file_reputation where sha256=" + literal(HASH))
    print("PASS concurrent terminal completion is once-only and preserves security holds")
    # Daily hold lease and metadata claims use that same admission ledger.
    reset()
    candidate()
    sql("update qa_installer_security_holds set recheck_lease='" + LEASE + "',recheck_lease_expires_at=now()+interval '2 minutes' where sha256=repeat('f',64)")
    daily = "select reserve_qa_vt_candidate_request('local-fixture-only','" + CID + "',repeat('f',64),'hash_lookup','" + LEASE + "')"
    rows = parallel([daily] * 2)
    assert sum(r.returncode == 0 for r in rows) == 1
    assert any("recheck lease rejected" in r.stderr for r in rows)
    candidate(MID, "error", "c" * 64)
    sql("insert into qa_vt_metadata_rechecks(candidate_id,sha256,profile_sha256,run_id,first_queued_at,retry_at) values('" + MID + "',repeat('c',64),'" + PROFILE + "','12345',now(),now()-interval '1 second')")
    claim = "select claim_qa_vt_metadata_recheck('local-fixture-only')"
    rows = parallel([claim] * 2)
    assert all(r.returncode == 0 for r in rows)
    replies = [json.loads(r.stdout) for r in rows]
    leased = [r for r in replies if r.get("lease")]
    assert len(leased) == 1 and any(r.get("stop") == "no_eligible_work" for r in replies)
    assert value("select count(*) from qa_vt_requests") == 2
    assert all(r.returncode == 0 for r in parallel([request] * 2))
    assert value("select count(*) from qa_vt_requests") == 4
    assert value(reserve(), "service_role")["reservationId"] is None
    sql("update qa_vt_metadata_rechecks set lease_expires_at=now()-interval '1 second'")
    lease = leased[0]["lease"]
    denied("select complete_qa_vt_metadata_recheck('local-fixture-only','" + lease + "',200,null,0,0,60,now())", "lease")
    sql("select complete_qa_vt_metadata_recheck('local-fixture-only','" + lease + "',429,now()+interval '9 days')", "service_role")
    assert value("select blocked_until>now()+interval '8 days' from qa_vt_request_budget")
    assert value("select retry_at>now()+interval '8 days' from qa_vt_metadata_rechecks")
    assert sql("select row_to_json(h) from qa_installer_security_holds h").stdout != ""
    assert value("select malicious_verdicts=3 and released_at is null from qa_installer_security_holds where sha256=repeat('f',64)")
    print("PASS daily lease dedupe, concurrent metadata claim and late429 deferral without security release")
    for role in ("anon", "authenticated"):
        denied("select * from qa_vt_requests", "permission denied for table", role)
    for statement in ("blocked_until=null", "blocked_until=now()", "metering_started_at=now()", "id=false"):
        denied("update qa_vt_request_budget set " + statement, "may only be extended")
    for statement in ("delete from qa_vt_requests", "truncate qa_vt_requests", "update qa_vt_requests set reserved_at=now()"):
        denied(statement, "permission denied for table")
    stats = value("select qa_vt_request_stats('local-fixture-only')", "service_role")
    assert stats["meteredReservationsOnly"] is True
    assert stats["untrackedBefore"] == value("select to_json(metering_started_at) from qa_vt_request_budget")
    print("PASS nonowner ACL, monotonic hold and honest metering boundary")
    sql(migration('20261018044857_qa_vt_terminal_metadata_admission'))
    sql((ROOT/'supabase/tests/qa_vt_terminal_metadata_admission.sql').read_text())
    print('PASS shared terminal admission, fresh preflight and genuine404 quota contract')
    sql(migration('20261018104456_qa_vt_terminal_newer_index'))
    sql((ROOT/'supabase/tests/qa_vt_terminal_newer_index.sql').read_text())
    print('PASS case-insensitive newer-candidate expression index at catalog scale')
    sql(migration('20261018130856_qa_vt_fair_metadata_selection'))
    sql((ROOT/'supabase/tests/qa_vt_fair_metadata_selection.sql').read_text())
    print('PASS fair public and metadata offers, fallback, quota and cursor ACL')
    sql(migration('20261018140859_qa_vt_metadata_drain'))
    sql((ROOT/'supabase/tests/qa_vt_fair_metadata_selection.sql').read_text())
    sql((ROOT/'supabase/tests/qa_vt_metadata_drain.sql').read_text())
    print('PASS metadata drain, completed404, passed/cache, source guard and tuple backoff')
    sql(migration('20261018163200_qa_vt_preflight_priority'))
    for name in ('qa_vt_terminal_metadata_admission', 'qa_vt_fair_metadata_selection', 'qa_vt_metadata_drain', 'qa_vt_preflight_priority'):
        sql((ROOT/'supabase/tests'/ (name+'.sql')).read_text())
    print('PASS preflight priority, null-status fairness, customer priority and no404 replay')
    reset()
    for n in range(1, 7):
        candidate(str(uuid.uuid4()), 'error', format(n, '064x'))
    sql("update qa_candidates set winget_id='Fixture.Concurrent.'||id")
    sql("select admit_qa_vt_terminal_metadata_rechecks('local-fixture-only')", 'service_role')
    replies = [json.loads(r.stdout) for r in parallel(["select claim_qa_vt_metadata_recheck('local-fixture-only')"] * 2)]
    leased = [r for r in replies if r.get('lease')]
    assert len(leased) == 2 and len({r['sha256'] for r in leased}) == 2
    assert value('select count(*) from qa_vt_requests') == 2
    for role in ('anon', 'authenticated', 'service_role'):
        denied('select * from qa_vt_claim_lane', 'permission denied for table', role)
        denied("update qa_vt_claim_lane set last_lane='public'", 'permission denied for table', role)
    print('PASS concurrent fair claims serialize and API roles cannot pin cursor')
    sql(migration('20261018183000_qa_vt_upload_url_recovery'))
    recovery_contract = (ROOT/'supabase/tests/qa_vt_upload_url_recovery.sql').read_text()
    sql(recovery_contract)
    # Reuse the synthetic setup, committed only in this disposable database.
    setup = recovery_contract.split('-- Recovery assertions')[0].replace('begin;', '', 1)
    sql(setup)
    recovery_id = '30000000-0000-4000-8000-000000000001'
    recovery_hash = 'd'*63+'1'
    args = "'local-fixture-only',"+literal(recovery_id)+","+literal(recovery_hash)
    request = json.loads(sql('select reserve_qa_vt_candidate_request('+args+",'hash_lookup')", 'service_role').stdout)
    reservation_id = str(uuid.UUID(request['reservationId']))
    sql('select record_qa_vt_submission_analysis('+args+','+literal(reservation_id)+",'not_found')", 'service_role')
    attempts = parallel(['select reserve_qa_vt_candidate_request('+args+",'upload_url')"]*2)
    assert sum(r.returncode == 0 for r in attempts) == 1
    assert all(r.returncode == 0 or 'Public installer URL recovery proof unavailable' in r.stderr for r in attempts)
    assert value('select count(*) from qa_vt_upload_url_recovery_grants where consumed_at is not null') == 1
    assert value("select count(*) from qa_vt_requests where sha256="+literal(recovery_hash)+" and operation='upload_url'") == 2
    assert value("select count(*) from qa_vt_requests where operation='upload'") == 0
    for role in ('anon', 'authenticated', 'service_role'):
        denied('select * from qa_vt_upload_url_recovery_grants', 'permission denied for table', role)
    print('PASS audited URL recovery, concurrent single consumption and unchanged actual-upload guard')
    post_analysis = (ROOT/'supabase/tests/qa_vt_post_analysis_hash_recheck.sql').read_text()
    setup = post_analysis.split('-- Post-migration assertions')[0]
    baseline = setup + "do $$ begin if claim_qa_vt_metadata_recheck('local-fixture-only')->>'lease' is not null then raise exception 'Baseline unexpectedly admits exhausted analysis';end if;end $$;rollback;"
    sql(baseline)
    print('PASS regression reproduces missing post-analysis metadata lease before migration')
    sql(migration('20261018230638_qa_vt_post_analysis_hash_recheck'))
    for http_status in (200, 404, 0, 429):
        sql("set qa.test_http_status='"+str(http_status)+"';"+post_analysis)
    sql(setup.replace('begin;', '', 1))
    attempts = parallel(["select claim_qa_vt_metadata_recheck('local-fixture-only')"]*2)
    claims = [json.loads(r.stdout) for r in attempts if r.returncode == 0]
    assert len(claims) == 2 and sum(bool(c.get('lease')) for c in claims) == 1
    assert value("select count(*) from qa_vt_requests where operation='hash_lookup'") == 1
    print('PASS post-analysis exact-hash completion,404 parking,temporary retries,exclusions and concurrent single lease')
    priority = (ROOT/'supabase/tests/qa_vt_post_upload_priority.sql').read_text()
    before = sql("set qa.priority_case='no_customer';"+priority, check=False)
    assert before.returncode != 0 and 'Post-upload priority selected wrong tuple' in before.stderr
    print('PASS regression reproduces uploaded tuple behind fresh metadata before migration')
    sql(migration('20261019024840_qa_vt_post_upload_priority'))
    for priority_case in ('no_customer', 'customer_ready', 'customer_fresh', 'backoff'):
        sql("set qa.priority_case='"+priority_case+"';"+priority)
    print('PASS uploaded priority, customer-first ordering and unchanged analysis backoff')
    no_upload = (ROOT/'supabase/tests/qa_defender_pilot_no_upload.sql').read_text()
    before = sql(no_upload, check=False)
    assert before.returncode != 0 and 'Pilot upload was not refused' in before.stderr
    pilot_patch = migration('20261110134102_qa_defender_pilot_no_upload')
    production_pin = 'cd14fa085865af02c1b5f3b0ac1401352f2297ff26a6204d3e92d3f74b236602'
    assert pilot_patch.count(production_pin) == 1
    # Normalize only the disposable database's function-source pin, never shipped SQL.
    fixture_pin = value("select encode(extensions.digest(pg_get_functiondef('public.reserve_qa_vt_candidate_request(text,uuid,text,text,uuid)'::regprocedure),'sha256'),'hex')")
    sql(pilot_patch.replace(production_pin, fixture_pin))
    sql(no_upload)
    sql((ROOT/'supabase/tests/qa_vt_upload_url_recovery.sql').read_text())
    print('PASS PG17 Defender pilot upload refusal, zero quota/evidence mutation, auth/hash/lease guards, hash lookup and unrelated upload recovery')
    static_scan = (ROOT/'supabase/tests/qa_reader_static_scan_reservation.sql').read_text()
    before = sql(static_scan, check=False)
    assert before.returncode != 0 and 'Reader scan-only reservation unavailable' in before.stderr, before.stderr
    static_patch = migration('20261111044500_qa_reader_static_scan_reservation')
    for signature, production_pin in (
        ('reserve_qa_vt_candidate_request(text,uuid,text,text,uuid)',
         'd82f5cd1df5c869f330f267988052c6c9d0bd2f82a705d4430fcb41b3d19455c'),
        ('report_qa_vt_candidate_rate_limit(text,uuid,uuid,timestamptz)',
         'ffaaf313f296124c509c6e0bd38c2827df2a54a3a403488eb723ca296bb89e7f'),
    ):
        assert static_patch.count(production_pin) == 1
        fixture_pin = value("select encode(extensions.digest(pg_get_functiondef(" +
                            literal('public.' + signature) + "::regprocedure),'sha256'),'hex')")
        static_patch = static_patch.replace(production_pin, fixture_pin)
    sql(static_patch)
    sql(static_scan)
    # Replacing an already changed source must fail, including atomically.
    repeated = sql(static_patch, check=False)
    assert repeated.returncode != 0 and 'Reader scan-only source pin mismatch' in repeated.stderr
    sql(no_upload)
    sql((ROOT/'supabase/tests/qa_vt_upload_url_recovery.sql').read_text())
    print('PASS PG17 Reader one-shot scan reservation, deadline/binding/hold/cache refusals, shared429 backoff, immutable candidate/hold/ACL and unchanged ordinary upload guards')
    sql(migration('20261018011340_qa_vt_result_record_refresh'))
    refresh = (ROOT/'supabase/tests/qa_vt_analysis_record_refresh.sql').read_text()
    before = sql(refresh, check=False)
    assert before.returncode != 0 and 'Completed analysis publication proof missing' in before.stderr
    print('PASS regression reproduces completed analysis missing from publication selection')
    # The failed disposable transaction rolled back when its psql session exited.
    claim_before = value("select pg_get_functiondef('public.claim_qa_vt_metadata_recheck(text)'::regprocedure)")
    acl_before = value("select jsonb_build_array(proowner,proacl::text) from pg_proc "
                       "where oid='public.list_qa_vt_resolved_record_refreshes(text,integer)'::regprocedure")
    sql(migration('20261019045306_qa_vt_analysis_record_refresh'))
    sql(refresh)
    assert claim_before == value("select pg_get_functiondef('public.claim_qa_vt_metadata_recheck(text)'::regprocedure)")
    assert acl_before == value("select jsonb_build_array(proowner,proacl::text) from pg_proc "
                              "where oid='public.list_qa_vt_resolved_record_refreshes(text,integer)'::regprocedure")
    print('PASS exact analysis completion, no-verdict exclusions, proof precedence and unchanged claim/ACL')
    missing = sql("select record_qa_dependency_receipt('local-fixture-only',gen_random_uuid(),'123',1,repeat('C',64),'{}','Passed')", check=False)
    assert missing.returncode != 0 and 'does not exist' in missing.stderr
    sql(migration('20261019105229_qa_dependency_execution_receipts'))
    sql((ROOT/'supabase/tests/qa_dependency_execution_receipts.sql').read_text())
    print('PASS own-run dependency receipt identity, digest, write-once and no-verdict bridge')
    missing = sql("select admit_qa_vt_dependency_rechecks('local-fixture-only')", check=False)
    assert missing.returncode != 0 and 'does not exist' in missing.stderr
    sql(migration('20261019125457_qa_vt_dependency_lookup'))
    bound = (ROOT/'supabase/tests/qa_vt_dependency_admission_bound.sql').read_text()
    denied(bound, 'ADMISSION_UNBOUNDED', role='fixture_owner')
    print('PASS old admission rejects unreceipted validator calls regression')
    admit_acl = value("select jsonb_build_array(proowner,proacl::text) from pg_proc where oid='public.admit_qa_vt_dependency_rechecks(text)'::regprocedure")
    untouched = value("select jsonb_agg(pg_get_functiondef(oid) order by proname) from pg_proc where oid in ('public.claim_qa_vt_dependency_recheck(text)'::regprocedure,'public.complete_qa_vt_dependency_recheck(text,uuid,integer,timestamp with time zone,integer,integer,integer,timestamp with time zone)'::regprocedure)")
    sql(migration('20261019141403_qa_vt_dependency_admission_bound'))
    sql(migration('20261212213455_qa_vt_dependency_recheck_reopen'))
    sql(bound)
    assert admit_acl == value("select jsonb_build_array(proowner,proacl::text) from pg_proc where oid='public.admit_qa_vt_dependency_rechecks(text)'::regprocedure")
    assert untouched == value("select jsonb_agg(pg_get_functiondef(oid) order by proname) from pg_proc where oid in ('public.claim_qa_vt_dependency_recheck(text)'::regprocedure,'public.complete_qa_vt_dependency_recheck(text,uuid,integer,timestamp with time zone,integer,integer,integer,timestamp with time zone)'::regprocedure)")
    print('PASS receipt-bound admission, bounded stale dependency reopen and unchanged ACL/claim/complete')

    cadence = (ROOT/'supabase/tests/qa_installer_recheck_customer_cadence.sql').read_text()
    denied(cadence, 'No-demand hash rechecked before seven days', role='fixture_owner')
    sql(migration('20261022132553_qa_installer_recheck_customer_cadence'))
    sql(cadence)
    print('PASS weekly no-demand cadence and next-pass daily customer restoration')
    active = (ROOT/'supabase/tests/qa_vt_active_candidate_completion.sql').read_text()
    legacy = migration('20260910224600_correct_virustotal_engine_counts')
    legacy = 'CREATE OR REPLACE FUNCTION public.cache_qa_file_reputation' + legacy.split('CREATE OR REPLACE FUNCTION public.cache_qa_file_reputation', 1)[1].split('REVOKE ALL ON FUNCTION public.cache_qa_file_reputation', 1)[0]
    prefix = """begin;
      alter table public.catalog_file_reputation add column if not exists queued_at timestamptz, add column if not exists priority integer,
        add column if not exists lease_token uuid, add column if not exists lease_expires_at timestamptz, add column if not exists attempts integer;
      create temporary table qa_result_publication_fixture(installer_sha256 text,virustotal_status text,
        virustotal_malicious integer,virustotal_suspicious integer,virustotal_scanned_at_utc timestamptz,tested_at_utc timestamptz);
      """ + legacy + """
      create trigger cache_fixture after insert on qa_result_publication_fixture
        for each row execute function public.cache_qa_file_reputation();
      """
    active = active.replace('begin;', prefix, 1)
    before = sql(active, check=False)
    assert before.returncode != 0 and 'QA terminal response identity rejected' in before.stderr
    print('PASS old source rejects active same-lookup persistence regression')
    completion_acl = value("select jsonb_build_array(proowner,proacl::text) from pg_proc where oid='public.complete_qa_vt_metadata_recheck(text,uuid,integer,timestamptz,integer,integer,integer,timestamptz)'::regprocedure")
    sql(migration('20261023022120_qa_vt_active_candidate_completion'))
    assert completion_acl == value("select jsonb_build_array(proowner,proacl::text) from pg_proc where oid='public.complete_qa_vt_metadata_recheck(text,uuid,integer,timestamptz,integer,integer,integer,timestamptz)'::regprocedure")
    sql(active)
    sql((ROOT/'supabase/tests/qa_vt_analysis_record_refresh.sql').read_text())
    admission = (ROOT/'supabase/tests/qa_vt_terminal_metadata_admission.sql').read_text()
    needle = 'truncate public.qa_vt_requests,'
    assert admission.count(needle) == 1
    sql(admission.replace(needle, 'truncate public.qa_vt_upload_url_recovery_grants,public.qa_vt_requests,', 1))
    print('PASS post-migration terminal and metadata completion regression fixtures')
    print('PASS active exact lookup, replay/binding refusals, monotonic evidence, publication trigger, holds and unchanged ACL')
    capability = (ROOT/'supabase/tests/qa_vt_metadata_public_capability.sql').read_text()
    before = sql(capability, check=False)
    assert before.returncode != 0 and 'does not exist' in before.stderr
    original_claim = value("select jsonb_build_array(prosrc,proacl::text) from pg_proc where oid='public.claim_qa_vt_metadata_recheck(text)'::regprocedure")
    sql(migration('20261024002955_qa_vt_metadata_public_capability'))
    assert original_claim == value("select jsonb_build_array(prosrc,proacl::text) from pg_proc where oid='public.claim_qa_vt_metadata_recheck(text)'::regprocedure")
    sql(capability)
    for role in ('anon','authenticated','service_role'):
        assert value("select has_function_privilege('"+role+"','public.claim_qa_vt_metadata_recheck(text)','EXECUTE') = has_function_privilege('"+role+"','public.claim_qa_vt_metadata_recheck(text,boolean)','EXECUTE')")
    denied("select claim_qa_vt_metadata_recheck('wrong-fixture',false)", 'authentication|secret|Unauthorized|unauthorized|invalid|Invalid')
    denied("select claim_qa_vt_metadata_recheck('local-fixture-only',null)", 'QA VT capability required')
    print('PASS unsupported public work consumes no attempt/lease/reservation and cannot block hash work; legacy body/ACL retained')
    reservation = (ROOT/'supabase/tests/qa_vcpp_single_attempt_authorizations.sql').read_text()
    # The disposable postgres session can SET ROLE to exercise the real caller
    # ACLs; fixture_owner intentionally has no membership in the API roles.
    before = sql(reservation, role=None, check=False)
    assert before.returncode != 0 and 'does not exist' in before.stderr
    sql(migration('20261029000852_qa_vcpp_single_attempt_authorizations'))
    sql(reservation, role=None)
    print('PASS VC++ reservation ACL, lifetime uniqueness, full-profile identity, customer/sibling/pin guards and unchanged original lifecycle')
    prefilters = (ROOT/'supabase/tests/qa_vt_admission_prefilters.sql').read_text()
    before = sql(prefilters, check=False)
    assert before.returncode != 0 and 'Opaque identity predicate reached decoys' in before.stderr, before.stderr
    sql(migration('20261112153855_qa_vt_admission_prefilters'))
    sql(prefilters)
    print('PASS admission prefilters: original predicate-call regression fails, identical customer-first batches drain 100/100/99/0 without decoy calls or budget reset')
    antijoin = (ROOT/'supabase/tests/qa_vt_admission_antijoin_fence.sql').read_text()
    before_antijoin = sql(antijoin, check=False)
    assert before_antijoin.returncode != 0 and 'Already-admitted rows reached opaque identity predicate' in before_antijoin.stderr, before_antijoin.stderr
    sql(migration('20261127171800_qa_vt_admission_antijoin_fence'))
    sql(antijoin)
    sql(prefilters)
    assert value("select has_function_privilege('anon','public.admit_qa_vt_terminal_metadata_rechecks(text)','EXECUTE')") is True
    assert value("select has_function_privilege('authenticated','public.admit_qa_vt_terminal_metadata_rechecks(text)','EXECUTE')") is False
    assert value("select has_function_privilege('service_role','public.admit_qa_vt_terminal_metadata_rechecks(text)','EXECUTE')") is True
    print('PASS admission antijoin fence: already-admitted rows skip opaque identity predicate, partial index used, parity and ACLs preserved')
    for name in ('20261209220000_qa_installer_recheck_setbased_demand',
                 '20261210010000_qa_vt_recheck_completion_requeue_conflict',
                 '20261210120000_qa_installer_recheck_abandoned_lease_retry'):
        sql(migration(name))
    headroom = (ROOT/'supabase/tests/qa_vt_recheck_headroom.sql').read_text()
    denied(headroom, 'Held recheck spent candidate headroom', role='fixture_owner')
    sql(migration('20261212213844_qa_vt_recheck_headroom'))
    sql(headroom)
    for role in ('anon', 'authenticated'):
        assert value("select has_function_privilege('" + role + "','public.reserve_qa_vt_request(text,text,boolean)','EXECUTE')") is False
    print('PASS shared 300-request recheck cutoff and 450-request candidate limit')
    terminal_admission_dispatch_lock_contract()
    sql(migration('20261218120818_qa_vt_recheck_unconfirmed_dependencies'))
    sql(migration('20261227090000_qa_vt_dependency_customer_demand'))
    for name in ('20261222173000_qa_vt_coverage_upload_lane',
                 '20261223070000_qa_vt_background_budget',
                 '20261225210000_qa_vt_demand_recheck_budget'):
        sql(migration(name))
    lookup = (ROOT/'supabase/tests/qa_vt_dependency_lookup.sql').read_text()
    denied(lookup, 'Customer dependency refused at 300', role='fixture_owner')
    sql(migration('20261227130000_qa_vt_dependency_lookup_budget'))
    sql(lookup)
    newest = (ROOT/'supabase/tests/qa_vt_newest_bundled_dependency.sql').read_text()
    denied(newest, 'Newest bundled prerequisite missing', role='fixture_owner')
    sql(migration('20270101010001_qa_vt_newest_bundled_dependency'))
    sql(newest)
    print('PASS installed and unconfirmed dependency admission, shared hash lease, finite quota, 404 hold and covered verdict')
    print("LIMIT: CI cannot observe unmetered production callers; fresh live S3 caller-drain proof remains required.")


def candidate_deferral_contracts():
    assert re.fullmatch(r"vt_contract_[a-f0-9]{32}", DB)
    sql("drop schema public cascade;create schema public authorization fixture_owner", role=None)
    fixture()
    sql(migration(LEDGER[0]))
    sql("alter table public.curated_verification_queue add constraint curated_verification_queue_status_check "
        "check (status in ('queued','dispatched','completed','superseded'))")
    sql(migration("20261016010507_curated_reviewed_tuple_hold"))
    sql(migration("20261113201947_qa_curated_customer_fairness"))
    sql(migration("20261210010000_qa_vt_recheck_completion_requeue_conflict"))
    sql(migration("20261212213747_qa_vt_candidate_deferral"))
    sql((ROOT / "supabase/tests/qa_vt_candidate_deferral.sql").read_text())
    print("PASS candidate deferral deadline, attempt refund, stale run fencing and daily hold recovery")


def corrected_profile_contracts():
    # This database was created by main() inside the portless disposable PG17
    # service. Reset only its synthetic fixture after the VT contracts finish.
    assert re.fullmatch(r"vt_contract_[a-f0-9]{32}", DB)
    sql("drop schema public cascade;create schema public authorization fixture_owner", role=None)
    fixture()
    for name in ("20261012200751_qa_repair_current_profile_adoption",
                 "20261012225940_qa_deployment_profile_adoption",
                 "20261014222100_qa_terminal_failure_retest_guards",
                 "20261007224438_qa_candidate_conflict_free_insert"):
        sql(migration(name))
    dependency = migration("20261019125457_qa_vt_dependency_lookup")
    coverage = dependency[dependency.index("create function public.qa_vt_dependency_coverage"):]
    sql(coverage[:coverage.index("$$;") + 3])
    sql(migration("20261110051729_qa_corrected_profile_repair"))
    sql(migration("20261103104500_curated_hold_candidate_only"))
    patch = migration("20261110091207_qa_scoped_corrected_profile_retests")
    production = "3dda5c4f2820d93448e66655e39a7ce7e2ce68c3cc1ccd9076632ca018c8768e"
    assert patch.count(production) == 1
    # historicalFixture's only source substitution is the fixed local secret.
    sql(patch.replace(production, "3d46bbba82435e54602b378b6959c907596b9e2850d215720c5f34a54ba9bbd5"))
    sql(migration("20261219010000_qa_reviewed_install_timeout_repair"))
    sql((ROOT / "supabase/tests/qa_reviewed_install_timeout_repair.sql").read_text())
    print("PASS PG17 reviewed Office timeout-only correction and separate retest grant")
    for f in json.loads((FIXTURES / "corrected-profile-prerequisite.json").read_text()):
        sql("truncate qa_repair_profile_corrections,qa_retest_grants,qa_repair_requests,"
            "qa_candidates,qa_package_results,catalog_file_reputation,qa_pipeline_control cascade")
        canonical = json.loads(f["oldCanonicalJson"])
        canonical["installer"]["silentArgs"] = '/Q /C:"msiexec /i ""vcredist.msi"" /quiet /norestart"'
        corrected = json.dumps(canonical, separators=(",", ":"), ensure_ascii=False)
        assert hashlib.sha256(f["oldCanonicalJson"].encode()).hexdigest().upper() == f["oldProfile"]
        assert hashlib.sha256(corrected.encode()).hexdigest().upper() == f["newProfile"]
        def config(text, profile):
            return json.dumps({"profileKind": "deployment-config", "packageProfileCanonicalJson": text,
                              "packageProfileSha256": profile, "psadtConfig": canonical["psadtConfig"],
                              "detectionRules": canonical["detectionRules"]})
        pin = canonical["toolchain"]["packagerCommit"]
        sql("insert into qa_pipeline_control(id,paused,required_packager_commit,scheduler_packager_commit,scheduler_seen_at) "
            "values('global',false," + literal(pin) + "," + literal(pin) + ",now())")
        old_values = [f["oldCandidateId"], f["app"], f["version"], f["architecture"], f["hash"], f["url"],
                      f["oldProfile"], config(f["oldCanonicalJson"], f["oldProfile"])]
        sql("insert into qa_candidates(id,winget_id,version,architecture,installer_sha256,installer_url,package_profile_sha256,test_config,test_level,status,phase,finished_at) values(" +
            ",".join(map(literal, old_values)) + ",'psadt-package','failed','publishing',now())")
        sql("insert into qa_repair_requests(id,candidate_id,winget_id,version,architecture,failure_class,status,prior_requeues) values(" +
            ",".join(map(literal, [f["repairId"], f["oldCandidateId"], f["app"], f["version"], f["architecture"]])) + ",'app_lifecycle','pending',0)")
        sql("insert into qa_package_results(package_profile_sha256,winget_id,tested_version,architecture,installer_sha256,outcome) values(" +
            ",".join(map(literal, [f["oldProfile"], f["app"], f["version"], f["architecture"], f["hash"]])) + ",'Failed')")
        sql("insert into catalog_file_reputation(sha256,status,malicious,suspicious,total_engines,engine_count_version,checked_at,analyzed_at,retry_after) values(lower(" + literal(f["hash"]) + "),'found',0,0,70,2,now(),now(),now()+interval '1 day')")
        old = value("select to_jsonb(c) from qa_candidates c where id=" + literal(f["oldCandidateId"]))
        candidate_value = {"winget_id": f["app"], "version": f["version"], "architecture": f["architecture"],
                           "installer_sha256": f["hash"], "installer_url": f["url"], "installer_type": "exe",
                           "installer_file_name": "vcredist.exe", "test_level": "psadt-package",
                           "package_profile_sha256": f["newProfile"], "test_config": json.loads(config(corrected, f["newProfile"]))}
        adopt = "select adopt_qa_repair_corrected_candidate(" + ",".join(map(literal, [f["repairId"], json.dumps(candidate_value), f["oldProfile"], f["newProfile"], "exe-embedded-msi-target@1779"])) + ")"
        cid = value(adopt, role="service_role")
        assert value(adopt, role="service_role") == cid
        assert value("select status from qa_candidates where id=" + literal(cid)) == "superseded"
        claim = "select claim_qa_work('ordinary'," + literal(cid) + "," + literal(pin) + ")"
        grant = "select create_qa_retest_grant(" + literal(cid) + ",now()+interval '1 hour','PG17 concurrency fixture')"
        sql(grant, role="service_role")
        replies = parallel([claim, claim])
        assert all(r.returncode == 0 for r in replies), [r.stderr for r in replies]
        decoded = [json.loads(r.stdout) for r in replies]
        assert sum(r.get("row", {}).get("id") == cid for r in decoded) == 1, decoded
        assert sum(r.get("reason") == "qa_active" for r in decoded) == 1, decoded
        sql("update qa_candidates set status='running',phase='installing' where id=" + literal(cid))
        sql("select report_qa_candidate_result(" + literal(SECRET) + "," + literal(cid) + ",'failed','PG17 fixture')", role="service_role")
        assert value("select prior_requeues from qa_repair_requests where id=" + literal(f["repairId"])) == 1
        # The claim can observe queue_empty before the grant, or dispatch after
        # it commits. Both sessions use the real dispatch advisory lock.
        replies = parallel([grant, claim])
        assert all(r.returncode == 0 for r in replies), [r.stderr for r in replies]
        observed = json.loads(replies[1].stdout)
        if observed.get("reason") == "queue_empty":
            observed = value(claim, role="service_role")
        assert observed.get("row", {}).get("id") == cid, observed
        assert value("select count(*) from qa_candidates where status in ('running','dispatched')") == 1
        assert value("select count(*) from qa_package_blocks") == 0
        assert value("select to_jsonb(c) from qa_candidates c where id=" + literal(f["oldCandidateId"])) == old
        assert value("select outcome from qa_package_results where package_profile_sha256=" + literal(f["oldProfile"])) == "Failed"
    print("PASS PG17 corrected-profile adoption and real two-session claim/claim and grant/claim serialization for both approved tuples")


def main():
    if not re.fullmatch(r"[a-f0-9]{12,64}", CONTAINER):
        raise ValueError("Only the Actions PostgreSQL service container ID is accepted")
    # No published ports, production endpoint, repository credential or host PG.
    inspect = subprocess.run(["docker", "inspect", "--format", "{{json .HostConfig.PortBindings}}", CONTAINER],
                             capture_output=True, text=True, check=True, env=ENV, timeout=10)
    assert json.loads(inspect.stdout) in (None, {})
    sql("create role fixture_owner nosuperuser nocreatedb nocreaterole noinherit;create role anon;create role authenticated;create role service_role bypassrls;create database " + DB + " owner fixture_owner", role=None, database="postgres")
    try:
        runpy.run_path(str(ROOT / 'scripts/ci/catalog-sync-schema-postgres.py'))['contracts'](sql)
        runpy.run_path(str(ROOT / 'scripts/ci/qa-vt-offline-held-recheck-claim-postgres.py'))['contracts'](sql)
        runpy.run_path(str(ROOT / 'scripts/ci/qa-vt-offline-lease-reservation-postgres.py'))['contracts'](sql)
        runpy.run_path(str(ROOT / 'scripts/ci/qa-vt-lease-deferral-postgres.py'))['contracts'](sql)
        runpy.run_path(str(ROOT / 'scripts/ci/qa-vt-demand-recheck-budget-postgres.py'))['contracts'](sql, transaction)
        sql("create schema extensions authorization fixture_owner;create extension pgcrypto with schema extensions", role=None)
        contracts()
        candidate_deferral_contracts()
        corrected_profile_contracts()
    finally:
        sql("select pg_terminate_backend(pid) from pg_stat_activity where datname=" + literal(DB) + " and pid<>pg_backend_pid();drop database " + DB + " with (force)", role=None, database="postgres")


if __name__ == "__main__":
    main()
