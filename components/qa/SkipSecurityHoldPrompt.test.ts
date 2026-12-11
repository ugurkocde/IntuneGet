// @vitest-environment happy-dom
import { createElement, act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

vi.mock('gt-next', () => ({
  T: ({ children }: { children: ReactNode }) => children,
  Var: ({ children }: { children: ReactNode }) => children,
}));

import { SkipSecurityHoldPrompt } from './SkipSecurityHoldPrompt';

async function renderPrompt(props: { variant: 'findings' | 'standalone'; unavailable: boolean; onRequest: () => void }) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(SkipSecurityHoldPrompt, props));
  });
  return {
    container,
    cleanup: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe('SkipSecurityHoldPrompt', () => {
  it.each(['findings', 'standalone'] as const)(
    'offers the skip action when available (%s)',
    async (variant) => {
      const onRequest = vi.fn();
      const { container, cleanup } = await renderPrompt({ variant, unavailable: false, onRequest });

      const button = [...container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Skip security check and continue')
      );
      expect(button).toBeDefined();
      expect(container.querySelector('[role="note"]')).toBeNull();

      await act(async () => button!.click());
      expect(onRequest).toHaveBeenCalledTimes(1);
      await cleanup();
    }
  );

  it.each(['findings', 'standalone'] as const)(
    'hides the skip action and shows a plain note when unavailable (%s)',
    async (variant) => {
      const onRequest = vi.fn();
      const { container, cleanup } = await renderPrompt({ variant, unavailable: true, onRequest });

      expect(container.querySelector('button')).toBeNull();
      expect(container.textContent).not.toContain('Skip security check and continue');
      const note = container.querySelector('[role="note"]');
      expect(note?.textContent).toContain('Skipping a security hold is not available right now');
      expect(note?.textContent).toContain('This job stays on hold');
      expect(container.textContent).not.toMatch(/[\u2013\u2014]/);
      expect(onRequest).not.toHaveBeenCalled();
      await cleanup();
    }
  );
});
