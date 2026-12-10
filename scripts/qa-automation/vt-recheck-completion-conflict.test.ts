import { expect, it } from 'vitest';
import { historicalFixture } from './installer-security-fixture';

const hash = 'a'.repeat(64);
const waiting = '11111111-1111-4111-8111-111111111111';
const active = '22222222-2222-4222-8222-222222222222';
const twin = '33333333-3333-4333-8333-333333333333';
const waitingSummary = 'VirusTotal: awaiting engine coverage, rechecking daily';

async function fixture() {
  const f = await historicalFixture();
  await f.pg.exec(f.read('../../supabase/migrations/20261012153307_qa_installer_security_holds.sql'));
  await f.pg.exec(f.read('../../supabase/migrations/20261016190552_qa_vt_coverage_holds_and_quota.sql'));
  await f.pg.exec(f.read('../../supabase/migrations/20261016201507_qa_vt_positive_hold_upgrade.sql'));
  // Production index from 20260811200432_deduplicate_active_qa_payloads.sql.
  await f.pg.exec(`create unique index qa_candidates_one_active_payload_idx on public.qa_candidates
    (lower(winget_id),version,lower(architecture),upper(installer_sha256))
    where test_level='psadt-package' and status in ('queued','dispatched','running')`);
  if (!process.env.QA_VT_COMPLETION_BASELINE) {
    await f.pg.exec(f.read('../../supabase/migrations/20261210010000_qa_vt_recheck_completion_requeue_conflict.sql'));
  }
  await f.pg.query(`insert into qa_candidates(id,winget_id,version,architecture,status,test_level,installer_sha256,failure_summary)
    values($1,'Vendor.App','1.0','x64','error','psadt-package',$2,$3)`, [waiting, hash, waitingSummary]);
  await f.pg.exec(`insert into qa_installer_security_holds(sha256,malicious_verdicts,first_held_at,next_check_at)
    values('${hash}',0,now()-interval '10 days',now()-interval '1 second')`);
  return f;
}

async function claimLease(pg: Awaited<ReturnType<typeof fixture>>['pg']) {
  // The claimant needs an unrelated running candidate for the claim to be allowed.
  const runner = '44444444-4444-4444-8444-444444444444';
  await pg.query(`insert into qa_candidates(id,winget_id,version,architecture,status,test_level,installer_sha256)
    values($1,'Other.App','9','x64','running','psadt-package',$2)`, [runner, 'b'.repeat(64)]);
  return (await pg.query<{ r: { lease: string }[] }>("select claim_qa_installer_security_rechecks('local-fixture-only',$1,1) r", [runner])).rows[0].r[0].lease;
}

const complete = (pg: Awaited<ReturnType<typeof fixture>>['pg'], lease: string) =>
  pg.query<{ r: boolean }>("select complete_qa_installer_security_recheck('local-fixture-only',$1,$2,0,0,60,now()) r", [hash, lease]);

it('releases the hold and keeps the lease path clean when another active test owns the payload', async () => {
  const { pg } = await fixture();
  try {
    await pg.query(`insert into qa_candidates(id,winget_id,version,architecture,status,test_level,installer_sha256)
      values($1,'vendor.app','1.0','X64','running','psadt-package',$2)`, [active, hash.toUpperCase()]);
    const lease = await claimLease(pg);
    expect((await complete(pg, lease)).rows[0].r).toBe(true);
    const hold = (await pg.query<{ released: boolean; lease: string | null }>('select released_at is not null released, recheck_lease lease from qa_installer_security_holds')).rows[0];
    expect(hold).toEqual({ released: true, lease: null });
    expect((await pg.query<{ status: string }>('select status from qa_candidates where id=$1', [waiting])).rows[0].status).toBe('error');
    expect((await pg.query<{ status: string }>('select status from qa_candidates where id=$1', [active])).rows[0].status).toBe('running');
  } finally { await pg.close(); }
}, 30000);

it('requeues a waiting candidate when no other active test owns the payload', async () => {
  const { pg } = await fixture();
  try {
    const lease = await claimLease(pg);
    expect((await complete(pg, lease)).rows[0].r).toBe(true);
    expect((await pg.query<{ status: string }>('select status from qa_candidates where id=$1', [waiting])).rows[0].status).toBe('queued');
    expect((await pg.query<{ released: boolean }>('select released_at is not null released from qa_installer_security_holds')).rows[0].released).toBe(true);
  } finally { await pg.close(); }
}, 30000);

it('requeues only one of two waiting candidates for the same payload', async () => {
  const { pg } = await fixture();
  try {
    await pg.query(`insert into qa_candidates(id,winget_id,version,architecture,status,test_level,installer_sha256,failure_summary,enqueued_at)
      values($1,'VENDOR.APP','1.0','x64','error','psadt-package',$2,$3,now()+interval '1 minute')`, [twin, hash, waitingSummary]);
    const lease = await claimLease(pg);
    expect((await complete(pg, lease)).rows[0].r).toBe(true);
    const statuses = (await pg.query<{ id: string; status: string }>('select id,status from qa_candidates where id in ($1,$2) order by enqueued_at', [waiting, twin])).rows;
    expect(statuses.map(row => row.status)).toEqual(['queued', 'error']);
  } finally { await pg.close(); }
}, 30000);
