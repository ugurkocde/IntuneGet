import { SLOW_INSTALLER_MESSAGE } from '@/lib/qa/installer-messages';
import { enrichCustomerQaStatus } from './customer-qa-status';
import type { PackagingJob } from '@/lib/db/types';
import { describeQaGateError, QaGateNotPassedError, QaSecurityGateError } from '@/lib/qa/gate';
const { state, from, holds, retries } = vi.hoisted(() => ({
  state: { repairs: [] as Record<string, unknown>[], repairError: false, repairCount: null as number | null, configured: true, candidates: [] as Record<string, unknown>[], results: [] as Record<string, unknown>[], reputation: [] as Record<string, unknown>[], blocks: [] as Record<string, unknown>[], blocksError: false, blocksThrow: false, error: false },
  from: vi.fn(), holds: vi.fn(), retries: vi.fn(),
}));
vi.mock('@/lib/supabase', () => ({ isSupabaseServerConfigured: () => state.configured, createServerClient: () => ({ from }) }));
vi.mock('@/lib/qa/installer-security-holds', async original => ({
  ...(await original<typeof import('@/lib/qa/installer-security-holds')>()),
  loadInstallerSecurityHolds: holds,
}));
vi.mock('@/lib/qa/source-backoff', () => ({ qaSourceKey: (row: { id: string }) => row.id, qaSourceRetryAtMany: retries }));
const id = '10000000-0000-4000-8000-000000000001';
const other = '10000000-0000-4000-8000-000000000002';
it.each(['2026-11-10T00:00:00.123456+00:00', '2026-11-10T00:00:00.000Z'])('preserves existing provider request and creation timestamps during display enrichment: %s', async timestamp => {
  const input = job({ created_at: timestamp, qa_requested_at: timestamp });
  const [result] = await enrichCustomerQaStatus([input]);
  expect(result.created_at).toBe(timestamp);
  expect(result.qa_requested_at).toBe(timestamp);
});
const hash = 'a'.repeat(64), profile = 'b'.repeat(64);
const candidate = (patch = {}) => ({ id, winget_id: 'Example.App', version: '1.0', architecture: 'x64', installer_url: 'https://example.test/file.exe', installer_sha256: hash, package_profile_sha256: profile, status: 'queued', phase: null, next_retry_at: '-infinity', ...patch });
const job = (patch = {}) => ({ id: 'job1', status: 'awaiting_qa', qa_candidate_id: id, winget_id: 'Example.App', version: '1.0', architecture: 'x64', installer_sha256: hash, ...patch }) as PackagingJob;
beforeEach(() => {
  vi.clearAllMocks(); state.configured = true; state.error = false; state.candidates = [candidate()]; state.results = []; state.reputation = [];
  state.repairs = []; state.repairError = false; state.repairCount = null;
  state.blocks = []; state.blocksError = false; state.blocksThrow = false;
  holds.mockResolvedValue(new Map()); retries.mockResolvedValue(new Map());
  from.mockImplementation((table: string) => {
    if (table === 'qa_package_blocks' && state.blocksThrow) throw Error('private block lookup error');
    const q = { ilikeAnyOf: vi.fn(() => q), abortSignal: vi.fn(() => q), order: vi.fn(() => q), select: vi.fn(() => q), in: vi.fn(() => q), limit: vi.fn(() => q), then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: table === 'qa_candidates' ? state.candidates : table === 'catalog_file_reputation' ? state.reputation : state.results, error: state.error ? { message: 'private engine RawEngine https://private.test?token=secret' } : null }).then(resolve) };
    if (table === 'qa_repair_requests') q.then = resolve => Promise.resolve({
      data: state.repairs, count: state.repairCount ?? state.repairs.length, error: state.repairError ? { message: 'private' } : null,
    }).then(resolve);
    if (table === 'qa_package_blocks') q.then = resolve => Promise.resolve({ data: state.blocks, error: state.blocksError ? { message: 'private block error' } : null }).then(resolve);
    return q;
  });
});
describe('scheduled infrastructure retry', () => {
  const messages = [
    'The packaging files could not be downloaded. Nothing was changed in Intune. Retrying once automatically.',
    'Intune did not accept the new app yet. This can happen shortly after connecting a tenant. Nothing was created. Retrying once automatically in a few minutes.',
    'The build machine was lost before the app reached Intune. Retrying once automatically.',
    'The build runner lost contact. Retrying once automatically.',
    'The build runner lost contact before any packaging step started. Retrying once automatically.',
  ];
  const retry = { infrastructure_retry_count: 1, status_message: messages[0], qa_resume_due_at: '2030-01-01T00:00:00Z', error_code: null };
  beforeEach(() => {
    state.candidates = [candidate({ status: 'passed' })];
    state.results = [{ ...candidate(), tested_version: '1.0', outcome: 'Passed', virustotal_status: 'clean' }];
  });
  it.each(messages)('shows the scheduled time for %s', async message => {
    const [actual] = await enrichCustomerQaStatus([job({ ...retry, status_message: message })]);
    expect(actual.qa_status).toEqual({ category: 'automatic_retry', message, nextEventAt: '2030-01-01T00:00:00.000Z' });
  });
  it.each([{ infrastructure_retry_count: 0 }, { infrastructure_retry_count: 2 },
    { status_message: messages[0] + ' private detail' }, { status_message: 'Resuming validation' }])('ignores stale or unknown text %o', async patch => {
    const [actual] = await enrichCustomerQaStatus([job({ ...retry, ...patch })]);
    expect(actual.qa_status).toMatchObject({ category: 'unavailable', nextEventAt: null });
    expect(actual.qa_status?.message).not.toContain('private detail');
  });
  it('uses the matching reputation result even without a candidate row', async () => {
    state.candidates = [];
    state.results[0].virustotal_status = 'unknown';
    const [actual] = await enrichCustomerQaStatus([job({ ...retry, execution_profile_sha256: profile })]);
    expect(actual.qa_status?.category).toBe('reputation_unknown');
  });
  it('keeps security holds ahead of a retry', async () => {
    holds.mockResolvedValue(new Map([[hash, { reason: 'Installer flagged' }]]));
    const [actual] = await enrichCustomerQaStatus([job(retry)]);
    expect(actual.qa_status?.category).toBe('installer_security_hold');
  });
  it.each([['queued', 'queued'], ['running', 'testing'], ['dispatched', 'testing']])('prioritizes %s even with missing backoff evidence', async (status, category) => {
    state.candidates = [candidate({ status })];
    retries.mockRejectedValueOnce(Error('unavailable'));
    const [actual] = await enrichCustomerQaStatus([job(retry)]);
    expect(actual.qa_status?.category).toBe(category);
  });
  it.each([['unknown', 'reputation_unknown'], ['flagged', 'installer_security_hold']])('prioritizes the %s verdict', async (verdict, category) => {
    state.results[0].virustotal_status = verdict;
    retries.mockRejectedValueOnce(Error('unavailable'));
    const [actual] = await enrichCustomerQaStatus([job(retry)]);
    expect(actual.qa_status?.category).toBe(category);
  });
});

