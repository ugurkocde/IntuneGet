import { expect, it } from 'vitest';
import { historicalFixture } from './installer-security-fixture';

// Regression: the daily held-installer claim pushed next_check_at 24 hours out
// before any VirusTotal lookup succeeded, so every abandoned lease (lookup
// skipped because the hash is not yet in VirusTotal, an exception, a timeout, a
// killed runner) cost the hash a full day. A claim now leases for a short retry
// horizon and only a completed verdict restores the daily cadence.
const hash = 'a'.repeat(64);
const waiting = '11111111-1111-4111-8111-111111111111';
const runner = '44444444-4444-4444-8444-444444444444';
const waitingSummary = 'VirusTotal: awaiting engine coverage, rechecking daily';
const secret = 'local-fixture-only';

async function fixture() {
  const f = await historicalFixture();
  await f.pg.exec(f.read('../../supabase/migrations/20261012153307_qa_installer_security_holds.sql'));
  await f.pg.exec(f.read('../../supabase/migrations/20261016190552_qa_vt_coverage_holds_and_quota.sql'));
  await f.pg.exec(f.read('../../supabase/migrations/20261016201507_qa_vt_positive_hold_upgrade.sql'));
  await f.pg.exec(f.read('../../supabase/migrations/20261022132553_qa_installer_recheck_customer_cadence.sql'));
  await f.pg.exec(`create unique index qa_candidates_one_active_payload_idx on public.qa_candidates
    (lower(winget_id),version,lower(architecture),upper(installer_sha256))
    where test_level='psadt-package' and status in ('queued','dispatched','running')`);
  await f.pg.exec(f.read('../../supabase/migrations/20261209220000_qa_installer_recheck_setbased_demand.sql'));
  await f.pg.exec(f.read('../../supabase/migrations/20261210010000_qa_vt_recheck_completion_requeue_conflict.sql'));
  // QA_VT_ABANDONED_LEASE_BASELINE=1 skips the fix to prove the guard fails before it.
  if (!process.env.QA_VT_ABANDONED_LEASE_BASELINE) {
    await f.pg.exec(f.read('../../supabase/migrations/20261210120000_qa_installer_recheck_abandoned_lease_retry.sql'));
  }
  await f.pg.query(`insert into qa_candidates(id,winget_id,version,architecture,status,test_level,installer_sha256,failure_summary)
    values($1,'Vendor.App','1.0','x64','error','psadt-package',$2,$3),
      ($4,'Other.App','9','x64','running','psadt-package',$5,null)`, [waiting, hash, waitingSummary, runner, 'b'.repeat(64)]);
  await f.pg.exec(`insert into qa_installer_security_holds(sha256,malicious_verdicts,first_held_at,verdict_at,next_check_at)
    values('${hash}',1,now()-interval '10 days',now()-interval '10 days',now()-interval '1 second')`);
  return f;
}

type Pg = Awaited<ReturnType<typeof fixture>>['pg'];

const claim = async (pg: Pg) =>
  (await pg.query<{ r: { sha256: string; lease: string }[] }>('select claim_qa_installer_security_rechecks($1,$2,5) r', [secret, runner])).rows[0].r;
const complete = (pg: Pg, lease: string, malicious = 1, analyzed = 'now()') =>
  pg.query<{ r: boolean }>(`select complete_qa_installer_security_recheck($1,$2,$3,$4,0,60,${analyzed}) r`, [secret, hash, lease, malicious]);
const hold = async (pg: Pg) => (await pg.query<{
  held: boolean; leased: boolean; retry_minutes: number; lease_minutes: number;
}>(`select released_at is null held, recheck_lease is not null leased,
      (extract(epoch from next_check_at-now())/60)::float8 retry_minutes,
      (extract(epoch from recheck_lease_expires_at-now())/60)::float8 lease_minutes
    from qa_installer_security_holds where sha256=$1`, [hash])).rows[0];

it('does not cost the hash a day when a claimed lease is abandoned', async () => {
  const { pg } = await fixture();
  try {
    const [item] = await claim(pg);
    expect(item.sha256).toBe(hash);
    const state = await hold(pg);
    expect(state.held).toBe(true);
    expect(state.leased).toBe(true);
    // Retry only after the 10 minute lease can no longer complete, and well inside a day.
    expect(state.retry_minutes).toBeGreaterThan(state.lease_minutes);
    expect(state.retry_minutes).toBeLessThanOrEqual(180);
    // The live lease is still exclusive.
    expect(await claim(pg)).toEqual([]);
  } finally { await pg.close(); }
}, 30000);

