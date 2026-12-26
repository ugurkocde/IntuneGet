import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useEffect: (effect: () => void) => effect(),
}));
vi.mock('@/components/landing/Header', () => ({ Header: () => null }));
vi.mock('@/components/landing/sections/Footer', () => ({ Footer: () => null }));
vi.mock('@/components/dashboard/PageHeader', () => ({ PageHeader: () => null }));
vi.mock('gt-next', () => ({ T: ({ children }: { children: ReactNode }) => children }));
vi.mock('next/link', () => ({ default: ({ children }: { children: ReactNode }) => children }));

const reload = vi.fn();
const send = vi.fn().mockResolvedValue(undefined);

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('fetch', send);
  vi.clearAllMocks();
  vi.stubGlobal('window', {
    sessionStorage: { getItem: () => null, setItem: vi.fn() },
    location: { reload },
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each([
  { name: 'root', area: 'root', load: async () => (await import('./error')).default },
  { name: 'global', area: 'root', load: async () => (await import('./global-error')).default },
  { name: 'dashboard', area: 'dashboard', load: async () => (await import('@/components/dashboard/DashboardRouteError')).DashboardRouteError },
])('$name error boundary', ({ area, load }) => {
  async function render(error: unknown) {
    const Boundary = await load();
    return renderToStaticMarkup(createElement(Boundary, {
      error: error instanceof Error ? Object.assign(error, { digest: '123' }) : error as Error,
      reset: vi.fn(),
      title: 'Dashboard',
      logLabel: 'Dashboard',
    }));
  }

  it.each([null, undefined, 'private text', {}, { message: 429 }])(
    'renders the fallback and reports non_error for %j',
    async value => {
      expect(await render(value)).toMatch(/try again/i);
      expect(send).toHaveBeenCalledTimes(1);
      expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({
        event: 'page_error', area, kind: 'non_error',
      });
      expect(reload).not.toHaveBeenCalled();
    },
  );

  it('reports a ChunkLoadError before reloading', async () => {
    await render(Object.assign(new Error('Chunk unavailable'), { name: 'ChunkLoadError' }));

    expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({
      event: 'page_error', area, digest: '123', kind: 'chunk_load', reload: 'first',
    });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledBefore(reload);
  });

  it('reports a TypeError without reloading', async () => {
    await render(new TypeError('Invalid value'));

    expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({
      event: 'page_error', area, digest: '123', kind: 'type_error',
    });
    expect(reload).not.toHaveBeenCalled();
  });
});
