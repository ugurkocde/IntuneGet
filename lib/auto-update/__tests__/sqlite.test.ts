import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';
import { companionAlreadyDeployed } from '../update-only-companion';
import { closeSqliteDb, getDb, sqliteDb } from '@/lib/db/sqlite';
import { runSqliteUpdateCheck, triggerSqliteAutoUpdate } from '@/lib/auto-update/sqlite';
import { CURATED_APPS } from '@/lib/curated-catalog/definitions';
import { releaseFixture } from '@/lib/curated-catalog/test-fixtures';
import { buildCuratedCartItem } from '@/lib/curated-catalog/package';
import { DEFAULT_PSADT_CONFIG } from '@/types/psadt';
import type { DetectionRule } from '@/types/intune';
import { DEFAULT_REGISTRY_MARKER_PATH } from '@/lib/registry-marker';
import { CATALOG_DESCRIPTION_BATCH_DEADLINE_MS } from '@/lib/catalog-description';

const getAppsByWingetIdsMock = vi.hoisted(() => vi.fn());
const getAppDescriptionMock = vi.hoisted(() => vi.fn());
const getLatestInstallerInfoMock = vi.hoisted(() => vi.fn());
const curatedApproval = vi.hoisted(() => ({ value: null as unknown }));
const acquireGraphTokenMock = vi.hoisted(() => vi.fn(() => { throw new Error('No Graph in fixture tests'); }));
vi.mock('@/lib/curated-catalog/server', async importOriginal => ({
  ...(await importOriginal<object>()),
  assertCuratedInstaller: vi.fn(() => curatedApproval.value),
}));
vi.mock('@/lib/graph-token', () => ({ acquireGraphToken: acquireGraphTokenMock }));

vi.mock('@/lib/catalog', () => ({
  getCatalogSource: () => ({
    getAppsByWingetIds: getAppsByWingetIdsMock,
    getAppForInstaller: vi.fn(),
    getAppDescription: getAppDescriptionMock,
  }),
}));

vi.mock('@/lib/auto-update/trigger', () => ({
  getLatestInstallerInfo: getLatestInstallerInfoMock,
}));

beforeEach(() => {
  // A new SQLite connection per case runs real migrations without racing
  // file cleanup on Windows. Restart and multi-process suites use disk.
  vi.restoreAllMocks();
  vi.stubEnv('DATABASE_PATH', ':memory:');
  getAppsByWingetIdsMock.mockReset();
  getAppDescriptionMock.mockReset();
  getLatestInstallerInfoMock.mockReset();
  acquireGraphTokenMock.mockClear();
  curatedApproval.value = null;
});

afterEach(() => {
  closeSqliteDb();
  vi.unstubAllEnvs();
});

async function load() {
  return { db: sqliteDb, runSqliteUpdateCheck, triggerSqliteAutoUpdate };
}

function installerResolution() {
  return {
    ok: true,
    info: {
      wingetId: 'Vendor.App',
      currentVersion: '',
      latestVersion: '1.1.0',
      displayName: 'Vendor App',
      installerUrl: 'https://example.com/app.exe',
      installerSha256: 'ABCDEF',
      installerType: 'exe',
      installCommand: 'app.exe /s',
      uninstallCommand: 'app.exe /x',
      detectionRules: [],
      silentSwitches: '/s',
      installerSuccessCodes: [0],
      installScope: 'machine',
    },
  };
}

const deploymentConfig = {
  displayName: 'Vendor App',
  publisher: 'Vendor',
  architecture: 'x64',
  installerType: 'exe',
  installCommand: 'app.exe /s',
  uninstallCommand: 'app.exe /x',
  installScope: 'machine',
  detectionRules: [],
};

async function seedDeployment(db: Awaited<ReturnType<typeof load>>['db'], withPrior = true) {
  const policy = await db.updatePolicies.upsert({
    user_id: 'u1',
    tenant_id: 't1',
    winget_id: 'Vendor.App',
    policy_type: 'auto_update',
    deployment_config: deploymentConfig,
    original_upload_history_id: withPrior ? 'u1-history' : null,
    is_enabled: true,
  });
  await db.uploadHistory.create({
    id: 'u1-history',
    user_id: 'u1',
    winget_id: 'Vendor.App',
    version: '1.0.0',
    display_name: 'Vendor App',
    intune_app_id: 'app-1',
    intune_tenant_id: 't1',
  });
  return policy;
}

