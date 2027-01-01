/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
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
  localStorage.clear();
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
