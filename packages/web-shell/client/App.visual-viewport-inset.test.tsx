// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderApp, flush } from './test/app-fixture';
import { TOUCH_COMPOSER_QUERY } from './hooks/useIsTouchComposer';

describe('App unified-shell visual viewport inset', () => {
  const originalVisualViewport = Object.getOwnPropertyDescriptor(
    window,
    'visualViewport',
  );

  afterEach(() => {
    if (originalVisualViewport) {
      Object.defineProperty(window, 'visualViewport', originalVisualViewport);
    } else {
      delete (window as { visualViewport?: unknown }).visualViewport;
    }
  });

  it('R1-7/App: wide coarse-pointer shell lifts the app root when the keyboard occludes the viewport', async () => {
    // Coarse pointer (tablet) without the compact layout: the unified shell
    // must enable the inset hook even though compactShell stays false.
    const matchMedia = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...matchMedia(query),
      matches: query === TOUCH_COMPOSER_QUERY || matchMedia(query).matches,
    }));

    let vpHeight = 844;
    const listeners = new Map<string, Set<EventListener>>();
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        get height() {
          return vpHeight;
        },
        get width() {
          return 834;
        },
        get offsetTop() {
          return 0;
        },
        get offsetLeft() {
          return 0;
        },
        get pageTop() {
          return 0;
        },
        get pageLeft() {
          return 0;
        },
        get scale() {
          return 1;
        },
        addEventListener(type: string, fn: EventListener) {
          const s = listeners.get(type) ?? new Set();
          s.add(fn);
          listeners.set(type, s);
        },
        removeEventListener(type: string, fn: EventListener) {
          listeners.get(type)?.delete(fn);
        },
      },
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 844,
      left: 0,
      right: 834,
      width: 834,
      height: 844,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const { container } = renderApp();
    await flush();

    const appRoot = container.querySelector<HTMLElement>(
      '[data-web-shell-root]',
    )!;
    expect(appRoot).not.toBeNull();
    // Wide layout: the compact branch alone would leave the hook disabled.
    expect(appRoot.hasAttribute('data-compact-sidebar')).toBe(false);
    expect(appRoot.hasAttribute('data-visual-viewport-occluded')).toBe(false);

    await act(async () => {
      vpHeight = 437.5;
      for (const listener of listeners.get('resize') ?? []) {
        listener(new Event('resize'));
      }
      await flush();
    });

    expect(
      appRoot.style.getPropertyValue(
        '--web-shell-visual-viewport-inset-bottom',
      ),
    ).toBe('406.5px');
    expect(appRoot.hasAttribute('data-visual-viewport-occluded')).toBe(true);
  });
});
