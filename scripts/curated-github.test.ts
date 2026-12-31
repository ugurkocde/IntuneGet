import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { zipSync } from 'fflate';
import { readVerificationEvidence, createCuratedGitHubClient, GITHUB_RATE_LIMIT_WAIT_MS } from './curated-github.mjs';

const start = Date.parse('2026-10-06T07:30:40Z');
const commits = ['api', 'repos/ugurkocde/IntuneGet-Workflows/commits?sha=main&path=qa%2Fcurated&per_page=1'];
function response(status: number, headers: Record<string, string> = {}, body: unknown = {}, newline = '\r\n') {
  return {
    status: status >= 400 ? 1 : 0,
    stdout: Buffer.concat([
      Buffer.from([`HTTP/2.0 ${status} Response`, ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`), '', ''].join(newline)),
      Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
    ]),
    stderr: Buffer.from(status >= 400 ? `gh: HTTP ${status}` : ''),
  };
}
const primaryLimit = (reset = start + 12 * 60_000) => response(403, {
  'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(reset / 1000),
}, { message: 'API rate limit exceeded for user ID 43906965.' });

function harness(responses: ReturnType<typeof response>[], options = {}) {
  let clock = start;
  const spawn = vi.fn(() => {
    const next = responses.shift();
    if (!next) throw new Error('Unexpected additional GitHub request');
    return next;
  });
  const wait = vi.fn(async (ms: number) => { clock += ms; });
  const log = vi.fn();
  const tokenFor = vi.fn(() => 'private-qa-token');
  const gh = createCuratedGitHubClient({ spawn, wait, log, tokenFor, now: () => clock, ...options });
  return { gh, spawn, wait, log, tokenFor, now: () => clock };
}

describe('curated GitHub quota recovery', () => {
  it('reads evidence bytes through the real Node child-process API', async () => {
    const archive = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0xfe, 0x80]);
    const output = response(200, { 'Content-Type': 'application/zip' }, archive).stdout;
    const gh = createCuratedGitHubClient({
      spawn: (_command: string, _args: string[], options: Parameters<typeof spawnSync>[2]) =>
        spawnSync(process.execPath, ['-e', `process.stdout.write(Buffer.from('${output.toString('base64')}', 'base64'))`], options),
    });
    await expect(gh(['api', 'repos/ugurkocde/IntuneGet-Workflows/actions/artifacts/123/zip'], { raw: true })).resolves.toEqual(archive);
  });

  it('resumes the incident commit-history request only after the primary quota resets', async () => {
    const reset = Date.parse('2026-10-06T07:42:22Z');
    const history = [{ commit: { committer: { date: '2026-10-05T22:00:00Z' } } }];
    const h = harness([primaryLimit(reset), response(200, {}, history)]);
    await expect(h.gh(commits)).resolves.toEqual(history);
    expect(h.now()).toBe(reset + 1000);
    expect(h.spawn).toHaveBeenCalledTimes(2);
    expect(h.tokenFor).toHaveBeenCalledOnce();
    for (const call of h.spawn.mock.calls as unknown as [string, string[], { env: Record<string, string> }][]) {
      expect(call[0]).toBe('gh');
      expect(call[1]).toEqual([...commits, '--include']);
      expect(call[2].env.GH_TOKEN).toBe('private-qa-token');
    }
    expect(h.wait.mock.calls.every(([ms]) => ms <= 60_000)).toBe(true);
    expect(h.log.mock.calls.flat().join(' ')).not.toContain('private-qa-token');
  });

  it('covers a full hourly primary quota reset', async () => {
    const h = harness([primaryLimit(start + 3_600_000), response(200, {}, [])]);
    await expect(h.gh(commits)).resolves.toEqual([]);
    expect(h.now() - start).toBe(3_601_000);
  });

  it.each([403, 429])('honors Retry-After for HTTP %s', async status => {
    const h = harness([response(status, { 'Retry-After': '90' }), response(200, {}, { ok: true })]);
    await expect(h.gh(commits)).resolves.toEqual({ ok: true });
    expect(h.now() - start).toBe(91_000);
  });

  it('respects the later of Retry-After and a primary reset', async () => {
    const h = harness([response(429, {
      'retry-after': '10', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String((start + 120_000) / 1000),
    }), response(200)]);
    await h.gh(commits);
    expect(h.now() - start).toBe(121_000);
  });

  it('accepts a Retry-After HTTP date', async () => {
    const h = harness([response(429, { 'retry-after': new Date(start + 90_000).toUTCString() }), response(200)]);
    await h.gh(commits);
    expect(h.now() - start).toBe(91_000);
  });

  it('backs off exponentially for secondary limits without usable timing headers', async () => {
    const limited = () => response(403, {}, { message: 'You have exceeded a secondary rate limit.' });
    const h = harness([limited(), limited(), limited(), response(200)]);
    await h.gh(commits);
    expect(h.now() - start).toBe((60 + 120 + 240) * 1000);
    expect(h.log.mock.calls.map(call => call[0])).toEqual([
      expect.stringContaining('waiting 60s'), expect.stringContaining('waiting 120s'), expect.stringContaining('waiting 240s'),
    ]);
  });

  it.each([
    { 'retry-after': 'invalid', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': 'invalid' },
    { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String((start - 1000) / 1000) },
    {},
  ])('uses a one-minute fallback for missing, malformed or expired reset metadata: %j', async headers => {
    const h = harness([response(429, headers), response(200)]);
    await h.gh(commits);
    expect(h.now() - start).toBe(60_000);
  });

  it('stops after three retries instead of masking a persistent quota failure', async () => {
    const h = harness(Array.from({ length: 4 }, () => response(429)));
    await expect(h.gh(commits)).rejects.toThrow('rate limit retry budget exhausted');
    expect(h.spawn).toHaveBeenCalledTimes(4);
    expect(h.now() - start).toBe(420_000);
  });

  it('does not retry early when the reset exceeds the job wait budget, even for optional reads', async () => {
    const h = harness([primaryLimit(start + GITHUB_RATE_LIMIT_WAIT_MS + 1)]);
    await expect(h.gh(commits, { optional: true })).rejects.toThrow('Next permitted attempt no earlier than');
    expect(h.wait).not.toHaveBeenCalled();
    expect(h.spawn).toHaveBeenCalledOnce();
  });

  it('shares the wait budget across requests rather than resetting it for each endpoint', async () => {
    const h = harness([response(429, { 'retry-after': '40' }), response(200), response(429, { 'retry-after': '40' })], { maxTotalWaitMs: 60_000 });
    await h.gh(commits);
    await expect(h.gh(['api', 'repos/ugurkocde/IntuneGet/pulls'])).rejects.toThrow('retry budget exhausted');
    expect(h.now() - start).toBe(41_000);
    expect(h.spawn).toHaveBeenCalledTimes(3);
  });

  it.each([401, 403, 404, 422, 500, 503])('does not retry an ordinary HTTP %s failure or replay an ambiguous write', async status => {
    const h = harness([response(status, {}, { message: 'Request failed' })]);
    await expect(h.gh(['api', '-X', 'POST', 'repos/ugurkocde/IntuneGet/pulls'], { input: '{"title":"test"}' })).rejects.toThrow('GitHub request failed');
    expect(h.spawn).toHaveBeenCalledOnce();
    expect(h.wait).not.toHaveBeenCalled();
  });

  it('does not replay a write after a transport failure', async () => {
    const h = harness([{ status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('connection reset') }]);
    await expect(h.gh(['api', '-X', 'POST', 'repos/ugurkocde/IntuneGet/pulls'])).rejects.toThrow('connection reset');
    expect(h.spawn).toHaveBeenCalledOnce();
  });

  it('retries an explicitly rate-limited write with the same request body', async () => {
    const h = harness([response(429, { 'retry-after': '1' }), response(201, {}, { number: 123 })]);
    const input = JSON.stringify({ title: 'Publish verified curated releases' });
    await expect(h.gh(['api', '-X', 'POST', 'repos/ugurkocde/IntuneGet/pulls', '--input', '-'], { input })).resolves.toEqual({ number: 123 });
    for (const call of h.spawn.mock.calls as unknown as [string, string[], { input: string }][]) expect(call[2].input).toBe(input);
  });

  it('preserves binary evidence bytes across redirects and a rate-limit retry', async () => {
    const archive = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0xfe, 0x80, 0x0d, 0x0a]);
    const final = response(200, { 'Content-Type': 'application/zip' }, archive);
    final.stdout = Buffer.concat([response(302, { Location: 'https://artifacts.test/signed' }, '').stdout, final.stdout]);
    const h = harness([primaryLimit(start + 1000), final]);
    await expect(h.gh(['api', 'repos/ugurkocde/IntuneGet-Workflows/actions/artifacts/123/zip'], { raw: true })).resolves.toEqual(archive);
  });

  it('handles LF-delimited headers and an empty successful response', async () => {
    const h = harness([response(200, {}, { ok: true }, '\n'), response(204, {}, '')]);
    await expect(h.gh(commits)).resolves.toEqual({ ok: true });
    await expect(h.gh(commits)).resolves.toBeNull();
    expect(h.wait).not.toHaveBeenCalled();
  });

  it('preserves the existing optional-read fallback for non-quota errors', async () => {
    const h = harness([response(404)]);
    await expect(h.gh(commits, { optional: true })).resolves.toBeNull();
    expect(h.wait).not.toHaveBeenCalled();
  });
});

describe('curated evidence transport', () => {
  const repository = 'ugurkocde/IntuneGet-Workflows';
  const base = `repos/${repository}/actions`;
  const run = { repository: { full_name: repository }, id: 123, run_attempt: 2, head_sha: 'a'.repeat(40),
    path: '.github/workflows/curated-catalog-verification.yml', event: 'workflow_dispatch', head_branch: 'main',
    status: 'completed', conclusion: 'success' };
  const job = { id: 456, run_id: run.id, run_attempt: 2, head_sha: run.head_sha,
    name: 'evidence', status: 'completed', conclusion: 'success' };
  const provenance = { repository, workflowPath: run.path, workflowCommit: run.head_sha, runId: '123', runAttempt: '2' };
  const json = Buffer.from(JSON.stringify({ provenance }));
  const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  function record(data = json) {
    const lines = ['BEGIN ' + hash(data), ...data.toString('base64').match(/.{1,4096}/g)!.map(part => 'DATA ' + part), 'END'];
    return lines.map(line => '2026-12-31T19:45:41.2725676Z CURATED_EVIDENCE_V1 ' + line).join('\r\n');
  }
  const log = record();
  function read(body = log, jobs = [job], current = run) {
    const h = harness([response(200, {}, { total_count: 0, artifacts: [] }), response(200, {}, { total_count: jobs.length, jobs }),
      response(200, {}, '\uFEFF2026-12-31T19:45:41.2725676Z ##[group]Run \x1b[36;1mscript\x1b[0m\r\n' + body + '\r\n')]);
    return { result: readVerificationEvidence(h.gh, 123, current, tmpdir()), spawn: h.spawn };
  }
  it('reads only the attempt-specific successful job log, including a full size report', async () => {
    const { result, spawn } = read(record(Buffer.from(json.toString().padEnd(49152))));
    await expect(result).resolves.toMatchObject({ report: { provenance }, artifact: { source: 'job-log', id: 456 } });
    expect(spawn).toHaveBeenNthCalledWith(2, 'gh', ['api', base + '/runs/123/attempts/2/jobs?per_page=100', '--include'], expect.anything());
    expect(spawn).toHaveBeenNthCalledWith(3, 'gh', ['api', base + '/jobs/456/logs', '--allow-escape-sequences', '--include'], expect.anything());
  });
  it.each([
    ['spoof', 'installer: ' + log], ['duplicate', log + '\n' + log], ['truncated', log.slice(0, -1)],
    ['checksum', log.replace(hash(json), '0'.repeat(64))], ['malformed', log.replace('DATA ', 'DATA !')],
    ['oversize', record(Buffer.from(json.toString().padEnd(49153)))],
    ...Object.entries({ runAttempt: '1', runId: '124', workflowCommit: 'b'.repeat(40), workflowPath: 'wrong', repository: 'wrong' })
      .map(([key, value]) => [key, record(Buffer.from(JSON.stringify({ provenance: { ...provenance, [key]: value } })))]),
  ])('refuses %s', async (_, body) => {
    await expect(read(body).result).rejects.toThrow();
  });
  it('rejects ambiguous or unrelated jobs before downloading logs', async () => {
    for (const jobs of [[], [job, job], ...[{ name: 'verify' }, { run_id: 999 }, { run_attempt: 1 },
      { head_sha: 'b'.repeat(40) }, { conclusion: 'failure' }].map(change => [{ ...job, ...change }])]) {
      const { result, spawn } = read(log, jobs);
      await expect(result).rejects.toThrow();
      expect(spawn).toHaveBeenCalledTimes(2);
    }
    await expect(read(log, [job], { ...run, path: 'wrong' }).result).rejects.toThrow();
    await expect(read(log, [job], { ...run, id: 999 }).result).rejects.toThrow();
  });
  it('reads an existing verified ZIP and never falls back from a corrupt one', async ({ onTestFinished }) => {
    if (process.platform === 'win32') {
      const gitBin = join(process.env.ProgramFiles!, 'Git', 'usr', 'bin');
      vi.stubEnv('PATH', gitBin + delimiter + process.env.PATH);
      onTestFinished(() => vi.unstubAllEnvs());
    }
    const zip = Buffer.from(zipSync({ 'curated-verification.json': json }));
    const artifact = { id: 99, name: 'curated-verification-evidence', expired: false, size_in_bytes: zip.length,
      digest: 'sha256:' + hash(zip), workflow_run: { id: run.id, head_sha: run.head_sha } };
    for (const data of [zip, Buffer.from('corrupt')]) {
      const h = harness([response(200, {}, { total_count: 1, artifacts: [artifact] }), response(200, {}, data)]);
      const result = readVerificationEvidence(h.gh, 123, run, tmpdir());
      if (data === zip) await expect(result).resolves.toEqual({ report: { provenance }, artifact, artifactSha256: hash(zip) });
      else await expect(result).rejects.toThrow(/checksum/);
      expect(h.spawn).toHaveBeenCalledTimes(2);
    }
  });
});