describe('sqlite auto-update check', () => {
  const versionRules = (version: string): DetectionRule[] => [{
    type: 'registry', keyPath: `HKEY_LOCAL_MACHINE\\${DEFAULT_REGISTRY_MARKER_PATH}\\Vendor_App`,
    valueName: 'Version', check32BitOn64System: false,
    detectionType: 'version', operator: 'greaterThanOrEqual', detectionValue: version,
  }];

  it.each([false, true])('24 and 25 cancel both local jobs after concurrent removal or read failure (%s)', async failure => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const policy = await seedDeployment(db);
    policy.deployment_config = { ...deploymentConfig, assignments: [], assignmentsSource: 'settings',
      updateOnlyCompanion: { intuneDisplayName: 'Vendor App (Update Only)', assignments: [],
        currentIntuneAppId: 'previous-companion', uploadHistoryId: 'companion-upload', deployedVersion: '1.0.0' } };
    await db.updatePolicies.update(policy.id, 'u1', { deployment_config: policy.deployment_config });
    const readPolicy = () => db.updatePolicies.getByKey('u1', 't1', 'Vendor.App');
    const before = await readPolicy();
    const sqlite = await import('@/lib/db/sqlite');
    const storage = await import('@/lib/db/stop-tracking');
    const original = storage.localRemoved;
    const spy = vi.spyOn(storage, 'localRemoved').mockImplementationOnce((...args) => {
      expect(getDb().inTransaction).toBe(true);
      expect(getDb().prepare('SELECT count(*) FROM packaging_jobs').pluck().get()).toBe(2);
      sqlite.getDb().exec(failure ? 'ALTER TABLE upload_history RENAME TO unavailable'
        : "UPDATE upload_history SET removed_at = datetime('now')");
      return original(...args);
    });
    try {
      const result = await triggerSqliteAutoUpdate(db, policy, {
        ...installerResolution().info, currentVersion: '1.0.0', currentIntuneAppId: 'app-1',
      });
      expect(result).toMatchObject({ success: false, skipped: true, code: failure ? 'SAVED_SETTINGS_UNVERIFIED' : 'POLICY_CHANGED' });
      expect((await db.jobs.getByTenantId('t1')).map(row => row.status)).toEqual(['cancelled', 'cancelled']);
      expect(sqlite.getDb().prepare('SELECT status FROM auto_update_history').pluck().get()).toBe('cancelled');
      if (failure) {
        sqlite.getDb().exec('ALTER TABLE unavailable RENAME TO upload_history');
        const restored = await readPolicy();
        expect(restored).toEqual(before);
        expect(await triggerSqliteAutoUpdate(db, restored!, {
          ...installerResolution().info, currentVersion: '1.0.0', currentIntuneAppId: 'app-1',
        })).toMatchObject({ success: true, companionPackagingJobId: expect.any(String) });
        expect((await db.jobs.getByTenantId('t1')).filter(row => row.status === 'queued')).toHaveLength(2);
      } else {
        expect(await readPolicy()).toMatchObject({ policy_type: 'notify', deployment_config: null });
      }
    } finally { spy.mockRestore(); }
  });

  it.for(['unknown', 'rejected', 'timeout'])('holds only the uncertain local activation version (%s)', async (result, { onTestFinished }) => {
    vi.stubEnv('DATABASE_MODE', 'sqlite');
    vi.stubEnv('PACKAGER_MODE', 'local');
    vi.stubEnv('PACKAGER_API_KEY', 'fixture');
    onTestFinished(() => vi.useRealTimers());
    const { db } = await load();
    vi.spyOn(await import('@/lib/db'), 'getDatabase').mockReturnValue(db);
    const { PATCH } = await import('@/app/api/packager/jobs/route');
    const policy = await seedDeployment(db);
    const run = (version: string) => {
      const release = installerResolution();
      release.info.latestVersion = version;
      getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', latest_version: version }]);
      getLatestInstallerInfoMock.mockResolvedValue(release);
      return runSqliteUpdateCheck(db);
    };
    expect(await run('1.1.0')).toMatchObject({ triggered: 1 });
    const [job] = await db.jobs.getByStatus('queued');
    await db.jobs.claim(job.id, 'worker');
    const report = async (patch: object) => (await PATCH(new NextRequest('http://localhost/api/packager/jobs', {
      method: 'PATCH', headers: { authorization: 'Bearer fixture' },
      body: JSON.stringify({ jobId: job.id, packagerId: 'worker', status: 'uploading', ...patch }),
    }))).status;
    expect(await report({})).toBe(200);
    expect(await report({ intuneAppId: 'app' })).toBe(200);
    const activation = { intuneAppId: 'app', activationVersion: '9' };
    expect(await report(activation)).toBe(200);
    expect(await report(activation)).toBe(200);
    expect(await report({ ...activation, activationVersion: '8' })).toBe(409);
    expect(await report({ ...activation, intuneAppId: 'other' })).toBe(409);
    const checkpoint = (await db.jobs.getById(job.id))!;
    expect(checkpoint).toMatchObject({ error_code: 'WORKFLOW_RESULT_UNKNOWN',
      error_details: { localActivationAppId: 'app', localActivationVersion: '9' } });
    if (result === 'timeout') {
      const { staleJobFailurePatch } = await import('@/lib/stale-jobs');
      await db.jobs.update(job.id, staleJobFailurePatch(checkpoint, new Date().toISOString(), true));
    } else {
      expect(await report({ status: 'failed', intuneAppId: 'app', error: 'Activation failed',
        ...(result === 'rejected' && { rejectedActivationVersion: '9' }) })).toBe(200);
    }
    expect(await db.updatePolicies.getById(policy.id, 'u1')).toMatchObject({
      consecutive_failures: 1, last_auto_update_version: result === 'rejected' ? null : '1.1.0',
    });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 24 * 60 * 60 * 1000 });
    if (result === 'rejected') {
      expect(await run('1.1.0')).toMatchObject({ triggered: 1 });
      return;
    }
    expect(await run('1.1.0')).toMatchObject({ triggered: 0 });
    await db.updatePolicies.update(policy.id, 'u1', { last_auto_update_version: null });
    await db.jobs.update(job.id, { archived_at: new Date().toISOString() });
    expect(await run('1.1.0')).toMatchObject({ triggered: 0 });
    expect(await db.jobs.getByStatus('queued')).toHaveLength(0);
    expect(await run('1.2.0')).toMatchObject({ triggered: 1 });
    expect(await db.jobs.getByStatus('queued')).toMatchObject([{ version: '1.2.0' }]);
  });

  it.each([null, 'WORKFLOW_RESULT_UNKNOWN'])('does not replay a lost create after cooldown (code %s)', async error_code => {
    const { db, runSqliteUpdateCheck } = await load();
    const policy = await seedDeployment(db);
    const run = (version: string) => {
      const release = installerResolution();
      release.info.latestVersion = version;
      getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: policy.winget_id, latest_version: version }]);
      getLatestInstallerInfoMock.mockResolvedValue(release);
      return runSqliteUpdateCheck(db);
    };
    expect(await run('1.1.0')).toMatchObject({ triggered: 1 });
    const [job] = await db.jobs.getByStatus('queued');
    await db.jobs.claim(job.id, 'worker');
    const before = new Date(Date.now() - 86400000).toISOString();
    await db.jobs.update(job.id, { status: 'uploading', upload_started_at: before });
    await db.jobs.update(job.id, { status: 'failed', error_code, archived_at: before });
    await db.updatePolicies.update(policy.id, 'u1', { last_auto_update_at: before, last_auto_update_version: null });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 86400000 });
    try {
      expect(await run('1.1.0')).toMatchObject({ triggered: 0 });
      expect(await run('1.2.0')).toMatchObject({ triggered: 1 });
      expect(await db.jobs.getByStatus('queued')).toMatchObject([{ version: '1.2.0' }]);
    } finally { vi.useRealTimers(); }
  });

  it('does not create update results for companion deployments', async () => {
    const { db, runSqliteUpdateCheck } = await load();
    const policy = await seedDeployment(db);
    await db.updatePolicies.update(policy.id, 'u1', { policy_type: 'notify' });
    const companion = await db.jobs.create({
      user_id: 'u1', tenant_id: 't1', winget_id: 'Vendor.App', display_name: 'Vendor App',
      version: '1.0.0', installer_type: 'exe', installer_url: 'https://example.test/vendor.exe',
      package_config: { updateOnlyCompanion: true }, status: 'deployed',
    });
    await db.uploadHistory.create({
      packaging_job_id: companion.id, user_id: 'u1', intune_tenant_id: 't1', winget_id: 'Vendor.App',
      version: '1.0.0', display_name: 'Vendor App', intune_app_id: 'companion-app',
    });
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', latest_version: '1.1.0' }]);

    expect((await runSqliteUpdateCheck(db)).available).toBe(1);
    expect(await db.updateCheckResults.list('u1', {})).toMatchObject([{ intune_app_id: 'app-1' }]);
  });

  it('queues current version rules through the update check without rewriting the saved policy', async () => {
    const { db, runSqliteUpdateCheck } = await load();
    const original = await seedDeployment(db);
    const config = { ...deploymentConfig, detectionRules: versionRules('1.0.0'),
      psadtConfig: { ...DEFAULT_PSADT_CONFIG, detectionRules: versionRules('1.0.0') } };
    await db.updatePolicies.upsert({ ...original, deployment_config: config });
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', latest_version: '1.1.0' }]);
    getLatestInstallerInfoMock.mockResolvedValue({ ...installerResolution(),
      info: { ...installerResolution().info, detectionRules: versionRules('1.1.0') } });
    expect((await runSqliteUpdateCheck(db)).triggered).toBe(1);
    const [job] = await db.jobs.getByTenantId('t1');
    expect(job.version).toBe('1.1.0');
    expect(job.detection_rules).toEqual(versionRules('1.1.0'));
    expect(job.package_config).toMatchObject({ psadtConfig: { detectionRules: versionRules('1.1.0') } });
    expect((await db.updatePolicies.getById(original.id, 'u1'))?.deployment_config).toEqual(config);
  });

  it('carries forward only dependencies with a successful replacement chain in the same tenant', async () => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const original = await seedDeployment(db);
    const dependencies = ['original', 'other-tenant', 'unknown', 'cycle-a'].map(targetId => ({
      relationshipType: 'dependency' as const, targetId, targetDisplayName: targetId, dependencyType: 'detect' as const,
    }));
    const relationships = [...dependencies, {
      relationshipType: 'supersedence' as const, targetId: 'original', targetDisplayName: 'Original',
      supersedenceType: 'update' as const,
    }];
    const policy = await db.updatePolicies.upsert({ ...original, deployment_config: { ...deploymentConfig, relationships } });
    for (const [source, target, tenant, status, day] of [
      ['original', 'earlier-branch', 't1', 'deployed', '01'],
      ['original', 'replacement', 't1', 'deployed', '02'],
      ['replacement', 'newest', 't1', 'deployed', '03'],
      ['replacement', 'failed', 't1', 'failed', '04'],
      ['replacement', 'replacement', 't1', 'deployed', '05'],
      ['other-tenant', 'foreign-replacement', 't2', 'deployed', '06'],
      ['cycle-a', 'cycle-b', 't1', 'deployed', '07'],
      ['cycle-b', 'cycle-a', 't1', 'deployed', '08'],
    ]) {
      const job = await db.jobs.create({
        user_id: 'dependency-owner', tenant_id: tenant, winget_id: 'Vendor.Dependency',
        display_name: 'Dependency', version: '2.0.0', installer_type: 'exe',
        installer_url: 'https://example.test/dependency.exe', package_config: { sourceIntuneAppId: source },
      });
      await db.jobs.update(job.id, { status, intune_app_id: target, completed_at: `2026-01-${day}T00:00:00.000Z` });
    }

    const result = await triggerSqliteAutoUpdate(db, policy, { ...installerResolution().info, currentIntuneAppId: 'app-1' });

    expect(result.success).toBe(true);
    expect((await db.jobs.getById(result.packagingJobId!))?.package_config).toMatchObject({
      relationships: [{ ...relationships[0], targetId: 'newest' }, ...relationships.slice(1)],
    });
    expect((await db.updatePolicies.getById(policy.id, 'u1'))?.deployment_config?.relationships).toEqual(relationships);
  });

  it('defers a SQLite update after a dependency lookup error and retries on the next check', async () => {
    const { db, runSqliteUpdateCheck } = await load();
    const original = await seedDeployment(db);
    const policy = await db.updatePolicies.upsert({ ...original, deployment_config: {
      ...deploymentConfig,
      relationships: [{ relationshipType: 'dependency', targetId: 'dependency-1', targetDisplayName: 'Dependency' }],
    } });
    await db.updatePolicies.update(policy.id, 'u1', { consecutive_failures: 2 });
    const lookup = vi.spyOn(db.jobs, 'findLatestReplacement')
      .mockRejectedValueOnce(new Error('Synthetic lookup failure for dependency-1'));
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', latest_version: '1.1.0' }]);
    getLatestInstallerInfoMock.mockResolvedValue(installerResolution());

    const result = await runSqliteUpdateCheck(db);

    expect(lookup).toHaveBeenCalledWith('t1', 'dependency-1');
    expect(result).toEqual({ available: 1, triggered: 0, skipped: 1, errors: 0 });
    expect(getDb().prepare('SELECT count(*) FROM auto_update_history').pluck().get()).toBe(0);
    expect(await db.updatePolicies.getById(policy.id, 'u1')).toMatchObject({ consecutive_failures: 2, is_enabled: true });
    expect(await db.jobs.getByTenantId('t1')).toEqual([]);

    expect(await runSqliteUpdateCheck(db)).toEqual({ available: 1, triggered: 1, skipped: 0, errors: 0 });
  });

  describe('catalog description (#2163)', () => {
    async function queueWith(config: Record<string, unknown>) {
      const { db, triggerSqliteAutoUpdate } = await load();
      const original = await seedDeployment(db);
      const policy = await db.updatePolicies.upsert({ ...original, deployment_config: config });
      const result = await triggerSqliteAutoUpdate(db, policy, { ...installerResolution().info, currentIntuneAppId: 'app-1' });
      expect(result.success).toBe(true);
      const [job] = await db.jobs.getByTenantId('t1');
      return job.package_config as Record<string, unknown>;
    }

    it('stores the catalog description on the job when the policy has none', async () => {
      getAppDescriptionMock.mockResolvedValue('A real catalog description.');
      const stored = await queueWith(deploymentConfig);
      expect(getAppDescriptionMock).toHaveBeenCalledWith('Vendor.App', expect.anything());
      expect(stored.description).toBe('A real catalog description.\nWinget: Vendor.App');
    });

    it('never looks up a Custom. id that has no sourceType', async () => {
      getAppDescriptionMock.mockResolvedValue('A real catalog description.');
      const { db, triggerSqliteAutoUpdate } = await load();
      const original = await seedDeployment(db);
      const policy = await db.updatePolicies.upsert({ ...original, deployment_config: deploymentConfig });
      const result = await triggerSqliteAutoUpdate(db, policy, {
        ...installerResolution().info,
        wingetId: 'Custom.Vendor.App',
        currentIntuneAppId: 'app-1',
      });
      expect(result.success).toBe(true);
      expect(getAppDescriptionMock).not.toHaveBeenCalled();
    });

    it('keeps an explicit policy description and skips the lookup', async () => {
      getAppDescriptionMock.mockResolvedValue('A real catalog description.');
      const stored = await queueWith({ ...deploymentConfig, description: 'Our own description' });
      expect(getAppDescriptionMock).not.toHaveBeenCalled();
      expect(stored.description).toBe('Our own description');
    });

    it('skips the lookup for a custom source policy', async () => {
      getAppDescriptionMock.mockResolvedValue('A real catalog description.');
      const stored = await queueWith({ ...deploymentConfig, sourceType: 'custom' });
      expect(getAppDescriptionMock).not.toHaveBeenCalled();
      expect(stored.description).toBeUndefined();
    });

    it('uses a prefetched map without any per-job lookup, and the generic fallback for a miss', async () => {
      getAppDescriptionMock.mockResolvedValue('Should not be read.');
      const { db, triggerSqliteAutoUpdate } = await load();
      const original = await seedDeployment(db);
      const policy = await db.updatePolicies.upsert({ ...original, deployment_config: deploymentConfig });
      const hit = await triggerSqliteAutoUpdate(db, policy, { ...installerResolution().info, currentIntuneAppId: 'app-1' },
        { catalogDescriptions: new Map([['Vendor.App', 'Prefetched.\nWinget: Vendor.App']]) });
      expect(hit.success).toBe(true);
      await db.jobs.update(hit.packagingJobId!, { status: 'failed' });
      const refreshed = (await db.updatePolicies.getById(policy.id, 'u1'))!;
      const miss = await triggerSqliteAutoUpdate(db, refreshed, { ...installerResolution().info, currentIntuneAppId: 'app-1' },
        { catalogDescriptions: new Map(), skipRateLimits: true });
      expect(miss.success).toBe(true);
      expect(getAppDescriptionMock).not.toHaveBeenCalled();
      const descriptions = (await db.jobs.getByTenantId('t1')).map((job) => (job.package_config as Record<string, unknown>).description);
      expect(descriptions).toContain('Prefetched.\nWinget: Vendor.App');
      expect(descriptions).toContain(undefined);
    });

    it('lets several policies with a stalled catalog cost the pass one deadline, and still triggers every job', async () => {
      const ids = ['Stall.One', 'Stall.Two', 'Stall.Three', 'Stall.Four'];
      const { db, runSqliteUpdateCheck } = await load();
      for (const id of ids) {
        await db.updatePolicies.upsert({
          user_id: 'u1', tenant_id: 't1', winget_id: id, policy_type: 'auto_update',
          deployment_config: deploymentConfig, original_upload_history_id: 'u1-history', is_enabled: true,
        });
        await db.uploadHistory.create({
          id: `h-${id}`, user_id: 'u1', winget_id: id, version: '1.0.0', display_name: id,
          intune_app_id: `app-${id}`, intune_tenant_id: 't1',
        });
      }
      getAppsByWingetIdsMock.mockResolvedValue(ids.map((id) => ({ winget_id: id, latest_version: '1.1.0' })));
      getLatestInstallerInfoMock.mockImplementation(async (_s: unknown, id: string) => ({
        ...installerResolution(), info: { ...installerResolution().info, wingetId: id, displayName: id },
      }));
      getAppDescriptionMock.mockImplementation(() => new Promise(() => {}));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const started = Date.now();

      const summary = await runSqliteUpdateCheck(db);

      const elapsed = Date.now() - started;
      warn.mockRestore();
      expect(summary.triggered).toBe(4);
      expect(summary.errors).toBe(0);
      // Four serial deadlines would be four times the batch deadline.
      expect(elapsed).toBeLessThan(CATALOG_DESCRIPTION_BATCH_DEADLINE_MS * 2);
      expect(getAppDescriptionMock).toHaveBeenCalledTimes(4);
      expect(await db.jobs.getByTenantId('t1')).toHaveLength(4);
    }, 15_000);

    it('still queues the job with no description when the lookup fails', async () => {
      getAppDescriptionMock.mockRejectedValue(new Error('catalog unavailable'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stored = await queueWith(deploymentConfig);
      expect(stored.description).toBeUndefined();
      warn.mockRestore();
    });
  });

  it('binds fresh managed marker rules to the saved marker location and scope', async () => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const original = await seedDeployment(db);
    const config = { ...deploymentConfig, installScope: 'user', detectionRules: versionRules('1.0.0'),
      psadtConfig: { ...DEFAULT_PSADT_CONFIG, registryMarkerPath: 'SOFTWARE\\FixtureMarker' } };
    const policy = await db.updatePolicies.upsert({ ...original, deployment_config: config });
    const result = await triggerSqliteAutoUpdate(db, policy, { ...installerResolution().info,
      installScope: 'user', currentIntuneAppId: 'app-1', detectionRules: versionRules('1.1.0') });
    expect(result.success).toBe(true);
    const [job] = await db.jobs.getByTenantId('t1');
    expect(job.detection_rules).toEqual([{ ...versionRules('1.1.0')[0],
      keyPath: 'HKEY_CURRENT_USER\\SOFTWARE\\FixtureMarker\\Vendor_App', check32BitOn64System: false }]);
    expect((await db.updatePolicies.getById(original.id, 'u1'))?.deployment_config).toEqual(config);
  });

  it.each(['unknown-settings', 'no-current-rules', 'empty-current-rules'])('preserves detection fallback semantics for %s', async mode => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const original = await seedDeployment(db);
    const config = { ...deploymentConfig, detectionRules: versionRules('1.0.0'),
      ...(mode !== 'unknown-settings' ? { psadtConfig: { ...DEFAULT_PSADT_CONFIG } } : {}) };
    const policy = await db.updatePolicies.upsert({ ...original, deployment_config: config });
    const info = { ...installerResolution().info, currentIntuneAppId: 'app-1',
      detectionRules: mode === 'no-current-rules' ? undefined : mode === 'empty-current-rules' ? [] : versionRules('1.1.0') };
    expect((await triggerSqliteAutoUpdate(db, policy, info)).success).toBe(true);
    expect((await db.jobs.getByTenantId('t1'))[0].detection_rules).toEqual(mode === 'empty-current-rules' ? [] : versionRules('1.0.0'));
  });

  it.each([
    { savedScope: 'machine', installerScope: 'USER', expectedScope: 'user' },
    { savedScope: 'UsEr', installerScope: null, expectedScope: 'user' },
    { savedScope: undefined, installerScope: null, expectedScope: undefined },
  ])('uses the same canonical scope for marker rules and the queued job: $savedScope/$installerScope', async ({ savedScope, installerScope, expectedScope }) => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const original = await seedDeployment(db);
    const policy = await db.updatePolicies.upsert({ ...original, deployment_config: {
      ...deploymentConfig, installScope: savedScope, psadtConfig: { ...DEFAULT_PSADT_CONFIG },
    } });
    const result = await triggerSqliteAutoUpdate(db, policy, { ...installerResolution().info,
      currentIntuneAppId: 'app-1', installScope: installerScope, detectionRules: versionRules('1.1.0') });
    expect(result.success).toBe(true);
    expect((await db.jobs.getByTenantId('t1'))[0].install_scope).toBe(expectedScope ?? null);
    expect((await db.jobs.getByTenantId('t1'))[0].detection_rules).toEqual([
      { ...versionRules('1.1.0')[0], keyPath: `${expectedScope === 'user' ? 'HKEY_CURRENT_USER' : 'HKEY_LOCAL_MACHINE'}\\${DEFAULT_REGISTRY_MARKER_PATH}\\Vendor_App` },
    ]);
  });

  it.each(['missing-settings', 'missing-current-rules'])('keeps legacy marker hive behavior when rules are retained: %s', async mode => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const original = await seedDeployment(db);
    const config = { ...deploymentConfig, detectionRules: versionRules('1.0.0'),
      ...(mode === 'missing-current-rules' ? { psadtConfig: { ...DEFAULT_PSADT_CONFIG } } : {}) };
    const policy = await db.updatePolicies.upsert({ ...original, deployment_config: config });
    expect((await triggerSqliteAutoUpdate(db, policy, { ...installerResolution().info,
      currentIntuneAppId: 'app-1', installScope: 'USER',
      detectionRules: mode === 'missing-current-rules' ? undefined : versionRules('1.1.0'),
    })).success).toBe(true);
    // The local packager treats a legacy noncanonical scope as machine. Keep
    // that existing behavior together with the retained HKLM detection rule.
    expect((await db.jobs.getByTenantId('t1'))[0].install_scope).toBe('USER');
    expect((await db.jobs.getByTenantId('t1'))[0].detection_rules).toEqual(versionRules('1.0.0'));
    expect((await db.updatePolicies.getById(original.id, 'u1'))?.deployment_config).toEqual(config);
  });

  it.each(['canonical', 'submitted'])('blocks a mixed case curated approval checkpoint stored under the %s ID', async storedCase => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const app = { ...CURATED_APPS[0], id: 'fixture-app', packageId: 'IntuneGet.Curated.FixtureApp' };
    curatedApproval.value = { app, release: releaseFixture(app), installer: {} };
    const submitted = app.packageId.toUpperCase();
    expect(submitted).not.toBe(app.packageId);
    const policy = await db.updatePolicies.upsert({ user_id: 'u1', tenant_id: 't1', winget_id: submitted,
      policy_type: 'auto_update', deployment_config: deploymentConfig, original_upload_history_id: null, is_enabled: true });
    const checkpoint = await db.jobs.create({ user_id: 'another-user', tenant_id: 't1',
      winget_id: storedCase === 'canonical' ? app.packageId : submitted,
      version: '1.0.0', display_name: 'Fixture App', installer_type: 'exe',
      installer_url: 'https://example.test/fixture.exe', installer_sha256: 'A'.repeat(64), status: 'queued' });
    await db.jobs.update(checkpoint.id, { status: 'failed', error_code: 'INTUNE_APPROVAL_REQUIRED', archived_at: new Date().toISOString() });
    const result = await triggerSqliteAutoUpdate(db, policy, { ...installerResolution().info, wingetId: submitted, currentIntuneAppId: null },
      { skipRateLimits: true, skipPriorDeploymentCheck: true });
    expect(result).toMatchObject({ success: false, skipped: true, code: 'INTUNE_APPROVAL_PENDING' });
    expect(await db.jobs.getByTenantId('t1')).toHaveLength(0);
    expect((await db.jobs.getById(checkpoint.id))?.error_code).toBe('INTUNE_APPROVAL_REQUIRED');
    expect(await db.autoUpdateHistory.list('u1', { limit: 50, offset: 0 })).toHaveLength(0);
    expect((await db.updatePolicies.getById(policy.id, 'u1'))?.consecutive_failures).toBe(0);
    expect(acquireGraphTokenMock).not.toHaveBeenCalled();
  });

  it('queues a curated update when no approval checkpoint exists', async () => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const app = { ...CURATED_APPS[0], id: 'fixture-app', packageId: 'IntuneGet.Curated.FixtureApp' };
    const release = releaseFixture(app);
    curatedApproval.value = { app, release, installer: {} };
    const policy = await db.updatePolicies.upsert({ user_id: 'u1', tenant_id: 't1', winget_id: app.packageId.toUpperCase(),
      policy_type: 'auto_update', deployment_config: { ...deploymentConfig, psadtConfig: { ...DEFAULT_PSADT_CONFIG } }, original_upload_history_id: null, is_enabled: true });
    const result = await triggerSqliteAutoUpdate(db, policy, { ...installerResolution().info, wingetId: policy.winget_id, detectionRules: versionRules('9.9.9') },
      { skipRateLimits: true, skipPriorDeploymentCheck: true });
    expect(result.success).toBe(true);
    expect(await db.jobs.getByTenantId('t1')).toHaveLength(1);
    expect((await db.jobs.getByTenantId('t1'))[0].package_config).toMatchObject({ sourceType: 'curated' });
    expect((await db.jobs.getByTenantId('t1'))[0].detection_rules).toEqual(buildCuratedCartItem(app, release).detectionRules);
    expect(acquireGraphTokenMock).not.toHaveBeenCalled();
  });

  it('preserves an archived approval checkpoint and skips a new version even with manual bypass flags', async () => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const policy = await seedDeployment(db);
    const job = await db.jobs.create({ user_id: 'another-user', tenant_id: 't1', winget_id: 'Vendor.App',
      version: '1.0.0', display_name: 'App', installer_type: 'exe', installer_url: 'https://example.com/test.exe',
      installer_sha256: 'A'.repeat(64), status: 'queued' });
    await db.jobs.update(job.id, { status: 'failed', error_code: 'INTUNE_APPROVAL_REQUIRED', archived_at: new Date().toISOString() });
    const result = await triggerSqliteAutoUpdate(db, policy, { ...installerResolution().info, currentIntuneAppId: null },
      { skipRateLimits: true, skipPriorDeploymentCheck: true });
    expect(result).toMatchObject({ success: false, skipped: true, code: 'INTUNE_APPROVAL_PENDING' });
    expect(await db.jobs.getByTenantId('t1')).toHaveLength(0);
    expect(await db.autoUpdateHistory.list('u1', { limit: 50, offset: 0 })).toHaveLength(0);
    expect((await db.updatePolicies.getById(policy.id, 'u1'))?.consecutive_failures).toBe(0);
  });
  it('holds fixed rules without changing policy, history or jobs in automatic and manual modes', async () => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const policy = await seedDeployment(db);
    const config = { ...deploymentConfig, psadtConfig: { ...((await import('@/types/psadt')).DEFAULT_PSADT_CONFIG), customDetection: true } };
    const saved = await db.updatePolicies.upsert({ ...policy, deployment_config: config });
    const before = await db.updatePolicies.getById(policy.id, 'u1');
    for (const options of [undefined, { skipRateLimits: true, skipPriorDeploymentCheck: true }]) {
      const result = await triggerSqliteAutoUpdate(db, saved, installerResolution().info, options);
      expect(result).toEqual({ success: false, skipped: true, skipReason: 'Custom detection rules are fixed. Deploy 1.1.0 from the catalog with updated rules.' });
    }
    expect(await db.jobs.getByTenantId('t1')).toHaveLength(0);
    expect(await db.autoUpdateHistory.list('u1', { limit: 50, offset: 0 })).toHaveLength(0);
    expect(await db.updatePolicies.getById(policy.id, 'u1')).toEqual(before);
  });
  it('detects an available update and queues an auto-update job', async () => {
    const { db, runSqliteUpdateCheck } = await load();
    const policy = await seedDeployment(db);
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', name: 'Vendor App', latest_version: '1.1.0' }]);
    getLatestInstallerInfoMock.mockResolvedValue(installerResolution());

    const summary = await runSqliteUpdateCheck(db);

    expect(summary.available).toBe(1);
    expect(summary.triggered).toBe(1);

    const results = await db.updateCheckResults.list('u1', {});
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ current_version: '1.0.0', latest_version: '1.1.0' });

    const jobs = await db.jobs.getByTenantId('t1');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      winget_id: 'Vendor.App',
      version: '1.1.0',
      status: 'queued',
      auto_update_policy_id: policy.id,
    });
    expect(jobs[0].is_auto_update).toBeTruthy();

    const history = await db.autoUpdateHistory.list('u1', { limit: 50, offset: 0 });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ from_version: '1.0.0', to_version: '1.1.0', packaging_job_id: jobs[0].id });

    const updatedPolicy = await db.updatePolicies.getById(policy.id, 'u1');
    expect(updatedPolicy?.last_auto_update_version).toBe('1.1.0');
  });

  it.each([false, true])('disables carry-over for saved split assignments (filtered: %s)', async filtered => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const policy = await seedDeployment(db);
    const categories = [{ id: 'category', displayName: 'Category' }];
    policy.deployment_config = {
      ...deploymentConfig, assignments: filtered ? [{ type: 'allUsers', intent: 'updateOnly' }] : [], assignmentsSource: 'settings', categories,
      assignedGroups: [{ groupId: 'old', groupName: 'Old', assignmentType: 'required' }],
      assignmentMigration: { carryOverAssignments: true, removeAssignmentsFromPreviousApp: false },
      updateOnlyCompanion: {
        intuneDisplayName: 'Vendor App (Update Only)', assignments: [], categories: [],
        currentIntuneAppId: 'previous-companion', uploadHistoryId: 'companion-upload', deployedVersion: '1.0.0',
      },
    };
    const result = await triggerSqliteAutoUpdate(db, policy, {
      ...installerResolution().info, currentVersion: '1.0.0', currentIntuneAppId: 'app-1',
    });
    const jobs = await db.jobs.getByTenantId('t1');
    const standard = jobs.find(job => job.id === result.packagingJobId)!;
    expect(standard.package_config).toMatchObject({ assignments: [], assignmentsSource: 'settings', categories, assignmentMigration: { carryOverAssignments: false } });
    expect(standard.package_config).not.toHaveProperty('assignedGroups');
    expect(jobs.find(job => job.id !== standard.id)?.package_config).toMatchObject({ assignments: [], categories: [] });
  });

  it.each(['settings', 'carryOver'] as const)('does not replace a deliberate policy edit with an older %s list on a recently touched job', async assignmentsSource => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const policy = await seedDeployment(db);
    const assignments = [{ type: 'allUsers', intent: 'available' }] as const;
    policy.deployment_config = { ...deploymentConfig, assignments: [...assignments] };
    const old = await db.jobs.create({
      user_id: 'u1', tenant_id: 't1', winget_id: 'Vendor.App', display_name: 'Vendor App',
      version: '1.0.0', installer_type: 'exe', installer_url: 'https://example.test/vendor.exe',
      package_config: { assignmentsSource, assignments: [], sourceIntuneAppId: 'previous',
        assignmentMigration: { carryOverAssignments: true }, autoUpdateHistoryId: 'older' }, status: 'deployed',
    });
    await db.jobs.update(old.id, { intune_app_id: 'app-1', completed_at: '2025-01-01T00:00:00Z' });
    const result = await triggerSqliteAutoUpdate(db, policy, {
      ...installerResolution().info, currentVersion: '1.0.0', currentIntuneAppId: 'app-1',
    });
    expect((await db.jobs.getById(result.packagingJobId!))?.package_config).toMatchObject({ assignments });
  });

  it.each([true, false, undefined])('preserves the saved assignment migration choice %s', async choice => {
    const { db, runSqliteUpdateCheck } = await load();
    const policy = await seedDeployment(db);
    await db.updatePolicies.upsert({ ...policy, deployment_config: {
      ...deploymentConfig,
      ...(choice === undefined ? {} : { assignmentMigration: {
        carryOverAssignments: choice, removeAssignmentsFromPreviousApp: choice,
      } }),
    } });
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', name: 'Vendor App', latest_version: '1.1.0' }]);
    getLatestInstallerInfoMock.mockResolvedValue(installerResolution());
    expect((await runSqliteUpdateCheck(db)).triggered).toBe(1);
    const [job] = await db.jobs.getByTenantId('t1');
    expect(job.package_config).toMatchObject({ sourceIntuneAppId: 'app-1', autoSupersede: true, supersedenceType: 'update' });
    const config = job.package_config as { assignmentsSource?: string; assignmentMigration?: { carryOverAssignments?: boolean; removeAssignmentsFromPreviousApp?: boolean } };
    expect(job.package_config).toMatchObject({ assignments: [] });
    expect(config.assignmentsSource).toBe(choice ? 'carryOver' : undefined);
    await db.jobs.update(job.id, { status: 'deployed', intune_app_id: 'new-app' });
    vi.stubEnv('DATABASE_MODE', 'sqlite');
    try {
      const { readDeployedApp } = await import('@/lib/db/deployed-app');
      const deployed = await readDeployedApp(null, 'u1', 't1', 'Vendor.App', 'new-app');
      expect(deployed?.package_config).toMatchObject({ assignments: [] });
      if (choice) expect(deployed?.package_config).toHaveProperty('assignmentsSource', 'carryOver');
      else expect(deployed?.package_config).not.toHaveProperty('assignmentsSource');
    } finally { vi.unstubAllEnvs(); }
    expect(config.assignmentMigration?.carryOverAssignments ?? false).toBe(Boolean(choice));
    expect(config.assignmentMigration?.removeAssignmentsFromPreviousApp).toBe(false);
  });

  it('removes a stored detection once the app is no longer behind', async () => {
    const { db, runSqliteUpdateCheck } = await load();
    await seedDeployment(db);
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', name: 'Vendor App', latest_version: '1.1.0' }]);
    getLatestInstallerInfoMock.mockResolvedValue(installerResolution());
    await runSqliteUpdateCheck(db);
    expect(await db.updateCheckResults.list('u1', { includeDismissed: true })).toHaveLength(1);

    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', name: 'Vendor App', latest_version: '1.0.0' }]);
    const summary = await runSqliteUpdateCheck(db);
    expect(summary.available).toBe(0);
    expect(await db.updateCheckResults.list('u1', { includeDismissed: true })).toHaveLength(0);
  });

  it('never cleans another user when scoped to one user', async () => {
    const { db, runSqliteUpdateCheck } = await load();
    await db.updateCheckResults.upsert({
      user_id: 'u2',
      tenant_id: 't2',
      winget_id: 'Other.App',
      intune_app_id: 'other-1',
      display_name: 'Other App',
      current_version: '1.0.0',
      latest_version: '2.0.0',
    });
    await db.updatePolicies.upsert({ user_id: 'u2', tenant_id: 't2', winget_id: 'Other.App', policy_type: 'notify' });
    await seedDeployment(db);
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', name: 'Vendor App', latest_version: '1.0.0' }]);

    await runSqliteUpdateCheck(db, { userId: 'u1' });

    expect(await db.updateCheckResults.list('u2', { includeDismissed: true })).toHaveLength(1);
  });

  it('records nothing when every deployed app is up to date', async () => {
    const { db, runSqliteUpdateCheck } = await load();
    await seedDeployment(db);
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', name: 'Vendor App', latest_version: '1.0.0' }]);

    const summary = await runSqliteUpdateCheck(db);
    expect(summary.available).toBe(0);
    expect(summary.triggered).toBe(0);
    expect(await db.jobs.getByTenantId('t1')).toHaveLength(0);
  });
});

