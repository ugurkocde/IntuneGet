import { beforeEach, expect, it, vi } from 'vitest';
import { loadUpdateHolds, type UpdateTarget } from './update-holds';

const resolveInstaller = vi.hoisted(() => vi.fn());
vi.mock('./trigger', () => ({ getLatestInstallerInfo: resolveInstaller }));

const update = { id: 'card', winget_id: 'Example.App', latest_version: '2' };
const block = { winget_id: update.winget_id, version: '2', architecture: 'x64', installer_sha256: 'A'.repeat(64),
  block_code: 'user_scope_machine_dependencies', detail: 'private' };
const repair = { ...block, status: 'pending', resolution: 'private', failure_summary: 'private',
  qa_candidates: { installer_sha256: block.installer_sha256 } };
const info = { latestVersion: '2', installerSha256: 'a'.repeat(64) };

function client(tables: Record<string, unknown[]> = {}, errors: string[] = [], hang?: string) {
  const rows: Record<string, unknown[]> = { qa_package_blocks: [block], qa_repair_requests: [repair], ...tables };
  return { from(table: string) {
    let data = [...(rows[table] ?? [])] as Record<string, unknown>[];
    return {
      select(columns: string) {
        if (table === 'qa_repair_requests' && !columns.includes('qa_candidates!inner(installer_sha256)')) data = [];
        return this;
      },
      in(key: string, values: unknown[]) { data = data.filter(row => values.includes(row[key])); return this; },
      eq(key: string, value: unknown) { return this.in(key, [value]); },
      order(key: string, { ascending }: { ascending: boolean }) {
        data.sort((a, b) => String(a[key]).localeCompare(String(b[key])) * (ascending ? 1 : -1));
        return this;
      },
      limit(count: number) { data = data.slice(0, count); return this; },
      abortSignal(signal: AbortSignal) { expect(signal).toBeInstanceOf(AbortSignal); return this; },
      then(resolve: (value: unknown) => void) {
        if (table !== hang) resolve({ data, error: errors.includes(table) ? { message: 'private' } : null });
      },
    };
  } } as unknown as Parameters<typeof loadUpdateHolds>[0];
}
const load = (targets: UpdateTarget[] = [], db = client()) => loadUpdateHolds(db, [{ update, targets }]);
beforeEach(() => { resolveInstaller.mockReset().mockResolvedValue({ ok: true, info }); });

it('8 G requires the same architecture and hash', async () => {
  expect((await load([{ architecture: 'x86' }])).size).toBe(0);
  resolveInstaller.mockResolvedValue({ ok: true, info: { ...info, installerSha256: 'b'.repeat(64) } });
  expect((await load()).size).toBe(0);
});
it('9 G requires every scope to resolve to a blocked payload, regardless of block code', async () => {
  const targets = [{ install_scope: 'user' }, { install_scope: 'machine' }];
  expect((await load(targets)).size).toBe(1);
  resolveInstaller.mockImplementation((_db, _id, _arch, scope) => ({ ok: true,
    info: scope === 'machine' ? { ...info, installerSha256: 'b'.repeat(64) } : info }));
  expect((await load(targets)).size).toBe(0);
});
it('10-11 G leaves changed versions and uncertain lookups actionable', async () => {
  resolveInstaller.mockResolvedValueOnce({ ok: true, info: { ...info, latestVersion: '3' } })
    .mockRejectedValueOnce(new Error('offline'));
  expect((await load()).size).toBe(0);
  expect((await load()).size).toBe(0);
  expect((await load([], client({}, ['package_eligibility_blocks']))).size).toBe(0);
  expect((await load([], client({ qa_package_blocks: Array(1000).fill(block) }))).size).toBe(0);
});
it('12 G skips clean batches and deduplicates installations', async () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ update: { ...update, id: String(i) }, targets: [] }));
  await loadUpdateHolds(client({ qa_package_blocks: [] }), rows.map(({ update, targets }) => ({
    update: { ...update, winget_id: 'App.' + update.id }, targets,
  })));
  expect(resolveInstaller).not.toHaveBeenCalled();
  expect((await loadUpdateHolds(client(), rows.slice(0, 74))).size).toBe(74);
  expect(resolveInstaller).toHaveBeenCalledOnce();
});
it('13 G exposes only a validated dependency name and matching repair state', async () => {
  const dependency = { ...block, block_code: 'unreviewed_dependency',
    detail: 'WinGet dependency Example.Runtime is not in the reviewed redistribution allowlist.' };
  const db = client({ qa_package_blocks: [dependency], qa_repair_requests: [
    { ...repair, status: 'blocked', qa_candidates: { installer_sha256: 'B'.repeat(64) } }, repair,
  ] });
  expect((await load([], db)).get('card')).toEqual({ scope: 'version', reason: 'dependency',
    dependency: 'Example.Runtime', retest: 'open', latest_test_at: null });
  const result = await load([], client({ qa_package_blocks: [{ ...dependency, detail: 'private' }] }));
  expect(JSON.stringify([...result])).not.toContain('private');
});
it('14 G keeps holds when optional evidence fails', async () => {
  expect((await load([], client({}, ['qa_package_results', 'qa_repair_requests']))).get('card'))
    .toMatchObject({ retest: 'unknown', latest_test_at: null });
});
it('shows whole app blocks without resolving an installer', async () => {
  const db = client({ package_eligibility_blocks: [{ winget_id: update.winget_id, block_code: 'vendor_retired' }] });
  expect((await load([], db)).get('card')?.scope).toBe('app');
  expect(resolveInstaller).not.toHaveBeenCalled();
});

