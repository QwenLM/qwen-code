// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { type App, renderApp, flush } from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';

// Split View toggle chords, split out of the oversized view-navigation suite.
describe('App Split View toggle shortcut', () => {
  const OVERVIEW_PANEL =
    '[data-testid="inline-panel"][aria-label="Session Overview"]';
  const SPLIT_VIEW_PAGE = '[data-testid="split-view-page"]';
  const VIEW_SIDEBAR: React.ComponentProps<typeof App>['sidebar'] = {
    enabled: true,
    footer: { items: ['sessionsOverview', 'splitView'] },
  };
  const OVERVIEW_CHORD: KeyboardEventInit = {
    key: 'O',
    code: 'KeyO',
    metaKey: true,
    shiftKey: true,
  };
  const SPLIT_CHORD: KeyboardEventInit = {
    key: '\\',
    code: 'Backslash',
    ctrlKey: true,
  };

  function renderViewApp(props: React.ComponentProps<typeof App> = {}) {
    return renderApp({ sidebar: VIEW_SIDEBAR, ...props });
  }

  async function press(
    init: KeyboardEventInit,
    target: EventTarget = window,
  ): Promise<KeyboardEvent> {
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      ...init,
    });
    await act(async () => {
      target.dispatchEvent(event);
      await Promise.resolve();
    });
    return event;
  }

  function stubLargeScreen(large: boolean): void {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: large && query.includes('min-width'),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
  }

  it('toggles split view off on a second Cmd/Ctrl+\\ press and returns to chat', async () => {
    stubLargeScreen(true);
    const { container } = renderViewApp();
    await flush();
    expect(
      container
        .querySelector('[data-testid="chat-pane-container"]')
        ?.hasAttribute('data-web-shell-chat-pane'),
    ).toBe(true);
    const openEvent = await press(SPLIT_CHORD);
    expect(openEvent.defaultPrevented).toBe(true);
    expect(container.querySelector(SPLIT_VIEW_PAGE)).not.toBeNull();

    const closeEvent = await press(SPLIT_CHORD);
    expect(closeEvent.defaultPrevented).toBe(true);
    expect(container.querySelector(SPLIT_VIEW_PAGE)).toBeNull();
    expect(container.querySelector(OVERVIEW_PANEL)).toBeNull();
  });

  it('toggles split view back to Session Overview when Cmd/Ctrl+\\ was pressed there', async () => {
    stubLargeScreen(true);
    const { container } = renderViewApp();
    await flush();
    await press(OVERVIEW_CHORD);
    expect(container.querySelector(OVERVIEW_PANEL)).not.toBeNull();

    await press(SPLIT_CHORD);
    expect(container.querySelector(SPLIT_VIEW_PAGE)).not.toBeNull();
    expect(container.querySelector(OVERVIEW_PANEL)).toBeNull();

    await press(SPLIT_CHORD);
    expect(container.querySelector(SPLIT_VIEW_PAGE)).toBeNull();
    expect(container.querySelector(OVERVIEW_PANEL)).not.toBeNull();
  });

  it('does not toggle split view off while a modal dialog is open', async () => {
    stubLargeScreen(true);
    const { container } = renderViewApp();
    await flush();
    await press(SPLIT_CHORD);
    expect(container.querySelector(SPLIT_VIEW_PAGE)).not.toBeNull();

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('data-slot', 'dialog-content');
    dialog.setAttribute('data-state', 'open');
    document.body.appendChild(dialog);
    try {
      const event = await press(SPLIT_CHORD);
      expect(event.defaultPrevented).toBe(false);
      expect(container.querySelector(SPLIT_VIEW_PAGE)).not.toBeNull();
    } finally {
      dialog.remove();
    }
  });
});
