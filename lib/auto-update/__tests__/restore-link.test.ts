import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_SAFETY_CONFIG, type AppUpdatePolicy } from '@/types/update-policies';
import { AutoUpdateTrigger } from '../trigger';

vi.mock('@/lib/intune-approval-guard', () => ({ findPendingApprovalBlocks: async () => [] }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const restoredAt = '2026-12-29T00:00:00.123456Z';

function fixture() {
  const policy = {
    id: 'policy', user_id: 'user', tenant_id: 'tenant', winget_id: 'Vendor.App',
    policy_type: 'auto_update', is_enabled: true, consecutive_failures: 1,
    original_upload_history_id: null, updated_at: '2026-01-01T00:00:00Z',
    deployment_config: { intuneDisplayName: 'Custom', categories: [{ id: 'saved', displayName: 'Saved' }] },
  } as AppUpdatePolicy;
  const info = {
    wingetId: policy.winget_id, currentIntuneAppId: 'app', currentVersion: '1.0', latestVersion: '2.0',
    displayName: 'App', installerUrl: 'https://example.test/app.exe', installerSha256: 'abc', installerType: 'exe',
  };
  const upload = { id: 'upload', user_id: 'user', intune_tenant_id: 'tenant', winget_id: 'Vendor.App',
    packaging_job_id: 'job', intune_app_id: 'app' };
  const job = { id: 'job', user_id: 'user', tenant_id: 'tenant', winget_id: 'Vendor.App',
    is_auto_update: true, auto_update_policy_id: 'policy', intune_app_id: 'app', status: 'deployed',
    completed_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
    package_config: { intuneDisplayName: 'Custom', updateOnlyCompanion: false, categories: [] } };
  const state = { fail: '', conflict: false };
  const writes: unknown[] = [];
  const reads: string[] = [];
  const stored = structuredClone(policy);
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const { pathname, searchParams: params } = new URL(input);
    const table = pathname.split('/').pop()!;
    const matches = (row: object) => [...params].every(([key, value]) =>
      key.includes('.') || !value.startsWith('eq.') || Reflect.get(row, key) === value.slice(3) ||
      (typeof Reflect.get(row, key) === 'boolean' && String(Reflect.get(row, key)) === value.slice(3)));
    if (init.method === 'PATCH') {
      const patch = JSON.parse(String(init.body));
      writes.push({ patch, filters: Object.fromEntries(params) });
      if (state.conflict || !matches(stored)) return Response.json([]);
      // The trigger consumes this request flag without persisting it on the policy.
      const { scheduler_backfill: _backfill, ...saved } = patch;
      Object.assign(stored, saved);
      // The database trigger replaces the submitted timestamp on policy writes.
      if (patch.original_upload_history_id) stored.updated_at = restoredAt;
      return Response.json([stored]);
    }
    reads.push(table);
    if (state.fail === table) return Response.json({ code: '42501', message: 'private detail' }, { status: 403 });
    if (table === 'upload_history') {
      if (params.get('companion_job') === 'is.null' && job.package_config.updateOnlyCompanion) return Response.json([]);
      const name = params.get('named_job.package_config->>intuneDisplayName');
      if (name && name !== 'eq.' + job.package_config.intuneDisplayName) return Response.json([]);
      return Response.json(matches(upload) ? [upload] : []);
    }
    if (table === 'packaging_jobs') return Response.json(matches(job) ? [job] : []);
    return Response.json([]);
  });
  const trigger = new AutoUpdateTrigger('https://db.example.test', 'key',
    { ...DEFAULT_SAFETY_CONFIG, verifyConsentBeforeDeployment: false });
  // Stop after the real saved settings repair, before installer preparation and dispatch.
  const next = vi.spyOn(trigger as unknown as { ensurePsadtConfig(): Promise<boolean> }, 'ensurePsadtConfig')
    .mockResolvedValue(false);
  const run = (skipPriorDeploymentCheck = false) => trigger.triggerAutoUpdate(policy, info,
    { skipRateLimits: true, skipPriorDeploymentCheck });
  return { policy, stored, info, upload, job, state, writes, reads, next, run };
}

