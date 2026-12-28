"""Run inside the disposable PG17 ledger suite, using its historical migrations."""
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MIGRATION = ROOT / 'supabase/migrations/20261228010000_qa_vt_claim_timeout.sql'
FIXTURE = ROOT / 'supabase/tests/qa_vt_claim_timeout.sql'
CLAIM = 'qa_vt_claim_due_holds'
REFRESH = 'list_qa_vt_resolved_record_refreshes'


def nodes(plan):
    yield plan
    for child in plan.get('Plans', []):
        yield from nodes(child)


def measure(run, name, setup=''):
    # EXPLAIN of the RPC itself hides PL/pgSQL's nested plan. Measure the
    # installed SELECT verbatim with the same arguments, then test the RPC.
    source = run(f"select prosrc from pg_proc where oid='public.{name}'::regproc").stdout
    if name == CLAIM:
        query = source.split('for held in', 1)[1].split('  loop', 1)[0].replace('p_limit', '2')
    else:
        query = source.split("end if;", 1)[1].split(') eligible;', 1)[0] + ') eligible'
        query = re.sub(r'\bstamp\b', 'now()', query.replace('into result', '').replace('p_limit', '100'))
    result = run(f"""begin; {setup}
        set local search_path='';
        explain (analyze,buffers,format json) {query};
        rollback;""")
    data = json.loads(result.stdout)[0]
    plan = data['Plan']
    buffers = plan['Shared Hit Blocks'] + plan['Shared Read Blocks']
    print(name, {PARTIAL: 'partial', EMPTY: 'empty'}.get(setup, 'full'), buffers, 'buffers', data['Execution Time'], 'ms',
          [(n.get('Relation Name'), n['Node Type'], n['Actual Loops'], n['Actual Rows'])
           for n in nodes(plan) if 'Relation Name' in n])
    return buffers, plan


PARTIAL = """update public.packaging_jobs set archived_at=now()
    where status='awaiting_qa' and installer_sha256 is distinct from public.fixture_hash(1);"""
EMPTY = "update public.packaging_jobs set archived_at=now() where status='awaiting_qa';"


def plans(run):
    checks = []
    for setup in ('', PARTIAL, EMPTY):
        buffers, plan = measure(run, CLAIM, setup)
        scans = [n for n in nodes(plan) if n['Actual Loops']]
        ledger = sum(n['Actual Loops'] for n in scans if n.get('Relation Name') == 'qa_vt_requests')
        checks.append(plan['Actual Rows'] == 2 and buffers < (14000 if setup else 1500)
                      and ledger <= (1 if setup else 0)
                      and not any(n.get('Relation Name') == 'qa_candidates' and n['Node Type'] == 'Seq Scan'
                                  for n in scans))
    buffers, plan = measure(run, REFRESH)
    checks.append(buffers < 700 and any(n.get('Index Name') == 'qa_candidates_vt_refresh_idx'
                                        and n['Actual Rows'] == 20 for n in nodes(plan)))
    return checks


def compare(run, setup, limit):
    # Roll back between calls within one snapshot of now(). Normalize only
    # the random lease UUID after checking that it matches the persisted row.
    def claim(name):
        return f"""
          select public.{name}({limit}) as items into temp claimed;
          select jsonb_agg(jsonb_build_array(item->>'sha256',
            h.recheck_lease=(item->>'lease')::uuid,h.checked_at=now(),
            h.recheck_lease_expires_at=now()+interval '10 minutes',
            (select jsonb_agg(c.next_retry_at order by c.id) from public.qa_candidates c
             where lower(c.installer_sha256)=h.sha256 and c.status in ('queued','error')))
            order by pos)
          from claimed cross join lateral jsonb_array_elements(items) with ordinality t(item,pos)
          join public.qa_installer_security_holds h on h.sha256=item->>'sha256';"""

    rows = run(f"""begin; {setup}
        savepoint baseline;
        {claim('fixture_' + CLAIM)}
        rollback to baseline;
        {claim(CLAIM)}
        rollback;""").stdout.splitlines()
    old, new = map(json.loads, rows)
    assert old == new and len(new) == limit, (old, new)
    assert all(row[1:4] == [True]*3 for row in new)
    return [row[0] for row in new]


def contracts(sql, database, transaction):
    def run(text):
        return sql(text, database=database)

    run((ROOT / 'supabase/migrations/20261015140303_qa_installer_recheck_lookup_index.sql').read_text())
    run(FIXTURE.read_text())
    for name in (CLAIM, REFRESH):
        definition = run(f"select pg_get_functiondef('public.{name}'::regproc)").stdout
        run(definition.replace('public.' + name, 'public.fixture_' + name, 1))
    assert plans(run) == [False]*4
    run(MIGRATION.read_text())
    assert plans(run) == [True]*4
    print('PASS four bounded plans')

    for setup in ('', PARTIAL, EMPTY):
        # Exercise the actual public entry points as anon with its production
        # deadline. The owner performs only fixture setup before switching.
        result = sql(f"""begin; set local role fixture_owner; {setup}
            update public.qa_candidates set status='running' where id=md5('5000')::uuid;
            set local role anon;
            set local statement_timeout='3s';
            select jsonb_array_length(public.claim_qa_installer_security_rechecks_offline(
                'local-fixture-only',2));
            select jsonb_array_length(public.claim_qa_installer_security_rechecks(
                'local-fixture-only',md5('5000')::uuid,5));
            select jsonb_array_length(public.list_qa_vt_resolved_record_refreshes('local-fixture-only'));
            rollback;""", database=database, role=None)
        offline, online, refresh = map(int, result.stdout.splitlines())
        assert (offline, online) == (2, 5) and refresh > 0
        for limit in (1, 2, 5):
            compare(run, setup, limit)
    # Force exact-time consumption, a still-unconsumed POST, a superseded
    # package and an active lease to compete at the top of the ordering.
    special = EMPTY + """
        update public.qa_candidates set priority=case when github_run_id='3' then 10000 else 20000 end
          where github_run_id in ('3','4','7','1272');
        update public.qa_vt_requests set reserved_at=now()-interval '1 day'
          where sha256=public.fixture_hash(4) and operation='hash_lookup';
        update public.qa_installer_security_holds set first_held_at=now()
          where sha256 in (public.fixture_hash(3), public.fixture_hash(4));"""
    assert compare(run, special, 1) == [f'{3:064x}']
    with transaction("select sha256 from public.qa_installer_security_holds "
                     "where sha256=public.fixture_hash(1) for update",
                     'vt-locked-hold', role='fixture_owner', database=database):
        assert f'{1:064x}' not in compare(run, PARTIAL, 2)
    print('PASS eleven claim comparisons including SKIP LOCKED')

    for limit in (1, 5, 100):
        args = f"('local-fixture-only',{limit})"
        old, new = json.loads(run(f"select jsonb_build_array(public.fixture_{REFRESH}{args},"
                                  f"public.{REFRESH}{args})").stdout)
        assert old == new and old
    # The historical contracts expect an empty pool of claimable hashes.
    run('truncate public.qa_installer_security_holds,public.qa_candidates,public.packaging_jobs,'
        'public.qa_vt_requests,public.qa_vt_metadata_rechecks,public.catalog_file_reputation cascade')
    run(FIXTURE.with_name('qa_vt_analysis_record_refresh.sql').read_text())
    run(FIXTURE.with_name('qa_vt_demand_recheck_budget.sql').read_text())
    print('PASS three refresh comparisons and existing proof and budget contracts')
