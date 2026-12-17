"""VT quarantine lookup index plan contract on disposable PG17 only."""
import json
from pathlib import Path
import re
import runpy
import subprocess
import uuid

ROOT = Path(__file__).resolve().parents[2]
PREREQUISITE = '20260714201549_installer_preflight_health.sql'
MIGRATION = '20261216134040_qa_vt_claim_lookup_indexes.sql'
TEST_SQL = ROOT / 'supabase/tests/qa_vt_claim_lookup_indexes.sql'
INDEX = 'installer_health_quarantined_hash_idx'


def contracts(sql):
    database = 'vt_claim_index_' + uuid.uuid4().hex

    def run(text, role='fixture_owner', check=True):
        return sql('\n' + text, database=database, role=role, check=check)

    sql('create database ' + database + ' owner fixture_owner', role=None, database='postgres')
    try:
        run((ROOT / 'supabase/migrations' / PREREQUISITE).read_text())
        test_sql = TEST_SQL.read_text()

        # RED: without the partial index, the SQL contract must fail.
        red = run(test_sql, check=False)
        assert red.returncode and 'Missing VT quarantine index access' in red.stderr, red.stderr
        print('RED VT quarantine lookup fails without ' + INDEX, flush=True)

        # GREEN: apply the migration and run the SQL contract.
        run('begin;\n' + (ROOT / 'supabase/migrations' / MIGRATION).read_text() + '\ncommit;')
        green = run(test_sql)
        assert 'VT quarantine lookup plan uses ' + INDEX in green.stderr, green.stderr
        count = json.loads(run('select to_json(count(*)) from public.installer_health').stdout)
        assert count == 0, count

        # Dropping the index must make the SQL contract fail again.
        run('drop index public.' + INDEX)
        dropped = run(test_sql, check=False)
        assert dropped.returncode and 'Missing VT quarantine index access' in dropped.stderr, dropped.stderr
        print('PASS PG17 VT quarantine lookup index contract', flush=True)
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
