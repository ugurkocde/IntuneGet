import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const rows = new Map<string, unknown>();
  const state: { stored: unknown; configured: boolean; lastUpsert: unknown; upsertOwners: string[] } = {
    get stored() { return rows.get('user-a') ?? null; },
    set stored(value: unknown) {
      if (value === null) rows.delete('user-a');
      else rows.set('user-a', value);
    },
    configured: true,
    lastUpsert: null,
    upsertOwners: [],
  };
  const client = {
    from(table: string) {
      if (table !== 'user_settings') throw new Error('Unexpected table');
      let owner: string | undefined;
      let writtenOwner: string | undefined;
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (column: string, value: string) => {
          if (column !== 'user_id') throw new Error('Unexpected ownership filter');
          owner = value;
          return builder;
        },
        maybeSingle: () => {
          const matches = owner === undefined
            ? [...rows.values()]
            : rows.has(owner) ? [rows.get(owner)] : [];
          if (matches.length > 1) return Promise.resolve({ data: null, error: { code: 'PGRST116' } });
          return Promise.resolve({ data: matches.length ? { settings: matches[0] } : null, error: null });
        },
        upsert: (row: { user_id: string; settings: unknown }, options: { onConflict: string }) => {
          if (typeof row.user_id !== 'string' || options.onConflict !== 'user_id') throw new Error('Missing upsert owner');
          state.lastUpsert = row.settings;
          state.upsertOwners.push(row.user_id);
          writtenOwner = row.user_id;
          rows.set(row.user_id, row.settings);
          return builder;
        },
        single: () => Promise.resolve({ data: { settings: rows.get(writtenOwner!) }, error: null }),
      };
      return builder;
    },
  };
  return { state, client, rows };
});

vi.mock('@/lib/supabase', () => ({
  createServerClient: () => h.client,
  isSupabaseServerConfigured: () => h.state.configured,
}));
vi.mock('@/lib/auth-utils', () => ({
  parseAccessToken: async (header: string | null) => {
    if (header === 'Bearer t' || header === 'Bearer user-a') return { userId: 'user-a' };
    if (header === 'Bearer user-b') return { userId: 'user-b' };
    return null;
  },
}));

import { GET, PATCH } from './route';

function patch(body: unknown, token = 't') {
  return PATCH(new NextRequest('http://localhost/api/user/settings', {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }));
}
function get(token = 't') {
  return GET(new NextRequest('http://localhost/api/user/settings', { headers: { Authorization: `Bearer ${token}` } }));
}

const forbidden = {
  installCommand: 'evil.exe', uninstallCommand: 'x', detectionRules: [{ type: 'file' }],
  processesToClose: [{ name: 'x' }], registryMarkerPath: 'HKLM\\x', reviewedExactUninstall: true,
  brandingLogoPath: 'C:\\x.png', postInstallCommands: ['x'], verifyInstall: false,
  customPrompts: [], deferDeadline: '2026-01-01', requiredDiskSpace: 5,
  forceCloseProcessesCountdown: 30,
};

beforeEach(() => {
  h.rows.clear();
  h.state.stored = null;
  h.state.configured = true;
  h.state.lastUpsert = null;
  h.state.upsertOwners = [];
});

