import { createServer } from 'node:http';
import { NextRequest } from 'next/server';
import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AppDetailPage, { revalidate } from './page';

const source = vi.hoisted(() => ({
  getAppByWingetId: vi.fn(),
  getQaResult: vi.fn(),
  getInstallationChangelog: vi.fn(),
  getVersionInstallerInfo: vi.fn(),
  getPopularApps: vi.fn(),
}));

const cacheOptions = vi.hoisted(() => ({ revalidate: 0 }));
const results = vi.hoisted(() => new Map<string, unknown>());
vi.mock('next/cache', () => ({
  unstable_cache: (read: (category: string) => Promise<unknown>, _keys: string[], options: { revalidate: number }) => {
    cacheOptions.revalidate = options.revalidate;
    return async (category: string) => {
      if (!results.has(category)) results.set(category, await read(category));
      return results.get(category);
    };
  },
}));
vi.mock('@/lib/catalog', () => ({ getCatalogSource: () => source }));
vi.mock('@/lib/rate-limit', () => ({ applyRateLimit: () => null, getIpKey: () => 'test', QA_DETAILS_RATE_LIMIT: {} }));
vi.mock('gt-next', () => ({
  T: ({ children }: { children: ReactNode }) => children,
  Var: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('Unexpected not found'); },
  permanentRedirect: () => { throw new Error('Unexpected redirect'); },
}));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) =>
    React.createElement('a', { href }, children),
}));
vi.mock('@/components/landing/Header', () => ({ Header: () => null }));
vi.mock('@/components/landing/sections/Footer', () => ({ Footer: () => null }));
vi.mock('@/components/AppIcon', () => ({ AppIcon: () => null }));
vi.mock('@/components/catalog/CatalogAppCard', () => ({ CatalogAppCard: ({ app }: { app: { winget_id: string } }) => app.winget_id }));
vi.mock('@/components/catalog/CatalogCta', () => ({ CatalogCta: () => null }));
vi.mock('@/components/qa/QaReportButton', () => ({ QaReportButton: () => null }));

beforeEach(() => {
  results.clear();
  vi.resetAllMocks();
  source.getInstallationChangelog.mockResolvedValue(null);
  source.getPopularApps.mockResolvedValue({ data: [], total: 0 });
  source.getVersionInstallerInfo.mockResolvedValue({
    installer_type: 'msi', silent_args: '/quiet', installer_scope: 'machine',
  });
});

async function renderPage(wingetId: string) {
  source.getAppByWingetId.mockResolvedValue({
    app: { winget_id: wingetId, name: 'Fixture app', publisher: 'Fixture publisher',
      latest_version: '1.0', description: 'Fixture description', category: 'utilities',
      app_source: 'win32', is_verified: true, is_locale_variant: false },
    versions: ['1.0'],
  });
  return renderToStaticMarkup(await AppDetailPage({ params: Promise.resolve({ wingetId }) }));
}

describe('related apps', () => {
  const data = Array.from({ length: 7 }, (_, i) => ({ winget_id: 'Related.' + i }));

  beforeEach(() => {
    source.getQaResult.mockResolvedValue(null);
    source.getPopularApps.mockResolvedValue({ data });
  });

  it('does not shorten the app page revalidation interval', () => {
    expect(cacheOptions.revalidate).toBeGreaterThanOrEqual(revalidate);
  });

  it('shares seven ranked rows without requesting a total and excludes each current app', async () => {
    const first = await renderPage('Related.0');
    const second = await renderPage('Related.1');
    expect(source.getPopularApps).toHaveBeenCalledTimes(1);
    expect(source.getPopularApps).toHaveBeenCalledWith({
      category: 'utilities', sort: 'popular', limit: 7, offset: 0, skipCount: true,
    });
    expect(first).toContain('Related.1Related.2Related.3Related.4Related.5Related.6');
    expect(second).toContain('Related.0Related.2Related.3Related.4Related.5Related.6');
  });

  it('coalesces concurrent misses', async () => {
    await Promise.all([renderPage('A'), renderPage('B')]);
    expect(source.getPopularApps).toHaveBeenCalledTimes(1);
  });

  it.each(['null', 'throw'])('retries a failed read (%s) on the next page', async failure => {
    if (failure === 'null') source.getPopularApps.mockResolvedValueOnce(null);
    else source.getPopularApps.mockRejectedValueOnce(new Error('unavailable'));
    expect(await renderPage('A')).not.toContain('Related.0');
    expect(results.size).toBe(0);
    expect(await renderPage('B')).toContain('Related.0');
    expect(results.size).toBe(1);
  });
});

