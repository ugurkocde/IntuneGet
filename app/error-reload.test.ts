import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DashboardRouteError } from '@/components/dashboard/DashboardRouteError';
import { reportPageError } from '@/lib/logging/report-page-error';
import ErrorBoundary from './error';
import GlobalError from './global-error';

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useEffect: (effect: () => void) => effect(),
}));
vi.mock('@/components/landing/Header', () => ({ Header: () => null }));
vi.mock('@/components/landing/sections/Footer', () => ({ Footer: () => null }));
vi.mock('@/components/dashboard/PageHeader', () => ({ PageHeader: () => null }));
vi.mock('gt-next', () => ({ T: ({ children }: { children: ReactNode }) => children }));
vi.mock('next/link', () => ({ default: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/lib/logging/report-page-error', async original => ({
  ...await original<typeof import('@/lib/logging/report-page-error')>(),
  reportPageError: vi.fn(),
}));

const reload = vi.fn();

beforeEach(() => {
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
  { name: 'root', area: 'root', Boundary: ErrorBoundary },
  { name: 'global', area: 'root', Boundary: GlobalError },
  { name: 'dashboard', area: 'dashboard', Boundary: DashboardRouteError },
])('$name error boundary', ({ area, Boundary }) => {
  function render(error: Error) {
    renderToStaticMarkup(createElement(Boundary, {
      error: Object.assign(error, { digest: '123' }),
      reset: vi.fn(),
      title: 'Dashboard',
      logLabel: 'Dashboard',
    }));
  }

  it('reports a ChunkLoadError before reloading', () => {
    render(Object.assign(new Error('Chunk unavailable'), { name: 'ChunkLoadError' }));

    expect(reportPageError).toHaveBeenCalledWith(area, '123', 'chunk_load');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reportPageError).toHaveBeenCalledBefore(reload);
  });

  it('reports a TypeError without reloading', () => {
    render(new TypeError('Invalid value'));

    expect(reportPageError).toHaveBeenCalledWith(area, '123', 'type_error');
    expect(reload).not.toHaveBeenCalled();
  });
});
