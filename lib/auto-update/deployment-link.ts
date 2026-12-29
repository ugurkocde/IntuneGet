import type { SupabaseClient } from '@supabase/supabase-js';
import { getLatestSupabaseUpload } from '@/lib/db/supabase-upload-history';
import type { AppUpdatePolicy } from '@/types/update-policies';

// The portal checks the policy's latest source, just as cron does. At dispatch
// also verify that this is still the exact app selected for the update.
export async function findDeploymentLink(
  supabase: SupabaseClient,
  policy: Pick<AppUpdatePolicy, 'id' | 'user_id' | 'tenant_id' | 'winget_id'>,
  intuneDisplayName: string | null,
  info?: { wingetId: string; currentIntuneAppId?: string },
) {
  if (info && (!info.currentIntuneAppId || info.wingetId !== policy.winget_id)) return null;
  // Filtering by policy before limiting could reach past a newer manual deployment.
  const upload = await getLatestSupabaseUpload(supabase, policy.user_id, policy.tenant_id, policy.winget_id, {
    intuneDisplayName,
  });
  if (!upload?.packaging_job_id || !upload.intune_app_id || (info && upload.intune_app_id !== info.currentIntuneAppId)) return null;

  const { data: job, error } = await supabase.from('packaging_jobs').select('id')
    .eq('id', upload.packaging_job_id).eq('user_id', policy.user_id).eq('tenant_id', policy.tenant_id)
    .eq('winget_id', policy.winget_id).eq('is_auto_update', true).eq('auto_update_policy_id', policy.id)
    .maybeSingle();
  if (error) throw error;
  return job ? upload : null;
}
