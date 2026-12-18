import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The same-app x64-only opt-in check (#2164) must still see an opt-in whose job
// was archived by a dismissal, because Intune keeps the restriction.
let tempDir: string;

beforeEach(() => {
  vi.resetModules();
  tempDir = mkdtempSync(join(tmpdir(), 'intuneget-x64-deployment-'));
  vi.stubEnv('DATABASE_MODE', 'sqlite');
  vi.stubEnv('DATABASE_PATH', join(tempDir, 'app.db'));
});

afterEach(async () => {
  const { closeSqliteDb } = await import('@/lib/db/sqlite');
  closeSqliteDb();
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('sqlite hasX64OnlyDeployment', () => {
  const create = async (id: string, status: string, packageConfig: Record<string, unknown>, intuneAppId = 'app-1', tenantId = 'tenant-1') => {
    const { sqliteDb: db } = await import('@/lib/db/sqlite');
    await db.jobs.create({
      id, user_id: 'user-1', tenant_id: tenantId, winget_id: 'Contoso.App', version: '1.0.0', display_name: 'Contoso App',
      architecture: 'x64', installer_type: 'exe', installer_url: 'https://example.test/setup.exe',
      package_config: packageConfig as never, status,
    });
    await db.jobs.update(id, { intune_app_id: intuneAppId });
    return db;
  };

  it('counts an archived successful opt-in job', async () => {
    const db = await create('job-1', 'deployed', { x64Only: true });
    expect(await db.jobs.hasX64OnlyDeployment('tenant-1', 'app-1')).toBe(true);
    await db.jobs.deleteById('job-1');
    expect((await db.jobs.getById('job-1'))?.archived_at).toBeTruthy();
    expect(await db.jobs.hasX64OnlyDeployment('tenant-1', 'app-1')).toBe(true);
  });

  it.each([
    ['an unsuccessful job', 'failed', { x64Only: true }, 'app-1', 'tenant-1'],
    ['a job without the opt-in', 'deployed', { architecture: 'x64' }, 'app-1', 'tenant-1'],
    ['a job with the opt-in off', 'deployed', { x64Only: false }, 'app-1', 'tenant-1'],
    ['another Intune app', 'deployed', { x64Only: true }, 'app-2', 'tenant-1'],
    ['another tenant', 'deployed', { x64Only: true }, 'app-1', 'tenant-2'],
  ])('does not count %s', async (_label, status, packageConfig, intuneAppId, tenantId) => {
    const db = await create('job-1', status, packageConfig, intuneAppId, tenantId);
    expect(await db.jobs.hasX64OnlyDeployment('tenant-1', 'app-1')).toBe(false);
  });
});