describe('slow installer download', () => {
  const message = SLOW_INSTALLER_MESSAGE;
  const slow = { status_message: message, qa_resume_due_at: '2030-01-01T00:00:00Z', error_code: null };
  it.each([id, null])('shows the automatic retry for candidate %s', async qa_candidate_id => {
    state.candidates = qa_candidate_id ? [candidate({ status: 'passed' })] : [];
    if (qa_candidate_id) state.results = [{ ...candidate(), tested_version: '1.0', outcome: 'Passed' }];
    const [actual] = await enrichCustomerQaStatus([job({ ...slow, qa_candidate_id })]);
    expect(actual.qa_status).toEqual({ category: 'source_retry', message, nextEventAt: '2030-01-01T00:00:00.000Z' });
  });
  it('keeps a security hold ahead of the download retry', async () => {
    holds.mockResolvedValue(new Map([[hash, { reason: 'Installer flagged', nextCheckAt: '2030-02-01' }]]));
    const [actual] = await enrichCustomerQaStatus([job(slow)]);
    expect(actual.qa_status).toMatchObject({ category: 'installer_security_hold', nextEventAt: '2030-02-01T00:00:00.000Z' });
  });
  it('does not advertise a download retry after a failed test', async () => {
    state.candidates = [candidate({ status: 'failed' })];
    state.results = [{ ...candidate(), tested_version: '1.0', outcome: 'Failed', virustotal_status: 'clean' }];
    const [actual] = await enrichCustomerQaStatus([job(slow)]);
    expect(actual.qa_status?.message).not.toBe(message);
  });
});

it('shows a real security hold and next check without returning internal evidence', async () => {
  holds.mockResolvedValue(new Map([[hash, { reason: 'VirusTotal: 1 engine flagged, rechecking daily', nextCheckAt: '2030-01-01T00:00:00Z', private: 'RawEngine' }]]));
  const [actual] = await enrichCustomerQaStatus([job()]);
  expect(actual.qa_status).toEqual({ category: 'installer_security_hold', message: expect.stringContaining('VirusTotal: 1 engine flagged'), nextEventAt: '2030-01-01T00:00:00.000Z' });
  expect(Object.keys(actual.qa_status!).sort()).toEqual(['category', 'message', 'nextEventAt']);
  expect(JSON.stringify(actual.qa_status)).not.toMatch(/RawEngine|[ab]{64}|private\.test|\u2013|\u2014/);
});
it('displays a stored security review as waiting while scanner evidence is unavailable', async () => {
  state.candidates = [candidate({ status: 'error' })];
  const message = 'Installer security review is in progress. Packaging remains on hold.';
  const [actual] = await enrichCustomerQaStatus([job({ status_message: message, error_code: null })]);
  expect(actual.qa_status).toEqual({ category: 'reputation_unknown', message, nextEventAt: null });
});

