import { afterEach, expect, it, vi } from 'vitest';
import { getEntraIDGroups } from './intune-api';

afterEach(() => vi.unstubAllGlobals());

const groupsUrl = 'https://graph.microsoft.com/beta/groups?%24select=id%2CdisplayName%2Cdescription%2CsecurityEnabled&%24top=50';

it.each([
  ['R&D "x\\y"', '&%24search=%22displayName%3AR%26D+%5C%22x%5C%5Cy%5C%22%22'],
  ['a#b', '&%24search=%22displayName%3Aa%23b%22'],
  ['a+b', '&%24search=%22displayName%3Aa%2Bb%22'],
  ['  Finance  ', '&%24search=%22displayName%3AFinance%22'],
  ['   ', ''],
])('sends the expected Graph group query for %j', async (search, suffix) => {
  const fetchGroups = vi.fn().mockResolvedValue(Response.json({ value: [] }));
  vi.stubGlobal('fetch', fetchGroups);

  await getEntraIDGroups('graph-token', search);

  expect(fetchGroups).toHaveBeenCalledWith(groupsUrl + suffix, {
    headers: { Authorization: 'Bearer graph-token', ConsistencyLevel: 'eventual' },
  });
});

it('preserves the Graph status on a failed group search', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 400 })));

  await expect(getEntraIDGroups('graph-token', 'Finance')).rejects.toMatchObject({ status: 400 });
});
