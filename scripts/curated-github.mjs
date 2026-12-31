import { createHash, randomUUID } from 'node:crypto';
import { writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

// Shared by all requests in a job. Covers one hourly quota reset, with a
// bounded allowance for secondary limits. Workflow timeouts leave headroom.
export const GITHUB_RATE_LIMIT_WAIT_MS = 65 * 60_000;

/** Separate gh --include headers without decoding binary evidence archives. */
function responseParts(output) {
  let body = Buffer.isBuffer(output) ? output : Buffer.from(output || '');
  let status = 0;
  let headers = new Map();
  while (/^HTTP\/\S+ \d{3}/.test(body.subarray(0, 32).toString())) {
    const crlf = body.indexOf('\r\n\r\n');
    const lf = body.indexOf('\n\n');
    const end = crlf >= 0 && (lf < 0 || crlf < lf) ? crlf : lf;
    if (end < 0 || end > 65_536) break;
    const lines = body.subarray(0, end).toString('utf8').split(/\r?\n/);
    status = Number(lines.shift().split(' ')[1]);
    headers = new Map(lines.map(line => {
      const colon = line.indexOf(':');
      return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
    }));
    body = body.subarray(end + (end === crlf ? 4 : 2));
  }
  return { status, headers, body };
}

function rateLimitDelay(response, stderr, now, retry) {
  const { status, headers, body } = response;
  if (status !== 403 && status !== 429) return null;
  const remaining = headers.get('x-ratelimit-remaining');
  const retryAfter = headers.get('retry-after');
  if (status !== 429 && remaining !== '0' && !retryAfter &&
      !/(?:rate limit|abuse detection)/i.test(`${body.toString('utf8')} ${stderr}`)) return null;

  // Respect both headers if GitHub supplies both; never clamp a server's
  // reset time to our budget and retry before the quota actually resets.
  const reset = remaining === '0' ? Number(headers.get('x-ratelimit-reset')) * 1000 : NaN;
  const after = retryAfter && /^\d+(?:\.\d+)?$/.test(retryAfter)
    ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter || '');
  const wait = Math.max(0, Number.isFinite(reset) ? reset - now : 0, Number.isFinite(after) ? after - now : 0);
  return wait > 0 ? wait + 1000 : 60_000 * 2 ** retry;
}

/**
 * Retry only explicit GitHub quota rejections, including rejected writes.
 * Network errors, 5xx responses and permission failures are not replayed:
 * a write may already have succeeded when its response was lost.
 */
export function createCuratedGitHubClient({
  tokenFor,
  spawn = spawnSync,
  wait = sleep,
  now = Date.now,
  log = console.warn,
  maxRetries = 3,
  maxTotalWaitMs = GITHUB_RATE_LIMIT_WAIT_MS,
} = {}) {
  let totalWaitMs = 0;
  return async function gh(args, { input, raw = false, optional = false } = {}) {
    const env = { ...process.env, GH_TOKEN: tokenFor ? tokenFor(args) : process.env.GH_TOKEN };
    const label = args.slice(0, 3).map(arg => arg.split('?')[0]).join(' ');
    for (let retry = 0; ; retry++) {
      const result = spawn('gh', [...args, '--include'], {
        input, encoding: null, maxBuffer: 16_777_216, timeout: 120_000, env,
      });
      const response = responseParts(result.stdout);
      if (result.status === 0) {
        if (raw) return response.body;
        const text = response.body.toString('utf8').trim();
        return text ? JSON.parse(text) : null;
      }
      const stderr = String(result.stderr || '');
      const delay = result.status === 1 ? rateLimitDelay(response, stderr, now(), retry) : null;
      if (delay !== null) {
        if (retry >= maxRetries || delay > maxTotalWaitMs - totalWaitMs) {
          throw new Error(`GitHub rate limit retry budget exhausted: ${label}. Next permitted attempt no earlier than ${new Date(now() + delay).toISOString()}.`);
        }
        totalWaitMs += delay;
        log(`GitHub rate limited ${label}; retry ${retry + 1}/${maxRetries} at ${new Date(now() + delay).toISOString()} (waiting ${Math.ceil(delay / 1000)}s).`);
        // Short sleeps keep the process interruptible during an hourly reset.
        for (let left = delay; left > 0; left -= 60_000) await wait(Math.min(left, 60_000));
        continue;
      }
      if (optional) return null;
      const detail = stderr.split('\n').find(line => line.trim()) || result.error?.message || 'no detail';
      throw new Error(`GitHub request failed: ${label} (${detail.trim().slice(0, 200)})`);
    }
  };
}

const QA = 'ugurkocde/IntuneGet-Workflows';
const WORKFLOW = '.github/workflows/curated-catalog-verification.yml';
const actions = `repos/${QA}/actions`;
const validId = value => Number.isSafeInteger(value) && value > 0;

