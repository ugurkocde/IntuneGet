/**
 * Per-user update notification dispatch.
 *
 * Shared by the daily send-notifications cron and the on-demand
 * /api/updates/refresh route so update notifications go out the same way
 * whether they are batched nightly or triggered right after a user-facing
 * refresh detects a new update. Keeping this in one place avoids the two
 * paths drifting apart.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { sendUpdateNotificationEmail, isEmailConfigured } from '@/lib/email/service';
import { deliverWebhook } from '@/lib/webhooks/service';
import type {
  NotificationPreferences,
  WebhookConfiguration,
  NotificationPayload,
  AppUpdate,
} from '@/types/notifications';
import { shouldSkipUpdate, type AppUpdatePolicy } from '@/types/update-policies';
import { PENDING_UPDATE_COLUMNS, type PendingUpdate } from './pending-updates';

interface UserProfile {
  id: string;
  email: string | null;
  name: string | null;
  tenant_name: string | null;
}

export interface NotifyUserResult {
  emailsSent: number;
  webhooksSent: number;
  notifiedUpdateIds: string[];
  errors: string[];
}

/**
 * Determine if an email notification should be sent based on frequency.
 * daily/immediate: always send (the cron runs daily; immediate means "now").
 * weekly: only on Sundays.
 */
export function shouldSendBasedOnFrequency(frequency: string): boolean {
  if (frequency === 'weekly') {
    return new Date().getUTCDay() === 0;
  }
  // daily and immediate both send on this run
  return true;
}

/**
 * Send email + webhook notifications for a single user's pending updates and
 * mark the delivered ones notified. Updates skipped by the user's ignore or
 * pin policy are neither sent nor marked notified.
 *
 * @param pendingUpdates Optional preloaded pending rows for the user. When
 *   omitted, the function loads update_check_results rows with notified_at and
 *   dismissed_at null itself. Pass `respectFrequency: false` to force-send
 *   regardless of the user's email frequency (used by on-demand refresh, where
 *   the user just asked for a check).
 */
