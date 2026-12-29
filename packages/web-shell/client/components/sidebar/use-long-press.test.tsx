// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LONG_PRESS_DELAY_MS,
  LONG_PRESS_MOVE_THRESHOLD_PX,
  useLongPress,
} from './use-long-press';

let container: HTMLDivElement;
let root: Root;

function createPointerEvent(
  type: string,
  init: {
    pointerType?: string;
    pointerId?: number;
    isPrimary?: boolean;
    clientX?: number;
    clientY?: number;
  } = {},
): Event {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 20,
    clientY: init.clientY ?? 20,
  });
  Object.defineProperty(event, 'pointerType', {
    value: init.pointerType ?? 'touch',
  });
  Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 });
  Object.defineProperty(event, 'isPrimary', { value: init.isPrimary ?? true });
  return event;
}

function Harness({
  enabled = true,
  onLongPress,
  onRowClick,
}: {
  enabled?: boolean;
  onLongPress: () => void;
  onRowClick: () => void;
}) {
  const { pressing, handlers } = useLongPress({ enabled, onLongPress });
  return (
    <div
      data-testid="row"
      data-pressing={pressing ? 'true' : undefined}
      onClick={onRowClick}
      {...handlers}
    >
      <span data-testid="title">Session Title</span>
      <button type="button" data-testid="nested-btn">
        More
      </button>
    </div>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
});

