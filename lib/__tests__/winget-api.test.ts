import { afterEach, expect, it, vi } from 'vitest';
import { getInstallationChangelog, searchPackages } from '../winget-api';

const source = vi.hoisted(() => ({ searchApps: vi.fn(), getInstallationChangelog: vi.fn() }));
vi.mock('../catalog', () => ({ getCatalogSource: () => source }));

afterEach(() => vi.restoreAllMocks());

it('redacts database errors returned by search and thrown by changelog lookup', async () => {
  const error = { code: '42501', message: 'private message', details: 'private details', hint: 'private hint' };
  source.searchApps.mockResolvedValueOnce({ data: null, error });
  source.getInstallationChangelog.mockRejectedValueOnce(error);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});

  await expect(searchPackages('Example')).resolves.toEqual([]);
  await expect(getInstallationChangelog('Example.App')).resolves.toBeNull();
  expect(log.mock.calls).toEqual([
    ['Search error:', 'database error (code: 42501)'],
    ['Error getting installation changelog:', 'database error (code: 42501)'],
  ]);
});

it('logs and rethrows an ordinary search error unchanged', async () => {
  const error = new Error('network unavailable');
  source.searchApps.mockRejectedValueOnce(error);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});

  await expect(searchPackages('Example')).rejects.toBe(error);
  expect(log.mock.calls[0][1]).toBe(error);
});
