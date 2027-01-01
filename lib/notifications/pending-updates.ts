import type { UpdateCheckResult } from '@/types/notifications';

// Request receipts explicitly so a missing migration stops dispatch before
// any provider receives an update that cannot be acknowledged.
export const PENDING_UPDATE_COLUMNS =
  'id,user_id,tenant_id,winget_id,intune_app_id,display_name,current_version,latest_version,is_critical,notified_at,dismissed_at,detected_at,updated_at,delivered_channels';

export type PendingUpdate = UpdateCheckResult & { delivered_channels: string[] };