it('binds only authorized candidate ids and keeps similar jobs separate', async () => {
  state.candidates = [candidate(), candidate({ id: other, installer_sha256: 'c'.repeat(64) })];
  holds.mockResolvedValue(new Map([[hash, { reason: 'VirusTotal: awaiting engine coverage, rechecking daily', nextCheckAt: '2030-01-01' }]]));
  const rows = await enrichCustomerQaStatus([job(), job({ id: 'job2', qa_candidate_id: other, installer_sha256: 'c'.repeat(64) }), job({ id: 'done', status: 'deployed', qa_candidate_id: 'foreign' })]);
  expect(from.mock.results[0].value.in).toHaveBeenCalledWith('id', [id, other]);
  expect(rows[0].qa_status?.category).toBe('installer_security_hold'); expect(rows[1].qa_status?.category).toBe('queued'); expect(rows[2].qa_status).toBeUndefined();
});
it('uses source backoff and keeps security holds ahead of retry reasons', async () => {
  retries.mockResolvedValue(new Map([[id, '2030-02-01T00:00:00Z']]));
  expect((await enrichCustomerQaStatus([job()]))[0].qa_status).toMatchObject({ category: 'source_retry', nextEventAt: '2030-02-01T00:00:00.000Z' });
  holds.mockResolvedValue(new Map([[hash, { reason: 'VirusTotal: 1 engine flagged, rechecking daily', nextCheckAt: '2030-01-01' }]]));
  expect((await enrichCustomerQaStatus([job()]))[0].qa_status?.category).toBe('installer_security_hold');
});
it('shows unknown reputation only for an exact published result tuple', async () => {
  state.results = [{ ...candidate(), tested_version: '1.0', virustotal_status: 'not_found', virustotal_malicious: 0, virustotal_suspicious: 0 }];
  expect((await enrichCustomerQaStatus([job()]))[0].qa_status?.category).toBe('reputation_unknown');
  state.results[0].installer_sha256 = 'd'.repeat(64);
  expect((await enrichCustomerQaStatus([job()]))[0].qa_status?.category).toBe('queued');
});
it('does not call a positive reputation result unknown', async () => {
  state.results = [{ ...candidate(), tested_version: '1.0', virustotal_status: 'flagged', virustotal_malicious: 1 }];
  expect((await enrichCustomerQaStatus([job()]))[0].qa_status?.category).toBe('installer_security_hold');
});
it.each(['pending', 'not_found', 'error'])('ignores retired cache status %s when displaying current validation activity', async cacheStatus => {
  state.reputation = [{ sha256: hash, status: cacheStatus, malicious: null, suspicious: null, error: 'RawEngine secret' }];
  for (const [status, category] of [['running', 'testing'], ['queued', 'queued']]) {
    state.candidates = [candidate({ status })];
    const actual = (await enrichCustomerQaStatus([job()]))[0].qa_status;
    expect(actual?.category).toBe(category); expect(actual?.nextEventAt).toBeNull(); expect(JSON.stringify(actual)).not.toContain('RawEngine');
  }
});
it.each([{ winget_id: 'Other.App' }, { version: '2.0' }, { architecture: 'arm64' }, { installer_sha256: 'f'.repeat(64) }])('rejects stale or mismatched candidate evidence %j', async patch => {
  state.candidates = [candidate(patch)]; expect((await enrichCustomerQaStatus([job()]))[0].qa_status?.category).toBe('unavailable');
});
describe('publication errors', () => {
  const blocked = { candidate_id: id, winget_id: 'Example.App', version: '1.0', architecture: 'x64',
    status: 'blocked', qa_candidates: { installer_sha256: hash.toUpperCase() }, resolution: 'private' };
  const publishing = { status: 'error', phase: 'publishing' };
  beforeEach(() => {
    state.candidates = [candidate(publishing)];
    state.repairs = [blocked];
  });
  it.each([id, other])('keeps the job waiting without promising publication for repair candidate %s', async candidate_id => {
    state.repairs = [{ ...blocked, candidate_id, winget_id: 'example.app' }];
    const [actual] = await enrichCustomerQaStatus([job()]);
    expect(actual).toEqual({ ...job(), qa_status: { category: 'unavailable', reasonCode: 'PUBLICATION_BLOCKED', nextEventAt: null,
      message: 'This version cannot be deployed automatically. Choose another version in the catalog.' } });
  });
  it.each(['pending', 'in_progress', 'requeued', 'resolved'])('respects a newer %s request', async status => {
    state.repairs.unshift({ ...blocked, status });
    expect((await enrichCustomerQaStatus([job()]))[0].qa_status?.category).toBe('publication');
  });
  it.each([[], [{ ...blocked, architecture: 'arm64' }], [{ ...blocked, qa_candidates: { installer_sha256: profile } }],
    [{ ...blocked, version: '2' }], [{ ...blocked, winget_id: 'Other.App' }]].map(repairs => ({ repairs })))('ignores unrelated repairs $repairs', async ({ repairs }) => {
    state.repairs = repairs;
    expect((await enrichCustomerQaStatus([job()]))[0].qa_status?.category).toBe('publication');
  });
  it.each(['error', 'partial'])('preserves publication and security holds on a %s read', async failure => {
    state.repairError = failure === 'error';
    state.repairCount = failure === 'partial' ? 2 : 1;
    state.candidates.push(candidate({ ...publishing, id: other, installer_sha256: profile }));
    holds.mockResolvedValue(new Map([[profile, { reason: 'Installer flagged' }]]));
    const rows = await enrichCustomerQaStatus([job(), job({ id: 'job2', qa_candidate_id: other, installer_sha256: profile })]);
    expect(rows.map(row => row.qa_status?.category)).toEqual(['publication', 'installer_security_hold']);
  });
  it('batches publication errors and orders requests newest first', async () => {
    state.candidates.push(candidate({ ...publishing, id: other, version: '2' }));
    const rows = await enrichCustomerQaStatus([job(), job({ id: 'job2', qa_candidate_id: other, version: '2' })]);
    expect(rows.map(row => row.qa_status?.category)).toEqual(['unavailable', 'publication']);
    const reads = from.mock.calls.flatMap(([table], i) => table === 'qa_repair_requests' ? [from.mock.results[i].value] : []);
    expect(reads).toHaveLength(1);
    expect(reads[0].order).toHaveBeenCalledWith('updated_at', { ascending: false });
    expect(reads[0].ilikeAnyOf).toHaveBeenCalledWith('qa_candidates.installer_sha256', [hash]);
    expect(reads[0].abortSignal).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect(reads[0].limit).toHaveBeenCalled();
  });
  it.each(['passed', 'running'])('skips repair reads for %s publication', async status => {
    state.candidates = [candidate({ ...publishing, status })];
    expect((await enrichCustomerQaStatus([job()]))[0].qa_status?.category).toBe('publication');
    expect(from).not.toHaveBeenCalledWith('qa_repair_requests');
  });
  it('keeps security holds ahead of a blocked repair', async () => {
    holds.mockResolvedValue(new Map([[hash, { reason: 'Installer flagged' }]]));
    expect((await enrichCustomerQaStatus([job()]))[0].qa_status?.category).toBe('installer_security_hold');
    expect(from).not.toHaveBeenCalledWith('qa_repair_requests');
  });
});