describe('package defaults in user settings', () => {
  it.each([true, false])('round trips uninstall registry detection set to %s', async (uninstallRegistryDetection) => {
    const packageDefaults = { uninstallRegistryDetection };
    expect((await patch({ packageDefaults }, 'user-a')).status).toBe(200);
    expect((await (await get('user-a')).json()).settings.packageDefaults).toEqual(packageDefaults);
  });

  it('isolates GET and PATCH by authenticated user when selected tenants change', async () => {
    h.rows.set('user-a', { selectedTenantId: 'tenant-a', packageDefaults: { brandingCompanyName: 'Company A' } });
    h.rows.set('user-b', { selectedTenantId: 'tenant-b', packageDefaults: { brandingCompanyName: 'Company B' } });
    expect((await (await get('user-a')).json()).settings.packageDefaults.brandingCompanyName).toBe('Company A');
    expect((await (await get('user-b')).json()).settings.packageDefaults.brandingCompanyName).toBe('Company B');

    const beforeB = structuredClone(h.rows.get('user-b'));
    const responseA = await patch({ selectedTenantId: 'tenant-b', user_id: 'user-b', packageDefaults: { brandingCompanyName: 'Updated A' } }, 'user-a');
    expect(responseA.status).toBe(200);
    expect(h.rows.get('user-a')).toMatchObject({ selectedTenantId: 'tenant-b', packageDefaults: { brandingCompanyName: 'Updated A' } });
    expect(h.rows.get('user-b')).toEqual(beforeB);
    expect((await (await get('user-a')).json()).settings.packageDefaults.brandingCompanyName).toBe('Updated A');
    expect((await (await get('user-b')).json()).settings.packageDefaults.brandingCompanyName).toBe('Company B');

    const beforeA = structuredClone(h.rows.get('user-a'));
    const responseB = await patch({ selectedTenantId: 'tenant-a', user_id: 'user-a', packageDefaults: { brandingCompanyName: 'Updated B' } }, 'user-b');
    expect(responseB.status).toBe(200);
    expect(h.rows.get('user-b')).toMatchObject({ selectedTenantId: 'tenant-a', packageDefaults: { brandingCompanyName: 'Updated B' } });
    expect(h.rows.get('user-a')).toEqual(beforeA);
    expect((await (await get('user-a')).json()).settings.packageDefaults.brandingCompanyName).toBe('Updated A');
    expect((await (await get('user-b')).json()).settings.packageDefaults.brandingCompanyName).toBe('Updated B');

    expect((await patch({ packageDefaults: null }, 'user-a')).status).toBe(200);
    expect((await (await get('user-a')).json()).settings.packageDefaults).toBeNull();
    expect((await (await get('user-b')).json()).settings.packageDefaults.brandingCompanyName).toBe('Updated B');
    expect(h.state.upsertOwners).toEqual(['user-a', 'user-b', 'user-a']);
    expect([...h.rows.keys()].sort()).toEqual(['user-a', 'user-b']);
  });

  it.each(['x', 1, true])('rejects scalar defaults %s even alongside a valid setting', async (value) => {
    for (const body of [{ packageDefaults: value }, { theme: 'dark', packageDefaults: value }]) {
      expect((await patch(body)).status).toBe(400);
      expect(h.state.lastUpsert).toBeNull();
    }
  });

  it('allows other settings when defaults are omitted', async () => {
    expect((await patch({ theme: 'dark' })).status).toBe(200);
    expect(h.state.lastUpsert).toMatchObject({ theme: 'dark' });
  });

  it('replaces defaults so an omitted optional deferral limit is removed', async () => {
    h.state.stored = { packageDefaults: { allowDefer: true, deferDays: 7 }, theme: 'dark' };
    expect((await patch({ packageDefaults: { allowDefer: true } })).status).toBe(200);
    expect(h.state.lastUpsert).toEqual({ packageDefaults: { allowDefer: true }, theme: 'dark' });
  });
  it('returns null defaults when nothing is stored', async () => {
    const body = await (await get()).json();
    expect(body.settings.packageDefaults).toBeNull();
  });

  it('keeps only allowlisted values and drops commands, detection, paths and verifyInstall', async () => {
    const response = await patch({
      packageDefaults: {
        ...forbidden,
        deployMode: 'NonInteractive', allowDefer: true, deferTimes: 5, closeCountdown: 120,
        restartPrompt: { enabled: true, countdownSeconds: 600, countdownNoHideSeconds: 60 },
      },
    });
    expect(response.status).toBe(200);
    const stored = (h.state.lastUpsert as { packageDefaults: unknown }).packageDefaults;
    expect(stored).toEqual({
      deployMode: 'NonInteractive', allowDefer: true, deferTimes: 5, closeCountdown: 120,
      restartPrompt: { enabled: true, countdownSeconds: 600, countdownNoHideSeconds: 60 },
    });
    expect((await response.json()).settings.packageDefaults).toEqual(stored);
  });

  it('drops out of range, fractional and unknown enum values', async () => {
    await patch({ packageDefaults: { deployMode: 'Loud', deferTimes: 0, deferDays: 1.5, closeCountdown: 9999, allowDefer: 'yes', restartPrompt: { enabled: true, countdownSeconds: 5, countdownNoHideSeconds: 60 }, checkDiskSpace: true } });
    expect((h.state.lastUpsert as { packageDefaults: unknown }).packageDefaults).toEqual({ checkDiskSpace: true });
  });

  it('rejects array payloads and array defaults', async () => {
    expect((await patch([{ packageDefaults: { allowDefer: true } }])).status).toBe(400);
    expect((await patch({ packageDefaults: [{ allowDefer: true }] })).status).toBe(400);
    expect(h.state.lastUpsert).toBeNull();
  });

  it('clears stored defaults with an explicit null', async () => {
    h.state.stored = { packageDefaults: { allowDefer: true }, theme: 'dark' };
    const response = await patch({ packageDefaults: null });
    expect(response.status).toBe(200);
    expect(h.state.lastUpsert).toEqual({ packageDefaults: null, theme: 'dark' });
  });

  it('preserves saved defaults when an object contains no valid values', async () => {
    h.state.stored = { packageDefaults: { deployMode: 'Auto' }, theme: 'dark' };
    const before = structuredClone(h.state.stored);
    expect((await patch({ packageDefaults: { deferTimes: 0, installCommand: 'bad' } })).status).toBe(400);
    expect((await patch({ packageDefaults: {} })).status).toBe(400);
    expect(h.state.lastUpsert).toBeNull();
    expect(h.state.stored).toEqual(before);
  });

  it('cleans garbage stored defaults on read', async () => {
    h.state.stored = { packageDefaults: { installCommand: 'evil.exe', verifyInstall: false, deployMode: 'Auto' } };
    const body = await (await get()).json();
    expect(body.settings.packageDefaults).toEqual({ deployMode: 'Auto' });
  });

  it('fails truthfully when hosted persistence is unavailable', async () => {
    h.state.configured = false;
    expect((await patch({ packageDefaults: { allowDefer: true } })).status).toBe(503);
    const body = await (await get()).json();
    expect(body.settings.packageDefaults).toBeNull();
  });
});


