// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import type { PointerEvent } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  revealDesktopModel,
  useComposerHover,
  useDesktopModelReveal,
} from './use-composer-hover';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('cancels queued previews on scope change, disable, removal and unmount', () => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const button = document.createElement('button');
  document.body.append(button);
  const rects = vi
    .spyOn(button, 'getClientRects')
    .mockReturnValue([new DOMRect()] as unknown as DOMRectList);
  const { result, rerender, unmount } = renderHook(
    ({ sessionId, blocked }) =>
      useComposerHover(blocked, {
        sessionId,
        composerId: 'one',
        language: 'en',
        theme: 'dark',
      }),
    { initialProps: { sessionId: 'a', blocked: false } },
  );
  const enter = (pointerType = 'mouse') =>
    result.current.hover.model.trigger.onPointerMove({
      pointerType,
      buttons: 0,
      currentTarget: button,
    } as PointerEvent<HTMLButtonElement>);
  const advance = () =>
    act(() => {
      vi.advanceTimersByTime(200);
    });
  enter('touch');
  advance();
  expect(result.current.modelDropdownOpen).toBe(false);
  enter();
  rerender({ sessionId: 'b', blocked: false });
  advance();
  expect(result.current.modelDropdownOpen).toBe(false);
  enter();
  rerender({ sessionId: 'b', blocked: true });
  advance();
  rerender({ sessionId: 'b', blocked: false });
  expect(rects).not.toHaveBeenCalled();
  enter();
  advance();
  expect(result.current.modelDropdownOpen).toBe(true);
  act(() => {
    window.dispatchEvent(new Event('blur'));
  });
  expect(result.current.modelDropdownOpen).toBe(false);
  enter();
  button.remove();
  advance();
  expect(result.current.modelDropdownOpen).toBe(false);
  enter();
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it('ignores pointer movement without hover capability or while a button is held', () => {
  vi.useFakeTimers();
  const capability = { matches: false };
  const matchMedia = vi.fn(() => capability);
  vi.stubGlobal('matchMedia', matchMedia);
  const button = document.createElement('button');
  document.body.append(button);
  vi.spyOn(button, 'getClientRects').mockReturnValue([
    new DOMRect(),
  ] as unknown as DOMRectList);
  const { result } = renderHook(() =>
    useComposerHover(false, {
      sessionId: 'a',
      composerId: 'one',
      language: 'en',
      theme: 'dark',
    }),
  );
  const enter = (buttons = 0) =>
    result.current.hover.model.trigger.onPointerMove({
      pointerType: 'mouse',
      buttons,
      currentTarget: button,
    } as PointerEvent<HTMLButtonElement>);
  const advance = () =>
    act(() => {
      vi.advanceTimersByTime(200);
    });

  enter();
  advance();
  expect(result.current.modelDropdownOpen).toBe(false);
  expect(matchMedia).toHaveBeenCalledWith('(hover: hover) and (pointer: fine)');

  capability.matches = true;
  enter(1);
  advance();
  expect(result.current.modelDropdownOpen).toBe(false);

  enter();
  advance();
  expect(result.current.modelDropdownOpen).toBe(true);
  enter();
  expect(matchMedia).toHaveBeenCalledTimes(1);
});

it('waits for pointer movement to settle before opening the preview', () => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const button = document.createElement('button');
  document.body.append(button);
  vi.spyOn(button, 'getClientRects').mockReturnValue([
    new DOMRect(),
  ] as unknown as DOMRectList);
  const { result } = renderHook(() =>
    useComposerHover(false, {
      sessionId: 'a',
      composerId: 'one',
      language: 'en',
      theme: 'dark',
    }),
  );
  const move = () =>
    result.current.hover.model.trigger.onPointerMove({
      pointerType: 'mouse',
      buttons: 0,
      currentTarget: button,
    } as PointerEvent<HTMLButtonElement>);

  move();
  act(() => {
    vi.advanceTimersByTime(150);
  });
  expect(result.current.modelDropdownOpen).toBe(false);
  move();
  act(() => {
    vi.advanceTimersByTime(100);
  });
  expect(result.current.modelDropdownOpen).toBe(false);
  act(() => {
    vi.advanceTimersByTime(100);
  });
  expect(result.current.modelDropdownOpen).toBe(true);
  button.remove();
});