it('restores only the link and timestamp and continues without importing historical settings', async () => {
  const { policy, stored, writes, next, run } = fixture();
  policy.updated_at = stored.updated_at = '2026-12-28T00:00:00Z';
  const before = structuredClone(policy);
  expect(await run()).toMatchObject({ code: 'PSADT_BACKFILL_UNAVAILABLE' });
  expect(next).toHaveBeenCalled();
  const patch = { original_upload_history_id: 'upload', updated_at: expect.any(String) };
  expect(writes).toEqual([{ patch: { ...patch, scheduler_backfill: true }, filters: expect.objectContaining({
    original_upload_history_id: 'is.null', id: 'eq.policy', user_id: 'eq.user', tenant_id: 'eq.tenant', updated_at: 'eq.' + before.updated_at,
  }) }]);
  expect(policy).toEqual({ ...before, ...patch });
  expect(policy.updated_at).toBe(restoredAt);
  expect(stored).toEqual(policy);
});

it.each([
  ['another policy', { auto_update_policy_id: 'other' }], ['manual', { is_auto_update: false }],
  ['missing job', { id: 'gone' }], ['another user', { user_id: 'other' }],
  ['another tenant', { tenant_id: 'other' }], ['another package', { winget_id: 'other' }],
  ['companion', { package_config: { intuneDisplayName: 'Custom', updateOnlyCompanion: true } }],
  ['another name', { package_config: { intuneDisplayName: 'Other' } }],
  ['different app', {}, { intune_app_id: 'other' }], ['missing app', {}, { intune_app_id: '' }],
  ['missing job link', {}, { packaging_job_id: null }], ['another upload user', {}, { user_id: 'other' }],
  ['another upload tenant', {}, { intune_tenant_id: 'other' }], ['another upload package', {}, { winget_id: 'other' }],
] as const)('rejects %s', async (_, jobPatch, uploadPatch) => {
  const { job, upload, policy, writes, run } = fixture();
  Object.assign(job, jobPatch);
  Object.assign(upload, uploadPatch);
  expect(await run()).toEqual({ success: false, error: 'Auto-update requires a prior manual deployment' });
  expect(writes).toEqual([]);
  expect(policy.original_upload_history_id).toBeNull();
});

it('defers a concurrent policy edit', async () => {
  const { state, policy, run } = fixture();
  state.conflict = true;
  expect(await run()).toMatchObject({ skipped: true, code: 'POLICY_CHANGED' });
  expect(policy.original_upload_history_id).toBeNull();
});

it.each(['upload_history', 'packaging_jobs'])('defers a failed %s read safely', async table => {
  const { state, writes, run } = fixture();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  state.fail = table;
  const result = await run();
  expect(result).toMatchObject({ success: false, skipped: true });
  expect(JSON.stringify([result, warn.mock.calls])).not.toMatch(/prior manual|private detail/);
  expect(writes).toEqual([]);
});

it.each([true, false])('does no recovery reads for linked or bypassed policies (linked %s)', async linked => {
  const { policy, reads, run } = fixture();
  if (linked) policy.original_upload_history_id = 'existing';
  await run(!linked);
  expect(reads[0]).toBe('packaging_jobs');
});

it('leaves settings unchanged after restore and retry when the job has no late edit', async () => {
  const { policy, stored, run, writes } = fixture();
  const saved = structuredClone(policy.deployment_config);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await run()).toMatchObject({ code: 'PSADT_BACKFILL_UNAVAILABLE' });
    expect(policy.original_upload_history_id).toBe('upload');
    expect(policy.deployment_config).toEqual(saved);
    expect(stored).toEqual(policy);
    expect(writes).toHaveLength(1);
  }
});

it('repairs a late category edit after restore using the timestamp returned by the database', async () => {
  const { policy, stored, run, job, writes } = fixture();
  job.updated_at = '2026-12-02T00:00:00Z';
  expect(await run()).toMatchObject({ code: 'PSADT_BACKFILL_UNAVAILABLE' });
  expect(writes).toHaveLength(2);
  expect(writes[1]).toMatchObject({
    filters: { updated_at: 'eq.' + restoredAt },
    patch: { scheduler_backfill: true, deployment_config: { categories: [] } },
  });
  expect(policy.original_upload_history_id).toBe('upload');
  expect(policy.deployment_config?.categories).toEqual([]);
  expect(stored).toEqual(policy);
});

it('still repairs a late edit on an already linked deployment after an unrelated policy write', async () => {
  const { policy, stored, run, job } = fixture();
  policy.original_upload_history_id = stored.original_upload_history_id = 'upload';
  policy.updated_at = stored.updated_at = '2026-12-28T00:00:00Z';
  job.updated_at = '2026-12-02T00:00:00Z';
  expect(await run()).toMatchObject({ code: 'PSADT_BACKFILL_UNAVAILABLE' });
  expect(policy.deployment_config?.categories).toEqual([]);
});
