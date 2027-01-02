import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';
import { CURATED_APPS } from '@/lib/curated-catalog/definitions';
import { createServerClient } from '@/lib/supabase';
import { POST } from './route';

vi.mock('@/lib/supabase', () => ({ createServerClient: vi.fn() }));
vi.mock('@/lib/auth-utils', () => ({ parseAccessToken: async () => ({ userId: 'user', tenantId: 'home' }) }));
vi.mock('@/lib/msp-permissions', () => ({ hasPermission: () => true }));
vi.mock('@/lib/audit-logger', () => ({ createAuditLog: vi.fn() }));

describe('batch architecture', () => {
  const x86 = CURATED_APPS.find(app => app.architecture === 'x86')!.packageId.toLowerCase();
  it.each([[x86, undefined, 'x86'], [x86, 'x64', 'x64'], ['Vendor.App', undefined, 'x64']])(
    'stores the default or explicit architecture for %s with %s', async (winget_id, architecture, expected) => {
      const insert = vi.fn();
      vi.mocked(createServerClient).mockReturnValue({ from() {
        const query = {
          select: () => query, eq: () => query, insert: (row: unknown) => { insert(row); return query; },
          single: async () => ({ data: { id: 'batch', role: 'owner', primary_tenant_id: 'home' } }),
          in: async () => ({ data: [{ tenant_id: 'tenant' }] }),
        };
        return query;
      } } as unknown as ReturnType<typeof createServerClient>);
      const response = await POST(new NextRequest('https://example.test/api/msp/batch-deployments', {
        method: 'POST', body: JSON.stringify({ winget_id, architecture, version: '1', display_name: 'App', tenant_ids: ['tenant'] }),
      }));
      expect(response.status).toBe(200);
      expect(insert).toHaveBeenCalledWith(expect.objectContaining({ architecture: expected }));
    });
});