describe('sqlite auto-update trigger safety', () => {
  it.each([
    { wingetId: 'Vendor.Bundle', saved: { reviewedBurnUninstallArguments: ['/injected'] }, legacy: false },
    { wingetId: 'Okta.OktaVerify', saved: {}, legacy: false },
    { wingetId: 'Okta.OktaVerify', saved: {}, legacy: true },
  ])('queues only reviewed Burn arguments for $wingetId (legacy=$legacy)', async ({ wingetId, saved, legacy }) => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const assignments = [{ type: 'allUsers', intent: 'updateOnly' }];
    const config = {
      ...deploymentConfig, installerType: 'burn', assignments,
      updateOnlyCompanion: {
        intuneDisplayName: 'Bundle (Update Only)', assignments,
        currentIntuneAppId: 'previous-companion', uploadHistoryId: 'companion-upload', deployedVersion: '1.0.0',
      },
      ...(!legacy ? { psadtConfig: { ...DEFAULT_PSADT_CONFIG, ...saved } } : {}),
    };
    const policy = await db.updatePolicies.upsert({
      user_id: 'u1', tenant_id: 't1', winget_id: wingetId, policy_type: 'auto_update',
      deployment_config: config, original_upload_history_id: 'u1-history', is_enabled: true,
    });
    const result = await triggerSqliteAutoUpdate(db, policy, {
      ...installerResolution().info, wingetId, installerType: 'burn',
      currentVersion: '1.0.0', currentIntuneAppId: 'app-1',
    });
    expect(result.success).toBe(true);
    expect((await db.updatePolicies.getById(policy.id, 'u1'))?.deployment_config).toEqual(config);
    const jobs = await db.jobs.getByTenantId('t1');
    expect(jobs).toHaveLength(2);
    for (const job of jobs) {
      if (wingetId === 'Okta.OktaVerify') {
        expect(job.package_config).toHaveProperty('psadtConfig.reviewedBurnUninstallArguments', ['/uninstall', '/q']);
      } else {
        expect(job.package_config).not.toHaveProperty('psadtConfig.reviewedBurnUninstallArguments');
      }
    }
  });

  it.each(['standard', 'companion', 'carryOver'])('preserves %s targeting when merging exclusions', async scenario => {
    const group = { type: 'group', groupId: 'EXCLUDED' } as const;
    const excluded = { type: 'exclusionGroup', intent: 'required', groupId: 'excluded' } as const;
    const standard = scenario === 'carryOver' ? [] : scenario === 'standard'
      ? [{ ...group, intent: 'required' }] : [{ type: 'allDevices', intent: 'required' }, excluded];
    const companion = scenario === 'companion'
      ? [{ ...group, intent: 'updateOnly' }] : [{ type: 'allDevices', intent: 'updateOnly' }, excluded];
    const config = {
      assignments: standard,
      assignmentMigration: { carryOverAssignments: true, removeAssignmentsFromPreviousApp: false },
      updateOnlyCompanion: {
        intuneDisplayName: 'App (Update Only)', assignments: companion, currentIntuneAppId: 'old-companion',
        uploadHistoryId: 'companion-upload', deployedVersion: '1.0.0',
      },
    };
    const { db, triggerSqliteAutoUpdate } = await load();
    const policy = await seedDeployment(db);
    policy.deployment_config = { ...deploymentConfig, ...config } as typeof policy.deployment_config;
    const result = await triggerSqliteAutoUpdate(db, policy, {
      ...installerResolution().info, currentVersion: '1.0.0', currentIntuneAppId: 'app-1',
    });
    const jobs = await db.jobs.getByTenantId('t1');
    const main = jobs.find(job => job.id === result.packagingJobId)!;
    const child = jobs.find(job => job.id !== result.packagingJobId)!;
    expect(main.package_config).toMatchObject({ assignments: standard });
    expect(child.package_config).toMatchObject({ assignments: companion });
    if (scenario === 'carryOver') expect(main.package_config).toHaveProperty('assignmentsSource', 'carryOver');
  });

  it.each([
    ['1.0', 'app', 'upload', false],
    ['2.0', 'app', 'upload', true],
    ['3.0', 'app', 'upload', false],
    [' ', 'app', 'upload', false],
    [undefined, 'app', 'upload', false],
    ['2.0', '', 'upload', false],
    ['2.0', 'app', '', false],
  ] as const)('checks deployed companion version %s, app "%s", upload "%s"', (deployedVersion, currentIntuneAppId, uploadHistoryId, expected) => {
    const companion = { intuneDisplayName: 'Updates', assignments: [], currentIntuneAppId, uploadHistoryId, deployedVersion };
    expect(companionAlreadyDeployed(companion as Parameters<typeof companionAlreadyDeployed>[0], '2.0')).toBe(expected);
  });

  describe.each(['callback', 'packager'])('%s standard retry completion', route => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    it.each(['edited', 'deleted', 'disabled', 'concurrent save', 'pending save', 'pending only'])('respects a policy with state %s', async state => {
      vi.stubEnv('DATABASE_MODE', 'sqlite');
      vi.stubEnv('PACKAGER_MODE', 'local');
      vi.stubEnv('PACKAGER_API_KEY', 'fixture');
      vi.stubEnv('CALLBACK_SECRET', 'fixture');
      const { db, triggerSqliteAutoUpdate } = await load();
      vi.spyOn(await import('@/lib/db'), 'getDatabase').mockReturnValue(db);
      vi.spyOn(await import('@/lib/auto-update/parent-dependency-rewire'), 'rewireParentsAfterDeployment').mockResolvedValue(undefined);
      const policy = await seedDeployment(db);
      const info = { ...installerResolution().info, currentVersion: '1.0.0', currentIntuneAppId: 'app-1' };
      const config = {
        ...deploymentConfig, notes: 'Saved notes', description: 'Saved description',
        assignments: [{ type: 'allDevices', intent: 'required' } as const],
        updateOnlyCompanion: {
          intuneDisplayName: 'Updates', assignments: [], currentIntuneAppId: 'second',
          uploadHistoryId: 'second-upload', deployedVersion: info.latestVersion,
        },
      };
      const initial = await db.updatePolicies.upsert({ ...policy, deployment_config: config });
      const { packagingJobId: jobId } = await triggerSqliteAutoUpdate(db, initial, info);
      expect(jobId).toBeTruthy();
      const assignments = [{ type: 'group', groupId: 'g-new', intent: 'required' } as const];
      const categories = [{ id: 'new', displayName: 'New' }];
      const { syncAppSettings } = await import('@/lib/update-policies/sync-app-settings');
      const edit = (intuneAppId: string) => syncAppSettings(null, {
        userId: 'u1', tenantId: 't1', wingetId: info.wingetId, intuneAppId, isCompanion: false, assignments, categories,
      });
      if (state === 'deleted') await db.updatePolicies.delete(policy.id, 'u1');
      if (state === 'disabled') await db.updatePolicies.update(policy.id, 'u1', {
        policy_type: 'ignore', is_enabled: false, deployment_config: { ...config, pendingStandard: true },
      });
      if (state === 'edited') expect(await edit('app-1')).toBe(true);
      if (state === 'pending only') await db.updatePolicies.update(policy.id, 'u1', {
        deployment_config: { pendingStandard: true, updateOnlyCompanion: config.updateOnlyCompanion } as typeof initial.deployment_config,
      });
      if (state === 'concurrent save' || state === 'pending save') {
        if (state === 'pending save') await db.updatePolicies.update(policy.id, 'u1', { deployment_config: { ...config, pendingStandard: true } });
        const update = db.updatePolicies.update.bind(db.updatePolicies);
        vi.spyOn(db.updatePolicies, 'update').mockImplementationOnce(async (...args) => {
          if (state === 'pending save') {
            await update(policy.id, 'u1', {
              deployment_config: { ...config, pendingStandard: true, assignments, categories, assignmentsSource: 'settings',
                updateOnlyCompanion: { ...config.updateOnlyCompanion, categories: [] } },
              updated_at: new Date(Date.now() + 1000).toISOString(),
            });
          } else await edit('new-standard');
          return update(...args);
        });
      }

      const result = { jobId, status: 'deployed', intuneAppId: 'new-standard' };
      if (route === 'callback') {
        vi.spyOn(await import('@/lib/msp/batch-orchestrator'), 'onJobCompleted').mockResolvedValue(undefined);
        vi.spyOn(await import('@/lib/auto-update/cleanup'), 'handleAutoUpdateJobCompletion').mockResolvedValue(undefined);
        const { POST } = await import('@/app/api/package/callback/route');
        await db.jobs.update(jobId!, { status: 'packaging' });
        const body = JSON.stringify({ ...result, runId: '43' });
        const signature = createHmac('sha256', 'fixture').update(body).digest('base64');
        const response = await POST(new NextRequest('http://localhost/api/package/callback', {
          method: 'POST', body, headers: { 'X-Signature': signature },
        }));
        expect(await response.json()).toMatchObject({ success: true });
      } else {
        const { PATCH } = await import('@/app/api/packager/jobs/route');
        await db.jobs.claim(jobId!, 'worker');
        const response = await PATCH(new NextRequest('http://localhost/api/packager/jobs', {
          method: 'PATCH', body: JSON.stringify({ ...result, packagerId: 'worker' }),
          headers: { authorization: 'Bearer fixture' },
        }));
        expect(await response.json()).toMatchObject({ updated: true });
      }

      const saved = await db.updatePolicies.getByKey('u1', 't1', info.wingetId);
      if (state === 'deleted') {
        expect(saved).toBeNull();
        return;
      }
      if (state === 'pending only') {
        expect(saved?.deployment_config?.pendingStandard).toBe(true);
        expect(saved?.original_upload_history_id).toBe(policy.original_upload_history_id);
        return;
      }
      const upload = await db.uploadHistory.getLatest('u1', 't1', info.wingetId, { packagingJobId: jobId });
      expect(upload?.id).toBeTruthy();
      expect(saved?.original_upload_history_id).toBe(upload!.id);
      if (state === 'disabled') {
        expect(saved).toMatchObject({ policy_type: 'ignore', is_enabled: false });
        expect(saved?.deployment_config).toEqual(config);
        return;
      }
      const settings = { assignments, categories, assignmentsSource: 'settings' };
      expect(saved?.deployment_config).toEqual({ ...config, ...settings, updateOnlyCompanion: { ...config.updateOnlyCompanion, categories: [] } });
      const next = await triggerSqliteAutoUpdate(db, saved!, {
        ...info, currentVersion: info.latestVersion, latestVersion: '1.2.0', currentIntuneAppId: 'new-standard',
      }, { skipRateLimits: true });
      expect((await db.jobs.getById(next.packagingJobId!))?.package_config).toMatchObject(settings);
      expect(next.companionPackagingJobId).toBeTruthy();
    });
  });

  async function failedSplit(status = 'failed', standardFailed = false) {
    const { db, triggerSqliteAutoUpdate, runSqliteUpdateCheck } = await load();
    const policy = await seedDeployment(db);
    const info = { ...installerResolution().info, currentVersion: '1.0.0', currentIntuneAppId: 'app-1' };
    const initial = await db.updatePolicies.upsert({ ...policy, deployment_config: {
      ...deploymentConfig, updateOnlyCompanion: {
        intuneDisplayName: 'Updates', assignments: [{ type: 'allUsers', intent: 'updateOnly' }],
        currentIntuneAppId: 'second', uploadHistoryId: 'second-upload', deployedVersion: '1.0.0',
      },
    } });
    const first = await triggerSqliteAutoUpdate(db, initial, info);
    await db.autoUpdateHistory.update(first.historyId!, { triggered_at: '2020-01-01T00:00:00Z' });
    await db.jobs.update(first.packagingJobId!, { status: standardFailed ? 'failed' : 'deployed' });
    if (!standardFailed) await db.uploadHistory.create({
      packaging_job_id: first.packagingJobId, user_id: 'u1', intune_tenant_id: 't1', winget_id: info.wingetId,
      version: info.latestVersion, display_name: info.displayName, intune_app_id: 'new-standard',
      deployed_at: '2030-01-01T00:00:00Z',
    });
    const child = await db.jobs.update(first.companionPackagingJobId!, { status });
    await db.updatePolicies.update(policy.id, 'u1', { last_auto_update_at: null, consecutive_failures: 1 });
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: info.wingetId, latest_version: info.latestVersion }]);
    getLatestInstallerInfoMock.mockResolvedValue(installerResolution());
    return { db, first, child: child!, policy, run: () => runSqliteUpdateCheck(db) };
  }

  it.each(['packaging', 'completed', 'deployed', 'uncertain', 'cancelled'])('respects manual companion status %s', async status => {
    const { db, child, run, policy } = await failedSplit();
    const manual = await db.jobs.create({ ...child, id: crypto.randomUUID(), auto_update_policy_id: null });
    await db.jobs.update(manual.id, {
      status: status === 'uncertain' ? 'failed' : status,
      ...(status === 'uncertain' && { error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED' }),
      ...(status === 'cancelled' && { cancelled_at: new Date().toISOString(), cancelled_by: 'admin' }),
    });
    expect((await run()).triggered).toBe(0);
    expect((await db.updatePolicies.getById(policy.id, 'u1'))?.last_auto_update_at).toBeNull();
  });

  it.each([false, true])('admits one automatic update across global and user scans (split %s)', async split => {
    const db = sqliteDb;
    const policy = await seedDeployment(db);
    if (split) await db.updatePolicies.update(policy.id, 'u1', { deployment_config: {
      ...deploymentConfig, updateOnlyCompanion: {
        intuneDisplayName: 'Updates', assignments: [{ type: 'allUsers', intent: 'updateOnly' }],
        currentIntuneAppId: 'second', uploadHistoryId: 'second-upload', deployedVersion: '1.0.0',
      },
    } });
    const check = async (version: string) => {
      getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: policy.winget_id, latest_version: version }]);
      getLatestInstallerInfoMock.mockResolvedValue({ ok: true, info: { ...installerResolution().info, latestVersion: version } });
      const scans = await Promise.all([runSqliteUpdateCheck(db), runSqliteUpdateCheck(db, { userId: 'u1' })]);
      expect(scans.map(scan => scan.triggered).sort()).toEqual([0, 1]);
      expect(scans.map(scan => scan.errors)).toEqual([0, 0]);
      const jobs = (await db.jobs.getByStatus('queued')).filter(job => job.version === version);
      expect(jobs).toHaveLength(split ? 2 : 1);
      const histories = getDb().prepare('SELECT id, packaging_job_id FROM auto_update_history WHERE to_version = ?').all(version) as { id: string; packaging_job_id: string }[];
      expect(histories).toHaveLength(1);
      const standard = jobs.find(job => job.id === histories[0].packaging_job_id)!;
      expect(standard.package_config).toMatchObject({ autoUpdateHistoryId: histories[0].id });
      if (split) expect(jobs.find(job => job !== standard)?.package_config).toMatchObject({
        updateOnlyCompanion: true, updateOnlyCompanionOf: standard.id,
      });
      return standard;
    };
    const older = await check('1.1.0');
    getDb().exec("UPDATE auto_update_history SET triggered_at = '2020-01-01T00:00:00Z'");
    await check('1.2.0');
    await db.jobs.update(older.id, { status: 'failed' });
    expect(await db.updatePolicies.getById(policy.id, 'u1')).toMatchObject({
      last_auto_update_version: '1.2.0', consecutive_failures: 0,
    });
  });

  it('rechecks active jobs even when the policy revision matches and rate limits are bypassed', async () => {
    const policy = await seedDeployment(sqliteDb);
    const info = { ...installerResolution().info, currentVersion: '1.0.0', currentIntuneAppId: 'app-1' };
    const first = await triggerSqliteAutoUpdate(sqliteDb, policy, info);
    const current = (await sqliteDb.updatePolicies.getById(policy.id, 'u1'))!;
    const retry = () => triggerSqliteAutoUpdate(sqliteDb, current, info, { skipRateLimits: true });
    expect(await retry()).toMatchObject({ skipped: true, code: 'UPDATE_IN_PROGRESS' });
    expect(await sqliteDb.jobs.getByStatus('queued')).toHaveLength(1);
    expect(getDb().prepare('SELECT count(*) FROM auto_update_history').pluck().get()).toBe(1);
    await sqliteDb.jobs.deleteById(first.packagingJobId!);
    expect((await retry()).success).toBe(true);
    expect(await sqliteDb.jobs.getByStatus('queued')).toHaveLength(1);
  });

  it.each(['companion', 'history'])('rolls back the entire pair on a failed %s write', async failure => {
    const { db, run, policy } = await failedSplit('failed', true);
    const before = await db.updatePolicies.getById(policy.id, 'u1');
    const target = failure === 'history' ? 'auto_update_history'
      : "packaging_jobs WHEN json_extract(NEW.package_config, '$.updateOnlyCompanion') = 1";
    getDb().exec(`CREATE TRIGGER reject_insert BEFORE INSERT ON ${target}
      BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`);
    expect(await run()).toMatchObject({ triggered: 0, errors: 1 });
    expect(getDb().prepare('SELECT count(*) FROM packaging_jobs').pluck().get()).toBe(2);
    expect(getDb().prepare('SELECT count(*) FROM auto_update_history').pluck().get()).toBe(1);
    expect(await db.updatePolicies.getById(policy.id, 'u1')).toEqual(before);
    getDb().exec('DROP TRIGGER reject_insert');
    expect((await run()).triggered).toBe(1);
    expect(await db.jobs.getByStatus('queued')).toHaveLength(2);
  });

  it('retries a rolled-back lone attempt and counts it toward the limit of three', async () => {
    const { db, run, policy } = await failedSplit();
    for (const expected of [1, 1, 0]) {
      expect((await run()).triggered).toBe(expected);
      const jobs = await db.jobs.getByStatus('queued');
      expect(jobs).toHaveLength(expected);
      if (!expected) break;
      expect(jobs[0].package_config).toMatchObject({ updateOnlyCompanion: true });
      await db.jobs.deleteById(jobs[0].id);
      await db.updatePolicies.update(policy.id, 'u1', { last_auto_update_at: null });
    }
  });

  it('retries the companion alone after a manual duplicate skip', async () => {
    const { db, child, run } = await failedSplit();
    await db.jobs.create({ ...child, id: crypto.randomUUID(), auto_update_policy_id: null, status: 'duplicate_skipped' });
    expect((await run()).triggered).toBe(1);
    expect(await db.jobs.getByStatus('queued')).toEqual([expect.objectContaining({
      package_config: expect.objectContaining({ updateOnlyCompanion: true }),
    })]);
  });

  it.each(['duplicate_skipped', 'unresolved'])('creates both jobs after a manual %s retry', async status => {
    const { db, child, run } = await failedSplit('failed', true);
    const manual = await db.jobs.create({ ...child, id: crypto.randomUUID(), auto_update_policy_id: null });
    await db.jobs.update(manual.id, status === 'unresolved'
      ? { status: 'failed', error_code: 'WORKFLOW_DISPATCH_UNRECONCILED' } : { status });
    expect((await run()).triggered).toBe(1);
    expect(await db.jobs.getByStatus('queued')).toHaveLength(2);
  });

  it('holds the standard update while a manual retry is active', async () => {
    const { db, child, run, policy } = await failedSplit('failed', true);
    await db.jobs.create({ ...child, id: crypto.randomUUID(), auto_update_policy_id: null, status: 'packaging' });
    expect((await run()).triggered).toBe(0);
    const { triggerSqliteAutoUpdate } = await load();
    const saved = (await db.updatePolicies.getById(policy.id, 'u1'))!;
    expect(await triggerSqliteAutoUpdate(db, saved, {
      ...installerResolution().info, currentVersion: '1.0.0', currentIntuneAppId: 'app-1',
    }, { skipRateLimits: true })).toMatchObject({
      skipped: true, code: 'UPDATE_IN_PROGRESS', skipReason: expect.stringContaining('Check Deployments'),
    });
  });

  it.each([true, false])('creates both jobs after cancellation by an admin (%s)', async byAdmin => {
    const { db, child, run } = await failedSplit('cancelled', true);
    await db.jobs.update(child.id, { cancelled_at: new Date().toISOString(), cancelled_by: byAdmin ? 'admin' : null });
    expect((await run()).triggered).toBe(1);
    expect(await db.jobs.getByStatus('queued')).toHaveLength(2);
  });

  it('retries a system cancellation even with two manual failures', async () => {
    const { db, child, run } = await failedSplit('cancelled');
    await db.jobs.update(child.id, { cancelled_at: new Date().toISOString() });
    for (let i = 0; i < 2; i++) await db.jobs.create({
      ...child, id: crypto.randomUUID(), auto_update_policy_id: null, status: 'failed',
    });
    expect((await run()).triggered).toBe(1);
  });

  it('releases the companion claim and preserves the last retry after an unreadable source', async () => {
    const { db, policy, child, run } = await failedSplit();
    await db.jobs.create({ ...child, id: crypto.randomUUID() });
    const before = await db.updatePolicies.getById(policy.id, 'u1');
    const storage = await import('@/lib/db/stop-tracking');
    const check = vi.spyOn(storage, 'localRemoved').mockImplementationOnce(() => { throw new Error('offline'); });
    try {
      expect((await run()).triggered).toBe(0);
      expect((await db.jobs.getByTenantId('t1')).filter(row => row.status === 'cancelled')).toHaveLength(1);
      expect(await db.updatePolicies.getById(policy.id, 'u1')).toEqual(before);
      expect((await run()).triggered).toBe(1);
    } finally { check.mockRestore(); }
  });

  it('claims a failed companion once across overlapping checks', async () => {
    const { db, first, policy, run } = await failedSplit();
    const results = await Promise.all([run(), runSqliteUpdateCheck(db, { userId: 'u1' })]);
    expect(results[0].triggered + results[1].triggered).toBe(1);
    const jobs = await db.jobs.getByStatus('queued');
    expect(jobs).toHaveLength(1);
    expect(jobs[0].package_config).toMatchObject({ updateOnlyCompanion: true, updateOnlyCompanionOf: first.packagingJobId,
      sourceIntuneAppId: 'second', assignments: [{ type: 'allUsers', intent: 'updateOnly' }] });
    expect(jobs[0].package_config).not.toHaveProperty('autoUpdateHistoryId');
    await db.jobs.update(jobs[0].id, { status: 'failed' });
    expect((await run()).triggered).toBe(0);
    expect(await db.updatePolicies.getById(policy.id, 'u1')).toMatchObject({
      consecutive_failures: 1, is_enabled: true, last_auto_update_version: '1.1.0',
    });
  });

  it('deploys the retry through the packager and keeps the standard upload', async ({ onTestFinished }) => {
    vi.stubEnv('DATABASE_MODE', 'sqlite');
    vi.stubEnv('PACKAGER_MODE', 'local');
    vi.stubEnv('PACKAGER_API_KEY', 'fixture');
    onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
    const { db, policy, run } = await failedSplit();
    vi.spyOn(await import('@/lib/db'), 'getDatabase').mockReturnValue(db);
    vi.spyOn(await import('@/lib/auto-update/parent-dependency-rewire'), 'rewireParentsAfterDeployment').mockResolvedValue(undefined);
    const saved = (await db.updatePolicies.getById(policy.id, 'u1'))!;
    const assignments = [{ type: 'group', groupId: 'edited', intent: 'updateOnly' } as const];
    await db.updatePolicies.update(policy.id, 'u1', { deployment_config: {
      ...saved.deployment_config!, updateOnlyCompanion: { ...saved.deployment_config!.updateOnlyCompanion!, assignments },
    } });
    expect((await run()).triggered).toBe(1);
    const [job] = await db.jobs.getByStatus('queued');
    expect(job.package_config).toMatchObject({ assignments });
    const { PATCH } = await import('@/app/api/packager/jobs/route');
    await db.jobs.claim(job.id, 'worker');
    const response = await PATCH(new NextRequest('http://localhost/api/packager/jobs', {
      method: 'PATCH', headers: { authorization: 'Bearer fixture' },
      body: JSON.stringify({ jobId: job.id, status: 'deployed', intuneAppId: 'updated-child', packagerId: 'worker' }),
    }));
    expect(await response.json()).toMatchObject({ updated: true });
    expect(await db.updatePolicies.getById(policy.id, 'u1')).toMatchObject({
      original_upload_history_id: saved.original_upload_history_id, consecutive_failures: 1,
      deployment_config: { updateOnlyCompanion: { currentIntuneAppId: 'updated-child', deployedVersion: '1.1.0', assignments } },
    });
  });

  it('requires a successful attempt lookup only for split policies', async ({ onTestFinished }) => {
    const { db, policy, run } = await failedSplit();
    const { sqliteDeployedConfig } = await import('@/lib/db/sqlite');
    const read = vi.spyOn(sqliteDeployedConfig, 'companionAttempts').mockImplementation(() => { throw new Error('read failed'); });
    onTestFinished(() => read.mockRestore());
    expect((await run()).errors).toBe(1);
    expect(await db.jobs.getByStatus('queued')).toHaveLength(0);
    await db.updatePolicies.update(policy.id, 'u1', { deployment_config: deploymentConfig });
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: policy.winget_id, latest_version: '1.2.0' }]);
    getLatestInstallerInfoMock.mockResolvedValue({ ok: true, info: { ...installerResolution().info, latestVersion: '1.2.0' } });
    expect((await run()).triggered).toBe(1);
    expect(read).toHaveBeenCalledOnce();
  });

  it('does not insert after a concurrent policy edit', async ({ onTestFinished }) => {
    const { db, policy, run } = await failedSplit();
    const spy = vi.spyOn(db.jobs, 'hasX64OnlyDeployment').mockImplementationOnce(async () => {
      await db.updatePolicies.update(policy.id, 'u1', { is_enabled: false, updated_at: new Date(Date.now() + 1000).toISOString() });
      return false;
    });
    onTestFinished(() => spy.mockRestore());
    expect((await run()).triggered).toBe(0);
    expect(spy).toHaveBeenCalledOnce();
    expect(await db.jobs.getByStatus('queued')).toHaveLength(0);
  });

  it.each(['awaiting_qa', 'blocked_upstream', 'queued', 'packaging', 'uploading', 'completed', 'deployed', 'duplicate_skipped', 'cancelled', 'uncertain'])(
    'holds a failed companion with %s', async status => {
      const { db, child, run } = await failedSplit();
      if (status === 'uncertain') await db.jobs.update(child.id, { error_code: 'WORKFLOW_DISPATCH_UNCONFIRMED' });
      else await db.jobs.create({ ...child, id: crypto.randomUUID(), status });
      expect((await run()).triggered).toBe(0);
    });

  it.each([{ upload_started_at: '2026-01-01' }, { intune_app_id: 'checkpoint' },
    { intune_app_url: 'https://intune.microsoft.com/app' }, { error_details: { intuneResourceState: 'retained_committed_app' } },
  ])('does not replace a failed companion with upload evidence %j', async evidence => {
    const { db, child, run } = await failedSplit();
    await db.jobs.update(child.id, { ...evidence, archived_at: new Date().toISOString() });
    expect((await run()).triggered).toBe(0);
    expect(await db.jobs.getByStatus('queued')).toHaveLength(0);
  });

  it('counts archived companion failures only for the target version', async () => {
    const { db, child, run } = await failedSplit();
    for (let i = 0; i < 2; i++) {
      const job = await db.jobs.create({ ...child, id: crypto.randomUUID() });
      await db.jobs.update(job.id, { archived_at: new Date().toISOString() });
    }
    expect((await run()).triggered).toBe(0);
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: child.winget_id, latest_version: '1.2.0' }]);
    getLatestInstallerInfoMock.mockResolvedValue({ ok: true, info: { ...installerResolution().info, latestVersion: '1.2.0' } });
    expect((await run()).triggered).toBe(1);
    expect(await db.jobs.getByStatus('queued')).toHaveLength(2);
  });

  it.each(['user_id', 'intune_tenant_id', 'winget_id', 'intune_app_id', 'version', 'removed_at'] as const)(
    'holds a split when the latest local companion upload has conflicting %s', async field => {
      const { db, child, policy, run } = await failedSplit('deployed', true);
      await db.jobs.update(child.id, { packager_id: 'worker', intune_app_id: 'replacement',
        completed_at: '2026-01-01T00:00:00Z' });
      await db.uploadHistory.create({ id: 'replacement-upload', packaging_job_id: child.id, user_id: 'u1',
        intune_tenant_id: 't1', winget_id: child.winget_id, version: child.version,
        display_name: 'Updates', intune_app_id: 'replacement' });
      const { getDb } = await import('@/lib/db/sqlite');
      getDb().prepare(`UPDATE upload_history SET ${field} = ? WHERE id = 'replacement-upload'`)
        .run(field === 'removed_at' ? '2026-02-01T00:00:00Z' : 'different');
      expect(await run()).toMatchObject({ triggered: 0, errors: 0 });
      expect(await db.jobs.getByStatus('queued')).toEqual([]);
      expect((await db.updatePolicies.getById(policy.id, 'u1'))?.deployment_config?.updateOnlyCompanion)
        .toMatchObject({ currentIntuneAppId: 'second', deployedVersion: '1.0.0' });
    });

  it.for(['upgrade', 'disabled', 'ahead'])('uses the latest scoped companion without rollback (%s)', async (mode, { onTestFinished }) => {
    vi.stubEnv('DATABASE_MODE', 'sqlite');
    onTestFinished(() => vi.unstubAllEnvs());
    const { db, child, policy, run } = await failedSplit('deployed', true);
    for (const [index, app] of ['first', 'latest'].entries()) {
      const job = index ? await db.jobs.create({ ...child, id: crypto.randomUUID() }) : child;
      await db.jobs.update(job.id, { packager_id: 'worker', intune_app_id: app,
        completed_at: `2027-01-0${index + 1}T00:00:00Z` });
      await db.uploadHistory.create({ id: app + '-history', packaging_job_id: job.id, user_id: 'u1',
        intune_tenant_id: 't1', winget_id: child.winget_id, version: child.version,
        display_name: 'Updates', intune_app_id: app });
    }
    const current = (await db.updatePolicies.getById(policy.id, 'u1'))!.deployment_config!;
    if (mode === 'disabled') await db.updatePolicies.update(policy.id, 'u1', { is_enabled: false });
    if (mode === 'ahead') await db.updatePolicies.update(policy.id, 'u1', { deployment_config: {
      ...current, updateOnlyCompanion: { ...current.updateOnlyCompanion!, deployedVersion: '1.3.0' },
    } });
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: child.winget_id, latest_version: '1.2.0' }]);
    getLatestInstallerInfoMock.mockResolvedValue({ ok: true, info: { ...installerResolution().info, latestVersion: '1.2.0' } });
    expect(await run()).toMatchObject({ triggered: mode === 'upgrade' ? 1 : 0, errors: 0 });
    const saved = await db.updatePolicies.getById(policy.id, 'u1');
    expect(saved?.deployment_config?.updateOnlyCompanion).toMatchObject(mode === 'upgrade'
      ? { currentIntuneAppId: 'latest', uploadHistoryId: 'latest-history', deployedVersion: child.version }
      : { currentIntuneAppId: 'second', deployedVersion: mode === 'ahead' ? '1.3.0' : '1.0.0' });
    if (mode === 'upgrade') expect(await db.jobs.getByStatus('queued')).toContainEqual(expect.objectContaining({
      package_config: expect.objectContaining({ updateOnlyCompanion: true, sourceIntuneAppId: 'latest' }),
    }));
  });

  it.each(['queued', 'deployed'])('handles a %s companion during standard retry', async status => {
    const { db, run } = await failedSplit(status, true);
    expect((await run()).triggered).toBe(status === 'queued' ? 0 : 1);
    const jobs = await db.jobs.getByStatus('queued');
    expect(jobs).toHaveLength(status === 'queued' ? 1 : 2);
  });

  it.each(['failed', 'never deployed'])('queues both jobs when the companion %s', async state => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const policy = await seedDeployment(db);
    const info = { ...installerResolution().info, currentVersion: '1.0.0', currentIntuneAppId: 'app-1' };
    const initial = await db.updatePolicies.upsert({ ...policy, deployment_config: {
      ...deploymentConfig, updateOnlyCompanion: {
        intuneDisplayName: 'Vendor App (Update Only)', assignments: [],
        currentIntuneAppId: state === 'failed' ? 'previous' : '',
        uploadHistoryId: state === 'failed' ? 'previous-upload' : '',
        deployedVersion: state === 'failed' ? '1.0.0' : '',
      },
    } });
    if (state === 'failed') {
      const first = await triggerSqliteAutoUpdate(db, initial, info);
      await db.jobs.update(first.companionPackagingJobId!, { status: 'failed' });
      await db.jobs.update(first.packagingJobId!, { status: 'failed' });
    }
    const saved = (await db.updatePolicies.getById(policy.id, 'u1'))!;
    const result = await triggerSqliteAutoUpdate(db, saved, info, { skipRateLimits: true });
    expect(result.packagingJobId).toBeTruthy();
    expect(result.companionPackagingJobId).toBeTruthy();
  });

  it('retries only the failed standard job after the companion deployed', async ({ onTestFinished }) => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const database = await import('@/lib/db');
    const mode = vi.spyOn(database, 'isSqliteMode').mockReturnValue(true);
    const adapter = vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    onTestFinished(() => { mode.mockRestore(); adapter.mockRestore(); });
    const { ensureUpdatePolicy } = await import('@/lib/update-policies/ensure-policy');
    const { readDeployedApp, readDeploymentPair } = await import('@/lib/db/deployed-app');
    const policy = await seedDeployment(db);
    const info = { ...installerResolution().info, currentVersion: '1.0.0', currentIntuneAppId: 'app-1' };
    const assignments = [{ type: 'allUsers', intent: 'updateOnly' }] as const;
    const standard = { type: 'allDevices', intent: 'required' } as const;
    const companion = {
      intuneDisplayName: 'Vendor App (Update Only)', assignments: [...assignments],
      categories: [{ id: 'updates', displayName: 'Updates' }], allowAvailableUninstall: false,
      currentIntuneAppId: 'previous-companion', uploadHistoryId: 'previous-upload', deployedVersion: '1.0.0',
    };
    const { buildCartItemRequirementRules } = await import('@/lib/requirement-rules');
    const requirementRules = buildCartItemRequirementRules('Vendor App', 'exe', undefined, [...assignments], '1.0.0');
    expect(requirementRules).toHaveLength(1);
    const config = { ...deploymentConfig, assignments: [standard, ...assignments], requirementRules, updateOnlyCompanion: companion };
    const initial = await db.updatePolicies.upsert({ ...policy, deployment_config: config });
    const first = await triggerSqliteAutoUpdate(db, initial, info);
    expect(first.companionPackagingJobId).toBeTruthy();

    async function deploy(id: string, app: string) {
      const job = await db.jobs.update(id, { status: 'deployed', intune_app_id: app });
      const variant = job!.package_config as { separateUpdateOnlyApp?: boolean; updateOnlyCompanion?: boolean };
      await db.uploadHistory.create({
        id: app + '-upload', packaging_job_id: id, user_id: 'u1', intune_tenant_id: 't1', winget_id: info.wingetId,
        version: info.latestVersion, display_name: info.displayName, intune_app_id: app,
      });
      expect(await ensureUpdatePolicy({
        userId: 'u1', tenantId: 't1', wingetId: info.wingetId, deployedVersion: info.latestVersion,
        policyType: null, packagingJobId: id, intuneAppId: app, isAutoUpdate: job!.is_auto_update,
        separateUpdateOnlyApp: variant.separateUpdateOnlyApp, updateOnlyCompanion: variant.updateOnlyCompanion,
      })).toEqual({ status: 'saved' });
    }

    await deploy(first.companionPackagingJobId!, 'second');
    await db.jobs.update(first.packagingJobId!, { status: 'failed' });
    const saved = (await db.updatePolicies.getById(policy.id, 'u1'))!;
    expect(saved.last_auto_update_version).toBeNull();
    expect(saved.deployment_config?.updateOnlyCompanion).toMatchObject({
      ...companion, currentIntuneAppId: 'second', uploadHistoryId: 'second-upload', deployedVersion: info.latestVersion,
    });
    const retry = await triggerSqliteAutoUpdate(db, saved, info, { skipRateLimits: true });
    expect(retry.success).toBe(true);
    expect(await db.jobs.getByTenantId('t1')).toHaveLength(3);
    expect(retry.companionPackagingJobId).toBeUndefined();
    const main = await db.jobs.getById(retry.packagingJobId!);
    expect(main?.package_config).toMatchObject({ separateUpdateOnlyApp: true, assignments: [standard] });
    expect(main?.package_config).not.toHaveProperty('requirementRules');
    await deploy(retry.packagingJobId!, 'new-standard');
    const completed = (await db.updatePolicies.getById(policy.id, 'u1'))!;
    expect(completed.original_upload_history_id).toBe('new-standard-upload');
    expect(completed.deployment_config?.pendingStandard).toBeUndefined();
    expect(completed.deployment_config?.updateOnlyCompanion).toEqual(saved.deployment_config?.updateOnlyCompanion);

    const next = await triggerSqliteAutoUpdate(db, completed, {
      ...info, currentVersion: info.latestVersion, latestVersion: '1.2.0', currentIntuneAppId: 'new-standard',
    }, { skipRateLimits: true });
    expect((await db.jobs.getById(next.companionPackagingJobId!))?.package_config)
      .toMatchObject({ sourceIntuneAppId: 'second', allowAvailableUninstall: false });

    // Cleanup can remove the failed job. The original link cannot prove a new pair.
    await db.jobs.deleteById(first.packagingJobId!);
    for (const app of ['new-standard', 'second']) {
      const selected = await readDeployedApp(null, 'u1', 't1', info.wingetId, app);
      expect(selected).toBeTruthy();
      expect(await readDeploymentPair(null, 'u1', 't1', info.wingetId, selected)).toBeNull();
    }
  });

  it.each(['deployed', 'failed'])('leaves history and counters alone when a companion is %s', async status => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const policy = await seedDeployment(db);
    const assignments = [{ type: 'allUsers', intent: 'updateOnly' }] as const;
    const excluded = { type: 'exclusionGroup', intent: 'required', groupId: 'excluded' } as const;
    policy.deployment_config = {
      ...deploymentConfig,
      assignments: [...assignments, excluded],
      updateOnlyCompanion: {
        intuneDisplayName: 'Vendor App (Update Only)', assignments: [...assignments],
        currentIntuneAppId: 'previous-companion', uploadHistoryId: 'companion-upload', deployedVersion: '1.0.0',
      },
    } as typeof policy.deployment_config;

    const result = await triggerSqliteAutoUpdate(db, policy, {
      ...installerResolution().info, currentVersion: '1.0.0', currentIntuneAppId: 'app-1',
    });
    const jobs = await db.jobs.getByTenantId('t1');
    expect(jobs).toHaveLength(2);
    const standard = jobs.find(job => job.id === result.packagingJobId)!;
    const companion = jobs.find(job => job.id !== result.packagingJobId)!;
    expect(standard.package_config).toMatchObject({ assignments: [excluded] });
    expect(companion).toMatchObject({
      status: standard.status,
      package_config: {
        updateOnlyCompanion: true, updateOnlyCompanionOf: standard.id,
        assignments: [...assignments, excluded], sourceIntuneAppId: 'previous-companion', requirementRules: [expect.anything()],
      },
    });
    expect(companion.package_config).not.toHaveProperty('autoUpdateHistoryId');
    await db.updatePolicies.update(policy.id, 'u1', { consecutive_failures: 1 });
    await db.jobs.update(companion.id, { status });
    expect(await db.updatePolicies.getById(policy.id, 'u1')).toMatchObject({ consecutive_failures: 1 });
    expect((await db.autoUpdateHistory.list('u1', { limit: 10, offset: 0 })).find(row => row.id === result.historyId)).toMatchObject({
      status: 'packaging', packaging_job_id: standard.id,
    });
    await db.jobs.update(standard.id, { status: 'deployed' });
    expect(await db.updatePolicies.getById(policy.id, 'u1')).toMatchObject({ consecutive_failures: 0 });
    expect((await db.autoUpdateHistory.list('u1', { limit: 10, offset: 0 })).find(row => row.id === result.historyId)).toMatchObject({ status: 'completed' });
  });

  it('returns an error when the policy has no prior deployment', async () => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const policy = await seedDeployment(db, false);

    const result = await triggerSqliteAutoUpdate(db, policy, {
      wingetId: 'Vendor.App',
      currentVersion: '1.0.0',
      latestVersion: '1.1.0',
      currentIntuneAppId: 'app-1',
      displayName: 'Vendor App',
      installerUrl: 'https://example.com/app.exe',
      installerSha256: 'ABCDEF',
      installerType: 'exe',
      installCommand: 'app.exe /s',
      uninstallCommand: 'app.exe /x',
      installScope: 'machine',
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/prior manual deployment/i);
  });

  it('skips a policy that hit the failure threshold', async () => {
    const { db, triggerSqliteAutoUpdate } = await load();
    const policy = await seedDeployment(db);
    const broken = { ...policy, consecutive_failures: 3 };

    const result = await triggerSqliteAutoUpdate(db, broken, {
      wingetId: 'Vendor.App',
      currentVersion: '1.0.0',
      latestVersion: '1.1.0',
      currentIntuneAppId: 'app-1',
      displayName: 'Vendor App',
      installerUrl: 'https://example.com/app.exe',
      installerSha256: 'ABCDEF',
      installerType: 'exe',
      installCommand: 'app.exe /s',
      uninstallCommand: 'app.exe /x',
      installScope: 'machine',
    });

    expect(result.success).toBe(false);
    expect(result.skipped).toBe(true);
    expect(await db.jobs.getByTenantId('t1')).toHaveLength(0);
  });
});