it('round trips and clears company defaults while preserving other preferences', async () => {
  expect((await patch({ packageDefaults: { brandingCompanyName: 'Personal company', allowDefer: false } })).status).toBe(200);
  expect((await (await get()).json()).settings.packageDefaults).toEqual({ brandingCompanyName: 'Personal company', allowDefer: false });
  expect((await patch({ packageDefaults: { brandingCompanyName: '', allowDefer: false } })).status).toBe(200);
  expect((await (await get()).json()).settings.packageDefaults).toEqual({ brandingCompanyName: '', allowDefer: false });
  expect((await patch({ packageDefaults: null })).status).toBe(200);
  expect((await (await get()).json()).settings.packageDefaults).toBeNull();
});

it.each(['x'.repeat(129), '\u202Eprivate', '\u061Cprivate', 42, null])('rejects invalid company text alongside valid preferences', async (brandingCompanyName) => {
  expect((await patch({ packageDefaults: { brandingCompanyName, allowDefer: true } })).status).toBe(400);
  expect(h.state.lastUpsert).toBeNull();
});

it('requires authentication for company defaults reads and writes', async () => {
  expect((await GET(new NextRequest('http://localhost/api/user/settings'))).status).toBe(401);
  expect((await PATCH(new NextRequest('http://localhost/api/user/settings', { method: 'PATCH', body: JSON.stringify({ packageDefaults: { brandingCompanyName: 'Personal company' } }) }))).status).toBe(401);
  expect(h.state.lastUpsert).toBeNull();
});

