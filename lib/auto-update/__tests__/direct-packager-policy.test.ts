import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { expect, it, vi } from 'vitest';
import { repairDirectPackagerPolicies } from '../direct-packager-policy';

let client: SupabaseClient;
vi.mock('@/lib/supabase', () => ({
  createServerClient: () => client,
  isSupabaseServerConfigured: () => true,
}));
vi.mock('@/lib/db', () => ({ isSqliteMode: () => false }));

// Run the actual cleanup service, config builder, policy adapter and Supabase
// query builders. Only the PostgREST transport is simulated.
function fixture(choice: string, existing?: Record<string, unknown>) {
  const job = {
    status: 'deployed', packager_id: 'worker' as string | null,
    id: 'job', user_id: 'owner', tenant_id: 'tenant', winget_id: 'App', version: '2', display_name: 'App',
    intune_app_id: 'app-id', installer_type: 'msi', install_command: 'setup /quiet',
    package_config: { updatePolicy: choice, assignments: [{ type: 'allUsers', intent: 'available' }] },
  };
  const writes: Array<Record<string, unknown>> = [];
  let upload: Record<string, unknown> | undefined;
  let uploadWrites = 0;
  let queued = true;
  let fail = false;
  const request: typeof fetch = async (input, init) => {
    const table = new URL(String(input)).pathname.split('/').pop();
    const method = init?.method;
    const payload = init?.body && JSON.parse(String(init.body));
    const reply = (rows: unknown[]) => Response.json(rows);
    if (table === 'direct_packager_policies') {
      if (method === 'DELETE') queued = false;
      if (method === 'GET') return reply(queued ? [{ job_id: job.id, expected_policy: 'absent' }] : []);
      return reply([{ job_id: job.id }]);
    }
    if (table === 'packaging_jobs') {
      const filters = new URL(String(input)).searchParams;
      if (filters.has('status') && filters.get('status') !== 'eq.' + job.status) return reply([]);
      if (filters.get('packager_id') === 'not.is.null' && !job.packager_id) return reply([]);
      return reply([job]);
    }
    if (table === 'upload_history') {
      if (method === 'POST') {
        uploadWrites++;
        upload = payload;
      }
      return reply(upload ? [upload] : []);
    }
    if (table === 'app_update_policies') {
      if (method === 'POST') {
        if (fail) return Response.json({ code: '42501', message: 'write failed' }, { status: 403 });
        writes.push(payload);
      }
      return reply(existing ? [existing] : []);
    }
    throw new Error('Unexpected request');
  };
  client = createClient('https://fixture.invalid', 'fixture-key', { global: { fetch: request } });
  return {
    writes, getUpload: () => upload, uploadWrites: () => uploadWrites,
    failWrite: (value: boolean) => { fail = value; },
    repair(status: string, withHistory = true) {
      job.status = status;
      job.packager_id = status === 'queued' ? null : 'worker';
      Object.assign(job.package_config, { localConfigurationRepair: true });
      if (withHistory && !upload) upload = { id: job.id, packaging_job_id: job.id, intune_app_id: job.intune_app_id };
    },
  };
}

it.each(['auto_update', 'ignore'])('repairs missing upload and persists the direct cart choice %s once', async choice => {
  const state = fixture(choice);
  state.failWrite(true);
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 0 });
  expect(state.getUpload()).toMatchObject({ id: 'job', packaging_job_id: 'job', intune_app_id: 'app-id' });
  state.failWrite(false);
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 1 });
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 0, settled: 0 });
  expect(state.writes).toHaveLength(1);
  expect(state.writes[0]).toMatchObject({
    user_id: 'owner', tenant_id: 'tenant', winget_id: 'App', policy_type: choice,
    ...(choice === 'auto_update' ? {
      original_upload_history_id: 'job',
      deployment_config: { displayName: 'App', installCommand: 'setup /quiet', assignments: [{ type: 'allUsers', intent: 'available' }] },
    } : {}),
  });
});

it('leaves a newer user policy alone', async () => {
  const state = fixture('auto_update', { id: 'new', updated_at: 'later', policy_type: 'ignore' });
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 1 });
  expect(state.writes).toEqual([]);
});

it.each(['queued', 'uploading', 'failed', 'deployed'])('applies the original choice during %s repair', async status => {
  const state = fixture('auto_update');
  state.repair(status);
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 1 });
  state.repair('deployed');
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 0, settled: 0 });
  expect(state.writes).toMatchObject([{ policy_type: 'auto_update', original_upload_history_id: 'job' }]);
  expect(state.uploadWrites()).toBe(0);
});

it('keeps intent without matching repair history and retries after a failed policy write', async () => {
  const state = fixture('auto_update');
  state.repair('queued', false);
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 0 });
  state.repair('failed');
  state.failWrite(true);
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 0 });
  state.failWrite(false);
  state.repair('deployed');
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 1 });
  expect(state.writes).toHaveLength(1);
  expect(state.uploadWrites()).toBe(0);
});

it('respects a policy edited between deployment and config retry', async () => {
  const state = fixture('auto_update', { id: 'new', updated_at: 'later', policy_type: 'ignore' });
  state.repair('queued');
  expect(await repairDirectPackagerPolicies(client)).toEqual({ scanned: 1, settled: 1 });
  expect(state.writes).toEqual([]);
  expect(state.uploadWrites()).toBe(0);
});