it('limits distinct installer reads to twenty with four in flight', async () => {
  const inputs = Array.from({ length: 25 }, (_, i) => ({
    update: { ...update, id: String(i), winget_id: 'App.' + i }, targets: [],
  }));
  let active = 0;
  let peak = 0;
  resolveInstaller.mockImplementation(async () => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return { ok: true, info };
  });
  const db = client({ qa_package_blocks: inputs.map(i => ({ ...block, winget_id: i.update.winget_id })) });
  expect((await loadUpdateHolds(db, inputs)).size).toBe(20);
  expect(resolveInstaller).toHaveBeenCalledTimes(20);
  expect(peak).toBe(4);
});

const passed = { ...block, tested_version: '2', outcome: 'Passed', tested_at_utc: '2026-12-28T12:00:00Z' };
it.each(['Failed', 'missing', 'Passed'])('checks both installers when the other result is %s', async outcome => {
  const other = { ...block, installer_sha256: 'B'.repeat(64) };
  resolveInstaller.mockImplementation((_db, _id, _arch, scope) => ({ ok: true,
    info: scope === 'machine' ? { ...info, installerSha256: other.installer_sha256 } : info }));
  const holds = await load([{ install_scope: 'user' }, { install_scope: 'machine' }], client({
    qa_package_blocks: [block, other],
    qa_package_results: [passed, ...(outcome === 'missing' ? [] : [
      { ...passed, ...other, outcome, tested_at_utc: '2026-12-27T00:00:00Z' },
    ])],
  }));
  expect(holds.get('card')?.latest_test_at).toBe(passed.tested_at_utc);
  expect(holds.get('card')?.latest_test_passed).toBe(outcome === 'Passed' ? true : undefined);
});

it('uses the newest matching test and repair after filtering and ordering', async () => {
  const db = client({
    qa_package_results: [
      ...Array(1000).fill({ ...passed, tested_version: '3', tested_at_utc: '2026-12-30T12:00:00Z' }),
      { ...passed, outcome: 'Failed', tested_at_utc: '2026-12-01T12:00:00Z' }, passed,
    ],
    qa_repair_requests: [{ ...repair, updated_at: '2026-12-01', status: 'blocked' }, { ...repair, updated_at: '2026-12-28' }],
  });
  expect((await load([], db)).get('card')).toMatchObject({
    latest_test_at: passed.tested_at_utc, latest_test_passed: true, retest: 'open',
  });
});

it.each(['qa_package_blocks', 'package_eligibility_blocks', 'qa_package_results', 'qa_repair_requests', 'installer'])(
  'bounds a non-settling %s read', async table => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    try {
      if (table === 'installer') resolveInstaller.mockReturnValue(new Promise(() => {}));
      const pending = load([], client({ qa_package_results: [passed] }, [], table));
      await new Promise(resolve => setImmediate(resolve));
      controller.abort();
      const result = await Promise.race([pending, new Promise<never>((_, reject) =>
        setImmediate(() => reject(new Error('deadline ignored'))))]);
      expect(timeout).toHaveBeenCalledTimes(1);
      if (table === 'qa_package_results' || table === 'qa_repair_requests') {
        expect(result.get('card')).toMatchObject({ latest_test_at: null, retest: 'unknown' });
      } else expect(result.size).toBe(0);
    } finally { timeout.mockRestore(); }
  });