it.each(['minor', 'major'] as const)('SQLite scope %s holds before history, jobs or QA work and preserves redeploy scope', async scope => {
  const { db, triggerSqliteAutoUpdate } = await load();
  const original = await seedDeployment(db);
  const policy = await db.updatePolicies.update(original.id, 'u1', { auto_update_scope: scope });
  const redeployed = await db.updatePolicies.upsert({ user_id: 'u1', tenant_id: 't1', winget_id: 'Vendor.App', policy_type: 'auto_update', deployment_config: deploymentConfig });
  expect(redeployed.auto_update_scope).toBe(scope);
  for (const currentVersion of ['1.0.0', 'unknown']) {
    const result = await triggerSqliteAutoUpdate(db, policy!, { ...installerResolution().info, currentVersion, latestVersion: '1.0.1' });
    expect(result).toMatchObject({ skipped: true, code: 'UPDATE_SCOPE_HELD' });
  }
  expect(getDb().prepare('SELECT count(*) FROM packaging_jobs').pluck().get()).toBe(0);
  expect(getDb().prepare('SELECT count(*) FROM auto_update_history').pluck().get()).toBe(0);
  expect(acquireGraphTokenMock).not.toHaveBeenCalled();
});

describe('saved settings on older deployments', () => {
  const identity = { user_id: 'u1', tenant_id: 't1', winget_id: 'Vendor.App' };
  const assignments = [{ type: 'allUsers', intent: 'required' }, { type: 'exclusionGroup', intent: 'required', groupId: 'excluded' }];
  const categories = [{ id: 'new', displayName: 'New' }];
  const previous = [{ id: 'old', displayName: 'Old' }];
  const info = { ...installerResolution().info, currentVersion: '1.0.0', currentIntuneAppId: 'app-1' };
  const completed_at = '2026-12-20T10:00:00Z';
  const updated_at = '2026-12-20T10:10:00Z';

  afterEach(() => vi.unstubAllEnvs());

  async function fixture(config = {}, raw = {}, changes = {}, history = {}) {
    vi.stubEnv('DATABASE_MODE', 'sqlite');
    const { db, triggerSqliteAutoUpdate } = await load();
    async function deploy(id: string, app: string, package_config: Record<string, unknown>, patch = {}, upload = {}) {
      const job = await db.jobs.create({ ...identity, version: '1', display_name: 'App', installer_type: 'exe',
        installer_url: 'https://example.test/a.exe', package_config });
      await db.jobs.update(job.id, { status: 'deployed', completed_at, updated_at, intune_app_id: app, ...patch });
      await db.uploadHistory.create({ id, packaging_job_id: job.id, user_id: 'u1', intune_tenant_id: 't1',
        winget_id: 'Vendor.App', version: '1', display_name: 'App', intune_app_id: app, ...upload });
      return job.id;
    }
    await deploy('upload', 'app-1', raw, changes, history);
    const policy = await db.updatePolicies.upsert({ ...identity, policy_type: 'auto_update', is_enabled: true,
      original_upload_history_id: 'upload', deployment_config: { ...deploymentConfig, ...config } });
    const read = async () => (await db.updatePolicies.getById(policy.id, 'u1'))!;
    const run = async () => triggerSqliteAutoUpdate(db, await read(), info, { skipRateLimits: true });
    const next = async () => {
      const result = await run();
      expect(result.success).toBe(true);
      return (await db.jobs.getById(result.packagingJobId!))!.package_config;
    };
    return { db, deploy, policy, run, next, read };
  }

  it.each(['', 'saving:1900000000000:'])('defers settings repair behind a manual checkpoint with prefix "%s"', async prefix => {
    const { db, policy, run, next, read } = await fixture({}, { assignments });
    const pending = await db.jobs.create({ ...identity, version: '2', display_name: 'App', installer_type: 'exe',
      installer_url: 'https://example.test/a.exe', package_config: { updatePolicy: 'ignore' } });
    await db.jobs.update(pending.id, { status: 'deployed', intune_app_id: 'new-app' });
    await db.jobs.update(pending.id, { package_config: { updatePolicy: 'ignore',
      pendingPackagerPolicy: prefix + policy.id + ':' + policy.updated_at } });
    expect(await run()).toMatchObject({ skipped: true, code: 'SAVED_SETTINGS_UNVERIFIED' });
    expect(await read()).toEqual(policy);
    expect(await db.jobs.getByTenantId('t1')).toHaveLength(2);
    // A settings save supersedes the pending choice and allows recovery.
    await db.updatePolicies.update(policy.id, 'u1', { updated_at: '2026-12-28T12:00:00Z' });
    expect(await next()).toMatchObject({ assignments, assignmentsSource: 'settings' });
  });

  it('uses the post-heartbeat edit immediately, removes legacy groups and writes only once', async () => {
    const { read, next } = await fixture({ assignedGroups: [{ groupId: 'old' }] }, { assignments },
      { packager_heartbeat_at: '2026-12-20T10:07:59Z' });
    expect(await next()).toMatchObject({ assignments, assignmentsSource: 'settings' });
    const saved = await read();
    expect(saved.deployment_config).not.toHaveProperty('assignedGroups');
    const { sqliteDeployedConfig } = await import('@/lib/db/sqlite');
    const write = vi.spyOn(sqliteDeployedConfig, 'savePolicySettings');
    const { repairSavedSettings } = await import('../repair-saved-settings');
    expect(await repairSavedSettings(null, saved, 'app-1')).toBe(true);
    expect(write).not.toHaveBeenCalled();
  });

  it('keeps an explicit clear even when the policy used to migrate assignments', async () => {
    const { next } = await fixture({ assignments, assignmentMigration: { carryOverAssignments: true } }, { assignments: [] });
    expect(await next()).toMatchObject({ assignments: [], assignmentsSource: 'settings' });
  });

  it('documents the accepted risk: an unrelated later job save wins over a direct policy PATCH', async () => {
    const { next } = await fixture({ categories: previous }, { categories, allowAvailableUninstall: true });
    expect(await next()).toMatchObject({ categories });
  });

  const companion = { currentIntuneAppId: 'second', uploadHistoryId: 'other', deployedVersion: '1',
    intuneDisplayName: 'App (Update Only)', assignments };
  it('preserves inherited companion categories and marked standard assignments', async () => {
    const { next, read } = await fixture({ assignmentsSource: 'settings', assignments, categories: previous,
      updateOnlyCompanion: companion }, { assignments: [], categories: [] });
    expect(await next()).toMatchObject({ assignments, categories: [] });
    expect((await read()).deployment_config?.updateOnlyCompanion?.categories).toEqual(previous);
  });

  it.each([{ assignments: [] }, { categories: [] }, { assignments: [{ type: 'allUsers', intent: 'updateOnly' }] }])(
    'repairs the companion independently %j', async patch => {
      const { db, deploy, run, read } = await fixture({ updateOnlyCompanion: { ...companion, categories } });
      await deploy('other', 'second', { updateOnlyCompanion: true, ...patch });
      const result = await run();
      expect((await db.jobs.getById(result.companionPackagingJobId!))?.package_config)
        .toMatchObject({ assignments, categories, ...patch });
      const saved = (await read()).deployment_config!;
      expect(saved.assignmentsSource).toBeUndefined();
      if (patch.assignments?.length) expect(saved.updateOnlyCompanion?.requirementRules).toHaveLength(1);
    });

  it.each([
    { completed_at: '2026-12-27T11:42:00Z', updated_at: '2026-12-28T12:00:00Z' },
    { completed_at: '2026-12-27T11:43:00Z', updated_at: '2026-12-28T12:00:00Z' },
    { completed_at: null }, { completed_at: 'invalid' }, { updated_at: 'invalid' },
    { updated_at: completed_at }, { updated_at: '2026-12-20T10:02:00Z' },
    { packager_heartbeat_at: updated_at }, { packager_heartbeat_at: 'invalid' },
    { archived_at: updated_at }, { status: 'failed' }, { user_id: 'other' }, { tenant_id: 'other' },
    { winget_id: 'Other.App' }, { intune_app_id: 'other' },
  ])('does not trust a job with %j', async changes => {
    const { next, policy, read } = await fixture({ assignments, categories }, { assignments: [], categories: [] }, changes);
    expect(await next()).toMatchObject({ assignments, categories });
    expect((await read()).deployment_config).toEqual(policy.deployment_config);
  });

  it.each([{ user_id: 'other' }, { intune_tenant_id: 'other' }, { winget_id: 'Other.App' }, { intune_app_id: 'other' }])(
    'requires a matching upload %j', async history => {
      const { next } = await fixture({ categories }, { categories: [] }, {}, history);
      expect(await next()).toMatchObject({ categories });
    });

  it('skips a superseded source', async () => {
    const { deploy, next } = await fixture({ categories }, { categories: [] });
    await deploy('newer', 'app-1', { categories: [] }, { completed_at: '2026-12-20T10:01:00Z' });
    expect(await next()).toMatchObject({ categories });
  });

  it.each([
    { assignments: [], sourceIntuneAppId: 'old', carryOverAssignments: true },
    { assignments: [], assignmentsSource: 'settings' },
    { assignments: 'invalid' },
    { assignments: assignments.map(a => ({ ...a, autoUpdateSupersededApps: false })), categories: [{ ...categories[0], extra: true }] },
    { assignments: [], categories: [], relationships: [{ relationshipType: 'dependency' }] },
  ])('leaves protected or equivalent lists alone %j', async raw => {
    const { next, read, policy } = await fixture({ assignments, categories }, raw, { is_auto_update: true });
    expect(await next()).toMatchObject({ assignments, categories });
    expect((await read()).deployment_config).toEqual(policy.deployment_config);
  });

  it('logs only the fixed skip code when saved settings cannot be verified', async () => {
    const { db } = await fixture({}, { assignments });
    const { runSqliteUpdateCheck } = await import('../sqlite');
    const { sqliteDeployedConfig } = await import('@/lib/db/sqlite');
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', latest_version: '1.1.0' }]);
    getLatestInstallerInfoMock.mockResolvedValue(installerResolution());
    const write = vi.spyOn(sqliteDeployedConfig, 'savePolicySettings').mockReturnValueOnce(false);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await runSqliteUpdateCheck(db)).skipped).toBe(1);
      expect(warn.mock.calls).toEqual([['[auto-update] Skipped update (SAVED_SETTINGS_UNVERIFIED)']]);
    } finally {
      warn.mockRestore();
      write.mockRestore();
    }
  });

  it('skips a stale policy and retries without failures or duplicate jobs', async () => {
    const { db, policy, next } = await fixture({}, { assignments });
    await db.updatePolicies.update(policy.id, 'u1', { updated_at: '2026-12-28T12:00:00Z' });
    const { triggerSqliteAutoUpdate } = await import('../sqlite');
    expect(await triggerSqliteAutoUpdate(db, policy, info)).toMatchObject({
      skipped: true, code: 'SAVED_SETTINGS_UNVERIFIED',
      skipReason: 'Saved app settings could not be verified. No update was started. Try again shortly.',
    });
    expect(await db.jobs.getByTenantId('t1')).toHaveLength(1);
    expect(await next()).toMatchObject({ assignments });
    expect(await db.jobs.getByTenantId('t1')).toHaveLength(2);
    expect((await db.updatePolicies.getById(policy.id, 'u1'))?.consecutive_failures).toBe(0);
  });
});

