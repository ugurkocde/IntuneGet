import { expect, it, vi } from 'vitest';
import { createAuditLog, queryAuditLogs } from './audit-logger';
import { createNotification, createBulkNotifications, getUserNotifications,
  markNotificationsAsRead, markAllNotificationsAsRead } from './notification-service';
import { logMigrationHistory, logMigrationHistoryAsync } from './sccm/history-logger';

const { from } = vi.hoisted(() => ({ from: vi.fn() }));
vi.mock('@/lib/supabase', () => ({ createServerClient: () => ({ from }) }));

const user = { user_id: 'user', user_email: 'user@example.test' };
const notice = { ...user, title: 'Update', type: 'update_available' as const };
const audit = () => createAuditLog({ ...user, organization_id: 'org', action: 'tenant.created' });
const single = () => createNotification(notice);
const bulk = () => createBulkNotifications([notice]);
const entry = { migration_id: 'migration', tenant_id: 'tenant', user_id: 'user', action: 'app_excluded' as const, success: true };
const history = () => logMigrationHistory({ from } as never, entry);
const failure = { code: '42501', message: 'private@example.test', details: 'private tenant', hint: 'private hint' };

it.each([
  ['audit insert', audit, false],
  ['audit rejection', audit, true],
  ['audit read', () => expect(queryAuditLogs({ organization_id: 'org' })).rejects.toThrow('Failed to query audit logs'), false],
  ['notification insert', single, false],
  ['notification rejection', single, true],
  ['bulk insert', bulk, false],
  ['bulk rejection', bulk, true],
  ['notification read', () => getUserNotifications('user'), false],
  ['mark read', () => markNotificationsAsRead(['id']), false],
  ['mark all read', () => markAllNotificationsAsRead('user'), false],
  ['history insert', history, false],
  ['history rejection', history, true],
] as const)('logs only the database code for %s', async (_, run, reject) => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const chain = () => query;
    const query = { select: chain, eq: chain, order: chain, update: chain,
      insert: chain, limit: chain, range: chain, is: chain, in: chain, error: failure };
    from.mockImplementation(() => {
      if (reject) throw Object.assign(new Error(failure.message), failure);
      return query;
    });
    await run();
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
    expect(JSON.stringify(log.mock.calls)).toContain('42501');
  } finally {
    log.mockRestore();
  }
});

it('sanitizes a rejection escaping the history logger', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    from.mockReturnValue({ insert: vi.fn() });
    const invalid = { ...entry, get action(): never { throw failure; } };
    logMigrationHistoryAsync({ from } as never, invalid);
    await Promise.resolve();
    expect(log.mock.calls).toEqual([['[SCCM History] Async log failed:', 'database error (code: 42501)']]);
  } finally {
    log.mockRestore();
  }
});
