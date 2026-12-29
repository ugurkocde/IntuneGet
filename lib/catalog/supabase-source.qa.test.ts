import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
const row = { winget_id: 'Example.App', tested_version: '1', architecture: 'x64',
  installer_sha256: 'A'.repeat(64), outcome: 'Passed', test_level: 'psadt-package',
  package_profile_sha256: 'B'.repeat(64), tested_at_utc: '2026-10-11T00:00:00Z' };
function setup(blocks: unknown[], unavailable = false, failAfterFirstPage = false) {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://catalog.example.invalid');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'test-anon-key');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-key');
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/qa_package_blocks')) {
      expect(new Headers(init.headers).get('apikey')).toBe('test-service-key');
      expect(url.searchParams.get('select')).toBe('winget_id,version,architecture,installer_sha256');
      const offset = Number(url.searchParams.get('offset') || 0);
      const limit = Number(url.searchParams.get('limit') || blocks.length);
      return unavailable || (failAfterFirstPage && offset > 0)
        ? Response.json({ message: 'Unavailable' }, { status: 503 })
        : Response.json(blocks.slice(offset, offset + limit));
    }
    return Response.json([row, { ...row, winget_id: 'Other.App', outcome: 'Failed' }]);
  }));
}
describe('Supabase QA deployment presentation', () => {
  it('returns truthful lifecycle evidence with private exact tuple availability', async () => {
    setup([{ winget_id: row.winget_id, version: '1', architecture: 'x64', installer_sha256: row.installer_sha256 }]);
    const { SupabaseCatalogSource } = await import('./supabase-source');
    const rows = await new SupabaseCatalogSource().getQaStatuses(['Example.App', 'Other.App']);
    expect(rows[0]).toMatchObject({ outcome: 'Passed', deployment_blocked: true });
    expect(rows[1]).toMatchObject({ outcome: 'Failed', deployment_blocked: false });
  });
  it('does not expose a passed badge when availability verification fails', async () => {
    setup([], true);
    const { SupabaseCatalogSource } = await import('./supabase-source');
    expect(await new SupabaseCatalogSource().getQaStatuses(['Example.App', 'Other.App']))
      .toEqual([expect.objectContaining({ outcome: 'Failed' })]);
  });
  it('retains failed rows but hides Passed when only the anon key is configured', async () => {
    setup([]);
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
    const { SupabaseCatalogSource } = await import('./supabase-source');
    expect(await new SupabaseCatalogSource().getQaStatuses(['Example.App', 'Other.App']))
      .toEqual([expect.objectContaining({ outcome: 'Failed' })]);
    expect(vi.mocked(fetch).mock.calls.every(([input]) =>
      !new URL(String(input)).pathname.endsWith('/qa_package_blocks'))).toBe(true);
  });
  it.each([undefined, row.package_profile_sha256])(
    'rejects if availability is lost while reading a single QA result (%s)', async profile => {
      setup([]);
      vi.stubGlobal('fetch', vi.fn(async () => {
        vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
        return Response.json({ ...row, detection: {}, phase_results: {},
          install_command: 'install', uninstall_command: 'uninstall' });
      }));
      const { SupabaseCatalogSource } = await import('./supabase-source');
      await expect(new SupabaseCatalogSource().getQaResult(row.winget_id, profile)).rejects.toThrow('QA deployment availability');
    }
  );
  it.each([
    [undefined, 'Failed'], [row.package_profile_sha256, 'Failed'],
    [undefined, 'Passed'], [row.package_profile_sha256, 'Passed'],
  ])('preserves only Failed detail evidence when block lookup fails (%s, %s)', async (profile, outcome) => {
    setup([]);
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (new URL(input).pathname.endsWith('/qa_package_blocks')) {
        return Response.json({ message: 'Unavailable' }, { status: 400 });
      }
      return Response.json({ ...row, outcome, detection: {}, phase_results: {},
        install_command: 'install', uninstall_command: 'uninstall' });
    }));
    const { SupabaseCatalogSource } = await import('./supabase-source');
    const lookup = new SupabaseCatalogSource().getQaResult(row.winget_id, profile);
    if (outcome === 'Passed') await expect(lookup).rejects.toThrow('QA deployment availability');
    else {
      const result = await lookup;
      expect(result).toMatchObject({ outcome: 'Failed' });
      expect(result).not.toHaveProperty('deployment_blocked');
    }
  });
  it('finds an exact block after a full PostgREST page', async () => {
    const historical = Array.from({ length: 1000 }, (_, i) => ({ winget_id: row.winget_id,
      version: String(i + 2), architecture: 'x64', installer_sha256: 'C'.repeat(64) }));
    setup([...historical, { winget_id: row.winget_id, version: '1', architecture: 'x64',
      installer_sha256: row.installer_sha256 }]);
    const { SupabaseCatalogSource } = await import('./supabase-source');
    const rows = await new SupabaseCatalogSource().getQaStatuses(['Example.App', 'Other.App']);
    expect(rows[0]).toMatchObject({ outcome: 'Passed', deployment_blocked: true });
  });
  it('hides a passed badge if a later block page is unavailable', async () => {
    setup(Array.from({ length: 1001 }, () => ({ winget_id: row.winget_id, version: '2',
      architecture: 'x64', installer_sha256: 'C'.repeat(64) })), false, true);
    const { SupabaseCatalogSource } = await import('./supabase-source');
    expect(await new SupabaseCatalogSource().getQaStatuses(['Example.App', 'Other.App']))
      .toEqual([expect.objectContaining({ outcome: 'Failed' })]);
  });
});

