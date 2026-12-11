import { describe, expect, it, vi } from 'vitest';
import { buildStoredJobWorkflowInputs } from './stored-job-workflow-inputs';
import type { Win32CartItem } from '@/types/upload';
vi.mock('@/lib/db', () => ({ getDatabase: () => ({ jobs: { getById: vi.fn().mockResolvedValue(null) } }) }));

const options = { callbackUrl: 'https://example.test/callback', qaOverride: false, sanitizeAssignments: true };
const target = '11111111-1111-4111-8111-111111111111';
const item = (extra: Record<string, unknown> = {}) => ({
  appSource: 'win32', wingetId: 'Contoso.App', sourceType: 'winget', installerType: 'exe', architecture: 'x64', ...extra,
}) as unknown as Win32CartItem;
const job = (config: Win32CartItem, architecture = 'x64') => ({
  id: 'fixture-job', tenant_id: 'fixture-tenant', winget_id: 'Contoso.App', version: '2', architecture,
  package_config: config, is_auto_update: true,
}) as unknown as Parameters<typeof buildStoredJobWorkflowInputs>[0];

describe('stored job x64Only (#2164)', () => {
  it('carries a stored x64Only true into the workflow inputs', () => {
    const config = item({ x64Only: true });
    expect(buildStoredJobWorkflowInputs(job(config), config, options).x64Only).toBe(true);
  });

  it.each([undefined, false, 'true', 1, null])('leaves x64Only undefined for stored value %s', value => {
    const config = item({ x64Only: value });
    expect(buildStoredJobWorkflowInputs(job(config), config, options).x64Only).toBeUndefined();
  });

  it('does not carry it for a stored non x64 job', () => {
    const config = item({ x64Only: true, architecture: 'arm64' });
    expect(buildStoredJobWorkflowInputs(job(config, 'arm64'), config, options).x64Only).toBeUndefined();
  });

  it('keeps it on a same-app update', () => {
    const config = item({ x64Only: true, updateMode: 'sameApp', targetIntuneAppId: target });
    expect(buildStoredJobWorkflowInputs(job(config), config, options)).toMatchObject({ updateMode: 'sameApp', x64Only: true });
  });
});
