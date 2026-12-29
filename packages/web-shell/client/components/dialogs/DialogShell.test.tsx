// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StrictMode, act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { ThemeProvider } from '../../themeContext';
import {
  dispatchOverlayEscape,
  hasOpenOverlay,
  overlayStack,
  registerOverlay,
} from '../overlays/overlay-stack';
import { DialogShell } from './DialogShell';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function render(showBottom: boolean, onTopClose = vi.fn()) {
  root!.render(
    <I18nProvider language="en">
      <ThemeProvider value="dark">
        {showBottom && (
          <DialogShell title="Bottom" onClose={vi.fn()}>
            <button type="button">bottom</button>
          </DialogShell>
        )}
        <DialogShell title="Top" onClose={onTopClose}>
          <button type="button" data-testid="top-focus">
            top
          </button>
        </DialogShell>
      </ThemeProvider>
    </I18nProvider>,
  );
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  overlayStack.clear();
});

describe('DialogShell', () => {
  it('restores focus to the remaining top shell when a lower shell unmounts', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => render(true));
    const topButton = document.querySelector<HTMLElement>(
      '[data-testid="top-focus"]',
    )!;
    document.querySelector<HTMLElement>('button:not([data-testid])')!.focus();

    act(() => render(false));

    expect(document.activeElement).toBe(topButton);
  });

  it('leaves an IME Escape event unhandled', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onClose = vi.fn();

    act(() => render(false, onClose));
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      isComposing: true,
      key: 'Escape',
    });
    const target = document.querySelector<HTMLElement>(
      '[data-testid="top-focus"]',
    )!;
    act(() => target.dispatchEvent(event));

    expect(event.defaultPrevented).toBe(false);
    expect(event.key).toBe('Escape');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes once when the backdrop is clicked', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onClose = vi.fn();

    act(() => render(false, onClose));
    const backdrop = document.querySelector<HTMLElement>(
      '[data-slot="dialog-overlay"]',
    )!;
    act(() => {
      backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays open when a drag starts in the panel and ends on the backdrop', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onClose = vi.fn();

    act(() => render(false, onClose));
    const backdrop = document.querySelector<HTMLElement>(
      '[data-slot="dialog-overlay"]',
    )!;
    const panel = document.querySelector<HTMLElement>('[role="dialog"]')!;
    act(() => {
      panel.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      panel.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onClose).not.toHaveBeenCalled();
  });

  it('ignores backdrop clicks and Escape when not dismissible', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onClose = vi.fn();

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ThemeProvider value="dark">
            <DialogShell title="Locked" onClose={onClose} dismissible={false}>
              <button type="button" data-testid="locked-focus">
                locked
              </button>
            </DialogShell>
          </ThemeProvider>
        </I18nProvider>,
      );
    });

    const backdrop = document.querySelector<HTMLElement>(
      '[data-slot="dialog-overlay"]',
    )!;
    act(() => {
      backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    const target = document.querySelector<HTMLElement>(
      '[data-testid="locked-focus"]',
    )!;
    act(() =>
      target.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'Escape',
        }),
      ),
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it('can be dismissed through overlay stack delegation only when dismissible', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onClose = vi.fn();

    act(() => render(false, onClose));
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'Escape',
    });
    expect(dispatchOverlayEscape(event)).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ThemeProvider value="dark">
            <DialogShell title="Locked" onClose={onClose} dismissible={false}>
              <button type="button">locked</button>
            </DialogShell>
          </ThemeProvider>
        </I18nProvider>,
      );
    });
    const lockedEvent = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'Escape',
    });
    expect(dispatchOverlayEscape(lockedEvent)).toBe(false);
    expect(lockedEvent.defaultPrevented).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('sizes the auto dialog to its content instead of a fixed step', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ThemeProvider value="dark">
            <DialogShell title="Auto" size="auto" onClose={vi.fn()}>
              <button type="button">body</button>
            </DialogShell>
          </ThemeProvider>
        </I18nProvider>,
      );
    });

    const panel = document.querySelector<HTMLElement>(
      '[data-web-shell-dialog]',
    )!;
    // tailwind-merge has to drop DialogContent's base `w-full`, or the panel
    // stays full-width and never tracks the content.
    expect(panel.className).toContain('w-max');
    expect(panel.className).not.toContain('w-full');
    // The floor has to subtract the same gutter the surviving base ceiling
    // (`max-w-[calc(100%-2rem)]`) reserves. twMerge keeps both classes, and
    // below `sm:` a bare `min(100%,560px)` floor outranks that ceiling, so the
    // panel would render flush to both screen edges on a phone.
    expect(panel.className).toContain('min-w-[min(calc(100%-2rem),560px)]');
    expect(panel.className).not.toContain('min-w-[min(100%,560px)]');
    expect(panel.className).toContain('max-w-[calc(100%-2rem)]');
    expect(panel.className).toContain(
      'sm:max-w-[min(calc(100vw-2rem),1120px)]',
    );
    expect(panel.className).not.toContain('sm:max-w-sm');
  });

  it('keeps fixed sizes full-width up to their cap', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ThemeProvider value="dark">
            <DialogShell title="Large" size="lg" onClose={vi.fn()}>
              <button type="button">body</button>
            </DialogShell>
          </ThemeProvider>
        </I18nProvider>,
      );
    });

    const panel = document.querySelector<HTMLElement>(
      '[data-web-shell-dialog]',
    )!;
    expect(panel.className).toContain('w-full');
    expect(panel.className).toContain('sm:max-w-[720px]');
    expect(panel.className).not.toContain('w-max');
  });

  it('uses expand and shrink icons for fullscreen', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ThemeProvider value="dark">
            <DialogShell title="Fullscreen" allowFullscreen onClose={vi.fn()}>
              body
            </DialogShell>
          </ThemeProvider>
        </I18nProvider>,
      );
    });

    const toggle = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Fullscreen"]',
    )!;
    const panel = document.querySelector<HTMLElement>(
      '[data-web-shell-dialog]',
    )!;
    expect(toggle.querySelector('.lucide-expand')).not.toBeNull();
    expect(panel.hasAttribute('data-fullscreen')).toBe(false);

    act(() => toggle.click());

    expect(
      document
        .querySelector('button[aria-label="Exit fullscreen"]')
        ?.querySelector('.lucide-shrink'),
    ).not.toBeNull();
    expect(
      Array.from(
        document.querySelectorAll<HTMLElement>('[data-web-shell-dialog]'),
      ).some((candidate) => candidate.hasAttribute('data-fullscreen')),
    ).toBe(true);

    act(() =>
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Exit fullscreen"]',
        )!
        .click(),
    );
    expect(
      Array.from(
        document.querySelectorAll<HTMLElement>('[data-web-shell-dialog]'),
      ).every((candidate) => !candidate.hasAttribute('data-fullscreen')),
    ).toBe(true);
  });

  // Collapse formatter whitespace (including the spaces Prettier leaves
  // inside wrapped min()/calc() values) so the pins track the expressions,
  // not the line breaks.
  const normalizedCss = () =>
    readFileSync(resolve(__dirname, 'DialogShell.module.css'), 'utf8')
      .replace(/\s+/g, ' ')
      .replace(/\( /g, '(')
      .replace(/ \)/g, ')');

  it('keeps the fullscreen panel height on the dynamic viewport', () => {
    expect(normalizedCss()).toMatch(
      /@supports \(height: 100dvh\) \{[\s\S]*?\.viewportPanel\[data-fullscreen\] \{ height: calc\(100dvh - 32px - var\(--web-shell-visual-viewport-inset-bottom, 0px\)\); max-height: calc\(100dvh - 32px - var\(--web-shell-visual-viewport-inset-bottom, 0px\)\);/,
    );
  });

  it('reserves the software-keyboard inset in the panel height caps', () => {
    const css = normalizedCss();
    expect(css).toMatch(
      /\.viewportPanel \{ max-height: min\(80vh, calc\(100vh - 48px - var\(--web-shell-visual-viewport-inset-bottom, 0px\)\)\); \}/,
    );
    expect(css).toMatch(
      /@supports \(height: 100dvh\) \{ \.viewportPanel \{ max-height: min\(80dvh, calc\(100dvh - 48px - var\(--web-shell-visual-viewport-inset-bottom, 0px\)\)\); \}/,
    );
  });

  it('reserves the inset in the base vh fullscreen pair too', () => {
    expect(normalizedCss()).toMatch(
      /\.viewportPanel\[data-fullscreen\] \{ height: calc\(100vh - 32px - var\(--web-shell-visual-viewport-inset-bottom, 0px\)\); max-height: calc\(100vh - 32px - var\(--web-shell-visual-viewport-inset-bottom, 0px\)\); \}/,
    );
  });

  it('yields Escape to a higher-priority non-Radix popup or modal in the overlay stack', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onDialogClose = vi.fn();

    act(() => render(false, onDialogClose));

    // A non-Radix popup above the DialogShell must consume Escape first.
    const onPopupEscape = vi.fn();
    let unregisterPopup = () => {};
    unregisterPopup = registerOverlay({
      id: 'custom-popup',
      band: 'popup',
      onEscape: () => {
        onPopupEscape();
        unregisterPopup();
      },
    });

    const target = document.querySelector<HTMLElement>(
      '[data-testid="top-focus"]',
    )!;
    act(() => {
      target.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'Escape',
        }),
      );
    });
    expect(onPopupEscape).toHaveBeenCalledTimes(1);
    expect(onDialogClose).not.toHaveBeenCalled();

    // A non-dismissible higher layer blocks Escape without dismissing DialogShell.
    const unregisterLocked = registerOverlay({
      id: 'locked-modal',
      band: 'modal',
      dismissOnEscape: false,
    });
    act(() => {
      target.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'Escape',
        }),
      );
    });
    expect(onDialogClose).not.toHaveBeenCalled();
    unregisterLocked();

    // Once higher overlays close, Escape dismisses DialogShell itself.
    act(() => {
      target.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'Escape',
        }),
      );
    });
    expect(onDialogClose).toHaveBeenCalledTimes(1);
  });

  it('closes stacked DialogShells in LIFO order, restores modalRestoreFocusRef, and stays clean under StrictMode', () => {
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.textContent = 'Trigger';
    document.body.appendChild(trigger);
    const restoreRef = createRef<HTMLElement | null>();
    restoreRef.current = trigger;

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onBottomClose = vi.fn();
    const onTopClose = vi.fn();

    const renderStack = (showTop: boolean, showBottom: boolean) => {
      root!.render(
        <StrictMode>
          <I18nProvider language="en">
            <ThemeProvider value="dark">
              {showBottom && (
                <DialogShell
                  title="Bottom"
                  modalRestoreFocusRef={restoreRef}
                  onClose={onBottomClose}
                >
                  <button type="button" data-testid="bottom-focus">
                    bottom
                  </button>
                </DialogShell>
              )}
              {showTop && (
                <DialogShell title="Top" onClose={onTopClose}>
                  <button type="button" data-testid="top-focus">
                    top
                  </button>
                </DialogShell>
              )}
            </ThemeProvider>
          </I18nProvider>
        </StrictMode>,
      );
    };

    try {
      act(() => renderStack(true, true));
      expect(hasOpenOverlay('modal')).toBe(true);

      const topButton = document.querySelector<HTMLElement>(
        '[data-testid="top-focus"]',
      )!;
      act(() => {
        topButton.dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            cancelable: true,
            key: 'Escape',
          }),
        );
      });
      expect(onTopClose).toHaveBeenCalledTimes(1);
      expect(onBottomClose).not.toHaveBeenCalled();

      // Unmounting Top restores focus to Bottom.
      act(() => renderStack(false, true));
      const bottomButton = document.querySelector<HTMLElement>(
        '[data-testid="bottom-focus"]',
      )!;
      expect(document.activeElement).toBe(bottomButton);

      // Next Escape closes Bottom.
      act(() => {
        bottomButton.dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            cancelable: true,
            key: 'Escape',
          }),
        );
      });
      expect(onBottomClose).toHaveBeenCalledTimes(1);

      // Unmounting the last shell restores focus to modalRestoreFocusRef and empties the stack.
      act(() => renderStack(false, false));
      expect(hasOpenOverlay('modal')).toBe(false);
      expect(document.activeElement).toBe(trigger);
    } finally {
      trigger.remove();
    }
  });
});