it('distinguishes active testing and pending publication', async () => {
  state.candidates = [candidate({ status: 'running' })]; expect((await enrichCustomerQaStatus([job()]))[0].qa_status?.category).toBe('testing');
  state.candidates = [candidate({ status: 'error', phase: 'publishing' })]; expect((await enrichCustomerQaStatus([job()]))[0].qa_status?.category).toBe('publication');
});
it('keeps jobs usable when evidence fails or QA is not configured', async () => {
  state.error = true; expect((await enrichCustomerQaStatus([job()]))[0].qa_status?.category).toBe('unavailable');
  state.configured = false; from.mockClear(); expect((await enrichCustomerQaStatus([job()]))[0].qa_status?.category).toBe('unavailable'); expect(from).not.toHaveBeenCalled();
});
it('does not query for completed jobs or invalid candidate ids', async () => {
  const done = job({ status: 'deployed' }); expect(await enrichCustomerQaStatus([done])).toEqual([done]);
  expect((await enrichCustomerQaStatus([job({ qa_candidate_id: 'untrusted' })]))[0].qa_status?.category).toBe('unavailable'); expect(from).not.toHaveBeenCalled();
});

it('shows the stored unavailable result on a failed deployment card', async () => {
  const message = 'The installation test could not be confirmed. Version 2.0 passed validation.';
  const [ended] = await enrichCustomerQaStatus([job({ status: 'failed', error_code: 'QA_RESULT_UNAVAILABLE', error_message: message })]);
  expect(ended.qa_status).toEqual({ category: 'unavailable', reasonCode: 'QA_RESULT_UNAVAILABLE', message, nextEventAt: null });
  expect(from).not.toHaveBeenCalled();
});

it('shows the stored supersession message as a terminal status', async () => {
  const message = 'A security check is still holding this version. Version 2.0 has since passed validation. Deploy 2.0 instead.';
  const [superseded] = await enrichCustomerQaStatus([job({
    status: 'failed', error_code: 'QA_SUPERSEDED_BY_NEWER_VERSION', error_message: message,
  })]);
  expect(superseded.qa_status).toEqual({
    category: 'unavailable', reasonCode: 'QA_SUPERSEDED_BY_NEWER_VERSION', message, nextEventAt: null,
  });
  expect(holds).not.toHaveBeenCalled();
});

const reputationMessage = (patch = {}) => describeQaGateError(new QaGateNotPassedError({
  wingetId: 'Example.App', version: '1.0', architecture: 'x64', installerSha256: hash,
  packageProfileSha256: profile, reason: 'reputation', ...patch,
}));
const recordedJob = (patch = {}) => job({ status_message: reputationMessage(), error_code: 'QA_NOT_PASSED_CURRENT_VERSION', ...patch });
const recordedVerdict = () => ({
  sha256: hash, status: 'found', malicious: 3, suspicious: 2, total_engines: 57,
  analyzed_at: '2026-10-22T10:00:00Z',
});

it.each([
  { status: 'awaiting_qa', error_code: 'QA_NOT_PASSED_CURRENT_VERSION' },
  { status: 'failed', error_code: 'QA_SECURITY_FLAGGED_CURRENT_VERSION' },
])('shows exact VirusTotal findings without a linked candidate for $status', async patch => {
  state.reputation = [recordedVerdict()];
  holds.mockResolvedValue(new Map([[hash, { reason: 'VirusTotal refused execution for this installer hash.', malicious: 3, nextCheckAt: '2030-01-01' }]]));
  const [actual] = await enrichCustomerQaStatus([recordedJob({ ...patch, qa_candidate_id: null, installer_sha256: hash.toUpperCase() })]);

  expect(actual.qa_status).toMatchObject({
    category: 'installer_security_hold',
    installerFindings: {
      malicious: 3, suspicious: 2, totalEngines: 57, analyzedAt: '2026-10-22T10:00:00.000Z',
      reportUrl: `https://www.virustotal.com/gui/file/${hash}`,
    },
  });
  expect(actual.qa_status?.message).not.toContain('not yet verified');
  expect(from.mock.calls.map(([table]) => table)).toEqual(['catalog_file_reputation']);
  expect(holds).toHaveBeenCalledWith(expect.anything(), [hash]);
});

it('preserves a known detection when the scan record is inaccessible', async () => {
  state.error = true;
  holds.mockResolvedValue(new Map([[hash, { reason: 'VirusTotal refused execution for this installer hash.', malicious: 3, nextCheckAt: '2030-01-01' }]]));
  const [actual] = await enrichCustomerQaStatus([recordedJob({ qa_candidate_id: null })]);
  expect(actual.qa_status).toMatchObject({
    category: 'installer_security_hold',
    installerFindings: { malicious: 3, suspicious: null, totalEngines: null, analyzedAt: null },
  });
  expect(actual.qa_status?.message).not.toContain('not yet verified');
});

it('provides the exact report link for a recorded refusal without inventing counts', async () => {
  state.error = true;
  const [actual] = await enrichCustomerQaStatus([recordedJob({
    status: 'failed', error_code: 'QA_SECURITY_FLAGGED_CURRENT_VERSION', qa_candidate_id: null,
  })]);
  expect(actual.qa_status).toMatchObject({
    category: 'installer_security_hold',
    installerFindings: {
      malicious: null, suspicious: null, totalEngines: null, analyzedAt: null,
      reportUrl: `https://www.virustotal.com/gui/file/${hash}`,
    },
  });
});