describe('catalog QA result availability', () => {
  it('shows a reviewed run scope without inventing a publisher label', async () => {
    source.getQaResult.mockResolvedValue(null);
    source.getVersionInstallerInfo.mockResolvedValue({ installer_scope: null });
    const html = await renderPage('xAI.GrokBot');
    expect(html.replace(/<[^>]*>/g, ' ')).toMatch(/Install scope\s+user/);
    expect(html).not.toContain('Publisher scope');
  });

  it('distinguishes the publisher label from the managed install scope', async () => {
    source.getQaResult.mockResolvedValue(null);
    const html = await renderPage('AppiumDevelopers.AppiumInspector');
    expect(html.replace(/<[^>]*>/g, ' ')).toMatch(/Publisher scope\s+machine\s+Install scope\s+user/);
  });

  it('shows a rejected lookup as unavailable rather than claiming no QA run', async () => {
    source.getQaResult.mockRejectedValue(new Error('PRIVATE_QA_FAILURE_SENTINEL'));
    const html = await renderPage('Fixture.Unavailable');
    expect(html).toContain('QA results are temporarily unavailable.');
    expect(html).toContain('Values come from the WinGet community manifest.');
    expect(html).not.toContain('has not completed an IntuneGet QA run');
    expect(html).not.toContain('PRIVATE_QA_FAILURE_SENTINEL');
    expect(html).not.toContain('Tested by IntuneGet QA');
    expect(source.getQaResult).toHaveBeenCalledTimes(1);
  });

  it.each(['page', 'route'] as const)('reports unavailable QA on the %s when the block read fails', async target => {
    const id = 'Fixture.Unavailable';
    let blockReads = 0;
    const server = createServer((request, response) => {
      const table = request.url?.split('?')[0].split('/').pop();
      response.setHeader('Content-Type', 'application/json');
      if (table === 'qa_package_blocks') {
        blockReads++;
        response.writeHead(400).end(JSON.stringify({ message: 'Block read failed' }));
      } else {
        response.end(JSON.stringify(table === 'qa_results' ? {
          winget_id: id, outcome: 'Passed', tested_version: '1.0', architecture: 'x64',
          installer_sha256: 'A'.repeat(64), virustotal_malicious: target === 'route' ? 1 : 0,
        } : []));
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test port');
      vi.resetModules();
      vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:' + address.port);
      vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-key');
      const { SupabaseCatalogSource } = await import('@/lib/catalog/supabase-source');
      const catalog = new SupabaseCatalogSource();
      source.getQaResult.mockImplementation(catalog.getQaResult.bind(catalog));
      if (target === 'page') {
        const html = await renderPage(id);
        expect(html).toContain('QA results are temporarily unavailable.');
        expect(html).not.toContain('has not completed an IntuneGet QA run');
        expect(html).not.toContain('Passed');
      } else {
        const { GET } = await import('@/app/api/apps/[id]/qa/route');
        const response = await GET(new NextRequest('http://localhost/api/apps/' + id + '/qa'), {
          params: Promise.resolve({ id }),
        });
        expect(response.status).toBe(503);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(await response.json()).toEqual({ error: 'QA evidence is temporarily unavailable' });
      }
      expect(blockReads).toBe(1);
    } finally {
      vi.unstubAllEnvs();
      server.close();
    }
  });

  it('keeps the failed outcome visible for a blocked installer', async () => {
    source.getQaResult.mockResolvedValue({
      outcome: 'Failed', deployment_blocked: true, tested_at_utc: '2026-12-01', tested_version: '1.0',
    });
    const html = await renderPage('Fixture.Blocked');
    expect(html).toContain('>Failed<');
    expect(html).not.toContain('QA Blocked');
  });

  it('keeps the existing copy for a successful empty lookup', async () => {
    source.getQaResult.mockResolvedValue(null);
    const html = await renderPage('Fixture.Missing');
    expect(html).toContain('This app has not completed an IntuneGet QA run yet.');
    expect(html).not.toContain('QA results are temporarily unavailable.');
  });

  it.each([[0, 'QA Blocked'], [1, 'VirusTotal flagged']] as const)(
    'shows the warning for a blocked installer with %i malicious detections', async (count, label) => {
      source.getQaResult.mockResolvedValue({
        outcome: 'Passed', deployment_blocked: true, virustotal_malicious: count, tested_at_utc: '2026-12-01', tested_version: '1.0',
        install_command: 'BLOCKED_INSTALL_SENTINEL',
      });
      const html = await renderPage('Fixture.Blocked');
      expect(html).toContain(label);
      expect(html).not.toContain('Passed');
      expect(html).not.toContain('BLOCKED_INSTALL_SENTINEL');
    });

  it('keeps verified commands and QA presentation for a passed result', async () => {
    source.getQaResult.mockResolvedValue({
      outcome: 'Passed', tested_version: '1.0', tested_at_utc: '2026-01-01T00:00:00Z',
      installer_type: 'msi', install_command: 'QA_INSTALL_SENTINEL',
      uninstall_command: 'QA_UNINSTALL_SENTINEL',
      effective_configuration: { vendorSilentArguments: '/qa-quiet' },
    });
    const html = await renderPage('Fixture.Passed');
    expect(html).toContain('Commands and arguments were captured during an automated QA install of version');
    expect(html).toContain('QA_INSTALL_SENTINEL');
    expect(html).toContain('QA_UNINSTALL_SENTINEL');
    expect(html).not.toContain('has not completed an IntuneGet QA run');
    expect(html).not.toContain('QA results are temporarily unavailable.');
  });
});
