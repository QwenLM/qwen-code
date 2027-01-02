// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useKeyboardLayoutMap } from './use-keyboard-layout-map';

afterEach(() => {
  vi.restoreAllMocks();
});

it('loads, refreshes on layoutchange, ignores stale results and cleans up', async () => {
  let onLayoutChange = () => {};
  let latest: ReturnType<typeof useKeyboardLayoutMap> | null = null;
  let resolveFirst!: (map: ReadonlyMap<string, string>) => void;
  let resolveSecond!: (map: ReadonlyMap<string, string>) => void;
  let resolveStale!: (map: ReadonlyMap<string, string>) => void;
  let resolveFresh!: (map: ReadonlyMap<string, string>) => void;
  const getLayoutMap = vi
    .fn<() => Promise<ReadonlyMap<string, string>>>()
    .mockImplementationOnce(
      () => new Promise((resolve) => (resolveFirst = resolve)),
    )
    .mockImplementationOnce(
      () => new Promise((resolve) => (resolveSecond = resolve)),
    )
    .mockImplementationOnce(
      () => new Promise((resolve) => (resolveStale = resolve)),
    )
    .mockImplementationOnce(
      () => new Promise((resolve) => (resolveFresh = resolve)),
    );
  const addEventListener = vi.fn((_type: string, listener: () => void) => {
    onLayoutChange = listener;
  });
  const removeEventListener = vi.fn();
  const navigator = window.navigator as Navigator & {
    keyboard?: unknown;
  };
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'keyboard');
  Object.defineProperty(navigator, 'keyboard', {
    configurable: true,
    value: {
      getLayoutMap,
      addEventListener,
      removeEventListener,
    },
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    function Probe() {
      latest = useKeyboardLayoutMap();
      return null;
    }
    act(() => root.render(<Probe />));
    expect(getLayoutMap).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveFirst(new Map([['KeyN', 'n']]));
      await Promise.resolve();
    });
    expect(latest?.current?.get('KeyN')).toBe('n');

    act(() => onLayoutChange());
    await act(async () => {
      resolveSecond(new Map([['KeyN', 'т']]));
      await Promise.resolve();
    });
    expect(latest?.current?.get('KeyN')).toBe('т');

    act(() => {
      onLayoutChange();
      onLayoutChange();
    });
    await act(async () => {
      resolveFresh(new Map([['KeyN', 'ν']]));
      await Promise.resolve();
    });
    expect(latest?.current?.get('KeyN')).toBe('ν');
    await act(async () => {
      resolveStale(new Map([['KeyN', 'n']]));
      await Promise.resolve();
    });
    expect(latest?.current?.get('KeyN')).toBe('ν');

    await act(async () => root.unmount());
    expect(removeEventListener).toHaveBeenCalledWith(
      'layoutchange',
      onLayoutChange,
    );
  } finally {
    container.remove();
    if (descriptor) {
      Object.defineProperty(navigator, 'keyboard', descriptor);
    } else {
      delete navigator.keyboard;
    }
  }
});