describe('exact installer evidence', () => {
  const failed = { ...row, outcome: 'Failed' };
  const latest = { ...failed, installer_sha256: 'a'.repeat(64), tested_at_utc: '2026-12-24T12:00:00Z',
    detection: {}, phase_results: {}, install_command: 'new', uninstall_command: 'remove' };
  async function read(catalog: typeof row, runs: unknown[] | null, service = true, blocked = true) {
    setup([]);
    if (!service) vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/qa_package_results')) {
        const columns = url.searchParams.get('select')!.split(',');
        return runs ? Response.json(runs.map(run => Object.fromEntries(
          Object.entries(run as object).filter(([key]) => columns.includes(key))
        ))) : Response.json({}, { status: 400 });
      }
      if (url.pathname.endsWith('/qa_package_blocks')) return Response.json(blocked ? [{ ...row, version: '1' }] : []);
      const columns = url.searchParams.get('select')!.split(',');
      const selected = Object.fromEntries(Object.entries(catalog).filter(([key]) => columns.includes(key)));
      return Response.json(url.searchParams.get('winget_id')?.startsWith('eq.') ? selected : [selected]);
    }));
    const { SupabaseCatalogSource } = await import('./supabase-source');
    const source = new SupabaseCatalogSource();
    return [(await source.getQaStatuses([row.winget_id]))[0], await source.getQaResult(row.winget_id)];
  }
  it.each(['Failed', 'Passed'])('1-2 B selects a later deployment %s in status and details', async outcome => {
    const results = await read(failed, [{ ...latest, outcome }, failed]);
    for (const result of results) expect(result).toMatchObject({ outcome, tested_at_utc: latest.tested_at_utc });
    expect(results[1]).toHaveProperty('install_command', 'new');
  });
  it.each([null, 'not_found', 'error', 'skipped', 'clean'])('retains malicious evidence despite a later %s pass', async status => {
    const pass = { ...latest, outcome: 'Passed', virustotal_status: status, virustotal_malicious: 0 };
    const flag = { ...failed, virustotal_status: 'flagged', virustotal_malicious: 3 };
    for (const [catalog, runs] of [[flag, [pass]], [failed, [pass, flag]]] as const) {
      for (const result of await read(catalog, [...runs], true, false)) {
        expect(result).toMatchObject({ outcome: 'Failed', virustotal_status: 'flagged', virustotal_malicious: 3 });
      }
    }
  });
  it('reports unavailable details for a pass when evidence times out', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
    try {
      await expect(read(row, [], true, false)).rejects.toThrow('QA evidence');
    } finally {
      timeout.mockRestore();
    }
  });

  it('keeps the exact block in status and details when evidence times out', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
    try {
      for (const result of await read(row, [])) expect(result).toMatchObject({ deployment_blocked: true });
    } finally {
      timeout.mockRestore();
    }
  });

  it('keeps failures and suppresses unverified passes when package evidence times out', async () => {
    setup([]);
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
    try {
      vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/qa_package_results')) {
          init.signal?.throwIfAborted();
          return Response.json([{ ...latest, outcome: 'Passed' }]);
        }
        if (url.pathname.endsWith('/qa_package_blocks')) return Response.json([]);
        return Response.json(url.searchParams.get('winget_id')?.startsWith('eq.') ? failed : [row]);
      }));
      const { SupabaseCatalogSource } = await import('./supabase-source');
      const source = new SupabaseCatalogSource();
      expect(await source.getQaResult(row.winget_id)).toMatchObject(failed);
      expect(await source.getQaStatuses([row.winget_id])).toEqual([]);
      expect(timeout).toHaveBeenCalledWith(3000);
    } finally {
      timeout.mockRestore();
    }
  });
  it('keeps the catalog failure for dispatch of B after a later pass of A', async () => {
    setup([]);
    const b = { ...failed, installer_sha256: 'C'.repeat(64), virustotal_status: 'clean',
      virustotal_malicious: 0, virustotal_suspicious: 0, virustotal_total_engines: 72 };
    const a = { ...latest, outcome: 'Passed' };
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input);
      const params = url.searchParams;
      if (url.pathname.endsWith('/qa_results')) return Response.json({ ...failed, phase_results: {}, changes: null });
      if (url.pathname.endsWith('/qa_package_blocks')) return Response.json([]);
      if (!params.has('installer_sha256')) return Response.json([a, b]);
      return Response.json(params.get('installer_sha256') === 'eq.' + b.installer_sha256 &&
        !params.has('virustotal_malicious') && !params.has('outcome') ? [b] : []);
    }));
    const { enforceQaGate, QaGateError } = await import('../qa/gate');
    await expect(enforceQaGate({ wingetId: row.winget_id, version: '1', architecture: 'x64',
      installerSha256: b.installer_sha256, resolvedPackageDependencies: [] })).rejects.toBeInstanceOf(QaGateError);
  });
  it('3,6 G keeps a blocked pass over a newer failure', async () => {
    for (const result of await read(row, [latest, row])) expect(result).toMatchObject({ outcome: 'Passed', deployment_blocked: true });
  });
  it('4 G rejects other versions, architectures and hashes', async () => {
    const unrelated = { ...latest, virustotal_malicious: 1, installer_sha256: 'F'.repeat(64) };
    for (const result of await read(failed, [{ ...latest, outcome: 'Passed' }, unrelated])) {
      expect(result?.outcome).toBe('Passed');
    }
    for (const result of await read(failed, [{ ...latest, tested_version: '2' }, { ...latest, architecture: 'x86' },
      { ...latest, installer_sha256: 'C'.repeat(64) }])) expect(result).toMatchObject(failed);
  });
  it('5 G keeps catalog evidence on errors, truncation, missing credentials or incomplete details', async () => {
    for (const runs of [null, Array(1000).fill(latest), []]) {
      for (const result of await read(failed, runs)) expect(result).toMatchObject(failed);
    }
    for (const result of await read(failed, [latest], false)) expect(result).toMatchObject(failed);
    expect((await read(failed, [{ ...latest, detection: null }]))[1]).toMatchObject(failed);
  });
});
