/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState } from 'react';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import { LoadedSettings } from '../../../config/settings.js';
import { ContextMenuProvider } from '../../context-menu/ContextMenuContext.js';
import { KeypressProvider } from '../../contexts/KeypressContext.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import { VirtualViewportContext } from '../../contexts/VirtualViewportContext.js';
import { MultiSelect, type MultiSelectItem } from './MultiSelect.js';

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
): (
  col: number,
  row: number,
  event?: 'click' | 'move' | 'wheel-up' | 'wheel-down',
) => Promise<void> {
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
    event: 'click' | 'move' | 'wheel-up' | 'wheel-down' = 'click',
  ) => {
    await act(async () => {
      if (event === 'move') {
        result.stdin.write(`\x1b[<35;${col};${row}M`);
      } else if (event === 'wheel-up') {
        result.stdin.write(`\x1b[<64;${col};${row}M`);
      } else if (event === 'wheel-down') {
        result.stdin.write(`\x1b[<65;${col};${row}M`);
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

function findRow(frame: string, text: string): number {
  const lines = frame.split('\n');
  const idx = lines.findIndex((line) => line.includes(text));
  if (idx === -1) {
    throw new Error(`Could not find "${text}" in frame:\n${frame}`);
  }
  return idx + 1;
}

describe('MultiSelect mouse interactions', () => {
  const items: Array<MultiSelectItem<string>> = [
    { key: 'a', value: 'a', label: 'Alpha' },
    { key: 'b', value: 'b', label: 'Beta' },
    { key: 'sep', value: 'sep', label: '---', separator: true },
    { key: 'c', value: 'c', label: 'Locked', disabled: true },
  ];

  it('highlights on hover and toggles checkboxes on click without submitting', async () => {
    const onConfirm = vi.fn();
    const onHighlight = vi.fn();
    const onChange = vi.fn();

    const Harness = () => {
      const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
      return (
        <MultiSelect
          items={items}
          selectedKeys={selectedKeys}
          onSelectedKeysChange={setSelectedKeys}
          onChange={onChange}
          onHighlight={onHighlight}
          onConfirm={onConfirm}
          showActiveMarker
        />
      );
    };

    const ui = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <Harness />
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

    const betaRow = findRow(lastRenderedFrame(result), 'Beta');
    const sepRow = findRow(lastRenderedFrame(result), '---');
    const lockedRow = findRow(lastRenderedFrame(result), 'Locked');

    // Hover moves active marker and fires onHighlight
    await sendMouse(5, betaRow, 'move');
    expect(onHighlight).toHaveBeenCalledWith('b');
    expect(lastRenderedFrame(result)).toContain('› [ ] 2. Beta');

    // Click toggles checkbox on without triggering onConfirm
    await sendMouse(5, betaRow, 'click');
    expect(lastRenderedFrame(result)).toContain('› [✓] 2. Beta');
    expect(onChange).toHaveBeenLastCalledWith(['b']);
    expect(onConfirm).not.toHaveBeenCalled();

    // Clicking again untoggles it
    await sendMouse(5, betaRow, 'click');
    expect(lastRenderedFrame(result)).toContain('› [ ] 2. Beta');
    expect(onChange).toHaveBeenLastCalledWith([]);

    // Clicking separator or disabled rows is ignored
    onChange.mockClear();
    await sendMouse(5, sepRow, 'click');
    await sendMouse(5, lockedRow, 'click');
    expect(onChange).not.toHaveBeenCalled();

    result.unmount();
  });

  it('maps hover and click to full-list indices when the list is scrolled', async () => {
    const onChange = vi.fn();
    const onHighlight = vi.fn();
    const scrolledItems: Array<MultiSelectItem<string>> = [
      { key: 'a', value: 'a', label: 'Alpha' },
      { key: 'b', value: 'b', label: 'Beta' },
      { key: 'c', value: 'c', label: 'Gamma' },
      { key: 'd', value: 'd', label: 'Delta' },
      { key: 'e', value: 'e', label: 'Epsilon' },
      { key: 'f', value: 'f', label: 'Zeta' },
    ];

    const Harness = () => {
      const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
      return (
        <MultiSelect
          items={scrolledItems}
          initialIndex={5}
          maxItemsToShow={3}
          selectedKeys={selectedKeys}
          onSelectedKeysChange={setSelectedKeys}
          onChange={onChange}
          onHighlight={onHighlight}
          onConfirm={vi.fn()}
          showActiveMarker
        />
      );
    };

    const ui = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <Harness />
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

    const frame = lastRenderedFrame(result);
    expect(frame).not.toContain('Gamma');
    expect(frame).toContain('4. Delta');

    const deltaRow = findRow(frame, 'Delta');
    const epsilonRow = findRow(frame, 'Epsilon');

    await sendMouse(5, deltaRow, 'move');
    expect(onHighlight).toHaveBeenLastCalledWith('d');

    await sendMouse(5, epsilonRow, 'click');
    expect(onChange).toHaveBeenLastCalledWith(['e']);
    expect(onHighlight).toHaveBeenLastCalledWith('e');

    result.unmount();
  });

  it('ignores mouse clicks when useTerminalBuffer or mouseTracking is disabled', async () => {
    for (const uiSettings of [
      { useTerminalBuffer: false, mouseTracking: true },
      { useTerminalBuffer: true, mouseTracking: false },
    ]) {
      const onChange = vi.fn();
      const ui = (
        <SettingsContext.Provider value={makeSettings(uiSettings)}>
          <VirtualViewportContext.Provider value={uiSettings.useTerminalBuffer}>
            <ContextMenuProvider>
              <KeypressProvider kittyProtocolEnabled={false}>
                <MultiSelect
                  items={items}
                  onChange={onChange}
                  onConfirm={vi.fn()}
                  showActiveMarker
                />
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

      const betaRow = findRow(lastRenderedFrame(result), 'Beta');
      await sendMouse(5, betaRow, 'click');
      expect(onChange).not.toHaveBeenCalled();
      result.unmount();
    }
  });

  it('scrolls with mouse wheel and clamps at the top and bottom without wrapping', async () => {
    const onHighlight = vi.fn();
    const ui = (
      <SettingsContext.Provider
        value={makeSettings({ useTerminalBuffer: true, mouseTracking: true })}
      >
        <VirtualViewportContext.Provider value={true}>
          <ContextMenuProvider>
            <KeypressProvider kittyProtocolEnabled={false}>
              <MultiSelect
                items={items}
                onHighlight={onHighlight}
                onConfirm={vi.fn()}
                showActiveMarker
              />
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

    const alphaRow = findRow(lastRenderedFrame(result), 'Alpha');

    // Wheel up at the top clamps at Alpha (does not wrap to bottom).
    await sendMouse(5, alphaRow, 'wheel-up');
    expect(lastRenderedFrame(result)).toContain('› [ ] 1. Alpha');

    // Wheel down moves to Beta; further wheel down clamps at Beta (skips disabled/separator, no wrap).
    await sendMouse(5, alphaRow, 'wheel-down');
    expect(lastRenderedFrame(result)).toContain('› [ ] 2. Beta');

    await sendMouse(5, alphaRow, 'wheel-down');
    await sendMouse(5, alphaRow, 'wheel-down');
    expect(lastRenderedFrame(result)).toContain('› [ ] 2. Beta');

    // Wheel up returns to Alpha and clamps there.
    await sendMouse(5, alphaRow, 'wheel-up');
    await sendMouse(5, alphaRow, 'wheel-up');
    expect(lastRenderedFrame(result)).toContain('› [ ] 1. Alpha');

    result.unmount();
  });
});
