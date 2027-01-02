/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { restoreDesktopUiPreferences } from '../config/desktop-ui-preferences';
import { useBrowserAppearance } from './useBrowserAppearance';

function Probe() {
  const browser = useBrowserAppearance();
  return (
    <div>
      <output data-testid="mode">{String(browser.mode)}</output>
      <output data-testid="theme">{browser.theme}</output>
      <output data-testid="light">{String(browser.appearance.light)}</output>
      <button type="button" onClick={() => browser.chooseMode('dark')}>
        Dark
      </button>
      <button
        type="button"
        onClick={() => browser.choosePreset('light', 'classic-light')}
      >
        Classic
      </button>
    </div>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

it('keeps appearance choices when storage writes are blocked', () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('blocked', 'QuotaExceededError');
  });
  render(<Probe />);
  const mode = screen.getByTestId('mode');
  const theme = screen.getByTestId('theme');
  const light = screen.getByTestId('light');
  expect(mode.textContent).toBe('undefined');
  expect(theme.textContent).toBe('light');
  fireEvent.click(screen.getByRole('button', { name: 'Dark' }));
  expect(mode.textContent).toBe('dark');
  expect(theme.textContent).toBe('dark');
  fireEvent.click(screen.getByRole('button', { name: 'Classic' }));
  expect(light.textContent).toBe('classic-light');
  expect(mode.textContent).toBe('dark');
  expect(theme.textContent).toBe('dark');
});

it('sends theme, migration and preset choices to the desktop copy', async () => {
  const saved: Record<string, string | null> = {};
  vi.stubGlobal('__TAURI__', {
    core: {
      invoke: async (
        command: string,
        args?: { key: string; value: string | null },
      ) => {
        if (command === 'set_ui_preference' && args) {
          saved[args.key] = args.value;
        }
        return {};
      },
    },
  });
  await restoreDesktopUiPreferences();

  render(<Probe />);
  fireEvent.click(screen.getByRole('button', { name: 'Dark' }));
  fireEvent.click(screen.getByRole('button', { name: 'Classic' }));
  // The save queue is a promise chain, not a synchronous call.
  await new Promise((resolve) => setTimeout(resolve, 0));

  // These three keys are the desktop allowlist entries that carry the
  // acceptance criterion "choose a preset, relaunch on a new port, it returns".
  expect(saved['qwen-code-web-shell-theme']).toBe('dark');
  expect(saved['qwen-code-web-shell-theme-migrated']).toBe('1');
  expect(JSON.parse(saved['qwen-code-web-shell-presets'] ?? '{}').light).toBe(
    'classic-light',
  );
});