it('does not attach another hash or a conflicting scan to the current hold', async () => {
  state.reputation = [{ ...recordedVerdict(), sha256: 'f'.repeat(64) }];
  const input = recordedJob({ qa_candidate_id: null });
  expect((await enrichCustomerQaStatus([input]))[0].qa_status?.installerFindings).toBeUndefined();

  state.reputation = [{ ...recordedVerdict(), malicious: 1 }];
  holds.mockResolvedValue(new Map([[hash, { reason: 'VirusTotal refused execution for this installer hash.', malicious: 3, nextCheckAt: '2030-01-01' }]]));
  expect((await enrichCustomerQaStatus([input]))[0].qa_status?.installerFindings).toMatchObject({
    malicious: 3, suspicious: null, totalEngines: null, analyzedAt: null,
  });
});

function expectPrivateFree(status: unknown) {
  expect(JSON.stringify(status)).not.toMatch(/VirusTotal|engine|https?:|[a-f0-9]{64}|10000000-0000|\u2013|\u2014/i);
}
it.each(['QA_NOT_PASSED_CURRENT_VERSION', null])('preserves a recognized stored reputation reason when candidate has passed, code %s', async error_code => {
  state.candidates = [candidate({ status: 'passed' })];
  const status = (await enrichCustomerQaStatus([recordedJob({ error_code })]))[0].qa_status;
  expect(status).toMatchObject({ category: 'reputation_unknown', nextEventAt: null }); expectPrivateFree(status);
});
it.each(['missing id', 'query error', 'query exception', 'stale candidate', 'not configured'])('preserves the safe recorded reason through unavailable evidence: %s', async failure => {
  const patch = failure === 'missing id' ? { qa_candidate_id: null } : {};
  if (failure === 'query error') state.error = true;
  if (failure === 'query exception') from.mockImplementation(() => { throw Error('https://private.test?token=secret RawEngine'); });
  if (failure === 'stale candidate') state.candidates = [candidate({ version: '2.0' })];
  if (failure === 'not configured') state.configured = false;
  const status = (await enrichCustomerQaStatus([recordedJob(patch)]))[0].qa_status;
  expect(status?.category).toBe('reputation_unknown'); expectPrivateFree(status);
});
it.each([
  { status_message: reputationMessage({ reason: 'missing' }) },
  { status_message: describeQaGateError(new QaSecurityGateError({ wingetId: 'Example.App', version: '1.0', architecture: 'x64', malicious: 1, totalEngines: 68 })) },
  { status_message: reputationMessage({ wingetId: 'Other.App' }) },
  { status_message: reputationMessage({ version: '2.0' }) },
  { status_message: reputationMessage({ architecture: 'arm64' }) },
  { error_code: 'QA_SECURITY_FLAGGED_CURRENT_VERSION' },
  { status_message: reputationMessage() + ' ' },
  { status_message: reputationMessage() + ' https://private.test?token=secret' },
  { status_message: reputationMessage() + hash },
])('does not expose or reinterpret unrecognized stored text %j', async patch => {
  state.candidates = [candidate({ status: 'passed' })];
  const status = (await enrichCustomerQaStatus([recordedJob(patch)]))[0].qa_status;
  expect(status?.category).toBe('unavailable'); expectPrivateFree(status);
});
it('keeps live evidence ahead of a recorded reputation reason', async () => {
  state.candidates = [candidate({ status: 'running' })];
  expect((await enrichCustomerQaStatus([recordedJob()]))[0].qa_status?.category).toBe('testing');
  state.candidates = [candidate({ phase: 'publishing' })];
  expect((await enrichCustomerQaStatus([recordedJob()]))[0].qa_status?.category).toBe('publication');
  state.candidates = [candidate()];
  expect((await enrichCustomerQaStatus([recordedJob()]))[0].qa_status?.category).toBe('queued');
  retries.mockResolvedValue(new Map([[id, '2030-01-01T00:00:00Z']]));
  expect((await enrichCustomerQaStatus([recordedJob()]))[0].qa_status?.category).toBe('source_retry');
  holds.mockResolvedValue(new Map([[hash, { reason: 'VirusTotal: 1 engine flagged, rechecking daily', nextCheckAt: '2030-01-01' }]]));
  expect((await enrichCustomerQaStatus([recordedJob()]))[0].qa_status?.category).toBe('installer_security_hold');
});

it.each(['UPSTREAM_SOURCE_BACKOFF', 'UPSTREAM_METADATA_MISMATCH'])('shows a persisted upstream block with fixed public wording: %s', async error_code => {
  const blocked = job({ status: 'blocked_upstream', error_code, status_message: 'private https://private.test?token=secret ' + hash });
  const [actual] = await enrichCustomerQaStatus([blocked]);
  expect(actual.qa_status).toMatchObject({ category: 'blocked_upstream', reasonCode: error_code });
  expectPrivateFree(actual.qa_status);
  expect(actual.status).toBe('blocked_upstream');
});

it.each([
  ['UPSTREAM_VERSION_REMOVED', "The publisher's download for this version is not available. You can choose another version in the catalog. We will keep checking this one."],
  ['UPSTREAM_INSTALLER_REPLACED', 'The publisher replaced the installer for this version, so it can no longer be validated. You can choose another version in the catalog. We will keep checking for updated installer information.'],
  ['UPSTREAM_UNKNOWN', 'Validation status is temporarily unavailable. Next event: updated validation information.'],
])('uses fixed upstream text for %s', async (error_code, message) => {
  const [actual] = await enrichCustomerQaStatus([job({ status: 'blocked_upstream', error_code, status_message: 'private' })]);
  expect(actual.qa_status?.message).toBe(message);
  expect(actual.qa_status?.reasonCode).toBe(error_code === 'UPSTREAM_UNKNOWN' ? undefined : error_code);
});

