/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render } from 'ink-testing-library';
import { Text } from 'ink';
import { act } from 'react';
import { MouseTarget } from '../components/shared/MouseTarget.js';
import { SettingsContext } from '../contexts/SettingsContext.js';
import type { LoadedSettings } from '../../config/settings.js';
import type { MouseEvent } from '../utils/mouse.js';

let capturedHandler: ((event: MouseEvent) => void) | null = null;
let capturedOptions: { isActive: boolean; tracking?: string } | null = null;

vi.mock('./useMouseEvents.js', () => ({
  useMouseEvents: (
    handler: (event: MouseEvent) => void,
    options: { isActive: boolean; tracking?: string },
  ) => {
    capturedHandler = options.isActive ? handler : null;
    capturedOptions = options;
  },
}));

vi.mock('../utils/measure-element-position.js', () => ({
  measureElementPosition: () => ({ x: 5, y: 2, width: 10, height: 1 }),
  layoutRowForEvent: (_node: unknown, row: number) => row - 1,
}));

vi.mock('./useTerminalSize.js', () => ({
  useTerminalSize: () => ({ columns: 80, rows: 24 }),
}));

function makeSettings(overrides: Record<string, unknown> = {}): LoadedSettings {
  return {
    merged: {
      ui: {
        useTerminalBuffer: true,
        mouseTracking: true,
        ...overrides,
      },
    },
  } as unknown as LoadedSettings;
}

function makeEvent(
  name: MouseEvent['name'],
  col: number,
  row: number,
): MouseEvent {
  return {
    name,
    col,
    row,
    shift: false,
    meta: false,
    ctrl: false,
    button: name === 'move' ? 'none' : 'left',
  };
}

describe('useMouseTarget / MouseTarget', () => {
  beforeEach(() => {
    capturedHandler = null;
    capturedOptions = null;
  });

  it('tracks hover and fires onClick on clean press+release inside bounds', () => {
    const onClick = vi.fn();
    const { lastFrame, unmount } = render(
      <SettingsContext.Provider value={makeSettings()}>
        <MouseTarget onClick={onClick}>
          {({ hovered }) => <Text>{hovered ? 'HOVERED' : 'IDLE'}</Text>}
        </MouseTarget>
      </SettingsContext.Provider>,
    );

    expect(lastFrame()).toContain('IDLE');
    expect(capturedOptions).toMatchObject({ isActive: true, tracking: 'any' });

    act(() => {
      capturedHandler?.(makeEvent('move', 8, 3));
    });
    expect(lastFrame()).toContain('HOVERED');

    act(() => {
      capturedHandler?.(makeEvent('left-press', 8, 3));
      capturedHandler?.(makeEvent('left-release', 8, 3));
    });
    expect(onClick).toHaveBeenCalledTimes(1);

    act(() => {
      capturedHandler?.(makeEvent('move', 1, 1));
    });
    expect(lastFrame()).toContain('IDLE');
    unmount();
  });

  it('does not fire onClick when pointer drags before release (preserves selection)', () => {
    const onClick = vi.fn();
    const { unmount } = render(
      <SettingsContext.Provider value={makeSettings()}>
        <MouseTarget onClick={onClick}>
          {({ hovered }) => <Text>{hovered ? 'HOVERED' : 'IDLE'}</Text>}
        </MouseTarget>
      </SettingsContext.Provider>,
    );

    act(() => {
      capturedHandler?.(makeEvent('left-press', 8, 3));
      capturedHandler?.(makeEvent('move', 10, 3));
      capturedHandler?.(makeEvent('left-release', 10, 3));
    });
    expect(onClick).not.toHaveBeenCalled();
    unmount();
  });

  it('stays inactive when ui.mouseTracking is disabled', () => {
    const onClick = vi.fn();
    const { unmount } = render(
      <SettingsContext.Provider value={makeSettings({ mouseTracking: false })}>
        <MouseTarget onClick={onClick}>
          {({ interactive }) => <Text>{interactive ? 'ON' : 'OFF'}</Text>}
        </MouseTarget>
      </SettingsContext.Provider>,
    );
    expect(capturedOptions?.isActive).toBe(false);
    unmount();
  });
});