function createModelPanel(options: {
  listHeight: number;
  rowOffsetTop: number;
  rowHeight?: number;
  scale?: number;
  withWrapper?: boolean;
}) {
  const rowHeight = options.rowHeight ?? 34;
  let listHeight = options.listHeight;
  let scale = options.scale ?? 1;

  const wrapper = options.withWrapper ? document.createElement('div') : null;
  if (wrapper) wrapper.dataset.radixPopperContentWrapper = '';

  const panel = document.createElement('div');
  const search = document.createElement('input');
  search.type = 'search';
  const list = document.createElement('div');
  list.dataset.desktopModelList = '';
  const row = document.createElement('button');
  row.dataset.modelId = 'target-model';
  row.setAttribute('aria-pressed', 'true');

  list.append(row);
  panel.append(search, list);
  if (wrapper) {
    wrapper.append(panel);
    document.body.append(wrapper);
  } else {
    document.body.append(panel);
  }

  Object.defineProperty(list, 'clientHeight', {
    configurable: true,
    get: () => listHeight,
  });
  list.getBoundingClientRect = () =>
    ({
      top: 0,
      bottom: listHeight * scale,
      height: listHeight * scale,
      left: 0,
      right: 280,
      width: 280,
    }) as DOMRect;
  row.getBoundingClientRect = () => {
    const top = (options.rowOffsetTop - list.scrollTop) * scale;
    const height = rowHeight * scale;
    return {
      top,
      bottom: top + height,
      height,
      left: 0,
      right: 280,
      width: 280,
    } as DOMRect;
  };

  return {
    wrapper,
    panel,
    search,
    list,
    row,
    setListHeight(next: number) {
      listHeight = next;
    },
    setScale(next: number) {
      scale = next;
    },
    cleanup() {
      (wrapper ?? panel).remove();
    },
  };
}

it('accounts for popover entrance scale when centering an offscreen model row', () => {
  const fixture = createModelPanel({
    listHeight: 180,
    rowOffsetTop: 900,
    rowHeight: 34,
    scale: 0.95,
  });
  try {
    expect(revealDesktopModel(fixture.panel)).toBe(true);
    expect(fixture.list.scrollTop).toBeCloseTo(900 - (180 - 34) / 2, 5);
  } finally {
    fixture.cleanup();
  }
});

