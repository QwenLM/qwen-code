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
  runtime: 'failed' as unknown,
  constructed: 0,
}));

vi.mock('./use-terminal-runtime', () => ({
  useTerminalRuntime: (enabled = true) => (enabled ? mocks.runtime : undefined),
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
  mocks.runtime = 'failed';
  vi.unstubAllGlobals();
});

it('does not mark a terminal unavailable when its runtime fails, and retries after remount', () => {
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn(() => 1),
  );
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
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

  act(() => root!.render(panel));
  expect(onUnavailable).not.toHaveBeenCalled();
  expect(mocks.constructed).toBe(0);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    'common.failedToLoad',
  );

  act(() => root!.render(null));
  mocks.runtime = { Terminal: class {}, FitAddon: class {}, styles: '' };
  act(() => root!.render(panel));
  expect(onUnavailable).not.toHaveBeenCalled();
  expect(mocks.constructed).toBe(1);
});
