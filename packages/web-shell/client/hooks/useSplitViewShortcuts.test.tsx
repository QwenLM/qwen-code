// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebShellPortalRootContext } from '../portalRoot';
import {
  useSplitViewShortcuts,
  type UseSplitViewShortcutsOptions,
} from './useSplitViewShortcuts';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function Harness(props: UseSplitViewShortcutsOptions) {
  useSplitViewShortcuts(props);
  return <div data-testid="split-shortcuts-host" />;
}

function mount(
  overrides: Partial<UseSplitViewShortcutsOptions> = {},
  portalRoot?: HTMLElement | null,
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const props: UseSplitViewShortcutsOptions = {
    pickerOpen: false,
    paneCount: 3,
    pendingCount: 2,
    maximizedPaneId: 's1',
    onRestoreMaximize: vi.fn(),
    onGoToPendingPane: vi.fn(),
    onCyclePane: vi.fn(),
    ...overrides,
  };
  act(() => {
    const content = <Harness {...props} />;
    root!.render(
      portalRoot !== undefined ? (
        <WebShellPortalRootContext.Provider value={portalRoot}>
          {content}
        </WebShellPortalRootContext.Provider>
      ) : (
        content
      ),
    );
  });
  return props;
}

function fireKey(
  init: KeyboardEventInit,
  target: EventTarget = document,
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe('useSplitViewShortcuts', () => {
  it('routes Alt+Shift+P, Alt+Shift+]/[, and Escape when no guarded scope owns focus', () => {
    const props = mount();

    const pending = fireKey({ altKey: true, shiftKey: true, code: 'KeyP' });
    expect(pending.defaultPrevented).toBe(true);
    expect(props.onGoToPendingPane).toHaveBeenCalledTimes(1);

    const next = fireKey({
      altKey: true,
      shiftKey: true,
      code: 'BracketRight',
    });
    expect(next.defaultPrevented).toBe(true);
    expect(props.onCyclePane).toHaveBeenLastCalledWith(1);

    const prev = fireKey({
      altKey: true,
      shiftKey: true,
      code: 'BracketLeft',
    });
    expect(prev.defaultPrevented).toBe(true);
    expect(props.onCyclePane).toHaveBeenLastCalledWith(-1);

    const esc = fireKey({ key: 'Escape' });
    expect(esc.defaultPrevented).toBe(true);
    expect(props.onRestoreMaximize).toHaveBeenCalledTimes(1);
  });

  it('does not consume Alt+Shift+P when no panes are pending or Alt+Shift+] with a lone pane', () => {
    const props = mount({
      pendingCount: 0,
      paneCount: 1,
      maximizedPaneId: null,
    });

    const pending = fireKey({ altKey: true, shiftKey: true, code: 'KeyP' });
    expect(pending.defaultPrevented).toBe(false);
    expect(props.onGoToPendingPane).not.toHaveBeenCalled();

    const cycle = fireKey({
      altKey: true,
      shiftKey: true,
      code: 'BracketRight',
    });
    expect(cycle.defaultPrevented).toBe(false);
    expect(props.onCyclePane).not.toHaveBeenCalled();

    const esc = fireKey({ key: 'Escape' });
    expect(esc.defaultPrevented).toBe(false);
    expect(props.onRestoreMaximize).not.toHaveBeenCalled();
  });

  it('never steals keys from inputs, approval overlays, Web Terminal, menus, or open modals', () => {
    const portalHost = document.createElement('div');
    const shadow = portalHost.attachShadow({ mode: 'open' });
    const shadowPortal = document.createElement('div');
    shadow.appendChild(shadowPortal);
    document.body.appendChild(portalHost);

    try {
      const props = mount({}, shadowPortal);

      // 1. Editable input
      const input = document.createElement('input');
      container!.appendChild(input);
      expect(
        fireKey({ altKey: true, shiftKey: true, code: 'KeyP' }, input)
          .defaultPrevented,
      ).toBe(false);
      input.remove();

      // 2. Approval panel
      const approval = document.createElement('div');
      approval.setAttribute('data-web-shell-permission-panel', '');
      const approveBtn = document.createElement('button');
      approval.appendChild(approveBtn);
      container!.appendChild(approval);
      expect(
        fireKey({ altKey: true, shiftKey: true, code: 'KeyP' }, approveBtn)
          .defaultPrevented,
      ).toBe(false);
      expect(fireKey({ key: 'Escape' }, approveBtn).defaultPrevented).toBe(
        false,
      );
      approval.remove();

      // 3. Web Terminal
      const term = document.createElement('div');
      term.setAttribute('data-web-terminal', '');
      const termChild = document.createElement('div');
      term.appendChild(termChild);
      container!.appendChild(term);
      expect(
        fireKey(
          { altKey: true, shiftKey: true, code: 'BracketRight' },
          termChild,
        ).defaultPrevented,
      ).toBe(false);
      term.remove();

      // 4. Shadow-DOM modal dialog
      const modal = document.createElement('div');
      modal.setAttribute('data-slot', 'dialog-content');
      modal.setAttribute('data-state', 'open');
      shadowPortal.appendChild(modal);
      expect(
        fireKey({ altKey: true, shiftKey: true, code: 'KeyP' })
          .defaultPrevented,
      ).toBe(false);
      expect(fireKey({ key: 'Escape' }).defaultPrevented).toBe(false);
      modal.remove();

      expect(props.onGoToPendingPane).not.toHaveBeenCalled();
      expect(props.onCyclePane).not.toHaveBeenCalled();
      expect(props.onRestoreMaximize).not.toHaveBeenCalled();
    } finally {
      portalHost.remove();
    }
  });

  it('yields while the session picker is open', () => {
    const props = mount({ pickerOpen: true });
    expect(
      fireKey({ altKey: true, shiftKey: true, code: 'KeyP' }).defaultPrevented,
    ).toBe(false);
    expect(fireKey({ key: 'Escape' }).defaultPrevented).toBe(false);
    expect(props.onGoToPendingPane).not.toHaveBeenCalled();
    expect(props.onRestoreMaximize).not.toHaveBeenCalled();
  });
});
