// @vitest-environment jsdom
import {
  clickSubmit,
  flush,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from './i18n';
import { ThemeProvider } from './themeContext';
import {
  hasOpenOverlay,
  overlayStack,
  registerOverlay,
} from './components/overlays/overlay-stack';

const { DialogShell } = await vi.importActual<
  typeof import('./components/dialogs/DialogShell')
>('./components/dialogs/DialogShell');

const extraRoots: Array<{ root: Root; host: HTMLDivElement }> = [];

afterEach(() => {
  while (extraRoots.length > 0) {
    const entry = extraRoots.pop()!;
    act(() => entry.root.unmount());
    entry.host.remove();
  }
  overlayStack.clear();
});

function pressWindowEscape(): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    window.dispatchEvent(event);
  });
  return event;
}

async function dispatchEscapeOn(target: Element | null): Promise<void> {
  await act(async () => {
    target?.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
    await Promise.resolve();
  });
  await flush();
}

function installDockMatchMedia(initial: boolean) {
  const dockQuery = '(min-width: 1001px)';
  let dockMatches = initial;
  const dockChangeListeners = new Set<(event: { matches: boolean }) => void>();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query === dockQuery ? dockMatches : query.includes('min-width'),
      media: query,
      addEventListener: vi.fn((type: string, handler: unknown) => {
        if (type === 'change' && query === dockQuery) {
          dockChangeListeners.add(
            handler as (event: { matches: boolean }) => void,
          );
        }
      }),
      removeEventListener: vi.fn((type: string, handler: unknown) => {
        if (type === 'change' && query === dockQuery) {
          dockChangeListeners.delete(
            handler as (event: { matches: boolean }) => void,
          );
        }
      }),
    })),
  });
  return {
    set(next: boolean) {
      dockMatches = next;
      act(() => {
        dockChangeListeners.forEach((handler) => handler({ matches: next }));
      });
    },
  };
}

async function openDockedPanelAndMountDialog(dismissible = true) {
  const dockMedia = installDockMatchMedia(true);
  const { container } = renderApp();
  await flush();

  act(() => {
    container
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Toggle right panel"]',
      )
      ?.click();
  });
  await flush();
  expect(
    container.querySelector('[class*="artifactPanelDock"]'),
  ).not.toBeNull();

  const dialogHost = document.createElement('div');
  document.body.appendChild(dialogHost);
  const dialogRoot = createRoot(dialogHost);
  extraRoots.push({ root: dialogRoot, host: dialogHost });
  const onDialogClose = vi.fn(() => {
    act(() => {
      dialogRoot.render(null);
    });
  });
  act(() => {
    dialogRoot.render(
      <I18nProvider language="en">
        <ThemeProvider value="dark">
          <DialogShell
            title="Handover modal"
            dismissible={dismissible}
            onClose={onDialogClose}
          >
            <button type="button" data-testid="handover-modal-btn">
              ok
            </button>
          </DialogShell>
        </ThemeProvider>
      </I18nProvider>,
    );
  });
  await flush();
  expect(hasOpenOverlay('modal')).toBe(true);

  // Cross the dock breakpoint: the dock unmounts and the floating drawer
  // mounts after the already-open dialog.
  dockMedia.set(false);
  await flush();
  expect(container.querySelector('[class*="artifactPanelDock"]')).toBeNull();
  expect(hasOpenOverlay('drawer')).toBe(true);
  return { onDialogClose };
}

const ARTIFACT_DRAWER_ASIDE =
  '[data-web-shell-portal-root] aside[aria-label="Right panel"]';