describe('useLongPress', () => {
  it('fires onLongPress after delay and suppresses the trailing click', () => {
    const onLongPress = vi.fn();
    const onRowClick = vi.fn();

    act(() => {
      root.render(
        <Harness onLongPress={onLongPress} onRowClick={onRowClick} />,
      );
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    const title = container.querySelector(
      '[data-testid="title"]',
    ) as HTMLElement;

    act(() => {
      title.dispatchEvent(createPointerEvent('pointerdown'));
    });
    expect(row.dataset.pressing).toBe('true');

    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS - 1);
    });
    expect(onLongPress).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onLongPress).toHaveBeenCalledTimes(1);
    expect(row.dataset.pressing).toBeUndefined();

    // Trailing click from finger release must be swallowed so openRow does not fire.
    const clickEvent = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      title.dispatchEvent(clickEvent);
    });
    expect(clickEvent.defaultPrevented).toBe(true);
    expect(onRowClick).not.toHaveBeenCalled();

    // A later ordinary tap works normally.
    act(() => {
      title.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(onRowClick).toHaveBeenCalledTimes(1);
  });

  it('cancels when pointer moves beyond threshold (vertical scroll)', () => {
    const onLongPress = vi.fn();
    const onRowClick = vi.fn();

    act(() => {
      root.render(
        <Harness onLongPress={onLongPress} onRowClick={onRowClick} />,
      );
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    act(() => {
      row.dispatchEvent(
        createPointerEvent('pointerdown', { clientX: 50, clientY: 100 }),
      );
    });
    expect(row.dataset.pressing).toBe('true');

    act(() => {
      row.dispatchEvent(
        createPointerEvent('pointermove', { clientX: 50, clientY: 112 }),
      );
    });
    expect(row.dataset.pressing).toBeUndefined();

    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS + 50);
    });
    expect(onLongPress).not.toHaveBeenCalled();
  });

  it('survives jitter within the move threshold and fires exactly once', () => {
    const onLongPress = vi.fn();
    const onRowClick = vi.fn();

    act(() => {
      root.render(
        <Harness onLongPress={onLongPress} onRowClick={onRowClick} />,
      );
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    act(() => {
      row.dispatchEvent(
        createPointerEvent('pointerdown', { clientX: 200, clientY: 100 }),
      );
    });
    expect(row.dataset.pressing).toBe('true');

    // Finger jitter inside the threshold must not abort the press.
    act(() => {
      row.dispatchEvent(
        createPointerEvent('pointermove', {
          clientX: 200 + LONG_PRESS_MOVE_THRESHOLD_PX - 4,
          clientY: 98,
        }),
      );
    });
    expect(row.dataset.pressing).toBe('true');
    expect(onLongPress).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
    });
    expect(onLongPress).toHaveBeenCalledTimes(1);
    expect(row.dataset.pressing).toBeUndefined();

    // No second press after release: the timer must not re-arm.
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS * 2);
    });
    expect(onLongPress).toHaveBeenCalledTimes(1);
  });

  it('cancels exactly past the move threshold, not at it', () => {
    const onLongPress = vi.fn();

    act(() => {
      root.render(<Harness onLongPress={onLongPress} onRowClick={vi.fn()} />);
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    act(() => {
      row.dispatchEvent(
        createPointerEvent('pointerdown', { clientX: 10, clientY: 10 }),
      );
      row.dispatchEvent(
        createPointerEvent('pointermove', {
          clientX: 10 + LONG_PRESS_MOVE_THRESHOLD_PX,
          clientY: 10,
        }),
      );
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
    });
    expect(onLongPress).toHaveBeenCalledTimes(1);

    act(() => {
      row.dispatchEvent(
        createPointerEvent('pointerdown', { clientX: 10, clientY: 10 }),
      );
      row.dispatchEvent(
        createPointerEvent('pointermove', {
          clientX: 10 + LONG_PRESS_MOVE_THRESHOLD_PX + 1,
          clientY: 10,
        }),
      );
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
    });
    expect(onLongPress).toHaveBeenCalledTimes(1);
  });

  it('cancels on pointerup and pointercancel before the delay', () => {
    const onLongPress = vi.fn();
    const onRowClick = vi.fn();

    act(() => {
      root.render(
        <Harness onLongPress={onLongPress} onRowClick={onRowClick} />,
      );
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    act(() => {
      row.dispatchEvent(createPointerEvent('pointerdown'));
      vi.advanceTimersByTime(200);
      row.dispatchEvent(createPointerEvent('pointerup'));
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
    });
    expect(onLongPress).not.toHaveBeenCalled();

    act(() => {
      row.dispatchEvent(createPointerEvent('pointerdown'));
      vi.advanceTimersByTime(200);
      row.dispatchEvent(createPointerEvent('pointercancel'));
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
    });
    expect(onLongPress).not.toHaveBeenCalled();
  });

  it('ignores mouse pointers and nested interactive buttons', () => {
    const onLongPress = vi.fn();
    const onRowClick = vi.fn();

    act(() => {
      root.render(
        <Harness onLongPress={onLongPress} onRowClick={onRowClick} />,
      );
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    const btn = container.querySelector(
      '[data-testid="nested-btn"]',
    ) as HTMLElement;

    act(() => {
      row.dispatchEvent(
        createPointerEvent('pointerdown', { pointerType: 'mouse' }),
      );
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS + 50);
    });
    expect(onLongPress).not.toHaveBeenCalled();

    act(() => {
      btn.dispatchEvent(
        createPointerEvent('pointerdown', { pointerType: 'touch' }),
      );
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS + 50);
    });
    expect(onLongPress).not.toHaveBeenCalled();
  });

  it('suppresses contextmenu during active or completed long press', () => {
    const onLongPress = vi.fn();
    act(() => {
      root.render(<Harness onLongPress={onLongPress} onRowClick={vi.fn()} />);
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    act(() => {
      row.dispatchEvent(createPointerEvent('pointerdown'));
    });
    const ctxEvent = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      row.dispatchEvent(ctxEvent);
    });
    expect(ctxEvent.defaultPrevented).toBe(true);
  });

  it('pins the default long-press delay against literal wall-clock bounds', () => {
    const onLongPress = vi.fn();
    act(() => {
      root.render(<Harness onLongPress={onLongPress} onRowClick={vi.fn()} />);
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    act(() => {
      row.dispatchEvent(createPointerEvent('pointerdown'));
      vi.advanceTimersByTime(350);
    });
    expect(onLongPress).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(onLongPress).toHaveBeenCalledTimes(1);
  });

  it('cancels an active long press on window blur or ancestor scroll', () => {
    const onLongPress = vi.fn();
    act(() => {
      root.render(<Harness onLongPress={onLongPress} onRowClick={vi.fn()} />);
    });

    const row = container.querySelector('[data-testid="row"]') as HTMLElement;
    act(() => {
      row.dispatchEvent(createPointerEvent('pointerdown'));
      vi.advanceTimersByTime(200);
      window.dispatchEvent(new Event('blur'));
      vi.advanceTimersByTime(500);
    });
    expect(onLongPress).not.toHaveBeenCalled();

    act(() => {
      row.dispatchEvent(createPointerEvent('pointerdown'));
      vi.advanceTimersByTime(200);
      container.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(500);
    });
    expect(onLongPress).not.toHaveBeenCalled();
  });

  it('ignores sibling container scroll (e.g. streaming transcript) while still firing long press', () => {
    const onLongPress = vi.fn();
    const siblingScroller = document.createElement('div');
    document.body.appendChild(siblingScroller);

    try {
      act(() => {
        root.render(<Harness onLongPress={onLongPress} onRowClick={vi.fn()} />);
      });

      const row = container.querySelector('[data-testid="row"]') as HTMLElement;
      act(() => {
        row.dispatchEvent(createPointerEvent('pointerdown'));
        vi.advanceTimersByTime(150);
        siblingScroller.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(150);
        siblingScroller.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(200);
      });
      expect(onLongPress).toHaveBeenCalledTimes(1);
    } finally {
      siblingScroller.remove();
    }
  });

  it('swallows the release click on a portaled sheet button even after a long hold, then allows the next intentional tap', () => {
    const onLongPress = vi.fn();
    const onSheetAction = vi.fn();
    const portaledButton = document.createElement('button');
    portaledButton.type = 'button';
    portaledButton.textContent = 'Delete';
    portaledButton.addEventListener('click', onSheetAction);
    document.body.appendChild(portaledButton);

    try {
      act(() => {
        root.render(<Harness onLongPress={onLongPress} onRowClick={vi.fn()} />);
      });

      const row = container.querySelector('[data-testid="row"]') as HTMLElement;
      act(() => {
        row.dispatchEvent(createPointerEvent('pointerdown', { pointerId: 7 }));
        vi.advanceTimersByTime(500);
      });
      expect(onLongPress).toHaveBeenCalledTimes(1);

      // Hold the finger down for 1.5s past the long-press trigger (longer than
      // any fixed timeout), then release onto a newly mounted sheet button.
      act(() => {
        vi.advanceTimersByTime(1500);
        window.dispatchEvent(createPointerEvent('pointerup', { pointerId: 7 }));
        portaledButton.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
      expect(onSheetAction).not.toHaveBeenCalled();

      // The user's next intentional tap starts with a fresh pointerdown and runs.
      act(() => {
        portaledButton.dispatchEvent(
          createPointerEvent('pointerdown', { pointerId: 8 }),
        );
        portaledButton.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
      expect(onSheetAction).toHaveBeenCalledTimes(1);

      // Keyboard activation after a long press also disarms the release guard.
      act(() => {
        row.dispatchEvent(createPointerEvent('pointerdown', { pointerId: 9 }));
        vi.advanceTimersByTime(500);
        window.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
        portaledButton.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
      });
      expect(onSheetAction).toHaveBeenCalledTimes(2);
    } finally {
      portaledButton.remove();
    }
  });
});
