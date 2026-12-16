// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { flush, renderApp } from './test/app-fixture';

const monitor = vi.hoisted(() => ({ loaded: false }));
vi.mock('./components/monitor/LiveMonitorGrid', (importOriginal) => {
  monitor.loaded = true;
  return importOriginal();
});

describe('App live monitor panel', () => {
  it('loads the live monitor grid only when opened from the sidebar', async () => {
    const { container, unmount } = renderApp();
    await flush();
    expect(monitor.loaded).toBe(false);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-live-monitor"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();
    expect(monitor.loaded).toBe(true);

    expect(
      container
        .querySelector('[data-testid="inline-panel"]')
        ?.getAttribute('aria-label'),
    ).toBe('Live monitor');
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).not.toBeNull();
    unmount();
  });
});