it('re-reveals the selected model when Radix shrinks the list after mount', async () => {
  vi.useFakeTimers();
  const middle = createModelPanel({
    listHeight: 420,
    rowOffsetTop: 272,
    rowHeight: 34,
    withWrapper: true,
  });
  try {
    const { unmount } = renderHook(() =>
      useDesktopModelReveal(middle.panel, true),
    );
    // Visible within the 420px mount fallback, so frame 0 does not scroll.
    expect(middle.list.scrollTop).toBe(0);

    // Radix resolves available-height to a short viewport and shrinks the list.
    middle.setListHeight(160);
    middle.wrapper!.style.setProperty(
      '--radix-popper-available-height',
      '220px',
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(middle.list.scrollTop).toBeCloseTo(272 - (160 - 34) / 2, 5);

    // Once settled on the next animation frame, manual scroll is never undone.
    act(() => {
      vi.advanceTimersByTime(32);
    });
    middle.list.scrollTop = 0;
    middle.wrapper!.style.setProperty(
      '--radix-popper-available-height',
      '180px',
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(middle.list.scrollTop).toBe(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    middle.cleanup();
  }

  // A bottom row centered for 420px can also drop below the fold when the list
  // shrinks below half of 420px.
  const bottom = createModelPanel({
    listHeight: 420,
    rowOffsetTop: 900,
    rowHeight: 34,
    withWrapper: true,
  });
  try {
    const { unmount } = renderHook(() =>
      useDesktopModelReveal(bottom.panel, true),
    );
    expect(bottom.list.scrollTop).toBeCloseTo(900 - (420 - 34) / 2, 5);

    bottom.setListHeight(160);
    bottom.wrapper!.style.setProperty(
      '--radix-popper-available-height',
      '220px',
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(bottom.list.scrollTop).toBeCloseTo(900 - (160 - 34) / 2, 5);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    bottom.cleanup();
  }
});

it('stops re-checking once the user scrolls or types in search', async () => {
  vi.useFakeTimers();
  const scrolled = createModelPanel({
    listHeight: 420,
    rowOffsetTop: 272,
    rowHeight: 34,
    withWrapper: true,
  });
  try {
    const { unmount } = renderHook(() =>
      useDesktopModelReveal(scrolled.panel, true),
    );
    scrolled.list.dispatchEvent(new Event('wheel'));
    scrolled.setListHeight(160);
    scrolled.wrapper!.style.setProperty(
      '--radix-popper-available-height',
      '220px',
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(scrolled.list.scrollTop).toBe(0);
    unmount();
  } finally {
    scrolled.cleanup();
  }

  const searched = createModelPanel({
    listHeight: 420,
    rowOffsetTop: 272,
    rowHeight: 34,
    withWrapper: true,
  });
  try {
    const { unmount } = renderHook(() =>
      useDesktopModelReveal(searched.panel, true),
    );
    searched.search.value = 'mod';
    searched.search.dispatchEvent(new Event('input', { bubbles: true }));
    searched.search.value = '';
    searched.setListHeight(160);
    searched.wrapper!.style.setProperty(
      '--radix-popper-available-height',
      '220px',
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(searched.list.scrollTop).toBe(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    searched.cleanup();
  }
});

it('does not reveal when the search field is already populated', async () => {
  vi.useFakeTimers();
  const fixture = createModelPanel({
    listHeight: 420,
    rowOffsetTop: 272,
    rowHeight: 34,
    withWrapper: true,
  });
  try {
    const { unmount } = renderHook(() =>
      useDesktopModelReveal(fixture.panel, true),
    );
    expect(fixture.list.scrollTop).toBe(0);

    // Value present without any input event on the panel.
    fixture.search.value = 'mod';
    fixture.setListHeight(160);
    fixture.wrapper!.style.setProperty(
      '--radix-popper-available-height',
      '220px',
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(fixture.list.scrollTop).toBe(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    fixture.cleanup();
  }
});

it('does not override a scrollTop change that arrives without an input event', async () => {
  vi.useFakeTimers();
  const fixture = createModelPanel({
    listHeight: 420,
    rowOffsetTop: 900,
    rowHeight: 34,
    withWrapper: true,
  });
  try {
    const { unmount } = renderHook(() =>
      useDesktopModelReveal(fixture.panel, true),
    );
    expect(fixture.list.scrollTop).toBeCloseTo(900 - (420 - 34) / 2, 5);

    // Silent scroll away from the row the hook positioned.
    fixture.list.scrollTop = 0;
    fixture.setListHeight(160);
    fixture.wrapper!.style.setProperty(
      '--radix-popper-available-height',
      '220px',
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(fixture.list.scrollTop).toBe(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    fixture.cleanup();
  }
});

it('stops watching after the settled frame so a later shrink does not scroll', async () => {
  vi.useFakeTimers();
  const fixture = createModelPanel({
    listHeight: 420,
    rowOffsetTop: 272,
    rowHeight: 34,
    withWrapper: true,
  });
  try {
    const { unmount } = renderHook(() =>
      useDesktopModelReveal(fixture.panel, true),
    );
    fixture.wrapper!.style.setProperty(
      '--radix-popper-available-height',
      '420px',
    );
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(32);
    });
    expect(fixture.list.scrollTop).toBe(0);

    fixture.setListHeight(160);
    fixture.wrapper!.style.setProperty(
      '--radix-popper-available-height',
      '220px',
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(fixture.list.scrollTop).toBe(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    fixture.cleanup();
  }
});

it('tracks its own scroll position across successive shrinks before the frame settles', async () => {
  vi.useFakeTimers();
  const fixture = createModelPanel({
    listHeight: 420,
    rowOffsetTop: 900,
    rowHeight: 34,
    withWrapper: true,
  });
  try {
    const { unmount } = renderHook(() =>
      useDesktopModelReveal(fixture.panel, true),
    );
    fixture.setListHeight(160);
    fixture.wrapper!.style.setProperty(
      '--radix-popper-available-height',
      '220px',
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(fixture.list.scrollTop).toBeCloseTo(900 - (160 - 34) / 2, 5);

    fixture.setListHeight(80);
    fixture.wrapper!.style.setProperty(
      '--radix-popper-available-height',
      '140px',
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(fixture.list.scrollTop).toBeCloseTo(900 - (80 - 34) / 2, 5);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    fixture.cleanup();
  }
});

it('removes every listener it attached when it disarms', () => {
  const fixture = createModelPanel({
    listHeight: 420,
    rowOffsetTop: 272,
    rowHeight: 34,
    withWrapper: true,
  });
  const captureOf = (options?: boolean | EventListenerOptions) =>
    typeof options === 'boolean' ? options : Boolean(options?.capture);
  const added: Array<[string, string, unknown, boolean]> = [];
  const removed: Array<[string, string, unknown, boolean]> = [];
  const record = (target: HTMLElement, label: string) => {
    const add = target.addEventListener.bind(target);
    const remove = target.removeEventListener.bind(target);
    target.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => {
      added.push([label, type, listener, captureOf(options)]);
      add(type, listener, options);
    }) as typeof target.addEventListener;
    target.removeEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | EventListenerOptions,
    ) => {
      removed.push([label, type, listener, captureOf(options)]);
      remove(type, listener, options);
    }) as typeof target.removeEventListener;
  };
  record(fixture.list, 'list');
  record(fixture.panel, 'panel');
  try {
    const { unmount } = renderHook(() =>
      useDesktopModelReveal(fixture.panel, true),
    );
    expect(added).toHaveLength(5);
    unmount();
    for (const entry of added) {
      expect(removed).toContainEqual(entry);
    }
  } finally {
    fixture.cleanup();
  }
});
