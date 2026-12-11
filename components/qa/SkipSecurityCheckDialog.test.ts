// @vitest-environment happy-dom
import { createElement, act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

vi.mock('gt-next', () => ({
  T: ({ children }: { children: ReactNode }) => children,
  Var: ({ children }: { children: ReactNode }) => children,
}));

import { SkipSecurityCheckDialog } from './SkipSecurityCheckDialog';

describe('SkipSecurityCheckDialog', () => {
  it('displays VirusTotal findings, requires explicit checkbox confirmation, and contains no em/en dashes', async () => {
    const onConfirm = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const hash = 'bf7e929294f116077806470c0b0cfb2be0c689db653d56b3d19c14ef878b485c';
    await act(async () => {
      root.render(
        createElement(SkipSecurityCheckDialog, {
          open: true,
          onOpenChange: vi.fn(),
          displayName: 'Example Suite',
          version: '6.11.0.478.6',
          architecture: 'x86',
          findings: {
            malicious: 3,
            suspicious: 0,
            totalEngines: 57,
            analyzedAt: '2026-10-22T12:00:00.000Z',
            reportUrl: `https://www.virustotal.com/gui/file/${hash}`,
          },
          onConfirm,
        })
      );
    });

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement | null;
    expect(dialog).not.toBeNull();
    const text = dialog!.textContent ?? '';
    expect(text).toContain('Skip security check and continue?');
    expect(text).toContain('Example Suite');
    expect(text).toContain('6.11.0.478.6');
    expect(text).toContain('3');
    expect(text).toContain('57');
    expect(text).not.toMatch(/[\u2013\u2014]/);

    const reportLink = dialog!.querySelector('a[target="_blank"]') as HTMLAnchorElement | null;
    expect(reportLink?.href).toBe(`https://www.virustotal.com/gui/file/${hash}`);

    const buttons = [...dialog!.querySelectorAll('button')];
    const confirmButton = buttons.find((b) => b.textContent?.includes('Skip security check and continue'))!;
    expect(confirmButton.disabled).toBe(true);

    const checkbox = dialog!.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    await act(async () => {
      checkbox.click();
    });
    expect(checkbox.checked).toBe(true);
    expect(confirmButton.disabled).toBe(false);

    await act(async () => {
      confirmButton.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('shows a plain note and offers no skip action when unavailable', async () => {
    const onConfirm = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(SkipSecurityCheckDialog, {
          open: true,
          onOpenChange: vi.fn(),
          displayName: 'Example Suite',
          version: '6.11.0.478.6',
          architecture: 'x86',
          unavailable: true,
          error: 'Stale generic failure',
          onConfirm,
        })
      );
    });

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement | null;
    expect(dialog).not.toBeNull();
    const text = dialog!.textContent ?? '';
    expect(text).toContain('Skipping a security hold is not available right now');
    expect(text).toContain('This job stays on hold');
    expect(text).not.toContain('Stale generic failure');
    expect(text).not.toMatch(/[\u2013\u2014]/);

    expect(dialog!.querySelector('input[type="checkbox"]')).toBeNull();
    expect(dialog!.querySelector('[role="alert"]')).toBeNull();
    const buttonLabels = [...dialog!.querySelectorAll('button')].map((b) => b.textContent ?? '');
    expect(buttonLabels.some((label) => label.includes('Skip security check and continue'))).toBe(false);
    expect(buttonLabels.some((label) => label.includes('Close'))).toBe(true);
    expect(onConfirm).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