const pretestMessage = 'A security check stopped this deployment before the installation test ran.';
const holdReason = (n: number) => n === 0 ? 'VirusTotal: awaiting engine coverage, rechecking daily' : n === 1 ? 'VirusTotal: 1 engine flagged, rechecking daily' : 'VirusTotal refused execution for this installer hash.';
const legacyHoldJob = (n = 0, patch = {}) => job({ status: 'qa_failed', execution_profile_sha256: profile, error_code: 'QA_FAILED_EXECUTION_PROFILE', error_message: holdReason(n), qa_completed_at: '2026-01-01T00:00:00Z', ...patch });
const setPretestHold = (n = 0) => {
 state.candidates = [candidate({ status: 'error', phase: 'scanning_installer' })];
 holds.mockResolvedValue(new Map([[hash, { reason: holdReason(n), nextCheckAt: '2030-01-01T00:00:00Z' }]]));
};
it.each([0,1])('annotates exact legacy pretest hold %i without changing stored state', async n => {
 setPretestHold(n); const input=legacyHoldJob(n); const [actual]=await enrichCustomerQaStatus([input]);
 expect(actual.qa_status).toEqual({category:'installer_security_hold',message:pretestMessage,nextEventAt:null});
 expectPrivateFree(actual.qa_status); expect(Object.keys(actual.qa_status!).sort()).toEqual(['category','message','nextEventAt']);
 const {qa_status,...stored}=actual; expect(stored).toEqual(input); expect(qa_status).toBeDefined();
});
it.each(['profile','candidate id','version','architecture','hash','phase null','phase queued','candidate status','no hold','two engines','failed result','error code','error message','invalid uuid'])('does not annotate a legacy mismatch: %s', async kind => {
 setPretestHold(); const patch: Record<string,unknown> = {};
 if(kind==='profile')patch.execution_profile_sha256='c'.repeat(64);
 if(kind==='candidate id')state.candidates=[candidate({id:other,status:'error',phase:'scanning_installer'})];
 if(['version','architecture','hash'].includes(kind)) state.candidates=[candidate({status:'error',phase:'scanning_installer',...(kind==='version'?{version:'2'}:kind==='architecture'?{architecture:'x86'}:{installer_sha256:'c'.repeat(64)})})];
 if(kind==='phase null'||kind==='phase queued') state.candidates=[candidate({status:'error',phase:kind==='phase null'?null:'queued'})];
 if(kind==='candidate status')state.candidates=[candidate({status:'failed',phase:'scanning_installer'})];
 if(kind==='no hold')holds.mockResolvedValue(new Map());
 if(kind==='two engines')holds.mockResolvedValue(new Map([[hash,{reason:holdReason(2),nextCheckAt:'2030-01-01'}]]));
 if(kind==='failed result')state.results=[{...candidate(),tested_version:'1.0',outcome:'Failed'}];
 if(kind==='error code')patch.error_code='OTHER_ERROR';
 if(kind==='error message')patch.error_message='The required installation test could not complete.';
 if(kind==='invalid uuid')patch.qa_candidate_id='invalid';
 const input=legacyHoldJob(0,patch);const [actual]=await enrichCustomerQaStatus([input]); expect(actual).toEqual(input);expect(actual.qa_status).toBeUndefined();
});
it.each(['query error','query exception','hold rejection','not configured'])('leaves legacy failure unchanged when evidence fails: %s', async kind=>{
 setPretestHold();if(kind==='query error')state.error=true;if(kind==='query exception')from.mockImplementation(()=>{throw Error('private error');});if(kind==='hold rejection')holds.mockRejectedValueOnce(Error('private error'));if(kind==='not configured')state.configured=false;
 const input=legacyHoldJob();expect(await enrichCustomerQaStatus([input])).toEqual([input]);
});
it('does not query for ineligible failed rows and handles a mixed authorized list',async()=>{
 const ineligible=legacyHoldJob(0,{error_code:'OTHER'});expect(await enrichCustomerQaStatus([ineligible])).toEqual([ineligible]);expect(from).not.toHaveBeenCalled();
 setPretestHold();const [waiting,failed]=await enrichCustomerQaStatus([job(),legacyHoldJob()]);expect(waiting.qa_status?.category).toBe('installer_security_hold');expect(failed.qa_status?.message).toBe(pretestMessage);
});