describe('assignment group patterns in package defaults', () => {
  it('saves trimmed patterns and reads all four intents back', async () => {
    const assignmentGroupPatterns = { required: '-Req', available: '-Avl', uninstall: '-Uni', updateOnly: '-Upd' };
    const response = await patch({ packageDefaults: { assignmentGroupPatterns: { ...assignmentGroupPatterns, required: ' -Req ' } } });
    expect(response.status).toBe(200);
    expect((await response.json()).settings.packageDefaults).toEqual({ assignmentGroupPatterns });
    expect((await (await get()).json()).settings.packageDefaults).toEqual({ assignmentGroupPatterns });
  });

  it.each([
    ['an overlong pattern', { required: 'x'.repeat(65) }],
    ['an unknown intent', { required: '-Req', other: '-Other' }],
    ['a non-string pattern', { required: 42 }],
    ['a non-object pattern map', '-Req'],
    ['an array pattern map', ['-Req']],
    ['a null pattern map', null],
  ])('rejects %s alongside otherwise valid defaults', async (_label, assignmentGroupPatterns) => {
    expect((await patch({ packageDefaults: { allowDefer: true, assignmentGroupPatterns } })).status).toBe(400);
    expect(h.state.lastUpsert).toBeNull();
  });

  it('drops empty and whitespace-only patterns', async () => {
    const response = await patch({ packageDefaults: { assignmentGroupPatterns: { required: '-Req', available: '', uninstall: '  ' } } });
    expect(response.status).toBe(200);
    expect((await (await get()).json()).settings.packageDefaults).toEqual({ assignmentGroupPatterns: { required: '-Req' } });
  });

  it('clears the pattern map when every pattern is empty', async () => {
    h.state.stored = { packageDefaults: { assignmentGroupPatterns: { required: '-Req' } } };
    expect((await patch({ packageDefaults: { assignmentGroupPatterns: { required: '' } } })).status).toBe(200);
    expect((await (await get()).json()).settings.packageDefaults).toBeNull();
  });
});

it.each(['a'.repeat(257), '\u202e', 'x\n', 1, null])('rejects invalid install title %j before writing', async (installTitlePattern) => {
  const response = await patch({ packageDefaults: { deployMode: 'Auto', installTitlePattern } });
  expect(response.status).toBe(400);
  expect((await response.json()).error).toMatch(/install title pattern/i);
  expect(h.state.lastUpsert).toBeNull();
});

it('stores a trimmed install title and clears a blank title', async () => {
  expect((await patch({ packageDefaults: { installTitlePattern: ' {AppName} ' } })).status).toBe(200);
  expect(h.state.lastUpsert).toMatchObject({ packageDefaults: { installTitlePattern: '{AppName}' } });
  expect((await patch({ packageDefaults: { installTitlePattern: ' ' } })).status).toBe(200);
  expect(h.state.lastUpsert).toMatchObject({ packageDefaults: null });
});

it('saves, reloads and applies restart reporting only when enabled', async () => {
  const { pickPackageDefaults, applyPackageDefaults } = await import('@/lib/package-defaults');
  const { DEFAULT_PSADT_CONFIG } = await import('@/types/psadt');
  for (const restartRequired of [true, false]) {
    const packageDefaults = pickPackageDefaults({ ...DEFAULT_PSADT_CONFIG, restartRequired });
    expect((await patch({ packageDefaults })).status).toBe(200);
    const saved = (await (await get()).json()).settings.packageDefaults;
    for (const config of [packageDefaults, saved, applyPackageDefaults(DEFAULT_PSADT_CONFIG, saved)]) {
      if (restartRequired) expect(config).toHaveProperty('restartRequired', true);
      else expect(config).not.toHaveProperty('restartRequired');
    }
  }
});
