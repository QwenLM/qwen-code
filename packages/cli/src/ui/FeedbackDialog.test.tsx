/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import { LoadedSettings } from '../config/settings.js';
import { ContextMenuProvider } from './context-menu/ContextMenuContext.js';
import { KeypressProvider } from './contexts/KeypressContext.js';
import { SettingsContext } from './contexts/SettingsContext.js';
import {
  UIActionsContext,
  type UIActions,
} from './contexts/UIActionsContext.js';
import { VirtualViewportContext } from './contexts/VirtualViewportContext.js';
import { FEEDBACK_OPTIONS, FeedbackDialog } from './FeedbackDialog.js';

function makeSettings(ui: {
  useTerminalBuffer?: boolean;
  mouseTracking?: boolean;
}): LoadedSettings {
  const user = { ui };
  return new LoadedSettings(
    { path: '', settings: {}, originalSettings: {} },
    { path: '', settings: {}, originalSettings: {} },
    { path: '', settings: user, originalSettings: user },
    { path: '', settings: {}, originalSettings: {} },
    true,
    new Set(),
  );
}

function enableTty(
  result: ReturnType<typeof render>,
): (col: number, row: number, event?: 'click' | 'move') => Promise<void> {
  Object.defineProperty(result.stdout, 'isTTY', {
    value: true,
    configurable: true,
  });
  Object.defineProperty(result.stdin, 'isRawModeSupported', {
    value: true,
    configurable: true,
  });

  return async (
    col: number,
    row: number,
    event: 'click' | 'move' = 'click',
  ) => {
    await act(async () => {
      if (event === 'move') {
        result.stdin.write(`\x1b[<35;${col};${row}M`);
      } else {
        result.stdin.write(`\x1b[<0;${col};${row}M`);
        result.stdin.write(`\x1b[<0;${col};${row}m`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

function lastRenderedFrame(result: ReturnType<typeof render>): string {
  for (let i = result.frames.length - 1; i >= 0; i--) {
    const plain = (result.frames[i] ?? '').replace(ANSI_RE, '');
    if (plain.trim().length > 0) {
      return plain;
    }
  }
  return '';
}

function findOptionColumn(
  frame: string,
  label: string,
): {
  col: number;
  row: number;
} {
  const lines = frame.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const idx = lines[i]!.indexOf(label);
    if (idx !== -1) {
      return { col: idx + 1, row: i + 1 };
    }
  }
  throw new Error(`Could not find "${label}" in frame:\n${frame}`);
}

describe('FeedbackDialog mouse interactions', () => {
  it.each([
    { label: '1: Good', expected: FEEDBACK_OPTIONS.GOOD },
    { label: '2: Bad', expected: FEEDBACK_OPTIONS.BAD },
    { label: '3: Fine', expected: FEEDBACK_OPTIONS.FINE },
    { label: '0: Dismiss', expected: FEEDBACK_OPTIONS.DISMISS },
  ])(
    'submits rating $expected when clicking "$label"',
    async ({ label, expected }) => {
      const onSelect = vi.fn();
      const ui = (
        <SettingsContext.Provider
          value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
        >
          <VirtualViewportContext.Provider value={true}>
            <ContextMenuProvider>
              <KeypressProvider kittyProtocolEnabled={false}>
                <FeedbackDialog onSelect={onSelect} />
              </KeypressProvider>
            </ContextMenuProvider>
          </VirtualViewportContext.Provider>
        </SettingsContext.Provider>
      );

      const result = render(ui);
      const sendMouse = enableTty(result);
      result.rerender(ui);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      const pos = findOptionColumn(lastRenderedFrame(result), label);
      await sendMouse(pos.col, pos.row, 'click');

      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(onSelect).toHaveBeenCalledWith(expected);
      result.unmount();
    },
  );

  it('falls back to UIActionsContext.submitFeedback when onSelect prop is omitted', async () => {
    const submitFeedback = vi.fn();
    const ui = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
      >
        <VirtualViewportContext.Provider value={true}>
          <UIActionsContext.Provider
            value={{ submitFeedback } as unknown as UIActions}
          >
            <ContextMenuProvider>
              <KeypressProvider kittyProtocolEnabled={false}>
                <FeedbackDialog />
              </KeypressProvider>
            </ContextMenuProvider>
          </UIActionsContext.Provider>
        </VirtualViewportContext.Provider>
      </SettingsContext.Provider>
    );

    const result = render(ui);
    const sendMouse = enableTty(result);
    result.rerender(ui);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const pos = findOptionColumn(lastRenderedFrame(result), '2: Bad');
    await sendMouse(pos.col, pos.row, 'click');

    expect(submitFeedback).toHaveBeenCalledWith(FEEDBACK_OPTIONS.BAD);
    result.unmount();
  });

  it('ignores clicks outside option chips and when mouse tracking is disabled', async () => {
    const onSelect = vi.fn();
    const uiEnabled = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <FeedbackDialog onSelect={onSelect} />
            </KeypressProvider>
          </ContextMenuProvider>
        </VirtualViewportContext.Provider>
      </SettingsContext.Provider>
    );

    const result = render(uiEnabled);
    const sendMouse = enableTty(result);
    result.rerender(uiEnabled);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const pos = findOptionColumn(lastRenderedFrame(result), '1: Good');
    // Click on the header row above the options
    await sendMouse(pos.col, Math.max(1, pos.row - 2), 'click');
    expect(onSelect).not.toHaveBeenCalled();
    result.unmount();

    const uiDisabled = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: false })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <FeedbackDialog onSelect={onSelect} />
            </KeypressProvider>
          </ContextMenuProvider>
        </VirtualViewportContext.Provider>
      </SettingsContext.Provider>
    );

    const disabledResult = render(uiDisabled);
    const sendMouseDisabled = enableTty(disabledResult);
    disabledResult.rerender(uiDisabled);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const posDisabled = findOptionColumn(
      lastRenderedFrame(disabledResult),
      '1: Good',
    );
    await sendMouseDisabled(posDisabled.col, posDisabled.row, 'click');
    expect(onSelect).not.toHaveBeenCalled();
    disabledResult.unmount();
  });

  it('prevents duplicate submission when an option is clicked twice rapidly', async () => {
    const onSelect = vi.fn();
    const ui = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <FeedbackDialog onSelect={onSelect} />
            </KeypressProvider>
          </ContextMenuProvider>
        </VirtualViewportContext.Provider>
      </SettingsContext.Provider>
    );

    const result = render(ui);
    const sendMouse = enableTty(result);
    result.rerender(ui);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const pos = findOptionColumn(lastRenderedFrame(result), '1: Good');
    await sendMouse(pos.col, pos.row, 'click');
    await sendMouse(pos.col, pos.row, 'click');

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(FEEDBACK_OPTIONS.GOOD);
    result.unmount();
  });
});