const versionUnavailableMessage = 'This app version is not available for automated deployment.';
const appUnavailableMessage = 'This app is not available for automated deployment.';
const unavailableLegacyJob = (patch = {}) => job({ id:'unavailable-job',status:'qa_failed',qa_candidate_id:null,error_code:'QA_FAILED_EXECUTION_PROFILE',error_message:versionUnavailableMessage,...patch });
it('explains the exact recorded ARM64 pre-candidate refusal without changing the stored job', async () => {
 const input=unavailableLegacyJob({architecture:'arm64',error_message:'This app is not currently available for deployment.'});
 const [actual]=await enrichCustomerQaStatus([input]);
 expect(actual.qa_status).toEqual({category:'unavailable',reasonCode:'ARCHITECTURE_UNAVAILABLE',message:'Automated deployment is not available for this app architecture.',nextEventAt:null});
 const {qa_status,...stored}=actual;expect(stored).toEqual(input);expect(qa_status).toBeDefined();expect(from).not.toHaveBeenCalled();
});
it.each(['ARM64','Arm64',' arm64 '])('recognizes the producer architecture normalization for %s',async architecture=>{
 const input=unavailableLegacyJob({architecture,error_message:'This app is not currently available for deployment.'});
 const [actual]=await enrichCustomerQaStatus([input]);
 expect(actual.qa_status?.reasonCode).toBe('ARCHITECTURE_UNAVAILABLE');
 const {qa_status,...stored}=actual;expect(stored).toEqual(input);expect(qa_status).toBeDefined();expect(from).not.toHaveBeenCalled();
});
it.each([
 {architecture:'x64'}, {architecture:'x86'}, {architecture:'arm64x'}, {qa_candidate_id:id}, {qa_candidate_id:undefined},
 {error_code:'OTHER'}, {status:'failed'}, {error_message:'This app is not currently available for deployment. '},
])('does not infer an architecture refusal from a lookalike %j',async patch=>{
 const input=unavailableLegacyJob({architecture:'arm64',error_message:'This app is not currently available for deployment.',...patch});
 expect(await enrichCustomerQaStatus([input])).toEqual([input]);expect(from).not.toHaveBeenCalled();
});
it('retains the recorded architecture display when unrelated waiting evidence is unavailable',async()=>{
 state.error=true;
 const input=unavailableLegacyJob({architecture:'arm64',error_message:'This app is not currently available for deployment.'});
 const [actual]=await enrichCustomerQaStatus([input,job()]);
 expect(actual.qa_status?.reasonCode).toBe('ARCHITECTURE_UNAVAILABLE');
 const {qa_status,...stored}=actual;expect(stored).toEqual(input);expect(qa_status).toBeDefined();
});
it.each([[versionUnavailableMessage,'VERSION_UNAVAILABLE'],[appUnavailableMessage,'PACKAGE_UNAVAILABLE']])('annotates only the exact unavailable cause %s',async(message,code)=>{
 const input=unavailableLegacyJob({error_message:message});const [actual]=await enrichCustomerQaStatus([input]);
 expect(actual.qa_status).toEqual({category:'unavailable',reasonCode:code,message,nextEventAt:null});
 const {qa_status,...stored}=actual;expect(stored).toEqual(input);expect(qa_status).toBeDefined();
 if(code==='VERSION_UNAVAILABLE')expect(from).toHaveBeenCalledExactlyOnceWith('qa_package_blocks');else expect(from).not.toHaveBeenCalled();expect(holds).not.toHaveBeenCalled();
});
it.each([
 ['linked candidate',{qa_candidate_id:id}],['missing candidate',{qa_candidate_id:undefined}],
 ['compatibility code',{error_code:'QA_PACKAGE_COMPATIBILITY_BLOCKED'}],['missing code',{error_code:null}],['other code',{error_code:'OTHER'}],
 ['trailing space',{error_message:versionUnavailableMessage+' '}],['different case',{error_message:versionUnavailableMessage.toLowerCase()}],
 ['architecture',{error_message:'This app architecture is not available for automated deployment.'}],['generic failure',{error_message:'This app did not pass the isolated installation test.'}],
 ['different status',{status:'failed'}],
])('keeps an unavailable lookalike unchanged: %s',async(_kind,patch)=>{
 const input=unavailableLegacyJob(patch);expect(await enrichCustomerQaStatus([input])).toEqual([input]);expect(from).not.toHaveBeenCalled();
});
it('keeps unavailable, waiting and exact security evidence separate in a mixed list',async()=>{
 setPretestHold();const [unavailable,waiting,failed]=await enrichCustomerQaStatus([unavailableLegacyJob(),job({id:'waiting-job'}),legacyHoldJob()]);
 expect(unavailable.qa_status?.reasonCode).toBe('VERSION_UNAVAILABLE');expect(waiting.qa_status?.category).toBe('installer_security_hold');expect(failed.qa_status?.message).toBe(pretestMessage);
 expect(from.mock.results[0].value.in).toHaveBeenCalledWith('id',[id]);
});
it.each(['query error','query exception'])('preserves pure availability annotation through the waiting fallback: %s',async kind=>{
 if(kind==='query error')state.error=true;else from.mockImplementation(()=>{throw Error('private failure');});
 const input=unavailableLegacyJob();const [actual,waiting]=await enrichCustomerQaStatus([input,job()]);
 expect(actual.qa_status).toEqual({category:'unavailable',reasonCode:'VERSION_UNAVAILABLE',message:versionUnavailableMessage,nextEventAt:null});
 const {qa_status,...stored}=actual;expect(stored).toEqual(input);expect(qa_status).toBeDefined();expect(waiting.qa_status?.category).toBe('unavailable');
});

it('preserves the byte-identical waiting display when a legacy failure joins its batch', async () => {
  const waiting = job({ id: 'waiting', qa_candidate_id: other, installer_sha256: 'c'.repeat(64) });
  state.candidates = [candidate({ id: other, installer_sha256: 'c'.repeat(64) })];
  const [alone] = await enrichCustomerQaStatus([waiting]);
  state.candidates.push(candidate({ status: 'error', phase: 'scanning_installer' }));
  holds.mockResolvedValue(new Map([[hash, { reason: holdReason(0), nextCheckAt: '2030-01-01' }]]));
  const [, batched] = await enrichCustomerQaStatus([legacyHoldJob(), waiting]);
  expect(JSON.stringify(batched)).toBe(JSON.stringify(alone));
});

it('leaves legacy failures unannotated without querying above the 50 id bound', async () => {
  const inputs = Array.from({ length: 51 }, (_, index) => legacyHoldJob(0, {
    id: `job-${index}`, qa_candidate_id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
  }));
  expect(await enrichCustomerQaStatus(inputs)).toEqual(inputs);
  expect(from).not.toHaveBeenCalled();
});

