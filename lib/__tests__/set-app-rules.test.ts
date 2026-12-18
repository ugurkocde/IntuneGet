import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAppRules } from '@/lib/intune-api';
import type { Win32LobAppRule } from '@/types/intune';

describe('setAppRules (issue 1985)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const rules: Win32LobAppRule[] = [
    { '@odata.type': '#microsoft.graph.win32LobAppFileSystemRule', ruleType: 'detection' },
    { '@odata.type': '#microsoft.graph.win32LobAppRegistryRule', ruleType: 'requirement' },
  ];

  for (const appType of ['#microsoft.graph.win32LobApp', '#microsoft.graph.win32CatalogApp'] as const) {
    it(`sends the app's own derived type ${appType} alongside rules`, async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
      vi.stubGlobal('fetch', fetchMock);

      await setAppRules('token', 'app-1', appType, rules);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://graph.microsoft.com/beta/deviceAppManagement/mobileApps/app-1');
      expect(init.method).toBe('PATCH');
      expect(JSON.parse(init.body as string)).toEqual({ '@odata.type': appType, rules });
      expect(init.signal).toBeInstanceOf(AbortSignal);
    });
  }

  it('throws without leaking the Graph response body on failure', async () => {
    const json = vi.fn();
    const text = vi.fn();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 400, json, text }));

    await expect(setAppRules('token', 'app-1', '#microsoft.graph.win32LobApp', rules)).rejects.toThrow(
      'Failed to update app requirement rules'
    );
    expect(json).not.toHaveBeenCalled();
    expect(text).not.toHaveBeenCalled();
  });
});
