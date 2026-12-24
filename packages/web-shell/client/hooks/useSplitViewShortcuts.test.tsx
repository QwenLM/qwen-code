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

      // 4. Ask-user panel
      const askPanel = document.createElement('div');
      askPanel.setAttribute('data-web-shell-ask-panel', '');
      const askBtn = document.createElement('button');
      askPanel.appendChild(askBtn);
      container!.appendChild(askPanel);
      expect(
        fireKey({ altKey: true, shiftKey: true, code: 'KeyP' }, askBtn)
          .defaultPrevented,
      ).toBe(false);
      askPanel.remove();

      // 5. Standalone alertdialog role
      const alertDialog = document.createElement('div');
      alertDialog.setAttribute('role', 'alertdialog');
      const alertBtn = document.createElement('button');
      alertDialog.appendChild(alertBtn);
      container!.appendChild(alertDialog);
      expect(
        fireKey({ altKey: true, shiftKey: true, code: 'KeyP' }, alertBtn)
          .defaultPrevented,
      ).toBe(false);
      alertDialog.remove();

      // 6. Radix dropdown menu
      const menu = document.createElement('div');
      menu.setAttribute('role', 'menu');
      const menuItem = document.createElement('div');
      menuItem.setAttribute('role', 'menuitem');
      menu.appendChild(menuItem);
      container!.appendChild(menu);
      expect(
        fireKey(
          { altKey: true, shiftKey: true, code: 'BracketRight' },
          menuItem,
        ).defaultPrevented,
      ).toBe(false);
      menu.remove();

      // 7. Open listbox
      const listbox = document.createElement('ul');
      listbox.setAttribute('role', 'listbox');
      const opt = document.createElement('li');
      opt.setAttribute('role', 'option');
      listbox.appendChild(opt);
      container!.appendChild(listbox);
      expect(
        fireKey({ altKey: true, shiftKey: true, code: 'BracketLeft' }, opt)
          .defaultPrevented,
      ).toBe(false);
      listbox.remove();

      // 8. Open Radix popover content
      const popover = document.createElement('div');
      popover.setAttribute('data-slot', 'popover-content');
      popover.setAttribute('data-state', 'open');
      const popoverBtn = document.createElement('button');
      popover.appendChild(popoverBtn);
      container!.appendChild(popover);
      expect(
        fireKey({ altKey: true, shiftKey: true, code: 'KeyP' }, popoverBtn)
          .defaultPrevented,
      ).toBe(false);
      popover.remove();

      // 9. Shadow-DOM modal surfaces (dialog, alert-dialog, drawer)
      for (const slot of [
        'dialog-content',
        'alert-dialog-content',
        'drawer-content',
      ]) {
        const modal = document.createElement('div');
        modal.setAttribute('data-slot', slot);
        modal.setAttribute('data-state', 'open');
        shadowPortal.appendChild(modal);
        expect(
          fireKey({ altKey: true, shiftKey: true, code: 'KeyP' })
            .defaultPrevented,
        ).toBe(false);
        expect(fireKey({ key: 'Escape' }).defaultPrevented).toBe(false);
        modal.remove();
      }

      expect(props.onGoToPendingPane).not.toHaveBeenCalled();
      expect(props.onCyclePane).not.toHaveBeenCalled();
      expect(props.onRestoreMaximize).not.toHaveBeenCalled();
    } finally {
      portalHost.remove();
    }
  });

  it('yields to a light-DOM modal when there is no portal root (standalone shell)', () => {
    // Standalone deployments portal Radix surfaces into document.body and
    // useWebShellPortalRoot() returns null, so the document clause is the only
    // thing keeping chords away from an open dialog.
    const props = mount({}, null);
    const modal = document.createElement('div');
    modal.setAttribute('data-slot', 'dialog-content');
    modal.setAttribute('data-state', 'open');
    document.body.appendChild(modal);
    try {
      expect(
        fireKey({ altKey: true, shiftKey: true, code: 'KeyP' })
          .defaultPrevented,
      ).toBe(false);
      expect(fireKey({ key: 'Escape' }).defaultPrevented).toBe(false);
      expect(props.onGoToPendingPane).not.toHaveBeenCalled();
      expect(props.onRestoreMaximize).not.toHaveBeenCalled();
    } finally {
      modal.remove();
    }

    // With the surface gone the same chord works again (negative control).
    const pending = fireKey({ altKey: true, shiftKey: true, code: 'KeyP' });
    expect(pending.defaultPrevented).toBe(true);
    expect(props.onGoToPendingPane).toHaveBeenCalledTimes(1);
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

  it('yields when focus is inside a nested ShadowRoot input even without portalRoot', () => {
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const shadowInput = document.createElement('input');
    shadow.appendChild(shadowInput);
    document.body.appendChild(host);
    try {
      const props = mount({}, null);
      shadowInput.focus();
      expect(
        fireKey({ altKey: true, shiftKey: true, code: 'KeyP' }, document)
          .defaultPrevented,
      ).toBe(false);
      expect(fireKey({ key: 'Escape' }, document).defaultPrevented).toBe(false);
      expect(props.onGoToPendingPane).not.toHaveBeenCalled();
      expect(props.onRestoreMaximize).not.toHaveBeenCalled();
    } finally {
      host.remove();
    }
  });
});
