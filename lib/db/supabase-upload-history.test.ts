import { createClient } from '@supabase/supabase-js';
import { expect, it, vi } from 'vitest';
import { getLatestSupabaseUpload } from './supabase-upload-history';

it.each([undefined, "Update Only - O'Brien"])('scopes the hosted upload lookup to the policy name (%j)', async (intuneDisplayName) => {
  const fetch = vi.fn(async (_input: RequestInfo | URL) => new Response(
    JSON.stringify([{ intune_app_id: 'fixture-app', version: '1.0.0' }]),
    { headers: { 'content-type': 'application/json' } },
  ));
  const client = createClient('https://db.example.test', 'fixture-key', { global: { fetch } });
  const source = await getLatestSupabaseUpload(client, 'user', 'tenant', 'Vendor.App', { intuneDisplayName: intuneDisplayName ?? null });
  expect(source?.intune_app_id).toBe('fixture-app');
  const { searchParams } = new URL(String(fetch.mock.calls[0][0]));
  expect(searchParams.get('user_id')).toBe('eq.user');
  expect(searchParams.get('intune_tenant_id')).toBe('eq.tenant');
  expect(searchParams.get('winget_id')).toBe('eq.Vendor.App');
  expect(searchParams.get('named_job')).toBe(intuneDisplayName ? 'not.is.null' : 'is.null');
  expect(searchParams.get('named_job.package_config->>intuneDisplayName'))
    .toBe(intuneDisplayName ? `eq.${intuneDisplayName}` : 'not.is.null');
});