describe('SQLite update history across scheduled checks', () => {
  it('pauses updates after three consecutive queued jobs fail', async () => {
    const { db, runSqliteUpdateCheck } = await load();
    const policy = await seedDeployment(db);
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', latest_version: '1.1.0' }]);
    getLatestInstallerInfoMock.mockResolvedValue(installerResolution());
    const outcomes = [];
    const start = Date.now();
    try {
      for (let day = 0; day < 3; day++) {
        vi.setSystemTime(new Date(start + day * 86_400_000));
        expect((await runSqliteUpdateCheck(db)).triggered).toBe(1);
        const job = (await db.jobs.getByTenantId('t1')).find(row => row.status === 'queued');
        expect(job).toBeDefined();
        await db.jobs.update(job!.id, {
          status: 'failed', error_message: 'Synthetic packaging failure', completed_at: new Date().toISOString(),
        });
        const saved = await db.updatePolicies.getById(policy.id, 'u1');
        outcomes.push([saved?.consecutive_failures, saved?.is_enabled]);
      }
      expect(outcomes).toEqual([[1, true], [2, true], [3, false]]);
      vi.setSystemTime(new Date(start + 3 * 86_400_000));
      expect((await runSqliteUpdateCheck(db)).triggered).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reoffer a replacement already at the current version', async () => {
    const { db, runSqliteUpdateCheck } = await load();
    const policy = await seedDeployment(db);
    await db.updatePolicies.update(policy.id, 'u1', { policy_type: 'notify' });
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', latest_version: '1.1.0' }]);
    const { getDb } = await import('@/lib/db/sqlite');
    getDb().prepare("UPDATE upload_history SET deployed_at = '2024-01-01' WHERE id = 'u1-history'").run();
    await db.uploadHistory.create({
      id: 'newer', user_id: 'u1', winget_id: 'Vendor.App', version: '1.1.0',
      display_name: 'Vendor App', intune_app_id: 'app-2', intune_tenant_id: 't1',
    });

    expect((await runSqliteUpdateCheck(db)).available).toBe(0);
    expect(await db.updateCheckResults.list('u1', {})).toHaveLength(0);
  });

  it('keeps separately named deployments and selects the highest version per name', async () => {
    const { db, runSqliteUpdateCheck } = await load();
    const policy = await seedDeployment(db);
    await db.updatePolicies.update(policy.id, 'u1', { policy_type: 'notify' });
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', latest_version: '1.2.0' }]);
    for (const [id, name, version] of [['current', 'Vendor App', '1.1.0'],
      ['pilot', 'Pilot', '1.0.0'], ['late-old', 'Vendor App', '0.9.0']]) {
      await db.uploadHistory.create({ id, user_id: 'u1', winget_id: 'Vendor.App', version,
        display_name: name, intune_app_id: id, intune_tenant_id: 't1' });
    }
    expect((await runSqliteUpdateCheck(db)).available).toBe(2);
    expect((await db.updateCheckResults.list('u1', {})).map(row => row.intune_app_id).sort())
      .toEqual(['current', 'pilot']);
  });

  it.for([false, true])('only retries the standard app after an interrupted companion write (edited = %s)', async (edited, { onTestFinished }) => {
    vi.stubEnv('DATABASE_MODE', 'sqlite');
    vi.stubEnv('PACKAGER_MODE', 'local');
    vi.stubEnv('PACKAGER_API_KEY', 'fixture');
    onTestFinished(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
    const { db, runSqliteUpdateCheck } = await load();
    vi.spyOn(await import('@/lib/db'), 'getDatabase').mockReturnValue(db);
    vi.spyOn(await import('@/lib/auto-update/parent-dependency-rewire'), 'rewireParentsAfterDeployment').mockResolvedValue(undefined);
    const policy = await seedDeployment(db);
    await db.updatePolicies.update(policy.id, 'u1', { deployment_config: {
      ...deploymentConfig, updateOnlyCompanion: {
        intuneDisplayName: 'Updates', assignments: [{ type: 'allUsers', intent: 'updateOnly' }],
        currentIntuneAppId: 'old', uploadHistoryId: 'old-upload', deployedVersion: '1.0.0',
      },
    } });
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', latest_version: '1.1.0' }]);
    getLatestInstallerInfoMock.mockResolvedValue(installerResolution());
    expect(await runSqliteUpdateCheck(db)).toMatchObject({ triggered: 1 });
    const jobs = await db.jobs.getByStatus('queued');
    expect(jobs).toHaveLength(2);
    const child = jobs.find(job => (job.package_config as { updateOnlyCompanion?: boolean }).updateOnlyCompanion)!;
    const standard = jobs.find(job => job.id !== child.id)!;
    for (const job of jobs) await db.jobs.claim(job.id, 'worker');
    const { GET, PATCH } = await import('@/app/api/packager/jobs/route');
    const url = 'http://localhost/api/packager/jobs';
    const headers = { authorization: 'Bearer fixture' };
    const report = (jobId: string, result: object) => PATCH(new NextRequest(url, {
      method: 'PATCH', headers, body: JSON.stringify({ jobId, packagerId: 'worker', ...result }),
    }));
    vi.spyOn(db.uploadHistory, 'create').mockRejectedValueOnce(new Error('interrupted'));
    expect((await report(child.id, { status: 'deployed', intuneAppId: 'new-child' })).status).toBe(500);
    const choices = { intuneDisplayName: 'Edited updates',
      assignments: [{ type: 'group', groupId: 'edited', intent: 'updateOnly' } as const] };
    if (edited) {
      const current = (await db.updatePolicies.getById(policy.id, 'u1'))!.deployment_config!;
      await db.updatePolicies.update(policy.id, 'u1', {
        updated_at: '2099-01-01T00:00:00.000Z',
        deployment_config: { ...current, updateOnlyCompanion: { ...current.updateOnlyCompanion!, ...choices } },
      });
    }
    expect((await report(standard.id, { status: 'failed', error: 'Packaging failed' })).status).toBe(200);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 24 * 60 * 60 * 1000 });
    // The scheduler can wake up before the worker that repairs the companion.
    expect.soft(await runSqliteUpdateCheck(db)).toMatchObject({ triggered: 0 });
    for (let i = 0; i < 2; i++) expect((await GET(new NextRequest(url, { headers }))).status).toBe(200);
    expect(await db.updatePolicies.getById(policy.id, 'u1')).toMatchObject({
      consecutive_failures: 1, last_auto_update_version: null,
      deployment_config: { updateOnlyCompanion: edited ? { ...choices, currentIntuneAppId: 'old' } :
        { currentIntuneAppId: 'new-child', deployedVersion: '1.1.0', uploadHistoryId: child.id } },
    });
    expect(await runSqliteUpdateCheck(db)).toMatchObject({ triggered: 1 });
    expect(await db.updatePolicies.getById(policy.id, 'u1')).toMatchObject({
      consecutive_failures: 1,
      deployment_config: { updateOnlyCompanion: { ...(edited ? choices : {}), currentIntuneAppId: 'new-child',
        uploadHistoryId: child.id, deployedVersion: '1.1.0' } },
    });
    expect(await db.uploadHistory.listAll()).toHaveLength(2);
    expect(await db.jobs.getByStatus('queued')).toMatchObject([{
      version: '1.1.0', package_config: { sourceIntuneAppId: 'app-1', separateUpdateOnlyApp: true },
    }]);
  });

  it.for([false, true])('recovers missing automatic history and schedules from that app (third timeout = %s)',
    async (timedOut, { onTestFinished }) => {
    vi.stubEnv('DATABASE_MODE', 'sqlite');
    vi.stubEnv('PACKAGER_MODE', 'local');
    vi.stubEnv('PACKAGER_API_KEY', 'fixture');
    onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
    const { db, runSqliteUpdateCheck } = await load();
    vi.spyOn(await import('@/lib/db'), 'getDatabase').mockReturnValue(db);
    vi.spyOn(await import('@/lib/auto-update/parent-dependency-rewire'), 'rewireParentsAfterDeployment').mockResolvedValue(undefined);
    const policy = await seedDeployment(db);
    if (timedOut) await db.updatePolicies.update(policy.id, 'u1', { consecutive_failures: 2 });
    const { GET, PATCH } = await import('@/app/api/packager/jobs/route');
    const run = (version: string) => {
      const release = installerResolution();
      release.info.latestVersion = version;
      getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', latest_version: version }]);
      getLatestInstallerInfoMock.mockResolvedValue(release);
      return runSqliteUpdateCheck(db);
    };
    expect(await run('1.1.0')).toMatchObject({ triggered: 1 });
    const [job] = await db.jobs.getByStatus('queued');
    await db.jobs.claim(job.id, 'worker');
    if (timedOut) {
      const { staleJobFailurePatch } = await import('@/lib/stale-jobs');
      await db.jobs.update(job.id, staleJobFailurePatch(job, new Date().toISOString(), true));
      expect(await db.updatePolicies.getById(policy.id, 'u1')).toMatchObject({ consecutive_failures: 3, is_enabled: false });
    }
    vi.spyOn(db.uploadHistory, 'create').mockRejectedValueOnce(new Error('interrupted'));
    const url = 'http://localhost/api/packager/jobs';
    const headers = { authorization: 'Bearer fixture' };
    const result = await PATCH(new NextRequest(url, {
      method: 'PATCH', headers,
      body: JSON.stringify({ jobId: job.id, status: 'deployed', intuneAppId: 'replacement', packagerId: 'worker' }),
    }));
    expect(result.status).toBe(500);
    expect(await db.uploadHistory.hasForJob(job.id)).toBe(false);
    const saved = await db.updatePolicies.getById(policy.id, 'u1');
    expect(saved).toMatchObject({ consecutive_failures: 0, is_enabled: true, last_auto_update_version: '1.1.0' });
    for (let i = 0; i < 2; i++) expect((await GET(new NextRequest(url, { headers }))).status).toBe(200);
    expect(await db.uploadHistory.listAll()).toHaveLength(2);
    expect(await db.updatePolicies.getById(policy.id, 'u1')).toEqual(saved);
    expect((await db.jobs.getById(job.id))?.package_config).not.toHaveProperty('pendingPackagerPolicy');
    // The following catalog poll is after this attempt's cooldown.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 24 * 60 * 60 * 1000 });
    onTestFinished(() => vi.useRealTimers());
    expect(await run('1.2.0')).toMatchObject({ triggered: 1 });
    expect(await db.jobs.getByStatus('queued')).toMatchObject([{
      version: '1.2.0', package_config: { sourceIntuneAppId: 'replacement' },
    }]);
  });

  it('skips an out-of-order older object and schedules the next release from its replacement', async () => {
    const { db, runSqliteUpdateCheck } = await load();
    await seedDeployment(db);
    await db.uploadHistory.create({ id: 'replacement', user_id: 'u1', winget_id: 'Vendor.App', version: '1.1.0',
      display_name: 'Vendor App', intune_app_id: 'replacement', intune_tenant_id: 't1' });
    const { getDb } = await import('@/lib/db/sqlite');
    getDb().prepare("UPDATE upload_history SET deployed_at = '2024-01-01' WHERE id = 'replacement'").run();
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', latest_version: '1.1.0' }]);
    getLatestInstallerInfoMock.mockResolvedValue(installerResolution());
    expect(await runSqliteUpdateCheck(db)).toMatchObject({ available: 0, triggered: 0 });
    expect(await db.jobs.getByTenantId('t1')).toEqual([]);

    const resolution = installerResolution();
    resolution.info.latestVersion = '1.2.0';
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', latest_version: '1.2.0' }]);
    getLatestInstallerInfoMock.mockResolvedValue(resolution);
    expect(await runSqliteUpdateCheck(db)).toMatchObject({ available: 1, triggered: 1 });
    const jobs = await db.jobs.getByTenantId('t1');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ version: '1.2.0', package_config: { sourceIntuneAppId: 'replacement' } });
  });

  it('keeps pending results when a later catalog batch is unavailable', async () => {
    const { db, runSqliteUpdateCheck } = await load();
    const policy = await seedDeployment(db);
    await db.updatePolicies.update(policy.id, 'u1', { policy_type: 'notify' });
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', latest_version: '1.1.0' }]);
    expect((await runSqliteUpdateCheck(db)).available).toBe(1);
    const { getDb } = await import('@/lib/db/sqlite');
    getDb().exec(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 40)
      INSERT INTO upload_history (id, user_id, winget_id, version, display_name, intune_app_id, intune_tenant_id, deployed_at)
      SELECT 'other-' || i, 'u1', 'Example.' || i, '1', 'Other', 'different-' || i, 't1', '2099-01-01' FROM n
    `);
    getAppsByWingetIdsMock.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('Unavailable'));
    expect((await runSqliteUpdateCheck(db)).catalogErrors).toHaveLength(1);
    expect(await db.updateCheckResults.list('u1', {})).toMatchObject([{ intune_app_id: 'app-1' }]);
  });

  it('preserves an outstanding update after unrelated uploads', async () => {
    const { db, runSqliteUpdateCheck } = await load();
    const policy = await seedDeployment(db);
    await db.updatePolicies.update(policy.id, 'u1', { policy_type: 'notify' });
    getAppsByWingetIdsMock.mockResolvedValue([{ winget_id: 'Vendor.App', latest_version: '1.1.0' }]);
    expect((await runSqliteUpdateCheck(db, { userId: 'u1' })).available).toBe(1);
    const { getDb } = await import('@/lib/db/sqlite');
    getDb().exec(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 2001)
      INSERT INTO upload_history (id, user_id, winget_id, version, display_name, intune_app_id, intune_tenant_id, deployed_at)
      SELECT 'other-' || i, 'u2', 'Example.Other', '1', 'Other', 'different-' || i, 't2', '2099-01-01' FROM n
    `);

    await runSqliteUpdateCheck(db, { userId: 'u1' });

    expect(await db.updateCheckResults.list('u1', {})).toMatchObject([{ intune_app_id: 'app-1' }]);
  });
});
