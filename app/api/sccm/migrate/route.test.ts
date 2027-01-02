import { expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from './route';

const catalog = vi.hoisted(() => ({ getVersionInstallerInfo: vi.fn() }));
vi.mock('@/lib/catalog', () => ({ getCatalogSource: () => catalog }));
vi.mock('@/lib/auth/parse-token', () => ({ getAuthFromRequest: () => ({ tenantId: 'tenant', directoryRoles: ['62e90394-69f5-4237-9190-012177145e10'] }) }));
vi.mock('@/lib/supabase', () => ({ createServerClient: () => ({
  from: () => ({
    select() { return this; }, eq() { return this; },
    single: () => ({ data: { id: 'migration' } }), in: () => ({ data: [{ id: 'app' }] }),
  }),
}) }));
vi.mock('@/lib/migration/migration-orchestrator', () => ({
  prepareMigrations: async (_apps: unknown, _options: unknown, _lookup: unknown, select: (pkg: object) => Promise<unknown>) =>
    [{ preview: { warnings: [], installer: await select({ id: 'Unity.UnityHub', version: '4.0.4' }) } }],
  calculateMigrationStats: () => ({}),
}));

it.each(['both', 'stub', 'flattened'])('selects only the native Unity installer for SCCM: %s', async kind => {
  const stub = { Architecture: 'x64', InstallerType: 'nullsoft',
    InstallerUrl: 'https://example.test/UnityHubSetup-4.0.4-x64-msix-converter.exe', InstallerSha256: 'A'.repeat(64) };
  const msix = { architecture: 'x64', type: 'msix', packageFamilyName: 'UnityTechnologies.UnityHub_2vrhnee42bhxm', url: 'https://example.test/hub.msix', sha256: 'B'.repeat(64) };
  catalog.getVersionInstallerInfo.mockResolvedValue({
    installers: kind === 'both' ? [stub, msix] : kind === 'stub' ? [stub] : [],
    installer_url: stub.InstallerUrl, installer_sha256: stub.InstallerSha256,
  });
  const result = await POST(new NextRequest('https://example.test/api/sccm/migrate', {
    method: 'POST', body: JSON.stringify({ migrationId: 'migration', appIds: ['app'], options: { preserveDetection: false } }),
  }));
  expect((await result.json()).items[0].installer).toEqual(kind === 'both' ? msix : null);
});
