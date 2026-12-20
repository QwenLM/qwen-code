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

describe('App standalone live monitor page removal', () => {
  it('does not expose or mount a top-level live monitor page or sidebar entry', async () => {
    const { container, unmount } = renderApp();
    await flush();

    expect(monitor.loaded).toBe(false);
    expect(
      container.querySelector('[data-has-live-monitor-handler="true"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-has-live-monitor-handler="false"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="live-monitor-grid"]'),
    ).toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sessions-overview"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="session-overview-panel"]'),
    ).not.toBeNull();
    expect(monitor.loaded).toBe(false);
    unmount();
  });
});
