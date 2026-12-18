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

function makePointerEvent(
  type: string,
  init: { button?: number; clientX?: number; pointerId?: number },
): Event {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    clientX: init.clientX ?? 0,
  });
  if (init.pointerId !== undefined) {
    Object.defineProperty(event, 'pointerId', { value: init.pointerId });
  }
  return event;
}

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

  it('exposes vertical separator ARIA semantics, filters by pointerId, and handles drag + double-click reset', () => {
    const onResizeStart = vi.fn();
    const onResize = vi.fn();
    const onResizeEnd = vi.fn();
    const onNudge = vi.fn();
    const onJumpExtreme = vi.fn();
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
            onJumpExtreme={onJumpExtreme}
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
    expect(divider.getAttribute('aria-keyshortcuts')).toBe(
      'ArrowLeft ArrowRight Home End Enter',
    );
    const hintId = divider.getAttribute('aria-describedby')!;
    expect(hintId).toBeTruthy();
    expect(document.getElementById(hintId)?.textContent).toContain('Home');
    expect(divider.tabIndex).toBe(0);

    // Secondary mouse button must be ignored.
    act(() => {
      divider.dispatchEvent(
        makePointerEvent('pointerdown', {
          button: 2,
          clientX: 100,
          pointerId: 1,
        }),
      );
    });
    expect(onResizeStart).not.toHaveBeenCalled();

    // Primary button drag with pointerId 1 starts dragging and focuses the
    // separator so keyboard resizing works immediately after a mouse drag.
    expect(document.activeElement).not.toBe(divider);
    act(() => {
      divider.dispatchEvent(
        makePointerEvent('pointerdown', {
          button: 0,
          clientX: 100,
          pointerId: 1,
        }),
      );
    });
    expect(document.activeElement).toBe(divider);
    expect(onResizeStart).toHaveBeenCalledOnce();
    expect(divider.hasAttribute('data-dragging')).toBe(true);

    // Unrelated pointerId 2 moves and lifts must be ignored.
    act(() => {
      window.dispatchEvent(
        makePointerEvent('pointermove', { clientX: 500, pointerId: 2 }),
      );
      window.dispatchEvent(
        makePointerEvent('pointerup', { clientX: 500, pointerId: 2 }),
      );
    });
    expect(onResize).not.toHaveBeenCalled();
    expect(onResizeEnd).not.toHaveBeenCalled();
    expect(divider.hasAttribute('data-dragging')).toBe(true);

    // Active pointerId 1 moves and finishes cleanly. Deltas must accumulate
    // from the drag-start point, not from the previous event: a running-startX
    // implementation would report only the last step here.
    act(() => {
      window.dispatchEvent(
        makePointerEvent('pointermove', { clientX: 145, pointerId: 1 }),
      );
    });
    expect(onResize).toHaveBeenLastCalledWith(45, undefined);
    act(() => {
      window.dispatchEvent(
        makePointerEvent('pointermove', { clientX: 160, pointerId: 1 }),
      );
      window.dispatchEvent(
        makePointerEvent('pointermove', { clientX: 200, pointerId: 1 }),
      );
    });
    expect(onResize).toHaveBeenLastCalledWith(100, undefined);
    expect(onResize).not.toHaveBeenCalledWith(40, undefined);

    act(() => {
      window.dispatchEvent(
        makePointerEvent('pointerup', { clientX: 145, pointerId: 1 }),
      );
    });
    expect(onResizeEnd).toHaveBeenCalledOnce();
    expect(divider.hasAttribute('data-dragging')).toBe(false);

    // Further pointermove after pointerup does nothing.
    onResize.mockClear();
    act(() => {
      window.dispatchEvent(
        makePointerEvent('pointermove', { clientX: 200, pointerId: 1 }),
      );
    });
    expect(onResize).not.toHaveBeenCalled();

    act(() => {
      divider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(onReset).toHaveBeenCalledOnce();
  });

  it('supports arrow nudging, Home/End pair extremes, Enter reset, and RTL mirroring', () => {
    const onNudge = vi.fn();
    const onJumpExtreme = vi.fn();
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
            onJumpExtreme={onJumpExtreme}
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
        new KeyboardEvent('keydown', { bubbles: true, key: 'End' }),
      );
      divider.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }),
      );
    });
    expect(onNudge).toHaveBeenNthCalledWith(1, -1);
    expect(onNudge).toHaveBeenNthCalledWith(2, 1);
    expect(onJumpExtreme).toHaveBeenNthCalledWith(1, 'min');
    expect(onJumpExtreme).toHaveBeenNthCalledWith(2, 'max');
    expect(onReset).toHaveBeenCalledOnce();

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

  it.each(['altKey', 'ctrlKey', 'metaKey'] as const)(
    'passes %s shortcuts through to the platform without resizing',
    (modifier) => {
      const onNudge = vi.fn();
      const onJumpExtreme = vi.fn();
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
              onJumpExtreme={onJumpExtreme}
              onReset={onReset}
            />
          </I18nProvider>,
        );
      });
      const divider = container.querySelector<HTMLDivElement>(
        '[data-testid="split-view-divider"]',
      )!;
      const events: KeyboardEvent[] = [];
      act(() => {
        for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
          const event = new KeyboardEvent('keydown', {
            bubbles: true,
            cancelable: true,
            key,
            [modifier]: true,
          });
          events.push(event);
          divider.dispatchEvent(event);
        }
      });
      expect(events.every((event) => !event.defaultPrevented)).toBe(true);
      expect(onNudge).not.toHaveBeenCalled();
      expect(onJumpExtreme).not.toHaveBeenCalled();
      expect(onReset).not.toHaveBeenCalled();
    },
  );

  it('mirrors cumulative pointer deltas in RTL layouts as well as LTR', () => {
    const onResizeStart = vi.fn();
    const onResize = vi.fn();
    document.documentElement.dir = 'rtl';
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitViewDivider
            leftLabel="Alpha"
            rightLabel="Beta"
            leftPercent={50}
            onResizeStart={onResizeStart}
            onResize={onResize}
            onResizeEnd={vi.fn()}
            onNudge={vi.fn()}
            onJumpExtreme={vi.fn()}
            onReset={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    const divider = container.querySelector<HTMLDivElement>(
      '[data-testid="split-view-divider"]',
    )!;
    try {
      act(() => {
        divider.dispatchEvent(
          makePointerEvent('pointerdown', {
            button: 0,
            clientX: 100,
            pointerId: 7,
          }),
        );
        window.dispatchEvent(
          makePointerEvent('pointermove', { clientX: 145, pointerId: 7 }),
        );
        window.dispatchEvent(
          makePointerEvent('pointermove', { clientX: 200, pointerId: 7 }),
        );
        window.dispatchEvent(
          makePointerEvent('pointerup', { clientX: 200, pointerId: 7 }),
        );
      });
      expect(onResize).toHaveBeenNthCalledWith(1, -45, undefined);
      expect(onResize).toHaveBeenNthCalledWith(2, -100, undefined);
    } finally {
      document.documentElement.dir = '';
    }
  });

  it('refuses to enter dragging state when onResizeStart returns null (another divider is active)', () => {
    const onResize = vi.fn();
    const onResizeEnd = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitViewDivider
            leftLabel="Alpha"
            rightLabel="Beta"
            leftPercent={50}
            onResizeStart={() => null}
            onResize={onResize}
            onResizeEnd={onResizeEnd}
            onNudge={vi.fn()}
            onJumpExtreme={vi.fn()}
            onReset={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    const divider = container.querySelector<HTMLDivElement>(
      '[data-testid="split-view-divider"]',
    )!;
    act(() => {
      divider.dispatchEvent(
        makePointerEvent('pointerdown', {
          button: 0,
          clientX: 100,
          pointerId: 3,
        }),
      );
      window.dispatchEvent(
        makePointerEvent('pointermove', { clientX: 200, pointerId: 3 }),
      );
      window.dispatchEvent(
        makePointerEvent('pointerup', { clientX: 200, pointerId: 3 }),
      );
    });
    expect(divider.hasAttribute('data-dragging')).toBe(false);
    expect(onResize).not.toHaveBeenCalled();
    expect(onResizeEnd).not.toHaveBeenCalled();
  });
});
