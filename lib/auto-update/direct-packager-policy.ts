import type { SupabaseClient } from '@supabase/supabase-js';
import { ensureUpdatePolicy, parseCartUpdatePolicy } from '@/lib/update-policies/ensure-policy';

/**
 * A direct worker may lose its connection between deployment and upload history.
 * Use its deterministic upload ID so either writer can finish first. A removed
 * upload or changed policy is a user decision and must never be recreated.
 */
async function applyPolicy(client: SupabaseClient, jobId: string, revision: string): Promise<boolean> {
  const { data: job, error } = await client.from('packaging_jobs')
    .select('id,status,packager_id,user_id,tenant_id,winget_id,version,display_name,publisher,intune_app_id,intune_app_url,package_config,is_auto_update,completed_at')
    .eq('id', jobId).maybeSingle();
  if (error) return false;
  if (!job?.tenant_id || !job.intune_app_id) return false;
  const config = job.package_config ?? {};
  if (config.pendingPackagerPolicy !== undefined) return true;

  const { data: upload, error: readError } = await client.from('upload_history')
    .select('id,removed_at,intune_app_id').eq('packaging_job_id', jobId)
    .eq('user_id', job.user_id).eq('intune_tenant_id', job.tenant_id).eq('winget_id', job.winget_id)
    .maybeSingle();
  if (readError) return false;
  if (upload && (upload.removed_at || upload.intune_app_id !== job.intune_app_id)) return true;
  // Config retries reuse the original job and clear the worker claim. Even
  // a failed repair leaves the original deployment and its choice intact.
  // Only a confirmed direct deployment may reconstruct missing history.
  if (config.localConfigurationRepair === true) {
    if (!upload) return false;
  } else if (job.status !== 'deployed' || !job.packager_id) return false;
  if (!upload) {
    const { error: insertError } = await client.from('upload_history').insert({
      id: job.id, packaging_job_id: job.id, user_id: job.user_id, intune_tenant_id: job.tenant_id,
      winget_id: job.winget_id, version: job.version, display_name: job.display_name, publisher: job.publisher,
      intune_app_id: job.intune_app_id, intune_app_url: job.intune_app_url,
      ...(job.completed_at ? { deployed_at: job.completed_at } : {}),
    });
    if (insertError) return false;
  }

  if (revision === 'history' || config.updateMode === 'sameApp') return true;
  const result = await ensureUpdatePolicy({
    userId: job.user_id, tenantId: job.tenant_id, wingetId: job.winget_id,
    deployedVersion: job.version, packagingJobId: job.id, expectedPolicy: revision,
    policyType: parseCartUpdatePolicy(config), isAutoUpdate: job.is_auto_update === true,
    startOver: config.startOver === true, separateUpdateOnlyApp: config.separateUpdateOnlyApp === true,
    updateOnlyCompanion: config.updateOnlyCompanion === true, intuneAppId: job.intune_app_id,
    splitStandardJobId: typeof config.splitStandardJobId === 'string' ? config.splitStandardJobId : undefined,
    updateOnlyCompanionOf: typeof config.updateOnlyCompanionOf === 'string' ? config.updateOnlyCompanionOf : undefined,
  });
  return result.status === 'saved' || (result.status === 'skipped' && result.reason === 'no_policy_change');
}

export async function repairDirectPackagerPolicies(client: SupabaseClient) {
  const queue = () => client.from('direct_packager_policies');
  const { data, error } = await queue().select('job_id,expected_policy').lte('retry_at', new Date().toISOString())
    .order('retry_at').limit(25);
  if (error) throw new Error('Direct packager policy scan unavailable');
  let settled = 0;
  for (const { job_id, expected_policy } of data ?? []) {
    // Lease and acknowledge by revision. A sibling completing in this batch
    // can advance the revision, in which case a later scan must use the new one.
    const { data: claimed, error: claimError } = await queue()
      .update({ retry_at: new Date(Date.now() + 300_000).toISOString() })
      .eq('job_id', job_id).eq('expected_policy', expected_policy).lte('retry_at', new Date().toISOString())
      .select('job_id').maybeSingle();
    if (claimError || !claimed) continue;
    if (!await applyPolicy(client, job_id, expected_policy).catch(() => false)) continue;
    const { data: removed, error: deleteError } = await queue().delete().eq('job_id', job_id)
      .eq('expected_policy', expected_policy).select('job_id').maybeSingle();
    if (!deleteError && removed) settled++;
  }
  return { scanned: data?.length ?? 0, settled };
}
