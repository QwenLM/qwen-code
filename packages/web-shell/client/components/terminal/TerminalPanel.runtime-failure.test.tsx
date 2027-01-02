// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  constructed: 0,
}));

vi.mock('./terminal-surface', () => ({
  TerminalSurface: class {
    constructor() {
      mocks.constructed += 1;
    }
    fit() {}
    refresh() {}
    sendResize() {}
    focus() {}
    blur() {}
    dispose() {}
  },
}));
vi.mock('../../i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock('../../themeContext', () => ({
  usePresetId: () => 'qwen-dark',
}));
vi.mock('../../config/daemon', () => ({ getDaemonToken: () => '' }));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ baseUrl: 'http://localhost' }),
}));
vi.mock('../../daemon/availability', () => ({
  findDaemonAvailability: () => undefined,
}));
vi.mock('../../daemon/availability-context', () => ({
  useDaemonAvailabilityController: () => undefined,
}));

import { TerminalPanel } from './TerminalPanel';

let root: Root | undefined;
let container: HTMLElement | undefined;

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  mocks.constructed = 0;
  vi.doUnmock('./terminal-runtime');
  vi.unstubAllGlobals();
});

it('does not mark a terminal unavailable when its runtime fails, and retries after remount', async () => {
  vi.doMock('./terminal-runtime', () => {
    throw new Error('chunk unavailable');
  });
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn(() => 1),
  );
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(hover: none) and (pointer: coarse)',
  }));
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const onUnavailable = vi.fn();
  const panel = (
    <TerminalPanel
      terminalId="terminal:one"
      cwd="/workspace"
      onUnavailable={onUnavailable}
    />
  );

  await act(async () => {
    root!.render(panel);
  });
  await act(async () => vi.dynamicImportSettled());
  expect(onUnavailable).not.toHaveBeenCalled();
  expect(mocks.constructed).toBe(0);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    'common.failedToLoad',
  );
  const retry = container.querySelector<HTMLButtonElement>('button')!;
  expect(retry.classList.contains('h-[44px]')).toBe(true);
  expect(retry.classList.contains('min-w-[44px]')).toBe(true);

  const reload = vi.fn();
  const originalLocation = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...originalLocation, reload },
  });
  try {
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'common.retry',
    );
    expect(retry).toBeDefined();
    act(() => retry!.click());
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    });
  }

  act(() => root!.render(null));
  vi.doMock('./terminal-runtime', () => ({ styles: '' }));
  await act(async () => {
    root!.render(panel);
  });
  await act(async () => vi.dynamicImportSettled());
  expect(onUnavailable).not.toHaveBeenCalled();
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(mocks.constructed).toBe(1);
});