export async function notifyUserOfPendingUpdates(
  supabase: SupabaseClient,
  userId: string,
  options: {
    pendingUpdates?: PendingUpdate[];
    respectFrequency?: boolean;
  } = {}
): Promise<NotifyUserResult> {
  const respectFrequency = options.respectFrequency ?? true;

  const result: NotifyUserResult = {
    emailsSent: 0,
    webhooksSent: 0,
    notifiedUpdateIds: [],
    errors: [],
  };

  // Load pending updates for the user if not supplied
  let updates = options.pendingUpdates;
  if (!updates) {
    const { data, error } = await supabase
      .from('update_check_results')
      .select(PENDING_UPDATE_COLUMNS)
      .eq('user_id', userId)
      .is('notified_at', null)
      .is('dismissed_at', null)
      .order('detected_at', { ascending: false });
    if (error) {
      result.errors.push(`Error fetching pending updates: ${error.message}`);
      return result;
    }
    updates = (data as PendingUpdate[]) || [];
  }

  if (updates.length === 0) {
    return result;
  }

  // Respect the per-app update policies the same way the update check and
  // auto-update paths do: an ignored app, or a pinned app whose detected
  // version is not the pinned one, never produces a notification. The refresh
  // route stores rows for those apps too (the Updates page shows them), so
  // they have to be filtered here.
  //
  // Skipped rows are deliberately NOT marked notified. They stay pending and
  // are skipped again on every run while the policy applies. If the admin
  // removes the ignore policy or the detected version becomes the pinned one,
  // the next run notifies about it instead of the update being silently
  // swallowed. If the policies cannot be loaded, send nothing and leave every
  // row pending so the next run retries; a late notification is better than
  // one for an app the admin chose to ignore.
  const policies = await loadUpdatePolicies(supabase, userId);
  if ('error' in policies) {
    result.errors.push(`Error fetching update policies: ${policies.error}`);
    return result;
  }
  const policyByApp = new Map<string, NotificationPolicy>();
  policies.rows.forEach((policy) => {
    policyByApp.set(`${policy.tenant_id}:${policy.winget_id}`, policy);
  });
  updates = updates.filter(
    (u) => !shouldSkipUpdate(policyByApp.get(`${u.tenant_id}:${u.winget_id}`), u.latest_version)
  );

  if (updates.length === 0) {
    return result;
  }

  const [preferences, hooks, userProfile] =
    await Promise.all([
      supabase.from('notification_preferences').select('*').eq('user_id', userId).maybeSingle(),
      supabase.from('webhook_configurations').select('*').eq('user_id', userId).eq('is_enabled', true),
      supabase.from('user_profiles').select('id, email, name, tenant_name').eq('id', userId).maybeSingle(),
    ]);

  if (preferences.error || hooks.error || userProfile.error) {
    result.errors.push('Could not load notification destinations');
    return result;
  }
  const prefs = preferences.data as NotificationPreferences | null;
  const userWebhooks = (hooks.data as WebhookConfiguration[] | null) ?? [];
  const profile = userProfile.data as UserProfile | null;
  const required = userWebhooks.map(hook => `webhook:${hook.id}`);
  if (prefs?.email_enabled) required.push('email');

  // Record each success before attempting another destination. The database
  // merges receipts and sets notified_at only once every destination is done.
  async function record(rows: PendingUpdate[], channel: string | null, destinations = required) {
    for (let i = 0; i < rows.length; i += 100) {
      const { data, error } = await supabase.rpc('record_update_notification', {
        p_user_id: userId,
        p_updates: rows.slice(i, i + 100).map(({ id, latest_version }) => ({ id, latest_version })),
        p_channel: channel,
        p_required: destinations,
      });
      if (error) {
        result.errors.push(`Could not record update notification: ${error.message}`);
        continue;
      }
      for (const receipt of data as { id: string; complete: boolean }[]) {
        if (receipt.complete) result.notifiedUpdateIds.push(receipt.id);
      }
    }
  }

  const tenantUpdates = new Map<string, PendingUpdate[]>();
  const filtered: PendingUpdate[] = [];
  const alreadyDelivered: PendingUpdate[] = [];
  for (const update of updates) {
    if (prefs?.notify_critical_only && !update.is_critical) {
      filtered.push(update);
    } else if (required.length && required.every(key => update.delivered_channels?.includes(key))) {
      // A previously pending destination may have been disabled.
      alreadyDelivered.push(update);
    } else {
      const group = tenantUpdates.get(update.tenant_id) ?? [];
      group.push(update);
      tenantUpdates.set(update.tenant_id, group);
    }
  }
  await record(filtered, null, []);
  await record(alreadyDelivered, null);

  for (const [tenantId, tenantRows] of tenantUpdates) {
    const pending = (key: string) => tenantRows.filter(row => !row.delivered_channels?.includes(key));
    const payloadFor = (rows: PendingUpdate[]): NotificationPayload => {
      const apps: AppUpdate[] = rows.map(u => ({
        app_name: u.display_name,
        winget_id: u.winget_id,
        intune_app_id: u.intune_app_id,
        current_version: u.current_version,
        latest_version: u.latest_version,
        is_critical: u.is_critical,
      }));
      return {
        event: 'app_updates_available',
        timestamp: new Date().toISOString(),
        tenant_id: tenantId,
        tenant_name: profile?.tenant_name || undefined,
        updates: apps,
        summary: { total: apps.length, critical: apps.filter(u => u.is_critical).length },
      };
    };

    const emailRows = pending('email');
    if (emailRows.length && prefs?.email_enabled && isEmailConfigured()
      && (!respectFrequency || shouldSendBasedOnFrequency(prefs.email_frequency))) {
      const emailAddress = prefs.email_address || profile?.email;
      if (!emailAddress) {
        result.errors.push(`No email address available for user ${userId} (email_enabled is true but no address found)`);
      } else {
        const payload = payloadFor(emailRows);
        const email = await sendUpdateNotificationEmail(emailAddress, payload, profile?.name || undefined);
        if (email.success) {
          result.emailsSent++;
          await record(emailRows, 'email');
        } else {
          result.errors.push(`Email to ${emailAddress} failed: ${email.error}`);
        }
        await supabase.from('notification_history').insert({
          user_id: userId, channel: 'email', payload,
          status: email.success ? 'sent' : 'failed',
          error_message: email.error || null,
          apps_notified: emailRows.length,
          sent_at: email.success ? new Date().toISOString() : null,
        });
      }
    }

    for (const webhook of userWebhooks) {
      const key = `webhook:${webhook.id}`;
      const rows = pending(key);
      if (!rows.length) continue;
      const payload = payloadFor(rows);
      const delivery = await deliverWebhook(webhook, payload);
      const now = new Date().toISOString();
      if (delivery.success) {
        result.webhooksSent++;
        await record(rows, key);
      } else {
        result.errors.push(`Webhook ${webhook.name} failed: ${delivery.error}`);
      }
      await supabase.from('webhook_configurations').update({
        updated_at: now,
        ...(delivery.success
          ? { last_success_at: now, failure_count: 0 }
          : { last_failure_at: now, failure_count: (webhook.failure_count || 0) + 1 }),
      }).eq('id', webhook.id);
      await supabase.from('notification_history').insert({
        user_id: userId, channel: 'webhook', webhook_id: webhook.id, payload,
        status: delivery.success ? 'sent' : 'failed',
        error_message: delivery.error || null,
        apps_notified: rows.length,
        sent_at: delivery.success ? now : null,
      });
    }
  }

  return result;
}

type NotificationPolicy = Pick<
  AppUpdatePolicy,
  'id' | 'tenant_id' | 'winget_id' | 'policy_type' | 'pinned_version'
>;

const POLICY_PAGE_SIZE = 1000;

/**
 * Load every update policy of the user. Paged so a user with more policies
 * than the Supabase row limit (an MSP across many tenants) still has all of
 * their ignore and pin policies applied. Keyset paged on the primary key and
 * ended only by an empty page, so a server max-rows setting below
 * POLICY_PAGE_SIZE cannot end the read early and drop policies.
 */
async function loadUpdatePolicies(
  supabase: SupabaseClient,
  userId: string
): Promise<{ rows: NotificationPolicy[] } | { error: string }> {
  const rows: NotificationPolicy[] = [];
  let lastId: string | null = null;
  for (;;) {
    let query = supabase
      .from('app_update_policies')
      .select('id, tenant_id, winget_id, policy_type, pinned_version')
      .eq('user_id', userId);
    if (lastId !== null) {
      query = query.gt('id', lastId);
    }
    const { data, error } = await query.order('id', { ascending: true }).limit(POLICY_PAGE_SIZE);
    if (error) {
      return { error: error.message };
    }
    const page = (data as NotificationPolicy[] | null) || [];
    if (page.length === 0) {
      return { rows };
    }
    rows.push(...page);
    lastId = page[page.length - 1].id;
  }
}
