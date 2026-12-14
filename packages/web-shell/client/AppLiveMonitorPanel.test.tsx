// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { flush, renderApp } from './test/app-fixture';

describe('App live monitor panel', () => {
  it('renders the live monitor grid from the sidebar monitor entry', async () => {
    const { container, unmount } = renderApp();
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-live-monitor"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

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
