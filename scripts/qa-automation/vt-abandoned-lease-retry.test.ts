import fs from 'node:fs';
import { expect, it } from 'vitest';
import { historicalFixture } from './installer-security-fixture';

// Regression: the daily held-installer claim pushed next_check_at 24 hours out
// before any VirusTotal lookup succeeded, so every abandoned lease (lookup
// skipped because the hash is not yet in VirusTotal, an exception, a timeout, a
// killed runner) cost the hash a full day. A claim now leases for a short retry
// horizon and only a completed verdict restores the daily cadence.
//
// The short horizon is only safe while no metered lookup was made: a recheck
// lease skips the cache, so a granted hash_lookup reservation spends one
// VirusTotal request, and a hash that stays missing (404) never completes. The
// reservation therefore holds the daily cadence in the same transaction.
const hash = 'a'.repeat(64);
const waiting = '11111111-1111-4111-8111-111111111111';
const runner = '44444444-4444-4444-8444-444444444444';
const waitingSummary = 'VirusTotal: awaiting engine coverage, rechecking daily';
const secret = 'local-fixture-only';

async function fixture() {
  const f = await historicalFixture();
  // The full reservation chain, so the reservation function matches production.
  for (const name of [
    '20260714201549_installer_preflight_health', '20261012153307_qa_installer_security_holds',
    '20261016190552_qa_vt_coverage_holds_and_quota', '20261016201507_qa_vt_positive_hold_upgrade',
    '20261016210756_qa_vt_public_submission_bridge', '20261017005156_qa_vt_metadata_rechecks',
    '20261017032327_qa_vt_ledger_acl', '20261017142911_qa_vt_submission_dispatch_binding',
    '20261017162556_qa_vt_terminal_lookup_proof', '20261017162626_qa_vt_terminal_verdict_completion',
    '20261018044857_qa_vt_terminal_metadata_admission', '20261018130856_qa_vt_fair_metadata_selection',
    '20261018140859_qa_vt_metadata_drain', '20261018163200_qa_vt_preflight_priority',
    '20261018183000_qa_vt_upload_url_recovery', '20261018230638_qa_vt_post_analysis_hash_recheck',
    '20261019024840_qa_vt_post_upload_priority',
  ]) await f.pg.exec(f.read('../../supabase/migrations/' + name + '.sql').replaceAll('\r\n', '\n'));
  await f.pg.exec(f.read('../../supabase/migrations/20261022132553_qa_installer_recheck_customer_cadence.sql'));
  await f.pg.exec(`create unique index qa_candidates_one_active_payload_idx on public.qa_candidates
    (lower(winget_id),version,lower(architecture),upper(installer_sha256))
    where test_level='psadt-package' and status in ('queued','dispatched','running')`);
  await f.pg.exec(f.read('../../supabase/migrations/20261209220000_qa_installer_recheck_setbased_demand.sql'));
  await f.pg.exec(f.read('../../supabase/migrations/20261210010000_qa_vt_recheck_completion_requeue_conflict.sql'));
  // QA_VT_ABANDONED_LEASE_BASELINE=1 skips the fix to prove the guard fails before it.
  // QA_VT_ABANDONED_LEASE_MIGRATION overrides the migration file, to run an earlier revision of it.
  if (!process.env.QA_VT_ABANDONED_LEASE_BASELINE) {
    await f.pg.exec(process.env.QA_VT_ABANDONED_LEASE_MIGRATION
      ? fs.readFileSync(process.env.QA_VT_ABANDONED_LEASE_MIGRATION, 'utf8')
      : f.read('../../supabase/migrations/20261210120000_qa_installer_recheck_abandoned_lease_retry.sql'));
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
const reserve = (pg: Pg, lease: string) =>
  pg.query<{ r: { reservationId: string | null } }>("select reserve_qa_vt_candidate_request($1,$2,$3,'hash_lookup',$4) r", [secret, runner, hash, lease]);
// Simulates the wall clock passing the lease expiry, as an abandoned runner would leave it.
const abandon = (pg: Pg) => pg.exec(`update qa_installer_security_holds set recheck_lease_expires_at=now()-interval '1 minute'`);
// Moves the wall clock forward by shifting every stored timestamp back.
const age = (pg: Pg, hours: number) => pg.exec(`update qa_installer_security_holds set next_check_at=next_check_at-interval '${hours} hours',
    recheck_lease_expires_at=recheck_lease_expires_at-interval '${hours} hours';
  update qa_vt_requests set reserved_at=reserved_at-interval '${hours} hours'`);
const hold = async (pg: Pg) => (await pg.query<{
  held: boolean; leased: boolean; retry_minutes: number; lease_minutes: number;
}>(`select released_at is null held, recheck_lease is not null leased,
      (extract(epoch from next_check_at-now())/60)::float8 retry_minutes,
      (extract(epoch from recheck_lease_expires_at-now())/60)::float8 lease_minutes
    from qa_installer_security_holds where sha256=$1`, [hash])).rows[0];
const lookups = async (pg: Pg) => Number((await pg.query<{ n: string }>(
  "select count(*) n from qa_vt_requests where sha256=$1 and operation='hash_lookup' and recheck_lease is not null", [hash])).rows[0].n);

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

it('keeps the 2 hour retry for a lease that never reserved a lookup, and reclaims it after 2 hours', async () => {
  const { pg } = await fixture();
  try {
    const [first] = await claim(pg);
    // Claimed, nothing reserved, runner abandoned: no metered request was made.
    expect(await lookups(pg)).toBe(0);
    await abandon(pg);
    const state = await hold(pg);
    expect(state.retry_minutes).toBeGreaterThan(105);
    expect(state.retry_minutes).toBeLessThanOrEqual(120);
    // Still inside the 2 hour horizon: not reclaimable.
    expect(await claim(pg)).toEqual([]);
    // Three hours pass, beyond the 2 hour retry.
    await age(pg, 3);
    const [second] = await claim(pg);
    expect(second.sha256).toBe(hash);
    expect(second.lease).not.toBe(first.lease);
  } finally { await pg.close(); }
}, 30000);

it('does not make an abandoned lease reclaimable for 24 hours once it reserved a metered lookup', async () => {
  const { pg } = await fixture();
  try {
    // A customer job is waiting, so the only thing keeping the hash back is next_check_at.
    await pg.query("insert into packaging_jobs(installer_sha256,qa_candidate_id,status) values($1,$2,'awaiting_qa')", [hash, waiting]);
    const [item] = await claim(pg);
    // The claim alone is the short retry.
    expect((await hold(pg)).retry_minutes).toBeLessThanOrEqual(120);
    // The runner reserves the lookup (cache skipped, one metered request) and then abandons
    // the lease, for example on a VirusTotal 404 which never calls complete.
    expect((await reserve(pg, item.lease)).rows[0].r.reservationId).toBeTruthy();
    expect(await lookups(pg)).toBe(1);
    await abandon(pg);
    const state = await hold(pg);
    expect(state.held).toBe(true);
    expect(state.retry_minutes).toBeGreaterThan(23 * 60);
    expect(state.retry_minutes).toBeLessThanOrEqual(24 * 60);
    // Three hours later, and well past the old 2 hour retry: still not reclaimable.
    await age(pg, 3);
    expect(await claim(pg)).toEqual([]);
    await age(pg, 18);
    expect(await claim(pg)).toEqual([]);
    expect(await lookups(pg)).toBe(1);
    // Only once the 24 hours have passed is it claimable again.
    await age(pg, 3);
    const [again] = await claim(pg);
    expect(again.sha256).toBe(hash);
    expect(again.lease).not.toBe(item.lease);
  } finally { await pg.close(); }
}, 30000);

it('never shortens a longer hold when a lookup is reserved', async () => {
  const { pg } = await fixture();
  try {
    const [item] = await claim(pg);
    await pg.exec("update qa_installer_security_holds set next_check_at=now()+interval '3 days'");
    expect((await reserve(pg, item.lease)).rows[0].r.reservationId).toBeTruthy();
    expect((await hold(pg)).retry_minutes).toBeGreaterThan(2 * 24 * 60);
  } finally { await pg.close(); }
}, 30000);

it('keeps the short retry when the reservation is refused and no lookup is spent', async () => {
  const { pg } = await fixture();
  try {
    const [item] = await claim(pg);
    // A provider cool-down grants no reservation, so nothing metered was spent.
    await pg.exec("update qa_vt_request_budget set blocked_until=now()+interval '5 minutes'");
    expect((await reserve(pg, item.lease)).rows[0].r.reservationId).toBeNull();
    expect(await lookups(pg)).toBe(0);
    expect((await hold(pg)).retry_minutes).toBeLessThanOrEqual(120);
    // A rejected lease binding raises and leaves the hold untouched.
    await expect(reserve(pg, '99999999-9999-4999-8999-999999999999')).rejects.toThrow('recheck lease rejected');
    expect((await hold(pg)).retry_minutes).toBeLessThanOrEqual(120);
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