const dependencyBlock = (patch = {}) => ({ winget_id: 'Example.App', version: '1.0', architecture: 'x64', installer_sha256: hash.toUpperCase(), block_code: 'unreviewed_dependency', detail: 'WinGet dependency Microsoft.EdgeWebView2Runtime is not in the reviewed redistribution allowlist.', ...patch });
const currentDependencyMessage = 'This app version currently requires Microsoft.EdgeWebView2Runtime, which is not supported for automated deployment.';
it('names only the current exact dependency while preserving the stored job', async () => {
 state.blocks=[dependencyBlock()];const input=unavailableLegacyJob();const [actual]=await enrichCustomerQaStatus([input]);
 expect(actual.qa_status).toEqual({category:'unavailable',reasonCode:'VERSION_UNAVAILABLE',message:currentDependencyMessage,nextEventAt:null});
 const {qa_status,...stored}=actual;expect(stored).toEqual(input);expect(qa_status?.message).not.toMatch(/yet|test ran|failed because/);
 expect(from).toHaveBeenCalledExactlyOnceWith('qa_package_blocks');const q=from.mock.results[0].value;
 expect(q.select).toHaveBeenCalledExactlyOnceWith('winget_id,version,architecture,installer_sha256,block_code,detail');expect(q.limit).toHaveBeenCalledWith(1000);
 expect(q.in).toHaveBeenCalledWith('installer_sha256',[hash.toUpperCase()]);expect(q.select.mock.calls.flat().join()).not.toContain('observed_at');
});
it.each(['error','exception','cap','duplicate','missing','other code','invalid detail','trailing detail','long identifier','version','architecture','hash','winget'])('retains the exact prior display for dependency lookup %s', async kind=>{
 state.blocks=[dependencyBlock()];if(kind==='error')state.blocksError=true;if(kind==='exception')state.blocksThrow=true;if(kind==='cap')state.blocks=Array.from({length:1000},()=>dependencyBlock());if(kind==='duplicate')state.blocks.push(dependencyBlock());if(kind==='missing')state.blocks=[];
 if(kind==='other code')state.blocks=[dependencyBlock({block_code:'unsupported_dependency_shape'})];
 if(kind==='invalid detail')state.blocks=[dependencyBlock({detail:'WinGet dependency https://private.test is not in the reviewed redistribution allowlist.'})];
 if(kind==='trailing detail')state.blocks[0].detail+=' ';
 if(kind==='long identifier')state.blocks=[dependencyBlock({detail:`WinGet dependency ${Array(5).fill('A'.repeat(26)).join('.')} is not in the reviewed redistribution allowlist.`})];
 if(kind==='version')state.blocks=[dependencyBlock({version:'2'})];if(kind==='architecture')state.blocks=[dependencyBlock({architecture:'arm64'})];if(kind==='hash')state.blocks=[dependencyBlock({installer_sha256:'C'.repeat(64)})];if(kind==='winget')state.blocks=[dependencyBlock({winget_id:'Other.App'})];
 const [actual]=await enrichCustomerQaStatus([unavailableLegacyJob()]);expect(actual.qa_status).toEqual({category:'unavailable',reasonCode:'VERSION_UNAVAILABLE',message:versionUnavailableMessage,nextEventAt:null});
});
it.each([{architecture:null},{architecture:'arm64x'},{installer_sha256:'invalid'},{winget_id:' '},{version:' '}])('does not query dependency evidence for incomplete identity %j',async patch=>{
 state.blocks=[dependencyBlock()];const input=unavailableLegacyJob(patch);const [actual]=await enrichCustomerQaStatus([input]);expect(actual.qa_status?.message).toBe(versionUnavailableMessage);expect(from).not.toHaveBeenCalled();
});
it('does not look up more than 50 eligible legacy rows',async()=>{state.blocks=[dependencyBlock()];const inputs=Array.from({length:51},(_,i)=>unavailableLegacyJob({id:`legacy-${i}`}));const actual=await enrichCustomerQaStatus(inputs);expect(actual.every(x=>x.qa_status?.message===versionUnavailableMessage)).toBe(true);expect(from).not.toHaveBeenCalled();});
it('keeps waiting and security displays byte identical when the independent dependency lookup fails',async()=>{
 setPretestHold();const waiting=job({id:'waiting'}),security=legacyHoldJob();const alone=await enrichCustomerQaStatus([waiting,security]);
 state.blocksThrow=true;const actual=await enrichCustomerQaStatus([unavailableLegacyJob(),waiting,security]);expect(JSON.stringify(actual.slice(1))).toBe(JSON.stringify(alone));expect(actual[0].qa_status?.message).toBe(versionUnavailableMessage);
});
it('does not use matching dependency evidence to reinterpret package or architecture refusal',async()=>{
 state.blocks=[dependencyBlock()];for(const input of [unavailableLegacyJob({error_message:appUnavailableMessage}),unavailableLegacyJob({architecture:'arm64',error_message:'This app is not currently available for deployment.'})]){const [actual]=await enrichCustomerQaStatus([input]);expect(actual.qa_status?.message).not.toBe(currentDependencyMessage);}expect(from).not.toHaveBeenCalled();
});

it('does not query current dependency evidence when the server is not configured',async()=>{state.configured=false;state.blocks=[dependencyBlock()];const [actual]=await enrichCustomerQaStatus([unavailableLegacyJob()]);expect(actual.qa_status?.message).toBe(versionUnavailableMessage);expect(from).not.toHaveBeenCalled();});
it('annotates a bounded authorized batch independently for each exact tuple',async()=>{state.blocks=[dependencyBlock(),dependencyBlock({version:'2.0',detail:'WinGet dependency Microsoft.WindowsAppRuntime.2 is not in the reviewed redistribution allowlist.'})];const inputs=[unavailableLegacyJob(),unavailableLegacyJob({id:'second',version:'2.0'})];const actual=await enrichCustomerQaStatus(inputs);expect(actual[0].qa_status?.message).toBe(currentDependencyMessage);expect(actual[1].qa_status?.message).toBe('This app version currently requires Microsoft.WindowsAppRuntime.2, which is not supported for automated deployment.');expect(from).toHaveBeenCalledExactlyOnceWith('qa_package_blocks');});
