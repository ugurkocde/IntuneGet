import { Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import QaPage from './page';

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('gt-next', () => ({ T: Fragment }));
vi.mock('@/components/landing/Header', () => ({ Header: () => null }));
vi.mock('@/components/landing/sections/Footer', () => ({ Footer: () => null }));
vi.mock('./QaLiveClient', () => ({ QaLiveClient: () => null }));

afterEach(() => { vi.unstubAllEnvs(); });

it('keeps customer upload availability visible during QA maintenance', async () => {
  vi.stubEnv('QA_LIVE_PUBLIC_ENABLED', 'true');
  vi.stubEnv('QA_MAINTENANCE_MODE', 'true');

  const html = renderToStaticMarkup(await QaPage());
  expect(html).toContain('Customer uploads are available.');
  expect(html).not.toMatch(/\bpaused\b/i);
});
