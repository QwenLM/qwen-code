// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  act,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { InboxSnoozeMenu } from './InboxSnoozeMenu';
import { InboxUndoToast } from './InboxUndoToast';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('InboxSnoozeMenu stale presets and focus management', () => {
  it('recomputes stale presets against the live clock when clicked', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 22, 13, 30, 0, 0));
    const onSnooze = vi.fn();
    render(
      <I18nProvider language="en">
        <InboxSnoozeMenu onSnooze={onSnooze} testId="snooze-btn" />
      </I18nProvider>,
    );

    fireEvent.click(screen.getByTestId('snooze-btn'));
    const laterToday = screen.getByTestId(
      'event-inbox-snooze-preset-later_today',
    );
    expect(laterToday.textContent).toContain('6:00 PM');

    vi.setSystemTime(new Date(2026, 11, 22, 18, 30, 0, 0));
    fireEvent.click(laterToday);

    expect(onSnooze).toHaveBeenCalledTimes(1);
    expect(onSnooze.mock.calls[0]![0]).toBe(
      new Date(2026, 11, 22, 21, 0, 0, 0).getTime(),
    );
  });

  it('moves focus into the custom input and returns it to the toggle on Cancel', () => {
    const portalHost = document.createElement('div');
    document.body.appendChild(portalHost);
    try {
      render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalHost}>
            <InboxSnoozeMenu onSnooze={vi.fn()} testId="snooze-btn" />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );

      fireEvent.click(screen.getByTestId('snooze-btn'));
      fireEvent.click(screen.getByTestId('event-inbox-snooze-custom-toggle'));
      expect(document.activeElement).toBe(
        screen.getByTestId('event-inbox-snooze-custom-input'),
      );

      fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
      expect(document.activeElement).toBe(
        screen.getByTestId('event-inbox-snooze-custom-toggle'),
      );
    } finally {
      portalHost.remove();
    }
  });
});

describe('InboxUndoToast keyboard guards', () => {
  it('blocks Z inside terminal, dialog, menu, and listbox targets while allowing plain targets', () => {
    const onUndo = vi.fn();
    const onDismiss = vi.fn();
    const sandbox = document.createElement('div');
    document.body.appendChild(sandbox);
    try {
      render(
        <I18nProvider language="en">
          <InboxUndoToast
            entry={{ id: 1, message: 'Marked done', onUndo }}
            onDismiss={onDismiss}
          />
        </I18nProvider>,
      );

      const xterm = document.createElement('div');
      xterm.className = 'xterm';
      const xtermTarget = document.createElement('span');
      xterm.appendChild(xtermTarget);
      sandbox.appendChild(xterm);
      fireEvent.keyDown(xtermTarget, { key: 'z', code: 'KeyZ' });
      expect(onUndo).not.toHaveBeenCalled();

      const dialog = document.createElement('div');
      dialog.setAttribute('role', 'dialog');
      const dialogTarget = document.createElement('button');
      dialog.appendChild(dialogTarget);
      sandbox.appendChild(dialog);
      fireEvent.keyDown(dialogTarget, { key: 'z', code: 'KeyZ' });
      expect(onUndo).not.toHaveBeenCalled();

      const menu = document.createElement('div');
      menu.setAttribute('role', 'menu');
      const menuItem = document.createElement('button');
      menu.appendChild(menuItem);
      sandbox.appendChild(menu);
      fireEvent.keyDown(menuItem, { key: 'z', code: 'KeyZ' });
      expect(onUndo).not.toHaveBeenCalled();

      const listbox = document.createElement('div');
      listbox.setAttribute('role', 'listbox');
      const option = document.createElement('div');
      listbox.appendChild(option);
      sandbox.appendChild(listbox);
      fireEvent.keyDown(option, { key: 'z', code: 'KeyZ' });
      expect(onUndo).not.toHaveBeenCalled();

      const plain = document.createElement('div');
      sandbox.appendChild(plain);
      fireEvent.keyDown(plain, { key: 'z', code: 'KeyZ' });
      expect(onUndo).toHaveBeenCalledTimes(1);
    } finally {
      sandbox.remove();
    }
  });

  it('blocks Z while a floating overlay is open and undoes once it closes', () => {
    const onUndo = vi.fn();
    const onDismiss = vi.fn();
    const overlay = document.createElement('div');
    overlay.setAttribute('data-slot', 'popover-content');
    overlay.setAttribute('data-state', 'open');
    document.body.appendChild(overlay);
    try {
      render(
        <I18nProvider language="en">
          <InboxUndoToast
            entry={{ id: 2, message: 'Marked done', onUndo }}
            onDismiss={onDismiss}
          />
        </I18nProvider>,
      );

      act(() => {
        const target = document.createElement('div');
        document.body.appendChild(target);
        fireEvent.keyDown(target, { key: 'z', code: 'KeyZ' });
        target.remove();
      });
      expect(onUndo).not.toHaveBeenCalled();

      overlay.remove();
      fireEvent.keyDown(window, { key: 'z', code: 'KeyZ' });
      expect(onUndo).toHaveBeenCalledTimes(1);
    } finally {
      overlay.remove();
    }
  });
});