describe('App overlay stack layering and Escape boundaries', () => {
  it('closes modal -> page in order on Escape without falling through, then allows two-press turn cancel', async () => {
    const { container, rerender } = renderApp();
    await flush();
    mockSessionActions.cancel.mockClear();

    // Open full-view Settings (`activePanel` in band 'page') while a turn is active.
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(hasOpenOverlay('page')).toBe(true);

    testState.sessionHasActivePrompt = true;
    rerender();
    await flush();

    // Mount a DialogShell (`band: 'modal'`) on top of the page panel.
    const dialogHost = document.createElement('div');
    document.body.appendChild(dialogHost);
    const dialogRoot = createRoot(dialogHost);
    extraRoots.push({ root: dialogRoot, host: dialogHost });
    const onDialogClose = vi.fn(() => {
      act(() => {
        dialogRoot.render(null);
      });
    });
    act(() => {
      dialogRoot.render(
        <I18nProvider language="en">
          <ThemeProvider value="dark">
            <DialogShell title="Top modal" onClose={onDialogClose}>
              <button type="button" data-testid="modal-btn">
                ok
              </button>
            </DialogShell>
          </ThemeProvider>
        </I18nProvider>,
      );
    });
    expect(hasOpenOverlay('modal')).toBe(true);

    // 1st Escape inside modal closes ONLY the modal, leaving activePanel open.
    const modalBtn = document.querySelector<HTMLElement>(
      '[data-testid="modal-btn"]',
    )!;
    act(() => {
      modalBtn.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flush();
    expect(onDialogClose).toHaveBeenCalledTimes(1);
    expect(hasOpenOverlay('modal')).toBe(false);
    expect(hasOpenOverlay('page')).toBe(true);
    expect(mockSessionActions.cancel).not.toHaveBeenCalled();

    // Editable input inside activePanel declines Escape without closing page or arming cancel.
    const input = document.createElement('input');
    container.appendChild(input);
    const inputEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      input.dispatchEvent(inputEscape);
    });
    await flush();
    expect(inputEscape.defaultPrevented).toBe(false);
    expect(hasOpenOverlay('page')).toBe(true);
    expect(
      document
        .querySelector('[data-testid="streaming-status"]')
        ?.getAttribute('data-cancel-armed'),
    ).not.toBe('true');
    input.remove();

    // 2nd Escape dispatched directly on window (target === window) closes activePanel cleanly.
    const pageEscape = pressWindowEscape();
    await flush();
    expect(pageEscape.defaultPrevented).toBe(true);
    expect(hasOpenOverlay('page')).toBe(false);
    expect(hasOpenOverlay()).toBe(false);
    expect(mockSessionActions.cancel).not.toHaveBeenCalled();

    // With all overlays closed, two-press Escape in chat arms and cancels the turn.
    const status = () =>
      document.querySelector('[data-testid="streaming-status"]');
    expect(status()?.getAttribute('data-cancel-armed')).toBe('false');
    pressWindowEscape();
    expect(status()?.getAttribute('data-cancel-armed')).toBe('true');
    expect(mockSessionActions.cancel).not.toHaveBeenCalled();
    pressWindowEscape();
    expect(mockSessionActions.cancel).toHaveBeenCalledTimes(1);
  });

  it('orders modal -> floating artifact drawer -> page without letting lower layers steal Escape', async () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });

    const { container } = renderApp();
    await flush();

    // Open the floating artifact drawer (`band: 'drawer'`).
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Toggle right panel"]',
        )
        ?.click();
    });
    await flush();
    expect(hasOpenOverlay('drawer')).toBe(true);

    // Register a higher-band declarative modal above the floating drawer.
    const onModalEscape = vi.fn();
    let unregisterModal = () => {};
    unregisterModal = registerOverlay({
      id: 'declarative-modal-above-drawer',
      band: 'modal',
      onEscape: () => {
        onModalEscape();
        unregisterModal();
      },
    });

    const portal = '[data-web-shell-portal-root]';
    const drawerAside = document.querySelector(
      `${portal} aside[aria-label="Right panel"]`,
    );
    expect(drawerAside).not.toBeNull();

    // Escape dispatched inside the drawer must go to the higher modal first,
    // keeping the floating drawer open.
    await act(async () => {
      drawerAside?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    await flush();
    expect(onModalEscape).toHaveBeenCalledTimes(1);
    expect(hasOpenOverlay('modal')).toBe(false);
    expect(hasOpenOverlay('drawer')).toBe(true);
    expect(
      document.querySelector(`${portal} aside[aria-label="Right panel"]`),
    ).not.toBeNull();

    // Now that the modal is closed, Escape dismisses the floating drawer.
    await act(async () => {
      drawerAside?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    await flush();
    expect(hasOpenOverlay('drawer')).toBe(false);
    expect(hasOpenOverlay()).toBe(false);
  });

  it('disarms a half-armed two-press cancel when an overlay consumes Escape', async () => {
    const { container, rerender } = renderApp();
    await flush();
    mockSessionActions.cancel.mockClear();

    testState.sessionHasActivePrompt = true;
    rerender();
    await flush();

    const status = () =>
      document.querySelector('[data-testid="streaming-status"]');
    pressWindowEscape();
    expect(status()?.getAttribute('data-cancel-armed')).toBe('true');

    // Open activePanel while cancel is armed, then close it with Escape.
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();
    expect(hasOpenOverlay('page')).toBe(true);

    pressWindowEscape();
    await flush();
    expect(hasOpenOverlay('page')).toBe(false);
    expect(status()?.getAttribute('data-cancel-armed')).toBe('false');

    // Next Escape in chat must re-arm rather than immediately cancelling.
    pressWindowEscape();
    expect(status()?.getAttribute('data-cancel-armed')).toBe('true');
    expect(mockSessionActions.cancel).not.toHaveBeenCalled();
  });

  it('disarms a half-armed two-press cancel when a Radix/vaul overlay consumes Escape in document capture', async () => {
    const { rerender } = renderApp();
    await flush();
    mockSessionActions.cancel.mockClear();

    testState.sessionHasActivePrompt = true;
    rerender();
    await flush();

    const status = () =>
      document.querySelector('[data-testid="streaming-status"]');
    pressWindowEscape();
    expect(status()?.getAttribute('data-cancel-armed')).toBe('true');

    // Radix/vaul DismissableLayer prevents default during document capture,
    // so the App's window listener observes a defaultPrevented Escape.
    const consumeAtDocument = (event: KeyboardEvent) => {
      if (event.key === 'Escape') event.preventDefault();
    };
    document.addEventListener('keydown', consumeAtDocument, {
      capture: true,
    });
    const consumed = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      document.body.dispatchEvent(consumed);
    });
    document.removeEventListener('keydown', consumeAtDocument, {
      capture: true,
    });
    await flush();
    expect(consumed.defaultPrevented).toBe(true);
    expect(status()?.getAttribute('data-cancel-armed')).toBe('false');

    // Next Escape in chat must re-arm rather than immediately cancelling.
    pressWindowEscape();
    expect(status()?.getAttribute('data-cancel-armed')).toBe('true');
    expect(mockSessionActions.cancel).not.toHaveBeenCalled();
  });

  it('dismisses a DialogShell then the floating drawer across a dock hand-over', async () => {
    const { onDialogClose } = await openDockedPanelAndMountDialog(true);
    const drawerAside = document.querySelector(ARTIFACT_DRAWER_ASIDE);
    expect(drawerAside).not.toBeNull();

    // The drawer is the highest Radix layer and delegates upward to the modal.
    await dispatchEscapeOn(drawerAside);
    expect(onDialogClose).toHaveBeenCalledTimes(1);
    expect(hasOpenOverlay('modal')).toBe(false);
    expect(hasOpenOverlay('drawer')).toBe(true);
    expect(document.querySelector(ARTIFACT_DRAWER_ASIDE)).not.toBeNull();

    // The modal is gone, so the next Escape dismisses the drawer itself.
    await dispatchEscapeOn(document.querySelector(ARTIFACT_DRAWER_ASIDE));
    expect(hasOpenOverlay('drawer')).toBe(false);
    expect(document.querySelector(ARTIFACT_DRAWER_ASIDE)).toBeNull();
  });

  it('keeps a locked DialogShell and the floating drawer open across a dock hand-over', async () => {
    const { onDialogClose } = await openDockedPanelAndMountDialog(false);
    const drawerAside = document.querySelector(ARTIFACT_DRAWER_ASIDE);
    expect(drawerAside).not.toBeNull();

    await dispatchEscapeOn(drawerAside);
    expect(onDialogClose).not.toHaveBeenCalled();
    expect(hasOpenOverlay('modal')).toBe(true);
    expect(hasOpenOverlay('drawer')).toBe(true);
    expect(document.querySelector(ARTIFACT_DRAWER_ASIDE)).not.toBeNull();

    await dispatchEscapeOn(document.querySelector(ARTIFACT_DRAWER_ASIDE));
    expect(onDialogClose).not.toHaveBeenCalled();
    expect(hasOpenOverlay('modal')).toBe(true);
    expect(hasOpenOverlay('drawer')).toBe(true);
  });
});
