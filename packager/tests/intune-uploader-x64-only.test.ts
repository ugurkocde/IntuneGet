import { describe, expect, it, vi } from 'vitest';
import type { PackagerConfig } from '../src/config';
import { IntuneUploader, extractX64Only } from '../src/intune-uploader';
import type { PackagingJob } from '../src/job-poller';

type GraphMock = { post: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn>; patch: ReturnType<typeof vi.fn> };
type TestableUploader = {
  createWin32App(graphClient: GraphMock, job: PackagingJob, packageFileName: string): Promise<{ id: string }>;
};

const config: PackagerConfig = {
  packagerId: 'test-packager',
  mode: 'api',
  supabase: { url: '', serviceRoleKey: '' },
  api: { url: 'https://example.com', key: 'test-key' },
  azure: { clientId: '00000000-0000-0000-0000-000000000000', useManagedIdentity: false },
  polling: { interval: 5000, staleJobTimeout: 300000 },
  paths: { work: 'work', tools: 'tools' },
};

const packagingJob = (overrides: Partial<PackagingJob> = {}): PackagingJob => ({
  id: 'job-1', user_id: 'user-1', user_email: 'qa@example.com', tenant_id: 'tenant-1', winget_id: 'Contoso.Example',
  version: '1.2.3', display_name: 'Contoso Example', publisher: 'Contoso', architecture: 'x64', installer_type: 'exe',
  installer_url: 'https://example.com/setup.exe', installer_sha256: 'A'.repeat(64), install_command: '', uninstall_command: '',
  install_scope: 'machine', detection_rules: [], package_config: {}, status: 'queued', progress_percent: 0,
  created_at: '2026-08-13T00:00:00.000Z', ...overrides,
});

async function createBody(job: PackagingJob) {
  const graph: GraphMock = { post: vi.fn().mockResolvedValue({ id: 'app-1' }), get: vi.fn(), patch: vi.fn() };
  await (new IntuneUploader(config) as unknown as TestableUploader).createWin32App(graph, job, 'Invoke-AppDeployToolkit.intunewin');
  return graph.post.mock.calls[0][1] as Record<string, unknown>;
}

describe('self-hosted packager x64Only (#2164)', () => {
  it('reads only an explicit boolean true on an x64 job', () => {
    expect(extractX64Only({ x64Only: true }, 'x64')).toBe(true);
    expect(extractX64Only({ x64Only: true }, 'X64')).toBe(true);
    expect(extractX64Only({ x64Only: true }, 'arm64')).toBe(false);
    expect(extractX64Only({ x64Only: 'true' }, 'x64')).toBe(false);
    expect(extractX64Only({ x64Only: false }, 'x64')).toBe(false);
    expect(extractX64Only({}, 'x64')).toBe(false);
    expect(extractX64Only(null, 'x64')).toBe(false);
  });

  it('sends applicable none and allowed x64 when it is on', async () => {
    const body = await createBody(packagingJob({ package_config: { x64Only: true } }));
    expect(body.applicableArchitectures).toBe('none');
    expect(body.allowedArchitectures).toBe('x64');
  });

  it('keeps the legacy x64 body when it is off or absent', async () => {
    for (const package_config of [{}, { x64Only: false }]) {
      const body = await createBody(packagingJob({ package_config }));
      expect(body.applicableArchitectures).toBe('x64');
      expect(body).not.toHaveProperty('allowedArchitectures');
    }
  });

  it.each([null, '', undefined])('treats a stored architecture of %j as x64, like the base mapping', async (architecture) => {
    const body = await createBody(packagingJob({
      architecture: architecture as unknown as string, package_config: { sourceType: 'custom', x64Only: true },
    }));
    expect(body.applicableArchitectures).toBe('none');
    expect(body.allowedArchitectures).toBe('x64');
  });

  it('ignores it for a non x64 job', async () => {
    const body = await createBody(packagingJob({ architecture: 'arm64', package_config: { x64Only: true } }));
    expect(body.applicableArchitectures).toBe('arm64');
    expect(body).not.toHaveProperty('allowedArchitectures');
  });
});