it('reclaims an abandoned hash after the retry horizon and rejects the stale lease', async () => {
  const { pg } = await fixture();
  try {
    const [first] = await claim(pg);
    await pg.exec(`update qa_installer_security_holds set next_check_at=now()-interval '1 second',
      recheck_lease_expires_at=now()-interval '1 minute'`);
    const [second] = await claim(pg);
    expect(second.sha256).toBe(hash);
    expect(second.lease).not.toBe(first.lease);
    await expect(complete(pg, first.lease)).rejects.toThrow('Daily installer verdict lease rejected');
    expect((await complete(pg, second.lease)).rows[0].r).toBe(true);
  } finally { await pg.close(); }
}, 30000);

it('restores the daily cadence only when a verdict completes, and keeps the hold', async () => {
  const { pg } = await fixture();
  try {
    const [item] = await claim(pg);
    expect((await complete(pg, item.lease)).rows[0].r).toBe(true);
    const state = await hold(pg);
    expect(state.held).toBe(true);
    expect(state.leased).toBe(false);
    expect(state.retry_minutes).toBeGreaterThan(23 * 60);
    expect(state.retry_minutes).toBeLessThanOrEqual(24 * 60);
    expect(await claim(pg)).toEqual([]);
  } finally { await pg.close(); }
}, 30000);

it('treats a stale verdict as a completed daily check', async () => {
  const { pg } = await fixture();
  try {
    const [item] = await claim(pg);
    expect((await complete(pg, item.lease, 0, "now()-interval '30 days'")).rows[0].r).toBe(false);
    const state = await hold(pg);
    expect(state.held).toBe(true);
    expect(state.leased).toBe(false);
    expect(state.retry_minutes).toBeGreaterThan(23 * 60);
  } finally { await pg.close(); }
}, 30000);

it('keeps the short retry when a completion is rejected', async () => {
  const { pg } = await fixture();
  try {
    const [item] = await claim(pg);
    await expect(pg.query("select complete_qa_installer_security_recheck($1,$2,$3,null,0,60,now())", [secret, hash, item.lease])).rejects.toThrow();
    const state = await hold(pg);
    expect(state.held).toBe(true);
    expect(state.leased).toBe(true);
    expect(state.retry_minutes).toBeLessThanOrEqual(180);
  } finally { await pg.close(); }
}, 30000);

it('does not weaken any hold, hash pin or release rule', async () => {
  const { pg } = await fixture();
  try {
    const pins = async () => (await pg.query<{ id: string; sha: string; status: string }>(
      'select id,installer_sha256 sha,status from qa_candidates order by id')).rows;
    const before = await pins();
    await claim(pg);
    await pg.exec(`update qa_installer_security_holds set next_check_at=now()-interval '1 second',
      recheck_lease_expires_at=now()-interval '1 minute'`);
    await claim(pg);
    // An abandoned lease never releases, requeues or re-pins anything.
    expect((await hold(pg)).held).toBe(true);
    expect(await pins()).toEqual(before);
    // A flagged verdict still never releases the hold.
    const [item] = await claim(pg).then(async c => c.length ? c : (await pg.exec(`update qa_installer_security_holds
      set next_check_at=now()-interval '1 second',recheck_lease_expires_at=now()-interval '1 minute'`), await claim(pg)));
    expect((await complete(pg, item.lease, 2)).rows[0].r).toBe(true);
    expect((await hold(pg)).held).toBe(true);
  } finally { await pg.close(); }
}, 30000);

it('keeps the weekly cadence for a hash without demand even after a short retry horizon', async () => {
  const { pg } = await fixture();
  try {
    await pg.query("insert into qa_vt_requests(sha256,operation,reserved_at) values($1,'hash_lookup',now()-interval '1 day')", [hash]);
    // Metered lookup reserved yesterday and no awaiting customer job: not claimable yet.
    expect(await claim(pg)).toEqual([]);
  } finally { await pg.close(); }
}, 30000);
