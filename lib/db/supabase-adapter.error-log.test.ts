import { afterEach, describe, expect, it, vi } from 'vitest';
import { supabaseDb } from './supabase-adapter';

const { from } = vi.hoisted(() => ({ from: vi.fn() }));
vi.mock('@/lib/supabase', () => ({ createServerClient: () => ({ from }) }));

afterEach(() => vi.restoreAllMocks());

describe('Supabase database error logging', () => {
  it.each([
    {
      call: () => supabaseDb.updatePolicies.getByKey('user', 'tenant', 'app'),
      message: 'Error fetching update policy',
      code: '42501',
      loggedCode: '42501',
    },
    {
      call: () => supabaseDb.curatedLicenceAttestations.get('tenant', 'agreement', '1'),
      message: 'Error reading licence acceptance',
      code: '0123456789abcdef-extra',
      loggedCode: '0123456789abcdef',
    },
    {
      call: () => supabaseDb.updatePolicies.delete('policy', 'user'),
      message: 'Error deleting update policy',
      code: undefined,
      loggedCode: 'unknown',
    },
    {
      call: () => supabaseDb.updateCheckResults.upsert({
        user_id: 'user', tenant_id: 'tenant', winget_id: 'app', intune_app_id: 'id',
        display_name: 'App', current_version: '1', latest_version: '2',
      }),
      message: 'Error reading update check result',
      code: 'PGRST301',
      loggedCode: 'PGRST301',
    },
  ])('logs only the code for "$message" and rethrows the original error', async ({ call, message, code, loggedCode }) => {
    const error = { code, message: 'private message', details: 'private details', hint: 'private hint' };
    from.mockReturnValueOnce({
      error,
      select: vi.fn().mockReturnThis(),
      delete: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockReturnThis(),
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(call()).rejects.toBe(error);
    expect(log.mock.calls).toEqual([[`${message} (code: ${loggedCode})`]]);
  });
});