async function readArchive(gh, artifact, root) {
  if (artifact.size_in_bytes > 2_097_152) throw new Error('Verification artifact is too large.');
  const zip = await gh(['api', `${actions}/artifacts/${artifact.id}/zip`], { raw: true });
  const artifactSha256 = createHash('sha256').update(zip).digest('hex');
  if (artifact.digest !== `sha256:${artifactSha256}`) throw new Error('GitHub artifact checksum mismatch.');
  const archive = resolve(root, `${randomUUID()}.zip`);
  return writeFile(archive, zip, { flag: 'wx' }).then(async () => {
    // Read one fixed JSON entry without extracting arbitrary artifact paths.
    const extracted = spawnSync('unzip', ['-p', archive, 'curated-verification.json'], { encoding: 'utf8', maxBuffer: 262_144 });
    await rm(archive, { force: true });
    if (extracted.status !== 0) throw new Error('The bounded verification JSON entry is unavailable.');
    return { artifact, artifactSha256, report: JSON.parse(extracted.stdout) };
  });
}

function parseEvidenceLog(bytes) {
  if (bytes.length > 1_048_576) throw new Error('Verification log is too large.');
  const marker = 'CURATED_EVIDENCE_V1';
  const lines = bytes.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
    .filter(line => line.includes(marker))
    .map(line => line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z /, ''));
  const digest = /^CURATED_EVIDENCE_V1 BEGIN ([a-f0-9]{64})$/.exec(lines.shift())?.[1];
  if (!digest || lines.pop() !== `${marker} END` || !lines.length || lines.length > 16) {
    throw new Error('Expected one bounded verification record.');
  }
  const encoded = lines.map((line, i) => {
    const chunk = /^CURATED_EVIDENCE_V1 DATA ([A-Za-z0-9+/=]{1,4096})$/.exec(line)?.[1];
    if (!chunk || (i < lines.length - 1 && chunk.length !== 4096)) throw new Error('Invalid verification chunk.');
    return chunk;
  }).join('');
  const data = Buffer.from(encoded, 'base64');
  if (data.length > 49152 || data.toString('base64') !== encoded || createHash('sha256').update(data).digest('hex') !== digest) {
    throw new Error('Invalid verification encoding or checksum.');
  }
  return { artifactSha256: digest, report: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)) };
}

async function readJobLog(gh, run) {
  const page = await gh(['api', `${actions}/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`]);
  const jobs = page.jobs.filter(job => job.name === 'evidence');
  const [job] = jobs;
  if (page.total_count !== page.jobs.length || jobs.length !== 1 || !validId(job.id) ||
      job.run_id !== run.id || job.run_attempt !== run.run_attempt || job.head_sha !== run.head_sha ||
      job.status !== 'completed' || job.conclusion !== 'success') throw new Error('Expected one successful evidence job for this attempt.');
  // Runner diagnostics include ANSI escapes. Parse raw bytes only and never print the log.
  const log = await gh(['api', `${actions}/jobs/${job.id}/logs`, '--allow-escape-sequences'], { raw: true });
  const result = parseEvidenceLog(log);
  return { ...result, artifact: { source: 'job-log', id: job.id, name: job.name, run_id: job.run_id,
    run_attempt: job.run_attempt, head_sha: job.head_sha, status: job.status, conclusion: job.conclusion,
    digest: `sha256:${result.artifactSha256}` } };
}

/** Failed runs can supply history, but only successful runs qualify for approval. */
export async function readVerificationEvidence(gh, runId, run, root) {
  if (!validId(run.id) || String(run.id) !== String(runId) || !validId(run.run_attempt) ||
      run.repository.full_name !== QA || run.path.split('@')[0] !== WORKFLOW || run.event !== 'workflow_dispatch' ||
      run.head_branch !== 'main' || run.status !== 'completed' || !/^[a-f0-9]{40}$/.test(run.head_sha)) {
    throw new Error('Invalid curated verification run.');
  }
  const page = await gh(['api', `${actions}/runs/${run.id}/artifacts?per_page=100`]);
  const matches = page.artifacts.filter(item => item.name === 'curated-verification-evidence');
  const [artifact] = matches;
  if (page.total_count !== page.artifacts.length || matches.length > 1 || (artifact &&
      (!validId(artifact.id) || artifact.expired !== false || artifact.workflow_run.id !== run.id || artifact.workflow_run.head_sha !== run.head_sha))) {
    throw new Error('Invalid verification artifact metadata.');
  }
  // Never downgrade to another source after a failed integrity check.
  const result = artifact ? await readArchive(gh, artifact, root) : await readJobLog(gh, run);
  const provenance = result.report.provenance;
  if (provenance?.repository !== QA || provenance.workflowPath !== WORKFLOW || provenance.workflowCommit !== run.head_sha ||
      provenance.runId !== String(run.id) || provenance.runAttempt !== String(run.run_attempt)) throw new Error('Incorrect verification report provenance.');
  return result;
}
