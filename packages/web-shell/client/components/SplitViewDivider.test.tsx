// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import { SplitViewDivider } from './SplitViewDivider';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('SplitViewDivider', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    document.documentElement.dir = 'ltr';
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.documentElement.dir = 'ltr';
  });

  it('exposes vertical separator ARIA semantics and handles pointer drag + double-click reset', () => {
    const onResizeStart = vi.fn();
    const onResize = vi.fn();
    const onResizeEnd = vi.fn();
    const onNudge = vi.fn();
    const onReset = vi.fn();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitViewDivider
            leftLabel="Alpha"
            rightLabel="Beta"
            leftPercent={62.4}
            onResizeStart={onResizeStart}
            onResize={onResize}
            onResizeEnd={onResizeEnd}
            onNudge={onNudge}
            onReset={onReset}
          />
        </I18nProvider>,
      );
    });

    const divider = container.querySelector<HTMLDivElement>(
      '[data-testid="split-view-divider"]',
    )!;
    expect(divider.getAttribute('role')).toBe('separator');
    expect(divider.getAttribute('aria-orientation')).toBe('vertical');
    expect(divider.getAttribute('aria-valuenow')).toBe('62');
    expect(divider.tabIndex).toBe(0);

    // Secondary mouse button must be ignored.
    act(() => {
      divider.dispatchEvent(
        new MouseEvent('pointerdown', {
          bubbles: true,
          button: 2,
          clientX: 100,
        }),
      );
    });
    expect(onResizeStart).not.toHaveBeenCalled();

    // Primary button drag reports cumulative delta and cleans up on pointerup.
    act(() => {
      divider.dispatchEvent(
        new MouseEvent('pointerdown', {
          bubbles: true,
          button: 0,
          clientX: 100,
        }),
      );
    });
    expect(onResizeStart).toHaveBeenCalledOnce();
    expect(divider.hasAttribute('data-dragging')).toBe(true);

    act(() => {
      window.dispatchEvent(
        new MouseEvent('pointermove', { bubbles: true, clientX: 145 }),
      );
    });
    expect(onResize).toHaveBeenLastCalledWith(45);

    act(() => {
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    });
    expect(onResizeEnd).toHaveBeenCalledOnce();
    expect(divider.hasAttribute('data-dragging')).toBe(false);

    // Further pointermove after pointerup does nothing.
    onResize.mockClear();
    act(() => {
      window.dispatchEvent(
        new MouseEvent('pointermove', { bubbles: true, clientX: 200 }),
      );
    });
    expect(onResize).not.toHaveBeenCalled();

    act(() => {
      divider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(onReset).toHaveBeenCalledOnce();
  });

  it('supports keyboard nudging and Home/Enter reset, mirroring in RTL', () => {
    const onNudge = vi.fn();
    const onReset = vi.fn();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitViewDivider
            leftLabel="Alpha"
            rightLabel="Beta"
            leftPercent={50}
            onResizeStart={vi.fn()}
            onResize={vi.fn()}
            onResizeEnd={vi.fn()}
            onNudge={onNudge}
            onReset={onReset}
          />
        </I18nProvider>,
      );
    });

    const divider = container.querySelector<HTMLDivElement>(
      '[data-testid="split-view-divider"]',
    )!;

    act(() => {
      divider.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft' }),
      );
      divider.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }),
      );
      divider.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'Home' }),
      );
      divider.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }),
      );
    });
    expect(onNudge).toHaveBeenNthCalledWith(1, -1);
    expect(onNudge).toHaveBeenNthCalledWith(2, 1);
    expect(onReset).toHaveBeenCalledTimes(2);

    // RTL flips arrow nudge directions.
    document.documentElement.dir = 'rtl';
    divider.style.direction = 'rtl';
    onNudge.mockClear();
    act(() => {
      divider.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft' }),
      );
      divider.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }),
      );
    });
    expect(onNudge).toHaveBeenNthCalledWith(1, 1);
    expect(onNudge).toHaveBeenNthCalledWith(2, -1);
  });
});
