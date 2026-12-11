import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/msp/batch-orchestrator', () => ({ onJobCompleted: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/auto-update/cleanup', () => ({ handleAutoUpdateJobCompletion: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/installer-preflight', () => ({ quarantineInstaller: vi.fn() }));

// Existing auto-update policy + successful same-app opt-in (#2164): the next
// automatic deployment must carry x64Only, with the real self-hosted database.
const target = '11111111-1111-4111-8111-111111111111';
const jobId = '4a4f09e2-cc56-4ad2-a264-38b8f91e79c7';
let tempDir: string;

beforeEach(() => {
  vi.resetModules();
  tempDir = mkdtempSync(join(tmpdir(), 'intuneget-x64-policy-'));
  vi.stubEnv('DATABASE_MODE', 'sqlite');
  vi.stubEnv('DATABASE_PATH', join(tempDir, 'app.db'));
  vi.stubEnv('CALLBACK_SECRET', 'fixture-secret');
});

afterEach(async () => {
  const { closeSqliteDb } = await import('@/lib/db/sqlite');
  closeSqliteDb();
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

async function seed(sameAppPackageConfig: Record<string, unknown>, policyConfig: Record<string, unknown> = {}) {
  // getDatabase() loads the adapter with a CommonJS require, which vitest cannot
  // resolve for TypeScript; hand the route the same real sqlite adapter directly.
  const { sqliteDb: db } = await import('@/lib/db/sqlite');
  vi.doMock('@/lib/db', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), getDatabase: () => db }));
  const policy = await db.updatePolicies.upsert({
    user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Contoso.App', policy_type: 'auto_update',
    deployment_config: {
      displayName: 'Contoso App', publisher: 'Contoso', architecture: 'x64', installerType: 'exe',
      installCommand: 'setup.exe /S', uninstallCommand: 'uninstall.exe /S', installScope: 'machine',
      detectionRules: [], psadtConfig: {}, assignments: [{ type: 'allUsers' }],
      ...policyConfig,
    } as never,
    is_enabled: true,
  });
  await db.jobs.create({
    id: jobId, user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Contoso.App', version: '1.5.0',
    display_name: 'Contoso App', architecture: 'x64', installer_type: 'exe', installer_url: 'https://example.test/setup.exe',
    package_config: { updateMode: 'sameApp', targetIntuneAppId: target, architecture: 'x64', ...sameAppPackageConfig } as never,
    status: 'packaging',
  });
  return { db, policy };
}

async function deployed() {
  const { POST } = await import('./route');
  const body = JSON.stringify({ jobId, status: 'deployed', runId: '43', attemptId: '43-1', intuneAppId: target });
  const signature = createHmac('sha256', 'fixture-secret').update(body).digest('base64');
  return POST(new NextRequest('http://localhost/api/package/callback', { method: 'POST', body, headers: { 'X-Signature': signature } }));
}

async function nextAutomaticDeployment(db: Awaited<ReturnType<typeof seed>>['db']) {
  const { triggerSqliteAutoUpdate } = await import('@/lib/auto-update/sqlite');
  const policy = (await db.updatePolicies.getByKey('user-1', 'tenant-1', 'Contoso.App'))!;
  const result = await triggerSqliteAutoUpdate(db, policy, {
    wingetId: 'Contoso.App', currentVersion: '1.5.0', latestVersion: '2.0.0', currentIntuneAppId: target,
    displayName: 'Contoso App', installerUrl: 'https://example.test/setup-2.exe', installerSha256: 'a'.repeat(64),
    installerType: 'exe', installCommand: '/S', uninstallCommand: '/U', installScope: 'machine',
  }, { skipRateLimits: true, skipPriorDeploymentCheck: true });
  expect(result).toEqual(expect.objectContaining({ success: true }));
  const job = (await db.jobs.getById(result.packagingJobId!))!;
  const { buildStoredJobWorkflowInputs } = await import('@/lib/auto-update/stored-job-workflow-inputs');
  const config = job.package_config as never;
  return {
    job,
    inputs: buildStoredJobWorkflowInputs(job as never, config, { callbackUrl: 'https://example.test/callback', qaOverride: false, sanitizeAssignments: true }),
  };
}

describe('same-app x64Only opt-in reaches the existing auto-update policy (#2164)', () => {
  it('dispatches x64Only true on the next automatic deployment and changes nothing else on the policy', async () => {
    const { db, policy } = await seed({ x64Only: true });
    expect((await deployed()).status).toBe(200);

    const saved = (await db.updatePolicies.getByKey('user-1', 'tenant-1', 'Contoso.App'))!;
    expect(saved.deployment_config).toEqual({ ...(policy.deployment_config as object), x64Only: true });

    const { job, inputs } = await nextAutomaticDeployment(db);
    expect(job.package_config).toMatchObject({ x64Only: true });
    expect(inputs.x64Only).toBe(true);
  });

  it('keeps the next automatic deployment unrestricted when the same-app update had no opt-in', async () => {
    const { db } = await seed({});
    expect((await deployed()).status).toBe(200);

    const { job, inputs } = await nextAutomaticDeployment(db);
    expect(job.package_config).not.toHaveProperty('x64Only');
    expect(inputs.x64Only).toBeUndefined();
  });

  it('does not write x64Only onto a policy whose architecture is not x64', async () => {
    const { db, policy } = await seed({ x64Only: true }, { architecture: 'x86' });
    expect((await deployed()).status).toBe(200);
    expect((await db.updatePolicies.getByKey('user-1', 'tenant-1', 'Contoso.App'))!.deployment_config).toEqual(policy.deployment_config);
  });

  it('writes x64Only onto a policy that has no architecture saved', async () => {
    const { db } = await seed({ x64Only: true }, { architecture: undefined });
    expect((await deployed()).status).toBe(200);
    expect((await db.updatePolicies.getByKey('user-1', 'tenant-1', 'Contoso.App'))!.deployment_config).toMatchObject({ x64Only: true });
  });

  it('removes the key when a new app lifts the restriction, so later automatic updates are unrestricted', async () => {
    const { db } = await seed({ updateMode: 'newApp', targetIntuneAppId: undefined }, { x64Only: true });
    expect((await deployed()).status).toBe(200);
    expect((await db.updatePolicies.getByKey('user-1', 'tenant-1', 'Contoso.App'))!.deployment_config).not.toHaveProperty('x64Only');

    const { job, inputs } = await nextAutomaticDeployment(db);
    expect(job.package_config).not.toHaveProperty('x64Only');
    expect(inputs.x64Only).toBeUndefined();
  });

  it('records the opt-in when a new app opts in, and leaves another package policy alone', async () => {
    const { db } = await seed({ updateMode: 'newApp', targetIntuneAppId: undefined, x64Only: true });
    const other = await db.updatePolicies.upsert({
      user_id: 'user-1', tenant_id: 'tenant-1', winget_id: 'Other.App', policy_type: 'auto_update',
      deployment_config: { displayName: 'Other', architecture: 'x64', x64Only: true } as never, is_enabled: true,
    });
    expect((await deployed()).status).toBe(200);
    expect((await db.updatePolicies.getByKey('user-1', 'tenant-1', 'Contoso.App'))!.deployment_config).toMatchObject({ x64Only: true });
    expect((await db.updatePolicies.getByKey('user-1', 'tenant-1', 'Other.App'))!.deployment_config).toEqual(other.deployment_config);
  });

  it('re-attempts the opt-in when a deployed callback is replayed after the first attempt failed', async () => {
    const { db } = await seed({ x64Only: true });
    const update = vi.spyOn(db.updatePolicies, 'update').mockRejectedValueOnce(new Error('synthetic failure'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect((await deployed()).status).toBe(200);
      expect((await db.updatePolicies.getByKey('user-1', 'tenant-1', 'Contoso.App'))!.deployment_config).not.toHaveProperty('x64Only');

      expect((await deployed()).status).toBe(200);
      expect((await db.updatePolicies.getByKey('user-1', 'tenant-1', 'Contoso.App'))!.deployment_config).toMatchObject({ x64Only: true });
      expect(update).toHaveBeenCalledTimes(2);
    } finally { error.mockRestore(); update.mockRestore(); }
  });

  it('keeps the opt-in and a concurrent edit when another writer replaces the whole config just after ours', async () => {
    const { db } = await seed({ x64Only: true });
    const real = db.updatePolicies.update.bind(db.updatePolicies);
    let raced = false;
    const update = vi.spyOn(db.updatePolicies, 'update').mockImplementation(async (id, userId, data) => {
      const written = await real(id, userId, data);
      if (!raced) {
        raced = true;
        // A writer that read the policy before our write saves its own full config.
        const { x64Only: _ours, ...stale } = data.deployment_config as Record<string, unknown>;
        await real(id, userId, { deployment_config: { ...stale, assignments: [{ type: 'allDevices' }] } as never });
      }
      return written;
    });
    try {
      expect((await deployed()).status).toBe(200);
      expect((await db.updatePolicies.getByKey('user-1', 'tenant-1', 'Contoso.App'))!.deployment_config)
        .toMatchObject({ x64Only: true, assignments: [{ type: 'allDevices' }] });
    } finally { update.mockRestore(); }
  });

  it('logs only a fixed category when the policy update fails, never the raw error or the job id', async () => {
    const { db } = await seed({ x64Only: true });
    const update = vi.spyOn(db.updatePolicies, 'update').mockRejectedValue(new Error('synthetic secret db detail'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect((await deployed()).status).toBe(200);
      const logged = JSON.stringify(error.mock.calls.map((call) => call.map(String)));
      expect(error).toHaveBeenCalled();
      expect(logged).not.toContain('synthetic secret db detail');
      expect(logged).not.toContain(jobId);
    } finally { error.mockRestore(); update.mockRestore(); }
  });
});
