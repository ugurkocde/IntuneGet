// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CategoryConfig } from './CategoryConfig';

vi.mock('@/hooks/useMicrosoftAuth', () => {
  const getAccessToken = async () => 'fixture-token';
  return { useMicrosoftAuth: () => ({ getAccessToken }) };
});

vi.mock('@/hooks/useMspOptional', () => ({
  useMspOptional: () => ({ isMspUser: false, selectedTenantId: null }),
}));

it('stops after a failed automatic load and allows loading on retry and re-enable', async () => {
  const category = { id: 'fixture-category', displayName: 'Productivity' };
  const error = 'Failed to load Intune categories';
  const fetchCategories = vi.fn(async () => Response.json({
    categories: [category, { id: 'fixture-second-category', displayName: 'Security' }],
  }))
    .mockResolvedValueOnce(Response.json({ error }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ error }, { status: 500 }));
  vi.stubGlobal('fetch', fetchCategories);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onChange = vi.fn();

  try {
    await act(async () => {
      root.render(createElement(CategoryConfig, { categories: [category], onChange }));
    });

    expect(fetchCategories).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain(error);

    const retry = host.querySelector<HTMLButtonElement>('button[title="Refresh categories"]');
    expect(retry?.disabled).toBe(false);
    await act(async () => retry!.click());
    expect(fetchCategories).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain(error);

    const toggle = host.querySelector('button')!;
    await act(async () => toggle.click());
    expect(fetchCategories).toHaveBeenCalledTimes(2);

    await act(async () => toggle.click());
    expect(fetchCategories).toHaveBeenCalledTimes(3);
    expect(host.textContent).toContain('Security');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
